import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const sdk = fileURLToPath(new URL("../../sdk", import.meta.url));
const load = async (path) => import("data:text/javascript;base64," + Buffer.from((await build({
  entryPoints: [fileURLToPath(new URL(path, import.meta.url))], bundle: true, format: "esm", write: false,
  alias: { "@hato/sdk": sdk }, logLevel: "silent",
})).outputFiles[0].text).toString("base64"));
const mod = (await load("../modules/services/cloud-control/src/index.ts")).default;
const meta = { caller: "cloud.browser" };

const contributions = [
  { type: "demo.hidden", plugin: "demo", label: "Hidden", cloud: "none" },
  { type: "demo.status", plugin: "demo", label: "Status", cloud: "status" },
  { type: "demo.interact", plugin: "demo", label: "Interact", cloud: "interact" },
];
const run = () => ({
  id: "run-1", workflowId: "wf", workflowName: "Flow", status: "waiting", createdAt: "2026-01-01T00:00:00.000Z",
  input: "run input text",
  definition: { id: "wf", name: "Flow", version: 1, blocks: [
    { id: "hidden", type: "demo.hidden", label: "Hidden" },
    { id: "status", type: "demo.status", label: "Status" },
    { id: "action", type: "demo.interact", label: "Interact" },
    { id: "ask", type: "user_prompt", label: "Question", position: { x: 300, y: 120 }, prompt: "SECRET PROMPT TEMPLATE" },
  ], edges: [
    { id: "e1", from: "action", to: "ask", type: "path", label: "approve" },
    { id: "e2", from: "hidden", to: "ghost" },
  ] },
  blocks: [
    { blockId: "hidden", status: "succeeded", runs: 1, card: { title: "SECRET CARD", actions: [{ id: "go", label: "Go" }] },
      output: "SECRET OUTPUT", prompt: "SECRET PROMPT", log: [{ at: "t", kind: "tool", text: "SECRET LOG" }] },
    { blockId: "status", status: "awaiting_user_input", runs: 1, question: "SECRET STATUS QUESTION", pauseId: "p2",
      card: { title: "Status", actions: [{ id: "go", label: "Go" }] } },
    { blockId: "action", status: "running", runs: 1, card: { title: "Interact", actions: [{ id: "go", label: "Go" }] } },
    { blockId: "ask", status: "awaiting_user_input", runs: 0, question: "SECRET QUESTION", pauseId: "p1" },
  ],
});
function fakeCtx(handlers) {
  const seen = [];
  return {
    seen,
    modules: { call: async (id, method, args) => {
      seen.push({ id, method, args });
      const result = handlers[`${id}:${method}`] ?? handlers[method];
      return typeof result === "function" ? result(args) : result;
    } },
    host: { env: { info: () => ({ appName: "Hato", dataDir: "/host", version: "1.2" }) } },
    log: { info() {}, warn() {}, error() {} },
  };
}

test("cloud-control rejects callers other than the host", async () => {
  const ctx = fakeCtx({ "agent-runner:list": [] });
  await assert.rejects(mod.methods["sessions.list"](ctx, {}, { caller: "browser" }), /Only the Hato host/);
  await assert.rejects(mod.methods["runs.view"](ctx, {}, {}), /Only the Hato host/);
  assert.equal(ctx.seen.length, 0);
  assert.deepEqual(await mod.methods.health(ctx, {}, {}), { ok: true, sessions: true, runs: true, pluginLevels: true, credentials: false });
});

test("sessions list and view are bounded and permission options are projected", async () => {
  const ctx = fakeCtx({
    "agent-runner:list": [{ id: "s1", name: "Agent", status: "waiting", profile: { name: "Claude", envRefs: { TOKEN: "SECRET" } }, root: "/SECRET" }],
    "agent-runner:view": {
      session: { id: "s1", name: "Agent", status: "waiting" }, before: 42, queued: ["one"],
      messages: [{ key: "m1", role: "tool", text: "x".repeat(20_000), title: "Read", turn: 3 }],
      permissions: [{ id: "perm-1", createdAt: "t", request: {
        toolCall: { title: "Bash", kind: "execute", arguments: { command: "SECRET ARG" } },
        options: [{ optionId: "allow-1", kind: "allow_once", label: "Allow" }, { optionId: "deny-1", kind: "reject_once", label: "Deny" }],
      } }],
    },
  });
  const list = await mod.methods["sessions.list"](ctx, {}, meta);
  assert.deepEqual(Object.keys(list.sessions[0]).sort(), ["createdAt", "id", "name", "provider", "status", "updatedAt", "workflow"].sort());
  assert.ok(!JSON.stringify(list).includes("SECRET"));
  const view = await mod.methods["sessions.view"](ctx, { id: "s1", limit: 500 }, meta);
  assert.equal(ctx.seen.at(-1).args.limit, 50);
  assert.equal(view.before, 42);
  assert.equal(view.messages[0].text.length, 12_000);
  assert.equal(view.messages[0].title, "Read");
  assert.equal(view.queued, 1);
  assert.deepEqual([view.permissions[0].allowOptionId, view.permissions[0].denyOptionId], ["allow-1", "deny-1"]);
  assert.match(view.permissions[0].tool.arguments, /SECRET ARG/);
  await mod.methods["sessions.permission"](ctx, { id: "s1", permissionId: "perm-1", allow: true }, meta);
  assert.deepEqual(ctx.seen.at(-1), { id: "agent-runner", method: "permission", args: { id: "s1", permissionId: "perm-1", optionId: "allow-1" } });
});

test("runs list pages by creation time and flags waiting runs", async () => {
  const rows = [
    { id: "r3", workflowName: "C", status: "succeeded", createdAt: "2026-01-03T00:00:00.000Z" },
    { id: "r2", workflowName: "B", status: "running", createdAt: "2026-01-02T00:00:00.000Z" },
    { id: "r1", workflowName: "A", status: "running", createdAt: "2026-01-01T00:00:00.000Z" },
  ];
  const ctx = fakeCtx({ "workflow-runner:runsAll": rows, "workflow-runner:active": [{ runId: "r1", attention: [{ blockId: "ask", kind: "question" }] }] });
  const first = await mod.methods["runs.list"](ctx, { limit: 2 }, meta);
  assert.deepEqual(ctx.seen[0], { id: "workflow-runner", method: "runsAll", args: { limit: 200 } });
  assert.deepEqual(first.runs.map(r => r.id), ["r3", "r2"]);
  assert.equal(first.before, "2026-01-02T00:00:00.000Z|r2");
  const second = await mod.methods["runs.list"](ctx, { limit: 2, before: first.before }, meta);
  assert.deepEqual(second.runs.map(r => r.id), ["r1"]);
  assert.equal(second.before, null);
  assert.equal(second.runs[0].waiting, true);
});

test("runs view enforces the manifest cloud level and trims plugin content", async () => {
  const current = run();
  const ctx = fakeCtx({ "workflow-runner:run": current, "workflow-runner:blockTypes": { blocks: contributions } });
  const { run: view } = await mod.methods["runs.view"](ctx, { runId: "run-1" }, meta);
  const [hidden, status, action, ask] = view.blocks;
  assert.equal(hidden.label, "Plugin block");
  assert.equal(hidden.cloudAccess, "none");
  assert.deepEqual(Object.keys(hidden).sort(), ["blockId", "cloudAccess", "label", "runs", "status"].sort());
  assert.equal(status.cloudAccess, "status");
  assert.equal(status.card.actions, undefined);
  assert.equal(status.question, undefined);
  assert.equal(action.card.actions[0].id, "go");
  assert.equal(ask.question, "SECRET QUESTION");
  assert.equal(view.waitingForYou, true);
  assert.ok(!JSON.stringify(view).includes("SECRET INPUT"));
  assert.ok(!JSON.stringify(hidden).includes("SECRET"));
});

test("blockAction checks the manifest and forwards via cloud", async () => {
  const current = run();
  const ctx = fakeCtx({ "workflow-runner:run": current, "workflow-runner:blockTypes": { blocks: contributions }, "workflow-runner:blockAction": { ok: true } });
  for (const blockId of ["hidden", "status", "ask"]) {
    await assert.rejects(mod.methods["runs.blockAction"](ctx, { runId: "run-1", blockId, actionId: "go" }, meta), /does not accept actions|no longer offered/);
  }
  await assert.rejects(mod.methods["runs.blockAction"](ctx, { runId: "run-1", blockId: "action", actionId: "other" }, meta), /no longer offered/);
  assert.deepEqual(await mod.methods["runs.blockAction"](ctx, { runId: "run-1", blockId: "action", actionId: "go", value: "ok" }, meta), { ok: true });
  assert.deepEqual(ctx.seen.at(-1), { id: "workflow-runner", method: "blockAction", args: { runId: "run-1", blockId: "action", actionId: "go", value: "ok", via: "cloud" } });
});

test("runs send routes to chatbox or text input and host.info keeps only metadata", async () => {
  const ctx = fakeCtx({ "workflow-runner:run": run(), "workflow-runner:blockTypes": { blocks: contributions }, "workflow-runner:chat": null, "workflow-runner:sendText": null, "workflow-runner:answer": null });
  await mod.methods["runs.send"](ctx, { runId: "run-1", blockId: "ask", text: "hello" }, meta);
  assert.equal(ctx.seen.at(-1).method, "chat");
  await mod.methods["runs.send"](ctx, { runId: "run-1", blockId: "ask", text: "hello", kind: "text" }, meta);
  assert.equal(ctx.seen.at(-1).method, "sendText");
  // A plugin block whose manifest is `status` or `none` takes no input from the web.
  for (const blockId of ["status", "hidden"]) {
    await assert.rejects(mod.methods["runs.send"](ctx, { runId: "run-1", blockId, text: "hello" }, meta), /does not accept/);
    await assert.rejects(mod.methods["runs.answer"](ctx, { runId: "run-1", blockId, pauseId: "p2", answer: "yes" }, meta), /does not accept/);
  }
  await mod.methods["runs.answer"](ctx, { runId: "run-1", blockId: "ask", pauseId: "p1", answer: "yes" }, meta);
  assert.equal(ctx.seen.at(-1).method, "answer");
  const info = await mod.methods["host.info"](ctx, { deviceFingerprint: "abc", allowApprovalsFromWeb: false }, meta);
  assert.equal(info.settings.allowApprovalsFromWeb, false);
  assert.equal(info.device.fingerprint, "abc");
});

test("permission allow never selects allow_always", async () => {
  const ctx = fakeCtx({
    "agent-runner:view": { session: { id: "s1" }, messages: [], before: null, queued: [], permissions: [{
      id: "p", createdAt: "t", request: { toolCall: { title: "Bash", kind: "execute" }, options: [
        { optionId: "always", kind: "allow_always", label: "Always" },
        { optionId: "once", kind: "allow_once", label: "Allow" },
        { optionId: "reject", kind: "reject_once", label: "Deny" },
      ] },
    }] },
    "agent-runner:permission": null,
  });
  const view = await mod.methods["sessions.view"](ctx, { id: "s1" }, meta);
  assert.deepEqual([view.permissions[0].allowOptionId, view.permissions[0].denyOptionId], ["once", "reject"]);
  await mod.methods["sessions.permission"](ctx, { id: "s1", permissionId: "p", allow: true }, meta);
  assert.equal(ctx.seen.at(-1).args.optionId, "once");
  await mod.methods["sessions.permission"](ctx, { id: "s1", permissionId: "p", allow: false }, meta);
  assert.equal(ctx.seen.at(-1).args.optionId, "reject");
});

test("a run without a definition fails closed and rejects block actions", async () => {
  const current = { id: "run-9", status: "succeeded", createdAt: "t", blocks: [
    { blockId: "b", status: "succeeded", runs: 1, card: { title: "SECRET" }, output: "SECRET", log: [{ text: "SECRET" }] },
  ] };
  const ctx = fakeCtx({ "workflow-runner:run": current, "workflow-runner:blockTypes": { blocks: contributions } });
  const { run: view } = await mod.methods["runs.view"](ctx, { runId: "run-9" }, meta);
  assert.equal(view.blocks[0].cloudAccess, "none");
  assert.deepEqual(Object.keys(view.blocks[0]).sort(), ["blockId", "cloudAccess", "label", "runs", "status"].sort());
  await assert.rejects(mod.methods["runs.blockAction"](ctx, { runId: "run-9", blockId: "b", actionId: "go" }, meta), /Unknown workflow block/);
});

test("only the restricted browser caller is accepted", async () => {
  const ctx = fakeCtx({ "agent-runner:list": [] });
  for (const caller of ["daemon-client", "cloud", "browser", ""]) {
    await assert.rejects(mod.methods["sessions.list"](ctx, {}, { caller }), /Only the Hato host/);
  }
});

test("runs paging uses a timestamp+id cursor so ties are not dropped", async () => {
  const rows = [
    { id: "b", workflowName: "B", status: "running", createdAt: "2026-01-01T00:00:00.000Z" },
    { id: "a", workflowName: "A", status: "running", createdAt: "2026-01-01T00:00:00.000Z" },
  ];
  const ctx = fakeCtx({ "workflow-runner:runsAll": rows, "workflow-runner:active": [] });
  const first = await mod.methods["runs.list"](ctx, { limit: 1 }, meta);
  assert.deepEqual(first.runs.map(r => r.id), ["b"]);
  const second = await mod.methods["runs.list"](ctx, { limit: 1, before: first.before }, meta);
  assert.deepEqual(second.runs.map(r => r.id), ["a"]);
});

test("run detail carries the workflow graph without block content", async () => {
  const ctx = fakeCtx({ "workflow-runner:run": run(), "workflow-runner:blockTypes": { blocks: contributions } });
  const { run: view } = await mod.methods["runs.view"](ctx, { runId: "run-1" }, meta);
  const nodes = Object.fromEntries(view.graph.nodes.map(n => [n.id, n]));
  assert.deepEqual(Object.keys(nodes).sort(), ["action", "ask", "hidden", "status"]);
  assert.deepEqual(nodes.ask, { id: "ask", type: "user_prompt", label: "Question", access: "interact", x: 300, y: 120 });
  assert.equal(nodes.hidden.label, "Plugin block");
  assert.equal(nodes.hidden.type, "plugin");
  // Edges to unknown blocks are dropped; known ones keep type and route label.
  assert.deepEqual(view.graph.edges, [{ id: "e1", from: "action", to: "ask", type: "path", label: "approve" }]);
  assert.ok(!JSON.stringify(view.graph).includes("SECRET"));
});
