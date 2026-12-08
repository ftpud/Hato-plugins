// Pure parsers for `git status --porcelain=v1 -z` and `git diff --numstat -z` (unit-testable).
export type ChangeKind = "modified" | "added" | "deleted" | "renamed" | "copied" | "untracked" | "conflicted" | "typechange";
export interface GitChange {
  path: string; origPath: string | null;
  index: string; worktree: string; kind: ChangeKind;
  staged: boolean; unstaged: boolean;
  additions: number | null; deletions: number | null; binary: boolean;
}

const CONFLICT = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

function kindOf(x: string, y: string): ChangeKind {
  const xy = x + y;
  if (xy === "??") return "untracked";
  if (CONFLICT.has(xy)) return "conflicted";
  for (const c of [x, y]) {
    if (c === "R") return "renamed";
    if (c === "C") return "copied";
  }
  if (x === "A") return "added";
  if (x === "D" || y === "D") return "deleted";
  if (x === "T" || y === "T") return "typechange";
  return "modified";
}

function gitChange(x: string, y: string, path: string, origPath: string | null): GitChange {
  return { path, origPath, index: x, worktree: y, kind: kindOf(x, y),
    staged: x !== " " && x !== "?", unstaged: y !== " ",
    additions: null, deletions: null, binary: false };
}
const byPath = (a: GitChange, b: GitChange) => a.path.localeCompare(b.path);

export function parseStatus(out: string): GitChange[] {
  const parts = out.split("\0");
  const changes: GitChange[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const x = entry[0], y = entry[1], path = entry.slice(3);
    if (x === "!") continue;
    let origPath: string | null = null;
    if (x === "R" || x === "C" || y === "R" || y === "C") origPath = parts[++i] || null;
    changes.push(gitChange(x, y, path, origPath));
  }
  return changes.sort(byPath);
}

export interface BranchStatus {
  /** No commit yet. */ initial: boolean;
  branch: string;
  /** The upstream and distance to it; null and 0 when there is none or it is gone. */
  upstream: string | null; ahead: number; behind: number;
  changes: GitChange[];
}
/** `git status --porcelain=v2 --branch -z`: branch, upstream distance and changes in one command. */
export function parseBranchStatus(out: string): BranchStatus {
  const result: BranchStatus = { initial: false, branch: "(detached)", upstream: null, ahead: 0, behind: 0, changes: [] };
  let upstream: string | null = null;
  const parts = out.split("\0");
  // Paths can contain spaces: they are whatever follows a fixed number of fields.
  const fields = { "1": 8, "2": 9, u: 10 } as Record<string, number>;
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i], type = entry[0];
    if (type === "#") {
      const [, key, ...value] = entry.split(" ");
      if (key === "branch.oid") result.initial = value[0] === "(initial)";
      else if (key === "branch.head") result.branch = value.join(" ");
      else if (key === "branch.upstream") upstream = value.join(" ");
      else if (key === "branch.ab") Object.assign(result, { upstream, ahead: Math.abs(Number(value[0])), behind: Math.abs(Number(value[1])) });
    } else if (type === "?") result.changes.push(gitChange("?", "?", entry.slice(2), null));
    else if (fields[type]) {
      const words = entry.split(" "), path = words.slice(fields[type]).join(" ");
      const [x, y] = words[1].replace(/\./g, " ");
      const origPath = type === "2" ? parts[++i] || null : null;
      if (path) result.changes.push(gitChange(x, y, path, origPath));
    }
  }
  result.changes.sort(byPath);
  return result;
}

/** Map of path -> line counts from `git diff --numstat -z` (renames keyed by the new path). */
export function parseNumstat(out: string): Map<string, { additions: number | null; deletions: number | null; binary: boolean }> {
  const result = new Map();
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(parts[i]);
    if (!m) continue;
    let path = m[3];
    if (path === "") { i++; path = parts[++i] || ""; } // rename: "\0old\0new"
    const binary = m[1] === "-";
    result.set(path, { additions: binary ? null : Number(m[1]), deletions: binary ? null : Number(m[2]), binary });
  }
  return result;
}
