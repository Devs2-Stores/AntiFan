/**
 * Background throttling policy and reference-counted frame-hold tracker for tab views.
 *
 * Invariant: hidden tabs must always stay throttled — even while an agent is driving them —
 * so N concurrent background agents do not keep N renderers compositing at full frame rate.
 * Only the presented tab in the window and views currently held by an active frame-needing
 * operation (capture, screenshot, layout evaluation, or capture lift) run unthrottled, so
 * background capture on covered or hidden tabs still receives BeginFrames.
 */

export interface TabThrottlingFacts {
  /** Whether this view belongs to the window's currently active (presented) tab. */
  isActiveTab: boolean;
  /** Whether at least one active frame-needing operation currently holds this view unthrottled. */
  hasFrameHold: boolean;
  /** Whether the host window itself is currently hidden or minimized. */
  isHostHidden?: boolean;
}

/**
 * Returns whether Chromium should throttle the given tab view (`setBackgroundThrottling(allowed)`).
 * Active tabs on visible windows and views with an active frame-unthrottle hold run unthrottled
 * (`false`); hidden tabs or tabs hosted in hidden/minimized windows are throttled (`true`).
 */
export function shouldThrottleTabView(facts: TabThrottlingFacts): boolean {
  if (facts.hasFrameHold) return false;
  return !facts.isActiveTab || facts.isHostHidden === true;
}

/**
 * Reference-counted tracker of active unthrottle holds per view.
 * Nested or overlapping frame operations each acquire a unique token; the view stays
 * unthrottled until the last matching hold is released (or cleared on tab/host teardown).
 */
export class FrameUnthrottleTracker<TView extends object = object> {
  private readonly holds = new WeakMap<TView, Set<symbol>>();

  /**
   * Acquires one unthrottle hold on `view` and returns an idempotent release callback.
   * The callback returns `true` only if it actually removed an active hold.
   */
  public acquire(view: TView): () => boolean {
    const token = Symbol('frame-unthrottle');
    let tokens = this.holds.get(view);
    if (!tokens) {
      tokens = new Set<symbol>();
      this.holds.set(view, tokens);
    }
    tokens.add(token);

    let released = false;
    return (): boolean => {
      if (released) return false;
      released = true;
      const current = this.holds.get(view);
      if (!current || !current.delete(token)) return false;
      if (current.size === 0) {
        this.holds.delete(view);
      }
      return true;
    };
  }

  /** Number of active frame-unthrottle holds currently on `view`. */
  public count(view: TView | null | undefined): number {
    if (!view) return 0;
    return this.holds.get(view)?.size ?? 0;
  }

  /** Whether `view` currently has at least one active frame-unthrottle hold. */
  public hasHold(view: TView | null | undefined): boolean {
    return this.count(view) > 0;
  }

  /** Drops all active holds for `view` (used when closing a tab or tearing down). */
  public clear(view: TView | null | undefined): void {
    if (!view) return;
    this.holds.delete(view);
  }
}
