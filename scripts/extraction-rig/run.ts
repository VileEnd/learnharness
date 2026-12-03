/**
 * One rig run: one case, one ref, one repetition, in its own process.
 *
 *   tsx scripts/extraction-rig/run.ts --worktree <dir> --case <name> --run <i> --out <file.json>
 *
 * It copies the snapshot into a fresh temporary data dir, removes the case's
 * own document from that copy (so the run is a first import and its links go
 * to other documents), then runs the ref's real pipeline through the document
 * door, with every model call going through the key relay. It writes one
 * RunMetrics JSON and deletes the copy. The live data is never touched.
 */
import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { CACHE, SNAPSHOT, loadCases, loadRigEnv } from "./config.ts";
import { runMetrics, type RigChain, type RigNode, type RunMetrics, type RunTokens } from "./metrics.ts";
import { relayFetch, sshTransport } from "./relay-fetch.ts";
import { buildStretch, resolveAnchors } from "./stretch.ts";

function arg(name: string): string {
	const i = process.argv.indexOf(`--${name}`);
	const v = i >= 0 ? process.argv[i + 1] : undefined;
	if (!v) throw new Error(`rig run: --${name} is required`);
	return v;
}

/** A title up to its first colon, dashes and spacing normalized: "Studienbriefe 1-5" = "Studienbriefe 1–5". */
const titleKey = (title: string): string =>
	(title.split(":")[0] ?? "").replace(/[\u2010-\u2015]/g, "-").replace(/\s+/g, " ").trim().toLowerCase();

interface LogLine {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
}

async function main(): Promise<void> {
	const worktree = path.resolve(arg("worktree"));
	const caseName = arg("case");
	const out = path.resolve(arg("out"));
	const env = loadRigEnv();
	const c = loadCases().find((x) => x.name === caseName);
	if (!c) throw new Error(`rig run: no case named "${caseName}"`);
	const docDir = path.join(SNAPSHOT, "documents", c.doc);
	const meta = JSON.parse(fs.readFileSync(path.join(docDir, "meta.json"), "utf8")) as {
		title: string;
		sourceId: string;
		filenames?: string[];
		topics?: string[];
		sections: Parameters<typeof buildStretch>[1]["sections"];
	};
	const stretch = buildStretch(fs.readFileSync(path.join(docDir, "document.md"), "utf8"), meta, c.sections);

	// A fresh copy of the graph, single-user layout: the tenant's files at the root.
	const tmp = path.join(CACHE, "tmp", randomUUID());
	fs.mkdirSync(tmp, { recursive: true });
	try {
		fs.cpSync(path.join(SNAPSHOT, "graph"), path.join(tmp, "graph"), { recursive: true });
		fs.copyFileSync(path.join(SNAPSHOT, "settings.json"), path.join(tmp, "settings.json"));
		// A placeholder passes the local key gate; the relay puts in the real key.
		fs.writeFileSync(path.join(tmp, "auth.json"), JSON.stringify({ ANTHROPIC_API_KEY: "rig-placeholder" }));
		process.env.LH_DATA_DIR = tmp;
		process.env.LH_AUTH_FILE = path.join(tmp, "auth.json");
		process.env.ANTHROPIC_API_KEY = "rig-placeholder";
		delete process.env.LH_MULTI_USER;
		Object.assign(process.env, { NODE_ENV: "production" });
		globalThis.fetch = relayFetch(sshTransport(env));

		// The ref's own code, imported only now that the data dir points at the copy.
		const from = async (rel: string) => import(pathToFileURL(path.join(worktree, rel)).href);
		const { stores, extractionBudgets } = await from("src/server/stores.ts");
		const { deleteSource } = await from("src/core/graph-deletion.ts");
		const { legacySourceIds } = await from("src/core/documents.ts");
		const { getGraph } = await from("src/core/graph.ts");
		const { resolveRoleSpec } = await from("src/core/settings-resolution.ts");
		const { readSettingsView } = await from("src/server/model-gate.ts");
		const { piEngineForSpec } = await from("src/agent/models.ts");
		const { createExtractionPipeline } = await from("src/agent/subagents/extraction.ts");
		const { lineCost } = await from("src/core/usage.ts");
		const { createPricer } = await from("src/server/pricing.ts");

		// As if this document had never been imported: all of its sources go.
		const own = new Set<string>([meta.sourceId, ...(meta.filenames ?? []).flatMap((f) => legacySourceIds(f) as string[])]);
		for (const sourceId of own) deleteSource(stores.graphStore, sourceId);
		const graphNow = () => getGraph(stores.graphStore) as { nodes: RigNode[]; chains: RigChain[] };
		if (graphNow().nodes.some((n) => n.provenance.some((p) => own.has(p.chatId)))) {
			throw new Error(`rig run: the copy still holds concepts of ${c.doc} after removing its sources`);
		}
		const anchors = resolveAnchors(graphNow().nodes, c.anchors ?? []);

		const specFor = (role: string) => resolveRoleSpec(role, readSettingsView()) as { provider: string; id: string } | undefined;
		for (const role of ["extractor", "auditor"]) {
			const spec = specFor(role);
			if (!spec || spec.provider !== "anthropic") {
				throw new Error(`rig run: the ${role} must run on an Anthropic model (it is ${spec ? `${spec.provider}/${spec.id}` : "unset"})`);
			}
		}
		const pipeline = createExtractionPipeline({
			...stores,
			engineFor: (role: string, opts?: Record<string, unknown>) => {
				const spec = specFor(role);
				return spec ? piEngineForSpec(spec, { purpose: role, ...opts, role }) : undefined;
			},
			getChunkTokens: extractionBudgets.chunkTokens,
			getDigestTokens: extractionBudgets.digestTokens,
		});

		const runSource = `doc_${randomBytes(6).toString("hex")}`;
		let error: string | undefined;
		try {
			await pipeline.importNotes({
				id: runSource,
				title: meta.title,
				filePath: meta.filenames?.[0] ?? meta.title,
				text: stretch.text,
				sections: stretch.sections,
				topics: meta.topics ?? [],
			});
		} catch (err) {
			error = err instanceof Error ? err.message : String(err);
		}

		// Cost from this copy's request log: every call of this run, nothing else.
		const logDir = path.join(tmp, "logs");
		const lines: LogLine[] = fs.existsSync(logDir)
			? fs
					.readdirSync(logDir)
					.filter((f) => /^requests-.*\.jsonl$/.test(f))
					.flatMap((f) => fs.readFileSync(path.join(logDir, f), "utf8").split("\n"))
					.filter((l) => l.trim() !== "")
					.map((l) => JSON.parse(l) as LogLine)
			: [];
		const price = createPricer();
		const costs = lines.map((l) => lineCost(l, price) as number | null);
		const costUsd = costs.some((x) => x === null) ? null : costs.reduce<number>((a, b) => a + (b ?? 0), 0);
		const tokens: RunTokens = {
			input: lines.reduce((a, l) => a + (l.input ?? 0), 0),
			output: lines.reduce((a, l) => a + (l.output ?? 0), 0),
			cacheRead: lines.reduce((a, l) => a + (l.cacheRead ?? 0), 0),
			cacheWrite: lines.reduce((a, l) => a + (l.cacheWrite ?? 0), 0),
		};
		// A library can hold the same document twice (two files); links to the
		// twin say little, so the report counts them apart.
		const sources = JSON.parse(fs.readFileSync(path.join(tmp, "graph", "sources.json"), "utf8")) as Record<string, { filePath?: string }>;
		const twinSources = Object.entries(sources)
			.filter(([id, src]) => id !== runSource && !own.has(id) && src.filePath !== undefined && titleKey(src.filePath) === titleKey(meta.title))
			.map(([id]) => id);
		const g = graphNow();
		const metrics: RunMetrics = {
			...runMetrics({ nodes: g.nodes, chains: g.chains, runSource, sections: stretch.sections.map((s) => s.id), anchors, twinSources, costUsd, tokens }),
			...(error !== undefined ? { error } : {}),
		};
		fs.mkdirSync(path.dirname(out), { recursive: true });
		fs.writeFileSync(out, JSON.stringify(metrics, null, 1));
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

main().then(
	() => process.exit(0),
	(err: unknown) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exit(1);
	},
);
