// ../sdk/settings-order.ts
var SPACER_PREFIX = "@spacer:";
function parseOrder(value, allowed, allowSpacers = false) {
  if (typeof value !== "string") throw new Error("Invalid item order");
  const items = JSON.parse(value);
  if (!Array.isArray(items) || items.length > allowed.length + 24) throw new Error("Invalid item order");
  const seen = /* @__PURE__ */ new Set();
  let gaps = 0;
  for (const item of items) {
    if (typeof item !== "string" || seen.has(item)) throw new Error("Duplicate or invalid item");
    seen.add(item);
    if (!allowed.includes(item) && !(allowSpacers && item.startsWith(SPACER_PREFIX) && /^@spacer:[a-zA-Z0-9_-]{1,80}$/.test(item) && ++gaps <= 24)) throw new Error("Unknown item");
  }
  if (!allowed.every((id) => seen.has(id))) throw new Error("Order must retain all current items");
  return items;
}

// ../sdk/ui-controls.ts
var HEX = /^#[0-9a-fA-F]{6}$/;
function validControlValue(field, value) {
  if (typeof value !== "string") return false;
  if (value === "") return !!field.allowDefault;
  if (field.type === "color") return HEX.test(value);
  const n = Number(value);
  return Number.isFinite(n) && n >= field.min && n <= field.max;
}

// ../sdk/settings.ts
function exportSettings(ctx, getSections, onChange, options = {}) {
  const publish2 = (error = null) => {
    const value = { sections: getSections(), error, ...options.reset ? { resetLabel: options.reset.label } : {} };
    ctx.state.set(`${ctx.moduleId}.settings`, value);
  };
  let queue = Promise.resolve();
  ctx.events.on("settings.change", (edit) => {
    if (edit?.module !== ctx.moduleId) return;
    queue = queue.then(async () => {
      try {
        const section = getSections().find((s) => s.key === edit.section);
        const field = section?.fields.find((f) => f.key === edit.key);
        if (!field || field.type === "action") throw new Error("Setting is no longer available");
        if (field.type === "order") parseOrder(edit.value, field.items.map((i) => i.id), field.allowSpacers);
        else if (field.type === "color" || field.type === "range") {
          if (!validControlValue(field, edit.value)) throw new Error(field.type === "color" ? "Enter a color as #RRGGBB" : `Choose a value from ${field.min} to ${field.max}`);
        } else if (field.type === "toggle" ? typeof edit.value !== "boolean" : typeof edit.value !== "string" || field.type === "select" && !field.options.some((o) => o.value === edit.value)) {
          throw new Error("Invalid setting value");
        }
        await onChange(section.key, field.key, edit.value);
        publish2();
      } catch (e) {
        publish2(e instanceof Error ? e.message : String(e));
      }
      if (options.invalidate !== false) ctx.ui.invalidate();
    });
  });
  if (options.action) ctx.events.on("settings.action", (event) => {
    if (event?.module !== ctx.moduleId) return;
    const run = async () => {
      try {
        const section = getSections().find((s) => s.key === event.section);
        const field = section?.fields.find((f) => f.key === event.key);
        if (!field || field.type !== "action" || field.disabled) throw new Error("Action is not available");
        await options.action(section.key, field.key);
        publish2();
      } catch (error) {
        publish2(error instanceof Error ? error.message : String(error));
      }
      if (options.invalidate !== false) ctx.ui.invalidate();
    };
    void run();
  });
  if (options.reset) ctx.events.on("settings.reset", (event) => {
    if (event?.module !== ctx.moduleId || !options.reset) return;
    queue = queue.then(async () => {
      try {
        await options.reset.run();
        publish2();
      } catch (e) {
        publish2(e instanceof Error ? e.message : String(e));
      }
      if (options.invalidate !== false) ctx.ui.invalidate();
    });
  });
  publish2();
  return publish2;
}

// modules/services/app-updates/src/releases.ts
var LABEL = /^(?:v|[A-Za-z][A-Za-z0-9]*-)?(\d+)\.(\d+)\.(\d+)(?:-([A-Za-z0-9][A-Za-z0-9.-]*))?$/;
function parseVersion(label) {
  if (typeof label !== "string") return null;
  const m = LABEL.exec(label.trim());
  if (!m) return null;
  const core = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (!core.every(Number.isSafeInteger)) return null;
  const numeric = core.join(".");
  return { label: label.trim(), core, numeric, prerelease: label.trim().replace(/^v/, "") !== numeric };
}
var compareCore = (a, b) => a.core[0] - b.core[0] || a.core[1] - b.core[1] || a.core[2] - b.core[2];
var time = (iso) => {
  const t = Date.parse(iso || "");
  return Number.isFinite(t) ? t : NaN;
};
function isNewer(candidate, candidatePublished, running, runningPublished) {
  const core = compareCore(candidate, running);
  if (core !== 0) return core > 0;
  if (candidate.label === running.label || !running.prerelease) return false;
  if (!candidate.prerelease) return true;
  const a = time(candidatePublished), b = time(runningPublished ?? void 0);
  return Number.isFinite(a) && Number.isFinite(b) && a > b;
}
var escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function desktopAsset(platform, arch) {
  if (platform === "macos" && arch === "aarch64") return { match: (label, name) => name === `Hato-${label}-macos-arm64.dmg` };
  if (platform === "windows" && arch === "x86_64") return { match: (label, name) => new RegExp(`^Hato-${escape(label)}-windows-x86_64(?:-unsigned)?\\.zip$`).test(name) };
  if (platform === "linux") return { reason: "No desktop build is published for Linux" };
  return { reason: `No desktop build is published for ${platform || "this OS"} on ${arch || "this CPU"}` };
}
function parseReleases(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const r of raw) {
    if (!r || typeof r !== "object" || r.draft === true) continue;
    if (typeof r.tag_name !== "string" || typeof r.html_url !== "string" || !r.html_url.startsWith("https://")) continue;
    out.push({
      tag: r.tag_name,
      url: r.html_url,
      prerelease: r.prerelease === true,
      publishedAt: typeof r.published_at === "string" ? r.published_at : "",
      assets: Array.isArray(r.assets) ? r.assets.map((a) => a?.name).filter((n) => typeof n === "string") : []
    });
  }
  return out;
}
function selectUpdate(input) {
  const asset = desktopAsset(input.platform, input.arch);
  if ("reason" in asset) return { status: "unsupported", reason: asset.reason };
  const running = parseVersion(input.running);
  if (!running) return { status: "unknown", reason: "This build does not report its version" };
  const prereleases = input.includePrereleases || running.prerelease;
  const runningPublished = input.releases.find((r) => r.tag === running.label)?.publishedAt ?? null;
  let best = null;
  for (const r of input.releases) {
    if (r.prerelease && !prereleases) continue;
    const v = parseVersion(r.tag);
    if (!v) continue;
    const name = r.assets.find((n) => asset.match(r.tag, n));
    if (!name || !isNewer(v, r.publishedAt, running, runningPublished)) continue;
    if (!best || isNewer(v, r.publishedAt, best.v, best.r.publishedAt)) best = { r, v, asset: name };
  }
  if (!best) return { status: "current" };
  return { status: "available", version: best.r.tag, url: best.r.url, asset: best.asset, prerelease: best.r.prerelease, publishedAt: best.r.publishedAt };
}

// modules/services/app-updates/src/index.ts
var FEED = "https://api.github.com/repos/ftpud/Hato/releases?per_page=30";
var KEY = "app-updates.v1";
var HOUR = 36e5;
var INTERVALS = { "6h": 6 * HOUR, "24h": 24 * HOUR, "168h": 168 * HOUR };
var INTERVAL_LABELS = { "6h": "Every 6 hours", "24h": "Daily", "168h": "Weekly" };
var defaults = () => ({ auto: true, interval: "24h", prereleases: false, checkedAt: null, etag: null, releases: [], result: null, error: null });
var stored = defaults();
var checking = false;
var timer = null;
var inflight = null;
var publishSettings = null;
var errMsg = (e) => e instanceof Error ? e.message : String(e);
function runningLabel(ctx) {
  const env = ctx.host.env.info();
  return env.appReleaseLabel || env.appVersion || null;
}
function evaluate(ctx) {
  const env = ctx.host.env.info();
  return selectUpdate({ releases: stored.releases, platform: env.platform, arch: env.arch, running: runningLabel(ctx), includePrereleases: stored.prereleases });
}
function publish(ctx) {
  const r = stored.result;
  const status = {
    available: r?.status === "available",
    running: runningLabel(ctx),
    checkedAt: stored.checkedAt,
    checking,
    error: stored.error,
    ...r?.status === "available" ? { version: r.version, url: r.url, prerelease: r.prerelease } : {},
    ...r && (r.status === "unsupported" || r.status === "unknown") ? { reason: r.reason } : {}
  };
  ctx.state.set("app-updates.status", status);
}
async function save(ctx) {
  try {
    await ctx.modules.call("persistence", "settings.set", { key: KEY, value: stored });
  } catch (e) {
    ctx.log.warn("save app update state", errMsg(e));
  }
}
async function load(ctx) {
  stored = defaults();
  checking = false;
  inflight = null;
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
        error: typeof v.error === "string" ? v.error : null
      };
    }
  } catch (e) {
    ctx.log.warn("load app update state", errMsg(e));
  }
}
var parseCached = (raw) => Array.isArray(raw) ? raw.filter((r) => r && typeof r.tag === "string" && typeof r.url === "string" && r.url.startsWith("https://") && Array.isArray(r.assets)).map((r) => ({
  tag: r.tag,
  url: r.url,
  prerelease: r.prerelease === true,
  publishedAt: typeof r.publishedAt === "string" ? r.publishedAt : "",
  assets: r.assets.filter((n) => typeof n === "string")
})) : [];
function check(ctx) {
  if (inflight) return inflight;
  inflight = (async () => {
    checking = true;
    publish(ctx);
    try {
      const headers = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "Hato-update-check" };
      if (stored.etag && stored.releases.length) headers["if-none-match"] = stored.etag;
      const res = await ctx.host.net.fetch({ url: FEED, headers, timeoutMs: 15e3, maxBytes: 4 * 1024 * 1024 });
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
      checking = false;
      inflight = null;
      publish(ctx);
      publishSettings?.();
      await save(ctx);
    }
  })();
  return inflight;
}
function schedule(ctx) {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  if (!stored.auto) return;
  const due = (stored.checkedAt ?? 0) + INTERVALS[stored.interval];
  const wait = Math.min(Math.max(due - Date.now(), 0), HOUR);
  timer = setTimeout(() => {
    timer = null;
    if (Date.now() >= (stored.checkedAt ?? 0) + INTERVALS[stored.interval]) void check(ctx).finally(() => schedule(ctx));
    else schedule(ctx);
  }, Math.max(wait, 5e3));
}
function lastCheckText() {
  if (checking) return "Checking…";
  const when = stored.checkedAt ? new Date(stored.checkedAt).toLocaleString() : "never";
  const r = stored.result;
  const outcome = stored.error ? `last attempt failed: ${stored.error}` : r?.status === "available" ? `${r.version} is available` : r?.status === "current" ? "up to date" : r ? r.reason : "";
  return `Last checked ${when}${outcome ? ` · ${outcome}` : ""}`;
}
var mod = {
  id: "app-updates",
  moduleApiVersion: 1,
  async activate(ctx) {
    await load(ctx);
    stored.result = stored.releases.length || stored.checkedAt ? evaluate(ctx) : null;
    publish(ctx);
    const settings = () => [{
      key: "updates",
      title: "App updates",
      group: "Workspace",
      description: `This build: ${runningLabel(ctx) || "unknown"}. Hato checks published GitHub releases for a newer build for this computer. Updates are not downloaded; the button opens the release page.`,
      fields: [
        { key: "auto", label: "Check automatically", type: "toggle", value: stored.auto },
        {
          key: "interval",
          label: "How often",
          type: "select",
          value: stored.interval,
          options: Object.keys(INTERVALS).map((value) => ({ value, label: INTERVAL_LABELS[value] }))
        },
        {
          key: "prereleases",
          label: "Include prereleases",
          type: "toggle",
          value: stored.prereleases,
          description: "Prerelease builds always see prereleases."
        },
        { key: "check", label: "Check now", type: "action", buttonLabel: checking ? "Checking…" : "Check now", disabled: checking, description: lastCheckText() }
      ]
    }];
    const exported = exportSettings(ctx, settings, async (_section, key, value) => {
      if (key === "auto") stored.auto = value === true;
      else if (key === "interval" && typeof value === "string" && INTERVALS[value]) stored.interval = value;
      else if (key === "prereleases") {
        stored.prereleases = value === true;
        stored.result = stored.checkedAt ? evaluate(ctx) : null;
        publish(ctx);
      }
      await save(ctx);
      schedule(ctx);
    }, { action: async (_section, key) => {
      if (key === "check") {
        const p = check(ctx);
        publishSettings?.();
        await p;
      }
    } });
    publishSettings = () => exported();
    schedule(ctx);
  },
  deactivate() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    publishSettings = null;
  },
  methods: {
    status: (ctx) => ctx.state.get("app-updates.status"),
    /** Manual re-check, ignoring the interval and the auto-check setting. */
    check: async (ctx) => {
      await check(ctx);
      return ctx.state.get("app-updates.status");
    },
    /** Open the matching release page in the system browser (rail "Update available"). */
    openRelease: async (ctx) => {
      const r = stored.result;
      if (r?.status !== "available") return false;
      await ctx.host.ui.openUrl(r.url);
      return true;
    }
  }
};
var index_default = mod;
export {
  index_default as default
};
