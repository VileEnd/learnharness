/**
 * UNITS: the short practice session the home page's Continue button starts.
 * A unit is a practice record whose graph-context marker carries `unit`
 * (native-messages.ts unitOf). Which one comes next, and when one has gone on
 * long enough, is derived here from the records; nothing about it is stored.
 * Pure, browser-safe.
 */

import type { ChatRecord, ConceptState, NextUnit } from "./contracts.ts";
import type { GraphNode } from "./contracts/graph.ts";
import { activeProblemOf, unitOf } from "./native-messages.ts";
import type { LearningModule } from "./settings.ts";

/** Concepts per unit, and how many of them may be repeats while new ones remain. */
const UNIT_SIZE = 4;
const MAX_REPEATS = 3;
/** Offered this often without any evidence, a concept moves to the back. */
const MAX_OFFERS = 2;

/** A gap between two messages counts as this much active time at most. */
const MAX_GAP_MS = 10 * 60_000;
/** After this much active time a unit offers to stop at the next pause. */
export const UNIT_END_MS = 25 * 60_000;

type UnitDocument = { id: string; sourceId: string; sections: readonly { id: string }[] };
type UnitNode = Pick<GraphNode, "id" | "name" | "statement"> & {
	provenance: readonly Pick<GraphNode["provenance"][number], "chatId" | "section">[];
};
type Unit = NonNullable<ReturnType<typeof unitOf>> & { chat: ChatRecord };

export interface UnitChoiceInput {
	modules: readonly LearningModule[];
	documents: readonly UnitDocument[];
	/** In the order they entered the graph. */
	nodes: readonly UnitNode[];
	states: Readonly<Record<string, ConceptState>>;
	chats: readonly ChatRecord[];
}

/** The module's concepts in study order: by document, then by the section's
 *  place in it (none = after the sections), then as they entered the graph. */
function topicOrder(module: LearningModule, documents: readonly UnitDocument[], nodes: readonly UnitNode[]): UnitNode[] {
	const place = new Map<string, { document: number; sections: Map<string, number> }>();
	for (const [i, id] of module.documents.entries()) {
		const doc = documents.find((d) => d.id === id);
		if (doc) place.set(doc.sourceId, { document: i, sections: new Map(doc.sections.map((s, j) => [s.id, j])) });
	}
	const placed = nodes.flatMap((node) => {
		const spots = node.provenance.flatMap((p) => {
			const doc = place.get(p.chatId);
			return doc ? [[doc.document, doc.sections.get(p.section ?? "") ?? Infinity] as const] : [];
		});
		const first = spots.sort(bySpot)[0];
		return first ? [{ node, spot: first }] : [];
	});
	return placed.sort((a, b) => bySpot(a.spot, b.spot)).map((p) => p.node); // stable: ties keep graph order
}

function bySpot(a: readonly [number, number], b: readonly [number, number]): number {
	if (a[0] !== b[0]) return a[0] - b[0];
	return a[1] === b[1] ? 0 : a[1] - b[1]; // two missing sections are Infinity each
}

/** Shaky, then due (each oldest first), then new in study order; what earlier
 *  units offered in vain comes after all of them. */
function pickConcepts(ordered: readonly UnitNode[], states: UnitChoiceInput["states"], units: readonly Unit[]): { concepts: UnitNode[]; new: string[] } {
	const lastEvidence = (id: string) => states[id]?.last[0]?.at ?? "";
	const isStuck = ({ id }: UnitNode) => {
		const since = Date.parse(lastEvidence(id)) || 0;
		return units.filter((u) => u.startedAt > since && u.concepts.some((c) => c.id === id)).length >= MAX_OFFERS;
	};
	const oldestFirst = (list: readonly UnitNode[], at: (id: string) => string) => [...list].sort((a, b) => at(a.id).localeCompare(at(b.id)));

	const shaky = ordered.filter((n) => states[n.id]?.state === "shaky");
	const due = ordered.filter((n) => states[n.id]?.due);
	const repeats = [...oldestFirst(shaky, lastEvidence), ...oldestFirst(due, (id) => states[id]?.nextReviewAt ?? "")];
	const fresh = ordered.filter((n) => (states[n.id]?.state ?? "not-yet-checked") === "not-yet-checked");

	const notStuck = (n: UnitNode) => !isStuck(n);
	const concepts = [
		...repeats.filter(notStuck).slice(0, fresh.length > 0 ? MAX_REPEATS : UNIT_SIZE),
		...fresh.filter(notStuck),
		...fresh.filter(isStuck),
		...repeats.filter(isStuck),
	].slice(0, UNIT_SIZE);
	return { concepts, new: concepts.filter((n) => fresh.includes(n)).map((n) => n.id) };
}

export function chooseUnit({ modules, documents, nodes, states, chats }: UnitChoiceInput): NextUnit {
	const active = modules.filter((m) => m.active);
	const units: Unit[] = chats.flatMap((chat) => {
		const unit = unitOf(chat.messages);
		return unit ? [{ ...unit, chat }] : [];
	});
	const latest = (m: LearningModule) => units.filter((u) => u.mark.module === m.id).sort((a, b) => b.startedAt - a.startedAt)[0];
	const candidates = active.map((module) => ({ module, last: latest(module) }));
	const named = ({ id, name }: LearningModule) => ({ id, name });

	const open = candidates
		.filter((c) => c.last && activeProblemOf(c.last.chat.messages))
		.sort((a, b) => b.last!.startedAt - a.last!.startedAt)[0];
	if (open) return { kind: "resume", module: named(open.module), chatId: open.last!.chat.id, concepts: open.last!.concepts };

	for (const c of candidates.sort((a, b) => (a.last?.startedAt ?? 0) - (b.last?.startedAt ?? 0))) {
		const { concepts, new: fresh } = pickConcepts(topicOrder(c.module, documents, nodes), states, units);
		if (concepts.length === 0) continue;
		return { kind: "start", module: named(c.module), concepts: concepts.map(({ id, name, statement }) => ({ id, name, statement })), new: fresh };
	}
	return { kind: "none", activeModules: active.length > 0 };
}

/** How long the learner has been at it: the gaps between messages, a long one
 *  capped, so a break (or a night) hardly counts. */
export function activeTimeMs(messages: readonly { timestamp: number }[]): number {
	return messages.reduce((sum, m, i) => {
		const gap = i === 0 ? 0 : m.timestamp - messages[i - 1]!.timestamp;
		return sum + Math.min(Math.max(gap, 0), MAX_GAP_MS);
	}, 0);
}
