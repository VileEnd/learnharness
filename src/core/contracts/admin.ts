/**
 * Per-user model and spending-cap policy (multi-user design §10).
 * Browser-safe: types and pure helpers only. Persisted in
 * <globalDataRoot()>/admin.json by the AdminPolicyStore.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

export interface PolicyModel {
	provider: string;
	id: string;
}

export interface UserPolicy {
	slots: { strong?: PolicyModel; cheap?: PolicyModel; vision?: PolicyModel };
	/** "provider:id" keys. */
	allowedModels: string[];
	/** Monthly USD cap; null = uncapped. */
	monthlyCapUsd: number | null;
}

/** Prompt-cache retention for conversation turns: pi-ai's "short" (about 5
 *  minutes, the default) or "long" (1 hour, written at 2x instead of 1.25x). */
export type CacheRetentionPref = "short" | "long";

export function isCacheRetentionPref(v: unknown): v is CacheRetentionPref {
	return v === "short" || v === "long";
}

/** The Claude Code model an admin's new chats start on. Absent = the strong
 *  slot, like everyone's. Kept apart from the slots because every background
 *  job runs on those, and Claude Code serves chat turns only. */
export interface ClaudeCodeNewChats {
	/** A Claude Code alias ("sonnet"). */
	id: string;
	thinkingLevel?: ThinkingLevel;
}

export interface AdminPolicy {
	version: 1;
	/** Persisted only by an explicit setDefaults; absent = built-in live-catalog defaults at read time. */
	newUserDefaults?: UserPolicy;
	users: Record<string, UserPolicy>;
	/** Claude Code as an admin-only provider. Absent (or anything but
	 *  `enabled: true`) = off. Optional, so no version bump: older builds ignore it. */
	claudeCode?: {
		enabled: boolean;
		newChats?: ClaudeCodeNewChats;
		/** The admin's own concept building (imports and what sessions add) runs on Claude Code too. Absent = on the slots. */
		concepts?: boolean;
	};
	/** Admin-global prompt-cache retention, applied to conversation turns only
	 *  (teacher, prober, practice). Absent (or anything unrecognised) = pi-ai's
	 *  default. Optional, so no version bump. */
	cacheRetention?: { conversation?: CacheRetentionPref };
	/** The daily model-catalog refresh from pi.dev. Absent (or anything but
	 *  `autoRefresh: false`) = on. Optional, so no version bump. */
	modelCatalog?: { autoRefresh?: boolean };
}

export const DEFAULT_MONTHLY_CAP_USD = 5;

export function modelKey(m: PolicyModel): string {
	return `${m.provider}:${m.id}`;
}

/** allowedModels ∪ the slot models, as "provider:id" keys. */
export function allowedSet(policy: UserPolicy): Set<string> {
	const out = new Set<string>(policy.allowedModels);
	for (const m of Object.values(policy.slots)) if (m) out.add(modelKey(m));
	return out;
}

/** admin.json exists but is unreadable or malformed. Writers must not overwrite it. */
export class AdminPolicyCorrupt extends Error {
	constructor() {
		super("admin_policy_corrupt");
		this.name = "AdminPolicyCorrupt";
	}
}

/** Deny-all: what enforcement uses when the policy file is corrupt. */
export const DENY_ALL_POLICY: UserPolicy = Object.freeze({ slots: {}, allowedModels: [], monthlyCapUsd: 0 }) as UserPolicy;
