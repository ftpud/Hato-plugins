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
function sshConnect(ctx, desc) {
  if (desc.location !== "ssh" || !desc.ssh) throw new Error("not an SSH workspace");
  const key = desc.machineId;
  let p = sshCache.get(key);
  if (!p) {
    p = ctx.host.ssh.connect(sshProfileSpec(desc.ssh));
    sshCache.set(key, p);
    p.catch(() => sshCache.delete(key));
  }
  return p;
}
function forgetSsh(machineId) {
  sshCache.delete(machineId);
  for (const k of Array.from(grantCache.keys())) if (k.includes("|" + machineId + "|")) grantCache.delete(k);
}
async function daemonTargetFor(ctx, desc) {
  switch (desc.location) {
    case "local":
      return { kind: "local" };
    case "ssh":
      return { kind: "ssh", connection: (await sshConnect(ctx, desc)).connection };
    case "cloud": {
      if (!desc.cloudHostId) throw new Error("Cloud workspace is missing its host.");
      const target = await ctx.modules.call("cloud", "target", {
        hostId: desc.cloudHostId,
        machineId: desc.machineId
      }, { timeoutMs: 62e4 });
      if (target?.kind !== "cloud" || !target.connection) throw new Error("Invalid Cloud daemon route.");
      return target;
    }
    default:
      throw new Error("Unsupported workspace location.");
  }
}
async function targetFor(ctx, desc) {
  if (desc.location === "local") return { kind: "local" };
  if (desc.location === "cloud") return daemonTargetFor(ctx, desc);
  const c = await sshConnect(ctx, desc);
  return { kind: "ssh", connection: c.connection, machineId: c.machineId };
}
async function workspaceGrant(ctx, desc, kind, root) {
  const r = root || desc.rootAbsolutePath;
  const cloud = desc.location === "cloud" ? await targetFor(ctx, desc) : null;
  const key = kind + "|" + desc.machineId + "|" + r + "|" + (cloud?.kind === "cloud" ? cloud.connection : "");
  let p = grantCache.get(key);
  if (!p) {
    p = (async () => {
      const target = cloud ?? await targetFor(ctx, desc);
      return ctx.host.capabilities.request({ kind, root: r, target });
    })();
    grantCache.set(key, p);
    p.catch(() => grantCache.delete(key));
  }
  try {
    return await p;
  } catch (e) {
    if (e && (e.code === "ENOTCONN" || e.code === "EBADF")) forgetSsh(desc.machineId);
    throw e;
  }
}
function errMsg(e) {
  return e && (e.message || String(e)) || "unknown error";
}

// ../sdk/languages.ts
function languageDefinitions(plugins) {
  const result = [];
  for (const plugin of [...plugins].sort((a, b) => a.id.localeCompare(b.id))) {
    if (!plugin.enabled || !plugin.active) continue;
    const contributions = plugin.contributes?.languages;
    if (!Array.isArray(contributions)) continue;
    for (const lang of contributions) {
      if (!lang || typeof lang.id !== "string" || typeof lang.grammar !== "string" || typeof lang.name !== "string") continue;
      const extensions = Array.isArray(lang.extensions) ? lang.extensions.filter((v) => typeof v === "string" && v.length) : [];
      const filenames = Array.isArray(lang.filenames) ? lang.filenames.filter((v) => typeof v === "string" && v.length) : [];
      if (!extensions.length && !filenames.length) continue;
      const server = lang.server;
      const validServer = server && typeof server.id === "string" && typeof server.executable === "string" && Array.isArray(server.args) && server.args.every((v) => typeof v === "string") && typeof server.installHint === "string";
      result.push({ ...lang, extensions, filenames, server: validServer ? server : void 0, pluginId: plugin.id });
    }
  }
  return result;
}
function installHintFor(server, os) {
  const own = server.installHints?.[os];
  return typeof own === "string" && own ? own : server.installHint;
}
function languageForPath(languages2, path) {
  const name = path.replace(/\\/g, "/").split("/").pop().toLowerCase();
  return languages2.find((l) => l.filenames?.some((n) => n.toLowerCase() === name)) || languages2.find((l) => l.extensions?.some((ext) => name.endsWith("." + ext.toLowerCase()))) || null;
}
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
function fileUri(path) {
  const normalized = path.replace(/\\/g, "/");
  if (!normalized.startsWith("/") && !/^[a-z]:\//i.test(normalized)) throw new Error("Expected an absolute path");
  const absolute = normalized.startsWith("/") ? normalized : "/" + normalized;
  return "file://" + absolute.split("/").map((s, i) => i === 1 && /^[a-z]:$/i.test(s) ? s : encodeURIComponent(s)).join("/");
}
function documentUri(root, path) {
  return fileUri(root.replace(/[\\/]+$/, "") + "/" + relativeFile(path));
}
function workspacePath(root, uri) {
  const match = /^file:\/\/(?:localhost)?(\/[^?#]*)$/i.exec(uri);
  if (!match) return null;
  let path;
  try {
    path = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  const base = root.replace(/\\/g, "/").replace(/\/+$/, "");
  const windows = /^[a-z]:\//i.test(base) || base.startsWith("//");
  if (/^[a-z]:\//i.test(base) && /^\/[a-z]:\//i.test(path)) path = path.slice(1);
  if (windows ? !path.toLowerCase().startsWith(base.toLowerCase() + "/") : !path.startsWith(base + "/")) return null;
  try {
    return relativeFile(path.slice(base.length + 1));
  } catch {
    return null;
  }
}
function definitionLinks(value) {
  return (Array.isArray(value) ? value : value ? [value] : []).flatMap((item) => {
    const targetUri = item?.targetUri ?? item?.uri;
    const targetRange = item?.targetRange ?? item?.range;
    const selection = item?.targetSelectionRange ?? targetRange;
    if (typeof targetUri !== "string" || !validRange(targetRange) || !validRange(selection)) return [];
    return [{
      targetUri,
      targetRange,
      targetSelectionRange: selection,
      ...validRange(item.originSelectionRange) ? { originSelectionRange: item.originSelectionRange } : {}
    }];
  });
}
function validPosition(p) {
  return p && Number.isInteger(p.line) && p.line >= 0 && Number.isInteger(p.character) && p.character >= 0;
}
function validRange(r) {
  return r && validPosition(r.start) && validPosition(r.end);
}

// ../sdk/scoped-settings.ts
function scopesFor(ws) {
  return ws ? [`workspace:${ws.id}`, `machine:${ws.machineId}`, "user"] : ["user"];
}
function get(ctx, key, ws) {
  return ctx.modules.call("persistence", "scoped.resolve", { key, scopes: scopesFor(ws) });
}
function set(ctx, scope, key, value, expectedRev) {
  return ctx.modules.call("persistence", "scoped.set", { scope, key, value, ...expectedRev === void 0 ? {} : { expectedRev } });
}

// ../sdk/platform.ts
var isPosix = (os) => os !== "windows";
function osOf(platform) {
  return platform === "windows" ? "windows" : platform === "macos" ? "macos" : platform === "linux" ? "linux" : "posix";
}
function hostOs(ctx) {
  return osOf(ctx.host?.env?.info?.().platform);
}
function workspaceOs(ctx, desc) {
  return desc.os || (desc.location === "local" ? hostOs(ctx) : "posix");
}
function pythonCandidates(os) {
  return os === "windows" ? [{ executable: "python", args: [] }, { executable: "py", args: ["-3"] }, { executable: "python3", args: [] }] : [{ executable: "python3", args: [] }, { executable: "python", args: [] }];
}
function isAbsolutePath(p) {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}
var slashPath = (p) => p.replace(/\\/g, "/");
function dirName(p) {
  const s = slashPath(p).replace(/\/+$/, "");
  const i = s.lastIndexOf("/");
  return i <= 0 ? i === 0 ? "/" : "." : /^[A-Za-z]:$/.test(s.slice(0, i)) ? s.slice(0, i + 1) : s.slice(0, i);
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
async function firstExistingFile(ctx, grant, cwd, paths2) {
  const list = paths2.filter((p) => isAbsolutePath(p) && !/[\r\n]/.test(p));
  if (!list.length) return null;
  const r = await ctx.host.process.run(grant, {
    target: { kind: "local" },
    executable: windowsPowerShell(ctx),
    args: [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      '$i=0;foreach($p in ($env:HATO_PROBE -split "`n")){ if (Test-Path -LiteralPath $p -PathType Leaf) { exit (10+$i) }; $i++ }; exit 1'
    ],
    cwd,
    env: { HATO_PROBE: list.join("\n") }
  }, { timeoutMs: 15e3 }).catch(() => null);
  const i = (r?.code ?? 1) - 10;
  return i >= 0 && i < list.length ? list[i] : null;
}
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
var SAFE_NAME = /^[A-Za-z0-9_.@+\-\\/: ()]+$/;
async function resolveWindowsExecutable(ctx, grant, cwd, name) {
  if (!SAFE_NAME.test(name) || /[*?\[\]]/.test(name)) throw new Error(`Unsupported executable name: ${name}`);
  const r = await ctx.host.process.run(
    grant,
    {
      target: { kind: "local" },
      executable: windowsPowerShell(ctx),
      args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", RESOLVE_SCRIPT],
      cwd,
      env: { HATO_RESOLVE: name }
    },
    { timeoutMs: 3e4, limitBytes: 1 << 20 }
  );
  const line = r.stdout.split(/\r?\n/).filter((l) => l.startsWith(RESOLVE_MARK)).pop();
  if (!line) throw new Error(`Could not query PATH with Windows PowerShell: ${(r.stderr || r.stdout).trim().slice(-400)}`);
  const found = JSON.parse(line.slice(RESOLVE_MARK.length));
  if (!found.path) return null;
  const path = String(found.path), pathEnv = String(found.pathEnv || "");
  if (!/\.(cmd|bat)$/i.test(path)) return { path, pathEnv, launch: { executable: path, args: [] } };
  const shim = parseCmdShim(String(found.shim || ""), path, npmNodeExe(path, !!found.nodeNext, found.node || null));
  return { path, pathEnv, launch: shim || { executable: path, args: [] } };
}
var resolvedCache = /* @__PURE__ */ new Map();
async function windowsLaunch(ctx, grant, launch, candidates = []) {
  const exe2 = launch.executable;
  let name = exe2;
  if (/^\.{1,2}[\\/]/.test(exe2)) {
    const base = `${slashPath(launch.cwd).replace(/\/+$/, "")}/${slashPath(exe2).replace(/^\.\//, "")}`;
    const variants = /\.[A-Za-z0-9]+$/.test(exe2) ? [base] : [...candidates.map((e) => base + e), `${base}.cmd`, `${base}.bat`, `${base}.exe`];
    const hit2 = await firstExistingFile(ctx, grant, launch.cwd, variants);
    if (!hit2) throw new Error(`${exe2} was not found in ${launch.cwd}`);
    name = hit2;
  }
  const key = `${launch.cwd}\0${name}`;
  let hit = resolvedCache.get(key);
  if (!hit || Date.now() - hit.at > 6e4) {
    hit = { at: Date.now(), value: resolveWindowsExecutable(ctx, grant, launch.cwd, name) };
    resolvedCache.set(key, hit);
    hit.value.catch(() => resolvedCache.delete(key));
  }
  const found = await hit.value;
  if (!found) throw new Error(`${exe2} was not found on PATH. Install it, or set an absolute path.`);
  return {
    ...launch,
    executable: found.launch.executable,
    args: [...found.launch.args, ...launch.args],
    env: { ...found.pathEnv ? { PATH: found.pathEnv } : {}, ...launch.env || {} }
  };
}
function npmNodeExe(shimPath, nodeNext, node) {
  return nodeNext ? `${dirName(shimPath).replace(/\//g, "\\")}\\node.exe` : node;
}
function parseCmdShim(text, shimPath, node) {
  if (!node) return null;
  const dir = slashPath(shimPath).replace(/\/[^/]*$/, "");
  const win = (p) => p.replace(/\//g, "\\");
  const key = /npx\.cmd$/i.test(shimPath) ? "NPX_CLI_JS" : "NPM_CLI_JS";
  const npm = new RegExp(`SET\\s+"${key}=%~dp0\\\\?([^"]+\\.c?js)"`, "i").exec(text);
  if (npm) return { executable: node, args: [win(normalize(`${dir}/${slashPath(npm[1])}`))] };
  if (!/node\.exe"/i.test(text)) return null;
  const matches = [...text.matchAll(/"%(?:dp0%|~dp0)\\?([^"%]+)"\s+%\*/gi)];
  const m = matches[matches.length - 1];
  if (!m || /node\.exe$/i.test(m[1])) return null;
  return { executable: node, args: [win(normalize(`${dir}/${slashPath(m[1])}`))] };
}
function normalize(p) {
  const prefix = p.startsWith("//") ? "//" : p.startsWith("/") ? "/" : "";
  const out = [];
  for (const part of p.slice(prefix.length).split("/")) {
    if (part === "..") {
      if (out.length > 1) out.pop();
    } else if (part !== "." && part !== "") out.push(part);
  }
  return prefix + out.join("/");
}
async function prepareLaunch(ctx, grant, os, launch) {
  return os === "windows" ? windowsLaunch(ctx, grant, launch) : launch;
}

// modules/services/language-service/src/server-data.ts
var SCRIPT = `import os,pathlib,hashlib,json,sys
key=os.path.realpath(sys.argv[1])+'|'+sys.argv[2]+'|'+sys.argv[3]
base=pathlib.Path(os.environ.get('HATO_LANGUAGE_SERVER_DATA_HOME') or (os.path.join(os.environ['LOCALAPPDATA'],'Hato','language-tools','workspaces') if os.name=='nt' and os.environ.get('LOCALAPPDATA') else str(pathlib.Path.home()/'.local/share/hato/language-tools/workspaces')))
root=base/sys.argv[2]/hashlib.sha256(key.encode()).hexdigest()[:24]
root.mkdir(parents=True,exist_ok=True,mode=0o700)
print(json.dumps(str(root)))`;
async function serverData(ctx, d, serverId, grant) {
  const generation = await get(ctx, `language-server.${serverId}.index`, d);
  let result = null;
  for (const python of pythonCandidates(workspaceOs(ctx, d))) {
    result = await ctx.host.process.run(grant, { target: await targetFor(ctx, d), executable: python.executable, args: [...python.args, "-c", SCRIPT, d.rootAbsolutePath, serverId, String(generation?.value || "1")], cwd: d.rootAbsolutePath, loginShell: d.location !== "local" }, { timeoutMs: 3e4 }).catch((e) => ({ code: -1, stdout: "", stderr: String(e?.message || e) }));
    if (result.code === 0) break;
  }
  if (result.code !== 0) throw new Error(`Cannot create language-server data directory on ${d.machineId}: ${result.stderr}`);
  const path = JSON.parse(result.stdout.trim().split(/\r?\n/).pop());
  if (typeof path !== "string" || !isAbsolutePath(path) || /[\r\n\0]/.test(path)) throw new Error("Invalid server data directory");
  return path;
}

// ../sdk/mcp.ts
function exportMcpTools(ctx, title, tools) {
  let pending = 0;
  const publish = () => ctx.state.set(`${ctx.moduleId}.mcp`, {
    title,
    generation: ctx.generation,
    tools: tools.map(({ handler: _handler, ...definition }) => definition)
  });
  ctx.events.on("internal-mcp.call", async (request) => {
    if (request?.module !== ctx.moduleId || request.generation !== ctx.generation || typeof request.id !== "string") return;
    const tool = tools.find((tool2) => tool2.name === request.tool);
    pending++;
    try {
      if (!tool) throw new Error("Unknown module MCP command");
      const scope = request.scope;
      if (!scope || typeof scope.workspaceId !== "string" || typeof scope.conversationId !== "string" || typeof scope.machineId !== "string") throw new Error("Missing authenticated MCP scope");
      const result = await tool.handler(request.args || {}, scope);
      ctx.events.emit(`${ctx.moduleId}.mcp.result`, { id: request.id, generation: ctx.generation, result: result === void 0 ? null : result });
    } catch (e) {
      ctx.events.emit(`${ctx.moduleId}.mcp.result`, { id: request.id, generation: ctx.generation, error: errMsg(e) });
    } finally {
      pending--;
    }
  });
  publish();
  return { publish, pending: () => pending };
}

// modules/services/language-service/src/project.ts
function projectConfiguration(server, input) {
  const values = {};
  for (const field of server.projectSettings?.fields || []) {
    const value = input?.values?.[field.key];
    if (field.type === "toggle") {
      if (value !== void 0 && typeof value !== "boolean") throw new Error(`Invalid ${field.label}`);
      values[field.key] = value ?? true;
    } else if (value !== void 0) {
      const paths2 = field.type === "paths" ? (Array.isArray(value) ? value : String(value).split(/\r?\n/)).filter((p) => typeof p !== "string" || p.trim()) : [String(value)];
      if (paths2.length > 256) throw new Error(`Too many ${field.label}`);
      for (const path of paths2) if (typeof path !== "string" || /[\0\r\n]/.test(path) || /^[\\/]|^[a-z]:/i.test(path) || path.replace(/\\/g, "/").split("/").includes("..")) throw new Error(`${field.label} must stay inside the workspace`);
      values[field.key] = field.type === "paths" ? paths2.map((p) => p.trim()) : paths2[0].trim();
    }
  }
  const settings = input?.settings ?? {};
  if (!settings || typeof settings !== "object" || Array.isArray(settings) || JSON.stringify(settings).length > 64e3) throw new Error("Additional settings must be a JSON object under 64 KB");
  return { enabled: input?.enabled === true, values, settings };
}
function merge(base, extra) {
  const result = { ...base };
  for (const [key, value] of Object.entries(extra || {})) {
    if (["__proto__", "prototype", "constructor"].includes(key)) throw new Error("Invalid settings key");
    result[key] = value && typeof value === "object" && !Array.isArray(value) ? merge(base?.[key], value) : value;
  }
  return result;
}
function projectServer(server, config, root) {
  let settings = merge(server.settings || {}, config.settings);
  for (const field of server.projectSettings?.fields || []) {
    const value = config.values[field.key];
    if (value === void 0 || value === "" || Array.isArray(value) && !value.length) continue;
    const keys = field.setting.split(".");
    const absolute = (p) => root ? `${root.replace(/\/+$/, "")}/${p.replace(/^\.\//, "")}` : p;
    let nested = field.absolute && typeof value === "string" ? absolute(value) : field.absolute && Array.isArray(value) ? value.map(absolute) : value;
    for (const key of keys.reverse()) nested = { [key]: nested };
    settings = merge(settings, nested);
  }
  return { ...server, settings, initializationOptions: server.projectSettings?.initializationSettings ? { ...server.initializationOptions, settings } : server.initializationOptions };
}
function documentSymbols(result, uri) {
  const symbols = [];
  function visit(items, parent = "", depth = 0) {
    if (depth > 20 || symbols.length >= 2e3) return;
    for (const item of items || []) {
      const range = item.selectionRange || item.location?.range || item.range;
      if (typeof item.name !== "string" || !range?.start || item.location?.uri && item.location.uri !== uri) continue;
      symbols.push({ name: item.name, detail: item.detail || "", kind: item.kind, container: item.containerName || parent, range });
      if (Array.isArray(item.children)) visit(item.children, parent ? `${parent}.${item.name}` : item.name, depth + 1);
      if (symbols.length >= 2e3) break;
    }
  }
  visit(Array.isArray(result) ? result : []);
  return symbols;
}

// modules/services/language-service/src/dependency-installer.ts
var MARK = "__HATO_PROBE__";
var TAB = "	";
var POSIX_PROBE = [
  'root="${HATO_LANGUAGE_TOOLS_HOME:-$HOME/.local/share/hato/language-tools}"',
  'if [ "${HATO_MKDIR:-}" = 1 ]; then mkdir -p "$root" || exit 3; fi',
  `m=${MARK}`,
  `printf '%s${TAB}root${TAB}%s\\n' "$m" "$root"`,
  `printf '%s${TAB}uname${TAB}%s\\n' "$m" "$(uname -sm 2>/dev/null)"`,
  "libc=glibc; if ldd --version 2>&1 | grep -qi musl; then libc=musl; fi",
  `printf '%s${TAB}libc${TAB}%s\\n' "$m" "$libc"`,
  `printf '%s\\n' "\${HATO_PROBE:-}" | while IFS='${TAB}' read -r kind value; do`,
  '  [ -n "$value" ] || continue',
  '  case "$value" in',
  '    @/*) p="$root/${value#@/}";;',
  '    \'$JAVA_HOME\'*) [ -n "${JAVA_HOME:-}" ] || continue; p="$JAVA_HOME${value#\\$JAVA_HOME}";;',
  '    /*) p="$value";;',
  '    *) p=$(command -v -- "$value" 2>/dev/null) || continue;;',
  "  esac",
  // Globs expand without word splitting (IFS empty), so paths with spaces stay whole.
  `  case "$p" in *'*'*) IFS=; set -- $p; unset IFS;; *) set -- "$p";; esac`,
  '  for p in "$@"; do',
  '    [ -f "$p" ] || continue',
  "    v=",
  '    case "$kind" in',
  '      java) v=$("$p" -version 2>&1 | head -n 1);;',
  '      node) v=$("$p" --version 2>&1 | head -n 1);;',
  "    esac",
  `    printf '%s${TAB}found${TAB}%s${TAB}%s${TAB}%s${TAB}%s\\n' "$m" "$kind" "$value" "$p" "$v"`,
  "  done",
  "done"
].join("\n");
var WINDOWS_PROBE = [
  "$ErrorActionPreference='SilentlyContinue'",
  `$m='${MARK}'`,
  "$root=if ($env:HATO_LANGUAGE_TOOLS_HOME) { $env:HATO_LANGUAGE_TOOLS_HOME } else { Join-Path $env:LOCALAPPDATA 'Hato\\language-tools' }",
  "if ($env:HATO_MKDIR -eq '1') { New-Item -ItemType Directory -Force -Path $root -ErrorAction Stop | Out-Null }",
  "$mp=[Environment]::GetEnvironmentVariable('Path','Machine');$up=[Environment]::GetEnvironmentVariable('Path','User');$env:Path=((@($mp,$up)|Where-Object {$_}) -join ';')",
  "$jh=[Environment]::GetEnvironmentVariable('JAVA_HOME','User');if(-not $jh){$jh=[Environment]::GetEnvironmentVariable('JAVA_HOME','Machine')};if(-not $jh){$jh=$env:JAVA_HOME}",
  "function Get-FirstLine($p,$a){ $i=New-Object Diagnostics.ProcessStartInfo $p,$a;$i.UseShellExecute=$false;$i.RedirectStandardOutput=$true;$i.RedirectStandardError=$true;$i.CreateNoWindow=$true",
  "  $r=[Diagnostics.Process]::Start($i);$e=$r.StandardError.ReadToEndAsync();$o=$r.StandardOutput.ReadToEnd();$r.WaitForExit(20000)|Out-Null",
  '  (($o+"`n"+$e.Result) -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -First 1) }',
  "$out=New-Object Collections.Generic.List[string]",
  '$out.Add("$m`troot`t$root");$out.Add("$m`tuname`tWindows $env:PROCESSOR_ARCHITECTURE");$out.Add("$m`tlibc`t")',
  'foreach ($line in ("$env:HATO_PROBE" -split "`n")) {',
  '  $parts=$line -split "`t",2; if ($parts.Count -lt 2 -or -not $parts[1]) { continue }',
  "  $kind=$parts[0];$value=$parts[1];$paths=@()",
  "  if ($value.StartsWith('@/')) { $paths=@((Join-Path $root $value.Substring(2)).Replace('/','\\')) }",
  "  elseif ($value.StartsWith('$JAVA_HOME')) { if ($jh) { $paths=@(($jh+$value.Substring(10)).Replace('/','\\')) } }",
  "  elseif ([IO.Path]::IsPathRooted($value)) { $paths=@(Resolve-Path -Path $value | ForEach-Object { $_.ProviderPath }) }",
  "  else { $c=Get-Command -Name $value -CommandType Application | Select-Object -First 1; if ($c) { $paths=@($c.Source) } }",
  "  foreach ($p in $paths) {",
  "    if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { continue }",
  "    $v=''; if ($kind -eq 'java') { $v=Get-FirstLine $p '-version' } elseif ($kind -eq 'node') { $v=Get-FirstLine $p '--version' }",
  '    $out.Add("$m`tfound`t$kind`t$value`t$p`t$v")',
  "  }",
  "}",
  '[Console]::Out.Write(($out -join "`n")+"`n")'
].join("\n");
function parseProbe(stdout) {
  const probe = { root: "", os: null, arch: null, libc: "", found: /* @__PURE__ */ new Map() };
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith(MARK + TAB)) continue;
    const [, key, ...rest] = line.split(TAB);
    if (key === "root") probe.root = rest.join(TAB);
    else if (key === "libc") probe.libc = rest[0] || "";
    else if (key === "uname") {
      const [system, machine] = (rest[0] || "").trim().split(/\s+/);
      probe.os = system === "Linux" ? "linux" : system === "Darwin" ? "macos" : system === "Windows" ? "windows" : null;
      probe.arch = /^(x86_64|amd64)$/i.test(machine || "") ? "x64" : /^(arm64|aarch64)$/i.test(machine || "") ? "aarch64" : null;
    } else if (key === "found" && rest.length >= 3) {
      const [kind, value, path, ...version] = rest;
      const id = `${kind}${TAB}${value}`;
      probe.found.set(id, [...probe.found.get(id) || [], { path, version: version.join(TAB).trim() }]);
    }
  }
  if (!probe.root) throw new Error("The dependency probe did not report the tools directory");
  return probe;
}
function majorVersion(output) {
  const m = /(?:version\s+"(?:1\.)?|^v)(\d+)/.exec(output.trim());
  return m ? Number(m[1]) : null;
}
var exe = (os) => os === "windows" ? ".exe" : "";
var sep = (os) => os === "windows" ? "\\" : "/";
var toolPath = (os, root, rel) => root.replace(/[\\/]+$/, "") + sep(os) + (os === "windows" ? rel.replace(/\//g, "\\") : rel);
function javaCandidates(os, major) {
  const managed = [`@/java-${major}/bin/java${exe(os)}`, ...os === "macos" ? [`@/java-${major}/Contents/Home/bin/java`] : []];
  const system = os === "windows" ? ["Eclipse Adoptium", "Java", "Microsoft", "Zulu", "Amazon Corretto", "BellSoft"].map((v) => `C:\\Program Files\\${v}\\*\\bin\\java.exe`) : os === "macos" ? ["/opt/homebrew/opt/openjdk/bin/java", "/usr/local/opt/openjdk/bin/java", "/Library/Java/JavaVirtualMachines/*/Contents/Home/bin/java"] : ["/usr/lib/jvm/*/bin/java"];
  return [...managed, `$JAVA_HOME/bin/java${exe(os)}`, "java", ...system];
}
var NODE_MANAGED = (os) => os === "windows" ? "@/node/node.exe" : "@/node/bin/node";
var NPM_MANAGED = (os) => os === "windows" ? "@/node/node_modules/npm/bin/npm-cli.js" : "@/node/lib/node_modules/npm/bin/npm-cli.js";
function probeList(os, req) {
  const items = [["file", req.executable]];
  if (req.setup.kind === "jdtls") for (const c of javaCandidates(os, req.setup.javaMajor)) items.push(["java", c]);
  else items.push(["node", NODE_MANAGED(os)], ["node", "node"], ["file", NPM_MANAGED(os)], ["file", "npm"]);
  return items;
}
async function runProbe(io, req, create) {
  const env = { HATO_PROBE: probeList(io.os, req).map(([k, v]) => `${k}${TAB}${v}`).join("\n") };
  if (create) env.HATO_MKDIR = "1";
  const r = await io.probe(env);
  if (create && r.code === 3) throw new Error(`Could not create the language tools directory: ${(r.stderr || r.stdout).trim().slice(-400)}`);
  return parseProbe(r.stdout);
}
var first = (probe, kind, values, ok = () => true) => {
  for (const v of values) for (const f of probe.found.get(`${kind}${TAB}${v}`) || []) if (ok(f)) return f;
  return null;
};
var atLeast = (minimum) => (f) => (majorVersion(f.version) ?? 0) >= minimum;
var bestJava = (os, probe, major) => first(probe, "java", javaCandidates(os, major), atLeast(major));
var bestNode = (os, probe) => {
  const managed = first(probe, "node", [NODE_MANAGED(os)], atLeast(20));
  const npm = first(probe, "file", [NPM_MANAGED(os)]);
  if (managed && npm) return { node: managed, npm: npm.path, managed: true };
  const node = first(probe, "node", ["node"], atLeast(20)), onPath = first(probe, "file", ["npm"]);
  return node && onPath ? { node, npm: onPath.path, managed: false } : null;
};
function inspect(io, req, probe) {
  const components = [];
  if (req.setup.kind === "jdtls") {
    const java = bestJava(io.os, probe, req.setup.javaMajor);
    components.push({ label: `JDK ${req.setup.javaMajor}+ (language server)`, found: !!java, ...java ? { path: java.path, version: java.version } : {} });
  } else {
    const tools = bestNode(io.os, probe);
    const node = tools?.node || first(probe, "node", [NODE_MANAGED(io.os), "node"]);
    components.push(
      { label: "Node.js 20+", found: !!tools, ...node ? { path: node.path, version: node.version } : {} },
      { label: "npm", found: !!tools, ...tools ? { path: tools.npm } : {} }
    );
  }
  const server = first(probe, "file", [req.executable]);
  components.push({ label: req.server, found: !!server, ...server ? { path: server.path } : {} });
  return {
    ready: components.every((c) => c.found),
    executable: server?.path || null,
    components,
    supported: probe.os !== null,
    directory: probe.root
  };
}
function downloadPlatform(probe) {
  if (!probe.os || !probe.arch) throw new Error("Automatic installation supports macOS/Linux on x64 and arm64 and Windows on x64; install manually on this platform");
  if (probe.os === "windows" && probe.arch !== "x64") throw new Error("Automatic installation on Windows supports x64 only; install the runtime manually");
  if (probe.os === "linux" && probe.libc === "musl") throw new Error("Automatic runtime downloads require glibc Linux; configure an installed runtime on this machine");
  return { os: probe.os === "macos" ? "mac" : probe.os, arch: probe.arch };
}
function adoptiumUrl(major, p) {
  return `https://api.adoptium.net/v3/assets/latest/${major}/hotspot?architecture=${p.arch}&image_type=jdk&os=${p.os}&vendor=eclipse`;
}
function nodeArchiveSuffix(p) {
  if (p.os === "windows") return "win-x64.zip";
  return `${p.os === "mac" ? "darwin" : p.os}-${p.arch === "aarch64" ? "arm64" : p.arch}.tar.gz`;
}
function pickNodeArchive(shasums, suffix) {
  const matches = shasums.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).filter((p) => p.length === 2 && p[1].endsWith("-" + suffix));
  if (matches.length !== 1) throw new Error(`No matching Node.js archive (${suffix})`);
  return { file: matches[0][1], sha256: matches[0][0] };
}
var launcherJar = (names) => names.filter((n) => /^org\.eclipse\.equinox\.launcher_[^/\\]+\.jar$/.test(n)).sort().pop() || null;
var jdtlsConfig = (os, arch) => os === "windows" ? "config_win" : `config_${os === "macos" ? "mac" : "linux"}${arch === "aarch64" ? "_arm" : ""}`;
function cmdWrapper(env, argv, pathPrefix) {
  for (const v of [...Object.values(env), ...argv, ...pathPrefix ? [pathPrefix] : []]) {
    if (/[%"\r\n^&|<>!]/.test(v)) throw new Error(`Unsupported character in tool path: ${v}`);
  }
  const lines = ["@echo off", "setlocal", ...Object.entries(env).map(([k, v]) => `set "${k}=${v}"`)];
  if (pathPrefix) lines.push(`set "PATH=${pathPrefix};%PATH%"`);
  lines.push(argv.map((a) => a.startsWith("-") ? a : `"${a}"`).join(" ") + " %*");
  return lines.join("\r\n") + "\r\n";
}
var shQuote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
function shWrapper(env, argv, pathPrefix) {
  const lines = ["#!/bin/sh", ...Object.entries(env).map(([k, v]) => `export ${k}=${shQuote(v)}`)];
  if (pathPrefix) lines.push(`export PATH=${shQuote(pathPrefix)}:"$PATH"`);
  lines.push(`exec ${argv.map(shQuote).join(" ")} "$@"`);
  return lines.join("\n") + "\n";
}
function jdtlsArgv(java, launcher, config) {
  return [
    java,
    "-Declipse.application=org.eclipse.jdt.ls.core.id1",
    "-Dosgi.bundles.defaultStartLevel=4",
    "-Declipse.product=org.eclipse.jdt.ls.core.product",
    "-Dosgi.checkConfiguration=true",
    "-Xms1G",
    "--add-modules=ALL-SYSTEM",
    "--add-opens",
    "java.base/java.util=ALL-UNNAMED",
    "--add-opens",
    "java.base/java.lang=ALL-UNNAMED",
    "-jar",
    launcher,
    "-configuration",
    config
  ];
}
var parentDir = (os, path) => path.replace(/[\\/][^\\/]*$/, "");
async function checkDependencies(io, req) {
  return inspect(io, req, await runProbe(io, req, false));
}
var installs = /* @__PURE__ */ new Map();
async function installDependencies(io, req, machineId) {
  const probe = await runProbe(io, req, true);
  const key = `${machineId}|${probe.root}`;
  if (installs.has(key)) throw new Error("Another language dependency installation is running; wait for it to finish");
  const job = install(io, req, probe);
  installs.set(key, job);
  try {
    return await job;
  } finally {
    installs.delete(key);
  }
}
async function install(io, req, probe) {
  const os = io.os, platform = downloadPlatform(probe);
  const dir = await io.tools(probe.root);
  try {
    let body, metadata;
    if (req.setup.kind === "jdtls") {
      const setup = req.setup, server = `jdtls-${setup.version}`;
      let plugins = await dir.list(`${server}/plugins`);
      if (!launcherJar(plugins || [])) {
        await dir.install(server, { url: setup.url, sha256: setup.sha256, flatten: false });
        plugins = await dir.list(`${server}/plugins`);
      }
      const jar = launcherJar(plugins || []);
      if (!jar) throw new Error("The JDTLS archive has no Equinox launcher");
      const config = jdtlsConfig(os, probe.arch);
      if (!await dir.list(`${server}/${config}`)) throw new Error(`The JDTLS archive has no ${config} configuration`);
      let java = bestJava(os, probe, setup.javaMajor);
      if (!java) {
        const assets = JSON.parse(await io.fetchText(adoptiumUrl(setup.javaMajor, platform)));
        const pkg = assets?.[0]?.binary?.package;
        if (!pkg?.link || !/^[0-9a-f]{64}$/i.test(pkg.checksum || "")) throw new Error(`No JDK ${setup.javaMajor} download for ${platform.os}/${platform.arch}`);
        await dir.install(`java-${setup.javaMajor}`, { url: pkg.link, sha256: pkg.checksum, flatten: true });
        java = bestJava(os, await runProbe(io, req, false), setup.javaMajor);
        if (!java) throw new Error("The downloaded JDK did not pass its version check");
      }
      const javaHome = parentDir(os, parentDir(os, java.path));
      const argv = jdtlsArgv(java.path, toolPath(os, probe.root, `${server}/plugins/${jar}`), toolPath(os, probe.root, `${server}/${config}`));
      body = os === "windows" ? cmdWrapper({ JAVA_HOME: javaHome }, argv) : shWrapper({ JAVA_HOME: javaHome }, argv);
      metadata = { runtime: java.path, serverRoot: toolPath(os, probe.root, server) };
    } else {
      let tools = bestNode(os, probe);
      if (!tools) {
        const base = `https://nodejs.org/download/release/latest-v${req.setup.nodeMajor}.x/`;
        const archive = pickNodeArchive(await io.fetchText(base + "SHASUMS256.txt"), nodeArchiveSuffix(platform));
        await dir.install("node", { url: base + archive.file, sha256: archive.sha256, flatten: true });
        tools = bestNode(os, await runProbe(io, req, false));
        if (!tools?.managed) throw new Error("The downloaded Node.js did not pass its version check");
      }
      const prefix = toolPath(os, probe.root, "typescript");
      const npmArgs = ["install", "--prefix", prefix, "--no-audit", "--no-fund", "--ignore-scripts", ...req.setup.packages];
      const r = tools.npm.endsWith(".js") ? await io.run(tools.node.path, [tools.npm, ...npmArgs], { timeoutMs: 10 * 6e4 }) : await io.run(tools.npm, npmArgs, { timeoutMs: 10 * 6e4 });
      if (!r) throw new Error("npm could not be started");
      if (r.code !== 0) throw new Error(`npm install failed: ${(r.stderr || r.stdout).trim().slice(-2e3)}`);
      const cli = "typescript/node_modules/typescript-language-server/lib/cli.mjs";
      if (!(await dir.list("typescript/node_modules/typescript-language-server/lib"))?.includes("cli.mjs")) throw new Error("The TypeScript language server launcher is missing");
      const nodeDir = parentDir(os, tools.node.path), argv = [tools.node.path, toolPath(os, probe.root, cli)];
      body = os === "windows" ? cmdWrapper({}, argv, nodeDir) : shWrapper({}, argv, nodeDir);
      metadata = { runtime: tools.node.path, npm: tools.npm };
    }
    await dir.mkdir("bin");
    await dir.write(`${req.server}.json`, JSON.stringify(metadata), 384);
    const wrapper = `bin/${req.server}${os === "windows" ? ".cmd" : ""}`;
    await dir.write(wrapper, body, 493);
    return inspect(io, { ...req, executable: toolPath(os, probe.root, wrapper) }, await runProbe(io, { ...req, executable: toolPath(os, probe.root, wrapper) }, false));
  } finally {
    await dir.release().catch(() => {
    });
  }
}

// modules/services/language-service/src/dependencies.ts
var LanguageDependencies = class {
  constructor(ctx, servers2, selected2, publish, configured) {
    this.ctx = ctx;
    this.servers = servers2;
    this.selected = selected2;
    this.publish = publish;
    this.configured = configured;
    this.statuses = /* @__PURE__ */ new Map();
  }
  get busy() {
    return [...this.statuses.values()].some((status) => status.busy);
  }
  invalidate(serverId, workspaceId) {
    for (const [key, status] of this.statuses) if (!status.busy && (!serverId || key === `${workspaceId}|${serverId}`)) this.statuses.delete(key);
  }
  fields(server) {
    if (!server.dependencySetup) return [];
    const workspace = this.selected();
    const status = this.statuses.get(`${workspace?.id}|${server.id}`);
    const target = workspace ? `${workspace.name || workspace.id} (${workspace.machineId})` : "a selected workspace";
    const disabled = !workspace || !!status?.busy;
    return [
      {
        type: "action",
        key: "checkDependencies",
        label: "Dependencies",
        buttonLabel: status?.busy ? "Working…" : "Check dependencies",
        disabled,
        description: status?.message || (workspace ? `Check the language server and runtimes on ${target}.` : "Select a workspace to check its dependencies.")
      },
      {
        type: "action",
        key: "installDependencies",
        label: "Dependency installation",
        buttonLabel: "Install missing dependencies",
        disabled: disabled || status?.ready === true || status?.supported === false,
        description: `Install missing tools for your user on ${target}, configure this workspace, then check again. Downloads go under ${workspace && workspaceOs(this.ctx, workspace) === "windows" ? "%LOCALAPPDATA%\\Hato\\language-tools" : "~/.local/share/hato/language-tools"}; no administrator access is needed. Automatic runtime downloads support Windows (x64), macOS and glibc Linux (x64/arm64).`
      }
    ];
  }
  async action(serverId, key, workspaceId) {
    const server = this.servers().find((server2) => server2.id === serverId);
    if (!server?.dependencySetup || !["checkDependencies", "installDependencies"].includes(key)) throw new Error("Unknown dependency action");
    const id = workspaceId || this.selected()?.id;
    if (!id) throw new Error("Select a workspace first");
    const workspace = await this.ctx.modules.call("workspace", "resolve", { workspaceId: id });
    const statusKey = `${workspace.id}|${server.id}`;
    if (this.statuses.get(statusKey)?.busy) throw new Error("A dependency operation is already running for this workspace");
    const install2 = key === "installDependencies";
    this.statuses.set(statusKey, { busy: true, message: `${install2 ? "Installing missing dependencies" : "Checking dependencies"} on ${workspace.machineId}…` });
    this.publish();
    try {
      const setting = await get(this.ctx, `language-server.${server.id}.executable`, workspace);
      const executable = typeof setting?.value === "string" && setting.value.trim() ? setting.value.trim() : server.executable;
      const result = await this.run(workspace, { action: install2 ? "install" : "check", server: server.id, setup: server.dependencySetup, executable }, install2);
      if (install2) {
        if (!result.ready || !result.executable) throw new Error("Installation finished but some dependencies are still missing");
        await set(this.ctx, `workspace:${workspace.id}`, `language-server.${server.id}.executable`, result.executable);
        await this.configured(workspace, server, result.executable);
      }
      const details = result.components.map((c) => `${c.label}: ${c.found ? c.version || "found" : "missing"}`).join(" · ");
      this.statuses.set(statusKey, {
        busy: false,
        ready: result.ready,
        supported: result.supported,
        message: `${result.ready ? "Ready" : "Missing dependencies"} on ${workspace.machineId}. ${details}${!result.supported ? ". Automatic installation is unavailable on this platform; configure installed tools manually." : ""}`
      });
      return result;
    } catch (error) {
      this.statuses.set(statusKey, { busy: false, message: `${workspace.machineId}: ${errMsg(error)}` });
      throw error;
    } finally {
      this.publish();
    }
  }
  async run(workspace, request, install2) {
    const io = await this.io(workspace);
    return install2 ? installDependencies(io, request, workspace.machineId) : checkDependencies(io, request);
  }
  async io(workspace) {
    const ctx = this.ctx, os = workspaceOs(ctx, workspace), local = workspace.location === "local";
    const scope = await workspaceGrant(ctx, workspace, "process");
    const target = await targetFor(ctx, workspace);
    const cwd = workspace.rootAbsolutePath, loginShell = !local;
    const run = async (executable, args, opts = {}) => {
      const launch = local ? await prepareLaunch(ctx, scope.grant, os, { executable, args, cwd, env: opts.env }) : { executable, args, cwd, env: opts.env };
      return ctx.host.process.run(scope.grant, { target, ...launch, loginShell }, { timeoutMs: opts.timeoutMs ?? 6e4, limitBytes: 1 << 20 });
    };
    return {
      os,
      run: async (executable, args, opts) => {
        try {
          return await run(executable, args, opts);
        } catch (error) {
          if (["ENOENT", "ENOTFOUND", "ENOEXEC"].includes(error?.code)) return null;
          throw error;
        }
      },
      probe: (env) => os === "windows" ? run(local ? windowsPowerShell(ctx) : "powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", pwshScript(WINDOWS_PROBE)], { env, timeoutMs: 6e4 }) : run("/bin/sh", ["-c", POSIX_PROBE], { env, timeoutMs: 6e4 }),
      fetchText: async (url) => {
        const r = await ctx.host.net.fetch({ url, timeoutMs: 3e4, maxBytes: 4 << 20 });
        if (r.status !== 200) throw new Error(`Download metadata request failed (HTTP ${r.status}): ${url}`);
        return r.body;
      },
      tools: async (root) => {
        const grant = (await ctx.host.capabilities.request({
          kind: "fs",
          root,
          target,
          write: true,
          purpose: "Install language server dependencies (SHA-256 verified downloads) for your user"
        })).grant;
        return {
          install: async (path, a) => {
            await ctx.host.fs.installArchive(grant, path, { url: a.url, sha256: a.sha256, flatten: a.flatten });
          },
          list: async (path) => {
            try {
              return (await ctx.host.fs.list(grant, path)).entries.map((e) => e.name);
            } catch (error) {
              if (["ENOENT", "ENOTDIR"].includes(error?.code) || /no such|not found|cannot find/i.test(errMsg(error))) return null;
              throw error;
            }
          },
          mkdir: async (path) => {
            await ctx.host.fs.mkdir(grant, path);
          },
          write: async (path, text, mode) => {
            await ctx.host.fs.writeAtomic(grant, path, text, { mode, reason: "language server launcher" });
          },
          release: () => ctx.host.capabilities.release(grant)
        };
      }
    };
  }
};

// ../sdk/lsp.ts
var encoder = new TextEncoder();
var decoder = new TextDecoder();
function lspFrame(message) {
  const body = JSON.stringify(message);
  return `Content-Length: ${encoder.encode(body).length}\r
\r
${body}`;
}
function decodeBase64(text) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const result = [];
  let bits = 0, value = 0;
  for (const c of text.replace(/=+$/, "")) {
    const n = alphabet.indexOf(c);
    if (n < 0) throw new Error("Invalid base64 stream");
    value = value << 6 | n;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      result.push(value >> bits & 255);
    }
  }
  return new Uint8Array(result);
}
var LspPeer = class {
  constructor(send) {
    this.send = send;
    this.buffer = new Uint8Array(0);
    this.nextId = 1;
    this.pending = /* @__PURE__ */ new Map();
    this.writes = Promise.resolve();
    this.closed = null;
    this.onRequest = async (method) => {
      throw Object.assign(new Error(`Unsupported request: ${method}`), { code: -32601 });
    };
    this.onNotification = () => {
    };
  }
  write(message) {
    if (this.closed) return Promise.reject(this.closed);
    const next = this.writes.then(() => this.send(lspFrame(message)));
    this.writes = next.catch((e) => this.fail(e));
    return next;
  }
  feed(bytes) {
    if (this.closed) return;
    try {
      if (this.buffer.length + bytes.length > 16 * 1024 * 1024) throw new Error("LSP message exceeds 16 MiB");
      const buffer = new Uint8Array(this.buffer.length + bytes.length);
      buffer.set(this.buffer);
      buffer.set(bytes, this.buffer.length);
      this.buffer = buffer;
      while (this.buffer.length) {
        let end = -1;
        for (let i = 0; i + 3 < this.buffer.length; i++) if (this.buffer[i] === 13 && this.buffer[i + 1] === 10 && this.buffer[i + 2] === 13 && this.buffer[i + 3] === 10) {
          end = i;
          break;
        }
        if (end < 0) {
          if (this.buffer.length > 8192) throw new Error("LSP header too large");
          return;
        }
        if (end > 8192) throw new Error("LSP header too large");
        const header = decoder.decode(this.buffer.slice(0, end));
        const lengths = [...header.matchAll(/^Content-Length:\s*(\d+)\s*$/gim)];
        if (lengths.length !== 1) throw new Error("Invalid LSP Content-Length");
        const length = Number(lengths[0][1]);
        if (length > 16 * 1024 * 1024) throw new Error("LSP message exceeds 16 MiB");
        if (this.buffer.length < end + 4 + length) return;
        const message = JSON.parse(decoder.decode(this.buffer.slice(end + 4, end + 4 + length)));
        this.buffer = this.buffer.slice(end + 4 + length);
        this.handle(message);
      }
    } catch (error) {
      this.fail(error);
    }
  }
  handle(message) {
    if (message?.jsonrpc !== "2.0") throw new Error("Invalid LSP response");
    if (typeof message.method === "string") {
      if (message.id != null) {
        void Promise.resolve().then(() => this.onRequest(message.method, message.params)).then(
          (result) => this.write({ jsonrpc: "2.0", id: message.id, result: result ?? null }),
          (error) => this.write({ jsonrpc: "2.0", id: message.id, error: { code: typeof error.code === "number" ? error.code : -32603, message: String(error.message || error) } })
        ).catch(() => {
        });
      } else this.onNotification(message.method, message.params);
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(message.error.message || "LSP request failed"));
    else pending.resolve(message.result);
  }
  request(method, params, timeoutMs = 3e4) {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
        void this.notify("$/cancelRequest", { id }).catch(() => {
        });
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      void this.write({ jsonrpc: "2.0", id, method, params }).catch((error) => this.fail(error));
    });
  }
  notify(method, params) {
    return this.write({ jsonrpc: "2.0", method, params });
  }
  fail(reason) {
    if (this.closed) return;
    this.closed = reason instanceof Error ? reason : new Error(String(reason));
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(this.closed);
    }
    this.pending.clear();
    this.buffer = new Uint8Array(0);
  }
  get alive() {
    return !this.closed;
  }
};
var SEMANTIC_TYPES = [
  "namespace",
  "type",
  "class",
  "enum",
  "interface",
  "struct",
  "typeParameter",
  "parameter",
  "variable",
  "property",
  "enumMember",
  "event",
  "function",
  "method",
  "macro",
  "keyword",
  "modifier",
  "comment",
  "string",
  "number",
  "regexp",
  "operator",
  "decorator"
];
function semanticNames(result, legend, text) {
  const data = result?.data, types = legend?.tokenTypes;
  if (!Array.isArray(data) || !Array.isArray(types)) return {};
  const lines = text.split("\n"), out = /* @__PURE__ */ new Map();
  let line = 0, start2 = 0;
  for (let i = 0; i + 4 < data.length; i += 5) {
    const [dl, ds, length, type] = [data[i], data[i + 1], data[i + 2], data[i + 3]].map(Number);
    if (![dl, ds, length, type].every(Number.isInteger)) break;
    line += dl;
    start2 = dl ? ds : start2 + ds;
    const kind = types[type];
    if (typeof kind !== "string" || length < 1 || length > 128) continue;
    const name = lines[line]?.slice(start2, start2 + length);
    if (!name || !/^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(name)) continue;
    const seen = out.get(name);
    out.set(name, seen === void 0 || seen === kind ? kind : null);
    if (out.size > 5e3) break;
  }
  return Object.fromEntries([...out].filter((entry) => entry[1] !== null));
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
  const publish = (error = null) => {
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
        publish();
      } catch (e) {
        publish(e instanceof Error ? e.message : String(e));
      }
      if (options.invalidate !== false) ctx.ui.invalidate();
    });
  });
  if (options.action) ctx.events.on("settings.action", (event) => {
    if (event?.module !== ctx.moduleId) return;
    const run = async () => {
      try {
        const section = getSections().find((s) => s.key === event.section);
        const field = section?.fields.find((f) => f.key === event.key);
        if (!field || field.type !== "action" || field.disabled) throw new Error("Action is not available");
        await options.action(section.key, field.key);
        publish();
      } catch (error) {
        publish(error instanceof Error ? error.message : String(error));
      }
      if (options.invalidate !== false) ctx.ui.invalidate();
    };
    void run();
  });
  if (options.reset) ctx.events.on("settings.reset", (event) => {
    if (event?.module !== ctx.moduleId || !options.reset) return;
    queue = queue.then(async () => {
      try {
        await options.reset.run();
        publish();
      } catch (e) {
        publish(e instanceof Error ? e.message : String(e));
      }
      if (options.invalidate !== false) ctx.ui.invalidate();
    });
  });
  publish();
  return publish;
}

// modules/services/language-service/src/index.ts
var languages = [];
var publishSettings = (_error) => {
};
var sessions = /* @__PURE__ */ new Map();
var sessionUse = /* @__PURE__ */ new Map();
var retiring = /* @__PURE__ */ new Map();
var access = 0;
var warmSessions = 3;
var evictionQueue = Promise.resolve();
var paths = /* @__PURE__ */ new Map();
var statuses = /* @__PURE__ */ new Map();
function sessionKey(d, server) {
  return `${d.machineId}|${d.rootAbsolutePath}|${server.id}`;
}
function report(ctx, d, server, update) {
  const key = sessionKey(d, server);
  const next = { serverId: server.id, workspaceId: d.id, machineId: d.machineId, ...statuses.get(key), ...update };
  statuses.set(key, next);
  ctx.events.emit("language-service.status", next);
}
async function configuredServer(ctx, d, server) {
  const stored = await get(ctx, `language-server.${server.id}.project`, d);
  const config = projectConfiguration(server, stored?.value);
  return { config, server: projectServer(server, config, d.rootAbsolutePath) };
}
var selected = null;
var refreshVersion = 0;
var stopped = false;
var dependencies = null;
var mcp = null;
function servers() {
  return [...new Map(languages.filter((l) => l.server).map((l) => [l.server.id, l.server])).values()];
}
function sections(ctx) {
  const hintOs = selected ? workspaceOs(ctx, selected) : hostOs(ctx);
  return [{ key: "language-service", title: "Language server cache", group: "Languages", fields: [
    {
      key: "warmSessions",
      label: "Keep recent servers running",
      type: "select",
      value: String(warmSessions),
      options: [1, 2, 3, 5].map((n) => ({ value: String(n), label: `${n} ${n === 1 ? "server" : "servers"}` })),
      description: "Reuse language servers and their indexes when switching workspaces. Closed servers retain their on-disk cache."
    }
  ] }, ...servers().map((server) => ({ key: server.id, title: server.id, group: "Languages", fields: [
    {
      key: "executable",
      label: "Language server executable",
      type: "text",
      value: paths.get(server.id) || server.executable,
      description: `${selected && selected.location !== "local" ? "Remote" : "Local"} executable for this workspace. Press Enter to apply. ${installHintFor(server, hintOs)}`
    },
    ...dependencies?.fields(server) || []
  ] }))];
}
async function dispose(ctx, session) {
  session.closing = true;
  await session.queue.catch(() => {
  });
  if (session.initialized && session.peer.alive) {
    try {
      await session.peer.request("shutdown", null, 1e4);
      await session.peer.notify("exit");
    } catch {
    }
  }
  session.peer.fail("Language server stopped");
  await Promise.all(session.subscriptions.map((sub) => sub.close().catch(() => {
  })));
  await ctx.host.process.terminate(session.handle).catch(() => {
  });
  await ctx.host.resources.release(session.handle).catch(() => {
  });
}
async function stopSessions(ctx) {
  const previous = [...sessions.values()];
  sessions.clear();
  sessionUse.clear();
  await Promise.all([...previous.map((p) => p.then((s) => dispose(ctx, s)).catch(() => {
  })), ...retiring.values()]);
}
function trimSessions(ctx, keep) {
  const trim = evictionQueue.catch(() => {
  }).then(async () => {
    while (!stopped && sessions.size > warmSessions) {
      const victim = [...sessions.keys()].filter((key) => key !== keep).sort((a, b) => (sessionUse.get(a) || 0) - (sessionUse.get(b) || 0))[0];
      if (!victim) return;
      const pending = sessions.get(victim);
      sessions.delete(victim);
      sessionUse.delete(victim);
      const closing = pending.then(async (s) => {
        await dispose(ctx, s);
        report(ctx, s.workspace, s.server, { phase: "idle", message: "Index cached on disk; server will resume on demand" });
      }).catch(() => {
      });
      retiring.set(victim, closing);
      await closing;
      if (retiring.get(victim) === closing) retiring.delete(victim);
    }
  });
  evictionQueue = trim;
  return trim;
}
async function refresh(ctx) {
  const mine = ++refreshVersion;
  const next = languageDefinitions((await ctx.host.plugins.list()).plugins);
  if (mine !== refreshVersion || stopped) return;
  const changed = JSON.stringify(next) !== JSON.stringify(languages);
  languages = next;
  paths.clear();
  for (const server of servers()) {
    const setting = await get(ctx, `language-server.${server.id}.executable`, selected);
    if (mine !== refreshVersion || stopped) return;
    if (typeof setting?.value === "string" && setting.value) paths.set(server.id, setting.value);
  }
  if (changed) {
    dependencies?.invalidate();
    await stopSessions(ctx);
  }
  publishSettings();
  ctx.events.emit("language-service.changed", {});
}
function configValue(settings, section) {
  if (!section) return settings;
  return section.split(".").reduce((value, key) => value?.[key], settings) ?? null;
}
var bundleKey = (server) => `language-server.${server.id}.bundles`;
async function extraBundles(ctx, d, server) {
  const stored = await get(ctx, bundleKey(server), d);
  return Array.isArray(stored?.value) ? stored.value.filter((p) => typeof p === "string") : [];
}
async function start(ctx, d, server, key) {
  const configured = await configuredServer(ctx, d, server);
  if (!configured.config.enabled) {
    report(ctx, d, server, { phase: "disabled", message: "Disabled for this workspace" });
    throw new Error(`${server.id} is disabled for this workspace`);
  }
  server = configured.server;
  const bundles = await extraBundles(ctx, d, server);
  if (bundles.length) server = { ...server, initializationOptions: {
    ...server.initializationOptions,
    bundles: [...Array.isArray(server.initializationOptions?.bundles) ? server.initializationOptions.bundles : [], ...bundles]
  } };
  report(ctx, d, server, { phase: "starting", message: "Starting language server…", capabilities: {}, diagnostics: 0, log: [], importError: null });
  const executableSetting = await get(ctx, `language-server.${server.id}.executable`, d);
  const executable = typeof executableSetting?.value === "string" && executableSetting.value.trim() ? executableSetting.value.trim() : server.executable;
  const grant = await workspaceGrant(ctx, d, "process");
  let handle;
  try {
    const data = server.args.some((arg) => arg.includes("$SERVER_DATA")) ? await serverData(ctx, d, server.id, grant.grant) : "";
    if (data) report(ctx, d, server, { dataDirectory: data });
    const args = server.args.map((arg) => arg.replace(/\$WORKSPACE/g, d.rootAbsolutePath).replace(/\$SERVER_DATA/g, data));
    const launch = await prepareLaunch(ctx, grant.grant, workspaceOs(ctx, d), { executable, args, cwd: d.rootAbsolutePath });
    handle = (await ctx.host.process.spawn(grant.grant, {
      target: await targetFor(ctx, d),
      executable: launch.executable,
      args: launch.args,
      cwd: d.rootAbsolutePath,
      ...launch.env ? { env: launch.env } : {},
      loginShell: d.location !== "local"
    })).handle;
  } catch (error) {
    throw new Error(`${server.id} on ${d.machineId}: ${errMsg(error)}. ${installHintFor(server, workspaceOs(ctx, d))}`);
  }
  const peer = new LspPeer((frame) => ctx.host.process.write(handle, frame));
  const s = { key, workspace: d, server, handle, peer, subscriptions: [], documents: /* @__PURE__ */ new Map(), closing: false, initialized: false, capabilities: {}, queue: Promise.resolve(), stderr: "" };
  peer.onRequest = async (method, params) => {
    if (method === "workspace/configuration") return (params?.items || []).map((item) => configValue(server.settings || {}, item.section));
    if (method === "workspace/workspaceFolders") return [{ uri: documentUri(d.rootAbsolutePath, ".hato-root").replace(/\/\.hato-root$/, ""), name: d.name }];
    if (method === "client/registerCapability") {
      const names = { "textDocument/definition": "definitionProvider", "textDocument/documentSymbol": "documentSymbolProvider", "textDocument/hover": "hoverProvider", "textDocument/completion": "completionProvider", "textDocument/semanticTokens": "semanticTokensProvider" };
      for (const r of params?.registrations || []) if (names[r.method]) s.capabilities[names[r.method]] = r.registerOptions || true;
      report(ctx, d, server, { capabilities: s.capabilities });
      return null;
    }
    if (["client/unregisterCapability", "window/workDoneProgress/create"].includes(method)) return null;
    if (method === "workspace/applyEdit") return { applied: false, failureReason: "Workspace edits are not enabled" };
    throw Object.assign(new Error(`Unsupported server request: ${method}`), { code: -32601 });
  };
  const diagnostics = /* @__PURE__ */ new Map();
  const buildProblems = /* @__PURE__ */ new Map();
  peer.onNotification = (method, params) => {
    if (method === "textDocument/publishDiagnostics") {
      diagnostics.set(params.uri, Array.isArray(params.diagnostics) ? params.diagnostics.length : 0);
      const file = decodeURIComponent(String(params.uri || "").split("/").pop() || "");
      if (server.buildFiles?.includes(file)) {
        const errors = (Array.isArray(params.diagnostics) ? params.diagnostics : []).filter((x) => x?.severity === 1).map((x) => `${workspacePath(d.rootAbsolutePath, params.uri) || file}:${(x.range?.start?.line ?? 0) + 1}: ${String(x.message).split("\n")[0].slice(0, 300)}`);
        if (errors.length) buildProblems.set(params.uri, errors);
        else buildProblems.delete(params.uri);
      }
      const problems = [...buildProblems.values()].flat().slice(0, 50);
      report(ctx, d, server, {
        diagnostics: [...diagnostics.values()].reduce((a, b) => a + b, 0),
        buildProblems: problems,
        ...statuses.get(key)?.importError ? {} : problems.length ? { phase: "error", message: `Build problems: ${problems[0]}${problems.length > 1 ? ` (+${problems.length - 1} more)` : ""}` } : statuses.get(key)?.buildProblems?.length ? { phase: "ready", message: "Build problems resolved" } : {}
      });
    } else if (method === "$/progress") {
      const value = params?.value;
      if ((value?.kind === "begin" || value?.kind === "report") && !statuses.get(key)?.importError) report(ctx, d, server, { phase: "indexing", message: value.message || value.title || "Indexing project…" });
      else if (value?.kind === "end" && !statuses.get(key)?.importError) report(ctx, d, server, { phase: "ready", message: value.message || "Ready" });
    } else if (["language/status", "window/showMessage", "window/logMessage"].includes(method)) {
      const message = String(params?.message || "").slice(-2e3);
      const log = [...statuses.get(key)?.log || [], message].slice(-30);
      const phase = method === "language/status" ? params?.type === "Started" ? "ready" : params?.type === "Error" ? "error" : "indexing" : void 0;
      const failed = params?.type === 1 || method === "language/status" && params?.type === "Error";
      const importError = failed ? message : statuses.get(key)?.importError;
      report(ctx, d, server, { log, ...importError ? { phase: "error", importError, message: importError.split("\n")[0] } : phase ? { phase, message } : {} });
    }
  };
  try {
    s.subscriptions.push(await ctx.host.streams.listen(handle, { channel: "stdout", encoding: "base64" }, (chunk) => {
      try {
        peer.feed(decodeBase64(chunk));
      } catch (error) {
        peer.fail(error);
      }
    }, (error) => {
      if (s.closing) return;
      const message = error ? errMsg(error) : `${server.id} exited. ${s.stderr.slice(-1500)}`;
      peer.fail(message);
      report(ctx, d, server, { phase: "error", message });
    }));
    s.subscriptions.push(await ctx.host.streams.listen(handle, { channel: "stderr" }, (chunk) => {
      s.stderr = (s.stderr + chunk).slice(-4e3);
    }));
    const rootUri = documentUri(d.rootAbsolutePath, ".hato-root").replace(/\/\.hato-root$/, "");
    const initialized = await peer.request("initialize", {
      processId: null,
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: d.name }],
      clientInfo: { name: "Hato", version: "0.1.0" },
      capabilities: {
        window: { workDoneProgress: true },
        general: { positionEncodings: ["utf-16"] },
        workspace: { configuration: true, workspaceFolders: true, symbol: { dynamicRegistration: false } },
        textDocument: {
          definition: { linkSupport: true },
          hover: { contentFormat: ["markdown", "plaintext"] },
          completion: { completionItem: {
            snippetSupport: false,
            documentationFormat: ["markdown", "plaintext"],
            labelDetailsSupport: true,
            resolveSupport: { properties: ["documentation", "detail", "additionalTextEdits"] }
          } },
          signatureHelp: { contextSupport: true, signatureInformation: { documentationFormat: ["markdown", "plaintext"], activeParameterSupport: true, parameterInformation: { labelOffsetSupport: true } } },
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          semanticTokens: { dynamicRegistration: false, requests: { full: true }, formats: ["relative"], tokenTypes: SEMANTIC_TYPES, tokenModifiers: [], overlappingTokenSupport: false, multilineTokenSupport: false },
          publishDiagnostics: {},
          synchronization: { dynamicRegistration: false, didSave: true }
        }
      },
      initializationOptions: { ...server.initializationOptions, ...server.projectSettings?.initializationSettings ? { workspaceFolders: [rootUri] } : {} }
    }, 12e4);
    s.capabilities = initialized?.capabilities || {};
    if (s.capabilities.positionEncoding && s.capabilities.positionEncoding !== "utf-16") throw new Error("Server selected an unsupported position encoding");
    s.initialized = true;
    await peer.notify("initialized", {});
    await peer.notify("workspace/didChangeConfiguration", { settings: server.settings || {} });
    report(ctx, d, server, { ...!statuses.get(key)?.importError ? { phase: "ready", message: "Connected; project import may still be running" } : {}, capabilities: s.capabilities });
    return s;
  } catch (error) {
    await dispose(ctx, s);
    throw new Error(`${server.id}: ${errMsg(error)}. ${s.stderr.slice(-1500)} ${installHintFor(server, workspaceOs(ctx, d))}`);
  }
}
async function sessionFor(ctx, d, server) {
  const key = `${d.machineId}|${d.rootAbsolutePath}|${server.id}`;
  await retiring.get(key);
  sessionUse.set(key, ++access);
  let pending = sessions.get(key);
  if (pending) {
    const existing = await pending;
    if (existing.peer.alive) return existing;
    sessions.delete(key);
    await dispose(ctx, existing);
    pending = void 0;
  }
  if (!pending) {
    pending = start(ctx, d, server, key).catch((error) => {
      if (statuses.get(key)?.phase !== "disabled") report(ctx, d, server, { phase: "error", message: errMsg(error) });
      throw error;
    });
    sessions.set(key, pending);
    pending.catch(() => {
      if (sessions.get(key) === pending) sessions.delete(key);
    });
  }
  const session = await pending;
  void trimSessions(ctx, key).catch((e) => ctx.log.warn("language server cache", errMsg(e)));
  return session;
}
async function synchronize(s, path, text) {
  const language = languageForPath(languages, path);
  if (language?.server?.id !== s.server.id) return;
  const uri = documentUri(s.workspace.rootAbsolutePath, path);
  const old = s.documents.get(uri);
  if (!old) {
    await s.peer.notify("textDocument/didOpen", { textDocument: { uri, languageId: language.id, version: 1, text } });
    s.documents.set(uri, { text, version: 1 });
  } else if (old.text !== text) {
    const sync = s.capabilities.textDocumentSync;
    const kind = typeof sync === "number" ? sync : sync?.change;
    if (kind === 0) throw new Error("Language server does not accept unsaved changes");
    const change = { text };
    if (kind === 2) {
      const lines = old.text.split("\n");
      change.range = { start: { line: 0, character: 0 }, end: { line: lines.length - 1, character: lines[lines.length - 1].length } };
      change.rangeLength = old.text.length;
    }
    await s.peer.notify("textDocument/didChange", { textDocument: { uri, version: old.version + 1 }, contentChanges: [change] });
    s.documents.set(uri, { text, version: old.version + 1 });
  }
}
async function documentRequest(ctx, a, method, capability, map) {
  if (typeof a.text !== "string") throw new Error("Document text is required");
  const path = relativeFile(String(a.path));
  const lang = languageForPath(languages, path);
  if (!lang?.server) return null;
  const d = await ctx.modules.call("workspace", "resolve", { workspaceId: a.workspaceId });
  const s = await sessionFor(ctx, d, lang.server);
  const synced = s.queue.catch(() => {
  }).then(async () => {
    const documents = (Array.isArray(a.documents) ? a.documents : []).filter((doc) => typeof doc.text === "string").map((doc) => ({ path: relativeFile(doc.path), text: doc.text }));
    const keep = /* @__PURE__ */ new Set([documentUri(d.rootAbsolutePath, path), ...documents.map((doc) => documentUri(d.rootAbsolutePath, doc.path))]);
    for (const uri2 of s.documents.keys()) if (!keep.has(uri2)) {
      await s.peer.notify("textDocument/didClose", { textDocument: { uri: uri2 } });
      s.documents.delete(uri2);
    }
    for (const doc of documents) await synchronize(s, doc.path, doc.text);
    await synchronize(s, path, a.text);
    if (!method) return { status: { ...statuses.get(s.key) } };
    if (capability && !s.capabilities[capability]) return { status: null };
    const uri = documentUri(d.rootAbsolutePath, path);
    return { answer: s.peer.request(method, { textDocument: { uri }, ...a.position ? { position: a.position } : {}, ...a.context ? { context: a.context } : {} }, 6e4) };
  });
  s.queue = synced;
  const step = await synced;
  if (!step.answer) return step.status;
  const result = await step.answer;
  return map ? map(result, s) : result;
}
var mod = {
  id: "language-service",
  moduleApiVersion: 1,
  async activate(ctx) {
    stopped = false;
    const cache = await get(ctx, "language-service.warmSessions", null);
    warmSessions = [1, 2, 3, 5].includes(Number(cache?.value)) ? Number(cache.value) : 3;
    selected = ctx.state.get("workspace.selected") || null;
    dependencies = new LanguageDependencies(ctx, servers, () => selected, () => publishSettings(), async (workspace, server, executable) => {
      const key = `${workspace.machineId}|${workspace.rootAbsolutePath}|${server.id}`;
      const session = sessions.get(key);
      if (session) {
        sessions.delete(key);
        await session.then((s) => dispose(ctx, s)).catch(() => {
        });
      }
      if (selected?.id === workspace.id) paths.set(server.id, executable);
      ctx.events.emit("language-service.changed", { workspaceId: workspace.id });
    });
    publishSettings = exportSettings(ctx, () => sections(ctx), async (section, key, value) => {
      if (section === "language-service" && key === "warmSessions") {
        const limit = Number(value);
        if (typeof value !== "string" || ![1, 2, 3, 5].includes(limit)) throw new Error("Choose a valid server cache size");
        await set(ctx, "user", "language-service.warmSessions", limit);
        warmSessions = limit;
        const recent = [...sessions.keys()].sort((a, b) => (sessionUse.get(b) || 0) - (sessionUse.get(a) || 0))[0] || "";
        await trimSessions(ctx, recent);
        return;
      }
      if (dependencies?.busy) throw new Error("Wait for dependency setup to finish before changing the executable");
      if (key !== "executable" || typeof value !== "string" || !value.trim() || /[\r\n\0]/.test(value)) throw new Error("Enter an executable path or command name");
      if (!servers().some((s) => s.id === section)) throw new Error("Language server is no longer available");
      await set(ctx, selected ? `workspace:${selected.id}` : "user", `language-server.${section}.executable`, value.trim());
      paths.set(section, value.trim());
      dependencies?.invalidate(section, selected?.id);
      await stopSessions(ctx);
      ctx.events.emit("language-service.changed", { workspaceId: selected?.id });
    }, { invalidate: false, action: async (section, key) => {
      await dependencies.action(section, key);
    } });
    mcp = exportMcpTools(ctx, "Language services", [
      ...[["project_get", "project.get", true], ["project_update", "project.set", false], ["server_restart", "restart", false], ["index_rebuild", "reindex", false], ["workspace_symbols", "workspaceSymbols", true], ["server_logs", "logs", true]].map(([name, method, readOnly]) => ({
        name: String(name),
        description: `Language services: ${String(name).replace(/_/g, " ")} in this agent's authenticated workspace. project_update accepts config (enabled, values and additional settings); project_get returns its schema.`,
        inputSchema: { type: "object", properties: { serverId: { type: "string" }, query: { type: "string", maxLength: 200 }, config: { type: "object" } }, required: ["serverId"], additionalProperties: false },
        annotations: { readOnlyHint: !!readOnly, destructiveHint: false },
        timeoutMs: 175e3,
        handler: async (args, scope) => {
          const d = await ctx.modules.call("workspace", "resolve", { workspaceId: scope.workspaceId });
          if (d.machineId !== scope.machineId) throw new Error("MCP workspace machine does not match its authenticated scope");
          if (method === "project.set" && (!args.config || typeof args.config !== "object")) throw new Error("config is required; read project_get first");
          const result = await mod.methods[String(method)](ctx, { ...args, workspaceId: scope.workspaceId }, { caller: "language-service" });
          return result;
        }
      }))
    ]);
    await refresh(ctx);
    ctx.events.on("kernel.modules.changed", () => {
      void refresh(ctx).catch((e) => publishSettings(errMsg(e)));
    });
    ctx.state.watch("workspace.selected", (value) => {
      if (selected?.id === value?.id) return;
      selected = value || null;
      void refresh(ctx).catch((e) => publishSettings(errMsg(e)));
    });
  },
  canSwap: () => ({ ok: !dependencies?.busy && !mcp?.pending(), reason: "Language dependency installation/check is running" }),
  async deactivate(ctx) {
    stopped = true;
    refreshVersion++;
    await stopSessions(ctx);
  },
  methods: {
    health() {
      if (stopped) throw new Error("Language services stopped");
      return { ok: true, languages: languages.length };
    },
    async "dependencies.check"(_ctx, a) {
      return dependencies.action(String(a.serverId), "checkDependencies", a.workspaceId);
    },
    async "dependencies.install"(_ctx, a) {
      return dependencies.action(String(a.serverId), "installDependencies", a.workspaceId);
    },
    async describe(_ctx, a) {
      return languageForPath(languages, String(a.path));
    },
    servers() {
      return servers().map((server) => ({ id: server.id, title: server.projectSettings?.title || server.id }));
    },
    async workspaceSymbols(ctx, a) {
      if (typeof a.query !== "string" || a.query.length > 200) throw new Error("Enter a symbol query up to 200 characters");
      const d = await ctx.modules.call("workspace", "resolve", { workspaceId: a.workspaceId });
      const server = servers().find((s) => s.id === a.serverId);
      if (!server) throw new Error("Unknown server");
      if (!a.query.trim()) return [];
      const session = await sessionFor(ctx, d, server);
      const operation = session.queue.catch(() => {
      }).then(() => session.peer.request("workspace/symbol", { query: a.query }, 6e4));
      session.queue = operation;
      const result = await operation;
      return (Array.isArray(result) ? result : []).filter((s) => typeof s.name === "string" && s.location?.range && workspacePath(d.rootAbsolutePath, s.location.uri)).slice(0, 1e3).map((s) => ({ name: s.name, kind: s.kind, container: s.containerName || "", uri: s.location.uri, range: s.location.range, path: workspacePath(d.rootAbsolutePath, s.location.uri) }));
    },
    async logs(ctx, a) {
      const d = await ctx.modules.call("workspace", "resolve", { workspaceId: a.workspaceId });
      const server = servers().find((s) => s.id === a.serverId);
      if (!server) throw new Error("Unknown server");
      const status = statuses.get(sessionKey(d, server));
      if (!status?.dataDirectory) return { status, log: (status?.log || []).join("\n") };
      const grant = await workspaceGrant(ctx, d, "process");
      const python = pythonCandidates(workspaceOs(ctx, d))[0].executable;
      const result = await ctx.host.process.run(grant.grant, { target: await targetFor(ctx, d), executable: python, args: ["-c", "import pathlib,sys; p=pathlib.Path(sys.argv[1])/'.metadata/.log'; print(p.read_text(errors='replace')[-32000:] if p.is_file() else 'No index log yet')", status.dataDirectory], cwd: d.rootAbsolutePath, loginShell: d.location === "ssh" }, { timeoutMs: 3e4 });
      if (result.code !== 0) throw new Error(result.stderr || "Cannot read server log");
      return { status, log: result.stdout };
    },
    async reindex(ctx, a) {
      const d = await ctx.modules.call("workspace", "resolve", { workspaceId: a.workspaceId });
      const server = servers().find((s) => s.id === a.serverId);
      if (!server?.args.some((arg) => arg.includes("$SERVER_DATA"))) throw new Error("This server does not use a managed index; restart it instead");
      await set(ctx, `workspace:${d.id}`, `language-server.${server.id}.index`, crypto.randomUUID());
      return mod.methods.restart(ctx, a, { caller: "language-service" });
    },
    async "project.get"(ctx, a) {
      const d = await ctx.modules.call("workspace", "resolve", { workspaceId: a.workspaceId });
      const server = servers().find((s) => s.id === a.serverId);
      if (!server) throw new Error("Language server is no longer available");
      const { config } = await configuredServer(ctx, d, server);
      return { config, schema: server.projectSettings || null, status: statuses.get(sessionKey(d, server)) || { phase: config.enabled ? "idle" : "disabled", message: config.enabled ? "Open a supported source file to start" : "Disabled for this workspace", serverId: server.id, machineId: d.machineId } };
    },
    async "project.set"(ctx, a, meta) {
      const d = await ctx.modules.call("workspace", "resolve", { workspaceId: a.workspaceId });
      const server = servers().find((s) => s.id === a.serverId);
      if (!server) throw new Error("Language server is no longer available");
      const config = projectConfiguration(server, a.config);
      await set(ctx, `workspace:${d.id}`, `language-server.${server.id}.project`, config);
      const key = sessionKey(d, server), pending = sessions.get(key);
      if (pending) {
        sessions.delete(key);
        await pending.then((s) => dispose(ctx, s)).catch(() => {
        });
      }
      report(ctx, d, server, { phase: config.enabled ? "idle" : "disabled", message: config.enabled ? "Configuration saved; restarting on next request" : "Disabled for this workspace" });
      ctx.events.emit("language-service.configurationChanged", { workspaceId: d.id, serverId: server.id, enabled: config.enabled, caller: meta?.caller || null });
      return { saved: true };
    },
    async restart(ctx, a) {
      const d = await ctx.modules.call("workspace", "resolve", { workspaceId: a.workspaceId });
      const server = servers().find((s) => s.id === a.serverId);
      if (!server) throw new Error("Language server is no longer available");
      const key = sessionKey(d, server), pending = sessions.get(key);
      if (pending) {
        sessions.delete(key);
        await pending.then((s) => dispose(ctx, s)).catch(() => {
        });
      }
      await sessionFor(ctx, d, server);
      return statuses.get(key);
    },
    /** Debugger-installed extension bundles for a server in this workspace; restarts it when they change. */
    async "bundles.set"(ctx, a, meta) {
      if (meta?.caller !== "debug") throw new Error("Only the debugger can add language server bundles");
      const d = await ctx.modules.call("workspace", "resolve", { workspaceId: a.workspaceId });
      const server = servers().find((s) => s.id === a.serverId);
      if (!server) throw new Error("Language server is no longer available");
      const bundles = Array.isArray(a.bundles) ? a.bundles : [];
      if (bundles.length > 8 || !bundles.every((p) => typeof p === "string" && isAbsolutePath(p) && p.endsWith(".jar") && p.length < 1024 && !p.includes("\n")))
        throw new Error("Bundles must be absolute JAR paths");
      const current = await extraBundles(ctx, d, server);
      if (JSON.stringify(current) === JSON.stringify(bundles)) return { changed: false };
      await set(ctx, `workspace:${d.id}`, bundleKey(server), bundles);
      const key = sessionKey(d, server), pending = sessions.get(key);
      if (pending) {
        sessions.delete(key);
        await pending.then((s) => dispose(ctx, s)).catch(() => {
        });
      }
      return { changed: true };
    },
    /** Run an allowlisted `workspace/executeCommand` (see LanguageServerSpec.commands), starting the server if needed. */
    async executeCommand(ctx, a) {
      const d = await ctx.modules.call("workspace", "resolve", { workspaceId: a.workspaceId });
      const server = servers().find((s) => s.id === a.serverId);
      if (!server) throw new Error("Language server is no longer available");
      if (typeof a.command !== "string" || !server.commands?.includes(a.command)) throw new Error(`${server.id} does not allow the command ${String(a.command)}`);
      const session = await sessionFor(ctx, d, server);
      const operation = session.queue.catch(() => {
      }).then(() => session.peer.request(
        "workspace/executeCommand",
        { command: a.command, arguments: Array.isArray(a.arguments) ? a.arguments : [] },
        Number.isInteger(a.timeoutMs) ? Math.min(a.timeoutMs, 3e5) : 12e4
      ));
      session.queue = operation.catch(() => {
      });
      return operation;
    },
    async synchronize(ctx, a) {
      return documentRequest(ctx, a);
    },
    async saved(ctx, a) {
      const d = await ctx.modules.call("workspace", "resolve", { workspaceId: a.workspaceId });
      const server = languageForPath(languages, String(a.path))?.server;
      if (!server) return;
      const pending = sessions.get(sessionKey(d, server));
      if (!pending) return;
      const s = await pending;
      const operation = s.queue.catch(() => {
      }).then(async () => {
        await synchronize(s, relativeFile(a.path), a.text);
        const save = typeof s.capabilities.textDocumentSync === "object" ? s.capabilities.textDocumentSync.save : false;
        if (save) await s.peer.notify("textDocument/didSave", { textDocument: { uri: documentUri(d.rootAbsolutePath, a.path) }, ...save.includeText ? { text: a.text } : {} });
      });
      s.queue = operation;
      return operation;
    },
    async symbols(ctx, a) {
      const d = await ctx.modules.call("workspace", "resolve", { workspaceId: a.workspaceId });
      const path = relativeFile(String(a.path)), uri = documentUri(d.rootAbsolutePath, path);
      return documentSymbols(await documentRequest(ctx, a, "textDocument/documentSymbol", "documentSymbolProvider"), uri).map((s) => ({ ...s, path, uri }));
    },
    /** Identifiers in a document by semantic kind (`{EventHandler: "interface"}`), or {} without support. */
    async semanticNames(ctx, a) {
      return await documentRequest(
        ctx,
        a,
        "textDocument/semanticTokens/full",
        "semanticTokensProvider",
        (result, s) => semanticNames(result, s.capabilities.semanticTokensProvider?.legend, a.text)
      ) || {};
    },
    async hover(ctx, a) {
      if (!validPosition(a.position)) throw new Error("Invalid hover position");
      return documentRequest(ctx, a, "textDocument/hover", "hoverProvider");
    },
    async completions(ctx, a) {
      if (!validPosition(a.position)) throw new Error("Invalid completion position");
      return await documentRequest(ctx, a, "textDocument/completion", "completionProvider") || [];
    },
    async signatureHelp(ctx, a) {
      if (!validPosition(a.position)) throw new Error("Invalid signature position");
      return documentRequest(ctx, a, "textDocument/signatureHelp", "signatureHelpProvider");
    },
    /** Resolve an accepted completion item (details and additionalTextEdits such as imports). */
    async resolveCompletion(ctx, a) {
      if (!a.item || typeof a.item !== "object") throw new Error("A completion item is required");
      const path = relativeFile(String(a.path));
      const lang = languageForPath(languages, path);
      if (!lang?.server) return a.item;
      const d = await ctx.modules.call("workspace", "resolve", { workspaceId: a.workspaceId });
      const pending = sessions.get(sessionKey(d, lang.server));
      if (!pending) return a.item;
      const s = await pending;
      if (!s.capabilities.completionProvider?.resolveProvider) return a.item;
      const sent = s.queue.catch(() => {
      }).then(() => ({ answer: s.peer.request("completionItem/resolve", a.item, 3e4) }));
      s.queue = sent;
      return (await sent).answer;
    },
    async definitions(ctx, a) {
      if (typeof a.text !== "string" || !validPosition(a.position)) throw new Error("Definition requires text and a UTF-16 position");
      return definitionLinks(await documentRequest(ctx, a, "textDocument/definition", "definitionProvider"));
    }
  }
};
var index_default = mod;
export {
  index_default as default
};
