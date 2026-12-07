// files on native Windows workspaces: content search without grep, case-insensitive ignore checks,
// and captured diffs that ignore CRLF/LF differences.
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

async function load(entry) {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(`../modules/services/files/src/${entry}`, import.meta.url))],
    bundle: true, format: "esm", write: false,
    alias: { "@hato/sdk": fileURLToPath(new URL("../../sdk", import.meta.url)) },
  });
  return import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].text).toString("base64"));
}

const tree = {
  ".": [{ name: "src", kind: "dir" }, { name: "node_modules", kind: "dir" }, { name: "README.md", kind: "file", size: 20 }, { name: "logo.png", kind: "file", size: 10 }],
  "src": [{ name: "main.ts", kind: "file", size: 40 }],
};
const text = { "README.md": "# Needle\r\nnothing\r\n", "src/main.ts": "const x = 1;\r\n// find the NEEDLE here\r\n", "logo.png": null };

function windowsCtx({ rg = false } = {}) {
  const ran = [];
  return {
    ran,
    ctx: {
      host: {
        env: { info: () => ({ platform: "windows" }) },
        capabilities: { request: async ({ kind }) => ({ grant: kind }) },
        process: { run: async (_grant, spec) => {
          ran.push(spec.executable);
          if (spec.executable === "git") return { code: 128, stdout: "", stderr: "not a git repository" };
          if (spec.executable === "rg" && rg) return { code: 0, stdout: "./src/main.ts\x002:// find the NEEDLE here\r\n", stderr: "" };
          throw Object.assign(new Error(`${spec.executable} not found`), { code: "ENOENT" });
        } },
        fs: {
          list: async (_grant, path) => ({ path, entries: (tree[path] || []).map(e => ({ size: 0, symlink: false, ...e })) }),
          read: async (_grant, path) => text[path] === null ? { path, binary: true, size: 1, truncated: false }
            : { path, binary: false, size: text[path].length, truncated: false, text: text[path] },
        },
      },
    },
  };
}
const desc = { id: "w", machineId: "local", location: "local", rootAbsolutePath: "C:/work" };

test("content search on Windows uses ripgrep when Git cannot, and never starts grep", async () => {
  const { grepFiles } = await load("gitignore.ts");
  const { ctx, ran } = windowsCtx({ rg: true });
  const result = await grepFiles(ctx, desc, "needle", false);
  assert.equal(result.engine, "ripgrep");
  assert.deepEqual(result.files, [{ relativePath: "src/main.ts", matches: [{ line: 2, text: "// find the NEEDLE here" }] }]);
  assert.deepEqual(ran, ["git", "rg"]);
});

test("content search on Windows without Git or ripgrep walks the workspace files", async () => {
  const { grepFiles } = await load("gitignore.ts");
  const { ctx, ran } = windowsCtx();
  const result = await grepFiles(ctx, desc, "needle", false);
  assert.equal(result.engine, "files");
  assert.deepEqual(ran, ["git", "rg"]);
  assert.deepEqual(result.files.map(f => [f.relativePath, f.matches.map(m => m.line)]), [["README.md", [1]], ["src/main.ts", [2]]]);
  assert.equal(result.files[1].matches[0].text, "// find the NEEDLE here", "CRLF is not part of the matched text");
  assert.equal(result.matchCount, 2);
});

test("walk search stops at the match budget", async () => {
  const { walkGrep } = await load("gitignore.ts");
  const { ctx } = windowsCtx();
  const result = await walkGrep(ctx, desc, "needle", 1);
  assert.equal(result.matchCount, 1);
  assert.equal(result.truncated, true);
});

test("ignored paths compare case-insensitively on Windows only", async () => {
  const { ignoredSet, isIgnored, invalidateIgnored } = await load("gitignore.ts");
  const output = "Build/\0Debug.log\0";
  const ctxFor = platform => ({ host: {
    env: { info: () => ({ platform }) },
    capabilities: { request: async () => ({ grant: "p" }) },
    process: { run: async () => ({ code: 0, stdout: output, stderr: "" }) },
  } });
  const win = await ignoredSet(ctxFor("windows"), { ...desc, id: "fold" });
  assert.ok(isIgnored(win, "build/out.o"));
  assert.ok(isIgnored(win, "BUILD"));
  assert.ok(isIgnored(win, "debug.LOG"));
  assert.ok(!isIgnored(win, "src/build.ts"));
  const mac = await ignoredSet(ctxFor("macos"), { ...desc, id: "exact", rootAbsolutePath: "/work" });
  assert.ok(isIgnored(mac, "Build/out.o"));
  assert.ok(!isIgnored(mac, "build/out.o"));
  invalidateIgnored({ ...desc, id: "fold" }); invalidateIgnored({ ...desc, id: "exact", rootAbsolutePath: "/work" });
});

test("change capture ignores line-ending-only rewrites and diffs CRLF files without carriage returns", async () => {
  const { ChangeCapture } = await load("change-capture.ts");
  const disk = new Map([["a.txt", "one\r\ntwo\r\n"]]), settings = new Map(), state = new Map();
  const ctx = {
    moduleId: "files", ui: { invalidate() {} }, log: { warn() {} },
    state: { set: (key, value) => state.set(key, structuredClone(value)), get: key => state.get(key) },
    events: { on() {}, emit() {} },
    modules: { async call(_m, method, args) {
      if (method === "settings.get") return structuredClone(settings.get(args.key) ?? null);
      if (method === "settings.set") settings.set(args.key, structuredClone(args.value));
    } },
    host: {
      capabilities: { request: async () => ({ grant: "g" }) },
      process: { run: async () => ({ code: 0, stdout: [...disk.keys()].join("\0"), truncated: false }) },
      fs: {
        list: async () => ({ entries: [] }),
        stat: async (_g, path) => ({ kind: "file", size: disk.get(path).length, mtime: 1 }),
        read: async (_g, path) => ({ text: disk.get(path), binary: false, truncated: false }),
      },
    },
  };
  const capture = new ChangeCapture(ctx);
  await capture.activate();
  await capture.select({ id: "w", location: "local", machineId: "local", rootAbsolutePath: "C:/crlf" });
  try {
    disk.set("a.txt", "one\ntwo\n");
    const scan = () => capture.scan();
    await scan();
    assert.equal(state.get("files.changeCapture").records.length, 0, "LF conversion alone is not a change");
    disk.set("a.txt", "one\r\nTWO\r\n"); // size differs from the LF version
    await scan();
    const records = state.get("files.changeCapture").records;
    assert.equal(records.length, 1);
    const lines = records[0].diffs[0].lines.filter(l => l[0] === "+" || l[0] === "-");
    assert.deepEqual(lines, ["-two", "+TWO"]);
  } finally { await capture.stop(); }
});
