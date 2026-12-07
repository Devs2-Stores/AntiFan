/**
 * Spawn RAM Gate hook — user-scope OMP pre-hook for subagent spawns (`task` tool).
 *
 * Pure ESM (zero CJS/native imports) so `scripts/install-omp-hooks.mjs` bundles it into
 * a self-contained ESM default-export factory loadable directly by OMP/Bun and Node ESM.
 *
 * Enforces the same contract as `scripts/lib/machine-pressure-probe.cjs` and
 * `scripts/lib/spawn-queue.cjs`:
 * - Hard >= 2048 MB untouched physical RAM reserve floor (`HARD_RESERVE_FLOOR_MB = 2048`)
 *   that cannot be lowered via env or `config/spawn-gate.json`.
 * - `subagent` estimated RAM footprint (default 300 MB -> needs >= 2348 MB free plus any
 *   in-flight ramp-up reservations recorded in `runtime/spawn-queue/queue.json`).
 * - Commit/pagefile headroom from fresh `runtime/commit-pressure.json` (<= 60 s).
 * - Fast 2-sample CPU busy % + event-loop lag in one 100 ms tick (< 300 ms).
 * - FIFO fairness: refuses to jump ahead of pending tickets in `runtime/spawn-queue/queue.json`.
 * - Optional bounded in-hook wait (`ANTIFAN_SUBAGENT_WAIT_MS`, capped at 60 000 ms).
 * - Never leaves unexecutable orphan tickets in `queue.json` and fails OPEN on internal errors.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createHeavySlotRegistry,
  evaluateHeavyCommandGate,
  releaseHeavyCommandForEvent,
  releaseHeavyCommandsForSession,
} from "./heavy-cmd-gate";

export * from "./heavy-cmd-gate";

export const SPAWN_RAM_GATE_CODES = {
  RAM_PRESSURE: "REFUSED_SPAWN_RAM_PRESSURE",
} as const;

export const SUBAGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "task",
  "invoke_subagent",
  "subagent",
  "spawn_subagent",
]);

export const HARD_RESERVE_FLOOR_MB = 2048;
export const DEFAULT_SUBAGENT_ESTIMATE_MB = 300;
export const DEFAULT_MAX_CPU_PCT = 90;
export const DEFAULT_MAX_LAG_MS = 250;
export const DEFAULT_SAMPLE_MS = 100;
export const COMMIT_FRESH_MS = 60_000;
export const MIB = 1024 * 1024;

export const ENV_SUBAGENT_WAIT_MS = "ANTIFAN_SUBAGENT_WAIT_MS";
export const ENV_SUBAGENT_POLL_MS = "ANTIFAN_SUBAGENT_POLL_MS";
export const ENV_TEST_OVERRIDE = "ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE";
export const MAX_SUBAGENT_WAIT_MS = 60_000;
export const DEFAULT_SUBAGENT_POLL_MS = 2_000;

export interface SpawnGateHookEvent {
  toolName?: unknown;
  name?: unknown;
  toolCallId?: unknown;
  input?: unknown;
  args?: unknown;
}

export interface SpawnGateHookDecision {
  block: true;
  reason: string;
}

export interface SpawnGatePi {
  on(
    event: "tool_call" | "tool_result" | "before_agent_start" | "turn_end" | "agent_end" | "session_shutdown",
    handler: (
      event: SpawnGateHookEvent,
      ctx?: unknown,
    ) => Promise<SpawnGateHookDecision | undefined> | SpawnGateHookDecision | undefined,
  ): void;
}

export interface QueueSnapshotLite {
  totalPending: number;
  inFlightReservedMb: number;
  pending: Array<{ ticketId: string; kind: string; source: string }>;
}

export interface EvaluateSubagentGateOptions {
  env?: NodeJS.ProcessEnv;
  waitMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  probe?: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readQueueSnapshot?: (opts: Record<string, unknown>) => QueueSnapshotLite;
}

function canonicalSubagentTool(event: SpawnGateHookEvent): string {
  return String(event?.toolName ?? event?.name ?? "")
    .trim()
    .toLowerCase();
}

export function isSubagentSpawnTool(event: SpawnGateHookEvent): boolean {
  return SUBAGENT_TOOL_NAMES.has(canonicalSubagentTool(event));
}

function resolveDataRoot(env: NodeJS.ProcessEnv): string {
  const fromEnv = typeof env.ANTIFAN_DATA_ROOT === "string" ? env.ANTIFAN_DATA_ROOT.trim() : "";
  if (fromEnv) return path.resolve(fromEnv);
  if (process.platform === "win32") return "E:\\Work\\.antifan-data";
  return path.join(os.homedir(), ".antifan-data");
}

function resolveConfigDir(env: NodeJS.ProcessEnv): string {
  const fromEnv = typeof env.ANTIFAN_CONFIG_DIR === "string" ? env.ANTIFAN_CONFIG_DIR.trim() : "";
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(resolveDataRoot(env), "config");
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function readNumEnv(env: NodeJS.ProcessEnv, ...keys: string[]): number | null {
  for (const k of keys) {
    const raw = env[k];
    if (raw !== undefined && String(raw).trim() !== "") {
      const n = Number(String(raw).trim());
      if (Number.isFinite(n) && n >= 0) return n;
    }
  }
  return null;
}

function defaultReadQueueSnapshot(opts: Record<string, unknown>): QueueSnapshotLite {
  const env = (opts.env as NodeJS.ProcessEnv | undefined) ?? process.env;
  const nowFn = typeof opts.now === "function" ? (opts.now as () => number) : Date.now;
  const now = nowFn();
  const queueFile = path.join(resolveDataRoot(env), "runtime", "spawn-queue", "queue.json");
  const state = readJsonSafe(queueFile);
  if (!state) return { totalPending: 0, inFlightReservedMb: 0, pending: [] };
  const tickets = Array.isArray(state.tickets) ? (state.tickets as Array<Record<string, unknown>>) : [];
  const pending = tickets
    .filter((t) => {
      if (!t || t.status !== "queued") return false;
      const exp = typeof t.expiresAt === "number" ? t.expiresAt : null;
      return !(exp !== null && Number.isFinite(exp) && now >= exp);
    })
    .sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0))
    .map((t) => ({
      ticketId: String(t.ticketId ?? ""),
      kind: String(t.kind ?? "agy"),
      source: String(t.source ?? "unknown"),
    }));

  let inFlightReservedMb = 0;
  const recentSpawns = Array.isArray(state.recentSpawns) ? (state.recentSpawns as Array<Record<string, unknown>>) : [];
  for (const r of recentSpawns) {
    if (r && typeof r.expiresAt === "number" && r.expiresAt > now && typeof r.estimatedMb === "number" && r.estimatedMb > 0) {
      inFlightReservedMb += r.estimatedMb;
    }
  }
  for (const t of tickets) {
    if (t && t.status === "spawning" && typeof t.estimatedMb === "number" && t.estimatedMb > 0) {
      inFlightReservedMb += t.estimatedMb;
    }
  }
  return {
    totalPending: pending.length,
    inFlightReservedMb: Math.round(inFlightReservedMb),
    pending,
  };
}

function cpuLoadPct(firstCpus: os.CpuInfo[], secondCpus: os.CpuInfo[]): number | null {
  const count = Math.min(firstCpus.length, secondCpus.length);
  if (count === 0) return null;
  let totalDelta = 0;
  let idleDelta = 0;
  for (let i = 0; i < count; i++) {
    const t1 = firstCpus[i]?.times;
    const t2 = secondCpus[i]?.times;
    if (!t1 || !t2) continue;
    const keys: Array<keyof os.CpuInfo["times"]> = ["user", "nice", "sys", "idle", "irq"];
    let coreTotal = 0;
    for (const k of keys) {
      coreTotal += Math.max(0, Number(t2[k] ?? 0) - Number(t1[k] ?? 0));
    }
    totalDelta += coreTotal;
    idleDelta += Math.max(0, Number(t2.idle ?? 0) - Number(t1.idle ?? 0));
  }
  if (totalDelta <= 0) return 0;
  const busy = Math.max(0, Math.min(totalDelta, totalDelta - idleDelta));
  return Number(((busy / totalDelta) * 100).toFixed(1));
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === "function") timer.unref();
  });

async function defaultProbeSubagentPressure(opts: Record<string, unknown>): Promise<Record<string, unknown>> {
  const env = (opts.env as NodeJS.ProcessEnv | undefined) ?? process.env;
  const nowFn = typeof opts.now === "function" ? (opts.now as () => number) : Date.now;
  const inFlightReservedMb = Math.max(0, Math.round(Number(opts.inFlightReservedMb ?? 0)));

  const cfg = readJsonSafe(path.join(resolveConfigDir(env), "spawn-gate.json"));
  const cfgReserve = typeof cfg?.reserveMb === "number" && Number.isFinite(cfg.reserveMb) ? cfg.reserveMb : null;
  const envReserve = readNumEnv(env, "ANTIFAN_SPAWN_MIN_FREE_MB", "ANTIFAN_LEADER_MIN_FREE_MB");
  const rawReserveMb = envReserve ?? cfgReserve ?? HARD_RESERVE_FLOOR_MB;
  // Hard 2048 MB reserve floor cannot be lowered via env or config.
  const reserveMb = Math.max(HARD_RESERVE_FLOOR_MB, rawReserveMb);

  const cfgEstMap = cfg?.workerEstimatesMb && typeof cfg.workerEstimatesMb === "object" ? (cfg.workerEstimatesMb as Record<string, unknown>) : null;
  const estimatedMb =
    typeof cfgEstMap?.subagent === "number" && Number.isFinite(cfgEstMap.subagent) && cfgEstMap.subagent >= 0
      ? cfgEstMap.subagent
      : DEFAULT_SUBAGENT_ESTIMATE_MB;

  const envCpu = readNumEnv(env, "ANTIFAN_SPAWN_MAX_CPU", "ANTIFAN_LEADER_MAX_CPU");
  const maxCpuPct = Math.min(100, envCpu ?? (typeof cfg?.maxCpuPct === "number" ? cfg.maxCpuPct : DEFAULT_MAX_CPU_PCT));
  const envLag = readNumEnv(env, "ANTIFAN_SPAWN_MAX_LAG_MS");
  const maxLagMs = envLag ?? (typeof cfg?.maxLagMs === "number" ? cfg.maxLagMs : DEFAULT_MAX_LAG_MS);
  const envMinCommit = readNumEnv(env, "ANTIFAN_SPAWN_MIN_COMMIT_FREE_MB");
  const minCommitFreeMb = envMinCommit ?? (typeof cfg?.minCommitFreeMb === "number" ? cfg.minCommitFreeMb : 0);

  let override: Record<string, unknown> | null = null;
  const rawOverride = env[ENV_TEST_OVERRIDE];
  if (typeof rawOverride === "string" && rawOverride.trim()) {
    try {
      const parsed = JSON.parse(rawOverride);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        override = parsed as Record<string, unknown>;
      }
    } catch {
      // ignore malformed override
    }
  }

  let freeMb: number;
  let cpuPct: number | null;
  let lagMs: number | null;
  let commitFreeMb: number | null = null;
  let commitAlarmed = false;

  if (override) {
    freeMb = typeof override.freeMb === "number" ? Math.round(override.freeMb) : Math.floor(os.freemem() / MIB);
    cpuPct = typeof override.cpuPct === "number" ? Number(override.cpuPct.toFixed(1)) : null;
    lagMs = typeof override.lagMs === "number" ? Number(override.lagMs.toFixed(1)) : 0;
    commitFreeMb = typeof override.commitFreeMb === "number" ? Math.round(override.commitFreeMb) : null;
    commitAlarmed = override.commitAlarmed === true;
  } else {
    const firstCpus = os.cpus();
    const tickStart = Number(process.hrtime.bigint());
    await defaultSleep(DEFAULT_SAMPLE_MS);
    const elapsedMs = (Number(process.hrtime.bigint()) - tickStart) / 1e6;
    lagMs = Number(Math.max(0, elapsedMs - DEFAULT_SAMPLE_MS).toFixed(1));
    const secondCpus = os.cpus();
    cpuPct = cpuLoadPct(firstCpus, secondCpus);
    freeMb = Math.floor(os.freemem() / MIB);

    const commitJson = readJsonSafe(path.join(resolveDataRoot(env), "runtime", "commit-pressure.json"));
    const now = nowFn();
    if (commitJson && typeof commitJson.at === "number" && now - commitJson.at <= COMMIT_FRESH_MS) {
      if (typeof commitJson.headroomBytes === "number") {
        commitFreeMb = Math.floor(commitJson.headroomBytes / MIB);
      }
      commitAlarmed = commitJson.alarmed === true;
    }
  }

  const requiredFreeMb = reserveMb + estimatedMb + inFlightReservedMb;
  const projectedFreeAfterMb = Math.round(freeMb - estimatedMb - inFlightReservedMb);
  const reasons: string[] = [];

  if (projectedFreeAfterMb < reserveMb) {
    reasons.push(
      `free RAM ${freeMb} MB - est(subagent=${estimatedMb} MB)` +
        (inFlightReservedMb > 0 ? ` - inFlight(${inFlightReservedMb} MB)` : "") +
        ` = ${projectedFreeAfterMb} MB < ${reserveMb} MB reserve floor`,
    );
  }
  if (commitAlarmed) {
    reasons.push(`Windows commit headroom alarmed (commitFreeMb=${commitFreeMb ?? "n/a"})`);
  } else if (minCommitFreeMb > 0 && commitFreeMb !== null && commitFreeMb < minCommitFreeMb) {
    reasons.push(`commit free ${commitFreeMb} MB < ${minCommitFreeMb} MB floor`);
  }
  if (maxCpuPct < 100 && cpuPct !== null && cpuPct > maxCpuPct) {
    reasons.push(`CPU ${cpuPct.toFixed(1)}% > ${maxCpuPct}% ceiling`);
  }
  if (maxLagMs > 0 && lagMs !== null && lagMs > maxLagMs) {
    reasons.push(`event-loop lag ${lagMs.toFixed(1)} ms > ${maxLagMs} ms ceiling`);
  }

  return {
    ok: reasons.length === 0,
    freeMb,
    reserveMb,
    estimatedMb,
    inFlightReservedMb,
    requiredFreeMb,
    projectedFreeAfterMb,
    commitFreeMb,
    cpuPct,
    lagMs,
    reasons,
  };
}

function resolveBoundedWaitMs(options: EvaluateSubagentGateOptions, env: NodeJS.ProcessEnv): number {
  if (typeof options.waitMs === "number" && Number.isFinite(options.waitMs)) {
    return Math.max(0, Math.min(MAX_SUBAGENT_WAIT_MS, Math.floor(options.waitMs)));
  }
  const raw = env[ENV_SUBAGENT_WAIT_MS];
  if (raw !== undefined && String(raw).trim() !== "") {
    const parsed = Number(String(raw).trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(MAX_SUBAGENT_WAIT_MS, Math.floor(parsed));
    }
  }
  return 0;
}

function resolvePollMs(options: EvaluateSubagentGateOptions, env: NodeJS.ProcessEnv): number {
  if (typeof options.pollMs === "number" && Number.isFinite(options.pollMs) && options.pollMs >= 10) {
    return Math.floor(options.pollMs);
  }
  const raw = env[ENV_SUBAGENT_POLL_MS];
  if (raw !== undefined && String(raw).trim() !== "") {
    const parsed = Number(String(raw).trim());
    if (Number.isFinite(parsed) && parsed >= 10) return Math.floor(parsed);
  }
  return DEFAULT_SUBAGENT_POLL_MS;
}

function formatBlockReason(
  toolName: string,
  probe: Record<string, unknown>,
  reasons: string[],
  waitedMs: number,
  queuePending: number,
): string {
  const freeMb = probe.freeMb ?? "?";
  const reserveMb = probe.reserveMb ?? HARD_RESERVE_FLOOR_MB;
  const estMb = probe.estimatedMb ?? DEFAULT_SUBAGENT_ESTIMATE_MB;
  const reqMb = probe.requiredFreeMb ?? HARD_RESERVE_FLOOR_MB + DEFAULT_SUBAGENT_ESTIMATE_MB;
  const cpuStr = typeof probe.cpuPct === "number" ? `${probe.cpuPct.toFixed(1)}%` : "n/a";
  const lagStr = typeof probe.lagMs === "number" ? `${probe.lagMs.toFixed(1)}ms` : "n/a";
  const commitStr = typeof probe.commitFreeMb === "number" ? `${probe.commitFreeMb}MB` : "n/a";
  const waitedNote = waitedMs > 0 ? ` (waited ${Math.round(waitedMs)}ms)` : "";
  const queueNote = queuePending > 0 ? ` [${queuePending} FIFO spawn ticket(s) waiting ahead]` : "";
  return (
    `${SPAWN_RAM_GATE_CODES.RAM_PRESSURE}: blocked subagent tool "${toolName}"${waitedNote}${queueNote} — ` +
    `${reasons.join("; ")}. ` +
    `Measured: freeMb=${freeMb}, reserveMb=${reserveMb} (hard floor), estSubagentMb=${estMb} (need >= ${reqMb} MB free), ` +
    `commitFreeMb=${commitStr}, cpu=${cpuStr}, lag=${lagStr}. ` +
    `Wait for active workers/subagents to finish (check with "node scripts/leader/leader-job.mjs load" or "queue list"), ` +
    `then retry (or set ${ENV_SUBAGENT_WAIT_MS}=15000 for bounded in-hook waiting).`
  );
}

/**
 * Evaluate whether a subagent tool call may proceed under current machine pressure and FIFO queue state.
 * Returns `undefined` to allow, or `{ block: true, reason }` to refuse.
 */
export async function evaluateSubagentSpawnGate(
  event: SpawnGateHookEvent,
  options: EvaluateSubagentGateOptions = {},
): Promise<SpawnGateHookDecision | undefined> {
  if (!isSubagentSpawnTool(event)) return undefined;
  const env = options.env ?? process.env;
  const nowFn = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const probeFn = options.probe ?? defaultProbeSubagentPressure;
  const readSnapFn = options.readQueueSnapshot ?? defaultReadQueueSnapshot;

  const waitMs = resolveBoundedWaitMs(options, env);
  const pollMs = resolvePollMs(options, env);
  const startedAt = nowFn();
  const deadline = startedAt + waitMs;

  let lastProbe: Record<string, unknown> = {};
  let lastReasons: string[] = [];
  let lastQueuePending = 0;

  for (;;) {
    let snap: QueueSnapshotLite = { totalPending: 0, inFlightReservedMb: 0, pending: [] };
    try {
      snap = readSnapFn({ env, now: nowFn });
    } catch {
      // Queue unreadable -> fail open on queue fairness, still enforce RAM probe
    }
    const probe = await probeFn({
      workerKind: "subagent",
      inFlightReservedMb: snap.inFlightReservedMb ?? 0,
      env,
      now: nowFn,
    });
    const reasons: string[] = Array.isArray(probe.reasons) ? probe.reasons.map(String) : [];
    const queuePending = Number.isFinite(snap.totalPending) ? snap.totalPending : 0;
    if (queuePending > 0) {
      const head = snap.pending?.[0];
      reasons.push(
        `FIFO spawn queue has ${queuePending} pending ticket(s) waiting ahead${head ? ` (head ${head.ticketId} ${head.kind}/${head.source})` : ""}`,
      );
    }

    if (probe.ok === true && queuePending === 0) {
      return undefined;
    }

    lastProbe = probe;
    lastReasons = reasons.length > 0 ? reasons : ["host pressure exceeded spawn threshold"];
    lastQueuePending = queuePending;

    const remaining = deadline - nowFn();
    if (remaining <= 0) break;
    await sleep(Math.min(pollMs, remaining));
  }

  return {
    block: true,
    reason: formatBlockReason(
      canonicalSubagentTool(event),
      lastProbe,
      lastReasons,
      Math.max(0, nowFn() - startedAt),
      lastQueuePending,
    ),
  };
}

export default function spawnRamGateHook(pi: SpawnGatePi): void {
  if (!pi || typeof pi.on !== "function") return;
  const heavyRegistry = createHeavySlotRegistry();

  pi.on("tool_call", async (event: SpawnGateHookEvent, ctx?: unknown) => {
    try {
      if (isSubagentSpawnTool(event)) {
        return await evaluateSubagentSpawnGate(event);
      }
      return await evaluateHeavyCommandGate(event, { ctx, registry: heavyRegistry });
    } catch {
      // Fail open: a hook error must never trap an OMP session.
      return undefined;
    }
  });

  pi.on("tool_result", (event: SpawnGateHookEvent, ctx?: unknown) => {
    try {
      releaseHeavyCommandForEvent(event, ctx, heavyRegistry);
    } catch {
      // ignore release errors
    }
    return undefined;
  });

  pi.on("before_agent_start", (_event: SpawnGateHookEvent, ctx?: unknown) => {
    try {
      releaseHeavyCommandsForSession(ctx, heavyRegistry);
    } catch {
      // ignore release errors
    }
    return undefined;
  });

  pi.on("turn_end", (_event: SpawnGateHookEvent, ctx?: unknown) => {
    try {
      releaseHeavyCommandsForSession(ctx, heavyRegistry);
    } catch {
      // ignore release errors
    }
    return undefined;
  });

  pi.on("agent_end", (_event: SpawnGateHookEvent, ctx?: unknown) => {
    try {
      releaseHeavyCommandsForSession(ctx, heavyRegistry);
    } catch {
      // ignore release errors
    }
    return undefined;
  });

  pi.on("session_shutdown", (_event: SpawnGateHookEvent, ctx?: unknown) => {
    try {
      releaseHeavyCommandsForSession(ctx, heavyRegistry);
    } catch {
      // ignore release errors
    }
    return undefined;
  });
}
