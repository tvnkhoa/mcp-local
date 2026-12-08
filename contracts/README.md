# Tool Contract Snapshots

One file per MCP server, holding the exact `tools/list` response that server advertises.

`tools/list` **is** the public API: it is everything a client sees before calling anything. A tool
rename, a dropped field, a changed enum, or a loosened `required` array is a breaking change that
no TypeScript check will catch — the types stay valid while the contract shifts underneath.

These snapshots turn "did I change the API?" from a code-review judgement call into `git diff`.

## Commands

```bash
npm run contracts:check     # verify — non-zero exit on any drift
npm run contracts:update    # regenerate after an intended change, then commit the diff
node scripts/contract-snapshot.mjs --server bitbucket-mcp    # one server
```

`contracts:check` requires every server to be built, because it captures from a real stdio MCP
handshake rather than by reading source. It boots the manifest `entry`, the entry the installer
registers: the esbuild bundle `dist/bundle/index.js` for every server but board-mcp (`dist/index.js`).

## What a failure means

```
DRIFT  bitbucket-mcp          8 -> 8 tools
         at: tools.0.description
   committed: "Create a pull request. Disabled unless BITBUCKET_WRITE_ENABLED=true. ..."
     current: "Create a PR. Disabled unless BITBUCKET_WRITE_ENABLED=true. ..."
```

Two possibilities:

- **Unintended** — a refactor changed the contract by accident. Fix the code.
- **Intended** — run `npm run contracts:update` and commit the snapshot diff *alongside* the change,
  so the contract change is visible in review rather than implied.

## How the snapshots stay deterministic

Reproducibility is the whole value; a snapshot that varies per machine is noise.

- **Every env var the manifest declares is overridden.** Required vars and one representative per
  `group` get a fixed placeholder; everything else is *unset* so the server falls back to its own
  defaults. A developer's real credentials can neither leak in nor change the output.
- Optional vars are deliberately unset rather than given a placeholder. A made-up value for
  something like `POSTGRES_ALLOWED_ENVIRONMENTS` is not harmless — it is a filter that matches
  nothing, and the server refuses to start.
- Tools are sorted by name and every object key is sorted, so a diff shows semantic change rather
  than serialization order.
- The server list comes from `@mcp/manifest`, so a new server is picked up automatically.

## Current contracts

| Server | Tools | Advertises annotations |
|---|---|---|
| `codebase-index` | 43 | **yes** — migrated to `@mcp/sdk` (S-31…S-33) |
| `postgres-mcp` | 22 | **yes** — migrated to `@mcp/sdk` (S-25) |
| `observe-mcp` | 10 | **yes** — migrated to `@mcp/sdk` (S-24) |
| `bitbucket-mcp` | 26 | **yes** — migrated to `@mcp/sdk` (S-23) |
| `sqlserver-mcp` | 14 | **yes** — built on `@mcp/sdk` |
| `board-mcp` | 23 | **yes** — built on `@mcp/sdk` |
| **Total** | **138** | all six |

Servers on `@mcp/sdk` advertise MCP annotation hints (`readOnlyHint` / `idempotentHint` /
`destructiveHint` / `openWorldHint`), which the SDK derives from each tool's declared annotations.
In every migration so far this was an **additive** contract change, reviewed via the snapshot diff: names,
descriptions and input schemas stayed byte-identical.

Clients use these hints to decide what may be auto-approved. Across the workspace the 35 tools marked
**not read-only** are:

| Server | Not read-only | Of which destructive |
|---|---|---|
| `bitbucket-mcp` | `create_pull_request`, `add_pull_request_comment`, `merge_pull_request`, `commit_files_apply`, `create_branch`, `delete_branch` | `merge_pull_request`, `delete_branch` |
| `postgres-mcp` | `write_apply`, `write_rollback`, `migration_apply`, `migration_add`, `ddl_apply`, `ddl_create` | `write_apply`, `write_rollback`, `migration_apply`, `ddl_apply` |
| `sqlserver-mcp` | `execute_routine`, `write_preview`, `write_apply` | `execute_routine`, `write_apply` |
| `codebase-index` | `index_repository`, `watch_repo`, `refactor_replace_apply`, `refactor_replace_rollback`, `refactor_symbol_migration`, `change_value_representation` | all but `watch_repo` |
| `board-mcp` | `new_unit`, `weigh`, `claim`, `touch`, `hold`, `release`, `advance`, `reopen`, `queue_spec`, `amend`, `acknowledge`, `discover`, `reserve`, `notes_write` | `new_unit`, `weigh`, `release`, `reopen`, `amend`, `notes_write` |

`migration_add` and `ddl_create` write a new migration file and change no database; `execute_routine`
is destructive for every routine because the catalog records nothing about whether a procedure
writes ([ADR 0004](../docs/decisions/0004-tsql-guardrail-policy.md)).

Two of those deserve the note, because a reviewer will read them as too strict or too loose:

- `index_repository` is destructive but touches **only derived state** — it replaces the SQLite
  graph and prunes entries for deleted files, and cannot alter a line of the repository it reads.
- The two preview refactor tools (`refactor_replace_preview`, `rename_assist`) are read-only yet
  **not idempotent**: they write nothing to the working tree, but each call mints a new previewId
  and approval token. `refactor_symbol_migration` and `change_value_representation` are a preview
  with `dryRun:true` (the default) but **apply** with `dryRun:false` plus a prior call's
  `previewId` + `approvalToken`, so one tool carries both and is annotated destructive.

`openWorldHint: true` follows where the call goes — **66 of 115** tools reach a database or remote API:

| Server | Open-world | Closed-world (answered from local config or files) |
|---|---|---|
| `bitbucket-mcp` | 26 / 26 | — |
| `postgres-mcp` | 19 / 22 | `list_environments`, `migration_add`, `ddl_create` |
| `sqlserver-mcp` | 12 / 14 | `list_environments`, `health_check` |
| `observe-mcp` | 9 / 10 | `list_environments` |
| `codebase-index` | 0 / 43 | all — it reads only the local repository and its SQLite index |

Tool advertisement is **not** env-dependent in any server: write-gated tools such as
`create_pull_request`, `write_preview`, `migration_apply`, `ddl_apply` and `execute_routine` are always listed, and the gate is
enforced when they are called. That is why one snapshot per server is sufficient — verified by
listing tools with the write flags both off and on.

## Why this exists (migration-plan step S-06)

It is the prerequisite for migrating a server's internals onto `@mcp/sdk` (steps S-23…S-33). Those
migrations rewrite how tools are declared and dispatched, and the only guarantee that matters is
that clients cannot tell. The snapshot is that guarantee.
