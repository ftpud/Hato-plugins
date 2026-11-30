/** Agent-runner session fields this module reads. Anything else is ignored. */
export interface RunnerSession {
  id: string;
  name?: string;
  status: "starting" | "ready" | "busy" | "waiting" | "stopped" | "interrupted" | "error";
  createdAt?: string;
  updatedAt?: string;
  error?: string | null;
  workspaceId?: string;
  profile?: { name?: string; provider?: string; label?: string } | null;
  workflow?: unknown;
}

export type ActivityState = "running" | "attention" | "completed" | "failed" | "cancelled";

export interface ActivityItem {
  id: string;
  kind: "agent" | "workflow";
  title: string;
  state: ActivityState;
  detail: string | null;
  source: string | null;
  startedAt: string;
  updatedAt: string;
  /** Coarse reason for "waiting for you"; never the question or permission text. */
  reason?: "question" | "permission";
}

/** workflow-runner.runs summary fields this module reads; `input`/`error` are deliberately absent. */
export interface RunnerRun {
  id: string;
  workflowId?: string;
  workflowName?: string;
  status?: "running" | "waiting" | "succeeded" | "failed" | "cancelled";
  createdAt?: string;
  completedAt?: string;
}

/** workflow-runner.active fields: attention is reduced to its kind, never its question text. */
export interface ActiveWorkflow {
  runId: string;
  name?: string;
  status?: "running" | "waiting";
  attention?: { blockId: string; label?: string; kind: "question" | "permission"; text?: string }[];
}

/** Last exported state per session, so "busy → ready" can be reported as completed. */
export interface Remembered { state: ActivityState; worked: boolean; at: string }

const MAX_FINISHED = 100;
const SAFE = /[^\p{L}\p{N} ._\-·:()/#+&]/gu;

function clean(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(SAFE, "").replace(/\s+/g, " ").trim().slice(0, max);
  return text || null;
}

function runState(status: RunnerRun["status"] | undefined): { state: ActivityState; worked: boolean } {
  switch (status) {
    case "running": return { state: "running", worked: true };
    case "waiting": return { state: "attention", worked: true };
    case "failed": return { state: "failed", worked: true };
    case "cancelled": return { state: "cancelled", worked: true };
    case "succeeded": return { state: "completed", worked: true };
    default: return { state: "completed", worked: false };
  }
}

function stateOf(status: RunnerSession["status"], previous: Remembered | undefined): { state: ActivityState; worked: boolean } {
  switch (status) {
    case "starting": return { state: "running", worked: false };
    case "busy": return { state: "running", worked: true };
    case "waiting": return { state: "attention", worked: true };
    case "error": return { state: "failed", worked: false };
    case "stopped":
    case "interrupted": return { state: "cancelled", worked: false };
    case "ready":
    default:
      return { state: "completed", worked: previous?.worked ?? false };
  }
}

export function order(items: ActivityItem[]): ActivityItem[] {
  const live = items.filter(item => item.state === "running" || item.state === "attention");
  const finished = items
    .filter(item => item.state !== "running" && item.state !== "attention")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, MAX_FINISHED);
  return [...live, ...finished];
}

/** Keep memory bounded after both sources have contributed their ids. */
export function pruneRemembered(remembered: Map<string, Remembered>, seen: Set<string>) {
  for (const id of [...remembered.keys()]) if (!seen.has(id)) remembered.delete(id);
}

/** Map runner sessions to allowlisted activity items. Idle sessions that never ran are omitted. */
export function activityItems(sessions: RunnerSession[], remembered: Map<string, Remembered>, now: string, seen = new Set<string>(), prune = true): ActivityItem[] {
  const items: ActivityItem[] = [];
  for (const session of sessions) {
    if (!session || typeof session.id !== "string") continue;
    const id = session.id.slice(0, 120);
    seen.add(id);
    const previous = remembered.get(id);
    // A provider can fail a turn while leaving its ACP session ready for another prompt.
    const status = session.status === "ready" && session.error ? "error" : session.status;
    const { state, worked } = stateOf(status, previous);
    // Never-used idle sessions are noise on the overview.
    if (status === "ready" && !worked) continue;
    const at = state === previous?.state ? previous.at : (session.updatedAt ?? now);
    remembered.set(id, { state, worked, at });
    items.push({
      id,
      kind: session.workflow ? "workflow" : "agent",
      title: clean(session.name, 120) ?? "Agent",
      state,
      detail: state === "attention" ? "Waiting for you" : state === "failed" ? "Stopped with an error" : null,
      source: clean(session.profile?.label ?? session.profile?.name ?? session.profile?.provider, 40),
      startedAt: session.createdAt ?? at,
      updatedAt: at,
    });
  }
  if (prune) pruneRemembered(remembered, seen);
  return order(items);
}

/** Workflow runs, including plugin-block runs, as metadata next to agent sessions.
 *  Questions, prompts, transcripts, card content, paths and error text never enter these items. */
export function runItems(runs: RunnerRun[], active: ActiveWorkflow[], remembered: Map<string, Remembered>, now: string, seen: Set<string>): ActivityItem[] {
  const attention = new Map<string, "question" | "permission">();
  for (const a of Array.isArray(active) ? active : []) {
    const first = Array.isArray(a?.attention) ? a.attention[0] : undefined;
    if (first?.kind === "question" || first?.kind === "permission") attention.set(String(a.runId).slice(0, 120), first.kind);
  }
  const items: ActivityItem[] = [];
  for (const run of Array.isArray(runs) ? runs : []) {
    if (!run || typeof run.id !== "string") continue;
    const id = run.id.slice(0, 120), key = `wf:${id}`;
    seen.add(key);
    const reason = attention.get(id);
    const status = reason && run.status !== "succeeded" && run.status !== "failed" && run.status !== "cancelled" ? "waiting" : run.status;
    const { state, worked } = runState(status);
    if (state === "completed" && !worked) continue;
    const previous = remembered.get(key);
    const at = state === previous?.state ? previous.at : (run.completedAt ?? now);
    remembered.set(key, { state, worked, at });
    items.push({
      id, kind: "workflow", title: clean(run.workflowName, 120) ?? "Workflow", state,
      detail: state === "attention" ? "Waiting for you" : state === "failed" ? "Stopped with an error" : null,
      source: "Workflow", startedAt: run.createdAt ?? at, updatedAt: at,
      ...(state === "attention" && reason ? { reason } : {}),
    });
  }
  return items;
}
