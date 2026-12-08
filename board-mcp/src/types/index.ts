/**
 * board-mcp's shared types: one CLI run, and what a tool answers with.
 */

/** One `node checks/board/board.mjs …` run, as the child process left it. */
export interface BoardRun {
  /** null when the child was killed (timeout) before it exited. */
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /**
   * Read lane only: the call's wait (BOARD_READ_WAIT_MS) ended before the run did. The run goes on
   * in the background; the same call again returns its result. exitCode is null, output empty.
   */
  readonly warming?: { readonly retryAfterSec: number; readonly startedAt: string };
  /** Read lane only: the run was killed at BOARD_READ_TIMEOUT_MS rather than BOARD_CALL_TIMEOUT_MS. */
  readonly timeoutVar?: string;
}

export interface RunOptions {
  /**
   * A read verb (the tools in tools/readTools.ts): waits up to BOARD_READ_WAIT_MS, then answers
   * `warming`; identical argv joins the run in flight; one read run at a time, across processes.
   * Absent or false: a write, run exactly as before (killed at BOARD_CALL_TIMEOUT_MS).
   */
  readonly read?: boolean;
}

/** Runs board.mjs with an args ARRAY (never a shell). Injected so tests can stub it. */
export type BoardRunner = (args: readonly string[], options?: RunOptions) => Promise<BoardRun>;

/** The server's runner: a BoardRunner that can be closed when the transport goes (stops the read lane). */
export type ClosableBoardRunner = BoardRunner & { close(): void };

/**
 * What every board tool returns.
 *
 * - `ok: true` — exit 0. `text` is the CLI's stdout; `json` is that stdout parsed, when it parses
 *   (the read commands are passed `--json` and the CLI does not honour it yet — see README).
 * - `refused: true` — the CLI refused: non-zero exit, stderr beginning `board: `. `why` is the
 *   CLI's own sentence. A refusal is the board's rule, never the wrapper's.
 * - `ok: false` without `refused` — `check` / `gate` reporting findings (exit 1, no `board: `).
 *
 * Any other non-zero exit is an MCP error (`upstream_error`), not this shape.
 */
export interface BoardResult {
  readonly ok: boolean;
  readonly json?: unknown;
  /** Absent only at profile nano when `json` carries the parsed stdout. */
  readonly text?: string;
  readonly refused?: boolean;
  readonly why?: string;
  readonly hint?: string;
  /** A read whose run outlasted BOARD_READ_WAIT_MS: not an error — call again after `retryAfterSec`. */
  readonly warming?: boolean;
  readonly retryAfterSec?: number;
  /** When the run this call is waiting on was asked for (ISO). */
  readonly startedAt?: string;
  /** `status(unit)` only: the RAW unit file, never interpreted. */
  readonly unitFile?: unknown;
}
