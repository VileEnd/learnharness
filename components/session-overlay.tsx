"use client";

import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import { MaximizeIcon, MinusIcon, PlusIcon, XIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { useBackDismiss } from "@/components/use-back-dismiss";
import { isTopModal, useModal } from "@/components/ui/use-modal";
import { useCoarsePointer } from "@/components/use-coarse-pointer";
import { fitGraphView, fitZoomFor, pinchView, zoomedGraphView, type Pt, type Viewport } from "@/components/pan-zoom";
import { MERMAID_FONT_SIZE, NARROW_WIDTH, diagramReady, loadDiagram, renderMermaid, resolvedChartFont } from "@/components/mermaid-render";
import { MermaidError } from "@/components/mermaid-error";
import { Hint } from "@/components/ui/hint";
import { SvgImage } from "@/components/artifacts/svg-image";

/**
 * SESSION-SCOPED OVERLAYS (owner wave, 2026-09-19): the "fullscreen"
 * expansions — the plan focus, this mermaid focus — do NOT cover the app
 * chrome. They mount ABSOLUTE INSIDE THE SESSION AREA (the `relative` div
 * below the top bar, right of the sidebar, where the transcript and dock
 * live), so the 60px drag bar stays sharp, visible, and draggable and the X
 * can never land in drag territory — the old `fixed inset-0` overlays put it
 * exactly there, which is what drove this redesign. Surface: 80% background +
 * blur (user-decided) — the transcript ghosts through while the focus owns
 * the session area.
 *
 * The chart source registers from wherever it lives in the transcript
 * (md-blocks' expand button) via the context below; the CHAT PAGE owns the
 * open state so this overlay mounts as a sibling of the scroller inside the
 * session area — never inside it (an absolute inset-0 inside the scroller
 * would cover the scrollable extent, not the visible area).
 */

/** The expand seam: md-blocks' mermaid hover button calls openMermaid with
 *  the chart source; the figure card's fullscreen button calls openFigure
 *  with the raw svg (+ its invert state). The chat page (which provides
 *  this context) opens the overlay. Null when no chat page is mounted
 *  (sidebar previews etc.) — the buttons simply don't render there. */
export const SessionMermaidContext = createContext<{
	openMermaid: (chart: string) => void;
	openFigure: (svg: string, inverted: boolean) => void;
} | null>(null);

export function useSessionMermaid() {
	return useContext(SessionMermaidContext);
}

/** A chart svg's natural size — mermaid always emits a viewBox; this is the
 *  extent at zoom 1 (1 svg unit = 1 px), like the plan diagram's natural
 *  size. Figure svgs (2026-10-07) may declare width/height instead — that
 *  pair is the fallback. The final fallback covers a degenerate svg with
 *  neither. Pure. */
export function chartSize(svg: string): { w: number; h: number } {
	const m = /<svg[^>]*\bviewBox="([\d.eE+-]+)\s+([\d.eE+-]+)\s+([\d.eE+-]+)\s+([\d.eE+-]+)"/.exec(svg);
	if (m) {
		const w = Number.parseFloat(m[3]!);
		const h = Number.parseFloat(m[4]!);
		if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) return { w, h };
	}
	const attr = (name: string): number | null => {
		const a = new RegExp(`<svg\\b[^>]*?\\b${name}\\s*=\\s*["'](\\d+(?:\\.\d+)?)(?:px)?["']`, "i").exec(svg);
		if (!a) return null;
		const n = Number.parseFloat(a[1]!);
		return Number.isFinite(n) && n > 0 ? n : null;
	};
	const w = attr("width");
	const h = attr("height");
	if (w !== null && h !== null) return { w, h };
	return { w: 600, h: 400 };
}

/** Resolved reading font stack after mount plus a font-load epoch counter, so
 *  pele measures the chart's own container font and re-measures when webfonts
 *  finish loading even if the CSS font-family string did not change. */
export function useChartFont(targetRef?: RefObject<Element | null>): { fontFamily: string | undefined; fontEpoch: number } {
	const [state, setState] = useState<{ fontFamily: string | undefined; fontEpoch: number }>({
		fontFamily: undefined,
		fontEpoch: 0,
	});
	useEffect(() => {
		const refresh = (bumpEpoch = false) => {
			const next = resolvedChartFont(targetRef?.current);
			setState((prev) => {
				const epoch = bumpEpoch ? prev.fontEpoch + 1 : prev.fontEpoch;
				return prev.fontFamily === next && prev.fontEpoch === epoch ? prev : { fontFamily: next, fontEpoch: epoch };
			});
		};
		refresh(false);
		let cancelled = false;
		const onFontsLoaded = () => {
			if (!cancelled) refresh(true);
		};
		void document.fonts?.ready.then(onFontsLoaded);
		document.fonts?.addEventListener?.("loadingdone", onFontsLoaded);
		// The reading font is set on <html> (appearance <style>, data-theme).
		const observer = typeof MutationObserver !== "undefined" ? new MutationObserver(() => refresh(false)) : null;
		observer?.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class", "data-theme"] });
		return () => {
			cancelled = true;
			document.fonts?.removeEventListener?.("loadingdone", onFontsLoaded);
			observer?.disconnect();
		};
	}, [targetRef]);
	return state;
}

/** The column's width in chart px at the reference size (the width the em
 *  cap lets a chart use), but only while it is narrower than NARROW_WIDTH —
 *  otherwise undefined, so wide columns re-render nothing on resize. Read
 *  from the enclosing `.lh-prose` (it outlives the skeleton/chart swap). */
function useNarrowWidth(targetRef: RefObject<Element | null>, enabled: boolean): number | undefined {
	const [width, setWidth] = useState<number | undefined>(undefined);
	useEffect(() => {
		const el = targetRef.current;
		if (!enabled || !el || typeof ResizeObserver === "undefined") return;
		const column = el.closest(".lh-prose") ?? el.parentElement ?? el;
		const measure = () => {
			// The current holder (the skeleton the effect saw may be gone).
			const fs = Number.parseFloat(getComputedStyle(targetRef.current ?? column).fontSize);
			const w = column.clientWidth;
			if (!(fs > 0) || !(w > 0)) return;
			const units = Math.floor(((w * MERMAID_FONT_SIZE) / fs) / 8) * 8;
			setWidth(units < NARROW_WIDTH ? units : undefined);
		};
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(column);
		return () => ro.disconnect();
	}, [targetRef, enabled]);
	return enabled ? width : undefined;
}

/** One chart, rendered with pele (components/mermaid-render.ts) for the inline
 *  block and the overlay. The diagram type's code (and temml for TeX labels)
 *  loads on first use; until then `loading`. Once loaded the render is
 *  synchronous, so a source change replaces the svg in the same commit (no
 *  stale frame). `chart` undefined renders nothing. `idPrefix` keeps svg ids
 *  unique per instance. A failed chunk load shows as an error with retry.
 *  `fitColumn` (the inline block) lets a wide chart flip direction in a
 *  narrow column (useNarrowWidth); the overlay shows natural size. */
export function useDiagram(
	chart: string | undefined,
	targetRef: RefObject<Element | null>,
	idPrefix: string,
	fitColumn = false,
): { svg: string | null; error: string | null; loading: boolean; retry: () => void } {
	const { fontFamily, fontEpoch } = useChartFont(targetRef);
	const maxWidth = useNarrowWidth(targetRef, fitColumn);
	const [attempt, setAttempt] = useState(0);
	const [loaded, setLoaded] = useState(0);
	const [loadError, setLoadError] = useState<string | null>(null);
	const ready = chart !== undefined && diagramReady(chart);
	useEffect(() => {
		if (chart === undefined || diagramReady(chart)) return;
		let cancelled = false;
		setLoadError(null);
		loadDiagram(chart).then(
			() => {
				if (!cancelled) setLoaded((n) => n + 1);
			},
			(e: unknown) => {
				if (!cancelled) setLoadError(e instanceof Error ? e.message : String(e));
			},
		);
		return () => {
			cancelled = true;
		};
	}, [chart, attempt]);
	const result = useMemo(() => {
		if (chart === undefined || !ready) return null;
		void attempt;
		void fontEpoch;
		void loaded;
		return renderMermaid(chart, fontFamily, idPrefix, maxWidth);
	}, [chart, ready, fontFamily, fontEpoch, idPrefix, attempt, loaded, maxWidth]);
	const error = result ? result.error : chart !== undefined ? loadError : null;
	return {
		svg: result?.svg ?? null,
		error,
		loading: chart !== undefined && result === null && error === null,
		retry: () => setAttempt((a) => a + 1),
	};
}

/** The diagram focus: the chart at natural size inside a pan/zoom viewport
 *  (the plan popup's fit-floor semantics — fitGraphView/zoomedGraphView in
 *  pan-zoom.ts), Esc/X close. Renders its own copy of the chart through
 *  useDiagram (a per-instance idPrefix avoids svg id collisions with the
 *  inline copy), not the injected inline svg. FIGURE MODE
 *  (2026-10-07): pass a raw `svg` instead of a mermaid `chart` — the same
 *  shell then focuses a figure card's svg on a white stage, with the
 *  caller's invert state carried over (the filter rides the white stage,
 *  exactly like the in-card holder). */
export function MermaidOverlay({
	chart,
	svg: rawSvg,
	inverted = false,
	onClose,
}: {
	chart?: string;
	svg?: string;
	inverted?: boolean;
	onClose: () => void;
}) {
	// ── chart render (own instance, own ids); figure mode uses the raw svg ──
	const dialogRef = useRef<HTMLDivElement>(null);
	const chartId = useId();
	const diagram = useDiagram(rawSvg === undefined ? chart : undefined, dialogRef, `ov-${chartId}`);
	const svg = rawSvg !== undefined ? rawSvg : diagram.svg;
	const error = rawSvg !== undefined ? null : diagram.error;

	// The back gesture (Android back, iOS edge swipe) closes the overlay.
	useBackDismiss(true, onClose);
	useModal(dialogRef, true, "session");

	// Esc closes — claimed at the document level (THE ONE-ESC LAW, owner
	// keyboard round 2026-10-06): one Esc, one action; the window chain
	// (dictation → abort) never fires under a surfaced layer.
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape" && isTopModal(dialogRef.current)) {
				e.preventDefault();
				e.stopPropagation();
				onClose();
			}
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [onClose]);

	// ── pan/zoom viewport (same wiring as the plan popup) ──
	const viewportRef = useRef<HTMLDivElement>(null);
	const [size, setSize] = useState({ w: 0, h: 0 });
	useEffect(() => {
		const el = viewportRef.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
		ro.observe(el);
		return () => ro.disconnect();
	}, []);

	const box = useMemo(() => (svg ? chartSize(svg) : { w: 0, h: 0 }), [svg]);
	const fitZoom = useMemo(() => fitZoomFor(box, size), [box, size]);

	const [view, setView] = useState<Viewport>({ x: 0, y: 0, zoom: 1 });
	const userAdjustedRef = useRef(false);
	const atFloor = view.zoom <= fitZoom + 1e-9;
	const [settled, setSettled] = useState(false);
	const [panning, setPanning] = useState(false);

	useEffect(() => {
		if (atFloor) userAdjustedRef.current = false;
	}, [atFloor]);
	useEffect(() => {
		if (userAdjustedRef.current || !size.w || !size.h || !svg) return;
		setView(fitGraphView(box, size, fitZoom));
		const raf = requestAnimationFrame(() => setSettled(true));
		return () => cancelAnimationFrame(raf);
	}, [fitZoom, size, box, svg]);

	useEffect(() => {
		const el = viewportRef.current;
		if (!el) return;
		const onWheel = (e: WheelEvent) => {
			e.preventDefault();
			const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
			const factor = Math.exp(-dy * 0.0015);
			const rect = el.getBoundingClientRect();
			setView((v) =>
				zoomedGraphView(v, factor, fitZoom, { x: e.clientX - rect.left, y: e.clientY - rect.top }, box, size),
			);
			userAdjustedRef.current = true;
		};
		el.addEventListener("wheel", onWheel, { passive: false });
		return () => el.removeEventListener("wheel", onWheel);
	}, [fitZoom, box, size]);

	const dragRef = useRef<{ px: number; py: number; x: number; y: number; moved: boolean } | null>(null);
	const pointersRef = useRef(new Map<number, Pt>());
	const coarse = useCoarsePointer();
	const startDrag = (e: React.PointerEvent<HTMLDivElement>) => {
		if (e.button !== 0) return;
		if ((e.target as HTMLElement).closest("button")) return;
		// Track every finger: a second one turns the drag into a pinch.
		const r = e.currentTarget.getBoundingClientRect();
		pointersRef.current.set(e.pointerId, { x: e.clientX - r.left, y: e.clientY - r.top });
		e.currentTarget.setPointerCapture(e.pointerId);
		if (pointersRef.current.size > 1) {
			dragRef.current = null;
			setPanning(true);
			return;
		}
		if (atFloor) return;
		dragRef.current = { px: e.clientX, py: e.clientY, x: view.x, y: view.y, moved: false };
		setPanning(true);
		e.currentTarget.classList.add("cursor-grabbing");
	};
	const moveDrag = (e: React.PointerEvent<HTMLDivElement>) => {
		const pts = pointersRef.current;
		if (pts.has(e.pointerId)) {
			const r = e.currentTarget.getBoundingClientRect();
			const prev = [...pts.values()];
			pts.set(e.pointerId, { x: e.clientX - r.left, y: e.clientY - r.top });
			if (pts.size === 2) {
				const next = [...pts.values()];
				setView((v) => pinchView(v, [prev[0]!, prev[1]!], [next[0]!, next[1]!], fitZoom, box, size));
				userAdjustedRef.current = true;
				return;
			}
		}
		const d = dragRef.current;
		if (!d) return;
		d.moved = true;
		setView((v) =>
			v.zoom <= fitZoom + 1e-9 ? v : { ...v, x: d.x + (e.clientX - d.px), y: d.y + (e.clientY - d.py) },
		);
	};
	const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
		pointersRef.current.delete(e.pointerId);
		const d = dragRef.current;
		if (d) {
			dragRef.current = null;
			if (d.moved) userAdjustedRef.current = true;
		}
		setPanning(false);
		e.currentTarget.classList.remove("cursor-grabbing");
	};
	const stepZoom = (factor: number) => {
		userAdjustedRef.current = true;
		setView((v) => zoomedGraphView(v, factor, fitZoom, { x: size.w / 2, y: size.h / 2 }, box, size));
	};
	const fitView = () => {
		userAdjustedRef.current = false;
		if (!size.w || !size.h) return;
		setView(fitGraphView(box, size, fitZoom));
	};

	return (
		<div
			ref={dialogRef}
			data-autofocus
			data-testid="mermaid-overlay"
			// SESSION-SCOPED on md+: mounts absolute inside the chat page's
			// session-area div, right of the sidebar. 80% + blur: the
			// transcript ghosts through (owner decision, 2026-09-19).
			className={cn(
				"flex flex-col bg-background/80 p-4 backdrop-blur-sm md:absolute md:inset-0 md:z-40",
				// Phones: a full-screen sheet above the bottom tabs, inside the safe areas.
				"max-md:fixed max-md:inset-0 max-md:z-50 max-md:bg-background/95 max-md:pt-[max(1rem,env(safe-area-inset-top))] max-md:pb-[max(1rem,env(safe-area-inset-bottom))]",
			)}
			role="dialog"
			aria-modal="true"
			aria-label="Diagram focus"
		>
			<div className="mb-2 flex items-center gap-2">
				<span className="text-sm font-medium">Diagram</span>
				<span className="text-xs text-muted-foreground">from this lesson</span>
				<Hint label="Close" binding="escape" side="left">
<button
					type="button"
					onClick={onClose}
					aria-label="Close"
					data-testid="mermaid-overlay-close"
					className="ml-auto rounded-lg p-1.5 pointer-coarse:p-3 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
				>
					<XIcon className="size-4" />
				</button>
</Hint>
			</div>
			<div
				ref={viewportRef}
				className={cn(
					"relative min-h-0 flex-1 touch-none overflow-hidden rounded-xl border select-none",
					atFloor ? "cursor-default" : "cursor-grab",
				)}
				onPointerDown={startDrag}
				onPointerMove={moveDrag}
				onPointerUp={endDrag}
				onPointerCancel={endDrag}
			>
				{error ? (
					<div className="flex h-full items-center justify-center p-4">
						<MermaidError chart={chart ?? ""} error={error} retry={diagram.retry} />
					</div>
				) : svg ? (
					<>
						<div
							className="absolute top-0 left-0 origin-top-left"
							style={{
								width: `${box.w}px`,
								transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`,
								// Hidden until the first fit has APPLIED: the fit runs in an
							// effect (after paint), and the chart would otherwise flash
							// at the initial top-left zoom:1 state for a frame (the
							// owner saw exactly that; transition-gating alone doesn't
							// hide it — VISIBILITY must be gated on settled too).
								opacity: settled ? 1 : 0,
								transition:
									panning || !settled
										? "none"
										: "transform 180ms ease-out, opacity 160ms ease-out",
							}}
						>
							{/* Figures share the card's image boundary and white backing.
							    Mermaid keeps its inline renderer; globals.css removes
							    its max-width cap so it fills the natural-size box. */}
							{rawSvg !== undefined ? (
								<div
									data-lh-overlay-chart
									className="bg-white"
									style={inverted ? { filter: "invert(1) hue-rotate(180deg)" } : undefined}
								>
									<SvgImage svg={svg} className="block h-auto w-full" />
								</div>
							) : (
								<div
									data-lh-overlay-chart
									className="[&_svg]:h-auto [&_svg]:w-full"
									dangerouslySetInnerHTML={{ __html: svg }}
								/>
							)}
						</div>
						<div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-between p-2">
							<span className="text-xs text-muted-foreground-60">{coarse ? "Drag to pan · pinch to zoom" : "Drag to pan · scroll to zoom"}</span>
							<div className="flex gap-1">
								<Hint label="Zoom out" side="bottom">
<button
									type="button"
									aria-label="Zoom out"
									onClick={() => stepZoom(1 / 1.25)}
									className="pointer-events-auto flex size-7 pointer-coarse:size-11 items-center justify-center rounded-md border border-border/70 bg-card/80 text-muted-foreground backdrop-blur transition-colors hover:bg-accent hover:text-foreground"
								>
									<MinusIcon className="size-3.5" />
								</button>
</Hint>
								<Hint label="Fit diagram to view" side="bottom">
<button
									type="button"
									aria-label="Fit diagram to view"
									onClick={fitView}
									className="pointer-events-auto flex size-7 pointer-coarse:size-11 items-center justify-center rounded-md border border-border/70 bg-card/80 text-muted-foreground backdrop-blur transition-colors hover:bg-accent hover:text-foreground"
								>
									<MaximizeIcon className="size-3.5" />
								</button>
</Hint>
								<Hint label="Zoom in" side="bottom">
<button
									type="button"
									aria-label="Zoom in"
									onClick={() => stepZoom(1.25)}
									className="pointer-events-auto flex size-7 pointer-coarse:size-11 items-center justify-center rounded-md border border-border/70 bg-card/80 text-muted-foreground backdrop-blur transition-colors hover:bg-accent hover:text-foreground"
								>
									<PlusIcon className="size-3.5" />
								</button>
</Hint>
							</div>
						</div>
					</>
				) : (
					<div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
						<span className="inline-block size-4 animate-spin rounded-full border border-current border-b-2" />
						Rendering diagram…
					</div>
				)}
			</div>
		</div>
	);
}
