import { defaultSettings } from "../../../services/persistence/src/default-settings";
// workspace-layout: main window composition, fully script-controlled.
// * Panels (projects, files, viewer, ai, terminal) live in column stacks, a bottom dock, floating
//   panels inside the window, detached OS windows, or are hidden.
// * Splits are natively resizable; dragging a pane past its minimum collapses it.
// * Panel titles are drag handles: drop onto another panel's left/right/top/bottom/center to re-dock.
// * Workspace and Assistant rails provide navigation and workspace actions.
// The kernel only provides the primitives (split, dragHandle, dropZone, floating, window); all
// policy lives here and is persisted through the persistence service ("layout.v1").
import type { AppModule, ModuleContext, UiNode } from "@hato/sdk/types";
import { exportSettings } from "@hato/sdk/settings";
import { fontOptions, typography } from "@hato/sdk/typography";
import { animePalette, animeTerminal } from "./anime";
import { animeWallpaper } from "./anime-wallpaper";
import { emberAmbient, emberAmbientStill, emberPalette, emberTerminal } from "./ember";
import { haloSlotWidth, haloTrafficLights } from "@hato/sdk/halo-rail";
import { dockedCard, surfaceEffectsOf, type SurfaceEffects } from "@hato/sdk/halo-glass";
import { applicationIcon } from "./application-icon";
import { moduleVersions } from "./module-versions";
import { bundledSchemes, parseScheme, type SyntaxScheme } from "@hato/sdk/syntax-schemes";
import { editorTheme } from "./editor-theme";
import { debounce, errMsg } from "@hato/sdk/runtime";
import { BAR_ITEMS, PANELS, setContributedBarItems, defaultLayout, dropPanel, homeOf, locate, moveBarItem, moveTo, panelSignature, removeBarItem, repair, setPanels, type BarId, type Layout, type PanelDef } from "./model";
import { loadContributions, watchContributions, type Contributions } from "@hato/sdk/plugins";
import { normalizeSidebarOrder, type SidebarOrder, normalizeSidebarButtons, type SidebarButtons } from "@hato/sdk/sidebar-placement";
import { normalizeTableStyle, listRowHeight, type TableStyle } from "@hato/sdk/ui-table";
import { enforcePanelSharing, normalizePanelSharing, sharingOptions, showPanel, visibleIn, type PanelSharing } from "./panel-sharing";
import { defaultSidebarButtons, defaultSidebarOrder, defaultPanelSharing, upgradeLegacy } from "./defaults";
import { uiIcons } from "@hato/sdk/ui-icons";
import { anchoredMotion, dockRevealMotion, interactionMotion, toastMotion, tooltipMotion } from "@hato/sdk/motion";
import type { UiMotionMode } from "@hato/sdk/types";

let fontFamily = "JetBrains Mono";
let fontSize = "15";
let fontWeight = "400";
/** Appearance preference; "system" leaves the last mode the window used. */
let mode: "light" | "dark" | "system" = "system";
const modeOptions = [{ value: "dark", label: "Dark" }, { value: "light", label: "Light" }, { value: "system", label: "Keep current" }];
const weightOptions = [{ value: "400", label: "Regular" }, { value: "500", label: "Medium" }];
let appearanceTheme = "ember";
/** Interface motion; "system" follows the OS Reduce Motion preference (opacity-only when reduced). */
let animations: UiMotionMode = "system";
/** Ember's drifting dust. Off keeps the glow and stops all idle redraws. */
let ambientMotion = true;
/** Large panel gradient/shadow quality (Appearance → Effects). Shared with the rails. */
let effects: SurfaceEffects = "reduced";
/** Focus mode: panels and rails meet edge to edge (no gaps, rounded corners or sheen) for small screens. */
let focusMode = false;
/** Window-wide cap for activity animation (spinners, busy rows, dust, canvas sparks). */
// The renderer redraws only changed regions, so a spinner frame costs its own pixels, not the
// window's. 30 FPS is the default; 60 is smooth on fast displays at some extra CPU per frame.
let activityFps = 30;
const activityOptions = [{ value: "60", label: "Fluid (60 FPS)" }, { value: "30", label: "Smooth (30 FPS)" }, { value: "15", label: "Balanced (15 FPS)" }, { value: "8", label: "Low (8 FPS)" }];
const activityFpsOf = (v: unknown): number => { const n = Number(v); return n === 60 || n === 15 || n === 8 ? n : 30; };
const effectsOptions = [{ value: "full", label: "Full" }, { value: "reduced", label: "Reduced" }, { value: "flat", label: "Flat" }];
const animationOptions = [{ value: "system", label: "Follow system" }, { value: "on", label: "On" }, { value: "off", label: "Off" }];
const animationsOf = (v: unknown): UiMotionMode => v === "on" || v === "off" ? v : "system";
// Syntax color scheme: bundled ones plus user JSON files in <sharedDir>/syntax-schemes.
let syntaxScheme = "default";
let customSchemes: SyntaxScheme[] = [];
let schemeProblems: string[] = [];
let schemesDir = "the syntax-schemes folder in Hato's shared data directory";
const allSchemes = () => [...bundledSchemes, ...customSchemes];
/** Custom schemes are read by the settings module (workspace-layout holds no file access). */
async function loadSchemes(ctx: ModuleContext) {
  const found: SyntaxScheme[] = [], problems: string[] = [];
  try {
    const r = await ctx.modules.call("settings", "syntaxSchemeFiles", {}, { timeoutMs: 30000 });
    if (typeof r?.dir === "string") schemesDir = r.dir;
    for (const file of Array.isArray(r?.files) ? r.files : []) {
      if (typeof file.text !== "string") { problems.push(`${file.name}: ${file.error || "unreadable"}`); continue; }
      try {
        const scheme = parseScheme(file.text, String(file.name).replace(/\.json$/i, ""));
        if (!found.some(s => s.id === scheme.id)) found.push(scheme);
      } catch (e) { problems.push(`${file.name}: ${e instanceof Error ? e.message : String(e)}`); }
    }
  } catch { /* Settings unavailable: bundled schemes only. */ }
  customSchemes = found; schemeProblems = problems;
}
let panelOpacity = "balanced";
let projectsBackground = "subtle";
// Opacities are stored as percent strings; older builds stored named presets.
const percentOf = (value: unknown, legacy: Record<string, number>, min: number, max: number, fallback: number) => {
  const n = typeof value === "string" && value in legacy ? legacy[value] : Number(value);
  return value === "" || value == null || !Number.isFinite(n) ? fallback : Math.min(max, Math.max(min, Math.round(n)));
};
const panelPercent = () => percentOf(panelOpacity, { airy: 40, balanced: 60, solid: 85 }, 20, 100, 60);
const backgroundPercent = () => percentOf(projectsBackground, { off: 0, subtle: 12, visible: 24 }, 0, 40, 12);
const projectsBackgroundOpacity = () => backgroundPercent() / 100;
const fontSizeOf = (value: unknown) => String(percentOf(value, {}, 12, 20, 15));
const themeOptions = [{ value: "ember", label: "Ember" }, { value: "anime", label: "Anime · Sakura Twilight" }];
/** Classic was retired; older saved themes open as Ember. */
const themeOf = (v: unknown) => themeOptions.some(option => option.value === v) ? String(v) : "ember";
let runtimePaths: { repoRoot: string; dataDir: string; modulesRoot?: string; installedRuntime?: boolean } | null = null;
let ws: any = null;
let modules: any[] = [];
let showModules = false;
let showLayout = false;
let diag: string | null = null;
let busy: string | null = null;
let upd: Record<string, any> = {};
let updSummary: { available: string[]; errors: string[] } = { available: [], errors: [] };
let scanningUpd = false;
/** Swaps a module refused as busy, kept so the Modules panel can offer to retry them with force. */
let deferredSwaps: Record<string, { method: "activate" | "rollback"; args: any; reason: string }> = {};
let layout: Layout = defaultLayout();
let showModuleErrors = false;
let save: () => void = () => {};
// Plugin contributions: panels, activity sidebars and overlays come from enabled plugins' manifests.
let contributions: Contributions | null = null;
let stopContributions: (() => void) | null = null;
let sidebarButtons: SidebarButtons = {};
let sidebarOrder: SidebarOrder = {};
let tableStyle: TableStyle = normalizeTableStyle(null);
let panelSharing: PanelSharing = {};
/** Cluster sidebar buttons by shared space and draw a divider between groups. */
let groupBySpace = true;
function publishSharing(ctx: ModuleContext) {
  ctx.state.set("workspace-layout.panelSharing", panelSharing);
  ctx.state.set("workspace-layout.sidebarGrouping", groupBySpace);
}
const savedSetting = async (ctx: ModuleContext, key: string) => upgradeLegacy(key, await ctx.modules.call("persistence", "settings.get", { key }));
let publishSettings: () => void = () => {};
const sidebarSubscriptions = new Map<string, () => void>();
/** Sidebars may ask for a different width (e.g. the Halo rail expanding) via `<module>.preferredWidth`. */
const sidebarWidths: Record<string, number> = {};
const sidebarMotion = { durationMs: 320, easing: [0.22, 1, 0.36, 1] as [number, number, number, number] };
/** Theme and resolved color mode, for modules that adapt their composition to the theme. */
function publishAppearance(ctx: ModuleContext) {
  ctx.state.set("workspace-layout.appearance", { theme: appearanceTheme, mode, effects, focusMode });
}

function applyContributions(c: Contributions) {
  contributions = c;
  const defs: Record<string, PanelDef> = {};
  // Older installed Editor manifests pin the panel. Keep the current toggle policy even when
  // hot-updating the layout against one of those manifests.
  for (const p of Object.values(c.panels)) defs[p.id] = { slot: p.module, title: p.title, defaultHidden: p.defaultHidden, dockBelow: p.dockBelow, dock: p.dock, pinned: p.id === "viewer" ? false : p.pinned };
  const before = panelSignature();
  setPanels(defs);
  const barsChanged = setContributedBarItems(Object.fromEntries((c.barItems || []).map(b => [b.id, { title: b.title, slot: b.module, width: b.width, defaultBar: b.bar }])));
  return before !== panelSignature() || barsChanged;
}

function subscribeSidebars(ctx: ModuleContext) {
  const wanted = new Set((contributions?.sidebars || []).map((s) => s.module));
  for (const [m, stop] of sidebarSubscriptions) if (!wanted.has(m)) { stop(); sidebarSubscriptions.delete(m); }
  for (const m of wanted) if (!sidebarSubscriptions.has(m)) {
    const stopToggle = ctx.events.on(`${m}.togglePanel`, (event: any) => toggleSidebarPanel(ctx, event?.id));
    const widthOf = (v: unknown) => { const n = Number(v); if (Number.isFinite(n) && n >= 32 && n <= 480) sidebarWidths[m] = n; else delete sidebarWidths[m]; };
    widthOf(ctx.state.get(`${m}.preferredWidth`));
    const stopWidth = ctx.state.watch(`${m}.preferredWidth`, (v: unknown) => { widthOf(v); ctx.ui.invalidate(); });
    // Rails have no call grants; their menu, appearance and expansion requests arrive as events.
    const stopOpen = ctx.events.on(`${m}.open`, (e: any) => { void openFromRail(ctx, String(e?.target || "")); });
    const stopAppearance = ctx.events.on(`${m}.appearance`, (e: any) => { void applyAppearance(ctx, { mode: e?.mode, focusMode: e?.focusMode }).catch((err) => ctx.log.warn("rail appearance", errMsg(err))); });
    const stopExpanded = ctx.events.on(`${m}.expanded`, (e: any) => { void saveRailExpanded(ctx, m, e?.expanded === true); });
    sidebarSubscriptions.set(m, () => { stopToggle?.(); stopOpen?.(); stopAppearance?.(); stopExpanded?.(); if (typeof stopWidth === "function") stopWidth(); delete sidebarWidths[m]; });
  }
}

/** Rail expansion per sidebar module, persisted here because rails hold no persistence grant. */
let railExpanded: Record<string, boolean> = {};
async function saveRailExpanded(ctx: ModuleContext, m: string, value: boolean) {
  railExpanded = { ...railExpanded, [m]: value };
  ctx.state.set("workspace-layout.railExpanded", railExpanded);
  ctx.ui.invalidate(); // window-button visibility follows the left rail (theme chrome)
  try { await ctx.modules.call("persistence", "settings.set", { key: "rail-expanded.v1", value: railExpanded }); } catch (e) { ctx.log.warn("save rail expansion", errMsg(e)); }
}
async function openFromRail(ctx: ModuleContext, target: string) {
  try {
    if (target === "settings") await ctx.modules.call("settings", "open");
    else if (target === "plugins") await ctx.modules.call("settings", "open", { category: "plugins" });
    else if (target === "modules") { if (!showModules) { showModules = true; diag = null; deferredSwaps = {}; await loadModules(ctx); loadUpdates(ctx, true); } }
    else if (target === "layout") showLayout = true;
    else if (target === "appUpdate") await ctx.modules.call("app-updates", "openRelease");
  } catch (e) { ctx.log.warn("open from rail", target, errMsg(e)); }
  ctx.ui.invalidate();
}
async function applyAppearance(ctx: ModuleContext, a: { theme?: unknown; mode?: unknown; focusMode?: unknown }) {
  if (a?.theme !== undefined) {
    if (!themeOptions.some(option => option.value === a.theme)) throw new Error("Invalid theme");
    await ctx.modules.call("persistence", "settings.set", { key: "appearance.theme", value: a.theme }); appearanceTheme = String(a.theme);
  }
  if (a?.mode !== undefined) {
    if (!modeOptions.some(option => option.value === a.mode)) throw new Error("Invalid color mode");
    await ctx.modules.call("persistence", "settings.set", { key: "appearance.mode", value: a.mode }); mode = a.mode as typeof mode;
  }
  if (a?.focusMode !== undefined) {
    if (typeof a.focusMode !== "boolean") throw new Error("Invalid focus mode");
    await ctx.modules.call("persistence", "settings.set", { key: "appearance.focusMode", value: a.focusMode }); focusMode = a.focusMode;
  }
  publishAppearance(ctx); publishSettings(); ctx.ui.invalidate();
  return { theme: appearanceTheme, mode, focusMode };
}

const COLLAPSED_ROW = 0;
// ---- panel motion ------------------------------------------------------------------------------
// With animations on, collapsed docked panes stay in the tree at fixed 0 and the native split
// reveal slides them open/closed from their docking edge. Off keeps the original instant layout.
const panelMotion = () => animations !== "off";
const reveal = (visible: boolean, edge: "start" | "end", extentPx: number) => ({ visible, edge, extentPx, transition: dockRevealMotion });
/** Panels last visible in each fully collapsed column, so a closing column slides out as it looked. */
const lastOpen = new Map<string, string[]>();
const COLLAPSED_COL = 0;

async function loadUpdates(ctx: ModuleContext, scan: boolean, full = false) {
  try {
    if (scan) { scanningUpd = true; ctx.ui.invalidate(); }
    const r = await ctx.modules.call("module-dev", scan ? "scanUpdates" : "updates", { full }, { timeoutMs: 300000 });
    upd = {};
    for (const m of r.modules) upd[m.id] = m;
    updSummary = { available: r.available, errors: r.errors };
    ctx.state.set("workspace-layout.moduleUpdates", updSummary.available.length);
  } catch (e) { diag = errMsg(e); }
  finally { scanningUpd = false; ctx.ui.invalidate(); }
}

async function loadModules(ctx: ModuleContext) {
  try { modules = await ctx.modules.call("module-dev", "list"); } catch (e) { diag = errMsg(e); }
  try {
    const metadata = await ctx.modules.call("module-dev", "describe", { id: "module-dev" });
    if (runtimePaths && metadata?.runtime) {
      runtimePaths.modulesRoot = metadata.runtime.modulesRoot;
      runtimePaths.installedRuntime = metadata.runtime.installedRuntime === true;
    }
  } catch { /* Older runtimes may not expose source metadata. */ }
  ctx.ui.invalidate();
}

/** Records a build that compiled but whose swap was refused as busy. The staged build is reused by Force. */
function noteDeferredBuild(id: string, r: any): boolean {
  if (r?.ok !== false || r.code !== "EDEFERRED" || !r.build?.stageId) return false;
  deferredSwaps[id] = { method: "activate", args: { id, stageId: r.build.stageId }, reason: String(r.error) };
  return true;
}

function versionsSummary() {
  const ui = modules.filter((m) => m.active).map((m) => m.active.label).sort();
  return ui.length ? ui.join("  ") : "modules: loading…";
}

// ---- panels -------------------------------------------------------------------------------------

function btn(key: string, text: string, action: string, value: any, tooltip: string): UiNode {
  return { type: "button", key, text, action, value, small: true, variant: "ghost", tooltip };
}

function panelHeader(id: string, mode: "dock" | "float" | "window"): UiNode {
  const p = PANELS[id];
  const collapsed = !!layout.collapsed[id];
  const kids: UiNode[] = [];
  if (mode === "dock") {
    kids.push({ type: "dragHandle", key: "drag", payload: { kind: "panel", id }, children: [{ type: "label", key: "title", text: p.title, size: "sm", weight: "semibold", grow: true }], grow: true, tooltip: "Drag onto another panel to re-dock" });
    kids.push(btn("collapse", collapsed ? "+" : "–", "toggleCollapse", id, collapsed ? "Expand" : "Collapse"));
    kids.push(btn("float", "⧉", "float", id, "Float inside the window"));
    kids.push(btn("detach", "⇗", "detach", id, "Open in its own window"));
    kids.push(btn("hide", "×", "hide", id, "Hide (reopen from Layout)"));
  } else {
    kids.push({ type: "spacer", key: "sp" });
    kids.push(btn("dock", "⇙ Dock", "dock", id, "Dock back into the main window"));
    if (mode === "float") kids.push(btn("detach", "⇗", "detach", id, "Open in its own window"));
    else kids.push(btn("float", "⧉", "float", id, "Float inside the main window"));
  }
  return { type: "row", key: "ph", gap: 2, padding: 2, bg: "panel", style: { borderBottom: 1, borderColor: "border" }, align: "center", children: layout.showPanelControls ? kids : kids.filter(node => node.type !== "button") };
}

function panelBody(id: string, mode: "dock" | "float" | "window"): UiNode {
  const collapsed = mode === "dock" && !!layout.collapsed[id] && !panelMotion();
  return { type: "column", key: "panel-" + id, grow: true, bg: "panel", ...(focusMode && mode !== "float" ? { style: { background: "panel" } } : appearanceTheme === "anime" ? { style: { radius: 16, borderWidth: 1, borderColor: "border", shadow: "lg" as const, padding: 6 } } : { style: { radius: 14, borderWidth: 1, borderColor: "glassEdge", background: "panel", padding: 4, ...dockedCard(mode === "float" ? "full" : effects) } }), children: [
    ...((mode === "dock" && (layout.showPanelTitles || collapsed)) || (mode !== "dock" && layout.showPanelControls) ? [panelHeader(id, mode)] : []),
    ...(collapsed ? [] : [{ type: "slot", key: "slot", module: PANELS[id].slot, grow: true } as UiNode]),
  ] };
}

function dockedPanel(id: string): UiNode {
  return { type: "dropZone", key: "panel:" + id, action: "dropPanel", grow: true, children: [panelBody(id, "dock")] };
}

/** Collapsed panes keep their model index but reserve no width or height. */
function strip(_ids: string[], key: string): UiNode {
  return { type: "column", key, children: [] };
}

function collapsedPanels(): UiNode | null {
  const ids = [
    ...layout.columns.flatMap((col) => col.panels.filter((id) => layout.collapsed[id])),
    ...layout.bottom.panels.filter((id) => layout.bottom.collapsed || layout.collapsed[id]),
  ];
  if (!ids.length || !layout.showCollapsedTray) return null;
  return { type: "column", key: "collapsed-panels", maxHeight: 108, scroll: true, bg: "panel", children: [
    { type: "row", key: "restore-buttons", wrap: true, gap: 6, padding: 4, children: [
      { type: "label", key: "caption", text: "Collapsed", size: "xs", color: "muted" },
      ...ids.map((id): UiNode => ({ type: "button", key: "restore-" + id, text: PANELS[id].title, iconSvg: uiIcons["plus"], action: layout.bottom.collapsed && layout.bottom.panels.includes(id) ? "expandBottom" : "toggleCollapse", value: id, small: true, tooltip: `Restore ${PANELS[id].title}` })),
    ] },
  ] };
}

function columnNode(ci: number): UiNode {
  const col = layout.columns[ci];
  if (panelMotion()) return animatedColumn(ci);
  if (col.panels.every((p) => layout.collapsed[p])) return strip(col.panels, `col-strip-${ci}`);
  if (col.panels.length === 1) return dockedPanel(col.panels[0]);
  return { type: "split", key: `col:${ci}`, direction: "vertical", sizes: col.sizes, minSize: 80,
    fixed: col.panels.map((p) => (layout.collapsed[p] ? COLLAPSED_ROW : null)), collapsible: col.panels.map(() => true),
    resizeAction: "resize", collapseAction: "collapse", children: col.panels.map(dockedPanel) } as UiNode;
}

/** Column content for animated layouts: every docked pane stays mounted in a stable split. */
function animatedColumn(ci: number): UiNode {
  const col = layout.columns[ci];
  const memo = `col:${ci}:${col.panels.join(",")}`;
  const open = col.panels.filter((p) => !layout.collapsed[p]);
  if (open.length) lastOpen.set(memo, open);
  const shown = open.length ? open : (lastOpen.get(memo) || col.panels);
  if (col.panels.length === 1) return dockedPanel(col.panels[0]);
  return { type: "split", key: `col:${ci}`, direction: "vertical", sizes: col.sizes, minSize: 80,
    fixed: col.panels.map((p) => (shown.includes(p) ? null : COLLAPSED_ROW)), collapsible: col.panels.map(() => true),
    reveal: Object.fromEntries(col.panels.map((p, i) => ["panel:" + p, reveal(shown.includes(p), i === 0 ? "start" : "end", 200)])),
    resizeAction: "resize", collapseAction: "collapse", children: col.panels.map(dockedPanel) } as UiNode;
}

function bottomNode(): UiNode | null {
  const b = layout.bottom;
  if (!b.panels.length) return null;
  if (panelMotion()) {
    const all = b.panels.every((p) => layout.collapsed[p]);
    const shown = (p: string) => all || !layout.collapsed[p];
    if (b.panels.length === 1) return dockedPanel(b.panels[0]);
    return { type: "split", key: "bottom", direction: "horizontal", sizes: b.sizes, minSize: 120,
      fixed: b.panels.map((p) => (shown(p) ? null : COLLAPSED_COL)), collapsible: b.panels.map(() => true),
      reveal: Object.fromEntries(b.panels.map((p, i) => ["panel:" + p, reveal(shown(p), i === 0 ? "start" : "end", 320)])),
      resizeAction: "resize", collapseAction: "collapse", children: b.panels.map(dockedPanel) } as UiNode;
  }
  if (b.collapsed || b.panels.every((p) => layout.collapsed[p])) return null;
  if (b.panels.length === 1) return dockedPanel(b.panels[0]);
  return { type: "split", key: "bottom", direction: "horizontal", sizes: b.sizes, minSize: 120,
    fixed: b.panels.map((p) => (layout.collapsed[p] ? COLLAPSED_COL : null)), collapsible: b.panels.map(() => true),
    resizeAction: "resize", collapseAction: "collapse",
    children: b.panels.map((p) => (layout.collapsed[p] ? strip([p], "bstrip-" + p) : dockedPanel(p))) } as UiNode;
}

function dockArea(): UiNode {
  const cols = layout.columns;
  let top: UiNode;
  if (!cols.length || cols.every((col) => col.panels.every((id) => layout.collapsed[id]))) {
    top = { type: "column", key: "empty", padding: 16, grow: true, children: [{ type: "label", key: "l", text: layout.showCollapsedTray ? "Restore a collapsed panel below, or open Layout to dock panels." : "Restore a collapsed panel from the sidebar, or open Layout to dock panels.", color: "muted" }] };
  } else if (cols.length === 1) {
    top = columnNode(0);
  } else {
    const closed = (c: typeof cols[number]) => c.panels.every((p) => layout.collapsed[p]);
    top = { type: "split", key: "cols", direction: "horizontal", sizes: cols.map((c) => c.size), minSize: 120,
      fixed: cols.map((c) => (closed(c) ? COLLAPSED_COL : null)), collapsible: cols.map(() => true),
      ...(panelMotion() ? { reveal: Object.fromEntries(cols.map((c, i) => [`column:${i}`, reveal(!closed(c), i < cols.length / 2 ? "start" : "end", 320)])) } : {}),
      resizeAction: "resize", collapseAction: "collapse",
      children: cols.map((_, i) => panelMotion() ? { type: "column", key: `column:${i}`, grow: true, children: [columnNode(i)] } as UiNode : columnNode(i)) } as UiNode;
  }
  const inner = bottomNode();
  const bottom = inner && panelMotion() ? { type: "column", key: "bottom-dock", grow: true, children: [inner] } as UiNode : inner;
  if (!bottom) return { type: "column", key: "dock", grow: true, children: [top] };
  const bottomCollapsed = layout.bottom.collapsed || layout.bottom.panels.every((p) => layout.collapsed[p]);
  return { type: "split", key: "main", direction: "vertical", sizes: layout.mainSizes, minSize: 90, grow: true,
    fixed: [null, bottomCollapsed ? 0 : null], collapsible: [false, true],
    ...(panelMotion() ? { reveal: { [bottom.key!]: reveal(!bottomCollapsed, "end", 240) } } : {}),
    resizeAction: "resize", collapseAction: "collapse", children: [top, bottom] } as UiNode;
}

// ---- bars ---------------------------------------------------------------------------------------

function itemContent(it: string): UiNode {
  const where = ws ? `${ws.name}  ·  ${ws.location === "ssh" ? `SSH ${ws.ssh?.user}@${ws.ssh?.host}` : "Local"}  ·  ${ws.rootAbsolutePath}` : "No workspace selected";
  switch (it) {
    case "title": return { type: "label", key: "c", text: "Hato", weight: "bold" };
    case "workspace": return { type: "label", key: "c", text: where, size: "sm", color: "muted", grow: true };
    case "settings": return { type: "button", key: "c", text: "Settings", action: "openSettings", small: true, height: 28, variant: "ghost", tooltip: "Appearance and module preferences" };
    case "layoutMenu": return { type: "button", key: "c", text: showLayout ? "Hide layout" : "Layout", action: "toggleLayoutMenu", small: true, height: 28, variant: showLayout ? "primary" : "ghost" };
    case "modules": {
      const n = updSummary.available.length;
      return { type: "button", key: "c", text: showModules ? "Hide modules" : n ? `Modules (${n} update${n > 1 ? "s" : ""})` : "Modules", action: "toggleModules", small: true, height: 28, variant: n && !showModules ? "primary" : "ghost" };
    }
    case "machine": return { type: "label", key: "c", text: ws ? `files/terminal/agent run on: ${ws.machineId}` : "no workspace", size: "xs", color: "muted" };
    case "versions": return { type: "label", key: "c", text: versionsSummary(), size: "xs", color: "muted", mono: true, grow: true };
    case "approvals": return { type: "approvalPanel", key: "c" };
    default: {
      const def = BAR_ITEMS[it];
      if (def?.slot) return { type: "slot", key: "c", module: def.slot, width: def.width || 180, height: 24 };
      return { type: "label", key: "c", text: it };
    }
  }
}

function barNode(b: BarId): UiNode | null {
  const bar = layout.bars[b];
  if (b === "bottom" && !bar.visible) return null;
  const items: UiNode[] = bar.items.map((it) => ({
    type: "dropZone", key: `baritem:${b}:${it}`, action: "dropBar", regions: ["left", "right"], grow: !!BAR_ITEMS[it].grow, children: [
      { type: "row", key: "r", gap: 3, align: "center", grow: !!BAR_ITEMS[it].grow, children: [
        { type: "dragHandle", key: "grip", payload: { kind: "item", id: it }, label: "⋮", width: 10, tooltip: `Drag to move "${BAR_ITEMS[it].title}"` },
        ...(BAR_ITEMS[it].spacer ? [BAR_ITEMS[it].grow ? { type: "spacer", key: "gap" } as UiNode : { type: "column", key: "gap", width: 12, children: [] } as UiNode] : [itemContent(it)]),
      ] },
    ] } as UiNode));
  if (!items.length) items.push({ type: "label", key: "empty", text: `${b} bar is empty — drag items here or add them from Layout`, size: "xs", color: "muted", grow: true });
  return { type: "dropZone", key: `bar:${b}`, action: "dropBar", regions: ["center"], grow: false, children: [
    b === "top"
      ? { type: "titleBar", key: "bar-" + b, children: items }
      : { type: "row", key: "bar-" + b, gap: 8, padding: 4, bg: "panel", border: true, align: "center", children: items },
  ] };
}

// ---- layout menu --------------------------------------------------------------------------------

function where(id: string): string {
  const l = locate(layout, id);
  if (!l) return "?";
  if (l.kind === "column") return `column ${l.col + 1}${layout.columns[l.col].panels.length > 1 ? `, #${l.idx + 1}` : ""}${layout.collapsed[id] ? " (collapsed)" : ""}`;
  if (l.kind === "bottom") return `bottom dock${layout.collapsed[id] || layout.bottom.collapsed ? " (collapsed)" : ""}`;
  return l.kind;
}

function layoutMenu(): UiNode {
  const panelRows: UiNode[] = Object.keys(PANELS).map((id) => {
    const k = locate(layout, id)?.kind;
    return { type: "row", key: "p-" + id, gap: 4, align: "center", children: [
      { type: "label", key: "n", text: PANELS[id].title, width: 120, weight: "bold", size: "sm" },
      { type: "label", key: "w", text: where(id), size: "xs", color: "muted", grow: true },
      { type: "button", key: "col", text: "Column", action: "toColumn", value: id, small: true, disabled: k === "column" },
      { type: "button", key: "bot", text: "Bottom", action: "toBottom", value: id, small: true, disabled: k === "bottom" },
      { type: "button", key: "flt", text: "Float", action: "float", value: id, small: true, disabled: k === "floating" },
      { type: "button", key: "win", text: "Window", action: "detach", value: id, small: true, disabled: k === "detached" },
      { type: "button", key: "hid", text: "Hide", action: "hide", value: id, small: true, disabled: k === "hidden" },
    ] } as UiNode;
  });
  return { type: "modal", key: "layout-modal", title: "Layout", closeAction: "toggleLayoutMenu", children: [
    { type: "label", key: "hint", text: "Drag panel titles (⠿) onto another panel's edge or center to re-dock. Drag dividers to resize; drag past the minimum to collapse. Everything here is the workspace-layout TypeScript module — it can be changed and hot-swapped like any other module.", size: "xs", color: "muted", wrap: true },
    { type: "label", key: "h1", text: "Rails", weight: "bold", size: "sm" },
    { type: "row", key: "sidebars", gap: 12, wrap: true, children: [
      { type: "toggle", key: "left-sidebar-visible", label: "Show left sidebar", checked: layout.showLeftSidebar, action: "toggleSidebar" },
      { type: "toggle", key: "right-sidebar-visible", label: "Show right sidebar", checked: layout.showRightSidebar, action: "toggleSidebar" },
    ] },
    { type: "divider", key: "d1" },
    { type: "label", key: "h2", text: "Panels", weight: "bold", size: "sm" },
    { type: "toggle", key: "collapsed-tray", label: "Show collapsed panels tray", checked: layout.showCollapsedTray, action: "toggleCollapsedTray", tooltip: "Restore buttons for collapsed panels. Sidebar buttons also restore them." },
    { type: "toggle", key: "panel-titles", label: "Show panel titles", checked: layout.showPanelTitles, action: "togglePanelTitles" },
    { type: "toggle", key: "panel-controls", label: "Show panel control buttons", checked: layout.showPanelControls, action: "togglePanelControls", tooltip: "Show collapse, float, detach, hide and dock buttons in panel headers. Panels remain accessible from Layout and the sidebar." },
    ...panelRows,
    { type: "divider", key: "d2" },
    { type: "row", key: "foot", gap: 6, children: [
      { type: "spacer", key: "sp" },
      { type: "button", key: "reset", text: "Reset appearance & layout", action: "resetLayout", small: true, variant: "danger" },
      { type: "button", key: "close", text: "Close", action: "toggleLayoutMenu", small: true },
    ] },
  ] };
}

function modulesModal(): UiNode {
  const installedRuntime = runtimePaths?.installedRuntime === true;
  const rank = (m: any) => (upd[m.id]?.status === "update-available" ? 0 : upd[m.id]?.status === "build-error" ? 1 : 2);
  const sorted = [...modules].sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
  const unavailable = sorted.filter(m => upd[m.id]?.status === "source-unavailable").length;
  const rows: UiNode[] = sorted.map((m) => {
    const u = upd[m.id];
    const versions = moduleVersions(m);
    const selected = m.active?.version === versions.bundled ? "bundled" : m.active?.version === versions.updated ? "updated" : "other";
    const st = installedRuntime ? { t: "Installed bundle", c: "muted" } : !u ? { t: "checking…", c: "muted" } : u.status === "update-available" ? { t: "● local source differs", c: "warning" } : u.status === "build-error" ? { t: "Build failed · see details", c: "danger" } : u.status === "source-unavailable" ? { t: "Installed bundle · no editable source", c: "muted" } : { t: "matches local source", c: "success" };
    return { type: "row", key: "m-" + m.id, gap: 6, align: "center", wrap: true, children: [
      { type: "label", key: "n", text: m.active ? m.active.label : `${m.id} (inactive)`, mono: true, size: "sm", width: 210 },
      { type: "select", key: `module-version:${m.id}`, value: selected, action: "moduleVersion", width: 170,
        options: [
          ...(versions.bundled !== undefined ? [{ value: "bundled", label: `${m.versions.find((v: any) => v.version === versions.bundled)?.origin === "plugin" ? "Installed" : "Bundled"} @${versions.bundled}` }] : []),
          ...(versions.updated !== undefined ? [{ value: "updated", label: `Updated @${versions.updated}` }] : []),
          ...(selected === "other" ? [{ value: "other", label: m.active ? `Saved @${m.active.version}` : "Inactive" }] : []),
        ], disabled: !!busy || m.id === "workspace-layout" || !m.active || versions.bundled === undefined || versions.updated === undefined,
        tooltip: m.id === "workspace-layout" ? "The Modules panel stays updated so this switch remains available." : "Switch saved builds without compiling. Bundled is this runtime's imported seed; Updated is its latest successfully activated custom build. Local source files are kept." } as UiNode,
      { type: "label", key: "k", text: m.kind, size: "xs", color: "muted", width: 50 },
      { type: "label", key: "u", text: st.t, size: "xs", color: st.c as any, width: 230, tooltip: u?.diagnostics || st.t },
      { type: "label", key: "e", text: m.lastError ? `⚠ ${m.lastError}` : `${m.versions.length} version(s); previous: ${m.previous.slice(-3).join(",") || "-"}`, size: "xs", color: m.lastError ? "danger" : "muted", grow: true },
      ...(!installedRuntime ? [{ type: "button", key: "b", text: "Build & activate", action: "rebuild", value: m.id, small: true, variant: u && u.status === "update-available" ? "primary" : "default", disabled: !!busy || u?.status === "source-unavailable" } as UiNode] : []),
      { type: "button", key: "r", text: "Rollback", action: "rollback", value: m.id, small: true, disabled: !!busy || !(m.previous && m.previous.length) },
    ] } as UiNode;
  });
  return { type: "modal", key: "modules-modal", title: "Modules (hot-swappable TypeScript)", width: 1120, closeAction: "toggleModules", children: [
    ...(!installedRuntime ? [{ type: "label", key: "hint", text: "These are local module builds, not app-release updates. Build & activate compiles the source used by this launch and replaces the active JavaScript after approval. A failed build keeps the active version running. Native app updates require a new app build and relaunch.", size: "xs", color: "muted", wrap: true } as UiNode] : []),
    { type: "label", key: "version-hint", text: "Use Bundled / Updated on each module to switch saved builds without compiling. Updated means the latest custom build that activated successfully. Switching keeps source files and app data. The Modules panel stays updated to keep these controls available. In development, Bundled refers to the imported seed build.", size: "xs", color: "muted", wrap: true },
    ...(runtimePaths ? [
      ...(!installedRuntime ? [{ type: "label", key: "source-path", text: `Editable built-in sources: ${runtimePaths.modulesRoot || runtimePaths.repoRoot + "/modules"}`, size: "xs", mono: true, wrap: true } as UiNode] : []),
      { type: "label", key: "plugin-path", text: `Installed plugins: ${runtimePaths.dataDir}/plugins`, size: "xs", mono: true, wrap: true } as UiNode,
      { type: "label", key: "artifact-path", text: `Saved module builds: ${runtimePaths.dataDir}/artifacts`, size: "xs", mono: true, wrap: true } as UiNode,
    ] : []),
    { type: "label", key: "storage-hint", text: "Manage plugins and live updates in Settings → Plugins. Each plugin can include services, panels and bar items. Workflow commands run on the workspace machine.", size: "xs", color: "muted", wrap: true },
    ...(!installedRuntime ? [{ type: "row", key: "upd-bar", gap: 6, align: "center", children: [
      { type: "label", key: "upd-sum", text: scanningUpd ? "Checking module sources for updates…" : updSummary.available.length ? `${updSummary.available.length} local build(s) differ from active modules` : updSummary.errors.length ? "No local changes ready to activate." : unavailable ? `No local updates found; ${unavailable} installed bundles have no editable source.` : "All modules match their local sources.", size: "sm", color: updSummary.available.length ? "warning" : "muted", grow: true },
      { type: "button", key: "upd-all", text: `Build & activate changes (${updSummary.available.length})`, action: "activateAll", small: true, variant: "primary", disabled: !!busy || !updSummary.available.length },
      { type: "button", key: "upd-scan", text: "Rescan", action: "rescan", small: true, disabled: scanningUpd || !!busy, tooltip: "Rebuild every module in memory and compare with the active version" },
    ] } as UiNode] : []),
    ...(!installedRuntime && updSummary.errors.length ? [{ type: "dropdown", key: "module-errors", text: `${updSummary.errors.length} build ${updSummary.errors.length === 1 ? "error" : "errors"} · show details`,
      open: showModuleErrors, action: "toggleModuleErrors", menuWidth: 680, maxHeight: 360, children: [
        { type: "label", key: "kept", text: "Active modules were kept. Compiler diagnostics are listed below.", size: "xs", color: "muted", wrap: true },
        ...updSummary.errors.map((id): UiNode => ({ type: "column", key: `build-error:${id}`, gap: 4, children: [
          { type: "label", key: "module", text: id, weight: "semibold", size: "sm" },
          { type: "label", key: "diagnostics", text: upd[id]?.diagnostics || "Build failed", size: "xs", color: "danger", wrap: true, selectable: true },
        ] })),
      ] } as UiNode] : []),
    ...(busy ? [{ type: "progress", key: "busy", indeterminate: true, label: busy } as UiNode] : []),
    ...(diag ? [{ type: "status", key: "diag", text: diag, level: diag.startsWith("✓") ? "success" : "error" } as UiNode] : []),
    ...Object.entries(deferredSwaps).map(([id, d]): UiNode => ({ type: "row", key: `deferred:${id}`, gap: 6, align: "center", children: [
      { type: "status", key: "reason", level: "warn", text: d.reason, grow: true },
      { type: "button", key: "force", text: "Force", action: "forceSwap", value: id, small: true, variant: "danger", disabled: !!busy, tooltip: "Replace this module now without waiting for it to finish. Its current work may be interrupted or lost." },
    ] })),
    { type: "column", key: "list", gap: 2, scroll: true, children: rows },
  ] };
}

// ---- module ---------------------------------------------------------------------------------------

function panelVisible(id: string): boolean { return visibleIn(layout, id); }
function revealPanel(ctx: ModuleContext, id: string) { if (typeof id === "string" && Object.prototype.hasOwnProperty.call(PANELS, id)) set(ctx, showPanel(layout, id, panelSharing)); }
function publishPanels(ctx: ModuleContext) {
  ctx.state.set("workspace-layout.panels", Object.fromEntries(Object.keys(PANELS).map((id) => [id, panelVisible(id)])));
}
function toggleSidebarPanel(ctx: ModuleContext, id: string) {
  if (typeof id !== "string" || !Object.prototype.hasOwnProperty.call(PANELS, id)) return;
  if (PANELS[id].pinned && panelVisible(id)) return;
  if (panelVisible(id)) {
    const place = locate(layout, id);
    set(ctx, place?.kind === "floating" || place?.kind === "detached" ? moveTo(layout, id, "hidden") : { ...layout, collapsed: { ...layout.collapsed, [id]: true } });
  } else revealPanel(ctx, id);
}

function set(ctx: ModuleContext, next: Layout) {
  layout = enforcePanelSharing({ ...next, bars: { ...next.bars, top: { ...next.bars.top, visible: true } } }, panelSharing);
  publishPanels(ctx);
  publishSettings();
  save();
  ctx.ui.invalidate();
}

// Reset only UI customization; sessions, workflows, credentials and plugin enablement stay intact.
async function resetCustomization(ctx: ModuleContext) {
  const nextLayout = enforcePanelSharing(defaultLayout(), defaultPanelSharing());
  const nextTables = normalizeTableStyle(defaultSettings["ui-tables.v1"]);
  const values: Record<string, any> = {
    "layout.v1": nextLayout, "activity-sidebar.v1": defaultSidebarButtons(), "sidebar-order.v1": defaultSidebarOrder(), "panel-sharing.v1": defaultPanelSharing(),
    "ui-tables.v1": nextTables, ...Object.fromEntries(Object.entries(defaultSettings).filter(([key]) => key.startsWith("appearance."))), "appearance.ambientMotion": true, "appearance.effects": "reduced", "appearance.focusMode": false, "appearance.activityFps": "30",
  };
  for (const [key, value] of Object.entries(values)) await ctx.modules.call("persistence", "settings.set", { key, value });
  sidebarButtons = defaultSidebarButtons(); sidebarOrder = defaultSidebarOrder(); panelSharing = defaultPanelSharing(); tableStyle = nextTables;
  groupBySpace = true; await ctx.modules.call("persistence", "settings.set", { key: "sidebar-grouping.v1", value: true });
  publishSharing(ctx);
  fontFamily = values["appearance.fontFamily"]; fontSize = values["appearance.fontSize"]; fontWeight = values["appearance.fontWeight"];
  mode = values["appearance.mode"]; animations = animationsOf(values["appearance.animations"]); ambientMotion = values["appearance.ambientMotion"] !== false; effects = surfaceEffectsOf(values["appearance.effects"]); focusMode = false; activityFps = activityFpsOf(values["appearance.activityFps"]); appearanceTheme = themeOf(values["appearance.theme"]); publishAppearance(ctx); panelOpacity = values["appearance.panelOpacity"];
  projectsBackground = values["appearance.projectsBackground"]; syntaxScheme = values["appearance.syntaxScheme"];
  ctx.state.set("workspace-layout.projectsBackgroundOpacity", projectsBackgroundOpacity());
  ctx.state.set("workspace-layout.sidebarButtons", sidebarButtons);
  ctx.state.set("workspace-layout.sidebarOrder", sidebarOrder);
  ctx.state.set("workspace-layout.tableStyle", tableStyle);
  ctx.events.emit("workspace-layout.tableStyleChanged", {});
  set(ctx, nextLayout);
}

const mod: AppModule = {
  id: "workspace-layout",
  moduleApiVersion: 1,
  async activate(ctx, prev) {
    runtimePaths = ctx.host.env.info();
    save = debounce(() => { ctx.modules.call("persistence", "settings.set", { key: "layout.v1", value: layout as any }).catch((e) => ctx.log.warn("save layout", errMsg(e))); }, 300);
    if (prev) { showModules = !!prev.showModules; showLayout = !!prev.showLayout; }
    // Panels must be known before a persisted layout is repaired against them.
    try { applyContributions(await loadContributions(ctx)); } catch (e) { ctx.log.warn("load plugins", errMsg(e)); }
    try {
      layout = repair(prev && prev.layout ? prev.layout : await ctx.modules.call("persistence", "settings.get", { key: "layout.v1" }));
    } catch (e) { ctx.log.warn("load layout", errMsg(e)); layout = defaultLayout(); }
    try {
      sidebarButtons = normalizeSidebarButtons((prev as any)?.sidebarButtons ?? await savedSetting(ctx, "activity-sidebar.v1") ?? defaultSidebarButtons());
    } catch (e) { ctx.log.warn("load sidebar buttons", errMsg(e)); sidebarButtons = defaultSidebarButtons(); }
    ctx.state.set("workspace-layout.sidebarButtons", sidebarButtons);
    try { sidebarOrder = normalizeSidebarOrder((prev as any)?.sidebarOrder ?? await savedSetting(ctx, "sidebar-order.v1") ?? defaultSidebarOrder()); }
    catch { sidebarOrder = defaultSidebarOrder(); }
    ctx.state.set("workspace-layout.sidebarOrder", sidebarOrder);
    try { tableStyle = normalizeTableStyle((prev as any)?.tableStyle ?? await ctx.modules.call("persistence", "settings.get", { key: "ui-tables.v1" })); }
    catch { tableStyle = normalizeTableStyle(null); }
    ctx.state.set("workspace-layout.tableStyle", tableStyle);
    try { panelSharing = normalizePanelSharing((prev as any)?.panelSharing ?? await savedSetting(ctx, "panel-sharing.v1") ?? defaultPanelSharing()); }
    catch (e) { ctx.log.warn("load panel sharing", errMsg(e)); panelSharing = defaultPanelSharing(); }
    layout = enforcePanelSharing(layout, panelSharing);
    const savedGrouping = (prev as any)?.groupBySpace ?? await ctx.modules.call("persistence", "settings.get", { key: "sidebar-grouping.v1" });
    groupBySpace = typeof savedGrouping === "boolean" ? savedGrouping : true;
    publishSharing(ctx);
    const savedFont = await ctx.modules.call("persistence", "settings.get", { key: "appearance.fontFamily" });
    fontFamily = fontOptions.some(option => option.value === savedFont) ? savedFont : "JetBrains Mono";
    const savedSize = await ctx.modules.call("persistence", "settings.get", { key: "appearance.fontSize" });
    const savedWeight = await ctx.modules.call("persistence", "settings.get", { key: "appearance.fontWeight" });
    fontSize = fontSizeOf(savedSize);
    fontWeight = weightOptions.some(option => option.value === savedWeight) ? savedWeight : "400";
    const savedMode = await ctx.modules.call("persistence", "settings.get", { key: "appearance.mode" });
    mode = savedMode === "light" || savedMode === "dark" ? savedMode : "system";
    animations = animationsOf(await ctx.modules.call("persistence", "settings.get", { key: "appearance.animations" }));
    ambientMotion = (await ctx.modules.call("persistence", "settings.get", { key: "appearance.ambientMotion" })) !== false;
    effects = surfaceEffectsOf(await ctx.modules.call("persistence", "settings.get", { key: "appearance.effects" }));
    focusMode = (await ctx.modules.call("persistence", "settings.get", { key: "appearance.focusMode" })) === true;
    activityFps = activityFpsOf(await ctx.modules.call("persistence", "settings.get", { key: "appearance.activityFps" }));
    const savedTheme = await ctx.modules.call("persistence", "settings.get", { key: "appearance.theme" });
    appearanceTheme = themeOf(savedTheme);
    publishAppearance(ctx);
    const savedRails = await ctx.modules.call("persistence", "settings.get", { key: "rail-expanded.v1" }).catch(() => null);
    railExpanded = savedRails && typeof savedRails === "object" && !Array.isArray(savedRails) ? Object.fromEntries(Object.entries(savedRails).filter(([, v]) => typeof v === "boolean")) as Record<string, boolean> : {};
    ctx.state.set("workspace-layout.railExpanded", railExpanded);
    const savedOpacity = await ctx.modules.call("persistence", "settings.get", { key: "appearance.panelOpacity" });
    panelOpacity = String(percentOf(savedOpacity, { airy: 40, balanced: 60, solid: 85 }, 20, 100, 60));
    const savedProjectsBackground = await ctx.modules.call("persistence", "settings.get", { key: "appearance.projectsBackground" });
    projectsBackground = String(percentOf(savedProjectsBackground, { off: 0, subtle: 12, visible: 24 }, 0, 40, 12));
    ctx.state.set("workspace-layout.projectsBackgroundOpacity", projectsBackgroundOpacity());
    const savedScheme = await ctx.modules.call("persistence", "settings.get", { key: "appearance.syntaxScheme" });
    await loadSchemes(ctx);
    syntaxScheme = typeof savedScheme === "string" ? savedScheme : "default";
    publishSettings = exportSettings(ctx, () => [{ key: "appearance", title: "Appearance", group: "Appearance", layout: "table", fields: [
      { key: "theme", label: "Theme", type: "select", value: appearanceTheme, options: themeOptions,
        description: "Ember: graphite or warm paper with an ember-orange accent. Sakura Twilight: an original anime wallpaper with floating indigo glass and pink accents." },
      ...(appearanceTheme === "anime" ? [{ key: "panelOpacity", label: "Panel opacity", type: "range" as const, value: String(panelPercent()), min: 20, max: 100, step: 5, unit: "%",
        description: "Lower keeps the wallpaper visible; higher is easier to read." }] : []),
      { key: "projectsBackground", label: "Projects background", type: "range", value: String(backgroundPercent()), min: 0, max: 40, step: 2, unit: "%",
        description: "Strength of the faint dove behind the project list. 0% hides it." },
      { key: "mode", label: "Color mode", type: "select", value: mode, options: modeOptions,
        description: "Ember follows this color mode. Sakura Twilight uses its own twilight palette." },
      { key: "focusMode", label: "Focus mode", type: "toggle", value: focusMode,
        description: "Removes the gaps and rounded corners around panels and rails to fit more content. Also in the expanded Workspace rail, next to Collapse." },
      { key: "animations", label: "Animations", type: "select", value: animations, options: animationOptions,
        description: "Menus, popovers, tooltips, notifications and buttons. Follow system uses fades only when Reduce Motion is on." },
      { key: "activityFps", label: "Activity animation", type: "select", value: String(activityFps), options: activityOptions,
        description: "Frame rate for spinners, busy rows, background dust and workflow sparks. Only the animated area is redrawn; higher rates cost some CPU per frame while agents work." },
      ...(appearanceTheme === "ember" ? [{ key: "ambientMotion", label: "Background motion", type: "toggle" as const, value: ambientMotion,
        description: "Ember's slowly drifting dust. Off keeps the glow and lets the window stay still while idle, which saves GPU and battery." },
      { key: "effects", label: "Panel effects", type: "select" as const, value: effects, options: effectsOptions,
        description: "Sheen and shadow on docked panels and rails. Every animation frame redraws them, so Reduced drops the large shadow and Flat also drops the sheen. Floating panels and menus keep the full look." }] : []),
    ] }, { key: "syntax", title: "Syntax colors", group: "Appearance", layout: "table", fields: [
      { key: "scheme", label: "Color scheme", type: "select", value: allSchemes().some(s => s.id === syntaxScheme) ? syntaxScheme : "default",
        options: allSchemes().map(s => ({ value: s.id, label: s.id.startsWith("custom:") ? `${s.name} (custom)` : s.name })),
        description: "Highlighting in the editor, diffs and Markdown code. Each scheme has light and dark variants." },
      { key: "reload", label: "Custom schemes", type: "action", buttonLabel: "Reload",
        description: `Add .json files to ${schemesDir} (see the bundled schemes in sdk/syntax-schemes.ts for the format), then reload.${customSchemes.length ? ` Loaded ${customSchemes.length}.` : ""}${schemeProblems.length ? ` Problems: ${schemeProblems.join("; ")}` : ""}` },
    ] }, { key: "typography", title: "Typography", group: "Appearance", layout: "table", fields: [
      { key: "fontFamily", label: "Interface font", type: "select", value: fontFamily, options: fontOptions,
        description: "Applies to panels, chat, file previews and terminals. JetBrains Mono is bundled." },
      { key: "fontSize", label: "Text size", type: "range", value: fontSize, min: 12, max: 20, step: 1, unit: " px" },
      { key: "fontWeight", label: "Text weight", type: "select", value: fontWeight, options: weightOptions },
    ] }, { key: "panel-sharing", title: "Panel sharing", group: "Workspace", layout: "table",
      description: "Panels assigned to the same shared space replace each other when opened. Independent panels keep their own space.",
      fields: Object.keys(PANELS).map(id => ({ key: id, label: PANELS[id].title, type: "select" as const,
        value: panelSharing[id] || "", options: sharingOptions(panelSharing),
        description: panelSharing[id] ? `Shares with: ${Object.keys(PANELS).filter(other => other !== id && panelSharing[other] === panelSharing[id]).map(other => PANELS[other].title).join(", ") || "no other panels assigned yet"}` : undefined })),
    }, { key: "tables", title: "Tables & lists", group: "Appearance", layout: "table",
      description: "Set the density and presentation of settings tables and native lists. Individual panels can supply their own row sizes.", fields: [
        { key: "density", label: "Row density", type: "select", value: tableStyle.density, options: [{ value: "compact", label: "Compact" }, { value: "comfortable", label: "Comfortable" }, { value: "spacious", label: "Spacious" }] },
        { key: "stripes", label: "Alternating row backgrounds", type: "toggle", value: tableStyle.stripes },
        { key: "dividers", label: "Row divider lines", type: "toggle", value: tableStyle.dividers },
      ],
    }, { key: "workspace-chrome", title: "Rails & panel controls", group: "Workspace", layout: "table", fields: [
      { key: "showLeftSidebar", label: "Workspace rail (left)", type: "toggle", value: layout.showLeftSidebar },
      { key: "showRightSidebar", label: "Assistant rail (right)", type: "toggle", value: layout.showRightSidebar },
      { key: "showPanelTitles", label: "Panel titles", type: "toggle", value: layout.showPanelTitles },
      { key: "showPanelControls", label: "Panel header buttons", type: "toggle", value: layout.showPanelControls },
      { key: "showCollapsedTray", label: "Collapsed panels tray", type: "toggle", value: layout.showCollapsedTray,
        description: "Show restore buttons for collapsed panels under the workspace. Sidebar buttons restore collapsed panels either way." },
    ] }], async (section, key, value) => {
      if (section === "tables") {
        const next = normalizeTableStyle({ ...tableStyle, [key]: value });
        await ctx.modules.call("persistence", "settings.set", { key: "ui-tables.v1", value: next });
        tableStyle = next; ctx.state.set("workspace-layout.tableStyle", next); ctx.events.emit("workspace-layout.tableStyleChanged", {}); return;
      }
      if (section === "workspace-chrome") {
        if (typeof value !== "boolean" || !["showLeftSidebar", "showRightSidebar", "showPanelTitles", "showPanelControls", "showCollapsedTray"].includes(key)) throw new Error("Invalid panel preference");
        const next = { ...layout, [key]: value };
        await ctx.modules.call("persistence", "settings.set", { key: "layout.v1", value: next }); set(ctx, next); return;
      }
      if (section === "panel-sharing") {
        if (!PANELS[key] || typeof value !== "string" || !sharingOptions(panelSharing).some(o => o.value === value)) throw new Error("Invalid shared space");
        const next = { ...panelSharing }; if (value) next[key] = value; else delete next[key];
        await ctx.modules.call("persistence", "settings.set", { key: "panel-sharing.v1", value: next });
        panelSharing = next; publishSharing(ctx);
        set(ctx, enforcePanelSharing(layout, panelSharing));
        return;
      }
      if (section === "syntax") {
        if (key !== "scheme" || !allSchemes().some(s => s.id === value)) throw new Error("Unknown syntax color scheme");
        await ctx.modules.call("persistence", "settings.set", { key: "appearance.syntaxScheme", value });
        syntaxScheme = String(value); ctx.ui.invalidate();
        return;
      }
      if (section === "appearance") {
        if (key === "projectsBackground" || key === "panelOpacity") {
          const next = key === "panelOpacity" ? String(percentOf(value, {}, 20, 100, 60)) : String(percentOf(value, {}, 0, 40, 12));
          await ctx.modules.call("persistence", "settings.set", { key: `appearance.${key}`, value: next });
          if (key === "panelOpacity") panelOpacity = next; else projectsBackground = next;
          ctx.ui.invalidate();
          ctx.state.set("workspace-layout.projectsBackgroundOpacity", projectsBackgroundOpacity());
          return;
        }
        if (key === "theme") {
          if (!themeOptions.some(option => option.value === value)) throw new Error("Invalid appearance preference");
          await ctx.modules.call("persistence", "settings.set", { key: "appearance.theme", value });
          appearanceTheme = String(value);
          publishAppearance(ctx);
          ctx.ui.invalidate();
          return;
        }
        if (key === "activityFps") {
          if (!activityOptions.some(option => option.value === value)) throw new Error("Invalid activity animation preference");
          await ctx.modules.call("persistence", "settings.set", { key: "appearance.activityFps", value });
          activityFps = activityFpsOf(value);
          ctx.ui.invalidate();
          return;
        }
        if (key === "effects") {
          if (!effectsOptions.some(option => option.value === value)) throw new Error("Invalid panel effects preference");
          await ctx.modules.call("persistence", "settings.set", { key: "appearance.effects", value });
          effects = surfaceEffectsOf(value);
          publishAppearance(ctx);
          ctx.ui.invalidate();
          return;
        }
        if (key === "focusMode") { await applyAppearance(ctx, { focusMode: value }); return; }
        if (key === "ambientMotion") {
          if (typeof value !== "boolean") throw new Error("Invalid background motion preference");
          await ctx.modules.call("persistence", "settings.set", { key: "appearance.ambientMotion", value });
          ambientMotion = value;
          publishSettings();
          ctx.ui.invalidate();
          return;
        }
        if (key === "animations") {
          if (!animationOptions.some(option => option.value === value)) throw new Error("Invalid animation preference");
          await ctx.modules.call("persistence", "settings.set", { key: "appearance.animations", value });
          animations = animationsOf(value);
          ctx.ui.invalidate();
          return;
        }
        if (key !== "mode" || !modeOptions.some(option => option.value === value)) throw new Error("Invalid appearance preference");
        await ctx.modules.call("persistence", "settings.set", { key: "appearance.mode", value });
        mode = value as typeof mode;
        publishAppearance(ctx);
        ctx.ui.invalidate();
        return;
      }
      if (section !== "typography") throw new Error("Unknown settings section");
      if (key === "fontSize") value = fontSizeOf(value);
      const options = key === "fontFamily" ? fontOptions : key === "fontWeight" ? weightOptions : [];
      if (typeof value !== "string" || (key !== "fontSize" && !options.some(option => option.value === value))) throw new Error("Invalid typography preference");
      await ctx.modules.call("persistence", "settings.set", { key: `appearance.${key}`, value });
      if (key === "fontFamily") fontFamily = value;
      else if (key === "fontSize") fontSize = value;
      else fontWeight = value;
    }, { reset: { label: "Reset appearance & layout", run: () => resetCustomization(ctx) },
      action: async (section, key) => { if (section === "syntax" && key === "reload") { await loadSchemes(ctx); publishSettings(); ctx.ui.invalidate(); } } });
    ws = ctx.state.get("workspace.selected") || null;
    ctx.state.watch("workspace.selected", (v: any) => { ws = v; ctx.ui.invalidate(); });
    ctx.events.on("agents-panel.openMcps", () => revealPanel(ctx, "mcps"));
    ctx.events.on("terminal-panel.reveal", (event: any) => { if (event.workspaceId === ws?.id) revealPanel(ctx, "terminal"); });
    ctx.events.on("ai.openMcps", () => revealPanel(ctx, "mcps"));
    ctx.events.on("workflows-panel.reveal", () => revealPanel(ctx, "workflows"));
    ctx.events.on("workflows-panel.close", (event: any) => {
      if (event?.workspaceId === ws?.id && panelVisible("workflows")) toggleSidebarPanel(ctx, "workflows");
    });
    const revealRunConfigurations = (event: any) => { if (event?.workspaceId === ws?.id) revealPanel(ctx, "run-configurations"); };
    ctx.events.on("viewer.runConfiguration", revealRunConfigurations);
    ctx.events.on("run-bar.editConfiguration", revealRunConfigurations);
    ctx.events.on("run-configurations-panel.edit", revealRunConfigurations);
    ctx.events.on("workspace-layout.revealPanel", (event: any) => { if (event?.workspaceId === ws?.id && ["run", "run-configurations"].includes(event.id)) revealPanel(ctx, event.id); });
    ctx.events.on("run-bar.reveal", (event: any) => { if (event?.workspaceId === ws?.id) revealPanel(ctx, "run"); });
    ctx.events.on("run.reveal", (event: any) => { if (event?.workspaceId === ws?.id) revealPanel(ctx, "run"); });
    ctx.events.on("run-panel.openLocation", (event: any) => { if (event?.workspaceId === ws?.id) revealPanel(ctx, "viewer"); });
    ctx.events.on("debug-panel.reveal", (event: any) => { if (event?.workspaceId === ws?.id) revealPanel(ctx, "debug"); });
    ctx.events.on("ai.chatOpened", () => revealPanel(ctx, "ai"));
    ctx.events.on("workspace.viewChanged", (event: any) => {
      if (event?.workspaceId === ws?.id && event?.changed?.includes("previewPath") && event.previewPath) revealPanel(ctx, "viewer");
    });
    ctx.events.on("workspace-layout.revealPanel", (event: any) => {
      if (!event?.workspaceId || event.workspaceId === ws?.id) revealPanel(ctx, event?.id);
    });
    ctx.events.on("kernel.modules.changed", () => loadModules(ctx));
    ctx.events.on("module-dev.updatesChanged", () => loadUpdates(ctx, false));
    subscribeSidebars(ctx);
    stopContributions = watchContributions(ctx, (c) => {
      const changed = applyContributions(c);
      publishSettings();
      subscribeSidebars(ctx);
      if (changed) set(ctx, repair(layout));
      else ctx.ui.invalidate();
    });
    publishPanels(ctx);
    await loadModules(ctx);
    loadUpdates(ctx, false);
  },
  deactivate() {
    stopContributions?.();
    for (const stop of sidebarSubscriptions.values()) stop();
    sidebarSubscriptions.clear();
  },
  snapshot: () => ({ showModules, showLayout, layout, sidebarButtons, sidebarOrder, tableStyle, panelSharing, groupBySpace }),
  methods: {
    getLayout: () => layout,
    setLayout: (ctx, a) => { set(ctx, repair(a.layout)); return layout; },
    resetLayout: (ctx) => { set(ctx, defaultLayout()); return layout; },
    /** Rail entry points (also reachable by event, see subscribeSidebars). */
    openLayout: async (ctx) => { await openFromRail(ctx, "layout"); return true; },
    openModules: async (ctx) => { await openFromRail(ctx, "modules"); return true; },
    setAppearance: (ctx, a) => applyAppearance(ctx, a),
  },
  render(): UiNode {
    const palette = appearanceTheme === "anime" ? animePalette(panelOpacity) : emberPalette;
    const kids: UiNode[] = [{ type: "theme", key: "color-scheme", applicationIcon,
      motion: { mode: animations, activityFps, experimentalDockReveal: panelMotion(), menu: anchoredMotion, tooltip: tooltipMotion, interaction: interactionMotion },
      chrome: { toasts: { transition: toastMotion }, window: { titlebar: "hidden", trafficLights: { ...haloTrafficLights(focusMode), ...(layout.showLeftSidebar && railExpanded["left-sidebar"] !== true ? { hidden: "hover" as const } : {}) } } }, controls: { listRowHeight: listRowHeight(tableStyle), stripedRows: tableStyle.stripes, rowDividers: tableStyle.dividers }, palette, terminal: appearanceTheme === "anime" ? { light: animeTerminal, dark: animeTerminal } : emberTerminal, typography: typography(fontFamily, fontSize, fontWeight), ...(mode === "system" ? {} : { mode }),
      syntax: editorTheme(allSchemes().find(s => s.id === syntaxScheme), palette) }];
    // One shell: no top or bottom bars. Their contents live in the Halo rails (sdk/halo-rail.ts),
    // which open Layout, Modules and Settings through this module's methods.
    // Overlay plugins (e.g. settings) render modals; their slots must not reserve dock space.
    for (const o of contributions?.overlays || []) {
      kids.push({ type: "column", key: `overlay:${o.module}`, height: 0, children: [{ type: "slot", key: "slot", module: o.module }] });
    }
    const collapsed = collapsedPanels();
    const sidebars = (side: "left" | "right") => (side === "left" ? layout.showLeftSidebar : layout.showRightSidebar)
      ? (contributions?.sidebars || []).filter((s) => s.side === side).map((s) => ({ type: "slot", key: `sidebar:${s.module}`, module: s.module, width: sidebarWidths[s.module] || haloSlotWidth(s.side, false, focusMode), layoutTransition: sidebarMotion } as UiNode))
      : [];
    kids.push({ type: "row", key: "workspace-content", grow: true, align: "stretch", children: [
      ...sidebars("left"),
      { type: "column", key: "workspace-panels", grow: true, padding: focusMode ? 0 : 8, children: [dockArea(), ...(collapsed ? [collapsed] : [])] },
      ...sidebars("right"),
    ] });
    for (const [id, g] of Object.entries(layout.floating)) {
      kids.push({ type: "floating", key: "float:" + id, title: PANELS[id].title, x: g.x, y: g.y, width: g.width, height: g.height, moveAction: "moveFloat", children: [panelBody(id, "float")] } as UiNode);
    }
    for (const [id, g] of Object.entries(layout.detached)) {
      kids.push({ type: "window", key: "win:" + id, title: `Hato — ${PANELS[id].title}`, width: g.width, height: g.height, closeAction: "windowClosed", children: [panelBody(id, "window")] } as UiNode);
    }
    if (showLayout) kids.push(layoutMenu());
    if (showModules) kids.push(modulesModal());
    return { type: "column", key: "layout-root", grow: true, ...(appearanceTheme === "anime" ? { backgroundImage: animeWallpaper, style: { background: "#11152b" } } : { ambient: ambientMotion ? emberAmbient : emberAmbientStill, style: { background: "background" } }), children: kids };
  },
  async onEvent(ctx, ev) {
    const v: any = ev.value;
    const dockBack = (id: string) => moveTo(layout, id, homeOf(id));
    switch (ev.action) {
      case "toggleSidebar": {
        const side = typeof v === "boolean" ? ev.key === "left-sidebar-visible" ? "left" : ev.key === "right-sidebar-visible" ? "right" : null : v;
        if (side === "left" || side === "right") {
          const field = side === "left" ? "showLeftSidebar" : "showRightSidebar";
          set(ctx, { ...layout, [field]: typeof v === "boolean" ? v : !layout[field] });
        }
        break;
      }
      case "toggleCollapsedTray": set(ctx, { ...layout, showCollapsedTray: typeof v === "boolean" ? v : !layout.showCollapsedTray }); break;
      case "togglePanelTitles": set(ctx, { ...layout, showPanelTitles: typeof v === "boolean" ? v : !layout.showPanelTitles }); break;
      case "togglePanelControls": set(ctx, { ...layout, showPanelControls: typeof v === "boolean" ? v : !layout.showPanelControls }); break;
      case "openSettings": await ctx.modules.call("settings", "open"); break;
      case "openPlugins": await ctx.modules.call("settings", "open", { category: "plugins" }); break;
      // -- docking / panels
      case "dropPanel": {
        if (v && v.payload && v.payload.kind === "panel" && typeof v.zone === "string" && v.zone.startsWith("panel:")) {
          set(ctx, showPanel(dropPanel(layout, v.payload.id, v.zone.slice(6), v.region), v.payload.id, panelSharing));
        }
        break;
      }
      case "toggleCollapse": {
        const c = { ...layout.collapsed };
        c[v] = !c[v];
        const next = { ...layout, collapsed: c };
        if (!c[v] && layout.bottom.panels.includes(v)) next.bottom = { ...layout.bottom, collapsed: false };
        set(ctx, !c[v] ? showPanel(next, v, panelSharing) : next);
        break;
      }
      case "expandBottom": {
        const c = { ...layout.collapsed };
        for (const p of layout.bottom.panels) delete c[p];
        set(ctx, { ...layout, collapsed: c, bottom: { ...layout.bottom, collapsed: false } });
        break;
      }
      case "collapse": {
        const i = v && typeof v.index === "number" ? v.index : -1;
        const c = { ...layout.collapsed };
        let next: Layout = { ...layout, collapsed: c };
        if (ev.key === "cols" && layout.columns[i]) for (const p of layout.columns[i].panels) c[p] = true;
        else if (ev.key.startsWith("col:")) { const col = layout.columns[Number(ev.key.slice(4))]; if (col && col.panels[i]) c[col.panels[i]] = true; }
        else if (ev.key === "bottom" && layout.bottom.panels[i]) c[layout.bottom.panels[i]] = true;
        else if (ev.key === "main" && i === 1) next = { ...next, bottom: { ...layout.bottom, collapsed: true } };
        set(ctx, next);
        break;
      }
      case "resize": {
        const s: number[] = v && Array.isArray(v.sizes) ? v.sizes : [];
        const next: Layout = JSON.parse(JSON.stringify(layout));
        if (ev.key === "cols" && s.length === next.columns.length) next.columns.forEach((c, i) => (c.size = s[i]));
        else if (ev.key === "main" && s.length === 2) next.mainSizes = [s[0], s[1]];
        else if (ev.key === "bottom" && s.length === next.bottom.panels.length) next.bottom.sizes = s;
        else if (ev.key.startsWith("col:")) { const col = next.columns[Number(ev.key.slice(4))]; if (col && s.length === col.panels.length) col.sizes = s; }
        set(ctx, next);
        break;
      }
      case "float": set(ctx, showPanel(moveTo(layout, v, "floating"), v, panelSharing)); break;
      case "detach": set(ctx, showPanel(moveTo(layout, v, "detached"), v, panelSharing)); break;
      case "hide": set(ctx, moveTo(layout, v, "hidden")); break;
      case "dock": set(ctx, showPanel(dockBack(v), v, panelSharing)); break;
      case "toColumn": set(ctx, showPanel(moveTo(layout, v, "column"), v, panelSharing)); break;
      case "toBottom": set(ctx, showPanel(moveTo(layout, v, "bottom"), v, panelSharing)); break;
      case "moveFloat": {
        const id = ev.key.slice("float:".length);
        if (layout.floating[id] && v) set(ctx, { ...layout, floating: { ...layout.floating, [id]: { x: v.x, y: v.y, width: v.width, height: v.height } } });
        break;
      }
      case "windowClosed": set(ctx, dockBack(ev.key.slice("win:".length))); break;
      // -- bars
      case "dropBar": {
        if (!v || !v.payload || v.payload.kind !== "item") break;
        const zone: string = v.zone || "";
        if (zone.startsWith("bar:")) set(ctx, moveBarItem(layout, v.payload.id, zone.slice(4) as BarId, null));
        else if (zone.startsWith("baritem:")) {
          const [, bar, target] = zone.split(":");
          if (target !== v.payload.id) set(ctx, moveBarItem(layout, v.payload.id, bar as BarId, target, v.region === "right"));
        }
        break;
      }
      case "toggleBar": {
        const b = typeof v === "boolean" ? (ev.key === "tb" ? "top" : ev.key === "bb" ? "bottom" : null) : v;
        if (b !== "bottom") break;
        set(ctx, { ...layout, bars: { ...layout.bars, [b]: { ...layout.bars[b], visible: typeof v === "boolean" ? v : !layout.bars[b].visible } } });
        break;
      }
      case "itemToBar": set(ctx, moveBarItem(layout, v.item, v.bar, null)); break;
      case "removeItem": set(ctx, removeBarItem(layout, v)); break;
      case "toggleModuleErrors": showModuleErrors = ev.value === true; ctx.ui.invalidate(); break;
      case "resetLayout": await resetCustomization(ctx); break;
      case "toggleLayoutMenu": showLayout = !showLayout; break;
      // -- modules window
      case "toggleModules": showModules = !showModules; diag = null; deferredSwaps = {}; if (showModules) { await loadModules(ctx); loadUpdates(ctx, true); } break;
      case "rescan": await loadUpdates(ctx, true, true); break;
      case "activateAll": {
        busy = `Updating ${updSummary.available.join(", ")}…`; diag = null; deferredSwaps = {}; ctx.ui.invalidate();
        try {
          const r = await ctx.modules.call("module-dev", "activateUpdates", {}, { timeoutMs: 1800000 });
          const failed = r.results.filter((x: any) => !x.ok && !noteDeferredBuild(String(x.id), x));
          diag = r.ok ? `✓ updated ${r.results.map((x: any) => x.label).join(", ")}` : failed.length ? failed.map((x: any) => `${x.id}: ${x.error}`).join("\n") : null;
        } catch (e) { diag = errMsg(e); }
        busy = null;
        await loadModules(ctx);
        await loadUpdates(ctx, true);
        break;
      }
      case "moduleVersion": {
        const id = ev.key.slice("module-version:".length);
        if (!ev.key.startsWith("module-version:") || id === "workspace-layout" || busy || !["bundled", "updated"].includes(v)) break;
        const current = (await ctx.modules.call("module-dev", "list")).find((m: any) => m.id === id);
        if (!current?.active) break;
        const target = moduleVersions(current)[v as "bundled" | "updated"];
        if (target === undefined || target === current.active.version) break;
        busy = `Switching ${id} to ${v}…`; diag = null; delete deferredSwaps[id]; ctx.ui.invalidate();
        try {
          const r = await ctx.modules.call("module-dev", "rollback", { id, toVersion: target }, { timeoutMs: 900000 });
          diag = `✓ ${r.label || id} active (${v})`;
        } catch (e: any) {
          if (e?.code === "EDEFERRED") deferredSwaps[id] = { method: "rollback", args: { id, toVersion: target }, reason: errMsg(e) };
          else diag = `${id}: ${errMsg(e)}`;
        }
        finally { busy = null; await loadModules(ctx); }
        break;
      }
      case "rebuild":
      case "rollback": {
        const id = String(v);
        busy = `${ev.action === "rebuild" ? "Building" : "Rolling back"} ${id}…`; diag = null; delete deferredSwaps[id]; ctx.ui.invalidate();
        try {
          const r = await ctx.modules.call("module-dev", ev.action === "rebuild" ? "buildAndActivate" : "rollback", { id }, { timeoutMs: 900000 });
          if (!noteDeferredBuild(id, r)) diag = r.ok === false ? `${id}: ${r.error || "failed"}\n${(r.diagnostics || "").slice(0, 2000)}` : `✓ ${r.label || id} active${r.swapMs !== undefined ? ` (swap ${r.swapMs} ms)` : ""}`;
        } catch (e: any) {
          if (e?.code === "EDEFERRED") deferredSwaps[id] = { method: "rollback", args: { id }, reason: errMsg(e) };
          else diag = `${id}: ${errMsg(e)}`;
        }
        busy = null;
        await loadModules(ctx);
        await loadUpdates(ctx, true);
        break;
      }
      case "forceSwap": {
        const id = String(v);
        const swap = deferredSwaps[id];
        if (!swap || busy) break;
        busy = `Forcing ${id}…`; diag = null; ctx.ui.invalidate();
        try {
          const r = await ctx.modules.call("module-dev", swap.method, { ...swap.args, force: true }, { timeoutMs: 900000 });
          delete deferredSwaps[id];
          diag = `✓ ${r.label || id} active (forced)`;
        } catch (e: any) {
          // A denied approval leaves the row in place so it can be tried again.
          diag = `${id}: ${errMsg(e)}`;
          if (e?.code === "ENOENT") delete deferredSwaps[id];
        }
        busy = null;
        await loadModules(ctx);
        await loadUpdates(ctx, true);
        break;
      }
    }
    ctx.ui.invalidate();
  },
};
export default mod;
