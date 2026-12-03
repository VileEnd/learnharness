"use client";

/**
 * The hand-rolled single-canvas graph renderer (decided 2026-09-13 after
 * the research pass — docs/research/graph-rendering.md, Option B).
 *
 * Replaces sigma.js. Why: sigma gave us WebGL node/edge rendering,
 * picking, and a camera, but our cluster regions had to live on foreign
 * canvases injected next to its private DOM stack, drawn from a separate
 * event loop — so hulls lagged behind nodes during pan, raced sigma's
 * canvas sizing on renderer rebuilds, and every camera event re-rasterized
 * the full hull canvas (GPU spikes + audible coil whine). At our scale
 * (338 → low thousands of nodes) one Canvas 2D is comfortably inside
 * 60fps territory, and a single loop makes the desync class of bugs
 * structurally impossible.
 *
 * Architecture (the canonical pattern — browser.engineering, MDN
 * "Optimizing canvas", web.dev canvas performance):
 *   - The renderer is a DUMB DRAW FUNCTION over plain data: nodes with
 *     world-space positions, edges, clusters, colors, settings. Layout
 *     (forceAtlas2) and filtering happen OUTSIDE, in the React component;
 *     this module never computes a position.
 *   - ONE canvas, ONE requestAnimationFrame loop with a dirty flag. Input
 *     and DOM events only mutate state and mark dirty; the loop draws at
 *     most once per frame with every layer under the same camera —
 *     hull fills → hull strokes → edges → nodes → region labels → node
 *     labels → hover. Nothing can ever lag anything else.
 *   - Camera: d3-zoom supplies the verified pan / zoom-to-cursor / pinch
 *     math (screen = world·k + [x,y]). The camera lives in the renderer
 *     instance, so data refetches and settings changes never move it.
 *   - Picking: nearest-node distance check (µs at our scale), with a
 *     PICKING_PAD so the whole hover halo is hit-testable.
 *
 * Zoom-gated labels (the Obsidian text-fade feel): sigma's camera "ratio"
 * convention is kept for the settings' persisted semantics — ratio 1 =
 * fit zoom, SMALLER = zoomed in (ratio = kFit / k). Node labels are
 * fully visible at ratio ≤ labelZoom and fade out across a span
 * proportional to the gate (LABELS_FADE_RATIO)
 * of ratio; cluster labels fade in over the exact same span (sums to 1)
 * so the two never coexist. All labels gate together — no per-node
 * popping.
 *
 * The hover glow is unchanged in look: a soft halo in the node's own
 * color at a constant radius, opacity cross-faded over ~180ms, with the
 * name brightening on the SAME factor. Only opacity animates; the only
 * per-frame work when idle is a dirty-flag check (no rAF is scheduled at
 * all until something changes).
 *
 * Unit tests cover the pure helpers (tests/graph-canvas.test.ts); the
 * class itself is DOM-bound and exercised live. Module scope stays
 * DOM-free so the file imports cleanly under Node.
 */

import { select } from "d3-selection";
import { zoom, zoomIdentity, type ZoomBehavior, type ZoomTransform } from "d3-zoom";
import type { Simulation, SimulationLinkDatum } from "d3-force";
import { clusterHue, type Pt } from "./cluster-geometry.ts";
import {
	CHARGE_STRENGTH,
	CLUSTER_PULL_STRENGTH,
	createGraphSimulation,
	DEFAULT_PHYSICS_TUNING,
	DEFAULT_RENDER_SETTINGS,
	DEFAULT_REGION_TUNING,
	sanitizePhysicsTuning,
	sanitizeRegionTuning,
	type PhysicsTuning,
	type RegionTuning,
	INCREMENTAL_GRAVITY,
	layoutCentroid,
	LINK_DISTANCE,
	type DepthAnchorMode,
	type GraphRenderSettings,
	type LayoutNode,
	type Position,
	type SimOptions,
	type RenderedMode,
} from "@/src/core";

export type { GraphRenderSettings };

// ─── Public data contract ──────────────────────────────────────────────────

/** One node to draw: world-space position + the short glanceable label. */
export interface CanvasNode {
	id: string;
	x: number;
	y: number;
	label: string;
}

/** One directed edge of the DERIVED view (chains-primary, 2026-09-30):
 *  premise → implication node → conclusion, UNTYPED, all PLAIN
 *  single-shaft arrows — there is no double-shaft glyph anywhere
 *  (the 2026-09-14 ruling died with typed edges). An argument renders
 *  as its geometry: co-premise lines converge HEADLESS onto the
 *  implication point, one arrowed line leaves it; a single-premise
 *  argument is one ordinary arrow (see deriveView). */
export interface CanvasEdge {
	from: string;
	to: string;
}

/** Implication-node ids (the mint law: newGraphChainId in core/graph.ts).
 *  On the canvas an imp node is PURE GEOMETRY (owner, rendering arc
 *  2026-09-30): invisible — no disc, no label — and UNPICKABLE,
 *  excluded from every hit-test path. Exported for the test pin. */
export const isImpNodeId = (id: string): boolean => id.startsWith("arg_");

/** One cluster region: member node ids + the LLM-coined label (or null). */
export interface CanvasCluster {
	id: string;
	label: string | null;
	members: string[];
}

/** Theme colors, resolved to #rrggbb by the caller (canvas wants hex,
 *  and the renderer must not read CSS itself). */
/** Cluster region + label lightness (HSL %), per rendered mode — the hues
 *  come from clusterHue, only the lightness follows the page (upstream's
 *  light-mode fix, 4117f212). */
export interface ClusterLightness {
	ring: number;
	label: number;
}

/** Dark keeps the original 60% regions / 78% labels; light darkens both so
 *  the pastel regions and their labels read on the light background. */
export const CLUSTER_LIGHTNESS: Record<RenderedMode, ClusterLightness> = {
	dark: { ring: 60, label: 78 },
	light: { ring: 42, label: 30 },
};

export interface CanvasColors {
	node: string;
	edge: string;
	label: string;
	hoverText: string;
	clusterLightness: ClusterLightness;
}

/** "Show my knowledge": per-node fill colour (+ a due ring) in place of the
 *  uniform node colour. Nodes absent from `byNode` keep `fallback`. */
export interface CanvasKnowledge {
	byNode: ReadonlyMap<string, { color: string; due: boolean }>;
	fallback: string;
	ringColor: string;
}

export interface CanvasData {
	nodes: CanvasNode[];
	edges: CanvasEdge[];
	/** The LOGICAL arrows (proposition→conclusion, imp contracted) the
	 *  depth force consumes — absent = the sim derives depth from the
	 *  drawn edges (legacy). Optional so non-graph callers of the
	 *  renderer stay simple. */
	logicalEdges?: CanvasEdge[];
	/** The imp chain linkage — the depth pass anchors each junction at
	 *  the premises/conclusion midpoint (owner, 2026-09-30). */
	impLinks?: ReadonlyArray<{ id: string; premises: ReadonlyArray<string>; conclusion: string }>;
	clusters: CanvasCluster[];
	/** The clusters the live sim pulls toward, when they differ from the
	 *  drawn ones (topic grouping draws topic hulls but layout stays
	 *  source-based, so nothing moves when the grouping toggles). */
	pullClusters?: CanvasCluster[];
	colors: CanvasColors;
	/** Body font family (labels must match the app typography). */
	fontFamily: string;
}

export interface RendererCallbacks {
	/** A node was clicked (screen position included for card anchoring). */
	onSelect: (nodeId: string, screenPos: Pt) => void;
	/** Right-click: the picked node (canvas-relative screen position) or
	 *  null when the pointer hit empty stage — the caller opens/closes
	 *  its context menu accordingly. (node interlude, wave 7) */
	onContext: (nodeId: string | null, screenPos: Pt) => void;
	/** The empty stage was clicked. */
	onStageClick: () => void;
	/** Any camera move (pan/zoom) — the caller dismisses anchored UI and
	 *  persists the camera (view state). */
	onCameraMove: (transform: { k: number; x: number; y: number }) => void;
	/** The live sim settled after a drag: commit the new rest state
	 *  (the caller PUTs it to the positions ledger). */
	onCommit: (positions: Record<string, Position>) => void;
}

// ─── Constants (ported verbatim from the sigma view) ────────────────────────

/** The due ring sits this many node radii out; its stroke is this fraction of a radius. */
const RING_SCALE = 1.7;
const RING_WIDTH_SCALE = 0.28;

const LABEL_SIZE = 12; // the reference label size the wrap-width ratio is taken against
const LABEL_WEIGHT = "500";

/** Region (cluster) labels — wave 7's session names made the labels
 *  LONG: imported-file paths and renamed chat titles. They wrap at a
 *  screen-fixed width (the labels are viewer-relative — this px value
 *  is exact on screen at any zoom), capped at a line count with an
 *  ellipsis on the last line (owner, 2026-09-23: wrap, cap 2–3 lines,
 *  ellipsize — a bounded footprint that keeps most of the path
 *  visible). */
const REGION_LABEL_MAX_WIDTH = 220; // screen px
const REGION_LABEL_MAX_LINES = 3;
const REGION_LABEL_LINE_HEIGHT = 1.3;

/** Wrap one region label: word-wise first (session names), then
 *  char-wise for words alone wider than the max (long file paths — the
 *  node-label discipline), capped at maxLines. Overflow folds into the
 *  last line, ellipsized to fit. measure is the canvas measureText (or a
 *  fake in tests) — pure otherwise. */
export function wrapRegionLabel(
	text: string,
	maxWidth: number,
	maxLines: number,
	measure: (s: string) => number,
): string[] {
	if (maxLines < 1) return [text];
	if (measure(text) <= maxWidth) return [text];
	const lines: string[] = [];
	const pending: string[] = text.split(/\s+/).filter(Boolean);
	// Fill up to maxLines-1 lines; the remainder becomes the last line.
	while (pending.length > 0 && lines.length < maxLines - 1) {
		let line = "";
		while (pending.length > 0) {
			let word = pending[0]!;
			const candidate = line ? `${line} ${word}` : word;
			if (measure(candidate) <= maxWidth) {
				line = candidate;
				pending.shift();
				continue;
			}
			if (!line) {
				// The word alone overflows: char-split it, the remainder stays
				// pending for the next line (paths have no spaces to help).
				const chars = graphemes(word);
				let chunk = "";
				let used = 0;
				while (used < chars.length && measure(chunk + chars[used]) <= maxWidth) chunk += chars[used++];
				word = chars.slice(used).join("");
				if (chunk) {
					lines.push(chunk);
					pending[0] = word;
				} else {
					// Degenerate: one char exceeds the width — keep it whole so
					// the label can never vanish entirely.
					lines.push(word);
					pending.shift();
				}
				line = "";
			}
			break;
		}
		if (line) lines.push(line);
		if (!line && lines.length > 0 && pending.length > 0) continue;
		if (!line && lines.length === 0) break;
	}
	// The remainder rides as the last line: plain if it fits, ellipsized
	// down to the width if not.
	let rest = pending.join(" ");
	if (!rest) return lines;
	if (measure(rest) <= maxWidth) {
		lines.push(rest);
		return lines;
	}
	const tail = graphemes(rest);
	while (tail.length > 1 && measure(`${tail.join("")}…`) > maxWidth) tail.pop();
	lines.push(`${tail.join("")}…`);
	return lines;
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** The user-perceived characters of `s` (emoji, flags and accented letters
 *  stay whole) — the only safe units to split a label between. */
function graphemes(s: string): string[] {
	return Array.from(graphemeSegmenter.segment(s), (g) => g.segment);
}

/** Label-only cluster patch (rename-shuffle fix, 2026-09-23): apply a set
 *  of live label updates to the data-side cluster records AND the built
 *  region meta (re-wrapping the changed entries with the provided
 *  measure — the same wrap a geometry build would produce). The
 *  hull-silence guard travels here: a cluster whose CURRENT label is
 *  null is a gone record — no rename can reach it. Pure, in-place on the
 *  provided arrays; returns whether anything changed (the caller only
 *  redraws when it did). Exported for tests. */
export function applyClusterLabels(
	clusters: { id: string; label: string | null }[],
	regionMeta: { id: string; label: string | null; lines: string[] | null }[],
	labels: ReadonlyMap<string, string | null>,
	maxWidth: number,
	maxLines: number,
	measure: (s: string) => number,
): boolean {
	let changed = false;
	for (const cluster of clusters) {
		if (!labels.has(cluster.id)) continue;
		if (cluster.label == null) continue; // hull silence: gone records stay silent
		const label = labels.get(cluster.id) ?? null;
		if (label === cluster.label) continue;
		cluster.label = label;
		changed = true;
	}
	if (!changed) return false;
	for (const rm of regionMeta) {
		if (!labels.has(rm.id)) continue;
		if (rm.label == null) continue;
		const label = labels.get(rm.id) ?? null;
		rm.label = label;
		rm.lines = label
			? wrapRegionLabel(label, maxWidth, maxLines, measure)
			: null;
	}
	return true;
}
const LABEL_MAX_WIDTH = 170; // wrap width at the reference label size, world units
const LABEL_GAP = 2.9; // world units between node edge and first label line (the 2px-at-fit reference ÷ 0.69)
const LABEL_LINE_HEIGHT = 1.3;
/** The node→cluster label cross-fade spans gate × this (camera-ratio
 *  units) — PROPORTIONAL since 2026-09-17. The old absolute span (0.5
 *  ratio) read as a 100% relative change at the old 0.5 gate but a bare
 *  12% sliver at the tuned 8x gate (ratio 4): "lower zoom levels naturally
 *  produce a longer transitionary period while higher ones are more
 *  abrupt" — the user's exact observation. Proportional keeps ONE
 *  transitionary feel at any gate; at the 8x default the handoff fades
 *  across a full stop (8x → 12x). */
export const LABELS_FADE_RATIO = 0.5;

const GLOW_SCALE = 1.7; // halo outer radius = node radius x this (proportional, like blurring a copy of the disc)
const GLOW_ALPHA = 0.3; // halo opacity at the disc edge, fading outward
const HOVER_FADE_MS = 180; // hover halo opacity fade length
const ZOOM_EASE_MS = 45; // wheel-zoom glide: exponential-ease time constant (~250ms per notch)

/** Extra pickable radius (px) beyond the disc — the whole halo is
 *  hit-testable (the old flicker fix, minus the picking shader). */
const PICKING_PAD = 10;
/** Fingers are fat and imprecise: touch gets a wider pick pad and tap slop. */
const PICKING_PAD_TOUCH = 22;

/** Click vs drag threshold: pointer travel under this many px is a click. */
const CLICK_SLOP = 4;
const CLICK_SLOP_TOUCH = 10;
/** A stationary touch held this long opens the node menu (iOS never fires
 *  contextmenu, Android fires it only sometimes). */
const LONG_PRESS_MS = 500;
/** Below this view width the first fit is provisional (a phone, or a
 *  layout that had not widened yet) and the overlaid chrome eats space. */
const NARROW_VIEW = 640;
const FIT_INSET_TOP = 56; // overlaid top controls
const FIT_INSET_BOTTOM = 140; // the composer dock on phones
/** Node labels below this on-screen size are illegible smudges (touch). */
const LABEL_MIN_PX = 6;
/** Always-on labels (the "My knowledge" view) are scaled up to at least this many CSS px on screen. */
const MIN_ALWAYS_LABEL_PX = 10;
const LABEL_FULL_PX = 8;
const COARSE_DPR_CAP = 2;

/** Pointer-type tuning, pure. Anything that is not a finger (mouse, pen)
 *  keeps the desktop numbers. */
export const tapSlop = (pointerType: string): number =>
	pointerType === "touch" ? CLICK_SLOP_TOUCH : CLICK_SLOP;
export const pickPad = (pointerType: string): number =>
	pointerType === "touch" ? PICKING_PAD_TOUCH : PICKING_PAD;
/** Backing-store scale: coarse-pointer devices cap at 2x (a 3x phone
 *  canvas triples the fill cost for no visible gain). */
export const cappedDpr = (dpr: number, coarse: boolean): number =>
	coarse ? Math.min(dpr, COARSE_DPR_CAP) : dpr;
/** Region label wrap width: the desktop 220px, clamped to ~40% of a
 *  narrow view. */
export const regionLabelMaxWidth = (viewW: number): number =>
	viewW > 0 ? Math.min(REGION_LABEL_MAX_WIDTH, Math.max(96, viewW * 0.4)) : REGION_LABEL_MAX_WIDTH;
/** Opacity factor for node labels from their on-screen size: 0 below
 *  LABEL_MIN_PX, ramping to 1 at LABEL_FULL_PX. */
export const labelSizeAlpha = (labelSize: number, k: number): number =>
	Math.min(Math.max((labelSize * k - LABEL_MIN_PX) / (LABEL_FULL_PX - LABEL_MIN_PX), 0), 1);
/** Has the camera moved far enough from where a touch started that the
 *  gesture is a pan/pinch, not a tap? (Tap jitter must not read as a
 *  camera move — that dismisses the card and menus.) */
export function cameraMovedPastSlop(
	from: { k: number; x: number; y: number },
	to: { k: number; x: number; y: number },
	slop: number,
): boolean {
	return Math.hypot(to.x - from.x, to.y - from.y) > slop || Math.abs(to.k / from.k - 1) > 0.01;
}
/** Live-sim tuning — see the class doc comment. */
const LIVE_ALPHA_DECAY = 0.05; // snappier anneal than the settle's 0.0228
const DRAG_ALPHA_TARGET = 0.3; // d3-drag's own reheat constant
const SIM_SETTLE_ALPHA = 0.005; // below this, the sim counts as settled
const COMMIT_DEBOUNCE_MS = 250; // settle → ledger PUT delay (new drags cancel)

/** Cluster region styling — a low-res world-space SPLAT bitmap (the
 *  density-field technique, Canvas-2D edition): every member node paints
 *  a soft radial-gradient disc and every intra-cluster edge a round-cap
 *  stroke; upscaling the bitmap with bilinear smoothing IS the blur.
 *  Replaces the convex-hull fills + borders: concave cluster shapes are
 *  finally correct (the hull bridged every gap with straight lines —
 *  the jagged close-up look), there is no border to lag behind, and a
 *  live-physics frame pays one tiny blit instead of 32 clusters × 4
 *  offset polygons re-rasterized at DPR 2 (the old GPU coil-whine). */
const REGION_EVERY = 3; // live-sim frames: rebuild every Nth, blit the rest



/** One horizontal+vertical box-blur round over PREMULTIPLIED RGBA
 *  (Float32, stride 4, length w*h*4). Premultiplying first is what keeps
 *  the blur halo-free: blurring non-premultiplied RGB over varying alpha
 *  bleeds solid color into transparent space. Pure: DOM-free, tested. */
export function boxBlurRound(
	src: Float32Array,
	tmp: Float32Array,
	dst: Float32Array,
	w: number,
	h: number,
	radius: number,
): void {
	if (radius <= 0) {
		dst.set(src);
		return;
	}
	const div = radius * 2 + 1;
	// Horizontal: src → tmp (clamped window, running sum).
	for (let y = 0; y < h; y++) {
		const row = y * w * 4;
		let sum0 = 0, sum1 = 0, sum2 = 0, sum3 = 0;
		for (let x = -radius; x <= radius; x++) {
			const i = row + Math.min(Math.max(x, 0), w - 1) * 4;
			sum0 += src[i]!;
			sum1 += src[i + 1]!;
			sum2 += src[i + 2]!;
			sum3 += src[i + 3]!;
		}
		for (let x = 0; x < w; x++) {
			const o = row + x * 4;
			tmp[o] = sum0 / div;
			tmp[o + 1] = sum1 / div;
			tmp[o + 2] = sum2 / div;
			tmp[o + 3] = sum3 / div;
			const addI = row + Math.min(x + radius + 1, w - 1) * 4;
			const subI = row + Math.max(x - radius, 0) * 4;
			sum0 += src[addI]! - src[subI]!;
			sum1 += src[addI + 1]! - src[subI + 1]!;
			sum2 += src[addI + 2]! - src[subI + 2]!;
			sum3 += src[addI + 3]! - src[subI + 3]!;
		}
	}
	// Vertical: tmp → dst.
	for (let x = 0; x < w; x++) {
		const col = x * 4;
		let sum0 = 0, sum1 = 0, sum2 = 0, sum3 = 0;
		for (let y = -radius; y <= radius; y++) {
			const i = col + Math.min(Math.max(y, 0), h - 1) * w * 4;
			sum0 += tmp[i]!;
			sum1 += tmp[i + 1]!;
			sum2 += tmp[i + 2]!;
			sum3 += tmp[i + 3]!;
		}
		for (let y = 0; y < h; y++) {
			const o = col + y * w * 4;
			dst[o] = sum0 / div;
			dst[o + 1] = sum1 / div;
			dst[o + 2] = sum2 / div;
			dst[o + 3] = sum3 / div;
			const addI = col + Math.min(y + radius + 1, h - 1) * w * 4;
			const subI = col + Math.max(y - radius, 0) * w * 4;
			sum0 += tmp[addI]! - tmp[subI]!;
			sum1 += tmp[addI + 1]! - tmp[subI + 1]!;
			sum2 += tmp[addI + 2]! - tmp[subI + 2]!;
			sum3 += tmp[addI + 3]! - tmp[subI + 3]!;
		}
	}
}

/** Geometry constants are WORLD UNITS (the 2026-09-15 pivot): node/
 *  label/arrowhead sizes come from the settings directly — the same law
 *  as linkDistance — so the world scale is canonical and never depends on
 *  the graph's extent or the viewport. Camera zoom scales them with the
 *  graph (Obsidian-style); edge widths and hull borders stay
 *  viewer-relative hairlines (÷ k); cluster labels stay screen-fixed
 *  (px at any zoom). kFit survives ONLY as the label-gate's "1×"
 *  reference (zoomRatioOf) — a pure LOD threshold, no geometry reads it. */

const clamp01 = (v: number) => Math.min(Math.max(v, 0), 1);

// ─── Pure helpers (unit-tested) ─────────────────────────────────────────────

/**
 * The sigma-compatible "camera ratio": 1 at fit zoom, SMALLER when zoomed
 * in (ratio = kFit / k). The persisted labelZoom setting is denominated in
 * these units, so the gate semantics survive the renderer swap unchanged.
 */
export function zoomRatioOf(kFit: number, k: number): number {
	return kFit / k;
}

/**
 * Node-label opacity at a given camera ratio: 1 at/below the labelZoom
 * threshold, fading to 0 across a span of labelZoom x LABELS_FADE_RATIO
 * (see there). Cluster labels use `1 - this` over the same span — the
 * two cross-fade and never coexist at full opacity.
 */
export function labelAlpha(
	ratio: number,
	labelZoom: number,
	span = labelZoom * LABELS_FADE_RATIO,
): number {
	return clamp01(1 - (ratio - labelZoom) / span);
}

/** The camera transform that frames `bbox` in a w×h viewport with padding. */
export function fitTransform(
	bbox: { minX: number; maxX: number; minY: number; maxY: number },
	w: number,
	h: number,
	padding: number,
	/** Space under overlaid chrome the fit must avoid (phones). Shrunk
	 *  proportionally when it would leave under 40% of the height. */
	insets: { top: number; bottom: number } = { top: 0, bottom: 0 },
): { x: number; y: number; k: number } {
	const total = insets.top + insets.bottom;
	const shrink = total > h * 0.6 ? (h * 0.6) / total : 1;
	const top = insets.top * shrink;
	const bottom = insets.bottom * shrink;
	const bw = Math.max(bbox.maxX - bbox.minX, 1e-6);
	const bh = Math.max(bbox.maxY - bbox.minY, 1e-6);
	const k = Math.min((w - 2 * padding) / bw, (h - top - bottom - 2 * padding) / bh);
	const cx = (bbox.minX + bbox.maxX) / 2;
	const cy = (bbox.minY + bbox.maxY) / 2;
	return { x: w / 2 - cx * k, y: top + (h - top - bottom) / 2 - cy * k, k };
}

/** The arrowhead geometry for a directed edge a→b: shaft endpoints
 *  (clear of both node discs) and the head triangle (tip on the target
 *  disc edge, wideness = 0.8 × head length — the sigma arrow shape). */
/** One complete arrow glyph: shaft + head triangle. */
export interface ArrowGeom {
	shaftFrom: Pt;
	shaftTo: Pt;
	tip: Pt;
	left: Pt;
	right: Pt;
}

export function arrowGeometry(
	a: Pt,
	b: Pt,
	fromRadius: number,
	toRadius: number,
	headLength: number,
): ArrowGeom | null {
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	const len = Math.hypot(dx, dy);
	if (len < 1e-6) return null; // degenerate (coincident) — skip
	const ux = dx / len;
	const uy = dy / len;
	const tip = { x: b.x - ux * toRadius, y: b.y - uy * toRadius };
	const base = { x: tip.x - ux * headLength, y: tip.y - uy * headLength };
	const halfW = 0.4 * headLength;
	return {
		shaftFrom: { x: a.x + ux * fromRadius, y: a.y + uy * fromRadius },
		shaftTo: base,
		tip,
		left: { x: base.x - uy * halfW, y: base.y + ux * halfW },
		right: { x: base.x + uy * halfW, y: base.y - ux * halfW },
	};
}


/** Nearest node within maxDist of a screen point (linear scan — µs at
 *  our scale; a spatial grid only earns its keep past ~10k nodes). */
export function pickNearest<T extends { id: string; x: number; y: number }>(
	nodes: T[],
	px: number,
	py: number,
	maxDist: number,
): T | null {
	let best: T | null = null;
	let bestD = maxDist * maxDist; // compare squared distances
	for (const n of nodes) {
		const d = (n.x - px) ** 2 + (n.y - py) ** 2;
		if (d < bestD) {
			bestD = d;
			best = n;
		}
	}
	return best;
}

// ─── Canvas text helpers (ported verbatim) ─────────────────────────────────

/** "#rrggbb" + alpha → "rgba(...)". */
function rgbaFromHex(hex: string, alpha: number): string {
	const r = Number.parseInt(hex.slice(1, 3), 16);
	const g = Number.parseInt(hex.slice(3, 5), 16);
	const b = Number.parseInt(hex.slice(5, 7), 16);
	return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** Word-wrap for canvas text. Never truncates: overlong single words are
 *  hard-broken by character so no line ever exceeds maxWidth. */
function wrapLabelUncached(measure: (s: string) => number, text: string, maxWidth: number): string[] {
	const lines: string[] = [];
	for (const word of text.split(/\s+/).filter(Boolean)) {
		const last = lines.length > 0 ? lines[lines.length - 1]! : null;
		if (last !== null) {
			const joined = `${last} ${word}`;
			if (measure(joined) <= maxWidth) {
				lines[lines.length - 1] = joined;
				continue;
			}
		}
		let chunk = "";
		for (const char of graphemes(word)) {
			if (chunk && measure(`${chunk}${char}`) > maxWidth) {
				lines.push(chunk);
				chunk = char;
			} else {
				chunk += char;
			}
		}
		if (chunk) lines.push(chunk);
	}
	return lines;
}

/** Wrapped node labels, keyed by font, wrap width and label: a geometry
 *  rebuild runs every frame while the live sim moves nodes, and re-wrapping
 *  thousands of labels (grapheme split + measureText) was most of each
 *  frame (0.95.1). The lines depend on nothing else, so a hit returns the
 *  same array. Bounded: cleared wholesale past `limit` entries (a font or
 *  size change starts a fresh set; the old one is garbage). */
export class LabelWrapCache {
	private entries = new Map<string, string[]>();
	constructor(private readonly limit = 20_000) {}
	wrap(font: string, maxWidth: number, text: string, measure: (s: string) => number): string[] {
		const key = `${font}\u0000${maxWidth}\u0000${text}`;
		const hit = this.entries.get(key);
		if (hit) return hit;
		if (this.entries.size >= this.limit) this.entries.clear();
		const lines = wrapLabelUncached(measure, text, maxWidth);
		this.entries.set(key, lines);
		return lines;
	}
	get size(): number {
		return this.entries.size;
	}
	clear(): void {
		this.entries.clear();
	}
}

const labelWrapCache = new LabelWrapCache();
// A web font that finishes loading changes the widths under the same font
// string: drop the wraps measured with the fallback.
if (typeof document !== "undefined" && document.fonts && typeof document.fonts.addEventListener === "function") {
	document.fonts.addEventListener("loadingdone", () => labelWrapCache.clear());
}

/** wrapLabelUncached through the shared cache, measured with the context's current font. */
function wrapLabel(context: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
	return labelWrapCache.wrap(context.font, maxWidth, text, (s) => context.measureText(s).width);
}

/** World-unit sizes for the label pass, derived once per geometry build. */
interface WorldSizes {
	nodeR: number; // node disc radius, world units
	glowOuter: number; // hover halo outer radius, world units
	labelSize: number; // node label font, world units
	labelGap: number; // node edge → first label line, world units
}

/** The pre-wrapped node name, centered below the node in WORLD units —
 *  identical geometry at rest and on hover, so hover only changes the
 *  color, nothing jumps. Lines are wrapped once per geometry build, never
 *  per frame. */
function drawNameLines(
	context: CanvasRenderingContext2D,
	x: number,
	y: number,
	lines: string[],
	world: WorldSizes,
	color: string,
): void {
	context.fillStyle = color;
	context.textAlign = "center";
	context.textBaseline = "top";
	const firstTop = y + world.nodeR + world.labelGap;
	for (let i = 0; i < lines.length; i++) {
		context.fillText(lines[i]!, x, firstTop + i * world.labelSize * LABEL_LINE_HEIGHT);
	}
}

// ─── Label-aware fit (pure) ─────────────────────────────────────────────────

/** One node for the label-aware fit: its world position and its label's world-unit size. */
export interface FitLabelNode {
	x: number;
	y: number;
	/** The widest line of the label, world units (0 = no label). */
	ww: number;
	/** The label block height, world units. */
	hh: number;
}

/** The on-screen scale of an always-on label at zoom z: world-scaled, but never smaller than
 *  MIN_ALWAYS_LABEL_PX on screen (boosted up to 4x). Mirrors the draw pass. */
export const alwaysLabelScale = (labelSize: number, z: number): number =>
	z * Math.min(Math.max(MIN_ALWAYS_LABEL_PX / (labelSize * z), 1), 4);

/**
 * The camera that puts every node disc AND its label box (below or above: the larger extent
 * is assumed on both sides) inside a viewport minus a margin. Closed form, no iteration on the
 * layout: the two axes are independent. For a fixed centre c every node gives a bound on the
 * zoom (|p - c| * z + extent(z) <= available / 2, extent being the larger of the disc and the
 * label, which itself depends on z through the readable-size clamp), so the largest feasible z is
 * found by bisection (feasibility only shrinks as z grows); the centre that maximises that z is
 * found by ternary search (the bound is the minimum of pieces rising and falling in c). Returns
 * the transform: screen = world * k + (x, y).
 */
export function fitLabelCamera(args: {
	nodes: readonly FitLabelNode[];
	nodeR: number;
	labelSize: number;
	labelGap: number;
	/** Viewport size and the space the fit keeps clear of overlaid chrome at the top and bottom. */
	viewW: number;
	viewH: number;
	insetTop: number;
	insetBottom: number;
	margin: number;
	maxZoom: number;
}): { k: number; x: number; y: number } {
	const { nodes, nodeR, labelSize, labelGap, margin } = args;
	const availW = Math.max(args.viewW - 2 * margin, 1);
	const availH = Math.max(args.viewH - args.insetTop - args.insetBottom - 2 * margin, 1);
	const MIN_Z = 0.02;
	const extX = (n: FitLabelNode, z: number) => Math.max(nodeR * z, (n.ww / 2) * alwaysLabelScale(labelSize, z));
	const extY = (n: FitLabelNode, z: number) => Math.max(nodeR * z, (nodeR + labelGap + n.hh) * alwaysLabelScale(labelSize, z));
	const feasible = (coords: readonly number[], ext: (n: FitLabelNode, z: number) => number, half: number, c: number, z: number) =>
		coords.every((v, i) => Math.abs(v - c) * z + ext(nodes[i]!, z) <= half + 1e-9);
	const zAt = (coords: readonly number[], ext: (n: FitLabelNode, z: number) => number, half: number, c: number): number => {
		if (feasible(coords, ext, half, c, args.maxZoom)) return args.maxZoom;
		let lo = MIN_Z;
		let hi = args.maxZoom;
		for (let i = 0; i < 40; i++) {
			const mid = (lo + hi) / 2;
			if (feasible(coords, ext, half, c, mid)) lo = mid;
			else hi = mid;
		}
		return lo;
	};
	const best = (coords: readonly number[], ext: (n: FitLabelNode, z: number) => number, half: number): { c: number; z: number } => {
		let lo = Math.min(...coords);
		let hi = Math.max(...coords);
		for (let i = 0; i < 40; i++) {
			const m1 = lo + (hi - lo) / 3;
			const m2 = hi - (hi - lo) / 3;
			if (zAt(coords, ext, half, m1) < zAt(coords, ext, half, m2)) lo = m1;
			else hi = m2;
		}
		const z = zAt(coords, ext, half, (lo + hi) / 2);
		// At that zoom every centre in [max(v - room), min(v + room)] fits; take the middle so
		// the content sits centred (when z hits maxZoom the search alone lands on an edge).
		let cLo = -Infinity;
		let cHi = Infinity;
		coords.forEach((v, i) => {
			const room = (half - ext(nodes[i]!, z)) / z;
			cLo = Math.max(cLo, v - room);
			cHi = Math.min(cHi, v + room);
		});
		const c = cLo <= cHi ? (cLo + cHi) / 2 : (lo + hi) / 2;
		return { c, z };
	};
	if (nodes.length === 0) return { k: 1, x: 0, y: 0 };
	const bx = best(nodes.map((n) => n.x), extX, availW / 2);
	const by = best(nodes.map((n) => n.y), extY, availH / 2);
	const k = Math.max(Math.min(bx.z, by.z, args.maxZoom), MIN_Z);
	return {
		k,
		x: args.viewW / 2 - bx.c * k,
		y: args.insetTop + margin + availH / 2 - by.c * k,
	};
}

// ─── Always-on label placement (pure) ───────────────────────────────────────

/** One always-on label in SCREEN pixels: its node's centre, the distance from the
 *  centre to the label's near edge, and the label box size. */
export interface LabelCandidate {
	id: string;
	x: number;
	y: number;
	off: number;
	w: number;
	h: number;
}
export type LabelSide = "below" | "above";
export interface LabelRect {
	x0: number;
	y0: number;
	x1: number;
	y1: number;
}

/** The box of a label on one side of its node. */
export function labelRect(c: LabelCandidate, side: LabelSide): LabelRect {
	const y0 = side === "below" ? c.y + c.off : c.y - c.off - c.h;
	return { x0: c.x - c.w / 2, x1: c.x + c.w / 2, y0, y1: y0 + c.h };
}

const rectsOverlap = (a: LabelRect, b: LabelRect, pad: number): boolean =>
	a.x0 < b.x1 + pad && b.x0 < a.x1 + pad && a.y0 < b.y1 + pad && b.y0 < a.y1 + pad;

/** Greedy collision avoidance. `candidates` arrive in priority order; each takes
 *  the space below its node if free, else above, else is skipped (absent from the
 *  result). Boxes keep `pad` px apart. */
export function placeLabels(candidates: readonly LabelCandidate[], pad = 2): Map<string, LabelSide> {
	const placed: LabelRect[] = [];
	const out = new Map<string, LabelSide>();
	for (const c of candidates) {
		for (const side of ["below", "above"] as const) {
			const r = labelRect(c, side);
			if (placed.some((q) => rectsOverlap(r, q, pad))) continue;
			placed.push(r);
			out.set(c.id, side);
			break;
		}
	}
	return out;
}

// ─── The renderer ───────────────────────────────────────────────────────────

/** Two physics tunings that drive the same simulation. */
export function samePhysics(a: PhysicsTuning, b: PhysicsTuning): boolean {
	return (Object.keys(a) as Array<keyof PhysicsTuning>).every((k) => Object.is(a[k], b[k]));
}

/** Whether a physics-tuning update re-runs the layout (0.95.1). Only the
 *  user's own change does: mounting, the saved settings arriving, or an
 *  unchanged tuning must not, because a re-run ends in a positions commit
 *  (PUT /api/graph/positions) and the home view never triggers a write.
 *  `previous` is the tuning this renderer already runs (null: none yet). */
export function physicsReheat(previous: PhysicsTuning | null, next: PhysicsTuning, userChanged: boolean): boolean {
	return userChanged && previous !== null && !samePhysics(previous, next);
}

/** The live simulation's options for `data` at `tuning`: what buildSim
 *  hands createGraphSimulation. Gravity pulls toward the node centroid and
 *  the vertical depth rows are balanced on the current layout, so running
 *  the simulation again from a settled layout leaves it where it is (the
 *  bbox midpoint let one far-off node translate the whole graph on every
 *  run, and the saved result compounded: 0.95.1); the centroid hold
 *  cancels what net push the remaining forces leave. Exported for tests. */
export function liveSimOptions(
	data: Pick<CanvasData, "nodes" | "logicalEdges" | "impLinks" | "clusters" | "pullClusters">,
	t: PhysicsTuning,
): SimOptions {
	const center = layoutCentroid(data.nodes);
	const pull = data.pullClusters ?? data.clusters;
	return {
		logicalEdges: data.logicalEdges,
		impLinks: data.impLinks,
		gravity: { x: center.x, y: center.y, strength: t.gravity },
		alphaDecay: LIVE_ALPHA_DECAY,
		velocityDecay: t.velocityDecay,
		chargeStrength: t.chargeStrength,
		linkStrength: t.linkStrength,
		linkDistance: t.linkDistance,
		clusterPull: pull.length > 0 ? { clusters: pull, strength: t.clusterPull } : undefined,
		holdCentroid: true,
		depthAnchor:
			t.depthMode === "off"
				? undefined
				: {
						mode: t.depthMode,
						strength: t.depthStrength,
						spacing: t.depthSpacing,
						baseRadius: t.depthBaseRadius,
						center,
						balanced: true,
					},
	};
}

/** True when the camera `t` misses the whole graph on a w×h canvas: the
 *  world bbox, padded by `pad` world units (discs and labels), does not
 *  intersect the viewport. A saved camera that no longer frames the graph
 *  (moved data) would open on a blank canvas; a camera zoomed into empty
 *  space INSIDE the graph is the user's own and stays. Exported for tests. */
export function cameraShowsNoNodes(
	bbox: { minX: number; maxX: number; minY: number; maxY: number },
	pad: number,
	t: { k: number; x: number; y: number },
	w: number,
	h: number,
): boolean {
	if (!(bbox.minX <= bbox.maxX && bbox.minY <= bbox.maxY)) return false; // no nodes: nothing to frame
	const left = (bbox.minX - pad) * t.k + t.x;
	const right = (bbox.maxX + pad) * t.k + t.x;
	const top = (bbox.minY - pad) * t.k + t.y;
	const bottom = (bbox.maxY + pad) * t.k + t.y;
	return right < 0 || left > w || bottom < 0 || top > h;
}

export class GraphCanvasRenderer {
	private canvas: HTMLCanvasElement;
	private ctx: CanvasRenderingContext2D;
	private callbacks: RendererCallbacks;
	private zoomBehavior: ZoomBehavior<HTMLCanvasElement, unknown>;
	private transform: ZoomTransform = zoomIdentity;
	/** Set once the first fit happens; the camera then survives setData. */
	private hasFit = false;
	/** Last-synced CSS size — the resize anchor computes the world point
	 *  under the PRE-resize viewport center from these (ResizeObserver
	 *  callbacks already see the NEW size in clientWidth/Height). */
	private viewW = 0;
	private viewH = 0;
	/** The k that frames the whole graph — the label-gate's "1×". */
	private kFit = 1;
	/** World-space bounds of the current nodes — fit() and the resize-time
	 *  kFit refresh share it (computed once per setData, not per resize). */
	private worldBBox: { minX: number; maxX: number; minY: number; maxY: number } | null = null;

	private data: CanvasData | null = null;
	/** id -> node for the current data (avoids O(n^2) scans). */
	private nodeById = new Map<string, CanvasNode>();
	private settings: GraphRenderSettings | null = null;
	private visible: ReadonlySet<string> | null = null;
	/** The learner overlay; null = the uniform neutral rendering. */
	private knowledge: CanvasKnowledge | null = null;
	/** Labels that ignore the zoom gate ("all", or a set of ids); null = the gate rules. */
	private alwaysLabels: ReadonlySet<string> | "all" | null = null;
	/** Priority order of the always-on labels (first wins a collision). */
	private labelOrder: string[] = [];
	private layoutFrozen = false;
	private placement: { key: string; sides: Map<string, LabelSide> } | null = null;
	/** Fit insets override (a view whose chrome differs from the home graph's); null = the home graph's. */
	private insetsOverride: { top: number; bottom: number } | null = null;

	// ── Live physics ──
	// One d3-force sim shared with the server settle (createGraphSimulation
	// in @/src/core): dragging pins fx/fy and reheats (alphaTarget), release
	// un-pins and the sim anneals; once alpha drops below SIM_SETTLE_ALPHA
	// the new rest state is debounced-committed via onCommit. The sim mutates
	// data.nodes IN PLACE (they ARE the sim nodes — zero copying), so every
	// tick just bumps geoVersion and the draw loop rebuilds geometry.
	private sim: Simulation<LayoutNode, SimulationLinkDatum<LayoutNode>> | null = null;
	private simById = new Map<string, LayoutNode>();
	private simActive = false;
	private dragId: string | null = null;
	private dragOrigin: Pt | null = null;
	private simMoved = false; // any real movement since the last commit
	private commitTimer: ReturnType<typeof setTimeout> | null = null;

	private frameId: number | null = null;
	private dirty = true;
	/** True while tick() runs: markDirty inside the loop (d3's zoom event
	 *  fires from advanceZoom) must NOT schedule — the loop schedules
	 *  itself below. Un-guarded, each glide frame leaked an extra queued
	 *  tick and draws multiplied per displayed frame (20fps zoom bug). */
	private inTick = false;

	// Hover transition: fade 0 = resting, 1 = fully hovered; the animating
	// flag keeps the loop scheduled until the fade settles (then rAF stops).
	private hoverId: string | null = null;
	/** The node the glow is drawn on. OUTLIVES hoverId on hover-out so the
	 *  fade has something to draw (hoverId nulls instantly; without this
	 *  the glow popped off in one frame instead of fading). Cleared when
	 *  the outgoing fade completes. */
	private hoverNode: CanvasNode | null = null;
	private hoverFade = 0;
	private hoverFrom = 0;
	private hoverTarget = 0;
	private hoverStart = 0;
	// Smooth wheel zoom: wheel events accumulate a target scale (cursor-
	// anchored); each tick eases the camera toward it instead of jumping.
	private zoomTarget: { k: number; x: number; y: number } | null = null;
	/** Clock for frame-rate-independent easing (updated every tick). */
	private lastTickAt = 0;
	private animating = false;

	private resizeObserver: ResizeObserver;
	private downPos: Pt | null = null;

	// ── Touch / multi-pointer state ──
	/** (pointer: coarse) — phones and tablets: bigger slop, DPR cap, label size gate. */
	private coarse = false;
	private lastPointerType = "mouse";
	/** Pointer type of the press in flight (slop + pad follow it). */
	private downType = "mouse";
	private dragPointerId: number | null = null;
	/** Pointers currently down on the canvas; >1 means a pinch, never a click. */
	private activePointers = new Set<number>();
	private multiPointer = false;
	private longPressTimer: ReturnType<typeof setTimeout> | null = null;
	/** Camera at touch-down: moves under the tap slop are jitter, not camera
	 *  moves (they would dismiss the card/menus). Cleared once exceeded. */
	private tapBase: { k: number; x: number; y: number } | null = null;
	/** The first fit happened in a narrow view: refit when it widens. */
	private fitNarrow = false;
	/** The user moved the camera themselves: never refit over it. */
	private userMoved = false;
	private selectedId: string | null = null;
	private regionWrapW = 0;
	// Reused by buildRegions (three ~1MB buffers every third frame otherwise).
	private blurBufA = new Float32Array(0);
	private blurBufB = new Float32Array(0);
	private blurBufTmp = new Float32Array(0);

	// ── Cached world geometry ─────────────────────────────────────────────
	// Everything above is drawn per frame; everything below is derived from
	// data+visibility+settings+kFit and rebuilt ONLY when one of those
	// changes (geoVersion). Camera moves just re-rasterize the same paths.
	private geoVersion = 0; // bump = geometry inputs changed
	private builtVersion = -1; // version the cache was built at
	private nodesPath: Path2D | null = null;
	/** Knowledge overlay: one Path2D per fill colour + the due rings. */
	private colorPaths: Array<{ color: string; path: Path2D }> = [];
	private ringPath: Path2D | null = null;
	private shaftsPath: Path2D = new Path2D();
	private headsPath: Path2D = new Path2D();
	private regionCanvas: HTMLCanvasElement | null = null;
	/** World rect the bitmap covers (drawImage target coords). */
	private regionRect: { minX: number; minY: number; w: number; h: number } | null = null;
	/** Region labels: cluster centroid + hue, computed at splat build. */
	private regionMeta: { id: string; label: string | null; lines: string[] | null; cx: number; cy: number; hue: number }[] = [];
	private regionTuning: RegionTuning = DEFAULT_REGION_TUNING;
	private physicsTuning: PhysicsTuning = DEFAULT_PHYSICS_TUNING;
	/** setData has seen nodes once. */
	private sawData = false;
	/** The restored camera still has to be checked against the first data
	 *  (waits for the canvas to have a size). */
	private viewCheckPending = false;
	private regionBuiltVersion = -1;
	private frameCount = 0; // draw counter for the live-sim splat throttle
	private labelLines = new Map<string, string[]>();
	private worldLabelFont = "";
	private world: WorldSizes = { nodeR: 0, glowOuter: 0, labelSize: 0, labelGap: 0 };

	constructor(
		canvas: HTMLCanvasElement,
		callbacks: RendererCallbacks,
		/** The caller's persisted camera (view state — localStorage): when
		 *  present it REPLACES the first-open fit; the graph opens exactly
		 *  where the user left it (2026-09-15: a default zoom exists only
		 *  on first open, ever). Invalid shapes fall back to fit. */
		initialCamera?: { k: number; x: number; y: number } | null,
	) {
		this.canvas = canvas;
		this.coarse = typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("2d context unavailable");
		this.ctx = ctx;
		this.callbacks = callbacks;

		// d3-zoom owns pan / wheel zoom-to-cursor / touch pinch; every
		// transform change just marks dirty (draws happen in OUR loop).
		this.zoomBehavior = zoom<HTMLCanvasElement, unknown>()
			.scaleExtent([0.02, 40])
			// d3's default filter, plus: a finger on a node drags the NODE.
			// pointerdown fires before touchstart, so dragId is already set
			// when d3 would start panning the camera under the same finger.
			.filter((event: Event) => {
				if (event.type.startsWith("touch") && this.dragId) return false;
				const e = event as MouseEvent;
				return (!e.ctrlKey || event.type === "wheel") && !e.button;
			})
			.on("zoom", ({ transform, sourceEvent }) => {
				this.transform = transform;
				if (sourceEvent) this.userMoved = true;
				this.markDirty();
				// A touch tap jitters the camera by a pixel or two: not a move.
				if (this.tapBase) {
					if (!cameraMovedPastSlop(this.tapBase, transform, tapSlop("touch"))) return;
					this.tapBase = null;
				}
				// The transform doubles as the persistence payload (view state).
				this.callbacks.onCameraMove(transform);
			});
		select(canvas)
			.call(this.zoomBehavior)
			// No surprise dblclick-zoom (sigma had none).
			.on("dblclick.zoom", null)
			// Wheel is OURS now: d3's instant per-notch jump felt janky; the
			// eased glide below replaces it (pan and pinch stay d3's).
			.on("wheel.zoom", null);

		canvas.addEventListener("wheel", this.onWheel, { passive: false });
		canvas.addEventListener("pointermove", this.onPointerMove);
		canvas.addEventListener("pointerdown", this.onPointerDown);
		canvas.addEventListener("pointerup", this.onPointerUp);
		canvas.addEventListener("pointercancel", this.onPointerCancel);
		canvas.addEventListener("lostpointercapture", this.onPointerCancel);
		canvas.addEventListener("pointerleave", this.onPointerLeave);
		// Right-click → the caller's context menu (node interlude). Always
		// preventDefault: the native menu on a full-bleed custom canvas is
		// never useful; the caller decides what (if anything) opens.
		canvas.addEventListener("contextmenu", this.onContextMenu);

		// The persisted camera: replace the default with wherever the user
		// left the graph. Applied through the zoom behavior so d3's internal
		// state and ours agree (the same path fit() uses); hasFit so neither
		// the ResizeObserver nor setData re-fits over it.
		if (
			initialCamera &&
			typeof initialCamera.k === "number" && Number.isFinite(initialCamera.k) && initialCamera.k > 0 &&
			typeof initialCamera.x === "number" && Number.isFinite(initialCamera.x) &&
			typeof initialCamera.y === "number" && Number.isFinite(initialCamera.y)
		) {
			this.hasFit = true;
			this.userMoved = true; // a restored camera is the user's: never refit over it
			select(canvas).call(
				this.zoomBehavior.transform,
				zoomIdentity.translate(initialCamera.x, initialCamera.y).scale(initialCamera.k),
			);
		}

		this.resizeObserver = new ResizeObserver(() => {
			// The world point under the pre-resize viewport center — the
			// visual anchor the new transform must preserve. Capture it
			// BEFORE syncSize (which updates viewW/H to the new size).
			const prevW = this.viewW;
			const prevH = this.viewH;
			const { x: tx, y: ty, k } = this.transform;
			const wx = (prevW / 2 - tx) / k;
			const wy = (prevH / 2 - ty) / k;
			this.syncSize();
			this.dropEmptyCamera();
			if (!this.hasFit) this.fit(); // first real size → fit once
			else if (!this.userMoved && ((this.fitNarrow && this.viewW >= NARROW_VIEW) || this.insetsOverride !== null)) {
				// The first fit happened in a narrow view (tiny k): refit now it widened.
				this.fit();
			} else {
				this.refreshFitZoom(); // the gate's "1×" is viewport-bound
				// Center-anchor (2026-09-17, owner): same world point under
				// the NEW center. Applied through the zoom behavior like every
				// camera move (d3 state, persistence, card-dismiss all agree).
				if (prevW > 0 && prevH > 0 && this.viewW > 0 && this.viewH > 0) {
					select(canvas).call(
						this.zoomBehavior.transform,
						zoomIdentity.translate(this.viewW / 2 - wx * k, this.viewH / 2 - wy * k).scale(k),
					);
				}
			}
			// Region labels wrap at a view-relative width: re-wrap if it changed.
			if (regionLabelMaxWidth(this.viewW) !== this.regionWrapW) {
				this.regionBuiltVersion = -2;
			}
			// Redraw SYNCHRONOUSLY: syncSize may have reallocated the backing
			// store (which clears the canvas), and during live window resizes
			// rAF is starved by relayout — a deferred draw would leave the
			// canvas blank for the whole drag (the resize-blanking bug).
			this.draw();
		});
		this.resizeObserver.observe(canvas);
		this.syncSize();
	}

	// ── Public API ──

	setData(data: CanvasData): void {
		this.data = data;
		this.nodeById = new Map(data.nodes.map((n) => [n.id, n]));
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		for (const n of data.nodes) {
			if (n.x < minX) minX = n.x;
			if (n.y < minY) minY = n.y;
			if (n.x > maxX) maxX = n.x;
			if (n.y > maxY) maxY = n.y;
		}
		this.worldBBox = { minX, maxX, minY, maxY };
		// A restored camera that shows none of the nodes (the data moved
		// since it was saved): frame the graph instead of a blank canvas.
		// Checked on the first data only (a later refetch must not undo
		// the user's own pan). No size yet → the ResizeObserver's
		// first-size fit does it.
		if (!this.sawData && data.nodes.length > 0) {
			this.sawData = true;
			this.viewCheckPending = this.hasFit;
			this.dropEmptyCamera();
		}
		if (!this.hasFit && data.nodes.length > 0) this.fit();
		// The camera may be user-restored (constructor initialCamera) — the
		// gate's "1×" reference still needs the fresh bbox's fit zoom.
		else this.refreshFitZoom();
		// Rebuild the live sim around the fresh nodes. New data means the
		// server spoke (merge or refetch); any pending commit is moot and
		// the graph is at rest until the next drag.
		if (this.commitTimer) {
			clearTimeout(this.commitTimer);
			this.commitTimer = null;
		}
		this.simActive = false;
		this.dragId = null;
		this.simMoved = false;
		this.buildSim();
		this.geoVersion++; // new data → rebuild world geometry
		this.markDirty();
	}

	setSettings(settings: GraphRenderSettings): void {
		this.settings = settings;
		// Label sizes feed the label-inclusive fit: reframe while the camera is still untouched.
		if (this.insetsOverride !== null && this.hasFit && !this.userMoved) this.fit();
		this.geoVersion++; // sizes/wrap width changed → rebuild geometry
		this.markDirty();
	}

	/** Dev tuning for region rendering (session-only, never persisted):
	 *  invalid numbers fall back to defaults — the number inputs can be
	 *  emptied while typing. Forces a region bitmap rebuild. */
	setRegionTuning(input: Partial<RegionTuning>): void {
		this.regionTuning = sanitizeRegionTuning(input);
		this.regionBuiltVersion = -2; // never equals geoVersion → rebuild
		// Off switch turning off: drop the bitmap immediately so the
		// blit stops on the next frame — the rebuild itself skips all
		// compute (buildRegions).
		if (!this.regionTuning.enabled) {
			this.regionCanvas = null;
			this.regionRect = null;
		}
		this.markDirty();
	}

	/** Live-sim physics controls: rebuilds the sim from the CURRENT
	 *  node positions (same node objects — x/y and any drag pin fx/fy
	 *  survive; velocities restart clean, which reads as "re-relax with
	 *  the new feel"). `reheat` re-anneals the layout: only for the
	 *  user's own change (physicsReheat), never for mount or the saved
	 *  settings arriving, because the re-anneal ends in a positions commit. */
	setPhysicsTuning(input: Partial<PhysicsTuning>, options: { reheat?: boolean } = {}): void {
		this.physicsTuning = sanitizePhysicsTuning(input);
		this.buildSim();
		// Reheat: a user's tuning change re-anneals the layout from its
		// current state, so mode toggles (off/vertical/radial) visibly
		// RE-FORM the graph instead of waiting for the next drag. Mid-drag
		// is safe — buildSim preserved the pinned node's fx/fy.
		if (options.reheat && this.sim && !this.layoutFrozen) {
			this.sim.alpha(1);
			this.simActive = true;
		}
		this.markDirty();
	}

	/** Keep the supplied layout as is: a tuning change no longer re-anneals the nodes (only a
	 *  drag moves them). The "My knowledge" view frames its precomputed layout once; a live
	 *  re-anneal after that would move the nodes out from under the fit. */
	setLayoutFrozen(frozen: boolean): void {
		this.layoutFrozen = frozen;
	}

	/** Label-only channel (rename-shuffle fix, 2026-09-23): live
	 *  cluster-label updates with NO setData. The rename path used to
	 *  build a fresh snapshot object, which flowed setData → geometry
	 *  rebuild — and the rebuild treats the last-fetched ledger as
	 *  authoritative and cancels any pending drag commit, so a rename
	 *  visibly rewound the whole graph whenever display had drifted
	 *  (recent drag, mid-anneal, physics re-anneal). This channel touches
	 *  ONLY label text: the region meta the draw pass reads plus the
	 *  data-side cluster record (so the next geometry rebuild —
	 *  visibility/settings/size — keeps the fresh label). Nodes, the
	 *  sim, positions, and the pending commit are never touched. */
	setClusterLabels(labels: ReadonlyMap<string, string | null>): void {
		const data = this.data;
		if (!data) return;
		const settings = this.settings;
		// No settings yet → nothing is drawn; patch the data side only and
		// let the next build derive the wrap (same guard the build uses).
		if (!settings) {
			applyClusterLabels(data.clusters, [], labels, regionLabelMaxWidth(this.viewW), REGION_LABEL_MAX_LINES, () => 0);
			return;
		}
		const ctx = this.ctx;
		const prevFont = ctx.font;
		ctx.font = `${LABEL_WEIGHT} ${settings.clusterLabelSize}px ${data.fontFamily}`;
		const changed = applyClusterLabels(
			data.clusters,
			this.regionMeta,
			labels,
			regionLabelMaxWidth(this.viewW),
			REGION_LABEL_MAX_LINES,
			(s) => ctx.measureText(s).width,
		);
		ctx.font = prevFont;
		if (changed) this.markDirty();
	}

	setVisible(visible: ReadonlySet<string> | null): void {
		this.visible = visible;
		this.geoVersion++; // member visibility changes hulls + paths
		this.markDirty();
	}

	/** Colour nodes by the learner's state (null = neutral). A geometry
	 *  change (the per-colour paths are cached with the rest). */
	setKnowledge(knowledge: CanvasKnowledge | null): void {
		this.knowledge = knowledge;
		this.geoVersion++;
		this.markDirty();
	}

	/** Labels shown at every zoom ("all", or just these ids; the rest keep the zoom
	 *  gate). On touch the on-screen size gate still applies. */
	setAlwaysLabels(labels: ReadonlySet<string> | "all" | null, order: readonly string[] = []): void {
		this.alwaysLabels = labels;
		this.labelOrder = [...order];
		this.placement = null;
		this.markDirty();
	}

	/** Space the first fit keeps clear of overlaid chrome, on every width (call before setData). */
	setFitInsets(insets: { top: number; bottom: number } | null): void {
		this.insetsOverride = insets;
	}

	/** The node whose detail card is open: it keeps a persistent glow (touch
	 *  has no hover, so the glow is the only "this is what you tapped"). */
	setSelected(id: string | null): void {
		if (id === this.selectedId) return;
		this.selectedId = id;
		this.markDirty();
	}

	/** Centre the camera on a node (deep link from the "My knowledge" overview),
	 *  zooming in to at least 1.5x the fit zoom, and return the node's canvas-relative
	 *  screen position (the detail card's anchor). Null while the canvas has no size
	 *  yet or the node is unknown: the caller retries next frame. The camera move
	 *  reports through onCameraMove like any other, and counts as the user's own
	 *  (no refit over it). */
	focusNode(id: string): Pt | null {
		const node = this.nodeById.get(id);
		const w = this.canvas.clientWidth;
		const h = this.canvas.clientHeight;
		if (!node || w < 10 || h < 10) return null;
		if (!this.hasFit) this.fit();
		const k = Math.max(this.transform.k, this.kFit * 1.5);
		const x = w / 2 - node.x * k;
		const y = h / 2 - node.y * k;
		this.userMoved = true;
		select(this.canvas).call(this.zoomBehavior.transform, zoomIdentity.translate(x, y).scale(k));
		return { x: w / 2, y: h / 2 };
	}

	/** Space the fit keeps clear of overlaid chrome: phones only (desktop
	 *  frames the full canvas exactly as before). */
	private fitInsets(w: number): { top: number; bottom: number } {
		if (this.insetsOverride) return this.insetsOverride;
		return w < NARROW_VIEW ? { top: FIT_INSET_TOP, bottom: FIT_INSET_BOTTOM } : { top: 0, bottom: 0 };
	}

	/** Frame the whole graph (padding included). Keeps the camera on later
	 *  setData calls — call fit() only for an explicit re-frame (the
	 *  first-ever open; afterwards the caller-persisted camera wins). */
	fit(): void {
		if (!this.data || this.data.nodes.length === 0 || !this.worldBBox) return;
		const w = this.canvas.clientWidth;
		const h = this.canvas.clientHeight;
		if (w < 10 || h < 10) return; // layout not ready yet; the ResizeObserver retries
		const t = this.computeFit(w, h);
		this.kFit = t.k;
		this.hasFit = true;
		this.fitNarrow = w < NARROW_VIEW;
		select(this.canvas).call(
			this.zoomBehavior.transform,
			zoomIdentity.translate(t.x, t.y).scale(t.k),
		);
	}

	/** The restored camera shows none of the nodes (the data moved since it
	 *  was saved): forget it, so the next fit frames the graph instead of
	 *  opening on a blank canvas. Runs once, on the first data, as soon as
	 *  the canvas has a size; a later refetch never undoes the user's pan. */
	private dropEmptyCamera(): void {
		if (!this.viewCheckPending || !this.data || !this.worldBBox) return;
		const w = this.canvas.clientWidth;
		const h = this.canvas.clientHeight;
		if (w < 10 || h < 10) return; // the ResizeObserver retries
		this.viewCheckPending = false;
		// Pad: a disc plus a few wrapped label lines below it.
		const s = this.settings ?? DEFAULT_RENDER_SETTINGS;
		const pad = s.nodeSize + LABEL_GAP + 3 * s.labelSize * LABEL_LINE_HEIGHT;
		if (cameraShowsNoNodes(this.worldBBox, pad, this.transform, w, h)) {
			this.hasFit = false;
			this.userMoved = false;
		}
	}

	/** Refresh the label-gate's "1×" reference from the current bbox +
	 *  viewport. kFit feeds ONLY zoomRatioOf now (the 2026-09-15 pivot
	 *  removed it from geometry) — so this never touches geoVersion. */
	private refreshFitZoom(): void {
		if (!this.worldBBox) return;
		const w = this.canvas.clientWidth;
		const h = this.canvas.clientHeight;
		if (w >= 10 && h >= 10) this.kFit = this.computeFit(w, h).k;
	}

	/** The camera that frames the graph. Without always-on labels: the node box, as ever.
	 *  With them (the "My knowledge" view): every placed label must lie fully inside the
	 *  canvas too, at the zoom the fit lands on. The labels' on-screen size depends on that
	 *  zoom (a readable minimum), so it iterates: measure the nodes + placed labels at the
	 *  current zoom, shrink by what overhangs the node box, repeat until it fits. */
	private computeFit(w: number, h: number): { x: number; y: number; k: number } {
		const box = this.worldBBox!;
		const insets = this.fitInsets(w);
		const base = fitTransform(box, w, h, 40, insets);
		const data = this.data;
		if (this.alwaysLabels === null || !data) return base;
		const s = this.settings ?? DEFAULT_RENDER_SETTINGS;
		const metrics = this.labelMetrics();
		const labelled = new Map(metrics.map((m) => [m.id, m]));
		const nodes = data.nodes
			.filter((n) => !isImpNodeId(n.id))
			.map((n) => ({ x: n.x, y: n.y, ww: labelled.get(n.id)?.ww ?? 0, hh: labelled.get(n.id)?.hh ?? 0 }));
		if (nodes.length === 0) return base;
		const t = fitLabelCamera({
			nodes,
			nodeR: s.nodeSize,
			labelSize: s.labelSize,
			labelGap: LABEL_GAP,
			viewW: w,
			viewH: h,
			insetTop: insets.top,
			insetBottom: insets.bottom,
			margin: 8,
			maxZoom: base.k,
		});
		return { k: t.k, x: t.x, y: t.y };
	}

	/** World-unit label sizes of the always-on labels, in priority order. */
	private labelMetrics(): Array<{ id: string; x: number; y: number; ww: number; hh: number }> {
		const data = this.data;
		const always = this.alwaysLabels;
		if (!data || always === null) return [];
		const size = (this.settings ?? DEFAULT_RENDER_SETTINGS).labelSize;
		const ctx = this.ctx;
		const prevFont = ctx.font;
		ctx.font = `${LABEL_WEIGHT} ${size}px ${data.fontFamily}`;
		const maxW = LABEL_MAX_WIDTH * (size / LABEL_SIZE);
		const byId = new Map<string, { id: string; x: number; y: number; ww: number; hh: number }>();
		for (const n of data.nodes) {
			if (isImpNodeId(n.id) || (this.visible && !this.visible.has(n.id))) continue;
			if (always !== "all" && !always.has(n.id)) continue;
			const lines = wrapLabel(ctx, n.label, maxW);
			byId.set(n.id, {
				id: n.id,
				x: n.x,
				y: n.y,
				ww: Math.max(0, ...lines.map((l) => ctx.measureText(l).width)),
				hh: lines.length * size * LABEL_LINE_HEIGHT,
			});
		}
		ctx.font = prevFont;
		const ordered = this.labelOrder.flatMap((id) => byId.get(id) ?? []);
		const seen = new Set(this.labelOrder);
		for (const m of byId.values()) if (!seen.has(m.id)) ordered.push(m);
		return ordered;
	}

	/** The always-on labels as screen boxes at zoom k (positions relative to (ox, oy) in world units). */
	private screenCandidates(
		metrics: ReadonlyArray<{ id: string; x: number; y: number; ww: number; hh: number }>,
		k: number,
		ox: number,
		oy: number,
	): LabelCandidate[] {
		const s = this.settings ?? DEFAULT_RENDER_SETTINGS;
		// A readable minimum on screen: the label is scaled up about its node.
		const boost = Math.min(Math.max(MIN_ALWAYS_LABEL_PX / (s.labelSize * k), 1), 4);
		const f = k * boost;
		return metrics.map((m) => ({
			id: m.id,
			x: (m.x - ox) * k,
			y: (m.y - oy) * k,
			off: (s.nodeSize + LABEL_GAP) * f,
			w: m.ww * f,
			h: m.hh * f,
		}));
	}

	/** Where each always-on label goes at zoom k (cached until the zoom, the geometry or the order moves). */
	private placementAt(k: number): Map<string, LabelSide> {
		const key = `${k}|${this.geoVersion}`;
		if (this.placement?.key === key) return this.placement.sides;
		const metrics = this.labelMetrics();
		const sides = placeLabels(this.screenCandidates(metrics, k, 0, 0));
		this.placement = { key, sides };
		return sides;
	}

	destroy(): void {
		if (this.frameId !== null) cancelAnimationFrame(this.frameId);
		if (this.commitTimer) clearTimeout(this.commitTimer);
		this.sim = null;
		this.simActive = false;
		this.dragId = null;
		this.clearLongPress();
		this.resizeObserver.disconnect();
		select(this.canvas).on(".zoom", null);
		this.canvas.removeEventListener("wheel", this.onWheel);
		this.canvas.removeEventListener("pointermove", this.onPointerMove);
		this.canvas.removeEventListener("pointerdown", this.onPointerDown);
		this.canvas.removeEventListener("pointerup", this.onPointerUp);
		this.canvas.removeEventListener("pointercancel", this.onPointerCancel);
		this.canvas.removeEventListener("lostpointercapture", this.onPointerCancel);
		this.canvas.removeEventListener("pointerleave", this.onPointerLeave);
		this.canvas.removeEventListener("contextmenu", this.onContextMenu);
		this.canvas.style.cursor = "";
	}

	// ── Event handlers (state mutation only — never draw) ──

	/** Wheel: accumulate the zoom target; the camera GLIDES toward it in the
	 *  tick loop (cursor-anchored). Sensitivity formula is d3-zoom's own. */
	private onWheel = (e: WheelEvent) => {
		e.preventDefault();
		const delta = -e.deltaY * (e.deltaMode === 1 ? 0.05 : e.deltaMode ? 1 : 0.002);
		const { x, y } = this.eventPos(e);
		const current = this.zoomTarget?.k ?? this.transform.k;
		// Must stay inside the zoomBehavior's scaleExtent [0.02, 40].
		const k = Math.min(Math.max(current * Math.exp(delta), 0.02), 40);
		this.zoomTarget = { k, x, y };
		this.userMoved = true;
		// Fresh easing clock so the glide starts gentle, never half-done.
		this.lastTickAt = performance.now();
		this.markDirty();
	};

	private onPointerMove = (e: PointerEvent) => {
		this.lastPointerType = e.pointerType;
		const pos = this.eventPos(e);
		if (this.dragId) {
			// Only the pointer that started the drag moves the node.
			if (e.pointerId !== this.dragPointerId) return;
			const n = this.simById.get(this.dragId);
			if (n) {
				const moved =
					this.dragOrigin !== null &&
					Math.hypot(pos.x - this.dragOrigin.x, pos.y - this.dragOrigin.y) > tapSlop(this.downType);
				if (moved) {
					// Travel past the slop is a drag, never a long-press.
					this.clearLongPress();
					// First real movement: reheat and glue the node to the cursor.
					if (this.commitTimer) {
						clearTimeout(this.commitTimer);
						this.commitTimer = null;
					}
					this.sim?.alphaTarget(DRAG_ALPHA_TARGET);
					this.simActive = true;
					this.markDirty();
				}
				const { x: tx, y: ty, k } = this.transform;
				n.fx = (pos.x - tx) / k;
				n.fy = (pos.y - ty) / k;
			}
			return;
		}
		// Touch has no hover: a finger sliding over nodes must not glow them.
		if (e.pointerType === "touch") return;
		const node = this.pickAt(pos.x, pos.y);
		if ((node?.id ?? null) !== this.hoverId) this.setHover(node?.id ?? null);
		this.canvas.style.cursor = node ? "pointer" : "";
	};

	private onPointerDown = (e: PointerEvent) => {
		// Primary button only (owner, polish round): a right-press must not
		// pin the node — right-click belongs to the context menu alone, and
		// the right-pointerup must never read as a click (the detail card
		// used to open under the menu).
		if (e.button !== 0) return;
		this.lastPointerType = e.pointerType;
		this.activePointers.add(e.pointerId);
		if (this.activePointers.size > 1 || !e.isPrimary) {
			// A second finger: this is a pinch. Drop any node press and tap in
			// flight, and make sure no up of this gesture reads as a click.
			this.multiPointer = true;
			this.downPos = null;
			this.tapBase = null;
			this.clearLongPress();
			if (this.dragId) this.releaseDrag(null);
			return;
		}
		this.downType = e.pointerType;
		const pos = this.eventPos(e);
		const node = this.pickAt(pos.x, pos.y, e.pointerType);
		if (node && this.sim) {
			// Node press: pin the node (at ITS OWN position — the cursor
			// may be inside the pick pad, off-center). preventDefault kills
			// the compatibility mousedown, so d3-zoom never starts a pan.
			// Physics only reheats once the pointer exceeds the slop —
			// a plain click stays perfectly still.
			e.preventDefault();
			try {
				this.canvas.setPointerCapture(e.pointerId);
			} catch {
				/* capture is best-effort */
			}
			this.dragId = node.id;
			this.dragPointerId = e.pointerId;
			this.dragOrigin = pos;
			const n = this.simById.get(node.id);
			if (n) {
				n.fx = n.x;
				n.fy = n.y;
			}
			this.canvas.style.cursor = "grabbing";
			if (e.pointerType === "touch") this.armLongPress(node.id);
			this.markDirty();
			return;
		}
		this.downPos = pos;
		this.tapBase = e.pointerType === "touch" ? { ...this.transform } : null;
		this.zoomTarget = null; // a pan takes over — cancel any zoom glide
	};

	private onPointerUp = (e: PointerEvent) => {
		if (e.button !== 0) return; // right-click is context-menu territory
		const wasMulti = this.multiPointer;
		this.activePointers.delete(e.pointerId);
		if (this.activePointers.size === 0) this.multiPointer = false;
		// Only the primary pointer of a single-finger press can click; the
		// stationary finger of a pinch lifting must never select.
		if (!e.isPrimary || wasMulti) return;
		this.tapBase = null;
		// Node press ending: click (no slop) → select; drag → release-and-relax.
		if (this.dragId) {
			if (e.pointerId !== this.dragPointerId) return;
			this.releaseDrag(e);
			return;
		}
		if (!this.downPos) return;
		const pos = this.eventPos(e);
		const moved = Math.hypot(pos.x - this.downPos.x, pos.y - this.downPos.y);
		this.downPos = null;
		if (moved > tapSlop(this.downType)) return; // that was a drag (pan), not a click
		const node = this.pickAt(pos.x, pos.y, this.downType);
		if (node) this.callbacks.onSelect(node.id, pos);
		else this.callbacks.onStageClick();
	};

	/** End the node press in flight. With an `up` event and no travel it is
	 *  a click (select); with null (cancel, second finger, long-press) it
	 *  is a plain release. A drag that heated the sim relaxes either way. */
	private releaseDrag(up: PointerEvent | null): void {
		const id = this.dragId;
		if (!id) return;
		this.clearLongPress();
		this.dragId = null;
		this.dragOrigin = null;
		if (this.dragPointerId !== null) {
			try {
				this.canvas.releasePointerCapture(this.dragPointerId);
			} catch {
				/* already released */
			}
		}
		this.dragPointerId = null;
		this.canvas.style.cursor = "";
		const n = this.simById.get(id);
		if (n) {
			n.fx = null;
			n.fy = null;
		}
		if (this.simActive) {
			// Real drag: the sim anneals to the new rest state; advanceSim
			// detects the settle and schedules the commit.
			this.sim?.alphaTarget(0);
			this.markDirty();
		} else if (up) {
			// Never heated: a plain click on the node.
			this.callbacks.onSelect(id, this.eventPos(up));
		}
	}

	/** pointercancel (iOS system gestures, palm rejection) and
	 *  lostpointercapture: a release that never selects. After a normal up
	 *  there is nothing left to release, so the trailing
	 *  lostpointercapture is a no-op. */
	private onPointerCancel = (e: PointerEvent) => {
		this.activePointers.delete(e.pointerId);
		if (this.activePointers.size === 0) this.multiPointer = false;
		if (this.dragId && e.pointerId === this.dragPointerId) this.releaseDrag(null);
		this.downPos = null;
		this.tapBase = null;
	};

	/** A stationary touch held on a node opens the node menu (the touch
	 *  path to the right-click menu). The press is released without
	 *  selecting, so the lift that follows does nothing. */
	private armLongPress(id: string): void {
		this.clearLongPress();
		this.longPressTimer = setTimeout(() => {
			this.longPressTimer = null;
			if (this.dragId !== id) return;
			const pos = this.dragOrigin;
			this.releaseDrag(null);
			if (pos) this.callbacks.onContext(id, pos);
		}, LONG_PRESS_MS);
	}

	private clearLongPress(): void {
		if (this.longPressTimer) {
			clearTimeout(this.longPressTimer);
			this.longPressTimer = null;
		}
	}

	/** Right-click: pick the node under the pointer, hand the position to
	 *  the caller (empty stage = null — the caller closes any open menu). */
	private onContextMenu = (e: MouseEvent) => {
		e.preventDefault();
		// Android fires contextmenu on a long-press too: that press is a menu
		// gesture, not a click, so drop it before the lift selects.
		if (this.dragId) this.releaseDrag(null);
		const pos = this.eventPos(e);
		const node = this.pickAt(pos.x, pos.y);
		this.callbacks.onContext(node?.id ?? null, pos);
	};

	private onPointerLeave = () => {
		if (this.dragId) return; // pointer capture keeps the drag alive
		this.downPos = null;
		this.setHover(null);
	};

	// ── Internals ──

	private eventPos(e: { clientX: number; clientY: number }): Pt {
		const rect = this.canvas.getBoundingClientRect();
		return { x: e.clientX - rect.left, y: e.clientY - rect.top };
	}

	private pickAt(px: number, py: number, pointerType = this.lastPointerType): CanvasNode | null {
		if (!this.data || !this.settings) return null;
		// Screen positions, filtered to visible nodes.
		const { x: tx, y: ty, k } = this.transform;
		// Discs scale with the camera now: their screen radius is
		// nodeSize × k/kFit; the halo pad stays a constant screen pad.
		// nodeSize is world units now (2026-09-15): the on-screen hit radius
		// is the disc's world radius × the camera zoom, plus the constant
		// screen pad — the whole halo stays hit-testable.
		const maxDist = this.settings.nodeSize * k + pickPad(pointerType);
		const projected: { id: string; x: number; y: number }[] = [];
		for (const n of this.data.nodes) {
			if (this.visible && !this.visible.has(n.id)) continue;
			if (isImpNodeId(n.id)) continue; // pure geometry — never picked
			projected.push({ id: n.id, x: n.x * k + tx, y: n.y * k + ty });
		}
		const hit = pickNearest(projected, px, py, maxDist);
		if (!hit) return null;
		return this.nodeById.get(hit.id) ?? null;
	}

	private setHover(nodeId: string | null): void {
		if (nodeId === this.hoverId && this.hoverTarget === (nodeId ? 1 : 0)) return;
		this.hoverId = nodeId;
		// Hover-out deliberately KEEPS hoverNode: the glow must fade out
		// from the last hovered node, not vanish with the id.
		if (nodeId) this.hoverNode = this.nodeById.get(nodeId) ?? null;
		// Rebase the animation from the CURRENT fade: rapid hover toggles
		// glide instead of snapping (ported from the sigma-era behavior).
		this.hoverFrom = this.hoverFade;
		this.hoverTarget = nodeId ? 1 : 0;
		this.hoverStart = performance.now();
		this.animating = true;
		this.markDirty();
	}

	private markDirty(): void {
		this.dirty = true;
		if (this.frameId === null && !this.inTick) {
			this.frameId = requestAnimationFrame(() => {
				this.frameId = null;
				this.tick();
			});
		}
	}

	private tick(): void {
		this.inTick = true;
		try {
			const now = performance.now();
			// Clamp the dt: a long idle gap must not teleport the ease forward.
			const dt = Math.min(Math.max(now - this.lastTickAt, 8), 100);
			this.lastTickAt = now;
			const hoverAnim = this.advanceHover();
			const zoomAnim = this.advanceZoom(dt);
			const simAnim = this.advanceSim();
			this.draw();
			// Keep frames coming ONLY while an animation is in motion (hover
			// fade, zoom glide, or live physics); an idle graph schedules no
			// rAF at all.
			this.animating = hoverAnim || zoomAnim || simAnim;
		} finally {
			this.inTick = false;
		}
		if (this.animating) {
			this.frameId = requestAnimationFrame(() => {
				this.frameId = null;
				this.tick();
			});
		}
	}

	/** One live-sim step; returns true while physics is still in motion.
	 *  Runs only while simActive (drag reheat or post-release anneal). */
	private advanceSim(): boolean {
		if (!this.sim || !this.simActive) return false;
		this.sim.tick();
		// Movement check: did any node actually move (a click-pin that
		// never reheated leaves everything exactly at rest)?
		for (const n of this.sim.nodes()) {
			if (n.vx || n.vy) {
				this.simMoved = true;
				break;
			}
		}
		this.geoVersion++; // positions changed → geometry rebuild in draw()
		// Settled (drag released long ago, alpha annealed away)?
		if (!this.dragId && this.sim.alpha() < SIM_SETTLE_ALPHA) {
			this.simActive = false;
			this.scheduleCommit();
			return false;
		}
		return true;
	}

	/** Debounced rest-state commit. A new drag or setData cancels it. */
	private scheduleCommit(): void {
		if (this.commitTimer) clearTimeout(this.commitTimer);
		this.commitTimer = setTimeout(() => {
			this.commitTimer = null;
			if (!this.data || !this.simMoved) return;
			this.simMoved = false;
			const positions: Record<string, Position> = {};
			for (const n of this.data.nodes) positions[n.id] = { x: n.x, y: n.y };
			this.callbacks.onCommit(positions);
		}, COMMIT_DEBOUNCE_MS);
	}

	/** Hover fade step; returns true while still moving. */
	private advanceHover(): boolean {
		if (this.hoverFade === this.hoverTarget) return false;
		const t = Math.min((performance.now() - this.hoverStart) / HOVER_FADE_MS, 1);
		this.hoverFade = this.hoverFrom + (this.hoverTarget - this.hoverFrom) * t;
		// Outgoing fade finished — release the glow node.
		if (this.hoverTarget === 0 && this.hoverFade === 0) this.hoverNode = null;
		return t < 1;
	}

	/** Zoom glide step: ease k toward the wheel target, keeping the world
	 *  point under the cursor pinned. Frame-rate independent (exponential
	 *  approach, time constant ZOOM_EASE_MS). Returns true while gliding. */
	private advanceZoom(dt: number): boolean {
		const target = this.zoomTarget;
		if (!target) return false;
		const t = this.transform;
		const blend = 1 - Math.exp(-dt / ZOOM_EASE_MS);
		let k = t.k + (target.k - t.k) * blend;
		let done = false;
		if (Math.abs(target.k - k) / target.k < 0.002) {
			k = target.k;
			done = true;
		}
		const scale = k / t.k;
		const x = target.x - (target.x - t.x) * scale;
		const y = target.y - (target.y - t.y) * scale;
		if (done) this.zoomTarget = null;
		// Applied through d3-zoom so constraints + the zoom event (markDirty,
		// onCameraMove) fire exactly as with any other camera change.
		select(this.canvas).call(
			this.zoomBehavior.transform,
			zoomIdentity.translate(x, y).scale(k),
		);
		return !done;
	}

	/** Resize the backing store to the CSS box × devicePixelRatio; all
	 *  drawing then happens in CSS pixels through the DPR transform. */
	private syncSize(): void {
		const w = this.canvas.clientWidth;
		const h = this.canvas.clientHeight;
		const dpr = cappedDpr(window.devicePixelRatio || 1, this.coarse);
		const bw = Math.max(1, Math.round(w * dpr));
		const bh = Math.max(1, Math.round(h * dpr));
		if (this.canvas.width !== bw || this.canvas.height !== bh) {
			this.canvas.width = bw;
			this.canvas.height = bh;
		}
		this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		this.viewW = w;
		this.viewH = h;
	}

	/** Derive ALL world geometry from data + visibility + settings.
	 *  Runs only when geoVersion moves — never per frame, never per camera
	 *  change. Zoom/pan pay zero geometry math, only rasterization. Sizes
	 *  are WORLD UNITS straight from the settings (the 2026-09-15 pivot —
	 *  no ÷kFit: the world scale is canonical, viewport-independent). */
	private buildGeometry(): void {
		this.builtVersion = this.geoVersion;
		const data = this.data;
		const settings = this.settings;
		if (!data || !settings) return;

		const nodeR = settings.nodeSize;
		this.worldLabelFont = `${LABEL_WEIGHT} ${settings.labelSize}px ${data.fontFamily}`;
		this.world = {
			nodeR,
			glowOuter: nodeR * GLOW_SCALE,
			labelSize: settings.labelSize,
			labelGap: LABEL_GAP,
		};
		const visible = this.visible;
		const isVisible = (id: string) => !visible || visible.has(id);

		// Node discs: one Path2D, one fill() per frame. Implication nodes
		// are pure geometry — never a disc, never a label, never picked.
		const nodesPath = new Path2D();
		for (const n of data.nodes) {
			if (!isVisible(n.id) || isImpNodeId(n.id)) continue;
			nodesPath.moveTo(n.x + nodeR, n.y);
			nodesPath.arc(n.x, n.y, nodeR, 0, Math.PI * 2);
		}
		this.nodesPath = nodesPath;
		// Knowledge overlay: the same discs, split by fill colour; due nodes
		// also get a ring just outside the disc.
		this.colorPaths = [];
		this.ringPath = null;
		const k = this.knowledge;
		if (k) {
			const byColor = new Map<string, Path2D>();
			const rings = new Path2D();
			const ringR = nodeR * RING_SCALE;
			for (const n of data.nodes) {
				if (!isVisible(n.id) || isImpNodeId(n.id)) continue;
				const style = k.byNode.get(n.id);
				const color = style?.color ?? k.fallback;
				let path = byColor.get(color);
				if (!path) byColor.set(color, (path = new Path2D()));
				path.moveTo(n.x + nodeR, n.y);
				path.arc(n.x, n.y, nodeR, 0, Math.PI * 2);
				if (style?.due) {
					rings.moveTo(n.x + ringR, n.y);
					rings.arc(n.x, n.y, ringR, 0, Math.PI * 2);
				}
			}
			this.colorPaths = [...byColor].map(([color, path]) => ({ color, path }));
			this.ringPath = rings;
		}

		// Edge shafts + arrowheads (rendering arc, owner 2026-09-30): all
		// arrows are PLAIN single shafts — the old double-shaft glyph is
		// gone entirely. An argument's geometry: lines INTO an implication
		// node are HEADLESS and run all the way to the imp node's CENTER
		// (co-premise lines converge to a point); the line OUT of it starts
		// at the center and its arrowhead lands on the conclusion's disc
		// edge. Single-premise arguments arrive here as ordinary
		// proposition→proposition edges and draw exactly like any arrow.
		const arrowLen = settings.arrowLength;
		const shafts = new Path2D();
		const heads = new Path2D();
		for (const e of data.edges) {
			if (!isVisible(e.from) || !isVisible(e.to)) continue;
			const a = this.nodeById.get(e.from);
			const b = this.nodeById.get(e.to);
			if (!a || !b) continue;
			const intoImp = isImpNodeId(e.to);
			const outOfImp = isImpNodeId(e.from);
			const g = arrowGeometry(a, b, outOfImp ? 0 : nodeR, intoImp ? 0 : nodeR, arrowLen);
			if (!g) continue;
			shafts.moveTo(g.shaftFrom.x, g.shaftFrom.y);
			if (intoImp) {
				// toRadius 0 put the tip AT the imp node's center: the
				// headless shaft terminates there (no head triangle).
				shafts.lineTo(g.tip.x, g.tip.y);
			} else {
				shafts.lineTo(g.shaftTo.x, g.shaftTo.y);
				heads.moveTo(g.tip.x, g.tip.y);
				heads.lineTo(g.left.x, g.left.y);
				heads.lineTo(g.right.x, g.right.y);
				heads.closePath();
			}
		}
		this.shaftsPath = shafts;
		this.headsPath = heads;

		// Cluster regions are NOT built here: they rasterize into their own
		// low-res bitmap (see buildRegions), on their own rebuild schedule
		// (live-sim frames skip 2 of 3 rebuilds and blit the last bitmap).

		// Label wrapping: measureText once per node per geometry build,
		// never per frame. Wrap width keeps the bigger-label/bigger-wrap
		// behavior from the sigma era.
		this.labelLines = new Map();
		const ctx = this.ctx;
		const prevFont = ctx.font;
		ctx.font = this.worldLabelFont;
		const maxW = LABEL_MAX_WIDTH * (settings.labelSize / LABEL_SIZE);
		for (const n of data.nodes) {
			if (isVisible(n.id) && !isImpNodeId(n.id)) this.labelLines.set(n.id, wrapLabel(ctx, n.label, maxW));
		}
		ctx.font = prevFont;
	}

	/** (Re)create the live sim from data.nodes at their current
	 *  positions + the current physics tuning. Called by setData and
	 *  setPhysicsTuning. */
	private buildSim(): void {
		const data = this.data;
		if (!data || data.nodes.length === 0) {
			this.sim = null;
			this.simById = new Map();
			return;
		}
		this.sim = createGraphSimulation(data.nodes, data.edges, liveSimOptions(data, this.physicsTuning));
		this.simById = new Map(data.nodes.map((n) => [n.id, n as LayoutNode]));
		// Hygiene (2026-09-23 fix wave): a fresh sim starts at alpha 1 and
		// never decays while stopped — so the first post-rebuild drag would
		// re-anneal the whole graph at full strength (alphaTarget(0.3)
		// glides DOWN from 1 instead of gently up from rest). Initialize at
		// the settle floor so first-drag behavior matches steady-state
		// drags. setPhysicsTuning still rehearses its explicit alpha(1)
		// when a full re-anneal IS the point.
		this.sim.alpha(SIM_SETTLE_ALPHA);
	}

	/** Rasterize cluster regions into the low-res world-space bitmap.
	 *  Runs on data/visibility/settings changes at rest, and every
	 *  REGION_EVERY-th frame while the live sim moves nodes (the in-between
	 *  frames blit the previous bitmap — one sim step of staleness at
	 *  120fps is invisible). Positions come straight from data.nodes. */
	private buildRegions(): void {
		const data = this.data;
		if (!data || data.clusters.length === 0) {
			this.regionCanvas = null;
			this.regionRect = null;
			this.regionMeta = [];
			return;
		}
		const visible = this.visible;
		const isVisible = (id: string): boolean => !visible || visible.has(id);

		const tuning = this.regionTuning;
		// Dilation is WORLD units (the 2026-09-15 pivot) — the region stroke
		// half-width comes straight from the setting, no kFit.

		// World rect over VISIBLE cluster members (regions cover members
		// and their intra-cluster edges — nothing else).
		let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
		for (const c of data.clusters) {
			for (const id of c.members) {
				if (!isVisible(id)) continue;
				const n = this.nodeById.get(id);
				if (!n) continue;
				if (n.x < minX) minX = n.x;
				if (n.x > maxX) maxX = n.x;
				if (n.y < minY) minY = n.y;
				if (n.y > maxY) maxY = n.y;
			}
		}
		if (minX > maxX) {
			this.regionCanvas = null;
			this.regionRect = null;
			this.regionMeta = [];
			return;
		}

		// Which cluster is a node in (for intra-cluster edges)?
		const clusterOf = new Map<string, number>();
		data.clusters.forEach((c, i) => {
			for (const id of c.members) clusterOf.set(id, i);
		});

		// Label anchors ALWAYS compute (cheap — a centroid pass, no canvas):
		// cluster labels follow their own `clusterLabels` setting and must
		// survive the region paint being turned off.
		this.regionMeta = [];
		data.clusters.forEach((cluster) => {
			let members = 0;
			let sumX = 0;
			let sumY = 0;
			for (const id of cluster.members) {
				if (!isVisible(id)) continue;
				const n = this.nodeById.get(id);
				if (!n) continue;
				members++;
				sumX += n.x;
				sumY += n.y;
			}
			if (members > 0) {
				this.regionMeta.push({
					id: cluster.id,
					label: cluster.label || null,
					cx: sumX / members,
					cy: sumY / members,
					hue: clusterHue(cluster.id),
					lines: null,
				});
			}
		});

		// Wrap the region labels ONCE per geometry build, at their
		// SCREEN-fixed size (viewer-relative labels — this px size is what
		// lands on screen at any zoom, so the wrap never goes stale mid-
		// camera-move). Session names are short; file paths are not (wave
		// 7) — the cap + ellipsis keeps the footprint bounded.
		const settings = this.settings;
		if (settings) {
			const ctx = this.ctx;
			const prevFont = ctx.font;
			ctx.font = `${LABEL_WEIGHT} ${settings.clusterLabelSize}px ${data.fontFamily}`;
			this.regionWrapW = regionLabelMaxWidth(this.viewW);
			for (const rm of this.regionMeta) {
				rm.lines = rm.label
					? wrapRegionLabel(rm.label, this.regionWrapW, REGION_LABEL_MAX_LINES, (s) => ctx.measureText(s).width)
					: null;
			}
			ctx.font = prevFont;
		}

		// THE off switch (user 2026-09-15): compute is skipped, not just
		// paint hidden — no splat, no blur, no readback, no bitmap, no
		// blit. Everything below this return is the bitmap path.
		if (!tuning.enabled) {
			this.regionCanvas = null;
			this.regionRect = null;
			return;
		}

		// Bitmap sizing: longest world span maps to `bitmap` px. The rect
		// is padded by the stroke half-width (dilation) plus the blur
		// reach so nothing clips at the bitmap edge.
		//
		// The blur reach is WORLD units (the 2026-09-15 pivot's last step):
		// tuning.blur IS the world reach, canonical like dilation — it no
		// longer scales with the graph's span (the old blurW = blur ×
		// span/bitmap read 6× softer on a 338-node graph than on a
		// 13-node one). This also makes the 2026-09-14 search-collapse fix
		// structural: a world-unit blur cannot be coupled to any cell, so
		// the old `cellRef` anchor is gone.
		const dilationW = tuning.dilation;
		const blurW = tuning.blur;
		const padWorld = dilationW + blurW * 2;
		// Cell floor: a single visible node (span 0) zeroed the cell and
		// blew the bitmap dims to Infinity (getImageData TypeError). The
		// floor is the padded rect's own reach, so dims stay finite (long
		// side ≤ bitmap · (1 + span/2·pad)) however tight the search.
		const spanNow = Math.max(maxX - minX, maxY - minY);
		const cell = Math.max(spanNow, padWorld * 2) / tuning.bitmap;
		minX -= padWorld;
		minY -= padWorld;
		maxX += padWorld;
		maxY += padWorld;
		const spanX = maxX - minX;
		const spanY = maxY - minY;
		const bw = Math.max(1, Math.ceil(spanX / cell));
		const bh = Math.max(1, Math.ceil(spanY / cell));
		let rc = this.regionCanvas;
		if (!rc) {
			rc = document.createElement("canvas");
			this.regionCanvas = rc;
		}
		if (rc.width !== bw || rc.height !== bh) {
			rc.width = bw;
			rc.height = bh; // also clears
		}
		// willReadFrequently: the blur step getImageData/putImageData every
		// rebuild — Chrome keeps this canvas on the CPU instead of GPU-
		// shuttling it.
		const rctx = rc.getContext("2d", { willReadFrequently: true });
		if (!rctx) return;
		rctx.clearRect(0, 0, bw, bh);
		rctx.lineCap = "round";
		rctx.lineWidth = (dilationW * 2) / cell;

		// The region IS the dilated skeleton: intra-cluster edges as
		// round-cap strokes (Minkowski dilation). NO blanket per-node discs
		// — they double-counted where nodes sit on edges (user-identified
		// hot spots, when clusters were edge-based).
		data.clusters.forEach((cluster, ci) => {
			const hue = clusterHue(cluster.id);
			// Full-opacity strokes: alpha is applied ONCE at the very end
			// (dilate at 1 → blur → scale by edgeAlpha). Baking per-stroke
			// alpha in here made source-over stacking ACCUMULATE it — an
			// orphan disc overlapping anything read as a darker double-
			// counted spot (user report 2026-09-14). At alpha 1 the alpha
			// channel is a pure coverage indicator: overlaps of any count
			// contribute exactly 1.0.
			rctx.strokeStyle = `hsla(${hue}, 65%, ${data.colors.clusterLightness.ring}%, 1)`;
			rctx.beginPath();
			// Endpoints actually covered by a stroke's round caps.
			const touched = new Set<string>();
			for (const e of data.edges) {
				if (clusterOf.get(e.from) !== ci) continue;
				if (clusterOf.get(e.to) !== ci) continue;
				// Search filter: stroke only fully-visible edges. Invisible-node
				// segments still stroked into the (visible-only) bitmap cut
				// diagonal hue streaks across other clusters' regions (user-
				// reported 2026-09-14) — rect, discs, and anchors already filter.
				if (!isVisible(e.from) || !isVisible(e.to)) continue;
				const a = this.nodeById.get(e.from);
				const b = this.nodeById.get(e.to);
				if (!a || !b) continue;
				rctx.moveTo((a.x - minX) / cell, (a.y - minY) / cell);
				rctx.lineTo((b.x - minX) / cell, (b.y - minY) / cell);
				touched.add(e.from);
				touched.add(e.to);
			}
			rctx.stroke();

			// Member discs for the SEMANTIC era (DECIDED 2026-09-13): clusters
			// are now topics by meaning, and many members (orphans, isolated
			// micro-topics) share NO intra-cluster edge with anyone — edge
			// strokes alone left them completely uncolored. A disc (same
			// radius as a round cap = dilation) covers exactly the members no
			// stroke reached: every member is painted by its edges' caps OR
			// one disc, never both — the no-double-counting rule survives.
			rctx.fillStyle = `hsla(${hue}, 65%, ${data.colors.clusterLightness.ring}%, 1)`;
			const discR = dilationW / cell;
			for (const id of cluster.members) {
				if (touched.has(id) || !isVisible(id)) continue;
				const n = this.nodeById.get(id);
				if (!n) continue;
				rctx.beginPath();
				rctx.arc((n.x - minX) / cell, (n.y - minY) / cell, discR, 0, Math.PI * 2);
				rctx.fill();
			}
		});

		// THE blur + alpha (in that order, by design — user-decided
		// 2026-09-14): 3 box-blur rounds on the premultiplied bitmap,
		// THEN scale the whole field by edgeAlpha once. Bilinear
		// upscaling alone is no blur at all (tent ramps — the JPEG look);
		// this makes the field genuinely smooth before the blit. The
		// radius is the world reach ÷ cell, rounded to an integer
		// (boxBlurRound indexes with the loop counter) with a 1px floor —
		// a graph whose cell exceeds the blur reach still gets one pixel
		// of softening rather than aliasing to zero. Radius 0 (blur off)
		// still runs this path — boxBlurRound
		// copies — so the end-alpha applies uniformly with or without
		// blur.
		{
			const blurPx = tuning.blur > 0 ? Math.max(1, Math.round(blurW / cell)) : 0;
			const img = rctx.getImageData(0, 0, bw, bh);
			const n = bw * bh * 4;
			if (this.blurBufA.length < n) {
				this.blurBufA = new Float32Array(n);
				this.blurBufB = new Float32Array(n);
				this.blurBufTmp = new Float32Array(n);
			}
			// Exact-length views over the reused buffers (every cell is
			// rewritten below, so no clearing).
			const a = this.blurBufA.subarray(0, n);
			for (let i = 0; i < n; i += 4) {
				const alpha = img.data[i + 3]! / 255;
				a[i] = img.data[i]! * alpha;
				a[i + 1] = img.data[i + 1]! * alpha;
				a[i + 2] = img.data[i + 2]! * alpha;
				a[i + 3] = img.data[i + 3]!;
			}
			const b = this.blurBufB.subarray(0, n);
			const tmp = this.blurBufTmp.subarray(0, n); // scratch inside each round only
			boxBlurRound(a, tmp, b, bw, bh, blurPx); // a → b
			boxBlurRound(b, tmp, a, bw, bh, blurPx); // b → a
			boxBlurRound(a, tmp, b, bw, bh, blurPx); // a → b (result)
			// Unpremultiply back into pixels; scale the alpha by edgeAlpha
			// HERE — the one, final application. Result: constant interior
			// alpha everywhere covered, tapering only across the blur edges.
			for (let i = 0; i < n; i += 4) {
				const alpha = b[i + 3]!;
				if (alpha <= 0) {
					img.data[i] = 0;
					img.data[i + 1] = 0;
					img.data[i + 2] = 0;
					img.data[i + 3] = 0;
				} else {
					// Un-premultiply: pm = c * a/255, so c = pm / a * 255.
					img.data[i] = Math.round((b[i]! / alpha) * 255);
					img.data[i + 1] = Math.round((b[i + 1]! / alpha) * 255);
					img.data[i + 2] = Math.round((b[i + 2]! / alpha) * 255);
					img.data[i + 3] = Math.round(alpha * tuning.edgeAlpha);
				}
			}
			rctx.putImageData(img, 0, 0);
		}
		this.regionRect = { minX, minY, w: spanX, h: spanY };
	}

	/** THE draw function: every layer, one frame, one camera. All drawing
	 *  happens in WORLD coordinates under the camera transform; nothing is
	 *  recomputed per frame except layer styling. */
	private draw(): void {
		this.dirty = false;
		const data = this.data;
		const settings = this.settings;
		if (!data || !settings) return;
		const w = this.canvas.clientWidth;
		const h = this.canvas.clientHeight;
		const dpr = cappedDpr(window.devicePixelRatio || 1, this.coarse);
		const ctx = this.ctx;

		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, w, h);

		this.frameCount++;
		// Regions: rebuild on stale geometry at rest; during the live sim,
		// every REGION_EVERY-th frame (others blit the last bitmap).
		if (
			this.regionBuiltVersion !== this.geoVersion &&
			(!this.simActive || this.frameCount % REGION_EVERY === 0)
		) {
			this.buildRegions();
			this.regionBuiltVersion = this.geoVersion;
		}
		if (this.builtVersion !== this.geoVersion) this.buildGeometry();
		if (!this.nodesPath) return;

		const { x: tx, y: ty, k } = this.transform;
		// THE camera: one transform, then everything is world coordinates.
		ctx.setTransform(dpr * k, 0, 0, dpr * k, dpr * tx, dpr * ty);

		const ratio = zoomRatioOf(this.kFit, k);
		const nodeAlpha = labelAlpha(ratio, settings.labelZoom);
		const regionAlpha = 1 - nodeAlpha;
		const { nodeR, glowOuter } = this.world;

		// 1. Cluster regions: one tiny world-space bitmap blit. The upscale
		//    blur is the region softness; adjacent cluster tints blend
		//    source-over where they overlap (decided: multiply is invisible
		//    on the dark background).
		if (this.regionCanvas && this.regionRect) {
			const { minX, minY, w, h } = this.regionRect;
			ctx.imageSmoothingEnabled = true;
			ctx.drawImage(this.regionCanvas, minX, minY, w, h);
		}

		// 3. Edges: shafts + arrowheads from cached paths; width constant on
		// screen (÷ k), geometry in world units (scales with the graph).
		// Supports shafts: a second, thinner stroke (owner, 2026-09-29) —
		// heads share the one fill at full geometry (shaft-only ruling).
		// A true 0-width stroke is undefined on canvas: the ratio's 0 end
		// floors to a hairline (0.5px on screen — hiding is the toggle's).
		if (settings.edgeWidth > 0) {
			ctx.strokeStyle = data.colors.edge;
			ctx.fillStyle = data.colors.edge;
			ctx.lineWidth = settings.edgeWidth / k;
			ctx.lineCap = "round";
			ctx.stroke(this.shaftsPath);
			ctx.fill(this.headsPath);
		}

		// 4. Nodes: one cached Path2D, one fill.
		if (this.knowledge && this.ringPath) {
			for (const { color, path } of this.colorPaths) {
				ctx.fillStyle = color;
				ctx.fill(path);
			}
			// Due ring on top of the state colour: a thin world-unit stroke.
			ctx.strokeStyle = this.knowledge.ringColor;
			ctx.lineWidth = nodeR * RING_WIDTH_SCALE;
			ctx.stroke(this.ringPath);
		} else {
			ctx.fillStyle = data.colors.node;
			ctx.fill(this.nodesPath);
		}

		// 6. Node labels — one global gate, faded together. World-scaled
		// with the graph (they grow as you zoom in, Obsidian-style).
		// On touch the labels also need legible on-screen size (a phone's fit
		// zoom puts them at 2-3px).
		const sizeAlpha = this.coarse ? labelSizeAlpha(this.world.labelSize, k) : 1;
		const labelsAlpha = nodeAlpha * sizeAlpha;
		const always = this.alwaysLabels;
		if (labelsAlpha > 0.01 || always !== null) {
			ctx.save();
			ctx.font = this.worldLabelFont;
			// An always-on name never drops below MIN_ALWAYS_LABEL_PX on screen (it is scaled up about
			// its node instead of hidden) and avoids the always-on names placed before it (below its
			// node, else above, else skipped); the zoom-gated labels keep the home graph's rules.
			const boost = Math.min(Math.max(MIN_ALWAYS_LABEL_PX / (this.world.labelSize * k), 1), 4);
			const sides = always !== null ? this.placementAt(k) : null;
			const { nodeR, labelGap, labelSize } = this.world;
			for (const [id, lines] of this.labelLines) {
				const n = this.nodeById.get(id);
				if (!n) continue;
				const isAlways = always === "all" || always?.has(id) === true;
				const side = isAlways ? sides?.get(id) : undefined;
				if (isAlways && !side) continue; // collided both ways: the node stays clickable
				ctx.globalAlpha = isAlways ? 1 : labelsAlpha;
				if (!isAlways && labelsAlpha <= 0.01) continue;
				if (isAlways) {
					ctx.save();
					ctx.translate(n.x, n.y);
					ctx.scale(boost, boost);
					const blockH = lines.length * labelSize * LABEL_LINE_HEIGHT;
					drawNameLines(ctx, 0, side === "above" ? -2 * (nodeR + labelGap) - blockH : 0, lines, this.world, data.colors.label);
					ctx.restore();
				} else {
					drawNameLines(ctx, n.x, n.y, lines, this.world, data.colors.label);
				}
			}
			ctx.restore();
		}

		// 6b. Selected glow: persistent (touch has no hover), same halo as hover.
		if (this.selectedId && (!this.visible || this.visible.has(this.selectedId))) {
			const sel = this.nodeById.get(this.selectedId);
			if (sel) {
				const glow = ctx.createRadialGradient(sel.x, sel.y, nodeR, sel.x, sel.y, glowOuter);
				glow.addColorStop(0, rgbaFromHex(data.colors.node, GLOW_ALPHA * 2));
				glow.addColorStop(1, rgbaFromHex(data.colors.node, 0));
				ctx.fillStyle = glow;
				ctx.beginPath();
				ctx.arc(sel.x, sel.y, glowOuter, 0, Math.PI * 2);
				ctx.arc(sel.x, sel.y, nodeR, 0, Math.PI * 2, true);
				ctx.fill("evenodd");
			}
		}

		// 7. Hover glow (topmost): halo in the node's color + the brightened
		// name, both on the SAME fade factor. World units like everything
		// else. Shows even when labels are zoomed out (hover is its own
		// affordance, not a label).
		if (this.hoverNode && this.hoverFade > 0.02) {
			const n = this.visible && !this.visible.has(this.hoverNode.id)
				? null // filtered out by search — no glow on hidden nodes
				: this.hoverNode;
			if (n) {
				const glow = ctx.createRadialGradient(n.x, n.y, nodeR, n.x, n.y, glowOuter);
				glow.addColorStop(0, rgbaFromHex(data.colors.node, GLOW_ALPHA * this.hoverFade));
				glow.addColorStop(1, rgbaFromHex(data.colors.node, 0));
				ctx.fillStyle = glow;
				ctx.beginPath();
				ctx.arc(n.x, n.y, glowOuter, 0, Math.PI * 2);
				ctx.arc(n.x, n.y, nodeR, 0, Math.PI * 2, true);
				ctx.fill("evenodd");
				ctx.save();
				ctx.globalAlpha = this.hoverFade;
				ctx.font = this.worldLabelFont;
				drawNameLines(ctx, n.x, n.y, this.labelLines.get(n.id) ?? [], this.world, data.colors.hoverText);
				ctx.restore();
			}
		}

		// 8. Cluster region labels — THE TOPMOST layer (user 2026-09-16:
		// node labels and hover names drew over them before; region labels
		// must never be occluded by content). Inverse-gated on THE zoom
		// control (visible zoomed-out, fading as node labels come in).
		// Viewer-relative by design (UI, not graph content): drawn at the
		// world centroid with a font of clusterLabelSize / k — a constant
		// size on screen at any zoom (user-tunable since 2026-09-16).
		// Wave 7: labels are session names / file paths — pre-wrapped at
		// the geometry build (cap + ellipsis), drawn centered on the
		// centroid line by line.
		if (settings.clusterLabels && regionAlpha > 0.01) {
			ctx.save();
			ctx.globalAlpha = regionAlpha;
			ctx.font = `${LABEL_WEIGHT} ${settings.clusterLabelSize / k}px ${data.fontFamily}`;
			ctx.textAlign = "center";
			ctx.textBaseline = "middle";
			// Screen px ÷ k = world units — the lines stay evenly spaced
			// at a constant on-screen pitch at any zoom.
			const lineH = (settings.clusterLabelSize * REGION_LABEL_LINE_HEIGHT) / k;
			for (const rm of this.regionMeta) {
				if (!rm.lines) continue;
				ctx.fillStyle = `hsla(${rm.hue}, 55%, ${data.colors.clusterLightness.label}%, 0.85)`;
				const firstOffset = (-(rm.lines.length - 1) / 2) * lineH;
				for (let i = 0; i < rm.lines.length; i++) {
					ctx.fillText(rm.lines[i]!, rm.cx, rm.cy + firstOffset + i * lineH);
				}
			}
			ctx.restore();
		}
	}
}
