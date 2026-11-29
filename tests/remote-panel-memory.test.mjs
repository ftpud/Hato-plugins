// Machine settings: the per-program memory limit is offered only where the daemon can enforce it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const result = await build({ entryPoints: [fileURLToPath(new URL("../modules/ui/remote-panel/src/index.ts", import.meta.url))], bundle: true, format: "esm", write: false,
  alias: { "@hato/sdk": fileURLToPath(new URL("../../sdk", import.meta.url)) } });
const walk = node => [node, ...(node.children || []).flatMap(walk)];

async function render(memoryLimitSupported) {
  const mod = (await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].text).toString("base64") + "#" + Math.random())).default;
  const enforced = { policy: { capabilityDeny: [], fsRoots: [], maxProcesses: 0, maxTerminals: 0, processMemoryMb: 0 }, denials: [],
    ...(memoryLimitSupported === undefined ? {} : { memoryLimitSupported }) };
  const status = { machineId: "mac", running: true, version: "1", resources: {}, plugins: [], available: [], disallowed: [], enforced,
    policy: { limited: true, enforced: enforced.policy, plugins: "all", allowed: [], readOnly: false, idleTerminalMinutes: 0, autoStart: null, autoPush: null,
      agents: { maxConcurrent: 0, maxTurnMinutes: 0, approvalCap: "autopilot", deniedToolKinds: [], allowedProviders: [], allowedModels: [] } } };
  const ctx = { state: { get: key => key === "workspace.selected" ? { id: "w", machineId: "mac", location: "ssh" } : null, watch() {} },
    events: { on() {} }, ui: { invalidate() {} }, log: { warn() {} },
    modules: { call: async (_m, method) => method === "tunnels" ? [] : status } };
  await mod.activate(ctx);
  await mod.onEvent(ctx, { action: "togglePolicy", key: "policy", inputs: {} });
  try { return walk(mod.render(ctx)); } finally { mod.deactivate(); }
}

test("macOS daemons show the memory limit as unavailable", async () => {
  const nodes = await render(false);
  const memory = nodes.find(n => n.key === "memory");
  assert.ok(memory, "memory row present");
  assert.equal(memory.disabled, true);
  assert.deepEqual(memory.options.map(o => o.label), ["Not available on macOS"]);
  assert.match(nodes.find(n => n.key === "enforced-note").text, /only the program count limit applies/);
});

for (const supported of [true, undefined]) test(`memory limit choices stay for daemons reporting ${supported}`, async () => {
  const memory = (await render(supported)).find(n => n.key === "memory");
  assert.ok(memory.options.length > 1);
  assert.ok(!memory.disabled);
});
