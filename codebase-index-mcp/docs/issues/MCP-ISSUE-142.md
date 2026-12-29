## MCP-ISSUE-142 — search_regex with scanAll and language always searches 0 files

- **Status:** OPEN, found 2026-12-29 by row scanall while reading the code; not fixed there.
- **Scenario:** `search_regex(scanAll: true, language: "python")`.
- **Tool/query attempted (MCP):** none; read in `src/services/search/regexSearch.ts` (`searchRegexImpl`).
- **Expected vs actual:**
  - **Expected:** the files of that language on disk are searched, or the combination is refused.
  - **Actual:** every file that scanAll lists carries `language: null`, and the filter keeps only
    `file.language === language`, so no file is ever in scope.
- **Impact:** the answer is `complete: true` with 0 matches, which reads as "absent".
- **Workaround used:** leave out `scanAll` (the index knows the language), or narrow with `filePathPrefix` instead.
- **Enhancement proposal:** set the language of a listed file with `languageForPath` (`services/indexing/fileFilter.ts`).
