/**
 * The idle MCP sessions `scripts/antifan-restart.ps1` reports (and asks the app to release) before a
 * clean quit.
 *
 * The report is read from `control-plane-v2\attachments-v1.jsonl` and the invocation journal the
 * control plane persists, so this file drives the script itself against fixture data roots in
 * `%TEMP%`: `-ReportIdleOnly` prints the section and exits before the app is touched, `-DryRun`
 * prints it alongside the other guards and sends nothing. What is asserted: an attachment idle past
 * the window is listed for release, one whose last call is newer than the window (however old its
 * issue time) or that has a call in flight is kept, `-IdleAttachmentMinutes 0` disables the whole
 * thing, a bad value exits 2, and the `-Force` / guard structure of the script is unchanged.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const script = path.join(repo, 'scripts', 'antifan-restart.ps1');
const MIN = 60_000;
const HOUR = 60 * MIN;

let tmp = '';

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-idle-release-script-')));
});

after(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

/** One registry frame as the registry journals it: the record plus its authority revisions. */
function attachmentFrame(id, { backendId = 'mcp', issuedAt, tabId, boundPid, state = 'active' }) {
  const record = { id, state, backendId, issuedAt, expiresAt: Date.now() + 3 * HOUR, tabId, boundPid };
  return JSON.stringify({ formatVersion: 1, record, revisions: [{ issuedAt }] });
}

function dataRoot(name, attachments, invocations = {}) {
  const root = path.join(tmp, name);
  const cp = path.join(root, 'control-plane-v2');
  fs.mkdirSync(path.join(cp, 'invocations'), { recursive: true });
  fs.writeFileSync(path.join(cp, 'attachments-v1.jsonl'), attachments.join('\n') + '\n');
  for (const [id, frames] of Object.entries(invocations)) {
    fs.writeFileSync(path.join(cp, 'invocations', `${id}.jsonl`), frames.map((f) => JSON.stringify(f)).join('\n') + '\n');
  }
  return root;
}

function run(args) {
  const result = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 120_000,
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

function fixture(name) {
  const now = Date.now();
  const long = now - 3 * HOUR;
  return dataRoot(
    name,
    [
      attachmentFrame('attachment-idle', { issuedAt: long, tabId: 'tab-idle', boundPid: 4242 }),
      attachmentFrame('attachment-recent', { issuedAt: long, tabId: 'tab-recent', boundPid: 4343 }),
      attachmentFrame('attachment-busy', { issuedAt: long, tabId: 'tab-busy', boundPid: 4444 }),
    ],
    {
      'attachment-idle': [{ idempotencyKey: 'a', state: 'succeeded', createdAt: long + MIN, settledAt: long + 2 * MIN }],
      'attachment-recent': [{ idempotencyKey: 'b', state: 'succeeded', createdAt: now - 3 * MIN, settledAt: now - 2 * MIN }],
      'attachment-busy': [{ idempotencyKey: 'c', state: 'in_progress', createdAt: long + MIN }],
    }
  );
}

describe('antifan-restart idle MCP session report', () => {
  it('lists the idle session for release and keeps the recent and the busy one', () => {
    const { status, out } = run(['-ReportIdleOnly', '-DataRoot', fixture('report')]);
    assert.equal(status, 0, out);
    assert.match(out, /idle MCP sessions to release \(idle >= 10 min, no call in flight\): 1; kept: 2/);
    assert.match(out, /RELEASE attachmentId=attachment-idle backendId=mcp tabId=tab-idle ownerPid=4242 idleMin=\d+/);
    assert.match(out, /idleSec=\d+/);
    assert.match(out, /KEEP\s+attachmentId=attachment-recent .*reason=recent-activity/);
    assert.match(out, /KEEP\s+attachmentId=attachment-busy .*reason=in-flight/);
    assert.doesNotMatch(out, /RELEASE attachmentId=attachment-(recent|busy)/);
  });

  it('honours a custom window', () => {
    // recent activity is ~2 min old, so a 1 minute window releases it too.
    const { status, out } = run(['-ReportIdleOnly', '-IdleAttachmentMinutes', '1', '-DataRoot', fixture('custom')]);
    assert.equal(status, 0, out);
    assert.match(out, /: 2; kept: 1/);
    assert.match(out, /RELEASE attachmentId=attachment-recent/);
  });

  it('reports 0 when nothing is idle', () => {
    const root = dataRoot('none', [attachmentFrame('attachment-new', { issuedAt: Date.now() - MIN, tabId: 't', boundPid: 1 })]);
    const { status, out } = run(['-ReportIdleOnly', '-DataRoot', root]);
    assert.equal(status, 0, out);
    assert.match(out, /: 0; kept: 1/);
  });

  it('is disabled by -IdleAttachmentMinutes 0', () => {
    const { status, out } = run(['-ReportIdleOnly', '-IdleAttachmentMinutes', '0', '-DataRoot', fixture('off')]);
    assert.equal(status, 0, out);
    assert.match(out, /release disabled/);
    assert.doesNotMatch(out, /RELEASE attachmentId/);
  });

  it('rejects an invalid window with exit 2', () => {
    for (const bad of ['20000', '0.0001']) {
      const { status, out } = run(['-ReportIdleOnly', '-IdleAttachmentMinutes', bad, '-DataRoot', fixture('bad')]);
      assert.equal(status, 2, `${bad}: ${out}`);
      assert.match(out, /INVALID_IDLE_ATTACHMENT_MINUTES/);
    }
  });

  it('-DryRun prints the same section, sends nothing and leaves the fixture untouched', () => {
    const root = fixture('dry');
    const journal = path.join(root, 'control-plane-v2', 'attachments-v1.jsonl');
    const before = fs.readFileSync(journal, 'utf8');
    const { out } = run(['-DryRun', '-AllowStale', '-IgnoreEngageSession', '-DataRoot', root]);
    assert.match(out, /idle MCP sessions to release \(idle >= 10 min, no call in flight\): 1; kept: 2/);
    assert.match(out, /RELEASE attachmentId=attachment-idle/);
    assert.match(out, /^graceful quit flags: --antifan-quit-request --antifan-quit-restart --antifan-quit-idle-minutes=10$/m);
    assert.doesNotMatch(out, /quit request sent|QUIT_REQUESTED/i);
    assert.equal(fs.readFileSync(journal, 'utf8'), before);
  });

  it('does not list a released attachment whose journal frames use another key order', () => {
    const t = Date.now() - 3 * HOUR;
    const first = `{"revisions":[{"issuedAt":${t}}],"record":{"state":"active","backendId":"mcp","id":"attachment-flip","issuedAt":${t},"expiresAt":${Date.now() + HOUR}},"formatVersion":1}`;
    const second = `{"formatVersion":1,"record":{"id":"attachment-flip","issuedAt":${t},"backendId":"mcp","state":"revoked","expiresAt":${Date.now() + HOUR}},"revisions":[]}`;
    const root = dataRoot('flip', [first, second]);
    const { status, out } = run(['-ReportIdleOnly', '-DataRoot', root]);
    assert.equal(status, 0, out);
    assert.match(out, /: 0; kept: 0/);
    assert.doesNotMatch(out, /RELEASE attachmentId=/);
  });

  it('answers unknown, not 0, when an attachment journal line is truncated or malformed', () => {
    const good = attachmentFrame('attachment-ok', { issuedAt: Date.now() - 3 * HOUR, tabId: 't', boundPid: 1 });
    for (const [name, bad] of [
      ['trunc', good.slice(0, 40)],
      ['noversion', '{"record":{"id":"a","state":"active"}}'],
      ['norecord', '{"formatVersion":1}'],
      ['nostate', '{"formatVersion":1,"record":{"id":"a"}}'],
      ['noid', '{"formatVersion":1,"record":{"state":"active"}}'],
    ]) {
      const { status, out } = run(['-ReportIdleOnly', '-DataRoot', dataRoot(`bad-${name}`, [good, bad])]);
      assert.equal(status, 0, `${name}: ${out}`);
      assert.match(out, /idle MCP sessions: unknown \(unreadable attachment frame at line 2/, name);
      assert.doesNotMatch(out, /RELEASE attachmentId=|: 0; kept: 0/, name);
    }
  });

  it('keeps a session whose invocation journal has a corrupt line (activity-unreadable)', () => {
    const t = Date.now() - 3 * HOUR;
    const root = dataRoot('inv-corrupt', [attachmentFrame('attachment-x', { issuedAt: t, tabId: 'tab-x', boundPid: 9 })]);
    fs.writeFileSync(path.join(root, 'control-plane-v2', 'invocations', 'attachment-x.jsonl'), '{"idempotencyKey":"a","state":"succ\n');
    const { status, out } = run(['-ReportIdleOnly', '-DataRoot', root]);
    assert.equal(status, 0, out);
    assert.match(out, /: 0; kept: 1/);
    assert.match(out, /KEEP\s+attachmentId=attachment-x .*reason=activity-unreadable/);
  });

  it('keeps a session whose attachment record has no usable issuedAt', () => {
    const record = (issuedAt) => JSON.stringify({ formatVersion: 1, record: { id: 'attachment-n', state: 'active', backendId: 'mcp', issuedAt, expiresAt: Date.now() + HOUR }, revisions: [] });
    for (const issuedAt of [null, 0, 'soon']) {
      const { out } = run(['-ReportIdleOnly', '-DataRoot', dataRoot(`noissued-${issuedAt}`, [record(issuedAt)])]);
      assert.match(out, /: 0; kept: 1/, String(issuedAt));
      assert.match(out, /reason=activity-unreadable/, String(issuedAt));
    }
  });

  it('does not overflow Int32 for a session idle longer than 25 days', () => {
    const t = Date.now() - 40 * 24 * HOUR;
    const root = dataRoot('ancient', [attachmentFrame('attachment-old', { issuedAt: t, tabId: 'tab-old', boundPid: 7 })]);
    const { status, out } = run(['-ReportIdleOnly', '-DataRoot', root]);
    assert.equal(status, 0, out);
    assert.match(out, /: 1; kept: 0/);
    // The report is measured after the script boots, so allow the PowerShell start-up time on top of exactly 40 days.
    const m = /RELEASE attachmentId=attachment-old .*idleMin=([\d.]+) idleSec=(\d+)/.exec(out);
    assert.ok(m, out);
    const idleSec = Number(m[2]);
    assert.ok(idleSec >= 40 * 24 * 3600 && idleSec < 40 * 24 * 3600 + 120, `idleSec=${idleSec}`);
    assert.ok(Math.abs(Number(m[1]) - idleSec / 60) < 1, `idleMin=${m[1]}`);
  });
});

describe('antifan-restart guard structure is unchanged', () => {
  const text = fs.readFileSync(script, 'utf8');

  it('keeps every guard code', () => {
    for (const code of ['BUILD_STALE', 'ENGAGE_SESSION_ACTIVE', 'MAIN_IS_ANCESTOR']) assert.ok(text.includes(code), code);
  });

  it('reaches Stop-Process only after the graceful quit failed and the -Force gate passed', () => {
    const stops = [...text.matchAll(/^\s*Stop-Process\b.*$/gm)].filter((m) => !m[0].trim().startsWith('#'));
    assert.equal(stops.length, 1, 'exactly one Stop-Process');
    const stopAt = stops[0].index;
    const gate = text.indexOf('if (-not $Force) {');
    const sendAt = text.indexOf('$quitCmd =');
    assert.ok(sendAt > 0 && gate > sendAt && stopAt > gate, 'quit request, then the -Force gate, then Stop-Process');
    const gateBlock = text.slice(gate, text.indexOf('Write-Output "QUIT_TIMEOUT', gate));
    assert.match(gateBlock, /QUIT_NOT_COMPLETED/);
    assert.match(gateBlock, /exit 1/);
  });

  it('sends the previewed graceful restart flags, never a force request', () => {
    assert.match(text, /\$quitCmd = .*\$quitFlags"/);
    assert.doesNotMatch(text, /--antifan-force-quit-request/);
    assert.match(text, /\$idleQuitArg = if \(\$IdleAttachmentMinutes -gt 0\)/);
  });
});
