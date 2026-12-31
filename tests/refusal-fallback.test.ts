/** A request Anthropic's safety check declines is answered by a second Claude model. */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import type { RequestLogLine } from "../src/core/contracts/usage.ts";
import { piEngineForSpec } from "../src/agent/models.ts";
import { setRequestSink } from "../src/agent/request-log.ts";

const originalFetch = globalThis.fetch;
const originalKey = process.env.ANTHROPIC_API_KEY;
afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
	else process.env.ANTHROPIC_API_KEY = originalKey;
	setRequestSink(null);
});

const sse = (events: { type: string }[]) =>
	new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
const start = (model: string) => ({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } });
const refusal = (model: string, category: string) =>
	sse([start(model), { type: "message_delta", delta: { stop_reason: "refusal", stop_details: { type: "refusal", category, explanation: "Safeguards flagged this message." } }, usage: { output_tokens: 0 } } as never, { type: "message_stop" }]);
const answer = (model: string) =>
	sse([
		start(model),
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } as never,
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "IKEv1 sends the hash." } } as never,
		{ type: "content_block_stop", index: 0 } as never,
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } } as never,
		{ type: "message_stop" },
	]);

/** One call on Claude Sonnet 5.5 whose first request is refused with `category`. */
async function ask(category: string) {
	process.env.ANTHROPIC_API_KEY = "dummy-refusal-fallback";
	const requests: { model: string; messages: { role: string }[] }[] = [];
	const lines: RequestLogLine[] = [];
	setRequestSink((line) => lines.push(line));
	globalThis.fetch = async (input, init) => {
		const body = await new Request(input, init).json();
		requests.push(body);
		return requests.length === 1 ? refusal(body.model, category) : answer(body.model);
	};
	const engine = piEngineForSpec({ provider: "anthropic", id: "claude-sonnet-5-5" }, { purpose: "extractor" });
	const context = normalizeContext({ systemPrompt: "sys", messages: [{ role: "user", content: "Explain the attack from exercise 3.", timestamp: 1 }] });
	const events: string[] = [];
	const stream = engine.streamFn(engine.model, context);
	for await (const e of stream) events.push(e.type);
	return { requests, lines, events, message: await stream.result() };
}

describe("a refused request goes to a second Claude model", () => {
	it("answers with the second model, as one ordinary stream, and logs both calls", async () => {
		const { requests, lines, events, message } = await ask("cyber");
		assert.deepEqual(requests.map((r) => r.model), ["claude-sonnet-5-5", "claude-sonnet-5"]);
		assert.equal(requests[1]!.messages.some((m) => m.role === "system"), false, "Claude Sonnet 5 rejects system messages inside the conversation");
		assert.equal(message.stopReason, "stop");
		assert.equal(message.model, "claude-sonnet-5");
		assert.equal(events.filter((t) => t === "start").length, 1);
		assert.equal(events.at(-1), "done");
		assert.deepEqual(lines.map((l) => [l.model, l.outcome]), [["claude-sonnet-5-5", "error"], ["claude-sonnet-5", "ok"]]);
	});

	it("a category Anthropic does not recommend it for stays refused", async () => {
		const { requests, message } = await ask("general_harms");
		assert.equal(requests.length, 1);
		assert.equal(message.stopReason, "error");
		assert.match(message.errorMessage ?? "", /Safeguards flagged/);
	});
});
