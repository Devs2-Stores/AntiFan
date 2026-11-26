// reap-workers.mjs - which worker panes of one Leader are dead and unneeded (leader-job.mjs reap).
//
// A worker is reapable when the Manager registry names it under this Leader, its OMP is gone (no run file, run state
// ended, or the run file's pid no longer exists) and no job of this Leader still has an unfinished round on it.
// A live worker, a Leader terminal and anything the registry does not give to this Leader are never candidates.

/**
 * registry: leader-terminals.json content. jobs: [{ job }] of this Leader. readRun(terminal) -> run|null|{unreadable}.
 * Returns { candidates: [{terminal, why}], kept: [{terminal, why}] }.
 */
export function planReap({ registry, leader, jobs, readRun, pidAlive, now = Date.now(), graceMs = 5 * 60_000 }) {
  const candidates = [];
  const kept = [];
  const workers = registry?.workers && typeof registry.workers === "object" ? registry.workers : {};
  const leaders = Array.isArray(registry?.leaders) ? registry.leaders : [];
  for (const [terminal, record] of Object.entries(workers)) {
    if (record?.leaderId !== leader || terminal === leader || leaders.includes(terminal)) continue;
    const openRound = jobs.find(({ job }) => job.rounds?.some((r) => r.worker?.terminal === terminal && !r.settledAt && !r.deadAt));
    if (openRound) {
      kept.push({ terminal, why: `job ${openRound.job.job} has an unfinished round on it` });
      continue;
    }
    const run = readRun(terminal);
    if (run?.unreadable) {
      kept.push({ terminal, why: "run file unreadable: not provably dead" });
    } else if (!run && typeof record.assignedAt === "number" && now - record.assignedAt < graceMs) {
      kept.push({ terminal, why: "assigned under 5 min ago: its OMP may still be starting" });
    } else if (!run) {
      candidates.push({ terminal, why: "no run file: its OMP is gone" });
    } else if (run.state === "ended") {
      candidates.push({ terminal, why: "run state ended" });
    } else if (typeof run.pid === "number" && !pidAlive(run.pid)) {
      candidates.push({ terminal, why: `OMP pid ${run.pid} no longer exists` });
    } else {
      kept.push({ terminal, why: `alive (${run.state ?? "unknown"})` });
    }
  }
  return { candidates, kept };
}
