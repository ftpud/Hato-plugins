import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const { default: rail } = await import("data:text/javascript;base64," + Buffer.from((await build({
  entryPoints: [fileURLToPath(new URL("../modules/ui/sidebar/src/index.ts", import.meta.url))], bundle: true, format: "esm", write: false,
  alias: { "@hato/sdk": fileURLToPath(new URL("../../sdk", import.meta.url)) }, logLevel: "silent",
})).outputFiles[0].text).toString("base64"));

const find = (n, f) => f(n) ? n : (n.children || []).map(c => find(c, f)).find(Boolean);
const gauge = (tree, id) => find(find(tree, n => n.action === "usage" && n.value === id), n => n.type === "ring" || n.type === "meter").value;

test("the rail's usage gauges follow each provider's Used/Remaining setting, including providers that appear later", async () => {
  const values = new Map(), watchers = new Map();
  let invalidated = 0;
  const set = (key, value) => { values.set(key, value); for (const w of watchers.get(key) || []) w(value); };
  const ctx = {
    moduleId: "sidebar", log: { warn() {}, info() {} }, ui: { invalidate() { invalidated++; } }, events: { on() {}, emit() {} },
    modules: { call: async () => null }, host: { env: { info: () => ({ platform: "linux" }) } },
    state: { get: k => values.get(k) ?? null, set, watch: (k, f) => { watchers.set(k, [...(watchers.get(k) || []), f]); return () => {}; } },
  };
  const show = (id, value) => set(`${id}-usage.settings`, { sections: [{ key: `${id}-usage`, fields: [{ key: "show", type: "select", value }] }], error: null });
  const snap = (provider, usedPercent) => ({ provider, windows: [{ id: "monthly", label: "Mo", usedPercent, resetsAt: null, resetsText: null }], plan: null, updatedAt: 1, source: "probe", error: null });
  values.set("acp.limits", { claude: snap("claude", 30) });
  await rail.activate(ctx);
  set("acp.limits", { claude: snap("claude", 30), copilot: snap("copilot", 20) });
  show("claude", "used");
  show("copilot", "used");
  assert.equal(gauge(rail.render(ctx), "copilot"), 20);
  const before = invalidated;
  show("copilot", "left");
  assert.ok(invalidated > before, "the rail redraws when the setting changes");
  assert.equal(gauge(rail.render(ctx), "copilot"), 80);
  assert.equal(gauge(rail.render(ctx), "claude"), 30, "other providers keep their own setting");
  show("copilot", "used");
  assert.equal(gauge(rail.render(ctx), "copilot"), 20);
});
