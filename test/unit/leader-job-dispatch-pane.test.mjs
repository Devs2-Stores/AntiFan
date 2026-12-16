// leader-job-dispatch-pane.test.mjs - unit tests for fresh dispatch pane probing (B) and auto terminal.write send (C).
// All tests inject paneProbe/sendInput hooks through cmdDispatch internalOpts and never spawn McpStdio or write to real panes.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { EXIT, classifyFreshPaneBuffer, cmdDispatch, ensureCrSubmit, parseArgv } from "../../scripts/leader/leader-job.mjs";
import { cleanup, initJob, world, writeRun } from "./leader-job-cli-helpers.mjs";

after(cleanup);

async function runWithEnv(envPatch, fn) {
  const saved = new Map();
  for (const [k, v] of Object.entries(envPatch)) {
    saved.set(k, Object.hasOwn(process.env, k) ? process.env[k] : undefined);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  let stderr = "";
  process.stderr.write = (chunk, ...rest) => {
    stderr += String(chunk);
    return true;
  };
  try {
    const result = await fn();
    return { result, stderr };
  } finally {
    process.stderr.write = origStderrWrite;
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function makePrompt(w, j, round = 1) {
  const file = path.join(w.root, `pane-prompt-${path.basename(j.dir)}-r${round}.md`);
  fs.writeFileSync(file, `Việc của vòng ${round}. issue ${j.job().subject.issueId} host Taiz shop s.example.\nGhi report vào {{REPORT_PATH}}\n`);
  return file;
}

async function dispatchInProcess(w, argv, internalOpts = {}) {
  const { flags } = parseArgv(["dispatch", ...argv]);
  let emitted = null;
  let caught = null;
  const { result: code, stderr } = await runWithEnv(w.env, async () => {
    try {
      return await cmdDispatch(flags, {
        skipLoadGate: true,
        suppressEmit: true,
        onEmit: (o) => {
          emitted = o;
        },
        ...internalOpts,
      });
    } catch (e) {
      caught = e;
      return e?.code ?? 1;
    }
  });
  return { code, out: emitted, error: caught, stderr };
}

describe("classifyFreshPaneBuffer", () => {
  test("recognizes PowerShell, CMD, and Bash prompts after stripping ANSI", () => {
    for (const buf of [
      "Windows PowerShell\r\nCopyright\r\n\x1b[32mPS E:\\Work\\apps\\AntiFan>\x1b[0m ",
      "(venv) PS C:\\Users\\Admin\\proj> ",
      "E:\\Work\\apps\\AntiFan> ",
      "user@host:~/repo$ ",
      "Admin@DESKTOP MINGW64 /e/Work/apps/AntiFan (main)\r\n$ ",
      "bash-5.2$ ",
    ]) {
      const c = classifyFreshPaneBuffer(buf);
      assert.equal(c.readable, true, buf);
      assert.equal(c.isShell, true, buf);
      assert.equal(c.kind, "shell", buf);
    }
  });

  test("rejects Agy idle chat, OMP running, trust dialog, and PowerShell >> continuation", () => {
    const agyIdle = "\x1b[2m│ > Type your message...\x1b[0m\r\n? for shortcuts · Gemini 4 Neon (High)\r\n";
    const c1 = classifyFreshPaneBuffer(agyIdle);
    assert.equal(c1.isShell, false);
    assert.equal(c1.readable, true);
    assert.equal(c1.agent, "agy");

    const ompRunning = "anthropic/claude-opus-5-5 · 12k/200k · esc to interrupt\r\n";
    const c2 = classifyFreshPaneBuffer(ompRunning);
    assert.equal(c2.isShell, false);
    assert.equal(c2.agent, "omp");

    const psContinue = "PS E:\\Work\\apps\\AntiFan>> ";
    assert.equal(classifyFreshPaneBuffer(psContinue).isShell, false);

    assert.equal(classifyFreshPaneBuffer("").readable, false);
    assert.equal(classifyFreshPaneBuffer(null).readable, false);
  });

  test("recognizes restored PowerShell prompts contaminated by replayed OSC 11 color replies", () => {
    const cases = [
      "── phiên trước ──\r\nPS E:\\Work\\themes\\f1genz\\Purity\\Sapo-Demo-36rjicda> ]11;rgb:0707/0]11;rgb:0707/0b]11;rgb:0707/0b0]11;rgb:0707/0b0b/1111\\",
      "── phiên trước ──\r\nPS E:\\Work\\themes\\f1genz\\Purity\\Sapo-Demo-36rjicda> \r\n[93m[> ]11;rgb:0707/0]11;rgb:0707/0b]11;rgb:0707/0b0b/1111\\",
      "── phiên trước ──\r\nPS E:\\Work\\themes\\f1genz\\Purity\\Sapo-Demo-36rjicda> \r\n49m]11;rgb:0707/0b]11;rgb:0707/0b0]11;rgb:0707/0b0b/]11;rgb:0707/0b0b/1111\\",
      "PS E:\\Work\\apps\\AntiFan> \\",
    ];
    for (const buf of cases) {
      const c = classifyFreshPaneBuffer(buf);
      assert.equal(c.readable, true, buf);
      assert.equal(c.isShell, true, `must classify OSC-11 restored shell as shell: ${buf}`);
      assert.equal(c.kind, "shell", buf);
      assert.equal(c.hasOscGarbage, true, `must flag hasOscGarbage so dispatch clears PSReadLine: ${buf}`);
    }
  });
});

describe("cmdDispatch fresh pane guard & auto terminal.write", () => {
  test("PS shell prompt -> sends exact input once and records sent:true + writtenAt on output and round", async () => {
    const w = world();
    const j = initJob(w, "pane-ps");
    const prompt = makePrompt(w, j, 1);
    const sends = [];
    const fixedWrittenAt = 1765789000123;
    const res = await dispatchInProcess(
      w,
      ["--job", j.dir, "--worker", "terminal-2288", "--prompt", prompt, "--kind", "work", "--cli", "agy", "--tier", "mechanical"],
      {
        paneProbe: async (terminal) => {
          assert.equal(terminal, "terminal-2288");
          return { ok: true, buffer: "\x1b[0mPS E:\\Work\\apps\\AntiFan> " };
        },
        sendInput: async (payload) => {
          // Launcher file must already exist on disk before terminal.write executes it.
          const launcher = path.join(j.dir, "launch-r1.ps1");
          assert.equal(fs.existsSync(launcher), true, "launcher must exist before sendInput");
          sends.push(payload);
          return { written: true, writtenAt: fixedWrittenAt };
        },
      },
    );

    assert.equal(res.code, EXIT.OK, res.error?.message ?? res.stderr);
    assert.equal(sends.length, 1, "must send exactly once");
    assert.equal(sends[0].sessionId, "terminal-2288");
    assert.equal(sends[0].input, res.out.input);
    assert.equal(res.out.sent, true);
    assert.equal(res.out.writtenAt, fixedWrittenAt);
    assert.match(res.out.note, /sent to terminal-2288 via terminal\.write/);
    const saved = j.job();
    assert.equal(saved.rounds.length, 1);
    assert.equal(saved.rounds[0].sent, true);
    assert.equal(saved.rounds[0].writtenAt, fixedWrittenAt);
  });

  test("Agy chat (? for shortcuts) -> REFUSED, no round recorded, no launcher written, no sendInput", async () => {
    const w = world();
    const j = initJob(w, "pane-agy-busy");
    const prompt = makePrompt(w, j, 1);
    const sends = [];
    const res = await dispatchInProcess(
      w,
      ["--job", j.dir, "--worker", "terminal-2288", "--prompt", prompt, "--kind", "work", "--cli", "agy", "--tier", "mechanical"],
      {
        paneProbe: async () => ({
          ok: true,
          buffer: "Done.\r\n│ > Type your message... │\r\n? for shortcuts · Gemini 4 Hydrogen (Medium)\r\n",
        }),
        sendInput: async (payload) => {
          sends.push(payload);
          return { written: true, writtenAt: Date.now() };
        },
      },
    );

    assert.equal(res.code, EXIT.REFUSED);
    assert.ok(res.error, "must throw CliError");
    assert.match(res.error.message, /đang chạy agent/);
    assert.match(res.error.extra?.next ?? "", /Ctrl-C hai lần/);
    assert.match(res.error.extra?.next ?? "", /terminal\.write.*ctrl-c/);
    assert.match(res.error.extra?.next ?? "", /terminal\.create/);
    assert.match(res.error.extra?.next ?? "", /--allow-agent-pane/);
    assert.equal(sends.length, 0, "must not send input into agent chat");
    assert.equal(j.job().rounds.length, 0, "must not record a new round");
    assert.equal(fs.existsSync(path.join(j.dir, "launch-r1.ps1")), false, "must not write launcher on refusal");
  });

  test("--allow-agent-pane requires --reason; with --reason it allows without auto-sending", async () => {
    const w = world();
    const j = initJob(w, "pane-allow-agent");
    const prompt = makePrompt(w, j, 1);
    const sends = [];
    const probe = async () => ({ ok: true, buffer: "? for shortcuts\r\n" });
    const sendInput = async (p) => {
      sends.push(p);
      return { written: true, writtenAt: Date.now() };
    };

    const missingReason = await dispatchInProcess(
      w,
      ["--job", j.dir, "--worker", "terminal-2288", "--prompt", prompt, "--kind", "work", "--cli", "agy", "--tier", "mechanical", "--allow-agent-pane"],
      { paneProbe: probe, sendInput },
    );
    assert.equal(missingReason.code, EXIT.USAGE);
    assert.match(missingReason.error.message, /--allow-agent-pane needs --reason/);
    assert.equal(j.job().rounds.length, 0);

    const allowed = await dispatchInProcess(
      w,
      ["--job", j.dir, "--worker", "terminal-2288", "--prompt", prompt, "--kind", "work", "--cli", "agy", "--tier", "mechanical", "--allow-agent-pane", "--reason", "custom prompt"],
      { paneProbe: probe, sendInput },
    );
    assert.equal(allowed.code, EXIT.OK, allowed.error?.message ?? allowed.stderr);
    assert.equal(sends.length, 0, "override does not auto-send to non-shell tail");
    assert.equal(allowed.out.sent, false);
    assert.equal(allowed.out.allowAgentPane.reason, "custom prompt");
    assert.equal(j.job().rounds.length, 1);
    assert.equal(j.job().rounds[0].allowAgentPane.reason, "custom prompt");
  });

  test("probe error -> does not send, warns stderr, prints input with clear manual-send note", async () => {
    const w = world();
    const j = initJob(w, "pane-probe-err");
    const prompt = makePrompt(w, j, 1);
    const sends = [];
    const res = await dispatchInProcess(
      w,
      ["--job", j.dir, "--worker", "terminal-2288", "--prompt", prompt, "--kind", "work", "--cli", "agy", "--tier", "mechanical"],
      {
        paneProbe: async () => {
          throw new Error("MCP_BRIDGE_OFFLINE");
        },
        sendInput: async (p) => {
          sends.push(p);
          return { written: true, writtenAt: Date.now() };
        },
      },
    );

    assert.equal(res.code, EXIT.OK, res.error?.message ?? res.stderr);
    assert.equal(sends.length, 0);
    assert.equal(res.out.sent, false);
    assert.match(res.out.paneProbeError, /MCP_BRIDGE_OFFLINE/);
    assert.match(res.stderr, /warning:.*MCP_BRIDGE_OFFLINE/);
    assert.match(res.out.note, /chưa gửi: terminal\.write \{input\} ngay/);
    assert.equal(j.job().rounds.length, 1);
    assert.equal(j.job().rounds[0].sent, undefined);
  });

  test("--no-send on PS shell prompt -> probes cleanly, does not call sendInput, records round", async () => {
    const w = world();
    const j = initJob(w, "pane-no-send");
    const prompt = makePrompt(w, j, 1);
    let probed = 0;
    const sends = [];
    const res = await dispatchInProcess(
      w,
      ["--job", j.dir, "--worker", "terminal-2288", "--prompt", prompt, "--kind", "work", "--cli", "agy", "--tier", "mechanical", "--no-send"],
      {
        paneProbe: async () => {
          probed++;
          return { ok: true, buffer: "PS E:\\Work\\apps\\AntiFan> " };
        },
        sendInput: async (p) => {
          sends.push(p);
          return { written: true, writtenAt: Date.now() };
        },
      },
    );

    assert.equal(res.code, EXIT.OK, res.error?.message ?? res.stderr);
    assert.equal(probed, 1);
    assert.equal(sends.length, 0, "--no-send must not call sendInput");
    assert.equal(res.out.sent, false);
    assert.match(res.out.note, /--no-send/);
    assert.match(res.out.note, /terminal\.write \{input\}/);
    assert.equal(j.job().rounds.length, 1);
  });

  test("followup mode skips fresh pane probe and auto-send completely", async () => {
    const w = world();
    const j = initJob(w, "pane-followup");
    writeRun(w, "terminal-2288", { ompSessionId: "omp-1", state: "idle", runSeq: 1 });
    const prompt = makePrompt(w, j, 1);
    let probed = 0;
    let sent = 0;
    const res = await dispatchInProcess(
      w,
      ["--job", j.dir, "--worker", "terminal-2288", "--prompt", prompt, "--kind", "followup", "--cli", "omp", "--reason", "followup test", "--tier", "standard"],
      {
        paneProbe: async () => {
          probed++;
          return { ok: true, buffer: "? for shortcuts\r\n" };
        },
        sendInput: async () => {
          sent++;
          return { written: true, writtenAt: Date.now() };
        },
      },
    );

    assert.equal(res.code, EXIT.OK, res.error?.message ?? res.stderr);
    assert.equal(res.out.mode, "followup");
    assert.equal(probed, 0, "followup must not run fresh paneProbe");
    assert.equal(sent, 0, "followup must not auto-send");
    assert.equal(res.out.sent, undefined);
    assert.ok(res.out.message, "followup still prints message");
  });

  test("restored PS shell with OSC 11 reply garbage -> cancels dirty PSReadLine line then auto-sends launcher (with or without --allow-agent-pane)", async () => {
    const w = world();
    const j = initJob(w, "pane-osc11-shell");
    const prompt = makePrompt(w, j, 1);
    const sends = [];
    const fixedWrittenAt = 1765789000999;
    const oscBuf =
      "old agy output\r\n── phiên trước ──\r\n" +
      "PS E:\\Work\\themes\\f1genz\\Purity\\Sapo-Demo-36rjicda> ]11;rgb:0707/0]11;rgb:0707/0b]11;rgb:0707/0b0b/1111\\";
    const res = await dispatchInProcess(
      w,
      [
        "--job", j.dir,
        "--worker", "terminal-2329",
        "--prompt", prompt,
        "--kind", "work",
        "--cli", "agy",
        "--tier", "mechanical",
        "--allow-agent-pane",
        "--reason", "restored shell with OSC 11 tail",
      ],
      {
        paneProbe: async () => ({ ok: true, buffer: oscBuf }),
        sendInput: async (payload) => {
          sends.push(payload);
          return { written: true, writtenAt: fixedWrittenAt };
        },
      },
    );

    assert.equal(res.code, EXIT.OK, res.error?.message ?? res.stderr);
    assert.equal(sends.length, 2, "must clear dirty PSReadLine line via ctrl-c before sending launcher");
    assert.deepEqual(sends[0], { sessionId: "terminal-2329", key: "ctrl-c" });
    assert.equal(sends[1].sessionId, "terminal-2329");
    assert.equal(sends[1].input, res.out.input);
    assert.equal(res.out.sent, true);
    assert.equal(res.out.writtenAt, fixedWrittenAt);
    assert.equal(j.job().rounds[0].sent, true);
  });

  test("R3-8: classifyFreshPaneBuffer marks PowerShell startup banner as shell-booting (never agent) and ensureCrSubmit normalizes LF/CRLF to CR", () => {
    const banner = "Windows PowerShell\r\nCopyright (C) Microsoft Corporation. All rights reserved.\r\n\r\nInstall the latest PowerShell for new features and improvements! https://aka.ms/PSWindows\r\n";
    const cls = classifyFreshPaneBuffer(banner);
    assert.equal(cls.isShell, false);
    assert.equal(cls.readable, false);
    assert.equal(cls.kind, "shell-booting");

    assert.equal(ensureCrSubmit('& "E:/job/launch-r1.ps1"\n'), '& "E:/job/launch-r1.ps1"\r');
    assert.equal(ensureCrSubmit('& "E:/job/launch-r1.ps1"\r\n'), '& "E:/job/launch-r1.ps1"\r');
    assert.equal(ensureCrSubmit('& "E:/job/launch-r1.ps1"'), '& "E:/job/launch-r1.ps1"\r');
    assert.equal(ensureCrSubmit('& "E:/job/launch-r1.ps1"\r'), '& "E:/job/launch-r1.ps1"\r');
  });
});
