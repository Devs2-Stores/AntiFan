/**
 * Idle-media policy for Chrome tabs left in the background.
 *
 * Hibernation deliberately refuses an audible tab, so a page that plays media (or runs an animation
 * loop) is kept fully alive for as long as it stays audible — from a window the user is not even
 * looking at. On 02/11/2026, with 43 tabs over dozens of project windows, one such tab held a
 * renderer at ~125% of a core and the GPU process at ~173%: every window composites through that
 * process, so the whole app felt slow.
 *
 * This policy freezes that work instead of destroying the page: CSS animations pause, transitions are
 * cut, and playing media is paused and remembered, so returning to the tab resumes it. Nothing is
 * unloaded, so no form state, scroll position or session is lost — the reversible half of hibernation.
 *
 * Audible playback is never frozen: switching to another window must not stop what the person is
 * listening to. Only a silent page is worth freezing, and that is also where a pinned animation loop
 * spends the core. An audible tab stays alive, so hibernation's own audible refusal keeps applying.
 */

/** How long a tab must be out of sight before its media is paused. */
export const MEDIA_IDLE_MS = 5 * 60 * 1000;

/** Facts the host supplies once per sweep; the policy itself stays pure. */
export interface MediaIdleFacts {
  /** The tab is the one presented in its window. */
  presented: boolean;
  /** The tab's window is focused, visible and not minimized. */
  windowVisibleAndFocused: boolean;
  /** Ms since the tab was last presented or received input. */
  idleMs: number;
  /** A pane of the tab is emitting sound right now. Playback outlives focus, so it refuses the pause. */
  playing: boolean;
  /** An agent/MCP/CDP session owns this tab right now. */
  agentPlane: boolean;
  /** A page vetoed unloading (dirty form); never touch it. */
  unloadVetoed: boolean;
  /** Tab or host belongs to the personal owner ("For Me"); never freeze or pause media. */
  personalOwner?: boolean;
}

export type MediaIdleDecision =
  | { pause: true }
  | { pause: false; reason: MediaIdleRefusal };

export type MediaIdleRefusal =
  | 'personal-owner'
  | 'window-in-use'
  | 'agent-plane'
  | 'unload-veto'
  | 'audible-media'
  | 'not-idle'
  | 'not-playing';

/**
 * Whether the tab's media and animations should be frozen at this sweep.
 *
 * A personal-owner ("For Me") tab, a focused window, and an agent-driven tab are never touched:
 * those are the cases where pausing would break personal playback or work in progress. Everything
 * else waits out the idle floor.
 */
export function shouldPauseIdleMedia(facts: MediaIdleFacts): MediaIdleDecision {
  if (facts.personalOwner) return { pause: false, reason: 'personal-owner' };
  if (facts.agentPlane) return { pause: false, reason: 'agent-plane' };
  if (facts.unloadVetoed) return { pause: false, reason: 'unload-veto' };
  if (facts.windowVisibleAndFocused) return { pause: false, reason: 'window-in-use' };
  if (facts.playing) return { pause: false, reason: 'audible-media' };
  if (facts.idleMs < MEDIA_IDLE_MS) return { pause: false, reason: 'not-idle' };
  if (!facts.presented) return { pause: false, reason: 'not-playing' };
  return { pause: true };
}

/**
 * Freeze applied to the page. `animation-play-state` stops CSS loops (the common cause of a pinned
 * GPU process) without removing the element, and `transition: none` avoids a cascade of transitions
 * firing on resume.
 */
export const MEDIA_FREEZE_CSS =
  '*,*::before,*::after{animation-play-state:paused!important;transition:none!important}';

/**
 * Mark and pause every playing media element. The dataset flag is what makes resume precise: only
 * the media this policy paused is played again, never something the user paused themselves.
 */
export const MEDIA_PAUSE_SCRIPT = `(() => {
  const items = document.querySelectorAll('video,audio');
  let paused = 0;
  for (const el of items) {
    if (el.paused || el.ended) continue;
    try {
      el.dataset.antifanIdlePaused = '1';
      el.pause();
      paused += 1;
    } catch {}
  }
  return paused;
})()`;

/** Play back exactly the media this policy paused. Autoplay refusals are swallowed. */
export const MEDIA_RESUME_SCRIPT = `(() => {
  const items = document.querySelectorAll('[data-antifan-idle-paused="1"]');
  for (const el of items) {
    try {
      delete el.dataset.antifanIdlePaused;
      const played = el.play();
      if (played && typeof played.catch === 'function') played.catch(() => {});
    } catch {}
  }
  return items.length;
})()`;
