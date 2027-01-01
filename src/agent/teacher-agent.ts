import { Agent } from "@earendil-works/pi-agent-core";
import type { AgentEvent, AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { invalidInputResult, questionResult, type CallIdResolver } from "./tool-execute.ts";
import { providerEventObserver } from "./provider-events.ts";
import type { Usage } from "@earendil-works/pi-ai";
import { PATHS } from "../../config.ts";
import { APP_IDENTITY, piEngineFor, type PiEngine } from "./models.ts";
import { effectivePromptSegments } from "./prompt-segments.ts";
import {
	askUserQuestionTool,
	createProberTools,
	createTeacherTools,
	type ProbeDoneContext,
	type ProberToolContext,
	type TeacherToolContext,
} from "./tools.ts";
import { notesTools, type NotesToolContext } from "./tools/canvas-write.ts";
import { practiceTools, type PracticeToolContext } from "./tools/practice.ts";
import { healToolRecord, withArgumentHeal } from "./tools/heal.ts";
import { sendToUserTool } from "./tools/send-to-user.ts";
import { bindReadModel } from "./tools/read.ts";
import { createTurnGuard } from "./turn-guard.ts";
import { newTurnNudge, nextNudge, withEmptyErrorRetry } from "./turn-nudge.ts";
import { quizInputObject, quizInputProblems } from "../core/question-core.ts";
import type { QuizMechanic } from "../core/settings.ts";
import { QUESTION_TOOLS, type EnabledTools } from "../core/pending.ts";
import { CLAUDE_CODE_PROVIDER } from "../core/contracts/claude-code.ts";
import { SEND_TO_USER_TOOL, toLlmMessages, WORK_TOOLS, type AttachmentContext, type DrawingContext, type LhMessage } from "../core/native-messages.ts";

/**
 * The two teaching-side agents (docs/probe-teach-split.md): the PROBER and
 * the TEACHER. Same transcript, different prompts and tool sets; the
 * chat-handler constructs ONE per request off the transcript's seam
 * (probe_done = teacher) — the STATELESS per-turn engine (docs/
 * pi-engine-swap.md §2): the persisted record is the source of truth, the
 * agent is rebuilt from it every POST and discarded at turn end.
 *
 * Engines are injectable so tests can pass a scripted faux engine and drive
 * deterministic lessons (see tests/chat-flow.test.ts).
 *
 * System prompts are COMPOSED per agent: system-prompt.md (the shared base:
 * agent, voice, philosophy, accuracy) + every numeric-prefix fragment in
 * that agent's directory (src/agent/prompts/prober/ or
 * src/agent/prompts/teacher/), in sorted filename order, then the shared/
 * fragments as a trailing appendix (question tools, learner files,
 * formatting) — the 2026-09-27 reorder: the agent's job and method lead,
 * the mechanics trail. Joined with `---` separators.
 *
 * ONLY numeric-prefix files load — the loader enforces the convention, so
 * non-fragment documentation (README.md, …) can live in the directories
 * without ever leaking into the model's prompt.
 */

/** Which agent's prompt directory to compose. Practice (2026-10-04)
 *  composes ONLY its own directory — see prompt-segments.ts. */
export type AgentKind = "prober" | "teacher" | "practice" | "notes";

// P2 (2026-09-19): segment discovery + override resolution live in ONE
// canonical place now — src/store/prompt-overrides.ts (listSourceSegments
// mirrors this loader's rules, shared/ included). The agent imports it for
// the static-file seam; the local fragment discovery helpers are retired.

/** Exported for tests: assert what composes into the model's prompt.
 *  Composition order: shared base → shared/ fragments (both agents, the
 *  sources-v1 seam for cross-agent doctrine) → the agent's own fragments.
 *
 *  P2 reconciliation (2026-09-19): composition is DELEGATED to the store
 *  module's effectivePromptSegments — one canonical segment-discovery
 *  rule (its listSourceSegments mirrors this loader's, now including
 *  shared/) — so per-segment OVERRIDES ride the same path: a segment
 *  whose switch is ON and whose override file exists composes the
 *  override text instead of the source. `switches` is the settings
 *  record's agent.prompts map (absent key = off), threaded per turn via
 *  AgentBuildOptions.promptSwitches; a switches-less call composes pure
 *  source (byte-identical to the pre-refactor loader — pinned in
 *  tests/prompt-overrides.test.ts). Overrides are a static-file read
 *  through config paths, not request state — the store import carries no
 *  chat/job machinery. */
export function composeInstructions(kind: AgentKind, switches?: Record<string, boolean>): string {
	const segments = effectivePromptSegments(kind, switches ?? {});
	return segments
		.map((s) => (s.enabled ? s.overrideText! : s.sourceText))
		.map((t) => t.trim())
		.filter(Boolean)
		.join("\n\n---\n\n");
}

// The switch-free source composition, cached per kind (module-load once).
// With promptSwitches provided, baseAgentOptions composes FRESH per turn —
// an override file written while its switch is ON must flip the next
// turn's composition; the cache serves only the switches-less path.
const composedInstructions: Record<AgentKind, string> = {
	prober: composeInstructions("prober"),
	teacher: composeInstructions("teacher"),
	practice: composeInstructions("practice"),
	notes: composeInstructions("notes"),
};

// Money channel (wave 4): the chat-handler passes a per-turn collector;
// every model call's usage lands in the chat record's turns log
// (ChatStore.appendTurnUsage). The narrow param keeps the seam honest.
export type StepUsageCollector = (usage: Usage) => void;

/** Per-request construction options (the handler wires all of these). */
export interface AgentBuildOptions {
	/** Model + stream function — tests inject a scripted faux engine. */
	engine?: PiEngine;
	/** The initial transcript, as pi messages (the record IS agent state). */
	messages?: AgentMessage[];
	/** Money channel: one call per model request. */
	onUsage?: StepUsageCollector;
	/** Tests may pass a bare tool registry to drive deterministic flows.
	 *  An explicit registry is NEVER toggle-filtered — the caller owns it. */
	tools?: Record<string, AgentTool<any>>;
	/** The resolved per-user tool toggles (core/pending EnabledTools — the
	 *  2026-09-19 P2 bridge: Platform's chat-handler passes
	 *  effective.agent.tools; the factories drop any tool explicitly false.
	 *  THE DEFINITIVE toggleable set is TOGGLEABLE_TOOLS (job tools only);
	 *  the filtering is generic, but writes validate against the list). */
	toolToggles?: EnabledTools;
	/** The resolved quizzing mechanic (effective.agent.quizMechanic). Absent =
	 *  derived from the toggles, else Mixed (resolveQuizMechanic). */
	quizMechanic?: QuizMechanic;
	/** Per-segment system-prompt override SWITCHES (the settings record's
	 *  agent.prompts map, absent key = off — same keys the settings routes
	 *  and effectivePromptSegments use). Provided → the prompt composes
	 *  fresh per turn, honoring enabled overrides (switch on + file
	 *  exists); absent → the cached pure-source composition. */
	promptSwitches?: Record<string, boolean>;
	/** Native conversation identity: the existing persisted chat id, reused
	 * across reconstructed prober, teacher, and practice Agents.
	 * Debug: when set AND LH_PROVIDER_EVENTS=1, raw provider stream events
	 *  (pre-normalization) append to data/debug/provider-events/
	 *  <chatId>.jsonl via providerEventObserver — the GLM-truncation /
	 *  DeepSeek-id incident layer. Absent or env-off → no observer. */
	chatId?: string;
	/** The active task's drawings as the model sees them (server/drawing-context.ts). */
	drawing?: DrawingContext;
	/** Images and drawings attached to messages and thinking as the model sees them (server/attachment-context.ts). */
	attachments?: AttachmentContext;
	/** Per-turn spend ceiling in USD (turn-guard.ts); absent = no cap. */
	spendCapUsd?: number;
	/** Cost of one assistant step (the handler binds the money channel's
	 *  callCost); null/absent = unknown, counted as 0. */
	stepCost?: (usage: Usage) => number | null;
	/** Provider tool-call id -> the id the record holds (the handler's
	 *  per-turn uniquifier). Reaches every tool that stores or echoes its own
	 *  call id; absent = the provider's ids are used as they are. */
	resolveCallId?: CallIdResolver;
}

/**
 * The turn's question-stop rule (docs/pi-engine-swap.md §2; Wave A
 * 2026-09-26, owner Option A): a question tool call (quiz /
 * ask_user_question) that RESOLVED — its synthetic "question posed" result
 * is not an error — ends the run: the learner's answer arrives as the next
 * POST. A call that FAILED authoring validation (error result) must NOT
 * stop the run — the model retries within the same turn, exactly the old
 * InvalidToolInputError semantics.
 *
 * Question results also carry terminate: true (tool-execute's
 * questionResult), so single-question batches stop natively at the pi
 * loop's own batch check; this finishTurn hook (0.87.1 rename of
 * shouldStopAfterTurn) is the
 * belt-and-suspenders HALF for the mixed batch (a question + other calls
 * in one message) that terminate-only semantics would let run on — the
 * learner cannot answer while a turn is in flight (per-chat 409), so a
 * cleanly-posed question MUST always end the turn. Practice's problem pose
 * has the same wait-for-the-learner contract, including mixed output/problem
 * batches; failed poses must still retry. maxTurns is gone
 * (owner ruling 2026-09-25: no maximum-agent-turns net on the teaching
 * turn). OWNER RULING 2026-10-27 overrides that ONLY as specified in
 * turn-guard.ts: an identical-failure breaker (3rd identical failure of a
 * tool in one turn = final refusal and the tool is dropped; 2 more calls end
 * the turn) and a per-turn spend cap (agent.turnSpendCapUsd). Normal long
 * turns are untouched: successes are never counted.
 */
/** Teach/probe poses whose resolved call ends the turn: the question tools
 *  and the canvas tasks (work/sketch ack and wait for the learner). */
const TEACH_TURN_ENDERS: readonly string[] = [...QUESTION_TOOLS, ...WORK_TOOLS];

function makeQuestionStopper(turnEnders: readonly string[] = TEACH_TURN_ENDERS) {
	return (context: {
		message: { content: Array<{ type: string; id?: string; name?: string }> };
		toolResults: Array<{ toolCallId: string; isError?: boolean }>;
	}): boolean => {
		const called = new Set(
			context.message.content
				.filter((c) => c.type === "toolCall" && c.name !== undefined && turnEnders.includes(c.name!))
				.map((c) => c.id!),
		);
		if (called.size === 0) return false;
		// Stop only when every question/problem pose resolved cleanly.
		for (const result of context.toolResults) {
			if (called.has(result.toolCallId) && result.isError) return false;
		}
		return true;
	};
}

/** The guard's learner-facing notice as a plain assistant text message (zero
 *  usage, never a billed step: the money channel counts message_end only). */
function guardNoticeMessage(model: PiEngine["model"], text: string): AgentMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** Practice tools whose resolved call ends the turn (pose: the learner answers next). */
const PRACTICE_TURN_ENDERS = ["problem"] as const;
/** Notes: canvas_write and annotate never end a turn. */
export const NOTES_TURN_ENDERS: readonly string[] = [];

export function turnEndersFor(kind: AgentKind): readonly string[] {
	return kind === "practice" ? PRACTICE_TURN_ENDERS : kind === "notes" ? NOTES_TURN_ENDERS : TEACH_TURN_ENDERS;
}

function baseAgentOptions(kind: AgentKind, opts: AgentBuildOptions, tools: AgentTool<any, any>[]) {
	// Practice and notes never reach the role fallback (the handler ALWAYS injects
	// the session's conversation engine); the cast keeps AgentKind ("practice" and
	// "notes" are not ModelRoles) honest about that.
	const engine = opts.engine ?? piEngineFor(kind as "prober" | "teacher");
	// Practice poses end the turn the way questions do, mixed batch included
	// (upstream 87b04cc idea); notes has no turn-ending tool. Later turn-ending tools join with one name here.
	const stopper = makeQuestionStopper(turnEndersFor(kind));
	const guard = createTurnGuard({ spendCapUsd: opts.spendCapUsd, stepCost: opts.stepCost });
	// RC9/RC10: at most one hidden re-prompt per turn (turn-nudge.ts).
	const nudged = { used: false };
	const systemPrompt = opts.promptSwitches
		? composeInstructions(kind, opts.promptSwitches)
		: composedInstructions[kind]!;
	// Debug recorder (owner, 2026-10-04): raw provider events when
	// LH_PROVIDER_EVENTS=1 and the caller handed a chatId; undefined is
	// the normal no-observer path (tests, env-off).
	const providerEvents = opts.chatId ? providerEventObserver(opts.chatId, kind) : undefined;
	const agent = new Agent({
		identity: APP_IDENTITY,
		sessionId: opts.chatId,
		initialState: {
			systemPrompt,
			model: engine.model,
			thinkingLevel: engine.level,
			// Conditional registry inclusion, like the graph-tool gates: when
			// closed, neither the tool nor its usage instructions reach the model.
			// Claude models only, matched on the model id across providers
			// (anthropic, OpenRouter, Bedrock — same model, same text-after-tool
			// conversion), as upstream 87b04cc gates it — not on the API
			// transport — plus Claude Code, whose ids are bare aliases
			// (opus/sonnet/haiku/fable), as upstream dc4c398 gates it. Explicit test
			// registries remain caller-owned.
			tools: [
				// The library read processes images within THIS agent's model
				// limits (upstream 84f9399), explicit test registries included.
				...bindReadModel(tools, engine.model),
				...(opts.tools === undefined && (engine.model.provider === CLAUDE_CODE_PROVIDER || /claude/i.test(engine.model.id))
					? [withArgumentHeal(sendToUserTool)]
					: []),
			],
			messages: opts.messages ?? [],
		},
		streamFn: withEmptyErrorRetry(engine.streamFn),
		...(providerEvents ? { onProviderStreamEvent: providerEvents } : {}),
		// 0.87.1: shouldStopAfterTurn → finishTurn. Same call point (after
		// tool results attach, before turn_end) and `{ action: "end" }` still
		// exits BEFORE the steering poll — the parked-marker stranding our
		// Wave C registerLiveAgent-before-runPiTurn design depends on.
		// undefined preserves normal scheduling (the old boolean false).
		finishTurn: (turn) => {
			// The guard always observes (it rewrites a tripped breaker's
			// results); a posed question ending the turn outranks its notice.
			const asked = stopper(turn);
			const stop = guard.finishTurn(turn as never, asked);
			if (asked || stop) return { action: "end" };
			// A step with no tool calls ends the run: if the learner is left
			// with nothing usable, queue ONE steer for the loop's follow-up poll.
			if (turn.message.stopReason === "stop" && !turn.message.content.some((c) => c.type === "toolCall")) {
				const text = nextNudge(turn.context.messages as unknown as LhMessage[], nudged);
				if (text !== undefined) agent.followUp(newTurnNudge(text) as unknown as AgentMessage);
			}
			return undefined;
		},
		beforeToolCall: async ({ toolCall }) => guard.beforeToolCall(toolCall.name),
		// Wave C (2026-09-26, owner correction same day): markers handed to a
		// live run drain from pi's STEERING queue — the lesson loop is one
		// continuous teach→quiz→teach run, so delivery must inject at turn
		// boundaries INSIDE the run, not wait for it to stop (follow-ups).
		// "all" joins every handed marker at one boundary, matching the idle
		// wake's carry-everything semantics (the default "one-at-a-time"
		// would spend one teacher turn per marker).
		steeringMode: "all",
		// Wave B (owner-approved 2026-09-26): the model-facing conversion is
		// THE app seam — markers flatten to their canonical user text
		// (HANDOFF_TEXT / steer text, all single-sourced),
		// UI-only markers (plan-block) drop, the app's id fields strip, and
		// an abort's dangling question call gets its INTERRUPTED result. It
		// must never throw (pi's convertToLlm contract).
		convertToLlm: (m) => toLlmMessages(m, { drawing: opts.drawing, attachments: opts.attachments, chatId: opts.chatId }),
	});
	agent.subscribe((event: AgentEvent) => {
		if (event.type === "message_end" && event.message.role === "assistant" && "usage" in event.message) {
			// A cancelled call is not a billed step (partial/estimated
			// usage on an aborted message is not money spent).
			if (event.message.stopReason === "aborted") return;
			guard.observeUsage(event.message.usage);
			opts.onUsage?.(event.message.usage);
		} else if (event.type === "agent_end") {
			// The steer is scaffolding: it never reaches the record.
			const msgs = agent.state.messages as unknown as Array<{ role?: string; customType?: string }>;
			for (let i = msgs.length - 1; i >= 0; i--) {
				if (msgs[i]!.role === "custom" && msgs[i]!.customType === "turn-nudge") msgs.splice(i, 1);
			}
			// The guard's stop notice rides the record as the turn's last
			// assistant line (state is reduced before listeners run, and the
			// settle seam reads state after this listener).
			const text = guard.notice();
			if (text) agent.state.messages.push(guardNoticeMessage(engine.model, text));
		}
	});
	return agent;
}

/**
 * The PROBER (agent A): the quizzing tool (quiz, or explain under free
 * recall — no nodeId either way) + ask + probe_done, lean on
 * probing doctrine. Its whole job is bracketing the learner's edge and
 * concluding with the assessment (probe_done) — which also queues the
 * handoff wake (see tools/probe.ts) and is the transcript seam the
 * handler keys teacher construction on.
 */
export function createProberAgent(ctx: ProberToolContext, opts: AgentBuildOptions = {}) {
	// Late-bound turn view (as the teacher's): grade's first-submission refusal
	// must see this turn's own messages or a retried grade is refused again.
	const holder: { agent?: ReturnType<typeof baseAgentOptions> } = {};
	const turn = {
		messages: () => holder.agent?.state.messages ?? [],
		hasSendToUser: () => holder.agent?.state.tools.some((t) => t.name === SEND_TO_USER_TOOL) ?? false,
	};
	const agent = baseAgentOptions("prober", opts, Object.values(createProberTools({ quizMechanic: opts.quizMechanic, turn, resolveCallId: opts.resolveCallId, ...ctx }, opts.toolToggles)));
	holder.agent = agent;
	return agent;
}

/**
 * The TEACHER (agent B): enters at planning (the probe is already
 * concluded — its assessment is in the transcript), owns plan_init and the
 * full toolset (teach questions with validated nodeId, the map, research,
 * demos).
 */
export function createTeacherAgent(
	// Optional so tests can construct a bare mock-driven agent (no storage
	// wiring): without ctx the tools fall back to the validation-free
	// question set. The handler ALWAYS passes ctx (the composition root).
	ctx?: TeacherToolContext,
	opts: AgentBuildOptions = {},
) {
	// Teach-phase guard seam: tools are built before the Agent, so they get a
	// late-bound view of its message state (tools.ts TeachTurnView).
	const holder: { agent?: ReturnType<typeof baseAgentOptions> } = {};
	const turn = {
		messages: () => holder.agent?.state.messages ?? [],
		hasSendToUser: () => holder.agent?.state.tools.some((t) => t.name === SEND_TO_USER_TOOL) ?? false,
		...(ctx?.metConcepts ? { metConcepts: ctx.metConcepts } : {}),
	};
	const tools = opts.tools ?? (ctx ? createTeacherTools({ quizMechanic: opts.quizMechanic, turn, resolveCallId: opts.resolveCallId, ...ctx }, opts.toolToggles) : bareQuestionTools());
	const agent = baseAgentOptions("teacher", opts, Object.values(tools));
	holder.agent = agent;
	return agent;
}

/** The bare teach question set (tests, bare agents): quiz with the shared
 *  authoring refinement (quizInputProblems, run in execute — returns an
 *  invalidInputResult isError result the model retries on, pi 1.0
 *  convention) but NO per-session nodeId check (no record to read),
 *  plus ask. */
export function bareQuestionTools(): Record<string, AgentTool<any>> {
	// A typed const (not an inline literal): the specific AgentTool typing
	// gives execute its precise Static input; heterogeneous records take
	// AgentTool<any>, whose loose Static would smudge it to unknown.
	const quiz: AgentTool<typeof quizInputObject> = {
		name: "quiz",
		label: "quiz",
		description: "Ask the learner a graded question.",
		parameters: quizInputObject,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const problems = quizInputProblems(input);
			if (problems.length > 0) return invalidInputResult("quiz", problems);
			return questionResult();
		},
	};
	// healToolRecord (owner, 2026-10-09 — the whitehead generalization):
	// the bare quiz carried NO prepareArguments at all — not even the
	// options-unwrap; now it gets the full standard heal like every tool.
	return healToolRecord({
		quiz,
		ask_user_question: askUserQuestionTool,
	});
}

/**
 * The PRACTITIONER (practice sessions, owner design 2026-10-04): built
 * from turn 1 of a kind:"practice" session — no prober→teacher split,
 * no plan tools, no question tools. Its ENTIRE registry is
 * problem + conclude (tools/practice.ts); the doctrine prompt
 * (prompts/practice/) carries the method. The question-stop rule does
 * use QUESTION_TOOLS here; problem rides terminate: true natively AND
 * baseAgentOptions wires PRACTICE_TURN_ENDERS so a mixed batch ends too.
 */
export function createPracticeAgent(ctx: PracticeToolContext, opts: AgentBuildOptions = {}) {
	const tools =
		opts.tools ??
		practiceTools(ctx.jobs ? { ...ctx, jobs: { resolveCallId: opts.resolveCallId, ...ctx.jobs } } : ctx);
	return baseAgentOptions("practice", opts, Object.values(tools));
}

/**
 * The NOTES PARTNER (notes sessions): built from turn 1 of a kind:"notes" session - no prober/teacher
 * split, no question or plan tools. Its registry is canvas_write + annotate + the library tools
 * (tools/canvas-write.ts); prompts/notes/ carries the doctrine. It is quiet until asked and only adds.
 */
export function createNotesAgent(ctx: NotesToolContext, opts: AgentBuildOptions = {}) {
	const tools = opts.tools ?? notesTools(ctx);
	return baseAgentOptions("notes", opts, Object.values(tools));
}

export type ProberAgent = ReturnType<typeof createProberAgent>;
export type TeacherAgent = ReturnType<typeof createTeacherAgent>;
export type PracticeAgent = ReturnType<typeof createPracticeAgent>;
export type NotesAgent = ReturnType<typeof createNotesAgent>;
export type TeachingAgent = ProberAgent | TeacherAgent | PracticeAgent | NotesAgent;

