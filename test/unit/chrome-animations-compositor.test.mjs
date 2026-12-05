/**
 * Chrome animation GPU-budget contract tests.
 * Pins static agent activity indicator invariants and compositor-only keyframes
 * for toolbar.css, frame-backdrop.css, and agent-browser.ts so future edits cannot
 * silently reintroduce infinite pulse/shimmer repaints, blur/box-shadow animations,
 * or unnecessary will-change layers.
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

describe('Chrome Animations — Static Activity & Compositor-Only Contract', () => {
  it('toolbar.css keeps agent activity indicators static, uses a stepped spinner, and limits all keyframes to transform/opacity', () => {
    const cssPath = path.join(ROOT, 'src/renderer/toolbar.css');
    const cleanCss = stripCssComments(fs.readFileSync(cssPath, 'utf8'));
    assertBalancedBraces(cleanCss, 'toolbar.css');

    const keyframes = extractKeyframes(cleanCss);
    for (const required of ['ag-spin', 'ag-ai-done-pop']) {
      assert.ok(keyframes.has(required), `toolbar.css must define @keyframes ${required}`);
    }
    for (const removed of ['ag-ai-bar', 'ag-ai-pulse', 'ag-error-pulse', 'antifan-badge-pulse', 'ag-audio-wave', 'ag-pulse', 'hubPulse']) {
      assert.ok(!keyframes.has(removed), `toolbar.css must not reintroduce infinite pulse/shimmer @keyframes ${removed}`);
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
    assert.match(tabRule, /\boverflow:\s*hidden\s*;/, '.tab must keep overflow hidden');

    for (const barSel of ['.tab.ai-streaming::before', '.tab.agent-working::before']) {
      const barRule = extractRuleBlock(cleanCss, barSel);
      assert.doesNotMatch(barRule, /\banimation\s*:/, `${barSel} must stay static without infinite shimmer animation`);
      assert.doesNotMatch(barRule, /\bbackground-size:\s*200%/, `${barSel} must not rely on background-position panning`);
      assert.doesNotMatch(barRule, /\bwill-change\s*:/, `${barSel} must not promote static layer with will-change`);
    }

    const controlledRule = extractRuleBlock(cleanCss, '.tab.agent-controlled:not(.agent-working)::before');
    assert.match(controlledRule, /\bwidth:\s*auto\s*;/);
    assert.match(controlledRule, /\banimation:\s*none\s*;/);

    for (const dotSel of [
      '.tab-status-dot.loading',
      '.tab-status-dot.ai-streaming',
      '.tab-status-dot.agent-working',
      '.tab-status-dot.theme-error',
      '.tab-agent-badge',
      '.agent-badge-pulse',
    ]) {
      const dotRule = extractRuleBlock(cleanCss, dotSel);
      assert.match(dotRule, /\bbox-shadow:/, `${dotSel} keeps static glow`);
      assert.doesNotMatch(dotRule, /\banimation\s*:/, `${dotSel} must stay static without infinite pulse`);
      assert.doesNotMatch(dotRule, /\bwill-change\s*:/, `${dotSel} must not hold a will-change layer`);
    }

    const audioSvgRule = extractRuleBlock(cleanCss, '.tab-audio-btn.playing svg');
    assert.doesNotMatch(audioSvgRule, /\banimation\s*:/, '.tab-audio-btn.playing svg must stay static');
    assert.doesNotMatch(audioSvgRule, /\bwill-change\s*:/);

    const spinnerRule = extractRuleBlock(cleanCss, '.tab-spinner');
    assert.match(spinnerRule, /\banimation:\s*ag-spin\s+1\.5s\s+steps\(6,\s*end\)\s+infinite\s*;/, '.tab-spinner must use slow stepped spin');
    assert.doesNotMatch(spinnerRule, /\bwill-change\s*:/);

    for (const statusSel of ['.pill-running', '.step-status-running']) {
      const statusRule = extractRuleBlock(cleanCss, statusSel);
      assert.doesNotMatch(statusRule, /\banimation\s*:/, `${statusSel} must stay static`);
    }

    const reducedMotionMatch = cleanCss.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{/);
    assert.ok(reducedMotionMatch, 'toolbar.css must declare @media (prefers-reduced-motion: reduce)');
    const rmOpen = reducedMotionMatch.index + reducedMotionMatch[0].length - 1;
    const rmBody = cleanCss.slice(rmOpen + 1, findMatchingBrace(cleanCss, rmOpen));
    assert.match(rmBody, /\banimation-name:\s*none\s*!important\s*;/);
    assert.ok(cleanCss.includes('body.af-quiet *'), 'toolbar.css must preserve unfocused-window quiet mode');
  });

  it('frame-backdrop.css removes animated blur/box-shadow and keeps studio/device agent glows static', () => {
    const cssPath = path.join(ROOT, 'src/renderer/frame-backdrop.css');
    const cleanCss = stripCssComments(fs.readFileSync(cssPath, 'utf8'));
    assertBalancedBraces(cleanCss, 'frame-backdrop.css');

    const keyframes = extractKeyframes(cleanCss);
    for (const removed of ['studio-glow-pulse', 'laptop-agent-pulse', 'phone-agent-pulse']) {
      assert.ok(!keyframes.has(removed), `frame-backdrop.css must not reintroduce infinite @keyframes ${removed}`);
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
    assert.doesNotMatch(studioGlow, /\banimation\s*:/, '.studio-glow must stay static');

    const studioGlowWorking = extractRuleBlock(cleanCss, '.studio-glow.agent-working');
    assert.doesNotMatch(studioGlowWorking, /\bfilter\s*:\s*blur/, '.studio-glow.agent-working must not use filter: blur');
    assert.doesNotMatch(studioGlowWorking, /\bopacity\s*:[^;]*!important/, 'opacity must not be pinned with !important');
    assert.doesNotMatch(studioGlowWorking, /\banimation\s*:/, '.studio-glow.agent-working must stay static');
    assert.doesNotMatch(studioGlowWorking, /\bwill-change\s*:/);
    assert.match(studioGlowWorking, /\bradial-gradient\(/, '.studio-glow.agent-working renders soft static radial gradient');

    const laptopLid = extractRuleBlock(cleanCss, '.laptop-lid');
    assert.match(laptopLid, /\boverflow:\s*visible\s*;/, '.laptop-lid must not clip outer glow');
    const laptopWorking = extractRuleBlock(cleanCss, '.laptop-mockup.agent-working .laptop-lid');
    assert.match(laptopWorking, /\bbox-shadow:/);
    assert.doesNotMatch(laptopWorking, /\banimation\s*:/, '.laptop-lid must not run keyframe animation');
    assert.doesNotMatch(laptopWorking, /\bwill-change\s*:/);

    const phoneBody = extractRuleBlock(cleanCss, '.phone-body');
    assert.match(phoneBody, /\boverflow:\s*visible\s*;/, '.phone-body must not clip outer glow');
    const phoneWorking = extractRuleBlock(cleanCss, '.phone-mockup.agent-working .phone-body');
    assert.match(phoneWorking, /\bbox-shadow:/);
    assert.doesNotMatch(phoneWorking, /\banimation\s*:/, '.phone-body must not run keyframe animation');
    assert.doesNotMatch(phoneWorking, /\bwill-change\s*:/);

    const reducedMotionMatch = cleanCss.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{/);
    assert.ok(reducedMotionMatch, 'frame-backdrop.css must declare @media (prefers-reduced-motion: reduce)');
    const rmOpen = reducedMotionMatch.index + reducedMotionMatch[0].length - 1;
    const rmBody = cleanCss.slice(rmOpen + 1, findMatchingBrace(cleanCss, rmOpen));
    assert.match(rmBody, /\banimation-name:\s*none\s*!important\s*;/);
    assert.ok(cleanCss.includes('body.af-quiet *'), 'frame-backdrop.css must preserve unfocused-window quiet mode');
  });

  it('agent-browser.ts uses a static radial-gradient cursor halo and keeps antifan_pulse_ring compositor-only', () => {
    const tsPath = path.join(ROOT, 'src/main/browser/agent-browser.ts');
    const source = fs.readFileSync(tsPath, 'utf8');
    const keyframes = extractKeyframes(stripCssComments(source));

    assert.ok(!keyframes.has('antifan_cursor_glow'), 'agent-browser.ts must not reintroduce infinite @keyframes antifan_cursor_glow');
    assert.ok(keyframes.has('antifan_pulse_ring'), 'agent-browser.ts must define @keyframes antifan_pulse_ring');
    for (const [name, props] of keyframes.entries()) {
      assert.ok(props.length > 0);
      for (const prop of props) {
        assert.ok(
          COMPOSITOR_ONLY_PROPS.has(prop),
          `agent-browser.ts @keyframes ${name} must animate only transform/opacity, found "${prop}"`
        );
      }
    }

    assert.match(source, /background:radial-gradient\(circle,rgba\(0,240,255,/, 'cursor halo must render as a static radial gradient');
    assert.doesNotMatch(source, /animation:\s*antifan_cursor_glow\b/, 'cursor halo must not run infinite glow animation');
    assert.match(source, /@media\s*\(prefers-reduced-motion:\s*reduce\)/, 'agent-browser.ts must honor prefers-reduced-motion');
  });

  it('toolbar.css avoids heavy backdrop-filter blurs (>=12px or saturate) and adds no extra outline rules beyond existing focus-visible', () => {
    const rawCss = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'toolbar.css'), 'utf8');
    const toolbarCss = stripCssComments(rawCss);
    const backdropMatches = [...toolbarCss.matchAll(/(?:^|[;\s{])(?:-webkit-)?backdrop-filter:\s*([^;]+);/gi)];
    for (const m of backdropMatches) {
      const val = m[1] || '';
      assert.doesNotMatch(val, /saturate\(/i, `heavy saturate backdrop-filter forbidden: ${val}`);
      const blur = /blur\((\d+(?:\.\d+)?)px\)/i.exec(val);
      if (blur) {
        assert.ok(Number(blur[1]) < 12, `backdrop-filter blur must stay < 12px, got ${blur[0]}`);
      }
    }
    const nonNoneOutlines = [...toolbarCss.matchAll(/(?:^|[;\s{])outline\s*:\s*([^;]+);/gi)]
      .map((m) => (m[1] || '').trim().toLowerCase())
      .filter((val) => val !== 'none' && val !== '0' && val !== '0px');
    assert.ok(nonNoneOutlines.length <= 2, `unexpected extra CSS outline rules in toolbar.css: ${nonNoneOutlines.join(' | ')}`);
  });
});
