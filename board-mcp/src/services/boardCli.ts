/**
 * The only place board-mcp starts a process.
 *
 * `execFile(process.execPath, [board.mjs, ...args])` — an args ARRAY and no shell, so owner words
 * carrying backticks, `$`, `||`, quotes or Vietnamese text reach board.mjs byte-for-byte. The cwd
 * is `BOARD_REPO_ROOT`; the child inherits this process's environment (board.mjs reads the
 * owner's transcripts under the home directory, and git from PATH).
 *
 * Nothing here knows a board rule. It runs the CLI and classifies the exit.
 *
 * Timeout: past BOARD_CALL_TIMEOUT_MS (default 120 s — board.mjs's README measures `status` /
 * `check` at 56–120 s on a cold history cache) the child gets SIGTERM. A write killed inside
 * board.mjs's `with_lock` leaves its mutex directory behind; board.mjs breaks a lock older than
 * 30 s, so the next write may wait up to that long. That holds for WRITES only.
 *
 * Reads (BM-1, BM-2 — the tools in tools/readTools.ts pass `{ read: true }`) take the read lane:
 *   - a call waits up to BOARD_READ_WAIT_MS, then answers `warming` (not an error) while the run goes
 *     on in the background, killed only at BOARD_READ_TIMEOUT_MS. A run a caller was told `warming`
 *     about keeps its result READ_RESULT_KEEP_MS, so the retry answers at once;
 *   - an identical argv joins the run in flight; other reads queue behind it (one read at a time);
 *   - across board-mcp processes, one read run at a time per BOARD_REPO_ROOT, through a lock file
 *     under os.tmpdir() (never inside the repo). A lock whose holder pid is dead, or older than the
 *     read cap plus LOCK_STALE_MARGIN_MS, is taken over: check and remove happen inside a
 *     `<lock>.takeover` guard (`removeLockIfUnchanged`), so any number of waiters end with one holder.
 *     A wait on a live holder gives up at the read cap; closing the transport aborts it, kills the
 *     read run and frees the lock.
 * A write drops every kept read result, when it starts and again when it settles: a status read
 * before or during it is no longer the board.
 */

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { err, ok, timeoutError, upstreamError, type PlatformError, type Result } from "@mcp/core";

import { boardCliPath, readLimits, type BoardConfig } from "../config/index.js";
import type { BoardResult, BoardRun, ClosableBoardRunner, RunOptions } from "../types/index.js";

/** stdout/stderr cap per run. `status` over ~40 units prints well under 1 MiB. */
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/** The prefix board.mjs puts on every refusal (`console.error(\`board: ${e.message}\`)`). */
export const REFUSAL_PREFIX = "board: ";

export interface RunnerOptions {
  /**
   * The child's environment. Omitted (the server always omits it): the child inherits this
   * process's. A test passes one to point board.mjs's home directory — and so its transcripts — at
   * a scratch folder.
   */
  readonly env?: NodeJS.ProcessEnv;
  /** Where the cross-process read lock lives. Omitted (the server): os.tmpdir(). Tests pass a scratch dir. */
  readonly lockDir?: string;
}

/** How long a finished read run is kept for the caller that was told `warming`. */
export const READ_RESULT_KEEP_MS = 120_000;
/** How often a process waiting on another's read lock looks again. */
export const LOCK_POLL_MS = 200;

/** One execFile run of board.mjs, killed past `timeoutMs`. Never rejects. */
function execBoard(
  cli: string,
  args: readonly string[],
  config: BoardConfig,
  options: RunnerOptions,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<BoardRun> {
  return new Promise<BoardRun>((resolve) => {
    execFile(
      process.execPath,
      [cli, ...args],
      {
        cwd: config.repoRoot,
        ...(options.env === undefined ? {} : { env: options.env }),
        // Reads only: the transport closed, so the run is killed (a write never gets a signal).
        ...(signal === undefined ? {} : { signal }),
        timeout: timeoutMs,
        killSignal: "SIGTERM",
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true,
        encoding: "utf8",
        shell: false
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ exitCode: 0, stdout, stderr, timedOut: false });
          return;
        }
        const e = error as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string | null };
        // Node also kills the child when output passes maxBuffer — that is not a timeout.
        if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          resolve({ exitCode: null, stdout: "", stderr: `board.mjs printed more than ${MAX_OUTPUT_BYTES} bytes; the run was stopped.`, timedOut: false });
          return;
        }
        const timedOut = e.killed === true && e.signal !== null && e.signal !== undefined;
        if (typeof e.code === "number") {
          resolve({ exitCode: e.code, stdout, stderr, timedOut });
          return;
        }
        // Spawn failure (ENOENT on the cwd…): no exit code to classify.
        resolve({ exitCode: null, stdout, stderr: stderr || `${e.code ?? "spawn_error"}: ${e.message}`, timedOut });
      }
    );
  });
}

export function createBoardRunner(config: BoardConfig, options: RunnerOptions = {}): ClosableBoardRunner {
  const cli = boardCliPath(config);
  const lane = createReadLane(config, options, (args, timeoutMs, signal) => execBoard(cli, args, config, options, timeoutMs, signal));
  const runner = (args: readonly string[], runOptions?: RunOptions): Promise<BoardRun> => {
    if (runOptions?.read === true) return lane.run(args);
    // A write: exactly as before this lane existed — its own timeout, no queue, no lock. The
    // lane is invalidated when it starts AND when it settles: a read issued during the write may
    // have read the board before it, so neither may answer a later call.
    lane.invalidate();
    return execBoard(cli, args, config, options, config.callTimeoutMs).finally(() => lane.invalidate());
  };
  return Object.assign(runner, { close: () => lane.close() });
}

// --- read lane (BM-1, BM-2) ----------------------------------------------------

interface Flight {
  readonly promise: Promise<BoardRun>;
  readonly startedAt: string;
  readonly generation: number;
  /** Some caller was answered `warming` for this run: keep its result for the retry. */
  warned: boolean;
}

export interface ReadLane {
  run(args: readonly string[]): Promise<BoardRun>;
  /** A write happened: no kept read result, and no read run started before it, may answer a later call. */
  invalidate(): void;
  /** The transport closed: stop waiting, kill the read run, release the lock, drop the queue. */
  close(): void;
}

/** The cross-process lock file for this repo root: one name per root, however it is spelled. */
export function readLockPath(repoRoot: string, lockDir: string = os.tmpdir()): string {
  const resolved = path.resolve(repoRoot).replace(/\\/g, "/");
  const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  return path.join(lockDir, `board-mcp-read-${createHash("sha256").update(key).digest("hex").slice(0, 16)}.lock`);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists, it is just not ours to signal.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The file's text, or null when it cannot be read (missing, or mid-delete on Windows). */
function readBody(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * The lock's raw text when it is stale — its holder pid is dead, or it is older than
 * `staleAfterMs` — else null. The text is what a takeover must still find before it removes it.
 */
function staleBody(lockFile: string, staleAfterMs: number, now = Date.now()): string | null {
  let mtime: number;
  try {
    mtime = statSync(lockFile).mtimeMs;
  } catch {
    return null; // gone (or mid-delete): not stale, the open retries
  }
  const raw = readBody(lockFile);
  if (raw === null) return null;
  let body: { pid?: unknown; at?: unknown } = {};
  try {
    body = JSON.parse(raw) as typeof body;
  } catch {
    // Half-written: judged by age alone.
  }
  if (typeof body.pid === "number" && !pidAlive(body.pid)) return raw;
  const at = typeof body.at === "number" ? body.at : mtime;
  return now - at > staleAfterMs ? raw : null;
}

/** The holder is gone (dead pid) or has held past the read cap: the lock may be taken over. */
export function lockIsStale(lockFile: string, staleAfterMs: number, now = Date.now()): boolean {
  return staleBody(lockFile, staleAfterMs, now) !== null;
}

/**
 * A takeover guard whose holder pid is alive is broken only after this long. The section it guards
 * is synchronous and sub-millisecond, so a guard this old is a hung holder. A dead holder's guard
 * (or one naming this process — every section here is synchronous, so it is a leftover) is broken at once.
 */
export const TAKEOVER_GUARD_STALE_MS = 60_000;

/** The guard's raw text when it may be broken (holder dead, or held past TAKEOVER_GUARD_STALE_MS), else null. */
export function staleGuardBody(guard: string, now = Date.now()): string | null {
  let mtime: number;
  try {
    mtime = statSync(guard).mtimeMs;
  } catch {
    return null;
  }
  const raw = readBody(guard);
  if (raw === null) return null;
  let pid: unknown;
  try {
    pid = (JSON.parse(raw) as { pid?: unknown }).pid;
  } catch {
    // Half-written: judged by age alone.
  }
  if (typeof pid === "number" && (pid === process.pid || !pidAlive(pid))) return raw;
  return now - mtime > TAKEOVER_GUARD_STALE_MS ? raw : null;
}

/**
 * Delete the guard only if it still holds `judged`: re-read right before the unlink, so a waiter
 * that judged an old guard stale never deletes the fresh guard another waiter took since.
 */
export function breakGuardIfUnchanged(guard: string, judged: string): boolean {
  if (readBody(guard) !== judged) return false;
  try {
    unlinkSync(guard);
    return true;
  } catch {
    return false;
  }
}

/**
 * Take `<lockFile>.takeover` (open 'wx', body {pid, token}) for one synchronous check+remove, or
 * null when another process has it. A stale guard is broken (`breakGuardIfUnchanged`) and null
 * returned: the caller looks again on its next poll.
 */
function tryTakeoverGuard(lockFile: string): (() => void) | null {
  const guard = `${lockFile}.takeover`;
  const body = JSON.stringify({ pid: process.pid, token: randomUUID() });
  let fd: number;
  try {
    fd = openSync(guard, "wx");
  } catch {
    const judged = staleGuardBody(guard);
    if (judged !== null) breakGuardIfUnchanged(guard, judged);
    return null;
  }
  try {
    writeSync(fd, body);
  } catch {
    // Our own guard, half-written: never leave it behind.
    closeSync(fd);
    try {
      unlinkSync(guard);
    } catch {
      // It names no pid; it goes stale by age.
    }
    return null;
  }
  closeSync(fd);
  return () => {
    breakGuardIfUnchanged(guard, body);
  };
}

/**
 * Remove `lockFile` only while it still holds `expected` — checked and removed inside the takeover
 * guard, so no two processes can each judge the same lock and one of them delete the next holder's.
 * Used for a stale takeover (any number of waiters) and for a holder's own release. There is no
 * restore step: the file is removed only after the check, under the guard. True when removed;
 * false when the text differs, the guard is busy, or the delete failed (ACL, AV) — the caller sleeps.
 */
export function removeLockIfUnchanged(lockFile: string, expected: string): boolean {
  const release = tryTakeoverGuard(lockFile);
  if (release === null) return false;
  try {
    if (readBody(lockFile) !== expected) return false;
    unlinkSync(lockFile);
    return true;
  } catch {
    return false;
  } finally {
    release();
  }
}

/** Lock files this process holds, released synchronously on exit (a crash or a hard exit skips `finally`). */
const held = new Map<string, string>();
let exitHookInstalled = false;
function trackHeld(lockFile: string, body: string | undefined): void {
  if (body === undefined) held.delete(lockFile);
  else held.set(lockFile, body);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", () => {
      // One try each: a lock this misses names a pid that is dead a moment later, so it is stale.
      for (const [file, text] of held) removeLockIfUnchanged(file, text);
    });
  }
}

export interface AcquireOptions {
  /** Give up after this long waiting on a live holder (default: staleAfterMs). */
  readonly deadlineMs?: number;
  /** Abort the wait (the transport closed). */
  readonly signal?: AbortSignal;
  /** Test seam: how the lock file is created (default `openSync(file, "wx")`). */
  readonly openLock?: (file: string) => number;
}

/** Thrown when the wait for another process's read lock passes its deadline. */
export class ReadLockTimeout extends Error {}

/** How long a holder's release keeps trying when the takeover guard is busy: past the guard's own break. */
const RELEASE_TRY_MS = TAKEOVER_GUARD_STALE_MS + 1_000;

/**
 * Take the cross-process read lock, waiting while a live holder has it. Returns the release.
 * Every pass that does not get the lock — busy, live holder, or a stale lock that could not be
 * removed — sleeps LOCK_POLL_MS and checks the deadline: the wait never spins.
 */
export async function acquireReadLock(lockFile: string, staleAfterMs: number, options: AcquireOptions = {}): Promise<() => Promise<void>> {
  const openLock = options.openLock ?? ((file: string) => openSync(file, "wx"));
  const deadline = Date.now() + (options.deadlineMs ?? staleAfterMs);
  for (;;) {
    if (options.signal?.aborted === true) throw new Error("the read lane was closed");
    // `at` is when the lock is taken, not when the wait began: its age is the holder's run time.
    const body = JSON.stringify({ pid: process.pid, at: Date.now(), token: randomUUID() });
    let fd: number | undefined;
    try {
      fd = openLock(lockFile);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      // EPERM / EBUSY on Windows: the old lock is mid-delete — as good as held; look again.
      if (code !== "EEXIST" && code !== "EPERM" && code !== "EBUSY") throw e;
    }
    if (fd !== undefined) {
      try {
        writeSync(fd, body);
      } catch (e) {
        // Our own lock, half-written: remove it rather than leave an empty lock to go stale.
        closeSync(fd);
        try {
          unlinkSync(lockFile);
        } catch {
          // Judged by age alone, as a half-written lock is.
        }
        throw e;
      }
      closeSync(fd);
      trackHeld(lockFile, body);
      return async () => {
        const until = Date.now() + RELEASE_TRY_MS;
        for (;;) {
          if (readBody(lockFile) !== body || removeLockIfUnchanged(lockFile, body)) {
            trackHeld(lockFile, undefined);
            return;
          }
          // Still ours and not removed: stays in `held`, so the exit hook tries again.
          if (Date.now() >= until) return;
          await sleep(20);
        }
      };
    }
    const stale = staleBody(lockFile, staleAfterMs);
    // Removed: try the open at once. Not removed (guard busy, delete refused): fall through and sleep.
    if (stale !== null && removeLockIfUnchanged(lockFile, stale)) continue;
    if (Date.now() >= deadline) {
      throw new ReadLockTimeout(`another board-mcp process held the read lock (${path.basename(lockFile)}) past BOARD_READ_TIMEOUT_MS.`);
    }
    await sleep(LOCK_POLL_MS);
  }
}

/** A lock is stale this long after the read cap: the holder's own kill at the cap gets time to release it. */
export const LOCK_STALE_MARGIN_MS = 30_000;

export function createReadLane(
  config: BoardConfig,
  options: RunnerOptions,
  exec: (args: readonly string[], timeoutMs: number, signal: AbortSignal) => Promise<BoardRun>
): ReadLane {
  const { waitMs, timeoutMs } = readLimits(config);
  const lockFile = readLockPath(config.repoRoot, options.lockDir);
  const inFlight = new Map<string, Flight>();
  const kept = new Map<string, { readonly run: BoardRun; readonly at: number }>();
  let queue: Promise<unknown> = Promise.resolve();
  let generation = 0;
  const closing = new AbortController();

  const closedRun = (): BoardRun => ({ exitCode: null, stdout: "", stderr: "read lane: the server's transport closed.", timedOut: false });

  const start = (key: string, args: readonly string[]): Flight => {
    const runOnce = async (): Promise<BoardRun> => {
      if (closing.signal.aborted) return closedRun();
      let release: (() => Promise<void>) | undefined;
      try {
        // A lock held past the read cap (plus a margin) is a dead or stuck holder; ours is killed at the cap.
        release = await acquireReadLock(lockFile, timeoutMs + LOCK_STALE_MARGIN_MS, { deadlineMs: timeoutMs, signal: closing.signal });
        const run = await exec(args, timeoutMs, closing.signal);
        return run.timedOut ? { ...run, timeoutVar: "BOARD_READ_TIMEOUT_MS" } : run;
      } catch (e) {
        if (closing.signal.aborted) return closedRun();
        return { exitCode: null, stdout: "", stderr: `read lane: ${(e as Error).message}`, timedOut: false };
      } finally {
        await release?.();
      }
    };
    const promise = queue.then(runOnce, runOnce);
    queue = promise;
    const flight: Flight = { promise, startedAt: new Date().toISOString(), generation, warned: false };
    void promise.then((run) => {
      if (inFlight.get(key) === flight) inFlight.delete(key);
      if (flight.warned && flight.generation === generation) kept.set(key, { run, at: Date.now() });
    });
    inFlight.set(key, flight);
    return flight;
  };

  return {
    invalidate() {
      // The generation is part of every key: a read after this write cannot join a run from before it.
      generation += 1;
      kept.clear();
    },
    close() {
      closing.abort();
      kept.clear();
      inFlight.clear();
    },
    async run(args) {
      if (closing.signal.aborted) return closedRun();
      const key = `${generation}\u0000${JSON.stringify(args)}`;
      const now = Date.now();
      for (const [k, v] of kept) if (now - v.at > READ_RESULT_KEEP_MS) kept.delete(k);
      const hit = kept.get(key);
      // Kept, not consumed: every caller told `warming` about this run gets it on retry.
      if (hit !== undefined) return hit.run;
      const flight = inFlight.get(key) ?? start(key, args);
      let timer: NodeJS.Timeout | undefined;
      const waited = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          flight.warned = true;
          resolve(undefined);
        }, waitMs);
      });
      const run = await Promise.race([flight.promise, waited]);
      clearTimeout(timer);
      if (run !== undefined) return run;
      return {
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        warming: { retryAfterSec: Math.max(1, Math.ceil(waitMs / 3000)), startedAt: flight.startedAt }
      };
    }
  };
}

/** Last `max` characters, for an error detail that must stay bounded. */
const tail = (s: string, max = 2000): string => (s.length > max ? `…${s.slice(-max)}` : s);

const trimEnd = (s: string): string => s.replace(/\s+$/u, "");

/** The text of the LAST stderr line starting `board: `, without the prefix, or null. */
export function refusalLine(stderr: string): string | null {
  const lines = stderr.split(/\r?\n/u).filter((l) => l.startsWith(REFUSAL_PREFIX));
  const last = lines.at(-1);
  return last === undefined ? null : trimEnd(last.slice(REFUSAL_PREFIX.length));
}

/** stdout parsed as JSON, or undefined. Only an object or array counts — a bare number is text. */
export function parseJsonOutput(stdout: string): unknown {
  const t = stdout.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return undefined;
  try {
    return JSON.parse(t) as unknown;
  } catch {
    return undefined;
  }
}

export interface InterpretOptions {
  readonly command: string;
  /** Exit 1 with no `board: ` line is a findings report, not a failure (`check`, `gate`). */
  readonly findingsExit?: boolean;
  /** Try to parse stdout as JSON (the read commands that are passed `--json`). */
  readonly parseJson?: boolean;
  /** Profile nano: when stdout parsed as JSON, drop `text` — it is the same JSON, sent twice. */
  readonly omitTextWithJson?: boolean;
}

/**
 * Classify one run:
 *   exit 0                                  → { ok: true, text, json? } (`text` dropped when omitTextWithJson and json parsed)
 *   exit 1, a stderr line starting `board: ` → { ok: false, refused: true, why: the last such line }
 *   exit 1, no stderr, findings command     → { ok: false, text } (the findings)
 *   a read still running past its wait      → { ok: false, warming: true, retryAfterSec, startedAt } (not an error)
 *   killed by the timeout                   → `timeout` error
 *   anything else                           → `upstream_error`
 */
export function interpretRun(run: BoardRun, options: InterpretOptions): Result<BoardResult, PlatformError> {
  const text = trimEnd(run.stdout);
  if (run.warming !== undefined) {
    return ok({
      ok: false,
      warming: true,
      retryAfterSec: run.warming.retryAfterSec,
      startedAt: run.warming.startedAt,
      hint: `board.mjs ${options.command} is still running (a cold history cache takes about a minute). Not an error: call the same tool again in ${run.warming.retryAfterSec} s for its result.`
    });
  }
  if (run.timedOut) {
    return err(timeoutError(`board.mjs ${options.command} did not finish within ${run.timeoutVar ?? "BOARD_CALL_TIMEOUT_MS"} and was killed.`, { stdout: tail(text), stderr: tail(run.stderr) }));
  }
  if (run.exitCode === 0) {
    const json = options.parseJson === true ? parseJsonOutput(run.stdout) : undefined;
    if (json === undefined) return ok({ ok: true, text });
    return ok(options.omitTextWithJson === true ? { ok: true, json } : { ok: true, json, text });
  }
  const stderr = run.stderr.replace(/^﻿/u, "");
  // board.mjs refuses with `console.error(\`board: ${msg}\`)` then exit(1). Git or Node may print
  // warnings first, so the LAST line starting `board: ` is the refusal — and only on exit 1.
  const refusal = run.exitCode === 1 ? refusalLine(stderr) : null;
  if (refusal !== null) {
    return ok({
      ok: false,
      refused: true,
      why: refusal,
      text,
      hint: "The board refused — its own rule, not the wrapper's. Read `why`; fix what it names and call again."
    });
  }
  if (options.findingsExit === true && run.exitCode === 1 && stderr.trim() === "") {
    return ok({ ok: false, text, hint: `board.mjs ${options.command} exited 1: the findings are in \`text\`.` });
  }
  return err(
    upstreamError(`board.mjs ${options.command} failed (exit ${run.exitCode ?? "none"}) without a board refusal.`, {
      stderr: tail(stderr),
      stdout: tail(text)
    })
  );
}
