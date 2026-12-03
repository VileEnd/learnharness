/**
 * The app's ONE document service - the composition root for the library
 * (stores + the shared extraction pipeline + the describe agent + the OCR
 * client + push). Kept apart from documents.ts so the service itself stays
 * constructible with stubs in tests.
 */

import { createDescriber } from "../agent/subagents/describe.ts";
import { extractionStatuses } from "../agent/subagents/extraction.ts";
import { attribution, extraction, resolveEngine, topicist } from "./chat-handler.ts";
import { deleteSource, discardSource, retireSource } from "../core/graph-deletion.ts";
import type { DocumentStore } from "../core/ports.ts";
import { docIndex } from "./doc-index.ts";
import { library as okfLibrary } from "./okf-library.ts";
import { createDocumentService, withActivityRow } from "./documents.ts";
import { createTopicBackfill } from "./topic-backfill.ts";
import { providerKeyPresent } from "./keys.ts";
import { providerKeyMissing } from "../core/settings.ts";
import { ocr } from "./ocr-client.ts";
import { notify } from "./push.ts";
import { extractionBudgets, stores } from "./stores.ts";

const cheapDeps = {
	// BYOK: role override -> cheap slot -> nothing (read fresh per call).
	engineFor: resolveEngine,
	providerKeyMissing: (provider: string, tier: Parameters<typeof providerKeyMissing>[1][number]) =>
		providerKeyPresent(provider) ? null : providerKeyMissing(provider, [tier]),
};
const describer = createDescriber(cheapDeps);

/** The store the service writes through: every save/remove also updates the
 *  search index (BM25 now, embeddings in the background - PR I). */
const indexedStore: DocumentStore = {
	...stores.documentStore,
	save(meta, markdown) {
		stores.documentStore.save(meta, markdown);
		docIndex.indexDocument(meta.id);
	},
	remove(id) {
		const removed = stores.documentStore.remove(id);
		docIndex.removeDocument(id);
		return removed;
	},
};

export const documents = createDocumentService({
	store: indexedStore,
	// Looked up per call: tests and dev swap extraction.importNotes on the shared instance.
	importNotes: (input) => extraction.importNotes(input),
	chunkTokens: extractionBudgets.chunkTokens,
	describe: (text, signal) => describer.describe(text, signal),
	graph: stores.graphStore,
	canonicalize: (topics, existing, signal) => topicist.canonicalize(topics, existing, signal),
	tagNodes: (topics, nodes, signal) => topicist.tagNodes(topics, nodes, signal),
	applyTopicRows: (input) => extraction.applyTopicRows(input),
	ocr,
	notify: (event) => notify(event),
	retireSource: (oldId, replacementId) => void retireSource(stores.graphStore, oldId, replacementId),
	discardSource: (sourceId, keeperId) => {
		discardSource(stores.graphStore, sourceId, keeperId);
		docIndex.pruneConcepts(); // vectors of the concepts that went
	},
	sourceBusy: (sourceId) => extractionStatuses().some((run) => run.chatId === sourceId),
	extractionBusy: () => extractionStatuses().length > 0,
	deleteSource: (sourceId) => {
		deleteSource(stores.graphStore, sourceId);
		docIndex.pruneConcepts(); // vectors of the concepts that went
	},
	// Concepts went (rebuild, replace, delete): answers linked to them get linked to the survivors,
	// then the OKF bundle is regenerated (it is lazy otherwise, and fresh before any agent read).
	onRebuilt: () =>
		withActivityRow("learner-attribution", "Linking answers to concepts", () => attribution.attributePending())
			.then(() => okfLibrary.ensureFresh())
			.catch((err: unknown) => console.error("[documents] after concepts went:", err)),
});

/** The one-off topic backfill for session concepts (POST /api/graph/topics/backfill). */
export const topicBackfill = createTopicBackfill({
	graph: stores.graphStore,
	tagOpen: (nodes, existing, signal) => topicist.tagOpen(nodes, existing, signal),
	canonicalize: (topics, existing, signal) => topicist.canonicalize(topics, existing, signal),
	applyTopicRows: (input) => extraction.applyTopicRows(input),
	activityRow: (title, run) => withActivityRow("topic-backfill", title, run),
});
