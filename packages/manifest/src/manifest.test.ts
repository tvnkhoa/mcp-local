import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  SERVERS,
  TOTAL_TOOL_COUNT,
  WORKSPACE_ROOT,
  WORKSPACE_ROOT_ENV,
  deprecatedEnvInUse,
  evaluateEnv,
  evaluateEnvValues,
  getServer,
  resolveWorkspaceRoot,
  serverDirPath,
  serverEntryPath,
  serverKeys
} from "./index.js";
import { missingToolsMessage, serversMissingTools, toolsFor } from "./servers.js";
import type { ServerDescriptor } from "./types.js";

const byKey = (key: string): ServerDescriptor => {
  const server = getServer(key);
  assert.ok(server, `manifest has no server "${key}"`);
  return server;
};

// --- WORKSPACE_ROOT ----------------------------------------------------------
// Was the one genuinely fragile value in the package: it counted `..` segments from this module,
// so it broke silently if the emitted layout gained a level or the package moved. Since B-09 it is
// an upward search for `tsconfig.base.json` + `package.json`, correct at any depth.
//
// That change made the old assertion a tautology — it checked for exactly the markers the
// implementation now searches for, so it could not fail. These assert *consequences* instead:
// the resolved directory is the right one by a property the search does not test for (the root
// package's name), and every path derived from it lands on something that exists.

test("WORKSPACE_ROOT is the mcp-local root, not merely a directory with the markers", () => {
  // The search stops at the first directory holding both markers. This is the check that it
  // stopped at the *right* one — `name` is not something the search looks at.
  const pkg = JSON.parse(readFileSync(path.join(WORKSPACE_ROOT, "package.json"), "utf8")) as { name?: string };
  assert.equal(pkg.name, "mcp-local", `resolved ${WORKSPACE_ROOT}, which is not the workspace root`);
});

test("every path derived from WORKSPACE_ROOT lands on something that exists", () => {
  // The behaviour that actually matters: these are the strings the installer writes into
  // `~/.claude.json`. A root off by one level produces paths that point nowhere, and this is what
  // notices — for all four servers at once, rather than for the root in the abstract.
  assert.ok(existsSync(path.join(WORKSPACE_ROOT, "packages", "manifest", "package.json")));
  for (const server of SERVERS) {
    const dir = serverDirPath(server);
    assert.ok(existsSync(dir), `${server.key}: ${dir} does not exist`);
    assert.ok(
      existsSync(path.join(dir, "package.json")),
      `${server.key}: ${dir} exists but is not a package — WORKSPACE_ROOT resolved to the wrong level`
    );
  }
});

test("WORKSPACE_ROOT is an ancestor of this module, at any depth", () => {
  // Replaces "both layouts sit exactly three levels under the root", which pinned the very
  // assumption B-09 removed. Containment holds for `src/` (tsx, here) and `dist/` (what `scripts/`
  // loads), and keeps holding if the emitted layout ever gains a level.
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const relative = path.relative(WORKSPACE_ROOT, moduleDir);
  assert.ok(
    relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative),
    `${moduleDir} is not inside ${WORKSPACE_ROOT}`
  );
});

// --- the data itself ---------------------------------------------------------

test("every declared server directory, entry and skill template exists", () => {
  for (const server of SERVERS) {
    assert.ok(existsSync(serverDirPath(server)), `${server.key}: dir "${server.dir}" is missing`);
    assert.ok(
      existsSync(path.join(WORKSPACE_ROOT, server.skillSource, "SKILL.md")),
      `${server.key}: no SKILL.md under "${server.skillSource}" — the installer renders it`
    );
    // The build output itself is gitignored, so only the path shape is asserted here.
    assert.match(server.entry, /^dist\//, `${server.key}: entry should be under dist/`);
  }
});

test("keys are unique, and so are env names within a server", () => {
  assert.equal(new Set(serverKeys()).size, SERVERS.length, "duplicate server key");
  for (const server of SERVERS) {
    const names = server.env.map((f) => f.name);
    assert.equal(new Set(names).size, names.length, `${server.key}: duplicate env var name`);
  }
});

test("a REQUIRED prefix field is only meaningful inside a group", () => {
  // A prefix name like `POSTGRES_ENV_*` is not a real variable, so nothing can ever set it
  // literally. If such a field were `required`, `missingRequired` would report a variable the user
  // cannot possibly define — only the group's "one of" check knows how to satisfy it.
  //
  // Scoped to required fields deliberately. An OPTIONAL family has nothing to satisfy and is
  // meaningful ungrouped: `OBSERVE_ENV_*` is purely additive — each member adds an environment
  // rather than being one of several alternative ways to supply a mandatory setting. Forcing it
  // into a group would be worse than cosmetic, because `evaluateEnv` excludes group members from
  // `missingRequired`, so grouping it with observe-mcp's required connection trio would stop
  // `mcp:doctor` noticing an install that configured no connection at all.
  for (const server of SERVERS) {
    for (const field of server.env) {
      if (field.prefix !== undefined && field.required) {
        assert.ok(field.group, `${server.key}/${field.name}: a required prefix field must belong to a group`);
      }
    }
  }
});

test("getServer returns null for an unknown key rather than throwing", () => {
  assert.equal(getServer("no-such-server"), null);
});

test("serverEntryPath and serverDirPath are absolute and nested correctly", () => {
  const server = byKey("codebase-index");
  assert.ok(path.isAbsolute(serverEntryPath(server)));
  assert.equal(serverDirPath(server), path.join(WORKSPACE_ROOT, "codebase-index-mcp"));
  assert.equal(serverEntryPath(server), path.join(WORKSPACE_ROOT, "codebase-index-mcp", "dist", "bundle", "index.js"), "MCP-ISSUE-124: served from the esbuild bundle");
});

// --- evaluateEnv -------------------------------------------------------------
// The installer and the doctor share this, so each branch is pinned separately.

test("evaluateEnv: nothing set reports required vars and unsatisfied groups", () => {
  const result = evaluateEnv(byKey("observe-mcp"), []);
  // OBSERVE_TRACE_STREAM is deliberately absent: it falls back to the logs stream name, so an
  // install without it is healthy and the doctor must not report it as missing.
  assert.deepEqual([...result.missingRequired].sort(), ["OBSERVE_BASE_URL", "OBSERVE_LOG_STREAM", "OBSERVE_ORG"]);
  assert.deepEqual(result.unsatisfiedGroups, ["observe-auth"]);
});

test("evaluateEnv: a grouped var is never reported as individually missing", () => {
  // CODEBASE_INDEX_ALLOWED_ROOTS is `required: true` AND in the "roots" group. The group is what
  // must be satisfied; reporting it twice would make the installer print a contradiction.
  const result = evaluateEnv(byKey("codebase-index"), []);
  assert.deepEqual(result.missingRequired, []);
  assert.deepEqual(result.unsatisfiedGroups, ["roots"]);
});

test("evaluateEnv: one group member satisfies the whole group", () => {
  const result = evaluateEnv(byKey("bitbucket-mcp"), ["BITBUCKET_WORKSPACE", "BITBUCKET_EMAIL"]);
  assert.deepEqual(result.missingRequired, []);
  assert.deepEqual(result.unsatisfiedGroups, []);
});

test("evaluateEnv: a prefix family is satisfied by any matching var, not its literal name", () => {
  const postgres = byKey("postgres-mcp");
  // The literal "POSTGRES_ENV_*" is never set by anyone; a real per-env var is what counts.
  assert.deepEqual(evaluateEnv(postgres, ["POSTGRES_ENV_DEV"]).unsatisfiedGroups, []);
  assert.deepEqual(evaluateEnv(postgres, ["POSTGRES_ENV_PROD"]).unsatisfiedGroups, []);
  // The trailing underscore is part of the prefix, so a var that merely starts with the same
  // letters does NOT count. `POSTGRES_ENVIRONMENT` is the near-miss worth pinning: it would be an
  // easy thing to "fix" by trimming the prefix to `POSTGRES_ENV`, which would then let an
  // unrelated variable pass as a connection source.
  assert.deepEqual(evaluateEnv(postgres, ["POSTGRES_ENVIRONMENT"]).unsatisfiedGroups, ["connection-source"]);
  assert.deepEqual(evaluateEnv(postgres, ["POSTGRES_WRITE_ENABLED"]).unsatisfiedGroups, ["connection-source"]);
});

test("evaluateEnv: a deprecated alias satisfies its field (S-43)", () => {
  const postgres = byKey("postgres-mcp");
  // The whole point of S-43's aliases: an install that still carries the pre-rename names is
  // configured, and the installer and doctor must agree with the runtime about that. Reporting
  // "no connection source" on a server that connects fine is worse than the rename itself.
  assert.deepEqual(evaluateEnv(postgres, ["CH_DB_CONNECTION"]).unsatisfiedGroups, []);
  assert.deepEqual(evaluateEnv(postgres, ["CH_APPSETTINGS_ROOTS"]).unsatisfiedGroups, []);
  // A family's alias is the old PREFIX, so it is matched the same way — by prefix, not equality.
  assert.deepEqual(evaluateEnv(postgres, ["PG_ENV_DEV"]).unsatisfiedGroups, []);
  // ...and the same near-miss rule applies to the legacy prefix.
  assert.deepEqual(evaluateEnv(postgres, ["PG_ENVIRONMENT"]).unsatisfiedGroups, ["connection-source"]);
});

test("evaluateEnv: groupMembers lists the alternatives for the installer's message", () => {
  const result = evaluateEnv(byKey("postgres-mcp"), []);
  assert.deepEqual(result.groupMembers("connection-source"), [
    "POSTGRES_CONNECTION",
    "POSTGRES_APPSETTINGS_ROOTS",
    "POSTGRES_ENV_*"
  ]);
  assert.deepEqual(result.groupMembers("no-such-group"), []);
});

// --- config-value hygiene ----------------------------------------------------

test("path defaults are POSIX-separated", () => {
  // These land in ~/.claude.json and in CODEBASE_INDEX_ALLOWED_ROOTS, where a backslash is an
  // escape character. A Windows-separated default would be written and then misread.
  for (const server of SERVERS) {
    for (const field of server.env) {
      if (field.default !== undefined) {
        assert.ok(!field.default.includes("\\"), `${server.key}/${field.name}: default has a backslash`);
      }
    }
  }
});

// --- generated tool lists (S-36) ---------------------------------------------

test("tool lists match the committed contract snapshots exactly", () => {
  // The manifest's `tools` used to be hand-maintained and had drifted to 12 of 43 for
  // codebase-index. This asserts the generator's output against the same source it read,
  // so a hand-edit to either side fails here rather than silently shipping a wrong skill.
  let total = 0;
  for (const server of SERVERS) {
    const snapshot = JSON.parse(
      readFileSync(path.join(WORKSPACE_ROOT, "contracts", `${server.key}.json`), "utf8")
    ) as { tools: { name: string }[] };
    const expected = snapshot.tools.map((t) => t.name).sort();
    assert.deepEqual([...server.tools], expected, `${server.key}: tool list is stale`);
    total += server.tools.length;
  }
  assert.equal(total, TOTAL_TOOL_COUNT);
  // 76 -> 78: observe-mcp gained `list_environments` and `discover_services`.
  // 78 -> 90: sqlserver-mcp joined with 12.
  // 90 -> 94: bitbucket-mcp gained the four read-only Pipelines tools.
  // 94 -> 96: postgres-mcp gained ddl_status and ddl_create (DDL lane, phase 1.3).
  // 96 -> 99: and ddl_preview, ddl_dry_run, ddl_apply (phase 1.4).
  // 99 -> 101: sqlserver-mcp write_preview, write_apply (ADR 0006).
  // 101 -> 108: bitbucket-mcp gained seven read-only commit/compare/source tools.
  // 108 -> 111: bitbucket-mcp list/add PR comments and merge_pull_request.
  // 111 -> 115: bitbucket-mcp commit_files_preview/apply, create_branch, delete_branch.
  // 115 -> 138: board-mcp joined with 23 (health_check + 8 read + 14 write, one per board.mjs subcommand).
  // 138 -> 142: board-mcp lead, assign, report, accept — task units for the leader/member day (BM-b).
  // 143 -> 144: codebase-index remove_repository (MCP-ISSUE-105).
  // 142 -> 143: board-mcp rescope — the leader widens an assigned task unit's scope at T1 (RS).
  // 144 -> 145: codebase-index index_status (MCP-ISSUE-112).
  // 145 -> 146: codebase-index register_worktree (MCP-ISSUE-114).
  assert.equal(total, 146, "the workspace advertises 146 tools; update this number deliberately");
});

// --- a server registered before its contract exists -----------------------------
// `toolsFor` used to throw for a key with no generated list, at import time, which broke every
// script that reads the manifest — the contract snapshotter included, so the natural order
// (register -> snapshot -> generate) could not work. It now returns [] and the gates refuse.

test("toolsFor returns an empty list for an unsnapshotted key instead of throwing", () => {
  const tools = toolsFor("probe-not-snapshotted-mcp");
  assert.deepEqual([...tools], []);
  // Shared and frozen: a consumer cannot push into one pending server's list and have it appear
  // on another's.
  assert.ok(Object.isFrozen(tools));
  assert.equal(toolsFor("another-unsnapshotted-mcp"), tools);
  // A snapshotted key still gets its real list.
  assert.ok(toolsFor("codebase-index").length > 0);
});

test("serversMissingTools reports exactly the servers that advertise nothing", () => {
  const real = byKey("bitbucket-mcp");
  const key = "probe-not-snapshotted-mcp";
  const probe: ServerDescriptor = { ...real, key, tools: toolsFor(key) };
  assert.deepEqual(serversMissingTools([real, probe]), [key]);
  assert.deepEqual(serversMissingTools([real]), []);
});

test("no registered server ships without a generated tool list", () => {
  // The gate for the real manifest. Registering a server is fine before its snapshot exists; this
  // is what stops it being committed in that state.
  const missing = serversMissingTools();
  assert.deepEqual(missing, [], missing.map(missingToolsMessage).join(" | "));
});

test("missingToolsMessage names the two commands that fix it", () => {
  const message = missingToolsMessage("probe-mcp");
  assert.match(message, /npm run contracts:update -- --server probe-mcp/);
  assert.match(message, /npm run generate:all/);
});

test("codebase-index advertises all 46 of its tools", () => {
  // The specific drift S-36 existed to fix — pinned so it cannot silently return.
  assert.equal(byKey("codebase-index").tools.length, 46);
});

// --- env field hygiene (S-35) -------------------------------------------------

test("no field carries both default and codeDefault", () => {
  // They mean opposite things: `default` is written into the agent config, `codeDefault` documents
  // what the server does when nothing is written. A field with both tells the reader neither.
  for (const server of SERVERS) {
    for (const field of server.env) {
      const both = field.default !== undefined && field.codeDefault !== undefined;
      assert.equal(both, false, `${server.key}/${field.name}: has default AND codeDefault`);
    }
  }
});

test("every env field declares a section", () => {
  // The generated .env.example groups by section; a field without one lands in a fallback bucket
  // and reads like an afterthought.
  for (const server of SERVERS) {
    for (const field of server.env) {
      assert.ok(field.section, `${server.key}/${field.name}: no section`);
    }
  }
});

test("familyExamples belong to prefix fields and match the prefix", () => {
  for (const server of SERVERS) {
    for (const field of server.env) {
      if (field.familyExamples === undefined) continue;
      assert.ok(field.prefix, `${server.key}/${field.name}: familyExamples without a prefix`);
      for (const example of field.familyExamples) {
        assert.ok(
          example.startsWith(field.prefix as string),
          `${server.key}: "${example}" does not start with "${field.prefix}"`
        );
      }
    }
  }
});

test("the env contract covers every server, and grew as S-35 intended", () => {
  // 152 vars across six servers, up from the 41 the manifest declared before S-35. The count is
  // asserted so that dropping a declaration is a test failure rather than a quiet regression in
  // the generated docs. codebase-index gained CODEBASE_INDEX_VECTOR_ENABLED (MCP-ISSUE-035) and
  // CODEBASE_INDEX_MAX_TYPE_REF_EDGES_PER_FILE (MCP-ISSUE-038); postgres gained PGSSLMODE and
  // NODE_TLS_REJECT_UNAUTHORIZED (backlog B-07) — external conventions a real install sets, which
  // is why postgres-mcp is the one server whose env list is not entirely `POSTGRES_`-prefixed.
  // observe-mcp went 23 -> 29 when it became multi-environment: the OBSERVE_ENV_* family plus
  // PRIMARY_ENV_NAME / DEFAULT_ENVIRONMENT / ALLOWED_ENVIRONMENTS, and the two namespace-prefix
  // lists that classify a log scope as application code or framework noise. It went 29 -> 31 with
  // OBSERVE_APP_NAME_FIELD / OBSERVE_UNKNOWN_SERVICE_SENTINEL (OBS-CAT-002), which make the
  // two-OTLP-path service identity resolution configurable and switchable off.
  // sqlserver-mcp arrived with 18. Two of them are the ones worth knowing about:
  // SQLSERVER_ALLOWED_DATABASES, because a SQL Server login is scoped to the INSTANCE and so
  // reaches every catalog on it unless that list narrows it; and SQLSERVER_EXEC_ENABLED, because
  // the catalog records nothing about whether a stored procedure writes.
  // It went 18 -> 19 with NODE_EXTRA_CA_CERTS. The first real install failed TLS against RDS, and
  // the only two answers this server documented were NODE_TLS_REJECT_UNAUTHORIZED and
  // TrustServerCertificate=true — both of which disable verification. Declaring the CA-bundle path
  // puts the fix that keeps the certificate verified in the generated docs beside the two that
  // do not.
  // postgres-mcp went 23 -> 29 with the raw-SQL DDL lane: POSTGRES_DDL_ENABLED, _MIGRATIONS_DIR,
  // and four timeout/TTL knobs. Its environment scope is deliberately not among them — the lane
  // writes where the write lane writes.
  // 29 -> 30 with POSTGRES_MIGRATION_LOCK_TIMEOUT_MS (B-15.1): the EF lane's lock wait, where 0 is a
  // real value (off) rather than "unset".
  // 30 -> 34 with external-ledger mode (ADR 0005 Decision 7): POSTGRES_DDL_EXTERNAL_LEDGER,
  // _OWNER_ROLES, _SESSION_SETTINGS and _ADOPTION_SENTINEL, all optional and all failing closed.
  // 34 -> 35 with POSTGRES_DDL_SESSION_ROLE (ADR 0005, Decision 2's second amendment): the role a
  // migration's statements run as, so objects are not owned by the personal login.
  // sqlserver-mcp 19 -> 25 with the write lane (ADR 0006): SQLSERVER_WRITE_ENABLED, _WRITABLE_ENVIRONMENTS,
  // SQLSERVER_APPROVAL_SECRET, SQLSERVER_WRITE_PREVIEW_TTL_MS, _WRITE_TIMEOUT_MS and _WRITE_AUDIT_FILE.
  // codebase-index 41 -> 42 with CODEBASE_INDEX_MAX_MARKDOWN_BYTES (MCP-ISSUE-068): markdown's own size
  // cap, so a large decision log is indexed by section instead of skipped whole.
  // 42 -> 44 with CODEBASE_INDEX_QUERY_REFRESH_ENABLED / _BUDGET_MS (R1): read tools refresh a stale
  // index before answering, within a budget.
  // 44 -> 45 with CODEBASE_INDEX_RESPECT_GITIGNORE (release B.1): gitignored build output stays out.
  // 45 -> 48 with CODEBASE_INDEX_TS_LS_ENABLED / _COLD_START_MS / _MAX_RSS_MB (R3 exact): find_field_accesses
  // answers TS/JS fields from a TypeScript LanguageService, within a time and memory cap.
  // 48 -> 50 with CODEBASE_INDEX_HTTP_PORT / _HTTP_TOKEN (R4): one served process over streamable HTTP.
  // 50 -> 51 with CODEBASE_INDEX_MIN_FREE_RAM_MB (MCP-ISSUE-112): an index job does not start under that free RAM.
  // 51 -> 52 with CODEBASE_INDEX_RUN_TIMEOUT_MS (MCP-ISSUE-112 follow-up): a hung index job is stopped and fails.
  // 52 -> 54 with CODEBASE_INDEX_LOOP_WATCHDOG_ENABLED / _THRESHOLD_MS (MCP-ISSUE-121): the event-loop hang watchdog.
  // 54 -> 55 with CODEBASE_INDEX_REFRESH_RUN_DEADLINE_MS (MCP-ISSUE-126): the gate/watcher refresh run deadline.
  // board-mcp arrived with 3: BOARD_REPO_ROOT, BOARD_WRITE_ENABLED, BOARD_CALL_TIMEOUT_MS.
  // 3 -> 5 with BOARD_READ_WAIT_MS / BOARD_READ_TIMEOUT_MS (BM-1): a read on a cold board answers
  // `warming` instead of being killed, and its run goes on in the background up to the read cap.
  const counts = Object.fromEntries(SERVERS.map((s) => [s.key, s.env.length]));
  assert.deepEqual(counts, {
    "codebase-index": 55,
    "postgres-mcp": 35,
    "observe-mcp": 31,
    "bitbucket-mcp": 16,
    "sqlserver-mcp": 25,
    "board-mcp": 5
  });
});

test("no env default carries a secret value", () => {
  for (const server of SERVERS) {
    for (const field of server.env) {
      if (field.secret === true) {
        assert.equal(
          field.default,
          undefined,
          `${server.key}/${field.name}: a secret must not have a committed default`
        );
      }
    }
  }
});

test("evaluateEnvValues catches a config whose keys are right and values are wrong", () => {
  const cbi = byKey("codebase-index");

  // The shape that passed every check while the install was broken: keys all present, values wrong.
  const bad = evaluateEnvValues(cbi, {
    CODEBASE_INDEX_ALLOWED_ROOTS: "D:/1.SourceCode/mcp-local,,relative/path",
    CODEBASE_INDEX_DOCS_INDEXING_ENABLED: "yep",
    CODEBASE_INDEX_PARSE_TIMEOUT_MS: "5s",
    CODEBASE_INDEX_LARGE_REPO_PROFILE: "turbo"
  });
  const byName = Object.fromEntries(bad.map((f) => [f.name, f.problem]));

  assert.match(byName.CODEBASE_INDEX_ALLOWED_ROOTS ?? "", /empty entry|absolute/);
  // Inferred from `default: "false"` — no annotation needed for the boolean flags.
  assert.match(byName.CODEBASE_INDEX_DOCS_INDEXING_ENABLED ?? "", /boolean/);
  // Inferred from `codeDefault: "5000"`. `booleanFromEnv`/`numberFromEnv` fall back silently, so this
  // knob was simply not applied and nothing said so.
  assert.match(byName.CODEBASE_INDEX_PARSE_TIMEOUT_MS ?? "", /number/);
  assert.match(byName.CODEBASE_INDEX_LARGE_REPO_PROFILE ?? "", /expected one of/);
});

test("evaluateEnvValues never echoes a value it rejects", () => {
  const pg = byKey("postgres-mcp");
  const secretish = "postgres://user:hunter2@db.internal:5432/app";
  const findings = evaluateEnvValues(pg, {
    POSTGRES_APPSETTINGS_ROOTS: secretish, // not a path; will be reported
    POSTGRES_WRITE_ENABLED: secretish
  });
  assert.ok(findings.length > 0, "expected findings to prove the check ran");
  for (const f of findings) {
    assert.ok(!f.problem.includes("hunter2"), `leaked a value: ${f.problem}`);
    assert.ok(!f.problem.includes(secretish), `leaked a value: ${f.problem}`);
  }
});

test("evaluateEnvValues stays silent on a healthy config and on absent vars", () => {
  const cbi = byKey("codebase-index");
  assert.deepEqual(
    evaluateEnvValues(cbi, {
      CODEBASE_INDEX_ALLOWED_ROOTS: "D:/1.SourceCode/mcp-local,/srv/other",
      CODEBASE_INDEX_DOCS_INDEXING_ENABLED: "true",
      CODEBASE_INDEX_PARSE_TIMEOUT_MS: "5000",
      CODEBASE_INDEX_LARGE_REPO_PROFILE: "AUTO" // case-insensitive on purpose
    }),
    []
  );
  // Absence is evaluateEnv's question. Answering it here too would double-report every optional var.
  assert.deepEqual(evaluateEnvValues(cbi, {}), []);
  assert.deepEqual(evaluateEnvValues(cbi, { CODEBASE_INDEX_DOCS_INDEXING_ENABLED: "  " }), []);
});

test("evaluateEnvValues honours deprecated aliases, so a pre-rename config is not misreported", () => {
  const pg = byKey("postgres-mcp");
  // S-43 renamed this; the runtime still reads the old name, so validating only the canonical name
  // would silently skip the check for exactly the operators most likely to have a stale value.
  const findings = evaluateEnvValues(pg, { CH_APPSETTINGS_ROOTS: "not/absolute" });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].name, "POSTGRES_APPSETTINGS_ROOTS");
});

function requireServer(key: string): ServerDescriptor {
  const server = getServer(key);
  assert.ok(server, `${key} is not in the manifest`);
  return server;
}

test("deprecatedEnvInUse names each former name a config still sets, and its replacement", () => {
  const postgres = requireServer("postgres-mcp");
  const observe = requireServer("observe-mcp");
  const byLegacy = (a: { legacy: string }, b: { legacy: string }) => a.legacy.localeCompare(b.legacy);
  assert.deepEqual(deprecatedEnvInUse(postgres, ["POSTGRES_DOTNET_PROJECT", "PG_ENV_DEV", "POSTGRES_CONNECTION"]).sort(byLegacy), [
    { legacy: "PG_ENV_DEV", canonical: "POSTGRES_ENV_DEV" },
    { legacy: "POSTGRES_DOTNET_PROJECT", canonical: "POSTGRES_MIGRATION_DOTNET_PROJECT" }
  ]);
  assert.deepEqual(deprecatedEnvInUse(observe, ["OBSERVE_MAX_SIZE"]), [{ legacy: "OBSERVE_MAX_SIZE", canonical: "OBSERVE_MAX_LIMIT" }]);
  assert.deepEqual(deprecatedEnvInUse(observe, ["OBSERVE_MAX_LIMIT"]), []);
});

test("every renamed var keeps its former name working, and the convention holds for the new names", () => {
  // The 2026-10-01 naming pass. Row bounds are _DEFAULT_LIMIT / _MAX_LIMIT everywhere, and no
  // server-owned name is abbreviated the ways the old ones were.
  for (const server of SERVERS) {
    for (const field of server.env) {
      // A row bound spelled any other way, or the three abbreviations the pass removed. BATCH_SIZE and
      // the like are sizes of something else and stay.
      assert.doesNotMatch(field.name, /_(DEFAULT|MAX)_(SIZE|PAGELEN|RESULT_LIMIT)$|_(MSG|EXC|SUBTX)_/, `${server.key}: ${field.name} breaks the naming convention`);
    }
  }
  const renamedPairs: Array<[string, string, string]> = [
    ["bitbucket-mcp", "BITBUCKET_MAX_LIMIT", "BITBUCKET_MAX_PAGELEN"],
    ["observe-mcp", "OBSERVE_DEFAULT_LIMIT", "OBSERVE_DEFAULT_SIZE"],
    ["codebase-index", "CODEBASE_INDEX_NUGET_NAMESPACE_MAP", "NUGET_NAMESPACE_MAP"],
    ["postgres-mcp", "POSTGRES_APPROVAL_SECRET", "POSTGRES_WRITE_APPROVAL_SECRET"],
    ["sqlserver-mcp", "SQLSERVER_EXEC_ALLOWED_ROUTINES", "SQLSERVER_EXEC_ALLOWLIST"]
  ];
  for (const [key, name, former] of renamedPairs) {
    const field = requireServer(key).env.find((f) => f.name === name);
    assert.ok(field?.deprecatedAliases?.includes(former), `${key}: ${former} must stay an alias of ${name}`);
  }
});

// --- resolveWorkspaceRoot: the root follows the caller's tree ----------------------------------
// A worktree whose @mcp/manifest is a junction into the main tree loads this module from MAIN, so the
// module's own root is main's. The caller's tree must win, or `generate` rewrites main.

function fakeTree(parent: string, name: string, pkgName = "mcp-local"): string {
  const root = path.join(parent, name);
  mkdirSync(path.join(root, "packages", "manifest", "src"), { recursive: true });
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: pkgName }));
  writeFileSync(path.join(root, "tsconfig.base.json"), "{}");
  return root;
}

test("resolveWorkspaceRoot follows the caller's worktree, not the junctioned module's main tree", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "ws-root-"));
  try {
    const main = fakeTree(tmp, "main");
    const worktree = fakeTree(tmp, "wt");
    const moduleDir = path.join(main, "packages", "manifest", "src");
    assert.equal(resolveWorkspaceRoot({ moduleDir, cwd: path.join(worktree, "packages", "manifest"), env: {} }), worktree);
    assert.equal(resolveWorkspaceRoot({ moduleDir, cwd: main, env: {} }), main);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolveWorkspaceRoot keeps the module's root for an unrelated repo or a cwd outside any workspace", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "ws-root-"));
  try {
    const main = fakeTree(tmp, "main");
    const other = fakeTree(tmp, "other", "some-other-repo");
    const moduleDir = path.join(main, "packages", "manifest", "src");
    assert.equal(resolveWorkspaceRoot({ moduleDir, cwd: other, env: {} }), main);
    assert.equal(resolveWorkspaceRoot({ moduleDir, cwd: path.parse(tmp).root, env: {} }), main);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("MCP_WORKSPACE_ROOT wins over the cwd, and a value that is not a workspace root throws", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "ws-root-"));
  try {
    const main = fakeTree(tmp, "main");
    const a = fakeTree(tmp, "a");
    const b = fakeTree(tmp, "b");
    const moduleDir = path.join(main, "packages", "manifest", "src");
    assert.equal(resolveWorkspaceRoot({ moduleDir, cwd: b, env: { [WORKSPACE_ROOT_ENV]: a } }), a);
    assert.throws(() => resolveWorkspaceRoot({ moduleDir, cwd: b, env: { [WORKSPACE_ROOT_ENV]: tmp } }), /not a workspace root/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
