/**
 * The bundled OpenConsole (node-pty `useConptyDll`, 1.23) opens every console with a DA1 query
 * (`ESC [ c`) and holds the shell's first prompt ~5 s waiting for a reply (measured +5.4 s vs
 * +1.7 s). Left in the stream, the query also lands in session history, and replaying that history
 * into xterm makes xterm answer it again, typing `[?1;2c` into the shell's stdin. The filter answers
 * the first query once and strips it from the output; past the first 256 boot bytes it is a no-op.
 */
const DA1_QUERY = '\x1b[c';
const DA1_REPLY = '\x1b[?1;2c';
const BOOT_SCAN_LIMIT = 256;

/** Returns a per-shell output filter; `answer` writes the reply to the shell's input. */
export function createConptyDllDa1Filter(answer: (reply: string) => void): (data: string) => string {
  let pending = true;
  let tail = '';
  let scanned = 0;
  return (data) => {
    if (!pending) return data;
    const combined = tail + data;
    tail = '';
    const at = combined.indexOf(DA1_QUERY);
    if (at !== -1) {
      pending = false;
      try { answer(DA1_REPLY); } catch {}
      return combined.slice(0, at) + combined.slice(at + DA1_QUERY.length);
    }
    // A query split across reads: hold its prefix until the next chunk decides.
    const held = combined.endsWith('\x1b[') ? 2 : combined.endsWith('\x1b') ? 1 : 0;
    if (held) {
      tail = combined.slice(-held);
      return combined.slice(0, -held);
    }
    scanned += combined.length;
    if (scanned >= BOOT_SCAN_LIMIT) pending = false;
    return combined;
  };
}
