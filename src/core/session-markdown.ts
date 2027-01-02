/**
 * Session → markdown — the ONE formatting engine (owner ruling 2026-09-27).
 *
 * The extractor's view of a teaching session and the future user-facing
 * session export share this engine: a session is rendered as clean,
 * readable markdown — speaker headers, quiz/check-in blocks, tool notes —
 * with optional message-id anchors. Since the submit-schema slim
 * (2026-09-28) propositions no longer report message ids — the extractor
 * renders anchorless and provenance is chat-level — so the anchors today
 * serve only the future user-facing export; `anchors: false` mints the
 * same document without them.
 *
 * Pure core: native messages in (LhMessage), string out. Content parity
 * with the coverage line builder (core/coverage.ts messageViewLines) is
 * deliberate — every message that produces view lines produces a markdown
 * block, in the same order — but the formats are SEPARATE by design
 * (2026-09-27): coverage fingerprints hash the line format and stay stable
 * (no mass re-extraction when presentation changes); markdown is
 * presentation. A failed tool call renders nothing (retry context, not
 * learning evidence); custom markers are invisible, same as the view.
 */

import { CANVAS_WRITE_TOOL, canvasWriteText } from "./notes-canvas.ts";
import { citationsToReadableText, type CitationCheck } from "./citations.ts";
import type { LhMessage } from "./native-messages.ts";
import {
	failedOutputCallIds,
	hintReplyMessages,
	PRACTICE_CONCLUDE_TOOL,
	PRACTICE_PROBLEM_TOOL,
	problemInputForConclude,
	recordCitationCheck,
	SEND_TO_USER_TOOL,
	redundantTextBlocks,
	userFacingTextOf,
	WORK_TOOLS,
	type LhMarkerMessage,
} from "./native-messages.ts";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { stripInternalLabels } from "./internal-labels.ts";
import { annotationMarkPlace, parseAnnotateInput } from "./canvas-core.ts";
import type { QuestionAnswerData } from "./question-core.ts";

/** The practice join context (owner-approved, 2026-10-06 export round):
 *  practice tool RESULTS are acks — the statement, outcome, and verdict
 *  all live in the assistant's call arguments, and the model solution
 *  commits at POSE time. The markdown blocks join them the same way the
 *  view seam folds cards (clean-only: a refused pose's result is errored
 *  and renders nothing before this join is ever reached). */
export interface MarkdownContext {
	messages: ReadonlyArray<LhMessage>;
	/** toolCallId → the call part's name + arguments. */
	calls: Map<string, { name: string; args: Record<string, unknown> | undefined }>;
	failedOutputCalls?: ReadonlySet<string>;
	/** Text blocks that repeat a send_to_user message of their turn (RC4). */
	redundantText?: ReadonlySet<object>;
	/** Assistant messages answering a hint request or a submission: the only
	 *  ones whose mid-text rung labels are stripped (hintReplyMessages). */
	hintReplies?: ReadonlySet<unknown>;
	/** Confirms a learner's tutor citation against this record (core/citations.ts). */
	citationCheck?: CitationCheck;
}

function markdownContext(messages: ReadonlyArray<LhMessage>, chatId?: string): MarkdownContext {
	const calls: MarkdownContext["calls"] = new Map();
	for (const message of messages) {
		if ((message as { role?: string }).role !== "assistant") continue;
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const part of content) {
			const block = part as { type?: string; id?: string; name?: string; arguments?: unknown };
			if (block.type === "toolCall" && typeof block.id === "string") {
				calls.set(block.id, {
					name: typeof block.name === "string" ? block.name : "",
					args: (block.arguments ?? undefined) as Record<string, unknown> | undefined,
				});
			}
		}
	}
	return {
		messages,
		calls,
		failedOutputCalls: failedOutputCallIds(messages),
		redundantText: redundantTextBlocks(messages),
		hintReplies: hintReplyMessages(messages),
		citationCheck: recordCitationCheck(messages, chatId),
	};
}

/** solvedWithHints → "Solved with hints" — the outcome enum reads as prose. */
function outcomeLabel(outcome: string): string {
	const spaced = outcome.replace(/([a-z])([A-Z])/g, (_, lo: string, hi: string) => `${lo} ${hi.toLowerCase()}`);
	return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** What the learner picked: option records carry a label; the oldest records are plain strings. */
function chosenLabels(answers: unknown): string[] {
	if (!Array.isArray(answers)) return [];
	return answers.map((a) => (typeof a === "string" ? a : typeof a?.label === "string" ? a.label : "")).filter(Boolean);
}

/** One tool result's learner-visible outcome, rendered as body lines. */
function toolResultBody(result: ToolResultMessage, ctx?: MarkdownContext): { heading: string; body: string[] } {
	const out = result.details as
		| Partial<{
				questionText: string;
				correct: boolean;
				dontKnow: boolean;
				thinking: string;
				note: string;
				text: string;
				answers: unknown;
				other: string;
				dismissed: boolean;
		  }>
		| undefined;

	// `note` is the field's old name; records keep whichever they were written with.
	const thinking = typeof out?.thinking === "string" ? out.thinking : typeof out?.note === "string" ? out.note : "";

	if (
		result.toolName === "quiz" ||
		result.toolName === "probe" ||
		result.toolName === "explain" ||
		result.toolName === "recall"
	) {
		const heading =
			result.toolName === "quiz"
				? "Quiz"
				: result.toolName === "probe"
					? "Probe"
					: result.toolName === "recall"
						? "Recall"
						: "Recall check"; // explain — the teach free-recall name
		const question = typeof out?.questionText === "string" && out.questionText ? out.questionText : "(no question text)";
		const body = [`**Q:** ${question}`];
		const chosen = chosenLabels(out?.answers);
		if (chosen.length > 0) body.push(`The learner chose: ${chosen.join(", ")}`);
		if (out?.dismissed === true) body.push("The learner skipped this check.");
		else if (out?.dontKnow === true) body.push("The learner did not know.");
		else if (out?.correct === true) body.push("The learner answered correctly.");
		else if (out?.correct === false) body.push("The learner answered incorrectly.");
		else if (typeof out?.text === "string" && out.text.trim()) body.push(`The learner answered in his own words: ${out.text.trim()}`);
		if (thinking) body.push(`*(his thinking: ${thinking})*`);
		return { heading, body };
	}

	if (result.toolName === "exercise" || result.toolName === "assess") {
		const ex = result.details as
			| Partial<QuestionAnswerData>
			| undefined;
		const heading = result.toolName === "exercise" ? "Exercise" : "Assessment exercise";
		const question = typeof ex?.questionText === "string" && ex.questionText ? ex.questionText : "(no question text)";
		const body = [`**Q:** ${question}`];
		if (ex?.dismissed === true) body.push("The learner skipped this exercise.");
		else if (ex?.dontKnow === true) body.push("The learner did not know.");
		else if (ex?.verdict) {
			const v = ex.verdict;
			const help = [
				ex.attempts !== undefined ? `${ex.attempts} ${ex.attempts === 1 ? "attempt" : "attempts"}` : "",
				ex.hintsUsed ? `${ex.hintsUsed} ${ex.hintsUsed === 1 ? "hint" : "hints"}` : "",
				ex.gaveUp === true ? "gave up" : "",
			].filter(Boolean);
			body.push(
				`The learner worked a ${ex.format ?? "structured"} exercise: ${v.earned}/${v.total} (${v.summary})${help.length ? ` - ${help.join(", ")}` : ""}.`,
			);
			if (v.items.length > 0) body.push(v.items.map((i) => `${i.correct ? "\u2713" : "\u2717"} ${i.id}`).join("  "));
		}
		if (thinking) body.push(`*(his thinking: ${thinking})*`);
		return { heading, body };
	}

	if (ctx !== undefined && result.toolName === PRACTICE_PROBLEM_TOOL) {
		const statement = ctx.calls.get(result.toolCallId)?.args?.statement;
		return {
			heading: "Problem",
			body: [typeof statement === "string" && statement.trim() ? statement.trim() : "(no statement)"],
		};
	}

	if (ctx !== undefined && result.toolName === PRACTICE_CONCLUDE_TOOL) {
		const args = ctx.calls.get(result.toolCallId)?.args;
		const outcome = typeof args?.outcome === "string" && args.outcome.trim() ? args.outcome.trim() : "";
		const verdict = typeof args?.verdict === "string" && args.verdict.trim() ? args.verdict.trim() : undefined;
		if (outcome === "dismissed") return { heading: "Concluded", body: ["The learner skipped this problem."] };
		const label = outcome !== "" ? `**${outcomeLabel(outcome)}.**` : "**Concluded.**";
		const body = [verdict !== undefined ? `${label} ${verdict}` : label];
		// The reveal (owner round, 2026-10-05): the solution committed at
		// pose time — the newest cleanly-posed problem before this conclude.
		const input = problemInputForConclude(ctx.messages, result.toolCallId);
		const solution = typeof input?.modelSolution === "string" && input.modelSolution.trim() ? input.modelSolution.trim() : undefined;
		if (solution !== undefined) body.push(`> **Model solution**\n>\n> ${solution.replace(/\n/g, "\n> ")}`);
		return { heading: "Concluded", body };
	}

	// CANVAS TASKS: the pose ack carries nothing - the task lives in the
	// call's arguments (the practice pose's join).
	if (ctx !== undefined && (WORK_TOOLS as readonly string[]).includes(result.toolName)) {
		const question = ctx.calls.get(result.toolCallId)?.args?.question;
		return {
			heading: "Canvas task",
			body: [`**Task:** ${typeof question === "string" && question.trim() ? question.trim() : "(no task text)"}`],
		};
	}

	// ANNOTATE (PR 3): the teacher's marks on the learner's drawing - the
	// call's arguments hold the mark list; the result is an ack.
	if (ctx !== undefined && result.toolName === "annotate") {
		// parseAnnotateInput: the record keeps RAW arguments, healed here as at the boundary.
		const input = parseAnnotateInput(ctx.calls.get(result.toolCallId)?.args);
		const lines = (input?.marks ?? []).map((m) => `- ${m.kind} ${annotationMarkPlace(m)}${m.label?.trim() ? `: ${m.label.trim()}` : ""}`);
		return { heading: "Marked up", body: lines.length > 0 ? [lines.join("\n")] : ["*annotations delivered*"] };
	}

	// CANVAS_WRITE: what the tutor wrote on the canvas, from the call's arguments.
	if (ctx !== undefined && result.toolName === CANVAS_WRITE_TOOL) {
		return { heading: "Written on the canvas", body: [canvasWriteText(ctx.calls.get(result.toolCallId)?.args) ?? "*written*"] };
	}

	if (result.toolName === "ask_user_question") {
		const question = typeof out?.questionText === "string" && out.questionText ? out.questionText : "(no question text)";
		const body = [`**Q:** ${question}`];
		const chosen = [
			...chosenLabels(out?.answers),
			...(typeof out?.other === "string" && out.other.trim() ? [out.other.trim()] : []),
		];
		if (typeof out?.text === "string" && out.text.trim()) body.push(`The learner answered: ${out.text.trim()}`);
		else if (chosen.length > 0) body.push(`The learner chose: ${chosen.join(", ")}`);
		else if (out?.dismissed === true) body.push("The learner skipped this question.");
		if (thinking) body.push(`*(his thinking: ${thinking})*`);
		return { heading: "Question", body };
	}

	// Parity with the line builder: other clean tool results are one line.
	return { heading: "Tool", body: [`*${result.toolName} result delivered*`] };
}

/**
 * ONE message as a markdown block — `null` when the message renders
 * nothing (a failed tool call, a bare marker, an empty text part set).
 * `mid` is the provenance anchor shown when `anchors` is on.
 */
export function messageMarkdown(
	message: LhMessage,
	mid: string,
	anchors = true,
	ctx?: MarkdownContext,
): string | null {
	const role = (message as { role?: string }).role;
	const anchor = anchors ? ` · ${mid}` : "";
	const parts: string[] = [];

	if (role === "user") {
		// A tutor citation reads as a quote, never as its raw link; a message
		// shown alone (no ctx) can only cite itself, so its quotes are unavailable.
		const check = ctx?.citationCheck ?? recordCitationCheck(ctx?.messages ?? [message]);
		for (const text of userFacingTextOf((message as { content: unknown }).content)) {
			parts.push(`### Learner${anchor}\n\n${citationsToReadableText(text, check).trim()}`);
		}
	} else if (role === "assistant") {
		for (const text of userFacingTextOf((message as { content: unknown }).content, ctx?.failedOutputCalls ?? failedOutputCallIds([message]), ctx?.redundantText)) {
			// A block that was only a label strips to nothing: no empty section.
			const body = stripInternalLabels(text, ctx?.hintReplies?.has(message) === true).trim();
			if (body !== "") parts.push(`### Teacher${anchor}\n\n${body}`);
		}
	} else if (role === "toolResult") {
		const result = message as ToolResultMessage;
		if (result.isError || result.toolName === SEND_TO_USER_TOOL) return null; // retry context or output ack, not learning evidence
		const { heading, body } = toolResultBody(result, ctx);
		parts.push(`### ${heading}${anchor}\n\n${body.join("\n\n")}`);
	} else if (role === "custom") {
		// Most markers are invisible, same as the extraction view; the
		// learner's canvas submissions are learning evidence.
		const marker = message as LhMarkerMessage;
		if (marker.customType === "work-submission") {
			const d = marker.details as { text?: unknown; drawingId?: unknown } | null;
			const text = typeof d?.text === "string" ? d.text.trim() : "";
			const drawing = typeof d?.drawingId === "string" ? `![drawing](${d.drawingId})` : "";
			const body = [text, drawing].filter(Boolean).join("\n\n");
			if (body) parts.push(`### Learner submission${anchor}\n\n${body}`);
		}
	}

	return parts.length > 0 ? parts.join("\n\n") : null;
}

/**
 * A whole session (or one extraction BATCH — same engine, subset of
 * messages) as one markdown document. Blocks render in message order;
 * messages that render nothing are skipped silently. The optional title
 * mints the document header (`# <title>`).
 */
export function sessionMarkdown(
	messages: ReadonlyArray<LhMessage>,
	opts: { title?: string; anchors?: boolean; chatId?: string } = {},
): string {
	const blocks: string[] = [];
	if (opts.title !== undefined && opts.title.length > 0) blocks.push(`# ${opts.title}`);
	const ctx = markdownContext(messages, opts.chatId);
	for (const message of messages) {
		const block = messageMarkdown(message, (message as { id?: string }).id ?? "", opts.anchors ?? true, ctx);
		if (block !== null) blocks.push(block);
	}
	return blocks.join("\n\n");
}
