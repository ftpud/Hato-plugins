// ../sdk/workflows.ts
var PLUGIN_BLOCK_TYPE = /^([a-z0-9-]{1,48})\.([A-Za-z0-9_-]{1,48})$/;
var pluginOfType = (type) => PLUGIN_BLOCK_TYPE.exec(type)?.[1];
var SETTING_KEY = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;
var isObj = (x) => !!x && typeof x === "object" && !Array.isArray(x);
var str = (v, n) => typeof v === "string" ? v.trim().slice(0, n) : "";
var CARD_LIMITS = { fields: 8, log: 20, actions: 6 };
function normalizeBlockCard(raw) {
  if (!isObj(raw)) return void 0;
  const c = {};
  if (str(raw.status, 120)) c.status = str(raw.status, 120);
  if (str(raw.title, 200)) c.title = str(raw.title, 200);
  if (Array.isArray(raw.fields)) {
    const fields = raw.fields.filter(isObj).slice(0, CARD_LIMITS.fields).map((f) => ({ label: str(f.label, 60), value: String(f.value ?? "").slice(0, 500) })).filter((f) => f.label);
    if (fields.length) c.fields = fields;
  }
  if (Array.isArray(raw.log)) {
    const log = raw.log.filter((l) => typeof l === "string").slice(-CARD_LIMITS.log).map((l) => l.slice(0, 500));
    if (log.length) c.log = log;
  }
  if (typeof raw.progress === "number" && Number.isFinite(raw.progress)) c.progress = Math.min(Math.max(raw.progress, 0), 1);
  if (Array.isArray(raw.actions)) {
    const actions = raw.actions.filter(isObj).filter((a) => typeof a.id === "string" && SETTING_KEY.test(a.id) && str(a.label, 40)).slice(0, CARD_LIMITS.actions).map((a) => ({ id: a.id, label: str(a.label, 40), kind: a.kind === "text" || a.kind === "confirm" ? a.kind : "button", ...a.danger === true ? { danger: true } : {} }));
    if (actions.length) c.actions = actions;
  }
  return Object.keys(c).length ? c : void 0;
}
var registered = [];
var pluginBlock = (type, contributions2 = registered) => contributions2.find((c) => c.type === type);
function cloudRunView(run, contributions2 = registered) {
  const policy = new Map(run.definition.blocks.map((b) => [b.id, pluginBlock(b.type, contributions2)?.cloud ?? (pluginOfType(b.type) ? "none" : "interact")]));
  return { ...run, blocks: run.blocks.map((s) => {
    const p = policy.get(s.blockId);
    if (p === "none") return { ...s, card: void 0, output: void 0, input: void 0, prompt: void 0, log: [] };
    if (p === "status" && s.card?.actions) return { ...s, card: { ...s.card, actions: void 0 } };
    return s;
  }) };
}
var WORKFLOW_REFERENCE = String.raw`# Hato workflows: blocks and connections

Workflows are JSON graphs of blocks joined by connections. They run on the workspace
machine's daemon (hatod), so a run continues when the desktop disconnects. Saving a
workflow never starts it; the user runs it from the Workflows panel.

## Definition

~~~json
{"id":"review","name":"Review changes","blocks":[
  {"id":"start","type":"start_button","label":"Start","prompt":"Review the current changes","position":{"x":40,"y":80}},
  {"id":"status","type":"script","label":"Git status","prompt":"","command":"git status --short","position":{"x":300,"y":260}},
  {"id":"reviewer","type":"ai","label":"Reviewer","prompt":"{{input}}\nUse the status block, then report findings.","position":{"x":300,"y":80}}],
 "edges":[{"id":"e1","from":"start","to":"reviewer","type":"follow"},
  {"id":"e2","from":"reviewer","to":"status","type":"use"}]}
~~~

Keep block and connection IDs stable when editing (letters, digits, _ and -). Positions are
designer coordinates in pixels; place new blocks about 260 px apart horizontally.

## Connections

- follow (default): when the source finishes, the target runs with the source's output as input.
  Several follows from one block run in parallel. Converging follows join: the target waits for
  all active branches (join "all", default) or runs on the first one (join "any").
- use: the target becomes a tool of the source AI Agent or Chatbox, called with workflow_use_block.
- path: a named route (label). An AI Agent with paths must call workflow_choose_path before it
  finishes; only matching path connections run. Yes/No Prompts select the "yes" or "no" path.
- queue: like follow, but when the target is still busy the source's output waits in a FIFO and
  runs as soon as the target is free, one item at a time (use it after triggers, timers or loops
  that may fire faster than the target finishes). queueLimit caps waiting items per connection
  (default 100, max 10000); when full the item is rejected (an HTTP Trigger answers 503). Queue
  connections do not take part in joins.
- loop: true marks a follow/path that intentionally returns to an earlier block (bounded by
  settings.maxLoopCount, default 100).

## Templates

Prompts may contain {{input}} (the block's input) and {{blocks.ID.output}} (another block's latest
output, previewed to 8,000 characters). AI prompts without {{input}} get the input appended.

## Blocks

| type | fields | behavior |
| --- | --- | --- |
| start_button | prompt | Starts a run; its prompt becomes the input. |
| start_input | — | Starts a run with text typed by the user. |
| http_trigger | trigger {port?, path?, method?, statusCode?, responseBody?, secret?, continuous?, maxEvents?}, prompt (optional template) | Armed on workflow start on 127.0.0.1:port (0/omitted picks a free port). Fails the run on start if the port cannot be bound. Matching HTTP requests pass request JSON (or rendered prompt) to followers. |
| socket_trigger | trigger {protocol? ("tcp" \| "unix"), port?, path?, framing? ("line" \| "message" \| "eof"), responseBody?, continuous?, maxEvents?}, prompt (optional template) | Armed on workflow start on a loopback TCP port or Unix socket path. Fails the run on start if binding fails. Incoming socket messages pass to followers. |
| file_trigger | trigger {path, mode? ("auto" \| "file" \| "pipe"), framing? ("message" \| "line"), createIfMissing?, continuous?, maxEvents?}, prompt (optional template) | Armed on workflow start watching a workspace file or named pipe (FIFO). Fails the run on start if the target cannot be watched or opened. File edits or pipe writes pass to followers. |
| text_input | prompt (optional template; {{input}} is the typed text), description (hint shown by the text box), keepOpen (default true) | Available throughout a run: each text the user sends (designer/run view, or the send_text tool) passes to its follow/queue connections. With keepOpen the run stays waiting until cancelled; otherwise sending reopens a finished run. Blocks added by a hot update become available immediately. |
| ai | prompt, profileId or provider, model, reasoning, autopilot, agentFile | Background agent session. Returns its final answer. Keeps its context for later invocations in the run. |
| chatbox | prompt (session guidance), profileId, model, reasoning, autopilot | Persistent conversation the user chats with. All outgoing connections are its tools. |
| skill | description, prompt or skillId (workspace SKILL.md path) | Instructions loaded on demand by connected agents. |
| text | prompt | Returns its rendered text. |
| markdown | prompt (optional) | Renders its template or its input as a Markdown document. |
| script | command, timeoutSeconds (default 1800) | sh -lc in the workspace root. stdin and $HATO_WORKFLOW_INPUT receive the input. Non-zero exit fails. |
| run_app | command, app {name, actions} | Named long-lived app: start, status, kill, tail. Survives between runs until killed. |
| timer | seconds | Waits, then follows run with its input. As a tool it arms and returns at once; reusing it re-arms. |
| user_prompt | prompt | Asks the user; returns the typed answer. |
| yes_no_prompt | prompt | Asks the user; returns "yes" or "no". |
| meeting | description | Shared transcript: publish, tail, diff, wait, status, shake. Participant work/idle/permission/error status changes are posted automatically and wake room waiters. |
| terminal_control | — | Connected agents call workflow_use_block with action list/read/write; read/write take key, read accepts cursor, write takes text. Requests/results are logged on the block. |
| task_controls | — | Use it to give an agent Git task tools (tasks_list/create/start_agent; desktop open). |
| mcp | mcp {serverId} | Use it to attach a configured MCP server to an agent. |
| browser | browser {sessionId, name?} | Use it to let connected agents drive a Browser panel session (desktop open; the session must allow agents). Agents call the desktop browser commands with that session. |

Plugin blocks: installed plugins may add block types named "<pluginId>.<name>" (listed in the
catalog's blocks). They take config {key: value} for the plugin's settings (secret settings are
entered in the designer and never appear in the definition) and may have named routes used by path
connections. A plugin block on a machine without that plugin fails validation.

AI providers: profileId is an ACP profile id from the catalog (workflows__catalog). A block may
instead name a provider (claude, codex, gemini, …); the first enabled matching profile is used.

## Agent tools inside a run

- workflow_connections: list connected tools.
- workflow_use_block {block_id, input?, action?, lines?, timeout_seconds?}: run or control a connected block.
  AI/Chatbox actions: (omitted) run and wait, start, status, tail, steer. Run App: start, status,
  kill, tail. Triggers (http_trigger, socket_trigger, file_trigger): status, configure/arm/start
  (accepts port, path, method, status_code, response_body, secret, protocol, framing, mode,
  create_if_missing, continuous, max_events), disarm/stop/cancel, wait, fetch. Meeting: publish
  {message}, tail, diff (default), wait, status, shake {peer_block_id, message} (a specific
  nonempty message is required).
  Any data block: fetch returns output not yet fetched by this caller.
- workflow_block_output {block_id, offset?, limit?}: page through retained output.
- workflow_block_messages {block_id, count?}: recent messages of a connected agent.
- workflow_choose_path {path}: choose a route before finishing.

## Self-configuration

Use workflows__list, workflows__read, workflows__write and workflows__validate (desktop MCP) or the
configurator's workflows_* tools. Read before writing and pass the returned revision as
expected_revision (null to create). Check returned validation issues. Never start runs unasked.
`;

// modules/services/cloud-control/src/view.ts
var LIMITS = {
  sessions: 200,
  messages: 50,
  messageChars: 12e3,
  permissions: 8,
  permissionArgs: 4e3,
  runs: 50,
  blocks: 200,
  outputChars: 16e3,
  logLines: 40,
  logChars: 1200,
  chatLines: 60,
  meetingLines: 60,
  cardLogLines: 20,
  promptChars: 32e3,
  answerChars: 8e3,
  actionValueChars: 2e4
};
var str2 = (value, max) => typeof value === "string" ? value.slice(0, max) : "";
var int = (value, min, max, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), min), max) : fallback;
};
var messageLimit = (value) => int(value, 1, LIMITS.messages, 20);
var runLimit = (value) => int(value, 1, LIMITS.runs, 20);
var firstString = (...values) => values.find((v) => typeof v === "string" && v.trim());
function accessOf(type, contributions2) {
  const name = String(type || "");
  if (!name) return "none";
  if (!pluginOfType(name)) return "interact";
  return pluginBlock(name, contributions2)?.cloud ?? "none";
}
function sessionView(s) {
  return {
    id: str2(s?.id, 160),
    name: str2(s?.name, 120) || "Agent",
    status: str2(s?.status, 40) || "stopped",
    provider: str2(firstString(s?.profile?.label, s?.profile?.name, s?.profile?.provider), 60) ?? null,
    createdAt: str2(s?.createdAt, 40),
    updatedAt: str2(s?.updatedAt, 40),
    workflow: !!s?.workflow
  };
}
function messageView(m) {
  return {
    key: str2(m?.key, 80),
    role: str2(m?.role, 20),
    text: str2(m?.text, LIMITS.messageChars),
    textChars: Number.isFinite(Number(m?.text?.length)) ? Number(m.text.length) : 0,
    title: str2(m?.title, 200) || void 0,
    status: str2(m?.status, 60) || void 0,
    at: str2(m?.at, 40) || void 0,
    turn: int(m?.turn, 0, Number.MAX_SAFE_INTEGER, 0),
    ...Array.isArray(m?.images) && m.images.length ? { hasImages: true } : {}
  };
}
function permissionView(p) {
  const request = p?.request && typeof p.request === "object" ? p.request : {};
  const tool = request.toolCall && typeof request.toolCall === "object" ? request.toolCall : {};
  let args = "";
  try {
    args = JSON.stringify(tool.arguments ?? tool.rawInput ?? tool.parameters ?? null) || "";
  } catch {
    args = "";
  }
  const options = (Array.isArray(request.options) ? request.options : []).slice(0, 8).map((o) => ({ optionId: str2(o?.optionId, 80), kind: str2(o?.kind, 40), label: str2(o?.label, 160) })).filter((o) => o.optionId);
  const allowOptionId = (options.find((o) => o.kind === "allow_once") ?? options.find((o) => /^allow/i.test(o.kind)))?.optionId;
  const denyOptionId = (options.find((o) => o.kind === "reject_once") ?? options.find((o) => /^(reject|deny)/i.test(o.kind)))?.optionId;
  return {
    id: str2(p?.id, 160),
    createdAt: str2(p?.createdAt, 40),
    tool: { title: str2(tool.title, 200) || "Tool", kind: str2(tool.kind, 80), arguments: args.slice(0, LIMITS.permissionArgs) },
    options,
    ...allowOptionId ? { allowOptionId } : {},
    ...denyOptionId ? { denyOptionId } : {}
  };
}
function runGraph(definition, contributions2) {
  const blocks = (Array.isArray(definition?.blocks) ? definition.blocks : []).slice(0, LIMITS.blocks);
  const ids = /* @__PURE__ */ new Set();
  const nodes = blocks.map((b) => {
    const id = str2(b?.id, 120), type = str2(b?.type, 80), access = accessOf(type, contributions2);
    const hidden = access === "none" && !!pluginOfType(type);
    ids.add(id);
    return {
      id,
      type: hidden ? "plugin" : type,
      label: hidden ? "Plugin block" : str2(b?.label, 120) || id,
      access,
      x: int(b?.position?.x, -1e5, 1e5, 0),
      y: int(b?.position?.y, -1e5, 1e5, 0)
    };
  });
  const kinds = /* @__PURE__ */ new Set(["follow", "use", "path", "queue"]);
  const edges = (Array.isArray(definition?.edges) ? definition.edges : []).slice(0, LIMITS.blocks * 2).filter((e) => ids.has(str2(e?.from, 120)) && ids.has(str2(e?.to, 120))).map((e) => ({
    id: str2(e?.id, 120),
    from: str2(e?.from, 120),
    to: str2(e?.to, 120),
    type: kinds.has(e?.type) ? e.type : "follow",
    ...str2(e?.label, 60) ? { label: str2(e.label, 60) } : {},
    ...e?.loop ? { loop: true } : {}
  }));
  return { nodes, edges };
}
function runSummary(r, waiting) {
  const id = str2(r?.id, 160), status = str2(r?.status, 40);
  return {
    id,
    workflowId: str2(r?.workflowId, 120),
    workflowName: str2(r?.workflowName, 120) || "Workflow",
    status,
    createdAt: str2(r?.createdAt, 40),
    completedAt: str2(r?.completedAt, 40) || null,
    waiting: waiting.has(id) || status === "waiting" || Array.isArray(r?.attention) && r.attention.length > 0
  };
}
function boundedMessages(list, max, limitChars) {
  return (Array.isArray(list) ? list : []).slice(-max).map((m) => ({
    id: str2(m?.id, 80),
    role: str2(m?.role, 20),
    text: str2(m?.text, limitChars),
    at: str2(m?.at, 40)
  }));
}
function runDetail(run, contributions2) {
  const view = run?.definition && Array.isArray(run.blocks) ? cloudRunView(run, contributions2) : run;
  const definitions = new Map((view?.definition?.blocks ?? []).map((b) => [b.id, b]));
  let waitingForYou = false;
  const blocks = (view?.blocks ?? []).slice(0, LIMITS.blocks).map((s) => {
    const def = definitions.get(s.blockId);
    const access = accessOf(def?.type, contributions2);
    const hidden = access === "none", plugin = !!pluginOfType(String(def?.type || ""));
    const label = hidden && plugin ? "Plugin block" : str2(def?.label, 120) || str2(s.blockId, 120);
    const card = s.card ? normalizeBlockCard(s.card) : void 0;
    const block = {
      blockId: str2(s.blockId, 120),
      label,
      status: str2(s.status, 60),
      runs: int(s.runs, 0, 1e6, 0),
      cloudAccess: access,
      ...hidden ? {} : {
        type: str2(def?.type, 80),
        startedAt: str2(s.startedAt, 40) || void 0,
        completedAt: str2(s.completedAt, 40) || void 0,
        ...card ? { card } : {},
        ...s.error ? { error: str2(s.error, 400) } : {},
        ...typeof s.output === "string" ? { output: s.output.slice(0, LIMITS.outputChars), outputChars: s.output.length } : {},
        ...Array.isArray(s.log) ? { log: s.log.slice(-LIMITS.logLines).map((l) => ({ at: str2(l?.at, 40), kind: str2(l?.kind, 20), text: str2(l?.text, LIMITS.logChars) })) } : {},
        ...Array.isArray(s.chat) ? { chat: boundedMessages(s.chat, LIMITS.chatLines, 2e3) } : {},
        ...s.meeting ? { meeting: { seq: int(s.meeting.seq, 0, Number.MAX_SAFE_INTEGER, 0), messages: boundedMessages(s.meeting.messages, LIMITS.meetingLines, 2e3) } } : {},
        ...access === "interact" ? {
          ...str2(s.question, 1e3) && s.status === "awaiting_user_input" ? { question: str2(s.question, 1e3), ask: s.ask ? { kind: str2(s.ask.kind, 20), options: (Array.isArray(s.ask.options) ? s.ask.options : []).slice(0, 12).map((o) => str2(o, 80)) } : void 0, pauseId: str2(s.pauseId, 120) || void 0 } : {},
          ...str2(s.permissionId, 120) ? { permissionId: str2(s.permissionId, 120) } : {}
        } : {}
      }
    };
    if (access === "interact" && ["awaiting_user_input", "awaiting_permission"].includes(block.status)) waitingForYou = true;
    return block;
  });
  return {
    graph: runGraph(view?.definition, contributions2),
    id: str2(view?.id, 160),
    workflowId: str2(view?.workflowId, 120),
    workflowName: str2(view?.workflowName, 120) || "Workflow",
    status: str2(view?.status, 40),
    createdAt: str2(view?.createdAt, 40),
    completedAt: str2(view?.completedAt, 40) || null,
    input: str2(view?.input, 300),
    waitingForYou: waitingForYou || str2(view?.status, 40) === "waiting",
    blocks
  };
}

// modules/services/cloud-control/src/index.ts
var CALLERS = /* @__PURE__ */ new Set(["cloud.browser"]);
var idOf = (value) => {
  const id = typeof value === "string" ? value.slice(0, 160) : "";
  if (!id || !/^[A-Za-z0-9_.:-]{1,160}$/.test(id)) throw new Error("Invalid id");
  return id;
};
var textOf = (value, max, label) => {
  const text = typeof value === "string" ? value : "";
  if (!text.trim()) throw new Error(`${label} is empty`);
  if (text.length > max) throw new Error(`${label} is too large`);
  return text;
};
function caller(meta) {
  if (!CALLERS.has(String(meta?.caller))) throw new Error("Only the Hato host may call cloud control");
}
var call = (ctx, target, method, args) => ctx.modules.call(target, method, args);
async function contributions(ctx) {
  const result = await call(ctx, "workflow-runner", "blockTypes", {});
  return Array.isArray(result?.blocks) ? result.blocks : [];
}
async function requireInteractive(ctx, runId, blockId) {
  const [run, blocks] = await Promise.all([call(ctx, "workflow-runner", "run", { id: runId }), contributions(ctx)]);
  const definitionBlock = (run?.definition?.blocks ?? []).find((b) => b?.id === blockId);
  if (!definitionBlock) throw new Error("Unknown workflow block");
  if (accessOf(definitionBlock.type, blocks) !== "interact") throw new Error("This block does not accept actions or input from Hato Cloud");
  return run;
}
var mod = {
  id: "cloud-control",
  moduleApiVersion: 1,
  methods: {
    health: () => ({ ok: true, sessions: true, runs: true, pluginLevels: true, credentials: false }),
    /** Browser/host identity for the control channel. Free-form host data is never invented here.
     *  The Rust handler passes its authoritative web-approval setting; permission actions are
     *  still gated there, so a stale display default cannot widen access. */
    "host.info"(ctx, a, meta) {
      caller(meta);
      const info = ctx.host.env.info();
      const allowApprovalsFromWeb = typeof a?.allowApprovalsFromWeb === "boolean" ? a.allowApprovalsFromWeb : true;
      return {
        host: {
          id: String(info?.machineId ?? info?.dataDir ?? "").slice(0, 120),
          name: String(info?.appName ?? "Hato").slice(0, 120),
          version: String(info?.version ?? "").slice(0, 60)
        },
        settings: { allowApprovalsFromWeb },
        device: { fingerprint: typeof a?.deviceFingerprint === "string" ? a.deviceFingerprint.slice(0, 120) : "", name: "" }
      };
    },
    async "sessions.list"(ctx, _a, meta) {
      caller(meta);
      const sessions = await call(ctx, "agent-runner", "list", {});
      return { sessions: (Array.isArray(sessions) ? sessions : []).slice(0, LIMITS.sessions).map(sessionView) };
    },
    async "sessions.view"(ctx, a, meta) {
      caller(meta);
      const view = await call(ctx, "agent-runner", "view", {
        id: idOf(a?.id),
        before: a?.before,
        limit: messageLimit(a?.limit)
      });
      return {
        session: sessionView(view?.session),
        messages: (Array.isArray(view?.messages) ? view.messages : []).map(messageView),
        before: typeof view?.before === "number" ? view.before : null,
        permissions: (Array.isArray(view?.permissions) ? view.permissions : []).slice(0, LIMITS.permissions).map(permissionView),
        queued: Array.isArray(view?.queued) ? view.queued.length : 0
      };
    },
    async "sessions.prompt"(ctx, a, meta) {
      caller(meta);
      const text = textOf(a?.text, LIMITS.promptChars, "Prompt");
      const result = await call(ctx, "agent-runner", "send", { id: idOf(a?.id), text });
      if (result?.promptRequired) return { promptRequired: true };
      if (result?.queued) return { queued: true };
      if (result?.steered) return { steered: true };
      return { accepted: true, turn: Number.isFinite(Number(result?.turn)) ? Number(result.turn) : null };
    },
    async "sessions.cancel"(ctx, a, meta) {
      caller(meta);
      await call(ctx, "agent-runner", "cancel", { id: idOf(a?.id) });
      return { ok: true };
    },
    /** `optionId` selects an ACP option directly; `allow: true|false` picks allow_once/reject_once. */
    async "sessions.permission"(ctx, a, meta) {
      caller(meta);
      const id = idOf(a?.id), permissionId = idOf(a?.permissionId);
      let optionId = typeof a?.optionId === "string" ? a.optionId.slice(0, 80) : "";
      if (!optionId && typeof a?.allow === "boolean") {
        const view = await call(ctx, "agent-runner", "view", { id, limit: 1 });
        const pending = (Array.isArray(view?.permissions) ? view.permissions : []).find((p) => p?.id === permissionId);
        const projected = pending ? permissionView(pending) : null;
        optionId = a.allow ? projected?.allowOptionId ?? "" : projected?.denyOptionId ?? "";
      }
      if (!optionId) throw new Error("Choose a permission option");
      await call(ctx, "agent-runner", "permission", { id, permissionId, optionId });
      return { ok: true };
    },
    async "runs.list"(ctx, a, meta) {
      caller(meta);
      const projectId = a?.projectId ? idOf(a.projectId) : "";
      const workflowId = a?.workflowId ? idOf(a.workflowId) : "";
      const [rows, active] = await Promise.all([
        call(ctx, "workflow-runner", "runsAll", { limit: 200 }),
        call(ctx, "workflow-runner", "active", {})
      ]);
      const waiting = /* @__PURE__ */ new Set();
      for (const run of Array.isArray(active) ? active : []) {
        if (Array.isArray(run?.attention) && run.attention.length) waiting.add(String(run.runId).slice(0, 160));
      }
      const keyOf = (r) => `${String(r?.createdAt ?? "").slice(0, 40)}|${String(r?.id ?? "").slice(0, 160)}`;
      const before = typeof a?.before === "string" ? a.before.slice(0, 220) : "";
      const sorted = (Array.isArray(rows) ? rows : []).filter((r) => (!projectId || String(r?.projectId ?? "") === projectId) && (!workflowId || String(r?.workflowId ?? "") === workflowId)).filter((r) => !before || keyOf(r) < before).sort((x, y) => keyOf(y).localeCompare(keyOf(x)));
      const page = sorted.slice(0, runLimit(a?.limit));
      return {
        runs: page.map((r) => runSummary(r, waiting)),
        before: sorted.length > page.length ? keyOf(page[page.length - 1]) : null
      };
    },
    async "runs.view"(ctx, a, meta) {
      caller(meta);
      const run = await call(ctx, "workflow-runner", "run", { id: idOf(a?.runId ?? a?.id) });
      return { run: runDetail(run, await contributions(ctx)) };
    },
    async "runs.cancel"(ctx, a, meta) {
      caller(meta);
      await call(ctx, "workflow-runner", "cancel", { id: idOf(a?.runId ?? a?.id) });
      return { ok: true };
    },
    async "runs.answer"(ctx, a, meta) {
      caller(meta);
      const runId = idOf(a?.runId), blockId = idOf(a?.blockId);
      const answer = textOf(a?.answer, LIMITS.answerChars, "Answer");
      await requireInteractive(ctx, runId, blockId);
      await call(ctx, "workflow-runner", "answer", { runId, blockId, pauseId: idOf(a?.pauseId), answer });
      return { ok: true };
    },
    /** `kind: 'text'` (or `textInput: true`) feeds a Text Input block; default sends to a Chatbox. */
    async "runs.send"(ctx, a, meta) {
      caller(meta);
      const text = textOf(a?.text, LIMITS.promptChars, "Message");
      const args = { runId: idOf(a?.runId), blockId: idOf(a?.blockId), text };
      await requireInteractive(ctx, args.runId, args.blockId);
      if (a?.kind === "text" || a?.textInput === true || a?.to === "textInput") {
        await call(ctx, "workflow-runner", "sendText", args);
      } else {
        await call(ctx, "workflow-runner", "chat", args);
      }
      return { ok: true };
    },
    async "runs.blockOutput"(ctx, a, meta) {
      caller(meta);
      const result = await call(ctx, "workflow-runner", "blockOutput", {
        runId: idOf(a?.runId),
        blockId: idOf(a?.blockId),
        offset: a?.offset,
        limit: a?.limit
      });
      return {
        text: String(result?.text ?? "").slice(0, LIMITS.outputChars),
        total: Number.isFinite(Number(result?.total)) ? Number(result.total) : 0
      };
    },
    /** Manifest enforcement in the module too: the Rust host still checks the method allowlist. */
    async "runs.blockAction"(ctx, a, meta) {
      caller(meta);
      const runId = idOf(a?.runId), blockId = idOf(a?.blockId), actionId = idOf(a?.actionId);
      const run = await requireInteractive(ctx, runId, blockId);
      const state = (run?.blocks ?? []).find((s) => s?.blockId === blockId);
      if (!(state?.card?.actions ?? []).some((action) => action?.id === actionId)) throw new Error("This action is no longer offered");
      const value = a?.value === void 0 || a?.value === null ? void 0 : String(a.value).slice(0, LIMITS.actionValueChars);
      await call(ctx, "workflow-runner", "blockAction", { runId, blockId, actionId, ...value === void 0 ? {} : { value }, via: "cloud" });
      return { ok: true };
    }
  }
};
var index_default = mod;
export {
  index_default as default
};
