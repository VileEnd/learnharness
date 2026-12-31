/**
 * A second Claude answers when Anthropic's safety check declines a request.
 *
 * The checks of the newest models also decline harmless course material (an
 * exercise sheet on an IPsec attack). Anthropic's advice for a benign request
 * is to retry it on another model:
 * https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback
 *
 * The retry is ours, not the API's `fallbacks` field: that field needs a
 * request every listed model accepts, and the effort markers pi puts into
 * each conversation with a current model are a 400 on Claude Sonnet 5. A
 * request pi builds for the second model fits it.
 */
import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	type Model,
} from "@earendil-works/pi-ai";

/** Which model takes over, from Anthropic's permitted fallback models. */
const SECOND_MODEL: Readonly<Record<string, string>> = {
	"claude-sonnet-5-6": "claude-sonnet-5",
	"claude-sonnet-5-5": "claude-sonnet-5",
	"claude-opus-5-6": "claude-opus-5",
	"claude-opus-5-5": "claude-opus-5",
};

/** The refusal categories Anthropic recommends a second model for. The others
 *  (general_harms, reasoning_extraction) stand. */
const RETRYABLE = new Set<unknown>(["cyber", "cryptanalysis", "bio", "frontier_llm", null]);

/** The model that takes over from `model`, if one does: Anthropic's own API only. */
export function secondModelId(model: Model<Api>): string | undefined {
	return model.provider === "anthropic" && model.api === "anthropic-messages" ? SECOND_MODEL[model.id] : undefined;
}

/** Is this raw provider event a refusal that a second model may answer? */
export function isRetryableRefusal(event: unknown): boolean {
	const e = event as { type?: unknown; delta?: { stop_reason?: unknown; stop_details?: { category?: unknown } | null } } | null;
	return e?.type === "message_delta" && e.delta?.stop_reason === "refusal" && RETRYABLE.has(e.delta.stop_details?.category ?? null);
}

/** `first`'s events, or `second`'s when `first` fails for any reason but an
 *  abort. For background runs only: nobody watches the output, so it is held
 *  back until `first` has finished. */
export function withStandIn(first: AssistantMessageEventStream, second: () => AssistantMessageEventStream): AssistantMessageEventStream {
	const out = createAssistantMessageEventStream();
	void (async () => {
		try {
			const held: AssistantMessageEvent[] = [];
			for await (const event of first) held.push(event);
			const last = held.at(-1);
			if (last?.type === "error" && last.reason !== "aborted") for await (const event of second()) out.push(event);
			else for (const event of held) out.push(event);
		} finally {
			out.end();
		}
	})();
	return out;
}

/** `first`'s events, or `second`'s when `first` was refused before it wrote
 *  anything. Output that was already shown is never replaced: a later refusal
 *  stands. */
export function withSecondModel(
	first: AssistantMessageEventStream,
	refused: () => boolean,
	second: () => AssistantMessageEventStream,
): AssistantMessageEventStream {
	const out = createAssistantMessageEventStream();
	void (async () => {
		try {
			const held: AssistantMessageEvent[] = [];
			let live = false;
			for await (const event of first) {
				if (!live && event.type === "start") {
					held.push(event);
					continue;
				}
				if (!live && event.type === "error" && event.error.content.length === 0 && refused()) {
					for await (const e of second()) out.push(e);
					return;
				}
				if (!live) for (const h of held) out.push(h);
				live = true;
				out.push(event);
			}
		} finally {
			out.end();
		}
	})();
	return out;
}
