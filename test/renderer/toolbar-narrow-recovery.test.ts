/**
 * Narrow-window recovery: every toolbar control the width rungs hide by id must stay reachable
 * from the ⋮ menu, and the menu item must appear from the rung that hides the control.
 * Static proof over toolbar.html + toolbar.css; no DOM needed.
 */
import { test } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';

const RENDERER_DIR = (() => {
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    for (const candidate of [path.join(dir, '.compiled', 'src', 'renderer'), path.join(dir, 'src', 'renderer')]) {
      if (fs.existsSync(path.join(candidate, 'toolbar.html'))) return candidate;
    }
    dir = path.dirname(dir);
  }
  throw new Error('renderer dir not found');
})();

const html = fs.readFileSync(path.join(RENDERER_DIR, 'toolbar.html'), 'utf8');
const css = fs.readFileSync(path.join(RENDERER_DIR, 'toolbar.css'), 'utf8');

/** `@media (max-width: N)` blocks (one nesting level) → ids hidden with display:none. */
function hiddenIdsByRung(): Map<string, number> {
  const hidden = new Map<string, number>();
  const re = /@media \(max-width: (\d+)px\) \{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css))) {
    let depth = 1;
    let i = re.lastIndex;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') depth--;
      i++;
    }
    const body = css.slice(re.lastIndex, i - 1);
    const rule = /([^{}]+)\{([^{}]*)\}/g;
    let r: RegExpExecArray | null;
    while ((r = rule.exec(body))) {
      if (!/display:\s*none/.test(r[2] ?? '')) continue;
      for (const sel of (r[1] ?? '').split(',')) {
        const id = /^\s*#([A-Za-z0-9_-]+)\s*$/.exec(sel)?.[1];
        if (id) hidden.set(id, Math.max(hidden.get(id) ?? 0, Number(m[1])));
      }
    }
  }
  return hidden;
}

// Controls reachable through a differently-keyed always-present menu item.
const ALWAYS_IN_MENU: Record<string, string> = {
  btnQuickInspect: 'menuItemQuickInspect',
  btnFontFinder: 'menuItemFontFinder',
};

test('every control hidden by id at a width rung has a ⋮ menu recovery item', () => {
  const hidden = hiddenIdsByRung();
  assert.ok(hidden.size > 0, 'expected the width rungs to hide at least one control by id');
  for (const [id, rung] of hidden) {
    if (!new RegExp(`id="${id}"`).test(html)) continue; // selector for a control this chrome does not render
    const alwaysId = ALWAYS_IN_MENU[id];
    if (alwaysId) {
      assert.ok(html.includes(`id="${alwaysId}"`), `${id} hidden but ${alwaysId} missing from the menu`);
      continue;
    }
    const item = new RegExp(`data-compact-from="(\\d+)"\\s+data-click-target="${id}"`).exec(html);
    assert.ok(item, `${id} is hidden at <=${rung}px but has no data-click-target menu item`);
    assert.ok(Number(item[1]) >= rung, `${id} menu item appears from ${item[1]}px, later than the ${rung}px rung that hides it`);
  }
});

test('every data-click-target resolves to a real element id', () => {
  for (const m of html.matchAll(/data-click-target="([^"]+)"/g)) {
    assert.ok(new RegExp(`id="${m[1]}"`).test(html), `menu item targets missing #${m[1]}`);
  }
});

test('the hidden zoom steppers and profile chip keep a menu path', () => {
  assert.match(html, /data-click-target="btnZoomInPop"/);
  assert.match(html, /data-click-target="btnZoomOutPop"/);
  assert.match(html, /data-click-target="zoomLabel"/);
  assert.match(html, /id="menuItemSyncProfile"/);
});

test('tab search has a menu accelerator wired through host, preload and toolbar', () => {
  let root = __dirname;
  while (!fs.existsSync(path.join(root, 'src', 'main', 'browser', 'app-menu.ts'))) {
    const parent = path.dirname(root);
    assert.notStrictEqual(parent, root, 'repo root not found');
    root = parent;
  }
  const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');
  assert.match(read('src/main/browser/app-menu.ts'), /accelerator: 'CmdOrCtrl\+Shift\+A',\s*click: [^\n]*openTabSearch\(\)/);
  assert.match(read('src/main/browser/native-tab-host.ts'), /antifan:open-tab-search/);
  assert.match(read('src/preload/toolbar-preload.ts'), /onOpenTabSearch[\s\S]*antifan:open-tab-search/);
  assert.match(read('src/renderer/toolbar.ts'), /api\.onOpenTabSearch\(/);
});
