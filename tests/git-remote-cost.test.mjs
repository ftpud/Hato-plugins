// Each program start on a WSL/SSH machine can take a second: Git reads must need few of them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const load = async path => import("data:text/javascript;base64," + Buffer.from((await build({
  entryPoints: [fileURLToPath(new URL(path, import.meta.url))], bundle: true, format: "esm", write: false,
  alias: { "@hato/sdk": fileURLToPath(new URL("../../sdk", import.meta.url)) },
})).outputFiles[0].text).toString("base64"));
const { default: git } = await load("../modules/services/git/src/index.ts");
const { parseBranchStatus } = await load("../modules/services/git/src/status.ts");

function repo(t, commit = true) {
  const top = mkdtempSync(join(tmpdir(), "hato-git-cost-"));
  t.after(() => rmSync(top, { recursive: true, force: true }));
  const sh = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: top, encoding: "utf8" });
  sh("init", "-q", "-b", "main");
  const root = join(top, "sub dir"); mkdirSync(root);
  writeFileSync(join(root, "a b.txt"), "one\n"); writeFileSync(join(root, "old.txt"), "x\n".repeat(20));
  if (commit) { sh("add", "."); sh("commit", "-qm", "init"); }
  const calls = [], docs = new Map();
  // A remote location whose programs and files are really local.
  const d = { id: top, machineId: `ssh:${top}`, location: "ssh", rootAbsolutePath: root, ssh: { host: "h", transport: "wsl" } };
  const ctx = {
    log: { warn() {} }, events: { emit() {} }, state: { get() {} },
    modules: { call: async (_m, method) => method === "resolve" ? d : null },
    host: {
      env: { info: () => ({ platform: "linux" }) },
      capabilities: { request: async () => ({ grant: "g" }) },
      ssh: { connect: async () => ({ connection: "c", machineId: "m", status: "ready", connected: true }) },
      resources: { release: async () => {} },
      ui: { documentOpen: async (_w, text) => { const id = `d${docs.size}`; docs.set(id, text); return id; } },
      fs: {
        stat: async (_g, p) => { const s = statSync(join(root, p)); return { kind: s.isFile() ? "file" : "dir", size: s.size, mtime: Math.floor(s.mtimeMs / 1000) }; },
        read: async (_g, p) => ({ text: readFileSync(join(root, p), "utf8"), binary: false, truncated: false }),
      },
      process: { run: async (_g, spec) => {
        calls.push(spec.args.join(" "));
        const r = spawnSync("git", spec.args, { cwd: spec.cwd, encoding: "utf8" });
        return { code: r.status, signal: null, stdout: r.stdout, stderr: r.stderr, truncated: false };
      } },
    },
  };
  return { top, root, sh, ctx, calls, docs, a: { workspaceId: d.id } };
}

test("panels refreshing together share one status of at most three programs", async t => {
  const r = repo(t);
  r.sh("mv", "sub dir/old.txt", "sub dir/new name.txt");
  writeFileSync(join(r.root, "a b.txt"), "one\ntwo\n"); writeFileSync(join(r.root, "un tracked.txt"), "n\n");
  const [x, y] = await Promise.all([git.methods.status(r.ctx, r.a), git.methods.status(r.ctx, r.a), git.methods.status(r.ctx, r.a)]);
  assert.equal(x, y);
  assert.equal(r.calls.length, 3, r.calls.join("\n"));
  assert.equal(x.branch, "main"); assert.equal(x.upstream, null);
  assert.deepEqual(x.files.map(f => [f.path, f.kind, f.origPath, f.additions, f.staged]), [
    ["a b.txt", "modified", null, 1, false], ["new name.txt", "renamed", "old.txt", 0, true], ["un tracked.txt", "untracked", null, null, false]]);
  r.calls.length = 0;
  await git.methods.status(r.ctx, r.a);
  assert.equal(r.calls.length, 2, "the prefix is known now");
});

test("a file diff takes two programs, and untracked files are read without one each", async t => {
  const r = repo(t);
  writeFileSync(join(r.root, "a b.txt"), "one\ntwo\n");
  for (let i = 0; i < 20; i++) writeFileSync(join(r.root, `u${i}.txt`), `text ${i}\n`);
  const one = await git.methods.diff(r.ctx, { ...r.a, path: "a b.txt" });
  assert.equal(r.calls.length, 2, r.calls.join("\n"));
  assert.match(r.docs.get(one.document), /\+two/);
  r.calls.length = 0;
  const all = await git.methods.diffAll(r.ctx, r.a);
  assert.equal(r.calls.length, 3, r.calls.join("\n"));
  assert.equal(r.docs.get(all.document).match(/^diff --git/gm).length, 21);
  assert.match(r.docs.get(all.document), /\+text 19/);
  const u = await git.methods.diff(r.ctx, { ...r.a, path: "u3.txt" });
  assert.equal(u.kind, "untracked"); assert.match(r.docs.get(u.document), /\+text 3/);
});

test("committed text of a file takes one program", async t => {
  const r = repo(t);
  assert.deepEqual(await git.methods.headText(r.ctx, { ...r.a, path: "a b.txt" }), { workspaceId: r.top, path: "a b.txt", tracked: true, text: "one\n" });
  assert.equal(r.calls.length, 1);
  assert.equal((await git.methods.headText(r.ctx, { ...r.a, path: "none.txt" })).tracked, false);
});

test("repositories without a commit and folders outside one still work", async t => {
  const r = repo(t, false);
  r.sh("add", ".");
  const s = await git.methods.status(r.ctx, r.a);
  assert.equal(s.branch, "main"); assert.equal(s.files.find(f => f.path === "a b.txt").additions, 1);
  assert.match(r.docs.get((await git.methods.diff(r.ctx, { ...r.a, path: "a b.txt" })).document), /\+one/);
  rmSync(join(r.top, ".git"), { recursive: true });
  assert.equal((await git.methods.status(r.ctx, r.a)).repo, false);
  assert.equal((await git.methods.diffAll(r.ctx, r.a)).repo, false);
});

test("branch status reports distance, conflicts and a gone upstream", () => {
  const z = (...l) => l.join("\0") + "\0";
  const s = parseBranchStatus(z("# branch.oid abc", "# branch.head main", "# branch.upstream origin/main", "# branch.ab +2 -3",
    "u UU N... 1 2 3 4 a b c my file"));
  assert.deepEqual([s.branch, s.upstream, s.ahead, s.behind, s.changes[0].kind, s.changes[0].path], ["main", "origin/main", 2, 3, "conflicted", "my file"]);
  assert.equal(parseBranchStatus(z("# branch.oid abc", "# branch.head main", "# branch.upstream origin/x")).upstream, null);
});
