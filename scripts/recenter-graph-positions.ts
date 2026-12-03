/**
 * One-time repair for a home graph that drifted off screen (0.95.1): before
 * that fix, every open re-ran the layout around a bbox midpoint that one
 * far-off node dragged down, and the saved result compounded, so positions
 * ended tens of thousands of units from the origin.
 *
 * Given a data dir or a user dir (the folder holding `graph/`), it
 *   - writes a timestamped backup beside positions.json,
 *   - translates every position so the centroid of the drawn nodes is the
 *     origin (translation only, the layout's shape is kept),
 *   - drops positions of ids the derived view no longer draws (propositions
 *     and implication `arg_` nodes are both drawn and both kept),
 *   - writes atomically.
 *
 *   npx tsx scripts/recenter-graph-positions.ts <dir> [--dry-run]
 *
 * --dry-run prints the counts and the shift and writes nothing.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { GraphChain, GraphNode, Position } from "../src/core/contracts.ts";
import { CURRENT_GRAPH_FORMAT_VERSION } from "../src/core/contracts/graph.ts";
import { deriveView, getGraph } from "../src/core/graph.ts";
import { writeFileAtomicSync } from "../src/store/atomic-write.ts";

export interface RecenterResult {
	positionsFile: string;
	drawn: number;
	kept: number;
	dropped: number;
	shift: { x: number; y: number };
	backup: string | null;
}

/** The folder holding positions.json: `<dir>/graph`, or `<dir>` itself. */
function graphDirOf(dir: string): string {
	const nested = path.join(dir, "graph");
	if (fs.existsSync(path.join(nested, "positions.json"))) return nested;
	if (fs.existsSync(path.join(dir, "positions.json"))) return dir;
	throw new Error(`No positions.json in ${nested} or ${dir}`);
}

function readJsonl(file: string): unknown[] {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf-8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return []; // no ledger yet
		throw err;
	}
	const out: unknown[] = [];
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line));
		} catch {
			// a torn line: the app skips it too
		}
	}
	return out;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isNode = (v: unknown): v is GraphNode =>
	isRecord(v) && typeof v.id === "string" && typeof v.name === "string" && typeof v.statement === "string" && Array.isArray(v.aliases) && Array.isArray(v.provenance);
const isChain = (v: unknown): v is GraphChain =>
	isRecord(v) && typeof v.id === "string" && Array.isArray(v.premises) && v.premises.length > 0 && typeof v.conclusion === "string" && Array.isArray(v.provenance);
const isPosition = (v: unknown): v is Position =>
	isRecord(v) && typeof v.x === "number" && Number.isFinite(v.x) && typeof v.y === "number" && Number.isFinite(v.y);

/** The app's honest refusal (store/graph-format.ts): a dir stamped by a
 *  newer build is not ours to rewrite. No or corrupt stamp = v1. */
function assertFormat(graphDir: string): void {
	let version: unknown = null;
	try {
		version = (JSON.parse(fs.readFileSync(path.join(graphDir, "format.json"), "utf-8")) as { version?: unknown }).version;
	} catch {
		return;
	}
	if (typeof version === "number" && Number.isInteger(version) && version > CURRENT_GRAPH_FORMAT_VERSION) {
		throw new Error(`${graphDir} is stamped with graph format ${version}; this checkout understands ${CURRENT_GRAPH_FORMAT_VERSION}. Update the checkout first.`);
	}
}

export function recenterGraphPositions(dir: string, options: { dryRun?: boolean; now?: Date } = {}): RecenterResult {
	const graphDir = graphDirOf(dir);
	assertFormat(graphDir);
	const positionsFile = path.join(graphDir, "positions.json");
	const raw: unknown = JSON.parse(fs.readFileSync(positionsFile, "utf-8"));
	if (!isRecord(raw) || !isRecord(raw.positions)) throw new Error(`${positionsFile} has no positions map`);

	// The ids the home view draws: propositions plus implication nodes.
	const graph = getGraph({
		readNodes: () => readJsonl(path.join(graphDir, "nodes.jsonl")).filter(isNode),
		readChains: () => readJsonl(path.join(graphDir, "chains.jsonl")).filter(isChain),
	});
	const drawn = new Set(deriveView(graph).nodes.map((n) => n.id));
	// Nothing drawn but positions exist: the ledgers did not read (wrong
	// dir, unreadable lines). Dropping everything would be wrong; stop.
	if (drawn.size === 0 && Object.keys(raw.positions).length > 0) {
		throw new Error(`No drawn nodes in ${graphDir} but positions exist: refusing to drop them all (nothing written).`);
	}

	const kept: Record<string, Position> = {};
	let dropped = 0;
	let sx = 0;
	let sy = 0;
	for (const [id, p] of Object.entries(raw.positions)) {
		if (!drawn.has(id) || !isPosition(p)) {
			dropped++;
			continue;
		}
		kept[id] = { x: p.x, y: p.y };
		sx += p.x;
		sy += p.y;
	}
	const count = Object.keys(kept).length;
	const shift = count > 0 ? { x: -sx / count, y: -sy / count } : { x: 0, y: 0 };
	const result: RecenterResult = { positionsFile, drawn: drawn.size, kept: count, dropped, shift, backup: null };
	if (options.dryRun) return result;

	const stamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, "-");
	const backup = `${positionsFile}.bak-${stamp}`;
	fs.copyFileSync(positionsFile, backup, fs.constants.COPYFILE_EXCL);
	result.backup = backup;
	const next: Record<string, Position> = {};
	for (const [id, p] of Object.entries(kept)) next[id] = { x: p.x + shift.x, y: p.y + shift.y };
	writeFileAtomicSync(positionsFile, JSON.stringify({ positions: next, updatedAt: new Date().toISOString() }, null, "\t"));
	return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	const dryRun = args.includes("--dry-run");
	const dir = args.find((a) => !a.startsWith("--"));
	if (!dir) {
		console.error("usage: npx tsx scripts/recenter-graph-positions.ts <data dir | user dir> [--dry-run]");
		process.exit(2);
	}
	const r = recenterGraphPositions(dir, { dryRun });
	console.log(
		`${dryRun ? "[dry run] " : ""}${r.positionsFile}: ${r.kept} positions kept, ${r.dropped} dropped (${r.drawn} drawn nodes); ` +
			`shift x ${r.shift.x.toFixed(1)}, y ${r.shift.y.toFixed(1)}${r.backup ? `; backup ${r.backup}` : ""}`,
	);
}
