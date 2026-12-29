/**
 * Batch 2 — search. Resolution-sensitive: these are the tools whose ranking behaviour the
 * suites pin (S-32).
 *
 * Same construction as batch 1 and for the same reasons: zod schemas imported from
 * `schemas/toolSchemas.ts`, JSON Schemas moved from the descriptor table unedited, handlers
 * called unchanged, `rawResult: true` so each keeps resolving its own profile and emitting its
 * own telemetry. See `readMetadata.ts` for why that last point is load-bearing rather than
 * merely convenient.
 *
 * Two schemas here are the reason `JsonSchemaNode` had to be widened in S-31: `search_regex`
 * advertises `oneOf` on `filePathPrefix`/`pathExclude` (scalar or array), and `query_graph`
 * advertises `additionalProperties: true` on its free-form `params` map.
 */

import { ok } from "@mcp/core";
import type { AnyToolDefinition } from "@mcp/sdk";
import { defineTool } from "@mcp/sdk";

import {
  handleFindSymbolAtLine,
  handleGetSymbolDetail,
  handleGetSymbolSource,
  handleSearchLiterals,
  handleSearchRegex,
  handleSearchSymbols
} from "./handlers/searchHandler.js";
import { handleFindImplementations } from "./handlers/analysisHandler.js";
import { handleQueryGraph, handleRouteMap } from "./handlers/impactHandler.js";
import * as schemas from "../types/schemas/toolSchemas.js";

import { PROFILE_PROP, raw, readsGraph, type CodebaseIndexDeps } from "./common.js";

export function buildSearchTools(deps: CodebaseIndexDeps): AnyToolDefinition[] {
  const { limits, buildContext } = deps;

  const searchSymbols = defineTool({
    name: "search_symbols",
    description: "Find where a symbol (class, function, method, property…) is defined, by name, across all repos or one repo. strategy=name is strict name/signature matching; strategy=intent uses broader tokenized matching (multi-word queries work, e.g. 'send notification email'). ranked=true returns scored candidates (qualifiedName 'EnclosingType.Member' for class members; enclosing-type names join intent matching; test files rank lower) and honors strategy plus the kind/language/filePath filters. A dotted Owner.member query ('FixStage.run', 'pkg.Cls.m') matches the member on its owner. A business phrase with no identifier → search_regex first; the code itself → get_symbol_source. excludeTests=true drops test-path results entirely.",
    input: schemas.searchSymbolsSchema(limits.maxResultLimit),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string" },
        repoId: { type: "string" },
        language: { type: "string" },
        kind: { type: "string" },
        filePath: { type: "string" },
        strategy: { type: "string", enum: ["name", "intent"] },
        limit: { type: "integer", minimum: 1, maximum: limits.maxResultLimit },
        compact: { type: "boolean" },
        profile: PROFILE_PROP,
        ranked: { type: "boolean" },
        excludeTests: { type: "boolean" }
      }
    },
    annotations: readsGraph,
    rawResult: true,
    handler: async (input) => ok(raw(await handleSearchSymbols(input, buildContext())))
  });

  const searchRegex = defineTool({
    name: "search_regex",
    description: "Search repo source by REGEX and get matches with context lines + the enclosing symbol. Use this instead of baseline grep for arbitrary pattern searches (TODO/FIXME sweeps, API-usage hunts, call-site patterns, config keys). Scans indexed files by default; set scanAll=true to also read other text files from disk: with filePathPrefix the files under it, git-ignored ones too; without it only files git shows (tracked + untracked), not git-ignored ones or nested repos. scanAll never reads build, vendor, asset or log folders (dist, node_modules, public, logs, ...) or secret files, even when named. Flags limited to [ims] (g is implicit). filePathPrefix (string OR array of prefixes, OR-semantics) / language / excludeTests narrow scope; pathExclude (minimatch glob or array, e.g. \"**/Tests/**\") subtracts subtrees; contextLines controls surrounding lines (returned in every profile except nano). Results cap at `limit` and a per-file cap; on ANY cap the response has complete:false, a `warning` naming filesScanned/filesUnscanned and the remedy, and (when the scan stopped early) `nextAfterPath` — pass it back as `afterPath` (with `nextSkipMatches` as `skipMatches`) to resume. complete:true means every in-scope file was searched to the end. Every response carries a boolean `truncated`; when complete it also carries `total` (the exact match count over the WHOLE scope — on a resumed call it includes the pages before it; files in outputMode=files), and when capped `totalLowerBound` (counted so far in this call) with `total` absent. There is no numeric offset: page with nextAfterPath + skipMatches. outputMode=\"files\" is the `grep -l` answer: one row per matching file ({filePath, matchCount, firstLine}) with `limit` counting FILES — use it for \"which files mention X\" on a broad pattern, where match rows would spend the whole limit on the first few files.",
    input: schemas.searchRegexSchema(limits.maxResultLimit),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["repoId", "pattern"],
      properties: {
        repoId: { type: "string" },
        pattern: { type: "string" },
        regexFlags: { type: "string", description: "Subset of i, m, s (g is always applied)." },
        filePathPrefix: {
          description: "Path prefix, or array of prefixes (a file is in scope if it starts with ANY).",
          oneOf: [{ type: "string" }, { type: "array", items: { type: "string" }, maxItems: 20 }]
        },
        pathExclude: {
          description: "Minimatch glob, or array of globs, matched against the full repo-relative path, to subtract from scope (e.g. \"**/Tests/**\", \"**/*.generated.cs\"). A leading \"*\" does not cross \"/\", so use \"**/*.ext\" to match nested files.",
          oneOf: [{ type: "string" }, { type: "array", items: { type: "string" }, maxItems: 20 }]
        },
        language: { type: "string" },
        excludeTests: { type: "boolean" },
        scanAll: { type: "boolean" },
        outputMode: { type: "string", enum: ["matches", "files"], description: "matches (default): one row per match with context and enclosing symbol. files: one row per matching file, limit counts files — the grep -l answer." },
        afterPath: { type: "string", description: "Resume a truncated scan: only files sorting after this repo-relative path are searched. Pass the previous response's nextAfterPath." },
        skipMatches: { type: "integer", minimum: 0, description: "Skip this many matches of the first in-scope file (the first after afterPath, if given). Pass the previous response's nextSkipMatches (set when limit cut a file mid-way), so the resume loses and repeats nothing." },
        contextLines: { type: "integer", minimum: 0, maximum: 20 },
        limit: { type: "integer", minimum: 1, maximum: limits.maxResultLimit },
        profile: PROFILE_PROP
      }
    },
    annotations: readsGraph,
    rawResult: true,
    handler: async (input) => ok(raw(await handleSearchRegex(input, buildContext())))
  });

  const searchLiterals = defineTool({
    name: "search_literals",
    description: "Find string-literal text in code — error messages, notification titles, log templates, user-facing text — with file, line and enclosing symbol. For 'what text does this repo emit' audits (notification catalogs, error-message inventories, i18n sweeps) instead of grep; any other text → search_regex. Interpolated/template strings are indexed with {…} placeholders. excludeTests=true drops test-path results entirely.",
    input: schemas.searchLiteralsSchema(limits.maxResultLimit),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["repoId", "query"],
      properties: {
        repoId: { type: "string" },
        query: { type: "string" },
        filePath: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: limits.maxResultLimit },
        excludeTests: { type: "boolean" },
        profile: PROFILE_PROP
      }
    },
    annotations: readsGraph,
    rawResult: true,
    handler: async (input) => ok(raw(await handleSearchLiterals(input, buildContext())))
  });

  const getSymbolSource = defineTool({
    name: "get_symbol_source",
    description: "Read a symbol's source code (by symbolId or name) from disk — the exact span, no separate file read. Uses the persisted end-line when available (re-index to populate), else estimates the span from the next symbol. `contextLines` adds surrounding lines; `maxLines` caps output. A stale index is reported as a non-fatal `staleWarning` (line numbers may differ from HEAD). `repoId` may be omitted with `symbolId`: the id is looked up across the indexed repos (one holding it → that repo; several → an ambiguity error naming them). A lookup by `name` needs `repoId`.",
    input: schemas.getSymbolSourceSchema,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        repoId: { type: "string", description: "Optional with symbolId (resolved from the id); required with name." },
        symbolId: { type: "string" },
        name: { type: "string" },
        contextLines: { type: "integer", minimum: 0, maximum: 50 },
        maxLines: { type: "integer", minimum: 1, maximum: 2000 },
        profile: PROFILE_PROP
      }
    },
    annotations: readsGraph,
    rawResult: true,
    handler: async (input) => ok(raw(await handleGetSymbolSource(input, buildContext())))
  });

  const getSymbolDetail = defineTool({
    name: "get_symbol_detail",
    description: "Get full detail for a symbol by ID — returns the symbol record plus all outgoing and incoming edges with resolved names. Use after search_symbols to drill into a specific symbol. excludeTests=true drops test-path results entirely.",
    input: schemas.getSymbolDetailSchema(limits.maxResultLimit),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["repoId", "symbolId"],
      properties: {
        repoId: { type: "string" },
        symbolId: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: limits.maxResultLimit },
        excludeTests: { type: "boolean" },
        profile: PROFILE_PROP
      }
    },
    annotations: readsGraph,
    rawResult: true,
    handler: (input) => ok(raw(handleGetSymbolDetail(input, buildContext())))
  });

  const findSymbolAtLine = defineTool({
    name: "find_symbol_at_line",
    description: "Find the symbol enclosing a given line number in a file. Use when you have a file path and line from a stack trace, error message, or diff hunk to get the symbolId for further graph queries — avoids a manual search hop.",
    input: schemas.findSymbolAtLineSchema,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["repoId", "filePath", "line"],
      properties: {
        repoId: { type: "string" },
        filePath: { type: "string" },
        line: { type: "integer", minimum: 1 },
        profile: PROFILE_PROP
      }
    },
    annotations: readsGraph,
    rawResult: true,
    handler: (input) => ok(raw(handleFindSymbolAtLine(input, buildContext())))
  });

  const findImplementations = defineTool({
    name: "find_implementations",
    description: "Which classes implement an interface: classes/structs implementing a named interface (IMPLEMENTS edges), e.g. find_implementations('IUserRepository') for .NET/C# DI tracing. IMPLEMENTS edges come from the C# extractor and, for Python, from typing.Protocol classes: a class that lists the Protocol as a base, or whose methods structurally fit its members; a TypeScript repo returns empty regardless of what it declares. excludeTests=true drops test-path results entirely (test doubles/fakes are usually most implementations). A Vue component name returns notApplicable with the component symbol — who renders one is a USES_COMPONENT edge (find_impact_files / get_call_chain callers).",
    input: schemas.findImplementationsSchema(limits.maxResultLimit),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["repoId", "interfaceName"],
      properties: {
        repoId: { type: "string" },
        interfaceName: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: limits.maxResultLimit },
        excludeTests: { type: "boolean" },
        // MCP-ISSUE-049: `profile` was accepted by the zod schema and NOT advertised here, so a
        // client honouring `additionalProperties: false` had to reject a parameter the tool supports.
        // Found while adding excludeTests; the two belong in the same contract update.
        profile: PROFILE_PROP
      }
    },
    annotations: readsGraph,
    rawResult: true,
    handler: (input) => ok(raw(handleFindImplementations(input, buildContext())))
  });

  const routeMap = defineTool({
    name: "route_map",
    description: "List HTTP routes / API endpoints and the handler method serving each. C# is read in full: minimal-API registrations (MapGroup/MapGet/MapPost/MapPut/MapPatch/MapDelete, the group prefix folded into an absolute routeTemplate) and attribute-routed controllers ([Route], [HttpGet], [HttpPost], ...). JS/TS only direct app|router|fastify.VERB('/path', handler) registrations — the empty-result hint says what is not read yet. handlerName is the delegate at the registration site, so it stays correct across partial-class files. excludeTests=true drops test-path results entirely.",
    input: schemas.routeMapSchema(limits.maxResultLimit),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["repoId"],
      properties: {
        repoId: { type: "string" },
        filePathPrefix: { type: "string" },
        httpMethod: { type: "string", enum: ["GET", "POST", "PUT", "DELETE", "PATCH"] },
        limit: { type: "integer", minimum: 1, maximum: limits.maxResultLimit },
        excludeTests: { type: "boolean" },
        profile: PROFILE_PROP
      }
    },
    annotations: readsGraph,
    rawResult: true,
    handler: (input) => ok(raw(handleRouteMap(input, buildContext())))
  });

  const queryGraph = defineTool({
    name: "query_graph",
    // Kept as an array joined with " ", exactly as the descriptor built it. Rewriting it as one
    // string literal risks a whitespace difference, and this description is contract.
    description: [
      "Run a read-only SQL query against graph tables in a sandboxed mode.",
      "Requires :repoId named parameter in SQL and blocks write/admin statements.",
      "Allowed tables: repositories, files, symbols, edges, index_runs, routes, cross_repo_deps, refactor_previews, refactor_preview_hunks, refactor_applies, refactor_apply_changes, refactor_apply_hunks, refactor_rollbacks, vec_symbol_map.",
      "Key columns — symbols: (repo_id, symbol_id, name, kind, file_path, line, signature);",
      "edges: (repo_id, from_id, to_id, type, confidence, reason) — type values: CALLS, IMPORTS, TYPE_REF, DEPENDS_ON, PROPERTY_REF, PROPERTY_WRITE, IMPLEMENTS, EXTENDS, PUBLISHES, CONSUMES, USES_COMPONENT, USES_CSS_VAR, USES_CSS_CLASS, SQL_USES, SQL_REFERENCES, SQL_GRANT, SQL_QUERY, SQL_MIGRATION_ORDER, EF_MAPS;",
      "cross_repo_deps: (from_repo_id, from_symbol_id, to_repo_id, to_symbol_id, type);",
      "routes: (repo_id, file_path, controller_symbol_id, handler_symbol_id, http_method, route_template, line).",
      "Note: 'package_consumers' is not a table — query edges WHERE type='DEPENDS_ON' AND to_id LIKE 'nuget:%' instead."
    ].join(" "),
    input: schemas.queryGraphSchema(limits.maxResultLimit),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["repoId", "sql"],
      properties: {
        repoId: { type: "string" },
        sql: { type: "string" },
        params: { type: "object", additionalProperties: true },
        limit: { type: "integer", minimum: 1, maximum: limits.maxResultLimit },
        timeoutMs: { type: "integer", minimum: 1, maximum: 30000 },
        profile: PROFILE_PROP
      }
    },
    // Read-only despite taking SQL: `middleware/sqliteGuardrails.ts` rejects every mutation and
    // admin token before the statement reaches SQLite. That guard is what makes this annotation
    // true, so it must not be relaxed.
    annotations: readsGraph,
    rawResult: true,
    handler: async (input) => ok(raw(await handleQueryGraph(input, buildContext())))
  });

  return [
    searchSymbols,
    searchRegex,
    searchLiterals,
    getSymbolSource,
    getSymbolDetail,
    findSymbolAtLine,
    findImplementations,
    routeMap,
    queryGraph
  ];
}
