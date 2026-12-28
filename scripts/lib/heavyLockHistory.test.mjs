import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

import { acquireHeavyLock, isPidAlive } from "./heavyLock.mjs";
import { BUSY_CPU_MS, cleanStaleSamples, defaultClass, emptySummary, foldSample, formatHistory, historyPath, newSampleFile, otherHolders, readHistory, recordRun, sampleTables, samplingOff, settlePeak, snapshotCheck, startSampler, summarizeHistory } from "./heavyLockHistory.mjs";

/** A scratch dir under the temp dir, removed after this file's tests (pass or fail). */
const scratchDirs = [];
function scratchDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of scratchDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // a child still holding it open: left behind, named heavy-lock-*
    }
  }
});


/**
 * Run history (row H-6a). Every case uses its own lock path (MCP_HEAVY_LOCK_PATH), so its own history
 * file and pipe name; the sampler cases run the real CLI with sampling on, Windows only.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "heavy-lock.mjs");
const REPO_ROOT = path.join(HERE, "..", "..");

function tempLock() {
  return path.join(scratchDir("heavy-lock-history-"), "heavy-check.lock");
}

function cleanEnv(lockPath, extra = {}) {
  const env = { ...process.env, MCP_HEAVY_LOCK_PATH: lockPath, MCP_HEAVY_LOCK_LINEAGE: "off", MCP_HEAVY_LOCK_SAMPLE: "off", MCP_HEAVY_LOCK_SESSIONS_FILE: `${lockPath}.no-sessions.jsonl`, ...extra };
  delete env.CI;
  delete env.MCP_HEAVY_LOCK_TOKEN;
  return env;
}

const noSampler = samplingOff({}) === null ? false : `no sampler: ${String(samplingOff({}))}`;

test("defaultClass: repo + command with path-like tokens cut to basenames, capped", () => {
  assert.equal(
    defaultClass("powershell.exe -NoProfile -File C:\\Users\\x\\.claude\\bin\\dotnet-build-safe.ps1 -Inner build C:/tmp/scratch/aliasprobe/aliasprobe.csproj", "ai-coding-hub"),
    "ai-coding-hub/powershell.exe -NoProfile -File dotnet-build-safe.ps1 -Inner build aliasprobe.csproj"
  );
  assert.equal(defaultClass("npm run verify:all:steps", "mcp-local"), "mcp-local/npm run verify:all:steps");
  assert.equal(defaultClass('"node" scripts/run-tests.mjs --changed 935f4dd', undefined), "unknown/node run-tests.mjs --changed 935f4dd");
  assert.equal(defaultClass("x ".repeat(200), "r").length, 160);
});

test("recordRun appends one line per run, rotates past the cap without losing a line, and readHistory reads both files, skipping torn lines", () => {
  const lockPath = tempLock();
  const env = cleanEnv(lockPath, { MCP_HEAVY_LOCK_HISTORY_MAX_BYTES: "300" });
  const file = historyPath(env);
  assert.equal(file, `${lockPath}.history.jsonl`);
  for (let i = 0; i < 6; i++) assert.equal(recordRun({ i, class: "c", pad: "x".repeat(80) }, { env }), true);
  const rotated = file.replace(/\.jsonl$/, ".1.jsonl");
  assert.ok(fs.existsSync(rotated), "rotated past 300 bytes");
  assert.ok(fs.statSync(file).size <= 300 + 200);
  fs.appendFileSync(file, '{"torn": \n');
  const rows = readHistory({ env });
  // A second rotation replaced the oldest file: the rows kept are a contiguous, ordered tail.
  const kept = rows.map((r) => r.i);
  assert.deepEqual(kept, Array.from({ length: kept.length }, (_, k) => 6 - kept.length + k));
  assert.ok(kept.length >= 3 && kept.at(-1) === 5, String(kept));
  assert.equal(recordRun({ i: 7 }, { env: cleanEnv(path.join(lockPath, "missing-dir", "x", "\0bad")) }), false, "an unwritable history never throws");
});

test("summarizeHistory: nearest-rank p50/p95/max per class, unmeasured runs counted but not in the peak, filters, heaviest first", () => {
  const rows = [
    ...Array.from({ length: 10 }, (_, k) => ({ class: "big", repo: "wec.be", peakMb: (k + 1) * 100, durationMs: (k + 1) * 1000, exit: k === 9 ? 1 : 0, at: `2026-11-05T0${String(k)}:00:00Z` })),
    { class: "big", repo: "wec.be", peakMb: null, durationMs: 500, exit: 0, at: "2026-11-04T00:00:00Z" },
    { class: "small", repo: "mcp-local", peakMb: 50, durationMs: 2000, exit: 0, at: "2026-11-05T01:00:00Z" }
  ];
  const all = summarizeHistory(rows);
  assert.deepEqual(all.map((s) => s.class), ["big", "small"]);
  const big = all[0];
  assert.deepEqual([big.runs, big.measured, big.failed], [11, 10, 1]);
  assert.deepEqual(big.peakMb, { p50: 500, p95: 1000, max: 1000 });
  assert.deepEqual(big.durationS, { p50: 5, p95: 10, max: 10 });
  assert.equal(big.last, "2026-11-05T09:00:00Z");
  assert.deepEqual(summarizeHistory(rows, { klass: "small" }).map((s) => s.class), ["small"]);
  assert.deepEqual(summarizeHistory(rows, { repo: "wec.be" }).map((s) => s.class), ["big"]);
  const text = formatHistory(all, { file: "h.jsonl" });
  assert.match(text, /^history: h\.jsonl/);
  assert.match(text, /big\n {4}500\/1000\/1000 MB · 5\/10\/10 s · 11 \(10, 1 failed\) · 2026-11-05T09:00:00Z/);
  assert.match(formatHistory([], {}), /no runs recorded/);
  // row P2: each class says what it declares now; a class without VM growth has no container line
  assert.deepEqual(big.declared, { mb: 1500, from: "p95" });
  assert.equal(big.container, null);
  assert.match(text, /big\n.*\n {4}declares 1500 MB \(p95\)\n/);
});

test("CLI: bad --cost / --ram-mb / a flag without its value exit 2 before taking the lock; nested and --no-lock runs record nothing", async () => {
  const lockPath = tempLock();
  for (const flags of [["--cost", "huge"], ["--ram-mb", "lots"], ["--ram-mb", "0"], ["--class"]]) {
    const r = spawnSync(process.execPath, [CLI, ...flags, "--", "node", "-e", "0"], { env: cleanEnv(lockPath), encoding: "utf8" });
    assert.equal(r.status, 2, `${flags.join(" ")}: ${r.stderr}`);
  }
  const off = spawnSync(process.execPath, [CLI, "--no-lock", "--", "node", "-e", "0"], { env: cleanEnv(lockPath), encoding: "utf8" });
  assert.equal(off.status, 0, off.stderr);
  const env = cleanEnv(lockPath);
  const outer = await acquireHeavyLock({ cmd: "outer", env, log: () => {} });
  try {
    const nested = spawnSync(process.execPath, [CLI, "--", "node", "-e", "0"], { env: { ...env }, encoding: "utf8" });
    assert.equal(nested.status, 0, nested.stderr);
  } finally {
    outer.release();
  }
  assert.deepEqual(readHistory({ env: cleanEnv(lockPath) }), []);
});

test("CLI: a run with sampling off is still recorded — class, declared cost, duration, exit — with peakMb null and the reason", () => {
  const lockPath = tempLock();
  const r = spawnSync(process.execPath, [CLI, "--class", "probe-off", "--cost", "small", "--", "node", "-e", "process.exit(4)"], { cwd: REPO_ROOT, env: cleanEnv(lockPath), encoding: "utf8" });
  assert.equal(r.status, 4, r.stderr);
  const rows = readHistory({ env: cleanEnv(lockPath) });
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.class, "probe-off");
  assert.equal(row.cost, "small");
  assert.equal(row.ramMb, null);
  assert.equal(row.exit, 4);
  assert.equal(row.peakMb, null);
  assert.equal(row.sampling.off, "MCP_HEAVY_LOCK_SAMPLE=off");
  assert.equal(row.cwd, REPO_ROOT);
  assert.ok(Number.isFinite(row.durationMs) && row.durationMs >= 0);
  assert.ok(Number.isFinite(Date.parse(row.startedAt)) && Number.isFinite(Date.parse(row.at)));
  const expectedRepo = path.basename(path.dirname(spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: REPO_ROOT, encoding: "utf8" }).stdout.trim()));
  assert.equal(row.repo, expectedRepo);
});

test("CLI end to end: the whole tree's peak working set is sampled, including a detached grandchild that allocates after its parent exited; history prints it", { skip: noSampler }, async (t) => {
  const lockPath = tempLock();
  // A (the command) waits for the sampler's first sample, then spawns B and waits 12 s. B spawns C detached
  // and exits after 5 s: it must be seen by a sample before it exits. C allocates 300 MB only at 7 s —
  // after B is gone — and holds it 3 s. The helper is pre-built in a scratch cache (no compile in the
  // run's start-up).
  // Row 4 (2026-12-08): A used to spawn B at once and the test asserted the first sample came within
  // 4.5 s. Under load the sampler's PowerShell start-up alone took longer (11-17 gate 5: first sample at
  // 4623 ms, red). The claim is what the sampler sees, not how fast PowerShell starts, so A now starts B
  // only once the run's sample file (named in A's holder slot) holds a sample — B's whole 5 s then lies
  // inside the sampling — and reports how long that took.
  const cache = scratchDir("heavy-lock-cache-");
  const env = cleanEnv(lockPath, { MCP_HEAVY_LOCK_SAMPLE: "on", MCP_HEAVY_LOCK_SAMPLE_MS: "250", MCP_HEAVY_LOCK_SAMPLER_CACHE: cache });
  sampleTables([""], { root: 1, env });
  const c = "setTimeout(() => { globalThis.b = Buffer.alloc(300 * 1024 * 1024, 1); setTimeout(() => {}, 3000); }, 7000);";
  const b = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(c)}], { detached: true, stdio: "ignore" }).unref(); setTimeout(() => {}, 5000);`;
  const markFile = path.join(path.dirname(lockPath), "b-started.json");
  const a = `const fs = require("node:fs"), path = require("node:path");
const holders = process.env.MCP_HEAVY_LOCK_PATH + ".holders";
const t0 = Date.now();
const sampled = () => {
  try {
    for (const name of fs.readdirSync(holders)) {
      if (!name.endsWith(".json")) continue;
      const file = JSON.parse(fs.readFileSync(path.join(holders, name), "utf8")).sampleFile;
      if (file && JSON.parse(fs.readFileSync(file, "utf8")).sampling.samples >= 1) return true;
    }
  } catch {}
  return false;
};
(function wait() {
  const seen = sampled();
  if (!seen && Date.now() - t0 < 60000) return void setTimeout(wait, 50);
  fs.writeFileSync(${JSON.stringify(markFile)}, JSON.stringify({ sampledBeforeB: seen, waitedMs: Date.now() - t0 }));
  require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(b)}], { stdio: "ignore" });
  setTimeout(() => process.exit(7), 12000);
})();`;
  const scriptFile = path.join(path.dirname(lockPath), "a.js");
  fs.writeFileSync(scriptFile, a);
  const r = spawnSync(process.execPath, [CLI, "--class", "probe", "--ram-mb", "500", "--", "node", scriptFile], { cwd: REPO_ROOT, env, encoding: "utf8", timeout: 90_000 });
  assert.equal(r.status, 7, r.stderr);
  const [row] = readHistory({ env });
  assert.equal(row.class, "probe");
  assert.equal(row.ramMb, 500);
  assert.equal(row.exit, 7);
  assert.ok(row.durationMs >= 11_000, String(row.durationMs));
  assert.equal(row.sampling.intervalMs, 250);
  assert.equal(row.sampling.helper, "cached");
  assert.ok(row.sampling.samples >= 10, `samples ${String(row.sampling.samples)}`);
  const mark = JSON.parse(fs.readFileSync(markFile, "utf8"));
  t.diagnostic(`first sample after ${String(row.sampling.firstSampleAfterMs)} ms; B started after ${String(mark.waitedMs)} ms; ${String(row.sampling.samples)} samples`);
  assert.equal(mark.sampledBeforeB, true, `precondition: no sample within ${String(mark.waitedMs)} ms of the command's start, so B may not have been seen`);
  assert.ok(Number.isFinite(row.sampling.firstSampleAfterMs), `first sample after ${String(row.sampling.firstSampleAfterMs)} ms (B started after ${String(mark.waitedMs)} ms)`);
  assert.ok(row.peakMb >= 300, `peak ${String(row.peakMb)} MB: the detached grandchild was not counted after its parent exited`);
  assert.ok(row.peakTop.some((p) => /^node/i.test(p.name) && p.mb >= 290), JSON.stringify(row.peakTop));
  // The sampler ends with the run: its PowerShell helper is gone too.
  const deadline = Date.now() + 10_000;
  while (isPidAlive(row.sampling.helperPid) && Date.now() < deadline) await new Promise((res) => setTimeout(res, 100));
  assert.equal(isPidAlive(row.sampling.helperPid), false, "the sampler's PowerShell outlived the run");

  const h = spawnSync(process.execPath, [CLI, "history", "--class", "probe", "--json"], { env, encoding: "utf8" });
  assert.equal(h.status, 0, h.stderr);
  const { summary } = JSON.parse(h.stdout);
  assert.equal(summary.length, 1);
  assert.equal(summary[0].peakMb.max, row.peakMb);
  const text = spawnSync(process.execPath, [CLI, "history"], { env, encoding: "utf8" }).stdout;
  assert.match(text, new RegExp(`probe\\n {4}${String(row.peakMb)}/${String(row.peakMb)}/${String(row.peakMb)} MB`));
});

// ---- H-6a review follow-ups ----

const C = 134000000000000000n; // a FILETIME in 2025, after the scripted run start
const table = (rows) => rows.map((r) => r.join(" ")).join("\n");

test("tree membership: a seen process stays in the tree when its gone parent's pid is reused by a stranger; a reused member pid leaves; a process older than the run never joins", { skip: noSampler }, () => {
  const cache = scratchDir("heavy-lock-cache-");
  const { samples } = sampleTables(
    [
      // root 100 → dotnet 200 → VBCSCompiler 300; 400 a stranger; 500 under the root but older than the run
      table([[100, 1, C, 10, "node.exe"], [200, 100, C + 1n, 1000, "dotnet.exe"], [300, 200, C + 2n, 5000, "VBCSCompiler.exe"], [400, 1, C, 7, "stranger.exe"], [500, 100, 100000000000000000n, 9, "old.exe"]]),
      // dotnet exits: VBCSCompiler's parent is gone
      table([[100, 1, C, 10, "node.exe"], [300, 200, C + 2n, 6000, "VBCSCompiler.exe"]]),
      // a stranger gets pid 200: VBCSCompiler (creation unchanged) stays, the stranger does not join
      table([[100, 1, C, 10, "node.exe"], [200, 4, C + 9n, 999, "stranger.exe"], [300, 200, C + 2n, 7000, "VBCSCompiler.exe"]]),
      // VBCSCompiler exits and its pid is reused by an unrelated process: it leaves
      table([[100, 1, C, 10, "node.exe"], [300, 4, C + 10n, 8000, "reused.exe"]])
    ],
    { root: 100, runStartMs: 1_700_000_000_000, env: { ...process.env, MCP_HEAVY_LOCK_SAMPLER_CACHE: cache } }
  );
  assert.deepEqual(
    samples.map((s) => [s.members, s.sumBytes]),
    [
      [[200, 300], 6000],
      [[300], 6000],
      [[300], 7000],
      [[], 0]
    ]
  );
});

test("helper VM line: each sample reports the WSL2 VM working set beside the tree (-1 when unreadable)", { skip: noSampler }, () => {
  const cache = scratchDir("heavy-lock-cache-");
  const env = { ...process.env, MCP_HEAVY_LOCK_SAMPLER_CACHE: cache };
  const { samples } = sampleTables(
    [table([[100, 1, C, 10, "node.exe"], [200, 100, C + 1n, 1000, "dotnet.exe"], ["V", 3_000_000_000]]), table([[100, 1, C, 10, "node.exe"], [200, 100, C + 1n, 1000, "dotnet.exe"]])],
    { root: 100, runStartMs: 1_700_000_000_000, env }
  );
  assert.deepEqual(
    samples.map((s) => [s.members, s.sumBytes, s.vmBytes]),
    [
      [[200], 1000, 3_000_000_000],
      [[200], 1000, -1]
    ]
  );
});

const MiB = 1048576;
const block = (treeMb, vmMb, members = []) => [`S ${String(members.length)} ${String(treeMb * MiB)}`, `V ${String(vmMb < 0 ? -1 : vmMb * MiB)}`, ...members.map(([pid, mb, name]) => `M ${String(pid)} ${String(mb * MiB)} ${name}`)];

test("foldSample + settlePeak, sole holder: the VM's growth over the first sample is folded into peakMb, kept apart in containerMb, never in currentMb", () => {
  const s = emptySummary(1000);
  assert.equal(foldSample(s, ["T 3"]), false, "a block without S is not a sample");
  // run start: tree 500, VM 2000 (an earlier container's memory: not this run's)
  foldSample(s, block(500, 2000, [[7, 450, "dotnet.exe"]]), new Date("2026-11-10T00:00:00Z"));
  assert.deepEqual([s.peakMb, s.treePeakMb, s.containerMb, s.containerBaseMb, s.currentMb], [500, 500, 0, 2000, 500]);
  // Testcontainers starts: VM +3000, tree 800 → this sample is 3800
  foldSample(s, block(800, 5000, [[7, 700, "dotnet.exe"], [8, 100, "testhost.exe"]]), new Date("2026-11-10T00:01:00Z"));
  // tree peaks later while the VM shrinks below its base: growth 0
  foldSample(s, block(1200, 1500, [[7, 1200, "dotnet.exe"]]), new Date("2026-11-10T00:02:00Z"));
  assert.deepEqual([s.peakMb, s.treePeakMb, s.containerMb, s.currentMb, s.containerShared], [1200, 1200, 3000, 1200, false], "while running: the tree's peak");
  const r = settlePeak(s);
  assert.deepEqual([r.peakMb, r.peakFrom, r.treePeakMb, r.containerMb, r.containerShared], [3800, "tree+container", 1200, 3000, false]);
  assert.equal(r.peakAt, "2026-11-10T00:01:00.000Z");
  // a peak that is mostly VM growth says so in peakTop
  assert.deepEqual(r.peakTop, [
    { pid: null, name: "vmmemWSL growth", mb: 3000 },
    { pid: 7, name: "dotnet.exe", mb: 700 },
    { pid: 8, name: "testhost.exe", mb: 100 }
  ]);
  assert.equal("soloPeak" in r, false, "the working field is not recorded");
  assert.equal(s.sampling.samples, 3);
});

test("summarizeHistory (row P2): a container class shows its unshared/overlapped runs, VM growth and the p95-solo declaration", () => {
  const row = (peakMb, containerMb, containerShared) => ({ class: "wecbe-test:E2E", repo: "wec.be", cmd: "dotnet test", peakMb, treePeakMb: containerShared ? peakMb : peakMb - containerMb, containerMb, containerShared, exit: 0, durationMs: 1000, at: "2026-11-16T00:00:00Z" });
  const rows = [row(1691, 1050, false), row(1180, 542, false), row(900, 200, false), ...Array.from({ length: 30 }, () => row(640, 300, true))];
  const [s] = summarizeHistory(rows);
  assert.deepEqual(s.declared, { mb: Math.ceil(1691 * 1.5), from: "p95-solo" });
  assert.deepEqual(s.container, { unshared: 3, shared: 30, growthMb: { p50: 542, p95: 1050, max: 1050 } });
  assert.equal(s.peakMb.p95, 1180, "the raw peak stats still read every row (33 rows: rank 32)");
  assert.match(formatHistory([s]), /declares 2537 MB \(p95-solo\) · containers: VM growth p50\/p95\/max 542\/1050\/1050 MB over 3 unshared runs, 30 overlapped/);
  // a --repo filter does not change what the class declares: it reads the class's every row
  assert.deepEqual(summarizeHistory([...rows, { ...rows[0], repo: "other" }], { repo: "wec.be" })[0].declared.from, "p95-solo");
});

test("settlePeak, overlap (owner 10 Nov: only when running alone): another holder at any sample keeps peakMb = the tree's; the growth is still recorded", () => {
  const s = emptySummary(1000);
  foldSample(s, block(500, 2000, [[7, 450, "dotnet.exe"]]), new Date("2026-11-10T00:00:00Z"));
  foldSample(s, block(800, 5000, [[7, 700, "dotnet.exe"]]), new Date("2026-11-10T00:01:00Z"), { others: 1 });
  foldSample(s, block(600, 5000, [[7, 600, "dotnet.exe"]]), new Date("2026-11-10T00:02:00Z"));
  const r = settlePeak(s);
  assert.deepEqual([r.peakMb, r.peakFrom, r.treePeakMb, r.containerMb, r.containerShared], [800, "tree", 800, 3000, true]);
  assert.equal(r.peakAt, "2026-11-10T00:01:00.000Z");
  assert.deepEqual(r.peakTop, [{ pid: 7, name: "dotnet.exe", mb: 700 }]);
  // the class p95 reads peakMb: a shared run's container growth does not reach the declaration
  assert.equal(summarizeHistory(Array.from({ length: 5 }, () => ({ class: "it", ...r })))[0].peakMb.p95, 800);
});

test("foldSample: no VM at run start counts from 0; an unreadable VM counts 0 and is counted in sampling.vmUnreadable; no growth leaves the tree's peak", () => {
  const s = emptySummary(1000);
  foldSample(s, block(100, -1));
  assert.deepEqual([s.containerMb, s.containerBaseMb, s.sampling.vmUnreadable], [null, null, 1]);
  foldSample(s, block(100, 0)); // WSL not running: base 0
  foldSample(s, block(100, 2500)); // Docker Desktop started by the run
  const r = settlePeak(s);
  assert.deepEqual([r.peakMb, r.containerMb, r.containerBaseMb, r.currentMb], [2600, 2500, 0, 100]);
  const flat = emptySummary(1000);
  foldSample(flat, block(300, 900, [[5, 300, "node.exe"]]));
  assert.deepEqual([settlePeak(flat).peakMb, settlePeak(flat).peakFrom, settlePeak(flat).peakTop.length], [300, "tree", 1]);
  assert.equal(settlePeak(emptySummary(1000)).peakMb, null, "no sample: null, as before");
});

test("foldSample: busy moves only when the tree used another BUSY_CPU_MS, and is not recorded", () => {
  const s = emptySummary(1000);
  const at = (minute, cpuMs) => foldSample(s, [...block(100, 0), `U ${String(cpuMs)}`], new Date(Date.UTC(2026, 11, 28, 10, minute)));
  at(0, 500);
  at(5, 500 + BUSY_CPU_MS);
  at(19, 500 + BUSY_CPU_MS * 2 - 1);
  assert.deepEqual(s.busy, { at: "2026-12-28T10:05:00.000Z", cpuMs: 500 + BUSY_CPU_MS });
  assert.equal("busy" in settlePeak(s), false);
});

test("sampler: a child's CPU use moves busy; the total survives the child's exit", { skip: noSampler }, async () => {
  const out = newSampleFile();
  const sampler = startSampler({ out, env: { ...process.env, MCP_HEAVY_LOCK_SAMPLE: "on", MCP_HEAVY_LOCK_SAMPLE_MS: "250" } });
  const burners = [1, 2, 3].map(() => spawn(process.execPath, ["-e", "for (;;);"], { stdio: "ignore", windowsHide: true }));
  const busy = () => {
    try {
      return JSON.parse(fs.readFileSync(out, "utf8")).busy;
    } catch {
      return null;
    }
  };
  const until = async (cpuMs) => {
    const end = Date.now() + 60_000;
    while (!((busy()?.cpuMs ?? 0) >= cpuMs) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    assert.ok(busy()?.cpuMs >= cpuMs, `busy ${JSON.stringify(busy())}, wanted ${String(cpuMs)} ms`);
  };
  try {
    await until(BUSY_CPU_MS);
    const seen = busy().cpuMs;
    burners.pop().kill();
    await until(seen + BUSY_CPU_MS);
  } finally {
    for (const b of burners) b.kill();
    sampler.stop();
  }
});

test("otherHolders: live slots of other pids count; this run's own slot, a dead pid's slot and a torn file do not", () => {
  const dir = scratchDir("heavy-lock-holders-");
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  fs.writeFileSync(path.join(dir, "own.json"), JSON.stringify({ pid: 4242424 }));
  fs.writeFileSync(path.join(dir, "other.json"), JSON.stringify({ pid: process.pid }));
  fs.writeFileSync(path.join(dir, "gone.json"), JSON.stringify({ pid: Number(dead.stdout) }));
  fs.writeFileSync(path.join(dir, "torn.json"), "{\"pid\":");
  fs.writeFileSync(path.join(dir, "note.txt"), JSON.stringify({ pid: process.pid }));
  assert.equal(otherHolders(dir, 4242424), 1);
  assert.equal(otherHolders(dir, process.pid), 0);
  assert.equal(otherHolders(path.join(dir, "missing"), 1), 0);
});

test("live snapshot: the helper's SystemProcessInformation walk gives the same parents and names as toolhelp, and reads the VM", { skip: noSampler }, () => {
  const r = snapshotCheck({ env: { ...process.env, MCP_HEAVY_LOCK_SAMPLER_CACHE: scratchDir("heavy-lock-cache-") } });
  assert.ok(r.common > 20, JSON.stringify(r));
  assert.deepEqual([r.parentDiff, r.nameDiff], [0, 0], JSON.stringify(r.diffs));
  assert.ok(r.snapOnly + r.toolOnly <= Math.max(5, r.common * 0.05), `processes came and went between the two snapshots: ${JSON.stringify(r)}`);
  assert.ok(r.vmBytes >= 0, "the VM line is a reading (0 when WSL is not running), not -2/-1");
});

test("helper self-heal: built once, then cached; a corrupt cached DLL is rebuilt; one that matches its sum but will not load is compiled in memory", { skip: noSampler }, () => {
  const cache = scratchDir("heavy-lock-cache-");
  const env = { ...process.env, MCP_HEAVY_LOCK_SAMPLER_CACHE: cache };
  const one = [table([[100, 1, C, 10, "node.exe"], [200, 100, C + 1n, 4096, "child.exe"]])];
  const run = () => sampleTables(one, { root: 100, runStartMs: 1_700_000_000_000, env });
  assert.equal(run().helper, "built");
  const second = run();
  assert.equal(second.helper, "cached");
  assert.deepEqual(second.samples[0].members, [200]);
  const dll = fs.readdirSync(cache).find((n) => n.endsWith(".dll") && !n.includes(".tmp"));
  assert.ok(dll, fs.readdirSync(cache).join(", "));
  fs.writeFileSync(path.join(cache, dll), "not a dll");
  const healed = run();
  assert.equal(healed.helper, "built", "a DLL that does not match its sum is rebuilt");
  assert.deepEqual(healed.samples[0].members, [200]);
  assert.equal(run().helper, "cached");
  // Both the DLL and its sum corrupted consistently: the load fails, so this run compiles in memory.
  const garbage = Buffer.from("MZ garbage");
  fs.writeFileSync(path.join(cache, dll), garbage);
  fs.writeFileSync(path.join(cache, `${dll}.sha256`), createHash("sha256").update(garbage).digest("hex").toUpperCase());
  const memory = run();
  assert.equal(memory.helper, "memory");
  assert.deepEqual(memory.samples[0].members, [200]);
});

test("cleanStaleSamples removes summary files and temps of dead pids only", () => {
  const dir = scratchDir("heavy-lock-clean-");
  const dead = spawnSync(process.execPath, ["-e", "0"]).pid;
  const names = [
    `heavy-lock-sample-${String(dead)}-0b0e7a3c-1111-4222-8333-944455556666.json`,
    `heavy-lock-sample-${String(dead)}-0b0e7a3c-1111-4222-8333-944455556666.json.5f0c2a1e-1111-4222-8333-944455556666.tmp`,
    `heavy-lock-sample-${String(process.pid)}-0b0e7a3c-1111-4222-8333-944455556666.json`,
    "heavy-lock-unrelated.json"
  ];
  for (const n of names) fs.writeFileSync(path.join(dir, n), "{}");
  assert.equal(cleanStaleSamples(dir), 2);
  assert.deepEqual(fs.readdirSync(dir).sort(), [names[2], names[3]].sort());
});
