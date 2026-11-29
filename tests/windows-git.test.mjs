// git / git-tasks on native Windows workspaces: long paths, an install hint when Git is missing, and
// worktree paths compared case-insensitively.
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const load = async path => import("data:text/javascript;base64," + Buffer.from((await build({
  entryPoints: [fileURLToPath(new URL(path, import.meta.url))], bundle: true, format: "esm", write: false,
  alias: { "@hato/sdk": fileURLToPath(new URL("../../sdk", import.meta.url)) },
})).outputFiles[0].text).toString("base64"));

const { default: git } = await load("../modules/services/git/src/index.ts");
const { default: tasks } = await load("../modules/services/git-tasks/src/index.ts");
const sdkGit = await load("../../sdk/git.ts");

function context(platform, run, extra = {}) {
  return {
    log: { warn() {} }, events: { emit() {} },
    modules: { call: async (_m, method, a) => extra[method]?.(a) },
    host: {
      env: { info: () => ({ platform, sharedDir: "C:\\Users\\me\\AppData\\Roaming\\Hato\\shared" }) },
      capabilities: { request: async () => ({ grant: "g", root: "C:/Work/Repo" }) },
      process: { run },
    },
  };
}
const windowsDesc = { id: "w", machineId: "local", location: "local", rootAbsolutePath: "C:/Work/Repo" };

test("Git on Windows enables long paths; other machines get no extra arguments", async () => {
  assert.deepEqual(sdkGit.gitPlatformArgs("windows"), ["-c", "core.longpaths=true"]);
  assert.deepEqual(sdkGit.gitPlatformArgs("linux"), []);
  const seen = [];
  const ctx = context("windows", async (_g, spec) => { seen.push(spec.args); return { code: 0, stdout: "main\n", stderr: "" }; },
    { resolve: () => windowsDesc });
  await git.methods.branches(ctx, { workspaceId: "w" }, { caller: "test" }).catch(() => {});
  assert.ok(seen.length);
  for (const args of seen) assert.ok(args.join(" ").includes("-c core.longpaths=true"), args.join(" "));
});

test("a missing Git turns into an install hint for the workspace machine", async () => {
  const missing = async () => { throw Object.assign(new Error("program not found"), { code: "ENOENT" }); };
  const ctx = context("windows", missing, { resolve: () => windowsDesc });
  await assert.rejects(git.methods.status(ctx, { workspaceId: "w" }, { caller: "test" }), e => e.gitMissing && /Git for Windows/.test(e.message));
  assert.match(sdkGit.gitInstallHint("macos"), /xcode-select/);
  assert.match(sdkGit.gitInstallHint("linux"), /package manager/);
  const other = new Error("boom");
  assert.equal(sdkGit.gitStartError(other, "windows"), other);
});

test("Windows task creation accepts Git's top-level path in another case and with backslashes", async () => {
  const calls = [];
  const run = async (_g, spec) => {
    const args = spec.args.filter((a, i, all) => a !== "-c" && all[i - 1] !== "-c");
    calls.push(args.join(" "));
    const has = word => args.includes(word);
    if (has("--show-toplevel")) return { code: 0, stdout: "c:\\work\\repo\n", stderr: "" };
    if (has("--verify") && has("HEAD")) return { code: 0, stdout: "abc\n", stderr: "" };
    if (has("check-ref-format") || (has("worktree") && has("add"))) return { code: 0, stdout: "", stderr: "" };
    if (has("show-ref")) return { code: 1, stdout: "", stderr: "" };
    if (has("for-each-ref") || has("status")) return { code: 0, stdout: "", stderr: "" };
    if (has("list")) return { code: 0, stdout: "worktree C:/Work/Repo\nHEAD abc\nbranch refs/heads/main\n\nworktree c:/users/me/appdata/roaming/hato/shared/worktrees/p/t\nHEAD abc\nbranch refs/heads/feature\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const inserted = [];
  const ctx = context("windows", run, {
    get: () => ({ id: "p", name: "Repo", desc: windowsDesc }),
    "tasks.insert": a => inserted.push(a.task),
  });
  const created = await tasks.methods.create(ctx, { projectId: "p", name: "Feature", branch: "feature", select: false }, { caller: "test" });
  assert.equal(created.branch, "feature");
  const add = calls.find(c => c.includes("worktree add"));
  assert.ok(add.includes("C:/Users/me/AppData/Roaming/Hato/shared/worktrees/p/"), add);
  assert.equal(inserted.length, 1);
});
