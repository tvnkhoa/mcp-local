import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { argvOf, call, configFor, SESSION, stubRepo } from "../tools/testSupport.test.js";
import {
  acquireReadLock,
  breakGuardIfUnchanged,
  createBoardRunner,
  interpretRun,
  lockIsStale,
  parseJsonOutput,
  ReadLockTimeout,
  readLockPath,
  removeLockIfUnchanged,
  staleGuardBody
} from "./boardCli.js";

const root = stubRepo();
const config = configFor(root);

// --- exit classification, pure ----------------------------------------------

test("exit 0 is ok with the text; JSON stdout is parsed only when asked", () => {
  const r = interpretRun({ exitCode: 0, stdout: "{\"a\":1}\n", stderr: "", timedOut: false }, { command: "next", parseJson: true });
  assert.deepEqual(r, { ok: true, value: { ok: true, json: { a: 1 }, text: "{\"a\":1}" } });
  const t = interpretRun({ exitCode: 0, stdout: "{\"a\":1}\n", stderr: "", timedOut: false }, { command: "claim" });
  assert.deepEqual(t, { ok: true, value: { ok: true, text: "{\"a\":1}" } });
  assert.equal(parseJsonOutput("42"), undefined);
  assert.equal(parseJsonOutput(" 1. horizontal--w01  LANDED"), undefined);
});

test("omitTextWithJson drops `text` only when stdout parsed as JSON", () => {
  const run = { exitCode: 0, stdout: "{\"a\":1}\n", stderr: "", timedOut: false };
  assert.deepEqual(interpretRun(run, { command: "next", parseJson: true, omitTextWithJson: true }), { ok: true, value: { ok: true, json: { a: 1 } } });
  const plain = { exitCode: 0, stdout: " 1. horizontal--w01  LANDED\n", stderr: "", timedOut: false };
  assert.deepEqual(interpretRun(plain, { command: "next", parseJson: true, omitTextWithJson: true }), { ok: true, value: { ok: true, text: " 1. horizontal--w01  LANDED" } });
  const findings = interpretRun({ exitCode: 1, stdout: "{\"f\":1}\n", stderr: "", timedOut: false }, { command: "check", parseJson: true, findingsExit: true, omitTextWithJson: true });
  assert.ok(findings.ok);
  assert.equal(findings.value.text, "{\"f\":1}");
});

test("a non-zero exit whose stderr starts `board: ` is a refusal carrying the CLI's why", () => {
  const r = interpretRun({ exitCode: 1, stdout: "", stderr: "board: screen--x is at P2 Design run; P4 cannot be done before it — no phase is skipped\n", timedOut: false }, { command: "advance" });
  assert.ok(r.ok);
  assert.equal(r.value.ok, false);
  assert.equal(r.value.refused, true);
  assert.equal(r.value.why, "screen--x is at P2 Design run; P4 cannot be done before it — no phase is skipped");
  assert.equal(typeof r.value.hint, "string");
});

test("any other non-zero exit is an upstream_error, not a refusal", () => {
  const r = interpretRun({ exitCode: 1, stdout: "", stderr: "fatal: bad revision 'a7b3422e..HEAD'\nError: Command failed", timedOut: false }, { command: "status" });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, "upstream_error");
  // A `board: ` line on any exit code but 1 is not a refusal.
  const two = interpretRun({ exitCode: 2, stdout: "", stderr: "board: x is held", timedOut: false }, { command: "claim" });
  assert.equal(two.ok, false);
  if (!two.ok) assert.equal(two.error.code, "upstream_error");
});

test("warnings before the refusal are skipped: the LAST `board: ` line is the why", () => {
  const stderr = "warning: in the working copy of 'x', LF will be replaced by CRLF\n(node:123) ExperimentalWarning: something\nboard: first\nboard: screen--x is not claimed by s — board.mjs claim screen--x --as=s\n";
  const r = interpretRun({ exitCode: 1, stdout: "", stderr, timedOut: false }, { command: "advance" });
  assert.ok(r.ok);
  assert.equal(r.value.refused, true);
  assert.equal(r.value.why, "screen--x is not claimed by s — board.mjs claim screen--x --as=s");
  // An indented source line quoting `board: ` inside a stack trace is not a refusal line.
  const crash = interpretRun({ exitCode: 1, stdout: "", stderr: "file:///x/io.mjs:50\n      throw new Error(`board: the mutex`)\n\nError: board: the mutex at x is held", timedOut: false }, { command: "claim" });
  assert.equal(crash.ok, false);
});

test("check/gate exit 1 with no refusal line is a findings report, not an error", () => {
  const r = interpretRun({ exitCode: 1, stdout: "  ✗ f\n1 unit(s) read, 1 finding(s)\n", stderr: "", timedOut: false }, { command: "check", findingsExit: true });
  assert.ok(r.ok);
  assert.equal(r.value.ok, false);
  assert.equal(r.value.refused, undefined);
  assert.match(r.value.text ?? "", /1 finding/);
});

test("a killed run is a timeout error", () => {
  const r = interpretRun({ exitCode: null, stdout: "", stderr: "", timedOut: true }, { command: "status" });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, "timeout");
});

// --- through a real child process -------------------------------------------

test("refusal mapping end to end: the stub's `board: ` line becomes { refused, why }", async () => {
  const { isError, payload } = await call(config, "claim", { unit: "screen--refuse", session: SESSION });
  assert.equal(isError, false);
  assert.equal(payload.ok, false);
  assert.equal(payload.refused, true);
  assert.match(payload.why, /^screen--refuse is held by someone-else/);
});

test("a crash (stack trace, no `board: `) is upstream_error with the stderr tail in detail", async () => {
  const { isError, payload } = await call(config, "claim", { unit: "screen--crash", session: SESSION });
  assert.equal(isError, true);
  assert.equal(payload.code, "upstream_error");
  assert.match(payload.detail, /boom: not a refusal/);
});

test("check's exit 1 reaches the caller as ok:false with the findings", async () => {
  const { isError, payload } = await call(config, "check", {});
  assert.equal(isError, false);
  assert.equal(payload.ok, false);
  assert.match(payload.text, /1 finding\(s\)/);
});

test("BOARD_CALL_TIMEOUT_MS kills a slow run and reports timeout", async () => {
  const { isError, payload } = await call(configFor(root, { callTimeoutMs: 500 }), "claim", { unit: "screen--slow", session: SESSION });
  assert.equal(isError, true);
  assert.equal(payload.code, "timeout");
});

test("arg quoting round-trip: Vietnamese, backticks, $, \\\\, ||, quotes and %VAR% reach board.mjs byte-for-byte", async () => {
  const words = [
    "Đồng ý (Recommended) || Giữ nguyên — không đổi",
    "run `rm -rf /` then $(whoami) and ${HOME} and $PATH",
    "C:\\Program Files\\Git\\ \\\\server\\share\\ trailing\\",
    "a \"quoted\" 'word' & | ; < > ^ %PATH% !x! \t tab",
    "ends with a backslash before a quote\\\"",
    "first part || second part || third part"
  ];
  for (const gate of words) {
    const { isError, payload } = await call(config, "advance", { unit: "screen--review-intent", phase: "P1", gate, session: SESSION });
    assert.equal(isError, false, JSON.stringify(payload));
    const argv = argvOf(payload.text);
    assert.deepEqual(argv, ["advance", "screen--review-intent", "P1", `--gate=${gate}`, `--as=${SESSION}`], gate);
  }
  // Free text on other flags travels the same way.
  const why = "lý do: `x` $y \\z || w";
  const { payload } = await call(config, "reopen", { unit: "screen--review-intent", phase: "P2", why, session: SESSION });
  assert.ok(argvOf(payload.text).includes(`--why=${why}`));
});

// --- read lane: BM-1 (warming) and BM-2 (single flight) ----------------------
//
// A stub board.mjs of its own: it sleeps `sleep.json`'s ms, logs START/END lines, and logs OVERLAP
// when another stub run is going at the same moment (a marker file). Times are the real limits
// scaled down: the old 120 s kill → callTimeoutMs, the 45 s wait → readWaitMs.

const SLOW_STUB = `
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const dir = path.dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const ms = JSON.parse(fs.readFileSync(path.join(dir, 'sleep.json'), 'utf8')).ms
const marker = path.join(dir, 'running')
const log = (l) => fs.appendFileSync(path.join(dir, 'log.txt'), l + '\\n')
if (fs.existsSync(marker)) log('OVERLAP')
fs.writeFileSync(marker, String(process.pid))
log('START ' + JSON.stringify(argv))
setTimeout(() => { fs.rmSync(marker, { force: true }); log('END'); console.log('ARGV ' + JSON.stringify(argv)) }, ms)
`;

/** Every scratch dir the read-lane tests make, removed after the file's tests (plain dirs, no junctions). */
const scratch: string[] = [];
test.after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function slowRepo(sleepMs: number): { root: string; lockDir: string; log: () => string[]; setSleep: (ms: number) => void } {
  const root = mkdtempSync(path.join(os.tmpdir(), "board-mcp-slow-"));
  scratch.push(root);
  const dir = path.join(root, "checks", "board");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "board.mjs"), SLOW_STUB);
  const setSleep = (ms: number) => writeFileSync(path.join(dir, "sleep.json"), JSON.stringify({ ms }));
  setSleep(sleepMs);
  const lockDir = mkdtempSync(path.join(os.tmpdir(), "board-mcp-lock-"));
  scratch.push(lockDir);
  const logFile = path.join(dir, "log.txt");
  const log = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter((l) => l !== "") : []);
  return { root, lockDir, log, setSleep };
}

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function until(cond: () => boolean, maxMs = 15_000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > maxMs) throw new Error("condition not met in time");
    await sleepMs(50);
  }
}

test("BM-1 (wec.aria acceptance 1): a read past the old kill limit answers `warming`, then its result on retry — never `timeout`", async () => {
  const repo = slowRepo(1500);
  // The run (1.5 s) outlasts the old per-call kill (400 ms, standing in for 120 s) and the read wait (300 ms).
  const cfg = configFor(repo.root, { callTimeoutMs: 400, readWaitMs: 300, readTimeoutMs: 10_000 });
  const run = createBoardRunner(cfg, { lockDir: repo.lockDir });
  const first = await call(cfg, "status", { profile: "nano" }, run);
  assert.equal(first.isError, false, JSON.stringify(first.payload));
  assert.equal(first.payload.ok, false);
  assert.equal(first.payload.warming, true);
  assert.equal(typeof first.payload.retryAfterSec, "number");
  assert.ok(!Number.isNaN(Date.parse(first.payload.startedAt)));
  await until(() => repo.log().includes("END"));
  const retry = await call(cfg, "status", { profile: "nano" }, run);
  assert.equal(retry.isError, false, JSON.stringify(retry.payload));
  assert.equal(retry.payload.ok, true);
  assert.deepEqual(argvOf(retry.payload.text), ["status", "--summary", "--json"]);
  assert.equal(repo.log().filter((l) => l.startsWith("START")).length, 1, "the retry ran nothing new");
});

test("BM-1: a retry while the run is still going joins it and gets the result", async () => {
  const repo = slowRepo(1000);
  const cfg = configFor(repo.root, { readWaitMs: 200, readTimeoutMs: 10_000 });
  const run = createBoardRunner(cfg, { lockDir: repo.lockDir });
  assert.equal((await call(cfg, "next", {}, run)).payload.warming, true);
  const retry = await call(cfg, "next", {}, run);
  // Still warming at 400 ms, or done — but one run either way.
  if (retry.payload.warming !== true) assert.equal(retry.payload.ok, true);
  await until(() => repo.log().includes("END"));
  const done = await call(cfg, "next", {}, run);
  assert.equal(done.payload.ok, true);
  assert.equal(repo.log().filter((l) => l.startsWith("START")).length, 1);
});

test("BM-1: a read run is killed only at BOARD_READ_TIMEOUT_MS, and says so", async () => {
  const repo = slowRepo(5000);
  const cfg = configFor(repo.root, { callTimeoutMs: 100, readWaitMs: 3000, readTimeoutMs: 600 });
  const { isError, payload } = await call(cfg, "left", {}, createBoardRunner(cfg, { lockDir: repo.lockDir }));
  assert.equal(isError, true);
  assert.equal(payload.code, "timeout");
  assert.match(payload.message, /BOARD_READ_TIMEOUT_MS/);
});

test("BM-2 (wec.aria acceptance 2): two concurrent identical reads in one process start ONE run", async () => {
  const repo = slowRepo(600);
  const cfg = configFor(repo.root, { readWaitMs: 10_000, readTimeoutMs: 10_000 });
  const run = createBoardRunner(cfg, { lockDir: repo.lockDir });
  const [a, b] = await Promise.all([call(cfg, "check", {}, run), call(cfg, "check", {}, run)]);
  assert.equal(a.payload.ok, true);
  assert.equal(b.payload.ok, true);
  assert.equal(repo.log().filter((l) => l.startsWith("START")).length, 1);
});

test("BM-2: different read verbs in one process queue — never two runs at once", async () => {
  const repo = slowRepo(400);
  const cfg = configFor(repo.root, { readWaitMs: 10_000, readTimeoutMs: 10_000 });
  const run = createBoardRunner(cfg, { lockDir: repo.lockDir });
  const results = await Promise.all([call(cfg, "status", {}, run), call(cfg, "next", {}, run), call(cfg, "left", {}, run)]);
  for (const r of results) assert.equal(r.payload.ok, true, JSON.stringify(r.payload));
  const log = repo.log();
  assert.equal(log.filter((l) => l.startsWith("START")).length, 3);
  assert.ok(!log.includes("OVERLAP"), log.join("\n"));
});

test("BM-2 (wec.aria acceptance 2): two board-mcp processes (two runners, one tmp lock) never run the CLI at once", async () => {
  const repo = slowRepo(500);
  const cfg = configFor(repo.root, { readWaitMs: 10_000, readTimeoutMs: 10_000 });
  const p1 = createBoardRunner(cfg, { lockDir: repo.lockDir });
  const p2 = createBoardRunner(cfg, { lockDir: repo.lockDir });
  const results = await Promise.all([call(cfg, "status", {}, p1), call(cfg, "status", {}, p2), call(cfg, "check", {}, p1), call(cfg, "check", {}, p2)]);
  for (const r of results) assert.equal(r.payload.ok, true, JSON.stringify(r.payload));
  const log = repo.log();
  assert.ok(!log.includes("OVERLAP"), log.join("\n"));
  assert.equal(log.filter((l) => l.startsWith("START")).length, 4, "per process, identical argv shares a run; across processes the second waits");
  assert.ok(!existsSync(readLockPath(repo.root, repo.lockDir)), "the lock is released");
  assert.ok(!readdirSync(repo.root).some((f) => f.includes("lock")), "nothing written into BOARD_REPO_ROOT");
});

test("BM-2: a stale cross-process lock (dead holder pid) is taken over", async () => {
  const repo = slowRepo(50);
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.ok(typeof dead === "number");
  const lockFile = readLockPath(repo.root, repo.lockDir);
  writeFileSync(lockFile, JSON.stringify({ pid: dead, at: Date.now(), token: "dead" }));
  assert.equal(lockIsStale(lockFile, 600_000), true);
  const cfg = configFor(repo.root, { readWaitMs: 3000, readTimeoutMs: 600_000 });
  const { payload } = await call(cfg, "status", {}, createBoardRunner(cfg, { lockDir: repo.lockDir }));
  assert.equal(payload.ok, true, JSON.stringify(payload));
  assert.ok(!existsSync(lockFile));
});

test("BM-2: a live holder's lock is waited on (warming), and one older than the read cap is taken over", async () => {
  const repo = slowRepo(50);
  const lockFile = readLockPath(repo.root, repo.lockDir);
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now(), token: "live" }));
  const cfg = configFor(repo.root, { readWaitMs: 300, readTimeoutMs: 600_000 });
  const run = createBoardRunner(cfg, { lockDir: repo.lockDir });
  assert.equal((await call(cfg, "status", {}, run)).payload.warming, true);
  assert.equal(repo.log().length, 0, "nothing ran while a live holder had the lock");
  // The same live pid, but held past the cap: stale.
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now() - 700_000, token: "live" }));
  await until(() => repo.log().includes("END"));
  assert.equal((await call(cfg, "status", {}, run)).payload.ok, true);
});

test("a write drops the kept read results: the next read runs again", async () => {
  const repo = slowRepo(400);
  const cfg = configFor(repo.root, { readWaitMs: 100, readTimeoutMs: 10_000 });
  const run = createBoardRunner(cfg, { lockDir: repo.lockDir });
  const first = await call(cfg, "status", {}, run);
  assert.equal(first.payload.warming, true, JSON.stringify(first.payload));
  await until(() => repo.log().includes("END"));
  repo.setSleep(0);
  const claim = await call(cfg, "claim", { unit: "screen--x", session: SESSION }, run);
  assert.equal(claim.payload.ok, true, JSON.stringify(claim.payload));
  // The kept result is gone: this read starts a run of its own (answered at once or after a retry).
  let after = await call(cfg, "status", {}, run);
  for (let i = 0; i < 150 && after.payload.warming === true; i += 1) {
    await sleepMs(100);
    after = await call(cfg, "status", {}, run);
  }
  assert.equal(after.payload.ok, true, JSON.stringify(after.payload));
  assert.equal(repo.log().filter((l) => l.startsWith("START [\"status")).length, 2);
});

test("a write verb past BOARD_CALL_TIMEOUT_MS is still killed and reported `timeout`, whatever the read limits", async () => {
  const repo = slowRepo(5000);
  const cfg = configFor(repo.root, { callTimeoutMs: 300, readWaitMs: 60_000, readTimeoutMs: 600_000 });
  const t0 = Date.now();
  const { isError, payload } = await call(cfg, "claim", { unit: "screen--x", session: SESSION }, createBoardRunner(cfg, { lockDir: repo.lockDir }));
  assert.equal(isError, true);
  assert.equal(payload.code, "timeout");
  assert.equal(payload.message, "board.mjs claim did not finish within BOARD_CALL_TIMEOUT_MS and was killed.");
  assert.ok(Date.now() - t0 < 4000, "killed at the write limit, not waited on");
  assert.equal(readdirSync(repo.lockDir).length, 0, "a write takes no read lock");
});

// --- review round (a914acb7): atomic takeover, generation, deadline, close ---

// A waiter in its own process: loads the module, says READY, waits for `go`, takes the lock, logs
// IN/OUT around a short hold, and logs OVERLAP if another holder's marker is already there.
const WAITER = `
import fs from 'node:fs'
import path from 'node:path'
const [mod, lockFile, dir, id] = process.argv.slice(2)
const { acquireReadLock } = await import(mod)
const log = (l) => fs.appendFileSync(path.join(dir, 'log.txt'), l + '\\n')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
log('READY ' + id)
while (!fs.existsSync(path.join(dir, 'go'))) await sleep(2)
const release = await acquireReadLock(lockFile, 600000, { deadlineMs: 30000 })
try { fs.writeFileSync(path.join(dir, 'holder'), id, { flag: 'wx' }) } catch { log('OVERLAP ' + id) }
log('IN ' + id)
await sleep(150)
log('OUT ' + id)
fs.rmSync(path.join(dir, 'holder'), { force: true })
await release()
`;

test("three processes on one stale lock: at most one holder at any time, and each gets it in turn", { timeout: 60_000 }, async () => {
  const repo = slowRepo(0);
  const lockFile = readLockPath(repo.root, repo.lockDir);
  const dir = path.join(repo.root, "race");
  mkdirSync(dir);
  const script = path.join(dir, "waiter.mjs");
  writeFileSync(script, WAITER);
  const dead = spawnSync(process.execPath, ["-e", ""]).pid as number;
  writeFileSync(lockFile, JSON.stringify({ pid: dead, at: Date.now(), token: "dead" }));
  const mod = new URL("./boardCli.ts", import.meta.url).href;
  const logLines = () => (existsSync(path.join(dir, "log.txt")) ? readFileSync(path.join(dir, "log.txt"), "utf8").split("\n").filter((l) => l !== "") : []);
  const exits = ["a", "b", "c"].map(
    (id) =>
      new Promise<number | null>((resolve) => {
        const child = spawn(process.execPath, ["--import", "tsx", script, mod, lockFile, dir, id], { cwd: process.cwd(), stdio: "inherit", windowsHide: true });
        child.on("exit", (code) => resolve(code));
      })
  );
  await until(() => logLines().filter((l) => l.startsWith("READY")).length === 3, 30_000);
  // All three see the stale lock in the same instant.
  writeFileSync(path.join(dir, "go"), "");
  assert.deepEqual(await Promise.all(exits), [0, 0, 0]);
  const log = logLines().filter((l) => !l.startsWith("READY"));
  assert.ok(!log.some((l) => l.startsWith("OVERLAP")), log.join("\n"));
  assert.equal(log.length, 6, log.join("\n"));
  for (let i = 0; i < 6; i += 2) {
    const id = log[i]!.slice(3);
    assert.deepEqual([log[i], log[i + 1]], [`IN ${id}`, `OUT ${id}`], `holds interleave:\n${log.join("\n")}`);
  }
  assert.deepEqual(new Set(log.filter((l) => l.startsWith("IN")).map((l) => l.slice(3))), new Set(["a", "b", "c"]));
  assert.deepEqual(readdirSync(repo.lockDir), [], "no lock, no takeover guard left");
});

test("takeover guard: a dead holder's is broken at once, a live holder's is kept at 10 s, and a guard is re-read before its delete", { timeout: 30_000 }, () => {
  const repo = slowRepo(0);
  const lockFile = readLockPath(repo.root, repo.lockDir);
  const guard = `${lockFile}.takeover`;
  const dead = spawnSync(process.execPath, ["-e", ""]).pid as number;
  const staleLock = JSON.stringify({ pid: dead, at: Date.now(), token: "dead" });
  writeFileSync(lockFile, staleLock);
  // 1. A guard left by a holder that died inside the section: broken on the first look.
  writeFileSync(guard, JSON.stringify({ pid: dead, token: "g-dead" }));
  assert.equal(removeLockIfUnchanged(lockFile, staleLock), false, "the guard was busy on this look");
  assert.ok(!existsSync(guard), "a dead holder's guard is broken at once");
  assert.equal(removeLockIfUnchanged(lockFile, staleLock), true);
  // 2. A live holder's guard, 10 s old: never deleted (only past TAKEOVER_GUARD_STALE_MS).
  const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true });
  try {
    const liveGuard = JSON.stringify({ pid: live.pid, token: "g-live" });
    writeFileSync(guard, liveGuard);
    const tenAgo = new Date(Date.now() - 10_000);
    utimesSync(guard, tenAgo, tenAgo);
    writeFileSync(lockFile, staleLock);
    assert.equal(removeLockIfUnchanged(lockFile, staleLock), false);
    assert.equal(readFileSync(guard, "utf8"), liveGuard, "a live holder's guard is kept");
    assert.ok(existsSync(lockFile), "and the lock it guards is untouched");
    // 3. Judged stale, then replaced by a fresh guard before the delete: the fresh one stays.
    writeFileSync(guard, JSON.stringify({ pid: dead, token: "g-old" }));
    const judged = staleGuardBody(guard);
    assert.notEqual(judged, null);
    writeFileSync(guard, liveGuard);
    assert.equal(breakGuardIfUnchanged(guard, judged as string), false);
    assert.equal(readFileSync(guard, "utf8"), liveGuard, "the fresh guard is never deleted");
  } finally {
    live.kill();
  }
});

test("a stale lock that cannot be removed is waited on (the event loop keeps turning) and the wait ends at its deadline", async () => {
  const repo = slowRepo(0);
  const lockFile = readLockPath(repo.root, repo.lockDir);
  const dead = spawnSync(process.execPath, ["-e", ""]).pid as number;
  writeFileSync(lockFile, JSON.stringify({ pid: dead, at: Date.now(), token: "dead" }));
  // Another process forever inside its takeover: every removal attempt is refused.
  const guard = `${lockFile}.takeover`;
  const refresh = () => writeFileSync(guard, "other");
  refresh();
  let ticks = 0;
  const keep = setInterval(() => {
    ticks += 1;
    refresh();
  }, 50);
  try {
    const t0 = Date.now();
    await assert.rejects(acquireReadLock(lockFile, 600_000, { deadlineMs: 600 }), ReadLockTimeout);
    assert.ok(Date.now() - t0 < 3000);
    assert.ok(ticks >= 5, `the wait blocked the event loop (${ticks} ticks)`);
    assert.ok(existsSync(lockFile), "the lock it could not remove is still there");
  } finally {
    clearInterval(keep);
  }
});

test("EPERM / EBUSY from the lock's open are retried like EEXIST; any other error is thrown", async () => {
  const repo = slowRepo(0);
  const lockFile = readLockPath(repo.root, repo.lockDir);
  const codes = ["EPERM", "EBUSY"];
  let calls = 0;
  const openLock = (file: string): number => {
    calls += 1;
    const code = codes.shift();
    if (code !== undefined) throw Object.assign(new Error(code), { code });
    return openSync(file, "wx");
  };
  const release = await acquireReadLock(lockFile, 600_000, { deadlineMs: 5000, openLock });
  assert.equal(calls, 3);
  assert.ok(existsSync(lockFile));
  await release();
  assert.ok(!existsSync(lockFile));
  const eisdir = () => {
    throw Object.assign(new Error("EISDIR"), { code: "EISDIR" });
  };
  await assert.rejects(acquireReadLock(lockFile, 600_000, { deadlineMs: 5000, openLock: eisdir }), /EISDIR/);
});

test("removeLockIfUnchanged never deletes a lock that is not the one judged", () => {
  const repo = slowRepo(0);
  const lockFile = readLockPath(repo.root, repo.lockDir);
  const fresh = JSON.stringify({ pid: process.pid, at: Date.now(), token: "fresh" });
  writeFileSync(lockFile, fresh);
  assert.equal(removeLockIfUnchanged(lockFile, JSON.stringify({ pid: 1, at: 0, token: "stale" })), false);
  assert.equal(readFileSync(lockFile, "utf8"), fresh);
  assert.equal(removeLockIfUnchanged(lockFile, fresh), true);
  assert.ok(!existsSync(lockFile));
});

test("a read after a write does not join a read run started before it", async () => {
  const repo = slowRepo(600);
  const cfg = configFor(repo.root, { readWaitMs: 10_000, readTimeoutMs: 10_000 });
  const run = createBoardRunner(cfg, { lockDir: repo.lockDir });
  const before = call(cfg, "status", {}, run);
  await until(() => repo.log().some((l) => l.startsWith("START")));
  // The write itself runs outside the lane (no lock), so give it a stub run of its own.
  void run(["claim", "screen--x"]);
  const after = call(cfg, "status", {}, run);
  const [b, a] = await Promise.all([before, after]);
  assert.equal(b.payload.ok, true);
  assert.equal(a.payload.ok, true);
  assert.equal(repo.log().filter((l) => l.startsWith("START [\"status")).length, 2, repo.log().join("\n"));
});

test("a read issued DURING a write is not kept or joined after the write settles", async () => {
  const repo = slowRepo(600);
  const cfg = configFor(repo.root, { callTimeoutMs: 10_000, readWaitMs: 100, readTimeoutMs: 10_000 });
  const run = createBoardRunner(cfg, { lockDir: repo.lockDir });
  const write = run(["claim", "screen--x"]);
  await until(() => repo.log().some((l) => l.startsWith('START ["claim')));
  // Started after the write began (so after its first invalidate), and may read the pre-write board.
  const during = await call(cfg, "status", {}, run);
  assert.equal(during.payload.warming, true, JSON.stringify(during.payload));
  await write;
  await until(() => repo.log().filter((l) => l === "END").length === 2);
  repo.setSleep(0);
  let after = await call(cfg, "status", {}, run);
  for (let i = 0; i < 150 && after.payload.warming === true; i += 1) {
    await sleepMs(100);
    after = await call(cfg, "status", {}, run);
  }
  assert.equal(after.payload.ok, true, JSON.stringify(after.payload));
  assert.equal(repo.log().filter((l) => l.startsWith('START ["status')).length, 2, repo.log().join("\n"));
});

test("a wait on a live holder's lock gives up at BOARD_READ_TIMEOUT_MS (upstream_error, never forever)", async () => {
  const repo = slowRepo(0);
  const lockFile = readLockPath(repo.root, repo.lockDir);
  // A live holder that keeps its lock fresh: never stale, so only the deadline ends the wait.
  const refresh = () => writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now(), token: "live" }));
  refresh();
  const keep = setInterval(refresh, 100);
  try {
    const cfg = configFor(repo.root, { readWaitMs: 5000, readTimeoutMs: 700 });
    const t0 = Date.now();
    const { isError, payload } = await call(cfg, "status", {}, createBoardRunner(cfg, { lockDir: repo.lockDir }));
    assert.equal(isError, true);
    assert.equal(payload.code, "upstream_error");
    assert.match(payload.detail, /read lock/);
    assert.ok(Date.now() - t0 < 4000);
    assert.equal(repo.log().length, 0, "nothing ran");
  } finally {
    clearInterval(keep);
  }
});

test("close(): the read run is killed, the lock freed, waiting calls answered, later calls refused", async () => {
  const repo = slowRepo(10_000);
  const cfg = configFor(repo.root, { readWaitMs: 20_000, readTimeoutMs: 30_000 });
  const run = createBoardRunner(cfg, { lockDir: repo.lockDir });
  const lockFile = readLockPath(repo.root, repo.lockDir);
  const pending = call(cfg, "status", {}, run);
  const queued = call(cfg, "next", {}, run);
  await until(() => repo.log().some((l) => l.startsWith("START")) && existsSync(lockFile));
  const t0 = Date.now();
  run.close();
  const [p, q] = await Promise.all([pending, queued]);
  assert.ok(Date.now() - t0 < 5000, "answered at once, not after the 10 s run");
  assert.equal(p.isError, true);
  assert.equal(q.isError, true);
  await until(() => !existsSync(lockFile), 3000);
  assert.ok(!repo.log().includes("END"), "the run was killed");
  assert.equal(repo.log().filter((l) => l.startsWith("START")).length, 1, "the queued read never started");
  const later = await call(cfg, "left", {}, run);
  assert.equal(later.isError, true);
  assert.match(later.payload.detail, /transport closed/);
});
