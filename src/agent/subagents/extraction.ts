import * as crypto from "node:crypto";
import * as path from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type, type Static, type TSchema } from "typebox";
import { toToolResult } from "../tool-execute.ts";
import type { ModelRole } from "../../../config.ts";
import {
	FACTORY_SETTINGS,
	ModelsNotConfiguredError,
	ProviderKeyMissingError,
	type ProviderKeyRejectedError,
	isPolicyRefusal,
	keyRejectionOf,
	policyRefusalOf,
	ROLE_SLOT,
	type ModelSlotName,
	type ProviderKeyMissing,
} from "../../core/settings.ts";
import type { EngineOptions, PiEngine } from "../models.ts";
import { runSubagent } from "./pi-run.ts";
import { withBgLlmSlot } from "./bg-llm-semaphore.ts";
import type {
	AuditVerdicts,
	CallUsage,
	ChatRecord,
	ExtractionRunUsage,
	ExtractionStageUsage,
	SessionFindings,
} from "../../core/contracts.ts";
import { getGraph, mergeFindings, mergeTopicRows, type DerivedGraph, type EmissionStats, type GraphDeps } from "../../core/graph.ts";
import type { DocumentSection } from "../../core/contracts/documents.ts";
import { MAX_TOPICS_PER_PROPOSITION, canonicalTopics, canonicalizeAndStoreTopics, topicsByNode } from "../../core/topics.ts";
import { normalizeTopics } from "../../core/documents.ts";
import { chunkDocument, documentChunkView, type DocumentChunk } from "./section-chunks.ts";
import type { GraphStore } from "../../core/ports.ts";
import { emit } from "../../core/events.ts";
import { settleGraphLayout } from "../../core/layout-settle.ts";
import { batchRuns, batchTag, coverageOf, messageViewLines } from "../../core/coverage.ts";
import { registryKey, requireTenant } from "../../core/tenant-context.ts";
import { failedOutputCallIds, type LhMessage } from "../../core/native-messages.ts";
import { prepareAuditorReview } from "../tools/graph.ts";
import { runSubmitAgent, healStringifiedArrays } from "./submit-agent.ts";
import { boundedSourceDigest, createDigestTools, type DigestTier } from "./source-digest.ts";

/**
 * The extraction pipeline (vision §1 construction, 2026-09-02 redesign;
 * relinked 2026-09-27) — the sole graph writer. Three stages, one
 * orchestrator (the spine stage came and went, 2026-09-30: serialized
 * digest-aware extraction replaced it — the owner's live test showed
 * the post-hoc assembly pass added complexity without perceptible
 * gain; the extractor itself is the assembler now):
 *
 *   extractor (LLM)  the ONE stage that sees the raw source (a session
 *                    rendered as the teacher's prose — each passage
 *                    labeled with its ACTUAL message id, "TEACHER [id]",
 *                    owner 2026-10-13 — or a notes file verbatim, walked
 *                    in stretches) → submits NEW core ideas + reasoning
 *                    chains (owner redesign, 2026-09-30); a session
 *                    submit additionally carries each proposition's
 *                    messageId — the anchor the merger stamps into the
 *                    node's message-granular provenance (2026-10-13).
 *                    DIGEST-AWARE (2026-09-30 evening):
 *                    when the source already yielded material, the
 *                    prompt carries THE GRAPH SO FAR (that source's
 *                    propositions + chains, ids verbatim) and the
 *                    extractor builds on it — referencing existing ids
 *                    instead of restating, leaning on established
 *                    conclusions as premises (BOUNDED, 2026-11-12:
 *                    over graph.extractionDigestTokens it compacts into
 *                    tiers that keep every earlier idea reachable —
 *                    source-digest.ts). Stretches of one source
 *                    run SERIALLY (each extract reads every earlier
 *                    merge); tree-blind, FULLY TRUSTED — nothing
 *                    downstream re-checks it.
 *   auditor (LLM)    never sees the source. Its job is IDENTITY: for each
 *                    NEW proposition, linkTo an existing graph node or
 *                    create — decided by EXPLORING the graph through
 *                    tools (find_candidates / list_sessions / list_propositions),
 *                    not by an injected graph dump (context bloat,
 *                    owner 2026-09-27). Links are its ONLY deliverable
 *                    — it never mints edges (owner 2026-09-28: the
 *                    graph connects across sources solely through
 *                    identified equivalences). Input is PROPOSITIONS
 *                    only — never chains (owner 2026-09-30).
 *   merger (core)    mergeFindings() → deterministic ledger appends +
 *                    chain simplification (2026-09-30 evening: the
 *                    ancestry-cover / prefer-fewest-premises pass that
 *                    strips redundant derivations — core/graph.ts)
 *
 * The events ledger is GONE (2026-09-27): quiz outcomes and understanding
 * observations are no longer formalized in the graph — the graph is purely
 * extracted reasoning chains (nodes + edges).
 *
 * The extractor is a single-tool-call worker (one TypeBox-validated submit
 * call — a pi agent purely so the model can retry a schema-invalid call).
 * The auditor is a small AGENTIC loop: exploration tools plus one submit.
 *
 * Created via createExtractionPipeline(deps) — the composition root
 * (chat-handler) injects the storage ports + models; this module never
 * imports an adapter. runExtraction is single-flight per chat: a second
 * trigger while one run is in flight is a no-op (the next trigger picks up
 * whatever the in-flight run missed). On failure nothing is checkpointed —
 * the next trigger re-runs the whole thing.
 *
 * The FORMAT-AGNOSTIC FRONT DOOR (2026-09-13): importNotes() runs the SAME
 * three stages over raw personal notes (arbitrary format — no chat, no
 * session, no message ids). A notes-mode extractor prompt replaces the
 * session one; the auditor and merger are shared (identity + deterministic
 * appends don't care where text came from). Provenance is the file itself:
 * source ids ("src_" + path hash) play the chatId role in mappings and
 * checkpoints, and the source record (graphStore sources seam) carries
 * the file path + the run's usage.
 *
 * Observability (§5 baseline): every stage logs one line per step, its
 * start, and its duration; the pipeline logs a failure line before
 * rethrowing, so the server log reads start → stage timings → merged
 * stats (or failed) for every run.
 */

// ─── the source view (what the extractor sees) ──────────────────────────────

/**
 * The extraction view: the session as TEACHER PROSE ONLY (owner ruling,
 * 2026-09-28 — supersedes the 2026-09-27 whole-session markdown view),
 * each passage labeled with its actual message id (2026-10-13). The
 * shared markdown engine (core/session-markdown.ts) keeps the full session
 * format for the future user-facing export; the extractor no longer uses
 * it.
 */

/** The whole-record view (used by callers that render a full session;
 *  the pipeline itself batches). TEACHER PROSE ONLY (owner, 2026-09-28),
 *  passages labeled with their message ids (2026-10-13).
 */
export function transcriptView(record: ChatRecord): string {
	return proseView(record.messages, record.title);
}

/** The extraction view under the teacher-prose ruling (owner, 2026-09-28):
 *  ONLY learner-facing teacher prose (text or send_to_user) — no learner
 *  messages, thinking, other tool calls/results, or quiz blocks — labeled with
 *  its ACTUAL message id (owner, 2026-10-13): the view lines ARE
 *  core/coverage.ts messageViewLines ("TEACHER [id] text"), the exact
 *  lines the coverage fingerprints hash, so the extractor can anchor
 *  every proposition to the passage it came from (the session submit's
 *  required messageId). The shared markdown engine stays reserved for the
 *  future user-facing export. */
function proseView(
	messages: ReadonlyArray<LhMessage>,
	title?: string,
	failedOutputCalls: ReadonlySet<string> = failedOutputCallIds(messages),
): string {
	const lines = messages.flatMap((message) => messageViewLines(message, message.id, failedOutputCalls));
	const head = title && title.length > 0 ? `# ${title}\n\n` : "";
	return head + lines.join("\n\n");
}

// ─── the extractor ──────────────────────────────────────────────────────────

const propositionProps = {
	id: Type.String({ description: 'Local id: "p1", "p2", … — referenced by chains in this call.' }),
	name: Type.String({
		description:
			"A very short label — established terminology, the term the discipline itself uses, a glossary " +
			"headword a textbook would print ('Will to power', 'Divine command theory'). Not a sentence, " +
			"needn't be unique or self-contained: this becomes the node's global label in the graph.",
	}),
	statement: Type.String({
		description:
			"One true, self-contained, world-facing core idea at full precision. Never about the " +
			'learner, the teacher, or the reading: not "the learner understands X" but "X". A misconception ' +
			"enters as its TRUE correction.",
	}),
	aliases: Type.Optional(
		Type.Array(Type.String(), {
			description: "Verbatim phrasings the source used for the same proposition, if any.",
		}),
	),
};

// The extractor redesign (owner, 2026-09-30): the extractor submits
// REASONING CHAINS — premises + conclusion — stored AS-IS (chains-primary,
// same evening: chains.jsonl is the truth; edges are a derived view, and
// supports edges are retired entirely).
const endpoint = (role: string) =>
	Type.String({
		description:
			`The id this ${role} — EITHER an existing graph idea id from THE GRAPH SO FAR in the prompt, ` +
			'verbatim ("n_…"), OR the local id of a proposition in this submission ("p1", …).',
	});

const chainSchema = Type.Object({
	premises: Type.Array(endpoint("premise uses"), {
		minItems: 1,
		description:
			"Premise ids used TOGETHER: they jointly entail the conclusion; independent reasons are separate chains.",
	}),
	conclusion: endpoint("conclusion is"),
});

// Weak-model tolerance (owner, 2026-09-25): the old zod `.default([])` /
// `.default({ quiz: {} })` on required-but-empty fields becomes Type.Optional
// here + a ??-fill at the submit seam (fillFindings/fillAudit below) — same
// contract on the wire (omission tolerated, empty never means "invalid"),
// no zod left in the agent band.
const propositionsDescription =
	"Only the NEW core ideas this stretch contributes — ideas the prompt's THE GRAPH SO FAR already " +
	"holds are referenced by id in chains, never restated here.";
const chainsDescription =
	"Every argument this stretch makes — including arguments that join new ideas to established " +
	"ones; conclusions reusable by id as premises of later chains; bare ideas (no argument) ride " +
	"the propositions list alone; pass [] when none — never omit the field.";

const findingsSchema = Type.Object({
	propositions: Type.Array(Type.Object(propositionProps), {
		description: propositionsDescription,
	}),
	chains: Type.Array(chainSchema, {
		description: chainsDescription,
	}),
});

// THE SESSION EXTENSION (owner, 2026-10-13): every session proposition
// carries a REQUIRED messageId — the anchor of the passage it came from,
// copied from the view's "TEACHER [id]" label (validated at the submit
// seam against the CURRENT batch). The NOTES door has no messages: its
// schema stays the base shape above, prompt and wire unchanged.
const sessionPropositionProps = {
	...propositionProps,
	messageId: Type.String({
		description:
			"The message id of the ONE passage in this stretch that most directly states or explains this " +
			'proposition — copy it EXACTLY from that passage\'s "TEACHER [id]" label.',
	}),
	// Topics (PR 4): the same field the document door has, but free-form here -
	// a session has no topic list to choose from. Optional on the wire (weak-model
	// tolerance, ??-filled to []); the library canonicalises the labels before the merge.
	topics: Type.Optional(
		Type.Array(Type.String(), {
			description:
				`One to ${MAX_TOPICS_PER_PROPOSITION} topics this idea belongs to - short subject labels as a textbook index would print them ("Semaphoren", "Eigenwerte"), in the session's language; give the same subject the same spelling across propositions.`,
		}),
	),
};

const sessionFindingsSchema = Type.Object({
	propositions: Type.Array(Type.Object(sessionPropositionProps), {
		description: propositionsDescription,
	}),
	chains: Type.Array(chainSchema, {
		description: chainsDescription,
	}),
});

// THE DOCUMENT EXTENSION (PR H): a stored document is read in section-aware
// stretches, and each proposition names the topics it belongs to and the
// section it came from. Only the document door demands these; plain notes
// keep the base shape above, prompt and wire unchanged.
const documentPropositionProps = {
	...propositionProps,
	topics: Type.Array(Type.String(), {
		description:
			`One to ${MAX_TOPICS_PER_PROPOSITION} topics this idea belongs to - copy them verbatim from THE DOCUMENT'S TOPICS in the prompt whenever one fits.`,
	}),
	section: Type.String({
		description:
			'The id of the section this idea comes from - copy it EXACTLY from SECTIONS IN THIS STRETCH in the prompt ("s3").',
	}),
};

const documentFindingsSchema = Type.Object({
	propositions: Type.Array(Type.Object(documentPropositionProps), { description: propositionsDescription }),
	chains: Type.Array(chainSchema, { description: chainsDescription }),
});

type DocumentFindingsSubmit = Static<typeof documentFindingsSchema>;

/** What the extractor SUBMITS (the redesign's wire shape) — propositions
 *  + chains. fillFindings normalizes it; validateFindingsChains checks
 *  the chain laws; asSessionFindings lifts it straight into
 *  SessionFindings — chains are stored AS-IS (chains-primary, owner
 *  2026-09-30: no edge translation at any seam). */
type FindingsSubmit = Static<typeof findingsSchema>;

/** The SESSION wire — the notes shape plus the REQUIRED messageId anchor
 *  on every proposition (owner, 2026-10-13). */
type SessionFindingsSubmit = Static<typeof sessionFindingsSchema>;

// VERDICTS-ONLY (owner, 2026-09-28): the auditor never alters the
// extractor's findings, so it does not restate them — links are its
// ENTIRE deliverable (owner, 2026-09-28 evening: the edges argument is
// GONE; the auditor never mints edges. The graph connects across sources
// solely through identified equivalences — a link, never an inference).
const auditSchema = Type.Object({
	links: Type.Array(
		Type.Object({
			id: Type.String({ description: 'The proposition id from the findings ("p1", …).' }),
			linkTo: Type.String({
				description:
					"The id of the EXISTING graph node this proposition IS — your identity verdict. EQUIVALENCE BIAS (2026-09-27): paraphrases, rewordings, and compressions of the same claim MERGE; only genuinely distinct propositions stay apart.",
			}),
		}),
		{ description: "Identity verdicts — which findings propositions ARE existing graph nodes. A proposition absent from here = create a new node. Pass [] when none — never omit the field." },
	),
});

// The notes front door's wire shape is the session shape MINUS the
// messageId anchor (owner, 2026-10-13: only the SESSION door demands
// passage anchors — notes have no messages, so their prompt and schema
// stay exactly as they were): one base findings type for both doors,
// the anchor riding as an optional field.
type NotesFindings = SessionFindings;
type NotesAuditResult = AuditVerdicts;

// ── the submit seam (owner, 2026-09-28; redesigned 2026-09-30) ──
//
// Every top-level field on each submit tool is REQUIRED — a payload
// missing `chains` (findings) or `links` (review) fails validation
// instead of silently merging structure-less (the degraded-retry hole:
// the model's first truncated attempt failed validation, then the retry
// passed with propositions only — optional fields ??-filled [] — merging
// a pile of nodes with no structure). Only the per-item aliases stay
// optional with a ??-fill.

function fillFindings<T extends { propositions: Array<{ aliases?: string[] }>; chains: unknown }>(
	raw: T,
): T {
	return {
		...raw,
		propositions: raw.propositions.map((p) => ({ ...p, aliases: p.aliases ?? [] })),
	};
}

/** The session fill: the shared alias ??-fill plus trimmed, non-empty topics. */
function fillSessionFindings(raw: SessionFindingsSubmit): SessionFindingsSubmit {
	const filled = fillFindings(raw);
	return {
		...filled,
		propositions: filled.propositions.map((p) => ({
			...p,
			topics: (p.topics ?? []).map((t) => String(t).trim()).filter((t) => t !== ""),
		})),
	};
}

/** Session topics law (error-back): at most MAX_TOPICS_PER_PROPOSITION per idea. */
function validateSessionTopics(value: SessionFindingsSubmit): string | null {
	for (const p of value.propositions) {
		if ((p.topics?.length ?? 0) > MAX_TOPICS_PER_PROPOSITION) {
			return `propositions: "${p.id}" has ${p.topics!.length} topics - at most ${MAX_TOPICS_PER_PROPOSITION}.`;
		}
	}
	return null;
}

/** The notes fill: the shared alias ??-fill PLUS the door's boundary — a
 *  stray messageId (the notes schema has none; extra properties pass
 *  schema validation) is stripped so notes provenance stays chat-level
 *  (the file is the anchor, owner 2026-09-13). */
function fillNotesFindings(raw: FindingsSubmit): FindingsSubmit {
	return fillFindings({
		...raw,
		propositions: raw.propositions.map((p) => {
			const stripped = { ...p } as typeof p & { messageId?: unknown };
			delete stripped.messageId;
			return stripped;
		}),
	});
}

/** The chain laws (extractor redesign, 2026-09-30; digest-aware
 *  2026-09-30 evening) — the LOUD channel: runSubmitAgent turns a
 *  problem string into an error tool result and the model re-submits
 *  within its turns. The MIXED NAMESPACE: an
 *  endpoint resolves when it is a submitted proposition id OR an
 *  existing graph node id (the extractor continues a partly-extracted
 *  source and references digest ids verbatim). Identical (premise-set,
 *  conclusion) chains are NOT errors — they dedupe silently at the
 *  merge (chainKey): restating an argument is a no-op. */
function validateFindingsChains(value: FindingsSubmit, existingIds: ReadonlySet<string>): string | null {
	const ids = new Set(value.propositions.map((p) => p.id));
	for (const chain of value.chains) {
		if (chain.premises.length === 0) {
			return "chains: premises must name at least one proposition — a proposition with no argument stays in the propositions list alone.";
		}
		const unknown = [...chain.premises, chain.conclusion].find((id) => !ids.has(id) && !existingIds.has(id));
		if (unknown !== undefined) {
			return `chains: "${unknown}" is neither a submitted proposition id nor an existing idea id from THE GRAPH SO FAR — every premise and conclusion must resolve.`;
		}
		if (chain.premises.includes(chain.conclusion)) {
			return "chains: a conclusion cannot be its own premise.";
		}
	}
	return null;
}

/** The SESSION anchor law (owner, 2026-10-13): every proposition names a
 *  passage of the CURRENT batch — nonempty, and a teacher-prose message
 *  id present in the stretch this extractor is reading (the same ids the
 *  view's TEACHER [id] labels carry). Refused anchors ride the existing
 *  error-back channel: no merge, no coverage checkpoint, until a valid
 *  submit lands. The boundary is strict on purpose — an id from a LATER
 *  or already-covered batch, another chat, or a learner/tool message is
 *  refused even when it is a real message id of this chat. */
function validateSessionAnchors(value: SessionFindingsSubmit, batchIds: ReadonlySet<string>): string | null {
	for (const p of value.propositions) {
		if (p.messageId.trim().length === 0) {
			return `propositions: "${p.id}" is missing its messageId — copy the message id from the brackets of the passage (TEACHER [id]) that most directly states or explains it.`;
		}
		if (!batchIds.has(p.messageId)) {
			return `propositions: "${p.id}" names messageId "${p.messageId}", which is not a passage of THIS stretch — copy the id from the brackets of one of this stretch's own TEACHER [id] passages.`;
		}
	}
	return null;
}

/** The DOCUMENT submit law (PR H), the validateSessionAnchors pattern: every
 *  proposition names a section of THIS stretch and (when the document has
 *  topics to choose from) at least one topic, at most MAX_TOPICS. Refusals
 *  ride the error-back channel: nothing merges until a valid submit lands. */
function validateDocumentFields(
	value: DocumentFindingsSubmit,
	sectionIds: ReadonlySet<string>,
	documentHasTopics: boolean,
): string | null {
	for (const p of value.propositions) {
		if (p.section.trim().length === 0) {
			return `propositions: "${p.id}" is missing its section - copy the id of the section it comes from out of SECTIONS IN THIS STRETCH.`;
		}
		if (!sectionIds.has(p.section)) {
			return `propositions: "${p.id}" names section "${p.section}", which is not in THIS stretch - use one of: ${[...sectionIds].join(", ")}.`;
		}
		if (documentHasTopics && p.topics.length === 0) {
			return `propositions: "${p.id}" has no topics - give it one to ${MAX_TOPICS_PER_PROPOSITION} from THE DOCUMENT'S TOPICS.`;
		}
		if (p.topics.length > MAX_TOPICS_PER_PROPOSITION) {
			return `propositions: "${p.id}" has ${p.topics.length} topics - at most ${MAX_TOPICS_PER_PROPOSITION}.`;
		}
	}
	return null;
}

/** (chains-primary, owner 2026-09-30) the wire IS the pipeline shape
 *  now: propositions + chains, no translation — the stores keep the
 *  chains and the derived edge view is recomputed on read. The fill
 *  already ran inside runSubmitAgent; this only re-asserts the
 *  aliases-filled type (and preserves the session submit's messageId
 *  anchor, 2026-10-13 — both doors lift through here). */
const asSessionFindings = (
	raw: {
		propositions: Array<{ id: string; name: string; statement: string; aliases?: string[]; messageId?: string; topics?: string[]; section?: string; pageFrom?: number; pageTo?: number }>;
		chains: Array<{ premises: string[]; conclusion: string }>;
	},
): SessionFindings => ({
	propositions: raw.propositions.map((p) => ({ ...p, aliases: p.aliases ?? [] })),
	chains: raw.chains,
});

function fillAudit(raw: Static<typeof auditSchema>): AuditVerdicts {
	return {
		links: raw.links,
	};
}

// ── the extractor's system prompt (owner redesign, 2026-09-30) ──
//
// GOAL-FIRST, NO RULE ARMOR: the old doctrine's defensive lists (DROP
// lists, merge-your-own-output, name walls, when-in-doubt-omit, the
// faithfulness paragraph) are ALL CUT — the prompt states the goal and
// the submission mechanics; the tool's field descriptions carry the
// details. One shared core + two contextualizations, assembled here —
// session and notes share the core by construction. (The old opening
// describing Quiz/Recall-check/Question blocks was stale since the
// 2026-09-28 teacher-prose ruling and is simply omitted.)

/** The session-only anchor instruction (owner, 2026-10-13, verbatim):
 *  passages arrive labeled "TEACHER [id]" and every proposition must
 *  name the ONE passage it came from — the anchor the merger stamps
 *  into message-granular provenance. Notes have no passages: their
 *  contextualization stays untouched. */
export const SESSION_MESSAGE_ID_RULE =
	"For each new proposition, copy the message ID of the passage that most directly states or explains it into messageId.";

export const SESSION_PREAMBLE =
	"You are the extraction stage of a learning application. You read one stretch of a source — a teaching " +
	"session, rendered as the teacher's prose in reading order — and report what it teaches as findings " +
	"for the learner's global knowledge graph, building on everything already extracted from this source.";

export const NOTES_PREAMBLE =
	"You are the extraction stage of a learning application. You read one stretch of a source — the " +
	"author's personal notes, rendered in reading order — and report what it teaches as findings for the " +
	"learner's global knowledge graph, building on everything already extracted from this source.";

export const EXTRACTION_CORE = `THE GOAL: uncover the source's CORE IDEAS and show how everything derives from the foundations. The
source teaches by arguing — ideas worked out from other ideas, down to a foundation the rest stands on.
Your deliverable is twofold: the core ideas themselves, and the chains of reasoning that derive them.
Each chain is premises that JOINTLY entail a conclusion. Entailment is the only link that earns a
chain — where the real connection is historical or narrative (who argued what, how a debate or
exposition unfolds), there is no chain; keep the pieces as bare ideas or drop them. The direction of
the graph is upward: foundational ideas at the bottom, derived ideas above them, each chain showing
how its conclusion follows from what is more established — do not submit connections that carry no
derivation.

The graph holds TRUE ideas about the world, nothing else — never anything about the learner, the
teacher, or this reading: not "the learner understands X" but X. A misconception enters as its TRUE
correction. Each statement is one self-contained idea at full precision.

Extract the load-bearing ideas of the subject — what a reference on it would teach — not the full run
of the discourse. An idea earns its place only when the source's arguments run through it — examples,
notation glosses, and restatements that no argument needs are not core ideas. Every idea must stand
alone for a reader who never saw this source: names and statements may not lean on the source's own
scaffolding (claim numbering, axiom tags, arc labels); a claim that only matters as part of how this
document is organized is not knowledge — drop it.

When the prompt carries THE GRAPH SO FAR, you are continuing a source already partly extracted: build
on it. Reference an existing idea by its id ("n_…") instead of restating it, and prefer chains that
lean on established conclusions as premises — derive new material from what is already derived. Do
not re-derive a conclusion the graph already holds unless the route is genuinely different.

SUBMIT with one submit_findings call: every NEW core idea with a short name and a precise statement,
and every chain as premises + conclusion. A chain's premises and conclusion may be ids from this
submission OR existing ids from THE GRAPH SO FAR, verbatim. Premises within one chain are used
TOGETHER — independent arguments for the same conclusion are separate chains. A conclusion may
reappear, by id, as a premise of later chains. A bare idea that no argument uses rides the
propositions list alone. Include every field even when empty — "chains": [] when the source makes no
arguments. The tool's field descriptions carry the details.`;

/** A stored document (PR H): read in section-aware stretches, every idea
 *  placed in a section and under topics. The core is shared; only the
 *  contextualization and the two field names differ. */
export const DOCUMENT_PREAMBLE =
	"You are the extraction stage of a learning application. You read one stretch of a source — a document " +
	"the learner studies (lecture notes, a script, a scanned sheet), cut along its own sections and rendered " +
	"in reading order — and report what it teaches as findings for the learner's global knowledge graph, " +
	"building on everything already extracted from this source.";

/** Exercises and course logistics are not knowledge (documents and notes only). */
export const EXERCISE_RULE =
	"EXERCISES AND COURSE ORGANISATION ARE NOT KNOWLEDGE. A task, its given data (a particular grammar, program, " +
	"automaton, table or graph), a worked or expected solution, and the result of applying a method to one instance are " +
	"never findings - and never solve a task yourself, not even to check it. What an exercise contributes is the general " +
	"ideas a correct solution rests on: the definitions, methods and results it requires, each stated in general form as " +
	"a reference would state it. Submit those; they are matched to the learner's existing concepts, which is how the " +
	"exercise gets linked to what it practises. Do this for every task, also in an exam or sheet that only asks and never " +
	"explains: the ideas a task requires are findings of the document even though it argues none of them, so the test " +
	"that an idea must carry the source's arguments does not apply to them. A stretch of tasks yields findings from " +
	"every task (the definitions it applies, the methods or algorithms it runs, the results it uses), not only from the " +
	"questions that state facts. Course organisation - dates, deadlines, points, grading and bonus rules, " +
	"contacts, how the course runs - is not knowledge either: drop it.";

/** One idea per proposition, under the name the subject uses (0.96.1):
 *  the auditor links findings to existing concepts by identity only, so a
 *  bundle ("mitosis and meiosis") or a task-shaped name matches nothing in
 *  the learner's script and stands apart from it. Larger stretches (0.96.0
 *  packing) also tempted the extractor to fold small general rules into the
 *  result they serve. Documents and notes only. The examples come from
 *  outside the learner's subjects (0.96.2); the 0.96.3 tests showed they
 *  were not why an exam lost its tasks (see EXERCISE_RULE). */
export const ONE_IDEA_RULE =
	"ONE IDEA PER PROPOSITION, UNDER ITS STANDARD NAME. A proposition whose name joins several ideas (\"mitosis and " +
	"meiosis\", \"oxidation/reduction\") is several propositions: submit each on its own. Name each with the " +
	"term a textbook of the subject prints for it, never a label for this task or this stretch, so it meets the same idea " +
	"in the learner's other material. A long stretch does not lower the bar: each general rule it states that an argument " +
	"uses (a law or property such as reflexivity or transitivity, the form of a recurrence) is its own proposition, next " +
	"to the result it serves.";

export const DOCUMENT_FIELDS_RULE =
	"For each new proposition, copy the id of the section it comes from into section (the ids under SECTIONS IN " +
	"THIS STRETCH), and name the topics it belongs to in topics (from THE DOCUMENT'S TOPICS whenever one fits).";

/** Session topics (PR 4, goal-first): the library is organised by topic, so
 *  every idea says where it belongs. Field name verbatim. */
export const SESSION_TOPICS_RULE =
	"The learner's library is organised by topic, so every new proposition also says where it belongs: " +
	"name the one to three subjects it falls under in topics - short labels a textbook index would print, " +
	"in the session's language - and spell the same subject the same way every time.";

export const EXTRACTOR_INSTRUCTIONS = `${SESSION_PREAMBLE}\n\n${EXTRACTION_CORE}\n\n${SESSION_MESSAGE_ID_RULE}\n\n${SESSION_TOPICS_RULE}`;
export const NOTES_EXTRACTOR_INSTRUCTIONS = `${NOTES_PREAMBLE}\n\n${EXTRACTION_CORE}\n\n${EXERCISE_RULE}\n\n${ONE_IDEA_RULE}`;
export const DOCUMENT_EXTRACTOR_INSTRUCTIONS = `${DOCUMENT_PREAMBLE}\n\n${EXTRACTION_CORE}\n\n${EXERCISE_RULE}\n\n${ONE_IDEA_RULE}\n\n${DOCUMENT_FIELDS_RULE}`;

// ── the same-source digest (owner, 2026-09-30 evening; bounded 2026-11-12) ──
// sourceDigest (today's full digest) and its token-bounded tiers live in
// source-digest.ts; re-exported here for the pipeline's callers and tests.
export { sourceDigest, boundedSourceDigest, createDigestTools } from "./source-digest.ts";

/** The extractor's turn budget when a compact digest hands it
 *  search_ideas / open_idea: a few lookups, then the submit (the bare
 *  submit-retry budget is 4). */
const DIGEST_TOOL_TURNS = 12;

/** The extractor over ONE session transcript (the chat front door).
 *  `batchIds` — the CURRENT batch's teacher-prose message ids — is the
 *  anchor boundary: every submitted proposition's messageId must name
 *  one of them (validateSessionAnchors at the submit seam). */
function runExtractor(
	engine: PiEngine | undefined,
	sourceId: string,
	prompt: string,
	existingIds: ReadonlySet<string>,
	batchIds: ReadonlySet<string>,
	signal: AbortSignal | undefined,
	onStep: (usage: Usage, model: string, step: number, finishReason: string, tools: string) => void,
	digestTools?: Record<string, AgentTool<any>>,
): Promise<SessionFindings> {
	// Chains in (the wire), chains out (the store) — no translation seam
	// since chains-primary. Validation runs at the submit seam (error-back)
	// over the MIXED namespace: local ids + existing graph ids, plus the
	// session anchor law (messageId ∈ the current batch, 2026-10-13).
	return runSubmitAgent<SessionFindingsSubmit>({
		role: "extractor",
		// Debug recorder key: the source id (the run's ledger key — the
		// chat's chatId for chat runs, the src id for notes).
		chatId: sourceId,
		toolName: "submit_findings",
		toolDescription: "Submit the session findings.",
		parameters: sessionFindingsSchema,
		fill: fillSessionFindings,
		validate: (value) =>
			validateSessionAnchors(value, batchIds) ?? validateSessionTopics(value) ?? validateFindingsChains(value, existingIds),
		systemPrompt: EXTRACTOR_INSTRUCTIONS,
		prompt,
		engine,
		signal,
		onStep,
		neverSubmitted: "the extractor never submitted findings",
		prepareArguments: healStringifiedArrays,
		// A compact digest's lookups (search_ideas / open_idea); absent
		// otherwise, so a source whose digest fits runs exactly as before.
		...(digestTools ? { extraTools: digestTools, maxTurns: DIGEST_TOOL_TURNS } : {}),
	}).then(asSessionFindings);
}

/** The extractor over ONE source of raw personal notes (the format-agnostic
 *  front door): same single-submit shape, notes-mode prompt + schema —
 *  the BASE wire (no messageId: notes have no passages, and a stray one
 *  is stripped at the fill seam). */
function runNotesExtractor(
	engine: PiEngine | undefined,
	sourceId: string,
	prompt: string,
	existingIds: ReadonlySet<string>,
	signal: AbortSignal | undefined,
	onStep: (usage: Usage, model: string, step: number, finishReason: string, tools: string) => void,
	digestTools?: Record<string, AgentTool<any>>,
): Promise<NotesFindings> {
	return runSubmitAgent<FindingsSubmit>({
		role: "extractor",
		// Debug recorder key: the notes' source id (the ledger key).
		chatId: sourceId,
		toolName: "submit_findings",
		toolDescription: "Submit the notes findings.",
		parameters: findingsSchema,
		fill: fillNotesFindings,
		validate: (value) => validateFindingsChains(value, existingIds),
		systemPrompt: NOTES_EXTRACTOR_INSTRUCTIONS,
		prompt,
		engine,
		signal,
		onStep,
		neverSubmitted: "the extractor never submitted findings",
		prepareArguments: healStringifiedArrays,
		// A compact digest's lookups (search_ideas / open_idea); absent
		// otherwise, so a source whose digest fits runs exactly as before.
		...(digestTools ? { extraTools: digestTools, maxTurns: DIGEST_TOOL_TURNS } : {}),
	}).then(asSessionFindings);
}

/** The extractor over ONE chunk of a stored document (PR H): the notes
 *  shape plus per-proposition `topics` and `section`, validated at the
 *  submit seam against THIS chunk's section ids. Pages are looked up from
 *  the section afterwards - deterministic, never the model's. */
function runDocumentExtractor(
	engine: PiEngine | undefined,
	sourceId: string,
	prompt: string,
	existingIds: ReadonlySet<string>,
	chunk: DocumentChunk,
	documentHasTopics: boolean,
	signal: AbortSignal | undefined,
	onStep: (usage: Usage, model: string, step: number, finishReason: string, tools: string) => void,
	digestTools?: Record<string, AgentTool<any>>,
): Promise<NotesFindings> {
	const sectionIds = new Set(chunk.sections.map((sec) => sec.id));
	return runSubmitAgent<DocumentFindingsSubmit>({
		role: "extractor",
		chatId: sourceId,
		toolName: "submit_findings",
		toolDescription: "Submit the document findings.",
		parameters: documentFindingsSchema,
		fill: (raw: DocumentFindingsSubmit): DocumentFindingsSubmit => {
			const filled = fillFindings(raw);
			return {
				...filled,
				propositions: filled.propositions.map((p) => {
					const stripped = { ...p } as typeof p & { messageId?: unknown };
					delete stripped.messageId; // documents have no passages: the section is the anchor
					return { ...stripped, topics: (p.topics ?? []).map((t) => String(t).trim()).filter((t) => t !== "") };
				}),
			};
		},
		validate: (value) =>
			validateDocumentFields(value, sectionIds, documentHasTopics) ?? validateFindingsChains(value, existingIds),
		systemPrompt: DOCUMENT_EXTRACTOR_INSTRUCTIONS,
		prompt,
		engine,
		signal,
		onStep,
		neverSubmitted: "the extractor never submitted findings",
		prepareArguments: healStringifiedArrays,
		// A compact digest's lookups (search_ideas / open_idea); absent
		// otherwise, so a source whose digest fits runs exactly as before.
		...(digestTools ? { extraTools: digestTools, maxTurns: DIGEST_TOOL_TURNS } : {}),
	}).then((raw) => {
		const pagesOf = new Map(chunk.sections.map((sec) => [sec.id, sec]));
		const findings = asSessionFindings(raw);
		return {
			...findings,
			propositions: findings.propositions.map((p) => {
				const sec = p.section === undefined ? undefined : pagesOf.get(p.section);
				return sec
					? {
							...p,
							...(sec.pageFrom !== undefined ? { pageFrom: sec.pageFrom } : {}),
							...(sec.pageTo !== undefined || sec.pageFrom !== undefined ? { pageTo: sec.pageTo ?? sec.pageFrom } : {}),
						}
					: p;
			}),
		};
	});
}

// ─── the auditor ───────────────────────────────────────────────────────────


export const AUDITOR_INSTRUCTIONS = `You reconcile newly extracted knowledge with existing graph records. The extractor has
already read the source and supplied its findings. Your task is to identify useful matches, not verify the source.

REVIEW THE PROVIDED RECORDS:
Your input already contains five ranked candidates per finding (or fewer when fewer exist). matches associates
finding ids with candidateIds; candidates contains each record once. For each finding, decide whether its main
knowledge point is already represented by one of these records. Otherwise leave the finding new.

EQUIVALENCE BIAS (owner ruling): paraphrases, rewordings, and compressions of the same claim MERGE. When two
statements are the same claim at different precision or from different angles, LINK them. Only genuinely distinct
propositions - different claims about the world - stay apart. You are NOT guarding against wrong merges; you are
hunting for right ones.

A record's statement AND its matched aliases are accepted knowledge already in the graph. Use either as evidence
of what it represents; its name is just a label. If an accepted alias already states the incoming knowledge point,
recognize that match rather than reconsidering why the alias was grouped there. You are not redesigning earlier
nodes or finding the ideal granularity. Make a practical judgment, not a proof of exact logical equivalence.

After reviewing the candidates, an unmatched finding can remain new. You do not need to establish that no equivalent
exists anywhere in the graph. Additional tools are for a specific missing candidate or a named, promising source,
not for confirming every negative judgment. A fresh find_candidates search can add alternative wording; nextCursor
continues its fixed query. Once a finding is decided, revisit it only if another lookup actually supplies new evidence.

Complete this task by CALLING the submit_review TOOL with its links argument. A text message, including JSON
printed as text, does not submit a review. Each link supplies the finding's id and the existing record's id as linkTo.
Include only useful matches to existing records you have seen. Omitted findings become new nodes; use "links": []
when none match, and never omit the field. Do not restate findings, invent relations, or justify verdicts in the
output. The merger retains the existing record's name and statement and adds the incoming wording as an alias with
its provenance.`;

/** The auditor turn budget, unchanged from before (and upstream's). The first
 *  page of candidates is preloaded, so a run is normally ONE turn (submit);
 *  the ceiling only matters when the model keeps looking things up. */
const AUDITOR_MAX_TURNS = 16;

/** The auditor — one shape for both front doors now (the notes schema was
 *  identical once attribution died). An agentic loop: graph-exploration
 *  tools plus the one submit call. */
function runAuditor(
	engine: PiEngine | undefined,
	sourceId: string,
	prompt: string,
	signal: AbortSignal | undefined,
	onStep: (usage: Usage, model: string, step: number, finishReason: string, tools: string) => void,
	tools: Record<string, AgentTool<any>>,
): Promise<AuditVerdicts> {
	return runSubmitAgent({
		role: "auditor",
		// Debug recorder key: same source id as the extractor run.
		chatId: sourceId,
		toolName: "submit_review",
		toolDescription: "Submit the identity verdicts ONLY (links) — never the propositions themselves.",
		parameters: auditSchema,
		fill: fillAudit,
		systemPrompt: AUDITOR_INSTRUCTIONS,
		prompt,
		engine,
		signal,
		onStep,
		neverSubmitted: "the auditor never submitted a review",
		extraTools: tools,
		maxTurns: AUDITOR_MAX_TURNS,
		// Its candidates are preloaded, so a review is normally one request
		// (0.96.0 re-extraction: 67 auditor requests for 67 pieces): no
		// cache write for that one request, despite the exploration tools.
		uncachedFirstRequest: true,
		prepareArguments: healStringifiedArrays,
	});
}

// ─── the pipeline status registry ─────────────────────────────────────────────

/** The pipeline phases, in order — what the home status endpoint shows.
 *  The post-batch embedding tail was its own phase (accuracy wave,
 *  2026-09-19) until wave 7 killed the embedder seam wholesale (this
 *  interlude) — birth-session clusters need no post-merge pass. The
 *  phases tell the truth about what the job is actually waiting on.
 *  "queued" (owner, 2026-09-28): the global extract semaphore — 3
 *  concurrent extractor calls process-wide; the job is waiting for an
 *  extract slot, not for the model.
 *  "waiting" (owner 2026-09-28): the serialized-audit gate — the job's
 *  audit+merge critical section is queued behind another job's; the
 *  extractor is done but the auditor may not start until the graph is
 *  stable. */
export type ExtractionPhase = "queued" | "extracting" | "waiting" | "auditing" | "merging";

/** One in-flight pipeline run. Module-level: one process, one registry.
 *  Exported for the status payload's consumer typing (the dock). */
export interface RunningExtraction {
	/** The SOURCE id (chat id / notes src id) — the payload's identity and
	 *  the abort key. The registry KEY adds "#i" for chunk jobs (a
	 *  multi-chunk source owns several entries); this field stays the
	 *  source id so the feed's reveal logic and abort stay source-scoped. */
	chatId: string;
	/** PER-CHUNK JOBS (owner, 2026-09-28): which chunk of how many this
	 *  job is — present only when the source fanned out (n > 1). Drives
	 *  the feed row's "· i/N" suffix. */
	part?: { i: number; n: number };
	/** Which front door the run came through — label + usage-persistence
	 *  depend on it (chats bill their chat record; notes bill the source
	 *  record). */
	kind: "chat" | "notes";
	/** Display label (the file path for notes imports); the status route
	 *  falls back to the chat store for chat runs. */
	label?: string;
	phase: ExtractionPhase;
	startedAt: number;
	/** Live per-stage usage, accumulated as steps bill (the dock's cost /
	 *  context-window blobs read this through /api/graph/status). */
	usage: {
		extractor?: ExtractionStageUsage;
		auditor?: ExtractionStageUsage;
	};
	/** True-cancellation handle (the dock's abort button): one controller per
	 *  run, shared across phases; abort() cancels the in-flight model call. */
	controller: AbortController;
	/** Owning tenant id: the registry is process-wide, runs are per tenant. */
	tenant?: string;
}

interface LhExtractionGlobal {
	__lhExtractionRuns?: {
		/** In-flight pipeline runs, keyed chatId (chat) / src id (notes). */
		running: Map<string, RunningExtraction>;
		/** The single-flight guard, shared by every pipeline instance. */
		inFlight: Set<string>;
		/** Last minted startedAt — kept monotonic so two runs starting in the
		 *  same millisecond never collide on the usage idempotency key. */
		lastStartedAt: number;
	};
	/** The serialized-audit mutex (owner 2026-09-28): a FIFO promise
	 *  chain — the audit+merge critical section runs one job at a time,
	 *  process-wide. globalThis for the same module-instance reason as
	 *  the run registries. */
	__lhAuditLock?: { tail: Promise<void> };
	/** Consecutive failures per chat batch, keyed by tenant + chat + the
	 *  batch's fingerprint (batchTag). In memory only: a restart forgets it,
	 *  and nothing about a failure is ever persisted. */
	__lhBatchFailures?: Map<string, number>;
	/** The EXTRACT SEMAPHORE (owner, 2026-09-28): 3 concurrent extractor
	 *  calls process-wide — the provider-facing rate stance (the import
	 *  route's old 3-wide pool doctrine, now global). Per-chunk jobs fan
	 *  out in parallel but queue here. */
}

/** THE RUN REGISTRIES live on globalThis, not module level — the
 *  turn-liveness lesson: Next dev compiles each route entry as its own
 *  module instance, so a module-level Map is a different object in the
 *  /api/activity route than in the pipeline's chat-handler instance —
 *  the status routes would read an always-empty registry. One process,
 *  one truth — the same idiom as the turn, wake, and abort registries
 *  (moved 2026-09-19, the observability-accuracy wave; also makes the
 *  single-flight guard cross route instances). */
function runs(): NonNullable<LhExtractionGlobal["__lhExtractionRuns"]> {
	const g = globalThis as typeof globalThis & LhExtractionGlobal;
	return (g.__lhExtractionRuns ??= { running: new Map(), inFlight: new Set(), lastStartedAt: 0 });
}

/** After this many consecutive failures of the same batch, automatic runs
 *  skip it until its fingerprint changes, the process restarts, or an
 *  explicit request tries it again. */
const MAX_BATCH_FAILURES = 3;

function batchFailures(): Map<string, number> {
	const g = globalThis as typeof globalThis & LhExtractionGlobal;
	return (g.__lhBatchFailures ??= new Map());
}

/** In-flight pipeline runs (oldest first) — the /api/graph/status payload. */
export function extractionStatuses(): RunningExtraction[] {
	const me = requireTenant().id;
	return [...runs().running.values()].filter((r) => (r.tenant ?? "local") === me).sort((a, b) => a.startedAt - b.startedAt);
}

/** True cancellation of the in-flight run for a chat (the dock's abort
 *  button): the pending model call receives the signal — the provider
 *  cancels the request, spend stops — and the run ends like a failure:
 *  nothing merged, nothing checkpointed, partial usage still persisted.
 *  Returns false when no run is in flight (idempotent no-op). */
export function abortExtraction(chatId: string): boolean {
	// PER-CHUNK JOBS (owner, 2026-09-28): a source may own several registry
	// entries (one per chunk/batch) — aborting the source aborts EVERY
	// job of its fan-out.
	let found = false;
	const me = requireTenant().id;
	for (const run of runs().running.values()) {
		if (run.chatId !== chatId || (run.tenant ?? "local") !== me) continue;
		run.controller.abort();
		found = true;
	}
	return found;
}
// ─── the pipeline ───────────────────────────────────────────────────────────

export interface ExtractionModels {
	/** Test seam: a scripted engine per stage — checked FIRST, ahead of the
	 *  engineFor chain (production wires no direct values). */
	extractor?: PiEngine;
	auditor?: PiEngine;
	/** Settings-resolved engine per role — the same slot treatment the
	 *  job runner got, read FRESH per stage call (a settings PUT between
	 *  stages lands). BYOK (owner, 2026-09-22): the chain (role override →
	 *  slot → NOTHING) may end EMPTY → undefined; the front doors refuse
	 *  with ModelsNotConfiguredError before any stage runs. A chat run's
	 *  stages pass the chat id (request log: a session's spend). */
	engineFor?: (role: ModelRole, opts?: EngineOptions) => PiEngine | undefined;
	/** Key-presence gate (provider-key interlude, 2026-09-25): given a
	 *  stage engine's provider + the role's slot tier, the injected check
	 *  returns the refusal envelope when the provider's key is missing
	 *  (null = run). Same injection discipline as the job runner's seam
	 *  (the agent layer may not read the key store); absent in tests that
	 *  inject engines directly (test engines never owe a key). A keyless
	 *  stage refuses with ProviderKeyMissingError BEFORE any batch runs. */
	providerKeyMissing?: (provider: string, tier: ModelSlotName) => ProviderKeyMissing | null;
}

export interface ExtractionPipelineDeps extends GraphDeps, ExtractionModels {
	/** A merge for a CHAT just landed (after each batch). A side channel (the
	 *  learner model's attribution trigger): a throwing callback is swallowed
	 *  and never touches the run. */
	onChatMerged?: (chatId: string) => void;
	/** The chunk budget — the transcript-token share of the extractor's
	 *  context; batches fill to it (the trigger fires on the same number,
	 *  read fresh per turn by the composition root). OPTIONAL with the
	 *  factory default (4096) so test fixtures stay minimal; the server
	 *  callers wire the live effective settings (extraction-UX redesign,
	 *  2026-09-24). */
	getChunkTokens?: () => number;
	/** The digest budget (audit B4, owner 2026-11-12): the token ceiling of
	 *  THE GRAPH SO FAR in each extractor prompt. A source whose digest fits
	 *  runs exactly as before; a larger one gets the compact tiers
	 *  (source-digest.ts). OPTIONAL with the factory default (8000), like
	 *  the chunk budget; the server callers wire the effective setting. */
	getDigestTokens?: () => number;
	/** A top-level run ended in a way the learner should hear about while
	 *  away (push notifications; the composition root wires it). Fired for
	 *  notes imports that merged something or failed, and for chat runs that
	 *  failed - never for aborts, refusals, or routine chat runs. A side
	 *  channel: a throwing callback is swallowed. */
	onRunFinished?: (run: { label: string; status: "done" | "error"; reason?: string }) => void;
	/** Cheap-slot topic canonicalisation (the topicist's `canonicalize`): maps
	 *  a session's PROPOSED topics onto the library's existing ones BEFORE the
	 *  merge. Optional and best effort: absent or failing, the labels are only
	 *  folded through the aliases that already exist. */
	canonicalizeTopics?: (
		newTopics: readonly string[],
		existing: readonly string[],
		signal?: AbortSignal,
	) => Promise<Record<string, string>>;
}

export interface NotesImportInput {
	/** The source's file path — its identity (deterministic src id) AND its
	 *  provenance label in the detail card. */
	filePath: string;
	/** The file's raw content, VERBATIM — any format. */
	text: string;
	/** A library document's source id (its docId): replaces the path-hash
	 *  identity, so extraction provenance points at the document. */
	id?: string;
	/** A library document's TITLE: shown instead of `filePath` in the
	 *  extractor's view, the activity row, the source record and pushes -
	 *  the filename never reaches the model. `filePath` is then only the
	 *  caller's alias. */
	title?: string;
	/** A stored document's parsed sections (char offsets INTO `text`) and
	 *  topics (PR H): present -> section-aware chunking, per-proposition
	 *  topics + section. Absent -> the plain notes door, unchanged. */
	sections?: DocumentSection[];
	topics?: string[];
}

/** A notes import did not finish. Earlier graph writes and billed usage are
 * retained; partialStats describe known merges, not an all-or-nothing result. */
export class NotesImportError extends Error {
	constructor(
		public readonly outcome: "failed" | "partial" | "aborted" | "busy",
		public readonly partialStats: EmissionStats,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = "NotesImportError";
	}
}

export interface ExtractionPipeline {
	/** Extract + audit + merge ONE chat. Single-flight per chat; resolves to
	 *  the merger's append stats (or throws — no checkpoint on failure).
	 *  Automatic runs skip a batch that already failed MAX_BATCH_FAILURES
	 *  times in a row; `explicit` (the learner's extract request) tries every
	 *  batch and resets its failure count. */
	runExtraction(chatId: string, opts?: { explicit?: boolean }): Promise<EmissionStats>;
	/** The format-agnostic front door (2026-09-13): run the same pipeline
	 *  over ONE raw notes file. The source id is deterministic per file
	 *  path, so re-importing the same file re-runs extraction against the
	 *  same source identity (mappings dedupe by it). */
	importNotes(input: NotesImportInput): Promise<EmissionStats>;
	/** Topic rows for EXISTING nodes of a source (PR H: the tagging pass that
	 *  adopts an old import). Goes through the merger's topic entry point
	 *  inside the same audit-locked critical section as every graph write -
	 *  the pipeline stays the sole writer. Resolves to the rows appended. */
	applyTopicRows(input: {
		sourceId: string;
		label: string;
		assignments: ReadonlyArray<{ nodeId: string; topics: readonly string[] }>;
	}): Promise<number>;
}

/** pi's per-step usage, flattened to the persisted CallUsage fields
 *  (the money channel's capture shape, contracts/chat.ts). Exported for
 *  the cluster namer — the same capture shape (2026-09 graph cost
 *  metrics wave). Module scope: no closure deps, pure projection. */
export function callUsage(usage: Usage): CallUsage {
	return {
		inputTokens: usage.input,
		outputTokens: usage.output,
		cacheReadTokens: usage.cacheRead,
		cacheWriteTokens: usage.cacheWrite,
		cacheWrite1hTokens: usage.cacheWrite1h ?? 0,
		// Optional in pi's Usage (providers that never emit reasoning
		// tokens leave it unset) — persisted as 0, never dropped.
		reasoningTokens: usage.reasoning ?? 0,
	};
}

export function createExtractionPipeline(deps: ExtractionPipelineDeps): ExtractionPipeline {
	const { chatStore, graphStore } = deps;
	// Stage-engine resolution: a direct test value wins; otherwise the
	// engineFor chain (role override → slot → nothing, resolved FRESH per
	// stage call server-side) — the job runner's exact treatment. undefined
	// = the BYOK chain came up empty; the front-door guards turn that into
	// an honest refusal.
	const stageEngine = (role: ModelRole, override?: PiEngine, chatId?: string): PiEngine | undefined =>
		override ?? deps.engineFor?.(role, chatId ? { chatId } : undefined);
	/** The per-need refusal guard: which slot tiers the pipeline's stages
	 *  found unset (test values count as configured — they ARE engines),
	 *  and whether a configured stage's provider key is gone (provider-key
	 *  interlude, 2026-09-25) — both refuse BEFORE any batch runs. */
	function refuseIfStagesUnready(): void {
		const stages: readonly [ModelRole, PiEngine | undefined][] = [
			["extractor", stageEngine("extractor", deps.extractor)],
			["auditor", stageEngine("auditor", deps.auditor)],
		];
		const missing = new Set<ModelSlotName>();
		for (const [role, engine] of stages) if (!engine) missing.add(ROLE_SLOT[role]);
		if (missing.size > 0) {
			console.info(`[extraction] refused — no model configured for: ${[...missing].join(", ")}`);
			throw new ModelsNotConfiguredError([...missing]);
		}
		// Key-presence parity: first offender surfaces (extractor before
		// auditor); fixing that key re-gates and the next run surfaces the
		// next offender, if any.
		for (const [role, engine] of stages) {
			const refusal = deps.providerKeyMissing?.(engine!.model.provider, ROLE_SLOT[role]);
			if (refusal) {
				console.info(`[extraction] refused — ${JSON.stringify(refusal)}`);
				throw new ProviderKeyMissingError(refusal.provider, refusal.slots);
			}
		}
	}
	// THE SHARED REGISTRIES (runs() above — globalThis): every pipeline
	// instance (route entries in dev, tests) sees the same runs, the same
	// single-flight guard. No module-level state left in this factory.
	// Process-wide maps, viewed through the CURRENT tenant: keys are
	// namespaced by tenantKey and each entry records its tenant, so two
	// tenants never collide on (or see) each other's runs.
	const rawRunning = runs().running;
	const rawInFlight = runs().inFlight;
	const runningExtractions = {
		get: (k: string) => rawRunning.get(registryKey(k)),
		set: (k: string, v: RunningExtraction) => void rawRunning.set(registryKey(k), { ...v, tenant: requireTenant().id }),
		delete: (k: string) => rawRunning.delete(registryKey(k)),
	};
	const inFlight = {
		has: (k: string) => rawInFlight.has(registryKey(k)),
		add: (k: string) => void rawInFlight.add(registryKey(k)),
		delete: (k: string) => rawInFlight.delete(registryKey(k)),
	};

	function setPhase(
		jobKey: string,
		phase: ExtractionPhase,
		kind: "chat" | "notes",
		label?: string,
		part?: { i: number; n: number },
	): void {
		const R = runs();
		const prev = runningExtractions.get(jobKey);
		if (!prev) R.lastStartedAt = Math.max(Date.now(), R.lastStartedAt + 1);
		runningExtractions.set(jobKey, {
			chatId: prev?.chatId ?? jobKey.split("#")[0]!,
			part: prev?.part ?? part, // phase changes never lose the part
			kind,
			label: prev?.label ?? label, // phase changes never lose the label
			phase,
			startedAt: prev?.startedAt ?? R.lastStartedAt,
			usage: prev?.usage ?? {}, // phase changes never lose usage
			controller: prev?.controller ?? new AbortController(),
		});
		// Every phase transition announces the dock (push S5, 2026-10-02):
		// notify-after-write — the registry is the feed's truth.
		emit("activity-changed", {});
	}

	/** Run over (done, failed, aborted — every exit is a finally): the row
	 *  leaves the feed. ONE seam for all delete sites so no exit path can
	 *  miss the announce (push S5, 2026-10-02). */
	function finishExtraction(jobKey: string): void {
		runningExtractions.delete(jobKey);
		emit("activity-changed", {});
	}

	/** Report a notable run outcome (see ExtractionPipelineDeps.onRunFinished). */
	function reportRun(label: string, status: "done" | "error", reason?: string): void {
		try {
			deps.onRunFinished?.({ label, status, ...(reason ? { reason } : {}) });
		} catch {
			/* side channel - never touches the run */
		}
	}

	/** Failures worth a notification: not the learner's abort, not a config refusal. */
	const isReportable = (err: unknown): boolean =>
		!(err instanceof ModelsNotConfiguredError || err instanceof ProviderKeyMissingError || isPolicyRefusal(err)) &&
		!(err instanceof Error && err.name === "AbortError");

	/** Accumulate one billed step into the run's registry entry (live). */
	function recordStep(jobKey: string, stage: "extractor" | "auditor", usage: CallUsage, model: string): void {
		const run = runningExtractions.get(jobKey);
		if (!run) return; // not running (tests driving stages directly)
		run.usage[stage] ??= { model, steps: [] };
		run.usage[stage]!.steps.push(usage);
	}

	/** SERIALIZED AUDIT (owner 2026-09-28): the auditor explores the LIVE
	 *  graph through its tools and stamps identity verdicts against what
	 *  it finds — so the audit+merge section is a process-wide critical
	 *  section. Two concurrent audits would each link into a graph the
	 *  other is about to change: the structural mint of duplicate nodes.
	 *  The extractor stays parallel (source-local, graph-blind). The
	 *  check runs BEFORE any LLM is invoked or the graph read; the lock
	 *  is FIFO, held through the merge, reacquired per batch, and
	 *  abort-aware on both sides of the queue (a waiter that aborts
	 *  leaves without auditing — its chain link resolves once its
	 *  predecessor's does, so successors neither hang nor jump the queue). */
	async function withAuditLock<T>(jobKey: string, kind: "chat" | "notes", label: string | undefined, critical: () => Promise<T>): Promise<T> {
		setPhase(jobKey, "waiting", kind, label);
		const g = globalThis as typeof globalThis & LhExtractionGlobal;
		const lock = (g.__lhAuditLock ??= { tail: Promise.resolve() });
		const prev = lock.tail;
		let release!: () => void;
		lock.tail = new Promise<void>((resolve) => (release = resolve));
		const signal = runningExtractions.get(jobKey)?.controller.signal;
		let onAbort: (() => void) | undefined;
		const aborted = new Promise<never>((_, reject) => {
			if (!signal) return;
			onAbort = () => {
				const err = new Error("extraction aborted while waiting for the audit gate");
				err.name = "AbortError";
				reject(err);
			};
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
		});
		let acquired = false;
		try {
			await Promise.race([prev, aborted]);
			acquired = true;
			signal?.throwIfAborted(); // aborted exactly at handoff
			return await critical();
		} finally {
			if (onAbort && signal && !signal.aborted) signal.removeEventListener("abort", onAbort);
			// A waiter that leaves before acquiring hands its link on only once
			// its predecessor is done; releasing now would let the next waiter
			// in while the holder is still inside.
			if (acquired) release();
			else void prev.then(release);
		}
	}

	/** The stretch's digest under the budget, plus the lookup tools when it
	 *  is compact. Topic rows are read only then. */
	function digestFor(
		graph: DerivedGraph,
		sourceId: string,
		sectionIds?: ReadonlySet<string>,
	): { digest: string; tier: DigestTier; tools?: Record<string, AgentTool<any>> } {
		const budgetTokens = deps.getDigestTokens?.() ?? FACTORY_SETTINGS.graph.extractionDigestTokens;
		let topics: ReadonlyMap<string, readonly string[]> | undefined;
		const topicsOf = () => (topics ??= topicsByNode(graphStore.readTopics(), graphStore.readTopicAliases()));
		const { text, tier } = boundedSourceDigest(graph, sourceId, { budgetTokens, sectionIds, topicsOf });
		return { digest: text, tier, ...(tier === "full" ? {} : { tools: createDigestTools(graph, sourceId, topicsOf()) }) };
	}

	/** The extractor log's digest note: its size, and its tier when compacted. */
	const digestNote = (digest: string, tier: DigestTier): string =>
		digest === "" ? "" : `, digest ${digest.split("\n").length} lines${tier === "full" ? "" : ` (${tier} tier)`}`;

	async function extract(
		jobKey: string,
		sourceId: string,
		view: string,
		batchIds: ReadonlySet<string>,
	): Promise<SessionFindings> {
		const signal = runningExtractions.get(jobKey)?.controller.signal;
		signal?.throwIfAborted(); // an abort during a sync gap ends the job here
		// THE DIGEST (owner, 2026-09-30 evening): the extractor continues a
		// partly-extracted source — it sees everything this source has
		// already yielded (propositions + chains, ids verbatim) and builds
		// on it. Serialized batches make this read the post-merge graph of
		// every earlier batch (cross-source runs stay parallel — the
		// digest is source-scoped, so only SAME-source order matters).
		// BOUNDED (audit B4, owner 2026-11-12): over the digest budget the
		// digest compacts into tiers that keep every earlier idea reachable.
		const graph = getGraph(graphStore);
		const { digest, tier, tools } = digestFor(graph, sourceId);
		const prompt = digest === "" ? view : `${digest}\n\n${view}`;
		console.info(
			`[extraction ${jobKey}] extractor starting (${view.split("\n").length} markdown lines${digestNote(digest, tier)})`,
		);
		const t0 = performance.now();

		const findings = await runExtractor(
			stageEngine("extractor", deps.extractor, sourceId),
			sourceId,
			prompt,
			new Set(graph.nodes.map((n) => n.id)),
			batchIds,
			signal,
			(usage, model, step, finishReason, toolNames) => {
				recordStep(jobKey, "extractor", callUsage(usage), model);
				console.info(`[extraction] extractor step ${step}: ${finishReason}, tools: ${toolNames}`);
			},
			tools,
		);
		console.info(`[extraction ${jobKey}] extractor done in ${Math.round(performance.now() - t0)}ms`);
		return withCanonicalTopics(findings, signal);
	}

	/** Session topics (PR 4): the batch's proposed topics are mapped onto the
	 *  library's existing ones and stored as aliases (under the alias lock)
	 *  BEFORE mergeFindings, which stays pure and applies the table. */
	async function withCanonicalTopics(findings: SessionFindings, signal?: AbortSignal): Promise<SessionFindings> {
		const proposed = normalizeTopics(findings.propositions.flatMap((p) => p.topics ?? []));
		if (proposed.length === 0) return findings;
		await canonicalizeAndStoreTopics(graphStore, proposed, deps.canonicalizeTopics, [], signal);
		const aliases = graphStore.readTopicAliases();
		return {
			...findings,
			propositions: findings.propositions.map((p) =>
				p.topics && p.topics.length > 0 ? { ...p, topics: canonicalTopics(p.topics, aliases) } : p,
			),
		};
	}

	/** `chatId`: set on a chat run (request log); notes runs leave it out. */
	async function audit(jobKey: string, sourceId: string, findings: SessionFindings, chatId?: string): Promise<AuditVerdicts> {
		const signal = runningExtractions.get(jobKey)?.controller.signal;
		signal?.throwIfAborted(); // an abort during the extract→audit gap ends here
		const graph = getGraph(graphStore);
		console.info(
			`[extraction ${jobKey}] auditor starting (${findings.propositions.length} propositions, ` +
				`${graph.nodes.length} graph nodes)`,
		);
		const t0 = performance.now();

		// The auditor NEVER sees the source (owner 2026-09-27): findings
		// JSON + identity instructions, and the graph reached through
		// exploration tools instead of an injected dump. The proposition
		// projection omits messageId (2026-10-13): the auditor is
		// IDENTITY-only and never sees the passages, so anchors are useless
		// to it — they add cognitive load, not signal.
		const review = prepareAuditorReview({ chatStore, graphStore }, findings.propositions);
		const auditResult = await runAuditor(
			stageEngine("auditor", deps.auditor, chatId),
			sourceId,
			`Review these proposed findings against the supplied existing records. matches points from finding ids to candidateIds; candidates contains those records:\n\n` +
				`${JSON.stringify(
					{
						propositions: findings.propositions.map((p) => ({
							id: p.id,
							name: p.name,
							statement: p.statement,
							aliases: p.aliases,
						})),
						...review.initialCandidates,
					},
					null,
					2,
				)}`,
			signal,
			(usage, model, step, finishReason, tools) => {
				recordStep(jobKey, "auditor", callUsage(usage), model);
				console.info(`[extraction] auditor step ${step}: ${finishReason}, tools: ${tools}`);
			},
			review.tools,
		);
		console.info(
			`[extraction ${jobKey}] audit: ${findings.propositions.length} propositions through, ` +
				`${auditResult.links.length} linked to existing nodes`,
		);
		console.info(`[extraction ${jobKey}] auditor done in ${Math.round(performance.now() - t0)}ms`);
		return auditResult;
	}


	/** THE EXTRACT SLOT (unified 2026-09-29): extraction chunk jobs run
	 *  under the SHARED background-LLM semaphore — one process-wide pool
	 *  of 3 permits (see bg-llm-semaphore.ts). The
	 *  job's registry-row signal kills a queued ticket (dead-ticket
	 *  handoff). The audit side needs no slot: audits already serialize
	 *  behind their own global lock. */
	async function withExtractSlot<T>(jobKey: string, critical: () => Promise<T>): Promise<T> {
		const signal = runningExtractions.get(jobKey)?.controller.signal;
		return withBgLlmSlot(signal, critical);
	}

		/** Append the run's usage record to the chat's extractions log — success
	 *  or failure: a failed run still spent money, and its partial usage is
	 *  exactly what the record should show (stats absent = never merged).
	 *  Idempotent per startedAt (the store dedupes). */
	function persistRunUsage(jobKey: string, durationMs: number, stats: EmissionStats | undefined): void {
		const run = runningExtractions.get(jobKey);
		if (!run) return; // not running (tests driving stages directly)
		// PER-CHUNK JOBS (owner, 2026-09-28): the registry KEY may carry a
		// "#i" suffix — the usage LEDGERS key by SOURCE (run.chatId): one
		// job's record per chunk, all appended to the source's log.
		// SESSION-DELETION GUARD (wave 6): a chat deleted mid-run has no
		// usage log to append to — the record's death is the user's choice
		// and its partial spend logs with it (appendSourceUsage below
		// already no-ops for a vanished source; the chat path guards here).
		if (run.kind === "chat" && !chatStore.getChat(run.chatId)) return;
		const entry: ExtractionRunUsage = {
			startedAt: run.startedAt,
			at: new Date().toISOString(),
			durationMs,
			stats,
			stages: {
				extractor: run.usage.extractor ?? { model: "unknown", steps: [] },
				auditor: run.usage.auditor ?? { model: "unknown", steps: [] },
			},
		};
		if (run.kind === "notes") graphStore.appendSourceUsage(run.chatId, entry);
		else chatStore.appendExtractionUsage(run.chatId, entry);
	}

	/** One chunk/batch JOB (per-chunk jobs, owner 2026-09-28): the registry
	 *  entry's lifecycle — minted with its part, usage persisted per job
	 *  (the ledger shows each chunk's cost), removed on any exit. The body
	 *  runs the full queued → extract → audit-locked merge lifecycle;
	 *  failure isolation lives at the fan-out site (one bad chunk never
	 *  kills its siblings). */
	async function runJob(
		source: { id: string; kind: "chat" | "notes"; label?: string; part?: { i: number; n: number } },
		body: (jobKey: string) => Promise<EmissionStats>,
	): Promise<EmissionStats> {
		const jobKey = source.part ? `${source.id}#${source.part.i}` : source.id;
		const t0 = performance.now();
		try {
			const stats = await body(jobKey);
			persistRunUsage(jobKey, Math.round(performance.now() - t0), stats);
			return stats;
		} catch (err) {
			persistRunUsage(jobKey, Math.round(performance.now() - t0), undefined);
			throw err;
		} finally {
			finishExtraction(jobKey);
		}
	}

	/** The fan-out aggregation (per-chunk jobs, owner 2026-09-28): successes
	 *  count (earlier chunks keep their merges — checkpoints make aborts
	 *  cheap), aborts log and pass as partial stats, isolated failures log
	 *  per job and never throw — the source's run returns what actually
	 *  merged. */
	function aggregateJobs(sourceId: string, settled: PromiseSettledResult<EmissionStats>[]): EmissionStats {
		const stats: EmissionStats = { nodes: 0, chains: 0 };
		let aborted = false;
		let failed = 0;
		for (const result of settled) {
			if (result.status === "fulfilled") {
				stats.nodes += result.value.nodes;
				stats.chains! += result.value.chains ?? 0;
				// Simplification maintenance, summed like appends — but ABSENT
				// when nothing dropped (deep-equal pins read cleaner).
				if (result.value.droppedChains)
					stats.droppedChains = (stats.droppedChains ?? 0) + result.value.droppedChains;
				continue;
			}
			const err = result.reason;
			if (err instanceof Error && err.name === "AbortError") aborted = true;
			else {
				failed++;
				console.error(`[extraction ${sourceId}] job failed (isolated):`, err);
			}
		}
		if (aborted)
			console.info(
				`[extraction ${sourceId}] aborted — merged chunks keep their coverage, the rest stay uncovered for the next run`,
			);
		if (failed > 0)
			console.error(`[extraction ${sourceId}] ${failed} job(s) failed; successful jobs still merged`);
		return stats;
	}

	async function runExtraction(chatId: string, opts?: { explicit?: boolean }): Promise<EmissionStats> {
		if (inFlight.has(chatId)) return { nodes: 0, chains: 0 };
		inFlight.add(chatId);
		const t0 = performance.now();
		// COVERAGE (vision-extraction-coverage.md, 2026-09-15): extract ONLY
		// what the per-chat coverage ledger doesn't already hold — never the
		// whole session. Batches are token-budgeted runs of the oldest
		// uncovered messages; each merged batch checkpoints its messages'
		// coverage ATOMICALLY (inside the merger's step 4), so an abort or
		// error below loses at most the in-flight batch — every earlier
		// batch stays covered, the rest stays visibly uncovered.
		try {
			const record = chatStore.getChat(chatId);
			if (!record) throw new Error(`Chat not found: ${chatId}`);
			// BYOK per-need gate (owner, 2026-09-22) + key presence
			// (2026-09-25): the write channel needs extractor + auditor
			// engines AND their providers' keys; a refusal lands BEFORE any
			// stage runs (typed — the trigger skips, routes surface 503).
			refuseIfStagesUnready();
			const covered = coverageOf(record.messages, graphStore.readCoverage(), chatId);
			const failedOutputCalls = failedOutputCallIds(record.messages);
			if (covered.uncovered.length === 0) {
				console.info(`[extraction ${chatId}] nothing uncovered — no-op`);
				return { nodes: 0, chains: 0 };
			}
			const chunkTokens = deps.getChunkTokens?.() ?? FACTORY_SETTINGS.graph.extractionChunkTokens;
			// The batcher's one rule (owner, Wave D): a tool-call message and
			// its result message(s) are INSEPARABLE — one chunk, covered
			// together, read together (core/coverage.ts batchRuns).
			const batches = batchRuns(covered.slots, covered.uncovered, chunkTokens);
			console.info(
				`[extraction ${chatId}] pipeline start — ${covered.uncoveredTokens} uncovered tok, ` +
					`${covered.uncoveredCount} messages, ${batches.length} batch(es) of ≤${chunkTokens} tok`,
			);
			// PER-CHUNK JOBS (owner, 2026-09-28), SERIALIZED PER SOURCE (owner,
			// 2026-09-30 evening): every batch is its own job — registry row,
			// because each batch's extractor continues the source's digest
			// (everything the earlier batches merged). Cross-source runs stay
			// parallel; the 3-slot extract semaphore still caps concurrent
			// extracts process-wide ("queued"); audits serialize through the
			// process-wide gate ("waiting"). A batch that fails is ISOLATED
			// (its messages stay uncovered — honestly re-runnable); its
			// siblings keep merging.
			// A batch that keeps failing (an extractor that cannot satisfy the
			// anchor law, an auditor that never submits) leaves coverage
			// untouched, so every later turn would re-run and re-bill it:
			// after MAX_BATCH_FAILURES in a row, automatic runs skip it.
			const failures = batchFailures();
			const settled: PromiseSettledResult<EmissionStats>[] = [];
			let failed = 0;
			let skipped = 0;
			let rejection: ProviderKeyRejectedError | undefined;
			for (const [batchIndex, batch] of batches.entries()) {
				const part = batches.length > 1 ? { i: batchIndex + 1, n: batches.length } : undefined;
				const failureKey = registryKey(`${chatId}:${batchTag(batch)}`);
				if (opts?.explicit) failures.delete(failureKey);
				else if ((failures.get(failureKey) ?? 0) >= MAX_BATCH_FAILURES) {
					skipped++;
					console.info(`[extraction ${chatId}] batch ${batchIndex + 1}/${batches.length} skipped — failed ${MAX_BATCH_FAILURES} times in a row`);
					continue;
				}
				try {
					settled.push({
						status: "fulfilled",
						value: await runJob({ id: chatId, kind: "chat", part }, async (jobKey) => {
							// The batch's source view: TEACHER PROSE ONLY (owner,
							// 2026-09-28), each passage labeled with its ACTUAL message
							// id (2026-10-13) — the view lines ARE the coverage
							// fingerprints' messageViewLines ("TEACHER [id] text"), one
							// shared seam.
							const messages = batch.map((slot) => slot.message);
							const view = proseView(messages, record.title, failedOutputCalls);
							// The batch's teacher-prose ids — the ONLY anchors this
							// job's submit may name (validateSessionAnchors at the
							// submit seam refuses anything else: ids from other
							// batches — even real ones of this chat — other chats,
							// and non-prose messages).
							const batchIds = new Set(
								messages.filter((m) => messageViewLines(m, m.id, failedOutputCalls).length > 0).map((m) => m.id),
							);
							setPhase(jobKey, "queued", "chat", undefined, part);
							const findings = await withExtractSlot(jobKey, async () => {
								setPhase(jobKey, "extracting", "chat", undefined, part);
								return extract(jobKey, chatId, view, batchIds);
							});
							// SERIALIZED AUDIT (owner, 2026-09-28): audit + merge are the
							// graph-mutating critical section — one job at a time,
							// process-wide, so the auditor explores the graph as it
							// stands AFTER every earlier job's merge.
							return withAuditLock(jobKey, "chat", undefined, async () => {
								setPhase(jobKey, "auditing", "chat", undefined, part);
								const auditResult = await audit(jobKey, chatId, findings, chatId);
								setPhase(jobKey, "merging", "chat", undefined, part);
								// SESSION-DELETION GUARD (wave 6): a chat deleted mid-run must never
								// merge. The deletion route aborts this run first and runs its purge
								// as one sync block; this closes the last window — a run that slipped
								// past the wind-down finds the chat gone HERE and rides the existing
								// abort path (info, not error): nothing merged, nothing checkpointed.
								if (!chatStore.getChat(chatId)) {
									const gone = new Error(`chat deleted mid-run: ${chatId}`);
									gone.name = "AbortError";
									throw gone;
								}
								// The batch's messages, snapshotted when the run computed
								// coverage — if a message mutates mid-run (a quiz answer
								// merges in), the stored fingerprint won't match its new
								// one and it re-opens: honest by construction.
								const foldedAt = new Date().toISOString();
								const batchStats = mergeFindings(chatId, findings, auditResult, { chatStore, graphStore }, {
									foldedAt,
									coverage: batch
										.filter((slot) => slot.tokens > 0)
										.map((slot) => ({ chatId, fp: slot.fp, tokens: slot.tokens, foldedAt })),
								});
								// The layout ledger evolves with the merge (sync — the
								// next snapshot fetch must already reflect the new nodes).
								// A batch that merged nothing leaves the graph as it was.
								if (batchStats.nodes > 0 || (batchStats.chains ?? 0) > 0) settleGraphLayout(graphStore);
								console.info(
									`[extraction ${jobKey}] merged: ${batchStats.nodes} nodes, ${batchStats.chains ?? 0} chains`,
								);
								try {
									deps.onChatMerged?.(chatId);
								} catch (err) {
									console.error(`[extraction ${jobKey}] onChatMerged failed:`, err);
								}
								return batchStats;
							});
						}),
					});
					failures.delete(failureKey);
				} catch (err) {
					settled.push({ status: "rejected", reason: err });
					// A source-wide abort (user abort / session deletion)
					// ends the WHOLE run: later batches would mint fresh,
					// un-aborted jobs and hang — stop here. Isolated
					// FAILURES keep going (siblings still merge).
					if (err instanceof Error && err.name === "AbortError") break;
					// A rejected key fails every later batch the same way: stop.
					if (keyRejectionOf(err)) {
						rejection = keyRejectionOf(err);
						// Counts like any reportable failure: automatic runs stop retrying.
						failures.set(failureKey, (failures.get(failureKey) ?? 0) + 1);
						failed++;
						break;
					}
					// Refusals (models, keys, policy) are not the batch's fault.
					if (isReportable(err)) {
						failures.set(failureKey, (failures.get(failureKey) ?? 0) + 1);
						failed++;
					}
				}
			}
			const stats = aggregateJobs(chatId, settled);
			// Nothing merged: every batch failed or was skipped. Reported when
			// this run itself failed a batch; a run that only skipped batches
			// cost nothing and has nothing new to say.
			// Rethrown to the catch below, which reports it with its reason.
			if (rejection) throw rejection;
			if (failed > 0 && failed + skipped === batches.length)
				reportRun(record.title || "Session", "error");
			console.info(
				`[extraction ${chatId}] merged: ${stats.nodes} nodes, ${stats.chains ?? 0} chains ` +
					`(${Math.round(performance.now() - t0)}ms total, ${batches.length} batch job(s))`,
			);
			return stats;
		} catch (err) {
			// Pre-fan-out failures only (stage gate, coverage read): aborts
			// and job-level failures are absorbed at the fan-out site, per
			// job — merged batches stay covered, partial usage persists per
			// job, the aggregate returns what actually merged.
			console.error(`[extraction ${chatId}] pipeline failed (${Math.round(performance.now() - t0)}ms):`, err);
			if (isReportable(err)) reportRun(chatStore.getChat(chatId)?.title || "Session", "error", keyRejectionOf(err)?.forExtraction());
			throw err;
		} finally {
			inFlight.delete(chatId);
			finishExtraction(chatId); // done or failed — no longer running
		}
	}

	// ── the notes front door (format-agnostic: raw text in, same graph out) ──

	/** The raw source view the notes stages see: the file path + the text
	 *  VERBATIM. No message ids — provenance is the file itself. */
	function notesView(input: { filePath: string; text: string; part?: { i: number; n: number } }): string {
		const part = input.part && input.part.n > 1 ? ` (part ${input.part.i}/${input.part.n})` : "";
		return `SOURCE (the author's personal notes): ${input.filePath}${part}\n\n${input.text}`;
	}

	/** Chunk the notes text under the same budget the chat path uses
	 * (owner, 2026-09-28: the whole-file-in-one-call design collapsed a
	 * weak model — 26 propositions, structure bleed mid-emission).
	 * Greedy by line, chars/4 like every other estimate in the app; a
	 * single over-budget line rides alone (never split a line). */
	function chunkNotes(text: string, budget: number): string[] {
		if (text.trim().length === 0) return [];
		const out: string[] = [];
		let current = "";
		for (const line of text.split("\n")) {
			const candidate = current.length === 0 ? line : current + "\n" + line;
			if (current.length > 0 && Math.ceil(candidate.length / 4) > budget) {
				out.push(current);
				current = line;
			} else {
				current = candidate;
			}
		}
		if (current.trim().length > 0) out.push(current);
		return out;
	}

	async function notesExtract(
		jobKey: string,
		input: { id: string; filePath: string; text: string; part?: { i: number; n: number }; doc?: DocumentChunk; topics?: string[] },
	): Promise<NotesFindings> {
		// jobKey (per-chunk jobs, owner 2026-09-28): the registry key —
		// "src#i" for chunk jobs — so the abort signal reaches the call.
		// input.id stays the SOURCE id for the view and store ledgers.
		const signal = runningExtractions.get(jobKey)?.controller.signal;
		signal?.throwIfAborted(); // an abort during a sync gap ends the job here
		// A document chunk is introduced by its own header (title, section
		// path, pages, topics, citable section ids) - never the filename.
		const view = input.doc
			? documentChunkView({ title: input.filePath, topics: input.topics ?? [] }, input.doc, input.part)
			: notesView(input);
		// Same digest law as the chat door (owner, 2026-09-30 evening): the
		// chunk extractor continues its own source, ids verbatim.
		// Bounded the same way; a document chunk's own sections keep their
		// earlier ideas in full first.
		const graph = getGraph(graphStore);
		const { digest, tier, tools } = digestFor(
			graph,
			input.id,
			input.doc ? new Set(input.doc.sections.map((sec) => sec.id)) : undefined,
		);
		const prompt = digest === "" ? view : `${digest}\n\n${view}`;
		console.info(
			`[extraction ${jobKey}] notes extractor starting (${view.split("\n").length} source lines${digestNote(digest, tier)})`,
		);
		const t0 = performance.now();
		const onStep = (usage: Usage, model: string, step: number, finishReason: string, tools: string) => {
			recordStep(jobKey, "extractor", callUsage(usage), model);
			console.info(`[extraction] extractor step ${step}: ${finishReason}, tools: ${tools}`);
		};
		const existingIds = new Set(graph.nodes.map((n) => n.id));
		const findings = input.doc
			? await runDocumentExtractor(
					stageEngine("extractor", deps.extractor),
					input.id,
					prompt,
					existingIds,
					input.doc,
					(input.topics ?? []).length > 0,
					signal,
					onStep,
					tools,
				)
			: await runNotesExtractor(stageEngine("extractor", deps.extractor), input.id, prompt, existingIds, signal, onStep, tools);
		console.info(`[extraction ${jobKey}] notes extractor done in ${Math.round(performance.now() - t0)}ms`);
		return findings;
	}

	// The notes auditor is the SAME identity-linker as the chat one (one
	// schema now that attribution is gone) — audit() above, verbatim.

	async function runNotesExtraction(input: {
		id: string;
		filePath: string;
		reportAs: string;
		text: string;
		importedAt: string;
		sections?: DocumentSection[];
		topics?: string[];
	}): Promise<EmissionStats> {
		const { id } = input;
		// importNotes owns the source exclusion, including metadata and cleanup.
		const t0 = performance.now();
		const mergedStats: EmissionStats = { nodes: 0, chains: 0 };
		try {
			// BYOK per-need gate (owner, 2026-09-22) + key presence
			// (2026-09-25): same refusal as the chat front door — no
			// extractor/auditor engines, or a stage key gone, no run.
			refuseIfStagesUnready();
			// CHUNKED like the chat path (owner, 2026-09-28): each chunk is a
			// standalone extract → audit → merge, so no single call carries a
			// whole large file. Abort mid-run keeps earlier chunks merged
			// (same doctrine as chat batches).
			const chunkTokens = deps.getChunkTokens?.() ?? FACTORY_SETTINGS.graph.extractionChunkTokens;
			// A stored document is cut along its own sections (PR H); anything
			// else keeps the line-greedy notes chunking.
			const chunks: Array<{ text: string; doc?: DocumentChunk }> =
				input.sections && input.sections.length > 0
					? chunkDocument(input.text, input.sections, chunkTokens).map((doc) => ({ text: doc.body, doc }))
					: chunkNotes(input.text, chunkTokens).map((text) => ({ text }));
			console.info(
				`[extraction ${id}] notes pipeline start (${input.filePath}) — ${chunks.length} chunk(s) of ≤${chunkTokens} tok`,
			);
			// PER-CHUNK JOBS (owner, 2026-09-28), SERIALIZED PER SOURCE (owner,
			// 2026-09-30 evening): same law as the chat door — chunks run
			// STRICTLY IN ORDER, each chunk's extractor continuing the
			// source's digest (everything earlier chunks merged). Cross-source
			// runs stay parallel; the semaphore caps concurrent extracts
			// process-wide; audits serialize through the gate as before. The
			// part rides the registry entry (feed suffix "· i/N") only when
			// the file actually chunked.
			const settled: PromiseSettledResult<EmissionStats>[] = [];
			for (const [chunkIndex, chunk] of chunks.entries()) {
				const part = chunks.length > 1 ? { i: chunkIndex + 1, n: chunks.length } : undefined;
				// Keep the actual signal after runJob tears down its registry row:
				// usage persistence can throw and mask the body's AbortError.
				let chunkSignal: AbortSignal | undefined;
				try {
					settled.push({
						status: "fulfilled",
						value: await runJob({ id, kind: "notes", label: input.filePath, part }, async (jobKey) => {
							setPhase(jobKey, "queued", "notes", input.filePath, part);
							chunkSignal = runningExtractions.get(jobKey)?.controller.signal;
							const findings = await withExtractSlot(jobKey, async () => {
								setPhase(jobKey, "extracting", "notes", input.filePath, part);
								return notesExtract(jobKey, { ...input, text: chunk.text, part, doc: chunk.doc, topics: input.topics });
							});
							// SERIALIZED AUDIT (owner, 2026-09-28): audit + merge one
							// at a time, process-wide — the auditor explores the graph
							// as it stands AFTER every earlier job's merge. Reacquired
							// per chunk so cross-source runs interleave fairly.
							return withAuditLock(jobKey, "notes", input.filePath, async () => {
								setPhase(jobKey, "auditing", "notes", input.filePath, part);
								const auditResult = await audit(jobKey, input.id, findings);
								setPhase(jobKey, "merging", "notes", input.filePath, part);
								const merged = mergeFindings(
									id,
									findings,
									auditResult,
									{ chatStore, graphStore },
									{ foldedAt: input.importedAt },
								);
								// Capture the committed merge BEFORE layout/usage can fail.
								mergedStats.nodes += merged.nodes;
								mergedStats.chains! += merged.chains ?? 0;
								if (merged.droppedChains)
									mergedStats.droppedChains = (mergedStats.droppedChains ?? 0) + merged.droppedChains;
								console.info(`[extraction ${jobKey}] merged: ${merged.nodes} nodes, ${merged.chains ?? 0} chains`);
								return merged;
							});
						}),
					});
				} catch (err) {
					let failure = err;
					if (chunkSignal?.aborted && !(err instanceof Error && err.name === "AbortError")) {
						// Notes-only: never start a fresh chunk after user cancellation,
						// even when usage cleanup replaced the original abort rejection.
						// Keep the secondary failure visible in the final import error.
						const aborted = new Error(`Notes import aborted; job cleanup failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
						aborted.name = "AbortError";
						failure = aborted;
					}
					settled.push({ status: "rejected", reason: failure });
					// Same source-wide-abort law as the chat door: stop the
					// run; isolated failures keep going.
					if (failure instanceof Error && failure.name === "AbortError") break;
					// A rejected key or a policy refusal (the spending limit) fails
					// every later chunk the same way: stop.
					if (keyRejectionOf(failure) || policyRefusalOf(failure)) break;
				}
			}
			// One layout pass for the whole run (it is a long synchronous
			// computation): also after a partial or aborted run, for what merged.
			if (mergedStats.nodes > 0 || (mergedStats.chains ?? 0) > 0) settleGraphLayout(graphStore);
			const stats = aggregateJobs(id, settled);
			// Completion is a chunk-status contract, never a node-count test.
			// Zero findings (and an empty file after the readiness gate) are valid.
			const rejected = settled.filter((r) => r.status === "rejected");
			if (rejected.length > 0 || settled.length !== chunks.length) {
				const aborted = rejected.some((r) => r.reason instanceof Error && r.reason.name === "AbortError");
				const outcome = aborted ? "aborted" : settled.some((r) => r.status === "fulfilled") ? "partial" : "failed";
				const rejection = rejected.map((r) => keyRejectionOf(r.reason)).find((r) => r !== undefined);
				if (rejection) throw new NotesImportError(outcome, mergedStats, rejection.forExtraction(), { cause: rejection });
				const refusal = rejected.map((r) => policyRefusalOf(r.reason)).find((r) => r !== undefined);
				if (refusal) throw new NotesImportError(outcome, mergedStats, refusal.message, { cause: refusal });
				const details = rejected.map((r) => r.reason instanceof Error ? r.reason.message : String(r.reason)).join("; ");
				throw new NotesImportError(outcome, mergedStats, details || "Notes import did not complete");
			}
			console.info(
				`[extraction ${id}] merged: ${stats.nodes} nodes, ${stats.chains ?? 0} chains ` +
					`(${Math.round(performance.now() - t0)}ms total, ${chunks.length} chunk job(s))`,
			);
			if (stats.nodes > 0 || (stats.chains ?? 0) > 0) reportRun(input.reportAs, "done");
			return stats;
		} catch (err) {
			console.error(`[extraction ${id}] notes pipeline failed (${Math.round(performance.now() - t0)}ms):`, err);
			if (isReportable(err)) reportRun(input.reportAs, "error", keyRejectionOf(err)?.forExtraction() ?? policyRefusalOf(err)?.message);
			if (err instanceof NotesImportError || err instanceof ModelsNotConfiguredError || err instanceof ProviderKeyMissingError || isPolicyRefusal(err)) throw err;
			throw new NotesImportError(err instanceof Error && err.name === "AbortError" ? "aborted" : "failed", mergedStats,
				err instanceof Error ? err.message : String(err), { cause: err });
		} finally {
			finishExtraction(id); // done or failed — no longer running
		}
	}

	/** Every explicit import processes the whole file. Identity, source digest,
	 * auditor and usage history remain source-scoped; this is not exactly-once. */
	async function importNotes(input: NotesImportInput): Promise<EmissionStats> {
		// A library document brings its own content-derived id and shows its
		// TITLE everywhere the file path would be (the extractor's view, the
		// activity row, the source record, the push); a bare path keeps the
		// legacy path-hash identity.
		const id = input.id ?? `src_${crypto.createHash("sha256").update(input.filePath).digest("hex").slice(0, 12)}`;
		const label = input.title ?? input.filePath;
		// Acquire BEFORE source upsert: overlapping contents must not alter metadata.
		if (inFlight.has(id)) throw new NotesImportError("busy", { nodes: 0, chains: 0 }, "This file is already being imported. Try again when it finishes.");
		inFlight.add(id);
		try {
			const importedAt = new Date().toISOString();
			graphStore.upsertSource({ id, filePath: label, importedAt });
			return await runNotesExtraction({
				id,
				filePath: label,
				reportAs: input.title ?? path.basename(input.filePath),
				text: input.text,
				importedAt,
				...(input.sections ? { sections: input.sections } : {}),
				...(input.topics ? { topics: input.topics } : {}),
			});
		} catch (err) {
			if (err instanceof NotesImportError || err instanceof ModelsNotConfiguredError || err instanceof ProviderKeyMissingError || isPolicyRefusal(err)) throw err;
			throw new NotesImportError("failed", { nodes: 0, chains: 0 }, err instanceof Error ? err.message : String(err), { cause: err });
		} finally {
			inFlight.delete(id);
		}
	}

	/** The tagging pass's merge: serialized with every other graph write by
	 *  the audit lock, shown as one short "merging" row in the dock. */
	async function applyTopicRows(input: {
		sourceId: string;
		label: string;
		assignments: ReadonlyArray<{ nodeId: string; topics: readonly string[] }>;
	}): Promise<number> {
		const jobKey = `${input.sourceId}#topics`;
		try {
			return await withAuditLock(jobKey, "notes", input.label, async () => {
				setPhase(jobKey, "merging", "notes", input.label);
				const rows = mergeTopicRows(input.sourceId, input.assignments, { chatStore, graphStore });
				console.info(`[extraction ${jobKey}] topic tagging merged: ${rows} rows`);
				return rows;
			});
		} finally {
			finishExtraction(jobKey);
		}
	}

	return { runExtraction, importNotes, applyTopicRows };
}

