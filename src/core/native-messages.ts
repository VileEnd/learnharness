/**
 * THE NATIVE MESSAGE RECORD (Wave B, owner-approved 2026-09-26): chat
 * records store pi's own message shapes — the exact history the agent
 * loop builds — instead of AI-SDK UIMessages. Provider, model, usage,
 * stopReason, and thinking signatures are stamped by pi itself; replay is
 * `state.messages = record.messages` + `continue()` — the record IS the
 * agent state.
 *
 * WHY pi MESSAGES LACK OUR `id`: pi's session format gives every ENTRY an
 * id, never the message. This app needs a per-message id for client
 * identity (React keys, append-only adoption, the continuation seam), so
 * every record message carries ONE extra field — `id` — alongside the
 * native shape. `toLlmMessages` strips it at the wire: the provider never
 * sees it (verified single site, below).
 *
 * UI-ONLY CONTENT (owner ruling, fork 1 + the plan's custom-message
 * taxonomy): the probe→teach handoff, sub-agent steers,
 * and plan blocks are LhMarkerMessage — this app's declaration-merged
 * member of pi-agent-core's CustomAgentMessages extension point, shaped
 * exactly like pi's own CustomMessage ({role:"custom", customType,
 * content, display, details}). ONE seam — toLlmMessages, wired as the
 * agent's convertToLlm — owns every model-facing decision: markers
 * flatten to their canonical user text (single-sourced in
 * core/contracts), plan blocks are UI-only and filtered, and dangling
 * tool calls (an aborted turn) get the interrupted-result synthesis the
 * provider protocol demands.
 *
 * Answers (fork 1, owner 2026-09-26): the learner's answer IS the tool
 * call's ToolResultMessage — appended natively at answer time. The
 * synthetic "question posed" placeholder is an in-memory loop device
 * (Wave A's terminate) and is never persisted: the record ends at the
 * unanswered call in the pose→answer window, where no turn can run (the
 * question gate holds steers; a POST would 409).
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { QUESTION_TOOLS, type PendingQuestion } from "./pending.ts";
import {
	CONCLUDE_ACK_TEXT,
	HANDOFF_TEXT,
	NEXT_PROBLEM_TEXT,
	THINKING_LABEL,
} from "./contracts/chat.ts";
import { compactAnswerForModel, type QuestionAnswerData } from "./question-core.ts";
import type { ExerciseVerdict, InteractiveFormat } from "./exercise-core.ts";
import { activeCompactionOf, keptIndexFor } from "./compaction.ts";
import { isHintScopedInput, stripInternalLabels } from "./internal-labels.ts";
import { CANVAS_WRITE_TOOL, canvasWriteText } from "./notes-canvas.ts";
import { drawingRefOf, parseAnnotateInput, submittedDrawingIds, succeededCallIds, type AnnotationMark } from "./canvas-core.ts";
import { citationCheck, expandCitationsForModel, type CitationCheck, type CitationSourceLookup } from "./citations.ts";
import { attachmentsOf, attachmentTextNote, normaliseAttachmentRef, type AttachmentRef } from "./attachments.ts";

/** The hard-invariant wording for an aborted turn's unanswered calls —
 *  carried over verbatim from the pre-native era so the model's view
 *  never drifted. */
export const INTERRUPTED_TEXT =
	"The question was interrupted — the learner never answered; continue without holding a result for it.";

// ─── The record's message type ───────────────────────────────────────────────

/**
 * The app's custom message (declaration-merged into pi-agent-core's
 * CustomAgentMessages below). Shaped like pi's own CustomMessage —
 * `content` is the MODEL-facing text (single-sourced in core/contracts,
 * never fake human speech), `details` is the UI payload (never
 * model-visible), `display` marks messages the UI renders (our projection
 * keys rendering on customType; the flag documents intent).
 */
export interface LhMarkerMessage {
	/** Record identity (pi messages carry no id — see the file header). */
	id: string;
	role: "custom";
	customType:
		| "graph-context"
		| "probe-handoff"
		| "subagent-steer"
		| "subagent-abort"
		| "plan-block"
		| "practice-thinking"
		| "practice-next"
		| "problem-dismissed"
		| "work-submission"
		| "work-dismissed"
		| "hint-request"
		| "turn-nudge"
		| "compaction";
	/** The model-facing text ("" for plan blocks — UI-only). */
	content: string;
	display: boolean;
	/** The UI payload — per-customType, never model-visible. */
	details: unknown;
	timestamp: number;
}

declare module "@earendil-works/pi-agent-core" {
	interface CustomAgentMessages {
		lhMarker: LhMarkerMessage;
	}
}

/** A record message: a native pi message (or our marker) plus the record id. */
export type LhMessage = (LhUserMessage | AssistantMessage | ToolResultMessage | LhMarkerMessage) & { id: string };

/** A learner's user message: pi's native shape plus, when the learner attached images or drawings, their
 *  references (core/attachments.ts). Like `id`, the field never reaches the wire as-is: toLlmMessages turns it into
 *  the model's view of the attachments. */
export type LhUserMessage = UserMessage & { attachments?: AttachmentRef[] };

/** A record message list is assignable to the agent's context — that IS
 *  the replay (ui-stream/chat-handler assign it to initialState.messages). */
export function asAgentMessages(messages: readonly LhMessage[]): AgentMessage[] {
	return messages as unknown as AgentMessage[];
}

// ─── explicit learner-facing output ─────────────────────────────────────────

export const SEND_TO_USER_TOOL = "send_to_user";

/** Read the output tool's message without changing the native call. Also
 * accepts partial arguments while streaming; malformed/empty inputs carry
 * no prose. This projection is independent of the currently selected model. */
export function sendToUserText(block: unknown): string | undefined {
	if (!block || typeof block !== "object") return undefined;
	const call = block as { type?: unknown; name?: unknown; arguments?: unknown };
	if (call.type !== "toolCall" || call.name !== SEND_TO_USER_TOOL) return undefined;
	if (!call.arguments || typeof call.arguments !== "object") return undefined;
	const message = (call.arguments as { message?: unknown }).message;
	return typeof message === "string" && message.trim() ? message : undefined;
}

/** Learner-facing prose, in content order. Only the explicit output tool
 * joins ordinary text here — thinking and all other tool inputs stay out.
 * Shared by coverage/extraction and Markdown; native history stays intact. */
export function userFacingTextOf(
	content: unknown,
	failedOutputCalls?: ReadonlySet<string>,
	redundant?: ReadonlySet<object>,
): string[] {
	if (typeof content === "string") return content.trim() ? [content] : [];
	if (!Array.isArray(content)) return [];
	const out: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		if (block.type === "toolCall" && failedOutputCalls?.has(block.id)) continue;
		if (redundant?.has(block)) continue;
		const text = block.type === "text" ? block.text : sendToUserText(block);
		if (typeof text === "string" && text.trim()) out.push(text);
	}
	return out;
}

/** Normalized-token overlap, measured against the LONGER of the two token
 *  sets, at or above which an ordinary text block is a repeat of a
 *  send_to_user message of the same turn. */
export const DUPLICATE_TEXT_OVERLAP = 0.8;
/** Texts shorter than this many tokens are never judged a duplicate: a short
 *  meta line ("I marked up your sketch") stays visible (over-hiding is worse). */
const DUPLICATE_MIN_TOKENS = 5;

function tokenSetOf(text: string): Set<string> {
	return new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
}

/** RC4 (cross-model robustness): within ONE turn (the span between two input
 *  boundaries) that used a send_to_user call, an ordinary text block that
 *  substantially repeats a send_to_user message (shared tokens >=
 *  DUPLICATE_TEXT_OVERLAP of the LONGER token set, so neither a long text
 *  beside a short message nor a short line beside a long message is ever a
 *  repeat) is redundant for DISPLAY. A turn
 *  with no (successful) send_to_user hides nothing: that is the #102 safety
 *  net. Returns the redundant text blocks by identity. Consumers that render
 *  to the learner (projectView, hintsFor, session markdown) skip them;
 *  coverage/extraction deliberately still counts BOTH (they read
 *  userFacingTextOf without this set: counting a repeat twice only brings an
 *  extraction chunk slightly earlier and never loses teaching). */
export function redundantTextBlocks(messages: readonly unknown[]): ReadonlySet<object> {
	const all = messages as readonly LhMessage[];
	const out = new Set<object>();
	if (!all.some((m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((b) => b.type === "toolCall" && b.name === SEND_TO_USER_TOOL))) return out;
	const failed = failedOutputCallIds(all);
	let start = 0;
	const flush = (end: number) => {
		const sent: Set<string>[] = [];
		const texts: Array<{ block: object; tokens: Set<string> }> = [];
		for (let i = start; i < end; i++) {
			const m = all[i]!;
			if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
			for (const block of m.content) {
				if (block.type === "toolCall") {
					const t = failed.has(block.id) ? undefined : sendToUserText(block);
					if (t !== undefined) sent.push(tokenSetOf(t));
				} else if (block.type === "text") {
					texts.push({ block, tokens: tokenSetOf(block.text) });
				}
			}
		}
		if (sent.length === 0) return;
		for (const { block, tokens } of texts) {
			if (tokens.size < DUPLICATE_MIN_TOKENS) continue;
			for (const s of sent) {
				// Measured against the LONGER token set: the text's own tokens must
				// be >= 0.8 shared (so a long teaching text next to a short message
				// stays) AND so must the message's (so a short line whose words all
				// occur in a long message stays). Together this bounds the size
				// ratio to [0.8, 1.25]: only a near-restatement is a repeat.
				const longer = Math.max(tokens.size, s.size);
				let common = 0;
				for (const t of tokens) if (s.has(t)) common++;
				if (common / longer >= DUPLICATE_TEXT_OVERLAP) {
					out.add(block);
					break;
				}
			}
		}
	};
	for (let i = 0; i < all.length; i++) {
		if (isInputBoundary(all[i])) {
			flush(i);
			start = i + 1;
		}
	}
	flush(all.length);
	return out;
}

/** Failed output calls remain retry context, not delivered teaching.
 * Truncated calls can have valid-looking partial arguments. Failed/aborted
 * generations do not execute their calls at all, so may have no result. */
export function failedOutputCallIds(messages: readonly LhMessage[]): ReadonlySet<string> {
	const failed = new Set<string>();
	for (const message of messages) {
		if (message.role === "toolResult" && message.toolName === SEND_TO_USER_TOOL && message.isError) {
			failed.add(message.toolCallId);
		} else if (message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted")) {
			for (const block of message.content) {
				if (block.type === "toolCall" && block.name === SEND_TO_USER_TOOL) failed.add(block.id);
			}
		}
	}
	return failed;
}

/** THE learner/model-facing input boundary, named once: a user message, any
 *  marker except the UI-only plan-block (the learner's own markers, a job's
 *  steer/abort, the probe handoff, graph context, compaction), or a clean
 *  question answer (a non-error QUESTION_TOOLS result). A refused check's
 *  error result is not one. Shared by the teach-phase guard
 *  (visibleTeachingSinceLastInput), the hint window (hintsFor) and the canvas
 *  workspace's pending-hint check, so they never disagree on what "since the
 *  last input" means. */
export function isInputBoundary(message: unknown): boolean {
	if (!message || typeof message !== "object") return false;
	const m = message as { role?: unknown; customType?: unknown; isError?: unknown; toolName?: unknown };
	if (m.role === "user") return true;
	if (m.role === "custom") return m.customType !== "plan-block";
	return m.role === "toolResult" && m.isError !== true && (QUESTION_TOOLS as readonly unknown[]).includes(m.toolName);
}

/** The assistant messages that answer a hint request or a submission: the
 *  last input boundary before them is hint-scoped (isHintScopedInput). The
 *  read seams strip mid-text rung labels from these replies only. Derived at
 *  read time from record order; the set holds the given message objects. */
export function hintReplyMessages(messages: readonly unknown[]): ReadonlySet<unknown> {
	const out = new Set<unknown>();
	let scoped = false;
	for (const m of messages) {
		if (isInputBoundary(m)) scoped = isHintScopedInput(m);
		else if (scoped && (m as { role?: unknown } | null)?.role === "assistant") out.add(m);
	}
	return out;
}

/** Non-whitespace characters of ordinary prose that count as teaching. */
export const VISIBLE_TEACHING_MIN_CHARS = 200;

/** TEACH-PHASE GUARD predicate: did visible teaching reach the learner since
 *  his last input? Scans `messages` then `pendingTurnMessages` (the in-flight
 *  turn) backwards to the last user message, answer result (a non-error
 *  question-tool result) or model-facing marker (isInputBoundary). Teaching =
 *  a text block of at least VISIBLE_TEACHING_MIN_CHARS non-whitespace
 *  characters, or a send_to_user call that did not fail. */
export function visibleTeachingSinceLastInput(
	messages: readonly unknown[],
	pendingTurnMessages: readonly unknown[] = [],
	minChars = VISIBLE_TEACHING_MIN_CHARS,
): boolean {
	const since = sinceLastInput([...messages, ...pendingTurnMessages] as LhMessage[]).since;
	const failed = failedOutputCallIds(since);
	for (const m of since) {
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const block of m.content) {
			if (block.type === "text" && solidLength(block.text) >= minChars) return true;
			if (block.type === "toolCall" && sendToUserText(block) !== undefined && !failed.has(block.id)) return true;
		}
	}
	return false;
}

/** The learner's latest input (isInputBoundary) and the messages after it. */
function sinceLastInput(messages: readonly LhMessage[]): { input: LhMessage | undefined; since: readonly LhMessage[] } {
	const at = messages.findLastIndex((m) => isInputBoundary(m));
	return { input: messages[at], since: messages.slice(at + 1) };
}

const solidLength = (text: string): number => text.replace(/\s/g, "").length;

/** A check with less prose than this before it arrives open: there is no reading to protect. */
export const READING_MIN_CHARS = 600;

/** Non-whitespace characters of prose delivered to the learner since their last input. */
export function readingLengthSinceLastInput(messages: readonly LhMessage[]): number {
	const { since } = sinceLastInput(messages);
	const failed = failedOutputCallIds(since);
	let length = 0;
	for (const m of since) {
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const block of m.content) {
			if (block.type === "text") length += solidLength(block.text);
			else if (block.type === "toolCall" && !failed.has(block.id)) length += solidLength(sendToUserText(block) ?? "");
		}
	}
	return length;
}

/** Is the learner's latest input an answer that missed? Quiz and exercise answers carry their own
 *  verdict; an answer in the learner's own words missed once a `grade` since then says so. */
export function followsMiss(messages: readonly LhMessage[]): boolean {
	const { input, since } = sinceLastInput(messages);
	if (input?.role !== "toolResult") return false;
	const answer = input.details as { dismissed?: unknown; dontKnow?: unknown; correct?: unknown } | null | undefined;
	if (!answer || answer.dismissed === true) return false;
	if (answer.dontKnow === true || answer.correct === false) return true;
	return since.some(
		(m) =>
			m.role === "assistant" &&
			m.content.some((b) => {
				if (b.type !== "toolCall" || b.name !== "grade") return false;
				const args = b.arguments as { question?: unknown; grade?: unknown } | undefined;
				return args?.question === input.toolCallId && args.grade !== "correct";
			}),
	);
}

// ─── id minting ──────────────────────────────────────────────────────────────

/** The app-wide message id shape (same as the UIMessage-era mint). */
export function newMessageId(): string {
	return `msg_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
}

// ─── constructors (the input-event → native append mapping lives in
//     core/input-events.ts; steers in core/contracts/jobs.ts) ─────────────────

/** A learner-authored user message (text input, verdict note). */
export function newUserMessage(text: string, attachments: readonly AttachmentRef[] = []): LhMessage & LhUserMessage {
	return {
		id: newMessageId(),
		role: "user",
		content: text,
		...(attachments.length > 0 ? { attachments: attachments.map(normaliseAttachmentRef) } : {}),
		timestamp: Date.now(),
	};
}

/** A steered user message (mid-turn composer steering, owner 2026-10-03):
 *  a plain user message with the CLIENT-minted steer id — the same object
 *  rides agent.steer(), the live stream's message events, and the settled
 *  record, so the optimistic queued indicator and the transcript card
 *  upsert by one identity. */
export function newUserSteer(text: string, id: string): LhMessage & UserMessage {
	return { id, role: "user", content: text, timestamp: Date.now() };
}

/** The learner's answer — the question call's tool result (fork 1).
 *  TWO AUDIENCES (owner, tool-result diet 2026-10-02): the MODEL sees the
 *  compact learner-only record (compactAnswerForModel — the call's own
 *  arguments already carry the question/options/explanation/commitment;
 *  restating them doubled every answer's tokens), while `details` keeps
 *  the FULL graded QuestionAnswerData for the record and the UI. */
export function newAnswerResult(
	toolCallId: string,
	toolName: string,
	answer: unknown,
): LhMessage & ToolResultMessage {
	const compact = compactAnswerForModel(answer as QuestionAnswerData);
	// A free-text answer is graded by the model, and `grade` takes the call's id,
	// which a model is told nowhere else.
	const gradable = compact.kind === "explain" && compact.dismissed !== true;
	return {
		id: newMessageId(),
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text: JSON.stringify(gradable ? { toolCallId, ...compact } : compact) }],
		// 0.87.1 narrowed ToolResultMessage.details to JsonRepresentation —
		// our payloads are JSON-safe answer structures, so the cast is honest.
		details: answer as ToolResultMessage["details"],
		isError: false,
		timestamp: Date.now(),
	};
}

/** The probe→teach handoff wake: scaffolding, not speech — the model reads
 *  HANDOFF_TEXT, the UI renders the quiet system line. */
export function newHandoffMessage(chatId: string): LhMarkerMessage {
	return {
		id: `steer_probe_${chatId}`,
		role: "custom",
		customType: "probe-handoff",
		content: HANDOFF_TEXT,
		display: true,
		details: { chatId },
		timestamp: Date.now(),
	};
}

/** The plan presentation block: pure UI history (a frozen snapshot), no
 *  model face — toLlmMessages filters it. `planCallId` keys idempotent
 *  emission (one block per successful plan_init call). */
export function newPlanBlockMessage(
	planCallId: string,
	block: unknown,
): LhMarkerMessage {
	return {
		id: `pb_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`,
		role: "custom",
		customType: "plan-block",
		content: "",
		display: true,
		details: { planCallId, block },
		timestamp: Date.now(),
	};
}

// ─── practice sessions (owner, 2026-10-04) ───────────────────────────────────

/** The practice agent's two tools (the conclude-before-next-problem gate's
 *  vocabulary — the tool-execute layer owns the tools themselves). */
export const PRACTICE_PROBLEM_TOOL = "problem";
export const PRACTICE_CONCLUDE_TOOL = "conclude";

/** One picked proposition of the graph-context marker (the learner's map
 *  pick — name + statement as the learner SAW them at pick time). */
export interface GraphContextPick {
	id: string;
	name: string;
	statement: string;
}

/** What makes a practice session a UNIT: the module it was chosen from (its
 *  settings id) and which of its concepts the learner has never worked on. */
export interface UnitMark {
	module: string;
	new: string[];
}

/** The session's map context (owner, 2026-10-04): a SEPARATE custom
 *  message BEFORE the learner's first user message — the picked
 *  propositions plus the reasoning chains among them (pre-formatted
 *  lines, formatChainLine shape). The model reads `content` (flattened
 *  to a user message by toLlmMessages like every marker); `details`
 *  feeds the transcript's collapsible GraphContextCard. No more seed
 *  text glued into the first prompt. */
export function newGraphContextMessage(picks: readonly GraphContextPick[], chains: readonly string[], unit?: UnitMark): LhMarkerMessage {
	// IDS FIRST (owner round 9, 2026-10-05 — the mastery-trace contract):
	// each proposition is introduced ONCE with its id, name, and statement;
	// the problem tool's `target` field takes these ids (names normalize to
	// ids at the seam). Chains below stay NAMES — they are comprehension
	// context, not tags; names read, ids reference.
	const lines = [
		// PREAMBLE LAW (owner, 2026-10-10): custom markers flatten to
		// USER-role messages on the wire (toLlmMessages) — this text arrives
		// in the learner's voice channel, so it must not read like a system
		// broadcast. The bracket convention (NEXT_PROBLEM_TEXT's kin) marks
		// it honestly as injected session context, not learner speech.
		"[Session context] — picked from the learner's knowledge map when starting this session:",
		"",
		"Propositions (id — name: statement; the problem tool's target field uses these ids):",
		// "(new)" is what the practice prompt's "New concepts" rule reads.
		...picks.map((p) => `- [${p.id}] ${unit?.new.includes(p.id) ? "(new) " : ""}${p.name}: ${p.statement}`),
	];
	if (chains.length > 0) {
		lines.push("", "Reasoning chains among them (premises → conclusion):", ...chains.map((c) => `- ${c}`));
	}
	return {
		id: newMessageId(),
		role: "custom",
		customType: "graph-context",
		content: lines.join("\n"),
		display: true,
		details: { propositions: picks, chains, ...(unit ? { unit } : {}) },
		timestamp: Date.now(),
	};
}

/** The unit a record is, read from its graph-context marker (message[0]);
 *  null for every other session. */
export function unitOf(
	messages: readonly LhMessage[],
): { mark: UnitMark; concepts: GraphContextPick[]; startedAt: number } | null {
	const first = messages[0] as LhMarkerMessage | undefined;
	if (first?.role !== "custom" || first.customType !== "graph-context") return null;
	const details = first.details as { propositions?: GraphContextPick[]; unit?: UnitMark } | undefined;
	if (!details?.unit) return null;
	return { mark: details.unit, concepts: details.propositions ?? [], startedAt: first.timestamp };
}

/** The learner's thinking submission (ONE send lane, owner round
 *  2026-10-05): the register is no longer declared by a button — the
 *  model READS the text to tell working traces from claimed answers. The
 *  content label is the single "Your thinking"; `details` keeps the raw
 *  payload for the transcript card. One problem may carry many
 *  submissions. */
export function newThinkingMessage(
	problemCallId: string,
	text: string,
	extra: { attempt?: ThinkingAttempt; drawingId?: string; attachments?: readonly AttachmentRef[] } = {},
): LhMarkerMessage {
	const { attempt, drawingId } = extra;
	const attachments = (extra.attachments ?? []).map(normaliseAttachmentRef);
	return {
		id: newMessageId(),
		role: "custom",
		customType: "practice-thinking",
		content: `${THINKING_LABEL}:\n${text}${drawingId ? `\n[drawing ${drawingId}]` : ""}${attempt ? `\n\n${attemptMarks(attempt.verdict)}` : ""}`,
		display: true,
		details: {
			problemCallId,
			text,
			...(attempt ? { attempt } : {}),
			...(drawingId ? { drawingId } : {}),
			...(attachments.length > 0 ? { attachments } : {}),
		},
		timestamp: Date.now(),
	};
}

/** The graded Check a thinking submission rides with (interactive practice
 *  problems). The verdict stored here is marks-only: the expected values
 *  stay out of the record until `conclude` reveals the solution. */
export interface ThinkingAttempt {
	format: InteractiveFormat;
	response: unknown;
	verdict: ExerciseVerdict;
}

/** The model-facing marks of an attempt: the summary and a per-item
 *  tick/cross list. Never the expected values. */
function attemptMarks(verdict: ExerciseVerdict): string {
	const items = verdict.items.map((i) => `${i.correct ? "\u2713" : "\u2717"} ${i.id}`).join("\n");
	return `Attempt: ${verdict.summary}${items ? `\n${items}` : ""}`;
}

/** The learner's explicit move-on signal (owner round 16): appended by
 *  the next input (the composer band's chip, or Enter on an empty
 *  composer during the between-problems pause). The content is the
 *  single-sourced NEXT_PROBLEM_TEXT — the model's unambiguous go-ahead;
 *  the transcript renders its own compact line off the marker (never
 *  the content). */
export function newNextMessage(): LhMarkerMessage {
	return {
		id: newMessageId(),
		role: "custom",
		customType: "practice-next",
		content: NEXT_PROBLEM_TEXT,
		display: true,
		details: {},
		timestamp: Date.now(),
	};
}

/** The problem-dismissal marker (ask-style discard, owner 2026-10-04):
 *  UI-ONLY — toLlmMessages filters it. The model's face arrives later, at
 *  the user's next input, as the synthesized conclude pair
 *  (concludedByDismissalPair below) — the agent sees the dismissal as a
 *  conclude call it "made" with outcome "dismissed", so the slot-freed
 *  state and the dismissal read through the one vocabulary it owns. */
export function newProblemDismissedMarker(problemCallId: string): LhMarkerMessage {
	return {
		id: newMessageId(),
		role: "custom",
		customType: "problem-dismissed",
		content: "",
		display: true,
		details: { problemCallId },
		timestamp: Date.now(),
	};
}

/** The dismissal's deferred conclude (owner ruling 2026-10-04): the pair
 *  prepended to the user's NEXT input — a synthetic assistant message
 *  carrying a conclude call (outcome "dismissed") plus its ack result, so
 *  both the record and the model context read the problem as concluded
 *  by dismissal, slot freed. Pure; ids are deterministic off the problem
 *  call id (idempotent shape — the pending-dismissal gate guarantees the
 *  pair appends at most once per marker). */
export function concludedByDismissalPair(
	problemCallId: string,
): [LhMessage & AssistantMessage, LhMessage & ToolResultMessage] {
	const callId = `call_conc_${problemCallId}`;
	const now = Date.now();
	// The stamps are placeholders by design: history serialization reads
	// ONLY the content blocks (verified in pi-ai's converters), and the
	// app's money channel is the parallel turns log, never message
	// objects — so "synthetic" never corrupts a wire view or a cost fold.
	const syntheticStamps = {
		api: "faux",
		provider: "synthetic",
		model: "synthetic-conclude",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
	} as const;
	return [
		{
			id: newMessageId(),
			role: "assistant",
			content: [{ type: "toolCall", id: callId, name: PRACTICE_CONCLUDE_TOOL, arguments: { outcome: "dismissed" } }],
			timestamp: now,
			...syntheticStamps,
		},
		{
			id: newMessageId(),
			role: "toolResult",
			toolCallId: callId,
			toolName: PRACTICE_CONCLUDE_TOOL,
			content: [{ type: "text", text: CONCLUDE_ACK_TEXT }],
			details: { outcome: "dismissed", problemCallId },
			isError: false,
			timestamp: now,
		},
	];
}

// ─── the canvas task (work / sketch) ─────────────────────────────────────────

/** The two canvas-task tools: `work` (teacher) and `sketch` (prober). One
 *  canvas task is open at a time; submissions are markers, `grade` or a
 *  dismissal closes it. */
export const WORK_TOOLS = ["work", "sketch"] as const;
/** Every tool that hands the learner something to do and ends the turn: a question, a canvas task, a practice problem. */
export const POSE_TOOLS: readonly string[] = [...QUESTION_TOOLS, ...WORK_TOOLS, PRACTICE_PROBLEM_TOOL];

/** The model-facing line naming the task a submission belongs to: `grade`
 *  closes a canvas task only by its exact call id, so every submission
 *  repeats it. */
export function workTaskLine(workCallId: string): string {
	return `[canvas task ${workCallId} — grade it with question "${workCallId}"]`;
}

/** The learner's submission on the open canvas task: the same "Your
 *  thinking" label as a practice submission, plus a `[drawing <id>]` line
 *  when a drawing rides along and the task line (workTaskLine). `details`
 *  keeps the raw payload for the transcript card. */
export function newWorkSubmission(workCallId: string, text: string, drawingId?: string): LhMarkerMessage {
	return {
		id: newMessageId(),
		role: "custom",
		customType: "work-submission",
		content: `${THINKING_LABEL}:\n${text}${drawingId ? `\n[drawing ${drawingId}]` : ""}\n${workTaskLine(workCallId)}`,
		display: true,
		details: { workCallId, text, ...(drawingId ? { drawingId } : {}) },
		timestamp: Date.now(),
	};
}

/** What the model reads when the learner discards the open canvas task. */
export const WORK_DISMISSED_TEXT = "The learner dismissed the open canvas task without finishing it.";

/** The canvas-task dismissal (ask-style discard): closes the task and
 *  pauses the session (endsInDismissal); wakes nothing. */
export function newWorkDismissedMarker(workCallId: string): LhMarkerMessage {
	return {
		id: newMessageId(),
		role: "custom",
		customType: "work-dismissed",
		content: WORK_DISMISSED_TEXT,
		display: true,
		details: { workCallId },
		timestamp: Date.now(),
	};
}

/** The model-facing text of a LEGACY hint request (records written before the numbered marker keep it). */
export const HINT_REQUEST_TEXT = "Hint, please — give the next rung only.";

/** The model-facing text of hint request `n` for one task: the number is the rung (never skip rungs). */
export function hintRequestText(n: number): string {
	return `Hint request ${n} for this task — give the next, smallest hint only.`;
}

/** The number the next hint request for `callId` takes: earlier hint-requests for it, plus one. Derived from
 *  the record at creation time, never stored apart; old unnumbered markers count too. */
export function nextHintNumber(messages: readonly unknown[], callId: string): number {
	let n = 0;
	for (const m of messages as readonly LhMessage[]) {
		if (m.role !== "custom" || m.customType !== "hint-request") continue;
		if ((m.details as { callId?: unknown } | null)?.callId === callId) n++;
	}
	return n + 1;
}

/** The learner asked for the next rung of help on the active canvas task or
 *  practice problem. `n` numbers the request for that task; omitted = the legacy unnumbered text. A hint
 *  from the open canvas carries his "Your thinking" draft (`text`) and a snapshot of the canvas
 *  (`drawingId`): both ride the content like a work submission's, and `details` keeps them raw. */
export function newHintRequest(callId: string, n?: number, sent: { drawingId?: string; text?: string } = {}): LhMarkerMessage {
	const { drawingId, text } = sent;
	return {
		id: newMessageId(),
		role: "custom",
		customType: "hint-request",
		content: `${n === undefined ? HINT_REQUEST_TEXT : hintRequestText(n)}${text ? `\nYour thinking so far:\n${text}` : ""}${drawingId ? `\n[drawing ${drawingId}]` : ""}`,
		display: true,
		details: { callId, ...(n === undefined ? {} : { n }), ...(drawingId ? { drawingId } : {}), ...(text ? { text } : {}) },
		timestamp: Date.now(),
	};
}

/** The hints of one canvas task / practice problem: per `hint-request` marker for `callId`, in order, the
 *  learner-facing text (plain text or a clean send_to_user) of the assistant messages up to the next input
 *  boundary (isInputBoundary: a user message, any model-facing marker, including a job's steer, or a clean
 *  question answer), so a wake turn's job commentary never joins a hint. `text: null` = no reply text (yet):
 *  pending, or errored/aborted with nothing delivered. `onCanvas` is what the reply wrote on the canvas
 *  (canvas_write), absent when it wrote nothing. Derived at read time, never stored. */
export function hintsFor(messages: readonly unknown[], callId: string): { requestId: string; text: string | null; onCanvas?: string }[] {
	const all = messages as readonly LhMessage[];
	const failed = failedOutputCallIds(all);
	const redundant = redundantTextBlocks(all);
	const ok = succeededCallIds(all);
	const out: { requestId: string; text: string | null; onCanvas?: string }[] = [];
	for (let i = 0; i < all.length; i++) {
		const m = all[i]!;
		if (m.role !== "custom" || m.customType !== "hint-request") continue;
		if ((m.details as { callId?: unknown } | null)?.callId !== callId) continue;
		const parts: string[] = [];
		const written: string[] = [];
		for (let j = i + 1; j < all.length; j++) {
			const n = all[j]!;
			if (isInputBoundary(n)) break;
			if (n.role !== "assistant") continue;
			parts.push(...userFacingTextOf(n.content, failed, redundant).map((t) => stripInternalLabels(t, true)).filter((t) => t.trim() !== ""));
			for (const block of n.content) {
				if (block.type !== "toolCall" || block.name !== CANVAS_WRITE_TOOL || !ok.has(block.id)) continue;
				const text = canvasWriteText(block.arguments);
				if (text) written.push(text);
			}
		}
		out.push({ requestId: m.id, text: parts.length > 0 ? parts.join("\n\n") : null, ...(written.length > 0 ? { onCanvas: written.join("\n\n") } : {}) });
	}
	return out;
}

/** The marks the live canvas shows for one task: those of the NEWEST marking turn. Walks the record forward
 *  over successful annotate calls (read through parseAnnotateInput, as annotationsOf) on one of the task's
 *  drawings (submittedDrawingIds); a turn is the span between input boundaries (isInputBoundary). A call in
 *  the same turn on the same drawing as the current pick adds its marks; any other replaces the pick. So
 *  repeated hints on an unchanged canvas (one content-addressed id) show only the newest marks, and an
 *  undo back to an earlier drawing shows that drawing. Null until the teacher marks. */
export function latestTaskMarks(messages: readonly unknown[], taskCallId: string): { drawingId: string; marks: AnnotationMark[] } | null {
	const drawings = new Set(submittedDrawingIds(messages, taskCallId));
	const ok = succeededCallIds(messages);
	let turn = 0;
	let pick: { turn: number; drawingId: string; marks: AnnotationMark[] } | null = null;
	for (const m of messages) {
		if (isInputBoundary(m)) {
			turn++;
			continue;
		}
		const a = m as { role?: string; content?: unknown };
		if (a.role !== "assistant" || !Array.isArray(a.content)) continue;
		for (const b of a.content as { type?: string; name?: string; id?: string; arguments?: unknown }[]) {
			if (b.type !== "toolCall" || b.name !== "annotate" || typeof b.id !== "string" || !ok.has(b.id)) continue;
			const args = parseAnnotateInput(b.arguments);
			if (!args || !drawings.has(args.drawingId)) continue;
			if (pick && pick.turn === turn && pick.drawingId === args.drawingId) pick.marks.push(...args.marks);
			else pick = { turn, drawingId: args.drawingId, marks: [...args.marks] };
		}
	}
	return pick && { drawingId: pick.drawingId, marks: pick.marks };
}

/** The active canvas task: the NEWEST cleanly-acked work/sketch call that no
 *  clean `grade` call (its `question` is the call id) and no dismissal marker
 *  has closed. Honest activation, as for problems: errored and dangling
 *  poses never count. */
export function activeWorkOf(
	messages: readonly LhMessage[],
): { toolCallId: string; tool: "work" | "sketch"; input: unknown } | null {
	const clean = cleanToolCallIds(messages);
	const closed = new Set<string>();
	for (const m of messages) {
		const role = (m as { role?: string }).role;
		if (role === "custom") {
			const marker = m as LhMarkerMessage;
			if (marker.customType === "work-dismissed") {
				const id = (marker.details as { workCallId?: unknown } | null)?.workCallId;
				if (typeof id === "string") closed.add(id);
			}
		} else if (role === "assistant") {
			for (const block of (m as AssistantMessage).content) {
				if (block.type !== "toolCall" || block.name !== "grade" || !clean.has(block.id)) continue;
				const question = (block.arguments as { question?: unknown } | undefined)?.question;
				if (typeof question === "string") closed.add(question);
			}
		}
	}
	for (let mi = messages.length - 1; mi >= 0; mi--) {
		const m = messages[mi]!;
		if ((m as { role?: string }).role !== "assistant") continue;
		const assistant = m as AssistantMessage;
		for (let bi = assistant.content.length - 1; bi >= 0; bi--) {
			const block = assistant.content[bi]!;
			if (block.type !== "toolCall" || !(WORK_TOOLS as readonly string[]).includes(block.name)) continue;
			if (!clean.has(block.id)) continue;
			return closed.has(block.id) ? null : { toolCallId: block.id, tool: block.name as "work" | "sketch", input: block.arguments };
		}
	}
	return null;
}

/** The committed `correctAnswer` of the canvas task a `grade` call closes
 *  (its `question` is the work/sketch call id): the reveal joined onto the
 *  grade part by projectView. Undefined for any other grade (a quiz, an
 *  explain) or a task the record never cleanly posed. */
export function workAnswerForGrade(messages: readonly LhMessage[], gradeInput: unknown): string | undefined {
	const target = (gradeInput as { question?: unknown } | null | undefined)?.question;
	if (typeof target !== "string") return undefined;
	const clean = cleanToolCallIds(messages);
	if (!clean.has(target)) return undefined;
	for (const m of messages) {
		if ((m as { role?: string }).role !== "assistant") continue;
		for (const block of (m as AssistantMessage).content) {
			if (block.type !== "toolCall" || block.id !== target || !(WORK_TOOLS as readonly string[]).includes(block.name)) continue;
			const answer = (block.arguments as { correctAnswer?: unknown } | undefined)?.correctAnswer;
			return typeof answer === "string" && answer.trim().length > 0 ? answer : undefined;
		}
	}
	return undefined;
}

/** The ids of the questions a recorded `grade` call judged correct. */
export function correctlyGradedIds(messages: readonly LhMessage[]): ReadonlySet<string> {
	const clean = cleanToolCallIds(messages);
	const out = new Set<string>();
	for (const m of messages) {
		if ((m as { role?: string }).role !== "assistant") continue;
		for (const block of (m as AssistantMessage).content) {
			if (block.type !== "toolCall" || block.name !== "grade" || !clean.has(block.id)) continue;
			const args = block.arguments as { question?: unknown; grade?: unknown } | undefined;
			if (args?.grade === "correct" && typeof args.question === "string") out.add(args.question);
		}
	}
	return out;
}

/** The submissions made on one canvas task, in order. */
export function workSubmissionsOf(
	messages: readonly LhMessage[],
	workCallId: string,
): Array<{ text: string; drawingId?: string }> {
	const out: Array<{ text: string; drawingId?: string }> = [];
	for (const m of messages) {
		if ((m as { role?: string }).role !== "custom") continue;
		const marker = m as LhMarkerMessage;
		if (marker.customType !== "work-submission") continue;
		const d = marker.details as { workCallId?: unknown; text?: unknown; drawingId?: unknown } | null;
		if (d?.workCallId !== workCallId) continue;
		out.push({
			text: typeof d.text === "string" ? d.text : "",
			...(typeof d.drawingId === "string" ? { drawingId: d.drawingId } : {}),
		});
	}
	return out;
}

/** The active-problem fold (the conclude-before-next-problem gate): the
 *  NEWEST problem tool call with nothing concluding after it — either a
 *  conclude call or a dismissal marker deactivates. The ack result at pose
 *  time does NOT (the problem stays on screen through nudges; the dock's
 *  subject is the call, not a dangling result). */
/** The ids of tool calls whose results are CLEAN (not errored) — the only
 *  calls that ever happened, per the honest-activation ruling. */
function cleanToolCallIds(messages: readonly LhMessage[]): Set<string> {
	const ids = new Set<string>();
	for (const m of messages) {
		if ((m as { role?: string }).role !== "toolResult") continue;
		const result = m as ToolResultMessage;
		if (!result.isError) ids.add(result.toolCallId);
	}
	return ids;
}

/** The conclusion's reveal (owner round, 2026-10-05): the hero of a
 *  conclude card is the modelSolution committed at POSE time — the newest
 *  cleanly-posed problem BEFORE this conclude call. The reveal is never
 *  re-authored (the slim schema dropped solutionReveal); legacy conclude
 *  inputs that still carry their own solutionReveal fall back to it at the
 *  card. Undefined when the pose carries no string solution. */
export function modelSolutionForConclude(
	messages: readonly LhMessage[],
	concludeCallId: string,
): string | undefined {
	const input = problemInputForConclude(messages, concludeCallId);
	return typeof input?.modelSolution === "string" ? input.modelSolution : undefined;
}

/** The call id of the canvas the learner can work on right now: the open canvas task, else the active practice
 *  problem when it was posed with `canvas`. Its draft is that canvas. */
export function openCanvasTaskId(messages: readonly LhMessage[]): string | null {
	const work = activeWorkOf(messages);
	if (work) return work.toolCallId;
	const problem = activeProblemOf(messages);
	return problem && (problem.input as { canvas?: unknown } | null)?.canvas === true ? problem.toolCallId : null;
}

/** The full pose-side fold (owner round 17, 2026-10-06 — observability):
 * EVERYTHING the agent filled into the problem call — mode, target ids,
 * statement, the committed solution — joined onto the conclude part so
 * the card's collapsible "agent's data" drawer renders pure. Same walk
 * and refusal law as the reveal: a pose the record never acked (a
 * refused call) folds nothing. */
export function problemInputForConclude(
	messages: readonly LhMessage[],
	concludeCallId: string,
): { statement?: unknown; mode?: unknown; target?: unknown; modelSolution?: unknown } | undefined {
	let mi = messages.findIndex(
		(m) =>
			(m as { role?: string }).role === "assistant" &&
			(m as AssistantMessage).content.some(
				(b) => b.type === "toolCall" && b.id === concludeCallId,
			),
	);
	if (mi < 0) return undefined;
	const clean = cleanToolCallIds(messages);
	for (; mi >= 0; mi--) {
		const m = messages[mi]!;
		if ((m as { role?: string }).role !== "assistant") continue;
		const assistant = m as AssistantMessage;
		for (let bi = assistant.content.length - 1; bi >= 0; bi--) {
			const block = assistant.content[bi]!;
			if (block.type !== "toolCall" || block.name !== PRACTICE_PROBLEM_TOOL) continue;
			if (!clean.has(block.id)) continue; // a refused pose revealed nothing
			return (block.arguments ?? undefined) as
				| { statement?: unknown; mode?: unknown; target?: unknown; modelSolution?: unknown }
				| undefined;
		}
	}
	return undefined;
}

export function activeProblemOf(
	messages: readonly LhMessage[],
): { toolCallId: string; input: unknown } | null {
	// HONEST ACTIVATION (owner ruling, 2026-10-05 — the BKT incident):
	// calls count only through their RESULTS — a problem activates on its
	// clean ack, a conclude frees on its clean ack; errored and dangling
	// calls are skipped ("either it goes through or it doesn't").
	const cleanCallIds = cleanToolCallIds(messages);
	for (let mi = messages.length - 1; mi >= 0; mi--) {
		const m = messages[mi]!;
		const role = (m as { role?: string }).role;
		if (role === "custom") {
			const marker = m as LhMarkerMessage;
			if (marker.customType === "problem-dismissed") return null;
			continue;
		}
		if (role === "assistant") {
			const assistant = m as AssistantMessage & { id: string };
			for (let bi = assistant.content.length - 1; bi >= 0; bi--) {
				const block = assistant.content[bi]!;
				if (block.type !== "toolCall") continue;
				if (block.name === PRACTICE_CONCLUDE_TOOL) {
					if (cleanCallIds.has(block.id)) return null; // a CLEAN conclude frees
					continue; // errored/dangling conclude: the free never happened
				}
				if (block.name !== PRACTICE_PROBLEM_TOOL) continue;
				if (cleanCallIds.has(block.id)) return { toolCallId: block.id, input: block.arguments };
				// errored/dangling pose — it did not go through; keep scanning
			}
			continue;
		}
	}
	return null;
}

/** Is a problem-dismissal marker waiting for its conclude synthesis? The
 *  text/continue appends read this: the pair rides the user's next input
 *  (input-events). Newest-marker-wins scan: the first dismissal marker or
 *  conclude call from the end decides. */
export function pendingProblemDismissalOf(messages: readonly LhMessage[]): string | null {
	const cleanCallIds = cleanToolCallIds(messages);
	for (let mi = messages.length - 1; mi >= 0; mi--) {
		const m = messages[mi]!;
		const role = (m as { role?: string }).role;
		if (role === "custom") {
			const marker = m as LhMarkerMessage;
			if (marker.customType === "problem-dismissed") {
				return (marker.details as { problemCallId?: unknown }).problemCallId as string;
			}
			continue;
		}
		if (role === "assistant") {
			const assistant = m as AssistantMessage;
			for (let bi = assistant.content.length - 1; bi >= 0; bi--) {
				const block = assistant.content[bi]!;
				if (block.type !== "toolCall" && block.type !== "text") continue;
				if (block.type === "toolCall" && block.name === PRACTICE_CONCLUDE_TOOL) {
					if (cleanCallIds.has(block.id)) return null; // a CLEAN conclude settles it
					continue; // errored/dangling: it never happened
				}
				if (block.type === "toolCall" && block.name === PRACTICE_PROBLEM_TOOL) {
					if (cleanCallIds.has(block.id)) return null; // a CLEAN pose supersedes it
					continue;
				}
			}
			continue;
		}
	}
	return null;
}

// ─── the one model-facing seam (the agent's convertToLlm) ────────────────────

/** The ids of every toolResult in the tail (for the dangling-call scan). */
function resultIdsFrom(messages: readonly AgentMessage[]): Set<string> {
	const ids = new Set<string>();
	for (const m of messages) {
		if ((m as { role?: string }).role === "toolResult") {
			ids.add((m as ToolResultMessage).toolCallId);
		}
	}
	return ids;
}

// ─── drawings in the model context ───────────────────────────────────────────

interface DrawingPlan {
	activeIds: Set<string>;
	/** Index of the newest drawing marker of an active task (the one image). */
	newest: number;
}

function planDrawings(messages: readonly LhMessage[], start: number): DrawingPlan {
	const activeIds = new Set<string>();
	const work = activeWorkOf(messages);
	if (work) activeIds.add(work.toolCallId);
	const problem = activeProblemOf(messages);
	if (problem) activeIds.add(problem.toolCallId);
	let newest = -1;
	for (let i = messages.length - 1; i >= start; i--) {
		const m = messages[i]!;
		if ((m as { role?: string }).role !== "custom") continue;
		const d = drawingRefOf(m as LhMarkerMessage);
		if (d && activeIds.has(d.taskId)) {
			newest = i;
			break;
		}
	}
	return { activeIds, newest };
}

function drawingMessage(marker: LhMarkerMessage, index: number, plan: DrawingPlan, ctx: DrawingContext): Message | null {
	const d = drawingRefOf(marker);
	if (!d) return null;
	const user = (content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>): Message =>
		({ role: "user", content, timestamp: marker.timestamp }) as Message;
	let resolved: ReturnType<DrawingContext["resolve"]> = null;
	try {
		resolved = ctx.resolve(d.drawingId); // convertToLlm never throws
	} catch {
		resolved = null;
	}
	const structured = resolved?.structured ? `\n${resolved.structured}` : "";
	const text = (t: string) => user([{ type: "text", text: t }]);
	if (!plan.activeIds.has(d.taskId)) {
		return text(`${marker.content}\n[Drawing ${d.drawingId} omitted \u2014 task closed]${structured}`);
	}
	if (index !== plan.newest) {
		return text(`${marker.content}\n[earlier drawing ${d.drawingId} \u2014 superseded]${structured}`);
	}
	if (!resolved) return text(`${marker.content}\n[Drawing ${d.drawingId}: unavailable]`);
	const note = resolved.imageNote ? `\n${resolved.imageNote}` : "";
	if (resolved.png) {
		return user([
			{ type: "text", text: `${marker.content}\n${GRID_NOTE}${note}${resolved.transcript ? `\nTranscription:\n${resolved.transcript}` : ""}${structured}` },
			{ type: "image", data: resolved.png.data, mimeType: resolved.png.mimeType },
		]);
	}
	if (resolved.transcript) return text(`${marker.content}${note}\nTranscription:\n${resolved.transcript}${structured}`);
	return text(`${marker.content}${note}\n[Drawing ${d.drawingId}: transcription unavailable]${structured}`);
}

/** What the model sees of a drawing. Supplied by the server per turn
 *  (server/drawing-context.ts); core stays free of stores. */
export interface DrawingContext {
	/** Called for the drawings of the ACTIVE task (image and/or the reader's
	 *  transcript: the reader always runs, so a vision tutor gets both) and,
	 *  for closed tasks, to re-resolve the structured text only. */
	resolve(drawingId: string): {
		/** The image as processed for the session model (base64; PNG or JPEG). */
		png?: { data: string; mimeType: string };
		/** The image processor's note: its resize hints beside `png`, or the
		 *  "[Image omitted: …]" line when the image could not be processed. */
		imageNote?: string;
		transcript?: string;
		structured: string;
	} | null;
}

// ─── attachments in the model context ────────────────────────────────────────

/** What the model sees of one attached image or drawing. Supplied by the server per turn
 *  (server/attachment-context.ts); core stays free of stores. */
export interface AttachmentContext {
	resolve(ref: AttachmentRef): {
		/** The image as processed for the session model: only for the CURRENT turn's input on a multimodal model. */
		image?: { data: string; mimeType: string };
		/** The image processor's resize hints, or its "[Image omitted: …]" line. */
		imageNote?: string;
		/** The vision reader's cached description. */
		transcript?: string;
		/** A drawing's structured text (typed objects, stroke digest): current turn only. */
		structured?: string;
		/** A board snapshot older than the record's newest one: only its id is shown, no description. */
		earlierBoard?: true;
	} | null;
}

type WireBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** The blocks that carry a message's attachments to the model, in order. With an image (the current turn on a
 *  multimodal model): a label naming it, the drawing grid note, its description, then the image. Otherwise the
 *  short text note (core/attachments.ts attachmentTextNote), so older attachments cost a description, not an image.
 *  Never throws: a resolver failure or no context at all reads as "description unavailable". */
function attachmentBlocks(refs: readonly AttachmentRef[], ctx: AttachmentContext | undefined): WireBlock[] {
	const out: WireBlock[] = [];
	refs.forEach((ref, i) => {
		let r: ReturnType<AttachmentContext["resolve"]> = null;
		try {
			r = ctx?.resolve(ref) ?? null;
		} catch {
			r = null;
		}
		if (r?.earlierBoard) {
			out.push({ type: "text", text: `[earlier board snapshot ${ref.id}]` });
			return;
		}
		const structured = r?.structured ? `\n${r.structured}` : "";
		if (r?.image) {
			const label = ref.kind === "drawing" ? `[Attachment ${i + 1}: drawing ${ref.id}]\n${GRID_NOTE}` : `[Attachment ${i + 1}: image]`;
			const note = r.imageNote ? `\n${r.imageNote}` : "";
			const described = r.transcript ? `\nDescription (another model's reading; the image wins):\n${r.transcript}` : "";
			out.push({ type: "text", text: `${label}${note}${described}${structured}` });
			out.push({ type: "image", data: r.image.data, mimeType: r.image.mimeType });
			return;
		}
		const note = r?.imageNote && !r.transcript ? `\n${r.imageNote}` : "";
		out.push({ type: "text", text: `${attachmentTextNote(ref, r?.transcript)}${note}${structured}` });
	});
	return out;
}

/** A wire message with its record message's attachments appended (the same message when it has none). User text
 *  and marker text stay first; an empty learner text (an image-only message) is dropped so no empty text block is
 *  ever sent. */
function withAttachments(message: Message, record: unknown, ctx: AttachmentContext | undefined): Message {
	const refs = attachmentsOf(record);
	if (refs.length === 0) return message;
	const blocks = attachmentBlocks(refs, ctx);
	if (message.role === "toolResult") return { ...message, content: [...message.content, ...blocks] };
	if (message.role !== "user") return message;
	const head: WireBlock[] = typeof message.content === "string"
		? message.content.trim() ? [{ type: "text", text: message.content }] : []
		: (message.content as WireBlock[]).filter((b) => b.type !== "text" || b.text.trim() !== "");
	return { ...message, content: [...head, ...blocks] } as Message;
}

/** Explains the grid and object ids the image and the structured text share. */
export const GRID_NOTE =
	"The attached image shows the learner's drawing on a labelled grid: columns A-H left to right, rows numbered from 1 at the top. Typed objects carry ids (o1, o2, ...) that match the structured text below; refer to a place by its cell (C4) or span (B2-D3).";

// ─── tutor citations leaving the record (core/citations.ts) ──────────────────

/** The assistant messages of ONE record, looked up by id: the learner-facing
 *  text (userFacingTextOf, internal labels stripped: what both the learner
 *  and the model saw). Indexed on first use, so a record without citations
 *  pays nothing. Only assistant messages answer; a learner message, a marker
 *  or a tool result is never quotable, so a link naming one is unavailable. */
export function recordCitationLookup(messages: readonly LhMessage[]): CitationSourceLookup {
	let index: Map<string, string> | null = null;
	return (messageId) => {
		if (!index) {
			index = new Map();
			// The SAME exclusions the transcript applies (projectView), so the
			// server and the browser agree on what the learner could quote:
			// failed send_to_user prose and hidden repeats are not quotable.
			const failed = failedOutputCallIds(messages);
			const redundant = redundantTextBlocks(messages);
			const hintReplies = hintReplyMessages(messages);
			for (const m of messages) {
				if ((m as { role?: string }).role !== "assistant") continue;
				const text = userFacingTextOf((m as { content: unknown }).content, failed, redundant)
					.map((t) => stripInternalLabels(t, hintReplies.has(m)))
					.filter((t) => t.trim() !== "")
					.join("\n\n");
				const before = index.get(m.id);
				index.set(m.id, before === undefined ? text : `${before}\n\n${text}`);
			}
		}
		return index.get(messageId) ?? null;
	};
}

/** The citation check for one record (and, when given, one chat id). */
export function recordCitationCheck(messages: readonly LhMessage[], chatId?: string): CitationCheck {
	return citationCheck(recordCitationLookup(messages), chatId);
}

/** A learner message with its citations expanded; the SAME object when it holds none. */
function expandUserCitations(message: UserMessage, check: CitationCheck): UserMessage {
	const { content } = message;
	if (typeof content === "string") {
		const text = expandCitationsForModel(content, check);
		return text === content ? message : { ...message, content: text };
	}
	if (!Array.isArray(content)) return message;
	let changed = false;
	const blocks = content.map((block) => {
		if (block.type !== "text" || typeof block.text !== "string") return block;
		const text = expandCitationsForModel(block.text, check);
		if (text === block.text) return block;
		changed = true;
		return { ...block, text };
	});
	return changed ? { ...message, content: blocks } : message;
}

/**
 * AgentMessage[] → the provider wire (the agent's convertToLlm — required
 * by pi-agent-core's loop config, the ONE place model-facing decisions
 * live):
 *
 * - user / assistant / toolResult pass through VERBATIM — signatures,
 *   usage, provider stamps all native — minus our record-`id` field.
 * - markers flatten to a user message carrying their content (the
 *   canonical text single-sourced in core/contracts); plan blocks are
 *   UI-only and filtered.
 * - dangling calls from successfully generated assistant messages (for
 *   example, an unanswered question) get a synthesized interrupted result:
 *   the provider protocol's hard invariant (a tool call must be followed by
 *   its result). Error/aborted generations do not: Pi drops those assistant
 *   messages, so manufacturing their results would leave orphan results on
 *   the wire.
 *
 * Contract (pi-agent-core): never throws — an unknown shape passes
 * through untouched rather than killing the loop.
 */
export function toLlmMessages(
	messages: readonly AgentMessage[],
	opts: { drawing?: DrawingContext; attachments?: AttachmentContext; chatId?: string } = {},
): Message[] {
	// THE COMPACTION CUT (owner round 14, 2026-10-05): the ACTIVE marker
	// (the newest — chained compactions rule last) names the first kept
	// message; everything before it is replaced by the marker's content
	// (header + summary) rendered ONCE, up top. The marker itself is then
	// skipped in place — it must never render twice. A cut naming a
	// missing id degrades honestly (everything renders under the head —
	// never throw).
	const lhMessages = messages as readonly LhMessage[];
	const active = activeCompactionOf(lhMessages);
	let start = 0;
	let head: Message | null = null;
	if (active) {
		const kept = keptIndexFor(lhMessages, active);
		if (kept > 0) start = kept;
		// An unresolvable cut (kept < 0) degrades honestly: everything
		// renders, the summary rides at the top — never in place, where it
		// could split a tool call from its result.
		head = {
			role: "user",
			content: [{ type: "text", text: active.content }],
			timestamp: active.timestamp,
		};
	}
	// THE LEADING SYSTEM MESSAGE IS REQUEST CHROME, NEVER COMPACTABLE
	// PAYLOAD (the OpenRouter no-tools incident, owner 2026-10-05):
	// pi-agent-core's Agent seeds a SystemMessage carrying the system
	// prompt AND the tool declarations at state.messages[0]
	// (createInitialSystemMessage — "messages declare the provider-visible
	// loadout"). The record never persists it (ui-stream's settleWith
	// filters the role), so RECORD-path callers never see it — but the
	// Agent's convertToLlm DOES. The cut slices the RECORD's history;
	// when [0] is the chrome it must carry through AHEAD of the
	// compaction head, exactly as pi's own prepareRequest re-applies
	// context.systemPrompt + context.tools around its projection.
	const leading =
		(messages[0] as { role?: string } | undefined)?.role === "system" ? (messages[0] as Message) : null;
	const out: Message[] = [];
	if (leading) out.push(leading);
	if (head) out.push(head);
	// DRAWINGS: only the newest drawing of the ACTIVE task (a submission or
	// a hint snapshot) rides as an image; earlier ones are superseded stubs,
	// a closed task's collapse.
	const drawingPlan = opts.drawing ? planDrawings(lhMessages, start) : null;
	// Scoped over the WHOLE record, so a reply whose hint request sits before the cut still counts.
	const hintReplies = hintReplyMessages(messages);
	// Learner citations expand against THIS record only (checked, so a forged
	// quote cannot reach the model); built on first use.
	let citations: CitationCheck | null = null;
	const checkCitation: CitationCheck = (c) => (citations ??= recordCitationCheck(lhMessages, opts.chatId))(c);
	for (let i = leading ? Math.max(start, 1) : start; i < messages.length; i++) {
		const m = messages[i]!;
		const role = (m as { role?: string }).role;
		if (role === "custom") {
			const marker = m as LhMarkerMessage;
			// UI-only markers: plan blocks, and problem dismissals (the
			// synthesized conclude pair carries the model's face).
			if (marker.customType === "plan-block" || marker.customType === "problem-dismissed") continue;
			// COMPACTION MARKERS NEVER RENDER IN PLACE (hotfix 0.19.1): the
			// active one already rendered as the head (or, when its cut
			// could not resolve, is hoisted to the head below); a STALE one
			// can sit INSIDE the active cut's kept tail, and rendering it
			// there lands user text between a tool call and its result (the
			// provider 400s and the session wedges for good).
			if (marker.customType === "compaction") continue;
			const drawn = drawingPlan ? drawingMessage(marker, i, drawingPlan, opts.drawing!) : null;
			out.push(
				withAttachments(
					drawn ?? {
						role: "user",
						content: [{ type: "text", text: marker.content }],
						timestamp: marker.timestamp,
					},
					marker,
					opts.attachments,
				),
			);
			continue;
		}
		// Strip the record id (and a user message's attachment references): the wire carries the native shape only.
		const { id: _id, attachments: _attachments, ...native } = m as LhMessage & { attachments?: unknown };
		// Assistant prose is stripped of internal rung labels on the way back
		// to the model (the record keeps them raw), so a leaked label is not
		// copied forward by example; the mid-text rule only in a hint or
		// submission reply. Tool calls and other roles pass as-is.
		if (role === "assistant") {
			const a = native as AssistantMessage;
			const hintReply = hintReplies.has(m);
			// A block that was only a label strips to nothing and is dropped
			// (providers reject empty text blocks); if that would empty the
			// whole message, the original blocks ride unchanged.
			const content = a.content
				.map((b) => (b.type === "text" ? { ...b, text: stripInternalLabels(b.text, hintReply) } : b))
				.filter((b) => b.type !== "text" || b.text.trim() !== "");
			out.push(content.length > 0 ? { ...a, content } : a);
		} else if (role === "user") {
			// The one model-facing rewrite of learner text: citations expand to
			// their quoted passage (core/citations.ts); text without one is untouched.
			out.push(withAttachments(expandUserCitations(native as UserMessage, checkCitation), m, opts.attachments));
		} else if (role === "toolResult") out.push(withAttachments(native as Message, m, opts.attachments));
		else out.push(native as Message);
		// Dangling-call synthesis: an assistant message whose toolCalls have
		// no results in the remaining tail (abort mid-question) — the
		// provider rejects unanswered calls outright. Only for completed
		// generations: Pi filters error/aborted assistants itself, and a
		// result for one of their unexecuted calls would be an orphan.
		if (role === "assistant") {
			const assistant = m as AssistantMessage;
			if (assistant.stopReason === "error" || assistant.stopReason === "aborted") continue;
			const calls = assistant.content.filter((b) => b.type === "toolCall");
			if (calls.length === 0) continue;
			const answered = resultIdsFrom(messages.slice(i + 1));
			for (const call of calls) {
				if (answered.has(call.id)) continue;
				out.push({
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [{ type: "text", text: INTERRUPTED_TEXT }],
					isError: false,
					timestamp: assistant.timestamp,
				});
			}
		}
	}
	return out;
}

// ─── native scans (the UIMessage-era pending/phase seams, natively) ──────────

/** The pending-question gate (findPendingToolCall's native twin): the
 *  NEWEST assistant message's FIRST question-tool call with no result in
 *  the tail — one question at a time, the dock's subject. */
export function danglingQuestionOf(
	messages: readonly LhMessage[],
): { toolCallId: string; tool: string; input: unknown } | null {
	const question = questionOccurrenceOf(messages);
	return question ? { toolCallId: question.toolCallId, tool: question.tool, input: question.input } : null;
}

/** The same authority, retaining native boundaries for the client dock.
 * Unique call ids are stable even when a live message's local id is replaced
 * by its persisted stamp. Only colliding ids need an occurrence-qualified
 * draft/reset key; this never changes stored ids or the answer wire. */
export function pendingQuestionOf(messages: readonly LhMessage[]): PendingQuestion | null {
	// turn_end includes the temporary questionResult acknowledgement. The
	// view ignores it too: it is NOT the learner's answer. Exclude it only
	// from client authority, leaving persisted/server result policy intact.
	const question = questionOccurrenceOf(messages.filter((message) => !isLiveQuestionPlaceholder(message)));
	if (!question) return null;
	let occurrences = 0;
	for (const message of messages) {
		// A streamed c_ assistant can temporarily coexist with its saved
		// copy during append-only adoption. New live calls are already
		// uniquified; only settled history establishes reuse.
		if (message.role !== "assistant" || message.id.startsWith("c_")) continue;
		for (const call of message.content) {
			if (call.type === "toolCall" && call.id === question.toolCallId) occurrences++;
		}
	}
	return {
		...question,
		key: occurrences > 1 ? JSON.stringify([question.messageId, question.contentIndex, question.toolCallId]) : question.toolCallId,
	};
}

/** Only the transient c_ result with the questionResult contract qualifies.
 * Real answers have details; errors/aborts remain resolving results. A saved
 * null result is not reinterpreted by this client-only compatibility seam.
 * QUESTION_TOOLS covers every dock kind (quiz/probe; explain/recall;
 * exercise/assess, which carry numeric, blanks, table and multipart as
 * `format` + `spec`; ask). The canvas
 * work/sketch tasks are not dock questions: activeWorkOf owns them. */
function isLiveQuestionPlaceholder(message: LhMessage): boolean {
	return message.role === "toolResult" && message.id.startsWith("c_") &&
		!message.isError && message.details === null &&
		(QUESTION_TOOLS as readonly string[]).includes(message.toolName);
}

/** Shared native authority: newest assistant only, siblings in call order. */
function questionOccurrenceOf(messages: readonly LhMessage[]): Omit<PendingQuestion, "key"> | null {
	for (let mi = messages.length - 1; mi >= 0; mi--) {
		const m = messages[mi]!;
		if ((m as { role?: string }).role !== "assistant") continue;
		const assistant = m as AssistantMessage & { id: string };
		// A failed or aborted generation never executes its calls (pi drops
		// the message): its questions are not open, and an answer to one
		// would be an orphan result the provider rejects on every turn.
		if (assistant.stopReason === "error" || assistant.stopReason === "aborted") return null;
		const answered = resultIdsFrom(messages.slice(mi + 1));
		for (const [contentIndex, block] of assistant.content.entries()) {
			if (block.type !== "toolCall") continue;
			if (!(QUESTION_TOOLS as readonly string[]).includes(block.name)) continue;
			if (answered.has(block.id)) continue;
			return {
				toolCallId: block.id, tool: block.name, input: block.arguments,
				messageId: assistant.id, contentIndex,
			};
		}
		return null; // the newest assistant message's questions are all answered
	}
	return null;
}

/** The question that still BLOCKS probe_done: a dangling question, unless
 *  the learner superseded it with later input (he typed a message instead of
 *  answering: the question was interrupted, not open). RC10(b). */
export function openQuestionOf(messages: readonly LhMessage[]): ReturnType<typeof danglingQuestionOf> {
	const pending = danglingQuestionOf(messages);
	if (!pending) return null;
	const at = messages.findIndex(
		(m) => m.role === "assistant" && m.content.some((b) => b.type === "toolCall" && b.id === pending.toolCallId),
	);
	for (let i = at + 1; i < messages.length; i++) {
		if (messages[i]!.role === "user") return null;
	}
	return pending;
}

/** Does this probe_done RESULT conclude the probe? Only a clean result
 *  (not isError) whose details are not a refusal ({ok:false}: an open
 *  question, an open canvas task, already concluded). A refused call
 *  concludes nothing: the prober stays, the handoff steer was never queued.
 *  Older clean acknowledgments without an explicit ok:true still count.
 *  The one result predicate the native seam (probeDoneResultIds) and the
 *  view fold (core/phases.ts) read. */
export function isProbeConclusion(result: { isError?: boolean; details?: unknown; output?: unknown }, view = false): boolean {
	if (result.isError) return false;
	const payload = view ? result.output : result.details;
	return (payload as { ok?: unknown } | null | undefined)?.ok !== false;
}

/** Concluding probe_done result MESSAGE ids, in transcript order (upstream
 *  f01fdf3 merged with isProbeConclusion). A call from a failed/aborted
 *  generation grants no completion authority (a Retry keeps such attempts
 *  in the record). The later result must match both the call id and the
 *  tool name and must pass isProbeConclusion. Never changes history. */
export function probeDoneResultIds(messages: readonly LhMessage[]): Set<string> {
	const calls = new Set<string>();
	const results = new Set<string>();
	for (const m of messages) {
		if (m.role === "assistant") {
			if (m.stopReason === "error" || m.stopReason === "aborted") continue;
			for (const block of m.content) {
				if (block.type === "toolCall" && block.name === "probe_done") calls.add(block.id);
			}
		} else if (m.role === "toolResult" && m.toolName === "probe_done" && calls.has(m.toolCallId) && isProbeConclusion(m)) {
			results.add(m.id);
		}
	}
	return results;
}

/** The probe→teach construction seam (chat-handler and the tool guard):
 *  only a non-failed probe_done call with a matching CONCLUDING result
 *  means the probe is concluded: teach. A refused or errored call, one from
 *  a failed or aborted generation, or one with no result yet keeps the
 *  prober. */
export function hasProbeDone(messages: readonly LhMessage[]): boolean {
	return probeDoneResultIds(messages).size > 0;
}

/** Every toolResult id in the record — answer-event validation (the call
 *  must be a DANGLING question call, not an already-answered one). */
export function answeredCallIds(messages: readonly LhMessage[]): Set<string> {
	return resultIdsFrom(messages);
}

// ─── the continuation fold (Wave D: the SDK's
//     lastAssistantMessageIsCompleteWithToolCalls, natively) ──────────────────

/**
 * Does the record END on un-consumed tool results — a turn that stopped
 * after its tools ran (a job dispatch's ack, an aborted answer turn),
 * leaving the agent owing a continuation? This is the mount/sync
 * continuation seam's gate (chat.tsx): when true and nothing runs, the
 * client sends {type:"continue"} and the teacher picks up from the record.
 *
 * The pre-Wave-D client asked the SDK's
 * lastAssistantMessageIsCompleteWithToolCalls (last view message is
 * assistant; its last step's tool calls all output-available or
 * output-error; at least one). The native fold over the record: the last
 * message is a toolResult, and the results' OWNING assistant message has
 * at least one call, ALL of them answered (a dangling question — the
 * dock's domain — fails the all-answered rule and never fires a turn,
 * exactly as the SDK's every(output-available) did).
 */
/** Is this record message a user-dismissed question result? The full
 *  answer rides the toolResult's `details` (newAnswerResult) — the
 *  dismissal pause and the continuation fold both read it. */
function isDismissedResult(m: LhMessage): boolean {
	if ((m as { role?: string }).role !== "toolResult") return false;
	const details = (m as { details?: unknown }).details as { dismissed?: unknown } | undefined;
	return details?.dismissed === true;
}

/** The dismissal pause (owner design 2026-10-03, "A2"): the record ends
 *  in user dismissal — the session waits for the USER. While paused,
 *  nothing auto-wakes: the continuation fold demands nothing (below) and
 *  the wake pipeline holds job deliveries in the steer queue until the
 *  next send. Derived from the tail — no latch to persist or clear; any
 *  user message flips it off by changing the record. */
export function endsInDismissal(messages: readonly LhMessage[]): boolean {
	const last = messages[messages.length - 1];
	if (last === undefined) return false;
	if ((last as { role?: string }).role === "custom" && (last as LhMarkerMessage).customType === "work-dismissed") return true;
	return isDismissedResult(last);
}

export function needsContinuation(messages: readonly LhMessage[]): boolean {
	const last = messages[messages.length - 1];
	if (!last || (last as { role?: string }).role !== "toolResult") return false;
	// Compaction markers are model-invisible record chrome: one landing
	// between the call and a late result must not hide the owner.
	messages = messages.filter(
		(m) => !((m as { role?: string }).role === "custom" && (m as LhMarkerMessage).customType === "compaction"),
	);
	// The trailing results batch (contiguous by construction — the agent
	// appends its batch; the question gate keeps a quiz call and its
	// learner answer adjacent).
	let start = messages.length - 1;
	while (
		start > 0 &&
		(messages[start - 1] as { role?: string } | undefined)?.role === "toolResult"
	) {
		start--;
	}
	// The dismissal rule (A2 + owner ruling 2026-10-03, round-1 incident):
	// the batch's LAST resolution decides. Ending on a dismissal = the
	// user signaled STOP — no wake, no reaction owed now; the answers'
	// reactions ride the user's next plain message. Ending on a real
	// answer = the reaction is owed. One law with the pump's pause
	// (endsInDismissal reads the same last result), so continuation,
	// delivery-holding, and the pause can never disagree.
	if (isDismissedResult(messages[messages.length - 1]!)) {
		return false;
	}
	const owner = messages[start - 1];
	if (!owner || (owner as { role?: string }).role !== "assistant") return false;
	const content = (owner as { content?: unknown }).content;
	if (!Array.isArray(content)) return false;
	const results = messages.slice(start) as ToolResultMessage[];
	// PRACTICE (owner design, 2026-10-04): a batch acking a problem POSE
	// owes nothing — terminate:true ended that turn DELIBERATELY (the
	// learner's next thinking submission is the next turn), and unlike a
	// question's placeholder this ack PERSISTS (the model reads its own
	// "Problem posed" result later). Without this fold a reload after a
	// pose would wake a phantom continuation turn.
	const posedProblem = results.some(
		(m) => m.toolName === PRACTICE_PROBLEM_TOOL && !m.isError && m.details == null,
	);
	if (posedProblem) return false;
	// CANVAS TASKS: the same law - the pose ack terminates the turn on
	// purpose; the learner's first submission is the next turn.
	const posedWork = results.some(
		(m) => (WORK_TOOLS as readonly string[]).includes(m.toolName) && !m.isError && m.details == null,
	);
	if (posedWork) return false;
	const answered = new Set(results.map((m) => m.toolCallId));
	const calls = (content as Array<{ type?: string; id?: string }>).filter(
		(b) => b.type === "toolCall" && typeof b.id === "string",
	);
	return calls.length > 0 && calls.every((b) => answered.has(b.id!));
}
