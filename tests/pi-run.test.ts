/**
 * The shared sub-agent runner: a provider error without message text still
 * fails the run (a failed LLM stage checkpoints nothing), and a run whose
 * signal is already aborted never starts a model call.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { runSubagent } from "../src/agent/subagents/pi-run.ts";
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
	it("a run's first request writes no message cache; the system prompt and tools keep theirs", async () => {
		const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
		faux.setResponses([fauxAssistantMessage([fauxText("ok")])]);
		let onPayload: ((payload: unknown, model: never) => unknown) | undefined;
		const streamFn: StreamFunction = (model, context, options) => {
			onPayload = options?.onPayload as typeof onPayload;
			return faux.streamSimple(model, context, options);
		};
		await runSubagent([], { role: "researcher", engine: { model: faux.getModel(), streamFn }, systemPrompt: "s", prompt: "go", maxTurns: 1 });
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
});
