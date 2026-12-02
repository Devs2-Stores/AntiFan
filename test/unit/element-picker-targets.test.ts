import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { buildAnnotationTargetMenu } from '../../src/main/browser/element-picker';

const groupedSessions = [
  { id: 's-a1', name: 'Terminal 1', cwd: 'E:\\Work\\mn-bakery', folderKey: 'e:\\work\\mn-bakery', folderLabel: 'mn-bakery', displayLabel: 'mn-bakery · 1' },
  { id: 's-b1', name: 'Terminal 2', cwd: 'E:\\Work\\f1genz', folderKey: 'e:\\work\\f1genz', folderLabel: 'f1genz', displayLabel: 'f1genz · 1' },
  { id: 's-a2', name: 'Terminal 3', cwd: 'E:\\Work\\mn-bakery', folderKey: 'e:\\work\\mn-bakery', folderLabel: 'mn-bakery', displayLabel: 'mn-bakery · 2' },
];

describe('buildAnnotationTargetMenu', () => {
  it('offers no auto entry and groups sessions by folderKey', () => {
    const menu = buildAnnotationTargetMenu(groupedSessions, undefined);
    assert.deepEqual(menu.options, [], 'every session here carries a folder, so nothing is flat');
    assert.ok(
      [...menu.options, ...menu.groups.flatMap((g) => g.options)].every((o) => o.value !== 'auto'),
      'the URL-routed auto entry is gone',
    );
    assert.equal(menu.groups.length, 2);
    assert.deepEqual(
      menu.groups.map((g) => g.label),
      ['mn-bakery', 'f1genz'],
      'optgroups appear in folder first-appearance order with folderLabel as the label',
    );
    assert.deepEqual(
      menu.groups[0]!.options.map((o) => o.label),
      ['mn-bakery · 1', 'mn-bakery · 2'],
      'options use the displayLabel the hub assigns',
    );
    assert.deepEqual(
      menu.groups[1]!.options.map((o) => o.value),
      ['s-b1'],
    );
  });

  it('resolves the tab annotationSessionId as the selected option', () => {
    const menu = buildAnnotationTargetMenu(groupedSessions, 's-b1');
    assert.equal(menu.selectedValue, 's-b1');
    assert.equal(menu.groups[1]!.options[0]!.selected, true);
    assert.ok(
      !menu.options.some((o) => o.selected) && menu.groups[0]!.options.every((o) => !o.selected),
      'exactly one option is selected',
    );
  });

  it('falls back to a single ungrouped name list when no session carries a folder projection', () => {
    const menu = buildAnnotationTargetMenu(
      [
        { id: 's-1', name: 'Terminal 1', cwd: 'E:\\Work\\a' },
        { id: 's-2', name: 'Terminal 2', cwd: 'E:\\Work\\b' },
      ],
      undefined,
    );
    assert.equal(menu.groups.length, 0, 'no optgroups when folder fields are absent');
    assert.deepEqual(
      menu.options.map((o) => o.value),
      ['s-1', 's-2'],
      'single ungrouped list',
    );
    assert.deepEqual(
      menu.options.map((o) => o.label),
      ['Terminal 1', 'Terminal 2'],
      'labels fall back to the persisted name',
    );
    assert.equal(menu.selectedValue, 's-1', 'without a choice or an active terminal, the first running one is selected');
  });

  it('replaces a stale or absent choice with the window-active terminal, else the first running one', () => {
    for (const requestedId of ['deleted-session', '', undefined, 42, null, 'auto']) {
      assert.equal(buildAnnotationTargetMenu(groupedSessions, requestedId, 's-b1').selectedValue, 's-b1');
      assert.equal(buildAnnotationTargetMenu(groupedSessions, requestedId, 'gone').selectedValue, 's-a1');
    }
    assert.equal(buildAnnotationTargetMenu(groupedSessions, 's-a2', 's-b1').selectedValue, 's-a2', "the tab's own choice wins");
    const parked = groupedSessions.map((s) => ({ ...s, state: 'sleeping' }));
    assert.equal(buildAnnotationTargetMenu(parked, undefined, 's-a1').selectedValue, '', 'nothing running selects nothing');
  });

  it('keeps folder-less sessions flat while grouped ones form optgroups', () => {
    const menu = buildAnnotationTargetMenu(
      [
        { id: 's-lone', name: 'Loose', cwd: 'E:\\tmp' },
        groupedSessions[0],
        groupedSessions[1],
      ],
      's-lone',
    );
    assert.equal(menu.groups.length, 2);
    assert.deepEqual(
      menu.options.map((o) => o.value),
      ['s-lone'],
    );
    assert.equal(menu.selectedValue, 's-lone');
    assert.equal(menu.options[0]!.selected, true);
  });
});
