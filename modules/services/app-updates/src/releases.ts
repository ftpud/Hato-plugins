// Pure release logic: label parsing, ordering, channel and platform selection (INC-020).
// Labels follow tools/release/version.py: an optional `v` or word prefix (`beta-`), a numeric
// core and an optional free-form suffix (`-EXPERIMENTAL`, `-beta.1`).

const LABEL = /^(?:v|[A-Za-z][A-Za-z0-9]*-)?(\d+)\.(\d+)\.(\d+)(?:-([A-Za-z0-9][A-Za-z0-9.-]*))?$/;

export interface Version { label: string; core: [number, number, number]; numeric: string; prerelease: boolean }

/** A published release, trimmed to what the check needs (also the cached shape). */
export interface Release { tag: string; url: string; prerelease: boolean; publishedAt: string; assets: string[] }

export type UpdateResult =
  | { status: "available"; version: string; url: string; asset: string; prerelease: boolean; publishedAt: string }
  | { status: "current" }
  | { status: "unsupported"; reason: string }
  | { status: "unknown"; reason: string };

export function parseVersion(label: unknown): Version | null {
  if (typeof label !== "string") return null;
  const m = LABEL.exec(label.trim());
  if (!m) return null;
  const core = [Number(m[1]), Number(m[2]), Number(m[3])] as [number, number, number];
  if (!core.every(Number.isSafeInteger)) return null;
  const numeric = core.join(".");
  // Same rule version.py uses for the GitHub prerelease flag: any prefix or suffix but a bare `v`.
  return { label: label.trim(), core, numeric, prerelease: label.trim().replace(/^v/, "") !== numeric };
}

const compareCore = (a: Version, b: Version) => a.core[0] - b.core[0] || a.core[1] - b.core[1] || a.core[2] - b.core[2];
const time = (iso: string | undefined) => { const t = Date.parse(iso || ""); return Number.isFinite(t) ? t : NaN; };

/**
 * Whether `candidate` is newer than `running`. A final release outranks prereleases of the same
 * core; two different prereleases of one core are ordered by publish date, because suffixes are
 * free-form labels. Without the running build's publish date they are not offered.
 */
export function isNewer(candidate: Version, candidatePublished: string, running: Version, runningPublished: string | null): boolean {
  const core = compareCore(candidate, running);
  if (core !== 0) return core > 0;
  if (candidate.label === running.label || !running.prerelease) return false;
  if (!candidate.prerelease) return true;
  const a = time(candidatePublished), b = time(runningPublished ?? undefined);
  return Number.isFinite(a) && Number.isFinite(b) && a > b;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The desktop asset name for a release on this machine, or null with a reason. */
export function desktopAsset(platform: string, arch: string): { match(label: string, name: string): boolean } | { reason: string } {
  if (platform === "macos" && arch === "aarch64") return { match: (label, name) => name === `Hato-${label}-macos-arm64.dmg` };
  if (platform === "windows" && arch === "x86_64") return { match: (label, name) => new RegExp(`^Hato-${escape(label)}-windows-x86_64(?:-unsigned)?\\.zip$`).test(name) };
  if (platform === "linux") return { reason: "No desktop build is published for Linux" };
  return { reason: `No desktop build is published for ${platform || "this OS"} on ${arch || "this CPU"}` };
}

/** Trim a GitHub `/releases` response; malformed entries are dropped, never thrown. */
export function parseReleases(raw: unknown): Release[] {
  if (!Array.isArray(raw)) return [];
  const out: Release[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object" || r.draft === true) continue;
    if (typeof r.tag_name !== "string" || typeof r.html_url !== "string" || !r.html_url.startsWith("https://")) continue;
    out.push({
      tag: r.tag_name, url: r.html_url, prerelease: r.prerelease === true,
      publishedAt: typeof r.published_at === "string" ? r.published_at : "",
      assets: Array.isArray(r.assets) ? r.assets.map((a: any) => a?.name).filter((n: unknown): n is string => typeof n === "string") : [],
    });
  }
  return out;
}

export interface SelectInput {
  releases: Release[];
  platform: string;
  arch: string;
  /** `appReleaseLabel`, else `appVersion`. */
  running: string | null | undefined;
  includePrereleases: boolean;
}

export function selectUpdate(input: SelectInput): UpdateResult {
  const asset = desktopAsset(input.platform, input.arch);
  if ("reason" in asset) return { status: "unsupported", reason: asset.reason };
  const running = parseVersion(input.running);
  if (!running) return { status: "unknown", reason: "This build does not report its version" };
  const prereleases = input.includePrereleases || running.prerelease;
  const runningPublished = input.releases.find(r => r.tag === running.label)?.publishedAt ?? null;
  let best: { r: Release; v: Version; asset: string } | null = null;
  for (const r of input.releases) {
    if (r.prerelease && !prereleases) continue;
    const v = parseVersion(r.tag);
    if (!v) continue;
    const name = r.assets.find(n => asset.match(r.tag, n));
    if (!name || !isNewer(v, r.publishedAt, running, runningPublished)) continue;
    if (!best || isNewer(v, r.publishedAt, best.v, best.r.publishedAt)) best = { r, v, asset: name };
  }
  if (!best) return { status: "current" };
  return { status: "available", version: best.r.tag, url: best.r.url, asset: best.asset, prerelease: best.r.prerelease, publishedAt: best.r.publishedAt };
}
