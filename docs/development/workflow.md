# Development Guide

Day-to-day work in this workspace: getting running, the build order, the test layers, the gate, and
the failures that will otherwise cost you an afternoon.

New here? [Onboarding](../guides/onboarding.md) is the three-command version. This page is what you keep open
afterwards.

---

## 1. Prerequisites

| | |
|---|---|
| Node | **22** (what CI runs; developed on 22.18) |
| npm | 10+ |
| OS | Windows is the primary platform — CI is `windows-latest`. Nothing is Windows-only by design, but nothing is verified on Linux either |
| Windows extra | **Visual Studio C++ Build Tools**, for `better-sqlite3` and `tree-sitter` in `codebase-index-mcp`. Nothing else in the workspace needs a native build |

No `engines` field is declared anywhere; the Node version is pinned by CI, not by npm.

---

## 2. First run

```bash
npm install            # packages/* only — servers are NOT workspace members
npm run setup          # build packages, then install + build + register every server
npm run verify:all     # the gate
```

`verify:all` exiting 0 means you have a working install. It is credential-free by design, so it means
the same thing here as it does in CI.

### The build order, and why it bites

Servers consume `packages/*/dist` through `file:` dependencies, and `dist/` is **gitignored**. So a
fresh clone cannot build a server until the packages exist:

```bash
npm run build:packages     # tsc -b, ~1.3s incremental — do this first, always
```

`setup` and `mcp:install` run it for you. The other entry points do not; `scripts/lib/manifest.mjs`
catches the resulting `ERR_MODULE_NOT_FOUND` and re-throws it as *"run `npm run build:packages`"*,
which is the whole reason that shim still exists.

Servers are outside the workspace on purpose: npm hoisting would relocate `better-sqlite3`'s native
binary, and a hoisted duplicate package makes `instanceof` fail across package boundaries
([ADR 0001](../decisions/0001-workspace-native-deps.md)).

---

## 3. The script vocabulary

`build` · `typecheck` · `test` · `smoke` for every server; `build` · `typecheck` · `test` · `clean`
for packages. The rule and why it exists are in
[`../reference/conventions.md`](../reference/conventions.md) §4. What follows is what to *run*.

### From the workspace root

| Command | Does |
|---|---|
| `npm run build:packages` | `tsc -b` over all six packages |
| `npm run typecheck:packages` | `tsc -b` with no emit, packages only |
| `npm run clean:packages` | delete every package's `dist/` and build info |
| `npm run typecheck:tests` | the `*.test.ts` each package's build excludes |
| `npm run test:packages` | `npm test --workspaces` |
| `npm run test:scripts` | `node --test "scripts/**/*.test.mjs"` |
| `npm run guard:all` | dependency + convention guards |
| `npm run build:servers` / `typecheck:servers` / `test:servers` / `smoke:servers` | over all five servers |
| `npm run contracts:check` | boot all five over stdio, diff `tools/list` against `contracts/` |
| `npm run generate:check` | fail on generated-file drift |
| `npm run docs:check` | the documentation gate — links, documented tool arguments and names, capability claims, deprecated env names |
| `node scripts/run-servers.mjs <script> [--server <key>] [--continue]` | one script across servers |

`--continue` keeps going after a failure so one run reports every broken server, not just the first.

### Inside a server

```bash
cd <server>
npm run build      # tsc → dist/
npm run typecheck  # tsconfig.json --noEmit && tsconfig.test.json
npm run test
npm run smoke      # real stdio handshake — RUNS dist/, so build first
npm run dev        # tsx, from source
```

---

## 4. The gate

```bash
npm run verify:all     # packages + servers + tool contracts + generated docs. Credential-free.
npm run verify:live    # the four live smoke tests. NEEDS REAL CREDENTIALS.
```

`verify:all` expands to:

```
verify:packages   build:packages → typecheck:tests → test:packages → test:scripts → guard:all
verify:servers    build:servers  → typecheck:servers → test:servers
contracts:check
generate:check
docs:check
```

`docs:check` (`scripts/check-docs.mjs`) is the documentation gate: relative links and anchors,
documented tool arguments against `contracts/`, tool names that must exist, prose capability claims,
and deprecated env names used as instructions. Historical documents are exempt from everything but
the link check — an archived audit that quotes a past defect must not be reported as committing it.
Each of the five checks has been shown to reject a deliberate violation.

`verify:live` reaches real Postgres / OpenObserve / Bitbucket. It is **not** in CI; run it before a
release.

### What CI actually runs, and how it differs

`.github/workflows/ci.yml`, `windows-latest` + Node 22, one job, credential-free:

```
npm ci → build:packages → install:servers → typecheck:tests → test:packages
       → guard:all → build:servers → typecheck:servers → test:servers
       → contracts:check → benchmark:plan:check (in codebase-index-mcp)
```

It is **not** literally `verify:all`, and the difference matters in both directions:

| | `verify:all` | CI |
|---|---|---|
| `test:scripts` | ✅ | ❌ **not run** |
| `docs:check` | ✅ | ✅ |
| `generate:check` | ✅ | ✅ |
| `install:servers` (`npm ci` per server) | ❌ | ✅ |
| `benchmark:plan:check` | ❌ | ✅ — compact-mode token savings must stay ≥ 40% |

So: run `verify:all` locally before pushing. A green CI does not prove the generated files are in
sync.

`guard:all` runs **without** `--strict`, deliberately: errors block the build, and `size/soft-cap`
stays advisory ([Folder Convention](../reference/folder-convention.md) §5).

### Release readiness — what the gate does not check

`verify:all` proves the code builds, types, tests and boots. It says nothing about whether a release
is *safe to hand over*. Before tagging or handing a server to someone else, confirm by reading:

| | Check |
|---|---|
| Build & runtime | `npm run smoke` works from **built output**, not just `dev` |
| Safety defaults | Least-privilege defaults intact; every write gate still off by default and parsed strictly |
| Bounds | Timeouts and limits bounded *and documented* in the README table |
| Config hygiene | Sensitive config via env only; no secret in code, docs, or a committed default |
| Documentation | README covers setup, run, tool list, and a sample input/output; security limitations named |
| Change hygiene | The diff is minimal and scoped; error messages stayed actionable |

Then `npm run verify:live` for the real backends. Verdict is **ready** or **blocked with a named
blocker** — not "probably fine".

*(Absorbed from the `mcp-release-checklist` authoring skill, archived 2026-08-03. That skill listed
`start` where the vocabulary is `smoke`, and omitted `verify:all`, `verify:live`, `contracts:check`
and `generate:check` entirely — the whole gate. This section is the corrected successor.)*

---

## 5. Test layers

| Layer | Where | Needs a build? | Catches |
|---|---|---|---|
| Package unit | `packages/*/src/**/*.test.ts` | no | primitives, the SDK pipeline, the guards |
| Server unit | `<server>/src/**/*.test.ts` | no (tsx) | tool definitions, response envelopes, config parsing |
| Script unit | `scripts/**/*.test.mjs` | no | agent-config discovery, env aliases, the manifest shim |
| Integration harnesses | `codebase-index-mcp/scripts/test/*.mjs` | **yes** | extraction, graph resolution, the refactor engine |
| Smoke | `<server>/scripts/smoke-test.mjs` | **yes** | module init order, transport wiring, startup failure |
| Contract | `contracts/` via `contracts:check` | **yes** | any change to `tools/list` |
| Live smoke | `verify:live` | yes + credentials | the real backends |

Two properties worth knowing:

- **`@mcp/testing` routes through the real `dispatchToolCall`.** Validation, guards, error mapping
  and profile serialization are production code paths, so a test that passes there cannot pass for a
  reason the server would not reproduce.
- **`contracts:check` is also the boot check.** It starts all five servers over a real stdio
  handshake with placeholder env, which is what catches a module that compiles but cannot load.

**Heavy runs share a RAM budget.** `verify:all`, `verify:packages`, `verify:servers`, `run-servers.mjs test`
and codebase-index's `run-tests.mjs` take a machine-wide lock, `~/.claude/locks/heavy-check.lock`
(`scripts/lib/heavyLock.mjs`): two sessions' gates side by side made the latency bounds flake
(`test:freshness-worker` 277 ms against 250). Since H-6b (`scripts/lib/heavyLockBudget.mjs`) several runs
hold it at once while Σ of their declared MB plus the newcomer's ≤ free RAM + the holders' measured working
set (each at most its declaration) − 4096 MB, recomputed every poll; the first waiter alone (no holder at
all) needs only free RAM ≥ its declared MB + 2048, below the reserve too (owner, 5 Nov). Declared MB: `--ram-mb N`, else the
class's p95 × 1.5 after 3 measured runs (floor 512; 2000 for a dotnet class — `wecbe-build:` / `wecbe-test:`
or `dotnet` in class or command), else 8000 dotnet / 1500 other. Exclusive (waits for all, blocks all):
`--cost large`, a `.sln` build, a Release publish, a Docker build, `verify:all`, a codebase-index run of
wec.be. At most 7 runs hold it at once (runs, not workers: the lock cannot see how many workers a run
starts, so each caller still limits its own, for example pytest `-n`, vitest `--maxWorkers`), at most
2 harness suites (run-tests, run-servers test, verify-*) and one wec.be .NET run (class
`wecbe-build:` / `wecbe-test:`, or `dotnet` in class or command from a wec.be cwd) at a time, whatever the
budget. Each holder keeps a slot, `heavy-check.lock.holders/<token>.json`,
and its own OS-owned name (alive exactly while the holder lives, asked by listening — a connect probe
reads a holder blocked in spawnSync as dead once its pipe instances are used); admission is decided only
under a short admission name, so two callers never count the same RAM. An exclusive holder takes the
lock's single name, which every older-version caller needs: neither runs beside the other. While shared
holders run, each has a small keeper process that re-takes that name within one poll (2 s) of the holder
holding it leaving, so an older caller gets in beside shared holders only in that ≤ 1-poll window. While it
holds the name it puts the lock file back if a releasing holder removed it, and it stops once its holder's
own name is free (a `taskkill /F`ed holder whose pid was reused). Known
transitional limit: a nested child running an older version under a new shared parent that does not hold
the name may wait for its own parent (older code looks for the parent only in the name's holder file); it
ends once every wrapper runs the new deploy. A caller that does not fit prints why (`Σ … MB > budget … MB`,
`exclusive …`, a cap, or `alone: needs N MB …, free M MB`, also shown by status) and waits, up to 30 min
(`MCP_HEAVY_LOCK_TIMEOUT_MS`), then exits 75; a holder whose pid is gone or that is older than 3 h is
broken. Nested entry points inherit the hold through `MCP_HEAVY_LOCK_TOKEN`. `CI=true` or `--no-lock`
skips it, so CI is never held. `node scripts/heavy-lock.mjs status [--json]` shows Σ declared / BUDGET, every holder
with its declared and measured MB (and `SILENT N min` when its process tree used almost no CPU for 10 min
or more: maybe stuck, or waiting on a container or the network; a hang that burns CPU is not marked), and every
waiter (pid, command, cwd, since when, alive) with its recorded ancestors up to the Claude session
process, marks one with a recorded ancestor gone `launcher gone (session alive)` — a shell stopped
while its child lived on, as in both 4 Nov incidents — and one whose whole recorded chain up to the
session is gone `ORPHAN`. The lock is first come, first served: a caller takes a numbered ticket in
`heavy-check.lock.waiters/` beside the lock the moment it arrives, and only the oldest live ticket may
take the lock, however fast the others poll — except that a later run may pass a first waiter that does
not fit, while that one has waited under 10 min; a ticket whose pid is gone, whose waiter lost an ancestor,
or that has not been touched for 60 s is skipped and removed. Status lists waiters in ticket order with
their position, names each one's repo (its cwd's git common dir) and Claude session id (the
`claude` process heading its lineage, matched in `~/.claude/handover/.sessions.jsonl`; `unknown`
otherwise) so a waiter's leader knows whose leader to ask, drops dead and silent tickets, and kills
nothing. Other repos (wec.be's
`dotnet-build-safe.ps1`) run a deploy copy, not the tree: `npm run heavy-lock:deploy` copies
`heavy-lock.mjs` and its imports (builtins only) to `~/.claude/mcp/deploy/heavy-lock/<sha>-<n>/` and
writes the stable entry `~/.claude/mcp/deploy/heavy-lock/heavy-lock.mjs`, so a merge changes their lock
only when a leader deploys it. It refuses uncommitted copied files (or a tree git cannot read) unless
`--allow-dirty`, and any import it did not copy. The stable entry exits **78** when the deploy is broken
(no or bad `current.json`, its copy pruned, a module missing) — never 0/1, the lock's 75/76 or 130 — so a
wrapper can tell "re-deploy" from a build result. Each run that holds the lock is measured (H-6a): repo,
session, class (`--class <name>`, else repo + command), declared cost (`--cost small|large`, `--ram-mb N`, and
the MB admitted by), duration, exit and the peak working set of its whole process
tree, detached build servers (VBCSCompiler, csc) included, sampled every 1 s
(`MCP_HEAVY_LOCK_SAMPLE_MS`; `MCP_HEAVY_LOCK_SAMPLE=off`) by a PowerShell helper costing ~25 ms a
sample (~2.5 CPU-s a minute, ~150 MB), into `heavy-check.lock.history.jsonl` (2 MiB, then rotated to
`.history.1.jsonl`). `node scripts/heavy-lock.mjs history [--class x] [--repo r] [--json]` prints peak
MB and duration p50/p95/max per class. Windows only; the first sample lands ~2 s in, so a shorter run
records no peak. The helper DLL is compiled once into the temp dir with a sha256 beside it
(`MCP_HEAVY_LOCK_SAMPLER_CACHE` moves it); one that fails its sum is rebuilt and one that will not load is
compiled in memory for that run (`sampling.helper`: cached / built / memory). The lock is released before
the record is written. The wrapped command gets every argument literally: on Windows an `.exe` it
resolves (PATH + PATHEXT) runs with no shell, and a `.cmd`/`.bat` (npm) or a builtin goes through
`cmd.exe` with each argument quoted and every metacharacter (`> & | ( ) ^ % !` …) caret-escaped, so
`-- "a && b"` is one argument, never two commands. A waiter whose ancestor dies while it waits stops (exit 76) instead of taking the lock later
for nobody; an ancestor already gone when the wait began (a spawn-and-exit wrapper) does not count.
The first time status or a waiter sees the holder flagged either way is kept in `heavy-check.lock.orphan.json`
(`orphanSince`, cleared when the holder changes or frees); after `MCP_HEAVY_LOCK_ORPHAN_MINUTES`
(default 10) status and each waiter's "held by" line print `taskkill /PID <pid> /T /F`. A leader runs
it only on the owner's yes; the tool kills nothing and never frees a lock whose holder lives.

**Only the harnesses a change needs.** `node scripts/run-tests.mjs --changed [<base>]` in
`codebase-index-mcp/` (base: the merge-base with `origin/main`; add `--list` to preview) selects harnesses
from the files changed since `<base>`, committed or not, through the checked-in map
`codebase-index-mcp/scripts/test-map.json` (harness → path globs, workspace-relative). It fails safe: a
changed file no glob covers runs the whole suite, `test:unit` and `guard:no-llm-runtime` always run, and
only the map's `skip` paths (other servers, pure docs) and `none` entries (root files no harness loads, one explicit path each) are left out, each printed with its reason.
`test:test-select` fails when a `test:*` script has no map entry. It is a pre-commit shortcut, not the gate.

Server test files were type-checked by **nothing** before S-39 — each server's build excludes
`*.test.ts` and the root `tsconfig.test.json` covers `packages/` only. Each server now has its own
`tsconfig.test.json` and `typecheck` runs both passes.

---

## 6. Changing something — the loop

| You changed | Then |
|---|---|
| A package | `npm run build:packages` — servers read `dist/`, not source |
| A tool's shape | `contracts:update -- --server <key>`, **read the diff**, `generate:all` |
| An env var | edit `packages/manifest/src/envSpecs/<server>.ts`, then `generate:all` |
| A server's `src/` | `npm run build` in that server, then restart it in your agent (`/mcp`) |
| A file's location | **`rm -rf dist && npm run build`** — see §7 |
| A doc | nothing, unless it is inside `<!-- BEGIN/END GENERATED -->` markers, in which case you edited the wrong file |

### The generated files

```bash
npm run generate:all      # tools → .env.example → README blocks
npm run generate:check    # fails on drift
```

Rendered from `@mcp/manifest`: each server's `.env.example`, the marked blocks in its `README.md`,
and its tool list. Everything outside the markers is preserved byte-for-byte. `mcp:doctor` reports a
stale generated file per server as a warning.

---

## 7. The two things that will waste your afternoon

### `tsc` does not prune `dist/`

After renaming or moving a source file, the old compiled module stays at the old path **and still
loads**. Anything importing by path — the `.mjs` harnesses under `scripts/`, or your own probe
script — silently keeps running the stale code. This has already produced one verification that
reported *"identical"* while executing the previous build.

```bash
rm -rf dist && npm run build      # there is no `clean` script for servers
npm run mcp:doctor                # reports "WARN dist stale build output: …" (backlog B-12)
```

Run the doctor after any rename, before you trust a measurement.

### Generated files are not editable

Editing `<server>/.env.example` or a `<!-- BEGIN/END GENERATED -->` block by hand works right up
until the next `generate:all` silently reverts it. `generate:check` catches it — but only inside
`verify:all`, and **not in CI**, so a hand-edit can survive a push. Edit
`packages/manifest/src/envSpecs/<server>.ts` instead.

---

## 8. Debugging

**Nothing may write to stdout.** On a stdio transport, stdout *is* the protocol channel — a stray
write corrupts the stream. `console.log` is a guard finding; the injected `@mcp/core` logger writes
to stderr, and `createMcpServer` redirects `console.*` to stderr on start (`protectStdout`, default
true).

```ts
ctx.logger.info("event_name", { field: value });   // already scoped with tool + requestId
```

Redaction happens in the logger, not at each call site, so it cannot be forgotten. Never return a
credential from `describeConfig` — it reaches both stderr and the `health_check` payload. Report
whether a secret is *present*, not what it is.

### When a server will not start

1. `npm run mcp:doctor -- --server <key>` — `build` / `config` / `env` / `skill` / `start`, and it
   never prints a secret value.
2. `npm run smoke` in the server — a real handshake, with the failure in the open.
3. `npm run contracts:check` — boots all four with placeholder env; if this passes and your agent
   does not, the problem is configuration, not code.
4. Read the `config` line from the doctor. A server registered under an unexpected
   `<key>-<suffix>` shows up there and nowhere else.

### Common failures

| Symptom | Cause |
|---|---|
| `ERR_MODULE_NOT_FOUND` on `@mcp/manifest` | packages not built — `npm run build:packages` |
| A server builds but a script fails to import from `dist/` | stale `dist/` — `rm -rf dist && npm run build` |
| `contracts:check` red after an unrelated change | you edited a tool description or schema; read the diff before re-snapshotting |
| `generate:check` red | a hand-edit to a generated file, or a manifest change without `generate:all` |
| `tier/unknown-package` | a new package with no row in `packages/cli/src/guards/rules.ts` |
| `codebase-index` rejects a path | pass the **exact** `repoPath` string `list_repositories` returned — do not change drive-letter casing or slash style |
| `better-sqlite3` fails to build | install VS C++ Build Tools — there is no fallback backend (MCP-ISSUE-061(j)) |

---

## 9. Working with the MCP servers themselves

This repo is indexed by its own `codebase-index` server. `.claude/rules/mcp-hard-mode.md` is the
operating policy — MCP-first for code analysis, with `search_regex` / `get_symbol_source` in place of
grep and `read_file`, and `rename_assist` / `refactor_replace_preview` in place of hand-editing many
files.

Registered repoIds: **`mcp-local`** (this workspace) and **`codebase-index-mcp`** (the sub-project).

Keep `watch_repo` off unless actively debugging, and stop it immediately after.

### One shared codebase-index over HTTP (R4)

By default every Claude session spawns its own `codebase-index` over stdio, so the index runtime sits in
memory once per session. Served over HTTP instead, one process on `127.0.0.1` answers them all:

```bash
node scripts/install-mcp.mjs --server codebase-index --transport http   # env file + http registration
node scripts/serve-http.mjs --server codebase-index                      # run it (foreground)
node scripts/serve-http.mjs --server codebase-index --task print         # the logon task; --task register adds it
npm run mcp:doctor -- --server codebase-index                            # [http]: 401 without the token, initialize with it
node scripts/install-mcp.mjs --server codebase-index --transport stdio  # back to one process per session
```

- The installer moves the server's env into `~/.claude/mcp/http/codebase-index.env.json`, adding
  `CODEBASE_INDEX_HTTP_PORT` (default 7341) and a generated `CODEBASE_INDEX_HTTP_TOKEN`; the Claude Code
  entry becomes `{ type: "http", url, headers: { Authorization } }`. Re-runs keep both. The stdio entry it
  replaced is kept in `~/.claude/mcp/stdio/codebase-index.json` (never overwritten by an http one), which is
  where the `code-stdio` profile of `~/.claude/mcp/build-profiles.mjs` takes its entry from.
- **The logon task** (`--task register`) is registered from an XML definition (`schtasks /Create /XML`, no
  elevation), not from `schtasks` flags. Triggers: the current user's logon, plus daily 08:00 with
  `StartWhenAvailable` (a missed 08:00 runs on wake). Settings: `IgnoreNew` for a second instance, and
  not stopped or refused on battery, no execution limit. The flag form refuses to start on battery, kills the
  server when the laptop leaves AC (the 26 Oct outage), caps a run at 72 h and cuts `/TR` at 261
  characters (the `--log` path). It does not run all day by design: a shutdown ends the server, the next
  logon or morning starts it. The task has no repetition or restart-on-failure and is not a service; restarting
  a crashed server is the supervisor's job (next bullet). A task first registered from an
  elevated prompt has an ACL that gives its user read only, so a normal prompt gets "Access is denied" on
  `/F` (and on `/Delete`): delete it once from an elevated prompt, then `--task register` replaces it freely.
- **The supervisor respawns a server that exits on its own** (MCP-ISSUE-115). Before, any exit ended the
  supervisor too and the port stayed dark until the next logon or 08:00 (clients: `CONNECT_TIMEOUT`). Now it
  waits 1 s, doubling per restart to at most 30 s, and gives up after 5 restarts inside 10 min (a server that
  dies on start must not spin); `--restart`, which kills the whole tree, is not a crash, and neither is exit
  code 0 (the server exits 0 only after a signal-driven shutdown: recorded as `stopped`, not respawned). A
  `--restart` that finds the port free between respawns kills the waiting supervisor named in `running.json`
  (`supervisorPid`) before `/Run`. A second supervisor started while the port is held exits at once and
  records nothing. Every start, respawn
  and give-up is one JSON line (time, pid, exit code or signal, reason; no env, no args) in
  `<deployRoot>/<key>/restarts.jsonl`, trimmed past 64 KiB, and a `supervisor_*` line in the server log.
  `mcp:doctor`'s `[restarts]` check shows the last five: warn on a respawn in the last 24 h, fail when the
  supervisor gave up. Sessions are re-adopted after a respawn as after any restart (below).
- The server listens only when started with `--transport http`; an HTTP port in a stdio entry's env is
  ignored. It binds 127.0.0.1, refuses a foreign `Host`/`Origin` (403) and a missing token (401). Its socket
  timeouts are set, not Node's defaults (MCP-ISSUE-115): an idle keep-alive socket stays open 65 s (Node's
  5 s let a client reuse a socket the server was closing — `ECONNRESET`), headers must arrive within 70 s, a
  whole request within 70 s; answering is not bounded, so a long tool call is never cut.
- Shared across clients: the store, the watchers and the refresh worker. Per client: the protocol
  session and refactor previews — a preview made by one client process is refused to another
  (`PREVIEW_OWNED_BY_ANOTHER_SESSION`; MCP-ISSUE-108, below). A client leaving does not stop a watcher or the
  process.
- **Dev cycle changes:** after `npm run build`, `/mcp` reconnects to the *running* process; it does not
  restart it. Run `node scripts/serve-http.mjs --server <key> --restart` to load a new build: it deploys
  (below), kills the tree that owns the port, `schtasks /Run`s the task, waits for a new listener and prints
  `old -> new` pid (`schtasks /End` does not stop the supervisor).
- **The served process runs from a deploy copy, not the working tree** (V-A). `--restart` (or
  `--deploy-only`, which leaves the running process alone) copies the server's `dist/` and `package.json`
  and the `dist/` of every `@mcp/*` package it reaches to `~/.claude/mcp/deploy/<key>/<sha>-<n>/`;
  third-party `node_modules` entries are junctions to the tree's, `@mcp/*` point at the copies. The
  supervisor serves the deploy named in `current.json` and records what it spawned in `running.json`; with no
  deploy yet it serves the tree and says so. So an `npm run build` in the shared tree changes nothing live
  until the next `--restart`. The newest two deploys are kept, plus the running one; older ones are removed
  link by link (a junction is unlinked, never walked). `mcp:doctor`'s `[deploy]` check names the running
  copy and its sha, and warns when a newer deploy waits for `--restart` or the process serves the tree;
  `[running]` still reports a process started from the tree's `dist/` that is older than it.
- **Nothing in the served process tree holds a file under the working tree open**, so `npm install` /
  `npm rebuild` in the tree no longer fail `EBUSY` while it runs. Four parts make that true:
  - *Native code is copied.* The OS locks a loaded `.node` / `.dll`, and a junctioned one is loaded from
    the tree's real path. A package holding one (better-sqlite3, the tree-sitter grammars,
    sqlite-vec-windows-x64), and each package that depends on one (sqlite-vec resolves its binary from
    its own real path), is copied into the deploy's `node_modules`; the rest stay junctions. The same
    holds inside a copied package's nested `node_modules`, and a package whose nested `node_modules` holds a
    native one (tree-sitter-typescript ships its own tree-sitter-javascript) is copied for that.
  - *The supervisor is copied.* The deploy carries `scripts/serve-http.mjs` with its import closure, the
    `@mcp/manifest` closure and the root `package.json` / `tsconfig.base.json` (the manifest's root markers,
    so its `WORKSPACE_ROOT` is the deploy). The logon task still starts the tree's `serve-http.mjs`; it only
    hands off — `chdir`s into the current deploy, runs that deploy's supervisor with the same arguments and
    waits. `--restart` kills from the hand-off process down, so the task instance has ended before `/Run`;
    it kills only a listener whose parent is `serve-http.mjs --server <this key>` (the hand-off above it
    only when that is the same and older), and refuses with an error for anything else on the port.
    Two limits follow from the hand-off:
    - **No fallback when the deploy's supervisor dies.** The hand-off exits with its code; it does not
      serve from the tree instead. The server stays down until the next logon, 08:00 or `--restart`.
    - **A cleaned tree stops the logon start.** The tree's copy is still *read* at each start, through
      `@mcp/manifest`: after `clean:packages` (or with `scripts/` broken) the logon task fails before it
      reaches the hand-off, though the deploy is intact. Rebuild (`npm run build:packages`) before the next
      logon or 08:00.
  - *Pruning never breaks a live deploy.* An old deploy is skipped while a process names it on its command
    line (`running.json` is overwritten by any supervisor start, so it can be wrong), and its native files
    are deleted first, so a still-mapped binary (EPERM) stops the delete before any JS goes. Renaming the
    dir is no guard: Windows allows it while a file in it is mapped (measured).
  - *Every process's working directory is the deploy*, not the shell's.
- **The deploy record proves what it holds.** `deploy.json` (and `current.json`) carry `head` (full HEAD),
  `dirty` (uncommitted changes under any copied source path, scripts included), `stale` (dirs whose `src/`
  is newer than their `dist/` — edited since the last build) and `hash`, the copy integrity hash (sha256
  over dist, scripts and root markers; `node_modules` excluded). The hash proves the copy has not changed
  since the deploy, not that its dist matches the source: the staleness signal is the src/dist mtime
  warning. `[deploy]` prints HEAD, clean/dirty and the hash, recomputes the hash of the running copy and
  **fails** when it no longer matches; a dirty or stale deploy, a deploy with no hash (made before this) or
  a supervisor running from the tree warns. `--restart` **refuses** a stale build (exit 1, nothing
  copied; the message names the dirs and the build command); `--allow-stale` overrides it, and
  `--deploy-only` only warns.
- **A trial run never touches the live one:** `--deploy-root <dir>` with a `--config` naming another port
  deploys and serves from a scratch root (`--deploy-only`, then start without `--restart`, which would
  `/Run` the live task).

#### After the served process restarts

- **No `/mcp` is needed** (MCP-ISSUE-103). At initialize the transport records each session id with the
  sha256 of the bearer that opened it, in `<state dir>/http-sessions.json`. The state dir is
  `.codebase-index-state` beside the index DB. After a restart, a request carrying that id and that bearer is
  re-adopted. A different bearer (the token rotated) gets 404 and must re-initialize. Every client shares the
  one bearer, so this proves the caller holds the server's token, nothing more.
- **Previews survive because ownership is per client process** (MCP-ISSUE-108), not because the session does.
  Claude Code does not resend its old session id after a restart; it silently initializes a new session. A
  refactor preview or rollback is owned by the client process — its pid (resolved from the loopback socket),
  that process's start time (so a reused pid is someone else) and the bearer — so the new session of the same
  Claude process still applies and rolls back what it made before the restart. Another Claude session is
  another process and is refused, before and after a restart. If the pid or its start time cannot be resolved,
  the owner falls back to the session id, which a restart does not keep (fail closed). Resuming a conversation
  in a new Claude process (`claude --resume` / `--continue`, or any restart of Claude) is a new pid: it cannot
  apply the old process's previews; make new ones (previews expire after 30 min anyway). Over stdio the owner
  is the server's parent process.
- **The approval secret persists** (MCP-ISSUE-104). `serve-http` creates
  `~/.claude/mcp/http/codebase-index.approval-secret` on first start: 64 hex characters, owner-only
  (`icacls /inheritance:r /grant:r <user>:F` on Windows). It reuses the file and passes it as
  `CODEBASE_INDEX_REFACTOR_APPROVAL_SECRET` unless the env file sets one, so approval tokens outlive a
  restart. Over HTTP the server refuses to start without a secret; over stdio it generates one per process.
  Deleting the file invalidates every outstanding token.
- **Watchers are not restored, by policy.** The index is watchless by default
  (`CODEBASE_INDEX_WATCH_AUTO_START_ENABLED=false`, *Watch Usage Playbook* in `.claude/rules/mcp-hard-mode.md`).
  A `watch_repo` started before the restart is gone; start it again if the debug session still needs it.
- **In-flight runs are not resumed.** A run cut off by the restart wrote no run record, so the next query's
  freshness gate sees the tree as unindexed and starts its refresh again. Its marker
  (`running-<repo>-<pid>-<n>.json`) names a dead pid and is ignored (MCP-ISSUE-101 part 5). The exception is an
  explicit `index_repository` with `mode: "full"` on a clean tree: the gate cannot tell it was cut off, so run
  it again.
- **After switching a server's transport (stdio ↔ http), restart each Claude session.** `/mcp` reconnect
  only re-dials the new entry; it does not reap the old stdio child, which stays alive under the session
  (seen on the R4 rollout: a stdio `dist/index.js` still running after the http switch) and keeps its own
  index runtime in memory. To tell which process answered, compare `health_check.server.pid` /
  `buildAt` with the served process.

---

## 10. Before you commit

```bash
npm run verify:all
```

Then read [Contribution Guide](../../CONTRIBUTING.md) for the commit and review conventions.

---

## Related

- [Onboarding](../guides/onboarding.md) · [Contribution Guide](../../CONTRIBUTING.md)
- [Server Development Guide](../servers/server-development.md) · [Tool Development Guide](../servers/tool-development.md)
- [Conventions](../reference/conventions.md) — every rule, sorted by what enforces it
- `docs/development/ci.md` — what CI covers and what it deliberately does not
