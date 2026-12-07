// ../sdk/change-capture.ts
var CAPTURE_SETTING = "files.changesEnabled";
var CAPTURE_STATE = "files.changeCapture";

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
  let start2 = 0;
  while (start2 < a.length && start2 < b.length && a[start2] === b[start2]) start2++;
  let endA = a.length, endB = b.length;
  while (endA > start2 && endB > start2 && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start2, endA), midB = b.slice(start2, endB);
  const mid = myers(midA, midB, maxD) ?? [...midA.map((line) => ({ kind: "-", line })), ...midB.map((line) => ({ kind: "+", line }))];
  return [...a.slice(0, start2).map((line) => ({ kind: " ", line })), ...mid, ...a.slice(endA).map((line) => ({ kind: " ", line }))];
}
function unifiedPatch(path, before, after, context = 3) {
  if (before === after) return "";
  const header = [`diff --git a/${path} b/${path}`];
  if (before === null) header.push("new file mode 100644");
  if (after === null) header.push("deleted file mode 100644");
  header.push(before === null ? "--- /dev/null" : `--- a/${path}`, after === null ? "+++ /dev/null" : `+++ b/${path}`);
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
  return [...header, ...hunks].join("\n") + "\n";
}
function diffHunks(before, after, maxLines = 400, context = 2) {
  const patch = unifiedPatch("f", before, after, context);
  const all = patch ? patch.split("\n").filter((line) => line && !/^(diff --git|new file mode|deleted file mode|--- |\+\+\+ )/.test(line)) : [];
  let added = 0, removed = 0;
  for (const line of all) {
    if (line[0] === "+") added++;
    else if (line[0] === "-") removed++;
  }
  return { lines: all.slice(0, maxLines), added, removed, truncated: all.length > maxLines };
}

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
function langFromPath(p) {
  const name = p.split("/").pop() || "";
  const lower = name.toLowerCase();
  if (lower === "makefile") return "make";
  if (lower === "dockerfile") return "bash";
  if (lower === "cmakelists.txt") return "cmake";
  const ext = lower.includes(".") ? lower.split(".").pop() : "";
  const map = {
    ts: "typescript",
    mts: "typescript",
    cts: "typescript",
    tsx: "tsx",
    js: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    jsx: "javascript",
    rs: "rust",
    py: "python",
    rb: "ruby",
    go: "go",
    java: "java",
    kt: "kotlin",
    swift: "swift",
    c: "c",
    h: "c",
    cc: "cpp",
    cpp: "cpp",
    hpp: "cpp",
    cs: "csharp",
    php: "php",
    json: "json",
    toml: "toml",
    yaml: "yaml",
    yml: "yaml",
    md: "markdown",
    html: "html",
    htm: "html",
    css: "css",
    scss: "css",
    sh: "bash",
    bash: "bash",
    zsh: "bash",
    sql: "sql",
    lua: "lua",
    zig: "zig",
    ex: "elixir",
    exs: "elixir",
    proto: "proto",
    graphql: "graphql",
    scala: "scala",
    svelte: "svelte"
  };
  return map[ext] || "text";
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

// modules/services/files/src/gitignore.ts
async function run(ctx, d, executable, args, stdin, limitBytes = 4 << 20, timeoutMs = 3e4) {
  return withWorkspace(ctx, d, async () => {
    const g = await workspaceGrant(ctx, d, "process");
    return ctx.host.process.run(
      g.grant,
      { target: await targetFor(ctx, d), executable, args, cwd: d.rootAbsolutePath, loginShell: d.location !== "local" },
      { timeoutMs, limitBytes, ...stdin !== void 0 ? { stdin } : {} }
    );
  });
}
var git = (ctx, d, args, stdin, limit, timeout) => run(ctx, d, "git", ["--no-optional-locks", "-c", "core.quotepath=false", ...args], stdin, limit, timeout);
async function ignoredAmong(ctx, d, entries) {
  const out = new Set(entries.filter((e) => e.relativePath === ".git" || e.relativePath.endsWith("/.git")).map((e) => e.relativePath));
  const ask = entries.filter((e) => !out.has(e.relativePath));
  if (!ask.length) return out;
  const byQuery = new Map(ask.map((e) => [e.kind === "dir" ? e.relativePath + "/" : e.relativePath, e.relativePath]));
  const r = await git(ctx, d, ["check-ignore", "-z", "--stdin"], [...byQuery.keys()].join("\0") + "\0").catch(() => null);
  if (!r || r.code !== 0 && r.code !== 1) return out;
  for (const p of r.stdout.split("\0")) {
    const rel = byQuery.get(p);
    if (rel) out.add(rel);
  }
  return out;
}
var ignoredCache = /* @__PURE__ */ new Map();
var invalidateIgnored = (d) => ignoredCache.delete(`${d.id}|${d.rootAbsolutePath}`);
function ignoredSet(ctx, d) {
  const key = `${d.id}|${d.rootAbsolutePath}`;
  const hit = ignoredCache.get(key);
  if (hit && Date.now() - hit.time < 3e4) return hit.pending;
  const pending = (async () => {
    const r = await git(ctx, d, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], void 0, 8 << 20).catch(() => null);
    if (!r || r.code !== 0) return null;
    const fold = workspaceOs(ctx, d) === "windows";
    const dirs = [], files = /* @__PURE__ */ new Set();
    for (const raw of r.stdout.split("\0")) {
      const p = fold ? raw.toLowerCase() : raw;
      if (p) p.endsWith("/") ? dirs.push(p) : files.add(p);
    }
    return { dirs, files, fold };
  })();
  ignoredCache.set(key, { time: Date.now(), pending });
  pending.catch(() => ignoredCache.delete(key));
  return pending;
}
function isIgnored(set, path) {
  if (set?.fold) path = path.toLowerCase();
  if (path === ".git" || path.startsWith(".git/") || path.includes("/.git/") || path.endsWith("/.git")) return true;
  if (!set) return false;
  return set.files.has(path) || set.dirs.some((dir) => path === dir.slice(0, -1) || path.startsWith(dir));
}
async function grepFiles(ctx, d, query, includeIgnored, maxMatches = 500) {
  const limit = 3 << 20;
  let r = await git(ctx, d, ["grep", "-z", "-n", "-I", "-i", "-F", "--no-color", "--untracked", ...includeIgnored ? ["--no-exclude-standard"] : [], "-e", query], void 0, limit, 6e4).catch(() => null);
  let viaGit = true;
  let engine = "git grep";
  if (!r || r.code === 128 || r.code !== 0 && r.code !== 1) {
    viaGit = false;
    if (workspaceOs(ctx, d) === "windows") {
      r = await run(ctx, d, "rg", [
        "-n",
        "-i",
        "-F",
        "--null",
        "--no-heading",
        "--color",
        "never",
        "--hidden",
        "-g",
        "!.git",
        ...includeIgnored ? ["--no-ignore"] : [],
        "-e",
        query,
        "--",
        "."
      ], void 0, limit, 6e4).catch(() => null);
      if (!r || r.code !== 0 && r.code !== 1) return walkGrep(ctx, d, query, maxMatches);
      engine = "ripgrep";
    } else {
      r = await run(ctx, d, "grep", ["-r", "-n", "-I", "-i", "-F", "--null", "--exclude-dir=.git", "-e", query, "--", "."], void 0, limit, 6e4);
      engine = "grep";
    }
    if (r.code !== 0 && r.code !== 1) throw new Error(`Search failed: ${(r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}`}`);
  }
  const files = /* @__PURE__ */ new Map();
  let count = 0, truncated = !!r.truncated;
  for (const raw of r.stdout.split("\n")) {
    if (!raw) continue;
    const a = raw.indexOf("\0");
    if (a < 0) continue;
    let path = raw.slice(0, a), rest = raw.slice(a + 1), line, text;
    const b = viaGit ? rest.indexOf("\0") : rest.indexOf(":");
    if (b < 0) continue;
    line = Number(rest.slice(0, b));
    text = rest.slice(b + 1);
    if (!Number.isFinite(line)) continue;
    if (path.startsWith("./")) path = path.slice(2);
    if (count >= maxMatches) {
      truncated = true;
      break;
    }
    let f = files.get(path);
    if (!f) {
      f = { relativePath: path, matches: [] };
      files.set(path, f);
    }
    f.matches.push({ line, text: text.trim().slice(0, 240) });
    count++;
  }
  return { files: [...files.values()], matchCount: count, fileCount: files.size, truncated, engine };
}
var WALK_FILES = 2e4;
var WALK_FILE_BYTES = 1 << 20;
var WALK_SKIP = /* @__PURE__ */ new Set([".git", "node_modules", ".DS_Store"]);
async function walkGrep(ctx, d, query, maxMatches = 500) {
  return withWorkspace(ctx, d, async () => {
    const grant = (await workspaceGrant(ctx, d, "fs")).grant;
    const needle = query.toLowerCase();
    const files = [];
    const dirs = ["."];
    let count = 0, seen = 0, truncated = false;
    walk: for (let i = 0; i < dirs.length; i++) {
      const entries = await ctx.host.fs.list(grant, dirs[i]).then((r) => r.entries, () => []);
      for (const entry of entries) {
        if (WALK_SKIP.has(entry.name) || entry.symlink) continue;
        const path = dirs[i] === "." ? entry.name : `${dirs[i]}/${entry.name}`;
        if (entry.kind === "dir") {
          dirs.push(path);
          continue;
        }
        if (entry.kind !== "file" || (entry.size ?? 0) > WALK_FILE_BYTES) continue;
        if (++seen > WALK_FILES) {
          truncated = true;
          break walk;
        }
        const read = await ctx.host.fs.read(grant, path, WALK_FILE_BYTES).catch(() => null);
        if (!read || read.binary || read.text === void 0) continue;
        const matches = [];
        read.text.split(/\r?\n/).forEach((text, n) => {
          if (count < maxMatches && text.toLowerCase().includes(needle)) {
            matches.push({ line: n + 1, text: text.trim().slice(0, 240) });
            count++;
          }
        });
        if (matches.length) files.push({ relativePath: path, matches });
        if (count >= maxMatches) {
          truncated = true;
          break walk;
        }
      }
    }
    return { files, matchCount: count, fileCount: files.length, truncated, engine: "files" };
  });
}

// modules/services/files/src/watch-excludes.ts
var DEFAULT_EXCLUDES = [
  ".git",
  "node_modules",
  "__pycache__",
  ".venv",
  ".gradle",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".tox",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".terraform",
  ".dart_tool"
];
var MAX_EXCLUDES = 1500;
function valid(p) {
  return !!p && p.length <= 512 && !p.startsWith("-") && !p.startsWith("!") && !/[\u0000-\u001f]/.test(p) && !p.split("/").includes("..");
}
function parseExtra(text) {
  return text.split(/[\n,]/).map((s) => s.trim()).filter(Boolean).map((s) => s.startsWith("/") && !s.slice(1).includes("/") ? s.slice(1) + "/" : s.replace(/^\/+/, "")).filter(valid);
}
async function watchExcludes(ctx, d, prefs2) {
  const out = /* @__PURE__ */ new Set();
  if (prefs2.defaults) DEFAULT_EXCLUDES.forEach((n) => out.add(n));
  for (const p of parseExtra(prefs2.extra)) out.add(p);
  if (prefs2.gitignored) {
    const ignored = await ignoredSet(ctx, d).catch(() => null);
    for (const dir of ignored?.dirs || []) {
      if (out.size >= MAX_EXCLUDES) break;
      if (valid(dir)) out.add(dir.endsWith("/") ? dir : dir + "/");
    }
  }
  return [...out];
}
async function loadPreferences(ctx) {
  const saved = await ctx.modules.call("persistence", "settings.get", { key: "files.watch" }).catch(() => null);
  return {
    defaults: typeof saved?.defaults === "boolean" ? saved.defaults : true,
    gitignored: typeof saved?.gitignored === "boolean" ? saved.gitignored : true,
    extra: typeof saved?.extra === "string" ? saved.extra : ""
  };
}

// modules/services/files/src/change-capture.ts
var MAX_FILE = 2e5;
var MAX_BASELINE = 32e6;
var MAX_FILES = 1e4;
var SETTLE_MS = 300;
var GAP_MS = 3e3;
var FAILED_GAP_MS = 6e4;
var FULL_MS = 10 * 6e4;
var PREFS = "changes.capture";
var historyKey = (id) => "changes.history." + id;
var lf = (text) => text == null ? null : text.replace(/\r\n/g, "\n");
var ChangeCapture = class {
  constructor(ctx) {
    this.ctx = ctx;
    this.prefs = { enabled: true, days: 7, megabytes: 20 };
    this.workspace = null;
    this.baseline = /* @__PURE__ */ new Map();
    this.records = [];
    this.owners = /* @__PURE__ */ new Map();
    this.timer = null;
    this.pending = Promise.resolve();
    this.retentionTimer = null;
    this.timerDue = 0;
    this.scanning = false;
    this.dirty = false;
    this.nextAllowed = 0;
    this.lastFull = 0;
    this.generation = 0;
    this.ready = false;
    this.warning = null;
  }
  async activate() {
    const saved = await this.ctx.modules.call("persistence", "settings.get", { key: PREFS });
    this.prefs = {
      enabled: typeof saved?.enabled === "boolean" ? saved.enabled : true,
      days: [1, 7, 30, 90].includes(saved?.days) ? saved.days : 7,
      megabytes: [5, 20, 100].includes(saved?.megabytes) ? saved.megabytes : 20
    };
    this.ctx.state.set(CAPTURE_SETTING, this.prefs.enabled);
    await this.pruneAll();
    this.retentionTimer = setInterval(() => {
      void this.enqueue(() => this.pruneAll()).catch((e) => this.ctx.log.warn("History retention", errMsg(e)));
    }, 36e5);
    const begin = (event) => {
      if (!event?.workspaceId || !event?.sessionId || !event?.key) return;
      this.owners.set(event.workspaceId + "|" + event.sessionId, event);
    };
    this.ctx.events.on("ai-sessions.capturePrompt", begin);
    this.ctx.events.on("persistent-agents.capturePrompt", begin);
    const end = (event) => {
      if (!this.owners.has(event.workspaceId + "|" + event.sessionId)) return;
      void this.enqueue(async () => {
        await this.scan();
        this.owners.delete(event.workspaceId + "|" + event.sessionId);
      });
    };
    this.ctx.events.on("ai-sessions.captureEnded", end);
    this.ctx.events.on("persistent-agents.captureEnded", end);
  }
  sections() {
    return [{
      key: "change-capture",
      title: "Change history",
      group: "AI & tools",
      fields: [
        {
          key: "enabled",
          type: "toggle",
          label: "Capture project changes",
          value: this.prefs.enabled,
          description: "Record text edits from agents, commands and editors. Controls Prompt History, its sidebar item and inline chat diffs. Captures the selected project while Hato is running."
        },
        {
          key: "days",
          type: "select",
          label: "Keep changes for",
          value: String(this.prefs.days),
          options: [1, 7, 30, 90].map((n) => ({ value: String(n), label: n + (n === 1 ? " day" : " days") }))
        },
        {
          key: "megabytes",
          type: "select",
          label: "Maximum history per project",
          value: String(this.prefs.megabytes),
          options: [5, 20, 100].map((n) => ({ value: String(n), label: n + " MB" })),
          description: "Oldest captured changes expire first. Text files up to 200 KB are captured. Dependency and cache folders are skipped. Binary files are skipped."
        },
        { key: "clear", type: "action", label: "Clear captured history", buttonLabel: "Clear history", description: "Delete saved captured edits for all projects." }
      ]
    }];
  }
  async change(key, value) {
    const next = { ...this.prefs, [key]: key === "enabled" ? value : Number(value) };
    await this.ctx.modules.call("persistence", "settings.set", { key: PREFS, value: next });
    this.prefs = next;
    this.ctx.state.set(CAPTURE_SETTING, next.enabled);
    await this.enqueue(() => this.pruneAll());
    await this.select(this.workspace);
  }
  async clear() {
    await this.enqueue(async () => {
      for (const id of await this.historyProjects()) {
        await this.ctx.modules.call("persistence", "settings.set", { key: historyKey(id), value: [] });
      }
      this.records = [];
      this.publish();
    });
  }
  async pruneAll() {
    for (const id of await this.historyProjects()) await this.pruneStored(id);
    if (this.workspace) {
      const kept = this.trim(this.records);
      if (kept.length !== this.records.length) {
        this.records = kept;
        this.publish();
      }
    }
  }
  async historyProjects() {
    return await this.ctx.modules.call("persistence", "settings.get", { key: "changes.projects" }) || [];
  }
  trim(records) {
    const cutoff = Date.now() - this.prefs.days * 864e5;
    const kept = records.filter((r) => r.at >= cutoff);
    let bytes = 0;
    let start2 = kept.length;
    while (start2 > 0) {
      const size = JSON.stringify(kept[start2 - 1]).length * 3;
      if (bytes + size > this.prefs.megabytes * 1e6) break;
      bytes += size;
      start2--;
    }
    return kept.slice(start2);
  }
  async pruneStored(id) {
    const records = await this.ctx.modules.call("persistence", "settings.get", { key: historyKey(id) });
    const trimmed = this.trim(Array.isArray(records) ? records : []);
    await this.ctx.modules.call("persistence", "settings.set", { key: historyKey(id), value: trimmed });
  }
  publish() {
    this.ctx.state.set(CAPTURE_STATE, { workspaceId: this.workspace?.id || "", records: this.records, warning: this.warning, ready: this.ready });
    this.ctx.events.emit("files.changeCaptured", { workspaceId: this.workspace?.id });
  }
  enqueue(work) {
    const next = this.pending.catch(() => {
    }).then(work);
    this.pending = next;
    return next;
  }
  async select(workspace) {
    const generation = ++this.generation;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.enqueue(async () => {
      if (generation !== this.generation) return;
      this.nextAllowed = 0;
      this.workspace = workspace;
      this.baseline.clear();
      this.ready = false;
      this.warning = null;
      this.records = [];
      if (workspace) {
        await this.pruneStored(workspace.id);
        this.records = await this.ctx.modules.call("persistence", "settings.get", { key: historyKey(workspace.id) }) || [];
        const ids = await this.historyProjects();
        if (!ids.includes(workspace.id)) await this.ctx.modules.call("persistence", "settings.set", { key: "changes.projects", value: [...ids, workspace.id] });
      }
      this.publish();
      if (this.prefs.enabled && workspace) await this.scan();
    });
    if (generation === this.generation && this.prefs.enabled && workspace) this.arm(this.untilFull());
  }
  /** Files in the selected project may have changed (file watcher, Git). */
  notify(workspaceId) {
    if (!this.prefs.enabled || this.workspace?.id !== workspaceId) return;
    if (this.scanning) {
      this.dirty = true;
      return;
    }
    this.arm(Math.max(SETTLE_MS, this.nextAllowed - Date.now()));
  }
  untilFull() {
    return Math.max(GAP_MS, this.lastFull + FULL_MS - Date.now());
  }
  /** Scan in `delay` ms, unless one is already due sooner. */
  arm(delay) {
    const due = Date.now() + delay;
    if (this.timer && this.timerDue <= due) return;
    if (this.timer) clearTimeout(this.timer);
    this.timerDue = due;
    const generation = this.generation;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.scanning = true;
      this.dirty = false;
      void this.enqueue(() => this.scan()).catch((e) => this.ctx.log.warn("Change capture", errMsg(e))).finally(() => {
        this.scanning = false;
        if (generation !== this.generation || !this.prefs.enabled) return;
        this.arm(this.dirty ? Math.max(GAP_MS, this.nextAllowed - Date.now()) : this.untilFull());
      });
    }, delay);
  }
  async paths(workspace, grant) {
    const process = await workspaceGrant(this.ctx, workspace, "process");
    const result = await this.ctx.host.process.run(process.grant, {
      target: await targetFor(this.ctx, workspace),
      executable: "git",
      args: ["--no-optional-locks", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."],
      cwd: workspace.rootAbsolutePath,
      loginShell: workspace.location !== "local"
    }, { timeoutMs: 3e4, limitBytes: 4e6 }).catch(() => null);
    if (result?.code === 0 && !result.truncated) return [...new Set(result.stdout.split("\0").filter(Boolean))];
    const paths = [], directories = ["."];
    for (let i = 0; i < directories.length; i++) {
      if (directories.length + paths.length > MAX_FILES) throw new Error("Project exceeds the 10,000-file capture limit.");
      const dir = directories[i];
      const entries = (await this.ctx.host.fs.list(grant, dir)).entries;
      for (const entry of entries) {
        if (entry.symlink || DEFAULT_EXCLUDES.includes(entry.name)) continue;
        const path = dir === "." ? entry.name : dir + "/" + entry.name;
        if (entry.kind === "dir") directories.push(path);
        else if (entry.kind === "file") paths.push(path);
      }
    }
    return paths;
  }
  async scan() {
    const workspace = this.workspace;
    if (!workspace || !this.prefs.enabled) return;
    const full = !this.ready || Date.now() - this.lastFull >= FULL_MS;
    if (full) this.lastFull = Date.now();
    try {
      const grant = (await workspaceGrant(this.ctx, workspace, "fs")).grant;
      const paths = (await this.paths(workspace, grant)).filter((path) => !path.startsWith("/") && !path.split("/").some((part) => part === ".." || DEFAULT_EXCLUDES.includes(part)));
      if (paths.length > MAX_FILES) throw new Error("Project exceeds the 10,000-file capture limit.");
      const next = /* @__PURE__ */ new Map();
      const excluded = /* @__PURE__ */ new Set();
      let total = 0, skipped = 0;
      for (const path of paths) {
        let stat;
        try {
          stat = await this.ctx.host.fs.stat(grant, path);
        } catch (error) {
          if (error?.code === "ENOENT") continue;
          throw error;
        }
        if (stat.kind === "dir") {
          const nested = { ...workspace, rootAbsolutePath: workspace.rootAbsolutePath.replace(/\/$/, "") + "/" + path };
          const nestedGrant = (await workspaceGrant(this.ctx, nested, "fs")).grant;
          const children = await this.paths(nested, nestedGrant);
          for (const child of children) {
            if (!child.startsWith("/") && !child.split("/").some((part) => part === ".." || DEFAULT_EXCLUDES.includes(part))) paths.push(path + "/" + child);
          }
          if (paths.length > MAX_FILES) throw new Error("Project exceeds the 10,000-file capture limit.");
          continue;
        }
        if (stat.kind !== "file" || stat.size > MAX_FILE) {
          skipped++;
          excluded.add(path);
          continue;
        }
        const known = this.baseline.get(path);
        let entry = !full && known?.settled && known.size === stat.size && known.mtime === stat.mtime ? known : null;
        if (!entry) {
          const settled = stat.mtime !== null && Date.now() / 1e3 - stat.mtime >= 2;
          const read = await this.ctx.host.fs.read(grant, path, MAX_FILE);
          const text = read.binary || read.truncated || read.text === void 0 ? null : read.text;
          entry = { text, size: stat.size, mtime: stat.mtime, settled };
        }
        next.set(path, entry);
        if (entry.text === null) {
          skipped++;
          excluded.add(path);
          continue;
        }
        total += entry.text.length * 2;
        if (total > MAX_BASELINE) throw new Error("Project text exceeds the 32 MB capture baseline limit.");
      }
      const diffs = [];
      if (this.ready) for (const path of /* @__PURE__ */ new Set([...this.baseline.keys(), ...next.keys()])) {
        if (excluded.has(path)) continue;
        const before = lf(this.baseline.get(path)?.text), after = lf(next.get(path)?.text);
        if (before === after) continue;
        diffs.push({
          path: workspace.rootAbsolutePath.replace(/\/$/, "") + "/" + path,
          ...diffHunks(before, after, Number.MAX_SAFE_INTEGER),
          ...before === null ? { newFile: true } : {},
          ...after === null ? { deletedFile: true } : {}
        });
      }
      this.baseline = next;
      const wasReady = this.ready;
      this.ready = true;
      const warning = skipped ? skipped + " binary, oversized or non-regular files excluded." : null;
      const statusChanged = this.warning !== warning || !wasReady;
      this.warning = warning;
      const kept = this.trim(this.records);
      if (diffs.length) {
        const owners = [...this.owners.entries()].filter(([key]) => key.startsWith(workspace.id + "|")).map(([, owner]) => owner);
        kept.push({ id: crypto.randomUUID(), at: Date.now(), diffs, ...owners.length === 1 ? { owner: owners[0] } : {} });
      }
      const changed = diffs.length > 0 || kept.length !== this.records.length;
      if (changed) {
        const records = this.trim(kept);
        await this.ctx.modules.call("persistence", "settings.set", { key: historyKey(workspace.id), value: records });
        this.records = records;
      }
      if (changed || statusChanged) this.publish();
      this.nextAllowed = Date.now() + GAP_MS;
    } catch (e) {
      this.nextAllowed = Date.now() + FAILED_GAP_MS;
      const warning = errMsg(e);
      if (this.warning !== warning) {
        this.warning = warning;
        this.publish();
      }
    }
  }
  async stop() {
    this.generation++;
    if (this.retentionTimer) clearInterval(this.retentionTimer);
    this.retentionTimer = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.pending.catch(() => {
    });
  }
};

// ../sdk/file-presentation.ts
var escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function filePresentationRules(plugins, state) {
  const rules = [];
  for (const plugin of [...plugins].sort((a, b) => a.id.localeCompare(b.id))) {
    if (!plugin.enabled || !plugin.active) continue;
    const contribution = state?.(`${plugin.id}.filePresentation`) ?? plugin.contributes?.filePresentation;
    if (!Array.isArray(contribution?.rules)) continue;
    for (const rule of contribution.rules) {
      if (!rule || typeof rule.id !== "string" || typeof rule.pathPattern !== "string") continue;
      try {
        if (rule.contentPattern) new RegExp(rule.contentPattern.replace(/\$FILE_STEM/g, "File"), "m");
        rules.push({ rule, path: new RegExp(rule.pathPattern) });
      } catch {
      }
    }
  }
  return rules.sort((a, b) => (Number.isFinite(a.rule.priority) ? a.rule.priority : 0) - (Number.isFinite(b.rule.priority) ? b.rule.priority : 0));
}
function presentationSource(text) {
  return text.replace(
    /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*|"""[\s\S]*?(?:"""|$)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,
    (part) => part.replace(/[^\r\n]/g, " ")
  );
}
function matchingFileRules(rules, entry) {
  return rules.filter(({ rule, path }) => (!rule.kind || rule.kind === entry.kind) && path.test(entry.path));
}
function presentFile(rules, entry, text) {
  const result = {};
  const stem = entry.path.split("/").pop().replace(/\.[^.]+$/, "");
  let source;
  for (const { rule } of matchingFileRules(rules, entry)) {
    if (rule.contentPattern) {
      if (text === void 0) continue;
      source ?? (source = presentationSource(text));
      if (!new RegExp(rule.contentPattern.replace(/\$FILE_STEM/g, escapeRegex(stem)), "m").test(source)) continue;
    }
    for (const key of ["iconSvg", "iconColor", "background", "description"])
      if (typeof rule[key] === "string") result[key] = rule[key];
  }
  return result;
}

// ../sdk/languages.ts
function relativeFile(path) {
  if (!path || /^[\\/]|^[a-z]:/i.test(path) || path.includes("\0")) throw new Error("Expected a workspace-relative file");
  const parts = [];
  for (const part of path.replace(/\\/g, "/").split("/")) {
    if (part === "..") {
      if (!parts.length) throw new Error("File escapes the workspace");
      parts.pop();
    } else if (part && part !== ".") parts.push(part);
  }
  if (!parts.length) throw new Error("Expected a file");
  return parts.join("/");
}

// modules/services/files/src/presentation.ts
var FilePresentations = class {
  constructor(ctx) {
    this.ctx = ctx;
    this.rules = [];
    this.cache = /* @__PURE__ */ new Map();
    this.stops = [];
    this.revision = 0;
    this.stopped = false;
    this.providerStops = [];
  }
  async activate() {
    this.stops.push(this.ctx.events.on("kernel.modules.changed", () => {
      void this.load();
    }));
    this.stops.push(this.ctx.events.on("files.changed", () => this.clear()));
    await this.load();
  }
  dispose() {
    this.stopped = true;
    this.revision++;
    for (const stop of [...this.stops, ...this.providerStops]) if (typeof stop === "function") stop();
  }
  clear() {
    this.cache.clear();
    this.ctx.events.emit("files.presentationChanged", {});
  }
  async load() {
    const revision = ++this.revision;
    try {
      const { plugins } = await this.ctx.host.plugins.list();
      if (revision !== this.revision || this.stopped) return;
      for (const stop of this.providerStops) if (typeof stop === "function") stop();
      this.providerStops = plugins.filter((p) => p.enabled && p.active).map((p) => this.ctx.state.watch(`${p.id}.filePresentation`, () => {
        void this.load();
      }));
      this.rules = filePresentationRules(plugins, (key) => this.ctx.state.get(key));
      this.ctx.state.set("files.presentationRuleCount", this.rules.length);
      this.clear();
    } catch {
    }
  }
  async get(workspace, requested) {
    const entries = requested.slice(0, 64).map((entry) => ({ path: relativeFile(String(entry.path)), kind: entry.kind === "dir" ? "dir" : "file" }));
    const result = {};
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(4, entries.length) }, async () => {
      while (cursor < entries.length) {
        const entry = entries[cursor++], key = `${workspace.id}|${entry.kind}|${entry.path}`;
        let pending = this.cache.get(key);
        if (!pending) {
          const rules = this.rules;
          pending = (async () => {
            if (!matchingFileRules(rules, entry).some(({ rule }) => rule.contentPattern)) return presentFile(rules, entry);
            try {
              return await withWorkspace(this.ctx, workspace, async () => {
                const grant = await workspaceGrant(this.ctx, workspace, "fs");
                const read = await this.ctx.host.fs.read(grant.grant, entry.path, 32768);
                return presentFile(rules, entry, read.binary ? void 0 : read.text);
              });
            } catch {
              return presentFile(rules, entry);
            }
          })();
          this.cache.set(key, pending);
          if (this.cache.size > 6e3) this.cache.delete(this.cache.keys().next().value);
        }
        result[entry.path] = await pending;
      }
    }));
    return result;
  }
};

// ../sdk/file-watch.ts
function fileWatch(ctx, changed, options = {}) {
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
        if (!lines.length || lines.some((l) => !l.startsWith("warning "))) changed(ws.id);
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

// modules/services/files/src/search.ts
var indexes = /* @__PURE__ */ new Map();
var rootKey = (desc2) => `${desc2.id}|${desc2.machineId}|${desc2.rootAbsolutePath}|`;
function invalidateSearch(desc2) {
  for (const [key, index] of indexes) if (key.startsWith(rootKey(desc2))) index.dirty = true;
}
function stopSearchIndexes() {
  for (const index of indexes.values()) index.cancelled = true;
  indexes.clear();
}
function publish(ctx, desc2, index, force = false) {
  if (!index.cancelled && (force || Date.now() - index.notified >= 1e3)) {
    index.notified = Date.now();
    ctx.events.emit("files.indexed", { workspaceId: desc2.id, indexing: index.indexing });
  }
}
function add(index, entry) {
  if (index.byPath.has(entry.relativePath)) return;
  index.byPath.set(entry.relativePath, entry);
  index.entries.push(entry);
}
function addPath(index, path) {
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part === ".git")) return;
  let relativePath = "";
  for (let i = 0; i < parts.length; i++) {
    relativePath += (i ? "/" : "") + parts[i];
    add(index, { name: parts[i], kind: i === parts.length - 1 ? "file" : "dir", relativePath, size: 0 });
  }
}
async function gitIndex(ctx, desc2, index) {
  try {
    const grant = await workspaceGrant(ctx, desc2, "process");
    const target = await targetFor(ctx, desc2);
    const run2 = (args) => ctx.host.process.run(grant.grant, {
      target,
      executable: "git",
      args: ["--no-optional-locks", "ls-files", "-z", ...args],
      cwd: desc2.rootAbsolutePath,
      loginShell: desc2.location !== "local"
    }, { timeoutMs: 3e4, limitBytes: 32 << 20 });
    const [files, deleted] = await Promise.all([run2(["--cached", "--others", "--exclude-standard", "--stage"]), run2(["--deleted"])]);
    if (index.cancelled) return true;
    if (files.code !== 0 || deleted.code !== 0 || files.truncated || deleted.truncated) return false;
    const missing = new Set(deleted.stdout.split("\0"));
    const paths = files.stdout.split("\0").filter(Boolean).map((record) => {
      const staged = /^(\d{6}) [a-f0-9]+ \d\t([\s\S]*)$/.exec(record);
      return { mode: staged?.[1], path: staged ? staged[2] : record };
    });
    if (paths.some((item) => item.mode === "160000")) return false;
    for (let i = 0; i < paths.length; i++) {
      if (index.cancelled) return true;
      if (!missing.has(paths[i].path)) addPath(index, paths[i].path);
      if (i % 4096 === 4095) {
        publish(ctx, desc2, index);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    return true;
  } catch {
    return false;
  }
}
async function scan(ctx, desc2, index, hideIgnored) {
  await withWorkspace(ctx, desc2, async () => {
    if (hideIgnored && await gitIndex(ctx, desc2, index)) return;
    const ignored = hideIgnored ? await ignoredSet(ctx, desc2) : null;
    const grant = await workspaceGrant(ctx, desc2, "fs");
    const queue = ["."], deferred = [];
    let cursor = 0;
    while (!index.cancelled && (cursor < queue.length || deferred.length)) {
      if (cursor === queue.length) queue.push(...deferred.splice(0, 4));
      const dirs = queue.slice(cursor, cursor + 4);
      cursor += dirs.length;
      const batches = await Promise.all(dirs.map(async (dir) => {
        try {
          return { dir, entries: (await ctx.host.fs.list(grant.grant, dir)).entries };
        } catch (error) {
          if (dir === "." || ["ENOTCONN", "ESTALE", "EBADF"].includes(error?.code)) throw error;
          index.skipped++;
          return { dir, entries: [] };
        }
      }));
      if (index.cancelled) return;
      for (const batch of batches) for (const entry of batch.entries) {
        if (entry.name === ".DS_Store" || entry.name === ".git") continue;
        const relativePath = batch.dir === "." ? entry.name : `${batch.dir}/${entry.name}`;
        if (hideIgnored && isIgnored(ignored, relativePath)) continue;
        add(index, { name: entry.name, kind: entry.kind, size: entry.size, relativePath });
        if (entry.kind === "dir" && !entry.symlink) {
          (["node_modules", "vendor", "target", ".cache"].includes(entry.name) ? deferred : queue).push(relativePath);
        }
      }
      publish(ctx, desc2, index);
    }
  });
}
function start(ctx, desc2, hideIgnored, key) {
  const previous = indexes.get(key);
  const index = { previous: previous?.previous || previous?.byPath, entries: [], byPath: /* @__PURE__ */ new Map(), pending: Promise.resolve(), indexing: true, cancelled: false, dirty: false, skipped: 0, notified: Date.now() };
  indexes.set(key, index);
  index.pending = scan(ctx, desc2, index, hideIgnored).catch((error) => {
    index.error = error;
  }).finally(() => {
    index.indexing = false;
    if (!index.error) index.previous = void 0;
    publish(ctx, desc2, index, true);
  });
  return index;
}
async function searchFiles(ctx, desc2, query, refresh = false, hideIgnored = false) {
  const key = rootKey(desc2) + (hideIgnored ? "visible" : "all");
  let index = indexes.get(key);
  if (refresh && index) index.dirty = true;
  if (!index || index.dirty && !index.indexing) index = start(ctx, desc2, hideIgnored, key);
  indexes.delete(key);
  indexes.set(key, index);
  while (indexes.size > 6) {
    const oldest = indexes.keys().next().value;
    indexes.get(oldest).cancelled = true;
    indexes.delete(oldest);
  }
  let timer;
  await Promise.race([index.pending, new Promise((resolve) => {
    timer = setTimeout(resolve, 100);
  })]);
  if (timer) clearTimeout(timer);
  if (index.error && !index.entries.length && !index.previous?.size) throw index.error;
  const entries = index.previous ? new Map([...index.previous, ...index.byPath]) : index.byPath;
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  let matchCount = 0;
  const visible = /* @__PURE__ */ new Map();
  for (const entry of entries.values()) {
    if (!words.every((word) => entry.relativePath.toLowerCase().includes(word))) continue;
    if (++matchCount > 1e3) continue;
    visible.set(entry.relativePath, entry);
    let parent = entry.relativePath;
    while (parent.includes("/")) {
      parent = parent.slice(0, parent.lastIndexOf("/"));
      const ancestor = entries.get(parent);
      if (ancestor) visible.set(parent, ancestor);
    }
  }
  return {
    entries: [...visible.values()],
    matchCount,
    indexedCount: index.entries.length,
    indexing: index.indexing || index.dirty,
    partial: index.indexing || index.dirty || !!index.error || index.skipped > 0 || matchCount > 1e3,
    skipped: index.skipped
  };
}

// modules/services/files/src/skills.ts
function metadata(text, key) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
  if (!header) return "";
  const lines = header.split(/\r?\n/);
  const index = lines.findIndex((line) => line.startsWith(key + ":"));
  if (index < 0) return "";
  const value = lines[index].slice(key.length + 1).trim();
  if (/^[>|][-+]?\s*$/.test(value)) {
    const continuation = [];
    for (const line of lines.slice(index + 1)) {
      if (line && !/^\s/.test(line)) break;
      continuation.push(line.trim());
    }
    return continuation.join(" ").trim();
  }
  return value.replace(/^(["'])([\s\S]*)\1$/, "$2");
}
async function workspaceSkills(ctx, desc2) {
  return withWorkspace(ctx, desc2, async () => {
    const grant = await workspaceGrant(ctx, desc2, "fs");
    let entries;
    try {
      entries = (await ctx.host.fs.list(grant.grant, ".agents/skills")).entries;
    } catch (e) {
      if (["ENOENT", "ENOTDIR"].includes(e?.code)) return [];
      throw e;
    }
    const skills = [];
    for (const entry of entries.filter((e) => ["dir", "symlink"].includes(e.kind)).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = `.agents/skills/${entry.name}/SKILL.md`;
      try {
        const file = await ctx.host.fs.read(grant.grant, path, 64 * 1024);
        if (file.binary || !file.text || file.truncated) continue;
        skills.push({ name: metadata(file.text, "name") || entry.name, description: metadata(file.text, "description"), path });
      } catch (e) {
        if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(e?.code)) throw e;
      }
    }
    return skills;
  });
}

// ../sdk/settings-order.ts
var SPACER_PREFIX = "@spacer:";
function parseOrder(value, allowed, allowSpacers = false) {
  if (typeof value !== "string") throw new Error("Invalid item order");
  const items = JSON.parse(value);
  if (!Array.isArray(items) || items.length > allowed.length + 24) throw new Error("Invalid item order");
  const seen = /* @__PURE__ */ new Set();
  let gaps = 0;
  for (const item of items) {
    if (typeof item !== "string" || seen.has(item)) throw new Error("Duplicate or invalid item");
    seen.add(item);
    if (!allowed.includes(item) && !(allowSpacers && item.startsWith(SPACER_PREFIX) && /^@spacer:[a-zA-Z0-9_-]{1,80}$/.test(item) && ++gaps <= 24)) throw new Error("Unknown item");
  }
  if (!allowed.every((id) => seen.has(id))) throw new Error("Order must retain all current items");
  return items;
}

// ../sdk/ui-controls.ts
var HEX = /^#[0-9a-fA-F]{6}$/;
function validControlValue(field, value) {
  if (typeof value !== "string") return false;
  if (value === "") return !!field.allowDefault;
  if (field.type === "color") return HEX.test(value);
  const n = Number(value);
  return Number.isFinite(n) && n >= field.min && n <= field.max;
}

// ../sdk/settings.ts
function exportSettings(ctx, getSections, onChange, options = {}) {
  const publish2 = (error = null) => {
    const value = { sections: getSections(), error, ...options.reset ? { resetLabel: options.reset.label } : {} };
    ctx.state.set(`${ctx.moduleId}.settings`, value);
  };
  let queue = Promise.resolve();
  ctx.events.on("settings.change", (edit) => {
    if (edit?.module !== ctx.moduleId) return;
    queue = queue.then(async () => {
      try {
        const section = getSections().find((s) => s.key === edit.section);
        const field = section?.fields.find((f) => f.key === edit.key);
        if (!field || field.type === "action") throw new Error("Setting is no longer available");
        if (field.type === "order") parseOrder(edit.value, field.items.map((i) => i.id), field.allowSpacers);
        else if (field.type === "color" || field.type === "range") {
          if (!validControlValue(field, edit.value)) throw new Error(field.type === "color" ? "Enter a color as #RRGGBB" : `Choose a value from ${field.min} to ${field.max}`);
        } else if (field.type === "toggle" ? typeof edit.value !== "boolean" : typeof edit.value !== "string" || field.type === "select" && !field.options.some((o) => o.value === edit.value)) {
          throw new Error("Invalid setting value");
        }
        await onChange(section.key, field.key, edit.value);
        publish2();
      } catch (e) {
        publish2(e instanceof Error ? e.message : String(e));
      }
      if (options.invalidate !== false) ctx.ui.invalidate();
    });
  });
  if (options.action) ctx.events.on("settings.action", (event) => {
    if (event?.module !== ctx.moduleId) return;
    const run2 = async () => {
      try {
        const section = getSections().find((s) => s.key === event.section);
        const field = section?.fields.find((f) => f.key === event.key);
        if (!field || field.type !== "action" || field.disabled) throw new Error("Action is not available");
        await options.action(section.key, field.key);
        publish2();
      } catch (error) {
        publish2(error instanceof Error ? error.message : String(error));
      }
      if (options.invalidate !== false) ctx.ui.invalidate();
    };
    void run2();
  });
  if (options.reset) ctx.events.on("settings.reset", (event) => {
    if (event?.module !== ctx.moduleId || !options.reset) return;
    queue = queue.then(async () => {
      try {
        await options.reset.run();
        publish2();
      } catch (e) {
        publish2(e instanceof Error ? e.message : String(e));
      }
      if (options.invalidate !== false) ctx.ui.invalidate();
    });
  });
  publish2();
  return publish2;
}

// modules/services/files/src/index.ts
var MAX_VIEW_BYTES = 2 * 1024 * 1024;
var docCache = /* @__PURE__ */ new Map();
async function desc(ctx, workspaceId) {
  return ctx.modules.call("workspace", "resolve", { workspaceId });
}
function cleanRel(rel) {
  const r = typeof rel === "string" && rel.length ? rel : ".";
  if (r.startsWith("/")) throw new Error("paths must be workspace-relative");
  const parts = [];
  for (const p of r.split("/")) {
    if (p === "" || p === ".") continue;
    if (p === "..") {
      if (!parts.length) throw new Error("path escapes the workspace root");
      parts.pop();
      continue;
    }
    parts.push(p);
  }
  return parts.length ? parts.join("/") : ".";
}
var writeGrants = /* @__PURE__ */ new Map();
async function writeGrant(ctx, d) {
  const cloud = d.location === "cloud" ? await targetFor(ctx, d) : null;
  const key = `${d.machineId}|${d.rootAbsolutePath}${cloud?.kind === "cloud" ? "|" + cloud.connection : ""}`;
  let p = writeGrants.get(key);
  if (!p) {
    p = (async () => ctx.host.capabilities.request({ kind: "fs", root: d.rootAbsolutePath, target: cloud ?? await targetFor(ctx, d), write: true, purpose: "Save edits and upload files into the workspace." }))();
    writeGrants.set(key, p);
    p.catch(() => writeGrants.delete(key));
  }
  return p;
}
var watcher = null;
var changeTimer = null;
var selected = null;
var selection = 0;
var prefs = { defaults: true, gitignored: true, extra: "" };
var watching = null;
var RECHECK_MS = 15e3;
var recheckTimer = null;
async function startWatcher(ctx, d, force = false) {
  if (!d) {
    watching = null;
    await watcher?.select(null);
    return;
  }
  const key = `${d.id}|${d.machineId}|${d.rootAbsolutePath}`;
  const exclude = await watchExcludes(ctx, d, prefs).catch((e) => {
    ctx.log.warn(`Watch exclusions: ${errMsg(e)}`);
    return [];
  });
  if (selected?.id !== d.id) return;
  const same = watching?.key === key && watching.exclude.length === exclude.length && watching.exclude.every((x, i) => x === exclude[i]);
  if (same && !force) {
    watching.at = Date.now();
    return;
  }
  watching = { key, exclude, at: Date.now() };
  ctx.state.set("files.watch", { workspaceId: d.id, warning: null, excluded: exclude.length });
  await watcher?.select(d, void 0, { exclude });
}
function recheckExclusions(ctx) {
  if (!prefs.gitignored || recheckTimer || !selected) return;
  const wait = Math.max(0, RECHECK_MS - (Date.now() - (watching?.at ?? 0)));
  recheckTimer = setTimeout(() => {
    recheckTimer = null;
    void startWatcher(ctx, selected).catch((e) => ctx.log.warn(`File watcher: ${errMsg(e)}`));
  }, wait);
}
async function watchSelected(ctx) {
  const mine = ++selection;
  const ws = ctx.state.get("workspace.selected");
  try {
    const next = ws?.id ? await desc(ctx, ws.id) : null;
    if (mine !== selection) return;
    if (selected?.id === next?.id && selected?.machineId === next?.machineId && selected?.rootAbsolutePath === next?.rootAbsolutePath) return;
    selected = next;
    await startWatcher(ctx, next);
    await capture?.select(next);
    if (next) {
      invalidateSearch(next);
      invalidateIgnored(next);
      void searchFiles(ctx, next, "", false, true).catch((e) => ctx.log.warn(`File index: ${errMsg(e)}`));
    }
  } catch (e) {
    ctx.log.warn(`File watcher: ${errMsg(e)}`);
  }
}
var skillsVersion = 0;
async function publishSkills(ctx) {
  const version = ++skillsVersion;
  const workspace = ctx.state.get("workspace.selected");
  const workspaceId = workspace?.id || null;
  ctx.state.set("files.skills", { workspaceId, skills: [], loading: !!workspaceId, error: null });
  if (!workspaceId) return;
  try {
    const skills = await workspaceSkills(ctx, await desc(ctx, workspaceId));
    if (version === skillsVersion) ctx.state.set("files.skills", { workspaceId, skills, loading: false, error: null });
  } catch (e) {
    if (version === skillsVersion) ctx.state.set("files.skills", { workspaceId, skills: [], loading: false, error: errMsg(e) });
  }
}
var capture = null;
var presentations = null;
var mod = {
  id: "files",
  moduleApiVersion: 1,
  async activate(ctx) {
    capture = new ChangeCapture(ctx);
    await capture.activate();
    presentations = new FilePresentations(ctx);
    await presentations.activate();
    ctx.events.on("git.changed", (event) => {
      if (!event.worktreeChanged || event.workspaceId !== selected?.id || !selected) return;
      invalidateSearch(selected);
      invalidateIgnored(selected);
      docCache.clear();
      capture?.notify(selected.id);
      ctx.events.emit("files.changed", { workspaceId: selected.id });
      void publishSkills(ctx);
    });
    prefs = await loadPreferences(ctx);
    exportSettings(ctx, () => [{ key: "files-watch", title: "File watching", fields: [
      {
        key: "defaults",
        label: "Skip dependency and cache folders",
        type: "toggle",
        value: prefs.defaults,
        description: `Changes inside ${DEFAULT_EXCLUDES.filter((n) => n !== ".git").slice(0, 5).join(", ")} and similar folders do not refresh the explorer or Git status.`
      },
      {
        key: "gitignored",
        label: "Skip folders Git ignores",
        type: "toggle",
        value: prefs.gitignored,
        description: "Build output and other ignored folders (from .gitignore) are not watched. Use Refresh to see new files there."
      },
      {
        key: "extra",
        label: "Also skip",
        type: "text",
        value: prefs.extra,
        placeholder: "out, generated, /tmp",
        description: "Folder names (any depth, * and ? allowed) or paths from the project root with /, separated by commas."
      }
    ] }, ...capture?.sections() || []], async (_section, key, value) => {
      if (_section === "change-capture") {
        await capture?.change(key, value);
        return;
      }
      if (key === "extra" ? typeof value !== "string" : !["defaults", "gitignored"].includes(key) || typeof value !== "boolean") throw new Error("Invalid file watching setting");
      const next = { ...prefs, [key]: value };
      await ctx.modules.call("persistence", "settings.set", { key: "files.watch", value: next });
      prefs = next;
      if (selected) {
        invalidateIgnored(selected);
        await startWatcher(ctx, selected, true);
      }
    }, { action: async (section) => {
      if (section === "change-capture") await capture?.clear();
    } });
    watcher = fileWatch(ctx, (workspaceId) => {
      capture?.notify(workspaceId);
      if (changeTimer) clearTimeout(changeTimer);
      changeTimer = setTimeout(() => {
        if (selected?.id !== workspaceId) return;
        invalidateSearch(selected);
        invalidateIgnored(selected);
        docCache.clear();
        ctx.events.emit("files.changed", { workspaceId });
        void publishSkills(ctx);
        recheckExclusions(ctx);
      }, 200);
    }, {
      warning: (workspaceId, text) => {
        ctx.log.warn(`File watcher: ${text}`);
        if (selected?.id === workspaceId) ctx.state.set("files.watch", { workspaceId, warning: text, excluded: watching?.exclude.length ?? 0 });
      }
    });
    let skillsFor = ctx.state.get("workspace.selected")?.id || null;
    ctx.state.watch("workspace.selected", (ws) => {
      const id = ws?.id || null;
      if (id !== skillsFor) {
        skillsFor = id;
        void publishSkills(ctx);
      }
      void watchSelected(ctx);
    });
    await watchSelected(ctx);
    ctx.events.on("ai.skillsRequested", () => {
      void publishSkills(ctx);
    });
    await publishSkills(ctx);
  },
  async deactivate() {
    await capture?.stop();
    capture = null;
    presentations?.dispose();
    presentations = null;
    selection++;
    skillsVersion++;
    stopSearchIndexes();
    if (changeTimer) clearTimeout(changeTimer);
    if (recheckTimer) clearTimeout(recheckTimer);
    recheckTimer = null;
    watching = null;
    await watcher?.stop();
    watcher = null;
  },
  methods: {
    async presentations(ctx, a) {
      const workspace = await desc(ctx, a.workspaceId);
      return presentations?.get(workspace, Array.isArray(a.entries) ? a.entries : []) || {};
    },
    async search(ctx, a) {
      const query = String(a.query || "").slice(0, 300).trim();
      if (!query && a.refresh) {
        const d2 = await desc(ctx, a.workspaceId);
        invalidateSearch(d2);
        invalidateIgnored(d2);
        await searchFiles(ctx, d2, "", false, a.hideIgnored !== false);
      }
      if (!query) return { entries: [], matchCount: 0, indexedCount: 0, partial: false, skipped: 0 };
      const d = await desc(ctx, a.workspaceId);
      if (a.refresh) invalidateIgnored(d);
      return searchFiles(ctx, d, query, !!a.refresh, !!a.hideIgnored);
    },
    /** Literal, case-insensitive search of file contents (git grep; grep outside repositories). */
    async grep(ctx, a) {
      const query = String(a.query || "").slice(0, 300);
      if (query.trim().length < 2) return { files: [], matchCount: 0, fileCount: 0, truncated: false };
      const d = await desc(ctx, a.workspaceId);
      return grepFiles(ctx, d, query, !a.hideIgnored, Math.min(2e3, Math.max(1, Number(a.maxMatches) || 500)));
    },
    /** Show a workspace file or folder in the desktop's file manager (local workspaces only). */
    async reveal(ctx, a) {
      if (typeof ctx.host.ui.revealPath !== "function") throw new Error("Showing files in the file manager requires a newer Hato host");
      const d = await desc(ctx, a.workspaceId);
      if (d.location !== "local") throw new Error("Only files on this computer can be shown in the file manager");
      const g = await workspaceGrant(ctx, d, "fs");
      await ctx.host.ui.revealPath(g.grant, cleanRel(a.path));
      return { revealed: true };
    },
    async transfer(ctx, a) {
      if (typeof ctx.host.fs.importFile !== "function" || typeof ctx.host.fs.exportFile !== "function") {
        throw new Error("File transfers require a newer Hato host");
      }
      if (a.direction !== "upload" && a.direction !== "download") throw new Error("Invalid transfer direction");
      const d = await desc(ctx, a.workspaceId);
      const path = cleanRel(a.path);
      return withWorkspace(ctx, d, async () => {
        if (a.direction === "download") {
          const g2 = await workspaceGrant(ctx, d, "fs");
          return ctx.host.fs.exportFile(g2.grant, path);
        }
        const g = await writeGrant(ctx, d);
        const result = await ctx.host.fs.importFile(g.grant, path);
        if (result) {
          invalidateSearch(d);
          invalidateIgnored(d);
          ctx.events.emit("files.changed", { workspaceId: a.workspaceId });
        }
        return result;
      });
    },
    async list(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      const rel = cleanRel(a.relativeDir);
      return withWorkspace(ctx, d, async () => {
        const g = await workspaceGrant(ctx, d, "fs");
        const r = await ctx.host.fs.list(g.grant, rel);
        const hidden = /* @__PURE__ */ new Set([".git", ".DS_Store"]);
        let entries = r.entries.filter((e) => a.showHidden || !hidden.has(e.name)).sort((x, y) => (x.kind === "dir" ? 0 : 1) - (y.kind === "dir" ? 0 : 1) || x.name.localeCompare(y.name)).map((e) => ({ ...e, relativePath: rel === "." ? e.name : `${rel}/${e.name}` }));
        let hiddenIgnored = 0;
        if (a.hideIgnored && entries.length) {
          const ignored = await ignoredAmong(ctx, d, entries);
          hiddenIgnored = ignored.size;
          entries = entries.filter((e) => !ignored.has(e.relativePath));
        }
        return { workspaceId: d.id, machineId: d.machineId, root: d.rootAbsolutePath, relativeDir: rel, entries, hiddenIgnored };
      });
    },
    /** Read a file and open a native document handle (syntax highlighting is native). */
    async open(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      const rel = cleanRel(a.relativePath);
      return withWorkspace(ctx, d, async () => {
        const g = await workspaceGrant(ctx, d, "fs");
        const st = await ctx.host.fs.stat(g.grant, rel);
        if (st.kind === "dir") throw new Error(`${rel} is a directory`);
        const key = `${d.id}|${rel}`;
        const cached = docCache.get(key);
        if (cached && cached.mtime === st.mtime && cached.size === st.size && (!a.includeText || cached.text !== void 0)) {
          return { workspaceId: d.id, relativePath: rel, document: cached.document, language: langFromPath(rel), size: st.size, mtime: st.mtime, binary: false, truncated: cached.truncated, ...a.includeText ? { text: cached.text } : {}, cached: true };
        }
        const r = await ctx.host.fs.read(g.grant, rel, MAX_VIEW_BYTES);
        if (r.binary) {
          return { workspaceId: d.id, relativePath: rel, document: null, language: "binary", size: st.size, binary: true, truncated: r.truncated, message: `Binary file (${st.size} bytes) — not shown.` };
        }
        const language = langFromPath(rel);
        const text = r.truncated ? r.text + `

… truncated: file is larger than ${MAX_VIEW_BYTES} bytes` : r.text;
        const document = await ctx.host.ui.documentOpen(d.id, text, language, { path: rel });
        docCache.set(key, { document, mtime: st.mtime, size: st.size, ...a.includeText ? { text } : {}, truncated: r.truncated });
        return { workspaceId: d.id, relativePath: rel, document, language, size: st.size, mtime: st.mtime, binary: false, truncated: r.truncated, ...a.includeText ? { text } : {} };
      });
    },
    /** Write a text file atomically. When `expectedMtime` is given and the file changed on disk
     *  since then, fails with a conflict unless `force`. The first write under a workspace root
     *  asks for native approval of a write grant. */
    async save(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      const rel = cleanRel(a.relativePath);
      if (rel === ".") throw new Error("a file path is required");
      if (typeof a.text !== "string") throw new Error("text must be a string");
      return withWorkspace(ctx, d, async () => {
        if (a.expectedMtime != null && !a.force) {
          const g2 = await workspaceGrant(ctx, d, "fs");
          const st2 = await ctx.host.fs.stat(g2.grant, rel).catch(() => null);
          if (st2 && st2.mtime != null && st2.mtime !== a.expectedMtime) {
            const err = new Error(`${rel} changed on disk since it was opened`);
            err.code = "ECONFLICT";
            throw err;
          }
        }
        const key = `${d.machineId}|${d.rootAbsolutePath}`;
        const w = await writeGrant(ctx, d);
        try {
          await ctx.host.fs.writeAtomic(w.grant, rel, a.text, { reason: `Save ${rel}` });
        } catch (e) {
          if (e && ["ENOTCONN", "ESTALE", "EBADF"].includes(e.code)) writeGrants.delete(key);
          throw e;
        }
        docCache.delete(`${d.id}|${rel}`);
        const g = await workspaceGrant(ctx, d, "fs");
        const st = await ctx.host.fs.stat(g.grant, rel);
        return { workspaceId: d.id, relativePath: rel, size: st.size, mtime: st.mtime };
      });
    },
    async stat(ctx, a) {
      const d = await desc(ctx, a.workspaceId);
      const g = await workspaceGrant(ctx, d, "fs");
      try {
        return await ctx.host.fs.stat(g.grant, cleanRel(a.relativePath));
      } catch (e) {
        return { error: errMsg(e) };
      }
    }
  }
};
var index_default = mod;
export {
  index_default as default
};
