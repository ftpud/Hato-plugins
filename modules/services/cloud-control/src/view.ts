// Allowlisted projections for the encrypted Hato Cloud control channel. The browser can only see
// what these functions return: bounded transcripts, permission cards and block cards. Runner
// configuration, file paths and raw runner state are never copied into a view. Tool arguments are
// included only in the permission card the approver must see, and run/block output is bounded;
// both travel inside the host's encrypted channel, never in Cloud metadata.
import {
  cloudRunView, normalizeBlockCard, pluginBlock, pluginOfType,
  type WorkflowBlockContribution,
} from "@hato/sdk/workflows";

export type CloudAccess = "none" | "status" | "interact";

export const LIMITS = {
  sessions: 200, messages: 50, messageChars: 12_000, permissions: 8, permissionArgs: 4_000,
  runs: 50, blocks: 200, outputChars: 16_000, logLines: 40, logChars: 1_200,
  chatLines: 60, meetingLines: 60, cardLogLines: 20,
  promptChars: 32_000, answerChars: 8_000, actionValueChars: 20_000,
} as const;

const str = (value: unknown, max: number): string => typeof value === "string" ? value.slice(0, max) : "";
const int = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), min), max) : fallback;
};
export const messageLimit = (value: unknown) => int(value, 1, LIMITS.messages, 20);
export const runLimit = (value: unknown) => int(value, 1, LIMITS.runs, 20);
const firstString = (...values: unknown[]) => values.find(v => typeof v === "string" && v.trim()) as string | undefined;

/** Built-in blocks are fully controllable; anything unrecognized or plugin-owned defaults to none. */
export function accessOf(type: unknown, contributions: WorkflowBlockContribution[]): CloudAccess {
  const name = String(type || "");
  if (!name) return "none";
  if (!pluginOfType(name)) return "interact";
  return pluginBlock(name as any, contributions)?.cloud ?? "none";
}

export function sessionView(s: any) {
  return {
    id: str(s?.id, 160),
    name: str(s?.name, 120) || "Agent",
    status: str(s?.status, 40) || "stopped",
    provider: str(firstString(s?.profile?.label, s?.profile?.name, s?.profile?.provider), 60) ?? null,
    createdAt: str(s?.createdAt, 40),
    updatedAt: str(s?.updatedAt, 40),
    workflow: !!s?.workflow,
  };
}

/** One transcript row. Images and diffs stay on the desktop: the web transcript is text only. */
export function messageView(m: any) {
  return {
    key: str(m?.key, 80), role: str(m?.role, 20), text: str(m?.text, LIMITS.messageChars),
    textChars: Number.isFinite(Number(m?.text?.length)) ? Number(m.text.length) : 0,
    title: str(m?.title, 200) || undefined, status: str(m?.status, 60) || undefined,
    at: str(m?.at, 40) || undefined, turn: int(m?.turn, 0, Number.MAX_SAFE_INTEGER, 0),
    ...(Array.isArray(m?.images) && m.images.length ? { hasImages: true } : {}),
  };
}

/** The exact tool and arguments, its options, and which option means allow or deny. */
export function permissionView(p: any) {
  const request = p?.request && typeof p.request === "object" ? p.request : {};
  const tool = request.toolCall && typeof request.toolCall === "object" ? request.toolCall : {};
  let args = "";
  try { args = JSON.stringify(tool.arguments ?? tool.rawInput ?? tool.parameters ?? null) || ""; } catch { args = ""; }
  const options = (Array.isArray(request.options) ? request.options : []).slice(0, 8)
    .map((o: any) => ({ optionId: str(o?.optionId, 80), kind: str(o?.kind, 40), label: str(o?.label, 160) }))
    .filter((o: { optionId: string }) => o.optionId);
  // Never let a web "Allow" click select allow_always: prefer the one-shot options exactly as the
  // desktop runner does, and only then fall back to an older provider's prefixed kind.
  const allowOptionId = (options.find(o => o.kind === "allow_once") ?? options.find(o => /^allow/i.test(o.kind)))?.optionId;
  const denyOptionId = (options.find(o => o.kind === "reject_once") ?? options.find(o => /^(reject|deny)/i.test(o.kind)))?.optionId;
  return {
    id: str(p?.id, 160), createdAt: str(p?.createdAt, 40),
    tool: { title: str(tool.title, 200) || "Tool", kind: str(tool.kind, 80), arguments: args.slice(0, LIMITS.permissionArgs) },
    options, ...(allowOptionId ? { allowOptionId } : {}), ...(denyOptionId ? { denyOptionId } : {}),
  };
}

/** The workflow's shape for the web graph: every block with its designer position, and the
 *  connections between them. Structure only — prompts, commands and settings stay on the host.
 *  Plugin blocks whose manifest hides them from the Cloud keep their place but lose their name. */
export function runGraph(definition: any, contributions: WorkflowBlockContribution[]) {
  const blocks = (Array.isArray(definition?.blocks) ? definition.blocks : []).slice(0, LIMITS.blocks);
  const ids = new Set<string>();
  const nodes = blocks.map((b: any) => {
    const id = str(b?.id, 120), type = str(b?.type, 80), access = accessOf(type, contributions);
    const hidden = access === "none" && !!pluginOfType(type);
    ids.add(id);
    return {
      id, type: hidden ? "plugin" : type, label: hidden ? "Plugin block" : str(b?.label, 120) || id, access,
      x: int(b?.position?.x, -100_000, 100_000, 0), y: int(b?.position?.y, -100_000, 100_000, 0),
    };
  });
  const kinds = new Set(["follow", "use", "path", "queue"]);
  const edges = (Array.isArray(definition?.edges) ? definition.edges : []).slice(0, LIMITS.blocks * 2)
    .filter((e: any) => ids.has(str(e?.from, 120)) && ids.has(str(e?.to, 120)))
    .map((e: any) => ({
      id: str(e?.id, 120), from: str(e?.from, 120), to: str(e?.to, 120),
      type: kinds.has(e?.type) ? e.type : "follow",
      ...(str(e?.label, 60) ? { label: str(e.label, 60) } : {}), ...(e?.loop ? { loop: true } : {}),
    }));
  return { nodes, edges };
}

export function runSummary(r: any, waiting: Set<string>) {
  const id = str(r?.id, 160), status = str(r?.status, 40);
  return {
    id, workflowId: str(r?.workflowId, 120), workflowName: str(r?.workflowName, 120) || "Workflow",
    status, createdAt: str(r?.createdAt, 40), completedAt: str(r?.completedAt, 40) || null,
    waiting: waiting.has(id) || status === "waiting" || (Array.isArray(r?.attention) && r.attention.length > 0),
  };
}

function boundedMessages(list: unknown, max: number, limitChars: number) {
  return (Array.isArray(list) ? list : []).slice(-max).map((m: any) => ({
    id: str(m?.id, 80), role: str(m?.role, 20), text: str(m?.text, limitChars), at: str(m?.at, 40),
  }));
}

/** Run detail after manifest enforcement. `cloudRunView` strips plugin cards per the manifest;
 *  `cloudAccess` tells the web what it may offer, and `none` blocks get a neutral label. */
export function runDetail(run: any, contributions: WorkflowBlockContribution[]) {
  const view = run?.definition && Array.isArray(run.blocks) ? cloudRunView(run, contributions) : run;
  const definitions = new Map<any, any>((view?.definition?.blocks ?? []).map((b: any) => [b.id, b]));
  let waitingForYou = false;
  const blocks = ((view?.blocks ?? []) as any[]).slice(0, LIMITS.blocks).map((s) => {
    const def: any = definitions.get(s.blockId);
    const access = accessOf(def?.type, contributions);
    const hidden = access === "none", plugin = !!pluginOfType(String(def?.type || ""));
    const label = hidden && plugin ? "Plugin block" : str(def?.label, 120) || str(s.blockId, 120);
    const card = s.card ? normalizeBlockCard(s.card) : undefined;
    const block: any = {
      blockId: str(s.blockId, 120), label, status: str(s.status, 60),
      runs: int(s.runs, 0, 1_000_000, 0), cloudAccess: access,
      ...(hidden ? {} : {
        type: str(def?.type, 80), startedAt: str(s.startedAt, 40) || undefined,
        completedAt: str(s.completedAt, 40) || undefined,
        ...(card ? { card } : {}),
        ...(s.error ? { error: str(s.error, 400) } : {}),
        ...(typeof s.output === "string" ? { output: s.output.slice(0, LIMITS.outputChars), outputChars: s.output.length } : {}),
        ...(Array.isArray(s.log) ? { log: s.log.slice(-LIMITS.logLines).map((l: any) => ({ at: str(l?.at, 40), kind: str(l?.kind, 20), text: str(l?.text, LIMITS.logChars) })) } : {}),
        ...(Array.isArray(s.chat) ? { chat: boundedMessages(s.chat, LIMITS.chatLines, 2_000) } : {}),
        ...(s.meeting ? { meeting: { seq: int(s.meeting.seq, 0, Number.MAX_SAFE_INTEGER, 0), messages: boundedMessages(s.meeting.messages, LIMITS.meetingLines, 2_000) } } : {}),
        ...(access === "interact" ? {
          ...(str(s.question, 1_000) && s.status === "awaiting_user_input" ? { question: str(s.question, 1_000), ask: s.ask ? { kind: str(s.ask.kind, 20), options: (Array.isArray(s.ask.options) ? s.ask.options : []).slice(0, 12).map((o: any) => str(o, 80)) } : undefined, pauseId: str(s.pauseId, 120) || undefined } : {}),
          ...(str(s.permissionId, 120) ? { permissionId: str(s.permissionId, 120) } : {}),
        } : {}),
      }),
    };
    if (access === "interact" && ["awaiting_user_input", "awaiting_permission"].includes(block.status)) waitingForYou = true;
    return block;
  });
  return {
    graph: runGraph(view?.definition, contributions),
    id: str(view?.id, 160), workflowId: str(view?.workflowId, 120), workflowName: str(view?.workflowName, 120) || "Workflow",
    status: str(view?.status, 40), createdAt: str(view?.createdAt, 40), completedAt: str(view?.completedAt, 40) || null,
    input: str(view?.input, 300), waitingForYou: waitingForYou || str(view?.status, 40) === "waiting", blocks,
  };
}
