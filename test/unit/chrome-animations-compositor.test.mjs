/**
 * Chrome animation compositor-only contract tests.
 * Pins GPU-friendly animation invariants for toolbar.css, frame-backdrop.css,
 * and the in-page cursor keyframes in agent-browser.ts so future edits cannot
 * silently reintroduce per-frame blur, box-shadow, filter, or background-position repaints.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const COMPOSITOR_ONLY_PROPS = new Set(['transform', 'opacity']);

function stripCssComments(css) {
  return css.replace(/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\/\*[\s\S]*?\*\//g, (match, str) => str || '');
}

function findMatchingBrace(text, openIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function assertBalancedBraces(text, label) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      assert.ok(depth >= 0, `${label}: unexpected closing brace at offset ${i}`);
    }
  }
  assert.equal(depth, 0, `${label}: unbalanced CSS braces (remaining depth=${depth})`);
}

function extractKeyframes(cleanCss) {
  const result = new Map();
  const re = /@keyframes\s+([a-zA-Z0-9_-]+)\s*\{/g;
  let match;
  while ((match = re.exec(cleanCss)) !== null) {
    const name = match[1];
    const openIdx = match.index + match[0].length - 1;
    const closeIdx = findMatchingBrace(cleanCss, openIdx);
    assert.ok(closeIdx !== -1, `@keyframes ${name} must have a closing brace`);
    const body = cleanCss.slice(openIdx + 1, closeIdx);
    const props = [];

    let cursor = 0;
    while (cursor < body.length) {
      const stepOpen = body.indexOf('{', cursor);
      if (stepOpen === -1) break;
      const stepClose = findMatchingBrace(body, stepOpen);
      assert.ok(stepClose !== -1, `@keyframes ${name} step must have a closing brace`);
      const declBlock = body.slice(stepOpen + 1, stepClose);
      for (const decl of declBlock.split(';')) {
        const propMatch = decl.match(/^\s*([a-zA-Z-]+)\s*:/);
        if (propMatch) props.push(propMatch[1].toLowerCase());
      }
      cursor = stepClose + 1;
    }

    result.set(name, props);
    re.lastIndex = closeIdx + 1;
  }
  return result;
}

function extractRuleBlock(cleanCss, selector) {
  const norm = (s) => s.replace(/\s+/g, ' ').trim();
  const target = norm(selector);
  const matches = [];
  let stmtStart = 0;
  let quote = null;

  for (let i = 0; i < cleanCss.length; i++) {
    const ch = cleanCss[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ';') {
      stmtStart = i + 1;
      continue;
    }
    if (ch === '{') {
      const closeIdx = findMatchingBrace(cleanCss, i);
      assert.ok(closeIdx !== -1, `Unclosed block near offset ${i}`);
      const prelude = cleanCss.slice(stmtStart, i).trim();
      const body = cleanCss.slice(i + 1, closeIdx);
      if (!prelude.startsWith('@')) {
        const selectors = prelude.split(',').map(norm);
        if (selectors.includes(target)) {
          matches.push(body);
        }
      }
      i = closeIdx;
      stmtStart = closeIdx + 1;
    }
  }

  assert.ok(matches.length > 0, `Top-level rule "${selector}" must exist`);
  return matches.join('\n');
}

describe('Chrome Animations — Compositor-Only Contract', () => {
  it('toolbar.css animates only transform/opacity across all keyframes and moves shimmer bars onto translate3d', () => {
    const cssPath = path.join(ROOT, 'src/renderer/toolbar.css');
    const cleanCss = stripCssComments(fs.readFileSync(cssPath, 'utf8'));
    assertBalancedBraces(cleanCss, 'toolbar.css');

    const keyframes = extractKeyframes(cleanCss);
    for (const required of ['ag-ai-bar', 'ag-ai-pulse', 'ag-error-pulse', 'antifan-badge-pulse', 'ag-audio-wave']) {
      assert.ok(keyframes.has(required), `toolbar.css must define @keyframes ${required}`);
    }
    for (const [name, props] of keyframes.entries()) {
      assert.ok(props.length > 0, `@keyframes ${name} must declare animated properties`);
      for (const prop of props) {
        assert.ok(
          COMPOSITOR_ONLY_PROPS.has(prop),
          `toolbar.css @keyframes ${name} must animate only transform/opacity, found "${prop}"`
        );
      }
    }

    const tabRule = extractRuleBlock(cleanCss, '.tab');
    assert.match(tabRule, /\boverflow:\s*hidden\s*;/, '.tab must clip double-width shimmer pseudo-element');

    for (const barSel of ['.tab.ai-streaming::before', '.tab.agent-working::before']) {
      const barRule = extractRuleBlock(cleanCss, barSel);
      assert.match(barRule, /\bwidth:\s*200%\s*;/, `${barSel} must use double-width gradient layer`);
      assert.match(barRule, /\bright:\s*auto\s*;/, `${barSel} must override .tab.active::before right:0`);
      assert.match(barRule, /\bwill-change:\s*transform\s*;/, `${barSel} must promote transform layer`);
      assert.doesNotMatch(barRule, /\bbackground-size:\s*200%/, `${barSel} must not rely on background-position panning`);
    }

    const controlledRule = extractRuleBlock(cleanCss, '.tab.agent-controlled:not(.agent-working)::before');
    assert.match(controlledRule, /\bwidth:\s*auto\s*;/);
    assert.match(controlledRule, /\banimation:\s*none\s*;/);

    for (const dotSel of ['.tab-status-dot.ai-streaming', '.tab-status-dot.agent-working', '.tab-status-dot.theme-error']) {
      const dotRule = extractRuleBlock(cleanCss, dotSel);
      assert.match(dotRule, /\bbox-shadow:/, `${dotSel} keeps static glow`);
      assert.match(dotRule, /\bwill-change:\s*transform,\s*opacity\s*;/, `${dotSel} declares will-change`);
    }

    const badgeRule = extractRuleBlock(cleanCss, '.tab-agent-badge');
    assert.match(badgeRule, /\bbox-shadow:/);
    assert.match(badgeRule, /\bwill-change:\s*opacity\s*;/);

    const audioSvgRule = extractRuleBlock(cleanCss, '.tab-audio-btn.playing svg');
    assert.match(audioSvgRule, /\bwill-change:\s*transform,\s*opacity\s*;/);

    const reducedMotionMatch = cleanCss.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{/);
    assert.ok(reducedMotionMatch, 'toolbar.css must declare @media (prefers-reduced-motion: reduce)');
    const rmOpen = reducedMotionMatch.index + reducedMotionMatch[0].length - 1;
    const rmBody = cleanCss.slice(rmOpen + 1, findMatchingBrace(cleanCss, rmOpen));
    assert.match(rmBody, /\banimation-name:\s*none\s*!important\s*;/);
    assert.ok(cleanCss.includes('body.af-quiet *'), 'toolbar.css must preserve unfocused-window quiet mode');
  });

  it('frame-backdrop.css removes animated blur/box-shadow and composites glow pulses on dedicated pseudo-layers', () => {
    const cssPath = path.join(ROOT, 'src/renderer/frame-backdrop.css');
    const cleanCss = stripCssComments(fs.readFileSync(cssPath, 'utf8'));
    assertBalancedBraces(cleanCss, 'frame-backdrop.css');

    const keyframes = extractKeyframes(cleanCss);
    for (const required of ['studio-glow-pulse', 'laptop-agent-pulse', 'phone-agent-pulse']) {
      assert.ok(keyframes.has(required), `frame-backdrop.css must define @keyframes ${required}`);
    }
    for (const [name, props] of keyframes.entries()) {
      assert.ok(props.length > 0, `@keyframes ${name} must declare animated properties`);
      for (const prop of props) {
        assert.ok(
          COMPOSITOR_ONLY_PROPS.has(prop),
          `frame-backdrop.css @keyframes ${name} must animate only transform/opacity, found "${prop}"`
        );
      }
    }

    const studioGlow = extractRuleBlock(cleanCss, '.studio-glow');
    assert.doesNotMatch(studioGlow, /\bfilter\s*:\s*blur/, '.studio-glow must not use filter: blur');
    assert.doesNotMatch(studioGlow, /\btransition\s*:\s*all\b/, '.studio-glow must not use transition: all');

    const studioGlowWorking = extractRuleBlock(cleanCss, '.studio-glow.agent-working');
    assert.doesNotMatch(studioGlowWorking, /\bfilter\s*:\s*blur/, '.studio-glow.agent-working must not use filter: blur');
    assert.doesNotMatch(studioGlowWorking, /\bopacity\s*:[^;]*!important/, 'opacity must not be pinned with !important during pulse');
    assert.match(studioGlowWorking, /\bwill-change:\s*transform,\s*opacity\s*;/);

    const studioGlowLayer = extractRuleBlock(cleanCss, '.studio-glow::before');
    assert.match(studioGlowLayer, /\bradial-gradient\(/, '.studio-glow::before renders soft radial gradient');

    const laptopLid = extractRuleBlock(cleanCss, '.laptop-lid');
    assert.match(laptopLid, /\boverflow:\s*visible\s*;/, '.laptop-lid must not clip ::after outer glow');
    const laptopWorking = extractRuleBlock(cleanCss, '.laptop-mockup.agent-working .laptop-lid');
    assert.match(laptopWorking, /\bbox-shadow:/);
    assert.doesNotMatch(laptopWorking, /\banimation\s*:/, '.laptop-lid base rule must not run keyframe animation');
    const laptopWorkingAfter = extractRuleBlock(cleanCss, '.laptop-mockup.agent-working .laptop-lid::after');
    assert.match(laptopWorkingAfter, /\bbox-shadow:/);
    assert.match(laptopWorkingAfter, /\bwill-change:\s*opacity\s*;/);
    assert.match(laptopWorkingAfter, /\banimation:\s*laptop-agent-pulse\b/);

    const phoneBody = extractRuleBlock(cleanCss, '.phone-body');
    assert.match(phoneBody, /\boverflow:\s*visible\s*;/, '.phone-body must not clip ::after outer glow');
    const phoneWorking = extractRuleBlock(cleanCss, '.phone-mockup.agent-working .phone-body');
    assert.match(phoneWorking, /\bbox-shadow:/);
    assert.doesNotMatch(phoneWorking, /\banimation\s*:/, '.phone-body base rule must not run keyframe animation');
    const phoneWorkingAfter = extractRuleBlock(cleanCss, '.phone-mockup.agent-working .phone-body::after');
    assert.match(phoneWorkingAfter, /\bbox-shadow:/);
    assert.match(phoneWorkingAfter, /\bwill-change:\s*opacity\s*;/);
    assert.match(phoneWorkingAfter, /\banimation:\s*phone-agent-pulse\b/);

    const reducedMotionMatch = cleanCss.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{/);
    assert.ok(reducedMotionMatch, 'frame-backdrop.css must declare @media (prefers-reduced-motion: reduce)');
    const rmOpen = reducedMotionMatch.index + reducedMotionMatch[0].length - 1;
    const rmBody = cleanCss.slice(rmOpen + 1, findMatchingBrace(cleanCss, rmOpen));
    assert.match(rmBody, /\banimation-name:\s*none\s*!important\s*;/);
    assert.ok(cleanCss.includes('body.af-quiet *'), 'frame-backdrop.css must preserve unfocused-window quiet mode');
  });

  it('agent-browser.ts keeps antifan_cursor_glow and antifan_pulse_ring compositor-only (transform/opacity)', () => {
    const tsPath = path.join(ROOT, 'src/main/browser/agent-browser.ts');
    const source = fs.readFileSync(tsPath, 'utf8');
    const keyframes = extractKeyframes(stripCssComments(source));

    for (const name of ['antifan_cursor_glow', 'antifan_pulse_ring']) {
      assert.ok(keyframes.has(name), `agent-browser.ts must define @keyframes ${name}`);
      const props = keyframes.get(name);
      assert.ok(props.length > 0);
      for (const prop of props) {
        assert.ok(
          COMPOSITOR_ONLY_PROPS.has(prop),
          `agent-browser.ts @keyframes ${name} must animate only transform/opacity, found "${prop}"`
        );
      }
    }
  });
});
