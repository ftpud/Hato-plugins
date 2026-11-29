// Plugin-contributed blocks in the designer and run views (INC-019): colors and icons from the
// contribution, generated settings forms (secret fields masked and stored on the run machine),
// the shared status card renderer and the states of plugins that are missing or changed.
import type { UiNode } from "@hato/sdk/types";
import {
  type WorkflowBlock, type WorkflowBlockCard, type WorkflowBlockContribution, type WorkflowBlockState,
  blockCatalog, pluginBlock, pluginOfType, setWorkflowBlockContributions, workflowBlockContributions,
} from "@hato/sdk/workflows";
import { blockColor, blockIcon } from "./style";
import { S, btn, field, input, muted, text } from "./state";

const PLUGIN_COLOR = "#5b6b8c";

/** Register the run machine's contributions from the gateway catalog (palette, validation, rendering). */
export function useCatalogBlocks(catalog: any) { setWorkflowBlockContributions(Array.isArray(catalog?.blocks) ? catalog.blocks : []); }
/** Availability passed to validateWorkflow: providers, MCP servers and plugin blocks of the run machine. */
export const availableFor = (catalog: any) => catalog ? { profiles: catalog.profiles, mcps: catalog.mcps, blocks: workflowBlockContributions(), plugins: catalog.plugins || [] } : undefined;

export const colorOf = (type: string) => (blockColor as Record<string, string>)[type] || pluginBlock(type)?.color || PLUGIN_COLOR;
export const iconOf = (type: string) => blockIcon[type] || pluginBlock(type)?.iconSvg || blockIcon.workflow;

/** Why a plugin block cannot run here (missing, disabled, not on this machine) or a version warning. */
export function pluginState(b: WorkflowBlock): { level: "error" | "warn"; text: string } | undefined {
  const id = pluginOfType(b.type);
  if (!id) return undefined;
  const c = pluginBlock(b.type);
  const machine = S.catalog?.workspace?.location && S.catalog.workspace.location !== "local" ? "the workspace machine" : "this machine";
  if (!c) {
    const p = (S.catalog?.plugins || []).find((p: any) => p.id === id);
    return { level: "error", text: p && !p.enabled ? `Plugin ${id} is disabled on ${machine}. Enable it in Settings → Plugins.` : `Plugin ${id} is not installed on ${machine}.` };
  }
  if (b.pluginVersion && c.pluginVersion && b.pluginVersion !== c.pluginVersion)
    return { level: "warn", text: `Configured with ${c.plugin} ${b.pluginVersion}; ${machine} has ${c.pluginVersion}. Check the settings.` };
  return undefined;
}

/** Add block menu groups for plugin contributions, by their `group`. */
export function pluginGroups(): { title: string; items: { type: string; label: string; summary: string }[] }[] {
  const groups = new Map<string, { type: string; label: string; summary: string }[]>();
  for (const info of blockCatalog()) if (info.plugin) {
    const list = groups.get(info.plugin.group) || [];
    list.push({ type: info.type, label: info.label, summary: info.summary || info.plugin.plugin });
    groups.set(info.plugin.group, list);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([title, items]) => ({ title, items }));
}

/** Defaults for a newly added plugin block. */
export function newPluginBlock(b: WorkflowBlock) {
  const c = pluginBlock(b.type); if (!c) return;
  const config: Record<string, string | number | boolean> = {};
  for (const s of c.settings) if (s.type !== "secret" && s.default !== undefined) config[s.key] = s.default;
  if (Object.keys(config).length) b.config = config;
  if (c.pluginVersion) b.pluginVersion = c.pluginVersion;
}

/** One-line canvas detail of a plugin block. */
export function pluginDetail(b: WorkflowBlock, st?: WorkflowBlockState) {
  const state = pluginState(b);
  if (state?.level === "error") return state.text;
  if (st?.card?.status) return st.card.status;
  const c = pluginBlock(b.type);
  const first = c?.settings.find(s => s.type !== "secret" && b.config?.[s.key] !== undefined);
  return first ? `${first.label}: ${b.config![first.key]}` : c?.summary || "";
}

/** Generated settings form. Secret fields are masked and saved to the run machine, never to the definition. */
export function pluginInspector(b: WorkflowBlock): UiNode[] {
  const c = pluginBlock(b.type), out: UiNode[] = [];
  const state = pluginState(b);
  if (state) out.push({ type: "status", key: "plugin-state", level: state.level, text: state.text } as UiNode);
  if (!c) return out;
  out.push(muted("plugin-from", `From plugin ${c.plugin}${c.pluginVersion ? ` ${c.pluginVersion}` : ""} · ${c.role}`));
  const k = (f: string) => `pf:${b.id}:${f}`;
  const secrets = S.secretKeys.get(S.draft?.id || "")?.[b.id] || [];
  for (const s of c.settings) {
    const title = `${s.label}${s.required ? " *" : ""}${s.type === "template" || s.template ? " ({{input}}, {{blocks.ID.output}})" : ""}`;
    const value = b.config?.[s.key] ?? s.default;
    let node: UiNode;
    if (s.type === "boolean") node = { type: "switch", key: k(s.key), label: s.label, checked: value === true || value === "true", action: "pluginBool" } as UiNode;
    else if (s.type === "select") node = field(`pf-${s.key}`, title, { type: "select", key: k(s.key), value: String(value ?? ""), action: "pluginField",
      options: [...(s.required ? [] : [{ value: "", label: "Default" }]), ...s.options!.map(o => ({ value: o, label: o }))] } as UiNode);
    else if (s.type === "secret") {
      const set = secrets.includes(s.key), ref = `sec:${b.id}:${s.key}`;
      node = field(`pf-${s.key}`, `${title} · ${set ? "stored on the run machine" : "not set"}`, { type: "row", key: "r", gap: 6, align: "center", children: [
        { type: "textInput", key: ref, secret: true, value: "", placeholder: set ? "•••••••• (enter to replace)" : "Enter the value", changeAction: "secretText", submitAction: "secretSave", grow: true } as UiNode,
        btn("save", "Save", "secretSave", { value: ref, disabled: !S.revision, tooltip: S.revision ? "Store on the run machine" : "Save the workflow first" }),
        ...(set ? [btn("clear", "Clear", "secretClear", { value: ref, variant: "ghost" })] : []),
      ] } as UiNode);
    } else node = field(`pf-${s.key}`, title, input(k(s.key), value as any, "pluginField", { multiline: s.type === "textarea" || s.type === "template", rows: 4, ...(s.placeholder ? { placeholder: s.placeholder } : {}) }));
    out.push(node);
    if (s.description) out.push(muted(`pf-d-${s.key}`, s.description));
  }
  if (c.role === "step") out.push(field("pf-timeout", `Timeout (seconds, default ${c.timeoutSeconds ?? 1800})`, input(`f:${b.id}:timeoutSeconds`, b.timeoutSeconds, "field")));
  if (c.routes.length) out.push(muted("pf-routes", `Routes: ${c.routes.join(", ")}. Connect with Path to send each result down one of them.`));
  if (c.role === "capability") out.push(muted("pf-cap", "Connect agents to it with a Use connection; it adds the plugin's tools to their sessions."));
  if (c.role === "trigger") out.push(muted("pf-trig", "Armed when the run starts; each event the plugin fires passes to its connections."));
  return out;
}

/** Shared status card renderer: status, fields, progress, log tail and action buttons. */
export function cardView(runId: string, b: WorkflowBlock, card: WorkflowBlockCard, key: (s: string) => string): UiNode[] {
  const out: UiNode[] = [];
  const head = [card.title, card.status].filter(Boolean).join(" · ");
  if (head) out.push(text(key("card-head"), head, { weight: "semibold" }));
  if (card.progress !== undefined) out.push({ type: "progress", key: key("card-progress"), value: card.progress } as UiNode);
  if (card.fields?.length) out.push({ type: "column", key: key("card-fields"), gap: 2, children: card.fields.map((f, i) => ({ type: "row", key: `f${i}`, gap: 8, children: [
    muted("l", f.label, { wrap: false, width: 110 }), text("v", f.value, { size: "xs", selectable: true, grow: true }),
  ] } as UiNode)) } as UiNode);
  if (card.log?.length) out.push({ type: "column", key: key("card-log"), scroll: true, maxHeight: 140, style: { background: "background", borderColor: "border", borderWidth: 1, radius: 6, padding: 6 },
    children: card.log.map((line, i) => ({ type: "label", key: `l${i}`, text: line, mono: true, size: "xs", wrap: true } as UiNode)) } as UiNode);
  if (card.actions?.length) {
    const ref = (id: string) => ({ runId, blockId: b.id, actionId: id });
    const confirming = S.cardConfirm;
    out.push({ type: "row", key: key("card-actions"), gap: 6, wrap: true, align: "end", children: card.actions.map(a => {
      if (a.kind === "text") return { type: "row", key: `a-${a.id}`, gap: 4, grow: true, children: [
        { type: "textInput", key: `cact:${runId}:${b.id}:${a.id}`, placeholder: a.label, changeAction: "cardText", submitAction: "cardAction", grow: true } as UiNode,
        btn("go", a.label, "cardAction", { value: ref(a.id), variant: a.danger ? "danger" : "primary" }),
      ] } as UiNode;
      if (a.kind === "confirm" && confirming !== `${runId}:${b.id}:${a.id}`) return btn(`a-${a.id}`, a.label, "cardConfirm", { value: `${runId}:${b.id}:${a.id}`, variant: a.danger ? "danger" : "default" });
      return btn(`a-${a.id}`, a.kind === "confirm" ? `Confirm: ${a.label}` : a.label, "cardAction", { value: ref(a.id), variant: a.danger ? "danger" : "primary" });
    }) } as UiNode);
  }
  return out;
}

/** Answer controls for a plugin question: yes/no buttons or one button per choice. */
export function askButtons(runId: string, b: WorkflowBlock, st: WorkflowBlockState, key: string): UiNode | undefined {
  const ask = st.ask;
  if (!ask || ask.kind === "text") return undefined;
  const options = ask.kind === "yesno" ? ["yes", "no"] : ask.options || [];
  return { type: "row", key, gap: 6, wrap: true, children: options.map((o, i) => btn(`o${i}`, ask.kind === "yesno" ? (o === "yes" ? "Yes" : "No") : o, "answer",
    { value: { runId, blockId: b.id, pauseId: st.pauseId, answer: o }, variant: i === 0 ? "primary" : "default" })) } as UiNode;
}

export type { WorkflowBlockContribution };
