import { sessionPage } from "@hato/sdk/acp-protocol";
import { filterInput } from "@hato/sdk/filter-style";
// ai: ACP chat panel. Layout and control handlers only; conversation state lives in ai-sessions,
// protocol in acp, and approval authority in the kernel's native chrome.
import { CHAT_MESSAGE_LIMIT, CHAT_HISTORY_LIMIT, messageWindow } from "@hato/sdk/chat-window";
import { contextUsage, usagePieSvg } from "@hato/sdk/context-usage";
import { chatStyle } from "@hato/sdk/chat-style";
import { followKey, historyEdge, transcriptItems } from "@hato/sdk/chat-transcript";
import { uiIcons } from "@hato/sdk/ui-icons";
import { imageAttachments } from "@hato/sdk/images";
import type { AppModule, ModuleContext, UiNode, UiColor, ImageAttachment, SettingField, SettingsSection } from "@hato/sdk/types";
import { LIBRARY_STATE, isLibraryRef, libraryInstructions, libraryItemsFor, libraryRef, libraryRefId } from "@hato/sdk/library";
import { exportSettings } from "@hato/sdk/settings";
import { debounce, errMsg } from "@hato/sdk/runtime";
import { resolveWorkspaceLink } from "@hato/sdk/links";
import { applySlashCommand, matchingCommands } from "./commands";
import { enumChoices, initialElicitationValues, normalizeElicitationSchema, validateElicitation, type ElicitationSchema, type ElicitationValues } from "./elicitation";

import { agentPolicy, agentSettings, modelChoices, providerLabel, type AgentSession, type AgentView } from "@hato/sdk/persistent-agents";
import { anchoredAboveMotion, anchoredMotion } from "@hato/sdk/motion";
let background:{workspaceId:string;id:string}|null=null;
let backgroundPage:AgentView|null=null;
let backgroundTimer:ReturnType<typeof setInterval>|null=null;
/** What the last background poll rendered; an identical poll skips the re-render (the panel
 *  polls every 1.5 s, and each render repaints the whole window). */
let backgroundSignature="";
let backgroundSessions:any[]=[];
let confirmRuntimeUpdate=false;
/** Workspace catalog for background chats: providers, MCP servers, instruction files and skills. */
let backgroundCatalog:{workspaceId:string;profiles:any[];mcps:any[];agentFiles:{name:string;path:string}[];skills:any[]}|null=null;
/** MCP selection ids of a background session, as offered by the catalog. */
const sessionMcpIds=(s:AgentSession)=>[...(s.workspaceMcp?["internal-remote-mcp"]:[]),...(s.mcps||[]).map((m:any)=>m.id)];
const list=(v:any)=>Array.isArray(v)?v:[];
const normalCatalog=(c:any,workspaceId:string)=>({workspaceId,profiles:list(c?.profiles),mcps:list(c?.mcps),agentFiles:list(c?.agentFiles),skills:list(c?.skills)});
async function loadCatalog(ctx:ModuleContext) {
  const workspaceId=ws?.id;if(!workspaceId)return;
  try{const c=await persistent(ctx,"catalog");if(ws?.id===workspaceId){backgroundCatalog=normalCatalog(c,workspaceId);void load(ctx);}}
  catch(e){if(background)error=errMsg(e);}
}
/** Edit the background agent's provider, instructions, skills or MCP servers. Connected agents restart. */
async function updateBackground(ctx:ModuleContext,patch:{profileId?:string;agentFile?:string|null;skills?:string[];mcps?:string[]}) {
  const s=backgroundPage?.session;if(!s)throw new Error("Background session is still loading");
  if(["busy","waiting","starting"].includes(s.status))throw new Error("Wait for the agent to finish its turn, or stop it, before changing its configuration");
  await persistent(ctx,"update",{name:s.name,profileId:patch.profileId??s.profile.id,agentFile:patch.agentFile!==undefined?patch.agentFile:s.agentFile,
    skills:patch.skills??s.skills,mcps:patch.mcps??sessionMcpIds(s)});
}
let normalDraft:string|undefined;
let normalAttachments:ImageAttachment[]=[];
const backgroundDrafts=new Map<string,string>();
const requests=new Map<string,{resolve:(value:any)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
function persistent(ctx:ModuleContext,method:string,args:any={}) {
  const selection=background || (ws ? {workspaceId:ws.id} : null);
  if(!selection)return Promise.reject(new Error("No background session selected"));
  const requestId=crypto.randomUUID();
  return new Promise<any>((resolve,reject)=>{
    const timer=setTimeout(()=>{requests.delete(requestId);reject(new Error("Background session request timed out"));},240000);
    requests.set(requestId,{resolve,reject,timer});
    ctx.events.emit("ai.persistentRequest",{requestId,method,args:{...selection,...args}});
  });
}
function resetChatWindows(){historyBefore=[];historyLimit=CHAT_MESSAGE_LIMIT;settingsOpen=false;modelsOpen=false;historyOpen=false;mcpOpen=false;skillsOpen=false;deleteChat=null;error=null;authPickerOpen=false;providerSessionsOpen=false;providerSessionDelete=null;invalidateProviderSessions();slashDismissed=false;activeElicitation=null;}
function publishSession(ctx:ModuleContext){ctx.state.set("ai.session",background?{kind:"background",...background}:{kind:"chat"});}
async function openBackground(ctx:ModuleContext,selection:any) {
  if(!ws||selection?.workspaceId!==ws.id||typeof selection.id!=="string")return;
  if(background)backgroundDrafts.set(background.id,draft||"");
  else {normalDraft=draft;normalAttachments=attachments;}
  background={workspaceId:selection.workspaceId,id:selection.id};backgroundPage=null;view=null;backgroundSignature="";
  draft=backgroundDrafts.get(selection.id)||"";attachments=[];resetChatWindows();publishSession(ctx);
  if(backgroundTimer)clearInterval(backgroundTimer);
  backgroundTimer=setInterval(()=>{void load(ctx,true);},1500);
  ctx.events.emit("ai.chatOpened",{});
  if(backgroundCatalog?.workspaceId!==selection.workspaceId)void loadCatalog(ctx);
  await ctx.modules.call("workspace", "view.patch", { workspaceId: selection.workspaceId, patch: { ui: { aiBackgroundSession: selection.id } } });
  await load(ctx);
}
function leaveBackground(ctx:ModuleContext) {
  if(background)backgroundDrafts.set(background.id,draft||"");
  background=null;backgroundPage=null;view=null;draft=normalDraft;attachments=normalAttachments;
  if(backgroundTimer)clearInterval(backgroundTimer);backgroundTimer=null;resetChatWindows();publishSession(ctx);
}
let composerFraction = 0.24;
const composerFractions = new Map<string, number>();
const clampComposerFraction = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? Math.max(0.15, Math.min(0.65, value)) : 0.24;
async function restoreComposer(ctx: ModuleContext) {
  const id = ws?.id;
  composerFraction = id ? composerFractions.get(id) ?? 0.24 : 0.24;
  if (!id || composerFractions.has(id)) return;
  try {
    const saved: any = await ctx.modules.call("workspace", "view.get", { workspaceId: id });
    const fraction = clampComposerFraction(saved?.ui?.aiComposerFraction);
    if (!composerFractions.has(id)) composerFractions.set(id, fraction);
    if (ws?.id === id) { composerFraction = composerFractions.get(id)!; ctx.ui.invalidate(); }
  } catch { /* Keep the usable default if workspace preferences are unavailable. */ }
}
let ws: any = null;
let view: any = null;
let loadGeneration = 0, pendingLoads = 0, pendingEvents = 0;
let origin = crypto.randomUUID(), originSignature = "";
function syncOrigin() {
  const next = JSON.stringify([ws?.id, background?.id, view?.active?.conversation?.id, view?.active?.live?.sessionId, view?.active?.live?.startedAt, authConsole?.uiKey]);
  if (next !== originSignature) {
    const oldConversation = originSignature ? JSON.parse(originSignature)[2] : null;
    originSignature = next; origin = crypto.randomUUID();
    if (oldConversation !== view?.active?.conversation?.id) {
      authConsole = null; authPickerOpen = false; providerSessionsOpen = false; providerSessionDelete = null;
      invalidateProviderSessions(); providerSessions = []; providerSessionsCursor = null;
    }
  }
}
/** Text inputs rendered by the latest tree. The native host keeps an input widget (and the action
 *  names it was created with) for as long as its key stays mounted, so origin tokens would go stale
 *  after the first conversation change. Inputs keep plain action names; their events are accepted
 *  only while that input key is still rendered. */
let liveInputKeys = new Set<string>();
function scopeTree(node: UiNode, inputs = new Set<string>(), root = true): UiNode {
  const n = node as any;
  if (n.type === "textInput") {
    if (typeof n.key === "string") inputs.add(n.key);
  } else for(const key of Object.keys(n)) {
    if((key === "action" || key.endsWith("Action")) && typeof n[key] === "string" && n[key]) n[key] = `origin:${origin}:${n[key].replace(/^origin:[^:]+:/, "")}`;
  }
  for(const child of n.children || []) scopeTree(child, inputs, false);
  if (root) liveInputKeys = inputs;
  return node;
}
let error: string | null = null;
let busy: string | null = null;
let busyOwner: string | null = null;
let settingsOpen = false;
let mcpOpen = false;
let modelsOpen = false;
let historyOpen = false;
let historyQuery = "";
let deleteChat: { id: string; workspaceId: string; background: boolean } | null = null;
const chatWorking = (status: string) => ["busy", "waiting", "starting", "connecting"].includes(status);
let historyConversationId: string | null = null;
let historyBefore: string[] = [];
let pagingHistory = false;
let historyLimit = CHAT_MESSAGE_LIMIT;
/** Inline diffs the user expanded past the preview (`${messageKey}:${index}`). */
const expandedDiffs = new Set<string>();
let preserveHistoryScroll = false;
/** First message key when paging began. The transcript anchors only on the render where the
 *  window actually changes; after that the flag clears so new messages are followed again. */
let preserveFrom: string | null = null;
const windowEdges = (messages: any[]) => String(messages[0]?.key ?? ""); // streaming only moves the last edge
function holdScroll() { preserveHistoryScroll = true; preserveFrom = windowEdges(visibleHistory(view?.active).messages); }
let historyScrollReset = 0;
let skillsOpen = false;
let modelQuery = "";
let workspaceSkillState: any = null;
let libraryState: unknown = null;
let attachments: ImageAttachment[] = [];
const connectionAttempts = new Set<string>();
let draft: string | undefined = undefined;
let slashDismissed = false;
let refresh: () => void = () => {};
// ACP adapter install/update, shown in Settings → AI & tools → ACP adapters.
const ADAPTERS_SECTION = "acp-adapters";
/** Adapter versions for the machine they were read from; reloaded when the workspace machine changes. */
let adapters: { machineId: string; list: any[] } | null = null;
let adaptersBusy: string | null = null;
let adaptersMsg: string | null = null;
let publishSettings: (error?: string | null) => void = () => {};
interface AuthConsole { attemptId?: string; pty?: string; confirmToken?: string; conversationId: string; methodId: string; label: string; display: string; envKeys: string[]; output: string; uiKey: string; inputKey: string; inputPending?: boolean; cancelled?: boolean; completed?: { code: number | null; signal: number | null } }
let authPickerOpen = false;
let authConsole: AuthConsole | null = null;
let refreshAuth: () => void = () => {};
let providerSessionsOpen = false;
let providerSessions: any[] = [];
let providerSessionsCursor: string | null = null;
let providerSessionsLoading = false;
let providerSessionsConversation: string | null = null;
let providerSessionsEpoch = 0;
const providerCursors = new Set<string>();
let providerSessionsQuery = "";
let providerSessionAction: string | null = null;
let providerSessionDelete: { conversationId: string; sessionId: string } | null = null;
interface PendingElicitation { conversationId: string; requestId: number | string; request: any; schema: ElicitationSchema; schemaError: string | null; values: ElicitationValues; errors: Record<string, string>; uiKey: string; submitting?: boolean }
const elicitationKey = (conversationId: string, requestId: number | string) => `${conversationId}\u0000${String(requestId)}`;
const pendingElicitations = new Map<string, PendingElicitation>();
const pendingByUiKey = (uiKey: string) => [...pendingElicitations.values()].find(item => item.uiKey === uiKey);
let activeElicitation: string | null = null;
const terminalMethod = (method: any) => method?.type === "terminal" || !!method?._meta?.["terminal-auth"];
const authOutputText = (text: string) => text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "").slice(-32000);

async function loadProviderSessions(ctx: ModuleContext, conversationId: string, append = false) {
  if (!conversationId || providerSessionsLoading) return;
  const epoch = ++providerSessionsEpoch;
  providerSessionsConversation = conversationId;
  providerSessionsLoading = true; providerSessionAction = "list"; ctx.ui.invalidate();
  try {
    const page = await ctx.modules.call("ai-sessions", "providerSessions", { conversationId, ...(append && providerSessionsCursor ? { cursor: providerSessionsCursor } : {}) }, { timeoutMs: 90000 });
    if (epoch !== providerSessionsEpoch || !providerSessionsOpen || providerSessionsConversation !== conversationId) return;
    const normalized = sessionPage(page);
    const incoming = normalized.sessions;
    const seen = new Set(providerSessions.map((s: any) => s.sessionId));
    providerSessions = append ? [...providerSessions, ...incoming.filter((s: any) => !seen.has(s.sessionId))] : incoming;
    const cursor = normalized.nextCursor;
    if (!append) providerCursors.clear();
    const progress = incoming.some((s: any) => !seen.has(s.sessionId));
    providerSessionsCursor = cursor && !providerCursors.has(cursor) && (!append || progress) && providerSessions.length < 10000 ? cursor : null;
    if(cursor) providerCursors.add(cursor);
  } finally { if (epoch === providerSessionsEpoch) { providerSessionsLoading = false; providerSessionAction = null; ctx.ui.invalidate(); } }
}

function invalidateProviderSessions() {
  providerSessionsEpoch++; providerSessionsLoading = false; providerSessionAction = null; providerSessionsConversation = null;
}

async function answerElicitation(ctx: ModuleContext, pending: PendingElicitation, response: any) {
  pending.submitting = true; ctx.ui.invalidate();
  try {
    await ctx.modules.call("ai-sessions", "respondElicitation", { conversationId: pending.conversationId, requestId: pending.requestId, response });
    const key = elicitationKey(pending.conversationId, pending.requestId);
    pendingElicitations.delete(key);
    if (activeElicitation === key) {
      const next = [...pendingElicitations.values()].reverse().find(item => item.conversationId === pending.conversationId);
      activeElicitation = next ? elicitationKey(next.conversationId, next.requestId) : null;
    }
  } finally { pending.submitting = false; ctx.ui.invalidate(); }
}

async function loadAdapters(ctx: ModuleContext) {
  if (!ws || adaptersBusy) return;
  const machineId = ws.machineId;
  adaptersBusy = "check"; publishSettings();
  try { const list = await ctx.modules.call("ai-sessions", "adapters", { workspaceId: ws.id }, { timeoutMs: 300000 }); adapters = { machineId, list: Array.isArray(list) ? list : [] }; }
  finally { adaptersBusy = null; publishSettings(); }
}

function adapterSections(): SettingsSection[] {
  const busy = !!adaptersBusy;
  const list = adapters && adapters.machineId === ws?.machineId ? adapters.list : null;
  const fields: SettingField[] = (list || []).map((a: any) => {
    const upToDate = a.installed && a.latest && a.installed === a.latest;
    const status = a.error ? a.error : !a.installed ? `not installed · latest ${a.latest || "?"}` : `installed ${a.installed}${a.latest ? upToDate ? " · up to date" : ` · update available: ${a.latest}` : ""}`;
    // The provider's declared support for this machine's OS (from its smoke tests); silent when supported.
    const p = a.platform, on = p?.label || "this machine";
    const platform = !p || p.status === "supported" ? "" : p.status === "unsupported"
      ? `${on}: not supported${p.note ? ` (${p.note})` : ""}${p.os === "windows" ? " — use a WSL project" : ""} · ` : `${on}: untested · `;
    return { key: "install:" + a.id, type: "action", label: a.name, description: `${platform}${a.pkg}${a.path ? " → " + a.path : ""} · ${status}`,
      buttonLabel: adaptersBusy === a.id ? "Installing…" : !a.installed ? "Install" : upToDate ? "Reinstall" : "Update", disabled: busy || p?.status === "unsupported" };
  });
  fields.push({ key: "check", type: "action", label: list ? "Versions" : "Adapters", disabled: busy || !ws,
    description: adaptersBusy === "check" ? "Checking installed and latest versions…" : list ? "Check the installed and latest npm versions again." : ws ? "Check which adapters are installed on this machine." : "Select a project to manage the adapters on its machine.",
    buttonLabel: adaptersBusy === "check" ? "Checking…" : "Check versions" });
  return [{ key: ADAPTERS_SECTION, title: "ACP adapters", group: "AI & tools", fields,
    description: `Agents run on the workspace's machine${ws ? ` (${ws.machineId})` : ""}. Install or update an adapter there with npm (you will be asked to confirm), then authenticate it (e.g. \`claude\` login or \`codex login\`).`
      + (adaptersBusy && adaptersBusy !== "check" ? ` Installing ${adaptersBusy}… (npm install -g)` : adaptersMsg ? " " + adaptersMsg : "") }];
}

async function adapterAction(ctx: ModuleContext, key: string) {
  if (!ws) throw new Error("Select a project first");
  adaptersMsg = null;
  if (key === "check") return loadAdapters(ctx);
  if (!key.startsWith("install:") || adaptersBusy) return;
  const adapterId = key.slice(8);
  adaptersBusy = adapterId; publishSettings();
  try {
    const r = await ctx.modules.call("ai-sessions", "installAdapter", { workspaceId: ws.id, adapterId }, { timeoutMs: 17 * 60 * 1000 });
    adaptersMsg = `✓ ${r.adapterId} installed/updated on ${r.machineId}${r.prefix ? ` in ${r.prefix}` : ""}.${r.note ? " ⚠ " + r.note : ""}`;
  } finally { adaptersBusy = null; }
  await loadAdapters(ctx);
}

/** What the last event-driven chat load rendered. Session events fire for every streamed chunk and
 *  status blip; an identical view skips the redraw (each one rebuilds the whole transcript). */
let chatSignature = "";
async function load(ctx: ModuleContext, poll = false, fromEvent = false) {
  const generation = ++loadGeneration; pendingLoads++;
  try { await loadCurrent(ctx,poll,generation,fromEvent); } finally { pendingLoads--; }
}
/** Settings → AI & tools → Chat (owned by ai-sessions); applied here to background-agent transcripts. */
const inlineDiffsOn = (ctx: ModuleContext) => ctx.state.get("files.changesEnabled") !== false && (ctx.state.get("ai-sessions.chatPrefs") as any)?.inlineDiffs !== false;
async function loadCurrent(ctx: ModuleContext, poll: boolean, generation: number, fromEvent = false) {
  if (!ws) { view = null; ctx.ui.invalidate(); return; }
  if(background) {
    const selection=background;
    try {
      const page:AgentView=await persistent(ctx,"view",{limit:Math.min(historyLimit,200),before:Number(historyBefore[historyBefore.length-1])||undefined});
      const auth=await ctx.modules.call("acp","authSettings",{});
      if(generation!==loadGeneration||background!==selection||ws?.id!==selection.workspaceId)return;
      const catalogNow=backgroundCatalog?.workspaceId===ws.id?backgroundCatalog:null;
      const signature=JSON.stringify([page,auth,backgroundSessions.map(s=>[s.id,s.name,s.status,s.profile?.id]),catalogNow?[catalogNow.profiles,catalogNow.mcps]:null,historyBefore.length]);
      if(poll&&signature===backgroundSignature&&view&&!error)return;
      backgroundSignature=signature;
      backgroundPage=page;
      const session=page.session;
      const catalog=backgroundCatalog?.workspaceId===ws.id?backgroundCatalog:null;
      const profiles=catalog?.profiles.some((p:any)=>p.id===session.profile.id)?catalog.profiles:[session.profile,...(catalog?.profiles||[])];
      view={auth,workspace:{name:ws.name,machineId:session.machineId,root:session.root},profiles,
        mcpServers:(catalog?.mcps||[]).map((m:any)=>({id:m.id,name:m.name,description:m.description})),conversations:backgroundSessions.map(s=>({id:s.id,title:s.name,acpProfileId:s.profile.id,status:s.status})),activeId:session.id,active:{
        conversation:{id:session.id,title:session.name,acpProfileId:session.profile.id,status:session.status,approvalPolicy:agentPolicy(session),mcpSelection:sessionMcpIds(session)},
        live:{...session,profileId:session.profile.id},messages:inlineDiffsOn(ctx)?page.messages:page.messages.map((m:any)=>m.diffs?{...m,diffs:undefined}:m),windowed:true,hasOlder:page.before!==null,hasLoadedOlder:false,hasNewer:historyBefore.length>0,
        busy:["busy","waiting"].includes(session.status),steering:page.queued.length,
      }};
      error=null; syncOrigin();
    }catch(e){if(generation===loadGeneration&&background===selection)error=errMsg(e);}
    ctx.ui.invalidate();return;
  }
  try {
    const workspaceId = ws.id;
    const next = await ctx.modules.call("ai-sessions", "view", { workspaceId, messageLimit: historyLimit,
      windowConversationId: historyConversationId, beforeMessageId: historyBefore[historyBefore.length - 1] });
    if (generation !== loadGeneration || ws?.id !== workspaceId || background) return;
    if (historyConversationId !== next.active?.conversation?.id) { historyBefore = []; historyLimit = CHAT_MESSAGE_LIMIT; preserveHistoryScroll = false; historyConversationId = next.active?.conversation?.id || null; }
    view = next; error = null; syncOrigin();
    const active = view.active;
    if (active && !connectionAttempts.has(active.conversation.id)) {
      const id = active.conversation.id;
      connectionAttempts.add(id);
      if (!active.live || !["ready", "busy", "starting", "connecting"].includes(active.live.status)) {
        ctx.ui.invalidate();
        await ctx.modules.call("ai-sessions", "connect", { conversationId: id }, { timeoutMs: 600000 });
        if(ws?.id===workspaceId&&!background) {
          const resumed=await ctx.modules.call("ai-sessions","view",{workspaceId,messageLimit:historyLimit,windowConversationId:historyConversationId,beforeMessageId:historyBefore[historyBefore.length-1]});
          if(generation===loadGeneration&&ws?.id===workspaceId&&!background){view=resumed;syncOrigin();}
        }
      }
    }
  }
  catch (e) { if(generation===loadGeneration)error = errMsg(e); }
  const signature = JSON.stringify([view, error]);
  if (fromEvent && signature === chatSignature) return;
  chatSignature = signature;
  publishRail(ctx);
  ctx.ui.invalidate();
}

/** A working agent clicked in the Assistant rail: show it and switch to its project. */
async function openAgentFromRail(ctx: ModuleContext, e: any) {
  const workspaceId = typeof e?.workspaceId === "string" ? e.workspaceId : null;
  if (!workspaceId || typeof e?.id !== "string") return;
  const here = ws?.id === workspaceId;
  if (e.kind === "chat") {
    if (background) leaveBackground(ctx);
    await ctx.modules.call("ai-sessions", "select", { workspaceId, conversationId: e.id });
    if (here) { await ctx.modules.call("workspace", "view.patch", { workspaceId, patch: { ui: { aiBackgroundSession: null } } }); await load(ctx); }
  } else if (e.kind === "agent") {
    // Saved per workspace: the AI panel reopens it when the workspace becomes current.
    await ctx.modules.call("workspace", "view.patch", { workspaceId, patch: { ui: { aiBackgroundSession: e.id } } });
    if (here) await openBackground(ctx, { workspaceId, id: e.id });
  }
  if (!here) await ctx.modules.call("workspace", "select", { workspaceId });
}

/** The Assistant rail lists this workspace's chats from `ai.rail` and drives them via methods. */
function publishRail(ctx: ModuleContext) {
  const profiles: any[] = view?.profiles || [];
  ctx.state.set("ai.rail", view && ws ? {
    workspaceId: ws.id, activeId: view.activeId || null, background: !!background,
    conversations: (view.conversations || []).slice(0, 40).map((c: any) => ({ id: c.id, title: c.title || "New chat",
      provider: (profiles.find((p: any) => p.id === c.acpProfileId)?.name || "Agent").replace(/\s*\([^)]*\)$/, ""), status: c.status || "saved" })),
  } : null);
}

const POLICIES = [
  { value: "ask", label: "Ask (default)" },
  { value: "auto-low", label: "Auto-approve low-risk" },
  { value: "autopilot", label: "Autopilot (explicit opt-in)" },
];

function flattenOptions(o: any): { value: string; label: string }[] {
  const out: { value: string; label: string }[] = [];
  for (const x of o.options || []) {
    if (Array.isArray(x.options)) for (const y of x.options) out.push({ value: String(y.value), label: `${x.name || x.group}: ${y.name}` });
    else out.push({ value: String(x.value), label: x.name || String(x.value) });
  }
  return uniqueOptions(out);
}

/** Option values become node keys (the model picker's choices): an agent, or an older daemon
 *  relaying it, may repeat or omit them, and native element ids must stay unique and defined. */
function uniqueOptions(options: { value: unknown; label: string }[]): { value: string; label: string }[] {
  const seen = new Set<string>();
  return options.flatMap((o) => {
    if (o.value === undefined || o.value === null || o.value === "" || o.value === "undefined") return [];
    const value = String(o.value);
    if (seen.has(value)) return [];
    seen.add(value);
    return [{ value, label: o.label || value }];
  });
}

function selectors(live: any, connected: boolean): UiNode[] {
  const out: UiNode[] = [];
  const reason = connected ? "not advertised by this agent" : "connect to read the agent's advertised options";
  const opts: any[] = live && Array.isArray(live.configOptions) ? live.configOptions : [];
  const byCat = (cat: string) => opts.filter((o) => o.category === cat && o.type !== "boolean");
  const sel = (key: string, label: string, o: any): UiNode => ({ type: "select", key, label, options: flattenOptions(o), value: o.currentValue === undefined ? null : String(o.currentValue), action: "setConfig:" + o.id, placeholder: "—" });
  const disabled = (key: string, label: string, why = reason): UiNode => ({ type: "select", key, label, options: [], value: null, action: "noop", disabled: true, placeholder: "n/a", disabledReason: why, tooltip: why });
  const model = byCat("model")[0];
  if (model) out.push(sel("cfg-model", "Model", model));
  else if (live && live.models && live.models.availableModels) out.push({ type: "select", key: "cfg-model", label: "Model", options: uniqueOptions((Array.isArray(live.models.availableModels) ? live.models.availableModels : []).map((m: any) => ({ value: m?.modelId, label: m?.name || m?.modelId }))), value: live.models.currentModelId, action: "setConfig:__model" });
  else out.push(disabled("cfg-model", "Model"));
  const thought = byCat("thought_level")[0];
  out.push(thought ? sel("cfg-reasoning", "Reasoning effort", thought) : disabled("cfg-reasoning", "Reasoning effort"));
  const mode = byCat("mode")[0];
  if (mode) out.push(sel("cfg-mode", "Collaboration mode", mode));
  else if (live && live.modes && live.modes.availableModes) out.push({ type: "select", key: "cfg-mode", label: "Mode", options: live.modes.availableModes.map((m: any) => ({ value: m.id, label: m.name || m.id })), value: live.modes.currentModeId, action: "setConfig:__mode" });
  else out.push(disabled("cfg-mode", "Mode"));
  for (const o of opts.filter((o) => !["model", "thought_level", "mode"].includes(o.category) && o.type !== "boolean")) out.push(sel("cfg-" + o.id, o.name || o.id, o));
  for (const o of opts.filter((o) => o.type === "boolean")) out.push({ type: "toggle", key: "cfg-" + o.id, label: o.name || o.id, checked: !!o.currentValue, action: "setConfig:" + o.id, tooltip: o.description });
  return out;
}

function visibleHistory(active: any) {
  const window = messageWindow<any>(active?.messages || [], historyLimit,
    active?.windowed ? undefined : historyBefore[historyBefore.length - 1]);
  return { messages: window.messages, hasOlder: !!active?.hasOlder || window.hasLoadedOlder,
    hasLoadedOlder: window.hasLoadedOlder || !!(active?.windowed && active.hasLoadedOlder),
    hasNewer: active?.windowed ? !!active.hasNewer : window.hasNewer };
}

// ---- "Connected to this chat": MCP servers and their tools, skills, instructions and agents ----
type ToolInfo = { name: string; title?: string; description: string; readOnly?: boolean; destructive?: boolean };
const toolLists = new Map<string, { busy: boolean; tools?: ToolInfo[]; error?: string }>();
const toolsExpanded = new Set<string>();
const toolKey = (id: string) => (background ? "bg:" : "chat:") + id;
const chip = (key: string, text: string, color: UiColor, bg: string): UiNode =>
  ({ type: "label", key, text, size: "xs", weight: "medium", color, style: { background: bg, radius: 9, paddingX: 7, paddingY: 1, noShrink: true } });
const tone = { ok: ["success", "#2f9e6a22"], warn: ["warning", "#d8962022"], off: ["muted", "#80808022"], info: ["primary", "#6f7cf622"] } as const;
const heading = (key: string, text: string, count?: number): UiNode =>
  ({ type: "label", key, text: count === undefined ? text : `${text} · ${count}`, size: "xs", weight: "semibold", color: "muted" });
const sourceLabel = (source?: string) => source === "library-global" ? "Library" : source === "library-project" ? "Project library" : "Workspace";
/** Skills offered in the current workspace: background chats use the agent catalog; desktop chats
 *  combine .agents/skills with Library skills available on this machine. */
function offeredSkills(workspace: { name: string; description: string; path: string }[]): { name: string; description: string; path: string; source: string }[] {
  if (background) return list(backgroundCatalog?.workspaceId === ws?.id ? backgroundCatalog?.skills : []).map((k: any) => ({ ...k, source: k.source || "workspace" }));
  return [...workspace.map(k => ({ ...k, source: "workspace" })),
    ...libraryItemsFor(libraryState, ws, "skill").map(i => ({ name: i.name, description: i.description, path: libraryRef(i.id), source: i.projectId ? "library-project" : "library-global" }))];
}
function toolsList(id: string): UiNode[] {
  const entry = toolLists.get(toolKey(id));
  if (!entry || entry.busy) return [{ type: "label", key: "tools-loading", text: "Loading tools…", size: "xs", color: "muted" }];
  if (entry.error) return [{ type: "label", key: "tools-error", text: entry.error, size: "xs", color: "danger", wrap: true }];
  const tools = entry.tools || [];
  if (!tools.length) return [{ type: "label", key: "tools-none", text: "This server exposes no tools.", size: "xs", color: "muted" }];
  return [{ type: "column", key: "tools", gap: 2, maxHeight: 220, scroll: true, children: tools.map((t): UiNode => ({ type: "column", key: "t-" + t.name, gap: 1, style: { background: "panel", radius: 6, paddingX: 8, paddingY: 4 }, children: [
    { type: "row", key: "h", gap: 6, align: "center", children: [
      { type: "label", key: "n", text: t.name, mono: true, size: "xs", weight: "medium", grow: true, selectable: true },
      ...(t.readOnly ? [chip("ro", "read-only", tone.ok[0], tone.ok[1])] : []),
      ...(t.destructive ? [chip("dx", "destructive", tone.warn[0], tone.warn[1])] : []),
    ] },
    ...(t.description ? [{ type: "label", key: "d", text: t.description.length > 220 ? t.description.slice(0, 220) + "…" : t.description, size: "xs", color: "muted", wrap: true, tooltip: t.description } as UiNode] : []),
  ] })) }];
}
function connectionsPopover(conv: any, live: any, active: any, connected: boolean, workspaceSkills: { name: string; description: string; path: string }[], skillState: any,
  providerName: string, modelName: string, modelId: string): UiNode {
  const servers: any[] = view.mcpServers || [{ id: "internal", name: "Hato" }];
  const on = new Set<string>(conv.mcpSelection || []);
  const applied = new Set<string>(background ? [...on] : live?.mcp?.selection || (live?.mcp?.enabled ? ["internal"] : []));
  const pending = !background && connected && [...new Set([...on, ...applied])].some(id => on.has(id) !== applied.has(id));
  const session = background ? backgroundPage?.session : null;
  const idle = !session || !["busy", "waiting", "starting"].includes(session.status);
  const skills = offeredSkills(workspaceSkills);
  const enabledSkills = new Set<string>(session?.skills || []);
  const statusText = connected ? "Connected" : live?.status === "starting" ? "Starting…" : live?.status ? live.status[0].toUpperCase() + live.status.slice(1) : "Not connected";
  const body: UiNode[] = [];
  // Agent
  body.push(heading("agent-h", "AGENT"), { type: "row", key: "agent", gap: 6, align: "center", children: [
    { type: "label", key: "state", text: "●", size: "xs", color: connected ? "success" : live?.error ? "danger" : "muted", style: { noShrink: true } },
    { type: "label", key: "who", text: `${providerName}${modelId ? " · " + modelName : ""}`, size: "sm", weight: "medium", grow: true, wrap: true },
    chip("kind", background ? "background" : "desktop", tone.info[0], tone.info[1]),
  ] }, { type: "label", key: "where", text: `${statusText} · ${live?.machineId || view.workspace.machineId} · ${view.workspace.root}`, size: "xs", color: "muted", wrap: true, tooltip: view.workspace.root });
  // MCP servers
  body.push({ type: "divider", key: "d-mcp" }, heading("mcp-h", "MCP SERVERS", [...on].filter(id => servers.some(s => s.id === id)).length));
  // Hato's own tool servers are reached through credentials that end with each Hato restart; a
  // reconnect issues new ones and resumes the provider session.
  if (!pending && (connected || background)) body.push({ type: "row", key: "reconnect-tools", gap: 8, align: "center", children: [
    { type: "label", key: "t", text: "Hato tools not responding after a restart?", size: "xs", color: "muted", grow: true, wrap: true },
    { type: "button", key: "b", text: "Reconnect MCPs", iconSvg: uiIcons.refresh, action: "reconnect", small: true, disabled: !idle || !!active.busy || !!busy,
      tooltip: !idle || active.busy ? "Wait for the agent to finish its turn, or stop it, before reconnecting"
        : "Restart this chat's MCP servers with fresh connections to Hato. The conversation resumes where it left off." },
  ] });
  for (const sv of servers) {
    const isOn = on.has(sv.id), isApplied = applied.has(sv.id), open = toolsExpanded.has(toolKey(sv.id));
    const state = isOn && (isApplied || !connected) ? (connected ? ["connected", tone.ok] : ["enabled", tone.info]) : isOn ? ["reconnect to apply", tone.warn] : isApplied ? ["removing on reconnect", tone.warn] : ["off", tone.off];
    body.push({ type: "column", key: "mcp-" + sv.id, gap: 4, children: [
      { type: "row", key: "row", gap: 8, align: "center", children: [
        { type: "button", key: "expand", text: open ? "▾" : "▸", action: "toggleTools:" + sv.id, variant: "ghost", small: true, tooltip: open ? "Hide tools" : "Show the tools this server exposes" },
        { type: "column", key: "t", gap: 1, grow: true, children: [
          { type: "label", key: "n", text: sv.name, size: "sm", weight: "medium" },
          ...(sv.description ? [{ type: "label", key: "d", text: sv.description, size: "xs", color: "muted", wrap: true } as UiNode] : []),
        ] },
        chip("st", String(state[0]), (state[1] as any)[0], (state[1] as any)[1]),
        { type: "switch", key: "s", label: "", checked: isOn, action: "toggleMcp:" + sv.id, disabled: !!background && !!active.busy,
          tooltip: background ? "Applies immediately; a connected background agent restarts with the new tools" : "Applies on the next connect" },
      ] },
      ...(open ? toolsList(sv.id) : []),
    ] });
  }
  if (pending) body.push({ type: "row", key: "apply", gap: 8, align: "center", style: { background: "#d8962014", radius: 8, paddingX: 8, paddingY: 6 }, children: [
    { type: "label", key: "t", text: "Reconnect to apply MCP changes", size: "xs", grow: true },
    { type: "button", key: "b", text: "Reconnect", action: "reconnect", small: true, disabled: active.busy },
  ] });
  body.push({ type: "button", key: "manage", text: "Manage MCP servers…", iconSvg: uiIcons["sliders-horizontal"], action: "openMcps", variant: "ghost", small: true, tooltip: "Add servers, sign in to remote ones, and choose what background agents can use" });
  // Skills
  body.push({ type: "divider", key: "d-skills" });
  if (background && session) {
    body.push(heading("skills-h", "SKILLS", enabledSkills.size),
      { type: "label", key: "skills-note", text: on.has("internal-remote-mcp") ? "The agent gets each enabled skill's name and description, and reads the full text with Workspace tools when a task needs it. Changing them restarts a connected agent." : "Without Workspace tools, enabled skills are sent in full. Turn Workspace tools on so the agent loads them only when needed. Changing them restarts a connected agent.", size: "xs", color: "muted", wrap: true });
    const missing = [...enabledSkills].filter(p => !skills.some(k => k.path === p));
    body.push(...skills.map((k): UiNode => ({ type: "row", key: "skill-" + k.path, gap: 8, align: "center", tooltip: k.description || k.path, children: [
      { type: "column", key: "t", gap: 1, grow: true, children: [
        { type: "label", key: "n", text: k.name, size: "sm", weight: enabledSkills.has(k.path) ? "medium" : "normal" },
        { type: "label", key: "d", text: sourceLabel(k.source) + (k.description ? " · " + k.description : ""), size: "xs", color: "muted", wrap: true },
      ] },
      { type: "button", key: "insert", text: "Insert", action: "useSkill", value: k.path, small: true, variant: "ghost", tooltip: "Reference this skill in your message" },
      { type: "switch", key: "s", label: "", checked: enabledSkills.has(k.path), action: "toggleSkill:" + k.path, disabled: !idle || busy === "skills", tooltip: idle ? "Enable for this agent" : "Wait for the agent to finish its turn" },
    ] })), ...missing.map((p): UiNode => ({ type: "row", key: "missing-" + p, gap: 8, align: "center", children: [
      { type: "label", key: "n", text: p, size: "xs", color: "warning", grow: true, wrap: true, tooltip: "Enabled, but no longer offered here (removed, or not available on this machine)" },
      { type: "switch", key: "s", label: "", checked: true, action: "toggleSkill:" + p, disabled: !idle },
    ] })));
    if (!skills.length && !missing.length) body.push({ type: "label", key: "skills-none", text: "No skills here. Add them to .agents/skills or the Library.", size: "xs", color: "muted", wrap: true });
  } else {
    body.push(heading("skills-h", "SKILLS", skills.length),
      { type: "label", key: "skills-note", text: "Desktop chats don't preload skills. Insert one to add its instructions to your message.", size: "xs", color: "muted", wrap: true },
      ...(skills.length ? skills.map((k): UiNode => ({ type: "row", key: "skill-" + k.path, gap: 8, align: "center", tooltip: k.description || k.path, children: [
        { type: "column", key: "t", gap: 1, grow: true, children: [
          { type: "label", key: "n", text: k.name, size: "sm" },
          { type: "label", key: "d", text: sourceLabel(k.source) + (k.description ? " · " + k.description : ""), size: "xs", color: "muted", wrap: true },
        ] },
        { type: "button", key: "insert", text: "Insert", action: "useSkill", value: k.path, small: true, variant: "ghost" },
      ] })) : [{ type: "label", key: "skills-none", text: skillState?.loading ? "Loading workspace skills…" : skillState?.error ? "Could not load workspace skills: " + skillState.error : "No skills here. Add them to .agents/skills or the Library.", size: "xs", color: "muted", wrap: true } as UiNode]));
  }
  // Instructions and agents
  body.push({ type: "divider", key: "d-agents" }, heading("instr-h", "INSTRUCTIONS & AGENTS"));
  if (session) {
    const file = session.agentFile ? (backgroundCatalog?.agentFiles || []).find(f => f.path === session.agentFile)?.name || session.agentFile : null;
    body.push({ type: "label", key: "agent-file", text: "Instruction file: " + (file || "none") + " · change it in agent settings", size: "xs", wrap: true });
  } else body.push({ type: "label", key: "agent-file", text: "Instruction file: the provider's own (AGENTS.md / CLAUDE.md in the workspace)", size: "xs", color: "muted", wrap: true });
  const canAgents = background ? on.has("internal-remote-mcp") || on.has("internal-remote-mcp-local") : false;
  body.push({ type: "label", key: "agents", size: "xs", wrap: true, color: canAgents ? undefined : "muted",
    text: canAgents ? "Background agents: this chat can create, prompt and stop background agents in this workspace (Workspace tools)."
      : background ? "Background agents: not reachable. Enable Workspace tools to let this chat start and control them." : "Background agents: not available to desktop chats. Start a new chat to run it as a background agent." });
  return { type: "popover", key: "mcp-picker", transition: anchoredAboveMotion, closeAction: "toggleMcpPicker", bottom: 56, left: 8, width: 420, anchorScope: "container", heightFraction: 0.85, maxHeight: 640, style: { ...chatStyle.picker, background: "background" }, children: [
    { type: "row", key: "head", gap: 8, padding: 10, align: "center", children: [
      { type: "label", key: "t", text: "Connected to this chat", weight: "semibold", grow: true },
      { type: "button", key: "close-mcp", text: "", iconSvg: uiIcons.x, action: "toggleMcpPicker", tooltip: "Close", style: chatStyle.iconControl },
    ] },
    { type: "divider", key: "d1" },
    // A bounded height (heightFraction) plus grow lets the body scroll instead of being clipped.
    { type: "column", key: "body", scroll: true, grow: true, gap: 8, padding: 10, children: body },
  ] };
}
async function loadTools(ctx: ModuleContext, id: string) {
  const key = toolKey(id);
  toolLists.set(key, { busy: true }); ctx.ui.invalidate();
  try {
    const r = background ? await persistent(ctx, "listMcpTools", { id }) : await ctx.modules.call("ai-sessions", "mcpTools", { serverId: id }, { timeoutMs: 95000 });
    toolLists.set(key, { busy: false, tools: Array.isArray(r?.tools) ? r.tools : Array.isArray(r) ? r : [] });
  } catch (e) { toolLists.set(key, { busy: false, error: errMsg(e) }); }
  ctx.ui.invalidate();
}

function elicitationFields(pending: PendingElicitation): UiNode[] {
  const required = new Set(pending.schema.required || []);
  return Object.entries(pending.schema.properties || {}).slice(0, 64).flatMap(([key, property], index): UiNode[] => {
    const token = "f" + index, controlKey = `${pending.uiKey}-${token}`, action = `elicitationField:${pending.uiKey}:${token}`;
    if (!property || typeof property !== "object" || Array.isArray(property) || ["__proto__", "prototype", "constructor"].includes(key)) return [{ type: "status", key: controlKey, text: `Field '${key}' has an invalid schema.`, level: "error" }];
    const label = property.title || key, value = pending.values[key], choices = enumChoices(property);
    let control: UiNode;
    if (property.type === "string" && (Array.isArray(property.enum) || Array.isArray(property.oneOf))) control = { type: "select", key: controlKey, value: typeof value === "string" ? value : null,
      options: choices, action, placeholder: required.has(key) ? "Choose…" : "Optional", buttonStyle: chatStyle.fieldControl };
    else if (property.type === "string") control = { type: "textInput", key: controlKey, value: typeof value === "string" ? value : "", placeholder: property.description || label,
      changeAction: action, style: chatStyle.fieldControl };
    else if (property.type === "boolean") control = { type: "toggle", key: controlKey, label: "", checked: value === true, action };
    else if (property.type === "number" || property.type === "integer") control = { type: "textInput", key: controlKey, value: typeof value === "number" ? String(value) : typeof value === "string" ? value : "",
      placeholder: property.type === "integer" ? "Whole number" : "Number", changeAction: action, style: chatStyle.fieldControl };
    else if (property.type === "array") {
      const options = enumChoices(property.items || {});
      control = options.length ? { type: "column", key: controlKey, gap: 4, children: options.map((choice, choiceIndex): UiNode => ({ type: "switch", key: "o" + choiceIndex, label: choice.label,
        checked: Array.isArray(value) && value.includes(choice.value), action: `elicitationArray:${pending.uiKey}:${token}:o${choiceIndex}` })) } : { type: "status", key: controlKey, text: "This multi-select field does not declare supported choices.", level: "error" };
    } else control = { type: "status", key: controlKey, text: `Unsupported schema type '${String(property.type || "unknown")}'.`, level: "error" };
    return [
      { type: "column", key: "field-" + token, gap: 5, children: [
        { type: "label", key: "label", text: label + (required.has(key) ? " *" : ""), size: "sm", weight: "medium" },
        control,
        ...(property.description && property.type !== "string" ? [{ type: "label", key: "description", text: property.description, size: "xs", color: "muted", wrap: true } as UiNode] : []),
        ...(pending.errors[key] ? [{ type: "label", key: "error", text: pending.errors[key], size: "xs", color: "danger", wrap: true } as UiNode] : []),
      ] },
    ];
  });
}

const mod: AppModule = {
  methods: {
    newChat: async (ctx) => { await mod.onEvent!(ctx, { action: "newChat" } as any); return true; },
    selectConversation: async (ctx, a) => { await mod.onEvent!(ctx, { action: "selectConv", value: String(a?.id || "") } as any); return true; },
    openHistory: async (ctx) => { await mod.onEvent!(ctx, { action: "openHistory" } as any); return true; },
  },
  id: "ai",
  moduleApiVersion: 1,
  async activate(ctx, prev) {
    // Assistant rail requests (rails hold no call grants, so they send events).
    for (const rail of ["left-sidebar", "sidebar"]) {
      ctx.events.on(`${rail}.newChat`, () => { void mod.onEvent!(ctx, { action: "newChat" } as any); });
      ctx.events.on(`${rail}.selectConversation`, (e: any) => { if (typeof e?.id === "string") void mod.onEvent!(ctx, { action: "selectConv", value: e.id } as any); });
      ctx.events.on(`${rail}.openHistory`, () => { void mod.onEvent!(ctx, { action: "openHistory" } as any); });
      ctx.events.on(`${rail}.openAgent`, (e: any) => { void openAgentFromRail(ctx, e).catch((err) => { error = errMsg(err); ctx.ui.invalidate(); }); });
    }
    if (prev?.composerFractions) for (const [id, value] of prev.composerFractions) composerFractions.set(id, clampComposerFraction(value));
    if (prev?.attachments) attachments = imageAttachments(prev.attachments);
    if (prev && typeof prev.draft === "string") draft = prev.draft;
    authPickerOpen = !!prev?.authPickerOpen;
    providerSessionsOpen = !!prev?.providerSessionsOpen;
    if (Array.isArray(prev?.elicitations)) for (const item of prev.elicitations) {
      if (typeof item?.conversationId === "string" && item.requestId !== undefined && item.schema) pendingElicitations.set(elicitationKey(item.conversationId, item.requestId), { ...item, schemaError: item.schemaError || null,
        uiKey: typeof item.uiKey === "string" ? item.uiKey : "form-" + crypto.randomUUID(), submitting: false });
    }
    activeElicitation = typeof prev?.activeElicitation === "string" ? prev.activeElicitation : null;
    authConsole = prev?.authConsole && typeof prev.authConsole.conversationId === "string" ? { ...prev.authConsole, output: "", uiKey: prev.authConsole.uiKey || "auth-" + crypto.randomUUID(), inputKey: prev.authConsole.inputKey || "auth-input-" + crypto.randomUUID() } : null;
    // Coalesce session events to ~10 redraws/s: streamed text still reads as live, and a long
    // transcript is rebuilt a third as often as at the previous 40 ms window.
    refresh = debounce(() => load(ctx, false, true), 100);
    ws = ctx.state.get("workspace.selected") || null;
    void restoreComposer(ctx);
    workspaceSkillState = ctx.state.get("files.skills") || null;
    ctx.state.watch("files.skills", (value: any) => { workspaceSkillState = value; ctx.ui.invalidate(); });
    libraryState = ctx.state.get(LIBRARY_STATE) ?? null;
    // Library edits change what background agents are offered; refresh their catalog.
    ctx.state.watch(LIBRARY_STATE, (value: any) => { libraryState = value; if (background) void loadCatalog(ctx); ctx.ui.invalidate(); });
    ctx.events.on("files.changeCaptured", () => { if (background) void load(ctx); });
    ctx.state.watch("files.changesEnabled", () => { void load(ctx); });
    ctx.state.watch("ai-sessions.chatPrefs", () => { if (background) void load(ctx); });
    ctx.state.watch("workspace.selected", (v: any) => { const changed = ws?.id !== v?.id; ws = v; if(changed){void restoreComposer(ctx);publishSettings();if(background)leaveBackground(ctx);const saved=v?.view?.ui?.aiBackgroundSession;if(saved)void openBackground(ctx,{workspaceId:v.id,id:saved});else void load(ctx);} });
    ctx.events.on("persistent-agents.chatResponse",(response:any)=>{
      const pending=requests.get(response?.requestId);if(!pending)return;
      requests.delete(response.requestId);clearTimeout(pending.timer);
      if(response.error)pending.reject(new Error(response.error));else pending.resolve(response.value);
    });
    ctx.events.on("agents-panel.openChat",(selection:any)=>{void openBackground(ctx,selection);});
    // Workflow block sessions and the workflow configurator are background agents too.
    ctx.events.on("workflows-panel.openChat",(selection:any)=>{void openBackground(ctx,selection);});
    // Prompt history: an agent opens like the agents panel does; a chat becomes the active conversation.
    ctx.events.on("prompt-history.openChat",(e:any)=>{
      if(!e?.workspaceId||e.workspaceId!==ws?.id)return;
      if(typeof e.agentId==="string"){void openBackground(ctx,{workspaceId:e.workspaceId,id:e.agentId});return;}
      if(typeof e.conversationId!=="string")return;
      if(background)leaveBackground(ctx);
      void ctx.modules.call("ai-sessions","select",{workspaceId:e.workspaceId,conversationId:e.conversationId}).then(()=>load(ctx)).catch(err=>{error=errMsg(err);ctx.ui.invalidate();});
    });
    ctx.events.on("agents-panel.agentRemoved",(e:any)=>{if(e?.id){backgroundDrafts.delete(e.id);if(background?.id===e.id){leaveBackground(ctx);void load(ctx);}}});
    ctx.events.on("agents-panel.agentCleared",(e:any)=>{if(background?.id===e?.id){resetChatWindows();void load(ctx);}});
    ctx.events.on("ai-sessions.changed", () => refresh());
    ctx.events.on("acp.status", () => refresh());
    ctx.events.on("acp.adaptersChanged", () => { if (adapters) void loadAdapters(ctx).catch(e => publishSettings(errMsg(e))); });
    publishSettings = exportSettings(ctx, adapterSections, () => { throw new Error("ACP adapters have no editable values"); },
      { action: (_section, key) => adapterAction(ctx, key) });
    // Read versions when Settings opens and this machine has not been checked yet (npm queries are slow).
    ctx.events.on("settings.open", () => { if (ws && adapters?.machineId !== ws.machineId) void loadAdapters(ctx).catch(e => publishSettings(errMsg(e))); });
    ctx.events.on("acp.authChanged", () => refresh());
    refreshAuth = debounce(() => ctx.ui.invalidate(), 50);
    ctx.events.on("acp.authOutput", (p: any) => {
      if (!authConsole || p.conversationId !== authConsole.conversationId || p.methodId !== authConsole.methodId || p.attemptId !== authConsole.attemptId) return;
      authConsole.output = authOutputText(authConsole.output + String(p.data || ""));
      refreshAuth();
    });
    ctx.events.on("acp.authCompleted", (p: any) => {
      if (!authConsole || p.conversationId !== authConsole.conversationId || p.methodId !== authConsole.methodId || p.attemptId !== authConsole.attemptId) return;
      authConsole.cancelled = !!p.cancelled;
      authConsole.completed = { code: p.code ?? null, signal: p.signal ?? null };
      if (!p.cancelled && p.code === 0 && p.signal == null) { authConsole = null; authPickerOpen = false; error = null; }
      refresh(); refreshAuth();
    });
    ctx.events.on("acp.elicitation", (p: any) => {
      if (p?.request?.mode !== "form" || typeof p.conversationId !== "string" || !p.request.requestedSchema) return;
      const key = elicitationKey(p.conversationId, p.requestId);
      if (pendingElicitations.has(key)) return;
      const normalized = normalizeElicitationSchema(p.request.requestedSchema);
      pendingElicitations.set(key, { conversationId: p.conversationId, requestId: p.requestId, request: p.request, schema: normalized.schema, schemaError: normalized.error,
        values: initialElicitationValues(normalized.schema), errors: normalized.error ? { _schema: normalized.error } : {}, uiKey: "form-" + crypto.randomUUID() });
      activeElicitation = key;
      refresh();
    });
    ctx.events.on("acp.elicitationComplete", (p: any) => {
      if (p?.requestId !== undefined) pendingElicitations.delete(elicitationKey(String(p.conversationId || ""), p.requestId));
      if (activeElicitation && !pendingElicitations.has(activeElicitation)) activeElicitation = null;
      refresh();
    });
    if(prev?.background&&prev.background.workspaceId===ws?.id) {
      normalDraft=prev.normalDraft;normalAttachments=prev.normalAttachments||[];
      // Activation must not wait on agents, daemons or SSH; the panel shows its loading state
      // and fills in when the first load completes.
      const opening=openBackground(ctx,prev.background);
      normalDraft=prev.normalDraft;normalAttachments=prev.normalAttachments||[];
      draft=prev.draft||"";
      void opening.catch((e)=>{error=errMsg(e);ctx.ui.invalidate();});
    }else if(ws?.view?.ui?.aiBackgroundSession) void openBackground(ctx,{workspaceId:ws.id,id:ws.view.ui.aiBackgroundSession}).catch((e)=>{error=errMsg(e);ctx.ui.invalidate();});
    else void load(ctx);
  },
  canSwap(){return {ok:pendingEvents===0&&pendingLoads===0&&!busy&&!providerSessionsLoading&&!requests.size&&![...pendingElicitations.values()].some(p=>p.submitting),reason:"Chat operations are in progress"};},
  deactivate(){loadGeneration++;origin=crypto.randomUUID();if(backgroundTimer)clearInterval(backgroundTimer);backgroundTimer=null;for(const p of requests.values()){clearTimeout(p.timer);p.reject(new Error("Chat module reloaded"));}requests.clear();},
  snapshot: () => background ? ({ draft, attachments, background, normalDraft, normalAttachments, composerFractions: [...composerFractions], authPickerOpen, providerSessionsOpen,
    elicitations: [...pendingElicitations.values()], activeElicitation, authConsole: authConsole ? { ...authConsole, output: "" } : null }) : ({draft,attachments,composerFractions: [...composerFractions],authPickerOpen,providerSessionsOpen,
    elicitations: [...pendingElicitations.values()], activeElicitation, authConsole: authConsole ? { ...authConsole, output: "" } : null }),
  render(): UiNode {
    syncOrigin();
    const active = view?.active;
    const conv = active?.conversation;
    const live = active?.live;
    const shownAuth: AuthConsole | null = authConsole && authConsole.conversationId === conv?.id ? authConsole : live?.authProcess ? {
      conversationId: conv.id, methodId: live.authProcess.methodId, label: live.authProcess.label,
      display: [live.authProcess.command, ...live.authProcess.args.map((arg: string) => JSON.stringify(arg))].join(" "),
      attemptId: live.authProcess.attemptId, pty: live.authProcess.handle, envKeys: live.authProcess.envKeys || [], output: "", uiKey: `auth-${conv.id}-${live.authProcess.methodId}-${live.authProcess.startedAt || 0}`, inputKey: `auth-${conv.id}-${live.authProcess.methodId}-${live.authProcess.startedAt || 0}-0`,
    } : null;
    const pendingForm = activeElicitation && pendingElicitations.get(activeElicitation)?.conversationId === conv?.id ? pendingElicitations.get(activeElicitation)
      : conv ? [...pendingElicitations.values()].reverse().find(item => item.conversationId === conv.id) : undefined;
    const context = contextUsage(live?.usage);
    const connected = !!live && ["ready", "busy", ...(background?["waiting"]:[])].includes(live.status);
    const profile = view?.profiles.find((p: any) => p.id === conv?.acpProfileId);
    const providerName = profile?.name?.replace(/\s*\([^)]*\)$/, "") || "Agent";
    const skillState = workspaceSkillState?.workspaceId === ws?.id ? workspaceSkillState : null;
    const skills: { name: string; description: string; path: string }[] = skillState?.skills || [];
    const config = selectors(live, connected);
    const slashCommands = slashDismissed ? [] : matchingCommands(live?.commands, draft || "", 50);
    const model = config.find((n) => n.key === "cfg-model") as Extract<UiNode, { type: "select" }>;
    const modelName = model.options.find((o) => o.value === model.value)?.label || (connected ? "Choose model" : "Connect to choose");
    const modelOption = (live?.configOptions || []).find((o: any) => o.category === "model");
    const advertised = (modelOption?.options || []).flatMap((o: any) => o.options || [o]);
    const modelDetails = (id: string) => advertised.find((o: any) => String(o.value) === id) || live?.models?.availableModels?.find((o: any) => o.modelId === id);
    const iconButton = (key: string, icon: "sliders-horizontal" | "message-square" | "plus" | "x", action: string, tooltip: string): UiNode => ({ type: "button", key, text: "", iconSvg: uiIcons[icon], action, tooltip, style: chatStyle.iconControl, disabled: !ws });
    // No toolbar: provider, model, Auto and agent settings sit in the composer row; new chat and
    // history live in the Assistant rail (methods newChat / selectConversation / openHistory).
    const providerLocked = !conv || !!active?.busy || live?.status === "starting" || live?.status === "busy";
    const autoTooltip = background ? "Autopilot: approve this background agent's tool permissions and Git task creation automatically, even while Hato is closed."
      : "Automatically approve agent tool permissions. Module changes still require native approval.";
    const kids: UiNode[] = [];
    if(background) {
      kids.push({type:"row",key:"background-session",padding:8,gap:6,align:"center",style:{background:"transparent",noShrink:true},children:[
        {type:"label",key:"name",text:conv?.title||"Background agent",grow:true,weight:"semibold"},
        {type:"button",key:"back-to-chats",text:"Chats",action:"backToChats",small:true,variant:"ghost"},
        {type:"button",key:"stop-agent",text:"Stop agent",action:"stopBackground",small:true,variant:"ghost"},
      ]});
      if(live&&["stopped","interrupted","error"].includes(live.status))kids.push({type:"button",key:"reconnect-background",text:"Reconnect saved agent",action:"reconnect",small:true});
      for(const permission of backgroundPage?.permissions||[])kids.push({type:"button",key:permission.id,text:"Review: "+(permission.request.toolCall?.title||"Agent permission"),action:"reviewBackgroundPermission",value:permission.id,small:true});
    }
    if (!ws) kids.push({ type: "label", key: "none", text: "Select a project or task to start chatting.", color: "muted", padding: 16, wrap: true });
    else if (!view) kids.push({ type: "progress", key: "ld", indeterminate: true });
    if (error) kids.push({ type: "status", key: "err", text: error, level: "error" });
    if (error && background && /runtime is older/.test(error)) kids.push({ type: "row", key: "runtime-fix", gap: 6, padding: 8, children: [
      { type: "button", key: "update-runtime", text: confirmRuntimeUpdate ? "Confirm: restart agents and update" : "Update runtime", action: confirmRuntimeUpdate ? "updateRuntime" : "askUpdateRuntime", small: true, variant: confirmRuntimeUpdate ? "danger" : "primary", disabled: busy === "updateRuntime" },
      ...(confirmRuntimeUpdate ? [{ type: "button", key: "cancel-update", text: "Cancel", action: "cancelUpdateRuntime", small: true, variant: "ghost" } as UiNode] : []),
    ] });
    if (live?.error && !connected) kids.push({ type: "column", key: "liveerr", gap: 6, children: [
      { type: "status", key: "liveerr-text", text: live.error, level: "error" },
      ...(live.authMethods?.length ? [{ type: "button", key: "authenticate", text: "Authenticate…", action: "openAuth", small: true, disabled: !!active?.busy || !!live.authProcess } as UiNode] : []),
    ] });
    if (historyOpen && view) {
      const sessions = view.conversations.filter((c: any) => `${c.title} ${view.profiles.find((p: any) => p.id === c.acpProfileId)?.name || ""}`.toLowerCase().includes(historyQuery.toLowerCase()));
      kids.push({ type: "modal", key: "history", title: "Sessions", closeAction: "toggleHistory", children: [
        { type: "row", key: "sessions-heading", gap: 12, align: "center", children: [
          { type: "column", key: "summary", grow: true, gap: 4, children: [
            { type: "label", key: "workspace", text: view.workspace.name || ws?.name || "Workspace chats", weight: "semibold" },
            { type: "label", key: "count", text: `${view.conversations.length} saved conversation${view.conversations.length === 1 ? "" : "s"}`, color: "muted", size: "xs" },
          ] },
          { type: "button", key: "new-chat", text: view.profiles.length ? "New chat" : "Browse providers", iconSvg: uiIcons.plus, action: "newChat", style: chatStyle.primary, tooltip: "Start a chat with the current chat’s settings" },
        ] },
        { type: "textInput", key: "session-search", ...filterInput, value: historyQuery, placeholder: "Search sessions or providers…", changeAction: "searchSessions" },
        { type: "column", key: "session-list", scroll: true, maxHeight: 440, gap: 6, children: sessions.length ? sessions.map((c: any): UiNode => {
          const provider = view.profiles.find((p: any) => p.id === c.acpProfileId)?.name || "Agent";
          const selected = c.id === view.activeId;
          const confirming = deleteChat?.id === c.id;
          return { type: "column", key: c.id, gap: 6, style: { padding: 8, radius: 10, borderWidth: 1, borderColor: selected ? "primary" : "border", background: selected ? "selection" : "background" }, children: [
            { type: "row", key: "session", gap: 8, align: "center", children: [
              // Native choices fill their parent; constrain that parent so the delete action
              // always keeps its own space, even beside a long conversation title.
              { type: "column", key: "selection", grow: true, minWidth: 0, children: [
                { type: "choice", key: "select", text: c.title, description: `${provider} · ${c.status === "busy" ? "Working" : c.status === "online" ? "Connected" : c.status === "error" ? "Needs attention" : "Saved"}${selected ? " · Current session" : ""}`, selected, action: "selectConv", value: c.id, disabled: busy === "deleteChat" },
              ] },
              { type: "button", key: "delete", text: "Delete", iconSvg: uiIcons.trash, action: "requestDeleteChat", value: c.id, small: true, variant: "ghost", style: { width: 84, noShrink: true }, disabled: !!busy || chatWorking(c.status), tooltip: chatWorking(c.status) ? "Finish or stop this chat before deleting it" : "Delete chat" },
            ] },
            ...(confirming ? [{ type: "row", key: "confirm-delete", gap: 8, align: "center", children: [
              { type: "label", key: "warning", text: "Delete this chat and its saved history?", size: "xs", wrap: true, grow: true },
              { type: "button", key: "cancel", text: "Cancel", action: "cancelDeleteChat", small: true, disabled: !!busy },
              { type: "button", key: "confirm", text: "Delete", action: "confirmDeleteChat", small: true, variant: "danger", disabled: !!busy || chatWorking(c.status) },
            ] } as UiNode] : []),
          ] };
        }) : [{ type: "label", key: "no-sessions", text: historyQuery ? "No matching sessions. Try another search." : "Your conversations will appear here.", color: "muted", padding: 20, wrap: true }] },
      ] });
    }
    if (conv) {
      if (settingsOpen) {
        // Each option is label → control → hint, grouped into titled sections, so a hint can never
        // read as the next option's label.
        const field = (key: string, label: string, control: UiNode, hint?: string): UiNode => ({ type: "column", key: key + "-field", gap: 5, children: [
          { type: "label", key: "label", text: label, size: "sm", weight: "medium" },
          control,
          ...(hint ? [{ type: "label", key: "hint", text: hint, size: "xs", color: "muted", wrap: true } as UiNode] : []),
        ] });
        const section = (key: string, title: string, children: UiNode[]): UiNode => ({ type: "column", key, gap: 12, children: [
          { type: "label", key: "title", text: title.toUpperCase(), size: "xs", weight: "semibold", color: "muted" }, ...children,
        ] });
        const selectControl = (node: UiNode): UiNode => ({ ...node, label: undefined, buttonStyle: chatStyle.fieldControl } as UiNode);
        const options: UiNode[] = [];
        for (const node of config.filter((n) => n.key !== "cfg-model")) {
          const option = (live?.configOptions || []).find((o: any) => "cfg-" + o.id === node.key);
          options.push(node.type === "select" ? field(node.key, node.label || option?.name || "Option", selectControl(node), option?.description) : node);
        }
        const permissions: UiNode[] = [
          field("policy", "Approval policy", { type: "select", key: "policy", options: POLICIES, value: conv.approvalPolicy, action: "setPolicy", buttonStyle: chatStyle.fieldControl },
            "Which tool requests ask you first. Auto in the toolbar switches to autopilot."),
        ];
        if (profile?.authOption) permissions.push({ type: "row", key: "provider-auth-row", gap: 12, align: "center", children: [
          { type: "column", key: "text", grow: true, gap: 3, children: [
            { type: "label", key: "label", text: profile.authOption.label, size: "sm", weight: "medium", wrap: true },
            ...(profile.authOption.description ? [{ type: "label", key: "hint", text: profile.authOption.description, size: "xs", color: "muted", wrap: true } as UiNode] : []),
          ] },
          { type: "switch", key: "provider-auth", label: "", checked: view.auth?.[profile.authOption.field] !== false, action: "toggleProviderAuth" },
        ] });
        const description = modelDetails(model.value || "")?.description;
        const fields: UiNode[] = [
          { type: "row", key: "heading", gap: 8, align: "center", children: [
            { type: "column", key: "title", grow: true, gap: 2, children: [
              { type: "label", key: "name", text: providerName + " settings", weight: "semibold" },
              { type: "label", key: "model", text: model.value ? modelName : "No model selected", size: "xs", color: "muted" },
            ] },
            iconButton("close", "x", "toggleSettings", "Close settings"),
          ] },
          ...(description ? [{ type: "label", key: "model-description", text: description, size: "xs", color: "muted", wrap: true } as UiNode] : []),
          ...(options.length ? [{ type: "divider", key: "d-options" } as UiNode, section("agent-options", "Agent", options)] : []),
          { type: "divider", key: "d-permissions" },
          section("permissions", "Permissions", permissions),
        ];
        const authMethods: any[] = live?.authMethods || [];
        if (authMethods.length || live?.authProcess) {
          const auth = live?.authProcess;
          fields.push({ type: "divider", key: "d-auth" }, section("authentication", "Authentication", [
            { type: "label", key: "auth-note", text: auth ? `Authentication running: ${auth.label}` : "Sign in to the agent on this workspace machine. Hato reconnects after a successful login.", size: "xs", color: "muted", wrap: true },
            ...(auth ? [{ type: "button", key: "show-auth", text: "Show authentication", action: "openAuth", style: chatStyle.control } as UiNode] : []),
            ...authMethods.map((method: any): UiNode => ({ type: "column", key: "auth-method-" + method.id, gap: 4, children: [
              { type: "button", key: "start", text: method.name || method.id, action: "authenticate:" + method.id, style: chatStyle.control, disabled: !!active?.busy || !!auth || !!busy,
                tooltip: terminalMethod(method) ? "Run the configured agent in an authentication console" : "Ask the agent to authenticate this session" },
              ...(method.description ? [{ type: "label", key: "description", text: method.description, size: "xs", color: "muted", wrap: true } as UiNode] : []),
            ] })),
          ]));
        }
        if (background && backgroundPage) {
          const session = backgroundPage.session, files = backgroundCatalog?.agentFiles || [];
          const idle = !["busy", "waiting", "starting"].includes(session.status);
          fields.push({ type: "divider", key: "d-instructions" }, section("instructions", "Instructions", [
            field("agent-file", "Instruction file", { type: "select", key: "agent-file", buttonStyle: chatStyle.fieldControl, action: "setAgentFile", disabled: !idle,
              options: [{ value: "", label: "None" }, ...files.map(f => ({ value: f.path, label: isLibraryRef(f.path) ? f.name : f.path })), ...(session.agentFile && !files.some(f => f.path === session.agentFile) ? [{ value: session.agentFile, label: session.agentFile }] : [])],
              value: session.agentFile || "" }, "Sent with the first prompt. Changing it restarts a connected agent."),
            { type: "label", key: "agent-skills", text: `Skills: ${session.skills.length || "none"} enabled · manage them from the MCP button below the message box`, size: "xs", color: "muted", wrap: true },
          ]));
        }
        const statusText = connected ? "Connected" : live?.status === "starting" ? "Starting…" : live?.status ? live.status[0].toUpperCase() + live.status.slice(1) : "Not connected";
        fields.push({ type: "divider", key: "d-connection" }, section("connection", "Connection", [
          { type: "row", key: "where", gap: 6, align: "center", children: [
            { type: "label", key: "state", text: "●", size: "xs", color: connected ? "success" : live?.error ? "danger" : "muted", style: { noShrink: true } },
            { type: "label", key: "status", text: statusText, size: "sm", weight: "medium", style: { noShrink: true } },
            { type: "label", key: "loc", text: `${live?.machineId || view.workspace.machineId} · ${view.workspace.root}`, size: "xs", color: "muted", grow: true, tooltip: view.workspace.root },
          ] },
          { type: "row", key: "connection", gap: 8, wrap: true, children: [
            ...(background ? [
              { type: "button", key: "connect", text: connected ? "Reconnect" : "Connect", action: "reconnect", style: chatStyle.control, disabled: !!active?.busy } as UiNode,
              { type: "button", key: "stop", text: "Stop agent", action: "stopBackground", style: chatStyle.control, variant: "danger", disabled: !live || live.status === "stopped" } as UiNode,
            ] : [{ type: "button", key: "connect", text: connected ? "Disconnect" : "Connect", action: connected ? "disconnect" : "connect", style: chatStyle.control } as UiNode]),
            { type: "button", key: "adapters", text: "Manage agents…", action: "openAdapters", style: chatStyle.control, tooltip: "Install or update ACP adapters in Settings" },
            { type: "button", key: "provider-sessions", text: "Provider sessions…", action: "openProviderSessions", style: chatStyle.control,
              disabled: !live?.agentCapabilities?.sessionCapabilities?.list || !!active?.busy || !!live?.authProcess,
              tooltip: live?.agentCapabilities?.sessionCapabilities?.list ? "List, resume, load, fork, close or delete sessions stored by this agent" : "This agent does not advertise session/list" },
          ] },
          ...(background ? [{ type: "row", key: "runtime", gap: 8, align: "center", wrap: true, children: [
            { type: "button", key: "update-runtime", text: confirmRuntimeUpdate ? "Confirm update" : "Update runtime", action: confirmRuntimeUpdate ? "updateRuntime" : "askUpdateRuntime",
              style: chatStyle.control, variant: confirmRuntimeUpdate ? "danger" : undefined, disabled: busy === "updateRuntime",
              tooltip: "Install this desktop's agent runtime on the machine now. Running background agents restart and reconnect; a turn in progress is interrupted." },
            ...(confirmRuntimeUpdate ? [{ type: "button", key: "cancel-update", text: "Cancel", action: "cancelUpdateRuntime", style: chatStyle.control } as UiNode] : []),
            { type: "label", key: "hint", text: confirmRuntimeUpdate ? "Restarts all background agents on this machine" : "", size: "xs", color: "muted", grow: true, wrap: true },
          ] } as UiNode] : []),
        ]));
        kids.push({ type: "column", key: "settings", style: chatStyle.settings, grow: true, scroll: true, gap: 16, padding: 14, children: fields });
      } else {
        const history = visibleHistory(active);
        // Scrolling up lazily grows the window (see revealOlder). Only past CHAT_HISTORY_LIMIT does the
        // transcript page away its newest messages; then offer a way back down.
        if (historyBefore.length) kids.push({ type: "row", key: "message-history", gap: 6, children: [
          { type: "label", key: "history-window", text: "Viewing older messages", size: "xs", color: "muted", grow: true },
          ...(historyBefore.length ? [{ type: "button", key: "newer-messages", text: "Newer", action: "revealNewer", small: true, variant: "ghost", disabled: pagingHistory } as UiNode] : []),
          ...(historyBefore.length || historyLimit > CHAT_MESSAGE_LIMIT ? [{ type: "button", key: "latest-messages", text: "Latest", action: "latestMessages", small: true, variant: "ghost", disabled: pagingHistory } as UiNode] : []),
        ] });
        if (active.historyError) kids.push({ type: "status", key: "history-error", text: active.historyError, level: "error" });
        const loadingOlder = pagingHistory || !!active.historyLoading;
        const preserveNow = preserveHistoryScroll;
        if (preserveHistoryScroll && preserveFrom !== windowEdges(history.messages)) { preserveHistoryScroll = false; preserveFrom = null; }
        const edge = historyEdge({ hasOlder: history.hasOlder, loadingOlder, historyError: active.historyError, loadOlderAction: "revealOlder" });
        kids.push({ type: "column", key: "transcript-wrap", grow: true, style: { position: "relative" }, children: [{ type: "transcript", key: "transcript", scrollbarMode: "scrolling", scrollKey: conv.id, followKey: followKey(history.messages),
          hasOlder: history.hasOlder, loadingOlder, loadOlderAction: "revealOlder",
          bottomAction: history.hasNewer ? "revealNewer" : historyLimit > CHAT_MESSAGE_LIMIT ? "collapseHistory" : undefined,
          preserveScrollOnChange: preserveNow, scrollReset: historyScrollReset, grow: true,
          children: transcriptItems(history.messages, { agentLabel: providerName + (model.value ? " · " + modelName : ""), linkAction: "openLink",
            hasOlder: history.hasOlder, loadingOlder, historyError: active.historyError, loadOlderAction: "revealOlder",
            thinking: !!active.busy && !history.hasNewer, rootPath: view.workspace?.root, expandedDiffs, diffToggleAction: "toggleDiff" }) }, ...(edge ? [edge] : [])] });
        const composer: UiNode[] = [];
        if (attachments.length) composer.push({ type: "row", key: "attachments", gap: 8, children: attachments.map((image, index): UiNode => ({ type: "column", key: "attachment-" + index, gap: 4, children: [
          { type: "image", key: "preview", image, width: 80, height: 64 },
          { type: "button", key: "remove", text: "× " + image.name, action: "removeImage", value: index, small: true, tooltip: "Remove picture" },
        ] })) });
        composer.push({ type: "textInput", key: "prompt", style: { ...chatStyle.textarea, minHeight: 36 }, changeAction:"draftChanged", cancelAction: "dismissCommands", pasteImageAction: "attachImages", maxFiles: 4, maxBytes: 5 * 1024 * 1024, placeholder: active.busy ? "Steer " + providerName + "…" : "Ask " + providerName + "…", multiline: true, fillHeight: true, grow: true, rows: 2, submitAction: "send", value: draft });
        // Two fixed rows that fit any panel width: what the chat uses (attachments, tools, model),
        // then how it runs (Auto, settings, context, send). The composer's minimum height fits both.
        const chipStatus = active.steering ? "Steering · " : active.busy ? "Working · " : connected ? "" : `${live?.status || conv.status || "Offline"} · `;
        const modelChevron = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`;
        composer.push({ type: "row", key: "chat-tools", gap: 6, align: "center", style: { noShrink: true }, children: [
          { type: "imagePicker", key: "attach", action: "attachImages", iconSvg: uiIcons.paperclip, style: chatStyle.attach, maxFiles: 4, maxBytes: 5 * 1024 * 1024,
            dialogTitle: "Attach pictures", tooltip: "Attach pictures (PNG, JPEG, WebP or GIF)", disabled: busy === "send" },
          { type: "button", key: "mcp-toggle", text: String((conv.mcpSelection || []).length), iconSvg: uiIcons.plug, action: "toggleMcpPicker",
            style: { ...(mcpOpen ? { ...chatStyle.control, borderColor: "primary" } : chatStyle.control), paddingX: 9, noShrink: true },
            tooltip: `MCP ${(conv.mcpSelection || []).length}${background && backgroundPage ? ` · Skills ${backgroundPage.session.skills.length}` : ""}\nWhat's connected to this chat: MCP servers and tools, skills, instructions and agents` },
          // A clickable row, not a button: the label stays left-aligned and ellipsizes only when the
          // panel is genuinely too narrow; chevron on the right.
          { type: "row", key: "cfg-model", grow: true, minWidth: 0, gap: 6, align: "center", action: "toggleModels", value: null,
            hoverStyle: { background: "hover" }, tooltip: `Provider and model\n${providerName} · ${modelName} · ${live?.status || conv.status || "offline"}`,
            // minHeight, not height: a fixed height would pin the chip to its content width and
            // stop it from following the panel width.
            style: { minHeight: 32, radius: 8, paddingX: 12, borderWidth: 1, borderColor: modelsOpen ? "primary" : "border", background: "surface" },
            children: [
              { type: "label", key: "t", text: `${chipStatus}${providerName} · ${modelName.replace(/\s*\((recommended|default)\)$/i, "")}`, grow: true, minWidth: 0, style: { fontSize: 14 } },
              { type: "icon", key: "chev", svg: modelChevron, size: 12, color: "muted", style: { rotate: modelsOpen ? 180 : 0 } },
            ] } as UiNode,
        ] });
        composer.push({ type: "row", key: "act", gap: 6, align: "center", style: { noShrink: true }, children: [
          { type: "switch", key: "auto", style: { radius: 8, color: "muted" }, label: "Auto", checked: conv?.approvalPolicy === "autopilot", action: "toggleAuto", disabled: !conv, tooltip: autoTooltip },
          iconButton("settings-toggle", "sliders-horizontal", "toggleSettings", "Agent settings"),
          { type: "spacer", key: "chat-gap" } as UiNode,
          { type: "button", key: "context-usage", text: context.value === null ? "—" : `${Math.round(context.value * 100)}%`, iconSvg: usagePieSvg(context.value), iconSize: 18,
            action: "", variant: "ghost", small: true, tooltip: context.tooltip, style: { height: 32, paddingX: 4, gap: 4, noShrink: true, color: "muted" } },
          ...(active.busy ? [{ type: "button", key: "cancel", text: "Stop", action: "cancel", style: chatStyle.control } as UiNode] : []),
          { type: "button", key: "send", text: "", iconSvg: uiIcons.send, action: "send", style: chatStyle.iconPrimary, variant: "primary", disabled: busy === "send", tooltip: active.busy ? "Steer agent" : "Send message" },
        ] });
        // The transcript pane anchors popovers that open upward from just above the composer.
        const transcriptPane: UiNode = { type: "column", key: "transcript-pane", grow: true, style: { position: "relative", minHeight: 0 }, children: [kids.pop()!] };
        // An in-layout layer pinned above the composer, not a popover: popovers take keyboard focus
        // when they open, and this list follows typing in the composer. Explicit height = scrollable.
        if (slashCommands.length) (transcriptPane as any).children.push({ type: "column", key: "slash-commands", scroll: true, gap: 2, padding: 4,
          height: Math.min(slashCommands.length, 5) * 50 + 8,
          style: { ...chatStyle.picker, background: "background", position: "absolute", bottom: 6, left: 8, right: 8 },
          children: slashCommands.map((command): UiNode => ({ type: "choice", key: command.name, text: `/${command.name}`,
            description: [command.description, command.input?.hint].filter(Boolean).join(" · "), action: "chooseCommand", value: command.name })) });
        const transcript = transcriptPane;
        kids.push({ type: "split", key: "chat-composer-split", direction: "vertical", grow: true,
          fixed: attachments.length ? [null, 240] : undefined,
          // Padding, a one-line prompt and both control rows: the transcript gives way first.
          minSizes: attachments.length ? undefined : [null, 128],
          sizes: [1 - Math.max(composerFraction, attachments.length ? 0.42 : 0), Math.max(composerFraction, attachments.length ? 0.42 : 0)], minSize: attachments.length ? 260 : 150, resizeAction: "resizeComposer",
          children: [transcript, { type: "column", key: "composer", style: chatStyle.composer, grow: true, gap: 6, padding: 8, children: composer }],
          tooltip: "Drag the divider above the input to resize it",
        });
      }
      if (mcpOpen && conv) kids.push(connectionsPopover(conv, live, active, connected, skills, skillState, providerName, modelName, model.value || ""));
      if (modelsOpen) {
        const filtered = model.options.filter((o) => `${o.label} ${modelDetails(o.value)?.description || ""}`.toLowerCase().includes(modelQuery.toLowerCase()));
        kids.push({ type: "popover", key: "model-picker", transition: anchoredAboveMotion, closeAction: "toggleModels", bottom: 56, left: 8, width: 380, anchorScope: "container", maxHeight: 520, style: { ...chatStyle.picker, background: "background" }, children: [
          { type: "label", key: "provider-h", text: "Provider", size: "xs", color: "muted", padding: 10 },
          { type: "row", key: "providers", gap: 6, wrap: true, style: { paddingX: 10 }, children: (view?.profiles || []).map((pr: any): UiNode => ({
            type: "button", key: "pr-" + pr.id, text: pr.name.replace(/\s*\([^)]*\)$/, ""), action: "setProfile", value: pr.id, small: true,
            variant: pr.id === conv?.acpProfileId ? "primary" : "ghost", disabled: providerLocked && pr.id !== conv?.acpProfileId,
            tooltip: providerLocked ? "Wait for the agent to finish or stop its turn before switching providers" : "Switch provider · recent dialogue carries over once; earlier history is available through MCP" })) },
          { type: "label", key: "model-h", text: "Model", size: "xs", color: "muted", padding: 10 },
          { type: "row", key: "search-row", gap: 8, padding: 10, children: [
            { type: "textInput", key: "model-search", ...filterInput, value: modelQuery, placeholder: "Search models", changeAction: "searchModels", grow: true },
            iconButton("close", "x", "toggleModels", "Close models"),
          ] },
          { type: "divider", key: "divider" },
          { type: "column", key: "results", scroll: true, grow: true, gap: 3, padding: 6, children: filtered.length ? filtered.map((o): UiNode => ({
            type: "choice", key: o.value, text: o.label, description: modelDetails(o.value)?.description, selected: o.value === model.value, action: "chooseModel", value: o.value,
          })) : [{ type: "label", key: "none", text: "No matching models", padding: 16, color: "muted" }] },
          { type: "label", key: "model-count", text: `${filtered.length} model${filtered.length === 1 ? "" : "s"} available`, size: "xs", color: "muted", padding: 10 },
        ] });
      }
      if (pendingForm) {
        kids.push({ type: "modal", key: "elicitation", title: pendingForm.schema.title || "Agent requests input", closeAction: "cancelElicitation:" + pendingForm.uiKey, width: 620, children: [
          { type: "label", key: "elicitation-message", text: String(pendingForm.request.message || "Please provide the requested information."), wrap: true },
          ...(pendingForm.schema.description ? [{ type: "label", key: "elicitation-description", text: pendingForm.schema.description, color: "muted", wrap: true } as UiNode] : []),
          ...(pendingForm.errors._schema ? [{ type: "status", key: "elicitation-schema-error", text: pendingForm.errors._schema, level: "error" } as UiNode] : []),
          { type: "column", key: "elicitation-fields", gap: 12, scroll: true, maxHeight: 420, children: elicitationFields(pendingForm) },
          { type: "row", key: "elicitation-actions", gap: 8, wrap: true, children: [
            { type: "button", key: "decline", text: "Decline", action: "declineElicitation:" + pendingForm.uiKey, variant: "ghost", disabled: !!pendingForm.submitting },
            { type: "button", key: "cancel", text: "Cancel", action: "cancelElicitation:" + pendingForm.uiKey, variant: "ghost", disabled: !!pendingForm.submitting },
            { type: "spacer", key: "gap" },
            { type: "button", key: "accept", text: pendingForm.submitting ? "Submitting…" : "Accept", action: "acceptElicitation:" + pendingForm.uiKey, variant: "primary", disabled: !!pendingForm.submitting || !!pendingForm.schemaError },
          ] },
        ] });
      }
      if (providerSessionsOpen && conv && providerSessionsConversation === conv.id) {
        const caps = live?.agentCapabilities?.sessionCapabilities || {};
        const rows = providerSessions.filter((s: any) => `${s.title || ""} ${s.sessionId} ${s.cwd || ""}`.toLowerCase().includes(providerSessionsQuery.toLowerCase()));
        const locked = !!active?.busy || !!busy || !!providerSessionAction || !!live?.authProcess || live?.authStarting;
        kids.push({ type: "modal", key: "provider-sessions-modal", title: "Provider sessions", closeAction: "closeProviderSessions", width: 720, children: [
          { type: "row", key: "provider-sessions-head", gap: 8, align: "center", children: [
            { type: "column", key: "summary", grow: true, gap: 2, children: [
              { type: "label", key: "provider", text: providerName, weight: "semibold" },
              { type: "label", key: "current", text: live?.sessionId ? `Current provider session: ${live.sessionId}` : "No current provider session", size: "xs", color: "muted", wrap: true },
            ] },
            { type: "button", key: "new", text: "New session", action: "newProviderSession", value: { conversationId: conv.id }, variant: "primary", disabled: locked },
            { type: "button", key: "reload", text: "Reload", action: "reloadProviderSessions", disabled: !!providerSessionAction },
          ] },
          { type: "textInput", key: "provider-session-search", ...filterInput, value: providerSessionsQuery, placeholder: "Search provider sessions…", changeAction: "searchProviderSessions" },
          { type: "column", key: "provider-session-list", scroll: true, maxHeight: 430, gap: 6, children: rows.length ? rows.map((s: any): UiNode => {
            const current = !live?.sessionClosed && s.sessionId === live?.sessionId;
            return { type: "column", key: s.sessionId, gap: 6, style: { padding: 8, radius: 8, borderWidth: 1, borderColor: current ? "primary" : "border", background: current ? "selection" : "surface" }, children: [
              { type: "row", key: "heading", gap: 8, align: "center", children: [
                { type: "column", key: "title", grow: true, minWidth: 0, gap: 2, children: [
                  { type: "label", key: "name", text: s.title || s.sessionId, weight: "medium", wrap: true },
                  { type: "label", key: "id", text: s.sessionId, mono: true, size: "xs", color: "muted", selectable: true, wrap: true },
                  ...(s.cwd ? [{ type: "label", key: "cwd", text: s.cwd, size: "xs", color: "muted", wrap: true } as UiNode] : []),
                  ...(s.updatedAt ? [{ type: "label", key: "updated", text: `Updated ${s.updatedAt}`, size: "xs", color: "muted" } as UiNode] : []),
                ] },
                ...(current ? [chip("current", "current", tone.info[0], tone.info[1])] : []),
              ] },
              { type: "row", key: "actions", gap: 6, wrap: true, children: [
                ...(caps.resume ? [{ type: "button", key: "resume", text: "Resume", action: "resumeProviderSession", value: { conversationId: conv.id, sessionId: s.sessionId }, small: true, disabled: locked } as UiNode] : []),
                ...(live?.agentCapabilities?.loadSession ? [{ type: "button", key: "load", text: "Load", action: "loadProviderSession", value: { conversationId: conv.id, sessionId: s.sessionId }, small: true, variant: "ghost", disabled: locked } as UiNode] : []),
                ...(caps.fork ? [{ type: "button", key: "fork", text: "Fork", action: "forkProviderSession", value: { conversationId: conv.id, sessionId: s.sessionId }, small: true, variant: "ghost", disabled: locked } as UiNode] : []),
                ...(current && caps.close ? [{ type: "button", key: "close", text: "Close", action: "closeProviderSession", value: { conversationId: conv.id, sessionId: s.sessionId }, small: true, variant: "ghost", disabled: locked } as UiNode] : []),
                ...(caps.delete ? [{ type: "button", key: "delete", text: "Delete", action: "requestDeleteProviderSession", value: { conversationId: conv.id, sessionId: s.sessionId }, small: true, variant: "danger", disabled: locked } as UiNode] : []),
              ] },
              ...(providerSessionDelete?.conversationId === conv.id && providerSessionDelete?.sessionId === s.sessionId ? [{ type: "row", key: "confirm-delete", gap: 8, align: "center", children: [
                { type: "label", key: "warning", text: "Delete this provider session? Hato's local chat history is kept.", size: "xs", color: "warning", grow: true, wrap: true },
                { type: "button", key: "cancel", text: "Cancel", action: "cancelDeleteProviderSession", small: true, disabled: locked },
                { type: "button", key: "confirm", text: "Delete", action: "confirmDeleteProviderSession", value: providerSessionDelete, small: true, variant: "danger", disabled: locked },
              ] } as UiNode] : []),
            ] };
          }) : [{ type: "label", key: "provider-sessions-none", text: providerSessionsLoading ? "Loading provider sessions…" : providerSessionsQuery ? "No matching provider sessions." : "This agent has no saved provider sessions.", color: "muted", padding: 20, wrap: true }] },
          ...(providerSessionsCursor ? [{ type: "button", key: "more", text: providerSessionsLoading ? "Loading…" : "Load more", action: "moreProviderSessions", disabled: !!providerSessionAction } as UiNode] : []),
        ] });
      }
      if (authPickerOpen || shownAuth) {
        const methods = live?.authMethods || [];
        const success = shownAuth?.completed && !shownAuth.cancelled && shownAuth.completed.code === 0 && shownAuth.completed.signal == null;
        const authChildren: UiNode[] = [
          { type: "label", key: "auth-provider", text: `${providerName} · ${live?.machineId || view.workspace.machineId}`, size: "xs", color: "muted", wrap: true },
          ...(shownAuth ? ([
            { type: "label", key: "auth-label", text: shownAuth.label, weight: "semibold", wrap: true } as UiNode,
            { type: "label", key: "auth-command", text: shownAuth.display, mono: true, size: "xs", selectable: true, wrap: true, style: { background: "surface", radius: 6, padding: 8 } },
            { type: "label", key: "auth-cwd", text: `Working directory: ${live?.authProcess?.cwd || view.workspace.root}`, size: "xs", color: "muted", wrap: true },
            ...(shownAuth.envKeys.length ? [{ type: "label", key: "auth-env", text: `Environment overrides: ${shownAuth.envKeys.join(", ")} (values hidden)`, size: "xs", color: "muted", wrap: true }] : []),
            ...(shownAuth.pty ? [{ type: "column", key: "auth-terminal", height: 320, children: [{ type: "terminal", key: "terminal", pty: shownAuth.pty }] } as UiNode] : []),
            ...(!shownAuth.pty && !shownAuth.confirmToken ? [{ type: "column", key: "auth-output", scroll: true, maxHeight: 260, style: { background: "surface", radius: 6, padding: 8 }, children: [
              { type: "label", key: "auth-output-text", text: shownAuth.output || "Waiting for authentication output…", mono: true, size: "xs", selectable: true, wrap: true },
            ] } as UiNode] : []),
            ...(shownAuth.cancelled ? [{ type: "status", key: "auth-cancelled", text: "Authentication cancelled.", level: "warn" } as UiNode] : []),
            ...(shownAuth.completed && !shownAuth.cancelled && !success ? [{ type: "status", key: "auth-failed", text: `Authentication ended with code ${shownAuth.completed.code ?? "unknown"}${shownAuth.completed.signal ? ` (signal ${shownAuth.completed.signal})` : ""}.`, level: "error" } as UiNode] : []),
            ...(shownAuth.confirmToken ? [{ type: "button", key: "launch-auth", text: "Launch authentication", action: "launchAuth", variant: "primary" } as UiNode] : []),
            ...(!shownAuth.completed && !shownAuth.cancelled && !shownAuth.confirmToken ? [
              { type: "textInput", key: shownAuth.inputKey, placeholder: "Type a response and press Enter", submitAction: "authInput", cancelAction: "closeAuth", autoFocus: true, value: "", secret: true, disabled: !!shownAuth.inputPending },
              { type: "row", key: "auth-actions", gap: 8, children: [
                { type: "button", key: "cancel-auth", text: "Cancel authentication", action: "cancelAuth", variant: "danger", disabled: busy === "cancelAuth" },
                { type: "label", key: "auth-input-hint", text: "Input is sent to the agent process on the workspace machine.", size: "xs", color: "muted", grow: true, wrap: true },
              ] },
            ] : [
              { type: "row", key: "auth-done", gap: 8, children: [
                { type: "button", key: "retry-auth", text: "Choose another method", action: "authBack", variant: "ghost" },
                { type: "button", key: "close-auth", text: "Close", action: "closeAuth" },
              ] },
            ]),
          ] as UiNode[]) : ([
            { type: "label", key: "auth-intro", text: "Choose how to sign in. Terminal methods run the configured agent invocation; other methods are handled by the agent.", color: "muted", wrap: true },
            { type: "column", key: "auth-methods", gap: 8, children: methods.length ? methods.map((method: any): UiNode => ({ type: "column", key: method.id, gap: 3, children: [
              { type: "button", key: "choose", text: method.name || method.id, action: "authenticate:" + method.id, disabled: !!active?.busy || !!busy, style: chatStyle.control },
              ...(method.description ? [{ type: "label", key: "description", text: method.description, size: "xs", color: "muted", wrap: true } as UiNode] : []),
              { type: "label", key: "kind", text: terminalMethod(method) ? "Terminal login" : "Agent-driven login", size: "xs", color: "muted" },
            ] })) : [{ type: "label", key: "auth-none", text: "This agent has not advertised any authentication methods.", color: "muted" }] },
          ] as UiNode[])),
        ];
        kids.push({ type: "modal", key: "authentication-modal", title: shownAuth ? "Agent authentication" : "Authenticate agent", closeAction: "closeAuth", width: 620, children: authChildren });
      }
    } else if (ws && view) kids.push({ type: "column", key: "empty", padding: 24, gap: 12, grow: true, children: [
      { type: "label", key: "title", text: view.profiles.length ? "Start a conversation" : "Choose your AI provider", size: "lg", weight: "bold" },
      { type: "label", key: "hint", text: view.profiles.length ? "Ask your agent to build, explore or fix something in this workspace." : "Install Claude, Codex or another provider from Marketplace to start chatting.", wrap: true, color: "muted" },
      { type: "button", key: "start", text: view.profiles.length ? "New chat" : "Browse providers", iconSvg: uiIcons.plus, action: "newChat", style: chatStyle.primary, variant: "primary" },
    ] });
    return scopeTree({ type: "column", key: "ai-root", style: chatStyle.root, gap: 0, grow: true, children: kids });
  },
  async onEvent(ctx, ev) {
    const eventOrigin = origin, owner = crypto.randomUUID();
    const ownBusy = (value: string | null) => {
      if(value===null){if(busyOwner===owner){busy=null;busyOwner=null;}}
      else{busy=value;busyOwner=owner;}
    };
    if (ev.action === "requestDeleteChat") {
      const chat = view?.conversations.find((c: any) => c.id === ev.value);
      if (!ws || !chat || busy || chatWorking(chat.status)) return;
      deleteChat = { id: chat.id, workspaceId: ws.id, background: !!background };
      ctx.ui.invalidate(); return;
    }
    if (ev.action === "cancelDeleteChat") { deleteChat = null; ctx.ui.invalidate(); return; }
    if (ev.action === "toggleDiff") {
      const id = String(ev.value || "");
      if (expandedDiffs.has(id)) expandedDiffs.delete(id); else expandedDiffs.add(id);
      if (expandedDiffs.size > 200) expandedDiffs.delete(expandedDiffs.values().next().value!);
      ctx.ui.invalidate(); return;
    }
    if (ev.action === "confirmDeleteChat") {
      const target = deleteChat;
      if (!target || target.workspaceId !== ws?.id || target.background !== !!background || busy) return;
      ownBusy("deleteChat"); ctx.ui.invalidate();
      try {
        if (target.background) {
          const page = await persistent(ctx, "view", { id: target.id, limit: 1 });
          if (chatWorking(page.session.status)) throw new Error("Finish or stop this chat before deleting it");
          await persistent(ctx, "remove", { id: target.id });
          if (ws?.id === target.workspaceId) {
            backgroundSessions = backgroundSessions.filter(s => s.id !== target.id);
            if (background?.id === target.id) {
              leaveBackground(ctx);
              await ctx.modules.call("workspace", "view.patch", { workspaceId: target.workspaceId, patch: { ui: { aiBackgroundSession: null } } });
            }
          }
          backgroundDrafts.delete(target.id);
        } else await ctx.modules.call("ai-sessions", "remove", { workspaceId: target.workspaceId, conversationId: target.id });
        if (ws?.id === target.workspaceId) {
          connectionAttempts.delete(target.id);
          deleteChat = null;
          await load(ctx);
          historyOpen = true;
        }
      } catch (e) { if (ws?.id === target.workspaceId) error = errMsg(e); }
      finally { if (busy === "deleteChat") ownBusy(null); ctx.ui.invalidate(); }
      return;
    }
    if (ev.action === "openHistory") {
      historyOpen = true; historyQuery = "";
      if (background) {
        try { backgroundSessions = await persistent(ctx, "list"); await load(ctx); }
        catch (e) { error = errMsg(e); }
      }
      ctx.ui.invalidate(); return;
    }
    if (ev.action === "newChat" && view && !view.profiles.length) {
      ctx.events.emit("settings.open", { category: "plugins" }); return;
    }
    if (ev.action === "resizeComposer") {
      const sizes = (ev.value as any)?.sizes;
      if (!Array.isArray(sizes) || sizes.length !== 2 || sizes.some((n: any) => typeof n !== "number" || !Number.isFinite(n) || n <= 0)) return;
      composerFraction = clampComposerFraction(sizes[1] / (sizes[0] + sizes[1]));
      const id = ws?.id;
      if (id) {
        composerFractions.set(id, composerFraction);
        try { await ctx.modules.call("workspace", "view.patch", { workspaceId: id, patch: { ui: { aiComposerFraction: composerFraction } } }); }
        catch (e) { if(eventOrigin===origin)error = "Could not save input height: " + errMsg(e); }
      }
      ctx.ui.invalidate(); return;
    }
    if(ev.action==="draftChanged"){draft=String(ev.value||"");slashDismissed=false;ctx.ui.invalidate();return;}
    if(ev.action==="dismissCommands"){slashDismissed=true;ctx.ui.invalidate();return;}
    if(ev.action==="askUpdateRuntime"){confirmRuntimeUpdate=true;ctx.ui.invalidate();return;}
    if(ev.action==="cancelUpdateRuntime"){confirmRuntimeUpdate=false;ctx.ui.invalidate();return;}
    if(ev.action==="updateRuntime"&&ws) {
      if(busy)return;
      confirmRuntimeUpdate=false;ownBusy("updateRuntime");error=null;ctx.ui.invalidate();
      try {
        const r=await persistent(ctx,"updateRuntime",{workspaceId:ws.id});
        if(r?.failed?.length)error="Runtime updated, but these agents did not reconnect: "+r.failed.map((f:any)=>`${f.name} (${f.error})`).join(", ");
      }catch(e){error=errMsg(e);}
      finally{ownBusy(null);await loadCatalog(ctx);await load(ctx);ctx.ui.invalidate();}
      return;
    }
    if(ev.action==="backToChats"){
      await ctx.modules.call("workspace","view.patch",{workspaceId:ws.id,patch:{ui:{aiBackgroundSession:null}}});
      leaveBackground(ctx);await load(ctx);return;
    }
    if(ev.action==="newChat"&&ws) {
      if(busy)return;
      const workspaceId=ws.id, current=view?.active?.conversation;
      ownBusy("newChat");ctx.ui.invalidate();
      try {
        const available=await ctx.host.plugins.list();
        if(!available.plugins.some(p=>p.id==="persistent-agents"&&p.active))throw new Error("Enable Background Agents in Marketplace to start a chat that runs while Hato is closed.");
        const catalog=await persistent(ctx,"catalog");
        if(ws?.id!==workspaceId)return;
        backgroundCatalog=normalCatalog(catalog,workspaceId);
        const profileId=catalog.profiles.some((p:any)=>p.id===current?.acpProfileId)?current.acpProfileId:catalog.profiles[0]?.id;
        if(!profileId)throw new Error("Install and enable an AI provider for this workspace first.");
        const offered=(id:string)=>id==="internal-remote-mcp"||list(catalog.mcps).some((m:any)=>m.id===id);
        const shown=backgroundPage?.session,samePrevious=background&&shown?.profile.id===profileId?shown:null;
        let config:any;
        if(background&&backgroundPage) {
          // Same configuration as the background chat being viewed.
          const s=backgroundPage.session;
          config={model:samePrevious?s.model:"",agentFile:list(catalog.agentFiles).some((f:any)=>f.path===s.agentFile)?s.agentFile:null,
            skills:s.skills.filter(p=>list(catalog.skills).some((k:any)=>k.path===p)),mcps:sessionMcpIds(s).filter(offered),
            approvalPolicy:agentPolicy(s),settings:samePrevious?agentSettings(s.settings):{}};
        } else {
          // From a desktop chat: its provider, model, mode/effort options, approval policy and MCP servers.
          const live=view?.active?.live, sameProvider=live&&current?.acpProfileId===profileId;
          const model=sameProvider?(selectors(live,true).find(n=>n.key==="cfg-model") as any)?.value||"":"";
          const settings:Record<string,string|boolean>={};
          if(sameProvider)for(const o of live.configOptions||[])if(o.category!=="model"&&o.currentValue!==undefined&&o.currentValue!==null)settings[o.id]=typeof o.currentValue==="boolean"?o.currentValue:String(o.currentValue);
          if(sameProvider&&!(live.configOptions||[]).some((o:any)=>o.category==="mode")&&live.modes?.currentModeId)settings.__mode=String(live.modes.currentModeId);
          const local=(current?.mcpSelection||["internal"]) as string[];
          config={model,agentFile:list(catalog.agentFiles).some((f:any)=>f.path==="AGENTS.md")?"AGENTS.md":null,skills:[],
            mcps:["internal-remote-mcp",...local.map(id=>id==="internal"?"internal-local-mcp":id)].filter((id,i,all)=>offered(id)&&all.indexOf(id)===i),
            approvalPolicy:current?.approvalPolicy||"ask",settings};
        }
        // Name the agent after its provider and model ("Codex/GPT-5.1"), not a generic "Chat".
        const source=background&&backgroundPage?backgroundPage.session:view?.active?.live;
        const modelLabel=config.model?(modelChoices(source||{}).find(m=>m.id===config.model)?.label||config.model):"";
        const providerName=providerLabel(catalog.profiles.find((p:any)=>p.id===profileId));
        const name=(modelLabel?`${providerName}/${modelLabel}`:providerName).slice(0,120);
        const session=await persistent(ctx,"create",{profileId,name,autoName:true,...config});
        if(ws?.id===workspaceId)await openBackground(ctx,{workspaceId,id:session.id});
      }catch(e){if(eventOrigin===origin)error=errMsg(e);}finally{ownBusy(null);ctx.ui.invalidate();}
      return;
    }
    if(background&&ev.action==="toggleHistory") {
      historyOpen=!historyOpen;
      if(historyOpen)try{backgroundSessions=await persistent(ctx,"list");await load(ctx);}catch(e){error=errMsg(e);}
      ctx.ui.invalidate();return;
    }
    if(background&&ev.action==="searchSessions"){historyQuery=String(ev.value||"");ctx.ui.invalidate();return;}
    if(background&&ev.action==="selectConv") {
      if(backgroundSessions.some(s=>s.id===ev.value))await openBackground(ctx,{workspaceId:ws.id,id:ev.value});
      return;
    }
    const backgroundAction=["send","chooseModel","cancel","stopBackground","toggleAuto","setPolicy","setProfile","setAgentFile","reconnect","connect","disconnect",
      "reviewBackgroundPermission","revealOlder","loadOlder","olderMessages","revealNewer","newerMessages","latestMessages","collapseHistory"].includes(ev.action)
      ||ev.action.startsWith("setConfig:")||ev.action.startsWith("toggleMcp:")||ev.action.startsWith("toggleSkill:");
    if(background && backgroundAction) {
      const selection=background;
      let actionError:string|null=null;
      try {
        if(ev.action==="send") {
          const text=(ev.inputs.prompt||draft||"").trim();if((!text&&!attachments.length)||busy==="send")return;
          ownBusy("send");ctx.ui.invalidate();await persistent(ctx,"send",{text,steer:!!view?.active?.busy,...(attachments.length?{images:attachments}:{})});
          if(eventOrigin!==origin)return;
          if(background===selection){draft="";attachments=[];historyBefore=[];historyLimit=CHAT_MESSAGE_LIMIT;}
        }else if(ev.action==="chooseModel") {await persistent(ctx,"setModel",{model:ev.value});modelsOpen=false;}
        else if(ev.action.startsWith("setConfig:"))await persistent(ctx,"setConfig",{configId:ev.action.slice(10),value:ev.value});
        else if(ev.action==="toggleAuto"||ev.action==="setPolicy") {
          const policy=ev.action==="toggleAuto"?(ev.value?"autopilot":"ask"):String(ev.value||"ask");
          // Older runtimes only know autopilot on/off.
          try{await persistent(ctx,"setPolicy",{policy});}
          catch(e){if(policy==="auto-low")throw e;await persistent(ctx,"setAutopilot",{enabled:policy==="autopilot"});}
        }
        else if(ev.action==="setProfile"){if(ev.value!==backgroundPage?.session.profile.id)await updateBackground(ctx,{profileId:String(ev.value)});}
        else if(ev.action==="setAgentFile")await updateBackground(ctx,{agentFile:ev.value?String(ev.value):null});
        else if(ev.action.startsWith("toggleSkill:")) {
          const path=ev.action.slice("toggleSkill:".length),current=new Set(backgroundPage?.session.skills||[]);
          if(ev.value)current.add(path);else current.delete(path);
          ownBusy("skills");ctx.ui.invalidate();
          await updateBackground(ctx,{skills:[...current]});
        }
        else if(ev.action.startsWith("toggleMcp:")) {
          const id=ev.action.slice("toggleMcp:".length),current=new Set(backgroundPage?sessionMcpIds(backgroundPage.session):[]);
          if(ev.value)current.add(id);else current.delete(id);
          await updateBackground(ctx,{mcps:[...current]});
        }
        else if(ev.action==="disconnect")await persistent(ctx,"stop");
        else if(ev.action==="cancel")await persistent(ctx,"cancel");
        else if(ev.action==="stopBackground")await persistent(ctx,"stop");
        else if(ev.action==="reconnect"||ev.action==="connect")await persistent(ctx,"reconnect");
        else if(ev.action==="reviewBackgroundPermission")await persistent(ctx,"reviewPermission",{permissionId:ev.value});
        else if(["revealOlder","loadOlder","olderMessages"].includes(ev.action)) {
          if(historyLimit<200)historyLimit=Math.min(200,historyLimit+CHAT_MESSAGE_LIMIT);
          else if(backgroundPage?.before)historyBefore.push(String(backgroundPage.before));
          holdScroll();
        }else if(["revealNewer","newerMessages"].includes(ev.action)){holdScroll();historyBefore.pop();}
        else if(["latestMessages","collapseHistory"].includes(ev.action)){historyBefore=[];historyLimit=CHAT_MESSAGE_LIMIT;preserveHistoryScroll=false;historyScrollReset++;}
        error=null;
      }catch(e){actionError=errMsg(e);}
      finally{ownBusy(null);if(background===selection){await load(ctx);if(actionError)error=actionError;}ctx.ui.invalidate();}
      return;
    }
    const conv = view && view.active ? view.active.conversation : null;
    const call = (m: string, args: any, timeoutMs = 120000) => ctx.modules.call("ai-sessions", m, args, { timeoutMs });
    const eventLive = view?.active?.live;
    const shownAuth: AuthConsole | null = authConsole && authConsole.conversationId === conv?.id ? authConsole : eventLive?.authProcess ? {
      conversationId: conv.id, methodId: eventLive.authProcess.methodId, label: eventLive.authProcess.label,
      display: [eventLive.authProcess.command, ...eventLive.authProcess.args.map((arg: string) => JSON.stringify(arg))].join(" "),
      attemptId: eventLive.authProcess.attemptId, pty: eventLive.authProcess.handle, envKeys: eventLive.authProcess.envKeys || [], output: "", uiKey: `auth-${conv.id}-${eventLive.authProcess.methodId}-${eventLive.authProcess.startedAt || 0}`, inputKey: `auth-${conv.id}-${eventLive.authProcess.methodId}-${eventLive.authProcess.startedAt || 0}-0`,
    } : null;
    try {
      if (ev.action.startsWith("elicitationField:")) {
        const [, uiKey, token] = ev.action.split(":"), pending = pendingByUiKey(uiKey);
        const index = /^f(\d+)$/.test(token) ? Number(token.slice(1)) : -1, entry = Object.entries(pending?.schema.properties || {})[index];
        if (!pending || !entry || pending.submitting) return;
        const [key, property] = entry;
        pending.values[key] = property.type === "boolean" ? !!ev.value : String(ev.value ?? "");
        delete pending.errors[key]; delete pending.errors._schema;
        ctx.ui.invalidate(); return;
      }
      if (ev.action.startsWith("elicitationArray:")) {
        const [, uiKey, token, optionToken] = ev.action.split(":"), pending = pendingByUiKey(uiKey);
        const index = /^f(\d+)$/.test(token) ? Number(token.slice(1)) : -1, entry = Object.entries(pending?.schema.properties || {})[index];
        const optionIndex = /^o(\d+)$/.test(optionToken || "") ? Number(optionToken.slice(1)) : -1;
        const option = entry ? enumChoices(entry[1].items || {})[optionIndex] : undefined;
        if (!pending || !entry || !option || pending.submitting) return;
        const [key] = entry, current = Array.isArray(pending.values[key]) ? [...pending.values[key] as string[]] : [];
        pending.values[key] = ev.value ? [...new Set([...current, option.value])] : current.filter(value => value !== option.value);
        delete pending.errors[key]; delete pending.errors._schema;
        ctx.ui.invalidate(); return;
      }
      for (const [verb, responseAction] of [["acceptElicitation", "accept"], ["declineElicitation", "decline"], ["cancelElicitation", "cancel"]] as const) {
        if (!ev.action.startsWith(verb + ":")) continue;
        const pending = pendingByUiKey(ev.action.slice(verb.length + 1));
        if (!pending || pending.submitting || pending.schemaError) return;
        if (responseAction === "accept") {
          const values = { ...pending.values };
          for (const [index, [key, property]] of Object.entries(pending.schema.properties || {}).entries()) {
            if ((property.type === "string" && !Array.isArray(property.enum) && !Array.isArray(property.oneOf)) || property.type === "number" || property.type === "integer") {
              const inputKey = `${pending.uiKey}-f${index}`;
              values[key] = String(ev.inputs[inputKey] ?? values[key] ?? "");
            }
          }
          const validated = validateElicitation(pending.schema, values);
          pending.values = values; pending.errors = validated.errors;
          if (Object.keys(validated.errors).length) { ctx.ui.invalidate(); return; }
          await answerElicitation(ctx, pending, { action: "accept", content: validated.content });
        } else await answerElicitation(ctx, pending, { action: responseAction });
        return;
      }
      if (ev.action === "openProviderSessions") {
        if (!conv || !eventLive?.agentCapabilities?.sessionCapabilities?.list) return;
        invalidateProviderSessions(); authPickerOpen = false; providerSessionsOpen = true; providerSessions = []; providerSessionsCursor = null; providerSessionsQuery = ""; providerSessionDelete = null;
        ctx.ui.invalidate();
        try { await loadProviderSessions(ctx, conv.id); } catch (e) { if (providerSessionsOpen && providerSessionsConversation === conv.id) error = errMsg(e); }
        return;
      }
      if (ev.action === "closeProviderSessions") { providerSessionsOpen = false; providerSessionDelete = null; invalidateProviderSessions(); ctx.ui.invalidate(); return; }
      if (ev.action === "searchProviderSessions") { providerSessionsQuery = String(ev.value || ""); ctx.ui.invalidate(); return; }
      if (ev.action === "reloadProviderSessions" && conv) {
        if (busy || providerSessionsConversation !== conv.id) return;
        providerSessionsCursor = null;
        try { await loadProviderSessions(ctx, conv.id); } catch (e) { if (providerSessionsOpen && providerSessionsConversation === conv.id) error = errMsg(e); }
        return;
      }
      if (ev.action === "moreProviderSessions" && conv) {
        if (busy || providerSessionsConversation !== conv.id) return;
        try { await loadProviderSessions(ctx, conv.id, true); } catch (e) { if (providerSessionsOpen && providerSessionsConversation === conv.id) error = errMsg(e); }
        return;
      }
      if (ev.action === "requestDeleteProviderSession") {
        const target = typeof ev.value === "object" && ev.value ? ev.value as any : null;
        if (target?.conversationId !== conv?.id || typeof target.sessionId !== "string") return;
        providerSessionDelete = { conversationId: target.conversationId, sessionId: target.sessionId }; ctx.ui.invalidate(); return;
      }
      if (ev.action === "cancelDeleteProviderSession") { providerSessionDelete = null; ctx.ui.invalidate(); return; }
      if (["newProviderSession", "resumeProviderSession", "loadProviderSession", "forkProviderSession", "closeProviderSession", "confirmDeleteProviderSession"].includes(ev.action) && conv) {
        if (busy || providerSessionAction || view?.active?.busy || eventLive?.authProcess || eventLive?.authStarting) return;
        const target = typeof ev.value === "object" && ev.value ? ev.value as any : null;
        if (target && target.conversationId !== conv.id) return;
        const sessionId = ev.action === "confirmDeleteProviderSession" ? providerSessionDelete?.sessionId : target?.sessionId;
        if (ev.action === "confirmDeleteProviderSession" && (target?.sessionId !== providerSessionDelete?.sessionId || !providerSessionDelete || providerSessionDelete.conversationId !== conv.id || !sessionId)) return;
        if (["resumeProviderSession", "loadProviderSession", "forkProviderSession", "closeProviderSession"].includes(ev.action) && typeof sessionId !== "string") return;
        const method = ev.action === "confirmDeleteProviderSession" ? "deleteProviderSession" : ev.action;
        const operation = crypto.randomUUID();
        ownBusy(operation); providerSessionAction = ev.action; ctx.ui.invalidate();
        try {
          await call(method, { conversationId: conv.id, ...(sessionId ? { sessionId } : {}) }, 150000);
          if (view?.active?.conversation?.id !== conv.id) return;
          providerSessionDelete = null;
          await load(ctx);
          if (providerSessionsOpen && providerSessionsConversation === conv.id) { providerSessionsCursor = null; await loadProviderSessions(ctx, conv.id); }
        } finally { if (busy === operation) ownBusy(null); if (providerSessionAction === ev.action) providerSessionAction = null; ctx.ui.invalidate(); }
        return;
      }
      if (ev.action === "openAuth") {
        if (!conv || !view?.active?.live?.authMethods?.length) return;
        providerSessionsOpen = false; invalidateProviderSessions(); authPickerOpen = true; authConsole = null; ctx.ui.invalidate(); return;
      }
      if (ev.action === "authBack") { authConsole = null; authPickerOpen = true; ctx.ui.invalidate(); return; }
      if (ev.action === "closeAuth") {
        const closing = shownAuth;
        authConsole = null; authPickerOpen = false;
        if (closing && closing.conversationId === conv?.id && view?.active?.live?.authProcess && !closing.completed && !closing.cancelled) {
          const operation = crypto.randomUUID(); ownBusy(operation);
          try { await call("cancelAuth", { conversationId: closing.conversationId, attemptId: closing.attemptId }); }
          finally { if (busy === operation) ownBusy(null); }
        }
        ctx.ui.invalidate(); return;
      }
      if ((ev.action.startsWith("authenticate:") || ev.action === "launchAuth") && conv) {
        if (busy || providerSessionAction || view?.active?.busy || view?.active?.live?.authProcess || view?.active?.live?.authStarting) return;
        const methodId = ev.action === "launchAuth" ? shownAuth?.methodId : ev.action.slice("authenticate:".length), method = (view.active.live.authMethods || []).find((entry: any) => entry?.id === methodId);
        if (!method || !methodId) return;
        const confirmToken = ev.action === "launchAuth" ? shownAuth?.confirmToken : undefined;
        if(ev.action === "launchAuth" && !confirmToken)return;
        const uiKey = "auth-" + crypto.randomUUID(), operation = crypto.randomUUID();
        authConsole = { conversationId: conv.id, methodId, label: method.name || methodId, display: "Preparing authentication…", envKeys: [], output: "", uiKey, inputKey: uiKey + "-input-0" };
        authPickerOpen = false; ownBusy(operation); ctx.ui.invalidate();
        try {
          const result = await call("authenticate", { conversationId: conv.id, methodId, confirmToken }, 150000);
          const currentAuth = authConsole;
          if (currentAuth?.uiKey !== uiKey) return;
          if (result?.outcome === "terminal" || result?.outcome === "prepared") {
            currentAuth.confirmToken=result.confirmToken;currentAuth.attemptId=result.attemptId;currentAuth.pty=result.handle;
            currentAuth.label = result.label || method.name || methodId;
            currentAuth.display = result.display || [result.command, ...(result.args || []).map((arg: string) => JSON.stringify(arg))].join(" ");
            currentAuth.envKeys = result.envKeys || [];
          } else { authConsole = null; authPickerOpen = false; }
        } catch(e) {
          if(authConsole?.uiKey===uiKey){authConsole.completed={code:null,signal:null};authConsole.output=errMsg(e);error=errMsg(e);}
        } finally { if (busy === operation) ownBusy(null); ctx.ui.invalidate(); }
        return;
      }
      if (ev.action === "authInput" && conv && shownAuth) {
        const currentAuth = authConsole;
        if (!currentAuth || currentAuth.conversationId !== conv.id || currentAuth.inputPending || currentAuth.completed || currentAuth.cancelled) return;
        const data = String(ev.inputs[shownAuth.inputKey] || "");
        if (!data) return;
        const operation = crypto.randomUUID(); currentAuth.inputPending = true; ownBusy(operation); ctx.ui.invalidate();
        try {
          await call("authInput", { conversationId: conv.id, data: data + "\n", attemptId: shownAuth.attemptId });
          currentAuth.output = authOutputText(currentAuth.output + `\n> ${data.replace(/./g, "•")}\n`);
          currentAuth.inputKey = `${currentAuth.uiKey}-input-${Date.now()}`;
        } finally { currentAuth.inputPending = false; if (busy === operation) ownBusy(null); ctx.ui.invalidate(); }
        return;
      }
      if (ev.action === "cancelAuth" && conv && shownAuth) {
        const currentAuth = authConsole, operation = crypto.randomUUID();
        if (!currentAuth || currentAuth.conversationId !== conv.id) return;
        ownBusy(operation); ctx.ui.invalidate();
        try { await call("cancelAuth", { conversationId: conv.id, attemptId: shownAuth.attemptId }); }
        finally { currentAuth.cancelled = true; currentAuth.completed = { code: null, signal: null }; if (busy === operation) ownBusy(null); ctx.ui.invalidate(); }
        return;
      }
      if (ev.action === "openLink") {
        const path = ws && resolveWorkspaceLink(String(ev.value || ""), ws.rootAbsolutePath);
        if (!path) throw new Error(`Cannot open link outside the workspace: ${ev.value}`);
        await ctx.modules.call("workspace", "view.patch", { workspaceId: ws.id, patch: { previewPath: path } });
        return;
      }
      if (ev.action === "toggleModels") { modelsOpen = !modelsOpen; modelQuery = ""; ctx.ui.invalidate(); return; }
      if (ev.action === "searchModels") { modelQuery = String(ev.value || ""); ctx.ui.invalidate(); return; }
      if (ev.action === "searchSessions") { historyQuery = String(ev.value || ""); ctx.ui.invalidate(); return; }
      if (ev.action === "toggleHistory") { historyOpen = !historyOpen; historyQuery = ""; ctx.ui.invalidate(); return; }
      if (ev.action === "openMcps") { mcpOpen = false; ctx.events.emit("ai.openMcps", {}); ctx.ui.invalidate(); return; }
      if (ev.action === "toggleSkills") { skillsOpen = !skillsOpen; if (skillsOpen) ctx.events.emit("ai.skillsRequested", {}); ctx.ui.invalidate(); return; }
      if (ev.action === "useSkill") {
        const path = String(ev.value || ""), current = ev.inputs.prompt || draft || "";
        if (isLibraryRef(path)) {
          // Library skills are not workspace files: put their instructions into the message.
          const item = libraryItemsFor(libraryState, ws, "skill").find(i => i.id === libraryRefId(path));
          if (!item) return;
          draft = `Use the Library skill "${item.name}":\n\n${libraryInstructions(item)}\n\n---\n` + current;
        } else {
          const skill = workspaceSkillState?.workspaceId === ws?.id && workspaceSkillState.skills?.find((s: any) => s.path === path)
            || (background && list(backgroundCatalog?.skills).find((s: any) => s.path === path));
          if (!skill) return;
          draft = `Use the workspace skill at ${skill.path}.\n` + current;
        }
        skillsOpen = false; mcpOpen = false; ctx.ui.invalidate(); return;
      }
      if (ev.action.startsWith("toggleTools:")) {
        const id = ev.action.slice("toggleTools:".length), key = toolKey(id);
        if (toolsExpanded.has(key)) toolsExpanded.delete(key);
        else { toolsExpanded.add(key); if (!toolLists.get(key)?.tools) void loadTools(ctx, id); }
        ctx.ui.invalidate(); return;
      }
      if (ev.action === "chooseModel" && conv) {
        const model = selectors(view.active.live, true).find((n) => n.key === "cfg-model") as Extract<UiNode, { type: "select" }>;
        await call("setConfig", { conversationId: conv.id, configId: model.action.slice(10), value: ev.value });
        modelsOpen = false; return;
      }
      if (ev.action === "attachImages") {
        const result = ev.value as any;
        if (result?.error) throw new Error(result.error);
        attachments = imageAttachments([...attachments, ...imageAttachments(result)]);
        ctx.ui.invalidate(); return;
      }
      if (ev.action === "removeImage") { attachments.splice(Number(ev.value), 1); ctx.ui.invalidate(); return; }
      if (ev.action === "toggleMcpPicker") { mcpOpen = !mcpOpen; if (mcpOpen) { ctx.events.emit("ai.skillsRequested", {}); if (background) void loadCatalog(ctx); toolLists.clear(); } ctx.ui.invalidate(); return; }
      if (ev.action === "toggleSettings") { settingsOpen = !settingsOpen; ctx.ui.invalidate(); return; }
      if (ev.action === "openAdapters") { ctx.events.emit("settings.open", { category: JSON.stringify([ctx.moduleId, ADAPTERS_SECTION]) }); return; }
      if (ev.action === "toggleProviderAuth") {
        const p = view?.profiles.find((p: any) => p.id === view?.active?.conversation?.acpProfileId);
        if (p?.authOption) {
          await ctx.modules.call("acp", "setAuthSettings", { [p.authOption.field]: !!ev.value });
          await load(ctx);
        }
        return;
      }
      if (ev.action === "newChat" && ws) { await call("create", { workspaceId: ws.id, profileId: conv?.acpProfileId }); historyOpen = false; settingsOpen = false; modelsOpen = false; }
      else if (ev.action === "selectConv" && ws) { await call("select", { workspaceId: ws.id, conversationId: ev.value }); historyOpen = false; settingsOpen = false; modelsOpen = false; }
      else if (ev.action === "chooseCommand" && conv) {
        const command = (view?.active?.live?.commands || []).find((entry: any) => entry.name === ev.value);
        if (command) { draft = applySlashCommand(ev.inputs.prompt || draft || "", command); slashDismissed = true; ctx.ui.invalidate(); }
      }
      else if (!conv) return;
      else if (ev.action === "olderMessages" || ev.action === "loadOlder" || ev.action === "revealOlder") {
        if (pagingHistory) return;
        const history = visibleHistory(view.active);
        if (!history.hasOlder || !history.messages.length) return;
        const first = history.messages[0].key, conversationId = conv.id;
        pagingHistory = true; ctx.ui.invalidate();
        try {
          if (!history.hasLoadedOlder) { const result = await call("loadOlder", { conversationId }); if (result?.loaded === 0) return; }
          if (historyConversationId === conversationId) {
            holdScroll();
            if (ev.action === "revealOlder" && historyLimit < CHAT_HISTORY_LIMIT) historyLimit = Math.min(CHAT_HISTORY_LIMIT, historyLimit + CHAT_MESSAGE_LIMIT);
            else historyBefore.push(ev.action === "revealOlder" ? history.messages[Math.max(0, history.messages.length - CHAT_MESSAGE_LIMIT)].key : first);
          }
        } finally { pagingHistory = false; }
      }
      else if (ev.action === "newerMessages" || ev.action === "revealNewer") { holdScroll(); historyBefore.pop(); }
      else if (ev.action === "latestMessages" || ev.action === "collapseHistory") {
        historyBefore = []; historyLimit = CHAT_MESSAGE_LIMIT; preserveHistoryScroll = false; historyScrollReset++;
      }
      else if (ev.action === "connect") { ownBusy("connect"); ctx.ui.invalidate(); await call("connect", { conversationId: conv.id }, 600000); }
      else if (ev.action === "reconnect") { await call("disconnect", { conversationId: conv.id }); await call("connect", { conversationId: conv.id }, 600000); }
      else if (ev.action === "disconnect") await call("disconnect", { conversationId: conv.id });
      else if (ev.action === "setProfile") { await call("setProfile", { conversationId: conv.id, profileId: ev.value }); connectionAttempts.delete(conv.id); }
      else if (ev.action === "toggleAuto") await call("setPolicy", { conversationId: conv.id, policy: ev.value ? "autopilot" : "ask" });
      else if (ev.action === "setPolicy") await call("setPolicy", { conversationId: conv.id, policy: ev.value });
      else if (ev.action.startsWith("toggleMcp:")) await call("setMcp", { conversationId: conv.id, serverId: ev.action.slice("toggleMcp:".length), enabled: !!ev.value });
      else if (ev.action.startsWith("setConfig:")) await call("setConfig", { conversationId: conv.id, configId: ev.action.slice(10), value: ev.value });
      else if (ev.action === "cancel") await call("cancel", { conversationId: conv.id });
      else if (ev.action === "send") {
        historyBefore = []; historyLimit = CHAT_MESSAGE_LIMIT; preserveHistoryScroll = false; historyScrollReset++;
        const text = (ev.inputs.prompt || "").trim();
        if (!text && !attachments.length) return;
        if (busy === "send") return;
        ownBusy("send"); ctx.ui.invalidate();
        await call("send", { conversationId: conv.id, text, images: attachments }, 600000);
        if(eventOrigin!==origin)return;
        attachments = [];
        draft = draft === "" ? " " : ""; // Clear only after the service accepts the message.
        ctx.ui.invalidate();
      }
      if(eventOrigin===origin)error = null;
    } catch (e) { if(eventOrigin===origin)error = errMsg(e); }
    finally { if (!["loadOlder", "olderMessages", "newerMessages", "latestMessages", "revealOlder", "revealNewer", "collapseHistory"].includes(ev.action)) ownBusy(null); if(eventOrigin===origin)await load(ctx); }
  },
};
const handleEvent = mod.onEvent!;
mod.onEvent = (ctx, event) => {
  syncOrigin();
  const native = event.action.startsWith("origin:");
  if(native) {
    const [,token,...action] = event.action.split(":");
    if(token!==origin)return;
    event={...event,action:action.join(":")};
  } else if(event.key && !liveInputKeys.has(event.key)) return; // Other native events must carry the render's origin token.
  const eventOrigin=origin;
  if(["selectConv","backToChats","newChat"].includes(event.action)){loadGeneration++;origin=crypto.randomUUID();}
  pendingEvents++;
  const task=Promise.resolve(handleEvent(ctx,event)).finally(()=>{pendingEvents--;});
  if(native){void task.catch(e=>{if(eventOrigin===origin){error=errMsg(e);ctx.ui.invalidate();}});return;}
  return task;
};
export default mod;
