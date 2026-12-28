/**
 * One heavy check at a time on this machine (row V-C, 2026-10-27).
 *
 * Why this exists. Several Claude sessions share one machine, and each runs its own gate. On
 * 2026-10-27 two gates ran side by side and the latency assertions flaked under the load —
 * `test:freshness-worker` measured 277 ms against a 250 ms bound ("a trivial tool answers in
 * < 250 ms") — and each flake cost a re-run of a ~10 minute suite. The checks are not wrong; they
 * were never meant to share the CPU with another copy of themselves.
 *
 * The lock is a name the OS owns (row 9, 2026-10-28). On Windows the holder listens on the named pipe
 * `\\.\pipe\mcp-heavy-check-<user>-<hash of the lock path>`; on Linux on the abstract unix socket of
 * the same name. A second listener gets EADDRINUSE, and the OS frees the name the moment the holder's
 * process ends — any way, `taskkill /F` included. So nothing is ever judged stale and nothing is broken:
 * the file scheme this replaced could end with two holders, because "judge stale, then break" on a plain
 * file always leaves a window between the judgement and the break. The listening handle is unref'd (it
 * does not keep the holder alive), keeps the name while the holder sits in `spawnSync` (no event loop
 * needed), and is not inherited by children (a grandchild that outlives the holder does not keep it).
 * The user is in the name because an abstract socket is shared by every user on the machine.
 *
 * The file, `~/.claude/locks/heavy-check.lock`, holding `{pid, startedAt, token, cmd, cwd}`, is then only
 * information: who to name in "waiting for …", and the token for nesting. A killed holder leaves it
 * behind; the next holder overwrites it.
 *
 * Elsewhere (macOS: a unix socket there is a file, as stale as any other) the file is still the lock: a
 * holder is broken when its pid is gone, when the process now owning that pid started after the holder
 * wrote `startedAt`, or when it has held the lock longer than any real run takes. CI never takes the
 * lock, so this path runs on developer Macs only.
 *
 * Nesting. `verify:all` → `test:servers` → codebase-index `run-tests.mjs` each take the lock. The
 * holder exports its token as `MCP_HEAVY_LOCK_TOKEN`; a child whose inherited token matches the file
 * — while the name is still held — is already inside the lock and does not wait for itself.
 *
 * A caller that cannot get the lock waits (prints the holder once, then polls) up to
 * `MCP_HEAVY_LOCK_TIMEOUT_MS` and fails with exit 75. CI never takes it: `CI=true` (set by GitHub
 * Actions) or `--no-lock` skips the lock entirely.
 *
 * Visible and orphan-safe (row H-1, 2026-11-04). Twice on 4 Nov a stopped run kept or later took the
 * lock: TaskStop killed the shell, its node child lived on, waited, and took the lock ahead of an agreed
 * cross-repo order. So a holder or waiter records its `lineage` — its ancestors, `{pid, name, start}`,
 * up to and including the Claude session process (`claude`/`claude.exe`) or `LINEAGE_DEPTH` levels —
 * and a waiter registers itself as `<lock>.waiters/<pid>-<token>.json` while it waits, removing it when
 * it stops waiting (an entry of a dead pid is ignored and removed by `status`). A waiter whose lineage
 * has a pid that dies while it waits gives up (`HeavyLockOrphanError`, exit 76) instead of taking the
 * lock later for a session that is gone; an ancestor already gone when the wait began (a spawn-and-exit
 * wrapper) does not count. `heavyLockStatus` (CLI: `heavy-lock.mjs status`) shows the holder and every
 * waiter, with `orphan: true` when a recorded ancestor is gone. Nothing is ever killed. The holder's
 * file keeps its fields; `ppid` and `lineage` are added (other repos' wrappers read it).
 * `MCP_HEAVY_LOCK_LINEAGE=off` skips the lineage read (one process-table read: ~2–3 s of PowerShell
 * on Windows, read before the lock is taken so the holder file is written at once; a nested caller inside
 * a live hold skips it).
 *
 * Orphaned holder (row H-3, 2026-11-04). A holder is `orphan` only when its WHOLE recorded lineage is
 * gone — every ancestor up to the Claude session process (or the top one recorded); with no lineage,
 * when its parent is gone. Some ancestor gone while the session lives is `ancestorGone` ("launcher gone
 * (session alive)") — the shape of both 4 Nov incidents: TaskStop killed the shell, claude.exe lived on.
 * Either way the holder is flagged: the first time `status` or a waiter sees it flagged is kept in
 * `<lock>.orphan.json` (`{token, pid, since}`), cleared when the holder changes or frees. After
 * `MCP_HEAVY_LOCK_ORPHAN_MINUTES` (default 10, fractions allowed) status and every waiter print
 * `taskkill /PID <pid> /T /F`, which a leader runs only on the owner's yes. The tool itself kills
 * nothing and never frees a lock whose holder lives.
 *
 * First come, first served (row H-2, 2026-11-05). Before H-2 the lock went to whichever waiter polled
 * first, so a fast poller arriving last could jump a cross-repo order agreed between leaders. Now a
 * caller takes a ticket the moment it arrives: `<lock>.waiters/t<seq>.json`, `seq` one above the
 * highest ticket present, created by hard-linking a complete temp file (`link` fails on EEXIST, so two
 * arrivals never share a number; the loser takes the next one). Only the caller whose ticket is the
 * oldest LIVE one may try the name (or the file). A ticket ahead is skipped and removed when its pid is
 * gone, when an ancestor that was alive when it arrived is gone (the H-3 rule that also makes that
 * waiter exit 76), or when it has not been touched for `TICKET_STALE_MS` (each waiter touches its ticket
 * every poll, so a reused pid cannot keep a dead ticket alive). A waiter that times out or gives up
 * removes its ticket; one whose ticket was removed under it takes a new one at the back. The ticket is
 * removed once its caller holds the lock. Holder file, exit codes 75/76 and the lock path are unchanged;
 * `status` lists waiters in ticket order with their position. A caller that cannot write a ticket waits
 * without one (fail-open: registration never stops a run). Callers older than H-2 take no ticket and
 * still race; they go when every caller runs this version.
 *
 * A RAM budget, not one at a time (row H-6b, 2026-11-05; "H-6b FROZEN" with wec.be, owner-approved).
 * Several runs may hold the lock at once while they fit (`heavyLockBudget.mjs`: Σ declared MB of the
 * holders + own ≤ free RAM + holders' measured working set − 4096 MB; exclusive runs; ≤ 7 runs at once;
 * ≤ 2 harness suites; one wec.be build/test). Each holder has a slot: `<lock>.holders/<token>.json` plus
 * its own OS-owned name `<lock name>-h-<token>`, listened on for the whole run. A slot is alive while that name is held
 * (the OS frees it the moment the holder dies, `taskkill /F` included; a probe that cannot tell counts as
 * alive), so a crashed holder's slot is reclaimed at the next admission, never by judgement; the file
 * scheme (macOS) judges it by pid + start time + age, as it judges the holder file. Admission is atomic:
 * a caller decides only while it holds the admission name `<lock name>-admit` (file scheme:
 * `<lock>.admit`, created by hard link), and it writes its slot before letting go, so two callers never
 * both count the same free RAM. Only the FIFO head may try, or a later waiter while the head has waited
 * less than 10 min (bounded bypass). Mixed versions: the lock's single name (the one every older caller
 * takes) is taken by every exclusive holder — an older caller then waits, and if an older caller has it
 * first the exclusive admission fails at that atomic listen and waits — and, when free, by a shared holder
 * as a guard. A held name whose holder file does not name a live shared slot counts as an exclusive
 * holder (an older caller knows no budget). Each shared holder also runs a small keeper process that
 * re-takes the name within one poll when the holder guarding it leaves (`startNameKeeper`), so an older
 * caller gets in beside shared holders only in that ≤ 1-poll window; it never runs beside an exclusive one.
 * Callers of a version before 25 Dec 2026 ignore the run cap and keep the 8 GiB reserve until they are gone.
 */

import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { admit, BYPASS_MS, budgetOf, buildRequest, defaultClass, readCurrentMb, readFreeMb, readHistoryRows, readSilentMinutes, RESERVE_MB } from "./heavyLockBudget.mjs";

/** EX_TEMPFAIL: the check did not run, try again later — not a test failure. */
export const LOCK_TIMEOUT_EXIT = 75;
/** A waiter stopped because an ancestor alive when it began waiting died: its session is gone. */
export const LOCK_ORPHANED_EXIT = 76;
export const DEFAULT_TIMEOUT_MS = 30 * 60_000;
/** File scheme: longer than any real run (`verify:all` is ~10 min); a holder older than this is a reused pid. */
export const STALE_AFTER_MS = 3 * 60 * 60_000;
const POLL_MS = 2_000;
/** File scheme: slack for the readers' precision (`ps` and Linux `btime` are whole seconds) when comparing a start time with `startedAt`. */
export const PID_START_TOLERANCE_MS = 3_000;
/** File scheme: how often a waiter re-reads a live holder's start time; a pid reused between reads waits at most this long. */
export const PID_RECHECK_MS = 5 * 60_000;

/** A waiter's ticket not touched for this long (or ten of its polls, if longer) is dead: hung, or its pid reused. */
export const TICKET_STALE_MS = 60_000;

/** Ancestors recorded at most, when no Claude session process is met first. */
export const LINEAGE_DEPTH = 8;
const LINEAGE_READ_TIMEOUT_MS = 15_000;

export class HeavyLockTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.code = "HEAVY_LOCK_TIMEOUT";
  }
}

/** A waiter whose launching process is gone stops waiting rather than take the lock for nobody. */
export class HeavyLockOrphanError extends Error {
  constructor(message) {
    super(message);
    this.code = "HEAVY_LOCK_ORPHANED";
  }
}

export function heavyLockPath(env = process.env) {
  return env.MCP_HEAVY_LOCK_PATH || path.join(os.homedir(), ".claude", "locks", "heavy-check.lock");
}

/** Where waiters register: one file per waiting call, beside the lock. */
export function heavyLockWaitersDir(file = heavyLockPath()) {
  return `${file}.waiters`;
}

/** Where holders keep their slots (H-6b): `<token>.json` per run holding the lock. */
export function heavyLockHoldersDir(file = heavyLockPath()) {
  return `${file}.holders`;
}

/** File scheme: the admission mutex file. */
function admitFile(file) {
  return `${file}.admit`;
}

/** Where the first sighting of an orphaned holder is kept: `{token, pid, since}`. */
export function heavyLockOrphanFile(file = heavyLockPath()) {
  return `${file}.orphan.json`;
}

export const DEFAULT_ORPHAN_MINUTES = 10;

/** Minutes a holder stays orphaned before the kill command is printed (`MCP_HEAVY_LOCK_ORPHAN_MINUTES`). */
export function orphanMinutes(env = process.env) {
  const raw = env.MCP_HEAVY_LOCK_ORPHAN_MINUTES;
  const value = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_ORPHAN_MINUTES;
}

/** The command that would end an orphaned holder and its children. Printed, never run. */
export function killCommand(pid, platform = process.platform) {
  return platform === "win32" ? `taskkill /PID ${String(pid)} /T /F` : `kill -KILL ${String(pid)}`;
}

export const KILL_RULE = "a leader runs it only on the owner's yes; this tool kills nothing";

/**
 * Record or clear the sighting of a flagged holder (orphan, or launcher gone) whose file token is
 * `token`. `orphan` here means flagged — true: keep
 * the first sighting of this holder (write one if none or another holder's); false, or no holder: clear
 * it; null (unknown): leave it. Returns `{ since, due }` (`since` an ISO string or null).
 */
export function noteOrphan(file, { token, pid, orphan }, { now = Date.now(), env = process.env } = {}) {
  const at = heavyLockOrphanFile(file);
  const seen = parseHolder(readRaw(at) ?? "");
  const mine = seen !== null && token !== undefined && token !== null && seen.token === token;
  if (token === undefined || token === null || orphan === false || (!mine && orphan !== true)) {
    if (seen !== null || fs.existsSync(at)) fs.rmSync(at, { force: true });
    return { since: null, due: false };
  }
  let since = mine ? seen.since : null;
  if (since === null && orphan === true) {
    since = new Date(now).toISOString();
    try {
      const tmp = `${at}.${String(process.pid)}.${randomUUID()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ token, pid, since }));
      fs.renameSync(tmp, at);
    } catch {
      // information only
    }
  }
  if (orphan !== true) return { since, due: false };
  const started = Date.parse(since);
  return { since, due: Number.isFinite(started) && now - started >= orphanMinutes(env) * 60_000 };
}

/**
 * Waiter side, no process table: `{ flagged, whole }` — is any recorded ancestor gone, and is the whole
 * lineage gone (pids only, so a reused pid passes for alive — the conservative side)? Without a
 * lineage, its parent decides both; `null` when unknown.
 */
function holderOrphanByPids(holder) {
  const lineage = Array.isArray(holder.lineage) ? holder.lineage : [];
  if (lineage.length > 0) {
    const gone = lineage.filter((a) => !isPidAlive(a.pid)).length;
    return { flagged: gone > 0, whole: gone === lineage.length };
  }
  const parentGone = Number.isInteger(holder.ppid) ? !isPidAlive(holder.ppid) : null;
  return { flagged: parentGone, whole: parentGone === true };
}

/** How a flagged holder is labelled: its whole chain gone, or only its launcher. */
function flagLabel(whole) {
  return whole ? "ORPHAN (whole session chain gone)" : "launcher gone (session alive)";
}

// ---- process table and lineage ----

const WIN_TABLE_SCRIPT =
  "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate | " +
  "Select-Object @{n='pid';e={$_.ProcessId}},@{n='ppid';e={$_.ParentProcessId}},@{n='name';e={$_.Name}}," +
  "@{n='start';e={if($_.CreationDate){([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}}} | ConvertTo-Json -Compress";

/**
 * Every process on the machine as `[{pid, ppid, name, start}]` (start in epoch ms, `null` when
 * unknown), or `null` when it cannot be read. Windows: one PowerShell CIM query; Linux: /proc;
 * elsewhere: `ps`.
 */
export async function readProcessTable() {
  try {
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WIN_TABLE_SCRIPT], {
        timeout: LINEAGE_READ_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024
      });
      const rows = JSON.parse(stdout);
      return (Array.isArray(rows) ? rows : [rows]).map((r) => ({ pid: r.pid, ppid: r.ppid, name: String(r.name ?? ""), start: Number.isFinite(r.start) ? r.start : null }));
    }
    if (process.platform === "linux") {
      const rows = [];
      for (const entry of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const stat = fs.readFileSync(`/proc/${entry}/stat`, "utf8");
          const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
          rows.push({ pid: Number(entry), ppid: Number(fields[1]), name: stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")), start: readProcStart(Number(entry)) });
        } catch {
          // the process ended while we read
        }
      }
      return rows;
    }
    const { stdout } = await execFileAsync("ps", ["-A", "-o", "pid=,ppid=,lstart=,comm="], { timeout: LINEAGE_READ_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
    return stdout
      .split("\n")
      .map((line) => /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ [\d:]+ \d{4})\s+(.*)$/.exec(line))
      .filter(Boolean)
      .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), name: path.basename(m[4].trim()), start: Date.parse(m[3]) || null }));
  } catch {
    return null;
  }
}

const isSessionProcess = (name) => /^claude(\.exe)?$/i.test(name);

/**
 * The ancestors of `pid` in `table`, nearest first: `[{pid, name, start}]`, up to and including the
 * Claude session process, or `LINEAGE_DEPTH` entries. It stops at a parent that is missing or that
 * started after its child (that pid was reused: the real parent is already gone).
 */
export function lineageOf(pid, table) {
  const byPid = new Map(table.map((row) => [row.pid, row]));
  const chain = [];
  let child = byPid.get(pid);
  while (child !== undefined && chain.length < LINEAGE_DEPTH) {
    const parent = byPid.get(child.ppid);
    if (parent === undefined || parent.pid === child.pid) break;
    if (Number.isFinite(parent.start) && Number.isFinite(child.start) && parent.start > child.start + PID_START_TOLERANCE_MS) break;
    chain.push({ pid: parent.pid, name: parent.name, start: parent.start });
    if (isSessionProcess(parent.name)) break;
    child = parent;
  }
  return chain;
}

/** This process's lineage, `[]` when switched off (`MCP_HEAVY_LOCK_LINEAGE=off`) or unreadable. */
export async function readOwnLineage(env = process.env) {
  if (env.MCP_HEAVY_LOCK_LINEAGE === "off") return [];
  const table = await readProcessTable();
  return table === null ? [] : lineageOf(process.pid, table);
}

/** `readLineage()` as an array, or `[]` when it fails or takes longer than `ms`. */
function boundedLineage(readLineage, ms) {
  let timer;
  const read = Promise.resolve()
    .then(readLineage)
    .then((l) => (Array.isArray(l) ? l : []), () => []);
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve([]), Math.max(0, ms));
    timer.unref();
  });
  return Promise.race([read, late]).finally(() => clearTimeout(timer));
}

/**
 * Is the recorded process still the one running? With a table: present and started when recorded
 * (± tolerance). Without one: its pid is alive (a reused pid then passes for alive).
 */
function recordedAlive(entry, byPid) {
  if (byPid === null) return isPidAlive(entry.pid);
  const row = byPid.get(entry.pid);
  if (row === undefined) return false;
  if (Number.isFinite(entry.start) && Number.isFinite(row.start)) return Math.abs(row.start - entry.start) <= PID_START_TOLERANCE_MS;
  return true;
}

function userName(env) {
  let name;
  try {
    name = os.userInfo().username;
  } catch {
    name = env.USERNAME || env.USER || "";
  }
  return name.replace(/[^A-Za-z0-9_.-]/g, "_") || "user";
}

/**
 * The OS-owned name that is the lock on this platform, or `null` where the file is the lock. Derived
 * from the lock path, so a test's `MCP_HEAVY_LOCK_PATH` gets its own name.
 */
export function heavyLockPipeName(file = heavyLockPath(), { platform = process.platform, env = process.env } = {}) {
  const base = `mcp-heavy-check-${userName(env)}-${createHash("sha256").update(path.resolve(file)).digest("hex").slice(0, 16)}`;
  if (platform === "win32") return `\\\\.\\pipe\\${base}`;
  if (platform === "linux") return `\0${base}`;
  return null;
}

/** Listen on `name`: the server when this process now holds it, `null` when another holder does. */
function tryListen(name) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", (error) => (error.code === "EADDRINUSE" ? resolve(null) : reject(error)));
    server.listen(name, () => {
      server.unref();
      resolve(server);
    });
  });
}

/** Windows refuses to open a file being deleted (EPERM) while another process still has it open. */
const GOING = new Set(["ENOENT", "EPERM", "EBUSY"]);

function readRaw(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (GOING.has(error.code)) return null;
    throw error;
  }
}

/** Write the holder's file, waiting out a previous holder's file still being deleted under a reader. */
function writeHolderFile(file, content) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.writeFileSync(file, content);
      return;
    } catch (error) {
      if (!GOING.has(error.code) || attempt >= 100) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

function parseHolder(raw) {
  try {
    const holder = JSON.parse(raw);
    return holder !== null && typeof holder === "object" ? holder : null;
  } catch {
    return null;
  }
}

/** `kill(pid, 0)` sends nothing: it throws ESRCH for a dead pid and EPERM for a live one we may not signal. */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

const execFileAsync = promisify(execFile);

/** Linux: field 22 of `/proc/<pid>/stat` is the start in clock ticks after boot (USER_HZ, 100 on every mainstream kernel). */
function readProcStart(pid) {
  const stat = fs.readFileSync(`/proc/${String(pid)}/stat`, "utf8");
  const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
  const btime = Number(/^btime (\d+)$/m.exec(fs.readFileSync("/proc/stat", "utf8"))?.[1]);
  return btime * 1000 + ticks * 10;
}

/**
 * File scheme: when the process that now has `pid` started, in epoch ms, or `null` when it cannot be
 * read (no such pid, access denied, or Windows — which uses the pipe, and whose only reader was a
 * ~2.5 s PowerShell start-up).
 */
export async function readPidStart(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || process.platform === "win32") return null;
  try {
    if (process.platform === "linux") return readProcStart(pid);
    const { stdout } = await execFileAsync("ps", ["-o", "lstart=", "-p", String(pid)], { timeout: 5_000 });
    return Date.parse(stdout.trim());
  } catch {
    return null;
  }
}

/**
 * File scheme: why the holder may be broken, or `null` while it is a live, plausible run. `pidStarts`
 * caches the holder's OS-read start time per token as `{ at, start }`, so a waiter reads it once per
 * holder and then every `PID_RECHECK_MS`, not every poll.
 */
export async function staleReason(holder, { now = Date.now(), readStart = readPidStart, pidStarts = new Map() } = {}) {
  if (holder === null) return "the lock file is unreadable";
  if (!isPidAlive(holder.pid)) return `pid ${String(holder.pid)} is gone`;
  const started = Date.parse(holder.startedAt);
  if (!Number.isFinite(started)) return "the lock file has no start time";
  let seen = pidStarts.get(holder.token);
  if (seen === undefined || now - seen.at >= PID_RECHECK_MS) {
    seen = { at: now, start: await readStart(holder.pid) };
    pidStarts.set(holder.token, seen);
  }
  if (Number.isFinite(seen.start) && seen.start > started + PID_START_TOLERANCE_MS) {
    return `pid ${String(holder.pid)} was reused (that process started ${new Date(seen.start).toISOString()}, after the lock was taken)`;
  }
  if (now - started > STALE_AFTER_MS) return `held for more than ${String(STALE_AFTER_MS / 3_600_000)} h (pid reused?)`;
  return null;
}

export function describeHolder(holder) {
  if (holder === null) return "an unreadable holder";
  return `pid ${String(holder.pid)} (${String(holder.cmd)}) in ${String(holder.cwd)}, since ${String(holder.startedAt)}`;
}

/**
 * File scheme: create the lock with its content already in place: write a private temp file, then
 * hard-link it to the lock path. `link` fails with EEXIST when the lock exists, so creation is atomic
 * and a reader never sees a half-written file.
 */
function tryCreate(file, content) {
  const tmp = `${file}.${String(process.pid)}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, content);
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * File scheme: remove the lock judged stale — and only that one. Two waiters can judge the same file
 * stale; a compare-then-unlink lets the slower one delete the faster one's NEW lock (two holders). A
 * rename is atomic, so exactly one waiter moves any given file aside; the mover then checks that what it
 * moved is what it judged, and if it moved a live lock instead it links it back. `link` fails rather
 * than overwrite, so a third waiter's lock is never clobbered — but then two holders remain: the window
 * the pipe scheme exists to close.
 */
export function breakStale(file, judged, log) {
  const aside = `${file}.${String(process.pid)}.${randomUUID()}.stale`;
  try {
    fs.renameSync(file, aside);
  } catch (error) {
    if (error.code === "ENOENT") return; // another waiter broke it first
    throw error;
  }
  try {
    if (readRaw(aside) === judged) return;
    try {
      fs.linkSync(aside, file);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      log(`heavy-check lock: could not restore a live lock moved aside (${describeHolder(parseHolder(readRaw(aside) ?? ""))})`);
    }
  } finally {
    fs.rmSync(aside, { force: true });
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A slot record as written, or `null`. */
function readSlot(full) {
  return parseHolder(readRaw(full) ?? "");
}

/** Every slot file in the holders dir: `[{full, record}]` (temp files are not slots). */
function listSlots(file) {
  const dir = heavyLockHoldersDir(file);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  return names.map((name) => ({ full: path.join(dir, name), record: readSlot(path.join(dir, name)) }));
}

/**
 * Is the run in this slot still holding? Its pid lives and — pipe scheme — its own name is held (a probe
 * that cannot tell counts as held); file scheme: `staleReason` finds nothing.
 */
async function slotAlive(record, { readStart = readPidStart, pidStarts = new Map() } = {}) {
  if (record === null || !isPidAlive(record.pid)) return false;
  if (typeof record.slotPipe === "string" && record.slotPipe !== "") return (await isNameHeld(record.slotPipe)) !== false;
  return (await staleReason(record, { readStart, pidStarts })) === null;
}

/** The live holders, oldest first, each with `wsMb` (measured, or null); a dead slot's file is removed (`cleaned`). */
async function liveHolders(file, { readStart, pidStarts, readWorkingSetMb } = {}) {
  const measure = readWorkingSetMb ?? ((slot) => readCurrentMb(slot.sampleFile));
  const live = [];
  let cleaned = 0;
  for (const { full, record } of listSlots(file)) {
    if (await slotAlive(record, { readStart, pidStarts })) {
      let wsMb = null;
      try {
        wsMb = measure(record);
      } catch {
        // unmeasured: counts 0
      }
      live.push({ ...record, wsMb: Number.isFinite(wsMb) ? wsMb : null });
      continue;
    }
    // A slot is complete before it is visible (temp + rename), so an unreadable one is torn or being
    // removed; it is left a moment before it counts as dead.
    if (record === null && Date.now() - touchedAt(full) < 5_000) continue;
    try {
      fs.rmSync(full, { force: true });
      cleaned++;
    } catch {
      // next time
    }
  }
  live.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
  return { live, cleaned };
}

/** Write `content` to `full` whole: a reader sees nothing or all of it. */
function writeWhole(full, content) {
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const tmp = `${full}.${String(process.pid)}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, content);
  try {
    fs.renameSync(tmp, full);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** File scheme: an admission mutex older than this, or of a dead pid, is broken. */
const ADMIT_STALE_MS = 30_000;

/**
 * Take the admission mutex: a release function, or `null` while another caller is deciding. Pipe
 * scheme: listen on `<lock name>-admit` (the OS frees it if the decider dies); file scheme:
 * `<lock>.admit` created by hard link, broken when its pid is gone or it is older than `ADMIT_STALE_MS`.
 */
async function takeAdmission(file, pipe, log) {
  if (pipe !== null) {
    const server = await tryListen(`${pipe}-admit`);
    return server === null ? null : () => server.close();
  }
  const at = admitFile(file);
  const content = JSON.stringify({ pid: process.pid, at: Date.now(), token: randomUUID() });
  if (tryCreate(at, content)) {
    return () => {
      if (readRaw(at) === content) fs.rmSync(at, { force: true });
    };
  }
  const raw = readRaw(at);
  const held = parseHolder(raw ?? "");
  if (raw !== null && (held === null || !isPidAlive(held.pid) || Date.now() - Number(held.at) > ADMIT_STALE_MS)) breakStale(at, raw, log);
  return null;
}

/**
 * Take the machine-wide heavy-check lock, waiting until this run fits the RAM budget (H-6b).
 *
 * Resolves `{ acquired: true, release, request, admission }` or `{ acquired: false, reason }` when the
 * lock is skipped (CI, `--no-lock`, already held by a parent). Rejects with `HeavyLockTimeoutError` after
 * `timeoutMs`. `env` receives `MCP_HEAVY_LOCK_TOKEN` so children spawned with it inherit the hold.
 * `klass`, `cost`, `ramMb`, `containerMb` describe the run (heavyLockBudget.mjs); `sampleFile` is where its sampler
 * writes, read by later admissions as its working set. Tests only: `readStart` replaces `readPidStart`,
 * `scheme: "file"` forces the file scheme, `request` replaces the built request, `readFree` the free-RAM
 * reading, `readWorkingSetMb` a holder's measured MB, `clock` the time the bypass rule reads.
 */
export async function acquireHeavyLock({
  cmd,
  cwd = process.cwd(),
  env = process.env,
  noLock = false,
  timeoutMs,
  pollMs = POLL_MS,
  readStart = readPidStart,
  readLineage = () => readOwnLineage(env),
  scheme,
  klass,
  cost = null,
  ramMb = null,
  containerMb = null,
  sampleFile = null,
  request: givenRequest,
  readFree = () => readFreeMb(env),
  readWorkingSetMb,
  clock = Date.now,
  bypassMs = BYPASS_MS,
  nameKeeper = true,
  log = (line) => console.error(line)
} = {}) {
  if (noLock) return { acquired: false, reason: "--no-lock" };
  if (env.CI === "true") return { acquired: false, reason: "CI=true" };
  const file = heavyLockPath(env);
  const pipe = scheme === "file" ? null : heavyLockPipeName(file, { env });
  const inherited = env.MCP_HEAVY_LOCK_TOKEN;
  const insideParent = (holder) =>
    inherited && holder?.token === inherited ? { acquired: false, reason: `held by parent pid ${String(holder.pid)}` } : null;
  // The file scheme trusts the files. The pipe scheme asks the OS first (below), so a token left in a
  // killed holder's file never skips the lock.
  if (pipe === null && inherited) {
    const skip = insideParent(parseHolder(readRaw(file) ?? ""));
    if (skip !== null) return skip;
    const slot = readSlot(path.join(heavyLockHoldersDir(file), `${inherited}.json`));
    if (slot !== null && isPidAlive(slot.pid)) {
      const inSlot = insideParent(slot);
      if (inSlot !== null) return inSlot;
    }
  }

  const limit = timeoutMs ?? (Number(env.MCP_HEAVY_LOCK_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = randomUUID();
  const deadline = Date.now() + limit;
  // A nested caller inside a live hold skips before it pays for the lineage read: the OS says the name
  // is held (probed by connecting, never by listening) and the file names the inherited token — or the
  // inherited token's slot is live (a shared holder that is not the name's guard).
  if (pipe !== null && inherited) {
    const written = parseHolder(readRaw(file) ?? "");
    if (written?.token === inherited && isPidAlive(written.pid) && (await isNameHeld(pipe)) === true) return insideParent(written);
    const slot = readSlot(path.join(heavyLockHoldersDir(file), `${inherited}.json`));
    if (slot?.token === inherited && (await slotAlive(slot))) return insideParent(slot);
  }
  // The ticket is taken on arrival (H-2), before the lineage read: its number is this caller's place.
  const waiter = registerWaiter(file, { token, cmd, cwd, pollMs });
  let announced = null;
  const pidStarts = new Map();
  let lineage = [];
  let request = null;
  const slotPipe = pipe === null ? null : `${pipe}-h-${token}`;
  const slotFile = path.join(heavyLockHoldersDir(file), `${token}.json`);
  const record = (startedAt) => ({
    v: 2,
    pid: process.pid,
    startedAt,
    token,
    cmd,
    cwd,
    ppid: process.ppid,
    lineage,
    class: request.class,
    declaredMb: request.declaredMb,
    declaredFrom: request.declaredFrom,
    exclusive: request.exclusive,
    exclusiveWhy: request.exclusiveWhy,
    harness: request.harness,
    capKey: request.capKey,
    slotPipe,
    sampleFile
  });
  try {
    // Read before acquiring, so the holder file is written the moment the name is taken; bounded so the
    // read never runs past the caller's deadline. The request (class, declared MB) is built meanwhile.
    // The repo also decides the wec.be cap for a dotnet run without the wecbe- prefix.
    const building =
      givenRequest !== undefined
        ? Promise.resolve(givenRequest)
        : repoOf(cwd).then((repo) =>
            buildRequest({ cmd, klass: klass ?? defaultClass(cmd, repo), cost, ramMb, containerMb, repo, rows: readHistoryRows(`${file}.history.jsonl`) })
          );
    [lineage, request] = await Promise.all([boundedLineage(readLineage, Math.min(LINEAGE_READ_TIMEOUT_MS, limit)), building]);
    waiter.update({ lineage, ...request });
    return await take();
  } finally {
    waiter.unregister();
  }

  async function waitOrTimeout(holder, ahead = 0, why = null) {
    // Only an ancestor alive when the wait began counts: one already gone then was a spawn-and-exit
    // wrapper (Start-Process, cmd /c start, nohup, a scheduler stub), not a session that stopped.
    const gone = waiter.watched.find((entry) => !isPidAlive(entry.pid));
    if (gone !== undefined) {
      throw new HeavyLockOrphanError(
        `heavy-check lock: stopped waiting — ancestor pid ${String(gone.pid)} (${String(gone.name)}) of this run is gone, ` +
          `so the session that started it no longer waits for it (${file}).`
      );
    }
    waiter.heartbeat();
    // A flagged holder (launcher or whole chain gone) is noted beside the lock; once flagged
    // MCP_HEAVY_LOCK_ORPHAN_MINUTES, the waiting line names the kill command (never run here).
    const flag = holder === null ? null : holderOrphanByPids(holder);
    const orphaned = holder === null ? { since: null, due: false } : noteOrphan(file, { token: holder.token, pid: holder.pid, orphan: flag.flagged }, { env });
    const key = `${String(holder?.token)}|${String(orphaned.due)}|${String(ahead)}|${String(why)}`;
    if ((holder !== null || why !== null) && announced !== key) {
      log(
        `${holder === null ? "heavy-check lock: waiting" : `heavy-check lock held by ${describeHolder(holder)}`}; ` +
          `${why === null ? "" : `${why}; `}${String(request.declaredMb)} MB declared (${request.declaredFrom}${request.exclusive ? `, exclusive: ${String(request.exclusiveWhy)}` : ""}); waiting up to ` +
          `${limit >= 60_000 ? `${String(Math.round(limit / 60_000))} min` : `${String(Math.round(limit / 1000))} s`} (MCP_HEAVY_LOCK_TIMEOUT_MS) …` +
          (ahead > 0 ? ` ${String(ahead)} waiter${ahead === 1 ? "" : "s"} ahead (first come, first served)` : "") +
          (orphaned.due
            ? `\n  the holder is flagged ${flagLabel(flag.whole)} since ${String(orphaned.since)}: ${killCommand(holder.pid)}\n  ${KILL_RULE}`
            : "")
      );
      announced = key;
    }
    // After the announcement, so even a wait shorter than one poll says what it waited for.
    if (Date.now() >= deadline) {
      // No holder in the way (a lone run that does not fit the free RAM): say what it needs, not who holds.
      throw new HeavyLockTimeoutError(
        (holder === null
          ? `heavy-check lock: no room after ${String(Math.round(limit / 1000))} s`
          : `heavy-check lock still held after ${String(Math.round(limit / 1000))} s by ${describeHolder(holder)}`) +
          `${why === null ? "" : ` — ${why}`} (${file}). Wait for it, or set MCP_HEAVY_LOCK_TIMEOUT_MS; --no-lock skips the lock.`
      );
    }
    await sleep(Math.max(1, Math.min(pollMs, deadline - Date.now())));
  }

  /**
   * One admission attempt under the mutex: `{ admitted: true, ... }` or `{ admitted: false, why, holder }`
   * where `holder` is the run in the way (the name's holder when it occupies the lock, else the oldest slot).
   */
  async function tryAdmit(head) {
    const unlock = await takeAdmission(file, pipe, log);
    if (unlock === null) return { admitted: false, why: "another caller is being admitted", holder: null };
    let slotServer = null;
    let nameServer = null;
    let admitted = false;
    try {
      const { live } = await liveHolders(file, { readStart, pidStarts, readWorkingSetMb });
      const raw = readRaw(file);
      let written = parseHolder(raw ?? "");
      const isGuard = (w) => w !== null && w.v === 2 && !w.exclusive && live.some((h) => h.token === w.token);
      let nameFree;
      let occupied;
      if (pipe !== null) {
        // Asked by listening, never by connecting: a holder sitting in spawnSync accepts no connection, so
        // once its few pipe instances are used a connect answers ENOENT though it lives. Listening gets
        // EADDRINUSE while any instance exists. A name found free is kept until the decision: given up on a
        // refusal, kept as the exclusive holder's name or a shared holder's guard on admission.
        nameServer = await tryListen(pipe);
        nameFree = nameServer !== null;
        occupied = !nameFree && !isGuard(written);
      } else if (raw === null) {
        nameFree = true;
        occupied = false;
      } else if (isGuard(written)) {
        nameFree = false;
        occupied = false;
      } else {
        const stale = await staleReason(written, { readStart, pidStarts });
        if (stale !== null && readRaw(file) === raw) {
          log(`heavy-check lock: breaking ${describeHolder(written)} — ${stale}`);
          breakStale(file, raw, log);
          written = null;
        }
        nameFree = readRaw(file) === null;
        occupied = !nameFree;
      }
      const freeMb = readFree();
      const alive = written !== null && isPidAlive(written.pid) ? written : null;
      // The run in the way, as the lock file says when it is the name's guard (its lineage, for the orphan flag).
      const first = live[0] === undefined ? null : alive?.token === live[0].token ? { ...live[0], ...alive } : live[0];
      const blocker = occupied && alive !== null ? alive : (first ?? alive);
      // Bypass only past a head that does not fit now: a head that fits is next, however slowly it polls.
      // A head that declared nothing (an older version, or still reading its lineage) counts as exclusive.
      if (head !== null) {
        const theirs = Number.isFinite(head.declaredMb)
          ? { declaredMb: head.declaredMb, exclusive: head.exclusive === true, exclusiveWhy: head.exclusiveWhy ?? null, harness: head.harness === true, capKey: head.capKey ?? null }
          : { declaredMb: 0, exclusive: true, exclusiveWhy: "declares nothing", harness: false, capKey: null };
        if (admit(theirs, live, { freeMb, legacyOccupied: occupied, head: true }).ok) return { admitted: false, why: "the first waiter fits: its turn", holder: blocker };
      }
      const decision = admit(request, live, { freeMb, legacyOccupied: occupied, head: head === null });
      if (!decision.ok) return { admitted: false, why: decision.reason, holder: blocker, decision };
      const holderContent = JSON.stringify(record(new Date().toISOString()));
      if (pipe !== null) {
        slotServer = await tryListen(slotPipe);
        if (slotServer === null) return { admitted: false, why: "this run's own slot name is taken", holder: blocker, decision };
        // Exclusive: needs the name (taken above, atomically: an older caller that has it wins, this one
        // waits). Shared: keeps it as a guard when it was free.
        if (request.exclusive && nameServer === null) return { admitted: false, why: "the lock's name is held", holder: blocker, decision };
        writeWhole(slotFile, holderContent);
        if (nameServer !== null) writeHolderFile(file, holderContent);
      } else {
        let named = false;
        if (request.exclusive || nameFree) named = tryCreate(file, holderContent);
        if (request.exclusive && !named) return { admitted: false, why: "a caller of an older version took the lock file", holder: blocker, decision };
        writeWhole(slotFile, holderContent);
      }
      admitted = true;
      return { admitted: true, slotServer, nameServer, decision };
    } finally {
      if (!admitted) {
        slotServer?.close();
        nameServer?.close();
      }
      unlock();
    }
  }

  async function take() {
    let got;
    let lastWhy = null;
    for (;;) {
      // The FIFO head may always try; a later waiter only while the head has waited less than
      // `bypassMs` (bounded bypass: a run that does not fit is never starved for longer).
      const ahead = waiter.ahead();
      const head = ahead === 0 ? null : waiter.head;
      const headWaited = head === null ? 0 : clock() - Date.parse(String(head.since));
      let why = null;
      let holder = null;
      if (ahead === 0 || headWaited < bypassMs) {
        got = await tryAdmit(head);
        if (got.admitted) break;
        why = got.why;
        holder = got.holder;
      } else {
        why = `the first waiter has waited ${String(Math.round(headWaited / 60_000))} min: no bypass`;
      }
      if (holder === null) {
        const written = parseHolder(readRaw(file) ?? "");
        holder = written !== null && isPidAlive(written.pid) ? written : null;
      }
      const skip = insideParent(holder);
      if (skip !== null) return skip;
      // Why this run waits, in its ticket: status shows it (a head that cannot fit even alone says so).
      if (why !== lastWhy && why !== "another caller is being admitted") {
        waiter.update({ waiting: why });
        lastWhy = why;
      }
      await waitOrTimeout(holder, ahead, why);
    }

    // A new holder of the name: a previous holder's orphan sighting no longer applies.
    if (got.nameServer !== null || (pipe === null && parseHolder(readRaw(file) ?? "")?.token === token)) fs.rmSync(heavyLockOrphanFile(file), { force: true });
    env.MCP_HEAVY_LOCK_TOKEN = token;
    // A shared holder keeps the lock's name taken while it runs, even after the holder that took it
    // leaves: a keeper process re-takes it within one poll (an older caller never slips in beside shared
    // holders for longer). This process cannot: it sits in spawnSync for the whole run.
    const keeper = pipe !== null && !request.exclusive && nameKeeper ? startNameKeeper({ file, pipe, slotFile, slotPipe, pollMs }) : null;
    let released = false;
    const onSignal = () => {
      release();
      process.exit(130);
    };
    function release() {
      if (released) return;
      released = true;
      process.off("exit", release);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      // The keeper first (TerminateProcess / SIGKILL: it writes nothing after), then the files, while the
      // names are still held: no next holder can have written them yet.
      // Only a keeper not known to have exited: a pid that exited may already be another process's.
      try {
        if (keeper?.pid !== undefined && keeper.exitCode === null && keeper.signalCode === null) process.kill(keeper.pid, "SIGKILL");
      } catch {
        // already gone
      }
      fs.rmSync(slotFile, { force: true });
      if (parseHolder(readRaw(file) ?? "")?.token === token) fs.rmSync(file, { force: true });
      if (parseHolder(readRaw(heavyLockOrphanFile(file)) ?? "")?.token === token) fs.rmSync(heavyLockOrphanFile(file), { force: true });
      got.nameServer?.close();
      got.slotServer?.close();
      if (env.MCP_HEAVY_LOCK_TOKEN === token) delete env.MCP_HEAVY_LOCK_TOKEN;
    }
    process.on("exit", release);
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    return { acquired: true, path: file, pipe, token, release, request, admission: { sumMb: got.decision.sumMb, budgetMb: got.decision.budgetMb } };
  }
}

const SELF = fileURLToPath(import.meta.url);
const KEEP_FLAG = "--keep-lock-name";

/**
 * Start the name keeper of a shared holder (review M1): a small detached node process that, every poll,
 * re-takes the lock's single name when it is free and writes the holder's slot as the lock file, so an
 * older caller (which knows only that name) cannot take it while any shared holder runs. It holds the
 * name for the holder (an older caller's view: one holder, this one). While it holds the name it puts the
 * lock file back whenever it is missing or names another token (a releasing holder's check-then-remove can
 * delete it just after this keeper wrote it; a held name without its file reads as an older caller to every
 * client). It stops — letting the name go — when the holder's pid is gone, its slot name is no longer held
 * (the pid was reused after a `taskkill /F`), or its slot file is removed (ENOENT only: a read refused with
 * EPERM/EBUSY is not proof of anything); the holder also kills it on release.
 * `null` when it cannot start (then the window is the one before H-6b review: until the next admission).
 */
function startNameKeeper({ file, pipe, slotFile, slotPipe, pollMs }) {
  try {
    const child = spawn(process.execPath, [SELF, KEEP_FLAG, String(process.pid), file, pipe, slotFile, String(Math.max(50, pollMs)), slotPipe], {
      stdio: "ignore",
      windowsHide: true,
      detached: false
    });
    child.on("error", () => {});
    child.unref();
    return child;
  } catch {
    return null;
  }
}

/** The keeper's read of the slot file: its text, `null` when it is gone (ENOENT), `undefined` when unreadable now. */
function readKeptSlot(slotFile) {
  try {
    return fs.readFileSync(slotFile, "utf8");
  } catch (error) {
    return error.code === "ENOENT" ? null : undefined;
  }
}

/** The keeper's loop (see startNameKeeper). `slotPipe` is last: a keeper started by an older holder has none. */
async function keepLockName([parentPid, file, pipe, slotFile, pollMs, slotPipe]) {
  const parent = Number(parentPid);
  let server = null;
  let token = null;
  let slot = null;
  const stop = () => {
    if (server !== null && token !== null && parseHolder(readRaw(file) ?? "")?.token === token) fs.rmSync(file, { force: true });
    server?.close();
    process.exit(0);
  };
  for (;;) {
    const raw = readKeptSlot(slotFile);
    if (raw === null || !isPidAlive(parent)) stop();
    if (typeof raw === "string") slot = raw;
    // The holder's own name, asked by listening: free means the holder is gone whatever its pid now names.
    if (typeof slotPipe === "string" && slotPipe !== "" && (await isNameHeld(slotPipe)) === false) stop();
    if (server === null) {
      try {
        server = await tryListen(pipe);
      } catch {
        server = null;
      }
    }
    if (server !== null && token === null) token = parseHolder(slot ?? "")?.token ?? null;
    // Holding the name: the lock file must name this holder (missing or another token → write it back).
    if (server !== null && slot !== null && token !== null && parseHolder(readRaw(file) ?? "")?.token !== token) {
      try {
        writeHolderFile(file, slot);
      } catch {
        // the name is what counts; the file is information (tried again next poll)
      }
    }
    await sleep(Number(pollMs) || POLL_MS);
  }
}

/** For a CLI entry point: take the lock, or print why not; exit 75 on timeout, 76 on an orphaned wait. */
export async function holdHeavyLockOrExit(options) {
  try {
    const lock = await acquireHeavyLock(options);
    // Said so a CI log shows why nothing waited; a nested run inside its parent's hold stays quiet.
    if (!lock.acquired && !lock.reason.startsWith("held by parent")) console.error(`heavy-check lock skipped: ${lock.reason}`);
    return lock;
  } catch (error) {
    if (error instanceof HeavyLockTimeoutError) {
      console.error(error.message);
      process.exit(LOCK_TIMEOUT_EXIT);
    }
    if (error instanceof HeavyLockOrphanError) {
      console.error(error.message);
      process.exit(LOCK_ORPHANED_EXIT);
    }
    throw error;
  }
}

// ---- waiters and status ----

const TICKET_NAME = /^t(\d{12})\.json$/;

/** The tickets in `dir`, oldest (lowest number) first: `[{seq, full}]`. Temp files and older entries are not tickets. */
function listTickets(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .map((name) => TICKET_NAME.exec(name))
    .filter(Boolean)
    .map((m) => ({ seq: Number(m[1]), full: path.join(dir, m[0]) }))
    .sort((a, b) => a.seq - b.seq);
}

/**
 * Why a waiter's ticket no longer holds its place, or `null` while it does: its pid is gone, an
 * ancestor alive when it arrived (`watched`) is gone (H-3: that waiter exits 76), or it has not been
 * touched for `TICKET_STALE_MS` (or ten of its polls).
 */
export function ticketDeadReason(record, touchedAt, now = Date.now()) {
  if (record === null) return "unreadable";
  if (!isPidAlive(record.pid)) return `pid ${String(record.pid)} is gone`;
  const gone = (Array.isArray(record.watched) ? record.watched : []).find((a) => !isPidAlive(a.pid));
  if (gone !== undefined) return `ancestor pid ${String(gone.pid)} (${String(gone.name)}) is gone`;
  if (ticketSilent(record, touchedAt, now)) return `not touched for ${String(Math.round((now - touchedAt) / 1000))} s`;
  return null;
}

/** Its waiter stopped touching it: hung, or killed and its pid reused. */
function ticketSilent(record, touchedAt, now) {
  return Number.isFinite(touchedAt) && now - touchedAt > Math.max(TICKET_STALE_MS, 10 * (Number(record.pollMs) || POLL_MS));
}

function touchedAt(full) {
  try {
    return fs.statSync(full).mtimeMs;
  } catch {
    return NaN;
  }
}

/**
 * Take a ticket in `<lock>.waiters/` on arrival (H-2): `t<seq>.json` holding `{pid, ppid, token, cmd,
 * cwd, since, lineage, watched, pollMs, ticket}`, `seq` one above the highest ticket present, created by
 * hard link so no two callers share a number. It is taken before the lineage is read (up to 15 s of
 * PowerShell), so the order is arrival, not who finished that read first; `setLineage()` then writes the
 * lineage and `watched` into it. `ahead()` counts the live tickets before this one, removing dead ones
 * (a removal that fails counts that ticket as ahead for this poll), and takes a new ticket at the back
 * when this one was removed (judged silent after a stall); `heartbeat()` touches it, re-queueing only
 * when it is gone (ENOENT) — any other error keeps it. `unregister()` removes it, as do process exit,
 * SIGINT and SIGTERM. A hard-killed waiter leaves it: the next waiter behind it and `heavyLockStatus`
 * drop it. If no ticket can be written the caller waits without one. `touch` and `remove` are test hooks.
 */
export function registerWaiter(
  file,
  { token, cmd, cwd, lineage = [], pollMs = POLL_MS, touch = (p, at) => fs.utimesSync(p, at, at), remove = (p) => fs.rmSync(p, { force: true }) }
) {
  const dir = heavyLockWaitersDir(file);
  let watched = lineage.filter((ancestor) => isPidAlive(ancestor.pid));
  const record = { pid: process.pid, ppid: process.ppid, token, cmd, cwd, since: new Date().toISOString(), lineage, watched, pollMs };
  let entry = null;
  let ticket = null;
  const take = () => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      for (let attempt = 0; attempt < 100; attempt++) {
        const seq = (listTickets(dir).at(-1)?.seq ?? 0) + 1;
        const full = path.join(dir, `t${String(seq).padStart(12, "0")}.json`);
        // Complete before it is visible: status never reads a half-written ticket (and so never deletes one).
        if (tryCreate(full, JSON.stringify({ ...record, ticket: seq }))) {
          entry = full;
          ticket = seq;
          return;
        }
      }
    } catch {
      // fail-open: a wait never fails because its ticket could not be written
    }
    entry = null;
    ticket = null;
  };
  take();
  /** Merge `fields` into the ticket (H-6b: class, declared MB); `lineage` also sets `watched`. */
  const update = (fields) => {
    Object.assign(record, fields);
    if (Array.isArray(fields.lineage)) record.watched = watched = fields.lineage.filter((ancestor) => isPidAlive(ancestor.pid));
    if (entry === null || !fs.existsSync(entry)) return;
    try {
      // Replaced whole (temp + rename): a reader sees the old ticket or the new one, never half of one.
      const tmp = `${entry}.${randomUUID()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ ...record, ticket }));
      try {
        fs.renameSync(tmp, entry);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    } catch {
      // information only: the ticket keeps its place; others just cannot see this waiter's ancestors
    }
  };
  const setLineage = (next) => update({ lineage: next });
  // The first live ticket ahead (`null` when none), as of the last ahead(): the bypass rule reads its
  // `since` and what it declared.
  let head = null;
  const ahead = () => {
    if (ticket === null) return 0;
    // Removed under us (judged silent after a stall): queue again, at the back, rather than race for a poll.
    // existsSync is also false on a transient EPERM, so the old entry is removed first if it is still
    // there; one that survives even that carries this token and is skipped below, never waited for.
    if (!fs.existsSync(entry)) {
      try {
        fs.rmSync(entry, { force: true });
      } catch {
        // skipped below by its token
      }
      take();
    }
    head = null;
    if (ticket === null) return 0;
    let count = 0;
    const now = Date.now();
    for (const t of listTickets(dir)) {
      if (t.seq >= ticket) break;
      try {
        const raw = readRaw(t.full);
        if (raw === null) continue; // being removed
        const record = parseHolder(raw);
        if (record?.token === token) {
          // An older ticket of this same wait: never wait for oneself, removed or not.
          try {
            remove(t.full);
          } catch {
            // left for the next poll or status; it does not count
          }
          continue;
        }
        if (ticketDeadReason(record, touchedAt(t.full), now) !== null) {
          remove(t.full);
          continue;
        }
        if (count === 0) head = record ?? {};
      } catch {
        // could not read or remove it (EPERM/EBUSY): it stays ahead for this poll
        if (count === 0) head = {};
      }
      count++;
    }
    return count;
  };
  const heartbeat = () => {
    if (entry === null) return;
    try {
      touch(entry, new Date());
    } catch (error) {
      // Gone: queue again, at the back. Any other error (EPERM, EBUSY) keeps the ticket we have.
      if (error?.code === "ENOENT") take();
    }
  };
  const onSignal = () => {
    unregister();
    process.exit(130);
  };
  function unregister() {
    process.off("exit", unregister);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    try {
      if (entry !== null) fs.rmSync(entry, { force: true });
    } catch {
      // left behind: silent within TICKET_STALE_MS, and dead once this process is gone
    }
  }
  process.on("exit", unregister);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return {
    get entry() {
      return entry;
    },
    get ticket() {
      return ticket;
    },
    get watched() {
      return watched;
    },
    get head() {
      return head;
    },
    ahead,
    heartbeat,
    setLineage,
    update,
    unregister
  };
}

/**
 * Is the OS-owned name held? Asked by listening: EADDRINUSE while any instance of it exists, which is
 * as long as its holder lives (H-6b). Not by connecting: a holder blocked in spawnSync never accepts, and
 * once its few pending pipe instances are taken a connect answers ENOENT for a live holder. A name found
 * free is held for that instant only and let go at once (a caller trying it then waits one poll).
 * `null` when the OS gives another error.
 */
async function isNameHeld(name) {
  try {
    const server = await tryListen(name);
    if (server === null) return true;
    await new Promise((resolve) => server.close(() => resolve()));
    return false;
  } catch {
    return null;
  }
}

function describeProcess(record, byPid) {
  const alive = recordedAlive({ pid: record.pid, start: null }, byPid);
  const ancestors = (Array.isArray(record.lineage) ? record.lineage : []).map((a) => ({ pid: a.pid, name: a.name, alive: recordedAlive(a, byPid) }));
  const ppid = Number.isInteger(record.ppid) ? record.ppid : (byPid?.get(record.pid)?.ppid ?? null);
  let parentAlive = null;
  if (ancestors.length > 0 && ancestors[0].pid === ppid) parentAlive = ancestors[0].alive;
  // No recorded lineage (a holder from an older writer): the live table says whether the parent is
  // still the process that started this one (present, and started before it).
  else if (ppid !== null && byPid !== null && byPid.has(record.pid)) parentAlive = lineageOf(record.pid, [...byPid.values()])[0]?.pid === ppid;
  else if (ppid !== null) parentAlive = isPidAlive(ppid);
  const gone = ancestors.filter((a) => !a.alive).map((a) => a.pid);
  const noLineage = parentAlive === null ? null : !parentAlive;
  // Orphan: the whole recorded chain up to the session is gone. One link gone is `ancestorGone` only.
  const orphan = ancestors.length > 0 ? gone.length === ancestors.length : noLineage;
  const ancestorGone = ancestors.length > 0 ? gone.length > 0 : noLineage;
  return { pid: record.pid, cmd: record.cmd ?? null, cwd: record.cwd ?? null, alive, ppid, parentAlive, ancestors, orphan, ancestorGone, goneAncestors: gone };
}

/** The Claude sessions registry the SessionStart hook appends to: one JSON row per session start, `{session, repo, at, pid}` (`pid` = the `claude` process). */
export function sessionsRegistryPath(env = process.env) {
  return env.MCP_HEAVY_LOCK_SESSIONS_FILE || path.join(os.homedir(), ".claude", "handover", ".sessions.jsonl");
}

/** Every parseable row of the registry, plus any `<registry>.<pid>.trimming` a trim has moved aside; `[]` when unreadable. */
export function readSessionRows(file) {
  const rows = [];
  let files = [file];
  try {
    const base = path.basename(file);
    files = files.concat(
      fs
        .readdirSync(path.dirname(file))
        .filter((n) => n.startsWith(`${base}.`) && n.endsWith(".trimming"))
        .map((n) => path.join(path.dirname(file), n))
    );
  } catch {
    return rows;
  }
  for (const f of files) {
    for (const line of (readRaw(f) ?? "").split("\n")) {
      const row = parseHolder(line);
      if (row !== null && typeof row.session === "string" && Number.isInteger(row.pid)) rows.push(row);
    }
  }
  return rows;
}

/**
 * The Claude session id of the `claude` process heading `record`'s lineage (recorded, else read from the
 * live table): the newest registry row with that pid written after that process started (a row from an
 * earlier owner of a reused pid does not count). `"unknown"` when there is none.
 */
export function sessionOf(record, table, rows) {
  let lineage = Array.isArray(record.lineage) ? record.lineage : [];
  if (!lineage.some((a) => isSessionProcess(String(a.name))) && table !== null && Number.isInteger(record.pid)) lineage = lineageOf(record.pid, table);
  const claude = lineage.find((a) => isSessionProcess(String(a.name)));
  if (claude === undefined) return "unknown";
  const started = Number.isFinite(claude.start) ? claude.start - PID_START_TOLERANCE_MS : -Infinity;
  const match = rows
    .filter((r) => r.pid === claude.pid && (Date.parse(r.at) || 0) >= started)
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))[0];
  return match?.session ?? "unknown";
}

/** The repo `cwd` belongs to: the basename of its git common dir (a linked worktree names its main repo), `"unknown"` outside git. Cached per cwd. */
export async function repoOf(cwd, cache = new Map()) {
  if (typeof cwd !== "string" || cwd === "") return "unknown";
  if (!cache.has(cwd)) {
    cache.set(
      cwd,
      execFileAsync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, timeout: 5_000, windowsHide: true }).then(
        ({ stdout }) => {
          const dir = path.resolve(stdout.trim());
          return path.basename(dir) === ".git" ? path.basename(path.dirname(dir)) : path.basename(dir).replace(/\.git$/, "");
        },
        () => "unknown"
      )
    );
  }
  return cache.get(cwd);
}

/**
 * The lock as it stands, read-only: `{ path, pipe, nameHeld, holder, waiters, cleaned }`. `holder` is
 * the file's holder (`null` when there is none) with `since`, `alive`, its parent and recorded
 * ancestors, `ancestorGone` (some recorded ancestor is gone: launcher gone), `orphan` (every recorded
 * ancestor is gone; without a lineage, the parent is gone), `orphanSince` (first sighting of either,
 * kept in `<lock>.orphan.json`) and `killHint` (the command to end it, once flagged
 * `MCP_HEAVY_LOCK_ORPHAN_MINUTES`; never run).
 * `waiters` are the live registered waiters in ticket order, each with `ticket` and `position` (1 = next);
 * entries of dead pids and tickets whose heartbeat stopped are removed and counted in `cleaned`.
 * Holder and waiters also carry `repo` (the basename of their cwd's git common dir) and `session` (the
 * Claude session id whose `claude` process heads their lineage, from the sessions registry), each
 * `"unknown"` when it cannot be told — so a waiter's leader knows whose leader to ask (owner, 5 Nov).
 * The only writes: that cleanup and the orphan sighting file. `readTable`, `now` and `sessionsFile`
 * (default `MCP_HEAVY_LOCK_SESSIONS_FILE`, else `~/.claude/handover/.sessions.jsonl`) are test hooks.
 */
export async function heavyLockStatus({
  env = process.env,
  readTable = readProcessTable,
  platform = process.platform,
  now = Date.now(),
  sessionsFile = sessionsRegistryPath(env),
  readFree = () => readFreeMb(env),
  readWorkingSetMb
} = {}) {
  const file = heavyLockPath(env);
  const pipe = heavyLockPipeName(file, { platform, env });
  const [table, nameHeld] = await Promise.all([readTable(), pipe === null ? Promise.resolve(null) : isNameHeld(pipe)]);
  const byPid = table === null ? null : new Map(table.map((row) => [row.pid, row]));
  const sessions = readSessionRows(sessionsFile);
  const repos = new Map();
  const whose = async (record) => ({ repo: await repoOf(record.cwd, repos), session: sessionOf(record, table, sessions) });

  const written = parseHolder(readRaw(file) ?? "");
  let holder = null;
  if (written !== null) {
    holder = { ...describeProcess(written, byPid), since: written.startedAt ?? null, ...(await whose(written)) };
    // Only a live holder of a held name can be an orphan worth ending; a left-over file is nobody's.
    const live = holder.alive && nameHeld !== false;
    // Flagged: launcher gone (session alive) or whole chain gone; both get the sighting and the hint.
    const flagged = holder.orphan === true || holder.ancestorGone === true ? true : holder.ancestorGone === false ? false : null;
    const seen = noteOrphan(file, { token: written.token, pid: written.pid, orphan: live ? flagged : false }, { now, env });
    holder.orphanSince = seen.since;
    holder.killHint = seen.due ? killCommand(written.pid, platform) : null;
  } else {
    noteOrphan(file, { token: null }, { now, env });
  }

  // H-6b: every run holding the lock, with what it declared and what it measures now, and the budget.
  const slots = await liveHolders(file, { readWorkingSetMb });
  const holders = [];
  for (const h of slots.live) {
    // The name's guard is shown as its holder file says (other repos' wrappers read that file).
    const view = written?.token === h.token ? { ...h, ...written } : h;
    holders.push({
      ...describeProcess(view, byPid),
      since: h.startedAt ?? null,
      token: h.token,
      class: h.class ?? null,
      declaredMb: h.declaredMb ?? null,
      declaredFrom: h.declaredFrom ?? null,
      exclusive: h.exclusive === true,
      exclusiveWhy: h.exclusiveWhy ?? null,
      harness: h.harness === true,
      capKey: h.capKey ?? null,
      wsMb: h.wsMb,
      silentMinutes: readSilentMinutes(h.sampleFile),
      nameGuard: written?.token === h.token,
      ...(await whose(h))
    });
  }
  const freeMb = readFree();
  const budget = { freeMb, reserveMb: RESERVE_MB, measuredMb: holders.reduce((n, h) => n + Math.min(h.wsMb ?? 0, h.declaredMb ?? 0), 0), ...budgetOf(slots.live, { freeMb }) };

  const dir = heavyLockWaitersDir(file);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    // no waiter ever registered
  }
  const waiters = [];
  let cleaned = slots.cleaned;
  for (const name of names) {
    const full = path.join(dir, name);
    const record = parseHolder(readRaw(full) ?? "");
    // A ticket (H-2) is also dropped when its heartbeat stopped; an older writer's entry has none.
    const ticket = Number.isInteger(record?.ticket) ? record.ticket : null;
    // A waiter whose ancestor is gone is shown (orphan), not removed: it stops itself with exit 76.
    if (record === null || !isPidAlive(record.pid) || (ticket !== null && ticketSilent(record, touchedAt(full), now))) {
      fs.rmSync(full, { force: true });
      cleaned++;
      continue;
    }
    waiters.push({ ...describeProcess(record, byPid), since: record.since ?? null, ticket, class: record.class ?? null, declaredMb: record.declaredMb ?? null, exclusive: record.exclusive === true, waiting: record.waiting ?? null, ...(await whose(record)) });
  }
  // Ticket order (first come, first served); entries without a ticket (older writers) after, by arrival.
  waiters.sort((a, b) => (a.ticket ?? Infinity) - (b.ticket ?? Infinity) || String(a.since).localeCompare(String(b.since)));
  waiters.forEach((w, i) => (w.position = i + 1));
  return { path: file, pipe, nameHeld, processTable: table !== null, orphanMinutes: orphanMinutes(env), holder, holders, budget, waiters, cleaned };
}

/** `heavyLockStatus` as lines for a terminal. */
export function formatHeavyLockStatus(status) {
  const who = (p) => {
    const lineageFlag =
      p.orphan === true ? "ORPHAN" : p.ancestorGone === true ? "launcher gone (session alive)" : p.orphan === false ? "parent alive" : "parent unknown";
    const flags = [p.alive ? "alive" : "DEAD", lineageFlag];
    const chain = p.ancestors.length ? ` <- ${p.ancestors.map((a) => `${String(a.pid)} ${String(a.name)}${a.alive ? "" : " (gone)"}`).join(" <- ")}` : ` <- ppid ${String(p.ppid)}`;
    return `pid ${String(p.pid)} [${flags.join(", ")}] since ${String(p.since)}\n    repo: ${String(p.repo)} · session: ${String(p.session)}\n    cmd: ${String(p.cmd)}\n    cwd: ${String(p.cwd)}\n    lineage:${chain}`;
  };
  const lines = [`lock: ${status.path}`];
  if (status.pipe !== null) lines.push(`name: ${status.pipe} — ${status.nameHeld === true ? "held" : status.nameHeld === false ? "free" : "unknown"}`);
  if (!status.processTable) lines.push("process table unreadable: liveness from pids only, start times unchecked");
  const b = status.budget;
  if (b !== undefined) {
    lines.push(
      `budget: Σ ${String(b.sumMb)} MB declared / BUDGET ${String(b.budgetMb)} MB (free ${String(b.freeMb)} + measured ${String(b.measuredMb)} − reserve ${String(b.reserveMb)})`
    );
  }
  const holders = status.holders ?? [];
  lines.push(holders.length === 0 ? "holders: none" : `holders (${String(holders.length)}):`);
  for (const h of holders) {
    const tags = [`${String(h.declaredMb)} MB declared (${String(h.declaredFrom)})`, `now ${h.wsMb === null ? "unmeasured" : `${String(h.wsMb)} MB`}`];
    if (h.exclusive) tags.push(`EXCLUSIVE: ${String(h.exclusiveWhy)}`);
    if (h.harness) tags.push("harness suite");
    if (h.capKey) tags.push(`cap 1 per ${h.capKey}`);
    if (h.nameGuard) tags.push("holds the lock name");
    lines.push(`  ${String(h.class)} · ${tags.join(" · ")}
    ${who(h)}`);
    if (h.silentMinutes !== null) lines.push(`    SILENT ${String(h.silentMinutes)} min (almost no CPU used): may be stuck, ask its leader`);
  }
  // The lock file: the name's holder (an exclusive run, a shared run guarding the name, or an older version).
  lines.push(status.holder === null ? "holder: none" : `holder: ${who(status.holder)}`);
  if (status.holder !== null && status.nameHeld !== false && !holders.some((h) => h.nameGuard)) {
    lines.push("    (no slot: an older version of the lock, or a left-over file — counts as exclusive while it lives)");
  }
  if (status.holder !== null && status.nameHeld === false) lines.push("    (the file is left over: the name is free, so nobody holds the lock)");
  if (status.holder?.orphanSince) {
    const label = flagLabel(status.holder.orphan === true);
    lines.push(`    flagged ${label} since ${status.holder.orphanSince} (kill hint after ${String(status.orphanMinutes)} min, MCP_HEAVY_LOCK_ORPHAN_MINUTES)`);
  }
  if (status.holder?.killHint) {
    lines.push(status.holder.killHint);
    lines.push(`    ${KILL_RULE}`);
  }
  lines.push(status.waiters.length === 0 ? "waiters: none" : `waiters (${String(status.waiters.length)}, in ticket order — first come, first served):`);
  for (const w of status.waiters) {
    lines.push(`  #${String(w.position)} ${w.ticket === null ? "(no ticket)" : `ticket ${String(w.ticket)}`}: ${who(w)}`);
    if (Number.isFinite(w.declaredMb)) lines.push(`    declares ${String(w.declaredMb)} MB · ${String(w.class)}${w.exclusive ? " · EXCLUSIVE" : ""}`);
    if (typeof w.waiting === "string") lines.push(`    waiting: ${w.waiting}`);
  }
  if (status.cleaned > 0) lines.push(`removed ${String(status.cleaned)} entr${status.cleaned === 1 ? "y" : "ies"} of dead waiters`);
  return lines.join("\n");
}

const sameFile = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
if (process.argv[2] === KEEP_FLAG && sameFile(path.resolve(process.argv[1] ?? ""), SELF)) await keepLockName(process.argv.slice(3));
