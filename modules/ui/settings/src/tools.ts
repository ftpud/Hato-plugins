// Settings → Tool check. Presentation only: the projects service runs the checks (`projects.tools`)
// and terminal-panel types the install command into a terminal on that machine.
import type { ModuleContext, UiNode, UiColor } from "@hato/sdk/types";
import type { ToolMachine, ToolReport, ToolResult } from "@hato/sdk/tools";
import { uiIcons } from "@hato/sdk/ui-icons";

const svg = (path: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;
const icons = { right: svg(`<path d="m9 6 6 6-6 6"/>`), down: svg(`<path d="m6 9 6 6 6-6"/>`), cross: svg(`<path d="M7 7l10 10M17 7 7 17"/>`) };
let machineId: string | null = null;
let problemsOnly = false;
const expanded = new Set<string>();

const report = (ctx: ModuleContext) => ctx.state.get<ToolReport>("projects.tools");
const machineOf = (ctx: ModuleContext): ToolMachine | null => { const r = report(ctx); return r?.machines.find(m => m.id === machineId) || r?.machines.find(m => m.id === r.selected) || r?.machines[0] || null; };
export const checkTools = (ctx: ModuleContext, all = false) => ctx.events.emit("settings.checkTools", { ...(machineId ? { machineId } : {}), ...(all ? { all: true } : {}) });

const label = (key: string, text: string, extra: Record<string, unknown> = {}): UiNode => ({ type: "label", key, text, ...extra } as UiNode);
const bad = (t: ToolResult) => t.status !== "ok";
const look = (t: ToolResult): { color: UiColor; icon: string; text: string } =>
  t.status === "ok" ? { color: "success", icon: uiIcons.check, text: t.version || "Ready" }
    : t.status === "missing" ? { color: t.optional ? "warning" : "danger", icon: t.optional ? uiIcons.warning : icons.cross, text: t.optional ? "Not installed (optional)" : t.group === "Folders and files" ? "Not found" : "Not installed" }
    : { color: "warning", icon: uiIcons.warning, text: t.status === "outdated" ? `${t.version} is too old` : "Not working" };

function toolRow(m: ToolMachine, t: ToolResult): UiNode {
  const s = look(t), id = `${m.id}|${t.id}`, open = expanded.has(id), offer = bad(t);
  const detail = t.detail || t.path;
  return { type: "column", key: t.id, gap: 8, style: { paddingX: 12, paddingY: 9 }, children: [
    { type: "row", key: "main", gap: 10, align: "center", children: [
      { type: "icon", key: "state", svg: s.icon, size: 15, color: s.color },
      { type: "column", key: "text", grow: true, gap: 1, minWidth: 0, children: [
        { type: "row", key: "title", gap: 8, align: "center", children: [label("name", t.name, { size: "sm", weight: "medium" }), label("purpose", t.purpose, { size: "xs", color: "muted", grow: true })] },
        ...(detail ? [label("detail", detail, { size: "xs", color: t.detail && offer ? s.color : "muted", mono: !t.detail || t.group === "Folders and files", selectable: true, wrap: true })] : []),
      ] },
      label("status", s.text, { size: "xs", color: s.color, style: { noShrink: true } }),
      ...(offer && t.command ? [
        { type: "button", key: "command", text: "Command", iconSvg: open ? icons.down : icons.right, iconSize: 12, action: "tools:expand", value: id, small: true, variant: "ghost", tooltip: open ? "Hide the install command" : "Show the install command", style: { noShrink: true } } as UiNode,
        { type: "button", key: "install", text: t.status === "outdated" ? "Update" : "Install", action: "tools:install", value: t.id, small: true, variant: t.optional ? "default" : "primary", tooltip: `Runs the command in a terminal on ${m.name}`, style: { noShrink: true } } as UiNode,
      ] : offer && t.setup ? [{ type: "button", key: "setup", text: "Set up…", action: "tools:setup", value: t.id, small: true, style: { noShrink: true } } as UiNode] : []),
    ] },
    ...(offer && t.command && open ? [{ type: "row", key: "box", gap: 8, align: "center", style: { background: "field", radius: 6, borderWidth: 1, borderColor: "border", paddingX: 10, paddingY: 6 }, children: [
      label("cmd", t.command, { size: "xs", mono: true, selectable: true, wrap: true, grow: true }),
      { type: "button", key: "copy", text: "Copy", iconSvg: uiIcons.copy, iconSize: 12, action: "", copyText: t.command, small: true, variant: "ghost", style: { noShrink: true } } as UiNode,
    ] } as UiNode] : []),
    ...(offer && !t.command && t.url ? [label("url", `Download from ${t.url}`, { size: "xs", color: "muted", selectable: true })] : []),
  ] };
}

export function toolsPage(ctx: ModuleContext): UiNode[] {
  const r = report(ctx), m = machineOf(ctx);
  const out: UiNode[] = [label("intro", "Programs, folders and key files Hato uses on each of your machines. Install opens a terminal there and runs the command.", { size: "sm", color: "muted", wrap: true })];
  if (!r) return [...out, { type: "progress", key: "loading", indeterminate: true, label: "Looking for tools…" } as UiNode];
  if (!m) return [...out, label("none", "Add a project first. Tools are checked on the machines your projects are on.", { color: "muted", wrap: true })];
  const problems = m.results.filter(bad), required = problems.filter(t => !t.optional).length, optional = problems.length - required;
  const anyBusy = r.machines.some(x => x.busy);
  out.push({ type: "row", key: "bar", gap: 8, align: "center", children: [
    { type: "select", key: "machine", value: m.id, action: "tools:machine", style: { width: 250 }, buttonStyle: { height: 32, fullWidth: true, justify: "between" },
      options: r.machines.map(x => { const n = x.results.filter(t => bad(t) && !t.optional).length; return { value: x.id, label: x.busy ? `${x.name} · checking…` : x.error ? `${x.name} · unreachable` : n ? `${x.name} · ${n} missing` : x.name }; }) } as UiNode,
    { type: "spacer", key: "gap" } as UiNode,
    { type: "switch", key: "problems", label: "Problems only", checked: problemsOnly, action: "tools:problems" } as UiNode,
    ...(r.machines.length > 1 ? [{ type: "button", key: "all", text: "Check all machines", action: "tools:all", small: true, disabled: anyBusy } as UiNode] : []),
    { type: "button", key: "again", text: m.busy ? "Checking…" : "Check again", iconSvg: uiIcons.refresh, action: "tools:check", small: true, disabled: m.busy } as UiNode,
  ] });
  if (m.error) out.push({ type: "status", key: "error", level: "error", text: `Could not check ${m.name}: ${m.error}` });
  if (!m.checkedAt) { if (m.busy) out.push({ type: "progress", key: "busy", indeterminate: true, label: `Checking ${m.name}…` } as UiNode); return out; }
  out.push({ type: "status", key: "summary", level: required ? "error" : optional ? "warn" : "success",
    text: [required ? `${required} required ${required === 1 ? "item needs" : "items need"} attention` : "Everything required is ready", ...(optional ? [`${optional} optional not ready`] : []), `${m.results.length - problems.length} ready`].join(" · ") });
  for (const group of [...new Set(m.results.map(t => t.group))]) {
    const rows = m.results.filter(t => t.group === group && (!problemsOnly || bad(t)));
    if (!rows.length) continue;
    out.push({ type: "column", key: `group:${group}`, gap: 6, children: [
      label("title", group, { size: "sm", weight: "semibold" }),
      { type: "column", key: "card", gap: 0, style: { borderWidth: 1, borderColor: "border", radius: 8 },
        children: rows.flatMap((t, i): UiNode[] => [...(i ? [{ type: "divider", key: `div:${i}` } as UiNode] : []), toolRow(m, t)]) },
    ] });
  }
  return out;
}

/** Handles `tools:*`. Returns what the settings window should do next. */
export function toolsEvent(ctx: ModuleContext, action: string, value: unknown): { close?: boolean; category?: string } {
  const m = machineOf(ctx), tool = m?.results.find(t => t.id === value);
  switch (action) {
    case "machine": machineId = String(value); if (!machineOf(ctx)?.checkedAt) checkTools(ctx); break;
    case "problems": problemsOnly = value === true; break;
    case "expand": { const id = String(value); if (!expanded.delete(id)) expanded.add(id); break; }
    case "check": checkTools(ctx); break;
    case "all": checkTools(ctx, true); break;
    case "setup": if (tool?.setup) return { category: JSON.stringify([tool.setup.module, tool.setup.section]) }; break;
    case "install":
      if (!m || !tool?.command) break;
      ctx.events.emit("settings.installTool", { workspaceId: m.workspaceId, id: tool.id, command: tool.command, language: m.os === "windows" ? "powershell" : "sh" });
      return { close: true };
  }
  return {};
}
