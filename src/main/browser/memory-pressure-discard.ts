/**
 * Urgent page discard under memory pressure, after Chromium's urgent discarding (as Orca ports it):
 * while the machine is critically short of memory, every sample frees the one page that has been out
 * of sight the longest, provided it has been hidden at least `URGENT_HIDDEN_MS`. Healthy memory frees
 * nothing; the idle sweep stays the only discarder then.
 *
 * Every refusal the idle sweep honours (agent binding, dirty form, audible media, pinned, popup,
 * per-URL floors) is still honoured: the hosts only answer with tabs their own policy lets go.
 */

export type SystemMemoryLevel = 'none' | 'moderate' | 'critical';

/** A page must have been out of sight this long before memory pressure may free it. */
export const URGENT_HIDDEN_MS = 2 * 60_000;
/** Memory is read this often; at most one page is freed per read. */
export const MEMORY_PRESSURE_SAMPLE_MS = 10_000;

export const WIN32_SOFT_HEADROOM_MIN_TOTAL_KB = 12 * 1024 * 1024; // 12 GiB
export const WIN32_SOFT_HEADROOM_ALARM_FREE_KB = 1536 * 1024;     // 1536 MiB
export const WIN32_SOFT_HEADROOM_CLEAR_FREE_KB = 2048 * 1024;     // 2048 MiB (hysteresis)
export const WIN32_SOFT_HEADROOM_STREAK = 2;

/**
 * Available physical memory thresholds in KiB, from Chromium's threshold evaluator: Windows
 * 1000/400 MiB, macOS 1200/800 MiB (that count includes file cache). Linux has no Chromium desktop
 * default and takes Windows'.
 */
const THRESHOLDS_KB: Partial<Record<NodeJS.Platform, { moderate: number; critical: number }>> = {
  win32: { moderate: 1000 * 1024, critical: 400 * 1024 },
  darwin: { moderate: 1200 * 1024, critical: 800 * 1024 },
  linux: { moderate: 1000 * 1024, critical: 400 * 1024 },
};

type MemoryInfo = Partial<Record<'total' | 'free' | 'available' | 'fileBacked', number>>;

/** Available physical memory in KiB, computed the way Chromium's pressure evaluators do. */
export function availablePhysicalKB(platform: NodeJS.Platform, info: MemoryInfo): number | null {
  const kb = platform === 'darwin'
    ? (info.free ?? Number.NaN) + (info.fileBacked ?? Number.NaN)
    : platform === 'linux'
      ? (info.available ?? Number.NaN)
      : (info.free ?? Number.NaN);
  return Number.isFinite(kb) && kb >= 0 ? kb : null;
}

/** An unknown platform or a failed reading never counts as pressure. */
export function readSystemMemoryLevel(
  platform: NodeJS.Platform = process.platform,
  read: () => MemoryInfo = () => process.getSystemMemoryInfo(),
): SystemMemoryLevel {
  const thresholds = THRESHOLDS_KB[platform];
  if (!thresholds) return 'none';
  try {
    const kb = availablePhysicalKB(platform, read());
    if (kb === null || kb > thresholds.moderate) return 'none';
    return kb > thresholds.critical ? 'moderate' : 'critical';
  } catch {
    return 'none';
  }
}

export interface UrgentDiscardCandidate {
  tabId: string;
  /** How long the page has been out of sight (or unused, whichever is shorter). */
  hiddenForMs: number;
  /**
   * Identifies the hidden stretch the candidate belongs to. A refused page is not offered again
   * until it is shown and hidden again, which starts a new stretch with a new key.
   */
  episodeKey: number;
}

/** One window's tabs, as the urgent discarder sees them. */
export interface UrgentDiscardHost {
  /** The longest-hidden tab this window's policy would free now, or null. */
  urgentDiscardCandidate(now: number): UrgentDiscardCandidate | null;
  /** Frees the tab; false when it refused (it then sits out until hidden again). */
  urgentDiscardTab(tabId: string, episodeKey: number): Promise<boolean>;
}

export interface UrgentDiscardSources {
  now: () => number;
  memoryLevel: () => SystemMemoryLevel;
  /** The system commit charge is close to its limit: the crash risk Windows answers by killing a process. */
  commitAlarmed: () => boolean;
  hosts: () => Iterable<UrgentDiscardHost>;
  record?: (event: string, fields: Record<string, unknown>) => void;
}

/** True when memory is short enough that a hidden page must be freed. */
export function isUrgentMemoryPressure(level: SystemMemoryLevel, commitAlarmed: boolean): boolean {
  return level === 'critical' || commitAlarmed;
}

/**
 * Proactive Windows physical-headroom alarm on >=12 GiB hosts: arms after two consecutive samples
 * at or below 1536 MiB free, and clears only once free memory rises above 2048 MiB.
 */
export function createSoftPhysicalHeadroomAlarm(
  platform: NodeJS.Platform = process.platform,
  read: () => MemoryInfo = () => process.getSystemMemoryInfo(),
): () => boolean {
  let lowStreak = 0;
  let alarmed = false;
  return () => {
    if (platform !== 'win32') return false;
    try {
      const info = read();
      const total = info.total;
      const free = info.free;
      if (typeof total !== 'number' || !Number.isFinite(total) || total < WIN32_SOFT_HEADROOM_MIN_TOTAL_KB) {
        lowStreak = 0;
        alarmed = false;
        return false;
      }
      if (typeof free !== 'number' || !Number.isFinite(free) || free < 0) return alarmed;
      if (alarmed) {
        if (free > WIN32_SOFT_HEADROOM_CLEAR_FREE_KB) {
          alarmed = false;
          lowStreak = 0;
        }
        return alarmed;
      }
      if (free <= WIN32_SOFT_HEADROOM_ALARM_FREE_KB) {
        lowStreak += 1;
        if (lowStreak >= WIN32_SOFT_HEADROOM_STREAK) {
          alarmed = true;
          lowStreak = 0;
        }
      } else {
        lowStreak = 0;
      }
      return alarmed;
    } catch {
      return false;
    }
  };
}

/** Owns no timer: `sample` runs on the caller's tick and frees at most one page per call. */
export function createUrgentDiscard(sources: UrgentDiscardSources): { sample: () => Promise<void> } {
  let inFlight = false;
  const sample = async (): Promise<void> => {
    if (inFlight) return;
    const level = sources.memoryLevel();
    const commitAlarmed = sources.commitAlarmed();
    if (!isUrgentMemoryPressure(level, commitAlarmed)) return;
    const now = sources.now();
    let best: { host: UrgentDiscardHost; candidate: UrgentDiscardCandidate } | null = null;
    for (const host of sources.hosts()) {
      let candidate: UrgentDiscardCandidate | null = null;
      try {
        candidate = host.urgentDiscardCandidate(now);
      } catch {
        continue;
      }
      if (!candidate || candidate.hiddenForMs < URGENT_HIDDEN_MS) continue;
      if (!best || candidate.hiddenForMs > best.candidate.hiddenForMs) best = { host, candidate };
    }
    if (!best) return;
    inFlight = true;
    try {
      const { host, candidate } = best;
      let freed = false;
      try {
        freed = await host.urgentDiscardTab(candidate.tabId, candidate.episodeKey);
      } catch {
        freed = false;
      }
      sources.record?.('tabhost.urgentDiscard', {
        tabId: candidate.tabId,
        hiddenForMs: candidate.hiddenForMs,
        memoryLevel: level,
        commitAlarmed,
        freed,
      });
    } finally {
      inFlight = false;
    }
  };
  return { sample };
}

/** Starts the memory sample tick; returns a stop function. The timer never keeps the process alive. */
export function startUrgentDiscard(sources: UrgentDiscardSources, intervalMs = MEMORY_PRESSURE_SAMPLE_MS): () => void {
  const discard = createUrgentDiscard(sources);
  const timer = setInterval(() => { void discard.sample(); }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
