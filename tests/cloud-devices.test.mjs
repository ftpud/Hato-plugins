import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const sdk = fileURLToPath(new URL("../../sdk", import.meta.url));
const load = async (path) => import("data:text/javascript;base64," + Buffer.from((await build({
  entryPoints: [fileURLToPath(new URL(path, import.meta.url))], bundle: true, format: "esm", write: false,
  alias: { "@hato/sdk": sdk }, logLevel: "silent",
})).outputFiles[0].text).toString("base64"));
const mod = (await load("../modules/services/cloud/src/index.ts")).default;

test("web device methods are desktop-only", async () => {
  const ctx = { host: {}, modules: {} };
  for (const method of ["webDevices", "webPending", "webAudit", "webSetting", "setWebSetting", "approveWebDevice", "revokeWebDevice"]) {
    await assert.rejects(async () => mod.methods[method](ctx, { hostId: "h" }, { caller: "other" }), /Only the Cloud panel/);
  }
});

test("connecting to a Cloud host pushes the modules the restricted handler needs", async () => {
  const ops = [];
  const reply = (value) => ({ status: 200, body: JSON.stringify(value) });
  const host = {
    cloud: {
      request: async (_server, path) => {
        if (path === "/api/me") return reply({ user: { email: "a@b.c", name: "A" } });
        if (path === "/api/hosts") return reply({ hosts: [{ id: "h1", name: "Host", publicKey: "pk", fingerprint: "fp", online: true, os: "macos", version: "1", lastSeen: null }] });
        if (path === "/api/projects") return reply({ projects: [] });
        return reply({});
      },
      device: async () => ({ name: "Desktop", fingerprint: "fp" }),
      connect: async () => ({ target: { kind: "cloud", connection: "c" }, machineId: "m", hostKeyFingerprint: "fp", status: {} }),
      disconnect: async () => {}, clear: async () => {}, events: async () => ({ handle: "ev" }),
      share: async () => ({ kind: "cloud", connection: "shared" }),
    },
    daemon: {
      status: async () => ({}),
      request: async (_target, op, args) => {
        ops.push([op, args]);
        if (op === "plugins.list") return { plugins: [] };
        if (op === "plugins.push") return { active: true };
        return {};
      },
    },
    streams: { listen: async () => ({ close: async () => {} }) },
    resources: { release: async () => {} },
    ui: { openUrl: async () => {} },
  };
  const ctx = {
    modules: { call: async (id, method) => method === "settings.get" ? undefined : (id === "workspace" && method === "current" ? null : {}) },
    events: { emit() {}, on() {} }, log: { info() {}, warn() {}, error() {} },
    host, ui: { invalidate() {} }, state: {},
  };
  try {
    await mod.activate(ctx, { states: {}, routes: [] });
    await new Promise(resolve => setTimeout(resolve, 20));
    await mod.methods.target(ctx, { hostId: "h1" }, { caller: "terminals" });
    await new Promise(resolve => setTimeout(resolve, 20));
    const pushed = ops.filter(op => op[0] === "plugins.push").map(op => op[1].id);
    assert.deepEqual(pushed.sort(), ["cloud-activity", "cloud-control"]);
  } finally {
    await mod.deactivate(ctx);
  }
});
