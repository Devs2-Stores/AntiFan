/**
 * Perf notices: turn machine counters into at most a handful of actionable warnings, with a
 * cooldown so a slow machine does not produce a notice every minute.
 *
 * Signals plus a cooldown, so a slow machine does not produce a notice every minute, over the
 * counters AntiFan already collects: RAM, commit, disk, the agent process tree and renderer count.
 */

export type PerfNoticeKind =
  | 'memory-pressure'
  | 'commit-pressure'
  | 'disk-pressure'
  | 'worker-tree-heavy'
  | 'renderer-heavy';

export interface PerfSignals {
  freeRamMb: number;
  totalRamMb: number;
  commitUsedMb: number;
  commitLimitMb: number;
  diskFreeMb: number | null;
  diskTotalMb: number | null;
  /** Private bytes of every process under the terminal daemon. */
  agentTreePrivateMb: number;
  /** Attached browser renderers, one per tab view. */
  rendererCount: number;
}

export interface PerfNotice {
  kind: PerfNoticeKind;
  severity: 'warn' | 'critical';
  title: string;
  body: string;
}

export const PERF_NOTICE_COOLDOWN_MS = 30 * 60_000;

const FREE_RAM_FLOOR_MB = 800;
const FREE_RAM_RATIO_FLOOR = 0.08;
const COMMIT_RATIO_FLOOR = 0.9;
const DISK_FREE_FLOOR_MB = 3 * 1024;
const DISK_FREE_RATIO_FLOOR = 0.05;
const AGENT_TREE_FLOOR_MB = 10 * 1024;
const RENDERER_FLOOR = 12;

function mb(value: number): string {
  return `${Math.round(value)} MB`;
}

/** Pure: the same signals always produce the same ordered notice list. */
export function evaluatePerfNotices(signals: PerfSignals): PerfNotice[] {
  const notices: PerfNotice[] = [];
  const freeRatio = signals.totalRamMb > 0 ? signals.freeRamMb / signals.totalRamMb : 1;

  if (signals.freeRamMb < FREE_RAM_FLOOR_MB && freeRatio < FREE_RAM_RATIO_FLOOR) {
    notices.push({
      kind: 'memory-pressure',
      severity: signals.freeRamMb < 300 ? 'critical' : 'warn',
      title: 'AntiFan: máy sắp hết RAM',
      body: `Còn ${mb(signals.freeRamMb)}/${mb(signals.totalRamMb)}. Đóng bớt worker hoặc tab đang chạy.`,
    });
  }

  const commitRatio = signals.commitLimitMb > 0 ? signals.commitUsedMb / signals.commitLimitMb : 0;
  if (commitRatio >= COMMIT_RATIO_FLOOR) {
    notices.push({
      kind: 'commit-pressure',
      severity: commitRatio >= 0.97 ? 'critical' : 'warn',
      title: 'AntiFan: commit memory gần trần',
      body: `Đã dùng ${Math.round(commitRatio * 100)}% commit (${mb(signals.commitUsedMb)}/${mb(signals.commitLimitMb)}).`,
    });
  }

  if (
    signals.diskFreeMb !== null &&
    signals.diskTotalMb !== null &&
    signals.diskTotalMb > 0 &&
    (signals.diskFreeMb < DISK_FREE_FLOOR_MB || signals.diskFreeMb / signals.diskTotalMb < DISK_FREE_RATIO_FLOOR)
  ) {
    notices.push({
      kind: 'disk-pressure',
      severity: signals.diskFreeMb < 1024 ? 'critical' : 'warn',
      title: 'AntiFan: ổ đĩa sắp đầy',
      body: `Còn ${mb(signals.diskFreeMb)}/${mb(signals.diskTotalMb)}. Perf ledger và ảnh QA sẽ ghi thất bại.`,
    });
  }

  if (signals.agentTreePrivateMb >= AGENT_TREE_FLOOR_MB) {
    notices.push({
      kind: 'worker-tree-heavy',
      severity: 'warn',
      title: 'AntiFan: cây tiến trình agent rất nặng',
      body: `Các phiên terminal đang giữ ${mb(signals.agentTreePrivateMb)}. Dọn dev server/tsc mồ côi sẽ thu lại phần lớn.`,
    });
  }

  if (signals.rendererCount >= RENDERER_FLOOR) {
    notices.push({
      kind: 'renderer-heavy',
      severity: 'warn',
      title: 'AntiFan: nhiều renderer đang mở',
      body: `${signals.rendererCount} renderer đang chạy. Gộp hoặc đóng tab không dùng để giảm tải GPU.`,
    });
  }

  return notices;
}

/**
 * Emits each notice kind at most once per cooldown, and clears the cooldown as soon as the
 * condition stops being reported, so a machine that recovers and degrades again still warns.
 */
export class PerfNoticeGate {
  private readonly cooldownMs: number;
  private readonly lastEmittedAt = new Map<PerfNoticeKind, number>();

  constructor(cooldownMs: number = PERF_NOTICE_COOLDOWN_MS) {
    this.cooldownMs = cooldownMs;
  }

  /** Returns the notices that are allowed through now, and records them. */
  admit(notices: readonly PerfNotice[], now: number = Date.now()): PerfNotice[] {
    const admitted: PerfNotice[] = [];
    const active = new Set(notices.map((notice) => notice.kind));
    for (const [kind] of this.lastEmittedAt) {
      if (!active.has(kind)) this.lastEmittedAt.delete(kind);
    }
    for (const notice of notices) {
      const last = this.lastEmittedAt.get(notice.kind);
      if (last !== undefined && now - last < this.cooldownMs) continue;
      this.lastEmittedAt.set(notice.kind, now);
      admitted.push(notice);
    }
    return admitted;
  }

  reset(): void {
    this.lastEmittedAt.clear();
  }
}
