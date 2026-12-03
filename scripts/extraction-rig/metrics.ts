/**
 * The extraction rig's measurements (design: docs/superpowers/specs/
 * 2026-12-03-extraction-rig-design.md). Pure: one run's merged graph in,
 * numbers and flagged names out; many runs in, a summary; two refs' summaries
 * in, a Markdown report. Nothing here reads files or the network.
 */

export interface RigNode {
	id: string;
	name: string;
	provenance: { chatId: string; section?: string }[];
}

export interface RigChain {
	id: string;
	premises: string[];
	conclusion: string;
	provenance: { chatId: string }[];
}

export interface RunTokens {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface RunMetrics {
	/** Nodes this run's source feeds, the ones it linked to included. */
	concepts: number;
	/** Concepts only this run supports. */
	new: number;
	/** Concepts another source supports too: the links to other documents. */
	linked: number;
	/** Linked concepts supported by a document with the case's own title
	 *  (a duplicate of it in the library): links that say little. */
	twinLinked: number;
	/** linked / concepts; null when the run produced no concepts. */
	linkRate: number | null;
	sectionsHit: number;
	sectionsTotal: number;
	emptySections: string[];
	/** Names of this run's NEW concepts that join several ideas. A linked
	 *  concept keeps the existing node's name, so it is not the run's to flag. */
	bundled: string[];
	/** Names of this run's NEW concepts that point at one task or instance. */
	taskNamed: string[];
	chains: number;
	anchorHits: Record<string, boolean>;
	/** Priced spend of the run; null only when a run left no cost behind. */
	costUsd: number | null;
	/** Billable calls the rig could not price: their cost is missing from costUsd. */
	unpricedCalls: number;
	tokens: RunTokens;
	error?: string;
}

/** The request-log fields the rig reads (src/agent/request-log.ts). */
export interface CostLine {
	outcome?: string;
	model?: string;
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	providerCostUsd?: number;
}

const billed = (l: CostLine): boolean =>
	l.providerCostUsd !== undefined || l.input !== undefined || l.output !== undefined || l.cacheRead !== undefined || l.cacheWrite !== undefined;

/** A run's spend from its request log, by the usage page's rule (foldSpend in
 *  src/core/usage.ts): priced calls add up; a failed call that reported no
 *  usage was not billed and costs nothing; any other call without a price is
 *  counted, never guessed and never allowed to hide the rest. */
export function runCost<L extends CostLine>(lines: readonly L[], price: (line: L) => number | null): { usd: number; unpriced: number; tokens: RunTokens } {
	let usd = 0;
	let unpriced = 0;
	const tokens: RunTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	for (const l of lines) {
		tokens.input += l.input ?? 0;
		tokens.output += l.output ?? 0;
		tokens.cacheRead += l.cacheRead ?? 0;
		tokens.cacheWrite += l.cacheWrite ?? 0;
		const cost = price(l);
		if (cost !== null) usd += cost;
		else if (l.outcome !== "error" || billed(l)) unpriced++;
	}
	return { usd, unpriced, tokens };
}

/** A run that produced no measurements, with whatever it is known to have spent. */
export function failedRun(error: string, spent?: { usd: number; unpriced: number; tokens: RunTokens }): RunMetrics {
	return {
		concepts: 0,
		new: 0,
		linked: 0,
		twinLinked: 0,
		linkRate: null,
		sectionsHit: 0,
		sectionsTotal: 0,
		emptySections: [],
		bundled: [],
		taskNamed: [],
		chains: 0,
		anchorHits: {},
		costUsd: spent ? spent.usd : null,
		unpricedCalls: spent ? spent.unpriced : 0,
		tokens: spent ? spent.tokens : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		error,
	};
}

const BUNDLED: readonly RegExp[] = [
	/\p{L}\s*\/\s*\p{L}/u, // FIRST/FOLLOW
	/\s(?:und|and|sowie)\s/iu, // X und Y
	/&/,
	/\p{L}{2,},\s*\p{Lu}/u, // FIRST, FOLLOW
];

const TASK_SHAPED: readonly RegExp[] = [
	/(?<!\p{L})(?:Aufgabe|Task|Übung|Exercise|Beispiel)/iu,
	/(?:^|\s)\(\s*[a-z]\s*\)/u, // "Aufgabe (c)"
	/\(\s*\d+\s*,\s*\d+\s*\)/u, // ggT(1346,200)
	/\svon\s+\d+/u, // "von 125"
	/\d{3,}/u,
];

export function bundledName(name: string): boolean {
	return BUNDLED.some((re) => re.test(name));
}

export function taskShapedName(name: string): boolean {
	return TASK_SHAPED.some((re) => re.test(name));
}

export function runMetrics(i: {
	nodes: RigNode[];
	chains: RigChain[];
	runSource: string;
	sections: string[];
	/** Anchor name -> the ids of every node with that name (duplicates happen). */
	anchors: Record<string, string[]>;
	/** Sources of documents with the case document's title. */
	twinSources?: string[];
	costUsd: number | null;
	unpricedCalls?: number;
	tokens: RunTokens;
}): RunMetrics {
	const mine = (p: { chatId: string }) => p.chatId === i.runSource;
	const concepts = i.nodes.filter((n) => n.provenance.some(mine));
	const fresh = concepts.filter((n) => n.provenance.every(mine));
	const linked = concepts.length - fresh.length;
	const twins = new Set(i.twinSources ?? []);
	const hit = new Set(concepts.flatMap((n) => n.provenance.filter(mine).flatMap((p) => (p.section ? [p.section] : []))));
	const ids = new Set(concepts.map((n) => n.id));
	return {
		concepts: concepts.length,
		new: fresh.length,
		linked,
		twinLinked: concepts.filter((n) => n.provenance.some((p) => twins.has(p.chatId))).length,
		linkRate: concepts.length > 0 ? linked / concepts.length : null,
		sectionsHit: i.sections.filter((s) => hit.has(s)).length,
		sectionsTotal: i.sections.length,
		emptySections: i.sections.filter((s) => !hit.has(s)),
		bundled: fresh.map((n) => n.name).filter(bundledName),
		taskNamed: fresh.map((n) => n.name).filter(taskShapedName),
		chains: i.chains.filter((c) => c.provenance.some(mine)).length,
		anchorHits: Object.fromEntries(Object.entries(i.anchors).map(([name, anchorIds]) => [name, anchorIds.some((id) => ids.has(id))])),
		costUsd: i.costUsd,
		unpricedCalls: i.unpricedCalls ?? 0,
		tokens: i.tokens,
	};
}

export interface Stat {
	mean: number;
	min: number;
	max: number;
}

const METRIC_KEYS = ["concepts", "new", "linked", "twinLinked", "linkRate", "sectionsHit", "chains", "bundled", "taskNamed", "costUsd"] as const;
export type MetricKey = (typeof METRIC_KEYS)[number];

export interface CaseSummary {
	runs: number;
	ok: number;
	/** Over successful runs; null when no successful run has the value. */
	numbers: Record<MetricKey, Stat | null>;
	/** Failed runs count as misses: N is every run. */
	anchors: Record<string, { hits: number; of: number }>;
	bundled: Record<string, number>;
	taskNamed: Record<string, number>;
	emptySections: Record<string, number>;
	sectionsTotal: number;
	failures: string[];
	/** Every run's known cost, failed runs included. */
	costUsd: number;
	/** Runs with a cost left behind unknown or calls the rig could not price. */
	costUnknown: number;
}

const valueOf = (r: RunMetrics, key: MetricKey): number | null => {
	const v = r[key];
	if (Array.isArray(v)) return v.length;
	return typeof v === "number" ? v : null;
};

const count = (lists: string[][]): Record<string, number> => {
	const out: Record<string, number> = {};
	for (const list of lists) for (const item of new Set(list)) out[item] = (out[item] ?? 0) + 1;
	return out;
};

export function summarize(runs: RunMetrics[]): CaseSummary {
	const ok = runs.filter((r) => r.error === undefined);
	const numbers = {} as Record<MetricKey, Stat | null>;
	for (const key of METRIC_KEYS) {
		const values = ok.map((r) => valueOf(r, key)).filter((v): v is number => v !== null);
		numbers[key] =
			values.length === 0
				? null
				: { mean: values.reduce((a, b) => a + b, 0) / values.length, min: Math.min(...values), max: Math.max(...values) };
	}
	const anchorNames = [...new Set(runs.flatMap((r) => Object.keys(r.anchorHits)))];
	return {
		runs: runs.length,
		ok: ok.length,
		numbers,
		anchors: Object.fromEntries(anchorNames.map((a) => [a, { hits: runs.filter((r) => r.anchorHits[a] === true).length, of: runs.length }])),
		bundled: count(ok.map((r) => r.bundled)),
		taskNamed: count(ok.map((r) => r.taskNamed)),
		emptySections: count(ok.map((r) => r.emptySections)),
		sectionsTotal: Math.max(0, ...runs.map((r) => r.sectionsTotal)),
		failures: runs.flatMap((r) => (r.error !== undefined ? [r.error] : [])),
		costUsd: runs.reduce((sum, r) => sum + (r.costUsd ?? 0), 0),
		costUnknown: runs.filter((r) => r.costUsd === null || r.unpricedCalls > 0).length,
	};
}

const LABELS: Record<MetricKey, string> = {
	concepts: "concepts",
	new: "new",
	linked: "linked",
	twinLinked: "linked to a same-title doc",
	linkRate: "linkRate",
	sectionsHit: "sections hit",
	chains: "chains",
	bundled: "bundled names",
	taskNamed: "task-shaped names",
	costUsd: "cost per run",
};

function formatStat(key: MetricKey, s: Stat | null): string {
	if (s === null) return "–";
	const f = (v: number) =>
		key === "linkRate" ? `${Math.round(v * 100)}%` : key === "costUsd" ? `$${v.toFixed(3)}` : Number.isInteger(v) ? String(v) : v.toFixed(1);
	return s.min === s.max ? f(s.mean) : `${f(s.mean)} (${f(s.min)}–${f(s.max)})`;
}

const listCounts = (counts: Record<string, number>, runs: number): string =>
	Object.entries(counts)
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.map(([name, n]) => `${name} (${n} of ${runs})`)
		.join("; ") || "none";

export function renderReport(r: {
	snapshotAt: string;
	base: string;
	candidate: string;
	cases: { name: string; base: CaseSummary; candidate: CaseSummary; twinTitle?: boolean }[];
	skippedRuns: number;
	totalUsd: number;
}): string {
	const out: string[] = [
		`# Extraction rig: ${r.base} vs ${r.candidate}`,
		"",
		`Snapshot of the graph: ${r.snapshotAt}. Total cost: $${r.totalUsd.toFixed(2)}.` +
			(r.skippedRuns > 0 ? ` The budget ran out: skipped ${r.skippedRuns} runs.` : ""),
	];
	for (const c of r.cases) {
		out.push("", `## ${c.name}`, "");
		if (c.twinTitle) out.push("Note: most links go to a document with the same title, likely a duplicate of this one.", "");
		out.push(`| metric | ${r.base} | ${r.candidate} |`, "| --- | --- | --- |");
		out.push(`| runs ok | ${c.base.ok} of ${c.base.runs} | ${c.candidate.ok} of ${c.candidate.runs} |`);
		for (const key of METRIC_KEYS) {
			const label = key === "sectionsHit" ? `${LABELS[key]} (of ${Math.max(c.base.sectionsTotal, c.candidate.sectionsTotal)})` : LABELS[key];
			out.push(`| ${label} | ${formatStat(key, c.base.numbers[key])} | ${formatStat(key, c.candidate.numbers[key])} |`);
		}
		for (const [ref, s] of [
			[r.base, c.base],
			[r.candidate, c.candidate],
		] as const) {
			out.push("", `**${ref}**`);
			const anchors = Object.entries(s.anchors);
			if (anchors.length > 0) out.push(`- Anchors: ${anchors.map(([a, h]) => `${a}: ${h.hits} of ${h.of}`).join("; ")}`);
			out.push(`- Bundled names: ${listCounts(s.bundled, s.ok)}`);
			out.push(`- Task-shaped names: ${listCounts(s.taskNamed, s.ok)}`);
			out.push(`- Sections without findings: ${listCounts(s.emptySections, s.ok)}`);
			if (s.failures.length > 0) out.push(`- Failed runs: ${s.failures.join("; ")}`);
			if (s.costUnknown > 0) out.push(`- Runs whose cost is not fully known (missing from the total): ${s.costUnknown}`);
		}
	}
	return `${out.join("\n")}\n`;
}
