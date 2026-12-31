/**
 * Tests for the section parsers (settings-storage wave, 2026-09-19):
 * src/server/settings-body.ts — general/agent/appearance/graph strictness.
 * Same discipline as parseSettingsBody (its tests live in
 * default-settings.test.ts): every known field is strict (bad type/shape
 * → 400-style error, never a silent clamp), unknown keys drop, absent
 * fields mean absent overrides. Pure — no fs.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	parseAgentSettingsBody,
	parseModelsSettingsBody,
	parseAppearanceSettingsBody,
	STALE_APPEARANCE_ERROR,
	parseGeneralSettingsBody,
	parseCompactionSettingsBody,
	parseGraphSettingsBody,
	parseLearningSettingsBody,
	SETTINGS_SECTIONS,
} from "../src/server/settings-body.ts";

describe("parseGeneralSettingsBody", () => {
	it("parses {} and drops unknown keys such as the retired autoUpdate", () => {
		const empty = parseGeneralSettingsBody({ autoUpdate: true });
		assert.ok(empty.ok);
		assert.deepEqual(empty.settings, {});
	});

	it("rejects non-objects", () => {
		assert.equal(parseGeneralSettingsBody("x").ok, false);
	});
});

describe("parseAgentSettingsBody", () => {
	it("models: valid roles with model pair and/or thinkingLevel; unknown role is a 400 with the list", () => {
		const r = parseAgentSettingsBody({
			models: {
				researcher: { model: { provider: "openrouter", id: "qwen/qwen3.8-flash" } },
				auditor: { thinkingLevel: "high" },
			},
		});
		assert.ok(r.ok);
		assert.deepEqual(r.settings.models, {
			researcher: { model: { provider: "openrouter", id: "qwen/qwen3.8-flash" } },
			auditor: { thinkingLevel: "high" },
		});
		const bad = parseAgentSettingsBody({ models: { teacher: {} } });
		assert.equal(bad.ok, false);
		if (!bad.ok) assert.match(bad.error, /unknown role "teacher" \(supported: researcher, demoBuilder, visualMaker, extractor, auditor, describer, transcriber\)/);
		const malformed = parseAgentSettingsBody({ models: { researcher: { model: { provider: 1, id: "x" } } } });
		assert.equal(malformed.ok, false);
	});

	it("tools and prompts: boolean maps; non-boolean values are 400s", () => {
		const r = parseAgentSettingsBody({ tools: { research: false }, prompts: { "system-prompt.md": true } });
		assert.ok(r.ok);
		assert.deepEqual(r.settings.tools, { research: false });
		assert.deepEqual(r.settings.prompts, { "system-prompt.md": true });
		assert.equal(parseAgentSettingsBody({ tools: { quiz: "no" } }).ok, false);
		assert.equal(parseAgentSettingsBody({ prompts: { "x.md": 1 } }).ok, false);
		// switch validity (segment membership, file presence) is the ROUTE's
		// cross-validation — the parser only sees shapes.
	});

	it("search: engine pin is tavily|brave|exa; anything else is a 400 (search wave, 2026-09-20)", () => {
		const ok = parseAgentSettingsBody({ search: { engine: "tavily" } });
		assert.ok(ok.ok);
		assert.deepEqual(ok.settings.search, { engine: "tavily" });
		const exa = parseAgentSettingsBody({ search: { engine: "exa" } });
		assert.ok(exa.ok);
		assert.deepEqual(exa.settings.search, { engine: "exa" });
		const clear = parseAgentSettingsBody({ search: {} });
		assert.ok(clear.ok);
		assert.equal(clear.settings.search, undefined, "absent engine = back to auto-detect");
		const bad = parseAgentSettingsBody({ search: { engine: "google" } });
		assert.ok(!bad.ok);
		assert.match(bad.error, /search\.engine must be one of "tavily", "brave", "exa"/);
		assert.equal(parseAgentSettingsBody({ search: "tavily" }).ok, false, "search must be an object");
		assert.equal(parseAgentSettingsBody({ search: { engine: 1 } }).ok, false);
	});

	it("graphTools: strict object subsection, enabled boolean when present — wave 7, 2026-09-23", () => {
		const off = parseAgentSettingsBody({ graphTools: { enabled: false } });
		assert.ok(off.ok);
		assert.deepEqual(off.settings.graphTools, { enabled: false });
		const bare = parseAgentSettingsBody({ graphTools: {} });
		assert.ok(bare.ok);
		assert.deepEqual(bare.settings.graphTools, {}, "explicit subsection with no key = the default ON");
		assert.equal(parseAgentSettingsBody({ graphTools: "off" }).ok, false, "graphTools must be an object");
		assert.equal(parseAgentSettingsBody({ graphTools: { enabled: "yes" } }).ok, false, "enabled must be a boolean");
		assert.equal(parseAgentSettingsBody({ graphTools: null }).ok, false);
	});

	it("an empty {} agent section parses to {} (replace-whole clear)", () => {
		const r = parseAgentSettingsBody({});
		assert.ok(r.ok);
		assert.deepEqual(r.settings, {});
	});
});

describe("parseAppearanceSettingsBody", () => {
	it("parses every field; hex-or-null colors; clamps happen at sanitize, rejects here", () => {
		const r = parseAppearanceSettingsBody({
			theme: "system",
			colors: { default: { background: "#ffffff", accent: "#123456" }, ivory: { text: null, bold: "#ff8800" } },
			fontFamily: "Some Font",
			proseFontSize: 20,
			sessionNameSerif: false,
			mdRendering: { headingWeight: 700 },
		});
		assert.ok(r.ok);
		assert.deepEqual(r.settings, {
			theme: "system",
			colors: { default: { background: "#ffffff", accent: "#123456" }, ivory: { text: null, bold: "#ff8800" } },
			fontFamily: "Some Font",
			proseFontSize: 20,
			sessionNameSerif: false,
			mdRendering: { headingWeight: 700 },
		});
	});

	it("rejects bad enums, ranges, and colors — with specific messages, never clamps", () => {
		const cases: unknown[] = [
			{ theme: "sepia" },
			{ theme: "catppuccin-mocha" },
			{ colors: "red" },
			{ colors: { accent: "#123456" } },
			{ colors: { ivory: "x" } },
			{ colors: { default: { accent: "red" } } },
			{ fontFamily: "" },
			{ fontFamily: 12 },
			{ proseFontSize: 30 },
			{ proseFontSize: 64.5 },
			{ sessionNameSerif: 1 },
			{ mdRendering: { headingWeight: 1000 } },
		];
		for (const body of cases) {
			assert.equal(parseAppearanceSettingsBody(body).ok, false, JSON.stringify(body));
		}
		// boundary values that MUST pass: 12 and 24, 100 and 900, #fff
		assert.ok(parseAppearanceSettingsBody({ proseFontSize: 12 }));
		assert.ok(parseAppearanceSettingsBody({ proseFontSize: 24 }));
		assert.ok(parseAppearanceSettingsBody({ mdRendering: { headingWeight: 100 } }));
		assert.ok(parseAppearanceSettingsBody({ mdRendering: { headingWeight: 900 } }));
		assert.ok(parseAppearanceSettingsBody({ colors: { default: { background: "#abc" } } }).ok);
		// A v1-shaped body (a page loaded before themes) is refused with a reload hint, never half-saved.
		for (const stale of [{ background: "#000000" }, { mode: "dark" }, { mdRendering: { boldColor: "#ffffff" } }, { proseFontSize: 18, mdRendering: { italicColor: null } }]) {
			assert.deepEqual(parseAppearanceSettingsBody(stale), { ok: false, error: STALE_APPEARANCE_ERROR }, JSON.stringify(stale));
		}
		assert.match(STALE_APPEARANCE_ERROR, /reload/);
		// A newer build's theme id rides along verbatim (the record's unknown-keys rule).
		assert.deepEqual(parseAppearanceSettingsBody({ colors: { sepia: { accent: "#123456", glow: 1 } } }), { ok: true, settings: { colors: { sepia: { accent: "#123456", glow: 1 } } } });
		// null = "the theme's colour" — explicit, valid
		assert.ok(parseAppearanceSettingsBody({ colors: { default: { background: null } }, fontFamily: null }).ok);
	});

	it("rejects non-object bodies and non-object mdRendering", () => {
		assert.equal(parseAppearanceSettingsBody([1]).ok, false);
		assert.equal(parseAppearanceSettingsBody({ mdRendering: "big" }).ok, false);
	});
});

describe("parseGraphSettingsBody", () => {
	it("parses the collapsed section replace-whole (wave 7: the master switch ONLY)", () => {
		const r = parseGraphSettingsBody({ enabled: false });
		assert.ok(r.ok);
		assert.deepEqual(r.settings, { enabled: false });
		assert.equal(parseGraphSettingsBody({}).ok, true);
	});

	it("rejects non-boolean switches and unknown bodies", () => {
		assert.equal(parseGraphSettingsBody({ enabled: "off" }).ok, false);
		assert.equal(parseGraphSettingsBody("nope").ok, false);
	});

	it("rendering (2026-10-06): boolean display switch — replace-whole like every sibling", () => {
		const off = parseGraphSettingsBody({ enabled: true, rendering: false });
		assert.ok(off.ok);
		assert.deepEqual(off.settings, { enabled: true, rendering: false });
		// absent = unset (factory ON at resolution)
		const absent = parseGraphSettingsBody({ enabled: true });
		assert.ok(absent.ok);
		assert.deepEqual(absent.settings, { enabled: true });
		assert.equal(parseGraphSettingsBody({ rendering: "off" }).ok, false, "rendering must be a boolean");
	});

	it("extractionChunkTokens: whole tokens ≥ the 500 floor (extraction-UX redesign, 2026-09-24)", () => {
		const ok = parseGraphSettingsBody({ enabled: true, extractionChunkTokens: 2048 });
		assert.ok(ok.ok);
		assert.deepEqual(ok.settings, { enabled: true, extractionChunkTokens: 2048 });
		// absent = unset — replace-whole keeps the factory default at resolution
		const absent = parseGraphSettingsBody({ enabled: true });
		assert.ok(absent.ok);
		assert.deepEqual(absent.settings, { enabled: true });
		// fractions floor to whole tokens
		const fraction = parseGraphSettingsBody({ extractionChunkTokens: 1024.9 });
		assert.ok(fraction.ok);
		assert.equal(fraction.settings.extractionChunkTokens, 1024);
		// below the cost floor: 400 with the floor named (penny-batches)
		const tiny = parseGraphSettingsBody({ extractionChunkTokens: 100 });
		assert.equal(tiny.ok, false, "below-floor rejected");
		assert.match(tiny.ok === false ? tiny.error : "", /at least 500/);
		// junk shapes: 400
		assert.equal(parseGraphSettingsBody({ extractionChunkTokens: "4096" }).ok, false);
		assert.equal(parseGraphSettingsBody({ extractionChunkTokens: NaN }).ok, false);
		assert.equal(parseGraphSettingsBody({ extractionChunkTokens: null }).ok, false);
	});

	it("extractionDigestTokens: whole tokens ≥ the 500 floor (audit B4, 2026-11-12)", () => {
		const ok = parseGraphSettingsBody({ enabled: true, extractionDigestTokens: 6000.5 });
		assert.ok(ok.ok);
		assert.deepEqual(ok.settings, { enabled: true, extractionDigestTokens: 6000 });
		const tiny = parseGraphSettingsBody({ extractionDigestTokens: 100 });
		assert.equal(tiny.ok, false, "below-floor rejected");
		assert.match(tiny.ok === false ? tiny.error : "", /extractionDigestTokens must be at least 500/);
		assert.equal(parseGraphSettingsBody({ extractionDigestTokens: "4000" }).ok, false);
		assert.equal(parseGraphSettingsBody({ extractionDigestTokens: null }).ok, false);
	});

	it("the dead wave-6 rungs in a body are ignored — the section collapses on write", () => {
		// Old clients may still send {embedding: true, embeddingModel: …};
		// the parser reads ONLY the master switch — the dead keys are not
		// an error, they are just not part of the section anymore.
		const r = parseGraphSettingsBody({ enabled: false, clustering: true, labeling: true });
		assert.ok(r.ok);
		assert.deepEqual(r.settings, { enabled: false });
	});
});

describe("parseCompactionSettingsBody (owner round 14)", () => {
	it("parses a threshold; absent = the empty section (factory default at resolution)", () => {
		const r = parseCompactionSettingsBody({ thresholdTokens: 120000 });
		assert.ok(r.ok);
		assert.deepEqual(r.settings, { thresholdTokens: 120000 });
		const none = parseCompactionSettingsBody({});
		assert.ok(none.ok);
		assert.deepEqual(none.settings, {});
	});
	it("floors to integers", () => {
		const r = parseCompactionSettingsBody({ thresholdTokens: 120000.9 });
		assert.ok(r.ok);
		assert.equal(r.settings.thresholdTokens, 120000);
	});
	it("rejects below the 32k floor with the anti-churn rationale", () => {
		const r = parseCompactionSettingsBody({ thresholdTokens: 20_000 });
		assert.ok(!r.ok);
		assert.match(r.error ?? "", /at least 32000/);
		assert.match(r.error ?? "", /churn/);
	});
	it("rejects non-numbers", () => {
		const r = parseCompactionSettingsBody({ thresholdTokens: "big" });
		assert.ok(!r.ok);
		assert.match(r.error ?? "", /must be a number/);
	});
});

describe("compaction in a stored record", () => {
	it("is sanitised with or without a graph section", async () => {
		const { sanitizeUserSettings } = await import("../src/core/settings.ts");
		const { resolveSettings } = await import("../src/core/settings-resolution.ts");
		for (const extra of [{}, { graph: {} }]) {
			const record = sanitizeUserSettings({ version: 1, compaction: { thresholdTokens: 5 }, ...extra });
			assert.equal(resolveSettings(record).compaction.thresholdTokens, 32_000, JSON.stringify(extra));
		}
		assert.deepEqual(sanitizeUserSettings({ version: 1, compaction: { thresholdTokens: "big" } })?.compaction, {});
	});
});

describe("parseLearningSettingsBody", () => {
	const logic = { id: "m1", name: "Logic", documents: ["d2", "d1"], active: true, examDate: "2027-02-27" };

	it("keeps modules and document order; trims names and drops repeated documents", () => {
		const r = parseLearningSettingsBody({ modules: [{ ...logic, name: " Logic ", documents: ["d2", "d1", "d2"] }] });
		assert.ok(r.ok);
		assert.deepEqual(r.settings, { modules: [logic] });
	});

	it("refuses a blank name, a repeated id and wrong types", () => {
		for (const modules of [
			"x",
			[{ ...logic, name: " " }],
			[logic, { ...logic, name: "Algebra" }],
			[{ ...logic, documents: [1] }],
			[{ ...logic, active: "yes" }],
			[{ ...logic, examDate: "2027-02-30" }],
			[{ ...logic, examDate: "27.02.2027" }],
		]) {
			assert.equal(parseLearningSettingsBody({ modules }).ok, false, JSON.stringify(modules));
		}
	});
});

describe("SETTINGS_SECTIONS (the route's section map)", () => {
	it("maps exactly the ten record sections", () => {
		// compaction joined (owner round 14): its own section PUT — the
		// threshold is engine behavior, not an agent-section key. documents
		// joined with the document search (PR I): the embedding model. learning
		// holds the modules the Continue button picks its units from.
		assert.deepEqual(
			Object.keys(SETTINGS_SECTIONS),
			["general", "chat", "agent", "appearance", "graph", "compaction", "documents", "learning", "models", "dictation"],
		);
	});
});

describe("parseModelsSettingsBody (model slots wave, 2026-09-20)", () => {
	it("parses the three slot tiers — model required, level rides (BYOK, owner 2026-09-22)", () => {
		const r = parseModelsSettingsBody({
			strong: { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } },
			cheap: { model: { provider: "zai", id: "glm-5.3-flash" }, thinkingLevel: "high" },
			vision: { model: { provider: "zai", id: "glm-5.3-flash" }, thinkingLevel: "low" },
		});
		assert.ok(r.ok);
		assert.deepEqual(r.settings, {
			strong: { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } },
			cheap: { model: { provider: "zai", id: "glm-5.3-flash" }, thinkingLevel: "high" },
			vision: { model: { provider: "zai", id: "glm-5.3-flash" }, thinkingLevel: "low" },
		});
		// a thinkingLevel WITHOUT a model can never run (no factory floor)
		const levelOnly = parseModelsSettingsBody({ cheap: { thinkingLevel: "high" } });
		assert.equal(levelOnly.ok, false);
		if (!levelOnly.ok) {
			assert.match(levelOnly.error, /slot "cheap" must set a model/);
		}
	});

	it("{} is the legal clear-slots write", () => {
		const r = parseModelsSettingsBody({});
		assert.ok(r.ok);
		assert.deepEqual(r.settings, {});
	});

	it("unknown slots are 400s with the supported list", () => {
		const bad = parseModelsSettingsBody({ mega: { thinkingLevel: "high" } });
		assert.equal(bad.ok, false);
		if (!bad.ok) assert.match(bad.error, /unknown slot "mega" \(supported: strong, cheap, vision\)/);
	});

	it("a legacy canvas slot is dropped, not rejected", () => {
		const r = parseModelsSettingsBody({ strong: { model: { provider: "openrouter", id: "qwen/qwen3.8-flash" } }, canvas: { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } } });
		assert.equal(r.ok, true);
		assert.deepEqual(Object.keys(r.ok ? r.settings : {}), ["strong"]);
	});

	it("a present-but-empty slot object is rejected (absent slot = unset)", () => {
		const bad = parseModelsSettingsBody({ strong: {} });
		assert.equal(bad.ok, false);
		if (!bad.ok) assert.match(bad.error, /slot "strong" must set a model/);
	});

	it("malformed slot shapes are 400s", () => {
		assert.equal(parseModelsSettingsBody({ cheap: { model: { provider: "x" } } }).ok, false);
		assert.equal(parseModelsSettingsBody({ vision: { thinkingLevel: 7 } }).ok, false);
		assert.equal(parseModelsSettingsBody("nope").ok, false);
	});
});
