// cloud-activity: runs inside the workspace daemon. The Cloud connector (`hato cloud connect`)
// polls `snapshot` over the local daemon socket and forwards it to Hato Cloud with the host
// credential, which never enters this module.
//
// Privacy rule: export only allowlisted metadata (ids, names, coarse state, timestamps, provider
// label). Never prompts, transcripts, tool input/output, errors' free text, paths or env — and
// never a workflow question, permission text or plugin card content.
import type { AppModule } from "@hato/sdk/types";
import { activityItems, order, pruneRemembered, runItems, type ActiveWorkflow, type Remembered, type RunnerRun, type RunnerSession } from "./map";

const remembered = new Map<string, Remembered>();
const list = <T>(value: unknown, key: string): T[] => {
  if (Array.isArray(value)) return value as T[];
  const nested = value && (value as any)[key];
  return Array.isArray(nested) ? nested : [];
};

const mod: AppModule = {
  id: "cloud-activity",
  moduleApiVersion: 1,
  async activate() {},
  methods: {
    /** `{ items }` — agent sessions and workflow runs (including waiting states), bounded. */
    async snapshot(ctx) {
      const now = new Date().toISOString();
      const [sessions, runs, active] = await Promise.all([
        ctx.modules.call<RunnerSession[]>("agent-runner", "list", {}, { timeoutMs: 10_000 }).catch(() => []),
        ctx.modules.call<RunnerRun[]>("workflow-runner", "runsAll", { limit: 50 }, { timeoutMs: 10_000 }).catch(() => []),
        ctx.modules.call<ActiveWorkflow[]>("workflow-runner", "active", {}, { timeoutMs: 10_000 }).catch(() => []),
      ]);
      const seen = new Set<string>();
      const items = [
        ...activityItems(list<RunnerSession>(sessions, "sessions"), remembered, now, seen, false),
        ...runItems(list<RunnerRun>(runs, "runs"), list<ActiveWorkflow>(active, "active"), remembered, now, seen),
      ];
      pruneRemembered(remembered, seen);
      return { items: order(items) };
    },
  },
};
export default mod;
