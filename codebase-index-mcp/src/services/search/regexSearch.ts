import fs from "node:fs";
import path from "node:path";

import { minimatch } from "minimatch";

import type { SymbolRecord } from "../../types/index.js";
import {
  isTestPath,
  isBinary,
  isLikelyMinified,
  isMinifiedCheckExempt,
  isExcludedByPath,
  isIgnoredByIndexWalk,
  isSecretBearingFile,
  DEFAULT_MAX_MARKDOWN_BYTES
} from "../indexing/fileFilter.js";
import { listGitVisibleFilesAsync } from "../git/gitHelpers.js";
import { assertSafeRepoFilePath, normalizeRelativePath } from "../refactor/refactorUtils.js";
import { numberFromEnv } from "../../config/envConfig.js";

// Bound cost per query. PER_FILE_MATCH_CAP is deliberately tighter than refactorEngine's
// REGEX_PER_FILE_MATCH_CAP (2000): this is an interactive search lane, not a bulk rewrite, so
// 200 hits/file is plenty of signal. The global cap is the caller's `limit`; filesScanned is
// capped so one search can't read tens of thousands of files in a huge repo.
const PER_FILE_MATCH_CAP = 200;
const MAX_FILES_SCANNED = 5_000;
// Honor the same env knob the indexer uses (index.ts) so search and index agree on which
// files are in scope — a file the indexer kept must not be silently skipped here.
const MAX_FILE_SIZE_BYTES = numberFromEnv("CODEBASE_INDEX_MAX_FILE_SIZE_BYTES", 500_000);
const MAX_MARKDOWN_BYTES = numberFromEnv("CODEBASE_INDEX_MAX_MARKDOWN_BYTES", DEFAULT_MAX_MARKDOWN_BYTES);
const MARKDOWN_FILE = /\.mdx?$/i;

/**
 * The three reads this module makes against the graph (S-29).
 *
 * Declared structurally instead of importing `GraphStore`, because that import was
 * the back-edge of a module cycle: `graphStore.ts` imports `searchRegexImpl` as a
 * value, and this file imported `GraphStore` back as a type. `import type` is
 * erased, so nothing ever cycled at runtime — but every tool that reads the module
 * graph reported one, including this server's own
 * `detect_circular_dependencies`, and a reader had no way to tell a harmless type
 * edge from a load-order hazard without checking the emitted JS.
 *
 * `GraphStore` satisfies this without referencing it, so the dependency now points
 * one way and the cycle is gone from the graph as well as from the emit.
 */
export interface RegexSearchStore {
  getRepository(repoId: string): { repoPath: string } | null;
  listIndexedFiles(repoId: string): { path: string; language: string | null }[];
  findSymbolAtLine(repoId: string, filePath: string, line: number): SymbolRecord | null;
}

export type RegexSearchOptions = {
  pattern: string;
  regexFlags?: string;
  /** One or more path prefixes (OR-semantics): a file is in scope if it starts with ANY of them. */
  filePathPrefix?: string | string[];
  /** One or more minimatch globs (e.g. `**\/Tests\/**`): a file is dropped if it matches ANY of them. */
  pathExclude?: string | string[];
  language?: string;
  excludeTests?: boolean;
  scanAll?: boolean;
  contextLines?: number;
  limit: number;
  maxFileSizeBytes?: number;
  /**
   * "files": one row per matching file (the `grep -l` answer), `limit` counting FILES. A broad
   * pattern used to spend its 500-match budget on the first few files: 9 of 51 replayed wec.aria
   * greps missed for that reason alone.
   */
  outputMode?: "matches" | "files";
  /**
   * Resume point (MCP-ISSUE-100): only files whose path sorts after this one are searched. Files are
   * scanned in path order, so a truncated result's `nextAfterPath` continues exactly where it stopped.
   */
  afterPath?: string;
  /**
   * The first in-scope file (the first after `afterPath`, if given) is re-read and its first N matches skipped. A scan cut by
   * `limit` in the MIDDLE of a file resumes there (`nextSkipMatches`), so no match is lost or repeated.
   */
  skipMatches?: number;
};

export type RegexSearchMatch = {
  filePath: string;
  line: number;
  column: number;
  matchText: string;
  beforeContext: string[];
  afterContext: string[];
  enclosingSymbol: { symbolId: string; name: string; kind: string } | null;
  language: string | null;
};

/** One matching file, `outputMode: "files"`. `matchCount` stops counting at the per-file cap. */
export type RegexSearchFile = { filePath: string; matchCount: number; firstLine: number; language: string | null };

export type RegexSearchResult = {
  matches: RegexSearchMatch[];
  /** Present only for `outputMode: "files"`, where `matches` is empty. */
  files?: RegexSearchFile[];
  filesScanned: number;
  /** Files matching the scope filters, before the scan cap — see MCP-ISSUE-058(a). */
  filesEligible: number;
  truncated: boolean;
  /** Why truncation stopped the scan, when it did — surfaced so callers never silently cap. */
  truncationReason: "limit_reached" | "files_cap_reached" | "per_file_cap" | null;
  /** In-scope files (after `afterPath`) never opened because the scan stopped early. */
  filesUnscanned: number;
  /** Pass as `afterPath` to continue a scan that stopped early; null when the scan reached the last file. */
  nextAfterPath: string | null;
  /** Pass as `skipMatches` with `nextAfterPath`: matches of the first file after it already returned (0 = none). */
  nextSkipMatches: number;
  /** True when `afterPath` was given and sorted past every in-scope file, so nothing was searched. */
  afterPathRemovedAll: boolean;
  /** MCP-ISSUE-141: true when scanAll took git's own list, so git-ignored files and nested repositories were not searched. */
  gitVisibleOnly: boolean;
  /** Files (first ${PER_FILE_CAP_REPORT_MAX}) where the per-file match cap hid further matches. */
  perFileCapFiles: string[];
  /**
   * MCP-ISSUE-117: EXACT number of matches (files in `outputMode: "files"`) in the whole scope, present only when this
   * response is complete (`truncated: false`). On a resumed call (`afterPath`) it includes the files before the resume
   * point, so the last page of a paged scan reports the same total as one uncapped call.
   */
  total?: number;
  /** MCP-ISSUE-117: when capped, how many were counted so far in THIS call (a lower bound; `total` is then absent). */
  totalLowerBound?: number;
};

/** Read a candidate for scanning, or null when it is skipped (escapes the root, vanished, over the cap, empty, binary, minified). */
async function readScannable(repoPath: string, filePath: string, sizeCap: number): Promise<string | null> {
  let absolute: string;
  try {
    absolute = assertSafeRepoFilePath(repoPath, filePath);
  } catch {
    return null; // path escaped the repo root — skip defensively
  }
  // Size guard before reading so a huge file is never pulled into memory.
  let size: number;
  try {
    size = (await fs.promises.stat(absolute)).size;
  } catch {
    return null; // vanished between glob and read
  }
  if (size > sizeCap) return null;
  let buf: Buffer;
  try {
    buf = await fs.promises.readFile(absolute);
  } catch {
    return null;
  }
  if (buf.length === 0) return null;
  if (isBinary(buf) || (!isMinifiedCheckExempt(filePath) && isLikelyMinified(buf))) return null;
  return buf.toString("utf8");
}

/**
 * MCP-ISSUE-121: reads run ahead of the scan, at most READ_AHEAD in flight, so the scan is not one read's latency per
 * file — and none of them is a synchronous read on the server thread. A few files past where the scan stops may be
 * read for nothing; that is the price of not reading one at a time.
 */
const READ_AHEAD = 16;
/** MCP-ISSUE-121: the scan gives the event loop a turn at least this often, even when every read is already done. */
const YIELD_EVERY_MS = 15;

function readAhead(
  repoPath: string,
  list: readonly { path: string }[],
  capFor: (filePath: string) => number
): (i: number) => Promise<string | null> {
  const pending = new Map<number, Promise<string | null>>();
  let next = 0;
  return (i: number) => {
    if (next < i) next = i;
    while (next < list.length && next < i + READ_AHEAD) {
      const p = (list[next] as { path: string }).path;
      pending.set(next, readScannable(repoPath, p, capFor(p)));
      next++;
    }
    const read = pending.get(i) ?? readScannable(repoPath, (list[i] as { path: string }).path, capFor((list[i] as { path: string }).path));
    pending.delete(i);
    return read;
  };
}

/** A turn of the event loop (I/O included) when the scan has held it for YIELD_EVERY_MS; returns the new mark. */
async function yieldIfDue(lastYield: number): Promise<number> {
  const now = performance.now();
  if (now - lastYield < YIELD_EVERY_MS) return lastYield;
  await new Promise<void>((resolve) => setImmediate(resolve));
  return performance.now();
}

/** Folders read at once by {@link walkFiles}, or checked at once by {@link withoutLinkedFolders}. */
const WALK_CONCURRENCY = 16;

/**
 * MCP-ISSUE-141: every file under `repoPath` whose folder can hold one of `prefixes` (lower-case; none = the whole
 * tree), as repo-relative POSIX paths. Only folders on the way to a prefix, or under it, are read: a `glob("**\/*")`
 * filtered afterwards walked 132,350 ignored files to find 753. Links are listed but not entered, as glob did.
 */
async function walkFiles(repoPath: string, prefixes: readonly string[]): Promise<string[]> {
  const inReach = (dir: string): boolean =>
    prefixes.length === 0 || prefixes.some((p) => p.startsWith(dir.toLowerCase()) || dir.toLowerCase().startsWith(p));
  const files: string[] = [];
  const pending = [""]; // "" is the root; any other folder ends with "/"
  let lastYield = performance.now();
  while (pending.length > 0) {
    const batch = pending.splice(-WALK_CONCURRENCY);
    // A folder that vanished or cannot be read is skipped.
    const listed = await Promise.all(batch.map((dir) => fs.promises.readdir(path.join(repoPath, dir), { withFileTypes: true }).catch(() => [])));
    for (const [i, entries] of listed.entries()) {
      for (const entry of entries) {
        const p = `${batch[i]}${entry.name}`;
        if (!entry.isDirectory()) files.push(p);
        else if (!isIgnoredByIndexWalk(`${p}/`) && inReach(`${p}/`)) pending.push(`${p}/`);
        lastYield = await yieldIfDue(lastYield);
      }
    }
  }
  return files;
}

/**
 * MCP-ISSUE-141: git's list without the files below a link. Git for Windows lists what an untracked junction points at,
 * and a tracked folder may have been replaced by one: those files are outside the repo. Each folder is checked once.
 */
async function withoutLinkedFolders(repoPath: string, paths: readonly string[]): Promise<string[]> {
  let lastYield = performance.now();
  const folders = new Set<string>();
  for (const p of paths) {
    for (let end = p.lastIndexOf("/"); end > 0 && !folders.has(p.slice(0, end)); end = p.lastIndexOf("/", end - 1)) folders.add(p.slice(0, end));
    lastYield = await yieldIfDue(lastYield);
  }
  const links: string[] = [];
  const pending = [...folders];
  while (pending.length > 0) {
    await Promise.all(
      pending.splice(-WALK_CONCURRENCY).map(async (dir) => {
        // A folder that is gone holds nothing to read.
        const stat = await fs.promises.lstat(path.join(repoPath, dir)).catch(() => null);
        if (stat?.isSymbolicLink()) links.push(`${dir}/`);
      })
    );
  }
  const kept: string[] = [];
  for (const p of paths) {
    if (!links.some((link) => p.startsWith(link))) kept.push(p);
    lastYield = await yieldIfDue(lastYield);
  }
  return kept;
}

const SORT_CHUNK = 2_000;

/**
 * Sorted by path in `localeCompare` order, giving the event loop its turns: one plain sort of the 132,350 paths of a
 * named `runs/` held the thread for 400-520 ms (MCP-ISSUE-141).
 */
async function sortByPath<T extends { path: string }>(items: readonly T[]): Promise<T[]> {
  let lastYield = performance.now();
  let runs: T[][] = [];
  for (let i = 0; i < items.length; i += SORT_CHUNK) {
    runs.push(items.slice(i, i + SORT_CHUNK).sort((a, b) => a.path.localeCompare(b.path)));
    lastYield = await yieldIfDue(lastYield);
  }
  while (runs.length > 1) {
    const merged: T[][] = [];
    for (let i = 0; i < runs.length; i += 2) {
      const a = runs[i];
      const b = runs[i + 1] ?? [];
      const out: T[] = [];
      for (let x = 0, y = 0; x < a.length || y < b.length; ) {
        out.push(y >= b.length || (x < a.length && a[x].path.localeCompare(b[y].path) <= 0) ? a[x++] : b[y++]);
        lastYield = await yieldIfDue(lastYield);
      }
      merged.push(out);
    }
    runs = merged;
  }
  return runs[0] ?? [];
}

export class RegexSearchError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Normalize a string | string[] | undefined option to a clean string[] (drops empties). */
function toArray(value: string | string[] | undefined): string[] {
  if (value == null) return [];
  return (Array.isArray(value) ? value : [value]).map((s) => s.trim()).filter((s) => s.length > 0);
}

/** Char offsets where each line begins, so a match offset maps back to a 1-based line + column. */
function buildLineStarts(content: string): number[] {
  const starts = [0];
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10 /* \n */) starts.push(i + 1);
  }
  return starts;
}

/** Largest line index whose start offset is <= offset (binary search over ascending starts). */
function lineIndexForOffset(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/**
 * Run a regex over a repo's source and return matches with context lines + the enclosing
 * symbol. Reads files from disk (raw content is not persisted in SQLite). Default scope is
 * the graph's indexed files; scanAll reads the non-binary text files on disk — under the prefixes when
 * given, else the files git shows — with the same path/binary/minified/size filters the indexer uses.
 *
 * Matching runs against whole-file content (not line-by-line) so the `s` (dotall) and
 * multi-line patterns behave as written — a pattern spanning a newline matches.
 */
export async function searchRegexImpl(
  store: RegexSearchStore,
  repoId: string,
  opts: RegexSearchOptions
): Promise<RegexSearchResult> {
  const repo = store.getRepository(repoId);
  if (!repo) {
    throw new RegexSearchError("UNKNOWN_REPO", `unknown repoId '${repoId}'. Run index_repository first.`);
  }
  const repoPath = repo.repoPath;

  // Compile once. Flags sanitized to [ims] and `g` forced — identical policy to refactorEngine.
  let regex: RegExp;
  try {
    const flags = `g${(opts.regexFlags ?? "").replace(/[^ims]/g, "")}`;
    regex = new RegExp(opts.pattern, flags);
  } catch (err) {
    throw new RegexSearchError("INVALID_PATTERN", `invalid regex pattern: ${(err as Error).message}`);
  }

  // ISSUE-028: filePathPrefix accepts a string OR string[] (OR-semantics across prefixes), and
  // pathExclude subtracts minimatch globs — so a cross-layer sweep stays one scoped call.
  const prefixes = toArray(opts.filePathPrefix).map((p) => normalizeRelativePath(p).toLowerCase());
  const excludeGlobs = toArray(opts.pathExclude).map((g) => g.replace(/\\/g, "/"));
  const contextLines = opts.contextLines ?? 2;
  const maxFileSize = opts.maxFileSizeBytes ?? MAX_FILE_SIZE_BYTES;

  // Build the candidate file list as repo-relative POSIX paths + a known language (when available).
  let candidates: { path: string; language: string | null }[];
  let gitVisibleOnly = false;
  if (opts.scanAll) {
    // MCP-ISSUE-141: named folders are walked, git-ignored or not; the whole repo is git's own list. Without an
    // answer from git (or an empty one: a folder its parent repo ignores) the whole tree is walked.
    // An empty prefix (`./`) beside a real one keeps the walk, so an ignored folder named there is still searched.
    const visible = prefixes.every((p) => p === "") ? await listGitVisibleFilesAsync(repoPath) : null;
    gitVisibleOnly = visible !== null && visible.length > 0;
    const paths = visible !== null && visible.length > 0 ? await withoutLinkedFolders(repoPath, visible) : await walkFiles(repoPath, prefixes);
    candidates = paths.map((p) => ({ path: p, language: null }));
  } else {
    candidates = store.listIndexedFiles(repoId).map((f) => ({ path: normalizeRelativePath(f.path), language: f.language }));
  }

  const inScope = (f: { path: string; language: string | null }): boolean => {
    // Cheap filters (string compare / equality / regex) run before the costlier minimatch
    // glob match, so the exclude globs only evaluate files that survived the rest.
    if (prefixes.length && !prefixes.some((p) => f.path.toLowerCase().startsWith(p))) return false;
    if (opts.language && f.language !== opts.language) return false;
    if (opts.excludeTests && isTestPath(f.path)) return false;
    // scanAll reads from DISK, so the indexer's exclusions (bin, obj, .vs, lock files, …) are applied here, and
    // (MCP-ISSUE-060) a credentials file must not be greppable on request.
    if (opts.scanAll && (isIgnoredByIndexWalk(f.path) || isExcludedByPath(f.path) || isSecretBearingFile(f.path.split("/").pop() ?? f.path))) return false;
    return !excludeGlobs.some((g) => minimatch(f.path, g, { nocase: true, dot: true }));
  };
  let lastYield = performance.now();
  const scoped: typeof candidates = [];
  for (const f of candidates) {
    if (inScope(f)) scoped.push(f);
    lastYield = await yieldIfDue(lastYield);
  }
  const selected = await sortByPath(scoped);
  const afterPath = opts.afterPath ? normalizeRelativePath(opts.afterPath) : null;
  // Applies to the first in-scope file with or without afterPath: a cut in the FIRST file has no path before it.
  const skipFirstFile = Math.max(0, Math.floor(opts.skipMatches ?? 0));
  const eligibleBeforeAfter = selected.length;
  let skippedPrefix: { path: string; language: string | null }[] = [];
  if (afterPath !== null) {
    const from = selected.findIndex((f) => f.path.localeCompare(afterPath) > 0);
    // Kept (not discarded): a complete resumed call counts the matches in these files for `total` (MCP-ISSUE-117).
    skippedPrefix = selected.splice(0, from < 0 ? selected.length : from);
  }

  const matches: RegexSearchMatch[] = [];
  const filesMode = opts.outputMode === "files";
  const files: RegexSearchFile[] = [];
  let filesScanned = 0;
  let truncationReason: RegexSearchResult["truncationReason"] = null;
  let filesUnscanned = 0;
  let nextAfterPath: string | null = null;
  let nextSkipMatches = 0;
  // Matches consumed in this call's range, skipped ones included (MCP-ISSUE-117 `total`); files mode counts files.
  let rangeMatches = 0;
  const perFileCapFiles: string[] = [];
  const notePerFileCap = (p: string): void => {
    if (perFileCapFiles.length < 20) perFileCapFiles.push(p);
    truncationReason ??= "per_file_cap";
  };

  // A caller-supplied cap applies to every file; otherwise markdown has its own, as in the indexer.
  const capFor = (p: string): number => opts.maxFileSizeBytes ?? (MARKDOWN_FILE.test(p) ? MAX_MARKDOWN_BYTES : maxFileSize);
  const readSelected = readAhead(repoPath, selected, capFor);

  for (let i = 0; i < selected.length; i++) {
    const file = selected[i];
    const stopReason = (filesMode ? files.length : matches.length) >= opts.limit ? "limit_reached" : filesScanned >= MAX_FILES_SCANNED ? "files_cap_reached" : null;
    if (stopReason) {
      truncationReason = stopReason;
      filesUnscanned = selected.length - i;
      nextAfterPath = i > 0 ? selected[i - 1].path : afterPath;
      break;
    }

    const content = await readSelected(i);
    lastYield = await yieldIfDue(lastYield);
    if (content === null) continue;
    filesScanned++;
    if (filesMode) {
      regex.lastIndex = 0;
      let count = 0;
      let firstIdx = -1;
      let fm: RegExpExecArray | null;
      // One past the cap, so a file with exactly PER_FILE_MATCH_CAP matches is not reported as capped.
      while (count <= PER_FILE_MATCH_CAP && (fm = regex.exec(content)) !== null) {
        if (firstIdx < 0) firstIdx = fm.index;
        count++;
        if (fm.index === regex.lastIndex) regex.lastIndex++;
      }
      if (count > PER_FILE_MATCH_CAP) {
        notePerFileCap(file.path);
        count = PER_FILE_MATCH_CAP;
      }
      if (count > 0) {
        files.push({ filePath: file.path, matchCount: count, firstLine: lineIndexForOffset(buildLineStarts(content), firstIdx) + 1, language: file.language });
      }
      continue;
    }
    const lines = content.split(/\r?\n/);
    const lineStarts = buildLineStarts(content);
    // One findSymbolAtLine query per distinct line, not per match (multiple matches share a line).
    const symbolByLine = new Map<number, SymbolRecord | null>();
    // Matches of this file consumed so far, skipped ones included: the per-file cap and the resume cursor count them all.
    let seen = 0;
    const skip = i === 0 ? skipFirstFile : 0;

    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(content)) !== null) {
      if (seen < skip) {
        seen++;
        rangeMatches++;
        if (m.index === regex.lastIndex) regex.lastIndex++;
        continue;
      }
      if (matches.length >= opts.limit) {
        truncationReason = "limit_reached";
        // Cut inside this file: resume at it, after the matches already returned.
        filesUnscanned = selected.length - i - 1;
        nextAfterPath = i > 0 ? selected[i - 1].path : afterPath;
        nextSkipMatches = seen;
        break;
      }
      if (seen >= PER_FILE_MATCH_CAP) {
        notePerFileCap(file.path);
        break;
      }

      const startIdx = m.index;
      const startLine = lineIndexForOffset(lineStarts, startIdx);
      const endLine = m[0].length > 0 ? lineIndexForOffset(lineStarts, startIdx + m[0].length - 1) : startLine;
      const lineNumber = startLine + 1;

      let enclosing = symbolByLine.get(lineNumber);
      if (enclosing === undefined) {
        enclosing = store.findSymbolAtLine(repoId, file.path, lineNumber);
        symbolByLine.set(lineNumber, enclosing);
      }

      matches.push({
        filePath: file.path,
        line: lineNumber,
        column: startIdx - lineStarts[startLine] + 1,
        matchText: m[0],
        beforeContext: lines.slice(Math.max(0, startLine - contextLines), startLine),
        afterContext: lines.slice(endLine + 1, Math.min(lines.length, endLine + 1 + contextLines)),
        enclosingSymbol: enclosing
          ? { symbolId: enclosing.symbolId, name: enclosing.name, kind: enclosing.kind }
          : null,
        language: file.language
      });
      seen++;
      rangeMatches++;

      // Guard against zero-width matches looping forever (e.g. pattern `a*` or `^` with m flag).
      if (m.index === regex.lastIndex) regex.lastIndex++;
    }
    if (nextSkipMatches > 0) break;
  }

  // MCP-ISSUE-117: an exact total only when nothing was capped. A resumed complete call also counts the files
  // before the resume point (a bare count, no context built), so the last page agrees with one uncapped call.
  const truncated = truncationReason !== null;
  const counted = filesMode ? files.length : rangeMatches;
  let total: number | undefined;
  let totalLowerBound: number | undefined;
  if (truncated) {
    totalLowerBound = counted;
  } else {
    let prefixCount = 0;
    let prefixCapped = false;
    const readPrefix = readAhead(repoPath, skippedPrefix, capFor);
    for (let j = 0; j < skippedPrefix.length; j++) {
      const text = await readPrefix(j);
      lastYield = await yieldIfDue(lastYield);
      if (text === null) continue;
      regex.lastIndex = 0;
      let n = 0;
      let pm: RegExpExecArray | null;
      while (n <= PER_FILE_MATCH_CAP && (pm = regex.exec(text)) !== null) {
        n++;
        if (pm.index === regex.lastIndex) regex.lastIndex++;
      }
      if (n > PER_FILE_MATCH_CAP) {
        prefixCapped = true;
        n = PER_FILE_MATCH_CAP;
      }
      prefixCount += filesMode ? (n > 0 ? 1 : 0) : n;
    }
    if (prefixCapped) totalLowerBound = prefixCount + counted;
    else total = prefixCount + counted;
  }

  return {
    matches,
    ...(filesMode && { files }),
    filesScanned,
    // MCP-ISSUE-058(a): how many files were IN SCOPE, so a caller can tell "absent" from "not looked
    // at". `count: 0, filesScanned: 5000` on a 7528-file repo was read as "the symbol does not exist
    // in that repo" — it meant 2528 files were never opened.
    filesEligible: selected.length,
    truncated,
    truncationReason,
    filesUnscanned,
    nextAfterPath,
    nextSkipMatches,
    afterPathRemovedAll: afterPath !== null && eligibleBeforeAfter > 0 && selected.length === 0,
    gitVisibleOnly,
    perFileCapFiles,
    ...(total !== undefined && { total }),
    ...(totalLowerBound !== undefined && { totalLowerBound })
  };
}
