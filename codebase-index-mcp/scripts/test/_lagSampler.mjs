/**
 * Event-loop lag sampler for the server's MAIN thread, preloaded into a spawned server with
 * `node --import <file URL of this module> dist/index.js` (release I1b, test:freshness-worker).
 *
 * Test-only and outside `src/`: the server carries no lag hook. A 20 ms interval timer measures how
 * late each tick fires; a tick later than LAG_SAMPLER_REPORT_MS (default 100) is a block and is written
 * to stderr as `[lag-sampler] {"at":<epoch ms>,"blockedMs":<n>}`, which the harness parses. Every
 * LAG_SAMPLER_HEARTBEAT_MS (default 500) it also writes `[lag-sampler] {"at":…,"heartbeat":true,"maxMs":<n>}`
 * — the worst lag since the last heartbeat — so a harness can tell "no block" from "no sampler", and
 * must assert heartbeats inside its window (release J: a live script reported 0 blocks from a list its
 * parser never filled). Worker
 * threads inherit `--import`, so the sampler checks `isMainThread` — a busy worker is the point, only
 * the server thread must stay responsive.
 *
 * MCP-ISSUE-140, two diagnostics that only print (no pass condition reads them):
 *   - LAG_SAMPLER_OBSERVE=1 adds an observer. On the main thread a late tick also carries `sync`: the longest synchronous
 *     process creation, SQLite or fs call since the previous tick, and the total of all of them. In a worker each padded
 *     KNN search and each WAL checkpoint is written as `[lag-observe] {...}`.
 *   - `startStallProbe(dir)`, for a harness: a separate process that times what the machine itself does meanwhile.
 */
import cp from "node:child_process";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker } from "node:worker_threads";

const SELF = fileURLToPath(import.meta.url);
const isProbe = process.argv[1] === SELF;
const isServer = !isProbe && !/[\\/]test-[^\\/]+\.mjs$/.test(process.argv[1] ?? "");
/** The longest sync call since the last tick, and the sum of all of them. */
let sync = { what: "none", ms: 0, totalMs: 0 };

if (isServer && process.env.LAG_SAMPLER_OBSERVE === "1") observe();
if (isProbe) probe(process.argv[2]);

function observe() {
  const Database = createRequire(import.meta.url)("better-sqlite3");
  const emit = (o) => process.stderr.write(`[lag-observe] ${JSON.stringify(o)}\n`);
  if (!isMainThread) {
    const pragma = Database.prototype.pragma;
    Database.prototype.pragma = function (sql, opts) {
      if (!/wal_checkpoint/.test(sql)) return pragma.call(this, sql, opts);
      const at = Date.now();
      const r = pragma.call(this, sql, opts);
      emit({ kind: "checkpoint", at, ms: Date.now() - at, sql, pages: r?.[0]?.checkpointed });
      return r;
    };
    if (!parentPort) return;
    const on = parentPort.on.bind(parentPort);
    parentPort.on = (event, fn) => event !== "message" ? on(event, fn) : on(event, (m) => {
      if (m?.kind !== "search" || m.postedAt === undefined) return fn(m);
      const at = Date.now();
      fn(m);
      emit({ kind: "knn", repoId: m.repoId, postedAt: m.postedAt, queueMs: at - m.postedAt, scanMs: Date.now() - at });
    });
    return;
  }
  const post = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (m, ...rest) {
    return post.call(this, m?.kind === "search" ? { ...m, postedAt: Date.now() } : m, ...rest);
  };
  let depth = 0; // only the outermost call counts: writeFileSync calls openSync
  const time = (obj, key, what) => {
    const orig = obj[key];
    obj[key] = Object.assign(function (...args) {
      const t0 = performance.now();
      depth++;
      try { return orig.apply(this, args); } finally {
        if (--depth === 0) {
          const ms = performance.now() - t0;
          sync.totalMs += ms;
          if (ms > sync.ms) { sync.ms = ms; sync.what = what(this, args); }
        }
      }
    }, orig);
  };
  time(cp.ChildProcess.prototype, "spawn", (_, [o]) => `spawn ${(o?.args ?? []).join(" ").slice(0, 80)}`);
  const mem = new Database(":memory:");
  const Statement = Object.getPrototypeOf(mem.prepare("select 1"));
  mem.close();
  for (const k of ["run", "get", "all"]) time(Statement, k, (st) => `sql ${st.source.replace(/\s+/g, " ").trim().slice(0, 80)}`);
  for (const k of ["exec", "pragma"]) time(Database.prototype, k, (_, [sql]) => `sql ${String(sql).slice(0, 80)}`);
  for (const k of Object.keys(fs)) if (k.endsWith("Sync")) time(fs, k, (_, [p]) => `fs.${k} ${String(p).slice(-60)}`);
  syncBuiltinESMExports();
}

/**
 * The probe process: every 250 ms a small write + fsync in `dir`, every 4th round the sync part of starting git. Each call
 * is announced before it starts, with a synchronous write, so one that never returns is seen as still running.
 */
function probe(dir) {
  const file = join(dir, "stall-probe.tmp");
  const line = (o) => fs.writeSync(1, `${JSON.stringify({ at: Date.now(), ...o })}\n`);
  const timed = (key, fn) => { line({ begin: key }); const at = Date.now(); const t0 = performance.now(); fn(); line({ at, [key]: Math.round(performance.now() - t0) }); };
  let due = performance.now() + 250;
  let n = 0;
  setInterval(() => {
    const start = performance.now();
    line({ timer: Math.max(0, Math.round(start - due)) });
    timed("fsync", () => { const fd = fs.openSync(file, "w"); fs.writeSync(fd, "x".repeat(4096)); fs.fsyncSync(fd); fs.closeSync(fd); });
    if (n++ % 4 === 0) timed("spawn", () => cp.spawn("git", ["--version"], { stdio: "ignore", windowsHide: true }).on("error", () => {}));
    // Node repeats from the callback's START, or right after a callback longer than the interval.
    due = Math.max(start + 250, performance.now());
  }, 250);
  process.stdin.on("end", () => process.exit(0)).on("error", () => process.exit(0)).resume(); // the harness is gone
}

/**
 * Starts the probe process. `summary(t0, t1)` is one line: the worst of each measure in the window, and whether the probe
 * exited, went silent, or was still inside a call.
 */
export function startStallProbe(dir) {
  const child = cp.spawn(process.execPath, [SELF, dir], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const rows = [];
  let buf = "";
  let exitedAt = Infinity;
  child.on("error", () => { exitedAt = Date.now(); });
  child.on("exit", () => { exitedAt = Date.now(); });
  child.stdin.on("error", () => {});
  child.stdout.on("data", (d) => {
    const lines = (buf + d).split("\n");
    buf = lines.pop();
    for (const l of lines) rows.push(JSON.parse(l));
  });
  return {
    stop: () => child.kill(),
    summary: (t0, t1) => {
      const seen = rows.filter((r) => r.at >= t0 && r.at <= t1);
      const worst = (k) => { const r = seen.filter((x) => x[k] !== undefined).sort((a, b) => b[k] - a[k])[0]; return r ? `${r[k]} ms @+${r.at - t0}` : "n/a"; };
      const last = rows.at(-1);
      const state = exitedAt <= t1 ? `; PROBE EXITED @+${exitedAt - t0}`
        : last?.begin && last.at <= t1 ? `; ${last.begin} STILL RUNNING after ${Date.now() - last.at} ms`
        : last && t1 - last.at > 1000 ? `; SILENT since @+${last.at - t0}` : "";
      if (seen.length === 0) return `machine probe: NO READING in the window${state}`;
      return `machine probe (own process) n=${seen.filter((r) => r.timer !== undefined).length}, worst: timer late ${worst("timer")}, 4 KB write+fsync ${worst("fsync")}, git spawn ${worst("spawn")}${state}`;
    }
  };
}

if (isServer && isMainThread) {
  const INTERVAL_MS = 20;
  const REPORT_MS = Number(process.env.LAG_SAMPLER_REPORT_MS ?? 100);
  const HEARTBEAT_MS = Number(process.env.LAG_SAMPLER_HEARTBEAT_MS ?? 500);
  let last = performance.now();
  let lastBeat = last;
  let maxSinceBeat = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    const blockedMs = now - last - INTERVAL_MS;
    last = now;
    maxSinceBeat = Math.max(maxSinceBeat, blockedMs);
    if (blockedMs > REPORT_MS) process.stderr.write(`[lag-sampler] ${JSON.stringify({ at: Date.now(), blockedMs: Math.round(blockedMs), ...(sync.ms > 0 && { sync: { what: sync.what, ms: Math.round(sync.ms), totalMs: Math.round(sync.totalMs) } }) })}\n`);
    sync = { what: "none", ms: 0, totalMs: 0 };
    if (now - lastBeat >= HEARTBEAT_MS) {
      process.stderr.write(`[lag-sampler] ${JSON.stringify({ at: Date.now(), heartbeat: true, maxMs: Math.round(Math.max(0, maxSinceBeat)) })}\n`);
      lastBeat = now;
      maxSinceBeat = 0;
    }
  }, INTERVAL_MS);
  timer.unref();
}
