## MCP-ISSUE-140 — two intermittent CI timing reds: a padded search ~2 s after a run lands, and a 4.3 s server-thread block

- **Status:** OPEN 2026-12-29 (row 1, branch `wt/ci-timing`). Neither cause is proven. This change only adds measurement;
  no assertion, bound or product code changed. Three CI runs with it were green (*Branch CI runs*, below).
- **Scenario:** CI 52277904565 on ec87cec, attempt 1 (28 Dec), a slow runner (suite 902.8 s; attempt 2 on the same SHA was
  green in 787.9 s). The commit changed only `scripts/lib/heavyLock*` and one doc.
  - `test:freshness-worker` (a): 15 `small` searches took 50-77 ms, the last **2049 ms** (bound 1000).
    CI 48025381678 attempt 1 (8 Dec) had the same shape: 17 fast ones, then **2082 ms**.
  - `test:index-lock-contention` (b): one server-thread block of **4309 ms** (bound 3281) in a read of `small`, plus 799
    and 1297 ms. Attempt 2, green, still had a 1148 ms block.
- **Tool/query attempted (MCP):** `search_symbols{strategy:"name"}` while a run rewrites another repo of the same DB.
- **Expected vs actual:** a search of a repo that did not change answers in < 1 s, and no call holds the server thread.
- **Impact:** intermittent red CI. Whether the served server has the same stalls is not known.

### (a) d1: a padded search waits out its budget when a run lands (OPEN, likely a slow disk, not proven)

What the CI logs show: 2049 and 2082 ms sit just above `DEFAULT_PADDING_WAIT_MS` (2000), and both were the last search of
the window. The window ended ~2 s after the run should have landed, so the last `big` poll probably waited as long. The logs
do not say whether the `small` search waited in a lane's queue or was scanned slowly.

What local runs show:

- **The normal landing is fast.** The refresh worker posts its result and only then runs the PASSIVE checkpoint
  (`refreshWorker.ts`). In one trace it wrote 40 022 pages (~156 MB) in 672 ms. Meanwhile one lane served both repos' first
  rescans, one after the other: `small` 25 ms, `big` 151 ms. The other lane got no search, so that trace says nothing
  about two lanes being slow together.
- **A checkpoint alone does not cause it here.** Scratch probe, 38 000 pages: checkpoint 860-900 ms, `small` scan at most
  5 ms with or without it, `big` 27-32 ms without and 37 ms with it.
- **Held lanes give the CI shape.** With every lane held for 2.6 s from the landing (one-off control), the search took
  2205 ms: `skipped:budget = lane queue 2365 + scan 11`. This shows the shape a queue wait has, not that CI had one.
- **The disk can stall right at a landing.** In a green run (12:10-12:11, 29 Dec) the separate probe process saw one 4 KB
  write + fsync take 2402 ms @+5753. The run landed @+5763, and its checkpoint started only @+8137. A search posted then
  could have waited as on CI; the window had already closed. What stalled the disk is unknown.
- On an overloaded machine a `small` search took 2725 ms with NO padding scan, so a slow one is not always the padding.

### (b) d2: the server thread is held for seconds (OPEN, cause unknown; the four printed CI ticks were mostly one SQL select)

- Node's `execFile` waits for the result asynchronously but creates the process synchronously, and the freshness gate starts
  `git` that way (`gitHelpers.ts`). Two local traces of `test:index-lock-contention` (200-file fixture, busy machine) looked
  at server A's main thread. Each trace file stops before the harness ended, so the claims hold only up to its last row:
  - `trace2b` covers all of the second `big` run (10.8 s, from its run marker to the marker's removal) and 0.9 s more. In that
    part it logged no SQL write on the main thread, so no wait for the write lock there, and no `fs.*Sync` call above 26 ms.
  - `trace3b` ends 10.0 s after the `git` spawns with which both servers appear to start their runs (window 8.7 s). Up to
    there, server start-up included, it logged 11 git spawns of at most 96.5 ms each, and after start-up no SQLite
    `run`/`get`/`all` above 3 ms.
- With the observer on, a 102 ms late tick held a 78 ms `git status` spawn. Nothing local shows a spawn of seconds inside the
  server, and no CI trace names the call that took 4309 ms.
- **A local block of 2.9 s in which the observer saw no git spawn.** `test:freshness-worker` with CI=true went red once in the quiet slot (29 Dec):

  | What | Local time | In the window |
  |---|---|---|
  | server-thread block, 2920 ms | 12:08:58.691-12:09:01.611 | @+229 to @+3149 |
  | probe process: one 4 KB write + fsync, 2488 ms | 12:08:58.892-12:09:01.380 | @+430 to @+2918 |
  | probe process: one `git` spawn, 674 ms | 12:09:01.381-12:09:02.055 | @+2919 to @+3593 |

  The observer's sync calls add up to **228 ms** of the block (longest: `fs.lstatSync` on `big/.git`, 226 ms). The other
  **~2690 ms it could NOT name**; an `execFileSync` would not show either (Limits, below). The disk was slow for more than
  our server at that time. What caused it is not proven:
  - A scheduled Windows restore point is a strong candidate, by timing only. Event log (`raw/eventlog-run8.txt`): snapshot
    started 12:08:56.9, shadow copy volume up 12:09:02.5, restore point done 12:09:06.1. The block lies inside that span.
    It says nothing about CI.
  - Reported by other sessions, no saved output: a file search at about 12:08-12:10, TiWorker from 12:08:17, VSSVC from
    12:08:31.

### Branch CI runs with the observer (29 Dec, 034332b, all green)

GitHub runs 52458076614, 52460382321 and 52462826623. `@+` of a late tick is its end; `@+` of a probe call is its start.

`test:index-lock-contention`, late ticks on server A's main thread:

| Run | Late ticks > 100 ms | Printed tick | Longest sync call in it | Bound |
|---|---|---|---|---|
| 1 | 1 | 352 ms @+6571 | 354 ms, `repositories` row (`getRepository`) | 1793 ms |
| 2 | 6, two printed | 1252 ms @+8525 | 1154 ms of 1271, `index_runs` (`listRecentWorkRuns`) | 2294 ms |
| 2 | | 617 ms @+5661 | 615 ms, a `symbols` select (its cut-off text fits several queries) | |
| 3 | 1 | 379 ms @+6199 | 370 ms, `repositories` row (`getRepository`) | 2099 ms |

`test:freshness-worker`:

| Run | Slowest `small` search | Its padding scan | Run landed | Checkpoint |
|---|---|---|---|---|
| 1 | 102 ms @+3875 | lane queue 1 + scan 13 | @+3870 | 2302 ms @+3869 |
| 2 | 112 ms @+3363 | none | @+4308 | none recorded |
| 3 | 213 ms @+4219 | lane queue 0 + scan 135 | @+4139 | 4259 ms @+4139 |

Shown:
- (b) One synchronous SQL select accounts for nearly all of each of the four printed ticks. A git spawn was not the longest
  call in any of them, and the probe's own git spawns took at most 9 ms.
- (a) In runs 1 and 3 the slowest search ran during a checkpoint of 2.3 s and 4.3 s and still took 102 and 213 ms. So a
  checkpoint of seconds does not by itself make a search wait out its budget.

Still not known:
- **Why these selects stall.** Two read one `repositories` row and one reads `index_runs` rows of one repo with a limit; the `symbols` query is
  not identified, so its size is not known. A slow disk is possible, not shown. For it: in run 2 the probe's slowest write +
  fsync (965 ms @+7157) overlaps the 1252 ms tick. Against it: the slowest one of run 1 (575 ms @+9398) and of run 3 (2014 ms
  @+10631) came after that run's only late tick had ended, so a slow fsync did not always stall the server. The log prints
  only the slowest per run.
- **Whether the 4309 ms block had the same cause.** That run had no observer, and no branch run had a block that long.
- What held the other four late ticks of run 2: only the two worst are printed.
- What made the 2049 and 2082 ms searches slow: in the branch runs no `small` search of
  `test:freshness-worker` took more than 213 ms. (Run 2 of `test:index-lock-contention` had searches of 1888 ms, `big`, and
  620 ms, `small`, in its two printed ticks.)

### What was added (prints only)

- `_lagSampler.mjs`, `LAG_SAMPLER_OBSERVE=1` (both harnesses set it; `LAG_SAMPLER_OBSERVE=0` turns it off): each KNN
  search's wait in its lane's queue and its own scan time, each WAL checkpoint, and the longest synchronous call inside each
  late tick, with the sum of all of them.
- `startStallProbe`: a separate process that times its own timer, a 4 KB write + fsync and a `git` spawn. It fails nothing.
  It says when it exited, went silent or was still inside a call.
- Both harnesses print these as `[metric]` lines, which `run-tests.mjs` shows on green runs too.
- **Limits.** The observer sees `ChildProcess.spawn` (so `spawn` and `execFile`), SQLite `run`/`get`/`all`/`exec`/`pragma`
  and the public `fs.*Sync` functions. It does not see `execFileSync`, `spawnSync`, `Statement.iterate`, or anything below
  those functions. A block much longer than its `all … ms` was spent in something it does not see.
- **How to read a red:**
  - (a) high `lane queue` = queueing, as in MCP-ISSUE-136; high `scan` = the scan itself was slow; `no padding scan` =
    neither.
  - (b) the longest sync call is named; compare `all … ms` with the block.
  - Slow probe values at the same time mean that the disk or process creation was slow outside the server too. The probe
    also feels load that the server causes, so they do not clear the server.
- **Does the observer cause reds?** Not settled. All local `test:freshness-worker` runs of 29 Dec, intended reds left out:

  | Observer | Green | Unexpected red |
  |---|---|---|
  | on | 4: slot run 2, and 3 of the six on/off runs | 5: slot run 8 (CI=true), and the settle step in all 4 runs before the first commit (`raw/pre-*.log`; 3 of them also held the lanes) |
  | off | 4: slot run 1, and 3 of the six on/off runs | 0 |
  | harness unmodified | 2 on a loaded machine, one with a scratch trace | 0 |

  So every unexpected local red had the observer ON. The six runs in the order on, off, off, on, on, off were green both ways.
  Load (the 4 early runs) or a disk stall (run 8) is likelier than the observer, but that is an inference.
  `test:index-lock-contention` was green both ways: longest late tick 102 ms on, 120 ms off (before the probe was last changed).
  The three branch CI runs had it ON and were green in both harnesses. Main's CI runs up to ec87cec had no observer.

- **Workaround used:** rerun of the failed CI attempt.
- **Enhancement proposal:** decide after CI data: move the checkpoint away from the first searches after a landing, start
  `git` off the server thread, or judge samples against a machine-stall control.
- **Evidence:** `~/.claude/handover/briefs/2026-12-29-mcp-local-ci-timing-evidence.md` and its `-raw/` folder.
