// Settings → Tool check: looks for the external programs and folders Hato uses on every machine that
// has a project. Settings (which has no process access) asks with `settings.checkTools` and reads
// the `projects.tools` state. Read-only: installing happens in a terminal the user can see.
import type { ModuleContext } from "@hato/sdk/types";
import { errMsg, targetFor, withWorkspace, workspaceGrant, type WorkspaceDescriptor } from "@hato/sdk/runtime";
import { pwshScript, windowsPowerShell, workspaceOs } from "@hato/sdk/platform";
import { get as scopedGet } from "@hato/sdk/scoped-settings";
import { customTool, evaluateTools, parseToolProbe, pathCheck, probeInput, toolChecks, TOOLS_POSIX, TOOLS_WINDOWS, type ToolCheck, type ToolMachine, type ToolReport } from "@hato/sdk/tools";

interface Machine { state: ToolMachine; desc: WorkspaceDescriptor; folders: { name: string; path: string }[] }
const last = new Map<string, ToolMachine>();

/** One entry per machine; its first project (or the selected workspace) is where commands run. */
async function machines(ctx: ModuleContext, describe: (project: any, ssh: any) => WorkspaceDescriptor): Promise<Machine[]> {
  const [projects, profiles, tasks] = await Promise.all([
    ctx.modules.call<any[]>("persistence", "projects.list"), ctx.modules.call<any[]>("persistence", "ssh.list"), ctx.modules.call<any[]>("persistence", "tasks.list", {})]);
  const selected: any = ctx.state.get("workspace.selected");
  const out = new Map<string, Machine>();
  for (const p of projects) {
    const ssh = p.kind === "ssh" ? profiles.find(s => s.id === p.sshProfileId) : null;
    if (p.kind === "ssh" && !ssh) continue;
    const desc = describe(p, ssh);
    const name = p.kind === "local" ? "This computer" : ssh ? (ssh.transport === "wsl" ? `WSL · ${ssh.host}` : `${ssh.user}@${ssh.host}`) : "Cloud host";
    let m = out.get(desc.machineId);
    if (!m) out.set(desc.machineId, m = { desc, folders: [], state: { os: null, busy: false, error: null, checkedAt: null, results: [], ...last.get(desc.machineId), id: desc.machineId, name, workspaceId: desc.id } });
    else if (selected?.projectId === p.id) { m.desc = desc; m.state.workspaceId = desc.id; }
    m.folders.push({ name: p.name, path: p.rootPath }, ...tasks.filter(t => t.projectId === p.id && t.worktreePath).map(t => ({ name: `${p.name} · ${t.name}`, path: t.worktreePath })));
  }
  return [...out.values()].sort((a, b) => Number(b.desc.machineId === "local") - Number(a.desc.machineId === "local") || a.state.name.localeCompare(b.state.name));
}

async function checksFor(ctx: ModuleContext, m: Machine): Promise<ToolCheck[]> {
  const { plugins } = await ctx.host.plugins.list();
  const checks = toolChecks(plugins);
  // Paths the user set by hand replace the default program.
  for (const c of checks) if (c.id.startsWith("language.")) {
    const set = await scopedGet(ctx, `language-server.${c.id.slice(9)}.executable`, m.desc);
    if (typeof set?.value === "string" && set.value.trim()) c.commands = [set.value.trim()];
  }
  const saved = await ctx.modules.call<any[]>("persistence", "acpProfiles.list");
  for (const p of saved) if (p.enabled !== false && (p.machineId === "*" || p.machineId === m.desc.machineId) && typeof p.executable === "string" && p.executable) {
    const own = checks.find(c => c.id === `agent.${p.provider}`);
    if (own) own.commands = [p.executable];
    else if (!p.provider || p.provider === "custom") checks.push(customTool("AI agents", p.name || p.executable, p.executable));
  }
  const mcps = await ctx.modules.call("persistence", "settings.get", { key: "persistent-agents.mcps" });
  for (const s of Array.isArray(mcps) ? mcps : []) if (s?.enabled !== false && s?.command && (!s.transport || s.transport === "stdio")) checks.push(customTool("MCP servers", String(s.name), String(s.command)));
  for (const f of m.folders) checks.push(pathCheck(f.name, "Project folder", f.path));
  if (m.desc.machineId === "local") for (const p of await ctx.modules.call<any[]>("persistence", "ssh.list")) {
    if (p.transport !== "wsl" && p.authRef && p.authRef !== "agent" && p.authRef !== "password") checks.push(pathCheck(`${p.user}@${p.host}`, "SSH key", p.authRef));
  }
  return [...new Map(checks.map(c => [c.id, c])).values()];
}

/** The probe needs a working directory; a project whose folder is gone must not hide the machine. */
async function probe(ctx: ModuleContext, desc: WorkspaceDescriptor, input: string) {
  return withWorkspace(ctx, desc, async () => {
    const scope = await workspaceGrant(ctx, desc, "process"), target = await targetFor(ctx, desc);
    const local = desc.location === "local", windows = workspaceOs(ctx, desc) === "windows";
    return ctx.host.process.run(scope.grant, { target, cwd: desc.rootAbsolutePath, env: { HATO_TOOLS: input }, loginShell: !local,
      ...(windows ? { executable: local ? windowsPowerShell(ctx) : "powershell.exe", args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", pwshScript(TOOLS_WINDOWS)] }
        : { executable: "/bin/sh", args: ["-c", TOOLS_POSIX] }) }, { timeoutMs: 90000, limitBytes: 1 << 20 });
  });
}

export function watchToolRequests(ctx: ModuleContext, describe: (project: any, ssh: any) => WorkspaceDescriptor) {
  let current: ToolReport = { selected: null, machines: [] };
  const publish = () => ctx.state.set("projects.tools", { selected: current.selected, machines: current.machines.map(m => ({ ...m, ...last.get(m.id) })) });
  const check = async (m: Machine) => {
    if (last.get(m.state.id)?.busy) return;
    const update = (patch: Partial<ToolMachine>) => { last.set(m.state.id, { ...(last.get(m.state.id) || m.state), workspaceId: m.state.workspaceId, name: m.state.name, ...patch }); publish(); };
    update({ busy: true, error: null });
    try {
      const checks = await checksFor(ctx, m);
      const run = await probe(ctx, m.desc, probeInput(checks));
      let found;
      try { found = parseToolProbe(run.stdout); } catch (e) { throw new Error(run.stderr.trim().slice(-300) || errMsg(e)); }
      update({ busy: false, os: found.os, checkedAt: Date.now(), results: evaluateTools(checks, found) });
    } catch (e) { update({ busy: false, error: errMsg(e) }); }
  };
  /** `{}`: the selected workspace's machine; `{ machineId }`: that one; `{ all: true }`: every machine. */
  ctx.events.on("settings.checkTools", async (a: any) => {
    try {
      const list = await machines(ctx, describe);
      const here = (ctx.state.get("workspace.selected") as any)?.machineId;
      const wanted = list.find(m => m.state.id === a?.machineId) || list.find(m => m.state.id === here) || list[0];
      current = { selected: wanted?.state.id || null, machines: list.map(m => m.state) };
      publish();
      await Promise.all((a?.all ? list : wanted ? [wanted] : []).map(check));
    } catch (e) { ctx.log.warn("tool check", errMsg(e)); }
  });
}
