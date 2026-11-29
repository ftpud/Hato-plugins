// Plugin-contributed workflow blocks (INC-019). The runtime discovers `contributes.workflowBlocks`
// of the plugins enabled on this machine, runs step blocks through the plugin's
// `workflowBlock.run`, arms trigger blocks, collects capability MCP servers for connected agents,
// and serves the runner API plugins call back (`blockUpdate`, `blockAsk`, `blockLog`, `fire`).
// The kernel lets workflow-runner call a plugin's `workflowBlock.*` methods only when the plugin
// opted in with `callableBy` and the user approved it.
import type { Handle, ModuleContext } from "@hato/sdk/types";
import type { AgentMcp } from "@hato/sdk/persistent-agents";
import { errMsg } from "@hato/sdk/runtime";
import {
  type WorkflowBlock, type WorkflowBlockContribution, type WorkflowBlockState, appendCardLog, collectWorkflowBlocks, edgeType,
  normalizeBlockCard, pluginBlock, pluginOfType, preview, renderBlockConfig, setWorkflowBlockContributions, workflowBlockContributions,
} from "@hato/sdk/workflows";

/** The parts of a live run this module touches (engine's Exec satisfies it). */
export interface PluginExec {
  run: { id: string; workflowId: string; projectId: string; status: string };
  env: { root: string };
  def: { blocks: WorkflowBlock[]; edges: { from: string; to: string; type?: string; label?: string }[] };
  outputs: Map<string, string>;
  busy: Set<string>;
  cancelled: boolean;
  /** Plugin calls in flight per block, abandoned after a grace period on cancel. */
  pluginCalls: Map<string, { plugin: string; type: string; abandon: (e: Error) => void }>;
  /** Capability results per capability block id. */
  pluginCaps: Map<string, PluginCapability>;
}
export interface PluginCapability { mcp?: AgentMcp; instructions?: string; error?: string }

/** Engine hooks: kept as callbacks so this module does not import the engine. */
export interface EngineHooks {
  touch(x: PluginExec): void;
  log(s: WorkflowBlockState, kind: WorkflowBlockState["log"][number]["kind"], text: string): void;
  stateOf(x: PluginExec, id: string): WorkflowBlockState;
  ask(x: PluginExec, b: WorkflowBlock, s: WorkflowBlockState, question: string): Promise<string>;
  execs(): Iterable<PluginExec>;
}

export const CANCEL_GRACE_MS = 5000;
const MAX_CALL_MS = 30 * 60 * 1000;
const DEFAULT_TIMEOUT_S = 1800;

let ctx: ModuleContext;
let db: Handle;
let hooks: EngineHooks;
let plugins: { id: string; enabled: boolean }[] = [];
let refreshed = 0;

export async function initPluginBlocks(c: ModuleContext, handle: Handle, h: EngineHooks) {
  ctx = c; db = handle; hooks = h;
  await ctx.host.db.exec(db, "CREATE TABLE IF NOT EXISTS block_secrets(project TEXT NOT NULL, workflow TEXT NOT NULL, block TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(project, workflow, block, key))");
  await refreshPluginBlocks();
  ctx.events.on("kernel.modules.changed", () => { void refreshPluginBlocks(); });
}

/** Re-read the plugins enabled on this machine and their block contributions. */
export async function refreshPluginBlocks() {
  try {
    const list = await ctx.host.plugins.list();
    plugins = list.plugins.map(p => ({ id: p.id, enabled: p.enabled }));
    setWorkflowBlockContributions(collectWorkflowBlocks(list.plugins));
    refreshed = Date.now();
  } catch (e) { ctx.log.warn("workflow plugin blocks", errMsg(e)); }
}
/** Contributions and plugin states, refreshed when older than `maxAgeMs`. */
export async function availability(maxAgeMs = 5000) {
  if (Date.now() - refreshed > maxAgeMs) await refreshPluginBlocks();
  return { blocks: workflowBlockContributions(), plugins };
}

function contribution(b: WorkflowBlock): WorkflowBlockContribution {
  const c = pluginBlock(b.type);
  if (c) return c;
  const id = pluginOfType(b.type) || b.type;
  const state = plugins.find(p => p.id === id);
  throw new Error(state && !state.enabled ? `Plugin ${id} is disabled on this machine` : `Plugin ${id} is not installed on this machine`);
}
const callRef = (x: PluginExec, b: WorkflowBlock) => ({ run: { id: x.run.id, workflowId: x.run.workflowId, root: x.env.root }, block: { id: b.id, label: b.label } });
/** Plugin call failures that mean the plugin is gone or reloading, with a clear message. */
function pluginError(c: WorkflowBlockContribution, e: unknown) {
  const m = errMsg(e);
  if (/no module '|is unavailable|has no active generation|is not running|not allowed to call/i.test(m))
    return new Error(`Plugin ${c.plugin} is not available (disabled, reloading or not approved to run workflow blocks): ${m}`);
  return e instanceof Error ? e : new Error(m);
}

// ---------------------------------------------------------------- secrets

export async function secretsFor(projectId: string, workflowId: string, blockId: string): Promise<Record<string, string>> {
  const rows = await ctx.host.db.query<any>(db, "SELECT key, value FROM block_secrets WHERE project=? AND workflow=? AND block=?", [projectId, workflowId, blockId]);
  return Object.fromEntries(rows.map(r => [String(r.key), String(r.value)]));
}
/** Keys that have a stored secret, per block (values never leave the runtime this way). */
export async function secretKeys(projectId: string, workflowId: string): Promise<Record<string, string[]>> {
  const rows = await ctx.host.db.query<any>(db, "SELECT block, key FROM block_secrets WHERE project=? AND workflow=?", [projectId, workflowId]);
  const out: Record<string, string[]> = {};
  for (const r of rows) (out[r.block] ??= []).push(String(r.key));
  return out;
}
export async function setSecret(projectId: string, workflowId: string, blockId: string, key: string, value: string | null) {
  if (!/^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(key) || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(blockId)) throw new Error("Invalid secret key");
  if (value === null || value === "") await ctx.host.db.exec(db, "DELETE FROM block_secrets WHERE project=? AND workflow=? AND block=? AND key=?", [projectId, workflowId, blockId, key]);
  else await ctx.host.db.exec(db, "INSERT INTO block_secrets(project,workflow,block,key,value) VALUES(?,?,?,?,?) ON CONFLICT(project,workflow,block,key) DO UPDATE SET value=excluded.value",
    [projectId, workflowId, blockId, key, String(value).slice(0, 16_000)]);
}
export async function dropSecrets(projectId: string, workflowId: string) {
  await ctx.host.db.exec(db, "DELETE FROM block_secrets WHERE project=? AND workflow=?", [projectId, workflowId]);
}
/** Rendered settings plus secrets, for the plugin call only. */
async function callConfig(x: PluginExec, b: WorkflowBlock, c: WorkflowBlockContribution, input: string) {
  const config: Record<string, unknown> = renderBlockConfig(c, b.config, input, x.outputs);
  if (c.settings.some(s => s.type === "secret")) Object.assign(config, await secretsFor(x.run.projectId, x.run.workflowId, b.id));
  return config;
}

// ---------------------------------------------------------------- step blocks

/** Run a step block: `workflowBlock.run` with the block's timeout. A returned route selects a path. */
export async function runPluginStep(x: PluginExec, b: WorkflowBlock, s: WorkflowBlockState, input: string): Promise<string> {
  const c = contribution(b);
  if (c.role === "capability") return `${b.label} adds tools to connected agents.`;
  const timeoutMs = Math.min(Math.max((b.timeoutSeconds ?? c.timeoutSeconds ?? DEFAULT_TIMEOUT_S) * 1000, 1000), MAX_CALL_MS);
  const args = { type: b.type, config: await callConfig(x, b, c, input), input, ...callRef(x, b) };
  hooks.log(s, "lifecycle", `Calling ${c.plugin} (${c.label})`);
  const result = await guardedCall(x, b, c, "workflowBlock.run", args, timeoutMs);
  const output = typeof result?.output === "string" ? result.output : result?.output === undefined ? "" : JSON.stringify(result.output);
  const route = typeof result?.route === "string" ? result.route : undefined;
  if (route !== undefined && !c.routes.includes(route)) throw new Error(`${c.label} returned unknown route '${route}'; expected ${c.routes.join(", ") || "none"}`);
  const paths = x.def.edges.filter(e => e.from === b.id && edgeType(e as any) === "path");
  if (paths.length && !route) throw new Error(`${b.label} finished without choosing a route`);
  if (route) { s.selectedRoute = route; hooks.log(s, "lifecycle", `Route: ${route}`); }
  return output;
}

/** A plugin call bounded by a timeout and abandoned (after `workflowBlock.cancel`) when the run or block is cancelled. */
function guardedCall(x: PluginExec, b: WorkflowBlock, c: WorkflowBlockContribution, method: string, args: object, timeoutMs: number): Promise<any> {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn: () => void) => { if (done) return; done = true; clearTimeout(timer); x.pluginCalls.delete(b.id); fn(); };
    const timer = setTimeout(() => {
      void cancelCall(x, b, c);
      finish(() => reject(new Error(`${c.label} timed out after ${Math.round(timeoutMs / 1000)} s`)));
    }, timeoutMs);
    x.pluginCalls.set(b.id, { plugin: c.plugin, type: b.type, abandon: e => finish(() => reject(e)) });
    ctx.modules.call(c.plugin, method, args, { timeoutMs: timeoutMs + 2000 })
      .then(r => finish(() => resolve(r)), e => finish(() => reject(pluginError(c, e))));
  });
}
const cancelCall = (x: PluginExec, b: WorkflowBlock, c: WorkflowBlockContribution) =>
  ctx.modules.call(c.plugin, "workflowBlock.cancel", { type: b.type, ...callRef(x, b) }, { timeoutMs: CANCEL_GRACE_MS }).catch(e => ctx.log.warn("workflowBlock.cancel", errMsg(e)));

/** Cancel one block's plugin call: ask the plugin to stop, abandon it after the grace period. */
export function cancelPluginBlock(x: PluginExec, blockId: string, reason = "Cancelled") {
  const pending = x.pluginCalls.get(blockId), b = x.def.blocks.find(b => b.id === blockId), c = b && pluginBlock(b.type);
  if (!pending || !b || !c) return false;
  void cancelCall(x, b, c);
  setTimeout(() => pending.abandon(new Error(`${reason}; ${c.label} did not stop within ${CANCEL_GRACE_MS / 1000} s and was abandoned`)), CANCEL_GRACE_MS);
  return true;
}
/** Run cancellation: every plugin call in flight is cancelled and later abandoned. */
export function cancelPluginCalls(x: PluginExec) { for (const id of [...x.pluginCalls.keys()]) cancelPluginBlock(x, id, "Workflow run was cancelled"); }

// ---------------------------------------------------------------- trigger blocks

const optional = (e: unknown) => /unknown method|no method|not a function|not implemented/i.test(errMsg(e));
/** Arm a plugin trigger: tell the plugin (`workflowBlock.arm`, optional) and return the disarm hook. */
export async function armPluginTrigger(x: PluginExec, b: WorkflowBlock) {
  const c = contribution(b);
  const args = { type: b.type, config: await callConfig(x, b, c, ""), ...callRef(x, b) };
  await ctx.modules.call(c.plugin, "workflowBlock.arm", args, { timeoutMs: 30_000 }).catch(e => { if (!optional(e)) throw pluginError(c, e); });
  return {
    endpoint: `${c.plugin} · ${c.label}`,
    disarm: async () => { await ctx.modules.call(c.plugin, "workflowBlock.disarm", { type: b.type, ...callRef(x, b) }, { timeoutMs: 10_000 }).catch(e => { if (!optional(e)) ctx.log.warn("workflowBlock.disarm", errMsg(e)); }); },
  };
}

// ---------------------------------------------------------------- capability blocks

/** Resolve the plugin capability blocks connected to an agent (before its session starts or reconnects). */
export async function resolveCapabilities(x: PluginExec, targets: WorkflowBlock[]) {
  for (const t of targets) {
    const c = pluginBlock(t.type);
    if (!pluginOfType(t.type) || (c && c.role !== "capability")) continue;
    try {
      if (!c) contribution(t);
      const r = await ctx.modules.call<any>(c!.plugin, "workflowBlock.capability", { type: t.type, config: await callConfig(x, t, c!, ""), ...callRef(x, t) }, { timeoutMs: 60_000 });
      const cap: PluginCapability = {};
      if (r?.mcp && typeof r.mcp === "object" && typeof r.mcp.name === "string" && (typeof r.mcp.command === "string" || typeof r.mcp.url === "string"))
        cap.mcp = { id: capabilityId(t), name: String(r.mcp.name).slice(0, 80), command: String(r.mcp.command || ""), args: Array.isArray(r.mcp.args) ? r.mcp.args.map(String) : [],
          env: Array.isArray(r.mcp.env) ? r.mcp.env.filter((e: any) => e && typeof e.name === "string").map((e: any) => ({ name: e.name, value: String(e.value ?? "") })) : [],
          ...(typeof r.mcp.url === "string" ? { url: r.mcp.url, transport: r.mcp.transport === "sse" ? "sse" : "http" } : {}),
          ...(Array.isArray(r.mcp.headers) ? { headers: r.mcp.headers.filter((h: any) => h && typeof h.name === "string").map((h: any) => ({ name: h.name, value: String(h.value ?? "") })) } : {}) } as AgentMcp;
      if (typeof r?.instructions === "string" && r.instructions.trim()) cap.instructions = r.instructions.trim().slice(0, 4000);
      x.pluginCaps.set(t.id, cap);
    } catch (e) {
      x.pluginCaps.set(t.id, { error: c ? errMsg(pluginError(c, e)) : errMsg(e) });
    }
  }
}
export const capabilityId = (b: { id: string }) => `plugin-block-${b.id}`;

// ---------------------------------------------------------------- runner API for plugins

function owned(meta: any, a: any) {
  const caller = String(meta?.caller || "");
  const runId = String(a?.run?.id ?? a?.runId ?? ""), blockId = String(a?.block?.id ?? a?.blockId ?? "");
  const x = [...hooks.execs()].find(x => x.run.id === runId);
  if (!x) throw new Error("Unknown or finished workflow run");
  const b = x.def.blocks.find(b => b.id === blockId);
  if (!b) throw new Error("Unknown workflow block");
  if (!caller || pluginOfType(b.type) !== caller) throw new Error("This block does not belong to the calling plugin");
  return { x, b, s: hooks.stateOf(x, b.id) };
}

/** `blockUpdate`: replace the live card. */
export function blockUpdate(meta: any, a: any) {
  const { x, s } = owned(meta, a);
  s.card = normalizeBlockCard(a?.card);
  hooks.touch(x);
  return { ok: true };
}
/** `blockLog`: append to the block log and the card's log tail. */
export function blockLog(meta: any, a: any) {
  const { x, s } = owned(meta, a);
  const text = String(a?.text ?? "").slice(0, 4000);
  if (!text) return { ok: true };
  hooks.log(s, a?.kind === "error" ? "error" : "lifecycle", text);
  s.card = appendCardLog(s.card, text.split("\n")[0]);
  hooks.touch(x);
  return { ok: true };
}
/** `blockAsk`: ask the user while the block runs (the `user_prompt` pause/answer path). */
export async function blockAsk(meta: any, a: any) {
  const { x, b, s } = owned(meta, a);
  if (!x.busy.has(b.id) || x.cancelled) throw new Error("A block can ask the user only while it runs");
  const question = String(a?.question ?? "").trim().slice(0, 4000);
  if (!question) throw new Error("A question is required");
  const kind = a?.kind === "yesno" || a?.kind === "choice" ? a.kind : "text";
  const options = kind === "choice" && Array.isArray(a?.options) ? [...new Set(a.options.filter((o: unknown) => typeof o === "string" && o.trim()).map((o: string) => o.trim().slice(0, 80)))].slice(0, 12) as string[] : undefined;
  if (kind === "choice" && !options?.length) throw new Error("A choice question needs options");
  s.ask = { kind, ...(options ? { options } : {}) };
  let answer: string;
  try { answer = await hooks.ask(x, b, s, question); }
  finally { s.ask = undefined; }
  if (kind === "yesno") answer = /^(y|yes|true)$/i.test(answer.trim()) ? "yes" : "no";
  if (kind === "choice" && !options!.includes(answer)) answer = options!.find(o => o.toLowerCase() === answer.trim().toLowerCase()) ?? answer;
  Object.assign(s, { status: "running", question: undefined, pauseId: undefined });
  hooks.touch(x);
  return { answer };
}
/** Card action (desktop or Cloud, through the gateway): forwarded to `workflowBlock.action`. */
export async function blockAction(x: PluginExec, blockId: string, actionId: string, value: unknown, viaCloud: boolean) {
  const b = x.def.blocks.find(b => b.id === blockId);
  const c = b && pluginBlock(b.type);
  if (!b || !c) throw new Error("Unknown plugin block");
  if (viaCloud && c.cloud !== "interact") throw new Error(`${c.label} does not accept actions from Hato Cloud`);
  const s = hooks.stateOf(x, b.id), action = s.card?.actions?.find(a => a.id === actionId);
  if (!action) throw new Error("This action is no longer offered");
  hooks.log(s, "tool", `Action: ${action.label}`);
  await ctx.modules.call(c.plugin, "workflowBlock.action", { type: b.type, ...callRef(x, b), actionId, ...(value !== undefined ? { value: preview(String(value), 20_000) } : {}) }, { timeoutMs: 60_000 })
    .catch(e => { throw pluginError(c, e); });
  hooks.touch(x);
  return { ok: true };
}

/** `fire`: deliver input to armed trigger blocks of the caller's type (optionally one workflow). */
export function fire(meta: any, a: any, deliver: (x: PluginExec, blockId: string, input: string) => boolean) {
  const caller = String(meta?.caller || ""), type = String(a?.type || "");
  if (!caller || pluginOfType(type) !== caller) throw new Error("A plugin can only fire its own block types");
  const input = typeof a?.input === "string" ? a.input : JSON.stringify(a?.input ?? "");
  let delivered = 0;
  for (const x of hooks.execs()) {
    if (x.cancelled || (a?.workflowId && x.run.workflowId !== a.workflowId) || (a?.run?.id && x.run.id !== a.run.id)) continue;
    for (const b of x.def.blocks) if (b.type === type && (!a?.block?.id || a.block.id === b.id) && deliver(x, b.id, input.slice(0, 200_000))) delivered++;
  }
  return { delivered };
}
