// cloud-control: the only module the Hato host's restricted browser handler calls. The Rust side
// authenticates the browser key, allowlists the method and logs the action; this module decides
// what the response contains (trimming, paging, manifest levels). It never logs params or results.
import type { AppModule, ModuleContext, CallMeta } from "@hato/sdk/types";
import { type WorkflowBlockContribution } from "@hato/sdk/workflows";
import {
  LIMITS, accessOf, messageLimit, messageView, permissionView, runDetail, runLimit, runSummary, sessionView,
} from "./view";

// Only the host's authenticated restricted handler may drive agents from a browser. Other
// callers (including desktop modules) must use the desktop gateways that enforce the web setting.
const CALLERS = new Set(["cloud.browser"]);
const idOf = (value: unknown) => {
  const id = typeof value === "string" ? value.slice(0, 160) : "";
  if (!id || !/^[A-Za-z0-9_.:-]{1,160}$/.test(id)) throw new Error("Invalid id");
  return id;
};
const textOf = (value: unknown, max: number, label: string) => {
  const text = typeof value === "string" ? value : "";
  if (!text.trim()) throw new Error(`${label} is empty`);
  if (text.length > max) throw new Error(`${label} is too large`);
  return text;
};
function caller(meta: CallMeta) {
  if (!CALLERS.has(String(meta?.caller))) throw new Error("Only the Hato host may call cloud control");
}
const call = <T = any>(ctx: ModuleContext, target: string, method: string, args: object) => ctx.modules.call<T>(target, method, args);
async function contributions(ctx: ModuleContext): Promise<WorkflowBlockContribution[]> {
  const result = await call<any>(ctx, "workflow-runner", "blockTypes", {});
  return Array.isArray(result?.blocks) ? result.blocks : [];
}

const mod: AppModule = {
  id: "cloud-control",
  moduleApiVersion: 1,
  methods: {
    health: () => ({ ok: true, sessions: true, runs: true, pluginLevels: true, credentials: false }),

    /** Browser/host identity for the control channel. Free-form host data is never invented here.
     *  The Rust handler passes its authoritative web-approval setting; permission actions are
     *  still gated there, so a stale display default cannot widen access. */
    "host.info"(ctx, a, meta) {
      caller(meta);
      const info = ctx.host.env.info() as any;
      const allowApprovalsFromWeb = typeof a?.allowApprovalsFromWeb === "boolean" ? a.allowApprovalsFromWeb : true;
      return {
        host: {
          id: String(info?.machineId ?? info?.dataDir ?? "").slice(0, 120),
          name: String(info?.appName ?? "Hato").slice(0, 120),
          version: String(info?.version ?? "").slice(0, 60),
        },
        settings: { allowApprovalsFromWeb },
        device: { fingerprint: typeof a?.deviceFingerprint === "string" ? a.deviceFingerprint.slice(0, 120) : "", name: "" },
      };
    },

    async "sessions.list"(ctx, _a, meta) {
      caller(meta);
      const sessions = await call<any[]>(ctx, "agent-runner", "list", {});
      return { sessions: (Array.isArray(sessions) ? sessions : []).slice(0, LIMITS.sessions).map(sessionView) };
    },

    async "sessions.view"(ctx, a, meta) {
      caller(meta);
      const view = await call<any>(ctx, "agent-runner", "view", {
        id: idOf(a?.id), before: a?.before, limit: messageLimit(a?.limit),
      });
      return {
        session: sessionView(view?.session),
        messages: (Array.isArray(view?.messages) ? view.messages : []).map(messageView),
        before: typeof view?.before === "number" ? view.before : null,
        permissions: (Array.isArray(view?.permissions) ? view.permissions : []).slice(0, LIMITS.permissions).map(permissionView),
        queued: Array.isArray(view?.queued) ? view.queued.length : 0,
      };
    },

    async "sessions.prompt"(ctx, a, meta) {
      caller(meta);
      const text = textOf(a?.text, LIMITS.promptChars, "Prompt");
      const result = await call<any>(ctx, "agent-runner", "send", { id: idOf(a?.id), text });
      if (result?.promptRequired) return { promptRequired: true };
      if (result?.queued) return { queued: true };
      if (result?.steered) return { steered: true };
      return { accepted: true, turn: Number.isFinite(Number(result?.turn)) ? Number(result.turn) : null };
    },

    async "sessions.cancel"(ctx, a, meta) {
      caller(meta);
      await call(ctx, "agent-runner", "cancel", { id: idOf(a?.id) });
      return { ok: true };
    },

    /** `optionId` selects an ACP option directly; `allow: true|false` picks allow_once/reject_once. */
    async "sessions.permission"(ctx, a, meta) {
      caller(meta);
      const id = idOf(a?.id), permissionId = idOf(a?.permissionId);
      let optionId = typeof a?.optionId === "string" ? a.optionId.slice(0, 80) : "";
      if (!optionId && typeof a?.allow === "boolean") {
        const view = await call<any>(ctx, "agent-runner", "view", { id, limit: 1 });
        const pending = (Array.isArray(view?.permissions) ? view.permissions : []).find((p: any) => p?.id === permissionId);
        const projected = pending ? permissionView(pending) : null;
        optionId = a.allow ? projected?.allowOptionId ?? "" : projected?.denyOptionId ?? "";
      }
      if (!optionId) throw new Error("Choose a permission option");
      await call(ctx, "agent-runner", "permission", { id, permissionId, optionId });
      return { ok: true };
    },

    async "runs.list"(ctx, a, meta) {
      caller(meta);
      const projectId = a?.projectId ? idOf(a.projectId) : "";
      const workflowId = a?.workflowId ? idOf(a.workflowId) : "";
      // The browser has no workspace project context: use the bounded cross-project list, then
      // filter here. A timestamp+id cursor pages ties without dropping runs.
      const [rows, active] = await Promise.all([
        call<any[]>(ctx, "workflow-runner", "runsAll", { limit: 200 }),
        call<any[]>(ctx, "workflow-runner", "active", {}),
      ]);
      const waiting = new Set<string>();
      for (const run of (Array.isArray(active) ? active : [])) {
        if (Array.isArray(run?.attention) && run.attention.length) waiting.add(String(run.runId).slice(0, 160));
      }
      const keyOf = (r: any) => `${String(r?.createdAt ?? "").slice(0, 40)}|${String(r?.id ?? "").slice(0, 160)}`;
      const before = typeof a?.before === "string" ? a.before.slice(0, 220) : "";
      const sorted = (Array.isArray(rows) ? rows : [])
        .filter(r => (!projectId || String(r?.projectId ?? "") === projectId) && (!workflowId || String(r?.workflowId ?? "") === workflowId))
        .filter(r => !before || keyOf(r) < before)
        .sort((x, y) => keyOf(y).localeCompare(keyOf(x)));
      const page = sorted.slice(0, runLimit(a?.limit));
      return {
        runs: page.map(r => runSummary(r, waiting)),
        before: sorted.length > page.length ? keyOf(page[page.length - 1]) : null,
      };
    },

    async "runs.view"(ctx, a, meta) {
      caller(meta);
      const run = await call<any>(ctx, "workflow-runner", "run", { id: idOf(a?.runId ?? a?.id) });
      return { run: runDetail(run, await contributions(ctx)) };
    },
    // Read-only aliases for callers on an older contract; the browser allowlist uses `runs.view`.
    "runs.detail": (ctx: ModuleContext, a: any, meta: CallMeta) => mod.methods!["runs.view"](ctx, a, meta),

    async "runs.cancel"(ctx, a, meta) {
      caller(meta);
      await call(ctx, "workflow-runner", "cancel", { id: idOf(a?.runId ?? a?.id) });
      return { ok: true };
    },

    async "runs.answer"(ctx, a, meta) {
      caller(meta);
      await call(ctx, "workflow-runner", "answer", {
        runId: idOf(a?.runId), blockId: idOf(a?.blockId), pauseId: idOf(a?.pauseId),
        answer: textOf(a?.answer, LIMITS.answerChars, "Answer"),
      });
      return { ok: true };
    },

    /** `kind: 'text'` (or `textInput: true`) feeds a Text Input block; default sends to a Chatbox. */
    async "runs.send"(ctx, a, meta) {
      caller(meta);
      const text = textOf(a?.text, LIMITS.promptChars, "Message");
      const args = { runId: idOf(a?.runId), blockId: idOf(a?.blockId), text };
      if (a?.kind === "text" || a?.textInput === true || a?.to === "textInput") {
        await call(ctx, "workflow-runner", "sendText", args);
      } else {
        await call(ctx, "workflow-runner", "chat", args);
      }
      return { ok: true };
    },
    "runs.sendToChatbox": (ctx: ModuleContext, a: any, meta: CallMeta) => mod.methods!["runs.send"](ctx, { ...a, kind: "chatbox" }, meta),
    "runs.textInput": (ctx: ModuleContext, a: any, meta: CallMeta) => mod.methods!["runs.send"](ctx, { ...a, kind: "text" }, meta),

    async "runs.blockOutput"(ctx, a, meta) {
      caller(meta);
      const result = await call<any>(ctx, "workflow-runner", "blockOutput", {
        runId: idOf(a?.runId), blockId: idOf(a?.blockId), offset: a?.offset, limit: a?.limit,
      });
      return {
        text: String(result?.text ?? "").slice(0, LIMITS.outputChars),
        total: Number.isFinite(Number(result?.total)) ? Number(result.total) : 0,
      };
    },

    /** Manifest enforcement in the module too: the Rust host still checks the method allowlist. */
    async "runs.blockAction"(ctx, a, meta) {
      caller(meta);
      const runId = idOf(a?.runId), blockId = idOf(a?.blockId), actionId = idOf(a?.actionId);
      const [run, blocks] = await Promise.all([
        call<any>(ctx, "workflow-runner", "run", { id: runId }), contributions(ctx),
      ]);
      const definitionBlock = (run?.definition?.blocks ?? []).find((b: any) => b?.id === blockId);
      if (!definitionBlock) throw new Error("Unknown workflow block");
      if (accessOf(definitionBlock.type, blocks) !== "interact") throw new Error("This block does not accept actions from Hato Cloud");
      const state = (run?.blocks ?? []).find((s: any) => s?.blockId === blockId);
      if (!(state?.card?.actions ?? []).some((action: any) => action?.id === actionId)) throw new Error("This action is no longer offered");
      const value = a?.value === undefined || a?.value === null ? undefined : String(a.value).slice(0, LIMITS.actionValueChars);
      await call(ctx, "workflow-runner", "blockAction", { runId, blockId, actionId, ...(value === undefined ? {} : { value }), via: "cloud" });
      return { ok: true };
    },
  },
};
export default mod;
