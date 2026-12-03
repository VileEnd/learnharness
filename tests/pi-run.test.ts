/**
 * The shared sub-agent runner: a provider error without message text still
 * fails the run (a failed LLM stage checkpoints nothing), and a run whose
 * signal is already aborted never starts a model call.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { runSubagent } from "../src/agent/subagents/pi-run.ts";
import { runSubmitAgent } from "../src/agent/subagents/submit-agent.ts";
import { piEngineForSpec } from "../src/agent/models.ts";
import type { StreamFunction } from "@earendil-works/pi-ai";

function engineOf(step: ReturnType<typeof fauxAssistantMessage>) {
	const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
	faux.setResponses([step]);
	return { engine: { model: faux.getModel(), streamFn: faux.streamSimple }, faux };
}

describe("runSubagent", () => {
	it("throws on a provider error that carries no message text", async () => {
		const { engine } = engineOf(fauxAssistantMessage([fauxText("partial")], { stopReason: "error" }));
		await assert.rejects(
			runSubagent([], { role: "researcher", engine, systemPrompt: "s", prompt: "go", maxTurns: 2 }),
			/Subagent provider error/,
		);
	});
	it("keeps a provider's own error text", async () => {
		const { engine } = engineOf(fauxAssistantMessage([], { stopReason: "error", errorMessage: "rate limited" }));
		await assert.rejects(
			runSubagent([], { role: "researcher", engine, systemPrompt: "s", prompt: "go", maxTurns: 2 }),
			/rate limited/,
		);
	});
	it("starts no model call when the signal is already aborted", async () => {
		const { engine, faux } = engineOf(fauxAssistantMessage([fauxText("never")]));
		const ac = new AbortController();
		ac.abort();
		await assert.rejects(
			runSubagent([], { role: "researcher", engine, systemPrompt: "s", prompt: "go", maxTurns: 2, abortSignal: ac.signal }),
			{ name: "AbortError" },
		);
		assert.equal(faux.state.callCount, 0);
	});
	it("an opted-in run's first request writes no message cache; the system prompt and tools keep theirs", async () => {
		const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
		faux.setResponses([fauxAssistantMessage([fauxText("ok")])]);
		let onPayload: ((payload: unknown, model: never) => unknown) | undefined;
		const streamFn: StreamFunction = (model, context, options) => {
			onPayload = options?.onPayload as typeof onPayload;
			return faux.streamSimple(model, context, options);
		};
		await runSubagent([], { role: "researcher", engine: { model: faux.getModel(), streamFn }, systemPrompt: "s", prompt: "go", maxTurns: 1, uncachedFirstRequest: true });
		assert.ok(onPayload, "the runner hands pi-ai a payload hook");
		const cc = { type: "ephemeral" };
		const anthropic = { api: "anthropic-messages" } as never;
		const first = {
			system: [{ type: "text", text: "s", cache_control: cc }],
			tools: [{ name: "submit", cache_control: cc }],
			messages: [
				{ role: "user", content: [{ type: "text", text: "go", cache_control: cc }] },
				{ role: "system", content: [], output_config: { effort: "high" } },
			],
		};
		const sent = (await onPayload!(first, anthropic)) as typeof first;
		assert.deepEqual(sent.messages[0], { role: "user", content: [{ type: "text", text: "go" }] });
		assert.deepEqual(sent.messages[1], first.messages[1]);
		assert.deepEqual(sent.system, first.system);
		assert.deepEqual(sent.tools, first.tools);
		const later = { ...first, messages: [first.messages[0], { role: "assistant", content: [] }, { role: "user", content: [{ type: "tool_result", cache_control: cc }] }] };
		assert.equal(await onPayload!(later, anthropic), undefined, "from the second request on pi-ai's breakpoints stand");
		assert.equal(await onPayload!(first, { api: "openai-completions" } as never), undefined, "other wire formats are left alone");
	});
	it("only opted-in runs get the rule; a bare submit agent opts in, one with extra tools does not", async () => {
		const hooked: boolean[] = [];
		const engine = () => {
			const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
			faux.setResponses([fauxAssistantMessage([fauxText("no submit")])]);
			const streamFn: StreamFunction = (model, context, options) => {
				hooked.push(options?.onPayload !== undefined);
				return faux.streamSimple(model, context, options);
			};
			return { model: faux.getModel(), streamFn };
		};
		await runSubagent([], { role: "researcher", engine: engine(), systemPrompt: "s", prompt: "go", maxTurns: 1 });
		const submit = (extraTools?: Record<string, never>) =>
			runSubmitAgent({
				role: "describer", toolName: "submit", toolDescription: "d", parameters: Type.Object({}), fill: (x) => x,
				systemPrompt: "s", prompt: "go", engine: engine(), signal: undefined, onStep: () => {}, neverSubmitted: "never",
				maxTurns: 1, ...(extraTools ? { extraTools } : {}),
			}).catch(() => undefined);
		await submit();
		await submit({});
		assert.deepEqual(hooked, [false, true, false]);
	});

	it("on the real Anthropic wire, an opted-in first request carries breakpoints on system and tools only", async () => {
		const previousEnv = process.env;
		const previousFetch = globalThis.fetch;
		const bodies: Array<Record<string, unknown>> = [];
		process.env = { NODE_ENV: "test", HOME: "/nonexistent/pi-run-cache-test", ANTHROPIC_API_KEY: "synthetic-test-key" };
		globalThis.fetch = async (input, init) => {
			bodies.push(JSON.parse(await new Request(input, init).text()) as Record<string, unknown>);
			return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "stub" } }), { status: 400, headers: { "content-type": "application/json" } });
		};
		try {
			const engine = piEngineForSpec({ provider: "anthropic", id: "claude-haiku-4-5", thinkingLevel: "off" });
			const tool = { name: "submit", label: "submit", description: "d", parameters: Type.Object({}), execute: async () => ({ content: [], details: undefined }) };
			await runSubagent([tool], { role: "researcher", engine, systemPrompt: "s", prompt: "go", maxTurns: 1, uncachedFirstRequest: true }).catch(() => undefined);
			const optedIn = bodies.length;
			await runSubagent([tool], { role: "researcher", engine, systemPrompt: "s", prompt: "go", maxTurns: 1 }).catch(() => undefined);
			assert.ok(optedIn >= 1 && bodies.length > optedIn, "both runs reached the stubbed endpoint");
			const breakpoints = (body: Record<string, unknown>) => ({
				system: JSON.stringify(body.system).includes("cache_control"),
				tools: JSON.stringify(body.tools).includes("cache_control"),
				messages: JSON.stringify(body.messages).includes("cache_control"),
			});
			assert.deepEqual(breakpoints(bodies[0]!), { system: true, tools: true, messages: false });
			assert.deepEqual(breakpoints(bodies[optedIn]!), { system: true, tools: true, messages: true }, "pi-ai's default without the opt-in");
		} finally {
			process.env = previousEnv;
			globalThis.fetch = previousFetch;
		}
	});
});
