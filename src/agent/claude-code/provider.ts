import { createProvider, type Api, type Model, type Provider, type SimpleStreamOptions, type StreamFunction } from "@earendil-works/pi-ai";

import { CLAUDE_CODE_API, CLAUDE_CODE_PROVIDER } from "./constants.ts";

const SHARED_MODEL_FIELDS = {
	api: CLAUDE_CODE_API,
	provider: CLAUDE_CODE_PROVIDER,
	baseUrl: "",
	input: ["text", "image"],
	// Pi-required placeholders, not prices: the CLI's own auth/routing
	// determines charges. Server pricing and the client catalog report unpriced.
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	reasoning: true,
	// The CLI has no thinking-off switch; effort low is the floor.
	thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
} satisfies Omit<Model<Api>, "id" | "name">;

/** The ids are CLI aliases: each runs the newest model of its family that the
 *  pinned CLI knows. The names say which one that is, so they change together
 *  with the version in deploy/claude/Dockerfile (checked on 2.1.358). */
export const CLAUDE_CODE_MODELS: readonly Model<Api>[] = [
	{ ...SHARED_MODEL_FIELDS, id: "opus", name: "Opus 5.6 · Claude Code" },
	{ ...SHARED_MODEL_FIELDS, id: "sonnet", name: "Sonnet 5.6 · Claude Code" },
	{ ...SHARED_MODEL_FIELDS, id: "haiku", name: "Haiku 5.5 · Claude Code" },
	{ ...SHARED_MODEL_FIELDS, id: "fable", name: "Fable 5.2 · Claude Code" },
];

export function createClaudeCodeProvider(streamSimple: StreamFunction<Api, SimpleStreamOptions>): Provider {
	return createProvider({
		id: CLAUDE_CODE_PROVIDER,
		name: "Claude Code",
		auth: { apiKey: { name: "Claude Code CLI", resolve: async () => ({ auth: {}, source: "claude CLI" }) } },
		models: CLAUDE_CODE_MODELS,
		api: { stream: streamSimple, streamSimple },
	});
}
