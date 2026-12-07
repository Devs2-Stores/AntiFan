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

  it('keeps the rename error selector and the af-quiet animation pause rule', () => {
    assert.match(CSS, /\.project-open-row-rename-input\.is-error\b/);
    assert.match(CSS, /body\.af-quiet\s+\*[\s\S]*animation-play-state:\s*paused\s*!important/);
  });
});
