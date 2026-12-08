/**
 * childTree.mjs (row P1): a runner's children die with it — on process.exit, on a hard kill (through the
 * watchdog), when the shell above it is killed (the orphan stop), and the watchdog leaves nothing behind
 * after a normal exit. Each case starts a real runner
 * process with a child that has a grandchild, so "the tree" is tested, not one pid.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { pathToFileURL } from "node:url";

import { isAlive, killCommand, killPids, planKills, readTableSync, WATCH_POLL_MS } from "./childTree.mjs";

const LIB = pathToFileURL(path.join(import.meta.dirname, "childTree.mjs")).href;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Every process a test starts, and every pid a runner reports, is reaped after each test whatever the test
 * did: a test that fails half-way must not leave a ref'd child behind, which keeps this file's process
 * alive until the runner's cap (8 Dec: a failed startRunner left the runner, its child and grandchild and a
 * bystander running, and test:scripts hung for 52 min holding the heavy lock).
 */
const procs = new Set();
/** pid -> the moment this test learned it (the runner or the child had just written it): its `lastSeen`. */
const pids = new Map();
let since = Date.now();
function own(proc) {
  procs.add(proc);
  return proc;
}
function notePid(pid) {
  if (Number.isInteger(pid) && pid > 0 && !pids.has(pid)) pids.set(pid, Date.now());
}
function reap() {
  for (const proc of procs) {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    proc.unref();
  }
  // A bare pid is killed only when the process holding it now started between the test's start and the
  // moment the test learned that pid (childTree's identity rule, ± START_SLACK_MS). A pid our process left
  // and another session's process took later started after that moment, so it and its tree are untouched,
  // green run or red. (Bounding by "now" instead would take any process started during the test: review, 8 Dec.)
  const alive = [...pids].filter(([pid]) => isAlive(pid));
  if (alive.length > 0) {
    const now = Date.now();
    const table = readTableSync();
    if (table !== null) killPids(planKills({ roots: alive.map(([pid, learnedAt]) => ({ pid, spawnedAt: since, lastSeen: learnedAt })), table, deadline: now }));
  }
  procs.clear();
  pids.clear();
  since = Date.now();
}
afterEach(reap);
after(reap);

/** A test's deadline: no await on a process is unbounded. */
const TEST = { timeout: 60_000 };

async function waitFor(check, ms = 10_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return true;
    await sleep(100);
  }
  return false;
}

/**
 * Start a runner: it tracks one child, which starts one grandchild; both idle forever. `then` is the code the
 * runner runs once both are up ("exit": process.exit(3) while the child runs; "wait": nothing, it waits;
 * "finish": it kills nothing and returns normally after the child is stopped from outside).
 * Resolves `{ runner, child, grandchild, watcher, pidFile }` (pids).
 */
async function startRunner(dir, then, lockFile = null, { viaShell = false } = {}) {
  const pidsFile = path.join(dir, "pids.json");
  const grandFile = path.join(dir, "grand.txt");
  const childCode = `const {spawn}=require("node:child_process");const fs=require("node:fs");const g=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});fs.writeFileSync(${JSON.stringify(grandFile)},String(g.pid));setInterval(()=>{},1000);`;
  const runnerCode = `
import fs from "node:fs";
import { createChildTracker } from ${JSON.stringify(LIB)};
const t = createChildTracker({ name: "test", stopWhenOrphaned: ${String(viaShell)} });
${lockFile === null ? "" : `t.setLock({ acquired: true, path: ${JSON.stringify(lockFile)}, token: "tok-1" });`}
const running = t.run(process.execPath, ["-e", ${JSON.stringify(childCode)}], { capture: true });
while (!fs.existsSync(${JSON.stringify(grandFile)}) || fs.readFileSync(${JSON.stringify(grandFile)}, "utf8") === "") await new Promise((r) => setTimeout(r, 50));
fs.writeFileSync(${JSON.stringify(pidsFile + ".tmp")}, JSON.stringify({ runner: process.pid, child: t.livePids()[0], grandchild: Number(fs.readFileSync(${JSON.stringify(grandFile)}, "utf8")), watcher: t.watcherPid, pidFile: t.pidFile }));
fs.renameSync(${JSON.stringify(pidsFile + ".tmp")}, ${JSON.stringify(pidsFile)});
${then === "exit" ? "process.exit(3);" : then === "finish" ? "await running;" : "setInterval(() => {}, 1000);"}
`;
  const script = path.join(dir, "runner.mjs");
  fs.writeFileSync(script, runnerCode);
  // viaShell: a non-node shell between this test and the runner (no libuv job object), as a tool call's shell is.
  const proc = own(!viaShell
    ? spawn(process.execPath, [script], { stdio: "ignore", windowsHide: true })
    : process.platform === "win32"
      ? spawn("cmd.exe", ["/d", "/c", process.execPath, script], { stdio: "ignore", windowsHide: true })
      : spawn("sh", ["-c", `"${process.execPath}" "${script}"; true`], { stdio: "ignore" }));
  // Until the runner is known, its grandchild is reaped by the pid it wrote (the runner's own kill reaches
  // the child through its exit handler or its watchdog).
  let started = null;
  const ready = await waitFor(() => {
    if (fs.existsSync(grandFile)) {
      const grand = Number(fs.readFileSync(grandFile, "utf8"));
      notePid(grand);
    }
    started = readJson(pidsFile);
    return started !== null;
  }, 20_000);
  assert.ok(ready, "the runner started its child and grandchild");
  // Without a shell the runner IS proc, reaped through its handle (own), which cannot name a reused pid; a
  // bare pid noted here would be reaped by start time alone, and a test that SIGKILLs the runner frees it
  // within START_SLACK_MS of noting it. Through a shell, proc is the shell, so the runner is noted.
  for (const key of [...(viaShell ? ["runner"] : []), "child", "grandchild", "watcher"]) notePid(started[key]);
  return { proc, ...started };
}

/** The parsed file, or null while it is missing or not yet complete. */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "childtree-"));
}

/**
 * Resolves when `proc` has exited; rejects after `ms` so a test fails instead of waiting forever. 30 s: a
 * runner's exit handler may first wait out a process-table read capped at 20 s (childTree.mjs readTableSync).
 */
const exited = (proc, ms = 30_000) =>
  new Promise((resolve, reject) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    const timer = setTimeout(() => reject(new Error(`pid ${String(proc.pid)} did not exit within ${String(ms)} ms`)), ms);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });

test("killCommand: taskkill /F per pid with an argv array on Windows, never /T", () => {
  assert.deepEqual(killCommand([12, 34], "win32"), ["taskkill", ["/F", "/PID", "12", "/PID", "34"]]);
  assert.equal(killCommand([12], "linux"), null);
});

test("process.exit in the runner kills the child tree; the watchdog then exits", TEST, async () => {
  const dir = tmp();
  const r = await startRunner(dir, "exit");
  await exited(r.proc);
  assert.ok(await waitFor(() => !isAlive(r.child) && !isAlive(r.grandchild)), "child and grandchild are gone");
  assert.ok(await waitFor(() => !isAlive(r.watcher)), "the watchdog exited");
  assert.equal(fs.existsSync(r.pidFile), false, "the pid file is removed");
});

test("a hard kill of the runner: the watchdog kills the registered tree and clears the lock file", TEST, async () => {
  const dir = tmp();
  const lockFile = path.join(dir, "heavy.lock");
  fs.writeFileSync(lockFile, JSON.stringify({ token: "tok-1", pid: 1 }));
  const r = await startRunner(dir, "wait", lockFile);
  assert.ok(isAlive(r.child) && isAlive(r.grandchild));
  process.kill(r.runner, "SIGKILL"); // TerminateProcess on Windows: no handler in the runner runs
  await exited(r.proc);
  assert.ok(await waitFor(() => !isAlive(r.child) && !isAlive(r.grandchild)), "child and grandchild are gone");
  assert.ok(await waitFor(() => !isAlive(r.watcher)), "the watchdog exited");
  assert.equal(fs.existsSync(lockFile), false, "the holder file naming the runner's token is removed");
});

test("the watchdog leaves another token's lock file alone", TEST, async () => {
  const dir = tmp();
  const lockFile = path.join(dir, "heavy.lock");
  const r = await startRunner(dir, "wait", lockFile);
  fs.writeFileSync(lockFile, JSON.stringify({ token: "someone-else", pid: 1 }));
  process.kill(r.runner, "SIGKILL");
  await exited(r.proc);
  assert.ok(await waitFor(() => !isAlive(r.watcher)), "the watchdog exited");
  assert.equal(JSON.parse(fs.readFileSync(lockFile, "utf8")).token, "someone-else");
});

test("a normal exit: the watchdog exits on its own and kills nothing it was not given", TEST, async () => {
  const dir = tmp();
  const bystander = own(spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore", windowsHide: true }));
  const r = await startRunner(dir, "finish");
  process.kill(r.child, "SIGKILL"); // the child ends; the runner then returns normally
  await exited(r.proc);
  assert.equal(r.proc.exitCode, 0);
  assert.ok(await waitFor(() => !isAlive(r.watcher), 2_000 + 4 * WATCH_POLL_MS), "the watchdog exited on its own");
  assert.equal(fs.existsSync(r.pidFile), false, "the pid file is removed");
  assert.ok(isAlive(bystander.pid), "a process the runner never registered is untouched");
  bystander.kill("SIGKILL");
  if (isAlive(r.grandchild)) process.kill(r.grandchild, "SIGKILL");
});

// Its own waits add up to ~61 s (20 start + 6 + 15 + 10 + 10), above TEST.
test("the shell above the runner is killed: the runner kills its tree and exits (orphan stop)", { timeout: 90_000 }, async () => {
  const r = await startRunner(tmp(), "wait", null, { viaShell: true });
  // The lineage read is a process-table read (PowerShell on Windows): give it time before the kill.
  await sleep(6_000);
  process.kill(r.proc.pid, "SIGKILL"); // the shell only: on Windows TerminateProcess, no /T
  assert.ok(await waitFor(() => !isAlive(r.runner), 15_000), "the runner noticed and exited");
  assert.ok(await waitFor(() => !isAlive(r.child) && !isAlive(r.grandchild)), "child and grandchild are gone");
  assert.ok(await waitFor(() => !isAlive(r.watcher)), "the watchdog exited");
});

test("planKills: only processes provably in a registered child's tree", () => {
  const T = 1_700_000_000_000;
  const table = [
    { pid: 10, ppid: 1, start: T + 100 }, // registered root, started right after its spawn
    { pid: 11, ppid: 10, start: T + 200 }, // its child
    { pid: 12, ppid: 11, start: T + 300 }, // its grandchild
    { pid: 13, ppid: 10, start: T - 50_000 }, // stale ppid: an orphan of an older process that had pid 10
    { pid: 20, ppid: 1, start: T + 90_000 }, // registered pid 20 now held by a process started after it was last seen: reused
    { pid: 21, ppid: 20, start: T + 91_000 }, // that stranger's child
    { pid: 31, ppid: 30, start: T + 500 }, // child of registered root 30, which is gone
    { pid: 32, ppid: 31, start: T + 600 },
    { pid: 33, ppid: 30, start: T + 99_000 }, // started after the deadline: not ours
    { pid: 99, ppid: 1, start: T } // never registered
  ];
  const roots = [
    { pid: 10, spawnedAt: T, lastSeen: T + 5_000 },
    { pid: 20, spawnedAt: T, lastSeen: T + 5_000 },
    { pid: 30, spawnedAt: T, lastSeen: T + 5_000 }
  ];
  const pids = planKills({ roots, table, deadline: T + 10_000 });
  assert.deepEqual([...pids].sort((a, b) => a - b), [10, 11, 12, 31, 32]);
  assert.ok(!pids.includes(20) && !pids.includes(21), "a registered pid whose start time differs (reused) is never killed, nor its tree");
  assert.ok(!pids.includes(13), "a stale-ppid orphan of an older holder of the pid is never killed");
  assert.ok(!pids.includes(33) && !pids.includes(99));
  assert.deepEqual(planKills({ roots: [{ pid: 10, spawnedAt: T, lastSeen: T + 5_000 }], table: [{ pid: 10, ppid: 1, start: null }], deadline: T + 10_000 }), [], "an unknown start time proves nothing");
});

/** Run the watchdog by hand over a pid file (record `at`, `children`), for a runner pid that is already gone. */
async function runWatchdog(dir, at, children) {
  const pidFile = path.join(dir, "children.json");
  fs.writeFileSync(pidFile, JSON.stringify({ runner: 0, at, children, lock: null }));
  const dead = own(spawn(process.execPath, ["-e", ""], { stdio: "ignore" }));
  await exited(dead);
  const w = own(spawn(process.execPath, [path.join(import.meta.dirname, "childTree.mjs"), "--watch-runner", String(dead.pid), pidFile], { stdio: "ignore", windowsHide: true }));
  await exited(w);
  assert.equal(fs.existsSync(pidFile), false, "the watchdog removed the pid file");
}

test("the watchdog never kills a registered pid whose start time differs (simulated reuse)", TEST, async () => {
  const other = own(spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore", windowsHide: true }));
  try {
    // Registered and last seen a minute ago: the process holding that pid now started after, so it is another one.
    await runWatchdog(tmp(), Date.now() - 60_000, [{ pid: other.pid, spawnedAt: Date.now() - 120_000 }]);
    await sleep(300);
    assert.ok(isAlive(other.pid), "another session's process with that pid is untouched");
  } finally {
    other.kill("SIGKILL");
  }
});

test("the watchdog kills a registered orphan whose start time matches, with its child", TEST, async () => {
  const dir = tmp();
  const grandFile = path.join(dir, "grand.txt");
  const spawnedAt = Date.now();
  const orphan = own(spawn(process.execPath, ["-e", `const {spawn}=require("node:child_process");const g=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});require("node:fs").writeFileSync(${JSON.stringify(grandFile)},String(g.pid));setInterval(()=>{},1000);`], { stdio: "ignore", windowsHide: true }));
  assert.ok(await waitFor(() => Number(fs.existsSync(grandFile) ? fs.readFileSync(grandFile, "utf8") : "") > 0));
  const grandchild = Number(fs.readFileSync(grandFile, "utf8"));
  notePid(grandchild);
  await runWatchdog(dir, Date.now(), [{ pid: orphan.pid, spawnedAt }]);
  assert.ok(await waitFor(() => !isAlive(orphan.pid) && !isAlive(grandchild), 3_000), "the matching orphan and its child are killed");
});
