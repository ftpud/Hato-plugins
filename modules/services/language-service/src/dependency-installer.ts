// Language server dependencies (JDTLS + JDK, npm servers + Node.js) for the user on the workspace
// machine; no administrator install and no Python. Policy lives here: which programs count, the
// minimum versions, which official archive to fetch and how the server is launched. The host only
// probes programs (process scope), fetches metadata (`net.fetch`) and installs verified archives
// into a granted tools directory (`fs.installArchive`).
import type { LanguageDependencySetup } from "@hato/sdk/languages";
import type { MachineOs } from "@hato/sdk/platform";

export interface DependencyComponent { label: string; found: boolean; version?: string; path?: string }
export interface DependencyResult { ready: boolean; executable: string | null; supported: boolean; directory: string; components: DependencyComponent[] }
export interface DependencyRequest { action: "check" | "install"; server: string; setup: LanguageDependencySetup; executable: string }

/** A writable grant on the tools directory; paths are relative to it. */
export interface ToolsDir {
  install(path: string, archive: { url: string; sha256: string; flatten: boolean }): Promise<void>;
  list(path: string): Promise<string[] | null>;
  mkdir(path: string): Promise<void>;
  write(path: string, text: string, mode: number): Promise<void>;
  release(): Promise<void>;
}
export interface InstallerIo {
  os: MachineOs;
  /** Run a program on the workspace machine; `null` when it cannot start. */
  run(executable: string, args: string[], opts?: { env?: Record<string, string>; timeoutMs?: number }): Promise<{ code: number | null; stdout: string; stderr: string } | null>;
  /** The probe script (sh -c / PowerShell) with these environment variables. */
  probe(env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }>;
  fetchText(url: string): Promise<string>;
  tools(root: string): Promise<ToolsDir>;
}

const MARK = "__HATO_PROBE__";
const TAB = "\t";

// POSIX: values `@/x` are inside the tools root, `$JAVA_HOME/x` under JAVA_HOME, `/x` absolute
// (a `*` expands), anything else a name on PATH. One `found` line per existing file.
export const POSIX_PROBE = [
  'root="${HATO_LANGUAGE_TOOLS_HOME:-$HOME/.local/share/hato/language-tools}"',
  'if [ "${HATO_MKDIR:-}" = 1 ]; then mkdir -p "$root" || exit 3; fi',
  `m=${MARK}`,
  `printf '%s${TAB}root${TAB}%s\\n' "$m" "$root"`,
  `printf '%s${TAB}uname${TAB}%s\\n' "$m" "$(uname -sm 2>/dev/null)"`,
  'libc=glibc; if ldd --version 2>&1 | grep -qi musl; then libc=musl; fi',
  `printf '%s${TAB}libc${TAB}%s\\n' "$m" "$libc"`,
  `printf '%s\\n' "\${HATO_PROBE:-}" | while IFS='${TAB}' read -r kind value; do`,
  '  [ -n "$value" ] || continue',
  '  case "$value" in',
  '    @/*) p="$root/${value#@/}";;',
  "    '$JAVA_HOME'*) [ -n \"${JAVA_HOME:-}\" ] || continue; p=\"$JAVA_HOME${value#\\$JAVA_HOME}\";;",
  '    /*) p="$value";;',
  '    *) p=$(command -v -- "$value" 2>/dev/null) || continue;;',
  '  esac',
  // Globs expand without word splitting (IFS empty), so paths with spaces stay whole.
  "  case \"$p\" in *'*'*) IFS=; set -- $p; unset IFS;; *) set -- \"$p\";; esac",
  '  for p in "$@"; do',
  '    [ -f "$p" ] || continue',
  '    v=',
  '    case "$kind" in',
  '      java) v=$("$p" -version 2>&1 | head -n 1);;',
  '      node) v=$("$p" --version 2>&1 | head -n 1);;',
  '    esac',
  `    printf '%s${TAB}found${TAB}%s${TAB}%s${TAB}%s${TAB}%s\\n' "$m" "$kind" "$value" "$p" "$v"`,
  '  done',
  'done',
].join("\n");

// Windows PowerShell: same contract. PATH and JAVA_HOME come from the registry so tools installed
// after Hato started are seen; versions are read without PowerShell's native-stderr handling.
export const WINDOWS_PROBE = [
  "$ErrorActionPreference='SilentlyContinue'",
  `$m='${MARK}'`,
  "$root=if ($env:HATO_LANGUAGE_TOOLS_HOME) { $env:HATO_LANGUAGE_TOOLS_HOME } else { Join-Path $env:LOCALAPPDATA 'Hato\\language-tools' }",
  "if ($env:HATO_MKDIR -eq '1') { New-Item -ItemType Directory -Force -Path $root -ErrorAction Stop | Out-Null }",
  "$mp=[Environment]::GetEnvironmentVariable('Path','Machine');$up=[Environment]::GetEnvironmentVariable('Path','User');$env:Path=((@($mp,$up)|Where-Object {$_}) -join ';')",
  "$jh=[Environment]::GetEnvironmentVariable('JAVA_HOME','User');if(-not $jh){$jh=[Environment]::GetEnvironmentVariable('JAVA_HOME','Machine')};if(-not $jh){$jh=$env:JAVA_HOME}",
  "function Get-FirstLine($p,$a){ $i=New-Object Diagnostics.ProcessStartInfo $p,$a;$i.UseShellExecute=$false;$i.RedirectStandardOutput=$true;$i.RedirectStandardError=$true;$i.CreateNoWindow=$true",
  "  $r=[Diagnostics.Process]::Start($i);$e=$r.StandardError.ReadToEndAsync();$o=$r.StandardOutput.ReadToEnd();$r.WaitForExit(20000)|Out-Null",
  "  (($o+\"`n\"+$e.Result) -split \"`r?`n\" | Where-Object { $_.Trim() } | Select-Object -First 1) }",
  "$out=New-Object Collections.Generic.List[string]",
  "$out.Add(\"$m`troot`t$root\");$out.Add(\"$m`tuname`tWindows $env:PROCESSOR_ARCHITECTURE\");$out.Add(\"$m`tlibc`t\")",
  "foreach ($line in (\"$env:HATO_PROBE\" -split \"`n\")) {",
  "  $parts=$line -split \"`t\",2; if ($parts.Count -lt 2 -or -not $parts[1]) { continue }",
  "  $kind=$parts[0];$value=$parts[1];$paths=@()",
  "  if ($value.StartsWith('@/')) { $paths=@((Join-Path $root $value.Substring(2)).Replace('/','\\')) }",
  "  elseif ($value.StartsWith('$JAVA_HOME')) { if ($jh) { $paths=@(($jh+$value.Substring(10)).Replace('/','\\')) } }",
  "  elseif ([IO.Path]::IsPathRooted($value)) { $paths=@(Resolve-Path -Path $value | ForEach-Object { $_.ProviderPath }) }",
  "  else { $c=Get-Command -Name $value -CommandType Application | Select-Object -First 1; if ($c) { $paths=@($c.Source) } }",
  "  foreach ($p in $paths) {",
  "    if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { continue }",
  "    $v=''; if ($kind -eq 'java') { $v=Get-FirstLine $p '-version' } elseif ($kind -eq 'node') { $v=Get-FirstLine $p '--version' }",
  "    $out.Add(\"$m`tfound`t$kind`t$value`t$p`t$v\")",
  "  }",
  "}",
  "[Console]::Out.Write(($out -join \"`n\")+\"`n\")",
].join("\n");

interface Found { path: string; version: string }
export interface Probe { root: string; os: "linux" | "macos" | "windows" | null; arch: "x64" | "aarch64" | null; libc: string; found: Map<string, Found[]> }
type Kind = "java" | "node" | "file";

export function parseProbe(stdout: string): Probe {
  const probe: Probe = { root: "", os: null, arch: null, libc: "", found: new Map() };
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
      probe.found.set(id, [...(probe.found.get(id) || []), { path, version: version.join(TAB).trim() }]);
    }
  }
  if (!probe.root) throw new Error("The dependency probe did not report the tools directory");
  return probe;
}

/** Major version from `openjdk version "21.0.1"`, `java version "1.8.0"` or `v22.1.0`. */
export function majorVersion(output: string): number | null {
  const m = /(?:version\s+"(?:1\.)?|^v)(\d+)/.exec(output.trim());
  return m ? Number(m[1]) : null;
}

const exe = (os: MachineOs) => os === "windows" ? ".exe" : "";
const sep = (os: MachineOs) => os === "windows" ? "\\" : "/";
/** An absolute path under the tools root, in the machine's own form. */
export const toolPath = (os: MachineOs, root: string, rel: string) =>
  root.replace(/[\\/]+$/, "") + sep(os) + (os === "windows" ? rel.replace(/\//g, "\\") : rel);

function javaCandidates(os: MachineOs, major: number): string[] {
  const managed = [`@/java-${major}/bin/java${exe(os)}`, ...(os === "macos" ? [`@/java-${major}/Contents/Home/bin/java`] : [])];
  const system = os === "windows"
    ? ["Eclipse Adoptium", "Java", "Microsoft", "Zulu", "Amazon Corretto", "BellSoft"].map(v => `C:\\Program Files\\${v}\\*\\bin\\java.exe`)
    : os === "macos" ? ["/opt/homebrew/opt/openjdk/bin/java", "/usr/local/opt/openjdk/bin/java", "/Library/Java/JavaVirtualMachines/*/Contents/Home/bin/java"]
    : ["/usr/lib/jvm/*/bin/java"];
  return [...managed, `$JAVA_HOME/bin/java${exe(os)}`, "java", ...system];
}
const NODE_MANAGED = (os: MachineOs) => os === "windows" ? "@/node/node.exe" : "@/node/bin/node";
const NPM_MANAGED = (os: MachineOs) => os === "windows" ? "@/node/node_modules/npm/bin/npm-cli.js" : "@/node/lib/node_modules/npm/bin/npm-cli.js";

function probeList(os: MachineOs, req: DependencyRequest): [Kind, string][] {
  const items: [Kind, string][] = [["file", req.executable]];
  if (req.setup.kind === "jdtls") for (const c of javaCandidates(os, req.setup.javaMajor)) items.push(["java", c]);
  else items.push(["node", NODE_MANAGED(os)], ["node", "node"], ["file", NPM_MANAGED(os)], ["file", "npm"]);
  return items;
}

async function runProbe(io: InstallerIo, req: DependencyRequest, create: boolean): Promise<Probe> {
  const env: Record<string, string> = { HATO_PROBE: probeList(io.os, req).map(([k, v]) => `${k}${TAB}${v}`).join("\n") };
  if (create) env.HATO_MKDIR = "1";
  const r = await io.probe(env);
  if (create && r.code === 3) throw new Error(`Could not create the language tools directory: ${(r.stderr || r.stdout).trim().slice(-400)}`);
  return parseProbe(r.stdout);
}

const first = (probe: Probe, kind: Kind, values: string[], ok: (f: Found) => boolean = () => true): Found | null => {
  for (const v of values) for (const f of probe.found.get(`${kind}${TAB}${v}`) || []) if (ok(f)) return f;
  return null;
};
const atLeast = (minimum: number) => (f: Found) => (majorVersion(f.version) ?? 0) >= minimum;
const bestJava = (os: MachineOs, probe: Probe, major: number) => first(probe, "java", javaCandidates(os, major), atLeast(major));
const bestNode = (os: MachineOs, probe: Probe) => {
  const managed = first(probe, "node", [NODE_MANAGED(os)], atLeast(20));
  const npm = first(probe, "file", [NPM_MANAGED(os)]);
  if (managed && npm) return { node: managed, npm: npm.path, managed: true };
  const node = first(probe, "node", ["node"], atLeast(20)), onPath = first(probe, "file", ["npm"]);
  return node && onPath ? { node, npm: onPath.path, managed: false } : null;
};

function inspect(io: InstallerIo, req: DependencyRequest, probe: Probe): DependencyResult {
  const components: DependencyComponent[] = [];
  if (req.setup.kind === "jdtls") {
    const java = bestJava(io.os, probe, req.setup.javaMajor);
    components.push({ label: `JDK ${req.setup.javaMajor}+ (language server)`, found: !!java, ...(java ? { path: java.path, version: java.version } : {}) });
  } else {
    const tools = bestNode(io.os, probe);
    const node = tools?.node || first(probe, "node", [NODE_MANAGED(io.os), "node"]);
    components.push({ label: "Node.js 20+", found: !!tools, ...(node ? { path: node.path, version: node.version } : {}) },
      { label: "npm", found: !!tools, ...(tools ? { path: tools.npm } : {}) });
  }
  const server = first(probe, "file", [req.executable]);
  components.push({ label: req.server, found: !!server, ...(server ? { path: server.path } : {}) });
  return { ready: components.every(c => c.found), executable: server?.path || null, components,
    supported: probe.os !== null, directory: probe.root };
}

/** Where automatic downloads are available; the archive naming each vendor uses. */
function downloadPlatform(probe: Probe): { os: "linux" | "mac" | "windows"; arch: "x64" | "aarch64" } {
  if (!probe.os || !probe.arch) throw new Error("Automatic installation supports macOS/Linux on x64 and arm64 and Windows on x64; install manually on this platform");
  if (probe.os === "windows" && probe.arch !== "x64") throw new Error("Automatic installation on Windows supports x64 only; install the runtime manually");
  if (probe.os === "linux" && probe.libc === "musl") throw new Error("Automatic runtime downloads require glibc Linux; configure an installed runtime on this machine");
  return { os: probe.os === "macos" ? "mac" : probe.os, arch: probe.arch };
}

export function adoptiumUrl(major: number, p: { os: string; arch: string }): string {
  return `https://api.adoptium.net/v3/assets/latest/${major}/hotspot?architecture=${p.arch}&image_type=jdk&os=${p.os}&vendor=eclipse`;
}
export function nodeArchiveSuffix(p: { os: string; arch: string }): string {
  if (p.os === "windows") return "win-x64.zip";
  return `${p.os === "mac" ? "darwin" : p.os}-${p.arch === "aarch64" ? "arm64" : p.arch}.tar.gz`;
}
export function pickNodeArchive(shasums: string, suffix: string): { file: string; sha256: string } {
  const matches = shasums.split(/\r?\n/).map(l => l.trim().split(/\s+/)).filter(p => p.length === 2 && p[1].endsWith("-" + suffix));
  if (matches.length !== 1) throw new Error(`No matching Node.js archive (${suffix})`);
  return { file: matches[0][1], sha256: matches[0][0] };
}

/** `org.eclipse.equinox.launcher_<version>.jar` (not the platform-specific fragments). */
export const launcherJar = (names: string[]) => names.filter(n => /^org\.eclipse\.equinox\.launcher_[^/\\]+\.jar$/.test(n)).sort().pop() || null;
/** JDTLS ships one OSGi configuration per platform. */
export const jdtlsConfig = (os: MachineOs, arch: string | null) =>
  os === "windows" ? "config_win" : `config_${os === "macos" ? "mac" : "linux"}${arch === "aarch64" ? "_arm" : ""}`;

/** Batch wrapper. Paths cmd would expand or split are refused rather than escaped. */
export function cmdWrapper(env: Record<string, string>, argv: string[], pathPrefix?: string): string {
  for (const v of [...Object.values(env), ...argv, ...(pathPrefix ? [pathPrefix] : [])]) {
    if (/[%"\r\n^&|<>!]/.test(v)) throw new Error(`Unsupported character in tool path: ${v}`);
  }
  const lines = ["@echo off", "setlocal", ...Object.entries(env).map(([k, v]) => `set "${k}=${v}"`)];
  if (pathPrefix) lines.push(`set "PATH=${pathPrefix};%PATH%"`);
  lines.push(argv.map(a => a.startsWith("-") ? a : `"${a}"`).join(" ") + " %*");
  return lines.join("\r\n") + "\r\n";
}
const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
export function shWrapper(env: Record<string, string>, argv: string[], pathPrefix?: string): string {
  const lines = ["#!/bin/sh", ...Object.entries(env).map(([k, v]) => `export ${k}=${shQuote(v)}`)];
  if (pathPrefix) lines.push(`export PATH=${shQuote(pathPrefix)}:"$PATH"`);
  lines.push(`exec ${argv.map(shQuote).join(" ")} "$@"`);
  return lines.join("\n") + "\n";
}

/** The JVM options JDTLS's own launcher script passes, then the Equinox launcher directly. */
export function jdtlsArgv(java: string, launcher: string, config: string): string[] {
  return [java, "-Declipse.application=org.eclipse.jdt.ls.core.id1", "-Dosgi.bundles.defaultStartLevel=4",
    "-Declipse.product=org.eclipse.jdt.ls.core.product", "-Dosgi.checkConfiguration=true", "-Xms1G",
    "--add-modules=ALL-SYSTEM", "--add-opens", "java.base/java.util=ALL-UNNAMED", "--add-opens", "java.base/java.lang=ALL-UNNAMED",
    "-jar", launcher, "-configuration", config];
}

const parentDir = (os: MachineOs, path: string) => path.replace(/[\\/][^\\/]*$/, "");

export async function checkDependencies(io: InstallerIo, req: DependencyRequest): Promise<DependencyResult> {
  return inspect(io, req, await runProbe(io, req, false));
}

const installs = new Map<string, Promise<unknown>>();
/** Install what is missing and (re)write the server's wrapper. One installation per tools root. */
export async function installDependencies(io: InstallerIo, req: DependencyRequest, machineId: string): Promise<DependencyResult> {
  const probe = await runProbe(io, req, true);
  const key = `${machineId}|${probe.root}`;
  if (installs.has(key)) throw new Error("Another language dependency installation is running; wait for it to finish");
  const job = install(io, req, probe);
  installs.set(key, job);
  try { return await job; } finally { installs.delete(key); }
}

async function install(io: InstallerIo, req: DependencyRequest, probe: Probe): Promise<DependencyResult> {
  const os = io.os, platform = downloadPlatform(probe);
  const dir = await io.tools(probe.root);
  try {
    let body: string, metadata: Record<string, string>;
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
      if (!(await dir.list(`${server}/${config}`))) throw new Error(`The JDTLS archive has no ${config} configuration`);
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
      // Keep the chosen JDK even when the GUI or login shell has an older JAVA_HOME.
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
      const r = tools.npm.endsWith(".js") ? await io.run(tools.node.path, [tools.npm, ...npmArgs], { timeoutMs: 10 * 60_000 })
        : await io.run(tools.npm, npmArgs, { timeoutMs: 10 * 60_000 });
      if (!r) throw new Error("npm could not be started");
      if (r.code !== 0) throw new Error(`npm install failed: ${(r.stderr || r.stdout).trim().slice(-2000)}`);
      const cli = "typescript/node_modules/typescript-language-server/lib/cli.mjs";
      if (!(await dir.list("typescript/node_modules/typescript-language-server/lib"))?.includes("cli.mjs")) throw new Error("The TypeScript language server launcher is missing");
      const nodeDir = parentDir(os, tools.node.path), argv = [tools.node.path, toolPath(os, probe.root, cli)];
      body = os === "windows" ? cmdWrapper({}, argv, nodeDir) : shWrapper({}, argv, nodeDir);
      metadata = { runtime: tools.node.path, npm: tools.npm };
    }
    await dir.mkdir("bin");
    await dir.write(`${req.server}.json`, JSON.stringify(metadata), 0o600);
    const wrapper = `bin/${req.server}${os === "windows" ? ".cmd" : ""}`;
    await dir.write(wrapper, body, 0o755);
    return inspect(io, { ...req, executable: toolPath(os, probe.root, wrapper) }, await runProbe(io, { ...req, executable: toolPath(os, probe.root, wrapper) }, false));
  } finally { await dir.release().catch(() => {}); }
}
