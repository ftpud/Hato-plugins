import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const sdk = fileURLToPath(new URL("../../sdk", import.meta.url));
const load = async (path) => import("data:text/javascript;base64," + Buffer.from((await build({
  entryPoints: [fileURLToPath(new URL(path, import.meta.url))], bundle: true, format: "esm", write: false,
  alias: { "@hato/sdk": sdk }, logLevel: "silent",
})).outputFiles[0].text).toString("base64"));
const map = await load("../modules/services/cloud-activity/src/map.ts");
const mod = (await load("../modules/services/cloud-activity/src/index.ts")).default;
const now = "2026-01-05T00:00:00.000Z";

test("workflow runs map to allowlisted activity metadata only", () => {
  const runs = [
    { id: "run-1", workflowName: "Nightly check", status: "waiting", createdAt: "2026-01-01T00:00:00.000Z", input: "SECRET INPUT", error: "SECRET ERROR" },
    { id: "run-2", workflowName: "Deploy", status: "failed", createdAt: "2026-01-02T00:00:00.000Z", input: "SECRET PROMPT" },
  ];
  const active = [{ runId: "run-1", attention: [{ blockId: "b", kind: "question", text: "SECRET QUESTION" }] }];
  const remembered = new Map();
  const items = map.runItems(runs, active, remembered, now, new Set());
  assert.equal(items.length, 2);
  const waiting = items.find(i => i.id === "run-1");
  assert.deepEqual([waiting.kind, waiting.state, waiting.reason, waiting.detail], ["workflow", "attention", "question", "Waiting for you"]);
  assert.equal(items.find(i => i.id === "run-2").state, "failed");
  assert.ok(!JSON.stringify(items).includes("SECRET"));
  assert.equal(remembered.get("wf:run-1").state, "attention");
  assert.ok(!remembered.has("run-1"));
});

test("active attention does not override a finished run", () => {
  const items = map.runItems(
    [{ id: "done", workflowName: "Done", status: "succeeded", createdAt: "2026-01-01T00:00:00.000Z" }],
    [{ runId: "done", attention: [{ blockId: "b", kind: "permission", text: "SECRET" }] }],
    new Map(), now, new Set(),
  );
  assert.deepEqual(items.map(i => i.state), ["completed"]);
});

test("snapshot combines agent sessions and workflow runs without payloads", async () => {
  const calls = [];
  const ctx = { modules: { call: async (id, method, args) => {
    calls.push([id, method]);
    if (id === "agent-runner") return [{ id: "agent-1", name: "Assistant", status: "busy", createdAt: "2026-01-01T00:00:00.000Z" }];
    if (method === "runsAll") return [{ id: "run-1", workflowName: "Flow", status: "waiting", createdAt: "2026-01-02T00:00:00.000Z", input: "SECRET PROMPT" }];
    if (method === "active") return [{ runId: "run-1", attention: [{ blockId: "b", kind: "question", text: "SECRET QUESTION" }] }];
    return [];
  } } };
  const { items } = await mod.methods.snapshot(ctx);
  assert.deepEqual(calls.map(c => c.join(":")), ["agent-runner:list", "workflow-runner:runsAll", "workflow-runner:active"]);
  assert.equal(items.filter(i => i.kind === "workflow").length, 1);
  assert.equal(items.find(i => i.id === "run-1").reason, "question");
  assert.ok(!JSON.stringify(items).includes("SECRET"));
});
