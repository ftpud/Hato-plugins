// Language servers show the install hint for the workspace machine's OS.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const result = await build({ entryPoints: [fileURLToPath(new URL("../../sdk/languages.ts", import.meta.url))], bundle: true, format: "esm", write: false });
const { installHintFor } = await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].text).toString("base64"));

test("an OS-specific hint wins; the general hint covers other machines", () => {
  const server = { installHint: "general", installHints: { windows: "win" } };
  assert.equal(installHintFor(server, "windows"), "win");
  assert.equal(installHintFor(server, "linux"), "general");
  assert.equal(installHintFor(server, "posix"), "general");
  assert.equal(installHintFor({ installHint: "only" }, "windows"), "only");
  assert.equal(installHintFor({ installHint: "g", installHints: { windows: 5 } }, "windows"), "g");
});

test("bundled language servers declare a hint for each desktop OS", () => {
  for (const id of ["language-typescript", "language-java"]) {
    const manifest = JSON.parse(fs.readFileSync(new URL(`../modules/services/${id}/manifest.json`, import.meta.url), "utf8"));
    const servers = (manifest.contributes?.languages || []).map(l => l.server).filter(Boolean);
    assert.ok(servers.length, id);
    for (const server of servers) for (const os of ["windows", "macos", "linux"]) {
      assert.equal(typeof server.installHints?.[os], "string", `${id} ${server.id} ${os}`);
    }
  }
});
