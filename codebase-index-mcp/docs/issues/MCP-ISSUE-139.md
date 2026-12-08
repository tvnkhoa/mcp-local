## MCP-ISSUE-139 — postgres/sqlserver/observe/bitbucket-mcp answered initialize after 7.5–45 s: one scanned file open per module

- **Status:** FIXED 2026-12-08 (row 7 of 8 Dec, wt/fast-start): the four stdio servers are registered by an esbuild
  bundle, `dist/bundle/index.js`. The live registrations move after accept (the leader's deploy step).
- **Scenario:** 8 Dec, about 15 sessions on the machine. wec.communication-hub could not reach postgres-mcp: the
  four stdio servers answered MCP `initialize` after 18–54 s, past Claude Code's 30 s connect timeout. The stopgap
  was `MCP_TIMEOUT=90000`. This is the same cause as MCP-ISSUE-124, which had fixed codebase-index-mcp only.
- **Tool/query attempted:** none, start-up itself. The probe spawned the registered command and timed spawn →
  `initialize` answered (`~/.claude/handover/briefs/2026-12-08-mcp-local-fast-start-raw/mcp-handshake.mjs`).
- **Expected vs actual:** expected about a second. Actual: 7.5–45 s, with postgres-mcp's first stderr line (config
  load) only after 19.6 s, so the time went to module load. Measured in postgres-mcp:
  - Importing the SDK plus `pg` loads 245 files (ajv 63, zod 84, pg 14).
  - A CPU profile shows wall time 6.0 s but CPU only 1.5 s. Self time goes to `open` 1.5 s,
    `getPackageScopeConfig` 1.45 s, `getNearestParentPackageJSON` 1.45 s and `readFileUtf8` 0.7 s. Compiling
    takes 0.1 s.
  - Opening an existing file costs 1–7 ms median and up to 30 ms. Opening a missing file costs 0.14 ms.
  - Reopening the same unchanged file costs the same each time.
  - The on-access scanner is Sophos Intercept X; Windows Defender's real-time protection is off. Its settings
    were not changed.
  - Machine load (CPU 66–80%, one node process on all 16 cores) raises the cost of each open, but under the
    same load a bundle starts in ≤ 1.7 s.
- **Impact:** a session that starts while the machine is busy shows the four servers as failed.
- **Workaround used:** `MCP_TIMEOUT=90000` in the client.
- **Fix:**
  - `scripts/bundle-server.mjs` runs after `tsc` in each of the four servers' `npm run build`. It bundles
    `dist/index.js` into `dist/bundle/index.js`, and `pg-native` stays external. Each bundle holds 183–671
    modules in one file.
  - The manifest `entry` of the four servers is `dist/bundle/index.js`, which the installer registers and
    `contracts:check` boots.
  - The one module-relative read, observe-mcp's `../../docs/service-catalog.json`, resolves from `dist/bundle/`
    as it did from `dist/tools/`.
  - `scripts/bundleBoot.test.mjs` boots each bundle on placeholder config and checks that `initialize` answers
    and that `tools/list` matches the contract. It fails a built server whose bundle is missing or older than
    its tsc output.
- **Before/after (spawn → initialize answered, real registered env, interleaved, same load; evidence
  `2026-12-08-mcp-local-fast-start-evidence.md`):**
  | Server | Modules | dist/index.js | Bundle |
  |---|---|---|---|
  | postgres-mcp | 249 | 12.7–31.0 s | 0.75–1.64 s |
  | sqlserver-mcp | 671 | 17.1–45.2 s | 0.90–1.13 s |
  | observe-mcp | 183 | 9.1–13.3 s | 0.47–0.75 s |
  | bitbucket-mcp | 190 | 7.5–22.2 s | 0.66–1.33 s |
- **Enhancement proposal:** board-mcp still starts unbundled. It is small and repo-bound; bundle it the same way
  if it shows the same delay. A new server gets `dist/index.js` from the template, so bundle it when it is
  registered.
