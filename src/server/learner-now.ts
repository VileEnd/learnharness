import { getGraph } from "../core/graph.ts";
import type { LearnerView } from "../core/contracts.ts";
import { buildLearnerSnapshot } from "./learner-snapshot.ts";
import { stores } from "./stores.ts";

/** The concepts the learner has got right at least once, if only partly. One they only ever missed is still new to them. */
export function metConceptsNow(): ReadonlySet<string> {
	const { states } = buildLearnerSnapshot(stores, getGraph(stores.graphStore), new Date());
	return new Set(Object.values(states).filter((s) => s.history.some((e) => e.result !== "failed")).map((s) => s.conceptId));
}

/** The learner model right now, from the wired stores (GET /api/learner), with the titles of
 *  the sessions its evidence cites. A pure read.
 *  Kept apart from learner-snapshot.ts so that builder stays constructible with stubs. */
export function learnerSnapshotNow(now: Date = new Date()): LearnerView {
	const snapshot = buildLearnerSnapshot(stores, getGraph(stores.graphStore), now);
	const cited = new Set<string>();
	for (const s of Object.values(snapshot.states)) for (const e of s.history) cited.add(e.chatId);
	const sessions: Record<string, string> = {};
	for (const c of stores.chatStore.listChats()) if (cited.has(c.id) && c.title) sessions[c.id] = c.title;
	return { ...snapshot, sessions };
}
