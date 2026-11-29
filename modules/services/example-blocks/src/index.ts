// Example workflow blocks (INC-019). Shows the plugin side of custom blocks:
//  - `workflowBlock.run` for step blocks, returning output and a named route;
//  - the runner API (`blockUpdate`, `blockLog`, `blockAsk`, `fire`) for live cards, questions and events;
//  - `workflowBlock.arm` / `disarm` for a trigger, `workflowBlock.cancel` and card actions;
//  - `workflowBlock.capability` giving connected agents instructions and an optional MCP server.
// The manifest's `callableBy` lets workflow-runner call `workflowBlock.*` here (approved by the user).
import type { AppModule, CallMeta, ModuleContext } from "@hato/sdk/types";

const RUNNER = "workflow-runner";
type Ref = { run: { id: string; workflowId: string; root: string }; block: { id: string; label: string } };
const keyOf = (a: Ref) => `${a.run.id}:${a.block.id}`;
const fromRunner = (meta: CallMeta) => { if (meta?.caller !== RUNNER) throw new Error("Only the workflow runtime calls workflow blocks"); };
const runner = (ctx: ModuleContext, method: string, args: object) => ctx.modules.call<any>(RUNNER, method, args, { timeoutMs: 30 * 60 * 1000 });
const words = (v: unknown) => String(v ?? "").toLowerCase().split(/[,\s]+/).filter(Boolean);

/** Blocks that are running: cancel flags and a way to end a countdown early. */
const running = new Map<string, { cancelled: boolean; declined?: boolean; skip?: () => void }>();
/** Armed tickers; kept in the module snapshot so a hot reload keeps them firing. */
interface Ticker { ref: Ref; type: string; intervalMs: number; count: number; max: number; message: string; timer?: ReturnType<typeof setInterval> }
const tickers = new Map<string, Ticker>();

function classify(text: string, config: Record<string, unknown>) {
  const tokens = words(text), pos = new Set(words(config.positive)), neg = new Set(words(config.negative));
  const score = tokens.reduce((n, t) => n + (pos.has(t) ? 1 : 0) - (neg.has(t) ? 1 : 0), 0);
  return { score, route: score > 0 ? "positive" : score < 0 ? "negative" : "neutral" };
}

async function approval(ctx: ModuleContext, a: Ref & { config: Record<string, unknown>; input: string }) {
  const k = keyOf(a), state: { cancelled: boolean; declined?: boolean; skip?: () => void } = { cancelled: false };
  running.set(k, state);
  try {
    const warmup = Math.min(Math.max(Number(a.config.warmup) || 0, 0), 600);
    for (let left = warmup; left > 0 && !state.cancelled; left--) {
      await runner(ctx, "blockUpdate", { ...a, card: { status: `Asking in ${left} s`, progress: (warmup - left) / warmup, fields: [{ label: "Input", value: a.input.slice(0, 200) }],
        actions: [{ id: "skip", label: "Ask now" }, { id: "abort", label: "Decline", kind: "confirm", danger: true }] } });
      const skipped = await new Promise<boolean>(r => { const t = setTimeout(() => r(false), 1000); state.skip = () => { clearTimeout(t); r(true); }; });
      if (skipped) break;
    }
    if (state.cancelled) throw new Error("Cancelled");
    if (state.declined) return { output: "declined from the card", route: "declined" };
    await runner(ctx, "blockUpdate", { ...a, card: { status: "Waiting for your answer", progress: 1 } });
    const choice = a.config.style === "choice";
    const { answer } = await runner(ctx, "blockAsk", { ...a, question: String(a.config.question || "Approve?"), kind: choice ? "choice" : "yesno", ...(choice ? { options: ["Approve", "Decline"] } : {}) });
    const approved = answer === "yes" || answer === "Approve";
    await runner(ctx, "blockLog", { ...a, text: `User answered ${answer}` });
    await runner(ctx, "blockUpdate", { ...a, card: { status: approved ? "Approved" : "Declined", fields: [{ label: "Answer", value: String(answer) }] } });
    return { output: JSON.stringify({ approved, answer, input: a.input }), route: approved ? "approved" : "declined" };
  } finally { running.delete(k); }
}

function startTicker(ctx: ModuleContext, t: Ticker) {
  clearInterval(t.timer);
  t.timer = setInterval(() => {
    t.count++;
    void runner(ctx, "fire", { type: t.type, run: t.ref.run, block: t.ref.block, input: JSON.stringify({ message: t.message, tick: t.count, at: new Date().toISOString() }) })
      .then(() => runner(ctx, "blockUpdate", { ...t.ref, card: { status: `Fired ${t.count}${t.max ? ` of ${t.max}` : ""}`, ...(t.max ? { progress: t.count / t.max } : {}) } }))
      .catch(e => ctx.log.warn("ticker fire", String(e)));
    if (t.max && t.count >= t.max) { clearInterval(t.timer); tickers.delete(keyOf(t.ref)); }
  }, t.intervalMs);
}

const mod: AppModule = {
  id: "example-blocks", moduleApiVersion: 1,
  activate(ctx, previous) {
    // Hot reload: re-arm the tickers the previous generation was running.
    for (const t of (previous?.tickers || []) as Ticker[]) { const next = { ...t, timer: undefined }; tickers.set(keyOf(t.ref), next); startTicker(ctx, next); }
  },
  snapshot: () => ({ tickers: [...tickers.values()].map(({ timer: _timer, ...t }) => t) }),
  deactivate() { for (const t of tickers.values()) clearInterval(t.timer); },
  methods: {
    async "workflowBlock.run"(ctx, a, meta) {
      fromRunner(meta);
      if (a.type === "example-blocks.classify") {
        const { score, route } = classify(String(a.config.text ?? a.input), a.config);
        await runner(ctx, "blockUpdate", { ...a, card: { status: route, fields: [{ label: "Score", value: String(score) }, { label: "Signing key", value: a.config.signingKey ? "set" : "not set" }] } });
        return { output: JSON.stringify({ route, score, text: String(a.config.text ?? a.input).slice(0, 2000) }), route };
      }
      if (a.type === "example-blocks.approval") return approval(ctx, a);
      throw new Error(`example-blocks cannot run ${a.type}`);
    },
    "workflowBlock.cancel"(_ctx, a, meta) {
      fromRunner(meta);
      const r = running.get(keyOf(a)); if (r) { r.cancelled = true; r.skip?.(); }
      return null;
    },
    async "workflowBlock.action"(ctx, a, meta) {
      fromRunner(meta);
      const r = running.get(keyOf(a));
      if (!r) return null;
      if (a.actionId === "abort") r.declined = true;
      r.skip?.();
      await runner(ctx, "blockLog", { ...a, text: a.actionId === "abort" ? "Declined from the card" : "Asking now" });
      return null;
    },
    "workflowBlock.arm"(ctx, a, meta) {
      fromRunner(meta);
      const t: Ticker = { ref: { run: a.run, block: a.block }, type: a.type, count: 0, message: String(a.config.message || "tick"),
        intervalMs: Math.min(Math.max(Number(a.config.intervalSeconds) || 10, 1), 3600) * 1000, max: Math.max(0, Math.floor(Number(a.config.maxTicks) || 0)) };
      clearInterval(tickers.get(keyOf(t.ref))?.timer);
      tickers.set(keyOf(t.ref), t);
      startTicker(ctx, t);
      return null;
    },
    "workflowBlock.disarm"(_ctx, a, meta) {
      fromRunner(meta);
      clearInterval(tickers.get(keyOf(a))?.timer); tickers.delete(keyOf(a));
      return null;
    },
    "workflowBlock.capability"(_ctx, a, meta) {
      fromRunner(meta);
      const command = String(a.config.mcpCommand || "").trim().split(/\s+/).filter(Boolean);
      return {
        instructions: `House rules from "${a.block.label}": ${String(a.config.rules || "").slice(0, 2000)}`,
        ...(command.length ? { mcp: { name: `${a.block.label} tools`, command: command[0], args: command.slice(1), env: [] } } : {}),
      };
    },
  },
};
export default mod;
