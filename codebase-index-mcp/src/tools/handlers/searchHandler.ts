import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import {
  parseGitBlamePorcelain,
  redactEmail,
  getRepoStalenessAsync,
  buildStaleWarning
} from "../../services/git/gitHelpers.js";
import { runGit } from "../../services/git/gitHelpers.js";
import { resolveResponseProfile } from "../../middleware/responseFormatter.js";
import { formatChangeContextPayload, buildIndexMeta } from "./impactHandler.js";
import { readSymbolSourceSpan } from "../../services/refactor/refactorUtils.js";
import { buildCoverageBlock } from "../../middleware/coverage.js";
import { isTestPath } from "../../services/indexing/fileFilter.js";
import { RegexSearchError } from "../../services/search/regexSearch.js";
import type { HandlerContext } from "./handlerContext.js";
import type { SqlDefinitionInfo } from "../../services/graph/sqlDefinitions.js";

/**
 * ISSUE-019 — A multi-word / natural-language query under strategy='name' returns 0
 * (name-search matches the whole string, not tokens). Auto-route such queries to
 * 'intent' so the agent doesn't waste a call rediscovering the right strategy.
 * Single-token identifier searches (no whitespace) keep strategy='name' exactly.
 */
function isMultiWordQuery(query: string): boolean {
  return query.trim().split(/\s+/).filter(Boolean).length > 1;
}

// ── search_symbols ────────────────────────────────────────────────────────────

export async function handleSearchSymbols(
  args: {
    query: string;
    repoId?: string;
    language?: string;
    kind?: string;
    filePath?: string;
    strategy: "name" | "intent";
    limit: number;
    compact: boolean;
    profile: string;
    ranked: boolean;
    excludeTests: boolean;
  },
  ctx: HandlerContext
): Promise<CallToolResult> {
  const { store } = ctx;
  const profile = resolveResponseProfile(args.profile as Parameters<typeof resolveResponseProfile>[0], args.compact);

  // ISSUE-019: auto-route a multi-word query issued under strategy='name' to 'intent'.
  const autoRouted = args.strategy === "name" && isMultiWordQuery(args.query);
  const strategyUsed: "name" | "intent" = autoRouted ? "intent" : args.strategy;

  if (args.ranked) {
    const candidates = store.getSymbolCandidates(args.repoId ?? null, args.query, args.limit, strategyUsed, {
      kind: args.kind ?? null,
      language: args.language ?? null,
      filePath: args.filePath ?? null,
      excludeTests: args.excludeTests
    });
    const coverage = buildCoverageBlock({ resultCount: candidates.length, kind: "search", query: args.query });
    const rankedCap = candidates.length >= args.limit ? { complete: false, limitHint: buildLimitHint(args.limit, maxResultLimit(ctx), null) } : {};
    const base = { query: args.query, strategy: strategyUsed, autoRouted: autoRouted || undefined, count: candidates.length, ...rankedCap, candidates };
    return ctx.asText(profile === "nano" ? { ...base, coverage: coverage.confidence } : { ...base, coverage }, profile);
  }

  let resultsRaw = store.searchSymbols(
    args.query,
    args.repoId ?? null,
    args.language ?? null,
    args.kind ?? null,
    args.filePath ?? null,
    args.limit,
    strategyUsed
  );
  // MCP-ISSUE-132: vector near-neighbours for a near-miss name come from the vector-search worker, never from a KNN
  // on this thread (0.3-2.9 s per scan blocked every session). A neighbour list that did not arrive within the budget
  // is reported (`paddingSkipped` + a coverage gap), never silently dropped.
  let paddingSkipped: keyof typeof PADDING_SKIP_REASON | undefined;
  const padRepoId = args.repoId ?? null;
  if (store.needsVectorPadding(resultsRaw.length, padRepoId)) {
    const outcome = ctx.vectorSearch
      ? await ctx.vectorSearch(padRepoId, args.query, args.limit)
      : { skipped: "unavailable" as const };
    if ("rows" in outcome) resultsRaw = store.appendVectorNeighbours(resultsRaw, padRepoId, outcome.rows, args.limit);
    else paddingSkipped = outcome.skipped;
  }
  const filtered = args.excludeTests ? resultsRaw.filter((s) => !isTestPath(s.filePath)) : resultsRaw;
  // Release B.1 (wec.aria acceptance): vector near-neighbours padded a name query to `limit` — 49 of 50
  // rows fuzzy for one exact, unique name — and agents read row 2 onwards as matches. Rows that match
  // by name are the answer; near-neighbours go in `nearby`, at most five, never mixed in. When nothing
  // matches by name, `symbols` is empty and `nearby` is all there is (coverage says "not found").
  // Release I3: a SQL definition row says whether it is the current definition of its name and where
  // else the name is defined (references bind to the current one only).
  const sqlInfo = new Map<string, SqlDefinitionInfo>();
  const sqlRowsByRepo = new Map<string, string[]>();
  for (const s of filtered) {
    if (!s.kind.startsWith("sql_") || s.matchType === "fuzzy") continue;
    sqlRowsByRepo.set(s.repoId, [...(sqlRowsByRepo.get(s.repoId) ?? []), s.symbolId]);
  }
  for (const [repoId, ids] of sqlRowsByRepo) {
    for (const [id, info] of ctx.store.getSqlDefinitionInfo(repoId, ids)) sqlInfo.set(id, info);
  }
  const results = filtered
    .filter((s) => s.matchType !== "fuzzy")
    .map((s) => {
      const info = sqlInfo.get(s.symbolId);
      return info ? { ...s, sqlDefinition: info } : s;
    });
  const nearbyRaw = filtered.filter((s) => s.matchType === "fuzzy").slice(0, NEARBY_MAX);
  // IX-C: the store stops at `limit` rows; when name matches alone fill it, more may exist. Near-neighbour
  // padding up to `limit` does not count — it is appended after every name match.
  const cap =
    resultsRaw.filter((s) => s.matchType !== "fuzzy").length >= args.limit
      ? { complete: false, limitHint: buildLimitHint(args.limit, maxResultLimit(ctx), null) }
      : {};
  const suggestions = results.length === 0 ? store.getSearchSuggestions(args.query, args.repoId ?? null, 5) : [];
  // When name-search still comes back empty, point the agent at the intent path explicitly.
  const suggestion =
    results.length === 0 && strategyUsed === "name"
      ? "no results under strategy='name'; retry with strategy='intent' (multi-word/natural-language queries) or check filters."
      : undefined;
  const staleness = args.repoId ? await getRepoStalenessAsync(args.repoId, store) : null; // MCP-ISSUE-134: HEAD read off the server thread
  const coverage = buildCoverageBlock({ resultCount: results.length, kind: "search", query: args.query });

  // MCP-ISSUE-058(b): a result set that is ENTIRELY vector near-neighbours is not an answer to a name
  // query — it is a list of things that sound similar. The filed case returned 50 such rows for a
  // symbol that does not exist in the repo, at confidence "high" with no gap noted. Say it plainly,
  // and never claim "high" for a set with no index match in it.
  if (results.length === 0 && nearbyRaw.length > 0) {
    coverage.confidence = "low";
    coverage.knownGaps = [
      `no symbol matched '${args.query}' by name — the ${String(nearbyRaw.length)} row(s) in \`nearby\` are vector near-neighbours and may share no name token with the query. Treat this as "not found, here is what is nearby".`,
      ...coverage.knownGaps
    ];
    coverage.suggestFallback ??= `confirm with search_regex(pattern:"${args.query}") before concluding the symbol exists.`;
  }

  // MCP-ISSUE-060: `symbolId` at EVERY profile. `compact` is the documented default and this is the
  // documented first step, but the row it returned carried no id — while `get_call_chain`,
  // `get_dependency_graph` and `trace_execution_flow` all require one. The golden path could not feed
  // its own second step without either bumping the profile or spending a second call to re-find the
  // symbol by name. It is 24 hex characters per row.
  const row = (s: (typeof results)[number]): Record<string, unknown> => ({
    symbolId: s.symbolId,
    name: s.name,
    kind: s.kind,
    filePath: s.filePath,
    line: s.line,
    ...(s.matchType ? { matchType: s.matchType } : {}),
    ...("sqlDefinition" in s && s.sqlDefinition ? { sqlDefinition: s.sqlDefinition } : {})
  });

  const skipped = paddingSkipped ? { paddingSkipped } : {};
  const nearby = { ...(nearbyRaw.length > 0 ? { nearby: nearbyRaw.map(row) } : {}), ...skipped };
  if (paddingSkipped) {
    coverage.knownGaps = [
      `vector near-neighbours (nearby) were not searched: ${PADDING_SKIP_REASON[paddingSkipped]}. Name matches are complete; repeat the call for the near-miss list.`,
      ...coverage.knownGaps
    ];
  }

  if (profile === "nano") {
    const topSymbols = results.slice(0, 10).map(row);
    return ctx.asText({ query: args.query, strategy: strategyUsed, autoRouted: autoRouted || undefined, count: results.length, ...cap, topSymbols, hasMore: results.length > topSymbols.length, ...nearby, suggestions: suggestions.slice(0, 3), suggestion, isStale: staleness?.isStale ?? null, coverage: coverage.knownGaps.length > 0 ? coverage : coverage.confidence }, profile);
  }

  if (profile === "compact") {
    return ctx.asText({ query: args.query, strategy: strategyUsed, autoRouted: autoRouted || undefined, count: results.length, ...cap, symbols: results.map(row), ...nearby, suggestions, suggestion, staleness, coverage }, profile);
  }

  if (profile === "verbose") {
    return ctx.asText({ query: args.query, strategy: strategyUsed, autoRouted: autoRouted || undefined, count: results.length, ...cap, symbols: results, ...(nearbyRaw.length > 0 && { nearby: nearbyRaw }), ...skipped, suggestions, suggestion, staleness, coverage, summary: { repoFilter: args.repoId ?? null, languageFilter: args.language ?? null, kindFilter: args.kind ?? null, filePathFilter: args.filePath ?? null } }, profile);
  }

  return ctx.asText({ query: args.query, strategy: strategyUsed, autoRouted: autoRouted || undefined, count: results.length, ...cap, symbols: results, ...(nearbyRaw.length > 0 && { nearby: nearbyRaw }), ...skipped, suggestions, suggestion, staleness, coverage }, profile);
}

/** MCP-ISSUE-132: why `search_symbols` answered without its vector near-neighbours. */
const PADDING_SKIP_REASON = {
  budget: "the vector search did not answer within its wait budget (it finishes in the background and is memoized)",
  queue: "too many vector searches were already outstanding",
  "worker-error": "the vector-search worker failed (it crashed, or sqlite-vec did not load in it)",
  unavailable: "no vector-search worker in this context"
} as const;

/**
 * IX-C: what a caller whose own `limit` cut the answer should do next — wec.aria fell back to grep 55 times
 * after hitting a limit it had set itself. Present only when the caller's limit was hit.
 */
export function buildLimitHint(limit: number, maxLimit: number | undefined, filesMode: boolean | null): string {
  const raise =
    maxLimit === undefined
      ? `raise limit (now ${String(limit)})`
      : limit < maxLimit
        ? `raise limit (now ${String(limit)}, max ${String(maxLimit)})`
        : `limit is at its max (${String(maxLimit)})`;
  const alt = filesMode === false ? `, or use outputMode:"files" for one row per file` : "";
  return `the answer reached your limit, so more may exist: ${raise}${alt}, or narrow the scope.`;
}

/** The server's result-limit ceiling; undefined in a bare handler context (unit tests build one without constants). */
function maxResultLimit(ctx: HandlerContext): number | undefined {
  return (ctx.constants as HandlerContext["constants"] | undefined)?.MAX_RESULT_LIMIT;
}

/** How many vector near-neighbours a name query returns beside (never inside) its matches. */
const NEARBY_MAX = 5;

// ── search_literals ───────────────────────────────────────────────────────────
// ISSUE-023 — search string-literal content ({ value, file, line, enclosingSymbol })
// so user-facing-text audits (notification titles, error messages, log templates,
// i18n sweeps) are one MCP call instead of grep + full-file reads.

export async function handleSearchLiterals(
  args: { repoId: string; query: string; filePath?: string; limit: number; excludeTests: boolean; profile: string },
  ctx: HandlerContext
): Promise<CallToolResult> {
  const { store } = ctx;
  const profile = resolveResponseProfile(args.profile as Parameters<typeof resolveResponseProfile>[0]);
  const resultsRaw = store.searchLiterals(args.repoId, args.query, args.limit, args.filePath ?? null);
  // MCP-ISSUE-049: post-filter, matching how search_symbols/search_regex apply the same flag.
  const results = args.excludeTests ? resultsRaw.filter((r) => !isTestPath(r.filePath)) : resultsRaw;
  const staleWarning = await buildStaleWarning(args.repoId, store, "literal lines may be off vs current HEAD — re-index for exact positions.");
  const coverage = buildCoverageBlock({ resultCount: results.length, kind: "search", query: args.query });

  if (profile === "nano") {
    const top = results.slice(0, 10).map((r) => ({ value: r.value, filePath: r.filePath, line: r.line }));
    return ctx.asText({ query: args.query, count: results.length, literals: top, hasMore: results.length > top.length, coverage: coverage.confidence }, profile);
  }

  return ctx.asText(
    {
      query: args.query,
      count: results.length,
      literals: results.map((r) => ({
        value: r.value,
        filePath: r.filePath,
        line: r.line,
        kind: r.kind,
        enclosingSymbol: r.enclosingSymbol
      })),
      coverage,
      ...(staleWarning && { staleWarning })
    },
    profile
  );
}

// ── search_regex ──────────────────────────────────────────────────────────────
// Run a regex over repo source (read from disk) and return matches with context lines +
// the enclosing symbol. A first-class grep-by-pattern lane so agents stay MCP-first
// instead of falling back to baseline grep/read for arbitrary text searches.

/** MCP-ISSUE-100: the one sentence a partial search_regex answer must carry. */
function buildRegexTruncationWarning(
  r: { truncationReason: string | null; filesScanned: number; filesUnscanned: number; nextAfterPath: string | null; nextSkipMatches: number; perFileCapFiles: string[] },
  filesMode: boolean,
  maxLimit: number | undefined
): string {
  const parts: string[] = [];
  if (r.truncationReason === "limit_reached" || r.truncationReason === "files_cap_reached") {
    parts.push(
      `PARTIAL: stopped at the ${r.truncationReason === "limit_reached" ? "limit" : "scan cap"} — ${String(r.filesScanned)} file(s) scanned, ${String(r.filesUnscanned)} NOT searched; absence of a match is not proven.`
    );
  }
  if (r.perFileCapFiles.length > 0) {
    parts.push(`per-file match cap hit in ${String(r.perFileCapFiles.length)} file(s) (e.g. ${r.perFileCapFiles[0]}): further matches there are not returned.`);
  }
  const stoppedEarly = r.truncationReason === "limit_reached" || r.truncationReason === "files_cap_reached";
  const remedy: string[] = [];
  if (stoppedEarly) {
    remedy.push(maxLimit === undefined ? `raise limit` : `raise limit (max ${String(maxLimit)})`, ...(filesMode ? [] : [`outputMode:"files"`]), `narrow scope (filePathPrefix / language / pathExclude)`);
    if (r.nextAfterPath !== null || r.nextSkipMatches > 0) {
      remedy.push(
        `resume with ${r.nextAfterPath !== null ? `afterPath:"${r.nextAfterPath}"` : "no afterPath"}${r.nextSkipMatches > 0 ? `, skipMatches:${String(r.nextSkipMatches)}` : ""}`
      );
    }
  }
  if (r.perFileCapFiles.length > 0) {
    // The per-file cap is fixed: a larger limit does not lift it.
    remedy.push(`for the per-file cap, narrow the pattern or search that file alone (filePathPrefix) — raising limit does not lift it`);
  }
  parts.push(`Remedy: ${remedy.join("; ")}.`);
  return parts.join(" ");
}

export async function handleSearchRegex(
  args: {
    repoId: string;
    pattern: string;
    regexFlags?: string;
    filePathPrefix?: string | string[];
    pathExclude?: string | string[];
    language?: string;
    excludeTests: boolean;
    scanAll: boolean;
    contextLines: number;
    limit: number;
    outputMode?: "matches" | "files";
    afterPath?: string;
    skipMatches?: number;
    profile: string;
  },
  ctx: HandlerContext
): Promise<CallToolResult> {
  const { store } = ctx;
  const profile = resolveResponseProfile(args.profile as Parameters<typeof resolveResponseProfile>[0]);

  let result;
  try {
    result = await store.searchRegex(args.repoId, {
      pattern: args.pattern,
      regexFlags: args.regexFlags,
      filePathPrefix: args.filePathPrefix,
      pathExclude: args.pathExclude,
      language: args.language,
      excludeTests: args.excludeTests,
      scanAll: args.scanAll,
      contextLines: args.contextLines,
      limit: args.limit,
      outputMode: args.outputMode,
      afterPath: args.afterPath,
      skipMatches: args.skipMatches
    });
  } catch (err) {
    const e = err as RegexSearchError;
    if (e?.code === "INVALID_PATTERN" || e?.code === "UNKNOWN_REPO") {
      throw new McpError(ErrorCode.InvalidParams, `search_regex: ${e.message}`);
    }
    throw err;
  }

  const { matches, filesScanned, filesEligible, truncated, truncationReason, filesUnscanned, nextAfterPath, nextSkipMatches } = result;
  const staleWarning = await buildStaleWarning(args.repoId, store, "match lines/text are read live from disk and are current; only enclosingSymbol is resolved from the index and may be off — re-index for accurate enclosing symbols.");
  const coverage = buildCoverageBlock({ resultCount: result.files ? result.files.length : matches.length, kind: "search", query: args.pattern, truncated });
  // MCP-ISSUE-058(a): a capped scan that found nothing is NOT "absent" — say so, in words, naming the
  // number of files never opened. The generic 0-results gap ("wrong strategy, too-narrow filter, or a
  // stale index") actively misled here, because none of those was the cause.
  const unscanned = filesUnscanned;
  if (truncationReason === "files_cap_reached" && unscanned > 0) {
    coverage.knownGaps = [
      `scan cap reached: ${String(filesScanned)} of ${String(filesEligible)} in-scope file(s) were read, ${String(unscanned)} were NOT searched. ` +
        (matches.length === 0
          ? "A count of 0 here does not mean the pattern is absent from the repo."
          : "There may be further matches in the unscanned files."),
      ...coverage.knownGaps
    ];
    if (coverage.confidence === "high") coverage.confidence = "medium";
    coverage.suggestFallback ??= "narrow the scope with filePathPrefix / language / pathExclude so the whole candidate set fits under the cap.";
  }
  // MCP-ISSUE-141: an answer from git's own list must not read as "absent everywhere".
  if (result.gitVisibleOnly) {
    coverage.knownGaps = [
      ...coverage.knownGaps,
      "git-ignored files and nested repositories were not searched; name their folder in filePathPrefix to search them, except build, vendor, asset and log folders (dist, node_modules, public, logs, ...), which scanAll never reads."
    ];
  }
  // MCP-ISSUE-100: ANY cap (match limit, scan cap, per-file cap) makes the answer partial, and every profile
  // says so — complete / warning / nextAfterPath survive nano, which drops most other fields.
  const truncation = truncated
    ? {
        truncationReason,
        filesEligible,
        filesUnscanned: unscanned,
        ...(result.perFileCapFiles.length > 0 && { perFileCapFiles: result.perFileCapFiles }),
        ...(nextAfterPath !== null && { nextAfterPath }),
        ...(nextSkipMatches > 0 && { nextSkipMatches })
      }
    : {};
  // MCP-ISSUE-100: an afterPath past every in-scope file searched nothing — say so instead of "complete, 0 results".
  const resumeEcho = { ...(args.afterPath ? { afterPath: args.afterPath } : {}), ...(args.skipMatches ? { skipMatches: args.skipMatches } : {}) };
  // MCP-ISSUE-117: `truncated` is on EVERY response (it was only present when true), and so is the count: `total` exact
  // when the scan finished, `totalLowerBound` when a cap cut it. A resumed complete call's total covers the pages before it.
  const completeness = {
    complete: !truncated,
    truncated,
    ...(result.total !== undefined && { total: result.total }),
    ...(result.totalLowerBound !== undefined && { totalLowerBound: result.totalLowerBound }),
    ...resumeEcho,
    ...(truncationReason === "limit_reached" && { limitHint: buildLimitHint(args.limit, maxResultLimit(ctx), args.outputMode === "files") }),
    ...(truncated
      ? { warning: buildRegexTruncationWarning(result, args.outputMode === "files", maxResultLimit(ctx)) }
      : result.afterPathRemovedAll
        ? { warning: `afterPath "${args.afterPath ?? ""}" sorts after every in-scope file: nothing was searched. Check it is the nextAfterPath of a truncated response.` }
        : {})
  };

  if (result.files) {
    const files = profile === "nano" ? result.files.map((f) => ({ filePath: f.filePath, matchCount: f.matchCount })) : result.files;
    return ctx.asText(
      {
        pattern: args.pattern, outputMode: "files", fileCount: files.length, filesScanned, files, ...completeness, ...truncation,
        coverage: profile === "nano" && coverage.knownGaps.length === 0 ? coverage.confidence : coverage,
        ...(staleWarning && { staleWarning })
      },
      profile
    );
  }

  if (profile === "nano") {
    const top = matches.slice(0, 10).map((m) => ({ filePath: m.filePath, line: m.line, matchText: m.matchText }));
    return ctx.asText(
      {
        pattern: args.pattern, count: matches.length, filesScanned, matches: top, hasMore: matches.length > top.length, ...completeness, ...truncation,
        // MCP-ISSUE-058(a): nano collapses coverage to a bare confidence string, which threw the gap
        // text away exactly when it mattered most. Keep the full block whenever there is a gap.
        coverage: coverage.knownGaps.length > 0 ? coverage : coverage.confidence
      },
      profile
    );
  }

  if (profile === "compact") {
    return ctx.asText(
      {
        pattern: args.pattern,
        count: matches.length,
        filesScanned,
        ...completeness,
        matches: matches.map((m) => ({
          filePath: m.filePath,
          line: m.line,
          matchText: m.matchText,
          // ISSUE-027: honor contextLines in compact too — the window is already computed,
          // so triage no longer needs a follow-up get_symbol_source per hit.
          ...(args.contextLines > 0 && { beforeContext: m.beforeContext, afterContext: m.afterContext }),
          enclosingSymbol: m.enclosingSymbol
        })),
        ...truncation,
        coverage,
        ...(staleWarning && { staleWarning })
      },
      profile
    );
  }

  // standard / verbose: full context lines, column, language
  return ctx.asText(
    {
      pattern: args.pattern,
      count: matches.length,
      filesScanned,
      ...completeness,
      matches,
      ...truncation,
      coverage,
      ...(staleWarning && { staleWarning })
    },
    profile
  );
}

// ── find_symbol_at_line ───────────────────────────────────────────────────────

export function handleFindSymbolAtLine(
  args: { repoId: string; filePath: string; line: number; profile: string },
  ctx: HandlerContext
): CallToolResult {
  const profile = resolveResponseProfile(args.profile as Parameters<typeof resolveResponseProfile>[0]);
  const symbol = ctx.store.findSymbolAtLine(args.repoId, args.filePath, args.line);
  return ctx.asText({ repoId: args.repoId, filePath: args.filePath, line: args.line, symbol }, profile);
}

// ── get_symbol_detail ─────────────────────────────────────────────────────────

export function handleGetSymbolDetail(
  args: { repoId: string; symbolId: string; limit: number; excludeTests: boolean; profile: string },
  ctx: HandlerContext
): CallToolResult {
  const profile = resolveResponseProfile(args.profile as Parameters<typeof resolveResponseProfile>[0]);
  // MCP-ISSUE-056: filter the FAR end of each edge — outgoing by target, incoming by source — and do
  // it in the query, so `limit` is not spent on rows that are about to be discarded.
  const detail = ctx.store.getSymbolDetail(args.repoId, args.symbolId, args.limit, args.excludeTests);
  // Release I3: current-vs-superseded and `alsoDefinedAt` for a SQL definition defined at several sites.
  const sqlDefinition = detail.symbol?.kind.startsWith("sql_") ? ctx.store.getSqlDefinitionInfo(args.repoId, [args.symbolId]).get(args.symbolId) : undefined;
  return ctx.asText(sqlDefinition ? { ...detail, sqlDefinition } : detail, profile);
}

// ── get_symbol_context_pack ───────────────────────────────────────────────────

export function handleGetSymbolContextPack(
  args: {
    repoId: string;
    name: string;
    callerDepth: number;
    calleeDepth: number;
    limit: number;
    excludeTests: boolean;
    profile: string;
  },
  ctx: HandlerContext
): CallToolResult {
  const { store } = ctx;
  const profile = resolveResponseProfile(args.profile as Parameters<typeof resolveResponseProfile>[0]);

  // MCP-ISSUE-049: 5 of 6 callers were test files in the filed case. `getSymbolCandidates` already
  // honours the flag; the caller/callee lists are graph reads that do not, so they are filtered here.
  const candidates = store.getSymbolCandidates(args.repoId, args.name, args.limit, "name", { excludeTests: args.excludeTests });
  const contextRaw = store.getContextByName(args.repoId, args.name, args.limit, args.excludeTests === true);
  const context = args.excludeTests
    ? {
        ...contextRaw,
        callers: contextRaw.callers.filter((x) => !isTestPath(x.callerFile)),
        callees: contextRaw.callees.filter((x) => !isTestPath(x.calleeFile ?? "")),
        importedByFiles: contextRaw.importedByFiles.filter((f) => !isTestPath(f))
      }
    : contextRaw;
  const selectedSymbolId = context.symbol?.symbolId ?? candidates[0]?.symbolId ?? null;
  const changeRaw = selectedSymbolId ? store.getChangeContext(args.repoId, selectedSymbolId, args.callerDepth, args.calleeDepth, args.limit) : null;
  const change =
    changeRaw && args.excludeTests
      ? {
          ...changeRaw,
          callers: changeRaw.callers.filter((x) => !isTestPath(x.fromFilePath ?? "")),
          callees: changeRaw.callees.filter((x) => !isTestPath(x.toFilePath ?? "")),
          typeDeps: changeRaw.typeDeps.filter((x) => !isTestPath(x.toFilePath ?? ""))
        }
      : changeRaw;

  // ISSUE-021: uniform coverage signal so the CLAUDE.md fallback gate applies here too.
  const coverage = buildCoverageBlock({
    resultCount: candidates.length,
    expectedNonZero: true,
    kind: "context_pack",
    query: args.name,
    graphHealth: change?.graphHealth,
    reliabilitySummary: change?.reliabilitySummary
  });

  if (profile === "nano") {
    const topCandidates = candidates.slice(0, 5).map((x) => ({ name: x.name, kind: x.kind, filePath: x.filePath, score: x.score }));
    return ctx.asText({ queryName: args.name, selectedSymbol: context.symbol ? { name: context.symbol.name, kind: context.symbol.kind, filePath: context.symbol.filePath } : null, candidateCount: candidates.length, topCandidates, callerCount: context.callers.length, calleeCount: context.callees.length, importerCount: context.importedByFiles.length, change: change ? formatChangeContextPayload(change, "nano") : null, coverage: coverage.confidence }, profile);
  }

  if (profile === "compact") {
    return ctx.asText({ queryName: args.name, selectedSymbol: context.symbol ? { symbolId: context.symbol.symbolId, name: context.symbol.name, kind: context.symbol.kind, filePath: context.symbol.filePath, line: context.symbol.line } : null, candidates: candidates.map((x) => ({ symbolId: x.symbolId, name: x.name, kind: x.kind, filePath: x.filePath, line: x.line, score: x.score, confidence: x.confidence })), context: { callers: context.callers.map((x) => ({ callerName: x.callerName, callerFile: x.callerFile, callerLine: x.callerLine, ...(x.via ? { via: x.via } : {}) })), callees: context.callees.map((x) => ({ calleeName: x.calleeName, calleeFile: x.calleeFile, calleeLine: x.calleeLine })), importedByFiles: context.importedByFiles }, change: change ? formatChangeContextPayload(change, "compact") : null, coverage, indexMeta: buildIndexMeta(store, args.repoId) }, profile);
  }

  if (profile === "verbose") {
    return ctx.asText({ queryName: args.name, selectedSymbolId, candidates, context, change, coverage, summary: { candidateCount: candidates.length, contextMatchedCount: context.allMatchedSymbols.length, hasChangeContext: change != null }, indexMeta: buildIndexMeta(store, args.repoId) }, profile);
  }

  return ctx.asText({ queryName: args.name, selectedSymbolId, candidates, context, change, coverage, indexMeta: buildIndexMeta(store, args.repoId) }, profile);
}

// ── get_symbol_blame ──────────────────────────────────────────────────────────

export function handleGetSymbolBlame(
  args: { repoId: string; symbolId?: string; name?: string; redactEmail: boolean; profile: string },
  ctx: HandlerContext
): CallToolResult {
  const { store } = ctx;
  const profile = resolveResponseProfile(args.profile as Parameters<typeof resolveResponseProfile>[0]);

  let symbolId = args.symbolId;
  if (!symbolId && args.name) {
    const candidates = store.searchSymbols(args.name, args.repoId, null, null, null, 1, "name");
    symbolId = candidates[0]?.symbolId;
  }
  if (!symbolId) throw new McpError(ErrorCode.InvalidParams, "get_symbol_blame: symbol not found. Provide symbolId or a resolvable name.");

  const symbol = store.getSymbolDetail(args.repoId, symbolId, 1).symbol;
  if (!symbol) throw new McpError(ErrorCode.InvalidParams, `get_symbol_blame: symbol '${symbolId}' not found in repo '${args.repoId}'.`);

  const repo = store.getRepository(args.repoId);
  if (!repo) throw new McpError(ErrorCode.InvalidParams, `get_symbol_blame: unknown repoId '${args.repoId}'. Run index_repository first.`);

  let blameRaw: string;
  try {
    blameRaw = runGit(repo.repoPath, ["blame", "-L", `${symbol.line},${symbol.line}`, "--porcelain", "--", symbol.filePath.replace(/\\/g, "/")]);
  } catch {
    throw new McpError(ErrorCode.InvalidRequest, `get_symbol_blame: unable to run git blame for ${symbol.filePath}:${symbol.line}`);
  }

  const parsed = parseGitBlamePorcelain(blameRaw);
  const authorMail = args.redactEmail ? redactEmail(parsed.authorMail) : parsed.authorMail;

  if (profile === "nano") {
    return ctx.asText({ repoId: args.repoId, symbol: { symbolId: symbol.symbolId, name: symbol.name, filePath: symbol.filePath, line: symbol.line }, commit: parsed.commit, author: parsed.author, summary: parsed.summary }, profile);
  }

  return ctx.asText({ repoId: args.repoId, symbol, blame: { commit: parsed.commit, author: parsed.author, authorMail, authorTime: parsed.authorTime, summary: parsed.summary } }, profile);
}

// ── get_symbol_source ───────────────────────────────────────────────────────────

/**
 * IX-C: the repo a bare symbolId lives in. A symbolId is a hash (makeSymbolId) that names no repo, so
 * get_symbol_source without `repoId` looks it up across the registered repos: one holder answers, none is
 * the not-found error, several is an ambiguity error naming them (sorted, so the message is deterministic).
 * `tools/index.ts` calls this before the repoId guard and the freshness gate see the input.
 */
export function resolveSymbolRepoId(store: Pick<HandlerContext["store"], "findRepoIdsForSymbol">, symbolId: string): string {
  const repoIds = store.findRepoIdsForSymbol(symbolId);
  if (repoIds.length === 1) return repoIds[0];
  if (repoIds.length === 0) {
    throw new McpError(ErrorCode.InvalidParams, `get_symbol_source: symbol '${symbolId}' not found in any indexed repo. Pass repoId, or re-find it with search_symbols.`);
  }
  throw new McpError(
    ErrorCode.InvalidParams,
    `get_symbol_source: symbol '${symbolId}' is in ${String(repoIds.length)} indexed repos (${repoIds.join(", ")}); pass repoId to choose one.`
  );
}

export async function handleGetSymbolSource(
  input: { repoId?: string; symbolId?: string; name?: string; contextLines: number; maxLines: number; profile: string },
  ctx: HandlerContext
): Promise<CallToolResult> {
  const { store } = ctx;
  const profile = resolveResponseProfile(input.profile as Parameters<typeof resolveResponseProfile>[0]);
  // The schema guarantees repoId or symbolId; tools/index.ts has normally resolved repoId already.
  const repoId = input.repoId ?? resolveSymbolRepoId(store, input.symbolId ?? "");
  const args = { ...input, repoId };

  let symbolId = args.symbolId;
  if (!symbolId && args.name) {
    symbolId = store.getSymbolCandidates(args.repoId, args.name, 1)[0]?.symbolId;
  }
  if (!symbolId) throw new McpError(ErrorCode.InvalidParams, "get_symbol_source: provide symbolId or a resolvable name.");

  const symbol = store.getSymbolDetail(args.repoId, symbolId, 1).symbol;
  if (!symbol) throw new McpError(ErrorCode.InvalidParams, `get_symbol_source: symbol '${symbolId}' not found in repo '${args.repoId}'.`);

  const repo = store.getRepository(args.repoId);
  if (!repo) throw new McpError(ErrorCode.InvalidParams, `get_symbol_source: unknown repoId '${args.repoId}'. Run index_repository first.`);

  const fallbackNextStartLine =
    symbol.endLine && symbol.endLine >= symbol.line
      ? null
      : store.getNextSymbolStartLine(args.repoId, symbol.filePath, symbol.line);
  const span = readSymbolSourceSpan(repo.repoPath, symbol.filePath, symbol.line, symbol.endLine ?? null, {
    contextLines: args.contextLines,
    maxLines: args.maxLines,
    fallbackNextStartLine
  });
  if (!span) throw new McpError(ErrorCode.InvalidRequest, `get_symbol_source: unable to read ${symbol.filePath} (file missing or empty on disk).`);

  const staleWarning = await buildStaleWarning(args.repoId, store, "line numbers may be off vs current HEAD — re-index for an exact span.");

  return ctx.asText(
    {
      symbolId: symbol.symbolId,
      name: symbol.name,
      kind: symbol.kind,
      filePath: symbol.filePath,
      symbolStartLine: span.symbolStartLine,
      symbolEndLine: span.symbolEndLine,
      endLineEstimated: span.endLineEstimated,
      startLine: span.startLine,
      endLine: span.endLine,
      lineCount: span.lineCount,
      truncated: span.truncated,
      source: span.source,
      ...(staleWarning && { staleWarning })
    },
    profile
  );
}
