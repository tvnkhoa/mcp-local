/**
 * The read tools — always on. Each runs one board.mjs read subcommand and returns its output.
 *
 * `--json`: status, next, left, check and gate are always passed `--json`. Today board.mjs ignores
 * a flag it does not know and prints text, so `json` is absent and `text` carries the answer. The
 * day wec.aria makes those commands honour `--json`, stdout parses and lands in `json` with no
 * change here. No probe, no flag: the output decides.
 *
 * Profile `nano`: when stdout parses, `text` (the same JSON again) is dropped — the payload goes once.
 *
 * Every call takes the runner's read lane (`read: true`): past BOARD_READ_WAIT_MS it answers
 * `warming` while the run goes on, and concurrent reads share one run (see services/boardCli.ts).
 *
 * Annotated read-only. `status` and `check` do write board.mjs's own history cache under
 * `<git common dir>/aria-board/cache/` (a sha's file list, which never changes) — derived state
 * the board keeps for itself, not a board record.
 */

import { ok } from "@mcp/core";
import { annotations, defineTool, schema, type AnyToolDefinition } from "@mcp/sdk";
import { z } from "zod";

import type { BoardConfig } from "../config/index.js";
import { repoRootGuard, SESSION_ID, sessionUuidGuard } from "../middleware/guards.js";
import { responseProfileSchema } from "../middleware/responseFormatter.js";
import { readUnitFile } from "../services/unitFile.js";
import type { BoardRunner } from "../types/index.js";
import { asFlag, callBoard, flag, WARMING_SENTENCE, positional, SESSION_DESCRIPTION, sessionField, unitId, yesFlag, yesIds } from "./shared.js";

const JSON_FLAG = ["--json"];

/** At profile nano, `json` alone: `text` would repeat it. Every other profile keeps both. */
const nanoJson = (profile: string | undefined): { omitTextWithJson?: true } => (profile === "nano" ? { omitTextWithJson: true } : {});
const SINCE = /^\d{4}-\d{2}-\d{2}([T ][0-9:.]+(Z|[+-]\d{2}:?\d{2})?)?$/u;

export function buildReadTools(config: BoardConfig, run: BoardRunner): readonly AnyToolDefinition[] {
  const guards = [repoRootGuard(config)];

  return [
    defineTool({
      name: "status",
      title: "Board status",
      description:
        "Where is every unit on the board, and what is next (board.mjs status) — or one unit with `unit`. With `unit`, also returns `unitFile`: the RAW checks/board/units/<id>.json — never interpreted; phase, waits and claims are what `text` says. `profile: \"nano\"` without `unit` or `today` (→ --summary): the CLI's short summary (counts, claims, holds, offBoard, dueDiscoveries) instead of the whole board. `today: true` (→ --today): one line per unit with a claim, assign, report or accept in today's working day (04:00–04:00 local) — `by` keeps one session's." + WARMING_SENTENCE,
      annotations: annotations.read(),
      inputSchema: schema.object({
        unit: schema.string("A unit id, e.g. screen--review-intent. Omit for every unit."),
        today: schema.boolean("Only today's activity, one line per unit (→ --today). Not with `unit`."),
        by: schema.string("With today: only what this session id (a lowercase UUID) did (→ --by)."),
        profile: schema.profile()
      }),
      input: z
        .object({
          unit: unitId().optional(),
          today: z.boolean().optional(),
          by: z.string().regex(SESSION_ID, "a lowercase session UUID").optional(),
          profile: responseProfileSchema.optional()
        })
        .strict()
        .refine((a) => !(a.today === true && a.unit !== undefined), { path: ["unit"], message: "today or unit, not both" })
        .refine((a) => a.by === undefined || a.today === true, { path: ["by"], message: "by needs today: true" }),
      guards,
      handler: async (args) => {
        if (args.today === true) return callBoard(run, "status", ["--today", ...flag("by", args.by), ...JSON_FLAG], { parseJson: true, read: true, ...nanoJson(args.profile) });
        // nano with no unit and no today: the CLI's own summary (→ --summary); every other call is the full board.
        const summary = args.profile === "nano" && args.unit === undefined ? ["--summary"] : [];
        const result = await callBoard(run, "status", [...(args.unit === undefined ? [] : [args.unit]), ...summary, ...JSON_FLAG], { parseJson: true, read: true, ...nanoJson(args.profile) });
        if (!result.ok || args.unit === undefined || result.value.ok !== true) return result;
        const unitFile = await readUnitFile(config, args.unit);
        return ok(unitFile === undefined ? result.value : { ...result.value, unitFile });
      }
    }),

    defineTool({
      name: "next",
      title: "Board queue",
      description: "Which unit to pick up next: the horizontal queue in order, and the unit to claim next (board.mjs next)." + WARMING_SENTENCE,
      annotations: annotations.read(),
      inputSchema: schema.object({ profile: schema.profile() }),
      input: z.object({ profile: responseProfileSchema.optional() }).strict(),
      guards,
      handler: async (args) => callBoard(run, "next", JSON_FLAG, { parseJson: true, read: true, ...nanoJson(args.profile) })
    }),

    defineTool({
      name: "left",
      title: "Discoveries left or parked",
      description: "Every discovery left or parked, the due ones first (board.mjs left)." + WARMING_SENTENCE,
      annotations: annotations.read(),
      inputSchema: schema.object({ profile: schema.profile() }),
      input: z.object({ profile: responseProfileSchema.optional() }).strict(),
      guards,
      handler: async (args) => callBoard(run, "left", JSON_FLAG, { parseJson: true, read: true, ...nanoJson(args.profile) })
    }),

    defineTool({
      name: "check",
      title: "Board check",
      description:
        "Every unit file against the rules — what CI runs (board.mjs check). Findings come back as `ok: false` with the listing in `text`; that is a report, not a failure of the tool." + WARMING_SENTENCE,
      annotations: annotations.read(),
      inputSchema: schema.object({ profile: schema.profile() }),
      input: z.object({ profile: responseProfileSchema.optional() }).strict(),
      guards,
      handler: async (args) => callBoard(run, "check", JSON_FLAG, { parseJson: true, read: true, findingsExit: true, ...nanoJson(args.profile) })
    }),

    defineTool({
      name: "assess",
      title: "Weight rubric",
      description:
        "The weight rubric for a kind, and — with `yes` — the weight it recommends (board.mjs assess). `yes: []` means every answer was no." + WARMING_SENTENCE,
      annotations: annotations.read(),
      inputSchema: schema.object(
        {
          kind: schema.enumOf(["screen", "horizontal"], "Unit kind. A family walks every phase and has no rubric."),
          yes: schema.array(schema.string(), "Rubric question ids answered yes. Omit to print the questions only; [] = every answer no.", { maxItems: 20 }),
          profile: schema.profile()
        },
        { required: ["kind"] }
      ),
      input: z.object({ kind: z.enum(["screen", "horizontal"]), yes: yesIds().optional(), profile: responseProfileSchema.optional() }).strict(),
      guards,
      handler: async (args) => callBoard(run, "assess", [...flag("kind", args.kind), ...(args.yes === undefined ? [] : yesFlag(args.yes))], { read: true })
    }),

    defineTool({
      name: "gate",
      title: "Last gate run, split",
      description:
        "The last gate run (checks/.last-gate.json) split into failures naming this unit's files and another session's (board.mjs gate). Runs no gate. `ok: false` means some failure names the unit's files." + WARMING_SENTENCE,
      annotations: annotations.read(),
      inputSchema: schema.object({ unit: schema.string("A unit id."), profile: schema.profile() }, { required: ["unit"] }),
      input: z.object({ unit: unitId(), profile: responseProfileSchema.optional() }).strict(),
      guards,
      handler: async (args) => callBoard(run, "gate", [args.unit, ...JSON_FLAG], { parseJson: true, read: true, findingsExit: true, ...nanoJson(args.profile) })
    }),

    defineTool({
      name: "find",
      title: "Find the owner's words",
      description:
        "Will these owner words pass a gate? Finds the newest message the OWNER wrote, in this repo's transcripts, that contains `words` — prints its --session and --uuid (board.mjs find). Call it before passing the words to a gate tool." + WARMING_SENTENCE,
      annotations: annotations.read(),
      inputSchema: schema.object(
        { words: schema.string("The owner's words, verbatim. Must not start with '-'.", { maxLength: 2000 }), profile: schema.profile() },
        { required: ["words"] }
      ),
      input: z.object({ words: positional(2000), profile: responseProfileSchema.optional() }).strict(),
      guards,
      handler: async (args) => callBoard(run, "find", [args.words], { read: true })
    }),

    defineTool({
      name: "notes",
      title: "Owner notes (read)",
      description:
        "The owner's messages in `session`'s transcript since the unit's phase began, as ## Owner notes rows (board.mjs notes, read form — writes nothing). `notes_write` puts them into the verify file." + WARMING_SENTENCE,
      annotations: annotations.read(),
      inputSchema: schema.object(
        {
          unit: schema.string("A unit id."),
          session: schema.string(SESSION_DESCRIPTION),
          since: schema.string("ISO time to read from; default: when the unit's last phase was done."),
          profile: schema.profile()
        },
        { required: ["unit", "session"] }
      ),
      input: z
        .object({ unit: unitId(), session: sessionField(), since: z.string().regex(SINCE, "an ISO date or time").optional(), profile: responseProfileSchema.optional() })
        .strict(),
      guards: [...guards, sessionUuidGuard()],
      handler: async (args) => callBoard(run, "notes", [args.unit, ...asFlag(args.session), ...flag("since", args.since)], { read: true })
    })
  ];
}

export { SINCE };
