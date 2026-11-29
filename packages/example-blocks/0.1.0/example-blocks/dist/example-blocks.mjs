// modules/services/example-blocks/src/index.ts
var RUNNER = "workflow-runner";
var keyOf = (a) => `${a.run.id}:${a.block.id}`;
var fromRunner = (meta) => {
  if (meta?.caller !== RUNNER) throw new Error("Only the workflow runtime calls workflow blocks");
};
var runner = (ctx, method, args) => ctx.modules.call(RUNNER, method, args, { timeoutMs: 30 * 60 * 1e3 });
var words = (v) => String(v ?? "").toLowerCase().split(/[,\s]+/).filter(Boolean);
var running = /* @__PURE__ */ new Map();
var tickers = /* @__PURE__ */ new Map();
function classify(text, config) {
  const tokens = words(text), pos = new Set(words(config.positive)), neg = new Set(words(config.negative));
  const score = tokens.reduce((n, t) => n + (pos.has(t) ? 1 : 0) - (neg.has(t) ? 1 : 0), 0);
  return { score, route: score > 0 ? "positive" : score < 0 ? "negative" : "neutral" };
}
async function approval(ctx, a) {
  const k = keyOf(a), state = { cancelled: false };
  running.set(k, state);
  try {
    const warmup = Math.min(Math.max(Number(a.config.warmup) || 0, 0), 600);
    for (let left = warmup; left > 0 && !state.cancelled; left--) {
      await runner(ctx, "blockUpdate", { ...a, card: {
        status: `Asking in ${left} s`,
        progress: (warmup - left) / warmup,
        fields: [{ label: "Input", value: a.input.slice(0, 200) }],
        actions: [{ id: "skip", label: "Ask now" }, { id: "abort", label: "Decline", kind: "confirm", danger: true }]
      } });
      const skipped = await new Promise((r) => {
        const t = setTimeout(() => r(false), 1e3);
        state.skip = () => {
          clearTimeout(t);
          r(true);
        };
      });
      if (skipped) break;
    }
    if (state.cancelled) throw new Error("Cancelled");
    if (state.declined) return { output: "declined from the card", route: "declined" };
    await runner(ctx, "blockUpdate", { ...a, card: { status: "Waiting for your answer", progress: 1 } });
    const choice = a.config.style === "choice";
    const { answer } = await runner(ctx, "blockAsk", { ...a, question: String(a.config.question || "Approve?"), kind: choice ? "choice" : "yesno", ...choice ? { options: ["Approve", "Decline"] } : {} });
    const approved = answer === "yes" || answer === "Approve";
    await runner(ctx, "blockLog", { ...a, text: `User answered ${answer}` });
    await runner(ctx, "blockUpdate", { ...a, card: { status: approved ? "Approved" : "Declined", fields: [{ label: "Answer", value: String(answer) }] } });
    return { output: JSON.stringify({ approved, answer, input: a.input }), route: approved ? "approved" : "declined" };
  } finally {
    running.delete(k);
  }
}
function startTicker(ctx, t) {
  clearInterval(t.timer);
  t.timer = setInterval(() => {
    t.count++;
    void runner(ctx, "fire", { type: t.type, run: t.ref.run, block: t.ref.block, input: JSON.stringify({ message: t.message, tick: t.count, at: (/* @__PURE__ */ new Date()).toISOString() }) }).then(() => runner(ctx, "blockUpdate", { ...t.ref, card: { status: `Fired ${t.count}${t.max ? ` of ${t.max}` : ""}`, ...t.max ? { progress: t.count / t.max } : {} } })).catch((e) => ctx.log.warn("ticker fire", String(e)));
    if (t.max && t.count >= t.max) {
      clearInterval(t.timer);
      tickers.delete(keyOf(t.ref));
    }
  }, t.intervalMs);
}
var mod = {
  id: "example-blocks",
  moduleApiVersion: 1,
  activate(ctx, previous) {
    for (const t of previous?.tickers || []) {
      const next = { ...t, timer: void 0 };
      tickers.set(keyOf(t.ref), next);
      startTicker(ctx, next);
    }
  },
  snapshot: () => ({ tickers: [...tickers.values()].map(({ timer: _timer, ...t }) => t) }),
  deactivate() {
    for (const t of tickers.values()) clearInterval(t.timer);
  },
  methods: {
    async "workflowBlock.run"(ctx, a, meta) {
      fromRunner(meta);
      if (a.type === "example-blocks.classify") {
        const { score, route } = classify(String(a.config.text ?? a.input), a.config);
        await runner(ctx, "blockUpdate", { ...a, card: { status: route, fields: [{ label: "Score", value: String(score) }, { label: "Signing key", value: a.config.signingKey ? "set" : "not set" }] } });
        return { output: JSON.stringify({ route, score, text: String(a.config.text ?? a.input).slice(0, 2e3) }), route };
      }
      if (a.type === "example-blocks.approval") return approval(ctx, a);
      throw new Error(`example-blocks cannot run ${a.type}`);
    },
    "workflowBlock.cancel"(_ctx, a, meta) {
      fromRunner(meta);
      const r = running.get(keyOf(a));
      if (r) {
        r.cancelled = true;
        r.skip?.();
      }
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
      const t = {
        ref: { run: a.run, block: a.block },
        type: a.type,
        count: 0,
        message: String(a.config.message || "tick"),
        intervalMs: Math.min(Math.max(Number(a.config.intervalSeconds) || 10, 1), 3600) * 1e3,
        max: Math.max(0, Math.floor(Number(a.config.maxTicks) || 0))
      };
      clearInterval(tickers.get(keyOf(t.ref))?.timer);
      tickers.set(keyOf(t.ref), t);
      startTicker(ctx, t);
      return null;
    },
    "workflowBlock.disarm"(_ctx, a, meta) {
      fromRunner(meta);
      clearInterval(tickers.get(keyOf(a))?.timer);
      tickers.delete(keyOf(a));
      return null;
    },
    "workflowBlock.capability"(_ctx, a, meta) {
      fromRunner(meta);
      const command = String(a.config.mcpCommand || "").trim().split(/\s+/).filter(Boolean);
      return {
        instructions: `House rules from "${a.block.label}": ${String(a.config.rules || "").slice(0, 2e3)}`,
        ...command.length ? { mcp: { name: `${a.block.label} tools`, command: command[0], args: command.slice(1), env: [] } } : {}
      };
    }
  }
};
var index_default = mod;
export {
  index_default as default
};
