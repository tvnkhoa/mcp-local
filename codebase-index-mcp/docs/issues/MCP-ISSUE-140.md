## MCP-ISSUE-140 — two intermittent CI timing reds: a padded search ~2 s after a run lands, and a 4.3 s server-thread block

- **Status:** OPEN 2026-12-29 (row 1, branch `wt/ci-timing`). Both causes are LIKELY, not proven. This change only adds
  measurement; no assertion, bound or product code changed. The next CI runs should show which cause holds.
- **Scenario:** CI 52277904565 on ec87cec, attempt 1 (28 Dec), a slow runner (suite 902.8 s; attempt 2 on the same SHA was
  green in 787.9 s). The commit changed only `scripts/lib/heavyLock*` and one doc.
  - `test:freshness-worker` (a): 15 `small` searches took 50-77 ms, the last **2049 ms** (bound 1000).
    CI 48025381678 attempt 1 (8 Dec) had the same shape: 17 fast ones, then **2082 ms**.
  - `test:index-lock-contention` (b): one server-thread block of **4309 ms** (bound 3281) in a read of `small`, plus 799
    and 1297 ms. Attempt 2, green, still had a 1148 ms block.
- **Tool/query attempted (MCP):** `search_symbols{strategy:"name"}` while a run rewrites another repo of the same DB.
- **Expected vs actual:** a search of a repo that did not change answers in < 1 s, and no call holds the server thread.
- **Impact:** intermittent red CI. If the likely causes hold, the served server has the same stalls on a slow disk.

### (a) d1, likely: slow disk reads right after a run lands (OPEN)

- 2049 and 2082 ms sit just above `DEFAULT_PADDING_WAIT_MS` (2000). Both were the last search of the window, posted about
  when the run landed and cleared the KNN memo. The window ended ~2 s later, so the last `big` poll probably waited as long.
  With two lanes and one `big` scan at a time, queueing behind that scan (MCP-ISSUE-136) does not explain both.
- The refresh worker posts its result and only then runs the PASSIVE checkpoint (`refreshWorker.ts`, after
  `port.postMessage({ type: "result" … })`). In a local trace that checkpoint wrote 40 022 pages (~156 MB) in 672 ms, and
  both lanes' first rescans ran during it.
- **Against it:** a scratch probe with a 38 000-page checkpoint (1.2-1.3 s) moved the `small` scan only from 7-8 to 9-12 ms
  and the `big` one from 51 to 73-89 ms. The checkpoint alone does not block readers; a slow CI disk is an inference.
- On an overloaded local machine a `small` search took 2725 ms with NO padding scan in it, so a slow search is not always
  the padding. The new lines tell the two apart.

### (b) d2, likely: `git` is started synchronously on the server thread (OPEN)

- Node's `execFile` waits for the result asynchronously but creates the process synchronously. The freshness gate starts
  `git status` on that path (`gitHelpers.ts`), and the comment above `headShaPlan` there already records 1.9 s for one spawn.
- Local trace of server A's main thread (200-file fixture, busy machine): 14 git spawns, 122 ms at most. Outside start-up
  no SQLite call exceeded 3 ms. A second trace saw no SQL write on that thread, so no wait for the write lock, and file
  writes of the run marker, ledger and lock of 28 ms at most.
- No CI trace shows the call that took 4309 ms.

### What was added (prints only)

- `_lagSampler.mjs`, `LAG_SAMPLER_OBSERVE=1` (both harnesses set it; `LAG_SAMPLER_OBSERVE=0` turns it off): each KNN
  search's wait in its lane's queue and its own scan time, each WAL checkpoint, and the longest synchronous process
  creation, SQLite or fs call inside each late tick.
- `startStallProbe`: a separate process that times its own timer, a 4 KB write + fsync and a `git` spawn. It fails nothing;
  a silent probe is printed as such.
- Both harnesses print these as `[metric]` lines, which `run-tests.mjs` shows on green runs too.
- Checked: with every lane held on the real worker client, a search answered `budget` after 2013 ms and its line said queue
  2600 ms, scan 0. `test:index-lock-contention` once each way: longest late tick 102 ms with the observer, 120 ms without.
- How to read a red:
  - (a) high `lane queue` = MCP-ISSUE-136 again; high `scan` beside a checkpoint = d1; `no padding scan` = neither.
  - (b) the block's longest sync call is named; `git spawn` supports d2. Slow probe values at the same time point to the
    machine, but the probe also feels disk load that the server causes, so they do not clear the server.

- **Workaround used:** rerun of the failed CI attempt.
- **Enhancement proposal:** decide after CI data: move the checkpoint away from the first searches after a landing, start
  `git` off the server thread, or judge samples against a machine-stall control.
- **Evidence:** `~/.claude/handover/briefs/2026-12-29-mcp-local-ci-timing-evidence.md`.
