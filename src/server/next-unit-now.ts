import { getGraph } from "../core/graph.ts";
import type { NextUnit } from "../core/contracts.ts";
import { chooseUnit } from "../core/units.ts";
import { dayKey } from "../core/usage.ts";
import { buildLearnerSnapshot } from "./learner-snapshot.ts";
import { readSettingsView } from "./model-gate.ts";
import { stores } from "./stores.ts";

/** The unit the Continue button starts right now (GET /api/learner/next-unit),
 *  from the wired stores. A pure read; nothing is stored. */
export function nextUnitNow(now: Date = new Date()): NextUnit {
	const modules = readSettingsView()?.learning?.modules ?? [];
	// Without an active module the answer needs none of the reads below.
	if (!modules.some((m) => m.active)) return { kind: "none", activeModules: false };
	const graph = getGraph(stores.graphStore);
	return chooseUnit({
		today: dayKey(now),
		modules,
		documents: stores.documentStore.listMetas(),
		nodes: graph.nodes,
		states: buildLearnerSnapshot(stores, graph, now).states,
		chats: stores.chatStore.listChats().flatMap((c) => (c.kind === "practice" ? (stores.chatStore.getChat(c.id) ?? []) : [])),
	});
}
