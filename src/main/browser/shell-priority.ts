import * as os from 'node:os';

let shellPriorityWarned = false;

/**
 * Lower a freshly spawned shell to BelowNormal on Windows so it and every child it launches
 * (priority class is inherited) yield to the AntiFan UI. `ANTIFAN_SHELL_PRIORITY=normal` skips.
 * Never throws: priority is best-effort. Returns true when applied.
 */
export function applyShellPriority(
  pid: number | undefined,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  setPriority: (pid: number, priority: number) => void = os.setPriority,
): boolean {
  if (platform !== 'win32' || !pid) return false;
  if ((env.ANTIFAN_SHELL_PRIORITY || 'below_normal').trim().toLowerCase() === 'normal') return false;
  try {
    setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
    return true;
  } catch (err) {
    if (!shellPriorityWarned) {
      shellPriorityWarned = true;
      console.warn('[antifan:terminal] could not lower shell priority:', err);
    }
    return false;
  }
}
