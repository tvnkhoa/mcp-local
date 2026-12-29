## MCP-ISSUE-141 — search_regex with scanAll listed the whole repo on the server thread and froze every session for minutes

- **Status:** FIXED 2026-12-29 (row scanall, branch `wt/scanall`); not yet deployed when written.
- **Scenario:** `search_regex(scanAll: true, filePathPrefix: ["src", "tests", "config", "docs"])` on `translate`, whose
  git-ignored `runs/` holds 132,350 files. The server is one process for every session, so all other calls waited too:
  53 stalls over 10 s on 29 Dec, 2,101 s in total.
- **Tool/query attempted (MCP):** `RULES_FROZEN|name-vs-desc-r4b|high_min_sections:` with the four prefixes above.
- **Expected vs actual:**
  - **Expected:** a prefix bounds the work, and a listing never holds the server thread.
  - **Actual:** `glob("**/*")` listed the whole tree, and `filePathPrefix` was applied to the result. The async `glob`
    (MCP-ISSUE-121) still did its matching on the thread, in blocks of over a minute.
- **Impact:** every session of the served process. A call that does not use scanAll was slow only because it waited: the
  13:32:29 call (221 s in the log) takes 270 ms alone in its own process.
- **Workaround used:** none.
- **Fix:** (`services/search/regexSearch.ts`, `services/git/gitHelpers.ts`)
  - With `filePathPrefix`: a small async walk reads only the folders on the way to a prefix or under it. A prefix is
    still a plain string start compared without case. A git-ignored folder that the caller names is searched.
  - Without one (or with an empty one, `./`): `git ls-files` (tracked, plus untracked and not ignored), run
    asynchronously. Git-ignored files and nested repositories are left out, and `coverage.knownGaps` says so. When git
    gives no answer, or an empty list, the whole tree is walked as before. Files that git lists below a junction or a
    symlinked folder are dropped: they are outside the repo.
  - The scope filters and the sort give the event loop a turn every 15 ms. One plain sort of 132,350 paths held the
    thread for 402-519 ms (`localeCompare`; 796-810 ms with one `Intl.Collator`), so it sorts in chunks and merges them.
    The order is unchanged, so `afterPath` / `skipMatches` / `total` stay exact. The listing has no cap.
- **Before / after** (`translate`, read-only, own process, one run each on a loaded machine; the limit was 60 s, but the
  "before" stop timer sat in the blocked thread and fired late, so no "before" run finished):

  | Call | Before: stopped at | Before: longest block | After: total | After: longest block |
  |---|---|---|---|---|
  | the four prefixes (12:13:05) | 113.3 s | 70.2 s | 7.2 s | 32 ms |
  | no prefix | 75.7 s | 38.9 s | 15.1 s | 40 ms |
  | prefix `runs/` | 114.0 s | 71.9 s | not finished at 55 s | 30 ms |

  The listing alone on 132,350 paths held in memory: 6.4 s, longest block 20 ms.
- **Left:** git's list is parsed in one synchronous step (207 ms for 132,350 paths, measured in review), accepted. A named folder as large as `runs/` no longer blocks other calls, but the call itself can still take longer
  than a client waits.
- **Tests:** `src/services/search/regexSearchScanAll.test.ts`, and step 2b of `scripts/test/test-search-regex.mjs`.
