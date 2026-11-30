// App update check (INC-020): compares the running build with published GitHub releases and
// publishes `app-updates.status` for the rails. It only opens the release page; downloading and
// installing the desktop app is a separate follow-up.
import type { AppModule, ModuleContext } from "@hato/sdk/types";
import { exportSettings } from "@hato/sdk/settings";
import { parseReleases, selectUpdate, type Release, type UpdateResult } from "./releases";

const FEED = "https://api.github.com/repos/ftpud/Hato/releases?per_page=30";
const KEY = "app-updates.v1";
const HOUR = 3_600_000;
const INTERVALS: Record<string, number> = { "6h": 6 * HOUR, "24h": 24 * HOUR, "168h": 168 * HOUR };
const INTERVAL_LABELS: Record<string, string> = { "6h": "Every 6 hours", "24h": "Daily", "168h": "Weekly" };

interface Stored {
  auto: boolean;
  interval: string;
  prereleases: boolean;
  checkedAt: number | null;
  etag: string | null;
  releases: Release[];
  result: UpdateResult | null;
  /** Why the last attempt failed (diagnostics only; no error UI). */
  error: string | null;
}

/** Published as `app-updates.status`; rails read only `available`, `version`, `url`. */
export interface AppUpdateStatus {
  available: boolean;
  version?: string;
  url?: string;
  prerelease?: boolean;
  running: string | null;
  checkedAt: number | null;
  checking: boolean;
  reason?: string;
  error?: string | null;
}

const defaults = (): Stored => ({ auto: true, interval: "24h", prereleases: false, checkedAt: null, etag: null, releases: [], result: null, error: null });
let stored: Stored = defaults();
let checking = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let inflight: Promise<void> | null = null;
let publishSettings: (() => void) | null = null;

const errMsg = (e: unknown) => e instanceof Error ? e.message : String(e);

function runningLabel(ctx: ModuleContext): string | null {
  const env = ctx.host.env.info();
  return env.appReleaseLabel || env.appVersion || null;
}

function evaluate(ctx: ModuleContext): UpdateResult {
  const env = ctx.host.env.info();
  return selectUpdate({ releases: stored.releases, platform: env.platform, arch: env.arch, running: runningLabel(ctx), includePrereleases: stored.prereleases });
}

function publish(ctx: ModuleContext) {
  const r = stored.result;
  const status: AppUpdateStatus = {
    available: r?.status === "available", running: runningLabel(ctx), checkedAt: stored.checkedAt, checking, error: stored.error,
    ...(r?.status === "available" ? { version: r.version, url: r.url, prerelease: r.prerelease } : {}),
    ...(r && (r.status === "unsupported" || r.status === "unknown") ? { reason: r.reason } : {}),
  };
  ctx.state.set("app-updates.status", status);
}

async function save(ctx: ModuleContext) {
  try { await ctx.modules.call("persistence", "settings.set", { key: KEY, value: stored }); }
  catch (e) { ctx.log.warn("save app update state", errMsg(e)); }
}

async function load(ctx: ModuleContext) {
  stored = defaults(); checking = false; inflight = null;
  try {
    const v = await ctx.modules.call("persistence", "settings.get", { key: KEY });
    if (v && typeof v === "object") {
      const d = defaults();
      stored = {
        auto: typeof v.auto === "boolean" ? v.auto : d.auto,
        interval: typeof v.interval === "string" && INTERVALS[v.interval] ? v.interval : d.interval,
        prereleases: v.prereleases === true,
        checkedAt: Number.isFinite(v.checkedAt) ? v.checkedAt : null,
        etag: typeof v.etag === "string" ? v.etag : null,
        releases: parseCached(v.releases),
        result: null,
        error: typeof v.error === "string" ? v.error : null,
      };
    }
  } catch (e) { ctx.log.warn("load app update state", errMsg(e)); }
}

const parseCached = (raw: unknown): Release[] => Array.isArray(raw) ? raw.filter((r: any) =>
  r && typeof r.tag === "string" && typeof r.url === "string" && r.url.startsWith("https://") && Array.isArray(r.assets)).map((r: any) => ({
  tag: r.tag, url: r.url, prerelease: r.prerelease === true, publishedAt: typeof r.publishedAt === "string" ? r.publishedAt : "",
  assets: r.assets.filter((n: unknown) => typeof n === "string"),
})) : [];

/** Fetch the feed (conditionally), re-evaluate and persist. Failures keep the previous result. */
function check(ctx: ModuleContext): Promise<void> {
  if (inflight) return inflight;
  inflight = (async () => {
    checking = true; publish(ctx);
    try {
      const headers: Record<string, string> = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "Hato-update-check" };
      if (stored.etag && stored.releases.length) headers["if-none-match"] = stored.etag;
      const res = await ctx.host.net.fetch({ url: FEED, headers, timeoutMs: 15_000, maxBytes: 4 * 1024 * 1024 });
      if (res.status === 200) {
        stored.releases = parseReleases(JSON.parse(res.body));
        stored.etag = res.headers["etag"] || null;
      } else if (res.status !== 304) {
        throw new Error(res.status === 403 || res.status === 429 ? `GitHub rate limit (HTTP ${res.status})` : `HTTP ${res.status}`);
      }
      stored.checkedAt = Date.now();
      stored.error = null;
      stored.result = evaluate(ctx);
    } catch (e) {
      stored.error = errMsg(e);
      ctx.log.info("app update check failed", stored.error);
    } finally {
      checking = false; inflight = null;
      publish(ctx); publishSettings?.(); await save(ctx);
    }
  })();
  return inflight;
}

function schedule(ctx: ModuleContext) {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  if (!stored.auto) return;
  const due = (stored.checkedAt ?? 0) + INTERVALS[stored.interval]!;
  // Re-arm at most hourly so long sleeps and clock changes do not stall the check.
  const wait = Math.min(Math.max(due - Date.now(), 0), HOUR);
  timer = setTimeout(() => {
    timer = null;
    if (Date.now() >= (stored.checkedAt ?? 0) + INTERVALS[stored.interval]!) void check(ctx).finally(() => schedule(ctx));
    else schedule(ctx);
  }, Math.max(wait, 5_000));
}

function lastCheckText(): string {
  if (checking) return "Checking…";
  const when = stored.checkedAt ? new Date(stored.checkedAt).toLocaleString() : "never";
  const r = stored.result;
  const outcome = stored.error ? `last attempt failed: ${stored.error}`
    : r?.status === "available" ? `${r.version} is available`
    : r?.status === "current" ? "up to date"
    : r ? r.reason : "";
  return `Last checked ${when}${outcome ? ` · ${outcome}` : ""}`;
}

const mod: AppModule = {
  id: "app-updates", moduleApiVersion: 1,
  async activate(ctx) {
    await load(ctx);
    // Cached releases are re-evaluated against this build, so an app update clears a stale item.
    stored.result = stored.releases.length || stored.checkedAt ? evaluate(ctx) : null;
    publish(ctx);
    const settings = () => [{
      key: "updates", title: "App updates", group: "Workspace",
      description: `This build: ${runningLabel(ctx) || "unknown"}. Hato checks published GitHub releases for a newer build for this computer. Updates are not downloaded; the button opens the release page.`,
      fields: [
        { key: "auto", label: "Check automatically", type: "toggle" as const, value: stored.auto },
        { key: "interval", label: "How often", type: "select" as const, value: stored.interval,
          options: Object.keys(INTERVALS).map(value => ({ value, label: INTERVAL_LABELS[value]! })) },
        { key: "prereleases", label: "Include prereleases", type: "toggle" as const, value: stored.prereleases,
          description: "Prerelease builds always see prereleases." },
        { key: "check", label: "Check now", type: "action" as const, buttonLabel: checking ? "Checking…" : "Check now", disabled: checking, description: lastCheckText() },
      ],
    }];
    const exported = exportSettings(ctx, settings, async (_section, key, value) => {
      if (key === "auto") stored.auto = value === true;
      else if (key === "interval" && typeof value === "string" && INTERVALS[value]) stored.interval = value;
      else if (key === "prereleases") { stored.prereleases = value === true; stored.result = stored.checkedAt ? evaluate(ctx) : null; publish(ctx); }
      await save(ctx);
      schedule(ctx);
    }, { action: async (_section, key) => { if (key === "check") { const p = check(ctx); publishSettings?.(); await p; } } });
    publishSettings = () => exported();
    schedule(ctx);
  },
  deactivate() {
    if (timer !== null) clearTimeout(timer);
    timer = null; publishSettings = null;
  },
  methods: {
    status: (ctx) => ctx.state.get("app-updates.status"),
    /** Manual re-check, ignoring the interval and the auto-check setting. */
    check: async (ctx) => { await check(ctx); return ctx.state.get("app-updates.status"); },
    /** Open the matching release page in the system browser (rail "Update available"). */
    openRelease: async (ctx) => {
      const r = stored.result;
      if (r?.status !== "available") return false;
      await ctx.host.ui.openUrl(r.url);
      return true;
    },
  },
};

export default mod;
