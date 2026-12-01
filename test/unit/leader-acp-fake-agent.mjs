#!/usr/bin/env node
// Fake ACP stdio agent fixture for testing scripts/leader/acp-worker.mjs.

import { spawn } from "node:child_process";
import * as fs from "node:fs";

function parseFakeArgs(argv) {
  const out = {
    scenario: "happy",
    cliFlavor: "omp",
    traceFile: null,
    grandchildPidFile: null,
    burstCount: 20,
    postBurstDelayMs: 350,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--scenario") {
      out.scenario = v;
      i++;
    } else if (k === "--cli-flavor") {
      out.cliFlavor = v;
      i++;
    } else if (k === "--trace-file") {
      out.traceFile = v;
      i++;
    } else if (k === "--grandchild-pid-file") {
      out.grandchildPidFile = v;
      i++;
    } else if (k === "--burst-count") {
      out.burstCount = Number(v);
      i++;
    } else if (k === "--post-burst-delay-ms") {
      out.postBurstDelayMs = Number(v);
      i++;
    }
  }
  return out;
}

const opts = parseFakeArgs(process.argv.slice(2));

function trace(entry) {
  if (!opts.traceFile) return;
  fs.appendFileSync(opts.traceFile, `${JSON.stringify({ at: Date.now(), ...entry })}\n`, "utf8");
}

function send(msg) {
  trace({ dir: "tx", msg });
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

trace({
  dir: "meta",
  pid: process.pid,
  cwd: process.cwd(),
  argv: process.argv.slice(2),
  testEnv: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("TEST_") || k === "AGY_CLI_DISABLE_AUTO_UPDATE")),
});

const sessionId = "sess-fake-001";
const configState = {
  model: opts.cliFlavor === "agy" ? "gemini-4-neon" : "anthropic/claude-haiku-4-5",
  effort: opts.cliFlavor === "agy" ? "high" : "low",
};

function currentConfigOptions() {
  if (opts.cliFlavor === "agy") {
    return [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: configState.model,
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        ],
      },
      {
        id: "thought_level",
        name: "Thinking Level",
        category: "thought_level",
        type: "select",
        currentValue: configState.effort,
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ];
  }
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: configState.model,
      options: [
        { value: "anthropic/claude-haiku-4-5", name: "Claude Haiku 4.5" },
        { value: "devin/swe-2-1", name: "SWE 2.1" },
      ],
    },
    {
      id: "thinking",
      name: "Thinking",
      category: "thought_level",
      type: "select",
      currentValue: configState.effort,
      options: [
        { value: "low", name: "low" },
        { value: "medium", name: "medium" },
        { value: "high", name: "high" },
      ],
    },
  ];
}

let serverReqId = 9000;
const pendingServerReqs = new Map();

function sendServerRequest(method, params) {
  const id = serverReqId++;
  return new Promise((resolve, reject) => {
    pendingServerReqs.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function handlePrompt(reqId, params) {
  const sid = params?.sessionId;
  if (opts.scenario === "rpc-error") {
    send({ jsonrpc: "2.0", id: reqId, error: { code: -32001, message: "Model quota exhausted" } });
    return;
  }

  if (opts.scenario === "crash-mid-turn") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial-" } } },
    });
    process.stderr.write("fatal crash mid-turn\n");
    setTimeout(() => process.exit(137), 30);
    return;
  }

  if (opts.scenario === "hang-cancel") {
    if (opts.grandchildPidFile) {
      const grandchild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
        stdio: "ignore",
        windowsHide: true,
      });
      fs.writeFileSync(opts.grandchildPidFile, String(grandchild.pid), "utf8");
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } } },
    });
    // Intentionally leave session/prompt pending until cancelled and tree-killed.
    return;
  }

  if (opts.scenario === "burst") {
    for (let i = 0; i < opts.burstCount; i++) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `chunk-${i}` } },
        },
      });
    }
    await sleep(opts.postBurstDelayMs);
    send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "end_turn" } });
    return;
  }

  // happy / permission-always / permission-none
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: sid,
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } },
    },
  });

  const permOptions =
    opts.scenario === "permission-always"
      ? [
          { optionId: "reject-once", name: "Deny", kind: "reject_once" },
          { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
        ]
      : opts.scenario === "permission-none"
        ? [
            { optionId: "reject-once", name: "Deny", kind: "reject_once" },
            { optionId: "reject-always", name: "Always deny", kind: "reject_always" },
          ]
        : [
            { optionId: "reject-once", name: "Deny", kind: "reject_once" },
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
          ];

  const permReply = await sendServerRequest("session/request_permission", {
    sessionId: sid,
    toolCall: { toolCallId: "call-1", title: "Run echo", kind: "execute" },
    options: permOptions,
  });

  if (permReply?.outcome?.outcome !== "selected") {
    send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "cancelled" } });
    return;
  }

  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: sid,
      update: { sessionUpdate: "tool_call", toolCallId: "call-1", status: "completed" },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: sid,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
    },
  });
  send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "end_turn" } });
}

function handleMessage(msg) {
  trace({ dir: "rx", msg });
  if (typeof msg.method !== "string" && msg.id != null) {
    const waiter = pendingServerReqs.get(msg.id);
    if (waiter) {
      pendingServerReqs.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message));
      else waiter.resolve(msg.result);
    }
    return;
  }

  if (msg.method === "initialize") {
    if (opts.scenario === "crash-init") {
      process.stderr.write("init failed boom\n");
      process.exit(42);
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: `fake-${opts.cliFlavor}`, version: "1.0.0" },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const result = {
      sessionId,
      configOptions: currentConfigOptions(),
      modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
    };
    if (opts.cliFlavor === "agy") {
      result.models = {
        currentModelId: "gemini-4-neon-high",
        availableModels: [
          { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
          { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
        ],
      };
    }
    send({ jsonrpc: "2.0", id: msg.id, result });
    return;
  }

  if (msg.method === "session/set_model") {
    if (opts.cliFlavor === "omp") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32603, message: "Internal error", data: { details: "Unknown ACP ext method: session/set_model" } },
      });
      return;
    }
    configState.model = msg.params?.modelId ?? configState.model;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "model") configState.model = msg.params.value;
    if (msg.params?.configId === "thought_level" || msg.params?.configId === "thinking") {
      configState.effort = msg.params.value;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: currentConfigOptions() } });
    return;
  }

  if (msg.method === "session/prompt") {
    void handlePrompt(msg.id, msg.params);
    return;
  }

  if (msg.method === "session/cancel") {
    return;
  }

  if (msg.id != null) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Unknown method: ${msg.method}` } });
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, nl).replace(/\r$/, "").trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    try {
      handleMessage(JSON.parse(line));
    } catch {}
  }
});
process.stdin.on("end", () => {
  if (opts.scenario !== "hang-cancel") {
    process.exit(0);
  }
});
