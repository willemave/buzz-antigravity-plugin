// Antigravity agents for Buzz: an agent type whose agents run the local
// Antigravity CLI (`agy acp`) over the Agent Client Protocol. Each Buzz
// conversation is one durable ACP session, loaded again for every turn; the
// agent answers with the Buzz tools, served to agy over loopback HTTP MCP.
//
// Self-contained ES module: no imports, no top-level work.

export const inject = ["react", "agents", "host"];

export const TYPE_ID = "antigravity";
export const PLUGIN_VERSION = "0.1.0";
export const MCP_SERVER_NAME = "buzz";
const STORAGE_PREFIX = "buzz-antigravity/session/v1/";
const MAX_FRAME = 8 * 1024 * 1024;
const WRITE_CHUNK = 64 * 1024;
const INIT_TIMEOUT_MS = 60_000;
const SESSION_TIMEOUT_MS = 120_000;
const CONFIG_TIMEOUT_MS = 30_000;
const CANCEL_GRACE_MS = 2_000;
const CATALOG_TTL_MS = 10 * 60_000;
const BUZZ_MESSAGE_TOOLS = new Set(["send", "reply_in_subthread"]);
/** What `workingUntil` settles with when the owner's Stop ended the request. */
const STOPPED = Object.freeze({ ok: true, stopped: true });
const INSTALL_HINT =
  "Install the Antigravity CLI (see antigravity.google/docs/cli) and make sure `agy` is on your login shell's PATH.";
const LOGIN_HINT =
  "Antigravity isn't signed in on this computer. Run `agy acp --login` (or `agy` once) in a terminal, then try again.";

export const MODES = Object.freeze([
  { id: "default", label: "Default" },
  { id: "accept-edits", label: "Accept edits" },
  { id: "auto", label: "Auto" },
  { id: "plan", label: "Plan" },
]);
export const APPROVALS = Object.freeze([
  { id: "buzz", label: "Allow Buzz tools only" },
  { id: "all", label: "Allow everything" },
]);

export const DEFAULT_CONFIG = Object.freeze({
  instructions: "",
  workspace: "~/.buzz",
  model: "",
  effort: "",
  mode: "auto",
  approvals: "buzz",
  scope: "thread",
});

const asError = (problem) =>
  problem instanceof Error ? problem : new Error(String(problem ?? "Unknown error"));
const aborted = (reason) =>
  reason instanceof Error ? reason : new DOMException(String(reason ?? "Aborted"), "AbortError");
/** Whether the turn ended because it was stopped: by its owner, or because
 * the agent retired. Neither gets a failure reply. */
const wasStopped = (signal) => signal.aborted && signal.reason?.name === "AbortError";

/** The agent's saved settings, with defaults for anything missing or invalid. */
export function settings(raw) {
  const value = raw && typeof raw === "object" ? raw : {};
  const text = (key) => (typeof value[key] === "string" ? value[key] : DEFAULT_CONFIG[key]);
  const oneOf = (key, list) => (list.some(({ id }) => id === value[key]) ? value[key] : DEFAULT_CONFIG[key]);
  return {
    instructions: text("instructions"),
    workspace: text("workspace").trim() || DEFAULT_CONFIG.workspace,
    model: text("model").trim(),
    effort: text("effort").trim(),
    mode: oneOf("mode", MODES),
    approvals: oneOf("approvals", APPROVALS),
    scope: value.scope === "channel" ? "channel" : "thread",
  };
}

/** The Buzz tool name inside agy's `mcp_buzz_<tool>` naming, if it is one. */
export function buzzToolName(toolCall) {
  const name = toolCall?.name ?? "";
  const match = typeof name === "string" ? /^mcp_buzz_([a-z0-9_]+)$/.exec(name) : null;
  return match?.[1];
}

/** The answer to `session/request_permission` under the agent's policy.
 * Nobody is watching to approve, so anything the policy doesn't allow is denied. */
export function permissionOutcome(params, approvals) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const allow = approvals === "all" || buzzToolName(params?.toolCall) !== undefined;
  // One-time answers first, whatever order agy lists them in: a persistent
  // rule would outlive this turn's policy.
  const pick = (kinds) => kinds.map((kind) => options.find((option) => option?.kind === kind)).find(Boolean);
  const option = allow ? pick(["allow_once", "allow_always"]) : pick(["reject_once", "reject_always"]);
  return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } };
}

/** Models and their thinking levels from a session's config options.
 * agy lists base models under the `model` option and model+level pairs in
 * `models.availableModels` (`<model>-<level>`); a model with no such pairs
 * has no levels to pick. */
export function catalogFrom(opened) {
  const options = Array.isArray(opened?.configOptions) ? opened.configOptions : [];
  const find = (id) => options.find((option) => option?.id === id && Array.isArray(option.options));
  const model = find("model");
  const thought = find("thought_level");
  const levels = (thought?.options ?? []).map((option) => ({ id: String(option.value), label: String(option.name ?? option.value) }));
  const pairs = new Set((opened?.models?.availableModels ?? []).map((entry) => entry?.modelId).filter((id) => typeof id === "string"));
  const models = (model?.options ?? []).map((option) => {
    const id = String(option.value);
    return {
      id,
      label: String(option.name ?? id),
      efforts: levels.filter((level) => pairs.has(`${id}-${level.id}`)),
    };
  });
  return {
    models,
    defaultModel: typeof model?.currentValue === "string" ? model.currentValue : models[0]?.id ?? "",
    defaultEffort: typeof thought?.currentValue === "string" ? thought.currentValue : "",
  };
}

/** The `session/set_config_option` change setting `configId` to `value`, or
 * undefined when it is already set or there is nothing to set. A value the
 * session doesn't offer throws when `strict`, and is skipped otherwise. */
export function configChange(opened, configId, value, { label, strict = true } = {}) {
  if (!value) return undefined;
  const options = Array.isArray(opened?.configOptions) ? opened.configOptions : [];
  const option = options.find((entry) => entry?.id === configId);
  if (!option) return undefined;
  const values = (option.options ?? []).map((entry) => String(entry.value));
  if (!values.includes(value)) {
    if (!strict) return undefined;
    throw new Error(`${label ?? configId} "${value}" isn't available in this Antigravity session. Choose another in the agent's settings.`);
  }
  return option.currentValue === value ? undefined : { configId, value };
}

/** The model, thinking level and mode a turn runs with. A model picked for
 * this message keeps the agent's saved thinking level only when it is the
 * agent's own model; a level saved for another model is left to agy. */
export function turnPicks(config, delivery) {
  const model = delivery.model || config.model;
  const ownModel = !delivery.model || delivery.model === config.model;
  return {
    model,
    effort: delivery.effort || (ownModel ? config.effort : ""),
    explicitEffort: Boolean(delivery.effort),
    mode: config.mode,
  };
}

/** A readable error for a failed ACP request. */
export function acpError(error, method) {
  const message = typeof error?.message === "string" ? error.message : "";
  const code = Number.isInteger(error?.code) ? error.code : undefined;
  if (/auth/i.test(message) || code === -32000) return Object.assign(new Error(LOGIN_HINT), { code });
  return Object.assign(new Error(`Antigravity ${method} failed${message ? `: ${message}` : "."}`), { code });
}

/** agy's answer to loading a session it doesn't have (agy 1.5.18). */
export const SESSION_NOT_FOUND = -32002;
export function isMissingSession(error) {
  return error?.code === SESSION_NOT_FOUND;
}

/** One `agy acp` process speaking newline-delimited JSON-RPC 2.0 on stdio. */
export class AcpConnection {
  constructor(spawn, options = {}) {
    this.spawn = spawn;
    this.options = options;
    this.next = 0;
    this.pending = new Map();
    this.listeners = new Set();
    this.buffer = "";
    this.writes = Promise.resolve();
    this.onRequest = options.onRequest;
  }

  async open() {
    try {
      this.process = await this.spawn("agy", {
        cwd: this.options.cwd,
        onStdout: (chunk) => this.read(chunk),
        // agy writes its own log under ~/.gemini; stderr may hold tokens, so it is not kept.
        onStderr: () => {},
      });
    } catch (problem) {
      throw new Error(`Couldn't start agy: ${asError(problem).message}. ${INSTALL_HINT}`);
    }
    void this.process.exited.then(
      (code) => this.fail(new Error(`agy exited${code == null ? "" : ` with code ${code}`}.`)),
      () => this.fail(new Error("The agy process failed.")),
    );
    if (this.closing) throw this.failure;
    const init = await this.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "buzz-antigravity", title: "Buzz", version: PLUGIN_VERSION },
      },
      { timeoutMs: INIT_TIMEOUT_MS },
    );
    if (init?.protocolVersion !== 1) throw new Error(`agy speaks ACP version ${init?.protocolVersion}; this plugin needs version 1.`);
    this.capabilities = init.agentCapabilities ?? {};
    return init;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  read(chunk) {
    if (this.failure) return;
    try {
      this.buffer += chunk;
      for (;;) {
        const newline = this.buffer.indexOf("\n");
        if (newline < 0) break;
        if (newline > MAX_FRAME) throw new Error("agy sent a message that is too large.");
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        if (!line.trim()) continue;
        this.dispatch(JSON.parse(line));
      }
      if (this.buffer.length > MAX_FRAME) throw new Error("agy sent a message that is too large.");
    } catch (problem) {
      this.fail(problem instanceof SyntaxError ? new Error("agy sent invalid JSON.") : problem);
      void this.close();
    }
  }

  dispatch(message) {
    if (message?.id != null && typeof message.method !== "string") {
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      waiter.settle();
      if (message.error) waiter.reject(acpError(message.error, waiter.method));
      else waiter.resolve(message.result);
    } else if (message?.id != null) {
      const { id, method, params } = message;
      void Promise.resolve()
        .then(() => this.onRequest(method, params))
        .then(
          (result) => this.send({ jsonrpc: "2.0", id, result: result ?? null }),
          (error) => this.send({ jsonrpc: "2.0", id, error: { code: error?.code ?? -32603, message: asError(error).message } }),
        )
        .catch((error) => this.fail(error));
    } else if (typeof message?.method === "string") {
      for (const listener of this.listeners) listener(message.method, message.params);
    }
  }

  send(message) {
    if (this.failure) return Promise.reject(this.failure);
    const data = `${JSON.stringify(message)}\n`;
    const write = this.writes.then(async () => {
      if (this.failure) throw this.failure;
      // Keep each native write small and never interleave two messages.
      for (let start = 0; start < data.length; ) {
        let end = Math.min(start + WRITE_CHUNK, data.length);
        const last = data.charCodeAt(end - 1);
        if (end < data.length && last >= 0xd800 && last <= 0xdbff) end--;
        await this.process.write(data.slice(start, end));
        start = end;
      }
    });
    this.writes = write.catch(() => {});
    return write;
  }

  notify(method, params) {
    return this.send({ jsonrpc: "2.0", method, params });
  }

  request(method, params, options) {
    return this.start(method, params, options).result;
  }

  /** Sends a request: `sent` settles once its message is written to agy's
   * stdin, `result` with agy's answer. */
  start(method, params, { timeoutMs, signal } = {}) {
    if (this.failure) return { sent: Promise.reject(this.failure), result: Promise.reject(this.failure) };
    if (signal?.aborted) {
      const error = aborted(signal.reason);
      return { sent: Promise.reject(error), result: Promise.reject(error) };
    }
    const id = ++this.next;
    let sent;
    const result = new Promise((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            this.pending.delete(id);
            settle();
            reject(new Error(`Antigravity ${method} timed out.`));
          }, timeoutMs)
        : undefined;
      const onAbort = () => {
        this.pending.delete(id);
        settle();
        reject(aborted(signal.reason));
      };
      const settle = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { resolve, reject, settle, method });
      sent = this.send({ jsonrpc: "2.0", id, method, params });
      sent.catch((error) => {
        if (!this.pending.delete(id)) return;
        settle();
        reject(error);
      });
    });
    return { sent, result };
  }

  fail(problem) {
    if (this.failure) return;
    const error = asError(problem);
    this.failure = error;
    for (const waiter of this.pending.values()) {
      waiter.settle();
      waiter.reject(error);
    }
    this.pending.clear();
    for (const listener of this.listeners) listener("connection/closed", { message: error.message });
  }

  close() {
    if (this.closing) return this.closing;
    this.fail(new Error("The agy connection closed."));
    this.closing = (async () => {
      const process = this.process;
      if (!process) return;
      const timer = setTimeout(() => void process.kill().catch(() => {}), 2000);
      try {
        await process.end().catch(() => process.kill());
        await process.exited.catch(() => {});
      } finally {
        clearTimeout(timer);
      }
    })();
    return this.closing;
  }
}

/** The harness kit's conversation key for a session control's place. */
const conversationKey = (place) => (place.root ? `${place.channelId}/${place.root}` : place.channelId);

/** Each conversation's saved ACP session, in the plugin's local storage. */
export class SessionStore {
  constructor(storage) {
    this.storage = storage;
  }
  key(agent, conversation) {
    return `${STORAGE_PREFIX}${encodeURIComponent(agent)}/${encodeURIComponent(conversation)}`;
  }
  read(key) {
    const raw = this.storage.getItem(key);
    if (raw == null) return undefined;
    try {
      const saved = JSON.parse(raw);
      if (typeof saved?.sessionId === "string" && typeof saved.cwd === "string" &&
          (saved.cursor === undefined || typeof saved.cursor === "string"))
        return saved;
    } catch {
      // Invalid: treated as no session below.
    }
    this.storage.removeItem(key);
    return undefined;
  }
  write(key, saved) {
    this.storage.setItem(key, JSON.stringify(saved));
  }
  remove(key) {
    this.storage.removeItem(key);
  }
  /** The agent's saved conversations, newest first. */
  list(agent) {
    const prefix = `${STORAGE_PREFIX}${encodeURIComponent(agent)}/`;
    const rows = [];
    for (let index = 0; index < this.storage.length; index++) {
      const key = this.storage.key(index);
      if (!key?.startsWith(prefix)) continue;
      let conversation;
      try {
        conversation = decodeURIComponent(key.slice(prefix.length));
      } catch {
        continue;
      }
      const saved = this.read(key);
      if (!saved) continue;
      const [channelId, root] = conversation.split("/");
      if (channelId) rows.push({ key, channelId, ...(root ? { root } : {}), at: saved.at });
    }
    return rows.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  }
}

/** Serves the turn's Buzz tools to agy over loopback MCP, noting in
 * `posting` whether a final `send` was delivered. */
async function serveBuzzTools(host, tools, posting, ended, answered) {
  return host.serveMcp(async (message) => {
    // A notification gets no answer: the host replies 202 to `undefined`.
    if (message?.id === undefined || message?.id === null) {
      if (!ended()) await tools(message);
      return undefined;
    }
    if (ended()) throw new Error("This Antigravity turn has ended.");
    const call = message?.method === "tools/call" ? message.params : undefined;
    const final = call && BUZZ_MESSAGE_TOOLS.has(call.name) && call.arguments?.final === true;
    let result;
    try {
      result = await tools(message);
    } catch (error) {
      if (final) posting.sendFailed = true;
      throw error;
    }
    if (final) {
      if (result?.result && !result.result.isError && !result.error) {
        posting.finalSent = true;
        answered();
      } else posting.sendFailed = true;
    }
    return result;
  });
}

/** Loads the conversation's saved session, or starts a new one. Only a
 * session agy says it doesn't have is replaced; any other failure keeps the
 * saved one for the next turn. */
async function openSession(connection, savedId, params, signal) {
  if (savedId) {
    try {
      const opened = await connection.request("session/load", { sessionId: savedId, ...params }, { timeoutMs: SESSION_TIMEOUT_MS, signal });
      return { sessionId: savedId, opened, loaded: true };
    } catch (error) {
      if (signal.aborted || connection.failure || !isMissingSession(error)) throw error;
    }
  }
  const opened = await connection.request("session/new", params, { timeoutMs: SESSION_TIMEOUT_MS, signal });
  if (typeof opened?.sessionId !== "string") throw new Error("agy did not return a session id.");
  return { sessionId: opened.sessionId, opened, loaded: false };
}

/** Sets the turn's model, then thinking level, then mode. Each level is
 * checked against the options agy reports once the model is set. */
async function applyPicks(connection, sessionId, opened, picks, signal) {
  let current = opened;
  for (const [configId, value, options] of [
    ["model", picks.model, { label: "Model" }],
    ["thought_level", picks.effort, { label: "Thinking level", strict: picks.explicitEffort }],
    ["mode", picks.mode, { label: "Mode" }],
  ]) {
    const change = configChange(current, configId, value, options);
    if (!change) continue;
    const answer = await connection.request("session/set_config_option", { sessionId, ...change }, { timeoutMs: CONFIG_TIMEOUT_MS, signal });
    if (Array.isArray(answer?.configOptions)) current = { ...current, configOptions: answer.configOptions };
  }
}

export class AntigravityRuntime {
  constructor(host, kit, storage) {
    this.host = host;
    this.kit = kit;
    this.store = new SessionStore(storage);
    this.lanes = new Map();
    this.jobs = new Set();
    this.listeners = new Set();
    this.catalogs = new Map();
    this.disposed = false;
    this.lifetime = new AbortController();
  }

  subscribe = (listener) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  changed() {
    for (const listener of this.listeners) listener();
  }


  connect(cwd, approvals) {
    return new AcpConnection(this.host.spawn.bind(this.host), {
      cwd,
      onRequest: async (method, params) => {
        if (method === "session/request_permission") return permissionOutcome(params, approvals);
        throw Object.assign(new Error(`${method} is not supported by Buzz.`), { code: -32601 });
      },
    });
  }

  /** Models and thinking levels, from a turn's session or a short-lived one. */
  async catalog(workspace) {
    const now = Date.now();
    const cached = this.catalogs.get(workspace);
    // A pending read never expires, so callers share it.
    if (cached && cached.expiresAt > now) return cached.ready;
    const ready = (async () => {
      // Discovery never creates folders: the settings field may hold a half-typed path.
      const cwd = await this.host.resolveDirectory(workspace, { create: false });
      const connection = this.connect(cwd, "buzz");
      try {
        await connection.open();
        const opened = await connection.request("session/new", { cwd, mcpServers: [] }, { timeoutMs: SESSION_TIMEOUT_MS, signal: this.lifetime.signal });
        if (connection.capabilities?.sessionCapabilities?.close)
          await connection.request("session/close", { sessionId: opened.sessionId }, { timeoutMs: CONFIG_TIMEOUT_MS }).catch(() => {});
        return catalogFrom(opened);
      } finally {
        await connection.close();
      }
    })();
    const entry = { ready, expiresAt: Infinity };
    this.catalogs.set(workspace, entry);
    ready.then(
      () => { entry.expiresAt = Date.now() + CATALOG_TTL_MS; },
      () => { if (this.catalogs.get(workspace) === entry) this.catalogs.delete(workspace); },
    );
    return ready;
  }
  remember(workspace, opened) {
    const catalog = catalogFrom(opened);
    if (!catalog.models.length) return;
    this.catalogs.set(workspace, { ready: Promise.resolve(catalog), expiresAt: Date.now() + CATALOG_TTL_MS });
  }

  async models(agent) {
    if (agent.configProblem) return { current: "", models: [] };
    const config = settings(agent.config);
    const catalog = await this.catalog(config.workspace);
    const current = config.model || catalog.defaultModel;
    const resting = config.effort || catalog.defaultEffort;
    return {
      current,
      models: catalog.models.map((model) => ({
        ...model,
        ...(model.efforts.some((level) => level.id === resting) ? { effort: resting } : {}),
      })),
    };
  }

  checkRunnable(delivery) {
    if (this.disposed) throw new Error("The Antigravity plugin is disabled.");
    if (delivery.agent.protection) throw new Error("Antigravity agents can't run protected.");
  }

  async run(delivery) {
    this.checkRunnable(delivery);
    const config = settings(delivery.config);
    const conversation = await this.kit.conversation(delivery, config.scope);
    if (!conversation) {
      delivery.ignored?.();
      return;
    }
    delivery.signal.throwIfAborted();
    const key = this.store.key(delivery.agent.key, conversation.key);
    const lane = this.lanes.get(key) ?? { tail: Promise.resolve() };
    this.lanes.set(key, lane);
    // After admission the turn is the runtime's until it ends, is stopped or
    // the agent retires; the delivery's own deadline covers only admission.
    const controller = new AbortController();
    const job = { agent: delivery.agent.key, key, controller, started: false, stoppedByOwner: false };
    this.jobs.add(job);
    let answered;
    const replied = new Promise((resolve) => { answered = resolve; });
    let ownerStopped;
    const stoppedEarly = new Promise((resolve) => { ownerStopped = resolve; });
    const running = lane.tail.catch(() => {}).then(() => {
      controller.signal.throwIfAborted();
      job.started = true;
      if (delivery.current && !delivery.current()) {
        delivery.ignored?.();
        return;
      }
      return this.turn({ delivery, conversation, config, key, signal: controller.signal, answered });
    });
    lane.tail = running;
    // The owner's Stop. A request still queued behind another turn stops at
    // once; its place in the lane drains in order when that turn ends.
    job.stop = async () => {
      if (!controller.signal.aborted) {
        job.stoppedByOwner = true;
        controller.abort(new DOMException("Stopped by owner.", "AbortError"));
      }
      if (!job.started) {
        this.jobs.delete(job);
        ownerStopped(STOPPED);
        this.changed();
        return;
      }
      await running.catch(() => {});
    };
    delivery.interruptible?.(job.stop);
    this.changed();
    const settled = (async () => {
      try {
        await running;
      } catch (error) {
        if (job.stoppedByOwner) return STOPPED;
        // Retirement and failures fail the request.
        throw error;
      } finally {
        this.jobs.delete(job);
        if (lane.tail === running) this.lanes.delete(key);
        this.changed();
      }
    })();
    job.done = settled;
    // The request stops showing as working once its final reply is out or
    // its owner stops it; the session's lane stays held until agy ends the turn.
    const activity = Promise.race([settled, replied, stoppedEarly]);
    delivery.workingUntil?.(activity);
    void activity.catch(() => {});
  }

  async runOnce({ delivery, key, signal, prompt }) {
    const controller = new AbortController();
    const job = { agent: delivery.agent.key, key: `once:${key}`, controller };
    try {
      this.checkRunnable(delivery);
      signal.throwIfAborted();
      if (delivery.current && !delivery.current()) return { ok: true };
      this.jobs.add(job);
      this.changed();
      job.done = this.turn({
        delivery,
        conversation: undefined,
        config: settings(delivery.config),
        key: undefined,
        signal: AbortSignal.any([signal, controller.signal]),
        answered: () => {},
        standalonePrompt: prompt,
      });
      await job.done;
      return { ok: true };
    } catch (error) {
      return { ok: false, error: asError(error).message };
    } finally {
      this.jobs.delete(job);
      this.changed();
    }
  }

  async turn({ delivery, conversation, config, key, signal, answered, standalonePrompt }) {
    const agent = delivery.agent;
    let connection, bridge, prompt, sessionId;
    let submitted = false, finished = false;
    let contextTokens;
    let text = "";
    const steps = new Set();
    let stopping;
    const stop = () => {
      stopping ??= (async () => {
        if (connection && sessionId && submitted) {
          await connection.notify("session/cancel", { sessionId }).catch(() => {});
          await new Promise((resolve) => setTimeout(resolve, CANCEL_GRACE_MS));
        }
      })();
      void stopping.catch(() => {});
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      signal.throwIfAborted();
      const cwd = await this.host.resolveDirectory(config.workspace);
      signal.throwIfAborted();
      let saved = conversation ? this.store.read(key) : undefined;
      // A changed workspace can't continue the old session.
      if (saved && saved.cwd !== cwd) saved = undefined;

      const tools = this.kit.tools(agent, conversation, {
        read: (path) => this.host.readFile(path, { cwd }),
        contextTokens: () => contextTokens,
      });
      const posting = { finalSent: false, sendFailed: false };
      bridge = await serveBuzzTools(this.host, tools, posting, () => finished, () => answered());
      void bridge.closed.then(() => {
        if (!finished) stop();
      });
      signal.throwIfAborted();

      connection = this.connect(cwd, config.approvals);
      const closedEarly = new Promise((_, reject) => {
        connection.subscribe((method, params) => {
          if (method === "connection/closed") reject(new Error(params?.message ?? "agy closed."));
        });
      });
      void closedEarly.catch(() => {});
      await connection.open();
      signal.throwIfAborted();

      const system =
        (await this.kit.systemPrompt(delivery, {
          scope: config.scope,
          cwd,
          instructions: config.instructions,
          ...(conversation ? { conversation } : {}),
        })) +
        (conversation
          ? "\n\nPost your reply with the Buzz MCP `send` tool and `final: true`. If you end the turn without posting, your last message is posted for you."
          : "\n\nThis is a standalone turn with no default Buzz destination: name the channel in any Buzz tool you call. Your final text is not posted.");
      signal.throwIfAborted();
      // Fresh endpoint and token for every session open, including a load.
      const mcpServers = [{ type: "http", name: MCP_SERVER_NAME, url: bridge.url, headers: bridge.headers.map(({ name, value }) => ({ name, value })) }];
      const meta = { antigravity: { systemPrompt: { append: system } } };

      // Updates replayed while a session loads belong to earlier turns.
      let live = false;
      connection.subscribe((method, params) => {
        if (!live || method !== "session/update" || params?.sessionId !== sessionId) return;
        const update = params.update ?? {};
        switch (update.sessionUpdate) {
          case "agent_message_chunk":
            if (update.content?.type === "text" && typeof update.content.text === "string") text += update.content.text;
            break;
          case "tool_call": {
            text = "";
            if (steps.has(update.toolCallId)) break;
            steps.add(update.toolCallId);
            const tool = buzzToolName(update);
            if (tool) delivery.step?.(tool, undefined, "buzz");
            else delivery.step?.(update.title || update.kind || "tool");
            break;
          }
          case "usage_update":
            if (Number.isFinite(update.used)) contextTokens = update.used;
            break;
        }
      });

      const session = await openSession(connection, saved?.sessionId, { cwd, mcpServers, _meta: meta }, signal);
      sessionId = session.sessionId;
      const opened = session.opened;
      if (!session.loaded) saved = undefined;
      this.remember(config.workspace, opened);

      await applyPicks(connection, sessionId, opened, turnPicks(config, delivery), signal);

      if (conversation) {
        prompt = await this.kit.turnPrompt(delivery, conversation, saved?.cursor ? { cursor: saved.cursor } : undefined);
      } else {
        const asked = await standalonePrompt();
        if (asked === undefined) return;
        prompt = { text: this.kit.standalonePrompt(agent, asked) };
      }
      signal.throwIfAborted();
      if (delivery.current && !delivery.current()) {
        delivery.ignored?.();
        return;
      }
      const save = () => this.store.write(key, { sessionId, cwd, cursor: prompt.cursor, at: Date.now() });
      live = true;
      delivery.accepted?.();
      const { sent, result } = connection.start("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt.text }] }, { signal });
      void result.catch(() => {});
      await sent;
      submitted = true;
      if (conversation) {
        save();
        this.changed();
      }
      delivery.acknowledged?.();
      const answer = await Promise.race([result, closedEarly]);
      signal.throwIfAborted();
      const stopReason = answer?.stopReason;
      if (stopReason === "refusal") throw new Error("The model refused this request.");
      if (stopReason === "cancelled") throw new DOMException("Cancelled.", "AbortError");
      if (conversation) save();
      // Without a delivered final post, the turn's last message is the reply.
      if (conversation && !posting.finalSent) {
        if (posting.sendFailed) throw new Error("Buzz couldn't deliver the final reply.");
        if (text.trim()) {
          await this.kit.reply(agent, conversation, text.trim());
          answered();
        }
      }
      if (stopReason === "max_tokens" || stopReason === "max_turn_requests")
        throw new Error(`Antigravity stopped early (${stopReason}).`);
    } catch (problem) {
      const error = asError(signal.aborted ? signal.reason : problem);
      if (conversation && !wasStopped(signal)) {
        await this.kit
          .reply(agent, conversation, `Antigravity couldn't finish: ${error.message}`, { notifyOwner: true })
          .catch(() => {});
      }
      throw error;
    } finally {
      finished = true;
      if (!submitted) prompt?.restore?.();
      signal.removeEventListener("abort", stop);
      if (stopping) await stopping;
      await bridge?.close().catch(() => {});
      await connection?.close();
    }
  }

  state(agent, place) {
    const key = this.store.key(agent.key, conversationKey(place));
    return [...this.jobs].some((job) => job.key === key) ? "active" : "idle";
  }
  async control(agent, place, action) {
    const key = this.store.key(agent.key, conversationKey(place));
    const jobs = [...this.jobs].filter((job) => job.key === key);
    if (action === "interrupt") {
      await Promise.allSettled(jobs.map((job) => job.stop()));
    } else if (action === "new") {
      if (jobs.length) throw new Error("Stop this conversation before starting a new session.");
      this.store.remove(key);
    } else {
      throw new Error("Antigravity agents support Stop and New session.");
    }
    this.changed();
  }
  sessions(agentKey) {
    return this.store.list(agentKey).map((row) => ({
      channelId: row.channelId,
      ...(row.root ? { root: row.root } : {}),
      ...(Number.isFinite(row.at) ? { at: row.at } : {}),
      status: [...this.jobs].some((job) => job.key === row.key) ? "Working" : "Idle",
    }));
  }
  sync(running) {
    const present = new Set(running.map((agent) => agent.key));
    for (const job of this.jobs)
      if (!present.has(job.agent)) job.controller.abort(new DOMException("Agent stopped.", "AbortError"));
  }
  async retire(agentKey) {
    const jobs = [...this.jobs].filter((job) => agentKey === undefined || job.agent === agentKey);
    for (const job of jobs) job.controller.abort(new DOMException("Agent stopped.", "AbortError"));
    await Promise.allSettled(jobs.map((job) => job.done));
  }
  async dispose() {
    this.disposed = true;
    this.lifetime.abort(new DOMException("Plugin stopped.", "AbortError"));
    try {
      await this.retire();
    } finally {
      this.catalogs.clear();
      this.listeners.clear();
    }
  }
}

/** The model and thinking choices for a saved config and agy's catalog. */
export function modelChoices(catalog, config) {
  const models = [{ value: "", label: catalog?.defaultModel ? `${labelOf(catalog, catalog.defaultModel)} · Default` : "Default" }]
    .concat((catalog?.models ?? []).map((model) => ({ value: model.id, label: model.label })));
  if (config.model && !models.some((model) => model.value === config.model))
    models.push({ value: config.model, label: catalog ? `${config.model} (unavailable)` : config.model });
  const chosen = catalog?.models.find((model) => model.id === (config.model || catalog.defaultModel));
  const levels = chosen?.efforts ?? [];
  const resting = levels.find((level) => level.id === catalog?.defaultEffort)?.label;
  const efforts = [{ value: "", label: resting ? `${resting} · Default` : "Default" }]
    .concat(levels.map((level) => ({ value: level.id, label: level.label })));
  if (config.effort && !efforts.some((level) => level.value === config.effort))
    efforts.push({ value: config.effort, label: catalog ? `${config.effort} (unavailable)` : config.effort });
  return { models, efforts };
}
const labelOf = (catalog, id) => catalog.models.find((model) => model.id === id)?.label ?? id;

const INSTRUCTIONS_PLACEHOLDER = "Help me plan my week and prioritize tasks.";
const SCOPES = [
  { value: "thread", label: "One per thread" },
  { value: "channel", label: "One per channel" },
];

// Installed plugins get the host's Button, Input and Field, but not its
// Select, settings groups or instructions field, so these reproduce the
// host's markup for them with native elements.
function components(React, ui, runtime) {
  const h = React.createElement;

  function useCatalog(workspace, enabled = true) {
    const [state, setState] = React.useState({ loading: enabled, catalog: undefined, error: "" });
    React.useEffect(() => {
      if (!enabled) return;
      let live = true;
      setState((previous) => ({ ...previous, loading: true, error: "" }));
      runtime.catalog(workspace).then(
        (catalog) => live && setState({ loading: false, catalog, error: "" }),
        (error) => live && setState({ loading: false, catalog: undefined, error: asError(error).message }),
      );
      return () => { live = false; };
    }, [workspace, enabled]);
    return state;
  }

  /** A compact select, styled as the host's Select trigger. */
  function Select({ id, label, value, options, onChange, disabled }) {
    return h("div", { className: "buzz-select", "data-variant": "compact", style: { position: "relative", minWidth: 0, maxWidth: "100%" } },
      h("select", {
        id, "aria-label": label, value, disabled,
        "data-buzz-ui": "", className: "buzz-button", "data-variant": "outline", "data-size": "sm",
        "data-button-shape": "control", "data-disabled": disabled ? "" : undefined,
        style: {
          appearance: "none", minWidth: 0, maxWidth: "100%", fieldSizing: "content", textOverflow: "ellipsis",
          paddingInlineEnd: "calc(2 * var(--space-4) + var(--space-row-gap))",
        },
        onChange: (event) => onChange(event.target.value),
      }, options.map((option) => h("option", { key: option.value, value: option.value }, option.label))),
      h("svg", {
        "aria-hidden": true, focusable: "false", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
        strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round",
        style: {
          position: "absolute", insetInlineEnd: "var(--space-4)", insetBlockStart: "50%", transform: "translateY(-50%)",
          width: "var(--space-4)", height: "var(--space-4)", pointerEvents: "none",
          color: disabled ? "var(--text-unavailable)" : "var(--text-standard)",
        },
      }, h("path", { d: "m6 9 6 6 6-6" })));
  }

  /** A titled row in a settings group, as the host's PreferenceRow. */
  function Row({ id, title, description, children }) {
    return h("div", { "data-buzz-ui": "", className: "buzz-preference-row", "data-variant": "default" },
      h("div", { className: "buzz-preference-row-content" },
        h("label", { htmlFor: id, className: "buzz-preference-row-label" }, title),
        description && h("span", { className: "buzz-preference-row-description" }, description)),
      h("div", { className: "buzz-preference-row-trailing" }, children));
  }
  const Group = ({ children }) => h("div", { "data-buzz-ui": "", className: "buzz-settings-group", "data-layout": "rows" }, children);

  /** The host's agent instructions field. */
  function Instructions({ value, onChange, disabled, creation }) {
    const textarea = h("textarea", {
      "data-buzz-ui": "", className: "buzz-textarea", "data-variant": "text", "data-surface": "inset", "data-appearance": "outlined",
      "aria-label": "Instructions", rows: creation ? 4 : 8, value, disabled, placeholder: INSTRUCTIONS_PLACEHOLDER,
      onChange: (event) => onChange(event.target.value),
    });
    if (ui?.Field) return h(ui.Field, { label: "Instructions", optional: creation }, textarea);
    return h("div", { "data-buzz-ui": "", className: "buzz-field" },
      h("span", { className: "buzz-field-label" }, "Instructions"), textarea);
  }

  /** The model control the host places in its Model row. */
  function CreateModel({ config, onChange, onReadyChange, disabled }) {
    const current = settings(config);
    const { loading, catalog, error } = useCatalog(current.workspace);
    React.useEffect(() => onReadyChange?.(!loading && !error), [onReadyChange, loading, error]);
    const { models } = modelChoices(catalog, current);
    return h("div", { style: { display: "grid", gap: "var(--space-1)", justifyItems: "end", minWidth: 0 } },
      h(Select, {
        label: "Model", value: current.model, options: models, disabled: disabled || loading,
        // A level saved for one model doesn't carry to another.
        onChange: (model) => onChange({ ...current, model, effort: "" }),
      }),
      error && h("span", { role: "alert", className: "buzz-field-error" }, error));
  }

  /** The thinking control the host places in its Thinking row. */
  function CreateThinking({ config, onChange, disabled }) {
    const current = settings(config);
    const { loading, catalog } = useCatalog(current.workspace);
    const { efforts } = modelChoices(catalog, current);
    return h(Select, {
      label: "Thinking", value: current.effort, options: efforts,
      disabled: disabled || loading || efforts.length < 2,
      onChange: (effort) => onChange({ ...current, effort }),
    });
  }

  /** New agent: instructions only, as every built-in harness. */
  function Create({ config, onChange, disabled }) {
    const current = settings(config);
    return h(Instructions, { creation: true, value: current.instructions, disabled, onChange: (instructions) => onChange({ ...current, instructions }) });
  }

  function Settings({ agent, save, settingsHost, settingsSection, settingsContent }) {
    const id = React.useId();
    const saved = settings(agent.config);
    const savedJson = JSON.stringify(saved);
    const [draft, setDraft] = React.useState(saved);
    const [saving, setSaving] = React.useState(false);
    const [error, setError] = React.useState("");
    React.useEffect(() => { if (!saving) setDraft(JSON.parse(savedJson)); }, [savedJson]);
    const identity = settingsSection !== "runtime";
    const runtimeFields = settingsSection !== "identity";
    // Discover for the workspace as saved, never for a half-typed one.
    const { loading, catalog, error: catalogError } = useCatalog(saved.workspace, identity);
    const { models, efforts } = modelChoices(catalog, draft);
    const configChanged = JSON.stringify(draft) !== savedJson;
    const changed = configChanged || Boolean(settingsHost?.pendingSave);
    const set = (name) => (value) => setDraft({ ...draft, [name]: value });
    const submit = async (event) => {
      event.preventDefault();
      setSaving(true);
      setError("");
      try {
        const next = { ...(agent.config && typeof agent.config === "object" ? agent.config : {}), ...draft,
          workspace: draft.workspace.trim() || DEFAULT_CONFIG.workspace };
        await (settingsHost?.pendingSave ? settingsHost.pendingSave(next) : save(next));
      } catch (problem) {
        setError(asError(problem).message);
      } finally {
        setSaving(false);
      }
    };
    const disabled = saving;
    const Button = ui?.Button;
    return h("form", { onSubmit: submit, style: { display: "grid", gap: "var(--space-4)", minWidth: 0 } },
      error && h("p", { role: "alert", className: "buzz-field-error" }, error),
      identity && h(Group, null,
        settingsHost?.typeControl?.(configChanged),
        h(Row, { id: `${id}-model`, title: "Model", description: catalogError ? `Couldn't load models: ${catalogError}` : undefined },
          h(Select, { id: `${id}-model`, label: "Model", value: draft.model, options: models, disabled: disabled || loading,
            onChange: (model) => setDraft({ ...draft, model, effort: "" }) })),
        h(Row, { id: `${id}-effort`, title: "Thinking" },
          h(Select, { id: `${id}-effort`, label: "Thinking", value: draft.effort, options: efforts,
            disabled: disabled || loading || efforts.length < 2, onChange: set("effort") }))),
      identity && h(Instructions, { value: draft.instructions, disabled, onChange: set("instructions") }),
      runtimeFields && (ui?.Field && ui?.Input
        ? h(ui.Field, { label: "Workspace", description: "The folder agy works in. Use ~/ for your home folder." },
          h(ui.Input, { value: draft.workspace, disabled, onValueChange: set("workspace") }))
        : h("label", { "data-buzz-ui": "", className: "buzz-field" },
          h("span", { className: "buzz-field-label" }, "Workspace"),
          h("input", { "data-buzz-ui": "", className: "buzz-input", value: draft.workspace, disabled, onChange: (event) => set("workspace")(event.target.value) }))),
      runtimeFields && h(Group, null,
        h(Row, { id: `${id}-scope`, title: "Conversations" },
          h(Select, { id: `${id}-scope`, label: "Conversations", value: draft.scope, options: SCOPES, disabled, onChange: set("scope") })),
        h(Row, { id: `${id}-mode`, title: "Mode", description: "What agy may do without asking." },
          h(Select, { id: `${id}-mode`, label: "Mode", value: draft.mode, disabled, onChange: set("mode"),
            options: MODES.map(({ id, label }) => ({ value: id, label })) })),
        h(Row, { id: `${id}-approvals`, title: "Permission requests", description: "Nobody is there to approve in Buzz, so whatever this doesn't allow is denied." },
          h(Select, { id: `${id}-approvals`, label: "Permission requests", value: draft.approvals, disabled, onChange: set("approvals"),
            options: APPROVALS.map(({ id, label }) => ({ value: id, label })) }))),
      h("div", { style: { display: "flex", justifyContent: "flex-end" } },
        Button
          ? h(Button, { type: "submit", variant: "prominent", loading: saving, disabled: !changed || saving }, "Save")
          : h("button", { type: "submit", disabled: !changed || saving }, "Save")),
      runtimeFields && settingsContent);
  }

  return { Create, CreateModel, CreateThinking, Settings };
}

export function apply(ctx) {
  const kit = ctx.agents?.harness;
  const host = ctx.host;
  if (!kit?.conversation || !kit.systemPrompt || !kit.turnPrompt || !kit.tools || !kit.reply || !kit.standalonePrompt)
    throw new Error("This Buzz version doesn't offer the agent harness kit the Antigravity plugin needs.");
  // Only the desktop app can start agy; offer no unusable type elsewhere.
  if (!host?.spawn || !host.serveMcp || !host.resolveDirectory || !host.readFile) return;

  const runtime = new AntigravityRuntime(host, kit, globalThis.localStorage);
  const { Create, CreateModel, CreateThinking, Settings } = components(ctx.react, ctx.reflect?.get?.("ui"), runtime);

  ctx.agents.register({
    id: TYPE_ID,
    title: "Antigravity",
    description: "The Antigravity CLI (agy) on this computer, with Gemini and the other models it offers. Each conversation it's in is one continuing agy session.",
    defaults: () => ({ config: { ...DEFAULT_CONFIG } }),
    carry: (config) => {
      const { instructions, workspace, scope } = settings(config);
      return {
        ...(instructions.trim() && { instructions }),
        ...(workspace !== DEFAULT_CONFIG.workspace && { workspace }),
        ...(scope !== DEFAULT_CONFIG.scope && { sessionScope: scope }),
      };
    },
    adopt: (carry, config) => {
      const current = settings(config);
      return {
        ...current,
        instructions: carry.instructions ?? current.instructions,
        workspace: carry.workspace ?? current.workspace,
        scope: carry.sessionScope === "channel" ? "channel" : current.scope,
      };
    },
    summary: (agent) => settings(agent.config).model || "Antigravity default",
    Create,
    CreateModel,
    CreateThinking,
    createModelReportsReadiness: true,
    tabs: [{ id: "settings", title: "Settings", role: "settings", splitSettings: true, component: Settings }],
    sessions: {
      list: (agentKey) => runtime.sessions(agentKey),
      subscribe: runtime.subscribe,
    },
    sessionControls: {
      scope: (agent) => settings(agent.config).scope,
      state: (agent, place) => runtime.state(agent, place),
      run: (agent, place, action) => runtime.control(agent, place, action),
      subscribe: runtime.subscribe,
    },
    models: (agent) => runtime.models(agent),
    run: (delivery) => runtime.run(delivery),
    runOnce: (turn) => runtime.runOnce(turn),
    retire: (agentKey) => runtime.retire(agentKey),
    readFile: (agent, path, signal) => {
      signal.throwIfAborted();
      return host.readFile(path, { cwd: settings(agent.config).workspace });
    },
    protectionUnavailable: "The Antigravity plugin can't contain a protected agent.",
    // Bounds admission only: `run` hands the turn to its lane and returns.
    timeoutMs: 2 * 60_000,
  });

  const sync = () => {
    const snapshot = ctx.agents.snapshot?.();
    if (snapshot && snapshot.status !== "loading") runtime.sync(snapshot.running ?? []);
  };
  ctx.effect(() => {
    const unsubscribe = ctx.agents.subscribe?.(sync) ?? (() => {});
    sync();
    return () => {
      unsubscribe();
      return runtime.dispose();
    };
  });
}
