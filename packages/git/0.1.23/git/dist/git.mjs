// ../sdk/sha256.ts
var K = new Uint32Array([
  1116352408,
  1899447441,
  3049323471,
  3921009573,
  961987163,
  1508970993,
  2453635748,
  2870763221,
  3624381080,
  310598401,
  607225278,
  1426881987,
  1925078388,
  2162078206,
  2614888103,
  3248222580,
  3835390401,
  4022224774,
  264347078,
  604807628,
  770255983,
  1249150122,
  1555081692,
  1996064986,
  2554220882,
  2821834349,
  2952996808,
  3210313671,
  3336571891,
  3584528711,
  113926993,
  338241895,
  666307205,
  773529912,
  1294757372,
  1396182291,
  1695183700,
  1986661051,
  2177026350,
  2456956037,
  2730485921,
  2820302411,
  3259730800,
  3345764771,
  3516065817,
  3600352804,
  4094571909,
  275423344,
  430227734,
  506948616,
  659060556,
  883997877,
  958139571,
  1322822218,
  1537002063,
  1747873779,
  1955562222,
  2024104815,
  2227730452,
  2361852424,
  2428436474,
  2756734187,
  3204031479,
  3329325298
]);

// ../sdk/runtime.ts
var grantCache = /* @__PURE__ */ new Map();
var sshCache = /* @__PURE__ */ new Map();
function sshProfileSpec(ssh) {
  return { profileId: ssh.profileId, host: ssh.host, port: ssh.port, user: ssh.user, identityFile: ssh.identityFile ?? null, transport: ssh.transport ?? "ssh", ...ssh.auth ? { auth: ssh.auth } : {} };
}
function sshConnect(ctx, desc2) {
  if (desc2.location !== "ssh" || !desc2.ssh) throw new Error("not an SSH workspace");
  const key = desc2.machineId;
  let p = sshCache.get(key);
  if (!p) {
    p = ctx.host.ssh.connect(sshProfileSpec(desc2.ssh));
    sshCache.set(key, p);
    p.catch(() => sshCache.delete(key));
  }
  return p;
}
function forgetSsh(machineId) {
  sshCache.delete(machineId);
  for (const k of Array.from(grantCache.keys())) if (k.includes("|" + machineId + "|")) grantCache.delete(k);
}
async function daemonTargetFor(ctx, desc2) {
  switch (desc2.location) {
    case "local":
      return { kind: "local" };
    case "ssh":
      return { kind: "ssh", connection: (await sshConnect(ctx, desc2)).connection };
    case "cloud": {
      if (!desc2.cloudHostId) throw new Error("Cloud workspace is missing its host.");
      const target = await ctx.modules.call("cloud", "target", {
        hostId: desc2.cloudHostId,
        machineId: desc2.machineId
      }, { timeoutMs: 62e4 });
      if (target?.kind !== "cloud" || !target.connection) throw new Error("Invalid Cloud daemon route.");
      return target;
    }
    default:
      throw new Error("Unsupported workspace location.");
  }
}
async function targetFor(ctx, desc2) {
  if (desc2.location === "local") return { kind: "local" };
  if (desc2.location === "cloud") return daemonTargetFor(ctx, desc2);
  const c = await sshConnect(ctx, desc2);
  return { kind: "ssh", connection: c.connection, machineId: c.machineId };
}
async function workspaceGrant(ctx, desc2, kind, root) {
  const r = root || desc2.rootAbsolutePath;
  const cloud = desc2.location === "cloud" ? await targetFor(ctx, desc2) : null;
  const key = kind + "|" + desc2.machineId + "|" + r + "|" + (cloud?.kind === "cloud" ? cloud.connection : "");
  let p = grantCache.get(key);
  if (!p) {
    p = (async () => {
      const target = cloud ?? await targetFor(ctx, desc2);
      return ctx.host.capabilities.request({ kind, root: r, target });
    })();
    grantCache.set(key, p);
    p.catch(() => grantCache.delete(key));
  }
  try {
    return await p;
  } catch (e) {
    if (e && (e.code === "ENOTCONN" || e.code === "EBADF")) forgetSsh(desc2.machineId);
    throw e;
  }
}
async function withWorkspace(ctx, desc2, fn) {
  try {
    return await fn();
  } catch (e) {
    if (desc2.location === "ssh" && e && (e.code === "ENOTCONN" || e.code === "ESTALE" || e.code === "EBADF")) {
      forgetSsh(desc2.machineId);
      return await fn();
    }
    throw e;
  }
}
function errMsg(e) {
  return e && (e.message || String(e)) || "unknown error";
}

// ../sdk/file-watch.ts
function fileWatch(ctx, changed2, options = {}) {
  let generation = 0, stopped = false;
  let close = null;
  let retry = null;
  let delay = 1e3;
  async function select(ws, root, selection2 = {}) {
    const mine = ++generation;
    if (retry) clearTimeout(retry);
    retry = null;
    const previous = close;
    close = null;
    await previous?.();
    if (!ws || stopped || mine !== generation) return;
    let handle = null, subscription = null;
    const dispose = async () => {
      await subscription?.close().catch(() => {
      });
      if (handle) await ctx.host.resources.release(handle).catch(() => {
      });
    };
    const failed = (error) => {
      if (mine !== generation || stopped) return;
      ctx.log.warn(`File watcher: ${errMsg(error)}`);
      retry = setTimeout(() => {
        void select(ws, root, selection2);
      }, delay);
      delay = Math.min(delay * 2, 3e4);
    };
    try {
      const grant = await workspaceGrant(ctx, ws, "fs", root);
      if (mine !== generation || stopped) return;
      ({ handle } = await ctx.host.fs.watch(grant.grant, ".", selection2.exclude?.length ? { exclude: selection2.exclude } : void 0));
      if (mine !== generation || stopped) {
        await dispose();
        return;
      }
      close = dispose;
      subscription = await ctx.host.streams.listen(handle, { channel: "stdout" }, (chunk) => {
        if (mine !== generation || stopped) return;
        delay = 1e3;
        const lines = String(chunk ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
        for (const l of lines) if (l.startsWith("warning ")) options.warning?.(ws.id, l.slice(8));
        if (!lines.length || lines.some((l) => !l.startsWith("warning "))) changed2(ws.id);
      }, (error) => failed(error || new Error("notification stream closed")));
      if (mine !== generation || stopped) await dispose();
    } catch (error) {
      await dispose();
      failed(error);
    }
  }
  return {
    select,
    async stop() {
      stopped = true;
      generation++;
      if (retry) clearTimeout(retry);
      retry = null;
      const previous = close;
      close = null;
      await previous?.();
    }
  };
}

// modules/services/git/src/status.ts
var CONFLICT = /* @__PURE__ */ new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
function kindOf(x, y) {
  const xy = x + y;
  if (xy === "??") return "untracked";
  if (CONFLICT.has(xy)) return "conflicted";
  for (const c of [x, y]) {
    if (c === "R") return "renamed";
    if (c === "C") return "copied";
  }
  if (x === "A") return "added";
  if (x === "D" || y === "D") return "deleted";
  if (x === "T" || y === "T") return "typechange";
  return "modified";
}
function gitChange(x, y, path, origPath) {
  return {
    path,
    origPath,
    index: x,
    worktree: y,
    kind: kindOf(x, y),
    staged: x !== " " && x !== "?",
    unstaged: y !== " ",
    additions: null,
    deletions: null,
    binary: false
  };
}
var byPath = (a, b) => a.path.localeCompare(b.path);
function parseStatus(out) {
  const parts = out.split("\0");
  const changes = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const x = entry[0], y = entry[1], path = entry.slice(3);
    if (x === "!") continue;
    let origPath = null;
    if (x === "R" || x === "C" || y === "R" || y === "C") origPath = parts[++i] || null;
    changes.push(gitChange(x, y, path, origPath));
  }
  return changes.sort(byPath);
}
function parseBranchStatus(out) {
  const result = { initial: false, branch: "(detached)", upstream: null, ahead: 0, behind: 0, changes: [] };
  let upstream = null;
  const parts = out.split("\0");
  const fields = { "1": 8, "2": 9, u: 10 };
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i], type = entry[0];
    if (type === "#") {
      const [, key, ...value] = entry.split(" ");
      if (key === "branch.oid") result.initial = value[0] === "(initial)";
      else if (key === "branch.head") result.branch = value.join(" ");
      else if (key === "branch.upstream") upstream = value.join(" ");
      else if (key === "branch.ab") Object.assign(result, { upstream, ahead: Math.abs(Number(value[0])), behind: Math.abs(Number(value[1])) });
    } else if (type === "?") result.changes.push(gitChange("?", "?", entry.slice(2), null));
    else if (fields[type]) {
      const words = entry.split(" "), path = words.slice(fields[type]).join(" ");
      const [x, y] = words[1].replace(/\./g, " ");
      const origPath = type === "2" ? parts[++i] || null : null;
      if (path) result.changes.push(gitChange(x, y, path, origPath));
    }
  }
  result.changes.sort(byPath);
  return result;
}
function parseNumstat(out) {
  const result = /* @__PURE__ */ new Map();
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(parts[i]);
    if (!m) continue;
    let path = m[3];
    if (path === "") {
      i++;
      path = parts[++i] || "";
    }
    const binary = m[1] === "-";
    result.set(path, { additions: binary ? null : Number(m[1]), deletions: binary ? null : Number(m[2]), binary });
  }
  return result;
}

// ../sdk/text-diff.ts
function splitLines(text) {
  if (!text) return { lines: [], noEol: false };
  const noEol = !text.endsWith("\n");
  const lines = (noEol ? text : text.slice(0, -1)).split("\n");
  return { lines, noEol };
}
function myers(a, b, maxD) {
  const n = a.length, m = b.length, max = n + m, offset = max;
  maxD = Math.min(maxD, Math.floor(8e6 / (2 * max + 2)));
  const v = new Int32Array(2 * max + 2);
  const trace = [];
  for (let d = 0; d <= Math.min(max, maxD); d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || k !== d && v[offset + k - 1] < v[offset + k + 1] ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        const ops = [];
        let cx = n, cy = m;
        for (let dd = d; dd > 0; dd--) {
          const pv = trace[dd], kk = cx - cy;
          const prevK = kk === -dd || kk !== dd && pv[offset + kk - 1] < pv[offset + kk + 1] ? kk + 1 : kk - 1;
          const px = pv[offset + prevK], py = px - prevK;
          while (cx > px && cy > py) {
            ops.push({ kind: " ", line: a[--cx] });
            cy--;
          }
          if (cx === px) ops.push({ kind: "+", line: b[--cy] });
          else ops.push({ kind: "-", line: a[--cx] });
        }
        while (cx > 0 && cy > 0) {
          ops.push({ kind: " ", line: a[--cx] });
          cy--;
        }
        return ops.reverse();
      }
    }
  }
  return null;
}
function diffLines(a, b, maxD = 4e3) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA), midB = b.slice(start, endB);
  const mid = myers(midA, midB, maxD) ?? [...midA.map((line) => ({ kind: "-", line })), ...midB.map((line) => ({ kind: "+", line }))];
  return [...a.slice(0, start).map((line) => ({ kind: " ", line })), ...mid, ...a.slice(endA).map((line) => ({ kind: " ", line }))];
}
function unifiedPatch(path, before, after, context = 3) {
  if (before === after) return "";
  const header2 = [`diff --git a/${path} b/${path}`];
  if (before === null) header2.push("new file mode 100644");
  if (after === null) header2.push("deleted file mode 100644");
  header2.push(before === null ? "--- /dev/null" : `--- a/${path}`, after === null ? "+++ /dev/null" : `+++ b/${path}`);
  const A = splitLines(before ?? ""), B = splitLines(after ?? "");
  const NO_EOL = "\0";
  const keyed = (s) => s.noEol ? [...s.lines.slice(0, -1), s.lines[s.lines.length - 1] + NO_EOL] : s.lines;
  const ops = diffLines(keyed(A), keyed(B)).map((op) => op.line.endsWith(NO_EOL) ? { ...op, line: op.line.slice(0, -1) } : op);
  const hunks = [];
  let i = 0, oldNo = 1, newNo = 1;
  const noEolAt = (op, ai, bi) => op.kind !== "+" && A.noEol && ai === A.lines.length || op.kind !== "-" && B.noEol && bi === B.lines.length;
  while (i < ops.length) {
    if (ops[i].kind === " ") {
      i++;
      oldNo++;
      newNo++;
      continue;
    }
    let from = i, lead = 0;
    while (from > 0 && lead < context && ops[from - 1].kind === " ") {
      from--;
      lead++;
    }
    let to = i;
    for (; ; ) {
      while (to < ops.length && ops[to].kind !== " ") to++;
      let gap = 0;
      while (to + gap < ops.length && ops[to + gap].kind === " ") gap++;
      if (to + gap < ops.length && gap <= 2 * context) {
        to += gap;
        continue;
      }
      to = Math.min(ops.length, to + Math.min(gap, context));
      break;
    }
    const oStart = oldNo - lead, nStart = newNo - lead;
    let oCount = 0, nCount = 0, ai = oStart - 1, bi = nStart - 1;
    const body = [];
    for (let j = from; j < to; j++) {
      const op = ops[j];
      if (op.kind !== "+") {
        oCount++;
        ai++;
      }
      if (op.kind !== "-") {
        nCount++;
        bi++;
      }
      body.push(op.kind + op.line);
      if (noEolAt(op, ai, bi)) body.push("\\ No newline at end of file");
    }
    hunks.push(`@@ -${oCount ? oStart : oStart - 1},${oCount} +${nCount ? nStart : nStart - 1},${nCount} @@`, ...body);
    for (let j = i; j < to; j++) {
      if (ops[j].kind !== "+") oldNo++;
      if (ops[j].kind !== "-") newNo++;
    }
    i = to;
  }
  if (!hunks.length) return "";
  return [...header2, ...hunks].join("\n") + "\n";
}

// modules/services/git/src/branches.ts
var message = (r, action) => `${action}: ${(r.stderr || r.stdout).trim().slice(0, 1200) || `Git exited with ${r.code}`}`;
async function checked(run, args, action) {
  const result = await run(args);
  if (result.code !== 0) throw new Error(message(result, action));
  return result;
}
async function listBranches(run) {
  const [repo, current, head, result, remotes] = await Promise.all([
    run(["rev-parse", "--is-inside-work-tree"]),
    run(["symbolic-ref", "-q", "HEAD"]),
    run(["rev-parse", "--short", "--verify", "HEAD"]),
    run(["for-each-ref", "--sort=refname", "--format=%(refname)%00%(objectname:short)%00%(symref)%00%(upstream)%00%(worktreepath)%00", "refs/heads/", "refs/remotes/"]),
    run(["remote"])
  ]);
  if (repo.code !== 0 || repo.stdout.trim() !== "true") return { repo: false, current: null, head: null, local: [], remote: [], remotes: [] };
  if (result.code !== 0) throw new Error(message(result, "List branches"));
  if (remotes.code !== 0) throw new Error(message(remotes, "List remotes"));
  if (result.truncated) throw new Error("Branch list is too large; Git output was truncated.");
  const currentRef = current.code === 0 ? current.stdout.trim() : null;
  const local = [], remote = [];
  const fields = result.stdout.split("\0");
  for (let i = 0; i + 4 < fields.length; i += 5) {
    const ref = fields[i].replace(/^\n/, "");
    if (fields[i + 2]) continue;
    const isLocal = ref.startsWith("refs/heads/");
    if (!isLocal && !ref.startsWith("refs/remotes/")) continue;
    (isLocal ? local : remote).push({
      ref,
      name: ref.slice(isLocal ? 11 : 13),
      commit: fields[i + 1] || null,
      current: ref === currentRef,
      upstream: fields[i + 3] || null,
      worktree: fields[i + 4] || null
    });
  }
  if (currentRef?.startsWith("refs/heads/") && !local.some((b) => b.ref === currentRef)) {
    local.unshift({ ref: currentRef, name: currentRef.slice(11), commit: null, current: true, upstream: null, worktree: null, unborn: true });
  }
  return {
    repo: true,
    current: currentRef?.slice(11) || null,
    head: head.code === 0 ? head.stdout.trim() : null,
    local,
    remote,
    remotes: remotes.stdout.trim().split("\n").filter(Boolean)
  };
}
async function validName(run, value) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.startsWith("-") || name.length > 1024) throw new Error("Enter a valid branch name.");
  const result = await run(["check-ref-format", "--branch", name]);
  if (result.code !== 0 || result.stdout.trim() !== name) throw new Error("Invalid branch name. Use a name such as feature/welcome.");
  return name;
}
function findRef(catalog, ref) {
  if (!catalog.repo) throw new Error("This workspace is not a Git worktree.");
  const branch = [...catalog.local, ...catalog.remote].find((b) => b.ref === ref);
  if (!branch) throw new Error("Branch is no longer available. Refresh the branch list.");
  return branch;
}
async function checkoutBranch(run, ref) {
  const catalog = await listBranches(run);
  const branch = findRef(catalog, ref);
  if (branch.current) return;
  if (branch.ref.startsWith("refs/heads/")) {
    await validName(run, branch.name);
    await checked(run, ["switch", "--no-guess", "--", branch.name], "Checkout branch");
  } else {
    const remote = [...catalog.remotes].sort((a, b) => b.length - a.length).find((r) => branch.name.startsWith(r + "/"));
    if (!remote) throw new Error("This remote no longer exists. Refresh the branch list.");
    const name = await validName(run, branch.name.slice(remote.length + 1));
    const local = catalog.local.find((b) => b.name === name);
    if (local && local.upstream !== branch.ref) throw new Error(`Local branch “${name}” already exists with a different upstream. Use “Create branch from here” to choose another name.`);
    await checked(run, local ? ["switch", "--no-guess", "--", name] : ["switch", "--create", name, "--track", "--", branch.ref], "Checkout remote branch");
  }
}
async function createBranch(run, nameValue, from) {
  const name = await validName(run, nameValue);
  const catalog = await listBranches(run);
  if (!catalog.repo) throw new Error("This workspace is not a Git worktree.");
  if (catalog.local.some((b) => b.name === name)) throw new Error(`Branch “${name}” already exists.`);
  const source = from ? findRef(catalog, from) : null;
  const args = ["switch", "--create", name];
  if (source && !source.unborn) {
    if (source.ref.startsWith("refs/remotes/")) args.push("--track");
    args.push("--", source.ref);
  }
  await checked(run, args, "Create and checkout branch");
}
async function localBranch(run, ref) {
  const catalog = await listBranches(run);
  const branch = findRef(catalog, ref);
  if (!branch.ref.startsWith("refs/heads/")) throw new Error("Choose a local branch.");
  if (branch.worktree && !branch.current) throw new Error("This branch is checked out in another worktree.");
  await validName(run, branch.name);
  return { catalog, branch };
}
async function renameBranch(run, ref, value) {
  const { catalog, branch } = await localBranch(run, ref);
  const name = await validName(run, value);
  if (catalog.local.some((item) => item.name === name)) throw new Error(`Branch “${name}” already exists.`);
  await checked(run, ["branch", "--move", "--", branch.name, name], "Rename branch");
}
async function deleteBranch(run, ref) {
  const { branch } = await localBranch(run, ref);
  if (branch.current) throw new Error("Switch to another branch before deleting this one.");
  await checked(run, ["branch", "--delete", "--", branch.name], "Delete merged branch");
}
async function publishBranch(run, ref, remote) {
  const { catalog, branch } = await localBranch(run, ref);
  if (typeof remote !== "string" || !catalog.remotes.includes(remote) || remote.startsWith("-")) throw new Error("Choose an available remote.");
  if (branch.unborn) throw new Error("Create a commit before publishing this branch.");
  await checked(run, ["push", "--set-upstream", "--", remote, `${branch.ref}:${branch.ref}`], "Publish branch");
}
async function setBranchUpstream(run, ref, upstream) {
  const { catalog, branch } = await localBranch(run, ref);
  const target = catalog.remote.find((item) => item.ref === upstream);
  if (!target) throw new Error("Choose an existing remote-tracking branch. Refresh or fetch if it is missing.");
  await checked(run, ["branch", `--set-upstream-to=${target.ref}`, "--", branch.name], "Set upstream");
}

// modules/services/git/src/operations.ts
function gitOperations({ desc: desc2, git: git2, fail: fail2, cleanRel: cleanRel2 }) {
  const queues = /* @__PURE__ */ new Map();
  async function run(ctx, d, args) {
    const r = await git2(ctx, d, args);
    if (r.code !== 0) fail2(r, `git ${args[0]}`);
    if (r.truncated) throw new Error(`git ${args[0]} output is too large; narrow the selection`);
    return r.stdout;
  }
  const oid2 = (value) => {
    if (!/^[0-9a-f]{40,64}$/.test(String(value))) throw new Error("Invalid commit ID");
    return String(value);
  };
  async function stashRef(ctx, d, id) {
    const list = await run(ctx, d, ["stash", "list", "--format=%H%x09%gd"]);
    const ref = list.split("\n").map((x) => x.split("	")).find((x) => x[0] === id)?.[1];
    if (!ref) throw new Error("Stash no longer exists; refresh the list");
    return ref;
  }
  async function hasUntracked(ctx, d, id) {
    return (await git2(ctx, d, ["rev-parse", "--verify", "-q", `${id}^3`])).code === 0;
  }
  function mutate(ctx, a, work) {
    const id = String(a.workspaceId);
    const next = (queues.get(id) || Promise.resolve()).catch(() => {
    }).then(async () => {
      const d = await desc2(ctx, id);
      try {
        return await work(d);
      } finally {
        ctx.events.emit("git.changed", { workspaceId: id });
      }
    });
    queues.set(id, next);
    void next.finally(() => {
      if (queues.get(id) === next) queues.delete(id);
    }).catch(() => {
    });
    return next;
  }
  return {
    async commit(ctx, a) {
      return mutate(ctx, a, async (d) => {
        let paths = [...new Set((a.paths || []).map(cleanRel2))];
        const message2 = String(a.message || "").trim();
        if (!paths.length || !message2) throw new Error("Select files and enter a commit message");
        if (paths.length > 1e3) throw new Error("Select at most 1000 files per commit");
        const conflicts = await run(ctx, d, ["diff", "--name-only", "--diff-filter=U", "-z"]);
        if (conflicts) throw new Error("Resolve merge conflicts before committing");
        const status = parseStatus(await run(ctx, d, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."]));
        const prefix = (await run(ctx, d, ["rev-parse", "--show-prefix"])).trim();
        const selected = paths.map((p) => {
          const file = status.find((f) => f.path === prefix + p);
          if (!file) throw new Error(`${p} is no longer changed; refresh before committing`);
          if (file.kind === "renamed" && file.origPath && !file.origPath.startsWith(prefix)) throw new Error("This rename crosses the workspace boundary; commit it from the repository workspace");
          return file;
        });
        paths = [...new Set(selected.flatMap((f) => [f.path.slice(prefix.length), ...f.kind === "renamed" && f.origPath ? [f.origPath.slice(prefix.length)] : []]))];
        const toStage = selected.filter((f) => !(f.index === "D" && f.worktree === " ")).map((f) => f.path.slice(prefix.length));
        if (toStage.length) await run(ctx, d, ["add", "--", ...toStage]);
        const output = await run(ctx, d, ["commit", "--only", "-m", message2, "--", ...paths]);
        return { output, committed: paths };
      });
    },
    network(ctx, a) {
      return mutate(ctx, a, async (d) => {
        if (!["fetch", "pull", "push"].includes(a.operation)) throw new Error("Invalid Git operation");
        return { output: await run(ctx, d, a.operation === "pull" ? ["pull", "--ff-only"] : a.operation === "fetch" ? ["fetch", "--all"] : ["push"]) };
      });
    },
    /** Stashes newest first. `message` is the user's description ("" for git's automatic
     *  "WIP on <branch>: <base>" entries, whose base commit is in `base`). */
    async stashes(ctx, a) {
      const d = await desc2(ctx, a.workspaceId);
      const text = await run(ctx, d, ["stash", "list", "--format=%H%x09%gd%x09%ct%x09%P%x09%gs"]);
      return text.split("\n").filter(Boolean).map((line) => {
        const [id, ref, time, parents, ...rest] = line.split("	");
        const name = rest.join("	"), m = name.match(/^(WIP on|On) (.+?): ([\s\S]*)$/);
        const auto = m?.[1] === "WIP on";
        return {
          id,
          ref,
          name,
          branch: m?.[2] || "",
          message: m ? auto ? "" : m[3] : name,
          base: auto ? m[3] : "",
          date: Number(time) * 1e3,
          untracked: parents.split(" ").filter(Boolean).length > 2
        };
      });
    },
    /** Files a stash changes, relative to the workspace, including its untracked part. */
    async stashFiles(ctx, a) {
      const d = await desc2(ctx, a.workspaceId), id = oid2(a.id);
      const raw = await run(ctx, d, ["diff", "--name-status", "-z", "--no-renames", "--relative", `${id}^1`, id, "--", "."]);
      const parts = raw.split("\0"), files = [];
      for (let i = 0; i + 1 < parts.length; i += 2) files.push({ path: parts[i + 1], kind: { A: "added", D: "deleted", M: "modified", T: "typechange" }[parts[i]] || "modified" });
      if (await hasUntracked(ctx, d, id)) {
        const extra = await run(ctx, d, ["ls-tree", "-r", "-z", "--name-only", `${id}^3`, "--", "."]);
        for (const path of extra.split("\0").filter(Boolean)) files.push({ path, kind: "untracked" });
      }
      return { workspaceId: d.id, id, files: files.sort((x, y) => x.path.localeCompare(y.path)) };
    },
    /** The stash as one patch: tracked changes against its base, then its untracked files. */
    async stashDiff(ctx, a) {
      const d = await desc2(ctx, a.workspaceId), id = oid2(a.id);
      let text = await run(ctx, d, ["diff", "--no-ext-diff", "--no-textconv", "-M", "--relative", `${id}^1`, id, "--", "."]);
      if (await hasUntracked(ctx, d, id)) text += await run(ctx, d, ["show", "--format=", "--root", "--no-ext-diff", "--no-textconv", "--relative", `${id}^3`, "--", "."]);
      return { workspaceId: d.id, id, empty: !text.trim(), document: await ctx.host.ui.documentOpen(d.id, text, "diff", { path: `stash-${id.slice(0, 8)}.diff` }) };
    },
    stash(ctx, a) {
      return mutate(ctx, a, async (d) => {
        if (a.operation === "save") {
          const paths = [...new Set((a.paths || []).map(cleanRel2))];
          if (paths.length > 1e3) throw new Error("Select at most 1000 files per stash");
          const untracked = a.includeUntracked !== false;
          return { output: await run(ctx, d, [
            "stash",
            "push",
            ...untracked ? ["--include-untracked"] : [],
            "-m",
            String(a.message || "").trim() || "Hato stash",
            ...paths.length ? ["--", ...paths.map((p) => `:(literal)${p}`)] : []
          ]) };
        }
        const id = oid2(a.id);
        if (a.operation === "apply" || a.operation === "pop") {
          const args = a.operation === "pop" ? ["stash", "pop", await stashRef(ctx, d, id)] : ["stash", "apply", id];
          const r = await git2(ctx, d, args);
          const output = `${r.stdout}${r.stderr}`;
          if (r.code !== 0 && /^CONFLICT /m.test(output)) return { output, conflicts: true, kept: true };
          if (r.code !== 0) fail2(r, `git stash ${a.operation}`);
          return { output, conflicts: false, kept: a.operation === "apply" };
        }
        if (a.operation === "drop") return { output: await run(ctx, d, ["stash", "drop", await stashRef(ctx, d, id)]) };
        if (a.operation === "branch") {
          const name = String(a.branch || "").trim();
          const valid = await git2(ctx, d, ["check-ref-format", "--branch", name]);
          if (!name || valid.code !== 0) throw new Error(`“${name}” is not a valid branch name`);
          const exists = await git2(ctx, d, ["rev-parse", "--verify", "-q", `refs/heads/${name}`]);
          if (exists.code === 0) throw new Error(`Branch “${name}” already exists`);
          return { output: await run(ctx, d, ["stash", "branch", name, await stashRef(ctx, d, id)]) };
        }
        if (a.operation === "restore") {
          const path = cleanRel2(a.path), source = a.untracked ? `${id}^3` : id;
          if (a.untracked && !await hasUntracked(ctx, d, id)) throw new Error("This stash has no untracked files");
          if (!(await run(ctx, d, ["ls-tree", "--name-only", source, "--", path])).trim()) throw new Error(`${path} is not in this stash`);
          return { output: await run(ctx, d, ["restore", `--source=${source}`, "--worktree", "--", path]) };
        }
        throw new Error("Invalid stash operation");
      });
    },
    async history(ctx, a) {
      const d = await desc2(ctx, a.workspaceId);
      const ref = String(a.ref || "ALL");
      if (ref !== "ALL" && ref !== "HEAD" && !ref.startsWith("refs/")) throw new Error("Select a branch or tag");
      const verified = ref === "ALL" ? null : await run(ctx, d, ["rev-parse", "--verify", `${ref}^{commit}`]);
      const skip = Math.max(0, Math.min(Number(a.skip) || 0, 1e5));
      const text = await run(ctx, d, ["log", "--topo-order", "-n", "100", `--skip=${skip}`, "--format=%H%x00%P%x00%an%x00%aI%x00%D%x00%s", ...verified ? [oid2(verified.trim())] : ["--all"], "--"]);
      const commits = text.trim().split("\n").filter(Boolean).map((line) => {
        const [id, parents, author, date, refs, subject] = line.split("\0");
        return { id, parents: parents.split(" ").filter(Boolean), author, date, refs, subject };
      });
      const tags = await run(ctx, d, ["for-each-ref", "--format=%(refname)", "refs/tags/"]);
      return { workspaceId: d.id, commits, tags: tags.trim().split("\n").filter(Boolean), more: commits.length === 100 };
    },
    async commitDiff(ctx, a) {
      const d = await desc2(ctx, a.workspaceId), id = oid2(a.id);
      const text = await run(ctx, d, ["show", "--format=", "--root", "--first-parent", "--no-ext-diff", "--no-textconv", "-M", id, "--", "."]);
      return { workspaceId: d.id, document: await ctx.host.ui.documentOpen(d.id, text, "diff", { path: `${id.slice(0, 8)}.diff` }) };
    },
    async taskChanges(ctx, a) {
      const d = await desc2(ctx, a.workspaceId);
      const key = `git.taskBase.${d.id}`;
      let base = await ctx.modules.call("persistence", "settings.get", { key });
      if (!base && d.id.startsWith("task:")) {
        const task = await ctx.modules.call("persistence", "tasks.get", { id: d.id.slice(5) });
        if (task?.createdAt) {
          const log = await git2(ctx, d, ["reflog", "show", "--date=unix", "--format=%H%x09%gD%x09%gs", "HEAD"]);
          const rows = log.stdout.split("\n").filter(Boolean).map((row) => row.split("	"));
          const first = rows[rows.length - 1], reset = rows[rows.length - 2];
          const time = first?.[1]?.match(/^HEAD@\{(\d+)\}$/)?.[1];
          const age = time ? Date.parse(task.createdAt) / 1e3 - Number(time) : NaN;
          if (log.code === 0 && !log.truncated && first?.[2] === "" && reset?.[0] === first[0] && reset?.[2] === "reset: moving to HEAD" && age >= -2 && age < 900) {
            base = oid2(first[0]);
            await ctx.modules.call("persistence", "settings.set", { key, value: base });
          }
        }
      }
      if (!base) return { workspaceId: d.id, base: null, files: [], message: "This task predates baseline tracking. Choose a starting commit to compare." };
      const reference = oid2(base);
      const raw = await run(ctx, d, ["diff", "--name-status", "-z", "--no-renames", reference, "--", "."]);
      const prefix = (await run(ctx, d, ["rev-parse", "--show-prefix"])).trim();
      const parts = raw.split("\0"), files = [];
      for (let i = 0; i + 1 < parts.length; i += 2) {
        const kind = { A: "added", D: "deleted", M: "modified", T: "typechange" }[parts[i]] || "modified";
        const path = parts[i + 1];
        if (path.startsWith(prefix)) files.push({ path: path.slice(prefix.length), kind, origPath: null });
      }
      const untracked = await run(ctx, d, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."]);
      for (const path of untracked.split("\0").filter(Boolean)) if (!files.some((f) => f.path === path)) files.push({ path, kind: "untracked", origPath: null });
      return { workspaceId: d.id, base: reference, files };
    },
    async setTaskBase(ctx, a) {
      const d = await desc2(ctx, a.workspaceId);
      if (!d.id.startsWith("task:")) throw new Error("Select a task workspace");
      const id = oid2(a.id);
      await run(ctx, d, ["cat-file", "-e", `${id}^{commit}`]);
      const key = `git.taskBase.${d.id}`;
      if (await ctx.modules.call("persistence", "settings.get", { key })) throw new Error("This task already has a fixed baseline");
      await ctx.modules.call("persistence", "settings.set", { key, value: id });
      ctx.events.emit("git.changed", { workspaceId: d.id });
    }
  };
}

// modules/services/git/src/file-history.ts
var PAGE = 40;
var RECORD = "";
var FORMAT = `--format=${RECORD}%H%x00%P%x00%an%x00%ae%x00%aI%x00%s`;
var MAX_LOG_BYTES = 8 * 1024 * 1024;
var RANGE_CACHE_LIMIT = 400;
var rangePatches = /* @__PURE__ */ new Map();
var KEEP_DOCUMENTS = 6;
var opened = [];
var oid = (value) => {
  if (!/^[0-9a-f]{40,64}$/.test(String(value))) throw new Error("Invalid commit ID");
  return String(value);
};
function repoRel(p) {
  const s = String(p || "");
  if (!s || s.startsWith("/") || s.split("/").includes("..")) throw new Error("path must be repository-relative");
  return s;
}
function fromWorkspace(prefix, repoPath) {
  if (repoPath.startsWith(prefix)) return repoPath.slice(prefix.length);
  return "../".repeat(prefix.split("/").filter(Boolean).length) + repoPath;
}
function header(line) {
  const [id, parents, author, email, date, subject] = line.split("\0");
  return { id, parents: (parents || "").split(" ").filter(Boolean), author, email, date, subject: subject ?? "" };
}
function cache(key, patch) {
  rangePatches.delete(key);
  rangePatches.set(key, patch);
  while (rangePatches.size > RANGE_CACHE_LIMIT) rangePatches.delete(rangePatches.keys().next().value);
}
function chunks(r) {
  const all = r.stdout.split(RECORD).slice(1);
  if (r.truncated) all.pop();
  return all;
}
var rangeKey = (workspaceId, head, path, start, end, id) => `${workspaceId}|${head}|${path}|${start},${end}|${id}`;
function fileHistory({ desc: desc2, git: git2, fail: fail2, cleanRel: cleanRel2 }) {
  async function prefixOf(ctx, d) {
    const r = await git2(ctx, d, ["rev-parse", "--show-prefix"]);
    if (r.code !== 0) throw new Error("This workspace is not inside a Git repository");
    return r.stdout.trim();
  }
  async function resolveHead(ctx, d, head) {
    if (head) return oid(head);
    const r = await git2(ctx, d, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
    if (r.code !== 0) throw new Error("This repository has no commits yet");
    return oid(r.stdout.trim());
  }
  function lineRange(a) {
    if (a.startLine == null) return null;
    const start = Number(a.startLine), end = Number(a.endLine ?? a.startLine);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > 1e7) throw new Error("Invalid line range");
    return [start, end];
  }
  return {
    /** Commits that changed `path` (workspace-relative), newest first, `PAGE` at a time.
     *  With `startLine`/`endLine` (zero-based, inclusive, as of `head`) only commits that changed
     *  those lines. Pass the returned `head` back with `skip` to load older pages. */
    async fileHistory(ctx, a) {
      const d = await desc2(ctx, a.workspaceId);
      const path = cleanRel2(a.path);
      const prefix = await prefixOf(ctx, d);
      const head = await resolveHead(ctx, d, a.head);
      const skip = Math.max(0, Math.min(Number(a.skip) || 0, 1e6));
      const range = lineRange(a);
      const known = await git2(ctx, d, ["cat-file", "-e", `${head}:${prefix}${path}`]);
      if (known.code !== 0) return { workspaceId: d.id, head, path, commits: [], more: false, untracked: true };
      const paging = ["-n", String(PAGE), `--skip=${skip}`];
      const commits = [];
      if (range) {
        const r2 = await git2(ctx, d, ["log", ...paging, FORMAT, "--no-ext-diff", `-L${range[0] + 1},${range[1] + 1}:${path}`, head], MAX_LOG_BYTES);
        if (r2.code !== 0) fail2(r2, "git log -L");
        for (const chunk of chunks(r2)) {
          const newline = chunk.indexOf("\n");
          const c = header(newline < 0 ? chunk : chunk.slice(0, newline));
          const patch = newline < 0 ? "" : chunk.slice(newline + 1).replace(/^\n+/, "");
          cache(rangeKey(d.id, head, path, range[0], range[1], c.id), patch);
          const files = /^diff --git a\/(.*) b\/(.*)$/m.exec(patch);
          commits.push({ ...c, path: files ? files[2] : prefix + path, previousPath: files && files[1] !== files[2] ? files[1] : null, status: /^new file mode/m.test(patch) ? "A" : "M" });
        }
        return { workspaceId: d.id, head, path, range, commits, more: commits.length === PAGE || r2.truncated };
      }
      const r = await git2(ctx, d, ["log", ...paging, FORMAT, "--follow", "--name-status", "-M", head, "--", path], MAX_LOG_BYTES);
      if (r.code !== 0) fail2(r, "git log --follow");
      let current = prefix + path;
      for (const chunk of chunks(r)) {
        const [first, ...rest] = chunk.split("\n");
        const c = header(first);
        const change = rest.map((l) => l.split("	")).find((f) => f.length >= 2 && /^[ACDMRTUX]/.test(f[0]));
        const filePath = change ? change[change.length - 1] : current;
        const previousPath = change && /^[RC]/.test(change[0]) && change.length >= 3 ? change[1] : null;
        commits.push({ ...c, path: filePath, previousPath, status: change ? change[0][0] : "M" });
        current = previousPath ?? filePath;
      }
      return { workspaceId: d.id, head, path, range: null, commits, more: commits.length === PAGE || r.truncated };
    },
    /** What one commit changed in the file (both paths of a rename), or only in the traced
     *  line range when `startLine`/`endLine`/`head` repeat the `fileHistory` request. */
    async fileCommitDiff(ctx, a) {
      const d = await desc2(ctx, a.workspaceId), id = oid(a.id);
      const prefix = await prefixOf(ctx, d);
      const range = lineRange(a);
      let text;
      if (range) {
        const path = cleanRel2(a.path), head = oid(a.head);
        const key = rangeKey(d.id, head, path, range[0], range[1], id);
        let patch = rangePatches.get(key);
        if (patch === void 0) {
          const index = Math.max(0, Math.min(Number(a.index) || 0, 1e6));
          const r = await git2(ctx, d, ["log", "-n", "1", `--skip=${index}`, FORMAT, "--no-ext-diff", `-L${range[0] + 1},${range[1] + 1}:${path}`, head], MAX_LOG_BYTES);
          if (r.code !== 0) fail2(r, "git log -L");
          const chunk = r.stdout.split(RECORD)[1] || "";
          if (header(chunk.split("\n")[0]).id !== id) throw new Error("History changed; refresh the list");
          patch = chunk.slice(chunk.indexOf("\n") + 1).replace(/^\n+/, "");
          cache(key, patch);
        }
        text = patch;
      } else {
        const paths = [.../* @__PURE__ */ new Set([repoRel(a.repoPath), ...a.previousPath ? [repoRel(a.previousPath)] : []])].map((p) => fromWorkspace(prefix, p));
        const r = await git2(ctx, d, ["show", "--format=", "--root", "--first-parent", "--no-ext-diff", "--no-textconv", "-M", id, "--", ...paths]);
        if (r.code !== 0) fail2(r, "git show");
        text = r.stdout;
      }
      const document = await ctx.host.ui.documentOpen(d.id, text, "diff", { path: `${id.slice(0, 8)}.diff` });
      opened.push(document);
      for (const old of opened.splice(0, Math.max(0, opened.length - KEEP_DOCUMENTS))) setTimeout(() => {
        void ctx.host.resources.release(old).catch(() => {
        });
      }, 5e3);
      return { workspaceId: d.id, id, empty: !text.trim(), document };
    }
  };
}

// modules/services/git/src/blame.ts
var MAX_TEXT = 2 * 1024 * 1024;
var MAX_OUTPUT = 32 * 1024 * 1024;
function parseBlame(out) {
  const commits = [], index = /* @__PURE__ */ new Map(), lines = [];
  let current = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("	")) continue;
    const head = /^([0-9a-f]{40,64}) \d+ (\d+)(?: \d+)?$/.exec(line);
    if (head) {
      const [, id, final] = head;
      let i = index.get(id);
      if (i === void 0) {
        i = commits.length;
        index.set(id, i);
        commits.push({ id, author: "", email: "", time: 0, summary: "" });
      }
      current = commits[i];
      lines[Number(final) - 1] = /^0+$/.test(id) ? -1 : i;
      continue;
    }
    if (!current) continue;
    const space = line.indexOf(" ");
    const key = space < 0 ? line : line.slice(0, space), value = space < 0 ? "" : line.slice(space + 1);
    if (key === "author") current.author = value;
    else if (key === "author-mail") current.email = value.replace(/^<|>$/g, "");
    else if (key === "author-time") current.time = Number(value) || 0;
    else if (key === "summary") current.summary = value;
  }
  for (let i = 0; i < lines.length; i++) if (lines[i] === void 0) lines[i] = -1;
  return { commits, lines };
}
function blame({ desc: desc2, git: git2, fail: fail2, cleanRel: cleanRel2 }) {
  return {
    /** Who last changed each line of `path`. With `text`, blames that content (an editor buffer)
     *  instead of the file on disk. `tracked: false` for files not committed yet. */
    async blame(ctx, a) {
      const d = await desc2(ctx, a.workspaceId);
      const path = cleanRel2(a.path);
      const text = typeof a.text === "string" ? a.text : void 0;
      if (text !== void 0 && text.length > MAX_TEXT) throw new Error("File is too large to annotate");
      const tracked = await git2(ctx, d, ["ls-files", "--error-unmatch", "--", path]);
      if (tracked.code !== 0) return { workspaceId: d.id, path, tracked: false, commits: [], lines: [] };
      const r = await git2(ctx, d, ["blame", "--porcelain", ...text !== void 0 ? ["--contents", "-"] : [], "--", path], MAX_OUTPUT, text);
      if (r.code !== 0) fail2(r, "git blame");
      if (r.truncated) throw new Error("Blame output is too large");
      return { workspaceId: d.id, path, tracked: true, ...parseBlame(r.stdout) };
    }
  };
}

// ../sdk/git.ts
var TASK_DIFF_TAB_PREFIX = "git-task-diff:";
var taskDiffTab = (path) => TASK_DIFF_TAB_PREFIX + path;
var gitPlatformArgs = (os) => os === "windows" ? ["-c", "core.longpaths=true"] : [];
function gitInstallHint(os) {
  return os === "windows" ? "Git is not installed on this computer. Install Git for Windows (https://git-scm.com/download/win, or `winget install --id Git.Git -e`), then reopen the project." : os === "macos" ? "Git is not installed on this machine. Install it with `xcode-select --install` or Homebrew (`brew install git`), then reopen the project." : "Git is not installed on this machine. Install the `git` package with the system package manager, then reopen the project.";
}
function gitStartError(error, os) {
  if (error?.code !== "ENOENT") return error;
  return Object.assign(new Error(gitInstallHint(os)), { code: "ENOENT", gitMissing: true });
}

// ../sdk/platform.ts
var isPosix = (os) => os !== "windows";
function osOf(platform) {
  return platform === "windows" ? "windows" : platform === "macos" ? "macos" : platform === "linux" ? "linux" : "posix";
}
function hostOs(ctx) {
  return osOf(ctx.host?.env?.info?.().platform);
}
function workspaceOs(ctx, desc2) {
  return desc2.os || (desc2.location === "local" ? hostOs(ctx) : "posix");
}
function knownDirs(ctx) {
  const info = ctx.host?.env?.info?.();
  const d = info?.knownDirs || {};
  const windows = osOf(info?.platform) === "windows";
  return {
    home: d.home ?? info?.home ?? null,
    system: d.system || (windows ? "C:\\Windows" : null),
    programs: d.programs || (windows ? "C:\\Program Files" : null),
    localData: d.localData || null,
    roamingData: d.roamingData || null
  };
}
var systemRoot = (ctx) => knownDirs(ctx).system || "C:\\Windows";
var windowsPowerShell = (ctx) => `${systemRoot(ctx)}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
var windowsCmd = (ctx) => `${systemRoot(ctx)}\\System32\\cmd.exe`;
var windowsWsl = (ctx) => `${systemRoot(ctx)}\\System32\\wsl.exe`;
var PWSH_UTF8 = "[Console]::InputEncoding=[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);$OutputEncoding=[Console]::OutputEncoding";
function pwshScript(command) {
  return `${PWSH_UTF8}
${command}
$hatoOk=$?
if (-not $hatoOk) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }
exit 0`;
}
function executionPolicyHint(output) {
  if (!/running scripts is disabled on this system|about_Execution_Policies|cannot be loaded because running scripts/i.test(output)) return null;
  return "PowerShell's execution policy blocked a script (for example npm.ps1). Hato does not change this policy. Run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` in PowerShell, or choose Command Prompt as the shell.";
}
function posixHeredoc(language, code) {
  const shell = language === "bash" || language === "zsh" ? language : "sh";
  let delimiter = "HATO_SCRIPT";
  while (code.split(/\r?\n/).includes(delimiter)) delimiter += "_";
  return `${shell} <<'${delimiter}'
${code}${code.endsWith("\n") ? "" : "\n"}${delimiter}`;
}
var POSIX_CODE = { languages: ["sh", "shell", "bash", "zsh"], type: posixHeredoc };
var asTyped = (_language, code) => code.replace(/\r?\n$/, "");
var windowsOnly = (os) => os === "windows";
var powershellProfile = (label, programs) => ({
  label,
  os: windowsOnly,
  programs: (ctx, c) => c.program ? [c.program] : programs(ctx),
  terminal: () => ["-NoLogo", "-NoExit", "-Command", PWSH_UTF8],
  command: (command) => ({ args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", pwshScript(command)] }),
  code: { languages: ["powershell", "pwsh", "ps1"], type: asTyped },
  hint: executionPolicyHint
});
var SHELL_PROFILES = {
  // The user's login shell (Linux, macOS, SSH/WSL/Cloud machines). The kernel/daemon picks the program.
  login: {
    label: "Login shell",
    os: isPosix,
    programs: (_ctx, c) => c.program ? [c.program] : [],
    terminal: () => ["-l"],
    command: (command) => ({ args: ["-lc", command] }),
    code: POSIX_CODE
  },
  pwsh: powershellProfile("PowerShell 7 (pwsh)", (ctx) => [`${knownDirs(ctx).programs || "C:\\Program Files"}\\PowerShell\\7\\pwsh.exe`, "pwsh.exe"]),
  powershell: powershellProfile("Windows PowerShell 5.1", (ctx) => [windowsPowerShell(ctx)]),
  cmd: {
    label: "Command Prompt (cmd)",
    os: windowsOnly,
    programs: (ctx, c) => c.program ? [c.program] : [windowsCmd(ctx)],
    terminal: () => ["/K", "chcp 65001>nul"],
    // `/s /c "<command>"`: cmd strips exactly the outer quotes and runs the rest as typed.
    command: (command) => ({ args: ["/d", "/s", "/c", `"${command}"`], verbatimArgs: true }),
    code: { languages: ["cmd", "bat", "batch"], type: asTyped }
  },
  "git-bash": {
    label: "Git Bash",
    os: windowsOnly,
    programs: (ctx, c) => {
      if (c.program) return [c.program];
      const d = knownDirs(ctx);
      return [`${d.programs || "C:\\Program Files"}\\Git\\bin\\bash.exe`, ...d.localData ? [`${d.localData}\\Programs\\Git\\bin\\bash.exe`] : []];
    },
    terminal: () => ["--login", "-i"],
    command: (command) => ({ args: ["-lc", command] }),
    code: POSIX_CODE
  },
  wsl: {
    label: "WSL",
    os: windowsOnly,
    programs: (ctx, c) => c.program ? [c.program] : [windowsWsl(ctx)],
    terminal: (c) => c.distro ? ["-d", c.distro] : [],
    command: (command, c) => ({ args: [...c.distro ? ["-d", c.distro] : [], "--exec", "/bin/sh", "-lc", command] }),
    code: POSIX_CODE
  }
};
var RUNNABLE_CODE_LANGUAGES = [...new Set(Object.values(SHELL_PROFILES).flatMap((p) => p.code.languages))];
var RESOLVE_MARK = "__HATO_RESOLVE__=";
var RESOLVE_SCRIPT = [
  "$ErrorActionPreference='SilentlyContinue'",
  "$m=[Environment]::GetEnvironmentVariable('Path','Machine');$u=[Environment]::GetEnvironmentVariable('Path','User')",
  "$p=((@($m,$u)|Where-Object {$_}) -join ';');$env:Path=$p",
  "$n=$env:HATO_RESOLVE;$c=$null",
  "if ([IO.Path]::IsPathRooted($n)) { if (Test-Path -LiteralPath $n -PathType Leaf) { $c=(Resolve-Path -LiteralPath $n).Path } }",
  "else { $c=(Get-Command -Name $n -CommandType Application | Select-Object -First 1).Source }",
  "$s=$null;$nx=$false;$node=$null",
  "if ($c -and $c -match '\\.(cmd|bat)$') { $s=[IO.File]::ReadAllText($c);$nx=Test-Path -LiteralPath (Join-Path (Split-Path -Parent $c) 'node.exe');$node=(Get-Command -Name node -CommandType Application | Select-Object -First 1).Source }",
  `[Console]::Out.Write("\`n${RESOLVE_MARK}"+(ConvertTo-Json -Compress @{path=$c;pathEnv=$p;shim=$s;nodeNext=$nx;node=$node}))`
].join("\n");

// modules/services/git/src/index.ts
var EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
var MAX_PATCH_BYTES = 4 * 1024 * 1024;
var docCache = /* @__PURE__ */ new Map();
async function desc(ctx, workspaceId) {
  return ctx.modules.call("workspace", "resolve", { workspaceId });
}
async function git(ctx, d, args, limitBytes = MAX_PATCH_BYTES, stdin) {
  return withWorkspace(ctx, d, async () => {
    const g = await workspaceGrant(ctx, d, "process");
    const os = workspaceOs(ctx, d);
    return ctx.host.process.run(g.grant, {
      target: await targetFor(ctx, d),
      executable: "git",
      args: [...args[0] === "stash" ? [] : ["--literal-pathspecs"], "--no-optional-locks", ...gitPlatformArgs(os), "-c", "core.quotepath=false", "-c", "color.ui=false", ...args],
      cwd: d.rootAbsolutePath,
      loginShell: d.location !== "local"
    }, { timeoutMs: 3e4, limitBytes, ...stdin !== void 0 ? { stdin } : {} }).catch((e) => {
      throw gitStartError(e, os);
    });
  });
}
function fail(r, what) {
  throw new Error(`${what} failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 600)}`);
}
var prefixes = /* @__PURE__ */ new Map();
async function repoPrefix(ctx, d) {
  const key = `${d.id}|${d.machineId}|${d.rootAbsolutePath}`;
  const known = prefixes.get(key);
  if (known !== void 0) return known;
  const r = await git(ctx, d, ["rev-parse", "--show-prefix"]);
  if (r.code !== 0) return null;
  const prefix = r.stdout.trim();
  prefixes.set(key, prefix);
  return prefix;
}
async function stillRepo(ctx, d) {
  prefixes.delete(`${d.id}|${d.machineId}|${d.rootAbsolutePath}`);
  return await repoPrefix(ctx, d) !== null;
}
async function diffHead(ctx, d, options, paths) {
  const r = await git(ctx, d, ["diff", ...options, "HEAD", "--", ...paths]);
  if (r.code === 0) return r;
  const head = await git(ctx, d, ["rev-parse", "--verify", "-q", "HEAD"]);
  return head.code === 0 ? r : git(ctx, d, ["diff", ...options, EMPTY_TREE, "--", ...paths]);
}
var statusArgs = (path) => ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", path];
async function each(items, work) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i]);
    }
  }));
  return out;
}
function cleanRel(p) {
  const s = String(p || "");
  if (!s || s.startsWith("/") || s.split("/").includes("..")) throw new Error("path must be workspace-relative");
  return s;
}
var MAX_SNAPSHOT_BYTES = 1024 * 1024;
var snapshots = /* @__PURE__ */ new Map();
var latest = /* @__PURE__ */ new Map();
var latestQueue = /* @__PURE__ */ new Map();
var GONE = { size: -1, mtime: null, text: null, binary: false };
async function statSeen(ctx, grant, path) {
  try {
    const st = await ctx.host.fs.stat(grant, path);
    return st.kind === "file" ? { size: st.size, mtime: st.mtime, text: null, binary: st.size > MAX_SNAPSHOT_BYTES } : GONE;
  } catch {
    return GONE;
  }
}
async function readSeen(ctx, grant, path, st) {
  if (st.size < 0 || st.binary) return st;
  try {
    const r = await ctx.host.fs.read(grant, path, MAX_SNAPSHOT_BYTES);
    return { ...st, text: r.binary || r.truncated ? null : r.text ?? "", binary: r.binary || r.truncated };
  } catch {
    return GONE;
  }
}
var missing = (s) => s.size < 0;
async function headText(ctx, d, path) {
  const r = await git(ctx, d, ["cat-file", "blob", `HEAD:./${path}`], MAX_SNAPSHOT_BYTES);
  return r.code === 0 && !r.truncated ? r.stdout : null;
}
async function untrackedPatch(ctx, d, path, limit = MAX_PATCH_BYTES) {
  if (d.location !== "local") try {
    const grant = (await workspaceGrant(ctx, d, "fs")).grant;
    const st = await statSeen(ctx, grant, path);
    const seen = await readSeen(ctx, grant, path, st);
    if (seen.text) return { code: 1, signal: null, stdout: unifiedPatch(path, null, seen.text), stderr: "", truncated: false };
  } catch {
  }
  return git(ctx, d, ["diff", "--no-index", "--no-ext-diff", "--", "/dev/null", path], limit);
}
function filePatch(path, before, after) {
  const b = before && !missing(before) ? before : null, a = missing(after) ? null : after;
  if (b?.binary || a?.binary) {
    if (b && a && b.size === a.size && b.mtime === a.mtime) return "";
    return `diff --git a/${path} b/${path}
Binary files ${b ? "a/" + path : "/dev/null"} and ${a ? "b/" + path : "/dev/null"} differ
`;
  }
  return unifiedPatch(path, b ? b.text : null, a ? a.text : null);
}
function setLatest(ctx, workspaceId, next) {
  const prev = latest.get(workspaceId)?.document;
  latest.set(workspaceId, next);
  if (prev && prev !== next.document) setTimeout(() => {
    void ctx.host.resources.release(prev).catch(() => {
    });
  }, 5e3);
}
async function computeLatest(ctx, workspaceId) {
  const d = await desc(ctx, workspaceId);
  const [prefix, st] = await Promise.all([repoPrefix(ctx, d), git(ctx, d, statusArgs("."))]);
  if (prefix === null || st.code !== 0 && !await stillRepo(ctx, d)) return { workspaceId: d.id, repo: false, document: null, files: [], at: null, baseline: false, empty: true };
  if (st.code !== 0) fail(st, "git status");
  const changes = parseStatus(st.stdout).filter((c) => c.path.startsWith(prefix)).map((c) => ({ ...c, path: c.path.slice(prefix.length) }));
  const kinds = new Map(changes.map((c) => [c.path, c.kind]));
  const grant = (await workspaceGrant(ctx, d, "fs")).grant;
  let snap = snapshots.get(d.id);
  const candidates = /* @__PURE__ */ new Set([...kinds.keys(), ...snap?.keys() || []]);
  const stats = /* @__PURE__ */ new Map();
  const paths = [...candidates];
  (await each(paths, (path) => statSeen(ctx, grant, path))).forEach((seen, i) => stats.set(paths[i], seen));
  const newestMtime = Math.max(0, ...[...stats.values()].map((x) => x.mtime ?? 0));
  const current = /* @__PURE__ */ new Map();
  await each([...stats], async ([path, st2]) => {
    const before = snap?.get(path);
    const unchanged = before && before.size === st2.size && before.mtime === st2.mtime && st2.mtime !== null && st2.mtime < newestMtime - 2;
    current.set(path, unchanged ? before : await readSeen(ctx, grant, path, st2));
  });
  if (!snap) {
    snapshots.set(d.id, new Map([...current].filter(([p]) => kinds.has(p))));
    const newest = [...current].filter(([p]) => kinds.has(p)).sort((x, y) => (y[1].mtime ?? 0) - (x[1].mtime ?? 0))[0];
    let text = "";
    if (newest) {
      const [path, after] = newest;
      const base = kinds.get(path) === "untracked" || kinds.get(path) === "added" ? null : await headText(ctx, d, path);
      text = filePatch(path, base === null ? null : { size: base.length, mtime: null, text: base, binary: false }, after);
    }
    const result2 = {
      document: text ? await ctx.host.ui.documentOpen(d.id, text, "diff", { path: "latest.diff" }) : null,
      files: newest ? [newest[0]] : [],
      at: newest?.[1].mtime ? new Date(newest[1].mtime * 1e3).toISOString() : null,
      baseline: true,
      empty: !text
    };
    setLatest(ctx, d.id, result2);
    return { workspaceId: d.id, repo: true, ...result2 };
  }
  const patches = [], files = [];
  for (const [path, after] of current) {
    const before = snap.get(path);
    if (before === after) continue;
    let prev = before ?? null;
    if (!before) {
      const base = kinds.get(path) === "untracked" ? null : await headText(ctx, d, path);
      prev = base === null ? null : { size: base.length, mtime: null, text: base, binary: false };
    }
    const patch = filePatch(path, prev, after);
    if (patch) {
      patches.push(patch);
      files.push(path);
    }
  }
  snap = new Map([...current].filter(([p]) => kinds.has(p)));
  snapshots.set(d.id, snap);
  if (patches.length) {
    const text = patches.join("");
    setLatest(ctx, d.id, { document: await ctx.host.ui.documentOpen(d.id, text, "diff", { path: "latest.diff" }), files, at: (/* @__PURE__ */ new Date()).toISOString(), baseline: false, empty: false });
  }
  const result = latest.get(d.id);
  return { workspaceId: d.id, repo: true, ...result };
}
var statusQueue = /* @__PURE__ */ new Map();
async function readStatus(ctx, workspaceId) {
  const d = await desc(ctx, workspaceId);
  const [prefix, st, ns] = await Promise.all([
    repoPrefix(ctx, d),
    git(ctx, d, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--", "."]),
    git(ctx, d, ["diff", "--numstat", "-z", "-M", "HEAD", "--", "."])
  ]);
  if (prefix === null || st.code !== 0 && !await stillRepo(ctx, d)) return { workspaceId: d.id, repo: false, branch: null, files: [] };
  if (st.code !== 0) fail(st, "git status");
  const rel = (p) => p == null ? null : p.startsWith(prefix) ? p.slice(prefix.length) : null;
  const { initial, changes, ...branch } = parseBranchStatus(st.stdout);
  const files = changes.flatMap((f) => {
    const path = rel(f.path);
    return path ? [{ ...f, path, origPath: rel(f.origPath) }] : [];
  });
  const numstat = initial ? await git(ctx, d, ["diff", "--numstat", "-z", "-M", EMPTY_TREE, "--", "."]) : ns;
  if (numstat.code === 0) {
    const counts = parseNumstat(numstat.stdout);
    for (const f of files) Object.assign(f, counts.get(prefix + f.path) || {});
  }
  return { workspaceId: d.id, repo: true, ...branch, truncated: st.truncated, files };
}
var watchers = [];
var selection = 0;
var selectedId = null;
var changeTimer = null;
function changed(ctx, workspaceId) {
  if (changeTimer) clearTimeout(changeTimer);
  changeTimer = setTimeout(() => ctx.events.emit("git.changed", { workspaceId }), 200);
}
async function watchSelected(ctx) {
  const id = ctx.state.get("workspace.selected")?.id || null;
  if (id === selectedId) return;
  selectedId = id;
  const mine = ++selection;
  const previous = watchers;
  watchers = [];
  await Promise.all(previous.map((w) => w.stop()));
  if (!id || mine !== selection) return;
  try {
    const d = await desc(ctx, id);
    const roots = await git(ctx, d, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]);
    if (mine !== selection || roots.code !== 0) return;
    for (const root of new Set(roots.stdout.trim().split("\n").filter(Boolean))) {
      const watcher = fileWatch(ctx, (workspaceId) => changed(ctx, workspaceId));
      watchers.push(watcher);
      await watcher.select(d, root, { exclude: ["objects/", "lfs/"] });
      if (mine !== selection) {
        await watcher.stop();
        return;
      }
    }
  } catch (e) {
    ctx.log.warn(`Git watcher: ${String(e)}`);
  }
}
var mod = {
  id: "git",
  moduleApiVersion: 1,
  async activate(ctx) {
    ctx.events.on("files.changed", (event) => {
      if (event.workspaceId === selectedId) changed(ctx, event.workspaceId);
    });
    ctx.state.watch("workspace.selected", () => {
      void watchSelected(ctx);
    });
    await watchSelected(ctx);
  },
  async deactivate() {
    selection++;
    if (changeTimer) clearTimeout(changeTimer);
    await Promise.all(watchers.map((w) => w.stop()));
    watchers = [];
  },
  methods: {
    ...gitOperations({ desc, git, fail, cleanRel }),
    ...fileHistory({ desc, git, fail, cleanRel }),
    ...blame({ desc, git, fail, cleanRel }),
    /** Local/remote branches and HEAD, without fetching or changing the repository. */
    async branches(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      return { workspaceId: d.id, ...await listBranches((args) => git(ctx, d, args)) };
    },
    /** Git itself refuses overwriting local changes or taking another worktree's branch. */
    async checkout(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      await checkoutBranch((args) => git(ctx, d, args), a.ref);
      snapshots.delete(d.id);
      ctx.events.emit("git.changed", { workspaceId: d.id, worktreeChanged: true });
      return { workspaceId: d.id, ...await listBranches((args) => git(ctx, d, args)) };
    },
    async createBranch(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      await createBranch((args) => git(ctx, d, args), a.name, a.from);
      snapshots.delete(d.id);
      ctx.events.emit("git.changed", { workspaceId: d.id, worktreeChanged: true });
      return { workspaceId: d.id, ...await listBranches((args) => git(ctx, d, args)) };
    },
    async renameBranch(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      await renameBranch((args) => git(ctx, d, args), a.ref, a.name);
      ctx.events.emit("git.changed", { workspaceId: d.id });
      return { workspaceId: d.id, ...await listBranches((args) => git(ctx, d, args)) };
    },
    async deleteBranch(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      await deleteBranch((args) => git(ctx, d, args), a.ref);
      ctx.events.emit("git.changed", { workspaceId: d.id });
      return { workspaceId: d.id, ...await listBranches((args) => git(ctx, d, args)) };
    },
    async publishBranch(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      await publishBranch((args) => git(ctx, d, args), a.ref, a.remote);
      ctx.events.emit("git.changed", { workspaceId: d.id });
      return { workspaceId: d.id, ...await listBranches((args) => git(ctx, d, args)) };
    },
    async setUpstream(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      await setBranchUpstream((args) => git(ctx, d, args), a.ref, a.upstream);
      ctx.events.emit("git.changed", { workspaceId: d.id });
      return { workspaceId: d.id, ...await listBranches((args) => git(ctx, d, args)) };
    },
    /** Changed files in the working tree (staged, unstaged and untracked) with line counts. */
    status(ctx, a) {
      const id = String(a.workspaceId);
      const waiting = statusQueue.get(id);
      if (waiting) return waiting;
      const run = new Promise((resolve) => setTimeout(resolve, 50)).then(() => {
        statusQueue.delete(id);
        return readStatus(ctx, id);
      });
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
      return { workspaceId: d.id, path, tracked: true, text: r.truncated || r.stdout.includes("\0") ? null : r.stdout };
    },
    /** Open a task file or its fixed-baseline patch in the workspace's main viewer. */
    async previewTaskFile(ctx, a) {
      if (typeof a.workspaceId !== "string" || !a.workspaceId.startsWith("task:")) throw new Error("Select a task workspace");
      const path = cleanRel(a.path);
      return ctx.modules.call("workspace", "view.patch", {
        workspaceId: a.workspaceId,
        patch: { previewPath: a.edit === true ? path : taskDiffTab(path) }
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
      const patch = (paths) => comparison ? git(ctx, d, ["diff", ...options, `${comparison}^{commit}`, "--", ...paths]) : diffHead(ctx, d, options, paths);
      const [st, direct] = await Promise.all([git(ctx, d, statusArgs(path)), patch([path])]);
      if (st.code !== 0) fail(st, "git status");
      const change = parseStatus(st.stdout)[0];
      let r = direct;
      if (change?.kind === "untracked") {
        r = await untrackedPatch(ctx, d, path);
        if (r.code !== 0 && r.code !== 1) fail(r, "git diff --no-index");
      } else {
        const prefix = change?.origPath ? await repoPrefix(ctx, d) : null;
        if (prefix !== null && change.origPath.startsWith(prefix)) r = await patch([change.origPath.slice(prefix.length), path]);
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
      const next = (latestQueue.get(id) || Promise.resolve()).catch(() => {
      }).then(() => computeLatest(ctx, id));
      latestQueue.set(id, next);
      void next.finally(() => {
        if (latestQueue.get(id) === next) latestQueue.delete(id);
      }).catch(() => {
      });
      return next;
    },
    /** One patch of every working-tree change against HEAD (tracked, staged and untracked). */
    async diffAll(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      const [prefix, tracked, st] = await Promise.all([repoPrefix(ctx, d), diffHead(ctx, d, ["--no-ext-diff", "-M"], ["."]), git(ctx, d, statusArgs("."))]);
      if (prefix === null || st.code !== 0 && !await stillRepo(ctx, d)) return { workspaceId: d.id, repo: false, document: null, files: 0, empty: true, truncated: false };
      if (tracked.code !== 0) fail(tracked, "git diff");
      if (st.code !== 0) fail(st, "git status");
      let text = tracked.stdout, truncated = tracked.truncated;
      const changes = parseStatus(st.stdout);
      const maxUntracked = Math.min(Math.max(Number(a.maxUntracked) || 100, 0), 500);
      const untracked = changes.filter((c) => c.kind === "untracked" && c.path.startsWith(prefix)).map((c) => c.path.slice(prefix.length));
      let size = text.length;
      const patches = await each(untracked.slice(0, maxUntracked), async (path) => {
        if (size >= MAX_PATCH_BYTES) {
          truncated = true;
          return "";
        }
        const r = await untrackedPatch(ctx, d, path, MAX_PATCH_BYTES - size);
        if (r.code !== 0 && r.code !== 1) return "";
        size += r.stdout.length;
        truncated || (truncated = r.truncated);
        return r.stdout;
      });
      for (const patch of patches) {
        if (!patch) continue;
        if (text.length + patch.length > MAX_PATCH_BYTES) {
          truncated = true;
          break;
        }
        text += (text && !text.endsWith("\n") ? "\n" : "") + patch;
      }
      if (untracked.length > maxUntracked) truncated = true;
      const key = `${d.id}|*all*`;
      const cached = docCache.get(key);
      const document = cached && cached.text === text ? cached.document : await ctx.host.ui.documentOpen(d.id, text, "diff", { path: "changes.diff" });
      docCache.set(key, { text, document });
      return { workspaceId: d.id, repo: true, document, files: changes.length, empty: !text.trim(), truncated };
    }
  }
};
var index_default = mod;
export {
  index_default as default
};
