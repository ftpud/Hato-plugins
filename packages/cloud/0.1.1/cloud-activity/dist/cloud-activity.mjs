// modules/services/cloud-activity/src/map.ts
var MAX_FINISHED = 100;
var SAFE = /[^\p{L}\p{N} ._\-·:()/#+&]/gu;
function clean(value, max) {
  if (typeof value !== "string") return null;
  const text = value.replace(SAFE, "").replace(/\s+/g, " ").trim().slice(0, max);
  return text || null;
}
function runState(status) {
  switch (status) {
    case "running":
      return { state: "running", worked: true };
    case "waiting":
      return { state: "attention", worked: true };
    case "failed":
      return { state: "failed", worked: true };
    case "cancelled":
      return { state: "cancelled", worked: true };
    case "succeeded":
      return { state: "completed", worked: true };
    default:
      return { state: "completed", worked: false };
  }
}
function stateOf(status, previous) {
  switch (status) {
    case "starting":
      return { state: "running", worked: false };
    case "busy":
      return { state: "running", worked: true };
    case "waiting":
      return { state: "attention", worked: true };
    case "error":
      return { state: "failed", worked: false };
    case "stopped":
    case "interrupted":
      return { state: "cancelled", worked: false };
    case "ready":
    default:
      return { state: "completed", worked: previous?.worked ?? false };
  }
}
function order(items) {
  const live = items.filter((item) => item.state === "running" || item.state === "attention");
  const finished = items.filter((item) => item.state !== "running" && item.state !== "attention").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, MAX_FINISHED);
  return [...live, ...finished];
}
function pruneRemembered(remembered2, seen) {
  for (const id of [...remembered2.keys()]) if (!seen.has(id)) remembered2.delete(id);
}
function activityItems(sessions, remembered2, now, seen = /* @__PURE__ */ new Set(), prune = true) {
  const items = [];
  for (const session of sessions) {
    if (!session || typeof session.id !== "string") continue;
    const id = session.id.slice(0, 120);
    seen.add(id);
    const previous = remembered2.get(id);
    const status = session.status === "ready" && session.error ? "error" : session.status;
    const { state, worked } = stateOf(status, previous);
    if (status === "ready" && !worked) continue;
    const at = state === previous?.state ? previous.at : session.updatedAt ?? now;
    remembered2.set(id, { state, worked, at });
    items.push({
      id,
      kind: session.workflow ? "workflow" : "agent",
      title: clean(session.name, 120) ?? "Agent",
      state,
      detail: state === "attention" ? "Waiting for you" : state === "failed" ? "Stopped with an error" : null,
      source: clean(session.profile?.label ?? session.profile?.name ?? session.profile?.provider, 40),
      startedAt: session.createdAt ?? at,
      updatedAt: at
    });
  }
  if (prune) pruneRemembered(remembered2, seen);
  return order(items);
}
function runItems(runs, active, remembered2, now, seen) {
  const attention = /* @__PURE__ */ new Map();
  for (const a of Array.isArray(active) ? active : []) {
    const first = Array.isArray(a?.attention) ? a.attention[0] : void 0;
    if (first?.kind === "question" || first?.kind === "permission") attention.set(String(a.runId).slice(0, 120), first.kind);
  }
  const items = [];
  for (const run of Array.isArray(runs) ? runs : []) {
    if (!run || typeof run.id !== "string") continue;
    const id = run.id.slice(0, 120), key = `wf:${id}`;
    seen.add(key);
    const reason = attention.get(id);
    const status = reason && run.status !== "succeeded" && run.status !== "failed" && run.status !== "cancelled" ? "waiting" : run.status;
    const { state, worked } = runState(status);
    if (state === "completed" && !worked) continue;
    const previous = remembered2.get(key);
    const at = state === previous?.state ? previous.at : run.completedAt ?? now;
    remembered2.set(key, { state, worked, at });
    items.push({
      id,
      kind: "workflow",
      title: clean(run.workflowName, 120) ?? "Workflow",
      state,
      detail: state === "attention" ? "Waiting for you" : state === "failed" ? "Stopped with an error" : null,
      source: "Workflow",
      startedAt: run.createdAt ?? at,
      updatedAt: at,
      ...state === "attention" && reason ? { reason } : {}
    });
  }
  return items;
}

// modules/services/cloud-activity/src/index.ts
var remembered = /* @__PURE__ */ new Map();
var list = (value, key) => {
  if (Array.isArray(value)) return value;
  const nested = value && value[key];
  return Array.isArray(nested) ? nested : [];
};
var mod = {
  id: "cloud-activity",
  moduleApiVersion: 1,
  async activate() {
  },
  methods: {
    /** `{ items }` — agent sessions and workflow runs (including waiting states), bounded. */
    async snapshot(ctx) {
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const [sessions, runs, active] = await Promise.all([
        ctx.modules.call("agent-runner", "list", {}, { timeoutMs: 1e4 }).catch(() => []),
        ctx.modules.call("workflow-runner", "runsAll", { limit: 50 }, { timeoutMs: 1e4 }).catch(() => []),
        ctx.modules.call("workflow-runner", "active", {}, { timeoutMs: 1e4 }).catch(() => [])
      ]);
      const seen = /* @__PURE__ */ new Set();
      const items = [
        ...activityItems(list(sessions, "sessions"), remembered, now, seen, false),
        ...runItems(list(runs, "runs"), list(active, "active"), remembered, now, seen)
      ];
      pruneRemembered(remembered, seen);
      return { items: order(items) };
    }
  }
};
var index_default = mod;
export {
  index_default as default
};
