## MCP-ISSUE-138 — vectorSearchWorkerClient.test.ts hung test:unit silently when a timing assertion failed under load

- **Status:** FIXED 2026-11-17 (row 12, branch `wt/knn-followups`). Found by row 12 (session 66822b8c) while running
  its `test:unit` gate.
- **Scenario:** `npm run test:unit` in `codebase-index-mcp/` on a loaded machine (several sessions running test:unit
  and harnesses at once). The run printed up to test 169 and then nothing for 40 min; the child still running was
  `node --import tsx src/repositories/vectorSearchWorkerClient.test.ts`. Peer runs on other branches (base f345c46,
  without row 12) showed the same child alive for minutes.
- **Tool/query attempted (MCP):** none; a test-runner hang, diagnosed from the process list.
- **Expected vs actual:**
  - **Expected:** a failing assertion is reported (`not ok`) and the file exits.
  - **Actual:** the tests that await unref'd budget timers hold the loop open with
    `const keepAlive = setInterval(() => {}, 1_000)` and clear it only on their last line. A wall-clock assertion that
    fails under load (`< 500 ms`, `< 1_000 ms`, `< 2_000 ms`) throws before that line, the interval leaks, and the
    file never exits. node:test then reports nothing for it: the whole `test:unit` run hangs without a failure.
  - Reproduced: the base file with one such assertion forced to fail (`t0 < -1`) is killed by `timeout 60` (exit
    124) after printing `not ok 6`; with the fix the same probe exits 1 in 6 s.
- **Impact:** a gate that never ends instead of a red; at the merge gate it holds the heavy lock and the wave.
- **Workaround used:** killed the run's own process tree; ran the file alone (exits in 6 s, 24/24).
- **Fix:** every hold-open interval is made by `hold()` and cleared in an `afterEach`, pass or fail. The row's own new
  "answered at once" check uses a race against `setImmediate` instead of a wall-clock bound. With the hang gone, the
  next loaded `test:unit` named the assertion that had been failing: "lane cap: a scan past laneCapMs retires its
  lane" waited a fixed 20 ms for the second lane's cap, which was armed at least 20 ms (stuck-a's budget) after the
  first; it now waits for `retiredCount === 2`, bounded at 2 s.
- **Enhancement proposal:** the same shape (an interval cleared only on success) may exist in other `*.test.ts` files;
  a `--test-timeout` on `test:unit` would turn any such hang into a reported failure.
