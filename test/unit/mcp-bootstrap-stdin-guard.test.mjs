import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROXY = path.join(ROOT, 'scripts', 'antifan-omp-mcp.cjs');

function runWithOpenStdinPipe(evalScript, { extraEnv = {}, stdinWrite = null, args = ['-e', evalScript], timeoutMs = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...extraEnv };
    for (const key of [
      'ANTIFAN_MCP_BOOTSTRAP',
      'ANTIFAN_MCP_FORCE_STDIN_BOOTSTRAP',
      'ANTIFAN_ATTACHMENT_SECRET',
      'ANTIFAN_MCP_PORT',
      'ANTIFAN_TERMINAL_SESSION_ID',
    ]) {
      if (!(key in extraEnv)) delete env[key];
    }

    const startedAt = performance.now();
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // Intentionally keep child.stdin open to catch any blocking fs.readSync(0) regression.
    if (stdinWrite !== null) {
      child.stdin.write(stdinWrite);
    }

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`Timed out after ${timeoutMs}ms (likely blocked on fs.readSync(0))\nstdout=${stdout}\nstderr=${stderr}`));
    }, timeoutMs);

    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({
        code,
        signal,
        stdout,
        stderr,
        elapsedMs: Math.round(performance.now() - startedAt),
      });
    });
  });
}

describe('antifan-omp-mcp rawBootstrapFromChannel stdin guard (Failure Mode #2)', () => {
  it('library mode with open non-TTY stdin and no env finishes < 2s without blocking fs.readSync(0)', async () => {
    const script = [
      `const proxy = require(${JSON.stringify(PROXY)});`,
      "(async () => {",
      "  const res = await proxy.callTool({ params: { name: 'anti.browser.tabs.activate', arguments: {} } });",
      "  process.stdout.write(JSON.stringify({ isError: res.isError, text: res.content?.[0]?.text || '', bootstrap: proxy.peekBootstrapNonBlocking() }));",
      "  await proxy.shutdown?.();",
      "  process.exit(0);",
      "})();",
    ].join('\n');

    const res = await runWithOpenStdinPipe(script, { timeoutMs: 2000 });
    assert.equal(res.code, 0, `stderr=${res.stderr}`);
    assert.ok(res.elapsedMs < 2000, `elapsedMs=${res.elapsedMs}`);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.isError, true);
    assert.match(parsed.text, /INVALID_ARGUMENT/);
    assert.equal(parsed.bootstrap, null);
  });

  it('library mode still honors ANTIFAN_MCP_BOOTSTRAP env when stdin pipe is open', async () => {
    const script = [
      `const proxy = require(${JSON.stringify(PROXY)});`,
      "(async () => {",
      "  const res = await proxy.callTool({ params: { name: 'anti.browser.tabs.activate', arguments: {} } });",
      "  process.stdout.write(JSON.stringify({ isError: res.isError, bootstrap: proxy.peekBootstrapNonBlocking() }));",
      "  await proxy.shutdown?.();",
      "  process.exit(0);",
      "})();",
    ].join('\n');

    const res = await runWithOpenStdinPipe(script, {
      extraEnv: {
        ANTIFAN_MCP_BOOTSTRAP: JSON.stringify({ port: 28888, secret: 'env-secret' }),
      },
      timeoutMs: 2000,
    });
    assert.equal(res.code, 0, `stderr=${res.stderr}`);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.isError, true);
    assert.equal(parsed.bootstrap?.port, 28888);
    assert.equal(parsed.bootstrap?.secret, 'env-secret');
  });

  it('library mode reads piped stdin bootstrap when ANTIFAN_MCP_FORCE_STDIN_BOOTSTRAP=1 is explicitly set', async () => {
    const script = [
      `const proxy = require(${JSON.stringify(PROXY)});`,
      "(async () => {",
      "  const res = await proxy.callTool({ params: { name: 'anti.browser.tabs.activate', arguments: {} } });",
      "  process.stdout.write(JSON.stringify({ isError: res.isError, bootstrap: proxy.peekBootstrapNonBlocking() }));",
      "  await proxy.shutdown?.();",
      "  process.exit(0);",
      "})();",
    ].join('\n');

    const res = await runWithOpenStdinPipe(script, {
      extraEnv: { ANTIFAN_MCP_FORCE_STDIN_BOOTSTRAP: '1' },
      stdinWrite: `${JSON.stringify({ port: 29999, secret: 'pipe-secret' })}\n`,
      timeoutMs: 2000,
    });
    assert.equal(res.code, 0, `stderr=${res.stderr}`);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.isError, true);
    assert.equal(parsed.bootstrap?.port, 29999);
    assert.equal(parsed.bootstrap?.secret, 'pipe-secret');
  });

  it('CLI entrypoint (require.main === module) still consumes line-1 pipe bootstrap and serves initialize', async () => {
    const initFrame = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'guard-test', version: '1.0.0' } },
    });
    const payload = `${JSON.stringify({ port: 29998, secret: 'cli-pipe-secret' })}\n${initFrame}\n`;

    const response = await new Promise((resolve, reject) => {
      const env = { ...process.env, SUPER_CORE_DB: ':memory:' };
      delete env.ANTIFAN_MCP_BOOTSTRAP;
      delete env.ANTIFAN_MCP_FORCE_STDIN_BOOTSTRAP;
      const child = spawn(process.execPath, [PROXY], { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
      let buf = '';
      let stderr = '';
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        reject(new Error(`CLI initialize timeout\nstdout=${buf}\nstderr=${stderr}`));
      }, 5000);

      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        for (const line of buf.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id === 1) {
              clearTimeout(timer);
              try { child.stdin.end(); } catch {}
              try { child.kill(); } catch {}
              resolve(msg);
              return;
            }
          } catch {}
        }
      });
      child.stdin.write(payload);
    });

    assert.equal(response.id, 1);
    assert.ok(response.result?.serverInfo?.name, JSON.stringify(response));
  });
});
