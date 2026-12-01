import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FALLBACK_ERROR_CODES,
  REFUSED_ORCA_BROWSER_ANTIFAN_FIRST,
  REFUSED_PLAYWRIGHT_ANTIFAN_FIRST,
  detectAntiFanFallbackUnlock,
  detectOrcaBrowserCommand,
  evaluateToolBefore,
  isClaudeCodeAgent,
  isWslWorkspacePath,
  planAgentLaunchEnv,
  scopeKeyOf,
} from '../worker.mjs';

test('isClaudeCodeAgent recognizes only claude and claude-code', () => {
  assert.equal(isClaudeCodeAgent('claude'), true);
  assert.equal(isClaudeCodeAgent('Claude-Code'), true);
  assert.equal(isClaudeCodeAgent('  CLAUDE  '), true);
  assert.equal(isClaudeCodeAgent('codex'), false);
  assert.equal(isClaudeCodeAgent('omp'), false);
  assert.equal(isClaudeCodeAgent(null), false);
});

test('planAgentLaunchEnv injects missing AntiFan env vars without overwriting existing keys', () => {
  const nextEnv = planAgentLaunchEnv(
    {
      agent: 'claude',
      workspaceId: 'ws-123',
      workspaceKind: 'worktree',
      command: 'claude',
      env: {
        EXISTING_VAR: 'keep',
        ANTIFAN_DATA_ROOT: 'D:/custom-data-root',
      },
    },
    {
      autoInjectEnv: true,
      webHubDataRoot: 'E:/Work/.antifan-data',
      workspacePath: 'E:/Work/themes/demo',
      isLocalWorkspace: true,
    },
  );

  assert.deepEqual(nextEnv, {
    EXISTING_VAR: 'keep',
    ANTIFAN_DATA_ROOT: 'D:/custom-data-root',
    ANTIFAN_DEFAULT_BROWSER: 'antifan-web-hub',
    ANTIFAN_WORKSPACE_ROOT: 'E:/Work/themes/demo',
    ANTIFAN_ORCA_WORKSPACE_ID: 'ws-123',
  });
});

test('planAgentLaunchEnv skips WSL paths, remote hosts, and when autoInjectEnv is false', () => {
  assert.equal(isWslWorkspacePath('\\\\wsl.localhost\\Ubuntu\\home\\repo'), true);
  assert.equal(isWslWorkspacePath('\\\\wsl$\\Debian\\repo'), true);
  assert.equal(isWslWorkspacePath('//wsl.localhost/Ubuntu/repo'), true);
  assert.equal(isWslWorkspacePath('E:\\Work\\repo'), false);

  assert.equal(
    planAgentLaunchEnv(
      { agent: 'claude', workspaceId: 'ws-1', workspaceKind: 'worktree', command: 'claude', env: {} },
      {
        autoInjectEnv: true,
        webHubDataRoot: 'E:/Work/.antifan-data',
        workspacePath: '\\\\wsl.localhost\\Ubuntu\\repo',
        isLocalWorkspace: true,
      },
    ),
    null,
  );

  assert.equal(
    planAgentLaunchEnv(
      { agent: 'claude', workspaceId: 'ws-1', workspaceKind: 'worktree', command: 'claude', env: {} },
      {
        autoInjectEnv: true,
        webHubDataRoot: 'E:/Work/.antifan-data',
        workspacePath: '/srv/remote',
        isLocalWorkspace: false,
      },
    ),
    null,
  );

  assert.equal(
    planAgentLaunchEnv(
      { agent: 'claude', workspaceId: 'ws-1', workspaceKind: 'worktree', command: 'claude', env: {} },
      {
        autoInjectEnv: false,
        webHubDataRoot: 'E:/Work/.antifan-data',
        workspacePath: 'E:/Work/repo',
        isLocalWorkspace: true,
      },
    ),
    null,
  );
});

test('evaluateToolBefore blocks mcp__playwright_* for Claude when enforceDefaultBrowser and bridgeAlive', () => {
  const denied = evaluateToolBefore(
    {
      agent: 'claude',
      workspaceId: 'ws-1',
      terminalId: 'term-1',
      tool: 'mcp__playwright_navigate',
      input: { url: 'https://example.com' },
    },
    { enforceDefaultBrowser: true, bridgeAlive: true, isSessionUnlocked: false },
  );
  assert.ok(denied);
  assert.ok(denied.deny.startsWith(`${REFUSED_PLAYWRIGHT_ANTIFAN_FIRST}:`), denied.deny);

  assert.equal(
    evaluateToolBefore(
      { agent: 'claude', workspaceId: 'ws-1', tool: 'mcp__playwright_click', input: {} },
      { enforceDefaultBrowser: true, bridgeAlive: false, isSessionUnlocked: false },
    ),
    undefined,
  );

  assert.equal(
    evaluateToolBefore(
      { agent: 'claude', workspaceId: 'ws-1', tool: 'mcp__playwright_click', input: {} },
      { enforceDefaultBrowser: false, bridgeAlive: true, isSessionUnlocked: false },
    ),
    undefined,
  );

  assert.equal(
    evaluateToolBefore(
      { agent: 'claude', workspaceId: 'ws-1', tool: 'mcp__playwright_click', input: {} },
      { enforceDefaultBrowser: true, bridgeAlive: true, isSessionUnlocked: true },
    ),
    undefined,
  );

  assert.equal(
    evaluateToolBefore(
      { agent: 'codex', workspaceId: 'ws-1', tool: 'mcp__playwright_click', input: {} },
      { enforceDefaultBrowser: true, bridgeAlive: true, isSessionUnlocked: false },
    ),
    undefined,
  );
});

test('detectOrcaBrowserCommand blocks every Orca browser subcommand and form', () => {
  const singleSubcommands = [
    'goto',
    'snapshot',
    'screenshot',
    'full-screenshot',
    'click',
    'fill',
    'type',
    'hover',
    'scroll',
    'keypress',
    'select',
    'check',
    'focus',
    'upload',
    'wait',
    'eval',
    'exec',
    'dialog',
    'viewport',
    'pdf',
    'cookie',
    'capture',
    'console',
    'network',
    'back',
    'reload',
    'inserttext',
    'mouse',
  ];

  for (const sub of singleSubcommands) {
    const plain = detectOrcaBrowserCommand(`orca ${sub}`);
    assert.equal(plain.matched, true, `expected match for 'orca ${sub}'`);
    assert.equal(plain.subcommand, sub);
  }

  const compoundSubcommands = [
    ['set device iphone-15', 'set device'],
    ['tab create https://example.com', 'tab create'],
    ['tab switch tab-1', 'tab switch'],
    ['tab close tab-1', 'tab close'],
    ['tab current', 'tab current'],
    ['tab list', 'tab list'],
    ['tab show', 'tab show'],
    ['tab profile', 'tab profile'],
  ];

  for (const [args, expected] of compoundSubcommands) {
    const res = detectOrcaBrowserCommand(`orca ${args}`);
    assert.equal(res.matched, true, `expected match for 'orca ${args}'`);
    assert.equal(res.subcommand, expected);
  }

  assert.equal(
    detectOrcaBrowserCommand('"C:\\Program Files\\Orca\\resources\\bin\\orca.exe" --workspace ws-1 --json goto https://a.vn').matched,
    true,
  );
  assert.equal(
    detectOrcaBrowserCommand('bash -c "orca snapshot"').matched,
    true,
  );
  assert.equal(
    detectOrcaBrowserCommand('cmd /c orca.exe tab list').matched,
    true,
  );
  assert.equal(
    detectOrcaBrowserCommand('powershell -Command "& orca.exe screenshot"').matched,
    true,
  );
  assert.equal(detectOrcaBrowserCommand('$ORCA_CLI_COMMAND goto https://a.vn').matched, true);
  assert.equal(detectOrcaBrowserCommand('& $env:ORCA_CLI_COMMAND snapshot').matched, true);
  assert.equal(detectOrcaBrowserCommand('%ORCA_CLI_COMMAND% mouse click 10 20').matched, true);
});

test('detectOrcaBrowserCommand never blocks non-browser Orca commands, strings, or explicit bypasses', () => {
  const safeCommands = [
    'orca worktree list',
    'orca repo status',
    'orca orchestration send --to session_1 --body "hi"',
    'orca plugin validate packages/orca-antifan-hub --json',
    'orca bot list',
    'orca sheets read abc',
    'orca drive ls',
    'orca docs get id1',
    'orca gmail list',
    'orca terminal create --workspace ws-1',
    'orca search "orca goto"',
    'orca status --json',
    'orca skills get orca-plugin-authoring',
    'orca automations list',
    'orca google auth status',
    'orca ports list',
    'orca reference open',
    'orca agent list',
    'orca account info',
    'orca host list',
    'orca environment list',
    'orca vm list',
    'orca diagnostics',
    'echo "orca goto https://example.com"',
    'git commit -m "chore: guard orca screenshot and orca tab create"',
    'rg "orca click" src/',
    'bash -c \'echo "orca goto"\'',
    'ANTIFAN_ALLOW_ORCA_BROWSER=1 orca goto https://example.com',
    'export ANTIFAN_ALLOW_ORCA_BROWSER=1 && orca screenshot',
    '$env:ANTIFAN_ALLOW_ORCA_BROWSER="1"; orca.exe tab list',
    '$env:ANTIFAN_ALLOW_ORCA_BROWSER = "1"; orca goto https://example.com',
    "$env:ANTIFAN_ALLOW_ORCA_BROWSER = '1'; orca snapshot",
    'echo ok #; orca goto https://x',
    '# orca goto; orca snapshot',
    'orca goto --help',
    'orca tab create -h',
  ];

  for (const cmd of safeCommands) {
    const res = detectOrcaBrowserCommand(cmd);
    assert.equal(res.matched, false, `did not expect block for: ${cmd}`);
  }

  assert.equal(
    detectOrcaBrowserCommand('$env:ANTIFAN_ALLOW_ORCA_BROWSER = "0"; orca goto https://example.com').matched,
    true,
  );
  assert.equal(
    detectOrcaBrowserCommand('$env:ANTIFAN_ALLOW_ORCA_BROWSER = "10"; orca goto https://example.com').matched,
    true,
  );
  assert.deepEqual(detectOrcaBrowserCommand('# comment line\norca snapshot'), {
    matched: true,
    subcommand: 'snapshot',
  });
  assert.deepEqual(detectOrcaBrowserCommand('echo "a # b"; orca goto https://x'), {
    matched: true,
    subcommand: 'goto',
  });
});

test('evaluateToolBefore returns REFUSED_ORCA_BROWSER_ANTIFAN_FIRST for Bash browser calls', () => {
  const denied = evaluateToolBefore(
    {
      agent: 'claude-code',
      workspaceId: 'ws-1',
      tool: 'Bash',
      input: { command: 'orca goto https://demo.myharavan.com' },
    },
    { enforceDefaultBrowser: true, bridgeAlive: true, isSessionUnlocked: false },
  );
  assert.ok(denied);
  assert.ok(denied.deny.startsWith(`${REFUSED_ORCA_BROWSER_ANTIFAN_FIRST}:`), denied.deny);
});

test('detectAntiFanFallbackUnlock detects all fallback error codes and ignores successful outputs containing code strings', () => {
  assert.ok(FALLBACK_ERROR_CODES.includes('TERMINAL_TAB_CLOSED'));
  assert.ok(FALLBACK_ERROR_CODES.includes('NO_RENDER_SURFACE'));

  for (const code of FALLBACK_ERROR_CODES) {
    assert.equal(
      detectAntiFanFallbackUnlock({
        agent: 'claude',
        tool: 'mcp__antifan-web-hub__anti_browser_navigate',
        output: { isError: true, content: [{ type: 'text', text: `${code}: fallback needed` }] },
      }),
      code,
    );
    assert.equal(
      detectAntiFanFallbackUnlock({
        agent: 'claude-code',
        tool: 'anti.screenshot.viewport',
        output: `Error: ${code}`,
      }),
      code,
    );
  }

  assert.equal(
    detectAntiFanFallbackUnlock({
      agent: 'claude',
      tool: 'anti.inspect.dom',
      output: { ok: false, message: 'failed with NO_RENDER_SURFACE' },
    }),
    'NO_RENDER_SURFACE',
  );
  assert.equal(
    detectAntiFanFallbackUnlock({
      agent: 'claude',
      tool: 'anti.browser.evaluate',
      output: { error: 'TERMINAL_TAB_CLOSED' },
    }),
    'TERMINAL_TAB_CLOSED',
  );

  // Successful tool outputs mentioning error code words must NOT unlock
  for (const benignOutput of [
    { isError: false, content: [{ type: 'text', text: '{"code":"TARGET_STALE","note":"from docs"}' }] },
    { ok: true, value: 'Error: TARGET_STALE: example in page' },
    { success: true, content: 'MCP_BRIDGE_OFFLINE: documentation text' },
    'The page mentions TARGET_STALE and MCP_BRIDGE_OFFLINE in prose.',
    'Heading\nTARGET_STALE\nexplanation paragraph',
  ]) {
    assert.equal(
      detectAntiFanFallbackUnlock({
        agent: 'claude',
        tool: 'mcp__antifan-web-hub__anti_inspect_dom',
        output: benignOutput,
      }),
      null,
    );
  }

  assert.equal(
    detectAntiFanFallbackUnlock({
      agent: 'claude',
      tool: 'Bash',
      output: 'Error: MCP_BRIDGE_OFFLINE',
    }),
    null,
  );
  assert.equal(
    detectAntiFanFallbackUnlock({
      agent: 'codex',
      tool: 'mcp__antifan-web-hub__anti_browser_navigate',
      output: 'Error: MCP_BRIDGE_OFFLINE',
    }),
    null,
  );
});

test('scopeKeyOf prefers terminalId, falls back to workspaceId, then default', () => {
  assert.equal(scopeKeyOf({ terminalId: 'term-9', workspaceId: 'ws-1' }), 'term-9');
  assert.equal(scopeKeyOf({ workspaceId: 'ws-1' }), 'ws-1');
  assert.equal(scopeKeyOf({}), 'default');
});
