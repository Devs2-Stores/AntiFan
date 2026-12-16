// round-fence.mjs - pure retry/adopt round-fencing predicates shared across Leader modules.
// Zero dependencies so leader-job.mjs, agy-liveness.mjs, broadcast.mjs, send-route.mjs,
// ask-leader.mjs and worker-protocol.mjs can import it without circular dependencies.

/** Return the later round that supersedes `round` via retry, adopt, or supersededBy, or null. */
export function supersedingRoundOf(job, round) {
  if (!round || !Number.isInteger(round.n) || !Array.isArray(job?.rounds)) return null;
  return (
    job.rounds.find(
      (r) =>
        r &&
        Number.isInteger(r.n) &&
        r.n > round.n &&
        (r.retryOf === round.n ||
          r.adoptedFromRound === round.n ||
          (Number.isInteger(round.supersededBy) && r.n === round.supersededBy)),
    ) ?? null
  );
}

/** True when a later round fenced/superseded `round` (retryOf, adoptedFromRound, or supersededBy). */
export function isSupersededRound(job, round) {
  if (!round || !Number.isInteger(round.n)) return false;
  if (supersedingRoundOf(job, round)) return true;
  return Number.isInteger(round.supersededBy) && round.supersededBy > round.n;
}

/** True when `round` is still active/open (neither settled, dead, nor superseded by a later round). */
export function isOpenRound(job, round) {
  return Boolean(round && !round.settledAt && !round.deadAt && !isSupersededRound(job, round));
}

/** All active/open rounds of `job`, excluding settled, dead, and retry/adopt-fenced rounds. */
export function openRoundsOf(job) {
  return Array.isArray(job?.rounds) ? job.rounds.filter((r) => isOpenRound(job, r)) : [];
}
