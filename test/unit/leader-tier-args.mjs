// Shared by the leader-job-*.test.mjs suites that dispatch rounds: not a test file itself.
//
// A work/followup dispatch must name the worker's model choice (--tier or --model) or it is refused (owner Tài,
// 30/11/2026: the Leader picks model and effort per round). The suites about other gates dispatch with --tier standard;
// leader-job-dispatch-tier.test.mjs calls the CLI without this shim to test the choice itself. Close and review rounds
// keep their kind default (tier mechanical).

/** `args` of a work/followup dispatch naming no --tier or --model, plus --tier standard; every other call is returned unchanged. */
export function tierArgs(args) {
  if (args[0] !== "dispatch" || args.includes("--tier") || args.includes("--model")) return args;
  const at = args.indexOf("--kind");
  if (at >= 0 && ["close", "review"].includes(args[at + 1])) return args;
  return [...args, "--tier", "standard"];
}
