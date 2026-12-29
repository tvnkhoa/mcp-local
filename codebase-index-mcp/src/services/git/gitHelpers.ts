import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { defaultGitExcludesFile } from "../../config/envConfig.js";
import type { GraphStore } from "../../repositories/graphStore.js";

/**
 * MCP-ISSUE-060: bounded, because this is the only unbounded synchronous wait on the read path.
 *
 * `execFileSync` blocks the event loop for as long as the child runs, and every read tool that takes
 * a `repoId` reaches here — `search_symbols` costs one spawn, `find_impact_files` up to five. With no
 * `timeout`, a hung `git` hangs the whole server, and there is no in-process way to interrupt it.
 *
 * `maxBuffer` is a correctness fix, not a tuning knob. Node's default is 1 MB; `git status --porcelain`
 * on a large dirty repo exceeds it and throws ENOBUFS, which the callers below swallow — so
 * `health_check` reported "non-git repo or unable to read working tree status" for a repo that was
 * merely dirty.
 */
/**
 * `timeoutMs` overrides the 5s default for the rare call that legitimately walks history. A whole-log
 * walk on this workspace already takes ~3.4s, which is close enough to the default that adding
 * `execFileSync` overhead tipped `lastCommitTimeByFile` into a silent timeout — it returned an empty
 * map that read as "this repo has no history". Any caller that raises it owes the user a note saying
 * what an empty result means.
 */
export function runGit(repoPath: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): string {
  return execFileSync("git", args, {
    cwd: repoPath,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    windowsHide: true
  }).trim();
}

const GIT_TIMEOUT_MS = 5_000;
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

function splitGitLines(text: string): string[] {
  if (!text) return [];
  return text.split(/\r?\n/).map((x) => x.trim()).filter((x) => x.length > 0);
}

/**
 * `[]` on failure. Correct for callers that cannot distinguish, and wrong for callers that must —
 * see `runGitLinesOrNull`.
 */
export function runGitLines(repoPath: string, args: string[]): string[] {
  try {
    return splitGitLines(runGit(repoPath, args));
  } catch {
    return [];
  }
}

/**
 * MCP-ISSUE-060: `null` when git itself failed, `[]` when it ran and reported nothing.
 *
 * `runGitLines` conflates the two, and `detect_changes` is built on it: a typo'd or unfetched
 * `baseRef` made `git diff base..HEAD` fail, the catch returned `[]`, and the release-gate tool
 * answered `changedFileCount: 0, highRiskCount: 0` with `note: "using git range diff"` — asserting
 * that the diff had succeeded and found nothing.
 *
 * The `[]`-on-failure behaviour is kept where it is genuinely right (a non-git directory, an unborn
 * HEAD on a fresh repo), so this is a second function rather than a change to the first.
 */
export function runGitLinesOrNull(repoPath: string, args: string[]): string[] | null {
  try {
    return splitGitLines(runGit(repoPath, args));
  } catch {
    return null;
  }
}

export function resolveHeadCommitSha(repoPath: string): string | null {
  const fromFiles = readHeadShaFromFiles(repoPath);
  if (fromFiles) return fromFiles;
  try {
    return runGit(repoPath, ["rev-parse", "HEAD"]).trim();
  } catch {
    return null;
  }
}

const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * HEAD's commit read from the git directory's files, with no process spawn (release I1b), or null
 * when that is not certain — the caller then asks `git rev-parse HEAD` as before.
 *
 * Why: every read tool checks staleness, and `execFileSync("git", …)` holds the event loop for the
 * whole spawn. With the R1 refresh's parse workers busy, one `rev-parse` held the server thread for
 * up to 1.9 s (CPU profile of test:freshness-worker). A file read is microseconds.
 *
 * Handles a `.git` directory or a `.git` file (`gitdir:` — worktrees, submodules) found at or above
 * `repoPath`, a detached HEAD, a symbolic HEAD resolved through a loose ref (in the git dir, then its
 * `commondir`) or `packed-refs`. Anything else — a ref that is itself symbolic, reftable storage, an
 * unborn branch — returns null.
 */
export function readHeadShaFromFiles(repoPath: string): string | null {
  const plan = headShaPlan(repoPath);
  let step = plan.next();
  while (!step.done) step = plan.next(headIoSync(step.value));
  return step.value;
}

/**
 * {@link readHeadShaFromFiles} on the libuv threadpool (MCP-ISSUE-134): the same steps, none of them on the server
 * thread. A few small files is microseconds on an idle disk, but every read tool checks staleness, and a sync read
 * waits out the disk queue — on a runner whose disk two full index runs are writing, that wait is the event loop's.
 */
export async function readHeadShaFromFilesAsync(repoPath: string): Promise<string | null> {
  const plan = headShaPlan(repoPath);
  let step = plan.next();
  while (!step.done) step = plan.next(await headIoAsync(step.value));
  return step.value;
}

/** One file-system step of {@link headShaPlan}: `stat` answers "dir" | "file" | null, `read` the text or null on any error. */
type HeadIo = { op: "stat"; path: string } | { op: "read"; path: string };

function headIoSync(io: HeadIo): string | null {
  try {
    if (io.op === "read") return fs.readFileSync(io.path, "utf8");
    const st = fs.statSync(io.path, { throwIfNoEntry: false });
    return st?.isDirectory() ? "dir" : st?.isFile() ? "file" : st ? "other" : null;
  } catch {
    return null;
  }
}

async function headIoAsync(io: HeadIo): Promise<string | null> {
  try {
    if (io.op === "read") return await fs.promises.readFile(io.path, "utf8");
    const st = await fs.promises.stat(io.path);
    return st.isDirectory() ? "dir" : st.isFile() ? "file" : "other";
  } catch {
    return null;
  }
}

/** The steps of {@link readHeadShaFromFiles}, written once for its sync and async drivers; yields I/O, returns the sha or null. */
function* headShaPlan(repoPath: string): Generator<HeadIo, string | null, string | null> {
  let dir = path.resolve(repoPath);
  let gitDir: string | null = null;
  for (;;) {
    const dotGit = path.join(dir, ".git");
    const kind = yield { op: "stat", path: dotGit };
    if (kind === "dir") {
      gitDir = dotGit;
      break;
    }
    if (kind === "file") {
      const text = yield { op: "read", path: dotGit };
      const m = text === null ? null : /^gitdir:\s*(.+?)\s*$/m.exec(text);
      if (!m) return null;
      gitDir = path.resolve(dir, m[1]!);
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  const headText = yield { op: "read", path: path.join(gitDir, "HEAD") };
  if (headText === null) return null;
  const head = headText.trim();
  if (SHA_RE.test(head)) return head;
  const ref = /^ref:\s*(refs\/\S+)$/.exec(head)?.[1];
  if (!ref) return null;
  const common = yield { op: "read", path: path.join(gitDir, "commondir") };
  // No `commondir`: not a linked worktree, refs live in the git dir itself.
  const commonDir = common === null ? gitDir : path.resolve(gitDir, common.trim());
  for (const base of commonDir === gitDir ? [gitDir] : [gitDir, commonDir]) {
    const loose = path.join(base, ...ref.split("/"));
    if ((yield { op: "stat", path: loose }) === null) continue;
    const value = yield { op: "read", path: loose };
    if (value === null) return null;
    return SHA_RE.test(value.trim()) ? value.trim() : null; // a symbolic ref chain: let git resolve it
  }
  const packed = yield { op: "read", path: path.join(commonDir, "packed-refs") };
  if (packed === null) return null;
  for (const line of packed.split(/\r?\n/)) {
    if (line.startsWith("#") || line.startsWith("^")) continue;
    const space = line.indexOf(" ");
    if (space > 0 && line.slice(space + 1) === ref) {
      const sha = line.slice(0, space);
      return SHA_RE.test(sha) ? sha : null;
    }
  }
  return null;
}

function realOrNull(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

/**
 * MCP-ISSUE-102: the git common dir of `repoPath`, as a realpath, read from files (no spawn), or null.
 *
 * - `<repoPath>/.git` is a symlink or junction: null, always. It would make the repo whatever it points at.
 * - `<repoPath>/.git` is a directory: that directory (a main checkout) — unless `linkedOnly`, which the
 *   allowed-roots guard sets: outside the roots only a linked worktree can be accepted, and a real or
 *   junctioned `.git` directory has no back-link to prove anything.
 * - `<repoPath>/.git` is a regular file: a linked worktree, accepted ONLY if the back-link holds — its `gitdir:`
 *   target sits in `<common>/worktrees/<name>` and that entry's own `gitdir` file names back this
 *   `<repoPath>/.git`, i.e. repoPath is a REGISTERED worktree of that common dir. A planted `.git` file
 *   that merely points into someone else's repository fails the back-check and yields null.
 *
 * Only `repoPath` itself is inspected, never a parent: a subfolder of a checkout is not a repo root.
 */
export function resolveGitCommonDir(repoPath: string, opts: { linkedOnly?: boolean } = {}): string | null {
  try {
    const root = realOrNull(repoPath);
    if (!root) return null;
    const dotGit = path.join(root, ".git");
    // lstat, not stat: a symlink or junction must be seen as one, never followed.
    const st = fs.lstatSync(dotGit, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) return null;
    if (st.isDirectory()) return opts.linkedOnly ? null : realOrNull(dotGit);
    if (!st.isFile()) return null;
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, "utf8"));
    if (!m) return null;
    const gitDir = realOrNull(path.resolve(root, m[1]));
    if (!gitDir) return null;
    const common = realOrNull(path.resolve(gitDir, fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim()));
    if (!common) return null;
    if (!samePath(path.dirname(gitDir), path.join(common, "worktrees"))) return null;
    // The entry's `gitdir` must name THIS .git file. Only its directory is resolved: resolving the file
    // itself would follow a symlinked .git, which is refused above anyway.
    const backRaw = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, "gitdir"), "utf8").trim());
    const backDir = realOrNull(path.dirname(backRaw));
    return backDir && samePath(path.join(backDir, path.basename(backRaw)), dotGit) ? common : null;
  } catch {
    return null;
  }
}

/** Windows paths compare case-insensitively; realpath.native has already fixed the spelling of each side. */
export function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** True when `child` is `parent` or lies under it (both realpaths). */
export function isPathInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * MCP-ISSUE-102: `worktreeOf` for a registered repo — the repoId of the OTHER registered repo that is the
 * main checkout owning this repo's git common dir, or null (it is a main checkout itself, or none is registered).
 */
export function findWorktreeOwner(
  repo: { repoId: string; repoPath: string },
  all: readonly { repoId: string; repoPath: string }[]
): string | null {
  const common = resolveGitCommonDir(repo.repoPath);
  if (!common) return null;
  for (const other of all) {
    if (other.repoId === repo.repoId) continue;
    const root = realOrNull(other.repoPath);
    if (!root) continue;
    if (samePath(path.join(root, ".git"), common)) return other.repoId;
  }
  return null;
}

export function resolveCurrentBranch(repoPath: string): string | null {
  try {
    const name = runGit(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    // "HEAD" means detached HEAD — no branch name available
    return name === "HEAD" ? null : name;
  } catch {
    return null;
  }
}

function runGitStatusPorcelain(repoPath: string): string[] | null {
  try {
    const text = runGit(repoPath, ["status", "--porcelain"]);
    if (!text) {
      return [];
    }
    return text.split(/\r?\n/).map((x) => x.trim()).filter((x) => x.length > 0);
  } catch {
    return null;
  }
}

export function parseGitBlamePorcelain(text: string): {
  commit: string;
  author: string | null;
  authorMail: string | null;
  authorTime: number | null;
  summary: string | null;
} {
  const lines = text.split(/\r?\n/);
  const first = lines[0]?.trim() ?? "";
  const commit = first.split(" ")[0] ?? "";

  let author: string | null = null;
  let authorMail: string | null = null;
  let authorTime: number | null = null;
  let summary: string | null = null;

  for (const line of lines) {
    if (line.startsWith("author ")) {
      author = line.slice("author ".length).trim() || null;
      continue;
    }
    if (line.startsWith("author-mail ")) {
      authorMail = line.slice("author-mail ".length).trim().replace(/^<|>$/g, "") || null;
      continue;
    }
    if (line.startsWith("author-time ")) {
      const value = Number(line.slice("author-time ".length).trim());
      authorTime = Number.isFinite(value) ? value : null;
      continue;
    }
    if (line.startsWith("summary ")) {
      summary = line.slice("summary ".length).trim() || null;
    }
  }

  return {
    commit,
    author,
    authorMail,
    authorTime,
    summary
  };
}

export function redactEmail(email: string | null): string | null {
  if (!email) {
    return null;
  }
  const [localPart, domain] = email.split("@");
  if (!domain || !localPart) {
    return "***";
  }
  const safeLocal = localPart.length <= 2 ? "**" : `${localPart.slice(0, 1)}***${localPart.slice(-1)}`;
  return `${safeLocal}@${domain}`;
}

export function getRepoWorkingTreeState(repoPath: string): {
  isDirty: boolean | null;
  hasTrackedChanges: boolean | null;
  hasUntrackedChanges: boolean | null;
  changedEntries: number;
  note: string;
} {
  const lines = runGitStatusPorcelain(repoPath);
  if (!lines) {
    return {
      isDirty: null,
      hasTrackedChanges: null,
      hasUntrackedChanges: null,
      changedEntries: 0,
      note: "non-git repo or unable to read working tree status"
    };
  }

  let hasTrackedChanges = false;
  let hasUntrackedChanges = false;
  for (const line of lines) {
    if (line.startsWith("??")) {
      hasUntrackedChanges = true;
      continue;
    }
    if (!line.startsWith("!!")) {
      hasTrackedChanges = true;
    }
  }

  const isDirty = hasTrackedChanges || hasUntrackedChanges;
  return {
    isDirty,
    hasTrackedChanges,
    hasUntrackedChanges,
    changedEntries: lines.length,
    note: isDirty ? "working tree has pending changes" : "working tree is clean"
  };
}

export function hasWorkingTreeChanges(repoPath: string): boolean | null {
  try {
    // MCP-ISSUE-107: `-- .` keeps a subdirectory repo from reading changes elsewhere in its git root as its own.
    const lines = runGitLines(repoPath, ["status", "--porcelain", "--untracked-files=all", "--", "."]);
    return lines.length > 0;
  } catch {
    return null;
  }
}

export function collectGitChangedFiles(repoPath: string): Set<string> {
  const files = runGitLines(repoPath, ["diff", "--name-only", "HEAD"])
    .map((x) => x.replace(/\\/g, "/"));
  return new Set(files);
}

/**
 * Parse `git status --porcelain=v2 --branch -z --untracked-files=all`: HEAD's sha plus every staged,
 * unstaged, unmerged and untracked path (both sides of a rename). Pure, so it is unit-tested.
 */
export function parseStatusPorcelainV2(out: string): { head: string | null; dirty: string[] } {
  let head: string | null = null;
  const dirty: string[] = [];
  const entries = out.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i] ?? "";
    if (e.startsWith("# branch.oid ")) {
      const oid = e.slice("# branch.oid ".length).trim();
      head = /^[0-9a-f]{7,64}$/.test(oid) ? oid : null; // "(initial)" before the first commit
      continue;
    }
    // Fields before the path: 1 → 8, 2 → 9 (+ orig path as the next entry), u → 10, ? → 1.
    const before = e[0] === "1" ? 8 : e[0] === "2" ? 9 : e[0] === "u" ? 10 : e[0] === "?" ? 1 : -1;
    if (before < 0) continue;
    const parts = e.split(" ");
    const p = parts.slice(before).join(" ");
    if (p) dirty.push(p.replace(/\\/g, "/"));
    if (e[0] === "2") {
      const orig = entries[++i];
      if (orig) dirty.push(orig.replace(/\\/g, "/"));
    }
  }
  return { head, dirty: [...new Set(dirty)] };
}

/** One porcelain-v2 entry: `1` changed, `2` renamed or copied (with its old path), `u` unmerged, `?` untracked. */
/** `xy`: the two-letter index/worktree status (`.M`, `A.`, `D.`, `R.`, `UU`, …); absent for `?`. */
export type StatusEntry = { code: "1" | "2" | "u" | "?"; path: string; origPath?: string; xy?: string };

/** The entries of `git status --porcelain=v2 --branch -z`, one per entry git printed, in git's order. */
export function parseStatusPorcelainV2Entries(out: string): { head: string | null; entries: StatusEntry[] } {
  let head: string | null = null;
  const result: StatusEntry[] = [];
  const raw = out.split("\0");
  for (let i = 0; i < raw.length; i++) {
    const e = raw[i] ?? "";
    if (e.startsWith("# branch.oid ")) {
      const oid = e.slice("# branch.oid ".length).trim();
      head = /^[0-9a-f]{7,64}$/.test(oid) ? oid : null; // "(initial)" before the first commit
      continue;
    }
    // Fields before the path: 1 → 8, 2 → 9 (+ orig path as the next entry), u → 10, ? → 1.
    const code = e[0];
    const before = code === "1" ? 8 : code === "2" ? 9 : code === "u" ? 10 : code === "?" ? 1 : -1;
    if (before < 0) continue;
    const p = e.split(" ").slice(before).join(" ").replace(/\\/g, "/");
    const origPath = code === "2" ? raw[++i]?.replace(/\\/g, "/") : undefined;
    const xy = code === "?" ? undefined : e.split(" ")[1];
    if (p) result.push({ code: code as StatusEntry["code"], path: p, ...(origPath && { origPath }), ...(xy && { xy }) });
  }
  return { head, entries: result };
}

/**
 * MCP-ISSUE-086 (release K1): `health_check`'s one git read — async, so the server thread never waits on
 * a child process. No `--untracked-files` flag: the same untracked mode as the `git status --porcelain`
 * (v1) it replaces, so an untracked directory is still ONE entry (`newdir/`) and `changedEntries` keeps
 * its value. HEAD comes from `# branch.oid` in the same read.
 */
const HEALTH_STATUS_ARGS = ["-c", "core.quotePath=false", "status", "--porcelain=v2", "--branch", "-z"];

/** Paths are repoPath-relative (MCP-ISSUE-107), as the dirty ledger's are, so `stillDirty` compares like with like. */
export async function readStatusEntriesAsync(repoPath: string): Promise<{ head: string | null; entries: StatusEntry[] }> {
  const [status, prefix] = await Promise.all([
    new Promise<{ head: string | null; entries: StatusEntry[] }>((resolve, reject) => {
      execFile(
        "git",
        HEALTH_STATUS_ARGS,
        { cwd: repoPath, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER_BYTES, windowsHide: true },
        (error, stdout) => {
          if (error) reject(error);
          else resolve(parseStatusPorcelainV2Entries(stdout.trim()));
        }
      );
    }),
    gitPathPrefixAsync(repoPath)
  ]);
  return relativeEntries(status, prefix);
}

/** {@link getRepoWorkingTreeState}'s answer from porcelain-v2 entries (`null`: git could not be read). */
export function summarizeWorkingTree(entries: readonly StatusEntry[] | null): ReturnType<typeof getRepoWorkingTreeState> {
  if (!entries) {
    return {
      isDirty: null,
      hasTrackedChanges: null,
      hasUntrackedChanges: null,
      changedEntries: 0,
      note: "non-git repo or unable to read working tree status"
    };
  }
  const hasUntrackedChanges = entries.some((e) => e.code === "?");
  const hasTrackedChanges = entries.some((e) => e.code !== "?");
  const isDirty = hasTrackedChanges || hasUntrackedChanges;
  return {
    isDirty,
    hasTrackedChanges,
    hasUntrackedChanges,
    changedEntries: entries.length,
    note: isDirty ? "working tree has pending changes" : "working tree is clean"
  };
}

/**
 * Which of `paths` git still reports as changed. An untracked directory comes back collapsed
 * (`newdir/`) and every file under it is untracked, so a path under one counts.
 */
export function stillDirty(entries: readonly StatusEntry[], paths: readonly string[]): string[] {
  const exact = new Set(entries.flatMap((e) => (e.origPath ? [e.path, e.origPath] : [e.path])));
  const dirs = entries.filter((e) => e.code === "?" && e.path.endsWith("/")).map((e) => e.path);
  return paths.filter((p) => exact.has(p) || dirs.some((d) => p.startsWith(d)));
}

/**
 * HEAD plus the working-tree delta in ONE git spawn. The R1 freshness gate runs this before every
 * read query; the four-spawn version (rev-parse + collectDirtyFiles) cost ~330 ms on wec.aria on
 * Windows, this ~110 ms.
 */
const WORKING_TREE_STATUS_ARGS = ["-c", "core.quotePath=false", "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"];

/**
 * MCP-ISSUE-107: `repoPath`'s place under its git root (`sub/dir/`, or `""` at the root), cached per path. git prints
 * status and diff paths from the root, the index stores them from repoPath: a repo registered at a subdirectory
 * (`codebase-index-mcp` inside `mcp-local`) got root-relative dirty paths, its dirty run re-read nothing, and the gate
 * recorded the tree as covered. Throws outside git.
 */
const prefixCache = new Map<string, string>();

export function gitPathPrefix(repoPath: string): string {
  let prefix = prefixCache.get(repoPath);
  if (prefix === undefined) {
    prefix = runGit(repoPath, ["rev-parse", "--show-prefix"]).replace(/\\/g, "/");
    prefixCache.set(repoPath, prefix);
  }
  return prefix;
}

function gitPathPrefixAsync(repoPath: string): Promise<string> {
  const cached = prefixCache.get(repoPath);
  if (cached !== undefined) return Promise.resolve(cached);
  return new Promise((resolve, reject) => {
    execFile("git", ["rev-parse", "--show-prefix"], { cwd: repoPath, encoding: "utf8", timeout: GIT_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      if (error) return reject(error);
      const prefix = stdout.trim().replace(/\\/g, "/");
      prefixCache.set(repoPath, prefix);
      resolve(prefix);
    });
  });
}

/** A root-relative git path as repoPath-relative, or null when it lies outside repoPath. */
export function underPrefix(p: string, prefix: string): string | null {
  if (!prefix) return p;
  return p.startsWith(prefix) && p.length > prefix.length ? p.slice(prefix.length) : null;
}

function relativeTree(tree: { head: string | null; dirty: string[] }, prefix: string): { head: string | null; dirty: string[] } {
  if (!prefix) return tree;
  return { head: tree.head, dirty: tree.dirty.flatMap((p) => underPrefix(p, prefix) ?? []) };
}

function relativeEntries(status: { head: string | null; entries: StatusEntry[] }, prefix: string): { head: string | null; entries: StatusEntry[] } {
  if (!prefix) return status;
  const entries: StatusEntry[] = [];
  for (const e of status.entries) {
    const p = underPrefix(e.path, prefix);
    const orig = e.origPath === undefined ? null : underPrefix(e.origPath, prefix);
    // A rename across the boundary is an add (moved in) or a delete (moved out) from repoPath's side.
    if (p !== null) {
      const { origPath: _drop, ...rest } = e;
      entries.push(orig !== null ? { ...rest, path: p, origPath: orig } : { ...rest, path: p });
    } else if (orig !== null) {
      entries.push({ code: "1", path: orig, xy: "D." });
    }
  }
  return { head: status.head, entries };
}

export function readWorkingTreeState(repoPath: string): { head: string | null; dirty: string[] } {
  return relativeTree(parseStatusPorcelainV2(runGit(repoPath, WORKING_TREE_STATUS_ARGS)), gitPathPrefix(repoPath));
}

/**
 * The same read without blocking the event loop (release I1b). The gate runs it before every read
 * query, and `git status` on wec.be takes ~300 ms: synchronously, that was a 300 ms stall of every
 * other call in flight, on every query. Same bounds as {@link runGit}; rejects where it throws.
 */
export async function readWorkingTreeStateAsync(repoPath: string): Promise<{ head: string | null; dirty: string[] }> {
  const [tree, prefix] = await Promise.all([
    new Promise<{ head: string | null; dirty: string[] }>((resolve, reject) => {
      execFile(
        "git",
        WORKING_TREE_STATUS_ARGS,
        { cwd: repoPath, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER_BYTES, windowsHide: true },
        (error, stdout) => {
          if (error) reject(error);
          else resolve(parseStatusPorcelainV2(stdout.trim()));
        }
      );
    }),
    gitPathPrefixAsync(repoPath)
  ]);
  return relativeTree(tree, prefix);
}

/**
 * Every file git would show for this directory — tracked, plus untracked that no .gitignore excludes —
 * as POSIX paths relative to `repoPath` (which may be a subdirectory of the repo). `null` outside git,
 * so the caller falls back to the plain walk.
 */
export function listGitVisibleFiles(repoPath: string): Set<string> | null {
  try {
    const out = execFileSync("git", LS_VISIBLE_ARGS, {
      cwd: repoPath,
      encoding: "utf8",
      timeout: LS_VISIBLE_TIMEOUT_MS,
      maxBuffer: LS_VISIBLE_MAX_BUFFER_BYTES,
      windowsHide: true
    });
    return new Set(out.split("\0").filter(Boolean).map((p) => p.replace(/\\/g, "/")));
  } catch {
    return null;
  }
}

const LS_VISIBLE_ARGS = ["-c", "core.quotePath=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"];
const LS_VISIBLE_TIMEOUT_MS = 30_000;
const LS_VISIBLE_MAX_BUFFER_BYTES = 256 * 1024 * 1024;

/**
 * MCP-ISSUE-141: the same list without holding the server thread. A nested repo (git prints it as one entry, `dir/`)
 * is left out. `null` when git gave no answer: not a repo, no git, a timeout.
 */
export function listGitVisibleFilesAsync(repoPath: string): Promise<string[] | null> {
  const options = { cwd: repoPath, encoding: "utf8", timeout: LS_VISIBLE_TIMEOUT_MS, maxBuffer: LS_VISIBLE_MAX_BUFFER_BYTES, windowsHide: true } as const;
  return new Promise((resolve) => {
    // Not gitAsync: it trims the output, and the first name may start with a space.
    execFile("git", LS_VISIBLE_ARGS, options, (error, stdout) => {
      resolve(error ? null : [...new Set(stdout.split("\0"))].filter((p) => p !== "" && !p.endsWith("/")));
    });
  });
}

/**
 * Full working-tree delta as repo-relative POSIX paths: unstaged + staged + untracked.
 * Unlike `collectGitChangedFiles` (unstaged-vs-HEAD only) this is the complete set of
 * files `index_repository(mode="dirty")` must re-index. Returns an empty set on a
 * non-git repo or clean tree.
 */
export function collectDirtyFiles(repoPath: string): Set<string> {
  // Release J: one `git status --porcelain=v2` (the R1 gate's read) instead of two `git diff
  // --name-only` and an `ls-files`. The diffs ran with git's rename detection, which names only the
  // NEW path of a staged rename — so after `git mv` the old path never reached the dirty run, and its
  // file stayed indexed beside the new one (found by the release J conformance scenario `rename-file`).
  // Porcelain v2 reports both sides; `core.quotePath=false` keeps non-ASCII paths verbatim.
  try {
    return new Set(readWorkingTreeState(repoPath).dirty);
  } catch {
    return new Set();
  }
}

/**
 * Number of commits HEAD is ahead of the indexed commit (`indexedSha..HEAD`).
 * Best-effort: returns null on a non-git repo, detached/unknown sha, or git error.
 */
export function countCommitsBehind(repoPath: string, indexedSha: string | null): number | null {
  if (!indexedSha) {
    return null;
  }
  try {
    const out = runGit(repoPath, ["rev-list", "--count", `${indexedSha}..HEAD`]).trim();
    const n = Number(out);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/** {@link countCommitsBehind} without blocking the event loop (MCP-ISSUE-123). */
export async function countCommitsBehindAsync(repoPath: string, indexedSha: string | null): Promise<number | null> {
  if (!indexedSha) return null;
  const r = await gitAsync(repoPath, ["rev-list", "--count", `${indexedSha}..HEAD`]);
  if (r.status !== 0) return null;
  const n = Number(r.stdout);
  return Number.isFinite(n) ? n : null;
}

/** {@link resolveHeadCommitSha} without blocking the event loop (MCP-ISSUE-123): the files first, then `git rev-parse`. */
export async function resolveHeadCommitShaAsync(repoPath: string): Promise<string | null> {
  const fromFiles = await readHeadShaFromFilesAsync(repoPath);
  if (fromFiles) return fromFiles;
  const r = await gitAsync(repoPath, ["rev-parse", "HEAD"]);
  return r.status === 0 ? r.stdout : null;
}

/**
 * IX-9: why a worktree cannot be seeded from its parent's index; the job falls back to a full run
 * and reports this in `index_status.fallbackReason` — never a silent wrong seed.
 */
export type SeedFallbackReason =
  | "parent_not_indexed"      // the parent has no indexed commit
  | "parent_sha_missing"      // the parent's indexed commit is not in the worktree's object store
  | "child_head_unresolved"   // the worktree has no resolvable base commit
  | "unrelated_history"       // no merge base at all
  | "child_behind_parent"     // the worktree base is an ancestor of the parent's indexed commit (the parent moved on)
  | "diverged"                // both have commits the other lacks (merge base is neither)
  | "git_timeout"             // a git call ran past GIT_TIMEOUT_MS and was killed — says nothing about ancestry (MCP-ISSUE-123)
  | "git_max_buffer"          // git's output overflowed maxBuffer and execFile killed it (MCP-ISSUE-123 #6)
  | "git_killed"              // git was killed by a signal from outside the server (MCP-ISSUE-123 #6)
  | "git_error";              // git failed in a way that says nothing about ancestry

export type SeedAncestry =
  | { ok: true; parentSha: string; childSha: string }
  | { ok: false; fallbackReason: SeedFallbackReason; parentSha: string | null; childSha: string | null };

/**
 * MCP-ISSUE-123 #6: why git ended without an exit code. execFile sets `killed` only when it killed the child itself
 * — at `timeout`, or with code `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` when stdout/stderr overflowed `maxBuffer`; a
 * signal with `killed` false came from outside the server. `null`: git exited with a code, or never started.
 */
export type GitKill = "timeout" | "max_buffer" | "killed";

export function classifyGitKill(error: unknown): GitKill | null {
  if (!error || typeof error !== "object") return null;
  const e = error as { code?: unknown; killed?: unknown; signal?: unknown };
  if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "max_buffer";
  if (typeof e.code === "number") return null;
  if (e.killed === true) return "timeout";
  if (typeof e.signal === "string" && e.signal.length > 0) return "killed";
  return null;
}

const SEED_REASON_BY_KILL: Record<GitKill, SeedFallbackReason> = {
  timeout: "git_timeout",
  max_buffer: "git_max_buffer",
  killed: "git_killed"
};

export type GitAsyncResult = { status: number; stdout: string; kill: GitKill | null };

/**
 * IX-9 review M2: git's exit code and stdout, asynchronously — the ancestry check runs on the server thread.
 * MCP-ISSUE-123: `kill` names how git was stopped when it has no exit code (see {@link classifyGitKill}). Under CPU
 * starvation a timeout read as `git_error`, as if git had failed on the repo; #6: an overflow or an outside kill
 * read as a timeout.
 */
export function gitAsync(
  repoPath: string,
  args: string[],
  timeoutMs = GIT_TIMEOUT_MS,
  maxBuffer = GIT_MAX_BUFFER_BYTES
): Promise<GitAsyncResult> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd: repoPath, encoding: "utf8", timeout: timeoutMs, maxBuffer, windowsHide: true }, (error, stdout) => {
      if (!error) return resolve({ status: 0, stdout: String(stdout).trim(), kill: null });
      const code = (error as { code?: unknown }).code;
      resolve({ status: typeof code === "number" ? code : -1, stdout: "", kill: classifyGitKill(error) });
    });
  });
}

/**
 * IX-9 precondition: the parent's indexed commit must be an ancestor of (or equal to) the worktree's
 * base commit (`childSha`, default HEAD of `childRepoPath`). Each refusal names its reason; only an
 * ok answer allows `seedFromParent`. Async (review M2): up to four git calls must not hold the server's event loop.
 */
export async function checkSeedAncestry(
  childRepoPath: string,
  parentIndexedSha: string | null,
  childSha?: string | null,
  /** Runs one git call in the worktree; tests pass a stub to end a call as a timeout, overflow or kill. */
  git: (args: string[]) => Promise<GitAsyncResult> = (args) => gitAsync(childRepoPath, args)
): Promise<SeedAncestry> {
  const parentSha = parentIndexedSha && parentIndexedSha.trim() ? parentIndexedSha.trim() : null;
  if (!parentSha) {
    return { ok: false, fallbackReason: "parent_not_indexed", parentSha: null, childSha: childSha ?? null };
  }
  let child = childSha ?? null;
  if (!child) {
    const head = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    if (head.kill) return { ok: false, fallbackReason: SEED_REASON_BY_KILL[head.kill], parentSha, childSha: null };
    child = head.status === 0 && head.stdout ? head.stdout : null;
  }
  if (!child) {
    return { ok: false, fallbackReason: "child_head_unresolved", parentSha, childSha: null };
  }
  const exists = await git(["cat-file", "-e", `${parentSha}^{commit}`]);
  if (exists.kill) return { ok: false, fallbackReason: SEED_REASON_BY_KILL[exists.kill], parentSha, childSha: child };
  if (exists.status !== 0) {
    return { ok: false, fallbackReason: "parent_sha_missing", parentSha, childSha: child };
  }
  const isAncestor = await git(["merge-base", "--is-ancestor", parentSha, child]);
  if (isAncestor.status === 0) return { ok: true, parentSha, childSha: child };
  if (isAncestor.kill) return { ok: false, fallbackReason: SEED_REASON_BY_KILL[isAncestor.kill], parentSha, childSha: child };
  if (isAncestor.status !== 1) return { ok: false, fallbackReason: "git_error", parentSha, childSha: child };
  const mergeBase = await git(["merge-base", parentSha, child]);
  if (mergeBase.kill) return { ok: false, fallbackReason: SEED_REASON_BY_KILL[mergeBase.kill], parentSha, childSha: child };
  if (mergeBase.status === 1) return { ok: false, fallbackReason: "unrelated_history", parentSha, childSha: child };
  if (mergeBase.status !== 0) return { ok: false, fallbackReason: "git_error", parentSha, childSha: child };
  // MCP-ISSUE-123: say which way the histories part. A worktree behind its parent's index (the 9 Nov acceptance case,
  // 37 commits) can never seed by this design; a diverged one can't either, for a different reason.
  const fallbackReason = mergeBase.stdout === child ? "child_behind_parent" : "diverged";
  return { ok: false, fallbackReason, parentSha, childSha: child };
}

export function getRepoStaleness(
  repoId: string,
  store: GraphStore,
  /** HEAD already read (K1: from health_check's one async `git status`); `undefined` resolves it here. */
  knownHead?: string | null
): {
  repoId: string;
  indexedCommitSha: string | null;
  headCommitSha: string | null;
  isStale: boolean | null;
  note: string;
} {
  const repo = store.getRepository(repoId);
  const latestRun = store.getLatestRun(repoId);

  if (!repo) {
    return {
      repoId,
      indexedCommitSha: latestRun?.commitSha ?? null,
      headCommitSha: null,
      isStale: null,
      note: "repository not found"
    };
  }

  if (!latestRun) {
    return {
      repoId,
      indexedCommitSha: null,
      headCommitSha: knownHead !== undefined ? knownHead : resolveHeadCommitSha(repo.repoPath),
      isStale: null,
      note: "no indexed run yet"
    };
  }

  const headCommitSha = knownHead !== undefined ? knownHead : resolveHeadCommitSha(repo.repoPath);
  if (!headCommitSha) {
    return {
      repoId,
      indexedCommitSha: latestRun.commitSha,
      headCommitSha,
      isStale: null,
      note: "non-git repo or unable to resolve HEAD"
    };
  }

  if (!latestRun.commitSha) {
    return {
      repoId,
      indexedCommitSha: latestRun.commitSha,
      headCommitSha,
      isStale: null,
      note: "indexed commit unavailable"
    };
  }

  const isStale = latestRun.commitSha !== headCommitSha;
  return {
    repoId,
    indexedCommitSha: latestRun.commitSha,
    headCommitSha,
    isStale,
    note: isStale ? "index commit differs from repo HEAD" : "index is up-to-date"
  };
}

/**
 * {@link getRepoStaleness} for a read tool's response (MCP-ISSUE-134): HEAD is read off the server thread
 * ({@link resolveHeadCommitShaAsync}) on every call — no cache, so never an answer older than the last commit.
 */
export async function getRepoStalenessAsync(repoId: string, store: GraphStore): Promise<ReturnType<typeof getRepoStaleness>> {
  const repo = store.getRepository(repoId);
  return getRepoStaleness(repoId, store, repo ? await resolveHeadCommitShaAsync(repo.repoPath) : undefined);
}

/** Actionable staleness signal — lets a caller size the drift instead of just being told it exists (ISSUE-026). */
export type StaleWarning = {
  note: string;
  hint: string;
  /** Indexed commit (short sha) the line numbers/symbol ranges were built against. */
  lastIndexedCommit: string | null;
  /** Current repo HEAD (short sha). */
  headCommit: string | null;
  /** Commits HEAD is ahead of the indexed commit, or null when not computable. */
  commitsBehind: number | null;
  /** Working-tree files changed since the indexed commit (staged + unstaged + untracked). */
  dirtyCount: number;
  /**
   * MCP-ISSUE-123: present only when the latest run failed or was cancelled. Such a run records no commit, so the
   * fields above cannot size the drift; these say what happened instead.
   */
  latestRun?: FailedRunInfo;
  /** With `latestRun`: the run stopped part-way, so the graph may hold some of its writes and miss the rest. */
  graphMayBePartial?: true;
  /** With `latestRun`: what to do about it. */
  action?: string;
};

/** The latest run, when it ended without a commit (MCP-ISSUE-123). `summary` is the run's scope + error, cut to 300 chars. */
export type FailedRunInfo = {
  runId: string;
  status: "failed" | "cancelled";
  mode: string;
  /** "query" when the freshness gate started it; absent for index_repository / watcher runs. */
  triggeredBy?: string;
  finishedAt: string;
  summary: string;
};

const FAILED_RUN_SUMMARY_MAX = 300;

/**
 * MCP-ISSUE-123: the warning for a latest run that failed or was cancelled. The gate's back-off is per process and not
 * readable here; the same response's `freshness.reason` names the wait when the gate is holding back.
 */
function failedRunWarning(
  run: { runId: string; status: "failed" | "cancelled"; mode: string; triggeredBy?: string; finishedAt: string; scope?: string },
  headCommitSha: string | null,
  dirtyCount: number,
  hint: string
): StaleWarning {
  const scope = run.scope ?? "";
  const summary = scope.length > FAILED_RUN_SUMMARY_MAX ? `${scope.slice(0, FAILED_RUN_SUMMARY_MAX)}…` : scope;
  const verb = run.status === "failed" ? "failed" : "was cancelled";
  return {
    note: `index is stale: the latest index run ${verb} (${run.mode}, finished ${run.finishedAt}) and recorded no commit`,
    hint,
    lastIndexedCommit: null,
    headCommit: shortSha(headCommitSha),
    commitsBehind: null,
    dirtyCount,
    latestRun: {
      runId: run.runId,
      status: run.status,
      mode: run.mode,
      ...(run.triggeredBy ? { triggeredBy: run.triggeredBy } : {}),
      finishedAt: run.finishedAt,
      summary
    },
    graphMayBePartial: true,
    action:
      "Run index_repository to rebuild the index. After a failed automatic refresh the freshness gate backs off before " +
      "trying again; when it is holding back, this response's freshness.reason says how long."
  };
}

function shortSha(sha: string | null): string | null {
  return sha ? sha.slice(0, 12) : null;
}

/**
 * Non-fatal staleness warning for read tools that degrade gracefully on a stale index.
 * Returns an actionable {@link StaleWarning} when the index is stale (or null otherwise /
 * when staleness can't be determined). `hint` is caller-specific guidance on what the
 * staleness affects. The extra git lookups (commits-behind, dirty count) run at most once
 * per response (only on the stale path), never per match.
 *
 * MCP-ISSUE-123: async. The two lookups were `execFileSync` (5 s timeout each) on the server thread, so a read of a
 * stale repo could hold every other call for up to 10 s. HEAD comes from the git dir's files when it can (as
 * {@link resolveHeadCommitSha}), else from an async `rev-parse`; the two lookups run concurrently. Same output.
 */
export async function buildStaleWarning(
  repoId: string,
  store: GraphStore,
  hint: string
): Promise<StaleWarning | null> {
  try {
    const repo = store.getRepository(repoId);
    // No repo or no run: staleness is unknown (isStale null), so there is no warning and no git to ask.
    const latestRun = repo ? store.getLatestRun(repoId) : null;
    if (!repo || !latestRun) return null;
    const head = await resolveHeadCommitShaAsync(repo.repoPath);
    // MCP-ISSUE-123: a failed or cancelled run records no commit, which read as "indexed commit unavailable" and no
    // warning. Say the run failed instead (only in a git repo — elsewhere staleness stays unknown, as before).
    if (head && !latestRun.commitSha && (latestRun.status === "failed" || latestRun.status === "cancelled")) {
      const dirtyCount = await readWorkingTreeStateAsync(repo.repoPath).then((t) => new Set(t.dirty).size, () => 0);
      return failedRunWarning({ ...latestRun, status: latestRun.status }, head, dirtyCount, hint);
    }
    const staleness = getRepoStaleness(repoId, store, head);
    if (!staleness.isStale) {
      return null;
    }
    const [commitsBehind, dirtyCount] = await Promise.all([
      countCommitsBehindAsync(repo.repoPath, staleness.indexedCommitSha),
      // non-git repo / git error — dirtyCount stays 0
      readWorkingTreeStateAsync(repo.repoPath).then((t) => new Set(t.dirty).size, () => 0)
    ]);
    return {
      note: `index is stale: ${staleness.note}`,
      hint,
      lastIndexedCommit: shortSha(staleness.indexedCommitSha),
      headCommit: shortSha(staleness.headCommitSha),
      commitsBehind,
      dirtyCount
    };
  } catch {
    // Can't determine staleness (e.g. non-git repo) — no warning.
  }
  return null;
}

/** One `git diff --name-status` entry: `A`/`M`/`D`/`T`/`U`, or `R`/`C` with the old path. */
export type NameStatusEntry = { status: string; path: string; origPath?: string };

/**
 * Parse `git diff --name-status -z`: a status token (`M`, `R100`, `C75`, …) then one path, or two for
 * a rename or copy (old, then new). MCP-ISSUE-087: `--name-only` printed only the new side of a rename.
 */
export function parseNameStatusZ(out: string): NameStatusEntry[] {
  const parts = out.split("\0");
  const result: NameStatusEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const token = parts[i]?.trim() ?? "";
    if (!token) continue;
    const status = token[0] ?? "";
    if (status === "R" || status === "C") {
      const from = parts[++i];
      const to = parts[++i];
      if (from && to) result.push({ status, path: to.replace(/\\/g, "/"), origPath: from.replace(/\\/g, "/") });
    } else {
      const p = parts[++i];
      if (p) result.push({ status, path: p.replace(/\\/g, "/") });
    }
  }
  return result;
}

/**
 * MCP-ISSUE-106: what changed in the commits between `fromSha` and HEAD, or null when git cannot say (the commit was
 * gc'd, a shallow clone never had it, HEAD is unborn, git is missing). Renames are detected (`-M`) so the old path is
 * named for the prune; `--no-ext-diff` / `--no-textconv` keep a user's diff config from changing what is printed.
 * Neither side has to be an ancestor of the other: a checkout of an older commit is a diff like any other. `--relative`:
 * paths are repoPath-relative and nothing outside repoPath is listed (MCP-ISSUE-107).
 */
export function diffNameStatusSince(repoPath: string, fromSha: string, toSha = "HEAD"): NameStatusEntry[] | null {
  try {
    runGit(repoPath, ["cat-file", "-e", `${fromSha}^{commit}`]);
    const out = execFileSync("git", ["diff", "-z", "--name-status", "-M", "--relative", "--no-ext-diff", "--no-textconv", fromSha, toSha, "--"], {
      cwd: repoPath,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      windowsHide: true
    });
    return parseNameStatusZ(out);
  } catch {
    return null;
  }
}

/**
 * MCP-ISSUE-106: the ignore-rule files outside the tree — `.git/info/exclude` (per worktree, via `--git-path`) and the
 * user's `core.excludesFile` (default `$XDG_CONFIG_HOME/git/ignore`, else `~/.config/git/ignore`) — as absolute paths,
 * whether they exist or not. Null when git cannot be asked.
 */
function excludeRuleFiles(repoPath: string): string[] | null {
  const files: string[] = [];
  try {
    files.push(path.resolve(repoPath, runGit(repoPath, ["rev-parse", "--git-path", "info/exclude"])));
  } catch {
    return null;
  }
  let global: string | null = null;
  try {
    global = runGit(repoPath, ["config", "--path", "--get", "core.excludesFile"]) || null;
  } catch {
    global = null; // unset: git uses the XDG default
  }
  global ??= defaultGitExcludesFile();
  if (global) files.push(path.resolve(repoPath, global));
  return files;
}

/**
 * MCP-ISSUE-106: the first ignore-rule file outside the tree ({@link excludeRuleFiles}) whose mtime is at or after
 * `sinceMs`, or null. A diff never shows these, yet they change which untracked files git lists. "unknown" when git
 * cannot be asked. Only for a base run that recorded no {@link excludeRulesFingerprint}: a file deleted since, or
 * written with its mtime set back, is not seen.
 */
export function excludeRulesChangedSince(repoPath: string, sinceMs: number): string | null {
  if (!Number.isFinite(sinceMs)) return "unknown";
  const candidates = excludeRuleFiles(repoPath);
  if (!candidates) return "unknown";
  for (const file of candidates) {
    try {
      if (fs.statSync(file).mtimeMs >= sinceMs) return file.split(path.sep).join("/");
    } catch {
      // absent: nothing to compare
    }
  }
  return null;
}

/**
 * MCP-ISSUE-106: what the ignore-rule files outside the tree ({@link excludeRuleFiles}) hold — each path (forward
 * slashes) mapped to the sha256 of its bytes, or "absent" — serialized; null when git cannot be asked. A full or
 * incremental run records it as it starts (`index_runs.exclude_rules`), and the next git-scoped plan compares it with
 * the current one, so a deleted file, a content change behind a reset mtime, or a `core.excludesFile` pointed
 * elsewhere all walk the tree.
 */
export function excludeRulesFingerprint(repoPath: string): string | null {
  const files = excludeRuleFiles(repoPath);
  if (!files) return null;
  const out: Record<string, string> = {};
  for (const file of files) {
    let digest = "absent";
    try {
      digest = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    } catch {
      // absent or unreadable: either way git applies no rules from it
    }
    out[file.split(path.sep).join("/")] = digest;
  }
  return JSON.stringify(out);
}

/**
 * MCP-ISSUE-106: the first ignore-rule file whose {@link excludeRulesFingerprint} entry differs between `before` and
 * `now` (either side missing counts), or null when both name the same files with the same bytes. "unknown" when
 * `now` is null or either side does not parse.
 */
export function excludeRulesDiffer(before: string, now: string | null): string | null {
  if (now === null) return "unknown";
  let a: Record<string, string>;
  let b: Record<string, string>;
  try {
    a = JSON.parse(before) as Record<string, string>;
    b = JSON.parse(now) as Record<string, string>;
  } catch {
    return "unknown";
  }
  for (const file of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (a[file] !== b[file]) return file;
  }
  return null;
}
