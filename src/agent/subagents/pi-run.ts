import { Agent, type AgentEvent, type AgentMessage, type AgentTool } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, StreamFunction, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { isKeyRejectionMessage, ProviderKeyRejectedError } from "../../core/settings.ts";
import { CLAUDE_CODE_PROVIDER } from "../../core/contracts/claude-code.ts";
import { killLiveSession } from "../claude-code/live-processes.ts";
import { APP_IDENTITY, piEngineFor, type PiEngine } from "../models.ts";
import { providerEventObserver } from "../provider-events.ts";
import type { ModelRole } from "../../../config.ts";
import { withClaudeCodeSlot } from "./bg-llm-semaphore.ts";

/**
 * The shared sub-agent runner (docs/pi-engine-swap.md §6): one helper every
 * background agent (researcher, demo-builder, visual-maker, extractor,
 * auditor) runs on — a stateless pi Agent built per call, driven to
 * completion, with the seams the job runner and the money channel need.
 *
 * Error semantics mirror the old ToolLoopAgent.generate: provider/loop
 * failures THROW (pi encodes them in the stream; this helper surfaces
 * them), and an abort throws an AbortError so every existing
 * `signal.aborted` early-return keeps working unchanged.
 */

export interface SubagentRunOptions {
	/** The role whose engine (model + thinking level) this run uses. */
	role: ModelRole;
	/** Test seam: a scripted engine replaces the role's production one. */
	engine?: PiEngine;
	systemPrompt: string;
	/** Initial transcript (continuation semantics: ends user / toolResult). */
	messages?: AgentMessage[];
	/** Fresh-run prompt text (mutually exclusive with a continuation). */
	prompt?: string;
	/** Max model calls (the old stepCountIs safety net). */
	maxTurns: number;
	/** Abort mid-model-call (the real-kill semantics). */
	abortSignal?: AbortSignal;
	/** Money channel: one call per model request. */
	onUsage?: (usage: Usage) => void;
	/** Drop the message cache breakpoint from the first request (see
	 *  firstRequestWithoutMessageCache): only for runs that normally finish
	 *  in one request. Absent = pi-ai's default caching. */
	uncachedFirstRequest?: boolean;
	/** Activity line per tool execution (job record progress). */
	onToolStart?: (toolName: string, args: unknown) => void;
	/** Per completed assistant message (extraction's step log). */
	onAssistantMessage?: (message: AssistantMessage, step: number) => void;
	/** Extra stop rule (extractor: stop after a clean submit). */
	shouldStop?: (message: AssistantMessage, toolResults: ToolResultMessage[]) => boolean;
	/** Debug: when set AND LH_PROVIDER_EVENTS=1, raw provider stream
	 *  events append to data/debug/provider-events/<chatId>.jsonl (context
	 *  "job:<role>"). Absent or env-off → no observer. */
	chatId?: string;
}

export interface SubagentRunResult {
	/** The messages this run added (assistant + tool results). */
	newMessages: AgentMessage[];
	/** The final assistant text (the deliverable). */
	text: string;
}

/** The first-request cache rule (0.96.1), for runs that opt in with
 *  `uncachedFirstRequest`: the first request (no assistant message yet)
 *  carries no message breakpoint. A run built to finish in one request
 *  (a single submit) never reads its own prompt back, so writing it to the
 *  cache paid 1.25x the input price (2x with 1h retention) for nothing; the
 *  system prompt and tools keep pi-ai's breakpoints, since that prefix
 *  repeats across every run of a role. The trade-off: a run that does take
 *  a second request then writes the prompt at that request instead of
 *  reading it, about 0.9x the prompt more than pi-ai's default. That is why
 *  it is opt-in: runs that loop by design (digest lookups, research, demos)
 *  keep the default. Only the Anthropic Messages wire format is touched
 *  (Anthropic and OpenRouter's anthropic/* models); undefined leaves the
 *  payload as pi-ai built it. */
export function firstRequestWithoutMessageCache(payload: unknown, model: { api?: string }): unknown {
	if (model.api !== "anthropic-messages") return undefined;
	const messages = (payload as { messages?: unknown }).messages;
	if (!Array.isArray(messages) || messages.some((m) => (m as { role?: unknown }).role === "assistant")) return undefined;
	const uncached = (block: unknown): unknown => {
		if (!block || typeof block !== "object" || !("cache_control" in block)) return block;
		const { cache_control: _dropped, ...rest } = block as Record<string, unknown>;
		return rest;
	};
	return {
		...(payload as object),
		messages: messages.map((m) => {
			const content = (m as { content?: unknown }).content;
			return Array.isArray(content) ? { ...(m as object), content: content.map(uncached) } : m;
		}),
	};
}

/** The engine's stream with the first-request cache rule in front of any
 *  payload hook the caller set. */
function withFirstRequestCacheRule(streamFn: StreamFunction): StreamFunction {
	return (model, context, options) =>
		streamFn(model, context, {
			...options,
			onPayload: async (payload, m) => {
				const next = firstRequestWithoutMessageCache(payload, m) ?? payload;
				const theirs = await options?.onPayload?.(next, m);
				return theirs ?? (next === payload ? undefined : next);
			},
		});
}

export function subagentEngine(role: ModelRole, override?: PiEngine): PiEngine {
	// BYOK (owner, 2026-09-22): no factory pins — the override is the only
	// real path (the runner injects settings-resolved engines); a missed
	// injection hits the honest thrower in models.ts instead of a guess.
	return override ?? piEngineFor(role);
}

export async function runSubagent(tools: AgentTool<any, any>[], opts: SubagentRunOptions): Promise<SubagentRunResult> {
	if (opts.abortSignal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
	const engine = subagentEngine(opts.role, opts.engine);
	// One unsaved conversation per invocation, stable through every turn.
	const sessionId = randomUUID();
	const run = () => runWithEngine(tools, opts, engine, sessionId);
	if (engine.model.provider !== CLAUDE_CODE_PROVIDER) return run();
	return withClaudeCodeSlot(opts.abortSignal, () => run().finally(() => killLiveSession(sessionId)));
}

async function runWithEngine(tools: AgentTool<any, any>[], opts: SubagentRunOptions, engine: PiEngine, sessionId: string): Promise<SubagentRunResult> {
	let turns = 0;
	// Debug recorder (owner, 2026-10-04): raw provider events per job run.
	const providerEvents = opts.chatId ? providerEventObserver(opts.chatId, `job:${opts.role}`) : undefined;
	const agent = new Agent({
		identity: APP_IDENTITY,
		sessionId,
		initialState: {
			systemPrompt: opts.systemPrompt,
			model: engine.model,
			thinkingLevel: engine.level,
			tools,
			messages: opts.messages ?? [],
		},
		streamFn: opts.uncachedFirstRequest ? withFirstRequestCacheRule(engine.streamFn) : engine.streamFn,
		prepareRequest: async () => {
			if (opts.abortSignal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
		},
		...(providerEvents ? { onProviderStreamEvent: providerEvents } : {}),
		// 0.87.1: shouldStopAfterTurn → finishTurn (same call point; "end"
		// exits before the steering poll, exactly the old boolean-true).
		finishTurn: (turn) => {
			turns++;
			return turns >= opts.maxTurns || opts.shouldStop?.(turn.message, turn.toolResults) === true
				? { action: "end" }
				: undefined;
		},
	});

	const onAbort = () => agent.abort();
	opts.abortSignal?.addEventListener("abort", onAbort, { once: true });

	const before = opts.messages?.length ?? 0;
	let step = 0;
	let errorMessage: string | undefined;
	let aborted = false;

	try {
		agent.subscribe((event: AgentEvent) => {
			switch (event.type) {
				case "message_end":
					if ((event.message as { role?: string }).role === "assistant") {
						const m = event.message as AssistantMessage;
						if (m.stopReason === "aborted") {
							// The call was cancelled — no completed step, no billed
							// usage (the abort path asserts zero steps).
								aborted = true;
							break;
						}
						step++;
						opts.onUsage?.(m.usage);
						opts.onAssistantMessage?.(m, step);
						if (m.stopReason === "error") errorMessage = m.errorMessage ?? "Subagent provider error";
					}
					break;
				case "tool_execution_start":
					opts.onToolStart?.(event.toolName, event.args);
					break;
			}
		});
		if (opts.prompt !== undefined) await agent.prompt({
			role: "user",
			content: opts.prompt,
			timestamp: Date.now(),
		});
		else await agent.continue();
	} finally {
		opts.abortSignal?.removeEventListener("abort", onAbort);
	}

	if (aborted || opts.abortSignal?.aborted) {
		const err = new Error("aborted");
		err.name = "AbortError";
		throw err;
	}
	if (errorMessage !== undefined) {
		if (isKeyRejectionMessage(errorMessage)) throw new ProviderKeyRejectedError(engine.model.provider, { cause: new Error(errorMessage) });
		throw new Error(errorMessage);
	}

	// 0.87.1: drop the seeded leading SystemMessage (transcript rework —
	// see ui-stream's settleWith) before slicing past the input count, or
	// the seed displaces the slice and the last INPUT message leaks in.
	const newMessages = agent.state.messages
		.filter((m) => (m as { role?: string }).role !== "system")
		.slice(before);
	const assistants = newMessages.filter((m) => (m as { role?: string }).role === "assistant") as AssistantMessage[];
	const last = assistants[assistants.length - 1];
	const text = last
		? last.content
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map((c) => c.text)
				.join("")
		: "";
	return { newMessages, text };
}