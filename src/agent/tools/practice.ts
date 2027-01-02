/**
 * THE PRACTICE TOOLS (practice sessions, owner design 2026-10-04): the
 * practice agent's ENTIRE toolset — `problem` (pose: terminates the turn;
 * the commitment rides the call's arguments, hidden from the learner UI)
 * and `conclude` (end the problem: normal result, the turn continues so
 * the same reply can speak its closing words, but never pose the next
 * problem: that waits for the learner's go-ahead). The gating law (owner
 * ruling): an agent cannot pose while a problem is active, cannot
 * conclude with nothing active, and cannot pose in the turn that
 * concluded — activeProblemOf is the fold the first two read, the
 * turn-scoped gate the third.
 *
 * Mechanics-only descriptions (the doctrine ruling, 2026-10-04): the tool
 * descriptions carry WHAT to pass and WHAT happens — the theory, the
 * commit-before-pose law, the hint ladder all live in the system prompt
 * (prompts/practice/10-doctrine.md).
 */

import { Type, type Static } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { annotateToolsFor } from "./annotate.ts";
import { canvasWriteToolsFor, type CanvasWriteStore } from "./canvas-write.ts";
import { resolveTargetId } from "../../core/chains.ts";
import { readToolFor } from "./read.ts";
import { lsToolFor } from "./ls.ts";
import { findToolFor } from "./find.ts";
import { grepToolFor } from "./grep.ts";
import { jobTools, type JobToolContext } from "./jobs.ts";
import { documentTools, type DocumentToolDeps } from "./documents.ts";
import { exerciseSpecProblems, INTERACTIVE_FORMATS, type InteractiveFormat } from "../../core/exercise-core.ts";
import { activeProblemOf, unitOf } from "../../core/native-messages.ts";
import type { LhMessage } from "../../core/native-messages.ts";
import { concludeResult, invalidInputResult, problemResult } from "../tool-execute.ts";
import { formatSpecDocs } from "../tools.ts";
import { healEncodedArguments, healToolRecord } from "./heal.ts";


/** The record-reading context the gates need (the plan-tools idiom). */
export interface PracticeToolContext {
	chatId: string;
	chatStore: { getChat(id: string): { messages: LhMessage[]; kind?: string } | null };
	/** The WHOLE-graph node list, read fresh per pose (owner round 9 — the
	 *  mastery-trace contract): targets validate against every proposition,
	 *  not just the session's picks, so pickless sessions and future
	 *  graph-tools poses stay valid. Absent (tests) = no validation. */
	graphNodes?: () => ReadonlyArray<Pick<import("../../core/contracts/graph.ts").GraphNode, "id" | "name">>;
	/** THE RARELY-NEEDED SET (owner round 10, 2026-10-05): the research job
	 *  (keyless). Each absent context (tests) = absent from the registry. */
	jobs?: JobToolContext;
	/** The document library tools (PR I), behind agent.documentTools. */
	documents?: DocumentToolDeps;
	/** The library root the read/ls/find/grep tools are confined to. */
	libraryRoot: string;
	/** Runs before every library tool call (the bundle freshness hook). */
	libraryBeforeAccess?: () => Promise<void>;
	/** The interactive formats switched on (agent.formats). A problem may carry
	 *  a `format` + `spec` only for one of these. */
	formats?: InteractiveFormat[];
	/** This turn may pose canvas problems: the chat's canvas setting AND a
	 *  canvas-capable device (a `problem` with `canvas: true` is refused otherwise). */
	canvas?: boolean;
	/** Arms `annotate` (teacher ink) and `canvas_write` on a canvas turn or when the record holds a drawing. */
	drawingStore?: CanvasWriteStore;
	/** The agent wrote on the open canvas task (the server pushes it to the client). */
	onBoardChanged?: () => void;
}

/** TURN-SCOPED GATE STATE (the BKT incident, 2026-10-05): the gates used
 *  to read the STORED record — but the record freezes at the turn's
 *  write-ahead (persistTurn lands only at turn END), so a mid-turn
 *  conclude → pose pair could never see each other: every conclude
 *  succeeded against the stale record and every following pose died on
 *  "a problem is already active" until the model gave up ("the problem
 *  slot is stuck"). The gate seeds ONCE from the record at construction
 *  (one practiceTools per turn — chat-handler builds the agent per
 *  request, so there is no cross-turn leakage), and the executes flip
 *  this closure — the intra-turn truth the record cannot hold yet. */
export interface PracticeGate {
	problemActive: boolean;
	/** `conclude` ran in THIS turn: the pause law (the next problem waits for
	 *  the learner's go-ahead, which arrives as the next turn) is enforced here,
	 *  not only in the prompt. Turn-scoped like problemActive: a new turn builds
	 *  a new gate, so the next turn's `problem` is unaffected. */
	concludedThisTurn: boolean;
	/** The session is a unit (unitOf): every problem must name its target,
	 *  because untagged practice never reaches the learner model. */
	unit: boolean;
}

/** Seed the turn's gate from the record (result-aware activeProblemOf —
 *  only a cleanly-posed problem counts). */
export function createPracticeGate(ctx: PracticeToolContext): PracticeGate {
	const messages = ctx.chatStore.getChat(ctx.chatId)?.messages ?? [];
	return { problemActive: activeProblemOf(messages) !== null, concludedThisTurn: false, unit: unitOf(messages) !== null };
}

// ─── problem: the pose ───────────────────────────────────────────────────────

export const problemInputObject = Type.Object({
	statement: Type.String({
		description:
			"REQUIRED — the problem as the learner sees it (markdown + LaTeX). Must be self-contained and " +
			"solvable from the session's material. NEVER announces the target proposition.",
	}),
	mode: Type.Union([Type.Literal("recall"), Type.Literal("discrimination"), Type.Literal("composition")], {
		description: "REQUIRED — the demand mode: recall, discrimination, or composition (bare words, no quotes).",
	}),
	target: Type.Optional(
		Type.Array(Type.String(), {
			minItems: 1,
			description:
				"The proposition id(s) this problem exercises, from the session context's [id] list — include when " +
				"the material is in the map; OMIT entirely when it is not (a topic session poses untagged problems). " +
				"Names are normalized to ids at the seam; an unknown proposition is rejected.",
		}),
	),
	modelSolution: Type.String({
		description: "REQUIRED — the full solution, moves in order, committed BEFORE the learner sees the problem. This IS the reveal — conclude shows it verbatim; never re-author it.",
	}),
	format: Type.Optional(
		Type.Union(INTERACTIVE_FORMATS.map((f) => Type.Literal(f)), {
			description:
				"Optional — pose the problem as an interactive exercise in this format (bare word); requires `spec`. " +
				"Omit for a free-text problem.",
		}),
	),
	spec: Type.Optional(
		Type.Object({}, {
			additionalProperties: true,
			description: "The exercise definition including the answer key, per the format's fields. Required with `format`.",
		}),
	),
	canvas: Type.Optional(
		Type.Boolean({
			description:
				"Optional - true opens a drawing canvas for this problem (the learner sketches or works on it and " +
				"submits a drawing with the thinking). Accepted only when the session's canvas is on.",
		}),
	),
});

export type ProblemInput = Static<typeof problemInputObject>;

/** The same call in a unit: `target` is required (the model's schema only; the
 *  type stays the shared one). */
const unitProblemInputObject = Type.Object({
	...problemInputObject.properties,
	target: Type.Array(Type.String(), {
		minItems: 1,
		description:
			"REQUIRED — the proposition id(s) this problem exercises, from the session context's [id] list. " +
			"Names are normalized to ids at the seam; an unknown proposition is rejected.",
	}),
}) as unknown as typeof problemInputObject;

export function problemTool(
	gate: PracticeGate,
	graphNodes?: PracticeToolContext["graphNodes"],
	formats?: PracticeToolContext["formats"],
	canvas = false,
): AgentTool<typeof problemInputObject> {
	return {
		name: "problem",
		label: "problem",
		description:
			"Pose one practice problem. Ends the turn — the learner works in the thinking field; their thinking " +
			"traces and answer commits arrive back as labeled messages. The modelSolution rides this call's " +
			"arguments and stays hidden from the learner until you conclude (conclude shows it verbatim — the " +
			"reveal needs no new field). Only one problem may be active — conclude it before posing the next." +
			(formats && formats.length > 0
				? " Optional interactive form: `format` (bare word: " + formats.join(", ") + ") plus `spec`, both or neither. " +
					"The `spec` fields by format: " + formatSpecDocs(formats)
				: ""),
		parameters: gate.unit ? unitProblemInputObject : problemInputObject,
		executionMode: "sequential",
		prepareArguments: (args: unknown) => {
			const healed = healEncodedArguments(args, problemInputObject);
			// TARGET NORMALIZATION (owner round 9): names silently become ids so
			// the call validates; unresolvable strings pass through for execute
			// to reject. This heals only the copy that is validated: the persisted
			// call keeps what the model wrote, so the learner model resolves names
			// again when it reads the record (`gradedItems` in core/learner.ts).
			// UNTAGGED PROBLEMS (owner round 12): an explicit empty list is
			// the model saying "no targets" — healed AWAY, so the record's
			// canonical form is tagged-or-absent, never [].
			if (!graphNodes) {
				const bare = (healed as { target?: unknown }).target;
				return Array.isArray(bare) && bare.length === 0
					? ({ ...(healed as Record<string, unknown>), target: undefined } as never)
					: (healed as never);
			}
			const target = (healed as { target?: unknown }).target;
			if (!Array.isArray(target) || target.length === 0) {
				return { ...(healed as Record<string, unknown>), target: undefined } as never;
			}
			const list = graphNodes();
			const normalized = target.map((t) =>
				typeof t === "string" ? (resolveTargetId(t, list) ?? t) : t,
			);
			if (normalized.every((t, i) => t === target[i])) return healed as never;
			return { ...(healed as Record<string, unknown>), target: normalized } as never;
		},
		execute: async (_toolCallId, input) => {
			// The pause: a problem already concluded in this turn is not followed by
			// the next one in the same reply. The slot is free, so say what the
			// model must do instead (never "stuck").
			if (gate.concludedThisTurn) {
				return invalidInputResult("problem", [
					"you already concluded a problem in this turn — the next problem is posed only on the learner's go-ahead " +
						"(a Next problem message, or their own words asking for it). Say your closing words and end your turn; " +
						"do not call problem again in this reply",
				]);
			}
			if (gate.problemActive) {
				return invalidInputResult("problem", [
					"a problem is already active — call conclude on it before posing the next one",
				]);
			}
			// TARGET VALIDATION (owner round 9, round 12): against the WHOLE
			// graph, and ONLY when targets are present — absent means an
			// untagged problem (topic sessions, owner round 12), which poses
			// freely. A one-line rejection — the proposition list already
			// sits in the agent's context (the [id] marker); no re-listing.
			// The message teaches the exit: omitting always works.
			if (graphNodes && input.target && input.target.length > 0) {
				const list = graphNodes();
				const unknown = input.target.filter((t) => resolveTargetId(t, list) === null);
				if (unknown.length > 0) {
					return invalidInputResult("problem", [
						`target ${JSON.stringify(unknown)} is not a known proposition — targets must be proposition ids from the session context${gate.unit ? "" : "; if the material is not in the map, omit target entirely"}`,
					]);
				}
			}
			// INTERACTIVE PROBLEMS: `format` and `spec` travel together, the format
			// must be switched on, and the spec must be gradeable.
			if (input.format !== undefined || input.spec !== undefined) {
				const problems: string[] = [];
				if (input.format === undefined || input.spec === undefined) {
					problems.push("format and spec go together - provide both or neither");
				} else if (formats && !formats.includes(input.format)) {
					problems.push(`format "${input.format}" is not enabled - enabled formats: ${formats.join(", ") || "none"}`);
				} else {
					problems.push(...exerciseSpecProblems(input.format, input.spec).map((p) => `spec: ${p}`));
				}
				if (problems.length > 0) return invalidInputResult("problem", problems);
			}
			if (input.canvas === true && !canvas) {
				return invalidInputResult("problem", [
					"canvas is not available for this session - omit canvas (the learner works in the thinking field)",
				]);
			}
			gate.problemActive = true;
			return problemResult();
		},
	};
}

// ─── conclude: the end of a problem ──────────────────────────────────────────

export const concludeInputObject = Type.Object({
	outcome: Type.Union(
		[
			Type.Literal("solved"),
			Type.Literal("solvedWithHints"),
			Type.Literal("movedOn"),
			Type.Literal("surrendered"),
			Type.Literal("dismissed"),
		],
		{ description: "REQUIRED — the outcome: solved, solvedWithHints, movedOn, or surrendered — bare words, no quotes (dismissed is synthesized, never yours)." },
	),
	verdict: Type.String({
		description: "REQUIRED — the plain-language verdict: what was credited, where it broke. On a wrong answer: localize the break, do NOT give the correction.",
	}),
	rung: Type.Union(
		[Type.Literal("R0"), Type.Literal("R1"), Type.Literal("R2"), Type.Literal("R3"), Type.Literal("R4"), Type.Literal("R5"), Type.Null()],
		{ description: "REQUIRED — the hint-ladder rung the problem needed: R0 through R5, or null = no hint was given (bare, no quotes)." },
	),
	missClass: Type.Union(
		[
			Type.Literal("cue"),
			Type.Literal("discrimination"),
			Type.Literal("execution"),
			Type.Literal("careless"),
			Type.Literal("structural"),
			Type.Null(),
		],
		{ description: "REQUIRED — the miss classification: cue, discrimination, execution, careless, or structural — or null = no miss (bare, no quotes)." },
	),
	retest: Type.Boolean({ description: "REQUIRED — true marks the problem for a fresh-surface retest before the session ends." }),
});

export type ConcludeInput = Static<typeof concludeInputObject>;

export function concludeTool(gate: PracticeGate): AgentTool<typeof concludeInputObject> {
	return {
		name: "conclude",
		label: "conclude",
		description:
			"Conclude the active problem: records the outcome + verdict, reveals the committed solution, and frees " +
			"the learner's composer. After the result, say your closing words about the learner's work if useful, then " +
			"END YOUR TURN — no further tool calls. The next problem is NEVER posed here: it waits for the learner's " +
			"explicit go-ahead (a *Next problem* message, or their own words asking for the next one). Between problems, " +
			"answer their questions about the concluded one. Nothing may conclude unless a problem is active.",
		parameters: concludeInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, concludeInputObject) as never,
		executionMode: "sequential",
		execute: async (_toolCallId, _input) => {
			if (!gate.problemActive) {
				return invalidInputResult("conclude", ["no active problem to conclude — pose one first"]);
			}
			gate.problemActive = false;
			gate.concludedThisTurn = true;
			return concludeResult();
		},
	};
}

/** The practice toolset (the practice agent's whole registry). */
export function practiceTools(ctx: PracticeToolContext): Record<string, AgentTool<any>> {
	// ONE gate per turn, shared by both tools — the intra-turn truth.
	const gate = createPracticeGate(ctx);
	// THE RARELY-NEEDED SET (owner round 10): read/ls/find/grep over the
	// library (always — the same read-only set the teacher and
	// prober carry), the research job (available without search
	// keys; demo/visual stay teach-only), and search_documents when the
	// document gate opened. None are toggle-filtered: problem/conclude are the session; these are
	// exceptions the doctrine says to reach for rarely.
	const jobs = ctx.jobs ? jobTools(ctx.jobs) : null;
	// healToolRecord (owner, 2026-10-09 — the whitehead generalization):
	// the standard argument heal over the WHOLE registry. problem/conclude
	// keep their own (target-normalizing) prepareArguments as the composed
	// inner pass; the double heal is idempotent by construction.
	return healToolRecord({
		problem: problemTool(gate, ctx.graphNodes, ctx.formats, ctx.canvas === true),
		conclude: concludeTool(gate),
		read: readToolFor(ctx.libraryRoot, { beforeAccess: ctx.libraryBeforeAccess }),
		ls: lsToolFor(ctx.libraryRoot, { beforeAccess: ctx.libraryBeforeAccess }),
		find: findToolFor(ctx.libraryRoot, { beforeAccess: ctx.libraryBeforeAccess }),
		grep: grepToolFor(ctx.libraryRoot, { beforeAccess: ctx.libraryBeforeAccess }),
		...(jobs?.research ? { research: jobs.research } : {}),
		...(ctx.documents ? documentTools(ctx.documents) : {}),
		...annotateToolsFor(ctx),
		...canvasWriteToolsFor(ctx),
	});
}
