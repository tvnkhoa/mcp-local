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
 *     read cap, is taken over.
 * A write drops every kept read result: a status read before it is no longer the board.
 */

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { err, ok, timeoutError, upstreamError, type PlatformError, type Result } from "@mcp/core";

import { boardCliPath, readLimits, type BoardConfig } from "../config/index.js";
import type { BoardResult, BoardRun, BoardRunner } from "../types/index.js";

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
function execBoard(cli: string, args: readonly string[], config: BoardConfig, options: RunnerOptions, timeoutMs: number): Promise<BoardRun> {
  return new Promise<BoardRun>((resolve) => {
    execFile(
      process.execPath,
      [cli, ...args],
      {
        cwd: config.repoRoot,
        ...(options.env === undefined ? {} : { env: options.env }),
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

export function createBoardRunner(config: BoardConfig, options: RunnerOptions = {}): BoardRunner {
  const cli = boardCliPath(config);
  const lane = createReadLane(config, options, (args, timeoutMs) => execBoard(cli, args, config, options, timeoutMs));
  return (args, runOptions) => {
    if (runOptions?.read === true) return lane.run(args);
    // A write: exactly as before this lane existed — its own timeout, no queue, no lock.
    lane.invalidate();
    return execBoard(cli, args, config, options, config.callTimeoutMs);
  };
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
  /** A write happened: no kept read result may answer a later call. */
  invalidate(): void;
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

/** The holder is gone (dead pid) or has held past the read cap: the lock may be taken over. */
export function lockIsStale(lockFile: string, staleAfterMs: number, now = Date.now()): boolean {
  let body: { pid?: unknown; at?: unknown } = {};
  let mtime: number;
  try {
    mtime = statSync(lockFile).mtimeMs;
    body = JSON.parse(readFileSync(lockFile, "utf8")) as typeof body;
  } catch {
    // Unreadable or half-written: judge it by age alone (a missing file is not stale; the open retries).
    try {
      return now - statSync(lockFile).mtimeMs > staleAfterMs;
    } catch {
      return false;
    }
  }
  if (typeof body.pid === "number" && !pidAlive(body.pid)) return true;
  const at = typeof body.at === "number" ? body.at : mtime;
  return now - at > staleAfterMs;
}

/** Take the cross-process read lock, waiting while a live holder has it. Returns the release. */
export async function acquireReadLock(lockFile: string, staleAfterMs: number): Promise<() => void> {
  const token = randomUUID();
  for (;;) {
    try {
      const fd = openSync(lockFile, "wx");
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token }));
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          const body = JSON.parse(readFileSync(lockFile, "utf8")) as { token?: unknown };
          if (body.token === token) unlinkSync(lockFile);
        } catch {
          // Already gone, or taken over as stale: nothing of ours to remove.
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    if (lockIsStale(lockFile, staleAfterMs)) {
      try {
        unlinkSync(lockFile);
      } catch {
        // Another waiter took it over first; the next open decides.
      }
      continue;
    }
    await sleep(LOCK_POLL_MS);
  }
}

export function createReadLane(
  config: BoardConfig,
  options: RunnerOptions,
  exec: (args: readonly string[], timeoutMs: number) => Promise<BoardRun>
): ReadLane {
  const { waitMs, timeoutMs } = readLimits(config);
  const lockFile = readLockPath(config.repoRoot, options.lockDir);
  const inFlight = new Map<string, Flight>();
  const kept = new Map<string, { readonly run: BoardRun; readonly at: number }>();
  let queue: Promise<unknown> = Promise.resolve();
  let generation = 0;

  const start = (key: string, args: readonly string[]): Flight => {
    const runOnce = async (): Promise<BoardRun> => {
      let release: (() => void) | undefined;
      try {
        // A lock held past the read cap is a dead or stuck holder; ours is killed at the same cap.
        release = await acquireReadLock(lockFile, timeoutMs);
        const run = await exec(args, timeoutMs);
        return run.timedOut ? { ...run, timeoutVar: "BOARD_READ_TIMEOUT_MS" } : run;
      } catch (e) {
        return { exitCode: null, stdout: "", stderr: `read lane: ${(e as Error).message}`, timedOut: false };
      } finally {
        release?.();
      }
    };
    const promise = queue.then(runOnce, runOnce);
    queue = promise;
    const flight: Flight = { promise, startedAt: new Date().toISOString(), generation, warned: false };
    void promise.then((run) => {
      inFlight.delete(key);
      if (flight.warned && flight.generation === generation) kept.set(key, { run, at: Date.now() });
    });
    inFlight.set(key, flight);
    return flight;
  };

  return {
    invalidate() {
      generation += 1;
      kept.clear();
    },
    async run(args) {
      const key = JSON.stringify(args);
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
