import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const sdk = fileURLToPath(new URL("../../sdk", import.meta.url));
const load = async (path) => import("data:text/javascript;base64," + Buffer.from((await build({
  entryPoints: [fileURLToPath(new URL(path, import.meta.url))], bundle: true, format: "esm", write: false,
  alias: { "@hato/sdk": sdk }, logLevel: "silent",
})).outputFiles[0].text).toString("base64"));
const R = await load("../modules/services/app-updates/src/releases.ts");

const gh = (tag, assets, o = {}) => ({ tag_name: tag, html_url: `https://github.com/ftpud/Hato/releases/tag/${tag}`, prerelease: o.prerelease ?? false,
  draft: o.draft ?? false, published_at: o.published ?? "2026-11-01T00:00:00Z", assets: assets.map(name => ({ name })) });
const full = (label, o) => gh(label, [`Hato-${label}-macos-arm64.dmg`, `Hato-${label}-windows-x86_64.zip`, `hatod-${label}-linux-x86_64.tar.gz`, "SHA256SUMS"], o);
// The real feed shape on 2026-11-30, newest first.
const feed = () => R.parseReleases([
  gh("0.8.0-EXPERIMENTAL", ["Hato-0.8.0-EXPERIMENTAL-windows-x86_64.zip"], { prerelease: true, published: "2026-11-28T20:42:20Z" }),
  gh("0.7.0", ["Hato-0.7.0-macos-arm64.dmg", "Hato-0.7.0-windows-x86_64-unsigned.zip", "hatod-0.7.0-linux-aarch64.tar.gz", "hatod-0.7.0-linux-x86_64.tar.gz", "SHA256SUMS"], { published: "2026-11-26T19:13:31Z" }),
  full("0.6.0", { published: "2026-11-24T23:40:56Z" }),
]);
const select = (o) => R.selectUpdate({ releases: feed(), platform: "macos", arch: "aarch64", includePrereleases: false, ...o });

test("parses every label shape the release workflow produces", () => {
  for (const [label, numeric, pre] of [["0.8.0", "0.8.0", false], ["v1.2.3", "1.2.3", false], ["beta-0.0.1", "0.0.1", true], ["Beta-0.0.1", "0.0.1", true],
    ["0.8.0-EXPERIMENTAL", "0.8.0", true], ["0.2.0-beta.1", "0.2.0", true]]) {
    const v = R.parseVersion(label);
    assert.equal(v?.numeric, numeric, label);
    assert.equal(v?.prerelease, pre, label);
  }
  for (const bad of ["", "1.2", "x1.2.3", "1.2.3-", "-beta.1", "1.2.3 4", null, 7, {}]) assert.equal(R.parseVersion(bad), null, String(bad));
});

test("orders cores numerically and finals above their prereleases", () => {
  const v = R.parseVersion;
  assert.equal(R.isNewer(v("0.10.0"), "", v("0.9.0"), null), true);
  assert.equal(R.isNewer(v("0.9.0"), "", v("0.10.0"), null), false);
  assert.equal(R.isNewer(v("0.8.0"), "", v("0.8.0"), null), false);
  assert.equal(R.isNewer(v("v0.8.0"), "", v("0.8.0"), null), false);
  assert.equal(R.isNewer(v("0.8.0"), "", v("0.8.0-EXPERIMENTAL"), null), true);
  assert.equal(R.isNewer(v("0.8.0-beta.1"), "", v("0.8.0"), null), false);
});

test("orders same-core prereleases by publish date, not suffix text", () => {
  const v = R.parseVersion;
  assert.equal(R.isNewer(v("0.8.0-beta.1"), "2026-12-02T00:00:00Z", v("0.8.0-EXPERIMENTAL"), "2026-11-28T00:00:00Z"), true);
  assert.equal(R.isNewer(v("0.8.0-EXPERIMENTAL"), "2026-11-28T00:00:00Z", v("0.8.0-beta.1"), "2026-12-02T00:00:00Z"), false);
  assert.equal(R.isNewer(v("0.8.0-beta.1"), "2026-12-02T00:00:00Z", v("0.8.0-EXPERIMENTAL"), null), false, "running date unknown");
});

test("macOS ARM64: offers the newest stable release with a DMG", () => {
  const r = select({ running: "0.6.0" });
  assert.equal(r.status, "available");
  assert.equal(r.version, "0.7.0");
  assert.equal(r.asset, "Hato-0.7.0-macos-arm64.dmg");
  assert.equal(r.url, "https://github.com/ftpud/Hato/releases/tag/0.7.0");
  assert.deepEqual(select({ running: "0.7.0" }), { status: "current" });
  assert.deepEqual(select({ running: "0.9.0" }), { status: "current" }, "feed older than running build");
});

test("prereleases are hidden unless opted in or running one, and need a platform asset", () => {
  const releases = [...feed(), ...R.parseReleases([full("0.8.0-beta.1", { prerelease: true, published: "2026-11-29T00:00:00Z" })])];
  assert.equal(R.selectUpdate({ releases, platform: "macos", arch: "aarch64", running: "0.7.0", includePrereleases: false }).status, "current");
  assert.equal(R.selectUpdate({ releases, platform: "macos", arch: "aarch64", running: "0.7.0", includePrereleases: true }).version, "0.8.0-beta.1");
  // 0.8.0-EXPERIMENTAL has only a Windows ZIP, so it is never a macOS candidate.
  assert.equal(R.selectUpdate({ releases: feed(), platform: "macos", arch: "aarch64", running: "0.7.0", includePrereleases: true }).status, "current");
  // Running a prerelease includes prereleases automatically; ordered by date against the running one.
  assert.equal(R.selectUpdate({ releases, platform: "windows", arch: "x86_64", running: "0.8.0-EXPERIMENTAL", includePrereleases: false }).version, "0.8.0-beta.1");
});

test("a prerelease build is offered the final release of its core", () => {
  const releases = [...feed(), ...R.parseReleases([full("0.8.0", { published: "2026-12-05T00:00:00Z" })])];
  const r = R.selectUpdate({ releases, platform: "windows", arch: "x86_64", running: "0.8.0-EXPERIMENTAL", includePrereleases: false });
  assert.equal(r.version, "0.8.0");
  assert.equal(r.asset, "Hato-0.8.0-windows-x86_64.zip");
});

test("Windows x64 accepts the unsigned ZIP; daemon archives never qualify", () => {
  const r = R.selectUpdate({ releases: feed(), platform: "windows", arch: "x86_64", running: "0.6.0", includePrereleases: false });
  assert.equal(r.asset, "Hato-0.7.0-windows-x86_64-unsigned.zip");
  const daemonOnly = R.parseReleases([gh("0.9.0", ["hatod-0.9.0-windows-x86_64.zip", "hatod-0.9.0-linux-x86_64.tar.gz"])]);
  assert.deepEqual(R.selectUpdate({ releases: daemonOnly, platform: "windows", arch: "x86_64", running: "0.7.0", includePrereleases: false }), { status: "current" });
});

test("Linux and unknown platforms get no desktop update", () => {
  for (const [platform, arch] of [["linux", "x86_64"], ["linux", "aarch64"], ["macos", "x86_64"], ["windows", "aarch64"], ["freebsd", "x86_64"], ["", ""]]) {
    const r = R.selectUpdate({ releases: feed(), platform, arch, running: "0.1.0", includePrereleases: true });
    assert.equal(r.status, "unsupported", `${platform}/${arch}`);
    assert.ok(r.reason);
  }
});

test("missing or malformed data is skipped, never thrown", () => {
  assert.deepEqual(R.parseReleases(null), []);
  assert.deepEqual(R.parseReleases({ message: "API rate limit exceeded" }), []);
  const parsed = R.parseReleases([null, 3, { tag_name: 1 }, { tag_name: "1.0.0", html_url: "http://insecure" }, gh("0.9.0", ["Hato-0.9.0-macos-arm64.dmg"], { draft: true }),
    { ...gh("nonsense", ["Hato-nonsense-macos-arm64.dmg"]) }, { tag_name: "0.9.1", html_url: "https://github.com/x", assets: "nope" }]);
  assert.deepEqual(parsed.map(r => r.tag), ["nonsense", "0.9.1"]);
  assert.deepEqual(R.selectUpdate({ releases: parsed, platform: "macos", arch: "aarch64", running: "0.1.0", includePrereleases: false }), { status: "current" });
  assert.equal(select({ running: null }).status, "unknown");
  assert.equal(select({ running: "dev" }).status, "unknown");
});

// ---- service ------------------------------------------------------------------------------------

const service = async () => (await load("../modules/services/app-updates/src/index.ts")).default;
function harness(responses, env = {}) {
  const state = new Map(), settings = new Map(), fetches = [], opened = [];
  const ctx = {
    moduleId: "app-updates",
    host: {
      env: { info: () => ({ platform: "macos", arch: "aarch64", appVersion: "0.6.0", appReleaseLabel: null, ...env }) },
      net: { fetch: async (req) => { fetches.push(req); const r = responses.shift(); if (r instanceof Error) throw r; return r; } },
      ui: { openUrl: async (url) => { opened.push(url); } },
    },
    state: { set: (k, v) => state.set(k, v), get: (k) => state.get(k), watch: () => () => {} },
    modules: { call: async (_m, method, a) => method === "settings.get" ? settings.get(a.key) ?? null : (settings.set(a.key, JSON.parse(JSON.stringify(a.value))), null) },
    events: { on: () => () => {}, emit: () => {} },
    ui: { invalidate: () => {} },
    log: { info: () => {}, warn: () => {} },
  };
  return { ctx, state, settings, fetches, opened };
}
const ok = (body, etag = '"abc"') => ({ status: 200, headers: { etag }, body: JSON.stringify(body) });
const rawFeed = () => [gh("0.7.0", ["Hato-0.7.0-macos-arm64.dmg"], { published: "2026-11-26T19:13:31Z" }), full("0.6.0")];

test("service: check publishes an available update and opens its release page", async () => {
  const mod = await service();
  const h = harness([ok(rawFeed())]);
  await mod.activate(h.ctx);
  assert.equal(h.state.get("app-updates.status").available, false);
  const status = await mod.methods.check(h.ctx);
  assert.equal(status.available, true);
  assert.equal(status.version, "0.7.0");
  assert.equal(h.fetches[0].url, "https://api.github.com/repos/ftpud/Hato/releases?per_page=30");
  assert.ok(h.fetches[0].timeoutMs && h.fetches[0].maxBytes);
  assert.equal(h.fetches[0].headers.authorization, undefined);
  assert.equal(await mod.methods.openRelease(h.ctx), true);
  assert.deepEqual(h.opened, ["https://github.com/ftpud/Hato/releases/tag/0.7.0"]);
  const saved = h.settings.get("app-updates.v1");
  assert.equal(saved.etag, '"abc"');
  assert.ok(saved.checkedAt > 0);
  mod.deactivate(h.ctx);
});

test("service: failures keep the previous result and show no item for a fresh install", async () => {
  const mod = await service();
  const h = harness([new Error("offline")]);
  await mod.activate(h.ctx);
  const status = await mod.methods.check(h.ctx);
  assert.equal(status.available, false);
  assert.equal(status.error, "offline");
  assert.equal(await mod.methods.openRelease(h.ctx), false);
  assert.deepEqual(h.opened, []);
  mod.deactivate(h.ctx);
});

test("service: cached state survives restart, sends the ETag and handles 304", async () => {
  const mod = await service();
  const first = harness([ok(rawFeed())]);
  await mod.activate(first.ctx);
  await mod.methods.check(first.ctx);
  mod.deactivate(first.ctx);
  const checkedAt = first.settings.get("app-updates.v1").checkedAt;

  const second = harness([{ status: 304, headers: {}, body: "" }, { status: 403, headers: {}, body: "{}" }]);
  second.settings.set("app-updates.v1", first.settings.get("app-updates.v1"));
  await mod.activate(second.ctx);
  // The cached result is shown immediately, before any request.
  assert.equal(second.state.get("app-updates.status").version, "0.7.0");
  assert.equal(second.state.get("app-updates.status").checkedAt, checkedAt);
  const after304 = await mod.methods.check(second.ctx);
  assert.equal(second.fetches[0].headers["if-none-match"], '"abc"');
  assert.equal(after304.version, "0.7.0");
  const limited = await mod.methods.check(second.ctx);
  assert.equal(limited.version, "0.7.0", "rate limit keeps the previous result");
  assert.match(limited.error, /rate limit/);
  mod.deactivate(second.ctx);
});

test("service: an app update clears a stale cached item", async () => {
  const mod = await service();
  const first = harness([ok(rawFeed())]);
  await mod.activate(first.ctx);
  await mod.methods.check(first.ctx);
  mod.deactivate(first.ctx);
  const upgraded = harness([], { appVersion: "0.7.0" });
  upgraded.settings.set("app-updates.v1", first.settings.get("app-updates.v1"));
  await mod.activate(upgraded.ctx);
  assert.equal(upgraded.state.get("app-updates.status").available, false);
  assert.equal(upgraded.fetches.length, 0, "a recent check is not repeated on activation");
  mod.deactivate(upgraded.ctx);
});

// ---- rail ---------------------------------------------------------------------------------------

test("rail: a notice renders as a tooltip tile collapsed and a labelled row expanded", async () => {
  const { haloRail, haloIcons } = await load("../../sdk/halo-rail.ts");
  const find = (node, key) => node?.key === key ? node : (node?.children || []).map(c => find(c, key)).find(Boolean);
  const base = { side: "left", focused: null, sections: [], busy: 0, usage: [], header: { title: "Hato" } };
  const notice = { key: "app-update", label: "Update available", detail: "0.9.0", iconSvg: haloIcons.update, action: "open", value: "appUpdate", tooltip: "Hato 0.9.0 is available" };
  const collapsed = find(haloRail({ ...base, expanded: false, notices: [notice] }), "notice:app-update");
  assert.equal(collapsed.action, "open");
  assert.equal(collapsed.value, "appUpdate");
  assert.equal(collapsed.tooltip, "Hato 0.9.0 is available");
  assert.ok(find(collapsed, "dot"));
  const expanded = find(haloRail({ ...base, expanded: true, notices: [notice] }), "notice:app-update");
  assert.equal(find(expanded, "l").text, "Update available");
  assert.equal(find(expanded, "d").text, "0.9.0");
  assert.equal(find(haloRail({ ...base, expanded: true }), "notice:app-update"), undefined);
});
