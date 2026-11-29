// "Reveal in File Explorer / Finder": explorer rows and viewer tabs of local workspaces, through
// files.reveal and the host's ui.revealPath; native full paths as tooltips.
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const load = async path => (await import("data:text/javascript;base64," + Buffer.from((await build({
  entryPoints: [fileURLToPath(new URL(path, import.meta.url))], bundle: true, format: "esm", write: false,
  alias: { "@hato/sdk": fileURLToPath(new URL("../../sdk", import.meta.url)) },
})).outputFiles[0].text).toString("base64"))).default;
const walk = node => [node, ...(node.children || []).flatMap(walk)];

function explorerCtx(selected, platform, revealPath) {
  const calls = [];
  return { calls, ctx: {
    events: { on() {} }, state: { get: key => key === "workspace.selected" ? selected : null, watch() {} }, ui: { invalidate() {} }, log: { warn() {} },
    host: { env: { info: () => ({ platform }) }, ui: { ...(revealPath ? { revealPath } : {}), toast() {} }, fs: {} },
    modules: { async call(id, method, args) {
      calls.push([id, method, args]);
      if (id === "git") return { files: [] };
      if (method === "list") return args.relativeDir === "." ? { entries: [{ name: "src", kind: "dir", relativePath: "src" }, { name: "a.ts", kind: "file", relativePath: "a.ts" }] } : { entries: [] };
      if (method === "view.patch" || method === "reveal") return {};
      throw Error(method);
    } },
  } };
}

test("explorer offers Reveal in File Explorer on Windows and shows native paths", async () => {
  const mod = await load("../modules/ui/explorer/src/index.ts");
  const { ctx, calls } = explorerCtx({ id: "w", location: "local", rootAbsolutePath: "C:/Work", view: {} }, "windows", async () => {});
  await mod.activate(ctx);
  const rows = walk(mod.render(ctx)).find(n => n.type === "tree").rows;
  const file = rows.find(r => r.key === "a.ts");
  assert.equal(file.tooltip, "C:\\Work\\a.ts");
  assert.ok(file.contextMenu.some(item => item.text === "Reveal in File Explorer" && item.action === "revealInOs"));
  await mod.onEvent(ctx, { action: "revealInOs", rowKey: "src" });
  assert.deepEqual(calls.find(c => c[1] === "reveal"), ["files", "reveal", { workspaceId: "w", path: "src" }]);
});

test("explorer hides reveal for remote workspaces and hosts without the primitive", async () => {
  const mod = await load("../modules/ui/explorer/src/index.ts");
  for (const [selected, reveal] of [[{ id: "r", location: "ssh", rootAbsolutePath: "/srv/app", view: {} }, async () => {}], [{ id: "l", location: "local", rootAbsolutePath: "/p", view: {} }, null]]) {
    const { ctx } = explorerCtx(selected, "macos", reveal);
    await mod.activate(ctx);
    const rows = walk(mod.render(ctx)).find(n => n.type === "tree").rows;
    assert.ok(rows.every(r => !(r.contextMenu || []).some(i => i.action === "revealInOs")), selected.location);
  }
});

test("files.reveal resolves the workspace grant and refuses remote workspaces", async () => {
  const files = await load("../modules/services/files/src/index.ts");
  const revealed = [];
  const ctx = (location) => ({
    modules: { call: async () => ({ id: "w", location, machineId: location === "local" ? "local" : "m", rootAbsolutePath: "C:/Work" }) },
    host: { capabilities: { request: async () => ({ grant: "fs-grant" }) }, ui: { revealPath: async (g, p) => revealed.push([g, p]) } },
  });
  await files.methods.reveal(ctx("local"), { workspaceId: "w", path: "src/../a.ts" }, { caller: "explorer" });
  assert.deepEqual(revealed, [["fs-grant", "a.ts"]]);
  await assert.rejects(files.methods.reveal(ctx("ssh"), { workspaceId: "w", path: "a.ts" }, { caller: "explorer" }), /this computer/);
  await assert.rejects(files.methods.reveal(ctx("local"), { workspaceId: "w", path: "../x" }, { caller: "explorer" }), /escapes/);
});
