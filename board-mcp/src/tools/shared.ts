/**
 * What every board tool shares: the zod fragments, the flag builder, and one call path.
 *
 * Every value reaches board.mjs as ONE argv element. A flag is built as `--name=<value>`, so a
 * value can never become a second flag; a positional is refused when it starts with `-`, because
 * board.mjs reads every argument starting `--` as a flag.
 */

import type { PlatformError, Result } from "@mcp/core";
import { schema, type Guard, type ToolAnnotations } from "@mcp/sdk";
import { z } from "zod";

import type { BoardConfig } from "../config/index.js";
import { repoRootGuard, sessionUuidGuard, writeEnabledGuard } from "../middleware/guards.js";
import { interpretRun } from "../services/boardCli.js";
import type { BoardResult, BoardRunner } from "../types/index.js";

// --- zod fragments -----------------------------------------------------------

/** No control characters except tab / newline: a NUL cannot cross execFile, a CR is never meant. */
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/u;

/** Free text for a flag value: the owner's words, a `--why`, a discovery's text. */
export const text = (max = 4000) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => s.trim() !== "", "must not be blank")
    .refine((s) => !CONTROL.test(s), "must not contain control characters");

/** A positional argument: never empty, never starting with `-` (board.mjs would read it as a flag). */
export const positional = (max = 512) =>
  text(max).refine((s) => !s.startsWith("-"), "must not start with '-' (board.mjs would read it as a flag)");

/** A unit id as board.mjs names them: `screen--…`, `family--…`, `horizontal--…`, `task--…`. */
export const UNIT_ID = /^(screen|family|horizontal|task)--[a-z0-9][a-z0-9-]*$/u;
export const unitId = () => z.string().max(200).regex(UNIT_ID, "a unit id: screen--…, family--…, horizontal--… or task--…");

/** A phase id: P0…P6, F0…F5, H0…H3, T0…T3 (board.json is the authority; this only bounds the shape). */
export const phaseId = () => z.string().regex(/^[PFHT]\d{1,2}$/u, "a phase id such as P4, F2, H1 or T1");

/** A repo-relative path for touch / hold / release. */
export const repoPath = () =>
  positional(512).refine((s) => !s.includes(","), "must not contain ','");

/** Rubric question ids, e.g. route, layout. `[]` means every answer was no (`--yes=none`). */
export const yesIds = () => z.array(z.string().regex(/^[a-z][a-z0-9_-]*$/u, "a rubric question id")).max(20);

/**
 * The owner's words for a gate.
 *
 * board.mjs splits `--gate` on `||` and proves every part against one owner message. A blank part
 * proves nothing (every message contains ""), so this refuses one — `"||"`, `" || "`, `"a||"` —
 * before any process starts. board.mjs refuses it too since wec.aria 704eb34f (docs/15 #755); this
 * check is defence in depth.
 *
 * Whether a SHORT part proves anything is the CLI's rule, not this server's: board.mjs accepts a
 * part under 8 characters only as a whole line of the owner's message ("Đồng ý" alone on a line),
 * which only it can see. So "ok" passes here and board.mjs decides.
 */
export const gateWords = () =>
  text(4000).refine(
    (s) => s.split("||").every((part) => part.trim() !== ""),
    "every ||-separated part must hold words — a blank part proves nothing"
  );

/** `session`: validated as a UUID by the `session_uuid` guard, so a bad value is a refusal. */
export const sessionField = () => z.string().max(64);

export const SESSION_DESCRIPTION =
  "Your Claude Code session id — a lowercase UUID, the name of your transcript file. Passed as --as=<uuid>: a claim is named by it, and --gate searches only this session's transcript. Required; a label is refused.";

export const GATE_DESCRIPTION =
  "The owner's words, verbatim, as they typed them or chose them in an AskUserQuestion in THIS session (join several answers from one message with ||; no part may be blank). Passed as --gate=…; board.mjs finds the message and proves the words are in it — a part under 8 characters only as a whole line of that message. The wrapper never takes --words/--session/--uuid.";

export const SHA = /^[0-9a-f]{4,40}$/u;

// --- write tools: annotations, guards, advertised fields ---------------------

/** Writes that add a record and remove nothing. */
export const ADDS: ToolAnnotations = { readOnly: false, idempotent: false, destructive: false, openWorld: false };
/** Writes that may overwrite or drop existing board state. */
export const OVERWRITES: ToolAnnotations = { readOnly: false, idempotent: false, destructive: true, openWorld: false };

/** Every write tool: writes enabled, an absolute root, a session UUID — in that order. */
export const writeGuards = (config: BoardConfig): readonly Guard[] => [writeEnabledGuard(config), repoRootGuard(config), sessionUuidGuard()];

export const field = {
  session: () => schema.string(SESSION_DESCRIPTION),
  unit: (d = "A unit id, e.g. screen--review-intent.") => schema.string(d),
  why: (d: string) => schema.string(d, { maxLength: 4000 }),
  yes: () => schema.array(schema.string(), "Rubric question ids answered yes; [] = every answer no (--yes=none). `assess` lists them.", { maxItems: 20 }),
  gate: () => schema.string(GATE_DESCRIPTION, { maxLength: 4000 })
};

// --- flags -------------------------------------------------------------------

/** `--name=value`, or nothing when the value is absent. */
export const flag = (name: string, value: string | undefined): string[] => (value === undefined ? [] : [`--${name}=${value}`]);

/** `--name`, or nothing. */
export const bool = (name: string, on: boolean | undefined): string[] => (on === true ? [`--${name}`] : []);

/** `--yes=a,b`, or `--yes=none` for an empty answer list. */
export const yesFlag = (yes: readonly string[]): string[] => [`--yes=${yes.length === 0 ? "none" : yes.join(",")}`];

/** `--as=<session uuid>`. */
export const asFlag = (session: string): string[] => [`--as=${session}`];

// --- one call ----------------------------------------------------------------

export interface CallOptions {
  readonly findingsExit?: boolean;
  readonly parseJson?: boolean;
  /** Profile nano: omit `text` when `json` was parsed from it. */
  readonly omitTextWithJson?: boolean;
  /** Replaces the generic refusal hint, e.g. for a tool that passes the owner's words. */
  readonly refusalHint?: string;
  /** A read tool (readTools.ts): the runner's read lane — `warming` past BOARD_READ_WAIT_MS, single-flight. */
  readonly read?: boolean;
}

/** The sentence every read tool's description ends with (BM-1). */
export const WARMING_SENTENCE =
  " A cold board can take minutes: past BOARD_READ_WAIT_MS the answer is `{ ok: false, warming: true, retryAfterSec }` — not an error; the run goes on, and the same call after retryAfterSec returns its result.";

/** Run board.mjs `<command> ...args` and classify the result. */
export async function callBoard(
  run: BoardRunner,
  command: string,
  args: readonly string[],
  options: CallOptions = {}
): Promise<Result<BoardResult, PlatformError>> {
  // The runner never rejects for a CLI failure — it resolves with the exit. A throw here is a
  // defect, and dispatch turns it into internal_error.
  const outcome = await (options.read === true ? run([command, ...args], { read: true }) : run([command, ...args]));
  const result = interpretRun(outcome, { command, findingsExit: options.findingsExit, parseJson: options.parseJson, omitTextWithJson: options.omitTextWithJson });
  // The owner-words hint only for a refusal about the words (wec.aria acceptance): a "not on disk"
  // refusal of the same tool keeps the generic hint, which tells the caller to read `why`.
  if (result.ok && result.value.refused === true && options.refusalHint !== undefined && /--gate|words|owner/i.test(result.value.why ?? "")) {
    return { ok: true, value: { ...result.value, hint: options.refusalHint } };
  }
  return result;
}

export const GATE_REFUSAL_HINT =
  "The board refused. When `why` is about the owner's words: --gate searched only this session's transcript for a message the OWNER typed (or an AskUserQuestion answer) containing them verbatim — ask the owner, then pass their exact words. `find` shows whether any owner message holds them.";
