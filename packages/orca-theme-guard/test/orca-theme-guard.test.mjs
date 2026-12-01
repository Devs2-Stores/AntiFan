import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import activate, { deactivate } from "../worker.mjs";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEMP_ROOTS = [];
const INITIAL_EDIT_MODE = process.env.ANTIFAN_EDIT_MODE;

after(() => {
  deactivate();
  if (INITIAL_EDIT_MODE === undefined) {
    delete process.env.ANTIFAN_EDIT_MODE;
  } else {
    process.env.ANTIFAN_EDIT_MODE = INITIAL_EDIT_MODE;
  }
  for (const dir of TEMP_ROOTS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeBoundThemeWorkspace({ bindHaravan = true, bindSapo = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-tg-"));
  TEMP_ROOTS.push(root);
  for (const sub of ["layout", "templates", "sections", "snippets", "assets", "config", "locales", "src"]) {
    fs.mkdirSync(path.join(root, sub), { recursive: true });
  }
  fs.writeFileSync(path.join(root, "sections", "hero.liquid"), "<div></div>\n", "utf8");
  fs.writeFileSync(path.join(root, "config", "settings_data.json"), "{}\n", "utf8");
  fs.writeFileSync(path.join(root, "src", "outside.ts"), "export const x = 1;\n", "utf8");
  if (bindHaravan) {
    fs.writeFileSync(
      path.join(root, ".haravan-cli_local.json"),
      JSON.stringify({
        org_id: "200001",
        theme_id: "1001507144",
        theme_name: "Demo Theme",
      }),
      "utf8",
    );
  }
  if (bindSapo) {
    fs.writeFileSync(
      path.join(root, ".sapo-cli_local.json"),
      JSON.stringify({ theme_id: "778899", store: "demo-store" }),
      "utf8",
    );
  }
  return root;
}

function mountGuard({ workspaces = [], workspaceListError = null } = {}) {
  const handlers = new Map();
  const calls = [];
  const logs = [];
  const orca = {
    hooks: {
      on(hook, fn) {
        handlers.set(hook, fn);
        return { dispose() {} };
      },
    },
    host: {
      has(method) {
        return method === "workspace.list";
      },
      async call(method) {
        calls.push(method);
        if (method === "workspace.list") {
          if (workspaceListError !== null) throw workspaceListError;
          return { workspaces, truncated: false };
        }
        throw new Error(`unexpected host method: ${method}`);
      },
    },
    log(message) {
      logs.push(message);
    },
  };
  activate(orca);
  const before = (event) => handlers.get("agent.tool.before")(event, (nextEvent) => nextEvent ?? event);
  const afterHook = (event) => handlers.get("agent.tool.after")(event, (nextEvent) => nextEvent ?? event);
  return { before, afterHook, calls, logs };
}

function wsEntry(id, wsPath, hostId = "local") {
  return {
    id,
    kind: "worktree",
    name: path.basename(wsPath),
    path: wsPath,
    branch: "main",
    hostId,
  };
}

test("denies hrv theme push --only a.liquid without --nodelete", async () => {
  const root = makeBoundThemeWorkspace();
  const { before } = mountGuard({ workspaces: [wsEntry("ws-1", root)] });
  const res = await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-1",
    tool: "Bash",
    input: { command: "hrv theme push --only a.liquid" },
  });
  assert.ok(res && typeof res.deny === "string");
  assert.ok(res.deny.startsWith("REFUSED_THEME_PUSH_NODELETE:"), res.deny);
});

test("denies hrv theme push --nodelete without --only and without --ignore config/settings_data.json", async () => {
  const root = makeBoundThemeWorkspace();
  const { before } = mountGuard({ workspaces: [wsEntry("ws-1", root)] });
  const res = await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-2",
    tool: "Bash",
    input: { command: "hrv theme push --nodelete" },
  });
  assert.ok(res && typeof res.deny === "string");
  assert.ok(res.deny.startsWith("REFUSED_THEME_PUSH_SETTINGS_DATA:"), res.deny);
});

test("allows hrv theme push --only a.liquid --nodelete in properly bound workspace", async () => {
  const root = makeBoundThemeWorkspace();
  const { before } = mountGuard({ workspaces: [wsEntry("ws-1", root)] });
  const res = await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-3",
    tool: "Bash",
    input: { command: "hrv theme push --only a.liquid --nodelete" },
  });
  assert.equal(res, undefined);
});

test("allows hrv theme push --nodelete --ignore config/settings_data.json in bound workspace", async () => {
  const root = makeBoundThemeWorkspace();
  const { before } = mountGuard({ workspaces: [wsEntry("ws-1", root)] });
  const res = await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-4",
    tool: "Bash",
    input: { command: "hrv theme push --nodelete --ignore config/settings_data.json" },
  });
  assert.equal(res, undefined);
});

test("fails closed on hrv theme push --only a.liquid --nodelete when workspace state or binding is missing", async () => {
  const root = makeBoundThemeWorkspace();
  const unboundRoot = makeBoundThemeWorkspace({ bindHaravan: false });

  const noWs = mountGuard({ workspaces: [wsEntry("ws-1", root)] });
  const resNoWs = await noWs.before({
    agent: "claude",
    workspaceId: null,
    terminalId: "term-5a",
    tool: "Bash",
    input: { command: "hrv theme push --only a.liquid --nodelete" },
  });
  assert.ok(resNoWs?.deny.startsWith("REFUSED_THEME_PUSH_UNVERIFIED:"), resNoWs?.deny);

  const failedList = mountGuard({ workspaceListError: new Error("host offline") });
  const resHostErr = await failedList.before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-5b",
    tool: "Bash",
    input: { command: "hrv theme push --only a.liquid --nodelete" },
  });
  assert.ok(resHostErr?.deny.startsWith("REFUSED_THEME_PUSH_UNVERIFIED:"), resHostErr?.deny);

  const unbound = mountGuard({ workspaces: [wsEntry("ws-2", unboundRoot)] });
  const resUnbound = await unbound.before({
    agent: "claude",
    workspaceId: "ws-2",
    terminalId: "term-5c",
    tool: "Bash",
    input: { command: "hrv theme push --only a.liquid --nodelete" },
  });
  assert.ok(resUnbound?.deny.startsWith("REFUSED_THEME_PUSH_UNVERIFIED:"), resUnbound?.deny);

  const remote = mountGuard({ workspaces: [wsEntry("ws-3", root, "ssh:prod")] });
  const resRemote = await remote.before({
    agent: "claude",
    workspaceId: "ws-3",
    terminalId: "term-5d",
    tool: "Bash",
    input: { command: "hrv theme push --only a.liquid --nodelete" },
  });
  assert.ok(resRemote?.deny.startsWith("REFUSED_THEME_PUSH_UNVERIFIED:"), resRemote?.deny);
});

test("denies hrv foreign theme id, publish, force, and cd prefix", async () => {
  const root = makeBoundThemeWorkspace();
  const { before } = mountGuard({ workspaces: [wsEntry("ws-1", root)] });

  const foreign = await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-6",
    tool: "Bash",
    input: { command: "hrv theme push 999 --only a.liquid --nodelete" },
  });
  assert.ok(foreign?.deny.startsWith("REFUSED_THEME_PUSH_FOREIGN_THEME:"), foreign?.deny);

  const publish = await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-6",
    tool: "Bash",
    input: { command: "hrv theme publish 1001507144" },
  });
  assert.ok(publish?.deny.startsWith("REFUSED_THEME_REMOTE_OP:"), publish?.deny);

  const forced = await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-6",
    tool: "Bash",
    input: { command: "hrv theme push --force --only a.liquid --nodelete" },
  });
  assert.ok(forced?.deny.startsWith("REFUSED_THEME_PUSH_SCOPE:"), forced?.deny);

  const dirChanged = await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-6",
    tool: "Bash",
    input: { command: "cd ../other && hrv theme push --only a.liquid --nodelete" },
  });
  assert.ok(dirChanged?.deny.startsWith("REFUSED_THEME_PUSH_UNVERIFIED:"), dirChanged?.deny);
});

test("gates hrv theme dev fail-closed until hrv theme info -j verifies a non-main theme", async () => {
  const root = makeBoundThemeWorkspace();
  const { before, afterHook } = mountGuard({ workspaces: [wsEntry("ws-1", root)] });

  const unverified = await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-7",
    tool: "Bash",
    input: { command: "hrv theme dev" },
  });
  assert.ok(unverified?.deny.startsWith("REFUSED_THEME_PUSH_UNVERIFIED:"), unverified?.deny);

  await afterHook({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-7",
    tool: "Bash",
    input: { command: "hrv theme info -j" },
    output: JSON.stringify({ theme_id: 1001507144, role: "main" }),
  });

  const liveDenied = await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-7",
    tool: "Bash",
    input: { command: "hrv theme dev" },
  });
  assert.ok(liveDenied?.deny.startsWith("REFUSED_THEME_PUSH_LIVE:"), liveDenied?.deny);

  await afterHook({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-7",
    tool: "Bash",
    input: { command: "hrv theme info -j" },
    output: JSON.stringify({ theme_id: 1001507144, role: "unpublished" }),
  });

  const draftAllowed = await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-7",
    tool: "Bash",
    input: { command: "hrv theme dev" },
  });
  assert.equal(draftAllowed, undefined);
});

test("denies bare shopify theme push and fails closed on scoped shopify push without draft verification", async () => {
  const root = makeBoundThemeWorkspace();
  const { before, afterHook } = mountGuard({ workspaces: [wsEntry("ws-1", root)] });

  const bareShopify = await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-8",
    tool: "Bash",
    input: { command: "shopify theme push" },
  });
  assert.ok(bareShopify?.deny.startsWith("REFUSED_THEME_PUSH_SCOPE:"), bareShopify?.deny);

  const scopedUnverified = await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-8",
    tool: "Bash",
    input: { command: "shopify theme push --theme 123456789 --store demo-shop --only sections/a.liquid --nodelete" },
  });
  assert.ok(scopedUnverified?.deny.startsWith("REFUSED_THEME_PUSH_UNVERIFIED:"), scopedUnverified?.deny);

  await afterHook({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-8",
    tool: "Bash",
    input: { command: "shopify theme list --id 123456789 --store demo-shop --json" },
    output: JSON.stringify([{ id: 123456789, name: "Draft", role: "unpublished" }]),
  });

  const scopedVerified = await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-8",
    tool: "Bash",
    input: { command: "shopify theme push --theme 123456789 --store demo-shop --only sections/a.liquid --nodelete" },
  });
  assert.equal(scopedVerified, undefined);
});

test("denies bare sapo theme push", async () => {
  const root = makeBoundThemeWorkspace({ bindHaravan: false, bindSapo: true });
  const { before } = mountGuard({ workspaces: [wsEntry("ws-1", root)] });
  const res = await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-9",
    tool: "Bash",
    input: { command: "sapo theme push" },
  });
  assert.ok(res?.deny.startsWith("REFUSED_THEME_PUSH_SCOPE:"), res?.deny);
});

test("denies Edit, Write and MultiEdit on unfetched config/settings_data.json and fails closed when cwd is missing", async () => {
  const root = makeBoundThemeWorkspace();
  const { before } = mountGuard({ workspaces: [wsEntry("ws-1", root)] });

  for (const [tool, input] of [
    ["Edit", { file_path: "config/settings_data.json", old_string: "a", new_string: "b" }],
    ["Write", { file_path: path.join(root, "config", "settings_data.json"), content: "{}" }],
    [
      "MultiEdit",
      {
        file_path: "config/settings_data.json",
        edits: [{ old_string: "a", new_string: "b" }],
      },
    ],
  ]) {
    const res = await before({
      agent: "claude",
      workspaceId: "ws-1",
      terminalId: "term-10",
      tool,
      input,
    });
    assert.ok(res?.deny.startsWith("REFUSED_SETTINGS_DATA_FETCH_FAILED:"), `${tool}: ${res?.deny}`);
  }

  const missingCwd = await before({
    agent: "claude",
    workspaceId: null,
    terminalId: "term-10",
    tool: "Edit",
    input: { file_path: "config/settings_data.json", old_string: "a", new_string: "b" },
  });
  assert.ok(missingCwd?.deny.startsWith("REFUSED_SETTINGS_DATA_FETCH_FAILED:"), missingCwd?.deny);
});

test("requires re-read after hrv theme fetch before allowing Edit on config/settings_data.json", async () => {
  const root = makeBoundThemeWorkspace();
  const { before, afterHook } = mountGuard({ workspaces: [wsEntry("ws-1", root)] });

  await afterHook({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-11",
    tool: "Bash",
    input: { command: "hrv theme fetch 1001507144 --only config/settings_data.json" },
    output: { stdout: "✓ Tải về thành công 1 file." },
  });

  const needsRead = await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-11",
    tool: "Edit",
    input: { file_path: "config/settings_data.json", old_string: "a", new_string: "b" },
  });
  assert.ok(needsRead?.deny.startsWith("REFUSED_SETTINGS_DATA_CHANGED_ON_SHOP:"), needsRead?.deny);

  await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-11",
    tool: "Read",
    input: { file_path: "config/settings_data.json" },
  });

  const allowedAfterRead = await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-11",
    tool: "Edit",
    input: { file_path: "config/settings_data.json", old_string: "a", new_string: "b" },
  });
  assert.equal(allowedAfterRead, undefined);
});

test("allows normal theme edits and enforces edit-guard-policy scope in fast mode", async () => {
  const root = makeBoundThemeWorkspace();
  const { before } = mountGuard({ workspaces: [wsEntry("ws-1", root)] });

  delete process.env.ANTIFAN_EDIT_MODE;
  const normalEdit = await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-12",
    tool: "Edit",
    input: { file_path: "sections/hero.liquid", old_string: "a", new_string: "b" },
  });
  assert.equal(normalEdit, undefined);

  process.env.ANTIFAN_EDIT_MODE = "fast";
  try {
    const outOfScope = await before({
      agent: "claude",
      workspaceId: "ws-1",
      terminalId: "term-12",
      tool: "Edit",
      input: { file_path: "src/outside.ts", old_string: "a", new_string: "b" },
    });
    assert.ok(outOfScope?.deny.startsWith("REFUSED_EDIT_SCOPE:"), outOfScope?.deny);

    const fastThemeEdit = await before({
      agent: "claude",
      workspaceId: "ws-1",
      terminalId: "term-12",
      tool: "Edit",
      input: { file_path: "sections/hero.liquid", old_string: "a", new_string: "b" },
    });
    assert.equal(fastThemeEdit, undefined);
  } finally {
    delete process.env.ANTIFAN_EDIT_MODE;
  }
});

test("allows harmless commands and read-only CLI calls without unnecessary workspace lookups", async () => {
  const root = makeBoundThemeWorkspace();
  const { before, calls } = mountGuard({ workspaces: [wsEntry("ws-1", root)] });

  for (const command of ["git status", "ls -la"]) {
    const res = await before({
      agent: "claude",
      workspaceId: "ws-1",
      terminalId: "term-13",
      tool: "Bash",
      input: { command },
    });
    assert.equal(res, undefined, `${command} must be allowed`);
  }
  assert.equal(calls.length, 0);

  for (const command of ["hrv theme info -j", "hrv theme push --help"]) {
    const res = await before({
      agent: "claude",
      workspaceId: "ws-1",
      terminalId: "term-13",
      tool: "Bash",
      input: { command },
    });
    assert.equal(res, undefined, `${command} must be allowed`);
  }
});

test("never returns deny for non-Claude agents", async () => {
  const root = makeBoundThemeWorkspace();
  const { before, calls } = mountGuard({ workspaces: [wsEntry("ws-1", root)] });

  for (const agent of ["codex", "omp", "antigravity", "opencode", "pi"]) {
    const hrvRes = await before({
      agent,
      workspaceId: "ws-1",
      terminalId: `term-${agent}`,
      tool: "Bash",
      input: { command: "hrv theme push --only a.liquid" },
    });
    assert.equal(hrvRes, undefined);

    const shopifyRes = await before({
      agent,
      workspaceId: "ws-1",
      terminalId: `term-${agent}`,
      tool: "Bash",
      input: { command: "shopify theme push" },
    });
    assert.equal(shopifyRes, undefined);

    const editRes = await before({
      agent,
      workspaceId: "ws-1",
      terminalId: `term-${agent}`,
      tool: "Edit",
      input: { file_path: "config/settings_data.json", old_string: "a", new_string: "b" },
    });
    assert.equal(editRes, undefined);
  }
  assert.equal(calls.length, 0);
});

test("ignores sapo_cli_local fallback when .haravan-cli_local.json is invalid alongside valid .sapo-cli_local.json", async () => {
  const root = makeBoundThemeWorkspace({ bindHaravan: false, bindSapo: true });
  fs.writeFileSync(path.join(root, ".haravan-cli_local.json"), "{}\n", "utf8");
  const { before } = mountGuard({ workspaces: [wsEntry("ws-1", root)] });

  const hrvRes = await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-14",
    tool: "Bash",
    input: { command: "hrv theme push --only a.liquid --nodelete" },
  });
  assert.ok(hrvRes?.deny.startsWith("REFUSED_THEME_PUSH_UNVERIFIED:"), hrvRes?.deny);

  const editRes = await before({
    agent: "claude",
    workspaceId: "ws-1",
    terminalId: "term-14",
    tool: "Edit",
    input: { file_path: "config/settings_data.json", old_string: "a", new_string: "b" },
  });
  assert.ok(editRes?.deny.startsWith("REFUSED_SETTINGS_DATA_FETCH_FAILED:"), editRes?.deny);
  assert.match(editRes?.deny ?? "", /sapo theme fetch 778899/);
});

test("worker.mjs bundle matches src/worker.ts", () => {
  const run = spawnSync(
    process.execPath,
    [path.join(PKG_ROOT, "scripts", "build.mjs"), "--check"],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
});
