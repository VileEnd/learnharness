/**
 * The surfaces that assumed a dark page (port of upstream's
 * tests/light-surfaces.test.tsx, 4117f212, plus the fork-only surfaces of
 * themes step 2): each now reads the theme tokens or the rendered mode.
 */

import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { confidenceRailStyle } from "../components/confidence-rail.tsx";
import { MERMAID_FONT_SIZE, NARROW_WIDTH, PELE_RENDER_OPTIONS, diagramFontSize, loadDiagram, renderMermaid } from "../components/mermaid-render.ts";
import { CLUSTER_LIGHTNESS } from "../components/graph-canvas.ts";
import { LhMark } from "../components/lh-mark.tsx";
import { CATEGORY_COLORS, CATEGORY_ORDER } from "../components/usage/charts.tsx";
import { themeColorFor } from "../components/settings/appearance.tsx";
import { LEARNER_DUE_RING, LEARNER_STATE_STYLES, learnerNodeStyle } from "../src/core";

describe("confidence rail", () => {
	it("sits on the page background, ticks in the text ink", () => {
		const style = confidenceRailStyle(50);
		assert.equal(style.backgroundColor, "var(--background)");
		const tick = "color-mix(in oklab, var(--foreground) 35%, transparent)";
		assert.ok(String(style.backgroundImage).includes(`linear-gradient(90deg, ${tick}, ${tick})`));
		assert.ok(!String(style.backgroundImage).includes("rgba(230,230,230"));
	});
});

describe("chat diagrams (pele)", () => {
	// The flowchart renderer and temml load on demand (mermaid-render.ts).
	before(() => loadDiagram('flowchart LR\nA["$$x$$"]'));

	it("body text is Mermaid's 16px: a base of 18 where pele draws the body at 7/8, 16 where labels are the base", () => {
		for (const chart of ["sequenceDiagram\nA->>B: hi", "classDiagram\nclass A", 'pie\n"a" : 1', "gantt\ntitle T"]) {
			assert.equal(diagramFontSize(chart), 18, chart);
			assert.equal(Math.round(diagramFontSize(chart) * 0.875), MERMAID_FONT_SIZE);
		}
		for (const chart of ["flowchart TD\nA --> B", "stateDiagram-v2\n[*] --> A", "not a diagram"]) assert.equal(diagramFontSize(chart), MERMAID_FONT_SIZE, chart);
	});

	it("TeX labels typeset at display size (\\displaystyle), still inline <math>", () => {
		const svg = renderMermaid('flowchart LR\nA["$$\\frac{a}{b}$$"]').svg ?? "";
		assert.match(svg, /<mstyle[^>]*displaystyle="true"[^>]*>\s*<mfrac/);
		assert.ok(!svg.includes('display="block"'));
	});

	it("a wide left-to-right flowchart turns top-to-bottom only in a narrow column", () => {
		const wide = "flowchart LR\nA[Collect the raw observations] --> B[Normalise every unit] --> C[Fit the model] --> D[Check the posterior] --> E[Report the effects]";
		const size = (maxWidth?: number) => {
			const m = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(renderMermaid(wide, undefined, undefined, maxWidth).svg ?? "");
			return { w: Number(m?.[1]), h: Number(m?.[2]) };
		};
		const natural = size();
		assert.ok(natural.w > natural.h, "natural layout is wide");
		assert.deepEqual(size(NARROW_WIDTH + 200), natural, "a desktop column keeps the natural layout");
		const phone = size(340);
		assert.ok(phone.h > phone.w, "a phone column gets the tall layout");
	});

	it("pins base fontSize, disabled external links/images, Temml trust/XSS safety, and house --pele-* tokens", () => {
		assert.equal(PELE_RENDER_OPTIONS.fontSize, MERMAID_FONT_SIZE);
		assert.equal(PELE_RENDER_OPTIONS.images, false);
		assert.equal(PELE_RENDER_OPTIONS.links, false);
		const inlineMath = renderMermaid('flowchart LR\nA["$$x^2$$"]');
		assert.equal(inlineMath.error, null);
		assert.ok(inlineMath.svg?.includes('xmlns="http://www.w3.org/1998/Math/MathML"'), "emits XML-namespaced MathML");
		assert.ok(!inlineMath.svg?.includes('display="block"'), "labels stay inline (displayMode: false)");
		// Temml's real isTrusted gates: \includegraphics and \style (both succeed if trust: true).
		const blockedImg = renderMermaid('flowchart LR\nA["$$\\includegraphics{https://example.invalid/x.png}$$"]');
		assert.equal(blockedImg.error, null);
		assert.ok(!blockedImg.svg?.includes("<img"), "trust: false rejects \\includegraphics");
		assert.ok(!blockedImg.svg?.includes('class="pele-math"'), "untrusted \\includegraphics falls back cleanly");
		const blockedStyle = renderMermaid('flowchart LR\nA["$$\\style{color:red}{x}$$"]');
		assert.equal(blockedStyle.error, null);
		assert.ok(!blockedStyle.svg?.includes('class="pele-math"'), "trust: false rejects \\style");
		const xssAttempt = renderMermaid('flowchart LR\nA["$$\\text{</math><script>alert(1)</script>}$$"]');
		assert.equal(xssAttempt.error, null);
		assert.ok(!xssAttempt.svg?.includes("<script"), "script tag inside \\text is escaped");
		// Diagram links and HTML in labels never become live markup.
		const linked = renderMermaid('flowchart LR\nA["<img src=x onerror=alert(1)>"] --> B\nclick B "javascript:alert(1)"');
		assert.equal(linked.error, null);
		assert.ok(!/<img|onerror=|javascript:|<a\b/i.test(linked.svg ?? ""), "no live image, handler or link");
		const css = readFileSync("app/globals.css", "utf8");
		assert.ok(css.includes("--pele-font: var(--font-prose);"), "globals.css binds --pele-font to reading font");
		assert.ok(css.includes(".pele-math math {"), "globals.css scopes MathML rules under .pele-math");
		assert.ok(css.includes("[data-streamdown=\"mermaid\"] svg.pele {"), "globals.css scales svg.pele to its em holder");
		for (const token of ["--pele-bg:", "--pele-fg:", "--pele-line:", "--pele-surface:", "--pele-border:", "--pele-accent:"]) {
			assert.ok(css.includes(token), `globals.css defines ${token}`);
		}
	});
});

describe("graph clusters", () => {
	it("dark keeps today's lightness; light darkens rings and labels", () => {
		assert.deepEqual(CLUSTER_LIGHTNESS.dark, { ring: 60, label: 78 });
		assert.ok(CLUSTER_LIGHTNESS.light.ring < CLUSTER_LIGHTNESS.dark.ring);
		assert.ok(CLUSTER_LIGHTNESS.light.label < CLUSTER_LIGHTNESS.dark.label);
	});
});

describe("strong line ink (white in Default, the text colour in Ivory)", () => {
	it("LH mark: the ring follows the token; the spiral gray stays", () => {
		const html = renderToStaticMarkup(<LhMark />);
		assert.equal((html.match(/fill:var\(--lh-line-strong\)/g) ?? []).length, 2);
		assert.ok(!html.includes("#fff"));
		assert.ok(html.includes("rgb(148,148,148)"));
	});

	// The plan map and the markdown callout: tests/render-plan-block.test.tsx
	// and tests/render-md-blocks.test.tsx pin stroke-line-strong / border-line-strong.
});

describe("learner colours are theme tokens", () => {
	it("every state and the due ring is a CSS variable the theme sets", () => {
		for (const s of Object.values(LEARNER_STATE_STYLES)) assert.equal(s.color, `var(${s.cssVar})`);
		assert.equal(LEARNER_DUE_RING.color, "var(--lh-learner-due)");
	});

	it("the canvases resolve the variable to a colour; the DOM keeps the variable", () => {
		const resolve = (v: string) => `hex(${v})`;
		assert.deepEqual(learnerNodeStyle({ state: "shaky", due: true }, resolve), { color: "hex(--lh-learner-shaky)", due: true });
		assert.deepEqual(learnerNodeStyle(undefined), { color: "var(--lh-learner-unchecked)", due: false });
	});
});

describe("usage charts", () => {
	it("one validated set per mode, same hue order, the light set darker", () => {
		const lum = (hex: string) => {
			const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
			return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
		};
		for (const c of CATEGORY_ORDER) {
			assert.ok(lum(CATEGORY_COLORS.light[c]) < lum(CATEGORY_COLORS.dark[c]), c);
		}
		assert.equal(CATEGORY_COLORS.dark.teaching, "#3987e5", "the dark set is unchanged");
	});
});

describe("browser chrome", () => {
	it("each theme-color meta takes the colour of its media query, or of the mode on screen", () => {
		const chrome = { light: "#faf9f5", dark: "#141414" };
		assert.equal(themeColorFor("(prefers-color-scheme: light)", chrome, "dark"), "#faf9f5");
		assert.equal(themeColorFor("(prefers-color-scheme: dark)", chrome, "light"), "#141414");
		assert.equal(themeColorFor("", chrome, "light"), "#faf9f5");
	});
});
