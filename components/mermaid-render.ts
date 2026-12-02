/**
 * The app's ONE chat-diagram renderer: renders `mermaid` fences into SVG with
 * `pele` (Obsidian's MIT renderer, ported from upstream bd74d9d4) for both the
 * inline block (components/md-blocks.tsx) and the session-scoped focus overlay
 * (components/session-overlay.tsx). This replaced mermaid + @streamdown/mermaid.
 *
 * Usage: `diagramReady(chart)` says whether the code this chart needs is
 * loaded; if not, `await loadDiagram(chart)` first. Then
 * `renderMermaid(chart, fontFamily?, idPrefix?)` renders synchronously and
 * returns `{ svg, error: null }` or `{ svg: null, error }`. Colors and fonts
 * bind to `--pele-*` CSS custom properties (app/globals.css), so a theme or
 * light/dark change applies without re-rendering. TeX math in `$$...$$`
 * labels compiles to MathML Core via `temml` (the only file that imports it;
 * styled under `.pele-math` in app/globals.css).
 *
 * Loading (fork rule: the diagram renderer stays out of the first load, as
 * mermaid did): pele's `lazy` entry is a small core; each diagram type's
 * renderer and temml are fetched on first use, then cached for the session.
 *
 * Limits:
 * - Remote images, diagram links, and untrusted TeX commands (`\includegraphics`,
 *   `\style`, `\class`, `\id`, `\data`) are disabled (`images: false`,
 *   `links: false`, `trust: false`); `%%{init}%%` theme directives are
 *   ignored in favor of house tokens.
 * - TeX math compiles with `displayMode: false` (display-only AMS
 *   environments, `\tag`, and `\label` stay disabled) but under
 *   `\displaystyle`, so fractions and limits are full size as in Mermaid,
 *   and `maxSize: [25, 300]` (caps `\rule` dimensions). Pele matches `/\$\$(.+?)\$\$/g`, so paired `$$`
 *   in plain labels (e.g. currency) is treated as TeX.
 * - TeX math renders inside SVG `<foreignObject>` using OS OpenType MATH fonts
 *   (not portable to standalone SVG rasterizers such as resvg).
 * - Without a `fontFamily` (server, tests) a fixed pure text measurer and a
 *   structural MathML estimator are used; in the browser text is measured
 *   with Canvas and math with a temporary hidden DOM probe removed in
 *   `finally` (no global mutable state beyond the loaded modules).
 * - Invalid or untrusted TeX falls back cleanly to literal `$$...$$` text.
 */

import { detectType, load, registered, render, type MathMarkup, type TextMeasurer } from "pele/lazy";
import type Temml from "temml";

/** The reference text size (px): a chart's text drawn at this size shows at
 *  the session's reading size, because the em display-width cap
 *  (md-blocks.tsx) divides the chart's natural width by it. */
export const MERMAID_FONT_SIZE = 16;

/** Diagram types whose body text (messages, members, legends, axis and task
 *  labels) pele draws at 7/8 of its base size, keeping the base for titles
 *  and headers. These get a base of 18, so the body text is 16 like
 *  Mermaid's (Math.round(18 * 0.875) = 16) and follows the reading size; the
 *  other types (flowchart, state, ER, mindmap, timeline…) draw their labels
 *  at the base, so they keep 16. */
const BODY_SMALLER_TYPES: ReadonlySet<string> = new Set([
	"sequence", "class", "pie", "gantt", "gitGraph", "journey", "xychart", "quadrantChart",
]);

/** The pele `fontSize` for a chart: see BODY_SMALLER_TYPES. Pure. */
export function diagramFontSize(chart: string): number {
	const type = typeOf(chart);
	return type !== null && BODY_SMALLER_TYPES.has(type) ? 18 : MERMAID_FONT_SIZE;
}

/** Below this available width (in chart px at the reference size) a wide
 *  chart may flip direction (pele's autoDirection: a left-to-right flowchart
 *  becomes top-to-bottom on a phone). Wider columns pass no maxWidth, so a
 *  desktop layout is exactly pele's natural one. Pele's own breakpoint. */
export const NARROW_WIDTH = 640;

/** Fixed render options pinned by the host: falls back to `sans-serif` before
 *  mount (callers pass the live prose stack after mount), uses the 16px prose
 *  baseline size, and disables external images and clickable diagram links. */
export const PELE_RENDER_OPTIONS = {
	fontFamily: "sans-serif",
	fontSize: MERMAID_FONT_SIZE,
	images: false,
	links: false,
} as const;

/** Labels typeset at display size: \displaystyle, not Temml's displayMode
 *  (a block <math> with display-only environments). Exported for tests. */
export const labelTex = (tex: string) => `\\displaystyle ${tex}`;

const TEMML_OPTIONS = {
	displayMode: false,
	xml: true,
	wrap: "none",
	trust: false,
	throwOnError: true,
	maxSize: [25, 300] as [number, number],
} as const;

/** Fixed pure measurer used when `fontFamily` is undefined (server, tests). */
const SSR_MEASURER: TextMeasurer = {
	width: (text: string, size: number) => Array.from(text).length * size * 0.55,
};

export type DiagramRenderResult = { svg: string; error: null } | { svg: null; error: string };

// ── on-demand code: the diagram type's renderer, and temml for TeX labels ──

let temml: typeof Temml | null = null;
let temmlPromise: Promise<typeof Temml> | null = null;

const hasMath = (chart: string) => /\$\$(.+?)\$\$/s.test(chart);

function typeOf(chart: string) {
	try {
		return detectType(chart);
	} catch {
		return null;
	}
}

/** Whether `renderMermaid(chart)` can run now: the chart's diagram type is
 *  loaded (an unknown type is "ready" — it renders straight to its parse
 *  error) and, for a chart with `$$` labels, temml is loaded. */
export function diagramReady(chart: string): boolean {
	const type = typeOf(chart);
	return (type === null || registered(type)) && (temml !== null || !hasMath(chart));
}

/** Load what `chart` needs (see diagramReady). Rejects when a chunk fails to
 *  load (offline); a later call retries. */
export async function loadDiagram(chart: string): Promise<void> {
	const math = hasMath(chart);
	if (math && !temmlPromise) {
		temmlPromise = import("temml").then(
			(m) => (temml = m.default),
			(e: unknown) => {
				temmlPromise = null;
				throw e;
			},
		);
	}
	await Promise.all([load(typeOf(chart)), math ? temmlPromise : null]);
}

/** globals.css sets `.pele-math math` to KaTeX's 1.21em; the estimate
 *  (no DOM to measure) assumes the same. */
const MATH_SCALE = 1.21;

function estimateMathSize(mathml: string, textSize: number): { width: number; height: number } {
	const size = textSize * MATH_SCALE;
	const visible = Array.from(mathml.replace(/<[^>]+>/g, "").trim()).length;
	const rows = (mathml.match(/<mtr\b/g) ?? []).length;
	const cells = (mathml.match(/<mtd\b/g) ?? []).length;
	const fracs = (mathml.match(/<mfrac\b/g) ?? []).length;
	const hasScripts = /<(?:msup|msub|msubsup|mover|munder|munderover|msqrt|mroot)\b/.test(mathml);

	let width: number;
	if (rows > 1) {
		const cols = Math.max(1, Math.ceil(cells / rows));
		const perRow = Math.max(cols, visible / rows);
		width = Math.ceil(perRow * size * 0.62 + cols * size * 0.45) + 8;
	} else {
		const effectiveChars = Math.max(1, visible - fracs * 0.6);
		width = Math.ceil(Math.max(size * 0.8, effectiveChars * size * 0.62)) + 4;
	}

	let height: number;
	if (rows > 1) height = Math.ceil(rows * size * 1.25) + 4;
	else if (fracs > 0) height = Math.ceil(size * 1.85) + 4;
	else if (hasScripts) height = Math.ceil(size * 1.35) + 4;
	else height = Math.ceil(size * 1.15) + 4;

	return { width, height };
}

function measureWithProbe(probe: HTMLDivElement, mathml: string, size: number): { width: number; height: number } | null {
	try {
		probe.style.fontSize = `${size}px`;
		probe.innerHTML = mathml;
		const rect = (probe.firstElementChild ?? probe).getBoundingClientRect();
		if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0) {
			return null;
		}
		return { width: Math.ceil(rect.width) + 2, height: Math.ceil(rect.height) + 2 };
	} catch {
		return null;
	} finally {
		probe.textContent = "";
	}
}

function sanitizeIdPrefix(prefix?: string): string | undefined {
	if (!prefix) return undefined;
	const clean = prefix.replace(/[^A-Za-z0-9_-]+/g, "_");
	return clean || undefined;
}

/** Resolve the computed CSS prose font stack in the browser so pele measures
 *  the same font CSS draws (`var(--font-prose)`), preventing box overflow on
 *  non-default or monospace reading fonts. Pass the chart's own container
 *  element so unrelated `.lh-prose` elements elsewhere cannot skew it.
 *  Returns undefined on the server. */
export function resolvedChartFont(el?: Element | null): string | undefined {
	if (typeof document === "undefined" || typeof getComputedStyle !== "function") return undefined;
	const target = el ?? document.querySelector(".lh-prose");
	if (target) return getComputedStyle(target).fontFamily || undefined;
	const probe = document.createElement("span");
	probe.className = "lh-prose";
	probe.style.display = "none";
	document.body?.appendChild(probe);
	const family = getComputedStyle(probe).fontFamily || undefined;
	probe.remove();
	return family;
}

/** Synchronously render one Mermaid-syntax chart source to an SVG string.
 *  Call after `loadDiagram(chart)` (see diagramReady): a type not loaded yet
 *  reports as an error, and TeX labels stay literal while temml is absent.
 *  `maxWidth` is the column's width in chart px at the reference size; it
 *  matters only below NARROW_WIDTH. */
export function renderMermaid(chart: string, fontFamily?: string, idPrefix?: string, maxWidth?: number): DiagramRenderResult {
	let probe: HTMLDivElement | null = null;
	try {
		const canMeasure = Boolean(fontFamily) && typeof document !== "undefined" && Boolean(document.body);
		const tml = temml;
		const math = (tex: string, size: number): MathMarkup | null => {
			if (!tml) return null;
			let html: string;
			try {
				html = tml.renderToString(labelTex(tex), TEMML_OPTIONS);
			} catch {
				return null;
			}
			if (!html.includes("<math")) return null;
			if (canMeasure) {
				if (!probe) {
					probe = document.createElement("div");
					probe.className = "pele-math";
					probe.setAttribute("aria-hidden", "true");
					probe.style.cssText =
						"position:fixed;left:-9999px;top:0;visibility:hidden;pointer-events:none;display:inline-block;line-height:normal;white-space:nowrap;";
					document.body.appendChild(probe);
				}
				const measured = measureWithProbe(probe, html, size);
				if (measured) return { html, ...measured };
			}
			return { html, ...estimateMathSize(html, size) };
		};
		const safePrefix = sanitizeIdPrefix(idPrefix);
		const options = {
			...PELE_RENDER_OPTIONS,
			fontSize: diagramFontSize(chart),
			math,
			...(fontFamily ? { fontFamily } : { measurer: SSR_MEASURER }),
			...(safePrefix ? { idPrefix: safePrefix } : {}),
			// Only a narrow column passes a width (see NARROW_WIDTH).
			...(maxWidth !== undefined && maxWidth > 0 && maxWidth < NARROW_WIDTH ? { maxWidth, autoDirection: true } : {}),
		};
		const { svg } = render(chart, options);
		return { svg, error: null };
	} catch (error) {
		return { svg: null, error: error instanceof Error ? error.message : String(error) };
	} finally {
		(probe as HTMLDivElement | null)?.remove();
	}
}
