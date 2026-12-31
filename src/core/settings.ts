/**
 * THE USER SETTINGS RECORD's shape + sanitizer (settings-storage wave,
 * 2026-09-19): one versioned, DELTA-shaped record at the data-dir seam
 * (config.settingsFile()) holding every non-secret product preference.
 *
 * DELTA SEMANTICS (owner decision, 2026-09-19): the record stores EXPLICIT
 * user choices only — ABSENT keys resolve to the factory defaults compiled
 * into this module (FACTORY_SETTINGS). MODELS are the exception (owner,
 * 2026-09-22 — BYOK all the way down): no factory pins exist, so an absent
 * model key resolves to EMPTY and the per-need gates refuse honestly. A
 * software update that ADDS a knob (new
 * tool, new role, new appearance field) therefore needs no migration: old
 * records simply lack the new keys. `version` is a PRIVATE schema counter
 * for BREAKING shape changes only (field renamed / meaning changed) —
 * unrelated to the app release version. Migrations live in the adapter
 * (src/store/settings.ts), not here.
 *
 * Sanitizer contract (mirrors render-settings.ts discipline): whatever
 * arrives from disk or the network passes through sanitizeUserSettings
 * before use — never trusted raw. Strict on known fields, PRESERVES
 * unknown keys verbatim (a newer record must never be destroyed by an
 * older app reading it). Invalid known values degrade gracefully:
 * out-of-range numbers CLAMP, wrong-typed/invalid fields DROP (resolve to
 * factory default), never throw.
 *
 * Browser-safe: pure logic + types only, no node imports. The resolved
 * (fully concrete) view lives in settings-resolution.ts.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { AUTH_PROVIDER_KEYS } from "./auth-keys.ts";
import type { ModelRole } from "../../config.ts";
import type { ChatSettings } from "./contracts/chat.ts";
import { isSearchEngineId, type SearchEngineId } from "./search.ts";
import { isDictationLanguage, type DictationLanguage } from "./dictation.ts";
import { isThemeChoice, THEME_COLOR_KEYS, THEME_IDS, type AppearanceColorOverrides, type ThemeChoice, type ThemeColorOverrides } from "./themes.ts";
import type { KeyAction } from "./keyboard.ts";

/** The schema version this code understands. Bump ONLY for breaking shape
 *  changes (a field renamed/meaning changed); pure additions never bump.
 *  2 (themes, 2026-11-12): colour overrides live per theme in
 *  `appearance.colors.<themeId>`; v1's `background` (which derived the
 *  raised surfaces and edges from itself) and `mdRendering.boldColor/
 *  italicColor` move into Default's overrides on read (src/store/settings.ts). */
export const CURRENT_SETTINGS_VERSION = 2;

/** The background-agent roles whose models the Agent settings expose.
 *  The conversation pair (prober/teacher) stays out — chat-controlled via
 *  the strong slot (one controller, the model picker). Tests pin the set. */
export const BACKGROUND_MODEL_ROLES = [
	"researcher",
	"demoBuilder",
	"visualMaker",
	"extractor",
	"auditor",
	"describer",
	"transcriber",
] as const;

export type BackgroundModelRole = (typeof BACKGROUND_MODEL_ROLES)[number];

/** A per-role model/thinking override — every field independent (absent
 *  field = that aspect falls back to config.ts's pin for the role). */
export interface RoleModelOverride {
	/** The model swap: both coordinates or neither (mirrors ChatSettings.model). */
	model?: { provider: string; id: string };
	/** The thinking budget swap. */
	thinkingLevel?: ThinkingLevel;
}

// ─── Model slots (model slots wave, 2026-09-20) ──────────────────────────────

/** The capability tiers a user can pin models into (owner-settled mapping):
 *  strong = prober + teacher (also the per-session default-teacher
 *  starting point); cheap = researcher, demo-builder, extractor, auditor,
; vision = visual-maker. Resolution per role:
 *  ROLE OVERRIDE → slot → factory pin. */
export const MODEL_SLOTS = ["strong", "cheap", "vision"] as const;
export type ModelSlotName = (typeof MODEL_SLOTS)[number];

/** The DEFAULT thinking level for UNSET levels only (owner, 2026-09-22):
 *  a slot/override/chat that names a model but no thinking level resolves
 *  to the FIRST entry in this order that the model supports
 *  (getSupportedThinkingLevels); a non-reasoning model resolves "off"
 *  regardless (pi reports exactly ["off"]). EXPLICITLY set levels never
 *  consult this list — they clamp nearest via pi's native
 *  clampThinkingLevel on model switches.
 *
 *  Client surface (interlude, 2026-09-22): this constant lives in the CORE
 *  BARREL — the UI imports it to auto-populate a thinking level on a FRESH
 *  model pick (one source of truth, AUTH_KEYS precedent; per-model
 *  supportedLevels already reach the client via the catalog). The ordering
 *  has NO other client role: legacy unset records keep the runtime
 *  defaultThinkingLevel fallback at engine build. */
export const DEFAULT_THINKING_ORDER = [
	"medium",
	"low",
	"high",
	"minimal",
	"xhigh",
	"max",
] as const satisfies readonly ThinkingLevel[];

/** The machine-readable NOT-CONFIGURED refusal envelope (owner, 2026-09-22):
 *  every per-need gate — the turn gate in chat-handler, a job spawn, a
 *  notes import — refuses with this exact shape. HTTP callers get 503 +
 *  this JSON; in-band consumers (the job record's error field) carry the
 *  human `error` line. `missing` names the slot TIER(S) the refused
 *  action needs and found unset. */
export const MODELS_NOT_CONFIGURED_CODE = "models_not_configured" as const;
export interface ModelsNotConfigured {
	/** Human-readable — safe to render as-is. */
	error: string;
	/** The machine discriminator the client switches on. */
	code: typeof MODELS_NOT_CONFIGURED_CODE;
	/** Which slot tiers the refused action needs ("strong" | "cheap" | "vision"). */
	missing: ModelSlotName[];
}
export function modelsNotConfigured(missing: ModelSlotName[]): ModelsNotConfigured {
	return {
		error: "No model configured — set up your models first",
		code: MODELS_NOT_CONFIGURED_CODE,
		missing,
	};
}

/** The refusal error text (BYOK, 2026-09-22): job/turn surfaces compose the
 *  record wording around this prefix; UI consumers detect refused work by
 *  it (info tone, not scary-error) — the envelope's home module owns the
 *  string so the writer and the matcher can never drift. */
export function isModelsRefusal(error: string | undefined): boolean {
	return !!error && error.startsWith(modelsNotConfigured([]).error);
}
/** The typed throw for in-process seams (extraction pipeline): callers
 *  catch it to skip honestly (trigger) or surface the 503 envelope
 *  (routes) instead of logging a failure. */
export class ModelsNotConfiguredError extends Error {
	readonly envelope: ModelsNotConfigured;
	constructor(missing: ModelSlotName[]) {
		super(modelsNotConfigured(missing).error);
		this.name = "ModelsNotConfiguredError";
		this.envelope = modelsNotConfigured(missing);
	}
}

/** The key-presence refusal (provider-key interlude, owner, 2026-09-25):
 * a PINNED model is not enough — its provider's key must be present, or
 * the action dies mid-stream masked to a generic error. Same envelope
 * family as modelsNotConfigured: HTTP callers get 503 + this JSON;
 * in-band consumers (the job record's error field) carry the human
 * `error` line. `provider` names whose key is gone; `slots` names the
 * slot tier(s) the refused action resolves to that provider. */
export const PROVIDER_KEY_MISSING_CODE = "provider_key_missing" as const;
export interface ProviderKeyMissing {
	/** Human-readable — safe to render as-is. */
	error: string;
	/** The machine discriminator the client switches on. */
	code: typeof PROVIDER_KEY_MISSING_CODE;
	/** The provider whose key is gone, e.g. "openrouter". */
	provider: string;
	/** Which slot tiers the refused action resolves to that provider. */
	slots: ModelSlotName[];
}
/** The refusal wording's invariant tail — the matcher below keys on it
 * (the label prefix varies by provider). */
const PROVIDER_KEY_MISSING_TAIL = "key is set — add one in Settings → Keys";
export function providerKeyMissing(provider: string, slots: ModelSlotName[]): ProviderKeyMissing {
	const label = AUTH_PROVIDER_KEYS.find((p) => p.id === provider)?.label ?? provider;
	return {
		error: `No ${label} ${PROVIDER_KEY_MISSING_TAIL}`,
		code: PROVIDER_KEY_MISSING_CODE,
		provider,
		slots,
	};
}
/** The refusal error text (same discipline as isModelsRefusal): UI
 * consumers detect key-refused work by the wording (info tone, not
 * scary-error) — the envelope's home module owns the string so the
 * writer and the matcher can never drift. */
export function isProviderKeyRefusal(error: string | undefined): boolean {
	return !!error && error.endsWith(PROVIDER_KEY_MISSING_TAIL);
}
/** The typed throw for in-process seams (extraction pipeline) — the
 * ProviderKeyMissing sibling of ModelsNotConfiguredError: callers catch
 * it to skip honestly (trigger) or surface the 503 envelope (routes). */
export class ProviderKeyMissingError extends Error {
	readonly envelope: ProviderKeyMissing;
	constructor(provider: string, slots: ModelSlotName[]) {
		const envelope = providerKeyMissing(provider, slots);
		super(envelope.error);
		this.name = "ProviderKeyMissingError";
		this.envelope = envelope;
	}
}

/** A provider answered the call with a rejected credential (revoked or wrong
 *  key). Unlike a missing key this is only learned from the provider's reply,
 *  so the run that met it stops at once instead of retrying every piece. */
export class ProviderKeyRejectedError extends Error {
	readonly provider: string;
	constructor(provider: string, options?: ErrorOptions) {
		const label = AUTH_PROVIDER_KEYS.find((p) => p.id === provider)?.label ?? provider;
		super(`The ${label} API key was rejected. Update it in Settings → Providers.`, options);
		this.name = "ProviderKeyRejectedError";
		this.provider = provider;
	}
	/** The same sentence for a failed extraction run, where re-running is the next step. */
	forExtraction(): string {
		return `${this.message.slice(0, -1)}, then re-extract.`;
	}
}
/** True for a provider error text that means the key itself was refused:
 *  401, or 403 with an authentication or permission error. */
export function isKeyRejectionMessage(message: string): boolean {
	const text = message.trimStart();
	if (text.startsWith("401")) return true;
	if (text.startsWith("403") && (text.includes("permission_error") || text.includes("authentication_error"))) return true;
	return (
		text.includes("authentication_error") ||
		text.includes("invalid x-api-key") ||
		text.includes("invalid_api_key") ||
		text.includes("Incorrect API key")
	);
}
/** The key rejection behind an error: the error itself or its `cause`. */
export function keyRejectionOf(err: unknown): ProviderKeyRejectedError | undefined {
	if (err instanceof ProviderKeyRejectedError) return err;
	if (err instanceof Error && err.cause instanceof ProviderKeyRejectedError) return err.cause;
	return undefined;
}

/** The monthly spending cap refusal (multi-user design §10): a restricted
 *  user at or over their cap. HTTP callers get 403 + this JSON; background
 *  work catches the typed error below as a contained failure. Same envelope
 *  family as modelsNotConfigured: the human `error` is the chat's copy. */
export const MONTHLY_CAP_REACHED_CODE = "monthly_cap_reached" as const;
export interface MonthlyCapReached {
	error: string;
	code: typeof MONTHLY_CAP_REACHED_CODE;
	capUsd: number;
	/** The priced spend this month (unpriced calls count 0). */
	spentUsd: number;
}
/** "$5" for whole dollars, else "$2.50". */
function capLabel(usd: number): string {
	return Number.isInteger(usd) ? `$${usd}` : `$${usd.toFixed(2)}`;
}
export function monthlyCapReached(capUsd: number, spentUsd: number): MonthlyCapReached {
	return {
		error: `You've reached this month's spending limit (${capLabel(capUsd)}). Ask your admin to raise it.`,
		code: MONTHLY_CAP_REACHED_CODE,
		capUsd,
		spentUsd,
	};
}
export class MonthlyCapReachedError extends Error {
	readonly envelope: MonthlyCapReached;
	constructor(capUsd: number, spentUsd: number) {
		const envelope = monthlyCapReached(capUsd, spentUsd);
		super(envelope.error);
		this.name = "MonthlyCapReachedError";
		this.envelope = envelope;
	}
}

/** The per-user model refusal (multi-user design §10): the model is outside
 *  the user's allowed set and its tier has no policy slot to substitute.
 *  HTTP callers get 403 + this JSON. `model` is the "provider:id" key. */
export const MODEL_NOT_ALLOWED_CODE = "model_not_allowed" as const;
export interface ModelNotAllowed {
	error: string;
	code: typeof MODEL_NOT_ALLOWED_CODE;
	model: string;
}
export function modelNotAllowed(model: string): ModelNotAllowed {
	return { error: "That model isn't available for your account.", code: MODEL_NOT_ALLOWED_CODE, model };
}
export class ModelNotAllowedError extends Error {
	readonly envelope: ModelNotAllowed;
	constructor(model: string) {
		const envelope = modelNotAllowed(model);
		super(envelope.error);
		this.name = "ModelNotAllowedError";
		this.envelope = envelope;
	}
}

/** The policy file is damaged, so enforcement fails closed (deny-all): the
 *  user is refused, with copy that does not blame their own spending. */
export const POLICY_UNAVAILABLE_CODE = "policy_unavailable" as const;
export interface PolicyUnavailable {
	error: string;
	code: typeof POLICY_UNAVAILABLE_CODE;
}
export function policyUnavailable(): PolicyUnavailable {
	return { error: "Your account settings can't be read right now. Ask your admin.", code: POLICY_UNAVAILABLE_CODE };
}
export class PolicyUnavailableError extends Error {
	readonly envelope: PolicyUnavailable;
	constructor() {
		const envelope = policyUnavailable();
		super(envelope.error);
		this.name = "PolicyUnavailableError";
		this.envelope = envelope;
	}
}

/** The copy for a policy refusal's JSON body (as a route answers it), else
 *  null. One home for the wording, so no surface drifts. */
export function policyRefusalCopy(body: unknown): string | null {
	if (!body || typeof body !== "object") return null;
	const b = body as { code?: unknown; capUsd?: unknown; spentUsd?: unknown; model?: unknown };
	if (b.code === MONTHLY_CAP_REACHED_CODE && typeof b.capUsd === "number") {
		return monthlyCapReached(b.capUsd, typeof b.spentUsd === "number" ? b.spentUsd : 0).error;
	}
	if (b.code === POLICY_UNAVAILABLE_CODE) return policyUnavailable().error;
	if (b.code === MODEL_NOT_ALLOWED_CODE) return modelNotAllowed(typeof b.model === "string" ? b.model : "").error;
	return null;
}

/** Any policy refusal: callers that contain refusals treat them alike. */
export function isPolicyRefusal(err: unknown): err is MonthlyCapReachedError | ModelNotAllowedError | PolicyUnavailableError {
	return err instanceof MonthlyCapReachedError || err instanceof ModelNotAllowedError || err instanceof PolicyUnavailableError;
}

/** The policy refusal behind an error (the spending limit, a model outside
 *  the account, an unreadable policy): the error itself or its `cause`. Its
 *  message is the learner-facing copy. */
export function policyRefusalOf(err: unknown): MonthlyCapReachedError | ModelNotAllowedError | PolicyUnavailableError | undefined {
	if (isPolicyRefusal(err)) return err;
	if (err instanceof Error && isPolicyRefusal(err.cause)) return err.cause;
	return undefined;
}

/** One slot's stored state. BYOK (owner, 2026-09-22): the WRITE side
 *  requires model (a level alone can never run — no factory floor); the
 *  sanitizer keeps whatever is on disk, but RESOLUTION treats a slot
 *  without a model as unset (inert level, no phantom default). */
export interface ModelSlot {
	/** The model swap: both coordinates or neither. */
	model?: { provider: string; id: string };
	/** The thinking budget swap. */
	thinkingLevel?: ThinkingLevel;
}

/** The `models` settings section (owner decision 2026-09-20: a dedicated
 *  section — slots are engine-level choices, not one session's). All slots
 *  optional: an absent slot means every role of its tier runs whatever the
 *  deeper tiers of the chain resolve to (per-role override → factory pin). */
export interface ModelsSettings {
	strong?: ModelSlot;
	cheap?: ModelSlot;
	vision?: ModelSlot;
}

/** First-run gate (model-slots wave, owner 2026-09-20): the app refuses
 *  to start chats until the user has actively picked all three slots —
 *  there ARE no defaults for 33 providers; a configured app is one whose
 *  models section carries a model in every slot. Thinking levels stay
 *  optional (absent = the resolved tier's budget). */
export function slotsConfigured(models: ModelsSettings | undefined): boolean {
	return Boolean(models?.strong?.model && models?.cheap?.model && models?.vision?.model);
}

/** Which slot a role draws from (model slots wave, 2026-09-20). Includes the
 *  conversation pair (not BackgroundModelRoles — the slot
 *  tier spans every role; only background roles surface per-role overrides). */
export const ROLE_SLOT: Readonly<Record<ModelRole, ModelSlotName>> = {
	prober: "strong",
	teacher: "strong",
	researcher: "cheap",
	demoBuilder: "cheap",
	extractor: "cheap",
	auditor: "cheap",
	describer: "cheap",
	visualMaker: "vision",
	transcriber: "vision",
};

/** General settings — app-level behavior. Version DISPLAY and plans login
 *  live outside the record (package.json / auth.json) by owner decision. */
export type GeneralSettings = Record<string, never>;

/** The quizzing mechanic: Mixed holds both instruments (quiz + explain,
 *  probe + recall), Multiple choice only the quiz, Free recall only the recall. */
export type QuizMechanic = "mixed" | "choice" | "free";
export const QUIZ_MECHANICS: readonly QuizMechanic[] = ["mixed", "choice", "free"];

/** The per-user dictation preference. Absent language = no `language` param
 *  (Deepgram's default). Not a model: the allowed-models policy ignores it. */
export interface DictationSettings {
	language?: DictationLanguage;
}

/** Agent settings — everything about the non-conversation machinery. */
export interface AgentSettings {
	/** The quizzing mechanic. Absent: legacy `tools.explain` decides
	 *  (true = free, false = choice), else Mixed (see resolveQuizMechanic). */
	quizMechanic?: QuizMechanic;
	/** Interactive question formats by name (absent key = enabled; see enabledFormats). */
	formats?: Record<string, boolean>;
	/** Background-role model/thinking overrides (absent role = config pin). */
	models?: Partial<Record<BackgroundModelRole, RoleModelOverride>>;
	/** Tool toggles keyed by tool id (absent key = enabled). User-level
	 *  only — no per-chat override (owner decision 2026-09-19). */
	tools?: Record<string, boolean>;
	/** Search-engine preference (search wave, 2026-09-20). OPTIONAL by
	 *  owner decision: setting a key auto-activates its engine — the user
	 *  never chooses an engine to make search work. An explicit choice only
	 *  pins the preference (e.g. when BOTH keys are present); the chosen
	 *  engine must still have its key, else search is honestly unavailable.
	 *  Absent + no key = unavailable (no silent fallback, no default). */
	search?: { engine?: SearchEngineId };
	/** Prober graph tools (wave 7, owner ruling 2026-09-23): read-only
	 *  knowledge-graph views for the prober agent — a session list +
	 *  per-session propositions with understanding levels. Its SUBJECT
	 *  is the graph but its MECHANISM is agent capability (tool
	 *  registration), so it lives here in its OWN subsection, not in the
	 *  tool-toggles map. Absent = enabled (the toggle discipline); the
	 *  effective gate composes graph.enabled AND this switch. */
	graphTools?: { enabled?: boolean };
	/** Document tools (PR I): search_documents / read_document / list_documents
	 *  for the prober, teacher and practice agents over the learner's library.
	 *  Absent = enabled (the toggle discipline). */
	documentTools?: { enabled?: boolean };
	/** Per-turn spend ceiling in USD (runaway-turn breaker, owner 2026-10-27).
	 *  Absent or 0 = DEFAULT_TURN_SPEND_CAP_USD; allowed range
	 *  TURN_SPEND_CAP_MIN_USD..TURN_SPEND_CAP_MAX_USD. */
	turnSpendCapUsd?: number;
	/** System-prompt override SWITCHES keyed by segment path (absent key =
	 *  off). Switch-on requires the override file to exist (enforced by the
	 *  route); the switch is explicit so users keep a file on disk but run
	 *  the source default to compare (owner decision 2026-09-19). */
	prompts?: Record<string, boolean>;
}

/** The per-turn spend ceiling's default and bounds (USD). */
export const DEFAULT_TURN_SPEND_CAP_USD = 0.5;
export const TURN_SPEND_CAP_MIN_USD = 0.05;
export const TURN_SPEND_CAP_MAX_USD = 20;

/** Resolve the stored cap: absent, 0 or junk = the default; else clamped. */
export function resolveTurnSpendCap(stored: unknown): number {
	if (typeof stored !== "number" || !Number.isFinite(stored) || stored <= 0) return DEFAULT_TURN_SPEND_CAP_USD;
	return Math.min(TURN_SPEND_CAP_MAX_USD, Math.max(TURN_SPEND_CAP_MIN_USD, stored));
}

/** Markdown-rendering knobs — the bare-bones set (owner decision). */
export interface MdRenderingSettings {
	/** Heading font weight (100–900, default 900). CSS resolves the nearest
	 *  available weight of the chosen font — no font introspection needed. */
	headingWeight?: number;
	// v1's boldColor/italicColor are Default's `bold`/`italic` overrides since v2.
}

/** The collapsible blocks whose starting state Appearance → Start expanded
 *  sets (`expandByDefault` is the factory value) and whose chat shortcut
 *  flips every block of the kind for the page load (upstream 93b00b7d). */
export const DISCLOSURES = {
	userThinking: { expandByDefault: true, action: "toggle-user-thinking", label: "Your thinking" },
	why: { expandByDefault: false, action: "toggle-why", label: "Why explanations" },
	agentThinking: { expandByDefault: false, action: "toggle-agent-thinking", label: "Agent thinking" },
} as const satisfies Record<string, { expandByDefault: boolean; action: KeyAction; label: string }>;

export type DisclosureKind = keyof typeof DISCLOSURES;
export const DISCLOSURE_KINDS = Object.keys(DISCLOSURES) as DisclosureKind[];

/** Appearance settings — theme, colour overrides, type, markdown emphasis. */
export interface AppearanceSettings {
	/** The theme choice (core/themes.ts): "default" (dark), "ivory" (light)
	 *  or "system" (Ivory while the device is light, Default otherwise).
	 *  Absent = "default". Replaces v1's never-enabled `mode` key. */
	theme?: ThemeChoice;
	/** Per-colour overrides, stored per theme id (`default`, `ivory`): each
	 *  preset shows only its own (null/absent = the theme's colour). v1's
	 *  `background` and emphasis inks migrated into `default`. */
	colors?: AppearanceColorOverrides;
	/** The main reading font (everything that is Source Sans 3 today), by
	 *  name — user-chosen from installed fonts. null = Source Sans 3. */
	fontFamily?: string | null;
	/** Reading font size in px (12–24, default 16). Headings render as
	 *  multiples of this, so one knob scales the document coherently. */
	proseFontSize?: number;
	/** Session names in CMU Serif (default true — today's look). */
	sessionNameSerif?: boolean;
	/** One line per session in the sidebar (no meta line), so more sessions
	 *  fit; row hover responds without a fade. Absent = false (today's
	 *  two-line rows). */
	compactSessionList?: boolean;
	/** The session transcript's maximum width in rem (TRANSCRIPT_WIDTH_MIN_REM
	 *  to TRANSCRIPT_WIDTH_MAX_REM, even steps), centred. Absent = Full (no
	 *  cap, today's full-width column) — never 0. The floor is the question
	 *  dock's own width, so the dock always fits inside the cap. */
	transcriptMaxWidth?: number;
	mdRendering?: MdRenderingSettings;
	/** Which DISCLOSURES kinds start expanded; an absent kind takes its
	 *  factory value (your thinking open, Why and agent thinking closed). */
	expandByDefault?: Partial<Record<DisclosureKind, boolean>>;
}

/** Transcript width bounds (rem). The minimum is the question dock's width
 *  (46rem, components/chat.tsx DOCK); the maximum is the slider's last step
 *  before Full. */
export const TRANSCRIPT_WIDTH_MIN_REM = 46;
export const TRANSCRIPT_WIDTH_MAX_REM = 120;
export const TRANSCRIPT_WIDTH_STEP_REM = 2;

/** The nearest valid transcript width for a finite number: rounded to a
 *  step and clamped into the bounds. */
export function clampTranscriptWidth(rem: number): number {
	const stepped = TRANSCRIPT_WIDTH_MIN_REM + Math.round((rem - TRANSCRIPT_WIDTH_MIN_REM) / TRANSCRIPT_WIDTH_STEP_REM) * TRANSCRIPT_WIDTH_STEP_REM;
	return Math.min(Math.max(stepped, TRANSCRIPT_WIDTH_MIN_REM), TRANSCRIPT_WIDTH_MAX_REM);
}

/** A valid stored transcript width: an even-step integer rem inside the bounds. */
export function isTranscriptMaxWidth(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && clampTranscriptWidth(value) === value;
}

/** Knowledge-graph settings — a strict dependency ladder (owner decision
 *  2026-09-19): graph → embedding → clustering → labeling, each rung only
 *  meaningful when its parent is on (the UI grays dependents out; stored
 *  values persist but resolve inert). All default true. */
export interface GraphSettings {
	/** MASTER (and, since wave 7, ONLY): off = no extraction, no auditor.
	 *  The wave-7 collapse (owner ruling 2026-09-23) deleted the three
	 *  subordinate rungs — embedding/clustering/labeling — and the BYOK
	 *  embeddingModel: clustering is the free birth-session partition
	 *  derived on read (core/session-clusters.ts), labels ARE session
	 *  names, and the prober graph tools read the ledgers directly — there
	 *  is nothing left to configure. Data stays stored either way. */
	enabled?: boolean;
	/** GRAPH RENDERING (owner, 2026-10-06 — the release graph-controls
	 *  round): gates ONLY the home's main view. Off = the home shows the
	 *  chains view instead of the canvas; the ledgers, the extraction
	 *  pipeline, and every write path are untouched — this is a display
	 *  switch, not a data switch (the extraction master above is the
	 *  data switch). Default on. */
	rendering?: boolean;
	/** The chunk budget (extraction-UX redesign, owner 2026-09-24): the
	 *  transcript-token share of the extractor's context — a run fires
	 *  when a chat's UNCOVERED tokens reach it, and the run batches the
	 *  oldest uncovered messages into runs of ≤ this many tokens. It
	 *  bounds both cost and chunk size (the extractor prompt also
	 *  carries the whole graph + instructions, so a smaller budget means
	 *  more, smaller runs — each paying that fixed overhead).
	 *
	 *  FACTORY DEFAULT 4096 (owner, 2026-10-13: halved back from the
	 *  digest-era 8192 — the labeled passages + message anchors made
	 *  smaller batches worth their overhead again; the pre-setting
	 *  constant was 4096, vision-extraction-coverage.md, 2026-09-15).
	 *  Only the FACTORY moves: an explicit user value always wins.
	 *
	 *  FLOOR 500 (EXTRACTION_CHUNK_TOKENS_FLOOR, the implementer's call
	 *  per the owner's dispatch): every run pays the graph-carrying
	 *  prompt overhead out of the write channel's money — a budget below
	 *  ~500 tokens would fire penny-batches that cost more per extracted
	 *  token than the content is worth, so the sanitizer clamps and the
	 *  PUT rejects below it. NO CEILING on purpose: a large budget just
	 *  delays extraction — the user's stated cost/thoroughness tradeoff,
	 *  not a misconfiguration to police. */
	extractionChunkTokens?: number;
	/** The digest budget (audit B4, owner ruling 2026-11-12): the token
	 *  ceiling of THE GRAPH SO FAR — the earlier ideas of the same source
	 *  that every extraction chunk's prompt carries. A digest within it rides
	 *  whole, exactly as before; a larger one compacts (the nearest ideas in
	 *  full, every other one by id and name, and for the largest sources a
	 *  per-topic count plus a search tool), so a long document's late chunks
	 *  stop paying for the whole book again.
	 *
	 *  FACTORY DEFAULT 8000 (owner ruling, 2026-11-12 review: first "about
	 *  4,000", raised so typical chats and documents keep today's exact
	 *  prompt and only long sources compact). FLOOR 500
	 *  (EXTRACTION_DIGEST_TOKENS_FLOOR, the chunk budget's discipline): the
	 *  compact digest's fixed part — its header and the topic counts — needs
	 *  room before any idea gets its full statement. NO CEILING: a large
	 *  budget only keeps more statements in full. */
	extractionDigestTokens?: number;
}

/**
 * COMPACTION (owner round 14, 2026-10-05): the context-fitting mechanic's
 * user-facing knob. One number — the trigger threshold in context tokens.
 * The effective trigger is min(this, model contextWindow − 16k reserve)
 * (owner ruling: on big models the setting rules; on small ones the
 * window rules before the provider overflows).
 *
 * FACTORY DEFAULT 150_000 (owner ruling).
 *
 * FLOOR 32_000 (implementer's call, the chunk-budget discipline): below
 * the kept tail (20k) + a summary the chat would re-compact every turn —
 * a burn, not a preference. NO CEILING: a huge threshold just means "fit
 * everything" until the window rule binds.
 */
export interface CompactionSettings {
	thresholdTokens?: number;
}

/** Document library settings (PR I). */
export interface DocumentsSettings {
	/** The OpenRouter embedding model behind hybrid document search. Absent =
	 *  DEFAULT_EMBEDDING_MODEL. Changing it re-embeds the library in the
	 *  background (search stays keyword-only for a document until then). */
	embeddingModel?: string;
	/** Index through the OpenRouter Batch API (about half the sync price;
	 *  results usually within minutes, at most a day). Absent = true. Queries
	 *  always use the sync endpoint. */
	embeddingBatch?: boolean;
}

/** gemini-embedding-2: multilingual, 3072 dims, and available through the
 *  Batch API (the `:batch` variant, used for indexing; queries use this
 *  sync id, the same vector space). Free embedding models exist but may
 *  retain and train on the learner's documents, so they are not the default. */
export const DEFAULT_EMBEDDING_MODEL = "google/gemini-embedding-2";

/** A module the learner studies: its documents define what gets practised. */
export interface LearningModule {
	id: string;
	name: string;
	/** Library document ids, in study order (the id survives a Replace). */
	documents: string[];
	/** Paused modules never supply a unit. */
	active: boolean;
	/** The exam's day, "YYYY-MM-DD". Nearer exams get more units; after that day the module supplies none. */
	examDate?: string;
}

/** "YYYY-MM-DD", and a day that exists. */
export function isCalendarDay(v: unknown): v is string {
	if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
	const at = Date.parse(v);
	return !Number.isNaN(at) && new Date(at).toISOString().startsWith(v);
}

/** What the home page's Continue button picks its units from (core/units.ts). */
export interface LearningSettings {
	modules?: LearningModule[];
}

/** THE record. Every section optional (delta); unknown top-level keys are
 *  preserved verbatim by the sanitizer (forward-compat with newer records). */
export interface UserSettings {
	version: number;
	general?: GeneralSettings;
	dictation?: DictationSettings;
	agent?: AgentSettings;
	/** The strong/cheap/vision model slots (model slots wave, 2026-09-20). */
	models?: ModelsSettings;
	appearance?: AppearanceSettings;
	graph?: GraphSettings;
	compaction?: CompactionSettings;
	documents?: DocumentsSettings;
	learning?: LearningSettings;
	[key: string]: unknown;
}

/** Factory defaults for everything core can pin (owner decisions
 *  2026-09-19). NO factory models exist anywhere (owner, 2026-09-22 — BYOK
 *  all the way down): the chat section and every slot stay empty until the
 *  user picks, and the per-need gates refuse honestly; tools default on;
 *  prompts default off — hence their absence here. */
export interface FactorySettings {
	version: number;
	general: Required<GeneralSettings>;
	dictation: DictationSettings;
	appearance: {
		theme: ThemeChoice;
		colors: AppearanceColorOverrides;
		fontFamily: string | null;
		proseFontSize: number;
		sessionNameSerif: boolean;
		compactSessionList: boolean;
		/** null = Full (no transcript cap). */
		transcriptMaxWidth: number | null;
		mdRendering: {
			headingWeight: number;
		};
		expandByDefault: Record<DisclosureKind, boolean>;
	};
	graph: Required<GraphSettings>;
	compaction: Required<CompactionSettings>;
	documents: Required<DocumentsSettings>;
}

export const FACTORY_SETTINGS: FactorySettings = {
	version: CURRENT_SETTINGS_VERSION,
	general: {},
	dictation: {},
	appearance: {
		theme: "default",
		colors: {}, // no overrides: every colour is each theme's own
		fontFamily: null, // Source Sans 3
		proseFontSize: 16,
		sessionNameSerif: true,
		compactSessionList: false,
		transcriptMaxWidth: null, // Full
		mdRendering: { headingWeight: 900 },
		expandByDefault: Object.fromEntries(
			DISCLOSURE_KINDS.map((kind) => [kind, DISCLOSURES[kind].expandByDefault]),
		) as Record<DisclosureKind, boolean>,
	},
	graph: { enabled: true, rendering: true, extractionChunkTokens: 4096, extractionDigestTokens: 8000 },
	compaction: { thresholdTokens: 150_000 },
	documents: { embeddingModel: DEFAULT_EMBEDDING_MODEL, embeddingBatch: true },
};

/** The chunk budget's validated floor (GraphSettings.extractionChunkTokens
 *  — see its doc for the penny-batch rationale; the settings PUT names this
 *  in its rejection, the sanitizer clamps to it). */
export const EXTRACTION_CHUNK_TOKENS_FLOOR = 500;

/** The digest budget's validated floor (GraphSettings.extractionDigestTokens
 *  — the sanitizer clamps to it, the settings PUT names it in its rejection). */
export const EXTRACTION_DIGEST_TOKENS_FLOOR = 500;

// ─── Sanitizer ─────────────────────────────────────────────────────────────

const PROSE_FONT_MIN = 12;
const PROSE_FONT_MAX = 24;

const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), max);

/** #rgb / #rrggbb (case-insensitive) — the only color format we accept. */
export function isHexColor(value: string): boolean {
	return /^#[0-9a-fA-F]{3}$/.test(value) || /^#[0-9a-fA-F]{6}$/.test(value);
}

/** Coerce an arbitrary hex-or-null field: null and valid hex pass through,
 *  anything else becomes null (the factory/per-mode default). */
function sanitizeHexOrNull(value: unknown): string | null {
	if (value === null) return null;
	if (typeof value === "string" && isHexColor(value)) return value;
	return null;
}

const boolOrDrop = (value: unknown): boolean | undefined =>
	typeof value === "boolean" ? value : undefined;

/** No general fields remain; a stored `autoUpdate` (desktop era) is ignored. */
function sanitizeGeneral(_raw: Record<string, unknown>): GeneralSettings {
	return {};
}

const THINKING_LEVELS: readonly ThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

function sanitizeRoleOverride(raw: unknown): RoleModelOverride | undefined {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const r = raw as Record<string, unknown>;
	const out: RoleModelOverride = {};
	if (
		typeof r.model === "object" &&
		r.model !== null &&
		!Array.isArray(r.model) &&
		typeof (r.model as Record<string, unknown>).provider === "string" &&
		typeof (r.model as Record<string, unknown>).id === "string"
	) {
		out.model = {
			provider: (r.model as { provider: string }).provider,
			id: (r.model as { id: string }).id,
		};
	}
	if (typeof r.thinkingLevel === "string" && THINKING_LEVELS.includes(r.thinkingLevel as ThinkingLevel)) {
		out.thinkingLevel = r.thinkingLevel as ThinkingLevel;
	}
	return Object.keys(out).length ? out : undefined;
}

/** The models section (model slots wave, 2026-09-20): each slot keeps
 *  only well-formed parts — the same shape rules as a role override, so a
 *  stale client can't park junk in a slot. */
function sanitizeModels(raw: Record<string, unknown>): ModelsSettings {
	const out: ModelsSettings = {};
	for (const slot of MODEL_SLOTS) {
		const cleaned = sanitizeRoleOverride(raw[slot]);
		if (cleaned) out[slot] = cleaned;
	}
	return out;
}

function sanitizeBooleanMap(raw: unknown): Record<string, boolean> | undefined {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const out: Record<string, boolean> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (typeof value === "boolean") out[key] = value;
	}
	return Object.keys(out).length ? out : undefined;
}

function sanitizeAgent(raw: Record<string, unknown>): AgentSettings {
	const out: AgentSettings = {};
	if (raw.models !== null && typeof raw.models === "object" && !Array.isArray(raw.models)) {
		const models: Partial<Record<BackgroundModelRole, RoleModelOverride>> = {};
		for (const [role, override] of Object.entries(raw.models as Record<string, unknown>)) {
			if ((BACKGROUND_MODEL_ROLES as readonly string[]).includes(role)) {
				const cleaned = sanitizeRoleOverride(override);
				if (cleaned) models[role as BackgroundModelRole] = cleaned;
			}
		}
		if (Object.keys(models).length) out.models = models;
	}
	const tools = sanitizeBooleanMap(raw.tools);
	if (tools) {
		// "pdf" was a toggleable job tool until the library rooted the file tools;
		// old records may still carry it. Drop it so a settings round trip
		// never trips the write side's key validation.
		delete tools.pdf;
		if (Object.keys(tools).length) out.tools = tools;
	}
	const prompts = sanitizeBooleanMap(raw.prompts);
	if (prompts) out.prompts = prompts;
	const formats = sanitizeBooleanMap(raw.formats);
	if (formats) out.formats = formats;
	if (typeof raw.quizMechanic === "string" && (QUIZ_MECHANICS as readonly string[]).includes(raw.quizMechanic)) {
		out.quizMechanic = raw.quizMechanic as QuizMechanic;
	}
	// Search preference: lenient read side (an unknown engine id drops;
	// the write side's parser is strict — a stale client can't brick the
	// record, it just loses the pin and auto-detection resumes).
	if (raw.search !== null && typeof raw.search === "object" && !Array.isArray(raw.search)) {
		const engine = (raw.search as Record<string, unknown>).engine;
		if (isSearchEngineId(engine)) out.search = { engine };
	}
	// Prober graph tools (wave 7): its own agent-section subsection —
	// lenient read side (a bad shape drops the key and the default ON
	// resumes; the write side's parser is strict).
	if (raw.graphTools !== null && typeof raw.graphTools === "object" && !Array.isArray(raw.graphTools)) {
		const enabled = (raw.graphTools as Record<string, unknown>).enabled;
		if (enabled === undefined) out.graphTools = {};
		else if (typeof enabled === "boolean") out.graphTools = { enabled };
	}
	// Document tools (PR I): same lenient read as graphTools.
	if (raw.documentTools !== null && typeof raw.documentTools === "object" && !Array.isArray(raw.documentTools)) {
		const enabled = (raw.documentTools as Record<string, unknown>).enabled;
		if (enabled === undefined) out.documentTools = {};
		else if (typeof enabled === "boolean") out.documentTools = { enabled };
	}
	// Per-turn spend cap: lenient read (junk or 0 drops to the default).
	if (typeof raw.turnSpendCapUsd === "number" && Number.isFinite(raw.turnSpendCapUsd) && raw.turnSpendCapUsd > 0) {
		out.turnSpendCapUsd = resolveTurnSpendCap(raw.turnSpendCapUsd);
	}
	return out;
}

function sanitizeMdRendering(raw: unknown): MdRenderingSettings {
	const out: MdRenderingSettings = {};
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
	const r = raw as Record<string, unknown>;
	if (typeof r.headingWeight === "number" && Number.isFinite(r.headingWeight)) {
		out.headingWeight = clamp(Math.round(r.headingWeight), 100, 900);
	}
	return out;
}

function sanitizeAppearance(raw: Record<string, unknown>): AppearanceSettings {
	const out: AppearanceSettings = {};
	// v1's `mode` (never enabled in the UI) is not read: the theme decides
	// the mode. Dropped here like the graph's dead rungs.
	if (isThemeChoice(raw.theme)) out.theme = raw.theme;
	// Per-theme overrides: a known theme's set keeps its known colour keys,
	// hex or null; an unknown theme id's set rides along verbatim.
	if (raw.colors !== null && typeof raw.colors === "object" && !Array.isArray(raw.colors)) {
		const colors: AppearanceColorOverrides = {};
		const byTheme = raw.colors as Record<string, unknown>;
		for (const [id, c] of Object.entries(byTheme)) {
			if (!(THEME_IDS as readonly string[]).includes(id)) {
				// A theme this build does not know (a newer build's): preserved
				// verbatim, like every unknown key, never shown.
				(colors as Record<string, unknown>)[id] = c;
				continue;
			}
			if (c === null || typeof c !== "object" || Array.isArray(c)) continue;
			const own: ThemeColorOverrides = {};
			for (const key of THEME_COLOR_KEYS) {
				const v = (c as Record<string, unknown>)[key];
				if (v !== undefined) own[key] = sanitizeHexOrNull(v);
			}
			colors[id as (typeof THEME_IDS)[number]] = own;
		}
		out.colors = colors;
	}
	if (raw.fontFamily !== undefined) {
		out.fontFamily = typeof raw.fontFamily === "string" && raw.fontFamily.trim() ? raw.fontFamily : null;
	}
	if (typeof raw.proseFontSize === "number" && Number.isFinite(raw.proseFontSize)) {
		out.proseFontSize = clamp(Math.round(raw.proseFontSize), PROSE_FONT_MIN, PROSE_FONT_MAX);
	}
	const sessionNameSerif = boolOrDrop(raw.sessionNameSerif);
	if (sessionNameSerif !== undefined) out.sessionNameSerif = sessionNameSerif;
	const compactSessionList = boolOrDrop(raw.compactSessionList);
	if (compactSessionList !== undefined) out.compactSessionList = compactSessionList;
	// Out-of-range or off-step widths clamp to the nearest step (like the
	// font size); a wrong type drops (= Full). The PUT parser rejects both.
	if (typeof raw.transcriptMaxWidth === "number" && Number.isFinite(raw.transcriptMaxWidth)) {
		out.transcriptMaxWidth = clampTranscriptWidth(raw.transcriptMaxWidth);
	}
	if (raw.mdRendering !== undefined) out.mdRendering = sanitizeMdRendering(raw.mdRendering);
	// Known kinds with boolean values only; anything else drops (= factory).
	if (raw.expandByDefault !== null && typeof raw.expandByDefault === "object" && !Array.isArray(raw.expandByDefault)) {
		const stored = raw.expandByDefault as Record<string, unknown>;
		const expandByDefault: NonNullable<AppearanceSettings["expandByDefault"]> = {};
		for (const kind of DISCLOSURE_KINDS) {
			const open = boolOrDrop(stored[kind]);
			if (open !== undefined) expandByDefault[kind] = open;
		}
		out.expandByDefault = expandByDefault;
	}
	return out;
}

function sanitizeGraph(raw: Record<string, unknown>): GraphSettings {
	// Wave 7 collapse (owner ruling 2026-09-23): the section is the master
	// switch ONLY. The dead rungs' keys (embedding/clustering/labeling/
	// embeddingModel) in existing records are simply UNREAD and DROPPED by
	// this reconstruction — the migration story: the next graph-section
	// write (PUT is replace-whole) persists the collapsed shape, and no
	// active code ever looks at the stale fields.
	//
	// extractionChunkTokens (extraction-UX redesign, 2026-09-24): the chunk
	// budget — clamp-never-reject (the bd68486 discipline): a finite
	// positive number floors to EXTRACTION_CHUNK_TOKENS_FLOOR (fractions
	// floor to integers), anything else drops to the factory default at
	// resolution. A disk record below the floor (older app, hand edit)
	// clamps UP — the floor is a cost protection, not data to honor.
	const out: GraphSettings = {};
	const enabled = boolOrDrop(raw.enabled);
	if (enabled !== undefined) out.enabled = enabled;
	const rendering = boolOrDrop(raw.rendering);
	if (rendering !== undefined) out.rendering = rendering;
	const rawTokens = raw.extractionChunkTokens;
	if (typeof rawTokens === "number" && Number.isFinite(rawTokens) && rawTokens > 0) {
		out.extractionChunkTokens = Math.max(EXTRACTION_CHUNK_TOKENS_FLOOR, Math.floor(rawTokens));
	}
	// extractionDigestTokens (audit B4, 2026-11-12): the same clamp-never-
	// reject discipline as the chunk budget.
	const rawDigest = raw.extractionDigestTokens;
	if (typeof rawDigest === "number" && Number.isFinite(rawDigest) && rawDigest > 0) {
		out.extractionDigestTokens = Math.max(EXTRACTION_DIGEST_TOKENS_FLOOR, Math.floor(rawDigest));
	}
	return out;
}

/** clamp-never-reject (the sanitizer's discipline): a finite positive
 *  number floors to COMPACTION_THRESHOLD_FLOOR, anything else drops (the
 *  factory default resolves at read time). Exported for the PUT parser's
 *  reject-with-rationale (the graph chunk-budget precedent). */
export const COMPACTION_THRESHOLD_FLOOR = 32_000;

function sanitizeCompaction(raw: Record<string, unknown>): CompactionSettings {
	const out: CompactionSettings = {};
	const rawTokens = raw.thresholdTokens;
	if (typeof rawTokens === "number" && Number.isFinite(rawTokens) && rawTokens > 0) {
		out.thresholdTokens = Math.max(COMPACTION_THRESHOLD_FLOOR, Math.floor(rawTokens));
	}
	return out;
}

/** A model id as OpenRouter spells it ("vendor/name[:variant]"): trimmed, no
 *  whitespace; anything else drops (the default resolves at read time). */
export const EMBEDDING_MODEL_PATTERN = /^[A-Za-z0-9][\w.-]*\/[\w.:-]+$/;

function sanitizeDocuments(raw: Record<string, unknown>): DocumentsSettings {
	const out: DocumentsSettings = {};
	if (typeof raw.embeddingModel === "string" && EMBEDDING_MODEL_PATTERN.test(raw.embeddingModel.trim())) {
		out.embeddingModel = raw.embeddingModel.trim();
	}
	if (typeof raw.embeddingBatch === "boolean") out.embeddingBatch = raw.embeddingBatch;
	return out;
}

function sanitizeLearning(raw: Record<string, unknown>): LearningSettings {
	if (!Array.isArray(raw.modules)) return {};
	const seen = new Set<string>();
	const modules = raw.modules.flatMap((m: unknown): LearningModule[] => {
		const { id, name, documents, active, examDate } = (m ?? {}) as Record<string, unknown>;
		if (typeof id !== "string" || id === "" || seen.has(id)) return [];
		if (typeof name !== "string" || name.trim() === "" || !Array.isArray(documents)) return [];
		seen.add(id);
		const ids = documents.filter((d): d is string => typeof d === "string" && d !== "");
		return [{ id, name: name.trim(), documents: [...new Set(ids)], active: active === true, ...(isCalendarDay(examDate) && { examDate }) }];
	});
	return { modules };
}

/**
 * Coerce arbitrary JSON (disk file, network body) into a valid delta record:
 * known fields validated strictly (invalid ones drop/clamp per module doc),
 * UNKNOWN KEYS PRESERVED VERBATIM (a newer record must survive an older
 * app). Never throws. Non-objects → null.
 */
export function sanitizeUserSettings(raw: unknown): UserSettings | null {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
	const r = raw as Record<string, unknown>;
	const out: UserSettings = {
		version: typeof r.version === "number" && Number.isInteger(r.version) && r.version >= 1 ? r.version : CURRENT_SETTINGS_VERSION,
	};
	if (r.general !== null && typeof r.general === "object" && !Array.isArray(r.general)) {
		out.general = sanitizeGeneral(r.general as Record<string, unknown>);
	}
	if (r.dictation !== undefined) {
		const raw = r.dictation;
		out.dictation = raw !== null && typeof raw === "object" && !Array.isArray(raw) &&
			isDictationLanguage((raw as Record<string, unknown>).language)
			? { language: (raw as DictationSettings).language }
			: {};
	}
	if (r.agent !== null && typeof r.agent === "object" && !Array.isArray(r.agent)) {
		out.agent = sanitizeAgent(r.agent as Record<string, unknown>);
	}
	if (r.appearance !== null && typeof r.appearance === "object" && !Array.isArray(r.appearance)) {
		out.appearance = sanitizeAppearance(r.appearance as Record<string, unknown>);
	}
	if (r.models !== null && typeof r.models === "object" && !Array.isArray(r.models)) {
		const models = sanitizeModels(r.models as Record<string, unknown>);
		if (Object.keys(models).length) out.models = models;
	}
	if (r.graph !== null && typeof r.graph === "object" && !Array.isArray(r.graph)) {
		out.graph = sanitizeGraph(r.graph as Record<string, unknown>);
	}
	if (r.compaction !== undefined && r.compaction !== null && typeof r.compaction === "object") {
		out.compaction = sanitizeCompaction(r.compaction as Record<string, unknown>);
	}
	if (r.documents !== null && typeof r.documents === "object" && !Array.isArray(r.documents)) {
		out.documents = sanitizeDocuments(r.documents as Record<string, unknown>);
	}
	if (r.learning !== null && typeof r.learning === "object" && !Array.isArray(r.learning)) {
		out.learning = sanitizeLearning(r.learning as Record<string, unknown>);
	}
	// Unknown top-level keys ride along untouched (forward-compat). One
	// known-DEAD key is stripped instead of riding: `chat` (the old
	// default-settings section) died with per-session models (owner,
	// 2026-09-28) — a fossil copy on disk must never resurrect through
	// reads (and any later write flushes it from the file for good).
	for (const [key, value] of Object.entries(r)) {
		if (key === "chat") continue;
		if (!(key in out)) out[key] = value;
	}
	return out;
}

/** A failed POST /api/chats as the line to show the learner: the policy
 *  refusal's own copy, else a generic one. */
export async function chatCreateFailure(res: Response): Promise<string> {
	const body: unknown = await res.json().catch(() => null);
	return policyRefusalCopy(body) ?? "Couldn't start the session. Try again.";
}
