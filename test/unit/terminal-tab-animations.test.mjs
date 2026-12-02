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

describe('Terminal tab static indicators & stepped spinner (standalone.css)', () => {
  it('omits infinite shimmer/pulse keyframes and keeps every remaining @keyframes compositor-only', () => {
    assert.strictEqual(findAllAtBlocks('@keyframes term-ai-bar').length, 0, '@keyframes term-ai-bar must stay removed');
    assert.strictEqual(findAllAtBlocks('@keyframes term-pulse').length, 0, '@keyframes term-pulse must stay removed');

    const re = /@keyframes\s+([a-zA-Z0-9_-]+)\s*\{/g;
    let match;
    let count = 0;
    while ((match = re.exec(CSS)) !== null) {
      count += 1;
      const name = match[1];
      const openBraceIndex = CSS.indexOf('{', match.index);
      const body = readBalancedBlock(CSS, openBraceIndex);
      const props = extractDeclarations(body);
      assert.ok(props.length >= 1, `@keyframes ${name} must declare animated properties`);
      for (const prop of props) {
        assert.ok(
          prop === 'transform' || prop === 'opacity',
          `Expected only transform/opacity in @keyframes ${name}, got "${prop}"`,
        );
      }
    }
    assert.ok(count >= 1, 'Expected at least @keyframes term-spin in standalone.css');
  });

  it('animates @keyframes term-spin using transform rotate only and steps the tab spinner without will-change', () => {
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

    const spinnerRule = findSingleRuleBlock('.terminal-tab-spinner');
    assert.match(spinnerRule, /\banimation:\s*term-spin\s+1\.5s\s+steps\(6,\s*end\)\s+infinite\s*;/);
    assert.doesNotMatch(spinnerRule, /\bwill-change\s*:/);
  });

  it('renders streaming bar statically inside overflow-hidden wrapper without animation or background panning', () => {
    const wrapRule = findSingleRuleBlock('.terminal-tab-wrap');
    assert.match(wrapRule, /\boverflow:\s*hidden\b/);

    const streamingWrapRule = findSingleRuleBlock('.terminal-tab-wrap.is-streaming');
    assert.match(streamingWrapRule, /\bposition:\s*relative\b/);

    const barRule = findSingleRuleBlock('.terminal-tab-wrap.is-streaming::before');
    assert.doesNotMatch(barRule, /\banimation\s*:/);
    assert.doesNotMatch(barRule, /\bbackground-size\s*:/);
    assert.doesNotMatch(barRule, /\bbackground-position\s*:/);
    assert.doesNotMatch(barRule, /\bwill-change\s*:/);
  });

  it('keeps tab indicators and run dots static without dynamic filter, animation, will-change, or transition: all', () => {
    const staticIndicatorSelectors = [
      '.terminal-tab-ai-pulse',
      '.terminal-tab-waiting-pulse',
      '.terminal-tab-status-beacon.streaming',
      '.terminal-tab-status-beacon.waiting',
      '.terminal-tab-status-beacon.completed',
      '.terminal-run-dot.run-running,\n.terminal-run-strip-dot.run-running',
      '.terminal-run-dot.run-waiting_user,\n.terminal-run-strip-dot.run-waiting_user',
    ];
    for (const selector of staticIndicatorSelectors) {
      const body = findSingleRuleBlock(selector);
      assert.doesNotMatch(body, /\banimation\s*:/, `${selector} must stay static without animation`);
      assert.doesNotMatch(body, /\bfilter\s*:/, `${selector} must not declare filter`);
      assert.doesNotMatch(body, /\bwill-change\s*:/, `${selector} must not declare will-change`);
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

  it('disables animations globally under prefers-reduced-motion: reduce', () => {
    const reducedBlocks = findAllAtBlocks('@media (prefers-reduced-motion: reduce)');
    assert.ok(reducedBlocks.length >= 1, 'Expected @media (prefers-reduced-motion: reduce) block in standalone.css');

    const globalReducedBlock = reducedBlocks.find((block) => /\*,\s*::before,\s*::after\s*\{/.test(block));
    assert.ok(globalReducedBlock, 'Expected global *, ::before, ::after rule under prefers-reduced-motion: reduce');
    assert.match(globalReducedBlock, /\banimation-name:\s*none\s*!important\s*;/);
    assert.match(globalReducedBlock, /\banimation-duration:\s*0\.01ms\s*!important\s*;/);
    assert.match(globalReducedBlock, /\btransition-duration:\s*0\.01ms\s*!important\s*;/);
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
