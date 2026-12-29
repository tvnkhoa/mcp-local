/**
 * MCP-ISSUE-111 — "database is locked" while another repo indexes (wec.aria D1/D2, 4 Nov).
 *
 * Every repo shares one SQLite file. The harness reproduces the live shape on a scratch DB:
 *   - server A (stdio, `--import _lagSampler.mjs`) runs index_repository mode full on `big` (a second repo);
 *   - server B, a second PROCESS on the same DB (a stdio session beside the HTTP server), runs a full index of
 *     `peer` at the same time — a cross-process writer;
 *   - meanwhile READS: >= 24 calls on `small`, whose working tree is dirty so each call goes through the freshness
 *     gate (a refresh run + its bookkeeping writes), plus reads on `big` while it is being written.
 * Asserts:
 *   (a) 0 responses mention "locked" / SQLITE_BUSY, and both index runs end ok;
 *   (b) every read answers within the query budget + 2 s, and the server thread's longest block is bounded by
 *       MAX_BLOCK_MS (250 ms locally; on CI max(250 ms × CI_FACTOR, 0.15 × the baseline big run); LOCK_MAX_BLOCK_MS pins
 *       it): the runs execute in the worker since IX-2 and the near-neighbour KNN in the vector-search worker since
 *       MCP-ISSUE-132; the read slack × 2.5 on CI (see CI_FACTOR);
 *   (c) after the runs, the dirty edit on `small` is in the index (the queued refresh ran, behind `big`'s run) and no
 *       run is left: a read answers with the edit and is either not `refreshing`, or `refreshing` only because the
 *       gate's tree check outlived the budget ("checking the working tree …") while index_status lists no job and no
 *       refresh run. Its trail of freshness states is printed (always on failure; LOCK_DIAG=1 always).
 *
 * MCP-ISSUE-127 (CI run 43190005628, 5d30ac1): (c) failed after 120 polls (~50 s) with every run done. On that runner
 * the gate's tree check (`git status` + hashing) took longer than the 300 ms budget, so every read answered `refreshing`
 * "checking the working tree", though the index was current and nothing ran: a verdict that nothing changed is not kept
 * (keeping it 1 s was tried and rejected — it answered `fresh` to a query made right after an edit, test:query-refresh
 * §6). (c) used to demand "not refreshing", which a slow runner never gives. Reproduce with LOCK_SLOW_GIT_MS=600 (both
 * servers' `git status` answers 600 ms late):
 *   LOCK_SLOW_GIT_MS=600 npm run test:index-lock-contention
 * At 5d30ac1 the old (c) failed in 2 of 5 such runs (50.4 s, 51.6 s) and the others turned fresh only after 3-40 s.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { makeTempDir } from "./_fixtures.mjs";
import { attachServerStderr } from "./_serverStderr.mjs";
import { startStallProbe } from "./_lagSampler.mjs";
import "./_indexWait.mjs";

const GENERATED_FILES = Number(process.env.LOCK_FIXTURE_FILES ?? 1200);
const READS = Number(process.env.LOCK_READS ?? 24);
const BUDGET_MS = 300;
// MCP-ISSUE-127: a preload that delays every `git status` the server spawns (execFile callback), emulating a slow runner.
const SLOW_GIT_MS = Number(process.env.LOCK_SLOW_GIT_MS ?? 0);
const SLOW_GIT_PRELOAD = `data:text/javascript,${encodeURIComponent(`
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const orig = cp.execFile;
cp.execFile = function (file, args, opts, cb) {
  const done = typeof opts === "function" ? opts : cb;
  if (file !== "git" || !Array.isArray(args) || !args.includes("status") || typeof done !== "function") return orig.apply(this, arguments);
  const late = (...a) => setTimeout(() => done(...a), ${SLOW_GIT_MS});
  return typeof opts === "function" ? orig.call(this, file, args, late) : orig.call(this, file, args, opts, late);
};
// promisify(execFile) must keep resolving { stdout, stderr }: the promisified path is left undelayed.
cp.execFile[Symbol.for("nodejs.util.promisify.custom")] = orig[Symbol.for("nodejs.util.promisify.custom")];
syncBuiltinESMExports();
`)}`;
// IX-1 measured max 2834 ms with index_repository on the server thread. Since IX-2 (MCP-ISSUE-112) every run is the
// worker's and the server thread only reads; what is left is the reads' own synchronous work — a search on `big` while
// its full run rewrites it measured ~470 ms. test:index-jobs bounds the runs alone at 250 ms.
//
// CI slack (row 12, 2026-11-09). CI run 42577407542 (GitHub windows-latest, Node 22, ae22bf0) failed this harness with
// every run ok and no lock error; the assertion scrolled out of the log (failureExcerpt now keeps it). Local solo ×3
// at ae22bf0 under the heavy lock: big run 12.8 / 11.4 / 11.0 s, slowest read 410 / 440 / 383 ms, longest server-thread
// block 405 / 435 / 380 ms. The CI runner took 22.8 s for the same big run (~1.9× slower), which puts the block at
// ~830 ms against the 1000 ms bound. So on CI (GitHub sets CI=true) both timing bounds scaled by CI_FACTOR; since
// row #19 below they keep it as a floor.
//
// Load-aware block bound (row #19, 2026-11-13; on CI only since MCP-ISSUE-132 below). CI 6208ca9 run 43440259585 failed (b) at 2855 ms against 2500 with every
// run ok: big run 35.5 s on the runner (local 10-20 s), and each late tick is the search_symbols on `big` in flight at
// that moment (big reads 833 / 2864 ms, blocks 828 / 2855 ms). 5d30ac1 saw 2075 ms with a 22 s big run. A fixed CI
// factor cannot follow a runner that is 1.5x slower one day and 3x the next, so the bound is calibrated on the
// BASELINE full run of `big` — measured in this process on this machine before the window, so nothing inside the
// window (a defect, or the negative control) can raise its own bound: max(MIN_BLOCK_MS × CI_FACTOR, BLOCK_PER_RUN ×
// baseline ms) — never below the old fixed bound (1000 ms locally, 2500 ms on CI).
// Measured ratios (block / in-window big run): local ~0.035, CI ae22bf0 0.036, CI 5d30ac1 0.094, CI 6208ca9 0.080; the
// baseline run is alone, so shorter than the in-window one (which shares the machine with the peer process), and
// BLOCK_PER_RUN 0.15 leaves room for that. IX-1's class of defect (the run's own work on the server thread) blocks for
// whole run phases, far above it. LOCK_MAX_BLOCK_MS (non-empty) still pins the bound. The sampler's own negative control
// (still in force): LOCK_INJECT_BLOCK_MS=<ms> makes server A busy-wait that long once inside the window (a preload
// watching a sentinel file); with <ms> >= 3x the bound, (b) must FAIL.
//
// MCP-ISSUE-132 (row #1, 2026-11-16): the late ticks above were not reads' "own work" but search_symbols' vector
// near-neighbour padding — a sqlite-vec KNN (up to four brute-force scans of the repo's partition) run synchronously on
// the server thread whenever FTS found < 3 rows, which is every name lookup on `big` while its full run rewrites it.
// Proven on 44e1e9a: a CPU profile of server A put 2058 of 2097 ms of search_symbols in that query, and with the
// server connection's busy_timeout forced to 0 there was no SQLITE_BUSY and the same 1061 ms block (not a lock wait).
// The KNN now runs in the vector-search worker; local runs at the fix show no tick late by more than ~115 ms.
// - Locally MAX_BLOCK_MS is a fixed 250 ms, below every block the defect produced here (433-1107 ms, 6 runs at
//   44e1e9a). The negative control for the defect: LOCK_SERVER_ENTRY=<a dist/index.js built at 44e1e9a, inside this
//   package so its imports resolve> runs both servers from that build; (b) must FAIL.
// - On CI (leader ruling, 16 Nov) row #19's load-aware bound stays: max(250 ms × CI_FACTOR, BLOCK_PER_RUN × baseline
//   big run). The runner has been 1.5-3x slower than this machine from one day to the next, and one CI run is not yet
//   evidence that nothing else on the server thread scales with it. That bound is above the pre-fix blocks of a fast
//   machine, so under CI=true the negative control is the injected block (LOCK_INJECT_BLOCK_MS >= 3x the bound).
//
// MCP-ISSUE-134 (row #12, 2026-11-16): CI ad5ddd0 run 43817444070 still failed (b) at 2620 ms (bound 2127), mid-run
// (~8.7 s into a 17.2 s window), on the last big read (2752 ms) — after the KNN had moved to the worker (nearby:4).
// A main-thread profile of server A (LOCK_CPU_PROF) put the remaining synchronous time of every read in blocking file
// I/O, not SQL: getRepoStaleness → readHeadShaFromFiles (stat + read of .git HEAD/ref, 1.9 s over 122 reads, max
// 92 ms) and the freshness gate's run-marker scan (readdir + each marker read twice, 0.6 s). A sync read waits out the
// disk queue on the server thread; on a runner whose disk two full runs are writing, that is the stall. Neither CPU
// nor I/O load on this machine reproduced 2.6 s; the per-read sync I/O is what the fix removed (2546 → 186 ms).
// The late-tick line now names the read in flight for each block.
const CI_FACTOR = process.env.CI ? 2.5 : 1;
const MIN_BLOCK_MS = 250;
const BLOCK_PER_RUN = 0.15;
const maxBlockFor = (bigRunMs) =>
  Number(process.env.LOCK_MAX_BLOCK_MS || (process.env.CI ? Math.max(MIN_BLOCK_MS * CI_FACTOR, Math.round(BLOCK_PER_RUN * bigRunMs)) : MIN_BLOCK_MS));
const SERVER_ENTRY = process.env.LOCK_SERVER_ENTRY || "dist/index.js";
const INJECT_BLOCK_MS = Number(process.env.LOCK_INJECT_BLOCK_MS ?? 0);
const injectPreload = (sentinel) => `data:text/javascript,${encodeURIComponent(`
import fs from "node:fs";
import { isMainThread } from "node:worker_threads";
if (isMainThread) {
  const t = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(sentinel)})) return;
    fs.rmSync(${JSON.stringify(sentinel)}, { force: true });
    clearInterval(t);
    const end = Date.now() + ${INJECT_BLOCK_MS};
    while (Date.now() < end) { /* negative control: a synchronous block on the server thread */ }
  }, 50);
  t.unref();
}
`)}`;
// Diagnosis (MCP-ISSUE-134): LOCK_CPU_PROF=<dir> CPU-profiles server A's main thread from start-up until the window
// closes, then writes <dir>/server-a-<stamp>.cpuprofile (inspector API, so it works when the client kills the child).
const CPU_PROF_DIR = process.env.LOCK_CPU_PROF ? resolve(process.env.LOCK_CPU_PROF) : "";
const cpuProfPreload = (sentinel, out) => `data:text/javascript,${encodeURIComponent(`
import fs from "node:fs";
import { Session } from "node:inspector";
import { isMainThread } from "node:worker_threads";
if (isMainThread) {
  const s = new Session();
  s.connect();
  s.post("Profiler.enable", () => s.post("Profiler.setSamplingInterval", { interval: 500 }, () => s.post("Profiler.start")));
  const t = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(sentinel)})) return;
    clearInterval(t);
    s.post("Profiler.stop", (err, res) => {
      if (!err) fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify(res.profile));
      fs.rmSync(${JSON.stringify(sentinel)}, { force: true });
    });
  }, 50);
  t.unref();
}
`)}`;
const READ_SLACK_MS = 2000 * CI_FACTOR;
// MCP-ISSUE-140: the observer (_lagSampler.mjs) only prints: the sync call inside each late tick. LAG_SAMPLER_OBSERVE=0 turns it off.
const OBSERVE = process.env.LAG_SAMPLER_OBSERVE ?? "1";
const LOCKED = /database is locked|SQLITE_BUSY/i;

let passed = 0, failed = 0;
function assert(cond, label, detail = "") {
  if (cond) { console.log(`  PASS  ${label}`); passed++; }
  else { console.error(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
const txt = (r) => Array.isArray(r?.content) ? (r.content.find((x) => x.type === "text")?.text ?? "") : "";
const js = (t) => { try { return JSON.parse(t); } catch { return null; } };
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "pipe" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function writeRepo(dir, files) {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text, "utf8");
  }
  git(dir, "init", "-q");
  git(dir, "config", "core.autocrlf", "false");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "fixture");
}

function generated(n, prefix) {
  const files = {};
  for (let i = 0; i < n; i++) {
    const body = [];
    for (let k = 0; k < 10; k++) {
      const a = (i * 7 + k + 1) % n, b = (i * 13 + k + 3) % n;
      body.push(`export function ${prefix}_${i}_${k}(x: number): number {
  const y = ${prefix}_${a}_${(k + 1) % 10}(x) + ${prefix}_${b}_${(k + 2) % 10}(x - 1);
  return Math.max(y, ${k});
}`);
    }
    files[`src/m${Math.floor(i / 100)}/file${i}.ts`] = `${body.join("\n\n")}\n`;
  }
  return files;
}

const root = makeTempDir("index-lock-");
const stamp = Date.now();
const repos = {
  big: { id: `lk-big-${stamp}`, dir: join(root, "big") },
  peer: { id: `lk-peer-${stamp}`, dir: join(root, "peer") },
  small: { id: `lk-small-${stamp}`, dir: join(root, "small") }
};
writeRepo(repos.big.dir, generated(GENERATED_FILES, "fb"));
writeRepo(repos.peer.dir, generated(Math.round(GENERATED_FILES / 2), "fp"));
writeRepo(repos.small.dir, {
  "src/a.ts": "export function smallAlpha(): number {\n  return 1;\n}\n",
  "src/b.ts": "import { smallAlpha } from './a';\nexport function smallBeta(): number {\n  return smallAlpha() + 1;\n}\n"
});
const dbPath = join(root, ".index", "index.db");
mkdirSync(dirname(dbPath), { recursive: true });
const injectSentinel = join(root, "inject-block.now");
const cpuProfSentinel = join(root, "cpu-prof.stop");
const cpuProfOut = CPU_PROF_DIR ? join(CPU_PROF_DIR, `server-a-${stamp}.cpuprofile`) : "";
if (CPU_PROF_DIR) mkdirSync(CPU_PROF_DIR, { recursive: true });

function server(name, withSampler, onLine) {
  const sampler = pathToFileURL(resolve("scripts/test/_lagSampler.mjs")).href;
  const transport = new StdioClientTransport({
    command: "node",
    args: [...(withSampler ? ["--import", sampler] : []), ...(SLOW_GIT_MS > 0 ? ["--import", SLOW_GIT_PRELOAD] : []), ...(withSampler && INJECT_BLOCK_MS > 0 ? ["--import", injectPreload(injectSentinel)] : []), ...(withSampler && CPU_PROF_DIR ? ["--import", cpuProfPreload(cpuProfSentinel, cpuProfOut)] : []), SERVER_ENTRY],
    env: {
      ...process.env,
      CODEBASE_INDEX_ALLOWED_ROOTS: root,
      CODEBASE_INDEX_DB_PATH: dbPath,
      CODEBASE_INDEX_LLM_ENABLED: "false",
      CODEBASE_INDEX_QUERY_REFRESH_BUDGET_MS: String(BUDGET_MS),
      LAG_SAMPLER_REPORT_MS: "100",
      LAG_SAMPLER_OBSERVE: OBSERVE
    },
    stderr: "pipe"
  });
  let buf = "";
  transport.stderr?.on("data", (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      onLine?.(line);
    }
  });
  const client = new Client({ name, version: "0.1.0" });
  return { client, transport };
}

const lags = [];
const lockedLines = [];
const onA = (line) => {
  const m = /^\[lag-sampler\] (.*)$/.exec(line);
  if (m) { try { lags.push(JSON.parse(m[1])); } catch { /* partial */ } }
  if (LOCKED.test(line)) lockedLines.push(`A: ${line.trim()}`);
};
const A = server("lock-a", true, onA);
const B = server("lock-b", false, (line) => { if (LOCKED.test(line)) lockedLines.push(`B: ${line.trim()}`); });
await A.client.connect(A.transport);
attachServerStderr(A.transport, "test-index-lock-contention:A");
await B.client.connect(B.transport);
attachServerStderr(B.transport, "test-index-lock-contention:B");

async function call(c, name, args) {
  const t0 = performance.now();
  try {
    const r = await c.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
    const t = txt(r);
    return { ms: Math.round(performance.now() - t0), body: js(t), text: t, isError: r.isError === true };
  } catch (e) {
    return { ms: Math.round(performance.now() - t0), body: null, text: String(e?.message ?? e), isError: true };
  }
}

let stallProbe = null;
try {
  // Baseline: small and a first version of big, so big's second full run rewrites an existing repo.
  let baselineBigMs = 0;
  for (const r of [repos.small, repos.big]) {
    const res = await call(A.client, "index_repository", { wait: true, repoId: r.id, repoPath: r.dir, mode: "full" });
    if (r === repos.big) baselineBigMs = res.ms;
    assert(!res.isError && !LOCKED.test(res.text), `baseline index_repository ${r.id}`, res.text.slice(0, 200));
  }
  await call(A.client, "search_symbols", { repoId: repos.small.id, query: "smallAlpha", strategy: "name", limit: 5 });

  // Dirty small: every read on it now goes through a gate refresh.
  appendFileSync(join(repos.small.dir, "src/a.ts"), "\nexport function lockProbeEdit(): number {\n  return 2;\n}\n");

  if (OBSERVE === "1") stallProbe = startStallProbe(root); // after the baseline run, which sets the bound
  const t0 = Date.now();
  const lagFloor = lags.length;
  const bigRun = call(A.client, "index_repository", { wait: true, repoId: repos.big.id, repoPath: repos.big.dir, mode: "full" });
  const peerRun = call(B.client, "index_repository", { wait: true, repoId: repos.peer.id, repoPath: repos.peer.dir, mode: "full" });
  await sleep(300);

  const reads = [];
  for (let i = 0; i < READS; i++) {
    const onSmall = i % 3 !== 2;
    const args = onSmall
      ? { repoId: repos.small.id, query: i % 2 ? "smallBeta" : "smallAlpha", strategy: "name", limit: 5 }
      : { repoId: repos.big.id, query: `fb_${i}_1`, strategy: "name", limit: 5 };
    if (INJECT_BLOCK_MS > 0 && i === Math.floor(READS / 2)) writeFileSync(injectSentinel, "");
    const startedAt = Date.now();
    reads.push({ repo: onSmall ? "small" : "big", i, startedAt, ...(await call(A.client, "search_symbols", args)), endedAt: Date.now() });
    await sleep(150);
  }
  const [big, peer] = await Promise.all([bigRun, peerRun]);
  const t1 = Date.now();
  if (CPU_PROF_DIR) {
    writeFileSync(cpuProfSentinel, "");
    for (let k = 0; k < 100 && existsSync(cpuProfSentinel); k++) await sleep(100);
    console.log(`  info  CPU profile of server A: ${cpuProfOut} (window ${t0}..${t1})`);
  }

  const lockedReads = reads.filter((r) => LOCKED.test(r.text));
  const erroredReads = reads.filter((r) => r.isError);
  console.log(`  info  window ${t1 - t0} ms; reads ${reads.length}: ${reads.map((r) => `${r.repo}:${r.ms}${r.body?.freshness ? `/${r.body.freshness.state}` : ""}`).join(" ")}`);
  console.log(`  info  big run ${big.ms} ms (${big.text.slice(0, 120)}); peer run (2nd process) ${peer.ms} ms (${peer.text.slice(0, 120)})`);
  assert(reads.length >= 20, `(a) >= 20 reads during the runs`, String(reads.length));
  assert(lockedReads.length === 0, "(a) 0 reads answered 'database is locked' / SQLITE_BUSY", JSON.stringify(lockedReads.map((r) => r.text.slice(0, 160))));
  assert(erroredReads.length === 0, "(a) 0 reads errored", JSON.stringify(erroredReads.map((r) => r.text.slice(0, 160))));
  assert(!big.isError && !LOCKED.test(big.text), "(a) the second repo's full run (server A) ended ok", big.text.slice(0, 200));
  assert(!peer.isError && !LOCKED.test(peer.text), "(a) the other process's full run (server B) ended ok", peer.text.slice(0, 200));
  assert(lockedLines.length === 0, "(a) neither server logged a lock error", lockedLines.slice(0, 5).join(" | "));

  const slow = reads.filter((r) => r.ms > BUDGET_MS + READ_SLACK_MS);
  assert(slow.length === 0, `(b) every read answered within the budget + ${READ_SLACK_MS / 1000} s`, JSON.stringify(slow.map((r) => `${r.repo}:${r.ms}`)));
  const inWindow = lags.slice(lagFloor).filter((l) => l.at >= t0 && l.at <= t1);
  const blocks = inWindow.filter((l) => !l.heartbeat);
  const maxLag = Math.max(0, ...blocks.map((l) => l.blockedMs));
  const MAX_BLOCK_MS = maxBlockFor(baselineBigMs);
  const bigReads = reads.filter((r) => r.repo === "big");
  const padding = bigReads.map((r) => (r.body?.paddingSkipped ? `skipped:${r.body.paddingSkipped}` : Array.isArray(r.body?.nearby) ? `nearby:${r.body.nearby.length}` : `names:${r.body?.count ?? "?"}`));
  console.log(`  info  big reads (baseline big run ${baselineBigMs} ms): ${padding.join(" ")}`);
  // `[metric]`: run-tests.mjs prints this line on a green run too, so CI logs show the longest block.
  console.log(`  info  [metric] server A main-thread ticks late > 100 ms: ${blocks.length}, max ${maxLag} ms; bound ${MAX_BLOCK_MS} ms${process.env.LOCK_MAX_BLOCK_MS ? " (LOCK_MAX_BLOCK_MS)" : process.env.CI ? ` = max(${MIN_BLOCK_MS * CI_FACTOR}, ${BLOCK_PER_RUN} × baseline big run ${baselineBigMs} ms)` : " (local, fixed)"}${SERVER_ENTRY !== "dist/index.js" ? `; NEGATIVE CONTROL server entry ${SERVER_ENTRY}` : ""}${INJECT_BLOCK_MS > 0 ? `; NEGATIVE CONTROL injected ${INJECT_BLOCK_MS} ms` : ""}`);
  assert(inWindow.length > blocks.length, "(b) the lag sampler reported from inside the window");
  // MCP-ISSUE-134: label each block with the read in flight when it ended (a tick fires late at the block's end).
  const inFlight = (l) => reads.find((r) => r.startedAt <= l.at && l.at <= r.endedAt + 50);
  const labelled = blocks.map((l) => { const r = inFlight(l); return { ...l, read: r ? `#${r.i} ${r.repo} ${r.ms} ms${r.body?.freshness?.state ? ` ${r.body.freshness.state}` : ""}` : "none" }; });
  if (blocks.length > 0) console.log(`  info  late ticks: ${labelled.map((l) => `${l.blockedMs} ms @+${l.at - t0} (read ${l.read})`).join("; ")}`);
  if (stallProbe) {
    // One line per block: run-tests.mjs cuts a metric line at 300 characters.
    for (const l of [...labelled].sort((a, b) => b.blockedMs - a.blockedMs).slice(0, 2)) {
      console.log(`  info  [metric] late tick ${l.blockedMs} ms @+${l.at - t0} in read ${l.read}: ${l.sync ? `longest sync call ${l.sync.ms} ms (${l.sync.what}), all ${l.sync.totalMs} ms` : "no sync call seen"}`);
    }
    console.log(`  info  [metric] ${stallProbe.summary(t0, t1)}`);
  }
  assert(maxLag <= MAX_BLOCK_MS, `(b) no server-thread block > ${MAX_BLOCK_MS} ms`, JSON.stringify(labelled.slice(0, 10)));

  let found = null;
  const cStart = Date.now();
  const cTrail = [];
  for (let i = 0; i < 120 && !found; i++) {
    const r = await call(A.client, "search_symbols", { repoId: repos.small.id, query: "lockProbeEdit", strategy: "name", limit: 5 });
    const f = r.body?.freshness;
    const step = `${Date.now() - cStart}:${r.text.includes("lockProbeEdit") ? "hit" : "miss"}/${f?.state ?? "fresh"}${f?.elapsedMs !== undefined ? `(${f.elapsedMs})` : ""}`;
    const reason = f?.reason?.slice(0, 240);
    if (cTrail.at(-1)?.step.split(":")[1].split("(")[0] !== step.split(":")[1].split("(")[0] || cTrail.at(-1)?.reason?.slice(0, 40) !== reason?.slice(0, 40)) cTrail.push({ step, reason });
    if (r.text.includes("lockProbeEdit") && f?.state !== "refreshing") found = r;
    else if (r.text.includes("lockProbeEdit") && /^checking the working tree/.test(f?.reason ?? "")) {
      // MCP-ISSUE-127: the only caveat is the tree check past the budget, not a run. Nothing may be in flight.
      const st = (await call(A.client, "index_status", {})).body;
      if (st && Array.isArray(st.jobs) && st.jobs.length === 0 && Array.isArray(st.refreshRuns) && st.refreshRuns.length === 0) found = r;
      else await sleep(250);
    } else await sleep(250);
  }
  console.log(`  info  (c) ${Date.now() - cStart} ms; state changes: ${cTrail.map((s) => s.step).join(" ")}`);
  if (!found || process.env.LOCK_DIAG) {
    for (const s of cTrail) console.log(`  info  (c) ${s.step}: ${s.reason ?? ""}`);
    const st = await call(A.client, "index_status", {});
    console.log(`  info  (c) index_status: ${st.text.slice(0, 600)}`);
  }
  assert(found !== null, "(c) the dirty edit on the read repo is indexed once the queue drains");
} finally {
  stallProbe?.stop();
  await Promise.race([Promise.all([A.client.close().catch(() => {}), B.client.close().catch(() => {})]), sleep(5000)]);
}

console.log(`\nResults: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
