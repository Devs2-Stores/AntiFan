#!/usr/bin/env node
// The operator CLI does not run arbitrary programs, start workers or change a
// customer system. All execution goes through leader-job assess and dispatch.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { intake, readCase, touch } from './autonomy-cases.mjs';
import { digestReport, caseVerdict, reconcileSchedule } from './autonomy-report.mjs';
import { autonomyRoot, localJson, ownerDocument, actorFromMain } from './autonomy-host.mjs';
import { describeAction } from './autonomy-local.mjs';
import { scorePilot } from './autonomy-pilot.mjs';
import { shiftCommand, reconcile, claim } from './autonomy-shift.mjs';

const usage = {
  intake: 'spec', touch: 'case-key event', digest: 'as-of', verdict: 'case-key as-of',
  describe: 'workspace plan', schedule: 'export', 'pilot-summary': 'policy protocol as-of',
  shift: 'spec', next: 'shift', notify: 'shift', hold: 'shift', resume: 'shift decision',
  reconcile: 'case-key', claim: 'case-key expected-epoch',
};

function cutoff(value) {
  if (value === undefined) return Date.now();
  const at = Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
      !Number.isSafeInteger(at) || at < 1 || at > Date.now()) throw new Error('Expected past ISO time with timezone');
  return at;
}

async function execute(cmd, args) {
  if (cmd === '--help' || cmd === 'help') return { commands: usage, optional: ['as-of'] };
  if (!Object.hasOwn(usage, cmd)) throw new Error('Unknown command; see --help');
  const names = usage[cmd].split(' ');
  const options = Object.fromEntries(names.map(k => [k, { type: 'string' }]));
  const { values: f, tokens } = parseArgs({ args, options, tokens: true });
  if (tokens.length !== Object.keys(f).length || names.some(k => k !== 'as-of' && !f[k])) throw new Error(`Expected ${usage[cmd]}`);
  const root = autonomyRoot();
  const key = f['case-key'];
  const asOf = cutoff(f['as-of']);
  switch (cmd) {
    case 'describe': return describeAction(path.resolve(f.workspace), localJson(f.plan));
    case 'intake': {
      const spec = localJson(f.spec);
      if (!spec.requiredChecks?.every(c => spec.source === 'adhoc' ? c.checkId === 'adhoc'
        : ['storefront', 'sheet', 'dashboard'].includes(c.checkId))) throw new Error('Unsupported acceptance criteria');
      const result = intake(root, spec);
      const marker = path.join(root, 'observe-main');
      try { fs.writeFileSync(marker, '', { flag: 'wx', mode: 0o600 }); } catch (error) {
        if (error.code !== 'EEXIST' || !fs.lstatSync(marker).isFile()) throw error;
      }
      return result;
    }
    case 'touch': {
      const event = ownerDocument(root, f.event, 'touch', key);
      const saved = touch(root, key, event);
      return { caseKey: key, eventId: saved.eventId, recordedAt: saved.recordedAt,
        ...(saved.kind === 'safety' || saved.costMicros > 0 ? { next: 'hold', alert: 'owner-review-required' } : {}) };
    }
    case 'digest': return digestReport(asOf);
    case 'schedule': return { slots: reconcileSchedule(f.export) };
    case 'verdict': return { ...caseVerdict(key, asOf), asOf, scope: 'internal-only' };
    case 'pilot-summary': {
      const protocol = ownerDocument(root, f.protocol, 'protocol', f.policy);
      if (protocol.policyId !== f.policy) throw new Error('Policy mismatch');
      const report = digestReport(asOf);
      // Reopening retracts today's delivery, but its first acceptance must still
      // be counted in the denominator for the 48-hour follow-up.
      const rows = report.rows.map(row => row.firstQualifiedAt
        ? { ...row, verdict: 'accepted', qualifiedAt: row.firstQualifiedAt } : row);
      return { ...scorePilot(rows, protocol, asOf), asOf, learning: report.learning, opportunity: report.opportunity };
    }
    case 'reconcile': return reconcile(root, readCase(root, key));
    case 'claim': return claim(root, readCase(root, key), Number(f['expected-epoch']));
    default: return shiftCommand(root, cmd, f, actorFromMain(root));
  }
}

try {
  const result = await execute(process.argv[2], process.argv.slice(3));
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.ok === false) process.exitCode = 4;
} catch (error) {
  // Parser errors can echo arbitrary data from the input, or a private path.
  const message = error instanceof SyntaxError || error.code || error instanceof TypeError ? 'Unreadable input or unavailable state' : error.message;
  process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
  process.exitCode = 2;
}
