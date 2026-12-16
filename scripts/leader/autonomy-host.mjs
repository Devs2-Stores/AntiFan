// Runtime boundary for the opt-in ledger. Main's data/config directories and the
// installed CLI belong to the operator. No keys, URLs or commands come from jobs.
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import queue from '../lib/spawn-queue.cjs';
import { defaultDirs, readRegistry } from './fleet-watch.mjs';

export const digest = data => createHash('sha256').update(data).digest('hex');
export const autonomyRoot = (env = process.env) => path.resolve(defaultDirs(env).ledgerDir, 'autonomy');
const terminalId = /^[\w-]{1,128}$/;
const fresh = (at, now) => Number.isSafeInteger(at) && at <= now && now - at <= 90_000;

export function localBytes(file, limit = 1_048_576) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > limit) throw new Error('Expected a bounded regular file');
  return fs.readFileSync(file);
}
export const localJson = file => JSON.parse(localBytes(file).toString('utf8'));

// The owner signs the exact UTF-8 file offline. Bind the operation AND subject;
// event IDs, shift IDs and resume decision refs enforce replay rules in the ledger.
export function ownerDocument(root, file, operation, subject) {
  const bytes = localBytes(file);
  const publicKey = createPublicKey(localBytes(path.resolve(root, '../../config/autonomy-owner.pub'), 4096));
  if (publicKey.asymmetricKeyType !== 'ed25519' || !verify(null, bytes, publicKey, localBytes(`${file}.sig`, 64))) {
    throw new Error('Owner signature required');
  }
  const doc = JSON.parse(bytes.toString('utf8'));
  if (doc.operation !== operation || doc.subject !== subject || !doc.payload || typeof doc.payload !== 'object') {
    throw new Error('Decision does not cover this operation and subject');
  }
  return doc.payload;
}

export function readHost(root, now = Date.now()) {
  const host = localJson(path.join(root, 'main.json'));
  if (host.schema !== 1 || !fresh(host.observedAt, now) || !Number.isSafeInteger(host.pid) || host.pid < 1 ||
      !Array.isArray(host.leaders) || new Set(host.leaders.map(l => l.terminal)).size !== host.leaders.length) {
    throw new Error('No fresh Main observation');
  }
  process.kill(host.pid, 0); // existence probe only
  return host;
}

// No environment variable or handoff argument proves which pane ran the CLI.
// Reject a recycled parent PID if its creation postdates its supposed child.
function ancestors() {
  if (process.platform === 'win32') {
    const script = `$ErrorActionPreference='Stop'; $p=${process.pid}; $child=$null;
      for($i=0;$i -lt 32 -and $p -gt 0;$i++) {
        $row=Get-CimInstance Win32_Process -Filter "ProcessId=$p" -Property ProcessId,ParentProcessId,CreationDate;
        if(!$row -or !$row.CreationDate -or ($child -and $row.CreationDate -gt $child)){break};
        if($i -gt 0){Write-Output $row.ProcessId}; $child=$row.CreationDate; $p=$row.ParentProcessId
      }`;
    const out = execFileSync(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    return out.trim().split(/\s+/).map(Number);
  }
  const parents = [];
  for (let pid = process.ppid; pid > 1 && parents.length < 32;) {
    parents.push(pid);
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    pid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
  }
  return parents;
}

export function actorFromMain(root, env = process.env, now = Date.now()) {
  const host = readHost(root, now);
  const terminal = env.ANTIFAN_TERMINAL_SESSION_ID;
  const pane = host.leaders.find(l => l.terminal === terminal);
  const dirs = defaultDirs(env);
  const registry = readRegistry(dirs.configDir);
  if (!pane || pane.state !== 'live' || !terminalId.test(terminal) || !pane.ompSessionId || !pane.projectId ||
      pane.ownerKey !== `project:${pane.projectId}` || !Array.isArray(registry?.leaders) ||
      !registry.leaders.includes(terminal) || registry.workers?.[terminal]) throw new Error('Verified Leader required');
  const run = localJson(path.join(dirs.runsDir, `${terminal}.json`));
  const workspace = fs.realpathSync.native(pane.workspacePath);
  if (run.schema !== 1 || run.terminalSessionId !== terminal || run.ompSessionId !== pane.ompSessionId ||
      run.pid !== pane.pid || !['running', 'idle', 'waiting_user'].includes(run.state) || !fresh(run.updatedAt, now) ||
      fs.realpathSync.native(run.cwd) !== workspace) throw new Error('Leader run or project changed');
  const direct = pane.pid === process.ppid && pane.shellPid === process.ppid;
  const chain = direct ? [process.ppid] : ancestors();
  const at = chain.indexOf(pane.pid);
  if (at < 0 || chain.indexOf(pane.shellPid) < at || process.ppid !== chain[0]) throw new Error('Foreign Leader process');
  const actor = { terminal, ompSessionId: run.ompSessionId, projectId: pane.projectId };
  return { actor, workspace, host };
}

// The dashboard's best-effort queue snapshot intentionally treats parse errors as
// empty. Transfer needs positive evidence that no ticket can still run.
export function pendingTickets(env = process.env) {
  const file = queue.queueFileOf({ queueDir: path.join(path.dirname(defaultDirs(env).runsDir), 'spawn-queue') });
  let state;
  try { state = localJson(file); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  if (!Array.isArray(state?.tickets) || state.tickets.some(t => !['queued', 'spawning', 'spawned', 'done', 'failed', 'cancelled', 'expired'].includes(t?.status))) {
    throw new Error('Unrecognized queue state');
  }
  return state.tickets.filter(t => t.status === 'queued' || t.status === 'spawning');
}
