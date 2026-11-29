import type { ModuleContext, SettingField } from "@hato/sdk/types";
import { errMsg, targetFor, workspaceGrant, type WorkspaceDescriptor } from "@hato/sdk/runtime";
import type { LanguageServerSpec } from "@hato/sdk/languages";
import { get as scopedGet, set as scopedSet } from "@hato/sdk/scoped-settings";
import { checkDependencies, installDependencies, POSIX_PROBE, WINDOWS_PROBE, type DependencyRequest, type DependencyResult, type InstallerIo } from "./dependency-installer";
import { prepareLaunch, pwshScript, windowsPowerShell, workspaceOs } from "@hato/sdk/platform";
interface Status { busy: boolean; message: string; ready?: boolean; supported?: boolean }
export class LanguageDependencies {
  private statuses = new Map<string, Status>();
  constructor(private ctx: ModuleContext, private servers: () => LanguageServerSpec[], private selected: () => WorkspaceDescriptor | null,
    private publish: () => void, private configured: (workspace: WorkspaceDescriptor, server: LanguageServerSpec, path: string) => Promise<void>) {}
  get busy() { return [...this.statuses.values()].some(status => status.busy); }
  invalidate(serverId?: string, workspaceId?: string) {
    for (const [key, status] of this.statuses) if (!status.busy && (!serverId || key === `${workspaceId}|${serverId}`)) this.statuses.delete(key);
  }
  fields(server: LanguageServerSpec): SettingField[] {
    if (!server.dependencySetup) return [];
    const workspace = this.selected();
    const status = this.statuses.get(`${workspace?.id}|${server.id}`);
    const target = workspace ? `${workspace.name || workspace.id} (${workspace.machineId})` : "a selected workspace";
    const disabled = !workspace || !!status?.busy;
    return [
      { type: "action", key: "checkDependencies", label: "Dependencies", buttonLabel: status?.busy ? "Working…" : "Check dependencies", disabled,
        description: status?.message || (workspace ? `Check the language server and runtimes on ${target}.` : "Select a workspace to check its dependencies.") },
      { type: "action", key: "installDependencies", label: "Dependency installation", buttonLabel: "Install missing dependencies",
        disabled: disabled || status?.ready === true || status?.supported === false,
        description: `Install missing tools for your user on ${target}, configure this workspace, then check again. Downloads go under ${workspace && workspaceOs(this.ctx, workspace) === "windows" ? "%LOCALAPPDATA%\\Hato\\language-tools" : "~/.local/share/hato/language-tools"}; no administrator access is needed. Automatic runtime downloads support Windows (x64), macOS and glibc Linux (x64/arm64).` },
    ];
  }
  async action(serverId: string, key: string, workspaceId?: string): Promise<DependencyResult> {
    const server = this.servers().find(server => server.id === serverId);
    if (!server?.dependencySetup || !["checkDependencies", "installDependencies"].includes(key)) throw new Error("Unknown dependency action");
    const id = workspaceId || this.selected()?.id;
    if (!id) throw new Error("Select a workspace first");
    const workspace: WorkspaceDescriptor = await this.ctx.modules.call("workspace", "resolve", { workspaceId: id });
    const statusKey = `${workspace.id}|${server.id}`;
    if (this.statuses.get(statusKey)?.busy) throw new Error("A dependency operation is already running for this workspace");
    const install = key === "installDependencies";
    this.statuses.set(statusKey, { busy: true, message: `${install ? "Installing missing dependencies" : "Checking dependencies"} on ${workspace.machineId}…` });
    this.publish();
    try {
      const setting = await scopedGet(this.ctx, `language-server.${server.id}.executable`, workspace);
      const executable = typeof setting?.value === "string" && setting.value.trim() ? setting.value.trim() : server.executable;
      const result = await this.run(workspace, { action: install ? "install" : "check", server: server.id, setup: server.dependencySetup, executable }, install);
      if (install) {
        if (!result.ready || !result.executable) throw new Error("Installation finished but some dependencies are still missing");
        await scopedSet(this.ctx, `workspace:${workspace.id}`, `language-server.${server.id}.executable`, result.executable);
        await this.configured(workspace, server, result.executable);
      }
      const details = result.components.map(c => `${c.label}: ${c.found ? c.version || "found" : "missing"}`).join(" · ");
      this.statuses.set(statusKey, { busy: false, ready: result.ready, supported: result.supported,
        message: `${result.ready ? "Ready" : "Missing dependencies"} on ${workspace.machineId}. ${details}${!result.supported ? ". Automatic installation is unavailable on this platform; configure installed tools manually." : ""}` });
      return result;
    } catch (error) {
      this.statuses.set(statusKey, { busy: false, message: `${workspace.machineId}: ${errMsg(error)}` });
      throw error;
    } finally { this.publish(); }
  }
  private async run(workspace: WorkspaceDescriptor, request: DependencyRequest, install: boolean): Promise<DependencyResult> {
    const io = await this.io(workspace);
    return install ? installDependencies(io, request, workspace.machineId) : checkDependencies(io, request);
  }
  private async io(workspace: WorkspaceDescriptor): Promise<InstallerIo> {
    const ctx = this.ctx, os = workspaceOs(ctx, workspace), local = workspace.location === "local";
    const scope = await workspaceGrant(ctx, workspace, "process");
    const target = await targetFor(ctx, workspace);
    const cwd = workspace.rootAbsolutePath, loginShell = !local;
    const run = async (executable: string, args: string[], opts: { env?: Record<string, string>; timeoutMs?: number } = {}) => {
      // npm on Windows is a .cmd shim: start it as node <npm-cli.js> with the registry PATH.
      const launch = local ? await prepareLaunch(ctx, scope.grant, os, { executable, args, cwd, env: opts.env }) : { executable, args, cwd, env: opts.env };
      return ctx.host.process.run(scope.grant, { target, ...launch, loginShell }, { timeoutMs: opts.timeoutMs ?? 60000, limitBytes: 1 << 20 });
    };
    return {
      os,
      run: async (executable, args, opts) => {
        try { return await run(executable, args, opts); }
        catch (error) { if (["ENOENT", "ENOTFOUND", "ENOEXEC"].includes((error as any)?.code)) return null; throw error; }
      },
      probe: env => os === "windows"
        ? run(local ? windowsPowerShell(ctx) : "powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", pwshScript(WINDOWS_PROBE)], { env, timeoutMs: 60000 })
        : run("/bin/sh", ["-c", POSIX_PROBE], { env, timeoutMs: 60000 }),
      fetchText: async url => {
        const r = await ctx.host.net.fetch({ url, timeoutMs: 30000, maxBytes: 4 << 20 });
        if (r.status !== 200) throw new Error(`Download metadata request failed (HTTP ${r.status}): ${url}`);
        return r.body;
      },
      tools: async root => {
        const grant = (await ctx.host.capabilities.request({ kind: "fs", root, target, write: true,
          purpose: "Install language server dependencies (SHA-256 verified downloads) for your user" })).grant;
        return {
          install: async (path, a) => { await ctx.host.fs.installArchive(grant, path, { url: a.url, sha256: a.sha256, flatten: a.flatten }); },
          list: async path => {
            try { return (await ctx.host.fs.list(grant, path)).entries.map(e => e.name); }
            catch (error) { if (["ENOENT", "ENOTDIR"].includes((error as any)?.code) || /no such|not found|cannot find/i.test(errMsg(error))) return null; throw error; }
          },
          mkdir: async path => { await ctx.host.fs.mkdir(grant, path); },
          write: async (path, text, mode) => { await ctx.host.fs.writeAtomic(grant, path, text, { mode, reason: "language server launcher" }); },
          release: () => ctx.host.capabilities.release(grant),
        };
      },
    };
  }
}
