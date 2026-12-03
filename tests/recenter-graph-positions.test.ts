/** scripts/recenter-graph-positions.ts: the one-time repair for a drifted home graph (0.95.1). */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { recenterGraphPositions } from "../scripts/recenter-graph-positions.ts";

const node = (id: string) => ({ id, name: id, statement: `${id} holds`, aliases: [], createdAt: "2026-01-01T00:00:00.000Z", provenance: [] });

function makeDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-recenter-"));
	const graph = path.join(dir, "graph");
	fs.mkdirSync(graph);
	fs.writeFileSync(path.join(graph, "nodes.jsonl"), ["a", "b", "c"].map((id) => JSON.stringify(node(id))).join("\n") + "\n");
	// Two premises: the view draws an implication node arg_1 too.
	const chain = { id: "arg_1", premises: ["a", "b"], conclusion: "c", provenance: [], createdAt: "2026-01-01T00:00:00.000Z" };
	fs.writeFileSync(path.join(graph, "chains.jsonl"), JSON.stringify(chain) + "\n");
	const positions = {
		a: { x: 100, y: 80_000 },
		b: { x: 300, y: 80_000 },
		c: { x: 200, y: 79_900 },
		arg_1: { x: 200, y: 80_100 },
		gone: { x: 5, y: 5 },
	};
	fs.writeFileSync(path.join(graph, "positions.json"), JSON.stringify({ positions, updatedAt: "2026-01-01T00:00:00.000Z" }));
	return dir;
}

const read = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, "graph", "positions.json"), "utf8")).positions;

test("dry run reports counts and the shift, and writes nothing", () => {
	const dir = makeDir();
	const before = fs.readFileSync(path.join(dir, "graph", "positions.json"), "utf8");
	const r = recenterGraphPositions(dir, { dryRun: true });
	assert.deepEqual([r.kept, r.dropped, r.drawn], [4, 1, 4]);
	assert.deepEqual(r.shift, { x: -200, y: -80_000 });
	assert.equal(r.backup, null);
	assert.equal(fs.readFileSync(path.join(dir, "graph", "positions.json"), "utf8"), before);
	assert.deepEqual(fs.readdirSync(path.join(dir, "graph")).filter((f) => f.includes(".bak-")), []);
});

test("recentres on the drawn nodes' centroid, keeps arg_ nodes, drops gone ids, backs up", () => {
	const dir = makeDir();
	const before = fs.readFileSync(path.join(dir, "graph", "positions.json"), "utf8");
	const r = recenterGraphPositions(dir, { now: new Date("2026-12-03T10:00:00.000Z") });
	assert.deepEqual(read(dir), {
		a: { x: -100, y: 0 },
		b: { x: 100, y: 0 },
		c: { x: 0, y: -100 },
		arg_1: { x: 0, y: 100 },
	});
	assert.ok(r.backup);
	assert.equal(path.basename(r.backup), "positions.json.bak-2026-12-03T10-00-00-000Z");
	assert.equal(fs.readFileSync(r.backup, "utf8"), before);
});

test("no drawn nodes but positions present: aborts and writes nothing", () => {
	const dir = makeDir();
	fs.writeFileSync(path.join(dir, "graph", "nodes.jsonl"), "");
	const before = fs.readFileSync(path.join(dir, "graph", "positions.json"), "utf8");
	assert.throws(() => recenterGraphPositions(dir), /refusing/);
	assert.equal(fs.readFileSync(path.join(dir, "graph", "positions.json"), "utf8"), before);
	assert.deepEqual(fs.readdirSync(path.join(dir, "graph")).filter((f) => f.includes(".bak-")), []);
});

test("refuses a graph dir stamped by a newer build", () => {
	const dir = makeDir();
	fs.writeFileSync(path.join(dir, "graph", "format.json"), JSON.stringify({ version: 999 }));
	assert.throws(() => recenterGraphPositions(dir, { dryRun: true }), /format 999/);
});

test("accepts the graph folder itself", () => {
	const dir = makeDir();
	assert.equal(recenterGraphPositions(path.join(dir, "graph"), { dryRun: true }).kept, 4);
});
