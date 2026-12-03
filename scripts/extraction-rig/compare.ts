/**
 * The extraction rig's entry point (design: docs/superpowers/specs/
 * 2026-12-03-extraction-rig-design.md).
 *
 *   npm run rig -- pull
 *   npm run rig -- --base origin/main --candidate <ref or .> [--runs 3] [--cases a,b]
 *
 * Runs every case several times on both refs (alternating, one process per
 * run, each on a fresh copy of the snapshot), within the budget in rig.env,
 * and writes report.md and results.json under ~/.cache/learnharness-rig/runs/.
 */
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CACHE, SNAPSHOT, loadCases, loadRigEnv } from "./config.ts";
import { renderReport, summarize, type CaseSummary, type RunMetrics } from "./metrics.ts";
import { pull } from "./pull.ts";
import { buildStretch } from "./stretch.ts";

const RIG_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TOKENS_PER_CHAR = 1 / 1.5; // German and formulas: about 1.7 characters per token; estimate high
const ASSUMED_OUTPUT = 3000;
const ASSUMED_PROMPT = 3000;

/** A deliberately high estimate: per chunk and run, the extractor reads the
 *  chunk plus its instructions, the auditor twice the chunk plus its own,
 *  and each writes 3k tokens. */
export function estimateUsd(chunkTokens: number[], runs: number, refs: number, price: { input: number; output: number }): number {
	const perRun = chunkTokens.reduce(
		(sum, t) => sum + (t + ASSUMED_PROMPT + 2 * t + ASSUMED_PROMPT) * price.input + 2 * ASSUMED_OUTPUT * price.output,
		0,
	);
	return perRun * runs * refs;
}

function option(name: string): string | undefined {
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 ? process.argv[i + 1] : undefined;
}

function worktreeFor(ref: string): { dir: string; label: string } {
	if (ref === ".") return { dir: RIG_ROOT, label: ". (working tree)" };
	const sha = execFileSync("git", ["-C", RIG_ROOT, "rev-parse", "--verify", `${ref}^{commit}`], { encoding: "utf8" }).trim();
	const dir = path.join(CACHE, "worktrees", sha.slice(0, 12));
	if (!fs.existsSync(dir)) execFileSync("git", ["-C", RIG_ROOT, "worktree", "add", "--detach", dir, sha], { stdio: "ignore" });
	const modules = path.join(dir, "node_modules");
	if (!fs.existsSync(modules)) fs.symlinkSync(path.join(RIG_ROOT, "node_modules"), modules);
	return { dir, label: `${ref} (${sha.slice(0, 7)})` };
}

function failedRun(error: string): RunMetrics {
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
		costUsd: null,
		tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		error,
	};
}

function runChild(args: string[], log: string): Promise<number> {
	const fd = fs.openSync(log, "w");
	return new Promise((resolve, reject) => {
		const child = spawn(path.join(RIG_ROOT, "node_modules", ".bin", "tsx"), [path.join(RIG_ROOT, "scripts", "extraction-rig", "run.ts"), ...args], {
			cwd: RIG_ROOT,
			stdio: ["ignore", fd, fd],
		});
		child.on("error", reject);
		child.on("close", (code) => {
			fs.closeSync(fd);
			resolve(code ?? 1);
		});
	});
}

async function compare(): Promise<void> {
	const baseRef = option("base");
	const candidateRef = option("candidate");
	if (!baseRef || !candidateRef) throw new Error("usage: npm run rig -- --base <ref> --candidate <ref or .> [--runs 3] [--cases a,b]");
	const runs = Number(option("runs") ?? 3);
	if (!Number.isInteger(runs) || runs < 1) throw new Error("rig: --runs must be a positive whole number");
	const env = loadRigEnv();
	const only = option("cases")?.split(",");
	const cases = loadCases().filter((c) => !only || only.includes(c.name));
	if (cases.length === 0) throw new Error("rig: no cases selected");
	if (!fs.existsSync(path.join(SNAPSHOT, "pulled-at"))) throw new Error("rig: no snapshot yet; run `npm run rig -- pull` first");
	const snapshotAt = fs.readFileSync(path.join(SNAPSHOT, "pulled-at"), "utf8").trim();

	// The estimate, priced like the app prices the extractor's model.
	const { chunkDocument } = await import(pathToFileURL(path.join(RIG_ROOT, "src/agent/subagents/section-chunks.ts")).href);
	const { resolveRoleSpec } = await import(pathToFileURL(path.join(RIG_ROOT, "src/core/settings-resolution.ts")).href);
	const { callCost } = await import(pathToFileURL(path.join(RIG_ROOT, "src/server/pricing.ts")).href);
	const settings = JSON.parse(fs.readFileSync(path.join(SNAPSHOT, "settings.json"), "utf8")) as { graph?: { extractionChunkTokens?: number } };
	const spec = resolveRoleSpec("extractor", settings) as { provider: string; id: string } | undefined;
	if (!spec) throw new Error("rig: the snapshot's settings name no extractor model");
	const perMillion = (call: Record<string, number>) => (callCost(call, `${spec.provider}:${spec.id}`) as number | null) ?? NaN;
	const price = {
		input: perMillion({ inputTokens: 1e6, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }) / 1e6,
		output: perMillion({ inputTokens: 0, outputTokens: 1e6, cacheReadTokens: 0, cacheWriteTokens: 0 }) / 1e6,
	};
	if (!Number.isFinite(price.input) || !Number.isFinite(price.output)) throw new Error(`rig: no price known for ${spec.provider}:${spec.id}`);
	const chunkTokens = cases.flatMap((c) => {
		const dir = path.join(SNAPSHOT, "documents", c.doc);
		const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
		const stretch = buildStretch(fs.readFileSync(path.join(dir, "document.md"), "utf8"), meta, c.sections);
		const chunks = chunkDocument(stretch.text, stretch.sections, settings.graph?.extractionChunkTokens ?? 4096) as { body: string }[];
		return chunks.map((ch) => Math.ceil(ch.body.length * TOKENS_PER_CHAR));
	});
	const estimate = estimateUsd(chunkTokens, runs, 2, price);
	console.log(`rig: ${cases.length} cases x ${runs} runs x 2 refs, estimated at most $${estimate.toFixed(2)} (budget $${env.budgetUsd})`);
	if (estimate > env.budgetUsd) throw new Error(`rig: the estimate $${estimate.toFixed(2)} is over the budget $${env.budgetUsd} (RIG_BUDGET_USD in rig.env)`);

	const sides = [
		{ key: "base", ...worktreeFor(baseRef) },
		{ key: "candidate", ...worktreeFor(candidateRef) },
	];
	const runDir = path.join(CACHE, "runs", new Date().toISOString().replace(/[:.]/g, "-"));
	const results: { case: string; ref: string; run: number; metrics: RunMetrics }[] = [];
	let total = 0;
	let skipped = 0;
	for (const c of cases) {
		fs.mkdirSync(path.join(runDir, c.name), { recursive: true });
		for (let i = 1; i <= runs; i++) {
			for (const side of sides) {
				if (total >= env.budgetUsd) {
					skipped++;
					continue;
				}
				const out = path.join(runDir, c.name, `${side.key}-${i}.json`);
				const log = path.join(runDir, c.name, `${side.key}-${i}.log`);
				const code = await runChild(["--worktree", side.dir, "--case", c.name, "--run", String(i), "--out", out], log);
				const metrics: RunMetrics = fs.existsSync(out)
					? (JSON.parse(fs.readFileSync(out, "utf8")) as RunMetrics)
					: failedRun(`run exited ${code}: ${fs.readFileSync(log, "utf8").trim().split("\n").slice(-1)[0] ?? ""}`);
				total += metrics.costUsd ?? 0;
				results.push({ case: c.name, ref: side.key, run: i, metrics });
				const what = metrics.error ? `FAILED: ${metrics.error}` : `${metrics.concepts} concepts, ${metrics.linked} linked`;
				console.log(`rig: ${c.name} ${side.key} #${i}: ${what} ($${(metrics.costUsd ?? 0).toFixed(3)}, total $${total.toFixed(2)})`);
			}
		}
	}

	const of = (c: string, ref: string): CaseSummary => summarize(results.filter((r) => r.case === c && r.ref === ref).map((r) => r.metrics));
	const twin = (s: CaseSummary) => (s.numbers.twinLinked?.mean ?? 0) > 0.5 * (s.numbers.linked?.mean ?? 0) && (s.numbers.linked?.mean ?? 0) > 0;
	const report = renderReport({
		snapshotAt,
		base: sides[0]!.label,
		candidate: sides[1]!.label,
		cases: cases.map((c) => {
			const base = of(c.name, "base");
			const candidate = of(c.name, "candidate");
			return { name: c.name, base, candidate, twinTitle: twin(base) || twin(candidate) };
		}),
		skippedRuns: skipped,
		totalUsd: total,
	});
	fs.writeFileSync(path.join(runDir, "results.json"), JSON.stringify({ snapshotAt, base: sides[0]!.label, candidate: sides[1]!.label, results }, null, 1));
	fs.writeFileSync(path.join(runDir, "report.md"), report);
	console.log(`\n${report}\nrig: written to ${runDir}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	(process.argv[2] === "pull" ? pull() : compare()).catch((err: unknown) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exit(1);
	});
}
