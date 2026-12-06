/**
 * The extraction rig's pure parts (scripts/extraction-rig/): metrics, report,
 * relay checks, config, stretches and the cost estimate. The rig's paid runs
 * never run here: nothing in this file touches the network.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	bundledName,
	renderReport,
	runCost,
	runMetrics,
	summarize,
	taskShapedName,
	type RigNode,
	type RunMetrics,
} from "../scripts/extraction-rig/metrics.ts";

import { relayFetch, sshTransport } from "../scripts/extraction-rig/relay-fetch.ts";
import { loadRigEnv, parseCases } from "../scripts/extraction-rig/config.ts";
import { buildStretch, resolveAnchors } from "../scripts/extraction-rig/stretch.ts";
import { estimateUsd, runJobs } from "../scripts/extraction-rig/compare.ts";
import { pipe } from "../scripts/extraction-rig/pull.ts";

const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

describe("extraction rig: name heuristics", () => {
	it("flags names that join several ideas", () => {
		for (const name of ["FIRST/FOLLOW/neutralisierbar", "Dominatoren und natürliche Schleifen", "FIRST, FOLLOW, neutralisierbar", "mitosis and meiosis"]) {
			assert.equal(bundledName(name), true, name);
		}
		for (const name of ["FIRST-Menge", "LL(1) ⊂ LR(1)", "Satz von Lagrange", "Implikation als ¬A ∨ B", "Regular expression to ε-NFA"]) {
			assert.equal(bundledName(name), false, name);
		}
	});

	it("flags names that point at one task or instance", () => {
		for (const name of ["ggT(1346,200)", "Eulersche Phi-Funktion von 125", "Regex und NEA für Aufgabe (c)", "Potenzmengenkonstruktion für den NEA der Aufgabe"]) {
			assert.equal(taskShapedName(name), true, name);
		}
		for (const name of ["LR(1) ⊊ eindeutige kontextfreie Sprachen", "SLR(1)-Parser", "Eulersche φ-Funktion", "Satz von Lagrange"]) {
			assert.equal(taskShapedName(name), false, name);
		}
	});
});

describe("extraction rig: one run's metrics", () => {
	it("counts concepts, new and linked ones, hit sections and anchors from provenance", () => {
		const nodes: RigNode[] = [
			{ id: "n1", name: "Alpha", provenance: [{ chatId: "rs", section: "s3" }] },
			{ id: "n2", name: "Beta", provenance: [{ chatId: "other" }, { chatId: "rs" }] },
			{ id: "n3", name: "Gamma", provenance: [{ chatId: "other" }] },
			{ id: "n4", name: "Delta", provenance: [{ chatId: "rs", section: "s4" }] },
		];
		const m = runMetrics({ nodes, chains: [], runSource: "rs", sections: ["s3", "s4", "s5"], anchors: { A: ["n2"], B: ["n3", "n4"] }, costUsd: 0.05, tokens });
		assert.equal(m.concepts, 3);
		assert.equal(m.new, 2);
		assert.equal(m.linked, 1);
		assert.equal(m.linkRate, 1 / 3);
		assert.equal(m.sectionsHit, 2);
		assert.deepEqual(m.emptySections, ["s5"]);
		// B names two duplicate concepts: a link to either one is a hit.
		assert.deepEqual(m.anchorHits, { A: true, B: true });
	});
});

const run = (concepts: number, extra: Partial<RunMetrics> = {}): RunMetrics => ({
	concepts,
	new: 0,
	linked: 0,
	twinLinked: 0,
	linkRate: 0,
	sectionsHit: 0,
	sectionsTotal: 0,
	emptySections: [],
	bundled: [],
	taskNamed: [],
	chains: 0,
	anchorHits: {},
	costUsd: 0.1,
	unpricedCalls: 0,
	tokens,
	...extra,
});

describe("extraction rig: summary and report", () => {
	it("averages successful runs, lists failures and bills every run", () => {
		const s = summarize([run(4), run(10), run(0, { error: "the extractor never submitted findings", costUsd: 0.02 })]);
		assert.deepEqual(s.numbers.concepts, { mean: 7, min: 4, max: 10 });
		assert.deepEqual(s.failures, ["the extractor never submitted findings"]);
		assert.equal(Math.round(s.costUsd * 100) / 100, 0.22);
	});

	it("renders the link rate, anchor hits and skipped runs", () => {
		const base = summarize([run(3, { anchorHits: { A: true } }), run(3, { anchorHits: { A: false } })]);
		const candidate = summarize([run(5, { anchorHits: { A: true } }), run(5, { anchorHits: { A: true } })]);
		const md = renderReport({
			snapshotAt: "2026-12-03T21:00:00Z",
			base: "origin/main",
			candidate: "split-wording",
			cases: [{ name: "exam", base, candidate }],
			skippedRuns: 3,
			totalUsd: 0.4,
		});
		assert.match(md, /\| linkRate \|/);
		assert.match(md, /A: 1 of 2/);
		assert.match(md, /skipped 3 runs/);
	});
});

describe("extraction rig: the key relay", () => {
	const { checkRelayRequest } = createRequire(import.meta.url)("../scripts/extraction-rig/relay.cjs") as {
		checkRelayRequest: (req: { method: string; url: string }) => string | null;
	};

	it("forwards only POST to the Anthropic Messages endpoint", () => {
		assert.equal(checkRelayRequest({ method: "POST", url: "https://api.anthropic.com/v1/messages" }), null);
		assert.equal(checkRelayRequest({ method: "POST", url: "https://api.anthropic.com/v1/messages?beta=true" }), null);
		assert.notEqual(checkRelayRequest({ method: "GET", url: "https://api.anthropic.com/v1/messages" }), null);
		assert.notEqual(checkRelayRequest({ method: "POST", url: "https://openrouter.ai/api/v1/chat/completions" }), null);
		assert.notEqual(checkRelayRequest({ method: "POST", url: "https://api.anthropic.com/v1/files" }), null);
	});

	it("hands a non-200 answer back as that status and never sends a key", async () => {
		const sent: string[] = [];
		const fetchViaRelay = relayFetch(async (envelope) => {
			sent.push(envelope);
			return JSON.stringify({ status: 429, headers: { "retry-after": "1" }, body: "slow down" });
		});
		const res = await fetchViaRelay("https://api.anthropic.com/v1/messages", {
			method: "POST",
			headers: { "x-api-key": "placeholder", authorization: "Bearer x", "content-type": "application/json" },
			body: "{}",
		});
		assert.equal(res.status, 429);
		assert.equal(await res.text(), "slow down");
		assert.equal(res.headers.get("retry-after"), "1");
		const headers = (JSON.parse(sent[0]!) as { headers: Record<string, string> }).headers;
		assert.equal(headers["x-api-key"], undefined);
		assert.equal(headers.authorization, undefined);
		await assert.rejects(fetchViaRelay("https://openrouter.ai/api/v1/embeddings", { method: "POST", body: "{}" }), /rig: refused/);
	});
});

describe("extraction rig: config and cases", () => {
	it("reads two cases and refuses a duplicate name, a missing doc and non-string sections", () => {
		const cases = parseCases(JSON.stringify([{ name: "exam", doc: "doc_a", anchors: ["X"] }, { name: "sheet", doc: "doc_b", sections: ["s1"] }]));
		assert.deepEqual(cases.map((c) => c.name), ["exam", "sheet"]);
		assert.throws(() => parseCases(JSON.stringify([{ name: "a", doc: "doc_aa" }, { name: "a", doc: "doc_bb" }])), /cases.json: two cases are named "a"/);
		assert.throws(() => parseCases(JSON.stringify([{ name: "a" }])), /cases.json: .*doc/);
		// The doc id reaches a remote command line, so it must look like one.
		assert.throws(() => parseCases(JSON.stringify([{ name: "a", doc: "doc_aa; rm -rf x" }])), /cases.json: .*doc/);
		assert.throws(() => parseCases(JSON.stringify([{ name: "a", doc: "doc_aa", sections: [1] }])), /cases.json: .*sections/);
	});

	it("needs the ssh target and the container, and defaults the rest", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rig-env-"));
		const file = path.join(dir, "rig.env");
		fs.writeFileSync(file, "RIG_SSH=user@host\n");
		assert.throws(() => loadRigEnv(file), /RIG_CONTAINER.*rig\.env/);
		fs.writeFileSync(file, "# the rig\nRIG_SSH=user@host\nRIG_CONTAINER=app-1\n");
		assert.deepEqual(loadRigEnv(file), { ssh: "user@host", container: "app-1", dataDir: "/data/data", budgetUsd: 3 });
	});
});

describe("extraction rig: a case's stretch and anchors", () => {
	const markdown = '---\ntitle: "T"\n---\n# A\nalpha text\n# B\nbeta text\n# C\ngamma text\n';
	const at = (heading: string, next?: string) => ({ start: markdown.indexOf(heading), end: next ? markdown.indexOf(next) : markdown.length });
	const sections = [
		{ id: "s1", headingPath: ["A"], ...at("# A", "# B") },
		{ id: "s2", headingPath: ["B"], ...at("# B", "# C") },
		{ id: "s3", headingPath: ["C"], ...at("# C") },
	];
	const original = (id: string) => {
		const sec = sections.find((x) => x.id === id)!;
		return markdown.slice(sec.start, sec.end);
	};

	it("takes the whole body without front matter, offsets shifted like the document service", () => {
		const st = buildStretch(markdown, { sections });
		assert.equal(st.text, "# A\nalpha text\n# B\nbeta text\n# C\ngamma text\n");
		for (const sec of st.sections) assert.equal(st.text.slice(sec.start, sec.end), original(sec.id));
	});

	it("joins picked sections in document order with rebased offsets", () => {
		const st = buildStretch(markdown, { sections }, { name: "sheet", sections: ["s3", "s1"] });
		assert.deepEqual(st.sections.map((x) => x.id), ["s1", "s3"]);
		assert.equal(st.text, `${original("s1")}\n\n${original("s3")}`);
		for (const sec of st.sections) assert.equal(st.text.slice(sec.start, sec.end), original(sec.id));
		assert.throws(() => buildStretch(markdown, { sections }, { name: "sheet", sections: ["s9"] }), /case "sheet": unknown section s9/);
	});

	it("resolves an anchor to every node with that name, or stops when there is none", () => {
		const nodes = [
			{ id: "n1", name: "FIRST-Menge", provenance: [] },
			{ id: "n2", name: "Dominator", provenance: [] },
			{ id: "n3", name: "Dominator", provenance: [] },
		];
		assert.deepEqual(resolveAnchors(nodes, ["FIRST-Menge", "Dominator"]), { "FIRST-Menge": ["n1"], Dominator: ["n2", "n3"] });
		assert.throws(() => resolveAnchors(nodes, ["FOLLOW-Menge"]), /anchor "FOLLOW-Menge": /);
	});
});

describe("extraction rig: duplicates and the budget", () => {
	it("counts links that go to a same-title document", () => {
		const nodes: RigNode[] = [
			{ id: "n1", name: "A", provenance: [{ chatId: "rs" }, { chatId: "twin" }] },
			{ id: "n2", name: "B", provenance: [{ chatId: "rs" }, { chatId: "other" }] },
			{ id: "n3", name: "C", provenance: [{ chatId: "rs" }] },
		];
		const m = runMetrics({ nodes, chains: [], runSource: "rs", sections: [], anchors: {}, twinSources: ["twin"], costUsd: null, tokens });
		assert.equal(m.linked, 2);
		assert.equal(m.twinLinked, 1);
	});

	it("estimates high: extractor and twice the chunk for the auditor, 3k output each", () => {
		// (1000 + 3000 + 2*1000 + 3000) input * $2/M + 6000 output * $10/M = $0.078 per chunk and run; 3 runs x 2 refs.
		const price = { input: 2e-6, output: 1e-5 };
		assert.equal(Math.round(estimateUsd([1000], 3, 2, { extractor: price, auditor: price }) * 1e6) / 1e6, 0.468);
	});

	it("prices the auditor with its own model", () => {
		// Extractor (1000 + 3000) * $2/M + 3000 * $10/M = $0.038; auditor (2*1000 + 3000) * $1/M + 3000 * $5/M = $0.02; 3 runs x 2 refs.
		const prices = { extractor: { input: 2e-6, output: 1e-5 }, auditor: { input: 1e-6, output: 5e-6 } };
		assert.equal(Math.round(estimateUsd([1000], 3, 2, prices) * 1e6) / 1e6, 0.348);
	});
});

describe("extraction rig: what the final review found", () => {
	it("prices a run like the usage page: a failed call without usage costs nothing, an unpriced call is counted apart", () => {
		const lines = [
			{ outcome: "ok", model: "m", input: 100, output: 10 },
			{ outcome: "error", model: "m" },
			{ outcome: "ok", model: "unknown", input: 50, output: 5 },
		];
		const cost = runCost(lines, (l) => (l.model === "m" && l.input !== undefined ? 0.02 : null));
		assert.equal(cost.usd, 0.02);
		assert.equal(cost.unpriced, 1);
		assert.equal(cost.tokens.input, 150);
	});

	it("checks every case on both refs before the first paid run, and runs nothing when one fails", async () => {
		const ran: string[] = [];
		await assert.rejects(
			runJobs({
				jobs: [
					{ case: "a", ref: "base", run: 1 },
					{ case: "b", ref: "base", run: 1 },
				],
				budgetUsd: 1,
				check: async (job) => (job.case === "b" ? 'anchor "X": no concept has this name' : null),
				run: async (job) => {
					ran.push(job.case);
					return run(1);
				},
			}),
			/b on base: anchor "X"/,
		);
		assert.deepEqual(ran, []);
	});

	it("never puts the stored key or the auth file's text into the relay's answer", async () => {
		const { relay } = createRequire(import.meta.url)("../scripts/extraction-rig/relay.cjs") as {
			relay: (req: object, write: (s: string) => void) => Promise<void>;
		};
		const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rig-auth-")), "auth.json");
		const saved = process.env.LH_AUTH_FILE;
		const out: string[] = [];
		const ask = () => relay({ method: "POST", url: "https://api.anthropic.com/v1/messages", headers: {}, body: "{}" }, (s) => out.push(s));
		try {
			process.env.LH_AUTH_FILE = file;
			fs.writeFileSync(file, '{"ANTHROPIC_API_KEY": sk-ant-SECRET}');
			await ask();
			// Node's header check quotes a value with a line break or NUL in it.
			fs.writeFileSync(file, JSON.stringify({ ANTHROPIC_API_KEY: "sk-ant-SECRET\nz" }));
			await ask();
		} finally {
			process.env.LH_AUTH_FILE = saved;
		}
		assert.equal(out.length, 2);
		// JSON.parse quotes a stretch of the file ("sk-ant-SEC"...), so match the key's start.
		for (const answer of out) assert.doesNotMatch(answer, /sk-ant/);
		assert.match(out[1]!, /no usable Anthropic key/);
	});

	it("fails the pull when the sending side fails, even after the receiving side finished", async () => {
		await assert.rejects(pipe(["sh", ["-c", "exec 1>&-; sleep 0.3; exit 1"]], ["cat", []]), /exited 1/);
	});
});

describe("extraction rig: dropped connections and bad config", () => {
	it("refuses a container name in rig.env that is not a plain name", () => {
		const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rig-env-")), "rig.env");
		fs.writeFileSync(file, "RIG_SSH=user@host\nRIG_CONTAINER=app-1;reboot\n");
		assert.throws(() => loadRigEnv(file), /RIG_CONTAINER.*plain/);
	});

	it("refuses an empty section list, which would make an empty run that looks fine", () => {
		assert.throws(() => parseCases(JSON.stringify([{ name: "a", doc: "doc_aa", sections: [] }])), /cases.json: case "a": sections is empty/);
	});

	it("asks ssh to notice a dead connection, and kills ssh when the request is aborted", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rig-ssh-"));
		const argsFile = path.join(dir, "args");
		fs.writeFileSync(path.join(dir, "ssh"), `#!/bin/sh\necho "$@" > "${argsFile}"\nexec sleep 30\n`, { mode: 0o755 });
		const savedPath = process.env.PATH;
		process.env.PATH = `${dir}${path.delimiter}${savedPath}`;
		try {
			const controller = new AbortController();
			const fetchViaRelay = relayFetch(sshTransport({ ssh: "host", container: "app-1" }));
			const started = Date.now();
			const answer = fetchViaRelay("https://api.anthropic.com/v1/messages", { method: "POST", body: "{}", signal: controller.signal });
			while (!fs.existsSync(argsFile) && Date.now() - started < 5000) await new Promise((r) => setTimeout(r, 20));
			controller.abort();
			await assert.rejects(answer);
			assert.ok(Date.now() - started < 5000, "the aborted request settled at once");
			assert.match(fs.readFileSync(argsFile, "utf8"), /ServerAliveInterval=\d+ .*ServerAliveCountMax=\d+/);
		} finally {
			process.env.PATH = savedPath;
		}
	});
});
