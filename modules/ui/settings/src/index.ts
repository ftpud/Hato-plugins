import { filterInput } from "@hato/sdk/filter-style";
import { marketNodes, marketTab, refreshMarket, loadReceipts, installPackage, updateAllPackages, managePackage, pluginBrowserAction, pluginBrowserSnapshot, restorePluginBrowser } from './marketplace';
import type { AppModule, ModuleContext, PluginInfo, SettingsExport, SettingsSection, SettingField, UiNode } from "@hato/sdk/types";
import { parseOrder, SPACER_PREFIX } from "@hato/sdk/settings-order";
import { uiTable, normalizeTableStyle } from "@hato/sdk/ui-table";
import { colorControl, hostRenders, rangeControl } from "@hato/sdk/ui-controls";
import { errMsg } from "@hato/sdk/runtime";
import { checkTools, toolsEvent, toolsPage } from "./tools";
import { initSetup, openSetup, setupEvent, setupModal, setupOpen, setupSnapshot } from "./setup";

let open = false;
let selectedCategory = "";
let query = "";
let error: string | null = null;
let providers: string[] = [];
const subscriptions = new Map<string, () => void>();
let refreshVersion = 0;
// Plugins page state.
let plugins: PluginInfo[] = [];
let rootPlugin: string | null = null;
let rootOverride: string | null = null;
let pluginBusy: string | null = null;
type PluginStatus = { level: "info" | "error" | "success" | "warn"; text: string; at: number };
let pluginStatus: PluginStatus | null = null;
/** Plugin actions that replace settings itself (Update all) swap this module's generation before
 * the caller can render its result. Carry the message through snapshot/activate and expire it so a
 * stale success is not replayed after an unrelated reload. */
function setPluginStatus(level: PluginStatus["level"], text: string) { pluginStatus = { level, text, at: Date.now() }; }
function restoredStatus(prev: any): PluginStatus | null {
  const s = prev?.pluginStatus;
  return s && typeof s.text === "string" && typeof s.at === "number" && Date.now() - s.at < 120_000 ? s : null;
}
/** Plugin whose disable failed because others depend on it (offer a cascade). */
let pendingCascade: { id: string; dependents: string } | null = null;

async function refresh(ctx: ModuleContext) {
  const version = ++refreshVersion;
  try {
    const modules = await ctx.host.modules.list();
    if (version !== refreshVersion) return;
    providers = modules.filter((m) => m.active && m.id !== ctx.moduleId).map((m) => m.id).sort();
    const list = await ctx.host.plugins.list();
    if (version !== refreshVersion) return;
    plugins = list.plugins; rootPlugin = list.root; rootOverride = list.rootOverride;
    for (const [id, stop] of subscriptions) if (!providers.includes(id)) { stop(); subscriptions.delete(id); }
    for (const id of providers) if (!subscriptions.has(id)) {
      subscriptions.set(id, ctx.state.watch(`${id}.settings`, () => ctx.ui.invalidate()));
    }
    error = null;
  } catch (e) { if (version === refreshVersion) error = errMsg(e); }
  ctx.ui.invalidate();
}

interface Category { key: string; title: string; module?: string; section?: SettingsSection; error?: string | null }
function categories(ctx: ModuleContext): Category[] {
  const result: Category[] = [{ key: "plugins", title: "Plugins" }, { key: "tools", title: "Tool check" }];
  if (ctx.host.env?.info?.().uiNodes?.includes("securityPreferences")) result.push({ key: "security", title: "Security" });
  const seen = new Set<string>();
  for (const module of providers) {
    const contribution = ctx.state.get<SettingsExport>(`${module}.settings`);
    if (!Array.isArray(contribution?.sections)) continue;
    for (const section of contribution.sections) {
      if (!section || typeof section.key !== "string" || !Array.isArray(section.fields)) continue;
      const key = JSON.stringify([module, section.key]);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ key, title: section.title || section.key, module, section, error: contribution.error });
    }
  }
  return result;
}
function categoryGroup(category: Category): string {
  if (category.section?.group) return category.section.group;
  if (category.key === "tools") return "Tools & runtime";
  if (category.key === "plugins" || category.key === "security") return "Advanced";
  if (["appearance", "typography", "tables"].includes(category.section?.key || "")) return "Appearance";
  if (["panel-sharing", "workspace-chrome"].includes(category.section?.key || "")) return "Workspace";
  if (["viewer", "git-changes", "git-panel"].includes(category.module || "")) return "Editor & Git";
  if ((category.module || "").includes("mcp")) return "AI & tools";
  return "Tools & runtime";
}
function orderEditor(field: Extract<SettingField, { type: "order" }>, key: string): UiNode {
  let items: string[];
  try { items = parseOrder(field.value, field.items.map(i => i.id), field.allowSpacers); } catch { items = field.items.map(i => i.id); }
  const button = (id: string, text: string, operation: string, index = -1, disabled = false): UiNode => ({ type: "button", key: id, text, action: `order:${operation}`, value: { field: key, index }, small: true, variant: "ghost", disabled });
  return { type: "column", key, gap: 5, border: true, padding: 10, children: [
    { type: "row", key: "heading", gap: 6, children: [{ type: "label", key: "title", text: field.label, weight: "semibold", grow: true }, ...(field.allowSpacers ? [button("add", "+ Spacer", "add")] : [])] },
    ...items.map((id, index): UiNode => ({ type: "row", key: id, gap: 5, padding: 4, children: [
      { type: "label", key: "name", text: id.startsWith(SPACER_PREFIX) ? "— Spacer —" : field.items.find(i => i.id === id)?.label || id, color: id.startsWith(SPACER_PREFIX) ? "muted" : "default", grow: true, size: "sm" },
      button("up", "↑", "up", index, index === 0), button("down", "↓", "down", index, index === items.length - 1),
      ...(id.startsWith(SPACER_PREFIX) ? [button("remove", "×", "remove", index)] : []),
    ] })),
    ...(!items.length ? [{ type: "label", key: "empty", text: "No items to arrange.", color: "muted", wrap: true, size: "xs" } as UiNode] : []),
  ] };
}
const mod: AppModule = {
  id: "settings", moduleApiVersion: 1,
  async activate(ctx, prev) {
    restorePluginBrowser(prev?.pluginBrowser);
    pluginStatus = restoredStatus(prev); pluginBusy = null;
    try { await loadReceipts(ctx); } catch { /* persistence unavailable: refresh will retry */ }
    open = !!prev?.open; query = prev?.query || "";
    ctx.events.on("settings.open", (args: any) => {
      open = true; query = ""; selectedCategory = args?.category || "plugins";
      if (selectedCategory === "plugins") marketTab("marketplace");
      void refresh(ctx);
    });
    ctx.state.watch("projects.tools", () => { if (open && selectedCategory === "tools") ctx.ui.invalidate(); });
    ctx.events.on("workspace-layout.tableStyleChanged", () => ctx.ui.invalidate());
    selectedCategory = typeof prev?.selectedCategory === "string" ? prev.selectedCategory : "";
    // Refresh disk discovery when the plugin/settings UI loads, including newly built panels.
    // This uses the existing plugin manager; no window restart or new native permission is needed.
    if(ctx.host.plugins.rescan)await ctx.host.plugins.rescan();
    ctx.events.on("kernel.modules.changed", () => { void refresh(ctx); });
    await refresh(ctx);
    await initSetup(ctx, prev);
    ctx.events.on("settings.setup", () => { openSetup(); ctx.ui.invalidate(); });
  },
  deactivate() { for (const stop of subscriptions.values()) stop(); subscriptions.clear(); },
  snapshot: () => ({ open, selectedCategory, query, pluginBrowser: pluginBrowserSnapshot(), pluginStatus, setup: setupOpen() ? setupSnapshot() : undefined }),
  methods: {
  /** User syntax color schemes: `*.json` in <sharedDir>/syntax-schemes, as raw text for
   *  workspace-layout to validate (it has no file access of its own). Read-only. */
  async syntaxSchemeFiles(ctx) {
    const dir = `${String(ctx.host.env.info().sharedDir || "").replace(/\/+$/, "")}/syntax-schemes`;
    const files: { name: string; text?: string; error?: string }[] = [];
    let grant: string | null = null;
    try {
      grant = (await ctx.host.capabilities.request({ kind: "fs", root: dir })).grant;
      const { entries } = await ctx.host.fs.list(grant, ".");
      for (const entry of entries.filter(e => e.kind === "file" && e.name.toLowerCase().endsWith(".json")).slice(0, 50)) {
        try {
          const file = await ctx.host.fs.read(grant, entry.name, 256 * 1024);
          files.push(typeof file.text === "string" && !file.truncated ? { name: entry.name, text: file.text } : { name: entry.name, error: "file is too large or not text" });
        } catch (e) { files.push({ name: entry.name, error: e instanceof Error ? e.message : String(e) }); }
      }
    } catch { /* No folder yet. */ }
    finally { if (grant) await ctx.host.capabilities.release(grant).catch(() => {}); }
    return { dir, files };
  },
  /** Reopen the first-run plugin setup (e.g. from a command or another module). */
  async setup(ctx) { openSetup(); ctx.ui.invalidate(); },
  async open(ctx, args) {
    open = true;
    if (typeof args?.module === "string" && typeof args?.section === "string") selectedCategory = JSON.stringify([args.module, args.section]);
    else if (args?.category === "plugins" || args?.category === "security" || args?.category === "tools") selectedCategory = args.category;
    if (args?.category || args?.module) query = "";
    if (selectedCategory === "tools") checkTools(ctx);
    ctx.ui.invalidate(); await refresh(ctx);
  } },
  render(ctx): UiNode {
    if (setupOpen()) return setupModal();
    if (!open) return { type: "column", key: "settings-closed", children: [] };
    const all = categories(ctx), needle = query.trim().toLowerCase();
    const list = all.filter(c => !needle || [c.title, c.section?.description, ...(c.section?.fields || []).flatMap(f => [f.label, f.description])].join(" ").toLowerCase().includes(needle));
    if (!list.length) return { type: "modal", key: "settings-modal", title: "Settings", width: 1080, closeAction: "close", style: { padding: 20, gap: 16, radius: 12 }, children: [
      { type: "textInput", key: "settings-search", ...filterInput, value: query, changeAction: "search", placeholder: "Search settings…" },
      { type: "label", key: "none", text: "No matching settings.", color: "muted" },
    ] };
    // Default to the first module-contributed category (e.g. Appearance), else Plugins.
    const active = list.find(category => category.key === selectedCategory) || list.find(c => c.section?.key === "appearance") || list.find(c => c.key !== "plugins" && c.key !== "tools") || list[0];
    selectedCategory = active.key;
    const options: UiNode[] = [
      { type: "label", key: "category-title", text: active.title, weight: "semibold" },
    ];
    if (active.key === "tools") options.push(...toolsPage(ctx));
    if (active.key === "plugins") options.push(...pluginsPage());
    if (active.key === "security") options.push({ type: "securityPreferences", key: "trusted-security" });
    if (active.error) options.push({ type: "status", key: "category-error", text: active.error, level: "error" });
    if (active.section?.description) options.push({ type: "label", key: "category-description", text: active.section.description, size: "sm", color: "muted", wrap: true });
    const env = ctx.host.env?.info?.();
    const tableRows: Parameters<typeof uiTable>[1] = [];
    const cardRows: UiNode[] = [];
    const table = active.section?.layout === "table";
    const flushCard = () => {
      if (!cardRows.length) return;
      options.push({ type: "column", key: `card:${options.length}`, gap: 0, style: { borderWidth: 1, borderColor: "border", radius: 8 },
        children: cardRows.flatMap((row, i) => i ? [{ type: "divider", key: `div:${i}` } as UiNode, row] : [row]) });
      cardRows.length = 0;
    };
    for (const field of active.section?.fields || []) {
      if (!field || typeof field.key !== "string") continue;
      const fieldKey = JSON.stringify([active.module, active.section!.key, field.key]);
      if (field.type === "order") { flushCard(); options.push(orderEditor(field, fieldKey)); continue; }
      const wide = field.type === "range" || field.type === "color";
      const control: UiNode = field.type === "action"
        ? { type: "button", key: fieldKey, text: field.buttonLabel, disabled: !!field.disabled, action: "settingAction", small: true, style: { fullWidth: table } }
        : field.type === "toggle"
        ? { type: "switch", key: fieldKey, label: "", checked: field.value, action: "change" }
        : field.type === "text" ? { type: "textInput", key: fieldKey, value: field.value, placeholder: field.placeholder, submitAction: "change" }
        : field.type === "range" ? rangeControl(fieldKey, field, "sliderValue", "fieldValue", { field: fieldKey }, false, hostRenders(env, "slider"))
        : field.type === "color" ? colorControl(fieldKey, field, "colorValue", "fieldValue", { field: fieldKey }, false, hostRenders(env, "colorPicker"))
        : field.type === "select" ? { type: "select", key: fieldKey, value: field.value, options: field.options, action: "change", buttonStyle: { height: 32, fullWidth: true, justify: "between" } }
        : { type: "label", key: fieldKey, text: "Update Settings to edit this option", size: "xs", color: "muted" };
      if (table) { tableRows.push({ key: fieldKey, label: field.label, description: field.description, control, ...(wide ? { controlWidth: 320 } : {}) }); continue; }
      const head: UiNode = { type: "column", key: "text", grow: true, gap: 3, children: [
        { type: "label", key: "label", text: field.label, size: "sm", weight: "medium", wrap: true },
        ...(field.description ? [{ type: "label", key: "description", text: field.description, size: "xs", color: "muted", wrap: true } as UiNode] : []),
      ] };
      // Switches, buttons, sliders and color pickers sit beside their label; text inputs and selects take the full row.
      cardRows.push(field.type === "toggle" || field.type === "action" || wide
        ? { type: "row", key: `${fieldKey}:field`, gap: 16, padding: 12, align: "center", children: [head, wide ? { type: "column", key: "control", width: 320, style: { noShrink: true }, children: [control] } : control] }
        : { type: "column", key: `${fieldKey}:field`, gap: 8, padding: 12, children: [head, control] });
    }
    flushCard();
    if (tableRows.length) options.push(uiTable("preferences-table", tableRows, normalizeTableStyle(ctx.state.get("workspace-layout.tableStyle"))));
    const resetLabel = active.module ? ctx.state.get<SettingsExport>(`${active.module}.settings`)?.resetLabel : null;
    if (resetLabel) options.push({ type: "row", key: "reset-preferences", gap: 12, align: "center", style: { paddingX: 2, paddingY: 4 }, children: [
      { type: "label", key: "description", text: "Restore default appearance, typography, workspace layout and table styling. Workflows, chats and provider settings are kept.", size: "xs", color: "muted", wrap: true, grow: true },
      { type: "button", key: "reset", text: resetLabel, action: "resetPreferences", value: active.module, variant: "danger", small: true, style: { noShrink: true } },
    ] });
    const groups = ["Appearance", "Workspace", "Editor & Git", "AI & tools", "Tools & runtime", "Advanced"];
    const navigation: UiNode[] = [
      { type: "column", key: "navigation-search", style: { paddingX: 6, paddingY: 8 }, children: [
        { type: "textInput", key: "settings-search", ...filterInput, value: query, changeAction: "search", placeholder: "Search settings…" },
      ] },
    ];
    for (const group of [...groups, ...new Set(list.map(categoryGroup).filter(g => !groups.includes(g)))]) {
      const entries = list.filter(c => categoryGroup(c) === group); if (!entries.length) continue;
      navigation.push({ type: "label", key: `group:${group}`, text: group.toUpperCase(), size: "xs", color: "muted", weight: "semibold", style: { paddingX: 10, paddingY: 10 } });
      navigation.push(...entries.map((category): UiNode => ({ type: "choice", key: category.key, text: category.title, selected: active.key === category.key, mark: "", style: { paddingX: 10, paddingY: 5, radius: 5 },
        description: category.error ? "Needs attention" : undefined, action: "selectCategory", value: category.key })));
    }
    return { type: "modal", key: "settings-modal", title: "Settings", width: 1080, closeAction: "close", style: { padding: 20, gap: 16, radius: 12 }, children: [
      ...(error ? [{ type: "status", key: "error", text: error, level: "error" } as UiNode] : []),
      { type: "row", key: "settings-content", height: 540, gap: 20, align: "stretch", children: [
        { type: "column", key: "categories", width: 210, gap: 2, scroll: true, borderSide: "right", children: navigation },
        { type: "column", key: `options:${active.key}`, gap: 16, grow: true, scroll: true, children: options },
      ] },
    ] };
  },
  async onEvent(ctx, event) {
    if (event.action.startsWith("tools:")) {
      const next = toolsEvent(ctx, event.action.slice(6), event.value);
      if (next.close) open = false;
      if (next.category) { selectedCategory = next.category; query = ""; }
      ctx.ui.invalidate(); return;
    }
    if (event.action === "resetPreferences") {
      const module = String(event.value || "");
      if (providers.includes(module) && ctx.state.get<SettingsExport>(`${module}.settings`)?.resetLabel) ctx.events.emit("settings.reset", { module });
      return;
    }
    if (event.action.startsWith("setup.")) { await setupEvent(ctx, event.action, event.value, () => refresh(ctx)); return; }
    if (event.action === "openSetup") { open = false; openSetup(); ctx.ui.invalidate(); return; }
    if (event.action === "search") { query = String(event.value || ""); ctx.ui.invalidate(); return; }
    if (event.action.startsWith("order:")) {
      try {
        const payload: any = event.value; if (!payload || typeof payload.field !== "string") return;
        const [module, section, key] = JSON.parse(payload.field);
        const field = categories(ctx).find(c => c.module === module && c.section?.key === section)?.section?.fields.find(f => f.key === key);
        if (field?.type !== "order") return;
        const items = parseOrder(field.value, field.items.map(i => i.id), field.allowSpacers), index = Number(payload.index);
        const action = event.action.slice(6);
        if (action === "add" && field.allowSpacers) items.push(SPACER_PREFIX + crypto.randomUUID());
        else if (action === "remove" && items[index]?.startsWith(SPACER_PREFIX)) items.splice(index, 1);
        else if (action === "up" && index > 0 && index < items.length) [items[index - 1], items[index]] = [items[index], items[index - 1]];
        else if (action === "down" && index >= 0 && index + 1 < items.length) [items[index + 1], items[index]] = [items[index], items[index + 1]];
        else return;
        parseOrder(JSON.stringify(items), field.items.map(i => i.id), field.allowSpacers);
        ctx.events.emit("settings.change", { module, section, key, value: JSON.stringify(items) });
      } catch (e) { error = errMsg(e); ctx.ui.invalidate(); }
      return;
    }
    if (event.action === "close") { open = false; ctx.ui.invalidate(); return; }
    if (event.action === "plugin:toggle" && event.key.startsWith("enabled:")) { await togglePlugin(ctx, event.key.slice(8), !!event.value); return; }
    if (event.action.startsWith("plugin:")) { await pluginAction(ctx, event.action.slice(7), event.rowKey ?? event.value); return; }
    if (event.action === "selectCategory") {
      if (categories(ctx).some(category => category.key === event.value)) selectedCategory = String(event.value);
      if (selectedCategory === "tools") checkTools(ctx);
      ctx.ui.invalidate(); return;
    }
    if (event.action === "settingAction") {
      try {
        const [module, section, key] = JSON.parse(event.key);
        const category = categories(ctx).find(c => c.module === module && c.section?.key === section);
        const field = category?.section?.fields.find(f => f.key === key);
        if (!field || field.type !== "action" || field.disabled) return;
        ctx.events.emit("settings.action", { module, section, key });
      } catch (e) { error = errMsg(e); ctx.ui.invalidate(); }
      return;
    }
    if (event.action === "fieldValue" || event.action === "sliderValue" || event.action === "colorValue") {
      // Native slider/picker events carry the field key as the node key; reset buttons carry it in value.
      const field = event.action === "fieldValue" ? String((event.value as any)?.field ?? "") : event.key;
      const raw = event.action === "fieldValue" ? (event.value as any)?.value : event.value;
      // Settings colors are opaque #RRGGBB; drop an alpha channel the picker may add.
      const value = event.action === "colorValue" ? (typeof raw === "string" ? raw.slice(0, 7) : "") : raw == null ? "" : String(raw);
      try {
        const [module, section, key] = JSON.parse(field);
        if (!categories(ctx).some(c => c.module === module && c.section?.key === section && !!c.section?.fields.some(f => f.key === key))) return;
        ctx.events.emit("settings.change", { module, section, key, value });
      } catch (e) { error = errMsg(e); ctx.ui.invalidate(); }
      return;
    }
    if (event.action !== "change") return;
    try {
      const [module, section, key] = JSON.parse(event.key);
      const category = categories(ctx).find(category => category.module === module && category.section?.key === section);
      if (!category || !category.section!.fields.some(field => field.key === key)) return;
      const field = category.section!.fields.find(field => field.key === key)!;
      if (field.type === "action") return;
      // Text fields (and range/color fallbacks on older hosts) submit the native input's current text.
      const text = String(event.inputs?.[event.key] ?? event.value ?? "");
      const value = field.type === "text" ? text : field.type === "range" || field.type === "color" ? text.trim() : event.value;
      ctx.events.emit("settings.change", { module, section, key, value });
    } catch (e) { error = errMsg(e); ctx.ui.invalidate(); }
  },
};
export default mod;

// ---- Plugins page ---------------------------------------------------------------------------------

function pluginRow(p: PluginInfo): UiNode {
  const status = !p.enabled ? "Disabled" : p.active ? "Enabled" : p.lastError ? "failed" : "loading";
  const facts = [p.kind, p.source === "user" ? "Installed" : "Managed", p.runsOn !== "ui" ? `runs on: ${p.runsOn}` : null,
    p.provides.length ? `provides ${p.provides.join(", ")}` : null, p.requires.length ? `needs ${p.requires.join(", ")}` : null].filter(Boolean).join(" · ");
  const isRootProvider = p.provides.includes("shell.root");
  const busy = pluginBusy !== null;
  return { type: "column", key: `plugin:${p.id}`, gap: 16, children: [
    { type: "row", key: "head", gap: 8, align: "center", children: [
      { type: "column", key: "title", grow: true, gap: 2, children: [
        { type: "label", key: "name", text: p.name, weight: "semibold", size: "lg", wrap: true },
        { type: "label", key: "id", text: p.id, size: "xs", color: "muted", wrap: true },
      ] },
      { type: "label", key: "status", text: status, size: "xs", color: !p.enabled ? "muted" : p.active ? "success" : "danger" },
      { type: "switch", key: `enabled:${p.id}`, label: "", checked: p.enabled, action: "plugin:toggle", disabled: busy || p.id === "settings",
        tooltip: p.id === "settings" ? "Settings cannot disable itself" : p.enabled ? "Disable plugin" : p.pendingApprovals.length ? "Enable (asks to approve its permissions)" : "Enable plugin" } as UiNode,
    ] },
    ...(p.description ? [{ type: "label", key: "desc", text: p.description, size: "sm", wrap: true } as UiNode] : []),
    { type: "divider", key: "details-divider" },
    { type: "label", key: "section-title", text: "Plugin information", size: "sm", weight: "semibold" },
    { type: "label", key: "facts", text: facts, size: "xs", color: "muted", wrap: true },
    ...(p.pendingApprovals.length && !p.enabled ? [{ type: "label", key: "perm", text: `Needs approval: ${p.pendingApprovals.join(", ")}`, size: "xs", color: "warning", wrap: true } as UiNode] : []),
    ...(p.enabled && p.lastError && !p.active ? [{ type: "label", key: "err", text: p.lastError, size: "xs", color: "danger", wrap: true } as UiNode] : []),
    ...(p.canRollback ? [{ type: "row", key: "rollback-actions", children: [
      { type: "button", key: "rollback", text: "Roll back update", action: "plugin:rollback", value: p.id, small: true, disabled: busy },
    ] } as UiNode] : []),
    ...(isRootProvider || p.source === "user" ? [{ type: "row", key: "actions", gap: 6, children: [
      ...(isRootProvider ? [{ type: "button", key: "root", text: rootPlugin === p.id ? (rootOverride === p.id ? "Window root (pinned)" : "Window root") : "Use as window root",
        action: "plugin:setRoot", value: p.id, small: true, disabled: busy || !p.enabled || rootOverride === p.id } as UiNode] : []),
      ...(rootOverride === p.id ? [{ type: "button", key: "unpin", text: "Automatic root", action: "plugin:setRoot", value: null, small: true, disabled: busy } as UiNode] : []),
      ...(p.source === "user" ? [{ type: "button", key: "uninstall", text: "Uninstall", action: "plugin:uninstall", value: p.id, small: true, variant: "danger", disabled: busy } as UiNode] : []),
    ] } as UiNode] : []),
  ] };
}

function pluginsPage(): UiNode[] {
  return [
    { type: "row", key: "setup-entry", gap: 8, align: "center", children: [
      { type: "label", key: "text", text: "Start from a preset: empty, recommended or everything.", size: "xs", color: "muted", grow: true },
      { type: "button", key: "open-setup", text: "Run plugin setup…", action: "openSetup", small: true, disabled: pluginBusy !== null },
    ] },
    ...marketNodes(plugins, pluginBusy !== null, pluginRow),
    ...(pluginBusy ? [{ type: "progress", key: "plugin-busy", indeterminate: true, label: pluginBusy } as UiNode] : []),
    ...(pluginStatus ? [{ type: "status", key: "plugin-status", text: pluginStatus.text, level: pluginStatus.level } as UiNode] : []),
    ...(pendingCascade ? [{ type: "row", key: "cascade", gap: 6, align: "center", children: [
      { type: "label", key: "t", text: `Also disable: ${pendingCascade.dependents}?`, size: "sm", grow: true, wrap: true },
      { type: "button", key: "yes", text: "Disable all", action: "plugin:cascade", value: pendingCascade.id, small: true, variant: "danger" },
      { type: "button", key: "no", text: "Cancel", action: "plugin:cancelCascade", small: true },
    ] } as UiNode] : []),

  ];
}

async function pluginAction(ctx: ModuleContext, action: string, value: any) {
  const run = async (label: string, fn: () => Promise<string | null>) => {
    pluginBusy = label; pluginStatus = null; ctx.ui.invalidate();
    try { const text = await fn(); if (text) setPluginStatus("success", text); }
    catch (e: any) {
      if (e?.code === "EDEPENDENTS") pendingCascade = { id: String(value), dependents: errMsg(e).replace(/^.*?:\s*/, "") };
      else setPluginStatus("error", errMsg(e));
    } finally { pluginBusy = null; await refresh(ctx); }
  };
  switch (action) {
    case "marketSearch":
    case "marketSelect":
    case "marketExpand": pluginBrowserAction(action, String(value)); ctx.ui.invalidate(); return;
    case "marketTab": pluginStatus = null; marketTab(String(value)); ctx.ui.invalidate(); return;
    case "marketRefresh": return run("Checking marketplace…", async () => { await refreshMarket(ctx); return "Marketplace is up to date"; });
    case "rollback": return run("Restoring previous plugin…", async () => { await ctx.host.plugins.rollback(String(value)); return "Previous version restored; active plugins reload live"; });
    case "marketUpdateAll": return run("Updating plugins…", () => updateAllPackages(ctx, plugins));
    case "packageEnable": return run("Enabling plugin…", () => managePackage(ctx, 'enable', String(value), plugins));
    case "packageDisable": return run("Disabling plugin…", () => managePackage(ctx, 'disable', String(value), plugins));
    case "packageUninstall": return run("Uninstalling plugin…", () => managePackage(ctx, 'uninstall', String(value), plugins));
    case "marketInstall": return run("Installing package…", () => installPackage(ctx, String(value), plugins));
    case "setRoot": return run("Changing window root…", async () => { await ctx.host.plugins.setRoot(typeof value === "string" ? value : null); return null; });
    case "uninstall": return run(`Uninstalling ${value}…`, async () => { await ctx.host.plugins.uninstall(String(value)); return `Uninstalled ${value}`; });
    case "rescan": return run("Scanning plugins folder…", async () => { const r = await ctx.host.plugins.rescan(); return r.added.length ? `Found ${r.added.join(", ")}` : "No new plugins"; });
    case "install": return run("Installing plugin…", async () => {
      const path = await ctx.host.ui.pickFolder();
      if (!path) return null;
      const r = await ctx.host.plugins.install(path);
      return `Installed ${r.id}. Enable it in Installed to load it.`;
    });
    case "cascade": { const id = String(value); pendingCascade = null; return run(`Disabling ${id}…`, async () => { const r = await ctx.host.plugins.disable(id, { cascade: true }); return `Disabled ${r.disabled.join(", ")}`; }); }
    case "cancelCascade": pendingCascade = null; ctx.ui.invalidate(); return;
  }
}

async function togglePlugin(ctx: ModuleContext, id: string, enabled: boolean) {
  pluginBusy = `${enabled ? "Enabling" : "Disabling"} ${id}…`; pluginStatus = null; pendingCascade = null; ctx.ui.invalidate();
  try {
    if (enabled) {
      const r = await ctx.host.plugins.enable(id);
      if (r.active) setPluginStatus("success", `${id} enabled`);
      else setPluginStatus("warn", `${id} enabled but not running: ${r.error || "unknown error"}`);
    } else {
      const r = await ctx.host.plugins.disable(id);
      setPluginStatus("success", `Disabled ${r.disabled.join(", ")}`);
    }
  } catch (e: any) {
    if (e?.code === "EDEPENDENTS") pendingCascade = { id, dependents: errMsg(e).replace(/^.*?:\s*/, "") };
    else setPluginStatus("error", errMsg(e));
  } finally { pluginBusy = null; await refresh(ctx); }
}
