import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: [fileURLToPath(new URL("../modules/services/module-dev/src/index.ts", import.meta.url))],
  alias: { "@hato/sdk": fileURLToPath(new URL("../../sdk", import.meta.url)) },
  bundle: true, format: "esm", write: false,
});
const { default: mod } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);

// Packaged install: sources would live under the protected runtime directory.
const context = (sourceDir, error) => ({ host: {
  capabilities: { request: async () => ({ grant: "g" }) },
  modules: { describe: async () => ({ sourceDir, manifest: { kind: "ui" } }) },
  fs: { stat: async () => { throw error; } },
} });
const protectedError = Object.assign(new Error("path is inside kernel-protected application state"), { code: "EPERM" });

for (const sourceDir of ["", "modules\\ui\\viewer"]) {
  test(`protected runtime reports no editable source (sourceDir ${JSON.stringify(sourceDir)})`, async () => {
    await assert.rejects(mod.methods.readSource(context(sourceDir, protectedError), { id: "viewer" }), { code: "ESOURCEUNAVAILABLE" });
  });
}

test("other denials are not hidden", async () => {
  const denied = Object.assign(new Error("grant does not allow file access"), { code: "EPERM" });
  await assert.rejects(mod.methods.readSource(context("", denied), { id: "viewer" }), { code: "EPERM" });
});
