import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AntigravityRuntime,
  catalogFrom,
  configChange,
  modelChoices,
  permissionOutcome,
  turnPicks,
  settings,
} from "../plugin.js";

class MemoryStorage {
  map = new Map();
  get length() { return this.map.size; }
  key(index) { return [...this.map.keys()][index] ?? null; }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
  setItem(key, value) { this.map.set(key, String(value)); }
  removeItem(key) { this.map.delete(key); }
}

const OPENED = {
  models: {
    availableModels: [
      { modelId: "gemini-4-neon-high" }, { modelId: "gemini-4-neon-low" },
      { modelId: "gemini-3.8-flash-low" }, { modelId: "gpt-oss-120b-medium" },
    ],
  },
  configOptions: [
    { id: "model", currentValue: "gemini-4-neon", options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
      { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
    ] },
    { id: "thought_level", currentValue: "high", options: [
      { value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" },
    ] },
    { id: "mode", currentValue: "default", options: [{ value: "default" }, { value: "auto" }] },
  ],
};

/** A scripted `agy acp`: answers ACP over the host process interface and
 * plays each prompt's `script(ctx)` against the plugin's MCP bridge. */
function fakeAgy({ script, failNew, failLoad, loadError, refusePromptWrite, replay = "" }) {
  const calls = [];
  const sessions = new Set();
  let nextSession = 0;
  const spawn = async (id, options) => {
    assert.equal(id, "agy");
    let resolveExit;
    const exited = new Promise((resolve) => { resolveExit = resolve; });
    const out = (message) => queueMicrotask(() => options.onStdout(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`));
    const update = (sessionId, update) => out({ method: "session/update", params: { sessionId, update } });
    let buffer = "";
    let permissionId = 1000;
    const permissions = new Map();
    const handle = async ({ id, method, params, result }) => {
      if (method === undefined) { permissions.get(id)?.(result); return; }
      calls.push({ method, params });
      const reply = (result) => out({ id, result });
      if (method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { load: {}, close: {} } } });
      if (method === "session/new") {
        if (failNew) return out({ id, error: { code: -32000, message: "Authentication required" } });
        const sessionId = `s${++nextSession}`;
        sessions.add(sessionId);
        return reply({ sessionId, ...OPENED });
      }
      if (method === "session/load") {
        if (loadError) return out({ id, error: loadError });
        if (failLoad || !sessions.has(params.sessionId)) return out({ id, error: { code: -32002, message: "Session not found" } });
        if (replay) update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: replay } });
        return queueMicrotask(() => reply(OPENED));
      }
      if (method === "session/set_config_option") return reply({ configOptions: OPENED.configOptions });
      if (method === "session/close") return reply({});
      if (method === "session/prompt") {
        const { sessionId } = params;
        const ctx = {
          text: (text) => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
          tool: async (name, args) => {
            const toolCallId = `call${permissionId}`;
            update(sessionId, { sessionUpdate: "tool_call", toolCallId, name: `mcp_buzz_${name}`, title: `Run mcp_buzz_${name}`, status: "pending" });
            const requestId = `perm:${permissionId++}`;
            const decision = await new Promise((resolve) => {
              permissions.set(requestId, resolve);
              out({ id: requestId, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId, name: `mcp_buzz_${name}` }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
            });
            if (decision.outcome.optionId !== "allow") return { denied: true };
            const server = params._bridge ?? fake.bridges.at(-1);
            return server.handler({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
          },
        };
        await script(ctx, calls);
        return reply({ stopReason: "end_turn" });
      }
      out({ id, error: { code: -32601, message: "no" } });
    };
    return {
      write: async (data) => {
        if (refusePromptWrite && data.includes('"session/prompt"')) throw new Error("stdin closed");
        buffer += data;
        let newline;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.trim()) void handle(JSON.parse(line));
        }
      },
      end: async () => resolveExit(0),
      kill: async () => resolveExit(null),
      exited,
    };
  };
  const fake = { calls, spawn, bridges: [] };
  return fake;
}

function fakeHost(agy) {
  let token = 0;
  return {
    spawn: agy.spawn,
    resolveDirectory: async (path) => path.replace("~", "/home/me"),
    readFile: async () => new Uint8Array(),
    serveMcp: async (handler) => {
      let close;
      const bridge = {
        url: `http://127.0.0.1:9/mcp`,
        headers: [{ name: "Authorization", value: `Bearer t${++token}` }],
        handler,
        closed: new Promise((resolve) => { close = resolve; }),
        close: async () => close(),
      };
      agy.bridges.push(bridge);
      return bridge;
    },
  };
}

function fakeKit() {
  const kit = {
    replies: [],
    posts: [],
    prompts: [],
    restored: 0,
    conversation: async (delivery) => delivery.conversation,
    systemPrompt: async (_delivery, options) => `SYSTEM(${options.instructions})`,
    turnPrompt: async (_delivery, conversation, options) => {
      kit.prompts.push(options?.cursor);
      const n = kit.prompts.length;
      return { text: `PROMPT ${n}`, cursor: `cursor-${n}`, restore: () => { kit.restored++; } };
    },
    standalonePrompt: (_agent, text) => `STANDALONE ${text}`,
    tools: () => async (message) => {
      kit.posts.push(message.params);
      return { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "ok" }] } };
    },
    reply: async (_agent, conversation, text, options) => { kit.replies.push({ where: conversation.key, text, options }); },
  };
  return kit;
}

function delivery(overrides = {}) {
  let working;
  const d = {
    agent: { key: "relay|agentpub", pubkey: "agentpub" },
    config: { ...settings(), instructions: "be brief" },
    conversation: { key: "chan/root1", channel: "chan", root: "root1", topLevel: false, where: "#chan" },
    signal: new AbortController().signal,
    workingUntil: (done) => { working = done; },
    steps: [],
    step: (tool, _target, origin) => d.steps.push([tool, origin]),
    get working() { return working; },
    ...overrides,
  };
  return d;
}

async function runTurn(runtime, d) {
  await runtime.run(d);
  await d.working;
  // The lane settles after the reply is out; wait for it to drain.
  await Promise.all([...runtime.jobs].map((job) => job.done));
}

test("a first turn opens a session with Buzz tools and posts exactly one reply", async () => {
  const agy = fakeAgy({ script: async (ctx) => { ctx.text("thinking out loud"); await ctx.tool("send", { text: "hi", final: true }); } });
  const kit = fakeKit();
  const storage = new MemoryStorage();
  const runtime = new AntigravityRuntime(fakeHost(agy), kit, storage);
  const d = delivery();
  await runTurn(runtime, d);

  const opened = agy.calls.find((call) => call.method === "session/new");
  assert.deepEqual(opened.params.mcpServers, [{ type: "http", name: "buzz", url: "http://127.0.0.1:9/mcp", headers: [{ name: "Authorization", value: "Bearer t1" }] }]);
  assert.match(opened.params._meta.antigravity.systemPrompt.append, /^SYSTEM\(be brief\)/);
  assert.equal(opened.params.cwd, "/home/me/.buzz");
  assert.deepEqual(agy.calls.find((call) => call.method === "session/set_config_option").params, { sessionId: "s1", configId: "mode", value: "auto" });
  assert.deepEqual(agy.calls.find((call) => call.method === "session/prompt").params.prompt, [{ type: "text", text: "PROMPT 1" }]);
  assert.deepEqual(kit.posts, [{ name: "send", arguments: { text: "hi", final: true } }]);
  assert.deepEqual(kit.replies, []);
  assert.deepEqual(d.steps, [["send", "buzz"]]);
  const saved = JSON.parse([...storage.map.values()][0]);
  assert.equal(saved.sessionId, "s1");
  assert.equal(saved.cursor, "cursor-1");
  assert.deepEqual(runtime.sessions("relay|agentpub").map(({ channelId, root, status }) => ({ channelId, root, status })), [{ channelId: "chan", root: "root1", status: "Idle" }]);
});

test("a later turn loads the saved session with a fresh token and its cursor, ignoring replayed text", async () => {
  const turns = [
    async (ctx) => { await ctx.tool("send", { text: "first", final: true }); },
    async (ctx) => { ctx.text("second answer"); },
  ];
  const agy = fakeAgy({ script: (ctx) => turns.shift()(ctx), replay: "first" });
  const kit = fakeKit();
  const runtime = new AntigravityRuntime(fakeHost(agy), kit, new MemoryStorage());
  await runTurn(runtime, delivery());
  await runTurn(runtime, delivery());

  const load = agy.calls.find((call) => call.method === "session/load");
  assert.equal(load.params.sessionId, "s1");
  assert.deepEqual(load.params.mcpServers[0].headers, [{ name: "Authorization", value: "Bearer t2" }]);
  assert.deepEqual(kit.prompts, [undefined, "cursor-1"]);
  assert.equal(agy.calls.filter((call) => call.method === "session/new").length, 1);
  // The fallback reply is only this turn's text, posted once.
  assert.deepEqual(kit.replies.map(({ text }) => text), ["second answer"]);
});

test("a progress post doesn't stop the last message from being the reply", async () => {
  const agy = fakeAgy({ script: async (ctx) => { await ctx.tool("send", { text: "working on it" }); ctx.text("Here is the answer."); } });
  const kit = fakeKit();
  const runtime = new AntigravityRuntime(fakeHost(agy), kit, new MemoryStorage());
  await runTurn(runtime, delivery());
  assert.deepEqual(kit.posts.map(({ arguments: args }) => args.text), ["working on it"]);
  assert.deepEqual(kit.replies.map(({ text }) => text), ["Here is the answer."]);
});

test("MCP notifications get no JSON-RPC answer", async () => {
  const agy = fakeAgy({ script: async () => {
    const answer = await agy.bridges.at(-1).handler({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(answer, undefined);
  } });
  const kit = fakeKit();
  const runtime = new AntigravityRuntime(fakeHost(agy), kit, new MemoryStorage());
  await runTurn(runtime, delivery());
});

test("a saved session agy no longer has starts a new one shown the whole conversation", async () => {
  const agy = fakeAgy({ script: async (ctx) => { ctx.text("ok"); } });
  const kit = fakeKit();
  const storage = new MemoryStorage();
  const runtime = new AntigravityRuntime(fakeHost(agy), kit, storage);
  storage.setItem(runtime.store.key("relay|agentpub", "chan/root1"), JSON.stringify({ sessionId: "gone", cwd: "/home/me/.buzz", cursor: "old" }));
  await runTurn(runtime, delivery());
  assert.deepEqual(kit.prompts, [undefined]);
  assert.equal(JSON.parse(storage.getItem(runtime.store.key("relay|agentpub", "chan/root1"))).sessionId, "s1");
});

test("a turn that fails before submission gives its notes back and tells the owner", async () => {
  const agy = fakeAgy({ failNew: true, script: async () => {} });
  const kit = fakeKit();
  const runtime = new AntigravityRuntime(fakeHost(agy), kit, new MemoryStorage());
  const d = delivery();
  await runtime.run(d);
  await assert.rejects(d.working, /agy acp --login/);
  assert.equal(kit.replies.length, 1);
  assert.match(kit.replies[0].text, /agy acp --login/);
  assert.equal(kit.replies[0].options.notifyOwner, true);
  // turnPrompt runs after the session opens, so nothing was taken.
  assert.equal(kit.restored, 0);
  assert.equal(agy.calls.some((call) => call.method === "session/prompt"), false);
});

test("a load that fails for another reason keeps the saved session", async () => {
  const agy = fakeAgy({ loadError: { code: -32603, message: "backend unavailable" }, script: async () => {} });
  const kit = fakeKit();
  const storage = new MemoryStorage();
  const runtime = new AntigravityRuntime(fakeHost(agy), kit, storage);
  const key = runtime.store.key("relay|agentpub", "chan/root1");
  const saved = JSON.stringify({ sessionId: "keep", cwd: "/home/me/.buzz", cursor: "old" });
  storage.setItem(key, saved);
  const d = delivery();
  await runtime.run(d);
  await assert.rejects(d.working, /backend unavailable/);
  assert.equal(storage.getItem(key), saved);
  assert.equal(agy.calls.some((call) => call.method === "session/new"), false);
});

test("a prompt agy never received gives back its notes and saves no cursor", async () => {
  const agy = fakeAgy({ refusePromptWrite: true, script: async () => {} });
  const kit = fakeKit();
  const storage = new MemoryStorage();
  const runtime = new AntigravityRuntime(fakeHost(agy), kit, storage);
  const d = delivery();
  await runtime.run(d);
  await assert.rejects(d.working, /stdin closed/);
  assert.equal(kit.restored, 1);
  assert.equal(storage.length, 0);
});

test("a request that is no longer current gives back the notes it took", async () => {
  const agy = fakeAgy({ script: async () => {} });
  const kit = fakeKit();
  const runtime = new AntigravityRuntime(fakeHost(agy), kit, new MemoryStorage());
  let checks = 0;
  const d = delivery({ current: () => ++checks < 2, ignored: () => {} });
  await runTurn(runtime, d);
  assert.equal(kit.restored, 1);
  assert.equal(agy.calls.some((call) => call.method === "session/prompt"), false);
});

test("Stop ends the turn quietly", async () => {
  let release;
  const agy = fakeAgy({ script: () => new Promise((resolve) => { release = resolve; }) });
  const kit = fakeKit();
  const runtime = new AntigravityRuntime(fakeHost(agy), kit, new MemoryStorage());
  let stop;
  const d = delivery({ interruptible: (fn) => { stop = fn; } });
  await runtime.run(d);
  while (!agy.calls.some((call) => call.method === "session/prompt")) await new Promise((r) => setTimeout(r, 5));
  await stop();
  release();
  assert.deepEqual(await d.working, { ok: true, stopped: true });
  assert.deepEqual(kit.replies, []);
  assert.equal(runtime.jobs.size, 0);
});

test("permission requests allow Buzz tools and deny the rest unless everything is allowed", () => {
  const options = [{ optionId: "a", kind: "allow_once" }, { optionId: "d", kind: "reject_once" }];
  assert.deepEqual(permissionOutcome({ toolCall: { name: "mcp_buzz_send" }, options }, "buzz"), { outcome: { outcome: "selected", optionId: "a" } });
  assert.deepEqual(permissionOutcome({ toolCall: { name: "run_command" }, options }, "buzz"), { outcome: { outcome: "selected", optionId: "d" } });
  assert.deepEqual(permissionOutcome({ toolCall: { name: "run_command" }, options }, "all"), { outcome: { outcome: "selected", optionId: "a" } });
  assert.deepEqual(permissionOutcome({ toolCall: { name: "run_command" }, options: [] }, "buzz"), { outcome: { outcome: "cancelled" } });
});

test("the catalog pairs models with the thinking levels agy offers for each", () => {
  const catalog = catalogFrom(OPENED);
  assert.equal(catalog.defaultModel, "gemini-4-neon");
  assert.equal(catalog.defaultEffort, "high");
  assert.deepEqual(catalog.models.map(({ id, efforts }) => [id, efforts.map((level) => level.id)]), [
    ["gemini-4-neon", ["low", "high"]],
    ["gemini-3.8-flash", ["low"]],
    ["gpt-oss-120b-medium", []],
  ]);
});

test("config changes skip current values and refuse unknown ones unless lenient", () => {
  assert.equal(configChange(OPENED, "model", "gemini-4-neon"), undefined);
  assert.deepEqual(configChange(OPENED, "thought_level", "low"), { configId: "thought_level", value: "low" });
  assert.throws(() => configChange(OPENED, "model", "nope", { label: "Model" }), /Model "nope" isn't available/);
  assert.equal(configChange(OPENED, "thought_level", "xhigh", { strict: false }), undefined);
});

test("a model picked for one message doesn't inherit another model's thinking level", () => {
  const config = { ...settings(), model: "gemini-4-neon", effort: "xhigh" };
  assert.deepEqual(turnPicks(config, {}), { model: "gemini-4-neon", effort: "xhigh", explicitEffort: false, mode: "auto" });
  assert.deepEqual(turnPicks(config, { model: "gemini-3.8-flash" }), { model: "gemini-3.8-flash", effort: "", explicitEffort: false, mode: "auto" });
  assert.deepEqual(turnPicks(config, { model: "gemini-3.8-flash", effort: "low" }), { model: "gemini-3.8-flash", effort: "low", explicitEffort: true, mode: "auto" });
});

test("a turn sets the model before its thinking level", async () => {
  const agy = fakeAgy({ script: async (ctx) => { ctx.text("ok"); } });
  const runtime = new AntigravityRuntime(fakeHost(agy), fakeKit(), new MemoryStorage());
  await runTurn(runtime, delivery({ model: "gemini-3.8-flash", config: { ...settings(), model: "gemini-4-neon", effort: "low" } }));
  assert.deepEqual(agy.calls.filter((call) => call.method === "session/set_config_option").map((call) => [call.params.configId, call.params.value]),
    [["model", "gemini-3.8-flash"], ["mode", "auto"]]);
});

test("permission answers prefer one-time options over persistent ones listed first", () => {
  const options = [
    { optionId: "aa", kind: "allow_always" }, { optionId: "ra", kind: "reject_always" },
    { optionId: "a", kind: "allow_once" }, { optionId: "r", kind: "reject_once" },
  ];
  assert.deepEqual(permissionOutcome({ toolCall: { name: "mcp_buzz_send" }, options }, "buzz"), { outcome: { outcome: "selected", optionId: "a" } });
  assert.deepEqual(permissionOutcome({ toolCall: { name: "run_command" }, options }, "buzz"), { outcome: { outcome: "selected", optionId: "r" } });
  assert.deepEqual(permissionOutcome({ toolCall: { name: "run_command" }, options: options.slice(0, 2) }, "buzz"), { outcome: { outcome: "selected", optionId: "ra" } });
});

test("a Buzz tool is recognised only by its structured name", () => {
  const options = [{ optionId: "a", kind: "allow_once" }, { optionId: "d", kind: "reject_once" }];
  assert.deepEqual(permissionOutcome({ toolCall: { title: "Run mcp_buzz_send" }, options }, "buzz"), { outcome: { outcome: "selected", optionId: "d" } });
});

test("Stop on a request queued behind a long turn settles at once as stopped", async () => {
  let release;
  const agy = fakeAgy({ script: () => new Promise((resolve) => { release = resolve; }) });
  const kit = fakeKit();
  const runtime = new AntigravityRuntime(fakeHost(agy), kit, new MemoryStorage());
  const first = delivery();
  await runtime.run(first);
  while (!agy.calls.some((call) => call.method === "session/prompt")) await new Promise((r) => setTimeout(r, 5));
  let stop;
  const second = delivery({ interruptible: (fn) => { stop = fn; } });
  await runtime.run(second);
  await stop();
  assert.deepEqual(await second.working, { ok: true, stopped: true });
  assert.equal(agy.calls.filter((call) => call.method === "session/prompt").length, 1);
  release();
  await first.working;
  await Promise.all([...runtime.jobs].map((job) => job.done));
  assert.equal(kit.prompts.length, 1);
  assert.deepEqual(kit.replies, []);
});

test("model choices name the defaults and keep a saved value agy no longer offers", () => {
  const catalog = catalogFrom(OPENED);
  const { models, efforts } = modelChoices(catalog, { model: "", effort: "" });
  assert.equal(models[0].label, "Gemini 4 Neon · Default");
  assert.deepEqual(efforts.map(({ value, label }) => [value, label]), [["", "High · Default"], ["low", "Low"], ["high", "High"]]);
  const old = modelChoices(catalog, { model: "gemini-2", effort: "max" });
  assert.equal(old.models.at(-1).label, "gemini-2 (unavailable)");
  assert.equal(old.efforts.at(-1).label, "max (unavailable)");
});
