// git: working-tree status, branches and per-file patches for a workspace, run on the
// workspace's own machine with argv (never shell strings). Patches are handed to the UI as
// native document handles rendered by the `diff` node.
import { fileWatch } from "@hato/sdk/file-watch";
import type { AppModule, ModuleContext, RunResult } from "@hato/sdk/types";
import { targetFor, withWorkspace, workspaceGrant, type WorkspaceDescriptor } from "@hato/sdk/runtime";
import { parseBranchStatus, parseNumstat, parseStatus } from "./status";
import { unifiedPatch } from "@hato/sdk/text-diff";
import { listBranches, checkoutBranch, createBranch, renameBranch, deleteBranch, publishBranch, setBranchUpstream } from "./branches";

import { gitOperations } from "./operations";
import { fileHistory } from "./file-history";
import { blame } from "./blame";
import { gitPlatformArgs, gitStartError, taskDiffTab } from "@hato/sdk/git";
import { workspaceOs } from "@hato/sdk/platform";

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_PATCH_BYTES = 4 * 1024 * 1024;
const docCache = new Map<string, { text: string; document: string }>();

async function desc(ctx: ModuleContext, workspaceId: string): Promise<WorkspaceDescriptor> {
  return ctx.modules.call("workspace", "resolve", { workspaceId });
}

async function git(ctx: ModuleContext, d: WorkspaceDescriptor, args: string[], limitBytes = MAX_PATCH_BYTES, stdin?: string): Promise<RunResult> {
  return withWorkspace(ctx, d, async () => {
    const g = await workspaceGrant(ctx, d, "process");
    const os = workspaceOs(ctx, d);
    return ctx.host.process.run(g.grant, {
      target: await targetFor(ctx, d), executable: "git",
      args: [...(args[0] === "stash" ? [] : ["--literal-pathspecs"]), "--no-optional-locks", ...gitPlatformArgs(os), "-c", "core.quotepath=false", "-c", "color.ui=false", ...args],
      cwd: d.rootAbsolutePath, loginShell: d.location !== "local",
    }, { timeoutMs: 30000, limitBytes, ...(stdin !== undefined ? { stdin } : {}) }).catch(e => { throw gitStartError(e, os); });
  });
}

function fail(r: RunResult, what: string): never {
  throw new Error(`${what} failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 600)}`);
}

// Starting a program on a remote machine can take a second (each one is a `wsl.exe` launch for WSL),
// so reads below start independent commands together and avoid lookups they can do without.

/** Workspace path inside its repository ("" at the top); null outside one. */
const prefixes = new Map<string, string>();
async function repoPrefix(ctx: ModuleContext, d: WorkspaceDescriptor): Promise<string | null> {
  const key = `${d.id}|${d.machineId}|${d.rootAbsolutePath}`;
  const known = prefixes.get(key);
  if (known !== undefined) return known;
  const r = await git(ctx, d, ["rev-parse", "--show-prefix"]);
  if (r.code !== 0) return null;
  const prefix = r.stdout.trim();
  prefixes.set(key, prefix);
  return prefix;
}

/** A failed command may mean the repository moved or was removed: look its prefix up again. */
async function stillRepo(ctx: ModuleContext, d: WorkspaceDescriptor) {
  prefixes.delete(`${d.id}|${d.machineId}|${d.rootAbsolutePath}`);
  return await repoPrefix(ctx, d) !== null;
}

/** `git diff` against HEAD, or against the empty tree before the first commit. */
async function diffHead(ctx: ModuleContext, d: WorkspaceDescriptor, options: string[], paths: string[]): Promise<RunResult> {
  const r = await git(ctx, d, ["diff", ...options, "HEAD", "--", ...paths]);
  if (r.code === 0) return r;
  const head = await git(ctx, d, ["rev-parse", "--verify", "-q", "HEAD"]);
  return head.code === 0 ? r : git(ctx, d, ["diff", ...options, EMPTY_TREE, "--", ...paths]);
}

const statusArgs = (path: string) => ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", path];

/** `work` on each item, at most 8 at a time; results in order. */
async function each<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await work(items[i]); }
  }));
  return out;
}

function cleanRel(p: any): string {
  const s = String(p || "");
  if (!s || s.startsWith("/") || s.split("/").includes("..")) throw new Error("path must be workspace-relative");
  return s;
}

// Latest-update tracking: the last-seen content of each changed file per workspace, so a refresh
// can show only what the most recent edit changed instead of everything since HEAD.
const MAX_SNAPSHOT_BYTES = 1024 * 1024;
interface Seen { size: number; mtime: number | null; text: string | null; binary: boolean }
interface Latest { document: string | null; files: string[]; at: string | null; baseline: boolean; empty: boolean }
const snapshots = new Map<string, Map<string, Seen>>();
const latest = new Map<string, Latest>();
const latestQueue = new Map<string, Promise<any>>();

const GONE: Seen = { size: -1, mtime: null, text: null, binary: false };
async function statSeen(ctx: ModuleContext, grant: string, path: string): Promise<Seen> {
  try {
    const st = await ctx.host.fs.stat(grant, path);
    return st.kind === "file" ? { size: st.size, mtime: st.mtime, text: null, binary: st.size > MAX_SNAPSHOT_BYTES } : GONE;
  } catch { return GONE; }
}
async function readSeen(ctx: ModuleContext, grant: string, path: string, st: Seen): Promise<Seen> {
  if (st.size < 0 || st.binary) return st;
  try {
    const r = await ctx.host.fs.read(grant, path, MAX_SNAPSHOT_BYTES);
    return { ...st, text: r.binary || r.truncated ? null : r.text ?? "", binary: r.binary || r.truncated };
  } catch { return GONE; }
}
const missing = (s: Seen) => s.size < 0;

async function headText(ctx: ModuleContext, d: WorkspaceDescriptor, path: string): Promise<string | null> {
  const r = await git(ctx, d, ["cat-file", "blob", `HEAD:./${path}`], MAX_SNAPSHOT_BYTES);
  return r.code === 0 && !r.truncated ? r.stdout : null;
}

/** Patch adding an untracked file. Read through the file system (no program start); Git handles
 *  what that cannot show (large or binary files). */
async function untrackedPatch(ctx: ModuleContext, d: WorkspaceDescriptor, path: string, limit = MAX_PATCH_BYTES): Promise<RunResult> {
  if (d.location !== "local") try {
    const grant = (await workspaceGrant(ctx, d, "fs")).grant;
    const st = await statSeen(ctx, grant, path);
    const seen = await readSeen(ctx, grant, path, st);
    if (seen.text) return { code: 1, signal: null, stdout: unifiedPatch(path, null, seen.text), stderr: "", truncated: false };
  } catch { /* let Git report it */ }
  return git(ctx, d, ["diff", "--no-index", "--no-ext-diff", "--", "/dev/null", path], limit);
}

function filePatch(path: string, before: Seen | null, after: Seen): string {
  const b = before && !missing(before) ? before : null, a = missing(after) ? null : after;
  if (b?.binary || a?.binary) {
    if (b && a && b.size === a.size && b.mtime === a.mtime) return "";
    return `diff --git a/${path} b/${path}\nBinary files ${b ? "a/" + path : "/dev/null"} and ${a ? "b/" + path : "/dev/null"} differ\n`;
  }
  return unifiedPatch(path, b ? b.text : null, a ? a.text : null);
}

function setLatest(ctx: ModuleContext, workspaceId: string, next: Latest) {
  const prev = latest.get(workspaceId)?.document;
  latest.set(workspaceId, next);
  // Release the replaced document after the panel has had a moment to render the new one.
  if (prev && prev !== next.document) setTimeout(() => { void ctx.host.resources.release(prev).catch(() => {}); }, 5000);
}

async function computeLatest(ctx: ModuleContext, workspaceId: string): Promise<any> {
  const d = await desc(ctx, workspaceId);
  const [prefix, st] = await Promise.all([repoPrefix(ctx, d), git(ctx, d, statusArgs("."))]);
  if (prefix === null || (st.code !== 0 && !await stillRepo(ctx, d))) return { workspaceId: d.id, repo: false, document: null, files: [], at: null, baseline: false, empty: true };
  if (st.code !== 0) fail(st, "git status");
  const changes = parseStatus(st.stdout).filter(c => c.path.startsWith(prefix)).map(c => ({ ...c, path: c.path.slice(prefix.length) }));
  const kinds = new Map(changes.map(c => [c.path, c.kind]));
  const grant = (await workspaceGrant(ctx, d, "fs")).grant;
  let snap = snapshots.get(d.id);
  const candidates = new Set([...kinds.keys(), ...(snap?.keys() || [])]);
  // Stat everything; read only files that may have changed. mtime has one-second resolution, so
  // a same-size file whose mtime is near the newest one is re-read (compared on the file
  // system's own clock, which also holds for SSH workspaces).
  const stats = new Map<string, Seen>();
  const paths = [...candidates];
  (await each(paths, path => statSeen(ctx, grant, path))).forEach((seen, i) => stats.set(paths[i], seen));
  const newestMtime = Math.max(0, ...[...stats.values()].map(x => x.mtime ?? 0));
  const current = new Map<string, Seen>();
  await each([...stats], async ([path, st]) => {
    const before = snap?.get(path);
    const unchanged = before && before.size === st.size && before.mtime === st.mtime && st.mtime !== null && st.mtime < newestMtime - 2;
    current.set(path, unchanged ? before : await readSeen(ctx, grant, path, st));
  });

  // First look at this workspace: no previous version to compare with, so show the most
  // recently modified changed file against HEAD.
  if (!snap) {
    snapshots.set(d.id, new Map([...current].filter(([p]) => kinds.has(p))));
    const newest = [...current].filter(([p]) => kinds.has(p)).sort((x, y) => (y[1].mtime ?? 0) - (x[1].mtime ?? 0))[0];
    let text = "";
    if (newest) {
      const [path, after] = newest;
      const base = kinds.get(path) === "untracked" || kinds.get(path) === "added" ? null : await headText(ctx, d, path);
      text = filePatch(path, base === null ? null : { size: base.length, mtime: null, text: base, binary: false }, after);
    }
    const result: Latest = { document: text ? await ctx.host.ui.documentOpen(d.id, text, "diff", { path: "latest.diff" }) : null,
      files: newest ? [newest[0]] : [], at: newest?.[1].mtime ? new Date(newest[1].mtime * 1000).toISOString() : null, baseline: true, empty: !text };
    setLatest(ctx, d.id, result);
    return { workspaceId: d.id, repo: true, ...result };
  }

  const patches: string[] = [], files: string[] = [];
  for (const [path, after] of current) {
    const before = snap.get(path);
    if (before === after) continue;
    let prev: Seen | null = before ?? null;
    if (!before) {
      // Newly changed since the last look: its previous version is the committed one.
      const base = kinds.get(path) === "untracked" ? null : await headText(ctx, d, path);
      prev = base === null ? null : { size: base.length, mtime: null, text: base, binary: false };
    }
    const patch = filePatch(path, prev, after);
    if (patch) { patches.push(patch); files.push(path); }
  }
  snap = new Map([...current].filter(([p]) => kinds.has(p)));
  snapshots.set(d.id, snap);
  if (patches.length) {
    const text = patches.join("");
    setLatest(ctx, d.id, { document: await ctx.host.ui.documentOpen(d.id, text, "diff", { path: "latest.diff" }), files, at: new Date().toISOString(), baseline: false, empty: false });
  }
  const result = latest.get(d.id)!;
  return { workspaceId: d.id, repo: true, ...result };
}

const statusQueue = new Map<string, Promise<any>>();
async function readStatus(ctx: ModuleContext, workspaceId: string) {
  const d = await desc(ctx, workspaceId);
  // Porcelain and numstat paths are repo-root relative; the workspace may be a subdirectory.
  const [prefix, st, ns] = await Promise.all([
    repoPrefix(ctx, d),
    git(ctx, d, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--", "."]),
    git(ctx, d, ["diff", "--numstat", "-z", "-M", "HEAD", "--", "."]),
  ]);
  if (prefix === null || (st.code !== 0 && !await stillRepo(ctx, d))) return { workspaceId: d.id, repo: false, branch: null, files: [] };
  if (st.code !== 0) fail(st, "git status");
  const rel = (p: string | null) => p == null ? null : p.startsWith(prefix) ? p.slice(prefix.length) : null;
  const { initial, changes, ...branch } = parseBranchStatus(st.stdout);
  const files = changes.flatMap((f) => {
    const path = rel(f.path);
    return path ? [{ ...f, path, origPath: rel(f.origPath) }] : [];
  });
  // Before the first commit there is no HEAD to compare with.
  const numstat = initial ? await git(ctx, d, ["diff", "--numstat", "-z", "-M", EMPTY_TREE, "--", "."]) : ns;
  if (numstat.code === 0) {
    const counts = parseNumstat(numstat.stdout);
    for (const f of files) Object.assign(f, counts.get(prefix + f.path) || {});
  }
  return { workspaceId: d.id, repo: true, ...branch, truncated: st.truncated, files };
}

let watchers: ReturnType<typeof fileWatch>[] = [];
let selection = 0, selectedId: string | null = null;
let changeTimer: ReturnType<typeof setTimeout> | null = null;
function changed(ctx: ModuleContext, workspaceId: string) {
  if (changeTimer) clearTimeout(changeTimer);
  changeTimer = setTimeout(() => ctx.events.emit("git.changed", { workspaceId }), 200);
}
async function watchSelected(ctx: ModuleContext) {
  const id = (ctx.state.get("workspace.selected") as any)?.id || null;
  if (id === selectedId) return;
  selectedId = id;
  const mine = ++selection;
  const previous = watchers; watchers = [];
  await Promise.all(previous.map(w => w.stop()));
  if (!id || mine !== selection) return;
  try {
    const d = await desc(ctx, id);
    // A linked checkout stores its index/HEAD outside the workspace. Watch both its private
    // metadata and shared refs, using independently scoped grants for those directories.
    const roots = await git(ctx, d, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]);
    if (mine !== selection || roots.code !== 0) return;
    for (const root of new Set(roots.stdout.trim().split("\n").filter(Boolean))) {
      const watcher = fileWatch(ctx, workspaceId => changed(ctx, workspaceId));
      watchers.push(watcher);
      // Object storage churns on every fetch/gc; HEAD, index and refs carry the changes that matter.
      await watcher.select(d, root, { exclude: ["objects/", "lfs/"] });
      if (mine !== selection) { await watcher.stop(); return; }
    }
  } catch (e) { ctx.log.warn(`Git watcher: ${String(e)}`); }
}
const mod: AppModule = {
  id: "git",
  moduleApiVersion: 1,
  async activate(ctx) {
    ctx.events.on("files.changed", (event: any) => {
      if (event.workspaceId === selectedId) changed(ctx, event.workspaceId);
    });
    ctx.state.watch("workspace.selected", () => { void watchSelected(ctx); });
    await watchSelected(ctx);
  },
  async deactivate() {
    selection++;
    if (changeTimer) clearTimeout(changeTimer);
    await Promise.all(watchers.map(w => w.stop())); watchers = [];
  },
  methods: {
    ...gitOperations({ desc, git, fail, cleanRel }),
    ...fileHistory({ desc, git, fail, cleanRel }),
    ...blame({ desc, git, fail, cleanRel }),
    /** Local/remote branches and HEAD, without fetching or changing the repository. */
    async branches(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      return { workspaceId: d.id, ...await listBranches(args => git(ctx, d, args)) };
    },
    /** Git itself refuses overwriting local changes or taking another worktree's branch. */
    async checkout(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      await checkoutBranch(args => git(ctx, d, args), a.ref);
      snapshots.delete(d.id);
      ctx.events.emit("git.changed", { workspaceId: d.id, worktreeChanged: true });
      return { workspaceId: d.id, ...await listBranches(args => git(ctx, d, args)) };
    },
    async createBranch(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      await createBranch(args => git(ctx, d, args), a.name, a.from);
      snapshots.delete(d.id);
      ctx.events.emit("git.changed", { workspaceId: d.id, worktreeChanged: true });
      return { workspaceId: d.id, ...await listBranches(args => git(ctx, d, args)) };
    },
    async renameBranch(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      await renameBranch(args => git(ctx, d, args), a.ref, a.name);
      ctx.events.emit("git.changed", { workspaceId: d.id });
      return { workspaceId: d.id, ...await listBranches(args => git(ctx, d, args)) };
    },
    async deleteBranch(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      await deleteBranch(args => git(ctx, d, args), a.ref);
      ctx.events.emit("git.changed", { workspaceId: d.id });
      return { workspaceId: d.id, ...await listBranches(args => git(ctx, d, args)) };
    },
    async publishBranch(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      await publishBranch(args => git(ctx, d, args), a.ref, a.remote);
      ctx.events.emit("git.changed", { workspaceId: d.id });
      return { workspaceId: d.id, ...await listBranches(args => git(ctx, d, args)) };
    },
    async setUpstream(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      await setBranchUpstream(args => git(ctx, d, args), a.ref, a.upstream);
      ctx.events.emit("git.changed", { workspaceId: d.id });
      return { workspaceId: d.id, ...await listBranches(args => git(ctx, d, args)) };
    },
    /** Changed files in the working tree (staged, unstaged and untracked) with line counts. */
    status(ctx, a) {
      // One change refreshes several panels at once: callers share a run that has not started yet
      // (never one already reading the working tree, which may predate their change).
      const id = String(a.workspaceId);
      const waiting = statusQueue.get(id);
      if (waiting) return waiting;
      const run = new Promise<void>(resolve => setTimeout(resolve, 50)).then(() => { statusQueue.delete(id); return readStatus(ctx, id); });
      statusQueue.set(id, run);
      return run;
    },

    /** A file's committed (HEAD) text for editor change markers. `tracked: false` for files not in
     *  HEAD (new/untracked) or outside a repository; `text: null` when binary or too large. */
    async headText(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      const path = cleanRel(a.path);
      const r = await git(ctx, d, ["cat-file", "blob", `HEAD:./${path}`], MAX_SNAPSHOT_BYTES);
      if (r.code !== 0) return { workspaceId: d.id, path, tracked: false, text: null };
      return { workspaceId: d.id, path, tracked: true, text: r.truncated || r.stdout.includes("\u0000") ? null : r.stdout };
    },

    /** Open a task file or its fixed-baseline patch in the workspace's main viewer. */
    async previewTaskFile(ctx, a) {
      if (typeof a.workspaceId !== "string" || !a.workspaceId.startsWith("task:")) throw new Error("Select a task workspace");
      const path = cleanRel(a.path);
      return ctx.modules.call("workspace", "view.patch", {
        workspaceId: a.workspaceId, patch: { previewPath: a.edit === true ? path : taskDiffTab(path) },
      });
    },

    /** Patch for one file against HEAD or the selected comparison baseline. */
    async diff(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      const path = cleanRel(a.path);
      let comparison = a.base;
      if (a.taskBaseline === true) {
        if (!d.id.startsWith("task:")) throw new Error("Select a task workspace");
        comparison = await ctx.modules.call("persistence", "settings.get", { key: `git.taskBase.${d.id}` });
        if (!comparison) throw new Error("This task has no fixed baseline");
      }
      if (comparison && !/^[0-9a-f]{40,64}$/.test(comparison)) throw new Error("Invalid comparison commit");
      const options = ["--no-ext-diff", "-M"];
      const patch = (paths: string[]) => comparison ? git(ctx, d, ["diff", ...options, `${comparison}^{commit}`, "--", ...paths]) : diffHead(ctx, d, options, paths);
      // Nearly every file needs just these two; untracked files and renames need one more.
      const [st, direct] = await Promise.all([git(ctx, d, statusArgs(path)), patch([path])]);
      if (st.code !== 0) fail(st, "git status");
      const change = parseStatus(st.stdout)[0];
      let r = direct;
      if (change?.kind === "untracked") {
        r = await untrackedPatch(ctx, d, path);
        if (r.code !== 0 && r.code !== 1) fail(r, "git diff --no-index");
      } else {
        const prefix = change?.origPath ? await repoPrefix(ctx, d) : null;
        if (prefix !== null && change!.origPath!.startsWith(prefix)) r = await patch([change!.origPath!.slice(prefix.length), path]);
        if (r.code !== 0) fail(r, "git diff");
      }
      const text = r.stdout;
      const key = `${d.id}|${a.taskBaseline === true ? taskDiffTab(path) : path}`;
      const cached = docCache.get(key);
      const document = cached && cached.text === text ? cached.document : await ctx.host.ui.documentOpen(d.id, text, "diff", { path });
      docCache.set(key, { text, document });
      const kind = a.taskBaseline === true && /^deleted file mode /m.test(text) ? "deleted" : change?.kind || null;
      return { workspaceId: d.id, path, kind, document, empty: !text.trim(), truncated: r.truncated };
    },

    /** Only what changed since the previous call (the most recent update), as one patch. */
    latestChange(ctx, a) {
      const id = String(a.workspaceId);
      const next = (latestQueue.get(id) || Promise.resolve()).catch(() => {}).then(() => computeLatest(ctx, id));
      latestQueue.set(id, next);
      void next.finally(() => { if (latestQueue.get(id) === next) latestQueue.delete(id); }).catch(() => {});
      return next;
    },

    /** One patch of every working-tree change against HEAD (tracked, staged and untracked). */
    async diffAll(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      const [prefix, tracked, st] = await Promise.all([repoPrefix(ctx, d), diffHead(ctx, d, ["--no-ext-diff", "-M"], ["."]), git(ctx, d, statusArgs("."))]);
      if (prefix === null || (st.code !== 0 && !await stillRepo(ctx, d))) return { workspaceId: d.id, repo: false, document: null, files: 0, empty: true, truncated: false };
      if (tracked.code !== 0) fail(tracked, "git diff");
      if (st.code !== 0) fail(st, "git status");
      let text = tracked.stdout, truncated = tracked.truncated;
      const changes = parseStatus(st.stdout);
      const maxUntracked = Math.min(Math.max(Number(a.maxUntracked) || 100, 0), 500);
      const untracked = changes.filter(c => c.kind === "untracked" && c.path.startsWith(prefix)).map(c => c.path.slice(prefix.length));
      let size = text.length;
      const patches = await each(untracked.slice(0, maxUntracked), async path => {
        if (size >= MAX_PATCH_BYTES) { truncated = true; return ""; }
        const r = await untrackedPatch(ctx, d, path, MAX_PATCH_BYTES - size);
        if (r.code !== 0 && r.code !== 1) return "";
        size += r.stdout.length;
        truncated ||= r.truncated;
        return r.stdout;
      });
      for (const patch of patches) {
        if (!patch) continue;
        if (text.length + patch.length > MAX_PATCH_BYTES) { truncated = true; break; }
        text += (text && !text.endsWith("\n") ? "\n" : "") + patch;
      }
      if (untracked.length > maxUntracked) truncated = true;
      const key = `${d.id}|*all*`;
      const cached = docCache.get(key);
      const document = cached && cached.text === text ? cached.document : await ctx.host.ui.documentOpen(d.id, text, "diff", { path: "changes.diff" });
      docCache.set(key, { text, document });
      return { workspaceId: d.id, repo: true, document, files: changes.length, empty: !text.trim(), truncated };
    },
  },
};
export default mod;
