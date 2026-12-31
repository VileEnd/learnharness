/**
 * Units: which short practice unit comes next (core/units.ts), derived from
 * the modules, the graph and the records, and a session's active time.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConceptState } from "../src/core/contracts.ts";
import { newGraphContextMessage, type LhMessage } from "../src/core/native-messages.ts";
import type { LearningModule } from "../src/core/settings.ts";
import { activeTimeMs, chooseUnit } from "../src/core/units.ts";
import { chat, problem } from "./learner-helpers.ts";

const DAY = 86_400_000;
const T = Date.parse("2026-10-01T10:00:00.000Z");

const module_ = (id: string, documents: string[], active = true): LearningModule => ({ id, name: `Module ${id}`, documents, active });
const document_ = (id: string, sections: string[] = [], sourceId = id) => ({ id, sourceId, sections: sections.map((s) => ({ id: s })) });
/** A concept that entered the graph from `source` (and section). */
const node = (id: string, source: string, section?: string) => ({
	id, name: id.toUpperCase(), statement: `About ${id}.`,
	provenance: [{ chatId: source, messageId: "m", ...(section ? { section } : {}) }],
});
const nodes = (source: string, ids: string[]) => ids.map((id) => node(id, source));
/** A concept with evidence, `days` after T. */
const known = (state: "shaky" | "learning", days: number, due = false) =>
	({ state, due, nextReviewAt: new Date(T + days * DAY).toISOString(), last: [{ at: new Date(T + days * DAY).toISOString() }] }) as ConceptState;
/** A unit that ran `days` after T. */
const unit = (id: string, module: string, concepts: string[], days: number, messages: LhMessage[] = []) => {
	const marker = newGraphContextMessage(concepts.map((c) => ({ id: c, name: c, statement: c })), [], { module, new: [] });
	return chat(id, [{ ...marker, timestamp: T + days * DAY } as LhMessage, ...messages], "practice");
};

const choose = (input: Partial<Parameters<typeof chooseUnit>[0]>) =>
	chooseUnit({ today: "2026-10-01", modules: [module_("a", ["d1"])], documents: [document_("d1")], nodes: [], states: {}, chats: [], ...input });
const ids = (choice: ReturnType<typeof chooseUnit>) => (choice.kind === "none" ? [] : choice.concepts.map((c) => c.id));
const moduleOf = (choice: ReturnType<typeof chooseUnit>) => (choice.kind === "none" ? null : choice.module.id);

describe("the topic order", () => {
	it("follows the documents, then the sections by position, then the graph", () => {
		const choice = choose({
			modules: [module_("a", ["d2", "d1"])],
			// d2 was replaced: same document, new graph source.
			documents: [document_("d1"), document_("d2", ["s1", "s2", "s10"], "d2-new")],
			nodes: [node("later", "d1"), node("tenth", "d2-new", "s10"), node("second", "d2-new", "s2"), node("also-second", "d2-new", "s2"), node("elsewhere", "d3")],
		});
		assert.deepEqual(ids(choice), ["second", "also-second", "tenth", "later"]);
		assert.deepEqual(choice.kind === "start" && choice.new, ["second", "also-second", "tenth", "later"]);
	});
});

describe("what a unit holds", () => {
	const graph = nodes("d1", ["n1", "n2", "r1", "r2", "r3", "r4", "r5"]);
	const states = { r1: known("learning", 2, true), r2: known("learning", 1, true), r3: known("shaky", 3), r4: known("learning", 9, true), r5: known("learning", 9) };

	it("shaky first, then due, oldest first; at most two repeats while new ones remain", () => {
		const choice = choose({ nodes: graph, states });
		assert.deepEqual(ids(choice), ["r3", "r2", "n1", "n2"]);
		assert.deepEqual(choice.kind === "start" && choice.new, ["n1", "n2"]);
	});

	it("four repeats once nothing is new", () => {
		assert.deepEqual(ids(choose({ nodes: graph.slice(2), states })), ["r3", "r2", "r1", "r4"]);
	});

	it("two offers without evidence move a concept to the back; one does not", () => {
		const five = nodes("d1", ["n1", "n2", "n3", "n4", "n5"]);
		const once = [unit("c1", "a", ["n1"], 0)];
		assert.deepEqual(ids(choose({ nodes: five, chats: once })), ["n1", "n2", "n3", "n4"]);
		assert.deepEqual(ids(choose({ nodes: five, chats: [...once, unit("c2", "a", ["n1"], 1)] })), ["n2", "n3", "n4", "n5"]);
		// A repeat too: offered twice since its last evidence, it no longer holds a place before new ones.
		const twice = [unit("c1", "a", ["n5"], 1), unit("c2", "a", ["n5"], 2)];
		assert.deepEqual(ids(choose({ nodes: five, states: { n5: known("shaky", 0) }, chats: twice })), ["n1", "n2", "n3", "n4"]);
		assert.deepEqual(ids(choose({ nodes: five, states: { n5: known("shaky", 1.5) }, chats: twice })), ["n5", "n1", "n2", "n3"]);
	});
});

describe("which module", () => {
	const both = {
		modules: [module_("a", ["d1"]), module_("b", ["d2"])],
		documents: [document_("d1"), document_("d2")],
		nodes: [node("a1", "d1"), node("b1", "d2")],
	};

	it("list order first, then one without a unit, then the longest ago", () => {
		assert.equal(moduleOf(choose(both)), "a");
		const one = [unit("c1", "a", ["a1"], 0)];
		assert.equal(moduleOf(choose({ ...both, chats: one })), "b");
		assert.equal(moduleOf(choose({ ...both, chats: [...one, unit("c2", "b", ["b1"], 1)] })), "a");
	});

	it("with exam dates: the nearest exam with the most left comes up most, the others still get a turn, and it ends with the exam", () => {
		const exam = (id: string, doc: string, examDate?: string): LearningModule => ({ ...module_(id, [doc]), ...(examDate && { examDate }) });
		const modules = [exam("far", "d1", "2026-12-10"), exam("near", "d2", "2026-10-21"), exam("undated", "d3")];
		const setup = {
			modules,
			documents: [document_("d1"), document_("d2"), document_("d3")],
			nodes: [...nodes("d1", ["f1", "f2", "f3", "f4"]), ...nodes("d2", ["n1", "n2", "n3", "n4"]), node("u1", "d3")],
		};
		const chats: ReturnType<typeof unit>[] = [];
		const turns = Array.from({ length: 7 }, (_, i) => {
			const next = moduleOf(choose({ ...setup, chats }))!;
			chats.push(unit(`c${i}`, next, [], i / 100));
			return next;
		});
		// near scores 4/20 = 0.2 a turn, far 4/70 = 0.057: after three turns of waiting far passes it.
		assert.deepEqual(turns, ["near", "near", "near", "far", "near", "near", "near"]);
		assert.equal(moduleOf(choose({ ...setup, chats, today: "2026-10-21" })), "near", "the exam day still counts");
		assert.equal(moduleOf(choose({ ...setup, chats, today: "2026-10-22" })), "far");
		// Half of the near exam's concepts are solid now: less is left, so the turn comes sooner.
		const solid = { ...known("learning", 0), state: "solid" } as ConceptState;
		assert.equal(moduleOf(choose({ ...setup, chats: chats.slice(0, 2), states: { n1: solid, n2: solid, n3: solid } })), "far");
	});

	it("skips paused modules and modules with nothing to offer", () => {
		assert.equal(moduleOf(choose({ ...both, modules: [module_("a", ["d1"], false), both.modules[1]!] })), "b");
		assert.equal(moduleOf(choose({ ...both, modules: [module_("a", []), both.modules[1]!] })), "b");
	});

	it("no active module, or nothing in the active ones", () => {
		assert.deepEqual(choose({ ...both, modules: [module_("a", ["d1"], false)] }), { kind: "none", activeModules: false });
		assert.deepEqual(choose({ ...both, nodes: [] }), { kind: "none", activeModules: true });
	});

	it("reopens the module's latest unit while its problem is open, unless the module is paused", () => {
		const chats = [unit("c1", "a", ["a1"], 0, problem("p1", ["a1"]))];
		const choice = choose({ ...both, chats });
		assert.equal(choice.kind === "resume" && choice.chatId, "c1");
		assert.deepEqual(ids(choice), ["a1"]);
		assert.equal(moduleOf(choose({ ...both, chats, modules: [module_("a", ["d1"], false), both.modules[1]!] })), "b");
		assert.equal(choose({ ...both, chats: [...chats, unit("c2", "a", ["a1"], 1)] }).kind, "start", "an older unit stays closed");
	});
});

describe("activeTimeMs", () => {
	it("adds the gaps between messages, ten minutes at most each", () => {
		const minutes = (...at: number[]) => activeTimeMs(at.map((m) => ({ timestamp: m * 60_000 }))) / 60_000;
		assert.equal(minutes(0, 4, 9), 9);
		assert.equal(minutes(0, 5, 725, 727), 17, "a night counts as ten minutes");
		assert.equal(minutes(), 0);
	});
});

describe("GET /api/learner/next-unit", () => {
	it("serves the choice from the stored modules, documents and graph", async () => {
		const { stores } = await import("../src/server/stores.ts");
		const { GET } = await import("../app/api/learner/next-unit/route.ts");
		const next = async () => (await GET(new Request("http://test/api/learner/next-unit"))).json();
		assert.deepEqual(await next(), { kind: "none", activeModules: false });

		stores.settingsStore.writeSettings({ version: 2, learning: { modules: [module_("a", ["doc_0123456789ab"])] } });
		stores.documentStore.save({
			id: "doc_0123456789ab", sourceId: "doc_0123456789ab", contentHash: "h", minhash: [], title: "Logic", summary: "", topics: [], filenames: [],
			importedAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z", origin: "markdown", sections: [],
		}, "text");
		stores.graphStore.appendNode({ ...node("n1", "doc_0123456789ab"), aliases: [], createdAt: "2026-10-01T00:00:00.000Z" });
		assert.deepEqual(await next(), {
			kind: "start", module: { id: "a", name: "Module a" }, concepts: [{ id: "n1", name: "N1", statement: "About n1." }], new: ["n1"],
		});
	});
});
