import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { afterEach } from "node:test";

import { glob } from "glob";

import { searchRegexImpl, type RegexSearchOptions, type RegexSearchStore } from "./regexSearch.js";
import { INDEX_IGNORE_GLOBS, isExcludedByPath } from "../indexing/fileFilter.js";
import { handleSearchRegex } from "../../tools/handlers/searchHandler.js";

/**
 * MCP-ISSUE-141: scanAll listed the whole tree, git-ignored folders included, and applied filePathPrefix afterwards.
 * Every fixture file holds "hit", so the files an answer names are the files that were in scope.
 */

const dirs: string[] = [];
const links: string[] = [];
afterEach(() => {
  // Links first: a recursive delete must never reach what they point at.
  for (const link of links.splice(0)) fs.unlinkSync(link);
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), "cim-scanall-")));
  dirs.push(dir);
  return dir;
}

function write(root: string, ...files: string[]): void {
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), "hit\n");
  }
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe", windowsHide: true });
}

/** A git repo that ignores `runs/`, with `tracked` committed. */
function gitRepo(...tracked: string[]): string {
  const root = tempDir();
  git(root, "init", "-q");
  write(root, ...tracked);
  fs.writeFileSync(path.join(root, ".gitignore"), "runs/\n");
  git(root, "add", "--", ".gitignore", ...tracked);
  git(root, "commit", "-q", "-m", "init");
  return root;
}

const storeFor = (repoPath: string): RegexSearchStore => ({
  getRepository: () => ({ repoPath }),
  listIndexedFiles: () => [],
  findSymbolAtLine: () => null
});

const scan = (root: string, opts: Partial<RegexSearchOptions> = {}) =>
  searchRegexImpl(storeFor(root), "r", { pattern: "hit", scanAll: true, limit: 500, ...opts });

const found = async (root: string, opts: Partial<RegexSearchOptions> = {}): Promise<string[]> => (await scan(root, opts)).matches.map((m) => m.filePath);

test("with a prefix: only folders on the way to it, or under it, are read; no sibling is listed", async (t) => {
  const root = gitRepo("src/a.txt", "src/sub/b.txt", "docs/c.txt");
  write(root, "runs/1/x.txt");
  const readdir = t.mock.method(fs.promises, "readdir");
  assert.deepEqual(await found(root, { filePathPrefix: "src/sub" }), ["src/sub/b.txt"]);
  const read = readdir.mock.calls.map((c) => path.relative(root, String(c.arguments[0])).replace(/\\/g, "/"));
  assert.deepEqual(read, ["", "src", "src/sub"]);
});

test("without a prefix: a git-ignored folder is left out, an untracked new file is found, and the result says so", async () => {
  const root = gitRepo("src/a.txt");
  write(root, "runs/1/x.txt", "new.txt");
  const r = await scan(root);
  assert.deepEqual(r.matches.map((m) => m.filePath), ["new.txt", "src/a.txt"]);
  assert.equal(r.gitVisibleOnly, true);
  assert.equal(r.total, 2);
});

test("a git-ignored folder that the caller names is searched", async () => {
  const root = gitRepo("src/a.txt");
  write(root, "runs/1/x.txt");
  const r = await scan(root, { filePathPrefix: "runs/" });
  assert.deepEqual(r.matches.map((m) => m.filePath), ["runs/1/x.txt"]);
  assert.equal(r.gitVisibleOnly, false);
});

test("a prefix stays a plain string start, compared without case", async () => {
  const root = gitRepo("src/translate/a.txt", "src/tray.txt", "src/other.txt", "docs/c.txt");
  const both = ["src/translate/a.txt", "src/tray.txt"];
  assert.deepEqual(await found(root, { filePathPrefix: "src/tra" }), both);
  assert.deepEqual(await found(root, { filePathPrefix: "SRC/TRA" }), both);
  assert.deepEqual(await found(root, { filePathPrefix: "src\\tra" }), both);
  assert.deepEqual(await found(root, { filePathPrefix: "src/tray.txt" }), ["src/tray.txt"]);
  assert.deepEqual(await found(root, { filePathPrefix: ["docs", "src/o"] }), ["docs/c.txt", "src/other.txt"]);
  assert.deepEqual(await found(root, { filePathPrefix: "missing/" }), []);
});

test("a prefix with ../ matches nothing and nothing outside the repo is listed", async (t) => {
  const parent = tempDir();
  write(parent, "x/secret.txt", "repo/a.txt");
  const readdir = t.mock.method(fs.promises, "readdir");
  assert.deepEqual(await found(path.join(parent, "repo"), { filePathPrefix: "../x" }), []);
  assert.deepEqual(readdir.mock.calls.map((c) => path.relative(parent, String(c.arguments[0]))), ["repo"]);
});

test("an empty prefix (./) is the whole repo: git's own list", async () => {
  const root = gitRepo("src/a.txt");
  write(root, "runs/1/x.txt");
  const r = await scan(root, { filePathPrefix: "./" });
  assert.deepEqual(r.matches.map((m) => m.filePath), ["src/a.txt"]);
  assert.equal(r.gitVisibleOnly, true);
});

test("a linked worktree finds its own file, not one that exists only in the main tree", async () => {
  const main = gitRepo("src/a.txt");
  const wt = path.join(tempDir(), "wt");
  git(main, "worktree", "add", "-q", "-b", "side", wt);
  assert.ok(fs.statSync(path.join(wt, ".git")).isFile());
  write(wt, "src/only-worktree.txt");
  write(main, "src/only-main.txt");
  const expected = ["src/a.txt", "src/only-worktree.txt"];
  const r = await scan(wt);
  assert.deepEqual(r.matches.map((m) => m.filePath), expected);
  assert.equal(r.gitVisibleOnly, true);
  assert.deepEqual(await found(wt, { filePathPrefix: "src" }), expected);
});

test("no git answer (not a repo, or git missing): the whole tree is walked and nothing is reported as left out", async () => {
  const plain = tempDir();
  write(plain, "a.txt", "runs/x.txt");
  const r = await scan(plain);
  assert.deepEqual(r.matches.map((m) => m.filePath), ["a.txt", "runs/x.txt"]);
  assert.equal(r.gitVisibleOnly, false);

  const root = gitRepo("a.txt");
  write(root, "runs/x.txt");
  const saved = process.env.PATH;
  process.env.PATH = "";
  try {
    assert.deepEqual(await found(root), ["a.txt", "runs/x.txt"]);
  } finally {
    process.env.PATH = saved;
  }
});

test("a repo folder that its parent repo ignores is walked, not answered as empty", async () => {
  const parent = gitRepo("a.txt");
  write(parent, "runs/inner/x.txt");
  assert.deepEqual(await found(path.join(parent, "runs/inner")), ["x.txt"]);
});

test("a tracked file deleted from disk is skipped", async () => {
  const root = gitRepo("a.txt", "b.txt");
  fs.unlinkSync(path.join(root, "a.txt"));
  const r = await scan(root);
  assert.deepEqual(r.matches.map((m) => m.filePath), ["b.txt"]);
  assert.equal(r.truncated, false);
});

test("a nested repository is searched only when named", async () => {
  const root = gitRepo("a.txt");
  write(root, "nested/n.txt");
  git(path.join(root, "nested"), "init", "-q");
  git(path.join(root, "nested"), "add", "--", "n.txt");
  git(path.join(root, "nested"), "commit", "-q", "-m", "init");
  assert.deepEqual(await found(root), ["a.txt"]);
  assert.deepEqual(await found(root, { filePathPrefix: "nested" }), ["nested/n.txt"]);
});

test("files below a junction are outside the repo: git lists them, scanAll does not read them", async () => {
  const root = gitRepo("a.txt", "was/dir/t.txt");
  const outside = tempDir();
  write(outside, "secret-plan.txt", "deep/x.txt", "dir/t.txt");
  fs.rmSync(path.join(root, "was"), { recursive: true });
  // An untracked junction, and a tracked folder replaced by one.
  for (const link of ["jlink", "was"]) {
    fs.symlinkSync(outside, path.join(root, link), "junction");
    links.push(path.join(root, link));
  }
  const r = await scan(root);
  assert.equal(r.gitVisibleOnly, true);
  assert.deepEqual(r.matches.map((m) => m.filePath), ["a.txt"]);
  assert.deepEqual(await found(root, { filePathPrefix: ["jlink", "was"] }), []);
});

test("a name that starts with a space, first in git's list, is found", async () => {
  assert.deepEqual(await found(gitRepo(" first.txt", "z.txt")), [" first.txt", "z.txt"]);
});

test("an empty prefix beside a real one walks: the named ignored folder is searched", async () => {
  const root = gitRepo("a.txt");
  write(root, "runs/x.txt");
  const r = await scan(root, { filePathPrefix: ["./", "runs/"] });
  assert.deepEqual(r.matches.map((m) => m.filePath), ["a.txt", "runs/x.txt"]);
  assert.equal(r.gitVisibleOnly, false);
});

test("names that are not ASCII are found from git's list and from the walk", async () => {
  const root = gitRepo("tài liệu/chương một.txt", "数据/章.txt");
  assert.deepEqual((await found(root)).sort(), ["tài liệu/chương một.txt", "数据/章.txt"].sort());
  assert.deepEqual(await found(root, { filePathPrefix: "TÀI" }), ["tài liệu/chương một.txt"]);
});

test("dot folders are reached; secrets and excluded folders are not, from either source", async () => {
  const root = gitRepo(".claude/rule.txt", ".github/ci.yml", ".env", "dist/out.txt", "logs/l.txt", "yarn.lock", "x.log", "a.txt");
  const expected = [".claude/rule.txt", ".github/ci.yml", "a.txt"];
  assert.deepEqual((await found(root)).sort(), expected);
  assert.deepEqual((await found(root, { filePathPrefix: [".", "a", "d", "l", "y", "x"] })).sort(), expected);
});

test("the walk lists what the old glob listed; a link at the root or deeper is not entered", async () => {
  const root = tempDir();
  write(root, "a.txt", "src/b.txt", "src/deep/er/c.txt", ".claude/d.txt", "node_modules/p/i.txt", "src/bin/e.txt", "Src2/F.txt");
  const target = tempDir();
  write(target, "outside.txt", "in/deep.txt");
  for (const link of ["rootlink", "src/deeplink"]) {
    fs.symlinkSync(target, path.join(root, link), "junction");
    links.push(path.join(root, link));
  }
  const old = (await glob("**/*", { cwd: root, nodir: true, dot: true, windowsPathsNoEscape: true, ignore: INDEX_IGNORE_GLOBS }))
    .map((p) => p.replace(/\\/g, "/"))
    .filter((p) => !isExcludedByPath(p));
  assert.ok(old.includes("rootlink") && old.includes("src/deeplink") && !old.some((p) => p.includes("link/")));
  const r = await scan(root);
  assert.equal(r.filesEligible, old.length);
  assert.deepEqual(r.matches.map((m) => m.filePath).sort(), old.filter((p) => !p.endsWith("link")).sort());
});

test("2,500 files: localeCompare order across sort chunks, and pages add up to one full call", async (t) => {
  // One folder held in memory: the order and the cursor are under test, not the disk.
  const root = tempDir();
  const names = Array.from({ length: 2_500 }, (_, i) => `${["a", "B", "_c", "é"][i % 4]}-${(i * 7919) % 2_500}.txt`);
  t.mock.method(fs.promises, "readdir", async () => names.map((name) => ({ name, isDirectory: () => false })) as never);
  t.mock.method(fs.promises, "stat", async () => ({ size: 4 }) as never);
  t.mock.method(fs.promises, "readFile", async () => Buffer.from("hit\n") as never);
  const sorted = names.slice().sort((a, b) => a.localeCompare(b));
  const full = await scan(root, { outputMode: "files", limit: 5_000 });
  assert.deepEqual(full.files?.map((f) => f.filePath), sorted);

  const paged: string[] = [];
  let afterPath: string | undefined;
  let last = full;
  do {
    last = await scan(root, { outputMode: "files", limit: 1_000, afterPath });
    paged.push(...(last.files ?? []).map((f) => f.filePath));
    afterPath = last.nextAfterPath ?? undefined;
  } while (afterPath !== undefined);
  assert.deepEqual(paged, sorted);
  assert.equal(last.total, 2_500);
});

test("the walk, the scope filter, the sort and the scan each offer the event loop a turn per file", async (t) => {
  const N = 2_500; // two sort chunks, so the merge runs
  const names = Array.from({ length: N }, (_, i) => `f${i}.txt`);
  t.mock.method(fs.promises, "readdir", async () => names.map((name) => ({ name, isDirectory: () => false })) as never);
  t.mock.method(fs.promises, "stat", async () => { throw new Error("not read"); });
  // A clock that jumps 100 ms per look: every yield point is due, so each yield is counted and none depends on speed.
  let clock = 0;
  t.mock.method(performance, "now", () => (clock += 100));
  const turns = t.mock.method(globalThis, "setImmediate");
  await scan(tempDir(), { filePathPrefix: "f" });
  assert.ok(turns.mock.callCount() >= 4 * N, `${turns.mock.callCount()} turns for four passes over ${N} files`);
});

test("the tool's answer names what git's list left out, in every profile, and is silent for a named folder", async () => {
  const root = gitRepo("src/a.txt");
  write(root, "runs/x.txt");
  const store = {
    searchRegex: (id: string, o: RegexSearchOptions) => searchRegexImpl(storeFor(root), id, o),
    getRepository: () => ({ repoPath: root }),
    getLatestRun: () => null
  };
  const ctx = { store, config: { maxResultLimit: 500 }, asText: (v: unknown) => ({ content: [{ type: "text", text: JSON.stringify(v) }] }) };
  for (const profile of ["nano", "compact", "standard"]) {
    for (const outputMode of ["matches", "files"] as const) {
      const ask = async (filePathPrefix?: string): Promise<string> =>
        JSON.stringify(
          await handleSearchRegex(
            { repoId: "r", pattern: "hit", excludeTests: false, scanAll: true, contextLines: 0, limit: 50, outputMode, profile, filePathPrefix },
            ctx as unknown as Parameters<typeof handleSearchRegex>[1]
          )
        );
      assert.match(await ask(), /git-ignored files and nested repositories were not searched/);
      assert.doesNotMatch(await ask("runs"), /were not searched/);
    }
  }
});
