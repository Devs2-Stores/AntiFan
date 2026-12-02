import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { McpStdio } from "../../scripts/leader/close-worker.mjs";

/** A proxy whose stdin pipe is already broken: every write fails with EPIPE (asynchronously, as a real pipe does). */
function deadProxy() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stdin = new Writable({
    write(_chunk, _enc, cb) {
      const err = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      process.nextTick(() => cb(err));
    },
  });
  child.kill = () => {};
  return child;
}

test("a dead MCP proxy rejects the pending call instead of crashing the process with EPIPE", async () => {
  const uncaught = [];
  const onUncaught = (e) => uncaught.push(e);
  process.on("uncaughtException", onUncaught);
  try {
    const mcp = new McpStdio(() => deadProxy());
    // initialize gets an error answer (EPIPE) quickly rather than hanging 60 s or throwing out of the stream.
    await mcp.start();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(uncaught.length, 0, `uncaught: ${uncaught.map((e) => e.message)}`);
    // Later calls on the dead proxy fail fast too.
    await assert.rejects(() => mcp.call("terminal.list", {}), /EPIPE|exited|PROXY_GONE/);
  } finally {
    process.off("uncaughtException", onUncaught);
  }
});
