'use strict';
// Shared modules scripts/copy-static.mjs wraps as classic-script globals for the standalone
// renderer and writes into both .compiled and src/renderer. scripts/launch-guard.cjs reads the
// same list to skip these derived files when it checks for stale sources, so the two can never
// disagree: a file missing from the launcher's copy read as newer than its build on every launch
// and forced a recompile each time.
module.exports = Object.freeze([
  Object.freeze({ file: 'terminal-write-dispatcher.js', globals: ['TerminalWriteDispatcher', 'globalTerminalWriteDispatcher'] }),
  Object.freeze({ file: 'terminal-webgl-lru.js', globals: ['TerminalWebglLru'], scoped: true }),
  Object.freeze({ file: 'session-activity.js', globals: ['SessionActivityTracker', 'sessionActivityLevel'] }),
  Object.freeze({ file: 'terminal-file-links.js', globals: ['findTerminalFileLinks', 'findTerminalFileLinkRanges'] }),
  Object.freeze({ file: 'markdown-render.js', globals: ['renderMarkdown', 'resolveMarkdownPath', 'markdownAssetUrl'], scoped: true }),
  Object.freeze({ file: 'terminal-pending-queue.js', globals: ['TerminalPendingQueue', 'DEFAULT_MAX_PENDING_CHARS', 'ACTIVITY_TRUNCATION_THRESHOLD_CHARS'], scoped: true }),
  Object.freeze({
    file: 'terminal-options.js',
    globals: [
      'DEFAULT_TERMINAL_SCROLLBACK',
      'parseWindowsBuildNumber',
      'resolveWindowsPtyOption',
      'resolveTerminalScrollback',
      'buildTerminalOptions',
      'shouldTerminalCursorBlink',
      'isInPlaceSyncSpinnerBlock',
      'compactHydrationTranscript',
    ],
    scoped: true,
  }),
  Object.freeze({
    file: 'terminal-pane-parking.js',
    globals: ['selectParkedTerminalPanes', 'TERMINAL_PANE_PARK_DELAY_MS'],
    scoped: true,
  }),
]);
