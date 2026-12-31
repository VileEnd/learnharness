/**
 * Claude Code as an admin-only provider (experiment): the gate rule, the
 * runner status and the admin toggle's route logic. The provider source the
 * composition root installs is in claude-code-engine.ts. The engine itself lives in
 * src/agent/claude-code/ and reaches the CLI only through the runner in the
 * `claude` container (CLAUDE_RUNNER_ADDR / CLAUDE_RUNNER_TOKEN).
 *
 * The gate admits a claude-code spec only for the admin's own chat turns and,
 * when they chose so, their own concept building, and only while the admin
 * toggle is on (off by default, read fresh per call).
 */

import type { EngineOptions, ResolvedModelSpec } from "../agent/models.ts";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { CLAUDE_CODE_MODELS } from "../agent/claude-code/provider.ts";
import { runnerStatus, type RunnerAddress } from "../agent/claude-code/runner-client.ts";
import { AdminPolicyCorrupt, modelKey, type ClaudeCodeNewChats } from "../core/contracts/admin.ts";
import type { CatalogDefaults } from "../core/contracts/models.ts";
import { CLAUDE_CODE_MINIMUM_VERSION, CLAUDE_CODE_PROVIDER, type ClaudeCodeStatus } from "../core/contracts/claude-code.ts";
import { ModelNotAllowedError } from "../core/settings.ts";
import { multiUser, requireTenant } from "../core/tenant-context.ts";
import { claudeCodeConcepts, claudeCodeEnabled, claudeCodeNewChats, setClaudeCodeConcepts, setClaudeCodeEnabled, setClaudeCodeNewChats } from "./policy.ts";

/** The turn engine's purposes (src/server/chat-handler.ts): the only engines
 *  a claude-code spec may build. */
const TURN_PURPOSES: ReadonlySet<string> = new Set(["teacher", "prober", "practice", "notes"]);

/** The concept-building purposes: finding, checking, sorting and describing
 *  what a document or a session adds to the graph. */
const CONCEPT_PURPOSES: ReadonlySet<string> = new Set(["extractor", "auditor", "topicist", "describer"]);

/** The refusal for a claude-code spec, else null (any other provider, or an
 *  admitted engine). Refused unless the toggle is on, the caller is an admin
 *  (single-user mode counts as admin), and the engine is a chat turn (a chat
 *  id, no role, a turn purpose) or a concept-building stage the admin put on
 *  Claude Code. Compaction, jobs and every other background engine are
 *  refused. A refusal, never a substitute: a pinned chat must not run silently
 *  on another model. */
export function claudeCodeRefusal(spec: ResolvedModelSpec, opts: EngineOptions): Error | null {
	if (spec.provider !== CLAUDE_CODE_PROVIDER) return null;
	const admin = !multiUser() || requireTenant().isAdmin;
	const turn = opts.chatId !== undefined && opts.chatId !== "" && opts.role === undefined && opts.purpose !== undefined && TURN_PURPOSES.has(opts.purpose);
	const concepts = opts.role !== undefined && CONCEPT_PURPOSES.has(opts.purpose ?? opts.role) && claudeCodeConcepts();
	if (admin && (turn || concepts) && claudeCodeEnabled()) return null;
	return new ModelNotAllowedError(modelKey(spec));
}

/** The spec a concept-building stage runs on instead of `slot`, else null: the
 *  admin's choice, this stage, and a runner to reach. The slot's thinking
 *  level carries over. */
export function claudeCodeConceptSpec(slot: ResolvedModelSpec, opts: EngineOptions): ResolvedModelSpec | null {
	if (!claudeCodeConcepts() || !runnerAddress()) return null;
	const spec = { ...slot, provider: CLAUDE_CODE_PROVIDER, id: "sonnet" };
	return claudeCodeRefusal(spec, opts) ? null : spec;
}

/** The runner's address and token from the environment, or null when either is unset. */
export function runnerAddress(): RunnerAddress | null {
	const addr = process.env.CLAUDE_RUNNER_ADDR;
	const token = process.env.CLAUDE_RUNNER_TOKEN;
	return addr && token ? { addr, token } : null;
}

/** The CLI's install state as the runner reports it; not-configured without a runner address and token. */
export function claudeCodeStatus(): Promise<ClaudeCodeStatus> {
	const runner = runnerAddress();
	if (!runner) return Promise.resolve({ state: "not-configured", version: null, minimumVersion: CLAUDE_CODE_MINIMUM_VERSION });
	return runnerStatus(runner);
}

const corrupt = () => Response.json({ error: "admin_policy_corrupt" }, { status: 500 });

/** What the caller's new chats start on when that is Claude Code, else null
 *  (the strong slot): the admin chose it, and it could run right now. */
export function claudeCodeNewChatDefault(): CatalogDefaults | null {
	if (multiUser() && !requireTenant().isAdmin) return null;
	const chosen = claudeCodeEnabled() && runnerAddress() ? claudeCodeNewChats() : undefined;
	if (!chosen || !CLAUDE_CODE_MODELS.some((m) => m.id === chosen.id)) return null;
	return { model: { provider: CLAUDE_CODE_PROVIDER, id: chosen.id }, ...(chosen.thinkingLevel && { thinkingLevel: chosen.thinkingLevel }) };
}

/** `newChats` from a PUT body: null clears it; undefined = malformed. */
function parseNewChats(raw: unknown): ClaudeCodeNewChats | null | undefined {
	if (raw === null) return null;
	const { id, thinkingLevel } = (typeof raw === "object" ? raw : {}) as { id?: unknown; thinkingLevel?: unknown };
	const model = CLAUDE_CODE_MODELS.find((m) => m.id === id);
	if (!model) return undefined;
	if (thinkingLevel === undefined) return { id: model.id };
	const level = getSupportedThinkingLevels(model).find((l) => l === thinkingLevel);
	return level && { id: model.id, thinkingLevel: level };
}

/** GET /api/admin/claude-code → {enabled, concepts, status}. The caller checks requireAdmin(). */
export async function claudeCodeAdminView(): Promise<Response> {
	return Response.json({ enabled: claudeCodeEnabled(), concepts: claudeCodeConcepts(), status: await claudeCodeStatus() });
}

/** PUT /api/admin/claude-code {enabled: boolean}, {concepts: boolean} or
 *  {newChats: {id, thinkingLevel?} | null} → {enabled, concepts}. 400 on any
 *  other body; 500 admin_policy_corrupt on a corrupt admin.json (never overwritten). The
 *  caller checks requireAdmin(). */
export function claudeCodeAdminPut(raw: unknown): Response {
	const body = (raw && typeof raw === "object" ? raw : {}) as { enabled?: unknown; concepts?: unknown; newChats?: unknown };
	const newChats = body.newChats === undefined ? undefined : parseNewChats(body.newChats);
	if (body.newChats !== undefined && newChats === undefined) return Response.json({ error: "newChats must name a Claude Code model, or be null" }, { status: 400 });
	const toggles = (["enabled", "concepts"] as const).filter((key) => body[key] !== undefined);
	const bad = toggles.find((key) => typeof body[key] !== "boolean") ?? (toggles.length === 0 && newChats === undefined ? "enabled" : undefined);
	if (bad) return Response.json({ error: `${bad} must be a boolean` }, { status: 400 });
	try {
		if (typeof body.enabled === "boolean") setClaudeCodeEnabled(body.enabled);
		if (typeof body.concepts === "boolean") setClaudeCodeConcepts(body.concepts);
		if (newChats !== undefined) setClaudeCodeNewChats(newChats);
	} catch (e) {
		if (e instanceof AdminPolicyCorrupt) return corrupt();
		throw e;
	}
	return Response.json({ enabled: claudeCodeEnabled(), concepts: claudeCodeConcepts() });
}
