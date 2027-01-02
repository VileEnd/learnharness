import type { Usage } from "@earendil-works/pi-ai";
import { callCost } from "./pricing.ts";
import { conversationCacheRetention } from "./policy.ts";
import {
	createPracticeAgent,
	createNotesAgent,
	createProberAgent,
	createTeacherAgent,
	type AgentBuildOptions,
	type TeachingAgent,
} from "../agent/teacher-agent.ts";
import { piEngineForSpec, type EngineOptions, type PiEngine, type ResolvedModelSpec } from "../agent/models.ts";
import { withStandIn } from "../agent/refusal-fallback.ts";
import { claudeCodeConceptSpec } from "./claude-code.ts";
import { CLAUDE_CODE_PROVIDER } from "../core/contracts/claude-code.ts";
import type { EffectiveSlot } from "../core/settings-resolution.ts";
import { createJobRunner } from "../agent/subagents/runner.ts";
import { createExtractionPipeline } from "../agent/subagents/extraction.ts";
import { createTopicist } from "../agent/subagents/topics.ts";
import { createDrawingTranscriber } from "../agent/subagents/drawing-transcriber.ts";
import { prepareDrawingContext } from "./drawing-context.ts";
import { prepareAttachmentContext } from "./attachment-context.ts";
import { createAttributor } from "../agent/subagents/attribution.ts";
import { createAttributionService } from "./attribution.ts";
import { PATHS, type ModelRole } from "../../config.ts";
import {
	deliverJobResult,
	noteSteersDurable,
	reconcileUserSteers,
	registerLiveAgent,
	setJobRespawn,
	setTurnRunner,
	settleSteers,
	steerLiveChat,
	unregisterLiveAgent,
} from "./jobs.ts";
import { runPiTurn } from "./pi/ui-stream.ts";
import { collectToolCallIds, ToolCallIdUniquifier } from "./pi/call-ids.ts";
import { providerEventNote } from "../agent/provider-events.ts";
import { effectiveSettings, extractionBudgets, stores } from "./stores.ts";
import { searchAvailable, searchProvider } from "./search.ts";
import { providerKeyPresent } from "./keys.ts";
import { docIndex } from "./doc-index.ts";
import { library } from "./okf-library.ts";
import { metConceptsNow } from "./learner-now.ts";
import {
	extractionEnabled,
	documentToolsEnabled,
	enabledFormats,
	resolveConversationSpec,
	resolveRoleSpec,
} from "../core/settings-resolution.ts";
import { isPolicyRefusal, modelsNotConfigured, providerKeyMissing as providerKeyMissingEnvelope, type ProviderKeyMissing } from "../core/settings.ts";
import { assertWithinCap, modelGate, readSettingsView, turnSpendCapFor, unconfiguredTierRefusal } from "./model-gate.ts";
import { beginTurn, endTurn, isTurnRunning } from "./turn-liveness.ts";
import { applyParkedDismissal } from "./dismissal-park.ts";
import { notify } from "./push.ts";
import { registerTurn, rememberTurnFailure, unregisterTurn } from "./turn-runs.ts";
import { persistTurn, triggerAttribution, triggerExtraction, TurnPersistenceError } from "./turn-service.ts";
import { hasProbeDone, danglingQuestionOf } from "../core/native-messages.ts";
import { composeInstructions } from "../agent/teacher-agent.ts";
import { awaitCompaction, compactionInFlight, ensureCompacted, kickCompaction, effectiveThresholdTokens } from "./compaction.ts";
import { catalogContextLimits } from "./model-catalog.ts";
import { emit } from "../core/events.ts";
import { isNotesKind, writesGraph } from "../core/notes-canvas.ts";
import { settledTurnResponse } from "./turn-runs.ts";
import { asAgentMessages } from "../core/native-messages.ts";
import {
	ChatInputError,
	inputAppends,
	parseChatInput,
	retryDrops,
	type TurnInput,
} from "../core/input-events.ts";
import { steerDelivered } from "../core/contracts.ts";
import type {CallUsage} from "../core/contracts.ts";

/**
 * One chat turn over the server-owned native record. Framework-free (plain
 * Request/Response) so tests can drive it directly with a scripted faux
 * engine — the Next route handler in app/api/chat is a one-line wrapper.
 *
 * THE INPUT-EVENTS CONTRACT (Wave B, owner ruling 2026-09-26): POST /api/chat
 * carries {chatId, input} — one explicit event (text / answer / verdict /
 * continue), never a client transcript. The server owns the record; this
 * module is the TURN COMPOSITION ROOT: it turns the event into native
 * record appends (core/input-events.ts), builds the agent from the record
 * (the record IS the agent state — state.messages = record.messages,
 * continue()), and runs the turn as a background object (pi/ui-stream.ts).
 * Wake-pipeline steers ride the same composition (TurnInput's steer kind).
 *
 * THE SAME COMPOSITION serves both entry points: client requests and the
 * wake pipeline's server-side steers (src/server/jobs.ts) — one code path
 * for write-ahead persistence, turn liveness, and the turn services.
 */

function settlementErrorText(error: unknown): string {
	return error instanceof TurnPersistenceError ? error.message : "An error occurred.";
}

const jobRunner = createJobRunner({
	chatStore: stores.chatStore,
	jobStore: stores.jobStore,
	deliver: deliverJobResult,
	// BYOK (owner, 2026-09-22): job engines resolve the chain — role
	// override → slot → NOTHING — read FRESH per job (a settings PUT
	// between dispatch and spawn lands); an empty chain flows through as
	// undefined and the runner refuses the spawn honestly. The runner adds
	// the job's chat id (request log: a session's spend includes its jobs).
	engineFor: (role, opts) =>
		resolveEngine(role, opts),
	// Key-presence gate (provider-key interlude, 2026-09-25): the runner
	// reads the resolved engine's provider and asks THIS check (the agent
	// layer may not read the key store); a missing key refuses the spawn
	// with the 503-envelope family instead of dying mid-run.
	providerKeyMissing: (provider, tier) =>
		providerKeyPresent(provider) ? null : providerKeyMissingEnvelope(provider, [tier]),
	// Search port wave (2026-09-20): the researcher's web_search runs on the
	// injected port — resolved FRESH per job (key rotations land immediately).
	// null = honestly unavailable; the dispatch-level drop (below) uses the
	// same signal so keyless servers never see the research tool at all.
	searchProvider,
});
/** The cheap-slot topic agents (canonicalize / tagNodes / tagOpen) - ride the
 *  describer's role; shared by session extraction (below), the document
 *  service (library.ts) and the topic backfill. */
export const topicist = createTopicist({
	engineFor: (role, opts) => resolveEngine(role, opts),
	providerKeyMissing: (provider, tier) =>
		providerKeyPresent(provider) ? null : providerKeyMissingEnvelope(provider, [tier]),
});
/** The learner model's attribution service (cheap slot): links graded,
 *  untagged questions of a session to the concepts they test. Triggered
 *  after merges (below) and when turns settle; never under tests. */
export const attribution = createAttributionService({
	chatStore: stores.chatStore,
	graphStore: stores.graphStore,
	learnerStore: stores.learnerStore,
	// The whole library, independent of extraction: concept hits for question + answer.
	searchConcepts: async (query) =>
		(await docIndex.search({ query, limit: 8, includeConcepts: true, conceptsOnly: true })).hits.flatMap((h) =>
			h.kind === "concept" && h.conceptId ? [h.conceptId] : [],
		),
	extractionEnabled: () => extractionEnabled(effectiveSettings().graph),
	attributor: createAttributor({
		engineFor: (role, opts) => resolveEngine(role, opts),
		providerKeyMissing: (provider, tier) =>
			providerKeyPresent(provider) ? null : providerKeyMissingEnvelope(provider, [tier]),
	}),
});
/** The app's ONE extraction pipeline instance — both front doors share it:
 *  quiz-triggered session runs (turn-service) and notes imports
 *  (/api/graph/import) hit the same single-flight registry. */
export const extraction = createExtractionPipeline({
	...stores,
	// BYOK (owner, 2026-09-22): the extraction stages resolve the chain —
	// role override → slot → NOTHING — read FRESH per stage call; an empty
	// chain flows through as undefined and the pipeline refuses the run
	// with the typed ModelsNotConfiguredError. Direct test values still win.
	// Chat runs add the chat id (request log).
	engineFor: (role, opts) =>
		resolveEngine(role, opts),
	// Key-presence gate (provider-key interlude, 2026-09-25): same check
	// the job runner gets — a stage engine whose provider key is gone
	// refuses BEFORE any batch runs (the typed throw), never mid-run.
	providerKeyMissing: (provider, tier) =>
		providerKeyPresent(provider) ? null : providerKeyMissingEnvelope(provider, [tier]),
	// The Settings budgets, read fresh per run (per tenant): the batch/chunk
	// size (it used to stay at the factory value here while the trigger read
	// the setting) and the digest ceiling (audit B4).
	getChunkTokens: extractionBudgets.chunkTokens,
	getDigestTokens: extractionBudgets.digestTokens,
	// Push: notes imports that landed (or failed) and failed chat runs.
	onRunFinished: (run) => void notify({ kind: "extraction", ...run }),
	// Session topics: proposed labels fold onto the library's topics before the merge.
	canonicalizeTopics: (topics, existing, signal) => topicist.canonicalize(topics, existing, signal),
	// Learner model: new propositions may be the concepts of already-graded questions.
	onChatMerged: (chatId) => {
		if (process.env.NODE_ENV !== "test") attribution.schedule(chatId);
	},
});


// Wake-pipeline wiring (contracts.ts "THE ASYNC PROTOCOL" §4): the pipeline
// delivers its steers through THIS composition root (one event: the steer
// marker, appended natively under the turn claim), and crash recovery
// re-spawns orphaned sub-agent loops through THIS runner.
setTurnRunner(async (chatId, input) => {
	// Server-initiated turns (job wakes, handoffs) are never canvas-capable.
	const res = await handleChatInput(chatId, input, undefined, { canvasCapable: false });
	// Drive the stream to completion server-side — nobody else will read it,
	// and onFinish (persist, extraction, endTurn) only runs when it drains.
	await res.arrayBuffer().catch(() => undefined);
	return res.status;
});
/** The settings-resolved engine for one role — BYOK (owner, 2026-09-22):
 *  the chain (role override → slot → NOTHING) may end empty, and undefined
 *  flows through to the per-need refusal gates (runner/extraction), read
 *  FRESH so a settings PUT between dispatch and spawn lands. The role is
 *  the request log's purpose unless the caller names its own (topicist,
 *  attribution ride the describer's role). An admin can have the concept
 *  building run on Claude Code; the slot then finishes what Claude Code can't
 *  (plan limit, expired login, a refusal). */
export function resolveEngine(role: ModelRole, opts?: EngineOptions): PiEngine | undefined {
	const spec = resolveRoleSpec(role, readSettingsView());
	if (!spec) return undefined;
	const engineOpts = { purpose: role, ...opts, role };
	const slot = piEngineForSpec(spec, engineOpts);
	const claudeCode = claudeCodeConceptSpec(spec, engineOpts);
	if (!claudeCode) return slot;
	const engine = piEngineForSpec(claudeCode, engineOpts);
	return { ...engine, streamFn: (model, context, options) => withStandIn(engine.streamFn(model, context, options), () => slot.streamFn(slot.model, context, options)) };
}

/** The compaction engine for a chat whose turns run on `conversation`: the
 *  conversation engine itself (the session's own model summarizes), except
 *  for Claude Code, which only chat turns may use; its chats compact on the
 *  strong slot, and not at all (null) while that slot is unset. Throws what
 *  piEngineForSpec throws (a policy refusal, an unknown model). */
export function buildCompactionEngine(conversation: ResolvedModelSpec, strong: EffectiveSlot | null, opts: EngineOptions): PiEngine | null {
	const spec = conversation.provider === CLAUDE_CODE_PROVIDER ? strong : conversation;
	return spec ? piEngineForSpec(spec, opts) : null;
}

/** A per-user policy refusal (multi-user design §10) as its 403 envelope,
 *  else null: the cap and the model refusals answer alike. */
function policyRefusalResponse(chatId: string, err: unknown): Response | null {
	if (!isPolicyRefusal(err)) return null;
	console.info(`[chat ${chatId}] turn refused — ${JSON.stringify(err.envelope)}`);
	return Response.json(err.envelope, { status: 403 });
}

/** Start a job's sub-agent loop in the background (a side channel: the tool
 *  already returned its ack). runJob can reject outside its own failure
 *  handling (an unreadable record, an engine build that throws), and nobody
 *  awaits it — log it instead of leaving an unhandled rejection. The job
 *  stays "running" without a result, which the recovery sweep re-runs. */
function spawnJob(jobId: string, input?: Parameters<typeof jobRunner.runJob>[1]): void {
	void jobRunner.runJob(jobId, input).catch((err: unknown) => {
		console.error(`[job ${jobId}] runner crashed:`, err);
	});
}

setJobRespawn((jobId) => spawnJob(jobId));

/** The route-facing entry: parse {chatId, input} and run one turn. */
export async function handleChatRequest(
	req: Request,
	buildAgent?: (opts: AgentBuildOptions & { teaching: boolean; canvas: boolean }) => TeachingAgent,
): Promise<Response> {
	let body: { chatId?: unknown; input?: unknown; canvasCapable?: unknown };
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	const chatId = typeof body.chatId === "string" ? body.chatId : "";
	if (!chatId) return Response.json({ error: "Unknown chat" }, { status: 404 });
	let input: TurnInput;
	try {
		input = parseChatInput(body.input);
	} catch (err) {
		if (err instanceof ChatInputError) {
			return Response.json({ error: err.message }, { status: 400 });
		}
		throw err;
	}
	// The client's device report (decision 13): tablet/desktop only. Absent or
	// anything but `true` = not canvas-capable.
	return handleChatInput(chatId, input, buildAgent, { canvasCapable: body.canvasCapable === true });
}

/**
 * The turn composition: one input event → native record appends → one
 * agent turn as a background object. Also the wake pipeline's entry
 * (TurnInput's steer kind appends the marker under the same claim).
 */
export async function handleChatInput(
	chatId: string,
	input: TurnInput,
	buildAgent?: (opts: AgentBuildOptions & { teaching: boolean; canvas: boolean }) => TeachingAgent,
	turnOpts: { canvasCapable?: boolean } = {},
): Promise<Response> {
	let record = stores.chatStore.getChat(chatId);
	if (!record) {
		return Response.json({ error: "Unknown chat" }, { status: 404 });
	}

	// THE SPENDING CAP (multi-user design §10): a restricted user at or over
	// this month's cap is refused FIRST, before any gate, beginTurn or the
	// write-ahead persist, so the refused input is never saved.
	try {
		assertWithinCap();
	} catch (err) {
		const refused = policyRefusalResponse(chatId, err);
		if (refused) return refused;
		throw err;
	}

	// THE RETRY GATE (upstream issue #110): an ineligible Retry refuses with
	// a readable 400 before the model and key gates, compaction, beginTurn or
	// any write. It is revalidated after the awaited gates below too. (The
	// cap stays first: a capped user's Retry gets the cap refusal.)
	if (input.type === "retry") {
		// A retry racing a running turn is the same 409 as any send, not a
		// 400 (the running turn's write-ahead has already moved the tail).
		if (isTurnRunning(chatId)) {
			return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
		}
		try {
			retryDrops(record.messages);
		} catch (err) {
			if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
			throw err;
		}
	}

	// THE UNIVERSAL TURN GATE (BYOK, owner, 2026-09-22): a turn needs the
	// CONVERSATION chain — the chat's own model override over the strong
	// slot — and there is no factory floor; when both are empty the turn
	// refuses honestly with the machine-readable 503 envelope (new sessions
	// and continuing ones alike — wake-pipeline turns ride this same path).
	// Placement is deliberate: BEFORE beginTurn (no liveness effects), the
	// write-ahead persist (nothing durable changes), and every downstream
	// resolution (jobs/extraction gate per-need on their own tiers).
	const effective = effectiveSettings();
	const requested = resolveConversationSpec(record.settings, effective.models.strong);
	if (!requested) {
		// A restricted user cannot fix an empty strong tier through the setup
		// flow (the admin's policy sets it), so theirs is the 403 model refusal,
		// which never opens the setup dialog.
		const restricted = unconfiguredTierRefusal("strong");
		const envelope = restricted ?? modelsNotConfigured(["strong"]);
		console.info(`[chat ${chatId}] turn refused — ${JSON.stringify(envelope)}`);
		return Response.json(envelope, { status: restricted ? 403 : 503 });
	}
	// Per-user models (multi-user design §10): the conversation runs on the
	// spec the gate allows (a disallowed chat model falls back to the policy's
	// strong slot), resolved here so the key gate below checks the provider
	// that will actually run; no slot to fall back to is a 403.
	// The session's request-log identity: every call of this chat carries it.
	const chatKind = record.kind === "practice" ? "practice" : isNotesKind(record.kind) ? "notes" : "teach";
	// The turn's own identity (the same purpose the turn engine below uses), so
	// the gate sees a chat turn: Claude Code admits nothing else.
	const turnPurpose = record.kind === "practice" ? "practice" : isNotesKind(record.kind) ? "notes" : hasProbeDone(record.messages) ? "teacher" : "prober";
	let conversation: typeof requested;
	try {
		conversation = modelGate(requested, { purpose: turnPurpose, chatId, chatKind });
	} catch (err) {
		const refused = policyRefusalResponse(chatId, err);
		if (refused) return refused;
		throw err;
	}

	// THE KEY-PRESENCE GATE (provider-key interlude, owner, 2026-09-25): a
	// pinned model is not enough — its PROVIDER's key must be present, or
	// the turn dies mid-stream masked to a generic error. Truth is env-first
	// (providerKeyPresent reads what pi-ai would read at request time), so
	// an env-shadowed key passes. Same placement discipline as the models
	// gate: BEFORE beginTurn (no liveness effects) and the write-ahead
	// persist (nothing durable changes); wake-pipeline turns ride the same
	// path. The affected tier is strong — the conversation chain's own tier
	// (a chat.model override still resolves through it).
	if (!providerKeyPresent(conversation.provider)) {
		const envelope = providerKeyMissingEnvelope(conversation.provider, ["strong"]);
		console.info(`[chat ${chatId}] turn refused — ${JSON.stringify(envelope)}`);
		return Response.json(envelope, { status: 503 });
	}

	// THE COMPACTION GATE (owner round 14, 2026-10-05 — the structural
	// ruling: NOTHING model-facing for this chat interleaves with a
	// running compaction): await any in-flight compaction (the settle
	// kick usually finished inside the learner's answer pause), and if
	// the record is STILL over threshold, compact synchronously — this
	// request waits. Skipped under tests (the extraction precedent);
	// placement mirrors the BYOK/key gates — BEFORE appends and
	// beginTurn, no liveness effects — and the record re-reads after
	// because compaction inserts the marker.
	// The gate's engine summarizes, so it logs as compaction; the turn builds
	// its own engine off the same spec below (teacher / prober / practice).
	// A Claude Code chat compacts on the strong slot (buildCompactionEngine).
	let compactionEngine: PiEngine | null;
	try { compactionEngine = buildCompactionEngine(conversation, effective.models.strong, { purpose: "compaction", chatId, chatKind }); }
	catch (err) { return policyRefusalResponse(chatId, err) ?? Response.json({ error: "The selected model is unavailable." }, { status: 503 }); }
	if (compactionEngine) {
		const modelIdForCompaction = `${compactionEngine.model.provider}:${compactionEngine.model.id}`;
		await ensureCompacted(
			{
				chatStore: stores.chatStore,
				engine: compactionEngine,
				modelId: modelIdForCompaction,
				kind: record.kind === "practice" ? "practice" : isNotesKind(record.kind) ? "notes" : hasProbeDone(record.messages) ? "teach" : "probe",
				thresholdTokens: effectiveThresholdTokens(
					effective.compaction?.thresholdTokens,
					catalogContextLimits().get(modelIdForCompaction),
				),
				systemPromptTokens: Math.ceil(composeInstructions(record.kind === "practice" ? "practice" : isNotesKind(record.kind) ? "notes" : "teacher").length / 4),
			},
			chatId,
		);
	}
	// The wait holds for every turn (also one with no engine to compact with,
	// and under tests, where the gate's own compaction is skipped), and it
	// holds AT THE CLAIM: a compaction may start while this request awaits
	// above (the previous turn's settle kick), so wait until none is in
	// flight. From the last check to beginTurn there is no await, so none can
	// start before the claim, and the record is read after it.
	while (compactionInFlight(chatId)) await awaitCompaction(chatId);
	const compactedRecord = stores.chatStore.getChat(chatId);
	if (!compactedRecord) return Response.json({ error: "Unknown chat" }, { status: 404 });
	record = compactedRecord;
	// Recompute Retry eligibility on current truth, still before beginTurn:
	// a compaction marker or another writer may have landed during the
	// awaits. These omissions affect ONLY the agent context, never the
	// saved record.
	let retryOmissions = new Set<string>();
	if (input.type === "retry") {
		try {
			retryOmissions = retryDrops(record.messages);
		} catch (err) {
			if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
			throw err;
		}
	}

	// The input's native appends (pure; the honest 400 for an answer with no
	// pending question call). Computed BEFORE beginTurn so a refused input
	// leaves no liveness effects; read against the CURRENT record. Wave C:
	// the idle wake carries EVERY queued marker (steerDelivered filters a
	// re-fire of an already-landed one) - with claimSteers gone, this wake
	// input is the only steer appender; in-run delivery rides pi's own
	// follow-up queue and never builds an input event at all.
	let appends;
	try {
		appends =
			input.type === "steers"
				? input.steers.filter((s) => !steerDelivered(record.messages, s.id))
				: inputAppends(record, input, {
						drawingExists: (id, drawingId) => stores.drawingStore.getScene(id, drawingId) !== null,
						attachmentExists: (id, ref) =>
							ref.kind === "image" ? stores.attachmentStore.getImage(id, ref.id) !== null : stores.drawingStore.getScene(id, ref.id) !== null,
					});
	} catch (err) {
		if (err instanceof ChatInputError) {
			return Response.json({ error: err.message }, { status: 400 });
		}
		throw err;
	}

	// AGENT CONSTRUCTION BRANCH (docs/probe-teach-split.md §2): the transcript
	// is the seam — a concluded probe_done in the record means the probe is
	// concluded: build the TEACHER (planning + the full toolset). Otherwise
	// the session is still probing: build the PROBER (quiz/ask + probe_done).
	// Both share this whole composition (write-ahead persist, liveness,
	// steers, usage, extraction) — only the agent differs.
	const merged = [...record.messages, ...appends];
	// Retry preserves every persisted attempt. Pi needs a non-assistant tail
	// to start continue(), so its temporary history omits the trailing
	// failures only. Settlement counts that SAME temporary prefix, or the
	// retained failures would make persistTurn skip genuinely new output.
	const agentMessages = input.type === "retry" ? merged.filter((m) => !retryOmissions.has(m.id)) : merged;
	const teaching = hasProbeDone(agentMessages);
	// BYOK (owner, 2026-09-22): the conversation chain was resolved by the
	// turn gate above (chat.model override → strong slot → refused) — the
	// engine build is pure from here; thinking levels clamp natively.
	// CANVAS TURNS RUN ON THE SESSION MODEL (owner, 2026-10-28): there is no
	// canvas model slot; the conversation engine (chat model, else the strong
	// slot) runs every turn. The send_to_user gate, the usage stamp, the
	// spend-cap price and the drawing context all read it. Same spec as the
	// compaction gate's engine, its own purpose. Built HERE, before any
	// persist and beginTurn: the build passes the per-user gate (multi-user
	// design §10), and a synchronous compaction above may just have spent
	// past the cap, so a refusal must leave neither a saved input nor a
	// claimed turn.
	let engine: PiEngine;
	try {
		engine = piEngineForSpec(conversation, {
			purpose: record.kind === "practice" ? "practice" : isNotesKind(record.kind) ? "notes" : teaching ? "teacher" : "prober",
			chatId,
			chatKind,
			// The admin's cache-retention choice applies to this conversation
			// engine only: compaction, roles, jobs and extraction keep pi's default.
			cacheRetention: conversationCacheRetention(),
		});
	} catch (err) {
		// A model the compaction gate did not build (a Claude Code chat compacts
		// on the strong slot) can still be missing here: the same 503.
		const refused = policyRefusalResponse(chatId, err);
		if (refused) return refused;
		console.info(`[chat ${chatId}] turn refused - the model is unavailable:`, err);
		return Response.json({ error: "The selected model is unavailable." }, { status: 503 });
	}

	// THE PARALLEL-QUESTION GATE (owner, 2026-10-03 — the deepseek parallel
	// batch incident): an answer that leaves a SIBLING question dangling
	// defers its wake. The dock advances to the next question (the client's
	// optimistic result + record-changed carry the view); the LAST answer
	// fires the one reaction turn with every result ADJACENT to its calling
	// assistant message — the provider shape law (a tool result appended
	// after an intervening assistant message is rejected, which stranded
	// the sibling question permanently pre-fix). Nothing else can generate
	// while a question dangles (job wakes wait, continuation folds refuse,
	// the composer gates), so adjacency holds by construction.
	if (input.type === "answer" && danglingQuestionOf(merged) !== null) {
		try { stores.chatStore.saveMessages(chatId, merged); }
		catch (err) {
			console.error(`[chat ${chatId}] write-ahead persist failed:`, err);
			return new Response("Your input could not be saved. Please try again.", { status: 500 });
		}
		emit("record-changed", { chatId });
		return settledTurnResponse(); // the cheap terminal — no beginTurn, no turn
	}

	// One turn per chat, ever. A second request while a turn runs means a
	// stale/remounted client raced a live one — letting it through would
	// double-run the teacher and clobber the first turn's persist.
	if (!beginTurn(chatId)) {
		console.info(`[chat ${chatId}] turn already in flight — request rejected`);
		return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
	}

	// Everything after the claim runs inside this try: whatever throws
	// before the turn is live (spend cap, prompt, agent construction)
	// lands in the catch below, which releases the claim.
	try {
		// Write-ahead persistence: the input's native appends go on disk BEFORE
		// the turn starts - the learner's answer is durable the instant the
		// request arrives, and any remount, second tab, or server crash reads
		// truth instead of the pre-answer record. (Wave C: the wake's markers
		// ride this same write-ahead - the pump de-queued them at fire, so this
		// is the ONLY copy ever appended.)
		try {
			stores.chatStore.saveMessages(chatId, merged);
		} catch (err) {
			console.error(`[chat ${chatId}] write-ahead persist failed:`, err);
			endTurn(chatId);
			return new Response("Your input could not be saved. Please try again.", { status: 500 });
		}
		// Visibility bookkeeping is not the canonical save. Its failure must
		// neither misreport a saved input as lost nor prevent the turn running.
		try {
			noteSteersDurable(chatId, merged);
		} catch (err) {
			console.error(`[chat ${chatId}] input visibility bookkeeping failed:`, err);
		}

		// MONEY CHANNEL (wave 4): one collector per request, fed by the agent's
		// message_end events. Every model call's usage lands in the chat record's
		// append-only turns log at onFinish — idempotent per turn id.
		const turnUsageId = crypto.randomUUID();
		const steps: CallUsage[] = [];
		const callUsageOf = (usage: Usage): CallUsage => ({
			inputTokens: usage.input,
			outputTokens: usage.output,
			cacheReadTokens: usage.cacheRead,
			cacheWriteTokens: usage.cacheWrite,
			cacheWrite1hTokens: usage.cacheWrite1h ?? 0,
			// Optional in pi's Usage — persisted as 0, never dropped.
			reasoningTokens: usage.reasoning ?? 0,
		});
		const collectUsage = (usage: Usage) => {
			steps.push(callUsageOf(usage));
		};
		// The drawing reader runs on the vision slot, not the session model: its
		// calls go into their OWN entry stamped with the reader's model, so they
		// are priced at its rates (the compaction precedent: one entry per model).
		const reader: { id: string; model?: string; steps: CallUsage[] } = { id: crypto.randomUUID(), steps: [] };

		// Provider-qualified stamp (model slots wave): matches the price table's
		// provider:id keys.
		const modelId = `${engine.model.provider}:${engine.model.id}`;
		// Tests inject a factory: the agent is stateless per turn, so each
		// request builds a fresh one off the record — the factory mirrors that
		// seam exactly. Wave B: the record IS the agent state (native messages;
		// the record's id field strips at the wire in toLlmMessages).
		// CROSS-STREAM SEAM (P2 reconciliation, 2026-09-19): `toolToggles`
		// rides the build opts as the user-level DELTA map (absent key =
		// enabled). The definitive toggleable set is TOGGLEABLE_TOOLS — the
		// sub-agent JOB tools (research/demo/visual; adjudicated with the
		// user: quiz/ask/fs/plan/probe_done are always-on).
		// DRAWINGS (PR 2, Task 10): the active task's drawing as the model reads
		// it (the image for a vision model, plus the vision-slot reader's
		// transcript, cached per drawing). Time-bounded; never fails the turn.
		// ATTACHMENTS (images and free drawings on messages and thinking): the same reader and money channel; the
		// current input's attachments are read (and shown to a vision model), older ones ride as their cached
		// description (server/attachment-context.ts). Both contexts are prepared together, so their time bounds
		// overlap instead of adding up.
		const transcriber = createDrawingTranscriber({ engineFor: (role, opts) => resolveEngine(role, { ...opts, chatId, chatKind }) });
		const onReaderUsage = (usage: Usage, model: string) => {
			reader.model = model;
			reader.steps.push(callUsageOf(usage));
		};
		const [drawing, attachments] = await Promise.all([
			prepareDrawingContext({ id: chatId, messages: agentMessages }, engine, {
				drawingStore: stores.drawingStore,
				transcriber,
				onUsage: onReaderUsage,
			}).catch((err: unknown) => {
				console.error(`[chat ${chatId}] drawing context failed:`, err);
				return undefined;
			}),
			prepareAttachmentContext({ id: chatId, messages: agentMessages }, engine, {
				attachmentStore: stores.attachmentStore,
				drawingStore: stores.drawingStore,
				transcriber,
				onUsage: onReaderUsage,
			}).catch((err: unknown) => {
				console.error(`[chat ${chatId}] attachment context failed:`, err);
				return undefined;
			}),
		]);
		// One uniquifier per turn, shared by the wire (runPiTurn) and the tools,
		// so a tool keys on the id the record will hold (see call-ids.ts).
		const callIds = new ToolCallIdUniquifier(collectToolCallIds(merged));
		const agentOpts: AgentBuildOptions = {
			resolveCallId: (id) => callIds.resolve(id),
			engine,
			drawing,
			attachments,
			messages: asAgentMessages(agentMessages),
			onUsage: collectUsage,
			// The runaway-turn spend cap (turn-guard.ts): the same price
			// computation the money channel folds with; unknown cost = null.
			// A restricted user's turn is also clamped to their remaining month.
			spendCapUsd: turnSpendCapFor(effective.agent.turnSpendCapUsd),
			stepCost: (usage) => callCost(callUsageOf(usage), modelId),
			toolToggles: effective.agent.tools,
			quizMechanic: effective.agent.quizMechanic,
			// Debug (owner, 2026-10-04): teacher/prober raw provider events under
			// LH_PROVIDER_EVENTS=1 (provider-events.ts); no-op otherwise.
			chatId,
			// The prompt-override switches (P2, 2026-09-19): same resolution
			// point as the tool delta — the agent layer composes the system
			// prompt fresh per turn, swapping in any enabled override segments.
			promptSwitches: effective.agent.prompts,
		};
		// PRACTICE BRANCH (owner design, 2026-10-04): a kind:"practice"
		// session builds the practitioner from turn 1 — no prober→teacher
		// split, no plan/question/job tools; the whole registry is
		// problem + conclude. buildAgent stays honored (the test seam is
		// uniform across kinds).
		// The canvas tools exist only when the chat enabled the canvas AND this
		// request came from a canvas-capable device (a phone turn and every
		// server-initiated turn run without them; `grade` stays armed whenever a
		// task is open - tools.ts gradeFor).
		const canvas = record.settings?.canvas === true && turnOpts.canvasCapable === true;
		const onBoardChanged = () => emit("board-changed", { chatId });
		const constructed: TeachingAgent = buildAgent
			? buildAgent({ ...agentOpts, teaching, canvas })
			: isNotesKind(record.kind)
			? createNotesAgent(
					{
						chatId,
						chatStore: stores.chatStore,
						drawingStore: stores.drawingStore,
						onBoardChanged,
						libraryRoot: PATHS.okf,
						libraryBeforeAccess: () => library.ensureFresh(),
						...(documentToolsEnabled(effective) ? { documents: docIndex } : {}),
					},
					agentOpts,
				)
			: record.kind === "practice"
				? createPracticeAgent(
						{
							chatId,
							chatStore: stores.chatStore,
							// TARGET VALIDATION (owner round 9): the practice tools read the
							// WHOLE graph fresh per pose — targets validate against every
							// proposition, not just the session's picks (pickless sessions
							// and future graph-tools poses stay valid).
							graphNodes: () => stores.graphStore.readNodes(),
							// THE RARELY-NEEDED SET (owner round 10): research job
							// (same runner/gating as the teacher's — research honestly
							// absent when no engine is live) and the map readers behind
							// the SAME settings gate as the prober's.
							jobs: {
								chatId,
								jobStore: stores.jobStore,
								spawn: (job, input) => spawnJob(job.id, input),
								searchAvailable,
							},
							libraryRoot: PATHS.okf,
							libraryBeforeAccess: () => library.ensureFresh(),
							formats: enabledFormats(effective),
							canvas,
							drawingStore: stores.drawingStore,
							onBoardChanged,
							// The learner's document library (PR I), behind agent.documentTools.
							...(documentToolsEnabled(effective) ? { documents: docIndex } : {}),
						},
						agentOpts,
					)
				: teaching
				? createTeacherAgent(
						{
							chatId,
							chatStore: stores.chatStore,
							jobStore: stores.jobStore,
							spawn: (job, input) => spawnJob(job.id, input),
							// The registry drop's signal (2026-09-20): no live engine
							// = no research tool in the teacher's registry.
							searchAvailable,
							libraryRoot: PATHS.okf,
							libraryBeforeAccess: () => library.ensureFresh(),
							// The questions' `concepts` tags validate against the whole graph.
							graphNodes: () => stores.graphStore.readNodes(),
							metConcepts: metConceptsNow,
							formats: enabledFormats(effective),
							canvas,
							drawingStore: stores.drawingStore,
							onBoardChanged,
							...(documentToolsEnabled(effective) ? { documents: docIndex } : {}),
						},
						agentOpts,
					)
				: createProberAgent(
						{
							chatId,
							chatStore: stores.chatStore,
							deliver: (steer) => void deliverJobResult(steer),
							// Fix wave (2026-09-20): the prober carries research
							// dispatch (owner ruling — phase-omnipresent), so its ctx
							// needs the same job wiring as the teacher's.
							jobStore: stores.jobStore,
							spawn: (job, input) => spawnJob(job.id, input),
							searchAvailable,
							libraryRoot: PATHS.okf,
							libraryBeforeAccess: () => library.ensureFresh(),
							// The questions' `concepts` tags validate against the whole graph.
							graphNodes: () => stores.graphStore.readNodes(),
							formats: enabledFormats(effective),
							canvas,
							drawingStore: stores.drawingStore,
							onBoardChanged,
							...(documentToolsEnabled(effective) ? { documents: docIndex } : {}),
						},
						agentOpts,
					);

		// A test-injected agent gets no usage collector (tests assert the
		// transcript, not the money channel); when it's ours, usage flows through
		// the factory's subscription (wired above via onUsage).
		// THE TURN AS A BACKGROUND OBJECT (owner ruling, 2026-09-25):
		// runPiTurn executes decoupled from this response — the POST stream
		// is just the FIRST subscriber (a view). A client disconnect can no
		// longer abort the turn; the remote kill is the abort channel, and
		// late views reattach via GET /api/chats/[id]/stream.
		// Wave C (owner correction, 2026-09-26 — steering): register the live
		// agent BEFORE runPiTurn — the loop's start steering-poll drains the
		// queue SYNCHRONOUSLY inside that call, so a later registration would
		// miss it. Registration also steers any pending registry markers into
		// this run: a marker parked behind a just-answered quiz rides THIS
		// run's first LLM call (the native replacement for continuation
		// coalescing). Settlement still cannot beat the flow below: it needs
		// a streamed response, which never happens inside the constructor.
		registerLiveAgent(chatId, constructed, input.type !== "steers" && input.type !== "continue",
			input.type === "steers" ? new Set(appends.map((message) => message.id)) : undefined);
		// Debug recorder run marker (owner, 2026-10-04): correlates the
		// JSONL event stream with the record's turns; no-op unless
		// LH_PROVIDER_EVENTS=1.
		providerEventNote(chatId, "turn", `run start (base: ${agentMessages.length} messages)`);
		const handle = runPiTurn({
			agent: constructed,
			// The coalescing window seam (COMPACTION LAW, 2026-10-09): tests
			// tighten it via LH_UPDATE_FLUSH_MS; production rides the 100ms
			// default in ui-stream.
			...(process.env.LH_UPDATE_FLUSH_MS ? { updateFlushMs: Number(process.env.LH_UPDATE_FLUSH_MS) } : {}),
			// THE LACAN FIX (2026-10-04): the uniquifier (built above) is seeded
			// with every tool-call id the record already holds — a provider that resets
			// ids per response (DeepSeek) then gets fresh unique ids for this
			// turn's calls at the wire boundary, on the wire, in the record,
			// and in the next turn's context alike.
			uniquifier: callIds,
			// Stream-level failures are provider/transport internals — masked,
			// like the SDK defaults. Tool-input validation messages never
			// route through here: they ride the error-result path and reach the
			// transcript directly (the retry context the model saw).
			onError: (error) => {
				console.error(`[chat ${chatId}] turn error:`, error);
				return "An error occurred.";
			},
			onSettleError: settlementErrorText,
			onSettleFailure: (error, reportedErrorText) => {
				// POST only acknowledges acceptance; the submitter may attach
				// after this turn has already failed and left the registry.
				rememberTurnFailure(chatId, reportedErrorText ?? settlementErrorText(error));
				endTurn(chatId);
				unregisterTurn(chatId);
				unregisterLiveAgent(chatId);
				// The canonical save may have succeeded before later bookkeeping
				// threw. Reconcile against actual durability, never replay input
				// merely because usage/extraction/other settlement work failed.
				const persisted = stores.chatStore.getChat(chatId)?.messages ?? [];
				reconcileUserSteers(chatId, persisted);
				settleSteers(chatId, persisted, true, constructed);
			},
			onFinish: (turnMessages, isAborted, viewers) => {
				// Wave B: the record write is the agent's own final state —
				// the new messages are the slice past the temporary agent
				// prefix (a Retry's saved record still holds its failures).
				const stamped = persistTurn(stores.chatStore, chatId, agentMessages.length, turnMessages, isAborted);
				noteSteersDurable(chatId, stores.chatStore.getChat(chatId)?.messages ?? stamped);
				// usage log append (idempotent per turn id) — the stats bar
				// refolds this on the client after the turn settles. The
				// provenance message is the turn's FIRST new assistant message.
				const response = stamped.find((m) => (m as { role?: string }).role === "assistant");
				// The reader ran first, so its entry goes first.
				if (response && reader.model !== undefined && reader.steps.length > 0) {
					stores.chatStore.appendTurnUsage(chatId, {
						id: reader.id,
						messageId: response.id,
						at: new Date().toISOString(),
						model: reader.model,
						steps: reader.steps,
					});
				}
				if (response && steps.length > 0) {
					stores.chatStore.appendTurnUsage(chatId, {
						id: turnUsageId,
						messageId: response.id,
						at: new Date().toISOString(),
						model: modelId,
						steps,
					});
				}
				// GRAPH GATE (settings-storage wave, 2026-09-19): the write channel —
				// extraction, its auditor — dies with the master switch.
				// PRACTICE (owner, 2026-10-04): practice sessions write nothing —
				// no extraction, no graph, no coverage (v1: the session itself
				// is the deliverable).
				if (writesGraph(record.kind) && extractionEnabled(effective.graph)) {
					// Fresh per-turn read of the graph section's chunk budget
					// (extraction-UX redesign, 2026-09-24): the trigger compares
					// against it and the pipeline's batches share it.
					triggerExtraction(stores, extraction, chatId, effective.graph.extractionChunkTokens);
				}
				// Graded questions of this session that still need their concepts:
				// linked by searching the whole library, so independent of extraction.
				if (writesGraph(record.kind)) triggerAttribution(attribution, chatId);
				// PARKED DISMISSAL (owner, 2026-10-04): a dismissal that arrived
				// mid-turn was parked by the dismiss route (202); now that
				// persistTurn has landed the turn's messages, apply it against
				// real truth — BEFORE endTurn, so "turn-settled" guarantees a
				// subsequent fetch reads the dismissal already in the record
				// (the same ordering law as persistTurn itself).
				applyParkedDismissal(stores.chatStore, chatId);
				// LAST: a poller that sees not-in-flight must read an already-persisted
				// record — endTurn only after persistTurn has done its job.
				endTurn(chatId);
				// And only then does the turn stop being a running object
				// (background-turn wave, 2026-09-25): a reattach that finds
				// nothing must find the persisted record current — the same
				// ordering rule as endTurn.
				unregisterTurn(chatId);
				// PUSH: the teacher answered while nobody was attached to the
				// live stream (viewers = views open when the turn ended; wake
				// turns have none by construction). An abort is the learner's
				// own action, so it never pushes.
				if (!isAborted && viewers === 0) {
					void notify({ kind: "turn", chatId, title: stores.chatStore.getChat(chatId)?.title ?? "" });
				}
				// Wave C steer settlement: the live agent is dead (no more
				// followUp handoffs) - reconcile the steer registry against
				// what this run actually persisted (in-run injections
				// resolve; stranded markers return to pending), then let
				// the pump take any stragglers down the idle wake.
				unregisterLiveAgent(chatId);
				settleSteers(chatId, stamped, false, constructed);
				// Composer steers (2026-10-03): delivered ids dropped, stranded
				// ones stay parked for the chat's next run (the registry is the
				// stranding safety net — the agent's undrained copy died above).
				reconcileUserSteers(chatId, stamped);
				// THE SETTLE KICK (owner round 14): the turn settled — if the
				// projection is now over threshold, the summary starts in the
				// background, INSIDE the learner's reading/answering pause
				// (question/problem poses end runs, so this moment is always a
				// between-runs window). The next turn's ensureCompacted gate
				// awaits whatever this leaves running; a lost engine or a
				// beneath-threshold record is a silent no-op. Skipped under
				// tests (the extraction precedent — scripted chats are
				// fixtures; the service itself is pinned directly).
				if (process.env.NODE_ENV !== "test")
					kickCompaction(() => {
						const fresh = effectiveSettings();
						const spec = resolveConversationSpec(stores.chatStore.getChat(chatId)?.settings, fresh.models.strong);
						if (!spec) return null;
						let kickEngine: PiEngine | null;
						const freshRecord = stores.chatStore.getChat(chatId);
						if (!freshRecord) return null;
						try { kickEngine = buildCompactionEngine(spec, fresh.models.strong, { purpose: "compaction", chatId, chatKind }); } catch { return null; }
						if (!kickEngine) return null;
						const kickModelId = `${kickEngine.model.provider}:${kickEngine.model.id}`;
						return {
							chatStore: stores.chatStore,
							engine: kickEngine,
							modelId: kickModelId,
							kind: freshRecord.kind === "practice" ? "practice" : isNotesKind(freshRecord.kind) ? "notes" : hasProbeDone(freshRecord.messages) ? "teach" : "probe",
							thresholdTokens: effectiveThresholdTokens(
								fresh.compaction?.thresholdTokens,
								catalogContextLimits().get(kickModelId),
							),
							systemPromptTokens: Math.ceil(composeInstructions(freshRecord.kind === "practice" ? "practice" : isNotesKind(freshRecord.kind) ? "notes" : "teacher").length / 4),
						};
					}, chatId);
			},
		});
		// The turn is now a live background object: register it so any view
		// can reattach (GET /api/chats/[id]/stream) or remotely abort it
		// (POST /api/activity/abort, kind "turn"). Registration after the
		// runPiTurn call is race-free: the agent loop only ticks in later
		// microtasks, so settle (and thus unregister) cannot beat us here.
		registerTurn(chatId, handle);
		// CONNECTION DIET B (owner, 2026-10-10 — the parallel-session freeze
		// postmortem): the POST no longer holds the turn's SSE stream open for
		// its whole duration. It acknowledges acceptance and CLOSES; the
		// submitter attaches through GET /api/chats/[id]/stream — the same
		// universal reattach wire a returning visitor uses. The browser's
		// 6-connections-per-origin pool is the scarce resource: a submission
		// must cost zero permanently-held slots beyond the one live view. The
		// turn itself is a server-side process (ruling 2026-09-25) — it never
		// needed this connection, only a view did.
		return Response.json({ ok: true });
	} catch (err) {
		// The stream never started, so no onFinish will fire — clear the registry
		// or a malformed request would lock the chat until the TTL eviction.
		endTurn(chatId);
		// Wave C: the live-agent registration (if it happened) dies with the
		// turn here too - nothing was handed (the loop never ticked).
		unregisterLiveAgent(chatId);
		console.error(`[chat ${chatId}] turn failed to start:`, err);
		// The write-ahead save is this try's first statement and returns on its
		// own failure, so the input IS on disk here: open views refetch it
		// rather than offer a resend that would duplicate it.
		emit("record-changed", { chatId });
		return Response.json({ error: "Failed to start the turn" }, { status: 500 });
	}
}
