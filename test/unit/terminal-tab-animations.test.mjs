import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CSS_PATH = path.join(ROOT, 'src', 'renderer', 'standalone.css');
const RAW_CSS = fs.readFileSync(CSS_PATH, 'utf8').replace(/\r\n/g, '\n');
const CSS = RAW_CSS.replace(/\/\*[\s\S]*?\*\//g, '');

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readBalancedBlock(source, openBraceIndex) {
  let depth = 0;
  for (let i = openBraceIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openBraceIndex + 1, i);
      }
    }
  }
  throw new Error(`Unbalanced CSS brace at index ${openBraceIndex}`);
}

function findRuleBlocks(selector) {
  const re = new RegExp(`(?:^|[},;])\\s*${escapeRegex(selector)}\\s*\\{`, 'gm');
  const bodies = [];
  let match;
  while ((match = re.exec(CSS)) !== null) {
    const openBraceIndex = CSS.indexOf('{', match.index);
    bodies.push(readBalancedBlock(CSS, openBraceIndex));
  }
  return bodies;
}

function findSingleRuleBlock(selector) {
  const blocks = findRuleBlocks(selector);
  assert.ok(blocks.length >= 1, `Expected CSS rule for "${selector}"`);
  return blocks.join('\n');
}

function findAllAtBlocks(atPrefix) {
  const re = new RegExp(`${escapeRegex(atPrefix)}\\s*\\{`, 'gm');
  const bodies = [];
  let match;
  while ((match = re.exec(CSS)) !== null) {
    const openBraceIndex = CSS.indexOf('{', match.index);
    bodies.push(readBalancedBlock(CSS, openBraceIndex));
  }
  return bodies;
}

function extractDeclarations(keyframeBody) {
  const inner = keyframeBody.replace(/[^{}]*\{/g, ' ').replace(/\}/g, ';');
  return inner
    .split(';')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const colon = line.indexOf(':');
      return colon === -1 ? '' : line.slice(0, colon).trim().toLowerCase();
    })
    .filter(Boolean);
}

describe('Terminal tab compositor-only animations (standalone.css)', () => {
  it('animates @keyframes term-ai-bar using transform translateX only', () => {
    const blocks = findAllAtBlocks('@keyframes term-ai-bar');
    assert.strictEqual(blocks.length, 1, 'Expected one @keyframes term-ai-bar block');
    const body = blocks[0];
    const props = extractDeclarations(body);
    assert.ok(props.length >= 2, 'Expected from/to transform declarations in term-ai-bar');
    for (const prop of props) {
      assert.strictEqual(prop, 'transform', `Unexpected property "${prop}" in @keyframes term-ai-bar`);
    }
    assert.match(body, /transform:\s*translateX\(\s*0(?:px|%)?\s*\)/);
    assert.match(body, /transform:\s*translateX\(\s*-50%\s*\)/);
    assert.doesNotMatch(body, /\b(background-position|background|filter|box-shadow|left|right|width)\b/i);
  });

  it('animates @keyframes term-spin using transform rotate only', () => {
    const blocks = findAllAtBlocks('@keyframes term-spin');
    assert.strictEqual(blocks.length, 1, 'Expected one @keyframes term-spin block');
    const body = blocks[0];
    const props = extractDeclarations(body);
    assert.ok(props.length >= 1);
    for (const prop of props) {
      assert.strictEqual(prop, 'transform', `Unexpected property "${prop}" in @keyframes term-spin`);
    }
    assert.match(body, /transform:\s*rotate\(/);
    assert.doesNotMatch(body, /\b(filter|box-shadow|background-position)\b/i);
  });

  it('animates @keyframes term-pulse using only transform and opacity', () => {
    const blocks = findAllAtBlocks('@keyframes term-pulse');
    assert.strictEqual(blocks.length, 1, 'Expected one @keyframes term-pulse block');
    const body = blocks[0];
    const props = extractDeclarations(body);
    assert.ok(props.length >= 2);
    for (const prop of props) {
      assert.ok(
        prop === 'transform' || prop === 'opacity',
        `Expected only transform/opacity in @keyframes term-pulse, got "${prop}"`,
      );
    }
    assert.match(body, /transform:\s*scale\(/);
    assert.match(body, /opacity:/);
    assert.doesNotMatch(body, /\b(filter|brightness|box-shadow|background-position)\b/i);
  });

  it('renders streaming bar with ::before width: 200% inside overflow-hidden wrapper', () => {
    const wrapRule = findSingleRuleBlock('.terminal-tab-wrap');
    assert.match(wrapRule, /\boverflow:\s*hidden\b/);

    const streamingWrapRule = findSingleRuleBlock('.terminal-tab-wrap.is-streaming');
    assert.match(streamingWrapRule, /\bposition:\s*relative\b/);

    const barRule = findSingleRuleBlock('.terminal-tab-wrap.is-streaming::before');
    assert.match(barRule, /\bwidth:\s*200%\s*;/);
    assert.match(barRule, /\banimation:\s*term-ai-bar\b/);
    assert.doesNotMatch(barRule, /\bbackground-size\s*:/);
    assert.doesNotMatch(barRule, /\bbackground-position\s*:/);
  });

  it('removes dynamic filter, blurred box-shadow glow, and transition: all from tab indicators', () => {
    const noFilterOrGlowSelectors = [
      '.terminal-tab-ai-pulse',
      '.terminal-tab-waiting-pulse',
      '.terminal-tab-status-beacon.streaming',
      '.terminal-tab-status-beacon.waiting',
      '.terminal-tab-status-beacon.completed',
      '.terminal-run-dot.run-running,\n.terminal-run-strip-dot.run-running',
      '.terminal-run-dot.run-waiting_user,\n.terminal-run-strip-dot.run-waiting_user',
    ];
    for (const selector of noFilterOrGlowSelectors) {
      const body = findSingleRuleBlock(selector);
      assert.doesNotMatch(body, /\bfilter\s*:/, `${selector} must not declare filter`);
      assert.doesNotMatch(body, /\bbox-shadow\s*:/, `${selector} must not declare box-shadow`);
    }

    const noGlowOrAllTransitionWraps = [
      '.terminal-tab-wrap.is-streaming',
      '.terminal-tab-wrap.is-waiting',
      '.terminal-tab-wrap.is-completed',
    ];
    for (const selector of noGlowOrAllTransitionWraps) {
      const body = findSingleRuleBlock(selector);
      for (const match of body.matchAll(/\bbox-shadow\s*:\s*([^;]+)/gi)) {
        const value = match[1].trim().replace(/\s*!important$/i, '').trim().toLowerCase();
        assert.strictEqual(
          value,
          'none',
          `${selector} must not declare blurred box-shadow (got "${match[1].trim()}")`,
        );
      }
      assert.doesNotMatch(body, /\btransition\s*:\s*all\b/, `${selector} must not use transition: all`);
    }

    for (const selector of ['.terminal-tab-icon', '.terminal-tab-status-beacon']) {
      const body = findSingleRuleBlock(selector);
      assert.doesNotMatch(body, /\btransition\s*:\s*all\b/, `${selector} must not use transition: all`);
    }
  });

  it('disables tab and run-dot animations completely under prefers-reduced-motion: reduce', () => {
    const reducedBlocks = findAllAtBlocks('@media (prefers-reduced-motion: reduce)');
    assert.ok(reducedBlocks.length >= 2, 'Expected tab-specific reduced-motion block in standalone.css');

    const tabReducedBlock = reducedBlocks.find((block) =>
      block.includes('.terminal-tab-wrap.is-streaming::before'),
    );
    assert.ok(tabReducedBlock, 'Expected reduced-motion block targeting terminal tab animations');

    const requiredSelectors = [
      '.terminal-tab-wrap.is-streaming::before',
      '.terminal-tab-spinner',
      '.terminal-tab-ai-pulse',
      '.terminal-tab-waiting-pulse',
      '.terminal-tab-status-beacon.streaming',
      '.terminal-tab-status-beacon.waiting',
      '.terminal-run-dot.run-running',
      '.terminal-run-strip-dot.run-running',
      '.terminal-run-dot.run-waiting_user',
      '.terminal-run-strip-dot.run-waiting_user',
    ];
    for (const selector of requiredSelectors) {
      assert.ok(
        tabReducedBlock.includes(selector),
        `prefers-reduced-motion block must include ${selector}`,
      );
    }
    assert.match(tabReducedBlock, /\banimation:\s*none\s*!important\b/);
    assert.match(tabReducedBlock, /\btransform:\s*none\s*!important\b/);
  });

  it('preserves distinct visual state colors, error selectors, and af-quiet pause rule', () => {
    const streamingWrap = findSingleRuleBlock('.terminal-tab-wrap.is-streaming');
    const streamingBar = findSingleRuleBlock('.terminal-tab-wrap.is-streaming::before');
    const streamingBeacon = findSingleRuleBlock('.terminal-tab-status-beacon.streaming');
    const aiPulse = findSingleRuleBlock('.terminal-tab-ai-pulse');
    assert.match(streamingWrap, /168,\s*85,\s*247/);
    assert.match(streamingBar, /#a855f7/);
    assert.match(streamingBeacon, /#c084fc/);
    assert.match(aiPulse, /#d8b4fe/);

    const waitingWrap = findSingleRuleBlock('.terminal-tab-wrap.is-waiting');
    const waitingBeacon = findSingleRuleBlock('.terminal-tab-status-beacon.waiting');
    const waitingPulse = findSingleRuleBlock('.terminal-tab-waiting-pulse');
    assert.match(waitingWrap, /245,\s*158,\s*11/);
    assert.match(waitingBeacon, /#f59e0b/);
    assert.match(waitingPulse, /#fbbf24/);

    const completedWrap = findSingleRuleBlock('.terminal-tab-wrap.is-completed');
    const completedBeacon = findSingleRuleBlock('.terminal-tab-status-beacon.completed');
    assert.match(completedWrap, /16,\s*185,\s*129/);
    assert.match(completedBeacon, /#10b981/);

    const runningDot = findSingleRuleBlock('.terminal-run-dot.run-running,\n.terminal-run-strip-dot.run-running');
    assert.match(runningDot, /#2dd4bf/);

    assert.match(CSS, /\.terminal-capsule-picker-item\.is-error\b/);
    assert.match(CSS, /\.project-open-row-rename-input\.is-error\b/);
    assert.match(CSS, /body\.af-quiet\s+\*[\s\S]*animation-play-state:\s*paused\s*!important/);
  });
});
