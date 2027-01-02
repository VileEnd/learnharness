"use client";

/**
 * THE CANVAS WORKSPACE (PR 2): a session-area overlay for an agent-posed canvas task (work / sketch) or a
 * practice problem with `canvas: true`. Mounted like MermaidOverlay (a sibling of the scroller inside the
 * session area, never fixed inset-0, so the top bar and sidebar stay), it claims Esc at the document level
 * (one Esc minimises) and the back gesture, and its "Your thinking" field claims dictation while open.
 *
 * The working scene autosaves to the server draft (PUT drafts/<callId>, 2 s debounce, revisioned) and is
 * mirrored to localStorage on every change; on open the newer of the two wins (draft.ts pickDraft), so going
 * offline mid-task loses nothing. Submit exports the PNG, POSTs it to /drawings and hands the returned
 * drawingId to onSubmit; an empty scene submits text only. Hint sends the same snapshot (and the "Your
 * thinking" draft, kept in the field) with the request and stays open, so the tutor's marks land in view.
 *
 * THE FREE MODE (the drawing pad): the same workspace with no task. Opened from the composer's Draw action or a
 * thinking field's, it has no question, hints, ink or thinking field; "Attach drawing" uploads the drawing (the same
 * /drawings submission) and hands its id to the caller, which attaches it as a card (components/attachments.tsx).
 * Its draft lives under the call id FREE_DRAWING_CALL_ID, so a closed pad loses nothing; attaching clears it.
 *
 * THE BOARD MODE (notes): the persistent canvas of a notes session (draft NOTES_BOARD_ID), usually `embedded` beside
 * the chat: in normal flow, filling its parent, claiming neither Esc, the back gesture, Enter nor dictation. No
 * question, hints, thinking field or Submit; "Check it" hands the selected object (or null) to `onCheck`. The AI
 * writes to the same draft, so a stale-rev 409 is merged (mergeScenes: mine wins a both-edit; an id both sides created goes to theirs, mine renamed) and retried once, and
 * a `boardRefreshKey` bump (the board-changed event) GETs and merges the server board, never while a stroke is in
 * progress (it lands when the gesture ends, so the stroke is kept). A 409 without a draft means the stored board is
 * unreadable: autosave stops for good (the local mirror keeps the work) and the board says so. The tutor's marks
 * on board snapshots are drawn on the live board (components/notes/board-ink.ts) and can be dismissed one call at
 * a time (the call id joins `scene.dismissed`, saved at once).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	ArrowUpRightIcon, CheckIcon, CircleIcon, EraserIcon, EyeIcon, EyeOffIcon, FileTextIcon, HandIcon, HighlighterIcon, ImageIcon, LightbulbIcon, MinusIcon, Minimize2Icon,
	MousePointer2Icon, PencilIcon, PenLineIcon, Redo2Icon, ScanIcon, SigmaIcon, SquareIcon, TableIcon, TypeIcon, Undo2Icon, XIcon,
} from "lucide-react";
import { ToolContentResponse } from "@/components/ai-elements/message";
import { Button } from "@/components/ui/button";
import { joinDictation, useDictationTarget } from "@/components/dictation";
import { enterSends, useEnterSubmits } from "@/components/enter-submits";
import { useAutoGrow, useCoarsePointer } from "@/components/use-coarse-pointer";
import { useBackDismiss } from "@/components/use-back-dismiss";
import { isTopModal, useModal } from "@/components/ui/use-modal";
import type { Viewport } from "@/components/pan-zoom";
import { cn } from "@/lib/utils";
import { useAppearance } from "@/components/settings/appearance";
import { hintsFor, isBoardHint, isInputBoundary, latestTaskMarks, mergeScenes, nextObjectId, resolveTargetRect, sceneBoundingBox, type AnnotationMark, type BlockObject, type Box, type DrawingObject, type DrawingScene, type TableObject, type ImageObject } from "@/src/core";
import { CanvasEngine, type CanvasTool } from "./canvas-engine";
import { fitImageSize, objectBox, PALETTE_NAMES, revealView, screenColor } from "./geometry";
import { CanvasObjectsLayer, uploadAsset } from "./canvas-objects";
import { TeacherInk, teacherInkBoxes, teacherNoteSides } from "./teacher-ink";
import type { Side } from "./note-layout.ts";
import { useDrawingScene, useDrawingScenes } from "./use-drawing-scene";
import { BrailleSpinner } from "@/components/braille-spinner";
import { HintStrip, HintsButton } from "./hints";
import { mergeBoardConflict, pickBoardDraft, pickDraft, readConflict, readLocalDraft, writeLocalDraft, type ServerDraft } from "./draft";
import { markedSnapshotIds, notesMarksOf, type BoardMarks } from "@/components/notes/board-ink";

export const AUTOSAVE_MS = 2000;
/** Browsers refuse a keepalive request whose body is over 64 KiB; stay clear of it. */
const KEEPALIVE_MAX_BYTES = 60 * 1024;
/** The board alert when a save is refused for size (the scene caps), and for any other refusal. */
export const BOARD_TOO_BIG = "This canvas is too big to save. Remove something or start new notes.";
export const BOARD_NOT_SAVED = "This canvas couldn't be saved. Your changes are kept on this device for now.";
/** The drawing pad's draft key (drafts/<callId>.json): one per chat, emptied when a drawing is attached. */
export const FREE_DRAWING_CALL_ID = "free-drawing";
export const EMPTY_SCENE: DrawingScene = { version: 1, objects: [] };
const SIZES = [2, 4, 8] as const;
/** He is "working" this long after an edit: the view does not move under his pen. */
const WORKING_MS = 3_000;

const TOOLS: Array<{ tool: CanvasTool; label: string; Icon: typeof PenLineIcon }> = [
	{ tool: "select", label: "Select", Icon: MousePointer2Icon },
	{ tool: "pan", label: "Pan", Icon: HandIcon },
	{ tool: "pen", label: "Pen", Icon: PenLineIcon },
	{ tool: "pencil", label: "Pencil", Icon: PencilIcon },
	{ tool: "marker", label: "Marker", Icon: HighlighterIcon },
	{ tool: "line", label: "Line", Icon: MinusIcon },
	{ tool: "arrow", label: "Arrow", Icon: ArrowUpRightIcon },
	{ tool: "rect", label: "Rectangle", Icon: SquareIcon },
	{ tool: "ellipse", label: "Ellipse", Icon: CircleIcon },
	{ tool: "eraser", label: "Eraser", Icon: EraserIcon },
	{ tool: "text", label: "Text", Icon: TypeIcon },
	{ tool: "markdown", label: "Markdown", Icon: FileTextIcon },
	{ tool: "latex", label: "LaTeX", Icon: SigmaIcon },
	{ tool: "table", label: "Table", Icon: TableIcon },
	{ tool: "image", label: "Image", Icon: ImageIcon },
];
const PLACE_TOOLS: readonly CanvasTool[] = ["text", "markdown", "latex", "table", "image"];

export interface CanvasWorkspaceProps {
	chatId: string;
	/** The task's tool-call id (work/sketch call, or the practice problem's). */
	callId: string;
	question: string;
	details?: string;
	/** Submit stays disabled until "Your thinking" has text (the agent's requireThinking). */
	requireThinking?: boolean;
	/** text + the uploaded drawing's id (absent for an empty scene). */
	onSubmit: (text: string, drawingId?: string) => void;
	/** The Hint button: the host sends { type: "hint", callId, drawingId?, text? } - a snapshot of the canvas
	 *  (absent for an empty scene) and the trimmed "Your thinking" draft (absent when empty). */
	onHint?: (drawingId?: string, text?: string) => void;
	onMinimize: () => void;
	/** Compaction running: submit would block on the server's gate. */
	compactionRunning?: boolean;
	/** The session record: the teacher's marks on this task's submitted drawings are derived from it (annotationsOf). */
	messages?: readonly unknown[];
	/** A turn is running: a hint request without a reply yet is then "pending" (Getting a hint…), else it is just empty. */
	turnBusy?: boolean;
	/** "free": the drawing pad (no task; Submit attaches the drawing). "board": the notes board (no task, no
	 *  Submit; Check it). Default "task". */
	mode?: "task" | "free" | "board";
	/** In normal flow, filling its parent, instead of an overlay; claims neither Esc, the back gesture, Enter
	 *  nor dictation. */
	embedded?: boolean;
	/** Board: "Check it" with the selected object's id, or null for the whole board. */
	onCheck?: (selectedId: string | null) => void;
	/** Board: "Hint" with the selected object's id, or null for where he is stuck. */
	onAskHint?: (selectedId: string | null) => void;
	/** Bumped when the server draft changed (the tutor wrote); a board or task canvas GETs and merges it. */
	boardRefreshKey?: number;
	/** Hands the host, once on mount, a getter for the current (committed) scene and `snapshot()`: the board as
	 *  the engine holds it now (the board first flushes its pending save), exported and POSTed to /drawings exactly
	 *  as Submit does; resolves to the drawing id
	 *  (undefined for an empty scene) and throws when the upload fails. */
	onSceneRef?: (get: () => DrawingScene, snapshot: () => Promise<string | undefined>) => void;
}

/** Pure: may Submit fire? Something to send, and the required thinking present. */
export function canSubmitWork(s: { text: string; objectCount: number; requireThinking: boolean; busy: boolean }): boolean {
	if (s.busy) return false;
	const text = s.text.trim();
	if (s.requireThinking && text.length === 0) return false;
	return text.length > 0 || s.objectCount > 0;
}

/** Pure: may the canvas Hint fire? The draft is loaded (else the snapshot would miss his work), nothing is
 *  uploading, and no turn runs (a hint sent then would be dropped). */
export function canRequestHint(s: { loaded: boolean; compactionRunning: boolean; busy: boolean; turnBusy: boolean }): boolean {
	return s.loaded && !s.compactionRunning && !s.busy && !s.turnBusy;
}

function nextZ(scene: DrawingScene): number {
	let z = 0;
	for (const o of scene.objects) if (o.z >= z) z = o.z + 1;
	return z;
}

export function CanvasWorkspace({ chatId, callId, question, details, requireThinking = false, onSubmit, onHint, onMinimize, compactionRunning = false, messages = [], turnBusy = false, mode = "task", embedded = false, onCheck, onAskHint, boardRefreshKey = 0, onSceneRef }: CanvasWorkspaceProps) {
	const free = mode === "free";
	const board = mode === "board";
	// A canvas the tutor writes on too (canvas_write): the notes board and the task canvases. Its draft has two
	// writers, so a newer server draft is merged, never adopted whole. The drawing pad is the learner's alone.
	const shared = !free;
	const rootRef = useRef<HTMLDivElement>(null);
	const engineRef = useRef<CanvasEngine | null>(null);
	// The mode on screen comes from the appearance provider (Follow system
	// resolved live). The engine reads it through a ref, outside React.
	const theme = useAppearance().resolvedMode;
	const themeRef = useRef(theme);
	const [scene, setScene] = useState<DrawingScene>(EMPTY_SCENE);
	const sceneRef = useRef<DrawingScene>(EMPTY_SCENE);
	const [view, setView] = useState<Viewport>({ zoom: 1, x: 0, y: 0 });
	const [tool, setToolState] = useState<CanvasTool>("pen");
	const [color, setColor] = useState<string>("ink");
	const [size, setSize] = useState<number>(4);
	const [selected, setSelected] = useState<string | null>(null);
	const [notice, setNotice] = useState<{ text: string; show?: readonly DrawingObject[] } | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [showInk, setShowInk] = useState(true);
	// The marks of the newest marking turn on this task's drawings (a submission or a hint snapshot); null until
	// the teacher annotates.
	const inkDrawing = useMemo(() => latestTaskMarks(messages, callId), [messages, callId]);
	const inkKey = useMemo(() => (inkDrawing ? `${inkDrawing.drawingId}:${JSON.stringify(inkDrawing.marks)}` : ""), [inkDrawing]);
	// The replies to this task's hint requests, derived from the record (so they survive minimise and reload).
	const hints = useMemo(() => hintsFor(messages, callId), [messages, callId]);
	// Pending only while that request is still the newest input (isInputBoundary, the same rule hintsFor ends a
	// hint's window on): a later submission, message, answer or job steer means the running turn is not "getting
	// a hint".
	const newestRequestIsLatestInput = useMemo(() => {
		const id = hints[hints.length - 1]?.requestId;
		for (let i = messages.length - 1; i >= 0; i--) {
			const m = messages[i];
			if (isInputBoundary(m)) return (m as { id?: string }).id === id;
		}
		return false;
	}, [messages, hints]);
	const hintWrittenRef = useRef(false);
	hintWrittenRef.current = newestRequestIsLatestInput && hints.at(-1)?.onCanvas !== undefined;
	// The whole hint turn, not just until its first token: a second tap mid-stream would spend another rung.
	const hintTurnBusy = turnBusy && newestRequestIsLatestInput;
	const [hintsOpen, setHintsOpen] = useState(false);
	const hintsOpenRef = useRef(false);
	hintsOpenRef.current = hintsOpen;
	const [loaded, setLoaded] = useState(false);
	const [thinking, setThinking] = useState("");
	const thinkingRef = useRef("");
	const revRef = useRef(0);
	// Shared canvas: the last draft the server and this canvas shared (the merge base), a server draft waiting for
	// the stroke in progress to end, a refresh asked for while a save ran, and the unreadable stop.
	const baseRef = useRef<DrawingScene>(EMPTY_SCENE);
	const pendingServerRef = useRef<ServerDraft | null>(null);
	const pendingRefreshRef = useRef(false);
	const unreadableRef = useRef(false);
	const [unreadable, setUnreadable] = useState(false);
	// Board: the last save was refused (not a 409): "size" for a board over the caps, else "other". Cleared by a save.
	const [saveFailed, setSaveFailed] = useState<"size" | "other" | null>(null);
	const dirtyRef = useRef(false);
	const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	/** The save on its way, if any; settles once its answer is handled. */
	const savingRef = useRef<Promise<void> | null>(null);
	const pendingImageAt = useRef<{ x: number; y: number } | null>(null);
	const fileRef = useRef<HTMLInputElement>(null);
	const fieldRef = useRef<HTMLTextAreaElement>(null);
	const coarse = useCoarsePointer();
	useAutoGrow(fieldRef, thinking);

	// ── the back gesture and Esc: one Esc, one action (minimise); an embedded board claims neither ──
	useBackDismiss(!embedded, onMinimize);
	const dialogRef = useRef<HTMLDivElement>(null);
	useModal(dialogRef, !embedded, "session");
	useEffect(() => {
		if (embedded) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || !isTopModal(dialogRef.current)) return;
			e.preventDefault();
			e.stopPropagation();
			// One Esc, one action: an open hints panel closes first.
			if (hintsOpenRef.current) setHintsOpen(false);
			else onMinimize();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [onMinimize, embedded]);

	// ── dictation feeds "Your thinking" while the workspace is open ──
	useDictationTarget(
		useCallback((t: string) => {
			const v = joinDictation(thinkingRef.current, t);
			thinkingRef.current = v;
			setThinking(v);
		}, []),
		!free && !board && !embedded,
	);

	// The local mirror; a shared canvas's also carries the merge base, so unsaved edits survive a newer server draft on reopen.
	const mirror = useCallback(
		(scene: DrawingScene, rev: number, dirty: boolean) => writeLocalDraft(chatId, callId, { scene, rev, dirty, ...(shared ? { base: baseRef.current } : {}) }),
		[chatId, callId, shared],
	);

	// What the tutor just wrote is brought into view once; while he is working elsewhere the view is his, and a note
	// offers to show it instead.
	const lastEditRef = useRef(0);
	const unseenRef = useRef<readonly DrawingObject[]>([]);
	const showWritten = (written: readonly DrawingObject[], force = false) => {
		const engine = engineRef.current;
		const r = rootRef.current?.getBoundingClientRect();
		if (!engine || !r || written.length === 0) return;
		// Not on screen (a phone shows the chat tab): shown when the canvas is.
		unseenRef.current = r.width > 0 ? [] : written;
		if (!r.width) return;
		const next = revealView({ w: r.width, h: r.height }, engine.getView(), written.map(objectBox));
		if (!next) return;
		if (force || Date.now() - lastEditRef.current > WORKING_MS) engine.setView(next);
		else setNotice({ text: "Your tutor wrote on the canvas", show: written });
	};
	const showWrittenRef = useRef(showWritten);
	showWrittenRef.current = showWritten;

	// ── shared canvas: adopt a newer server draft, merged with the local one; never mid-stroke ──
	const adoptServer = useCallback((): boolean => {
		const server = pendingServerRef.current;
		if (!server || engineRef.current?.isGesturing()) return false;
		pendingServerRef.current = null;
		const base = baseRef.current;
		const merged = mergeBoardConflict(base, sceneRef.current, server);
		baseRef.current = server.scene;
		revRef.current = merged.rev;
		sceneRef.current = merged.scene;
		// The history stays: each undo/redo entry is rebased onto the server draft (the same renames as the merge,
		// so an undo of a renamed stroke takes back the renamed one), and what the tutor just wrote is a step of its own.
		const known = new Set(base.objects.map((o) => o.id));
		const written = server.scene.objects.filter((o) => o.by === "ai" && !known.has(o.id));
		const writtenIds = new Set(written.map((o) => o.id));
		const without = (s: DrawingScene): DrawingScene => ({ ...s, objects: s.objects.filter((o) => !writtenIds.has(o.id)) });
		const older = without(server.scene);
		engineRef.current?.mergeScene(
			merged.scene,
			(entry, withWrite) => mergeScenes(base, entry, withWrite ? server.scene : older, merged.renames),
			written.length > 0 ? without(merged.scene) : undefined,
		);
		setScene(merged.scene);
		showWrittenRef.current(written);
		dirtyRef.current = merged.save;
		mirror(merged.scene, merged.rev, merged.save);
		return merged.save;
	}, [mirror]);
	// The board's mirror is written with the autosave (debounced), not on every commit: a big board serialised on
	// each stroke costs too much (task and free canvases also mirror per commit, in onSceneChange). writeLocalDraft swallows a quota error, so a full localStorage never blocks the save.
	const mirrorNow = useCallback(() => {
		if (dirtyRef.current) mirror(sceneRef.current, revRef.current, true);
	}, [mirror]);
	const mirrorNowRef = useRef(mirrorNow);
	mirrorNowRef.current = mirrorNow;
	const scheduleSave = useCallback(() => {
		if (saveTimer.current) clearTimeout(saveTimer.current);
		saveTimer.current = setTimeout(() => {
			mirrorNowRef.current();
			void saveNowRef.current();
		}, AUTOSAVE_MS);
	}, []);

	// ── draft save (server, revisioned) ──
	const saveNow = useCallback(async (retry = true): Promise<void> => {
		if (saveTimer.current) clearTimeout(saveTimer.current);
		saveTimer.current = null;
		if (savingRef.current) {
			// What he drew since that save started goes up right after it.
			await savingRef.current;
			return saveNowRef.current();
		}
		if (!dirtyRef.current || unreadableRef.current) return;
		let settled!: () => void;
		savingRef.current = new Promise((resolve) => (settled = resolve));
		const snapshot = sceneRef.current;
		let again = false;
		try {
			const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/drawings/drafts/${encodeURIComponent(callId)}`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ scene: snapshot, baseRev: revRef.current }),
			});
			if (res.ok) {
				const { rev } = (await res.json()) as { rev: number };
				setSaveFailed(null);
				revRef.current = rev;
				baseRef.current = snapshot;
				if (sceneRef.current === snapshot) {
					dirtyRef.current = false;
					mirror(snapshot, rev, false);
				} else {
					mirror(sceneRef.current, rev, true);
				}
			} else if (res.status === 409) {
				const cur = readConflict(await res.json().catch(() => null));
				if (shared) {
					// The tutor (or another device) wrote first. Merge and save again, once; no draft at all
					// means the stored board is unreadable, so stop for good and never PUT over it.
					if (cur === "unreadable") {
						unreadableRef.current = true;
						setUnreadable(true);
					} else {
						pendingServerRef.current = cur;
						// A second conflict on the retry waits for the next autosave instead of looping now.
						if (adoptServer()) {
							if (retry) again = true;
							else scheduleSave();
						}
					}
				} else if (cur !== "unreadable") {
					// Another device saved first: its draft wins; say so.
					revRef.current = cur.rev;
					dirtyRef.current = false;
					sceneRef.current = cur.scene;
					engineRef.current?.setScene(cur.scene);
					setScene(cur.scene);
					mirror(cur.scene, cur.rev, false);
					setNotice({ text: "Updated from your other device" });
				}
			} else if (board) {
				// A refused save (not a conflict) is never silent on the board: over the caps (a 413, or the scene
				// validator's "too many …") it says the board is too big, else that it was not saved.
				const err = ((await res.json().catch(() => null)) as { error?: unknown } | null)?.error;
				setSaveFailed(res.status === 413 || (typeof err === "string" && /^too many /.test(err)) ? "size" : "other");
			}
			// Other failures (offline, 5xx): stay dirty; the local mirror holds the scene.
		} catch {
			/* offline: the next change retries */
		} finally {
			savingRef.current = null;
			settled();
		}
		if (again) return saveNowRef.current(false);
		if (pendingRefreshRef.current) {
			pendingRefreshRef.current = false;
			void refreshRef.current();
		}
	}, [chatId, callId, board, shared, adoptServer, scheduleSave, mirror]);
	const saveNowRef = useRef(saveNow);
	saveNowRef.current = saveNow;

	const onSceneChange = useCallback(
		(next: DrawingScene) => {
			sceneRef.current = next;
			setScene(next);
			dirtyRef.current = true;
			lastEditRef.current = Date.now();
			// A task or free canvas mirrors every commit (it is small, and offline it is the only copy). The board
			// mirrors with its autosave instead (R12: a big board serialised per stroke costs too much); an
			// unreadable board never saves, so it still mirrors on that debounce.
			if (!board) mirror(next, revRef.current, true);
			scheduleSave();
		},
		[board, mirror, scheduleSave],
	);

	// ── shared canvas: the server draft changed (boardRefreshKey): GET it and merge ──
	const refresh = useCallback(async () => {
		if (!shared || unreadableRef.current) return;
		if (savingRef.current) {
			pendingRefreshRef.current = true;
			return;
		}
		let server: ServerDraft | null = null;
		try {
			const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/drawings/drafts/${encodeURIComponent(callId)}`);
			if (res.ok) server = (await res.json()) as ServerDraft;
		} catch {
			/* offline: the next bump or save catches up */
		}
		if (!server || server.rev <= revRef.current) return;
		if (savingRef.current) {
			pendingRefreshRef.current = true;
			return;
		}
		pendingServerRef.current = server;
		if (adoptServer()) scheduleSave();
	}, [shared, chatId, callId, adoptServer, scheduleSave]);
	const refreshRef = useRef(refresh);
	refreshRef.current = refresh;
	const seenRefreshKey = useRef(boardRefreshKey);
	useEffect(() => {
		if (seenRefreshKey.current === boardRefreshKey) return;
		seenRefreshKey.current = boardRefreshKey;
		void refreshRef.current();
	}, [boardRefreshKey]);
	// A server draft that arrived mid-stroke lands when the gesture ends (after the stroke's own commit).
	const onGestureEnd = () => {
		if (pendingServerRef.current && adoptServer()) scheduleSave();
	};
	const onGestureEndRef = useRef(onGestureEnd);
	onGestureEndRef.current = onGestureEnd;
	// On the way out, unsaved edits go up now. A phone switching apps fires no pagehide, only
	// visibilitychange → hidden; the page still runs then, so that is a normal save (its answer still lands). On
	// pagehide (the tab closing) the page is gone before any answer: a keepalive request outlives it, but browsers
	// refuse keepalive bodies over 64 KiB, so a bigger board is sent as a plain request (best effort). The mirror,
	// written first, and its merge base cover a send that fails. Coming back (visible) catches up with the server.
	useEffect(() => {
		if (!shared) return;
		const onVisibility = () => {
			if (document.visibilityState === "hidden") {
				mirrorNowRef.current();
				void saveNowRef.current();
			} else if (document.visibilityState === "visible") {
				void refreshRef.current();
			}
		};
		const onPageHide = () => {
			if (!dirtyRef.current || unreadableRef.current) return;
			mirrorNowRef.current();
			const body = JSON.stringify({ scene: sceneRef.current, baseRev: revRef.current });
			void fetch(`/api/chats/${encodeURIComponent(chatId)}/drawings/drafts/${encodeURIComponent(callId)}`, {
				method: "PUT",
				keepalive: new TextEncoder().encode(body).length < KEEPALIVE_MAX_BYTES,
				headers: { "Content-Type": "application/json" },
				body,
			}).catch(() => {});
		};
		document.addEventListener("visibilitychange", onVisibility);
		window.addEventListener("pagehide", onPageHide);
		return () => {
			document.removeEventListener("visibilitychange", onVisibility);
			window.removeEventListener("pagehide", onPageHide);
		};
	}, [shared, chatId, callId]);
	// uploadSnapshot is declared below (it reads the engine); the host's handle reads it through this ref.
	const uploadSnapshotRef = useRef<() => Promise<string | undefined>>(async () => undefined);
	useEffect(() => {
		// The board saves its pending edits before the snapshot goes up, so the server draft the AI writes to during
		// the turn already holds them (no merge needed for what was on screen when he sent).
		onSceneRef?.(
			() => engineRef.current?.getScene() ?? sceneRef.current,
			async () => {
				if (board) await saveNowRef.current();
				return uploadSnapshotRef.current();
			},
		);
		// eslint-disable-next-line react-hooks/exhaustive-deps -- handed over once per workspace instance
	}, []);

	// ── mount: engine + draft load ──
	useEffect(() => {
		const root = rootRef.current;
		if (!root) return;
		const engine = new CanvasEngine(root, {
			theme: () => themeRef.current,
			onChange: onSceneChange,
			onSelect: setSelected,
			onViewChange: setView,
			onPlace: (t, at) => placeObject(t, at),
			onGestureEnd: () => onGestureEndRef.current(),
		});
		engineRef.current = engine;
		let cancelled = false;
		(async () => {
			let server: { scene: DrawingScene; rev: number } | null = null;
			try {
				const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/drawings/drafts/${encodeURIComponent(callId)}`);
				if (res.ok) server = (await res.json()) as { scene: DrawingScene; rev: number };
			} catch {
				/* offline: the local mirror carries the scene */
			}
			if (cancelled) return;
			const local = readLocalDraft(chatId, callId);
			// A shared canvas merges unsaved local edits onto a server draft that moved on while it was closed.
			const picked = shared ? pickBoardDraft(server, local) : pickDraft(server, local);
			if (server) baseRef.current = server.scene;
			if (picked && "base" in picked) baseRef.current = picked.base;
			if (picked) {
				revRef.current = picked.rev;
				sceneRef.current = picked.scene;
				engine.setScene(picked.scene);
				setScene(picked.scene);
				// Local edits the server never saw go up on the next tick.
				if (picked.from === "local" || picked.from === "merged") {
					if (picked.from === "merged") mirror(picked.scene, picked.rev, true);
					dirtyRef.current = true;
					saveTimer.current = setTimeout(() => void saveNowRef.current(), AUTOSAVE_MS);
				}
			}
			setLoaded(true);
			// What the tutor wrote since he last drew here (a hint that landed while the canvas was closed).
			const newest = sceneRef.current.objects.reduce<DrawingObject | null>((top, o) => (top && top.z > o.z ? top : o), null);
			if (shared && newest?.by === "ai") showWrittenRef.current([newest]);
		})();
		const resized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => showWrittenRef.current(unseenRef.current));
		resized?.observe(root);
		return () => {
			cancelled = true;
			resized?.disconnect();
			// Minimising/closing flushes the draft (and the mirror) right away.
			mirrorNowRef.current();
			void saveNowRef.current();
			engine.destroy();
			engineRef.current = null;
		};
		// mount-scoped by design: chatId/callId are fixed for a workspace instance
		// eslint-disable-next-line react-hooks/exhaustive-deps -- the engine is created once per workspace instance; later renders must not rebuild it
	}, []);

	useEffect(() => {
		engineRef.current?.setTool(tool);
	}, [tool]);
	useEffect(() => {
		engineRef.current?.setBrush({ color, size });
	}, [color, size]);

	const setTool = (t: CanvasTool) => {
		setToolState(t);
		if (t !== "select") setSelected(null);
	};

	// ── typed-object placement and image upload ──
	const commit = useCallback((next: DrawingScene) => engineRef.current?.applyScene(next), []);
	const addImage = useCallback(
		async (file: Blob, at: { x: number; y: number }) => {
			try {
				const { blob, w: nw, h: nh } = await downscaleImage(file);
				const assetId = await uploadAsset(chatId, blob);
				const dims = { w: nw, h: nh };
				const w = Math.min(dims.w, 400);
				const h = Math.round((w / dims.w) * dims.h * 10) / 10;
				const cur = sceneRef.current;
				const obj: ImageObject = { id: nextObjectId(cur), z: nextZ(cur), type: "image", x: at.x, y: at.y, w, h, assetId };
				commit({ ...cur, objects: [...cur.objects, obj] });
			} catch (e) {
				setError(e instanceof Error ? e.message : "Image upload failed");
			}
		},
		[chatId, commit],
	);
	const placeObject = (t: CanvasTool, at: { x: number; y: number }) => {
		const cur = sceneRef.current;
		if (t === "image") {
			pendingImageAt.current = at;
			fileRef.current?.click();
			return;
		}
		const base = { id: nextObjectId(cur), z: nextZ(cur), x: at.x, y: at.y };
		let obj: BlockObject | TableObject;
		if (t === "table") obj = { ...base, type: "table", w: 300, h: 130, cells: [["", ""], ["", ""]] };
		else if (t === "text" || t === "markdown" || t === "latex") obj = { ...base, type: t, w: 240, h: 110, source: "" };
		else return;
		commit({ ...cur, objects: [...cur.objects, obj] });
		setToolState("select");
		setSelected(obj.id);
	};
	// Paste an image from the clipboard at the view centre.
	useEffect(() => {
		const onPaste = (e: ClipboardEvent) => {
			const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith("image/"));
			if (!file) return;
			// Embedded beside a chat: a paste into the composer is the composer's.
			const target = e.target as Node | null;
			if (embedded && target && target !== document.body && !dialogRef.current?.contains(target)) return;
			e.preventDefault();
			const r = rootRef.current?.getBoundingClientRect();
			const v = engineRef.current?.getView() ?? { zoom: 1, x: 0, y: 0 };
			void addImage(file, { x: ((r?.width ?? 400) / 2 - v.x) / v.zoom, y: ((r?.height ?? 300) / 2 - v.y) / v.zoom });
		};
		document.addEventListener("paste", onPaste);
		return () => document.removeEventListener("paste", onPaste);
	}, [addImage, embedded]);

	// ── submit and hint ──
	const objectCount = scene.objects.length;
	const canSubmit = board ? false : free ? loaded && !busy && objectCount > 0 : loaded && !compactionRunning && canSubmitWork({ text: thinking, objectCount, requireThinking, busy });
	// The canvas as it is now: PNG + scene POSTed to /drawings; undefined for an empty scene (nothing is sent).
	const uploadSnapshot = async (): Promise<string | undefined> => {
		const engine = engineRef.current;
		const current = engine?.getScene() ?? sceneRef.current;
		if (!engine || current.objects.length === 0) return undefined;
		const png = await engine.exportPng();
		const form = new FormData();
		form.set("scene", JSON.stringify(current));
		form.set("png", png, "drawing.png");
		const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/drawings`, { method: "POST", body: form });
		if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `The drawing upload failed (${res.status}).`);
		return ((await res.json()) as { drawingId: string }).drawingId;
	};
	uploadSnapshotRef.current = uploadSnapshot;
	const submit = async () => {
		if (!canSubmit) return;
		setBusy(true);
		setError(null);
		try {
			const text = thinkingRef.current.trim();
			const drawingId = await uploadSnapshot();
			if (free) {
				// Attached: the pad starts blank next time.
				engineRef.current?.setScene(EMPTY_SCENE);
				onSceneChange(EMPTY_SCENE);
			}
			await saveNowRef.current();
			thinkingRef.current = "";
			setThinking("");
			onSubmit(text, drawingId);
			onMinimize();
		} catch (e) {
			setError(e instanceof Error ? e.message : "The submit failed.");
		} finally {
			setBusy(false);
		}
	};
	// New marks out of view (a note below the visible part of his drawing): move the view once per set of marks
	// while the canvas is open, so panning away afterwards is his to do. A reopened canvas starts from the default
	// view, so it shows them again. Notes grow as the view zooms out (their screen-size floor), so a reveal that
	// zooms out re-measures the boxes at the new zoom ONCE and adjusts from there; it never loops. Returns the zoom
	// in effect afterwards, where WorkspaceInk solves the notes' stable spots.
	const revealedRef = useRef<string | null>(null);
	const revealMarks = useCallback((key: string, boxesAt: (zoom: number) => Box[]): number => {
		const engine = engineRef.current;
		const root = rootRef.current;
		const view = engine?.getView() ?? { zoom: 1, x: 0, y: 0 };
		if (!engine || !root || revealedRef.current === key) return view.zoom;
		revealedRef.current = key;
		// A hint written on the canvas is what he is looking at; ink that came with it stays where it is.
		if (hintWrittenRef.current) return view.zoom;
		const r = root.getBoundingClientRect();
		const viewport = { w: r.width, h: r.height };
		const first = revealView(viewport, view, boxesAt(view.zoom));
		if (!first) return view.zoom;
		const next = first.zoom !== view.zoom ? (revealView(viewport, first, boxesAt(first.zoom)) ?? first) : first;
		engine.setView(next);
		return next.zoom;
	}, []);

	// The hint carries the snapshot and the draft (which stays in the field); the canvas stays open so the
	// tutor's marks appear where he is working.
	const hint = async () => {
		if (!onHint) return;
		setBusy(true);
		setError(null);
		try {
			const text = thinkingRef.current.trim();
			// His newest strokes are saved first, so the tutor writes beside them and not over them.
			await saveNowRef.current();
			const drawingId = await uploadSnapshot();
			onHint(drawingId, text.length > 0 ? text : undefined);
		} catch (e) {
			setError(e instanceof Error ? e.message : "The hint request failed.");
		} finally {
			setBusy(false);
		}
	};
	useEnterSubmits(() => void submit(), dialogRef, !board && !embedded);

	// ── board: Hint and Check it, and the tutor's marks on the live board ──
	const canAsk = board && loaded && objectCount > 0 && !turnBusy;
	const ask = (send: ((selectedId: string | null) => void) | undefined) => {
		if (canAsk) send?.(selected && scene.objects.some((o) => o.id === selected) ? selected : null);
	};
	const boardHintBusy = board && turnBusy && isBoardHint((messages as ReadonlyArray<{ role?: string; content?: unknown } | null>).findLast((m) => m?.role === "user")?.content);
	// The marked snapshots' scenes: a mark counts only while its target is still the object the tutor saw.
	// Only the snapshots something still marks: an unmarked or all-dismissed one is never downloaded (and nothing
	// before the board is loaded, whose `dismissed` decides).
	const dismissedKey = (scene.dismissed ?? []).join(",");
	const snapshotIds = useMemo(() => (board && loaded ? markedSnapshotIds(messages, dismissedKey ? dismissedKey.split(",") : []) : []), [board, loaded, messages, dismissedKey]);
	const snapshots = useDrawingScenes(chatId, snapshotIds);
	const boardMarks = useMemo<BoardMarks[]>(() => (board ? notesMarksOf(messages, scene, snapshots) : []), [board, messages, scene, snapshots]);
	const dismissMarks = (markCallId: string) => {
		const cur = sceneRef.current;
		const dismissed = [...new Set([...(cur.dismissed ?? []), markCallId])].sort();
		commit({ ...cur, dismissed });
		void saveNowRef.current();
	};
	const hasInk = board ? boardMarks.length > 0 : !!inkDrawing;

	useEffect(() => {
		themeRef.current = theme;
		engineRef.current?.refresh();
	}, [theme]);
	const interactive = tool === "select" || PLACE_TOOLS.includes(tool);
	const zoomPct = useMemo(() => Math.round(view.zoom * 100), [view.zoom]);

	return (
		<div
			ref={dialogRef}
			data-autofocus={embedded ? undefined : true}
			data-testid="canvas-workspace"
			data-mode={mode}
			role={embedded ? "region" : "dialog"}
			aria-modal={embedded ? undefined : true}
			aria-label={board ? "Board" : free ? "Drawing pad" : "Canvas"}
			className={embedded ? "flex size-full min-h-0 flex-col" : "absolute inset-0 z-40 flex flex-col overflow-y-auto bg-background/95 p-3 backdrop-blur-sm"}
		>
			{/* The question strip */}
			{!board && <div data-testid="canvas-question" className="mb-2 max-h-[min(7rem,18dvh)] shrink-0 overflow-y-auto rounded-lg border bg-card px-3 py-2">
				{free ? (
					<p className="text-sm text-muted-foreground">{question}</p>
				) : (
					<div className="lh-prose text-sm">
						<ToolContentResponse>{question}</ToolContentResponse>
						{details ? <ToolContentResponse>{details}</ToolContentResponse> : null}
					</div>
				)}
			</div>}

			{/* The toolbar */}
			<div data-testid="canvas-toolbar" className="sticky top-0 z-10 mb-2 flex shrink-0 flex-wrap items-center gap-1 rounded-lg border bg-card p-1">
				{TOOLS.map(({ tool: t, label, Icon }) => (
					<button key={t} type="button" title={label} aria-label={label} aria-pressed={tool === t} data-testid={`canvas-tool-${t}`} onClick={() => setTool(t)} className={cn("rounded-md p-1.5 pointer-coarse:p-2.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground", tool === t && "bg-accent text-foreground")}>
						<Icon className="size-4" />
					</button>
				))}
				<span className="mx-1 h-5 w-px bg-border" />
				<button type="button" title="Undo" aria-label="Undo" data-testid="canvas-undo" onClick={() => engineRef.current?.undo()} className="rounded-md p-1.5 pointer-coarse:p-2.5 text-muted-foreground hover:bg-accent hover:text-foreground">
					<Undo2Icon className="size-4" />
				</button>
				<button type="button" title="Redo" aria-label="Redo" data-testid="canvas-redo" onClick={() => engineRef.current?.redo()} className="rounded-md p-1.5 pointer-coarse:p-2.5 text-muted-foreground hover:bg-accent hover:text-foreground">
					<Redo2Icon className="size-4" />
				</button>
				<span className="mx-1 h-5 w-px bg-border" />
				<div className="flex items-center gap-0.5" role="group" aria-label="Colour">
					{PALETTE_NAMES.map((c) => (
						<button key={c} type="button" title={c} aria-label={`Colour ${c}`} aria-pressed={color === c} data-testid={`canvas-color-${c}`} onClick={() => setColor(c)} className={cn("size-5 rounded-full border pointer-coarse:size-7", color === c ? "ring-2 ring-primary ring-offset-1 ring-offset-background" : "")} style={{ background: screenColor(c, theme) }} />
					))}
				</div>
				<span className="mx-1 h-5 w-px bg-border" />
				<div className="flex items-center gap-0.5" role="group" aria-label="Size">
					{SIZES.map((s) => (
						<button key={s} type="button" aria-label={`Size ${s}`} aria-pressed={size === s} data-testid={`canvas-size-${s}`} onClick={() => setSize(s)} className={cn("flex size-6 items-center justify-center rounded-md pointer-coarse:size-9 hover:bg-accent", size === s && "bg-accent")}>
							<span className="rounded-full bg-foreground" style={{ width: s + 2, height: s + 2 }} />
						</button>
					))}
				</div>
				<span className="mx-1 h-5 w-px bg-border" />
				<button type="button" title="Reset zoom" aria-label="Reset zoom" data-testid="canvas-zoom-reset" onClick={() => engineRef.current?.setView({ zoom: 1, x: 0, y: 0 })} className="flex items-center gap-1 rounded-md px-1.5 py-1 pointer-coarse:py-2.5 text-xs tabular-nums text-muted-foreground hover:bg-accent hover:text-foreground">
					<ScanIcon className="size-4" /> {zoomPct}%
				</button>
				{hasInk && (
					<button type="button" title="Teacher marks" aria-label="Teacher marks" aria-pressed={showInk} data-testid="canvas-ink-toggle" onClick={() => setShowInk((v) => !v)} className={cn("flex items-center gap-1 rounded-md px-1.5 py-1 pointer-coarse:py-2.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground", showInk && "bg-accent text-foreground")}>
						{showInk ? <EyeIcon className="size-4" /> : <EyeOffIcon className="size-4" />} Teacher marks
					</button>
				)}
				<span className="ml-auto" />
				{!free && !board && <HintsButton hints={hints} open={hintsOpen} onToggle={() => setHintsOpen((v) => !v)} />}
				{board && onAskHint && (
					<Button type="button" variant="outline" data-testid="board-hint" disabled={!canAsk} onClick={() => ask(onAskHint)} title={selected ? "A hint about the selected object" : "A hint where you are stuck"} className="h-8 rounded-[6px] px-3 text-sm">
						{boardHintBusy ? <BrailleSpinner label="Getting a hint" /> : <LightbulbIcon className="size-4" />} Hint
					</Button>
				)}
				{board && (
					<Button type="button" variant="outline" data-testid="board-check" disabled={!canAsk} onClick={() => ask(onCheck)} title={selected ? "Check the selected object" : "Check the board"} className="h-8 rounded-[6px] px-3 text-sm">
						<CheckIcon className="size-4" /> Check it
					</Button>
				)}
				{!embedded && <button type="button" title="Minimise (Esc)" aria-label="Minimise" data-testid="canvas-minimize" onClick={onMinimize} className="rounded-md p-1.5 pointer-coarse:p-2.5 text-muted-foreground hover:bg-accent hover:text-foreground">
					<Minimize2Icon className="size-4" />
				</button>}
			</div>

			{(unreadable || (board && (saveFailed || error))) && (
				<p role="alert" data-testid="board-alert" className="mb-2 shrink-0 rounded-md border border-destructive/40 px-3 py-1.5 text-sm text-destructive">
					{unreadable ? "This canvas couldn't be read." : saveFailed === "size" ? BOARD_TOO_BIG : saveFailed ? BOARD_NOT_SAVED : error}
				</p>
			)}

			{/* The surface */}
			<div className="relative min-h-24 flex-1 overflow-hidden rounded-xl border bg-card">
				<div ref={rootRef} data-testid="canvas-surface" className="absolute inset-0" />
				<CanvasObjectsLayer chatId={chatId} scene={scene} view={view} interactive={interactive} selectedId={selected} onSelect={setSelected} onCommit={commit} />
				{showInk && !board && inkDrawing && (
					<svg data-testid="canvas-ink" className="pointer-events-none absolute inset-0 size-full overflow-hidden" aria-hidden>
						<g transform={`translate(${view.x} ${view.y}) scale(${view.zoom})`}>
							<WorkspaceInk key={inkDrawing.drawingId} chatId={chatId} drawingId={inkDrawing.drawingId} marks={inkDrawing.marks} marksKey={inkKey} live={scene} theme={theme} zoom={view.zoom} onReveal={revealMarks} />
						</g>
					</svg>
				)}
				{board && showInk && boardMarks.length > 0 && <BoardInk marks={boardMarks} view={view} theme={theme} onDismiss={dismissMarks} />}
				{notice && (
					<div role="status" data-testid="canvas-notice" className="absolute left-1/2 top-2 -translate-x-1/2 rounded-full border bg-popover px-3 py-1 text-xs shadow">
						{notice.text}
						{notice.show && (
							<button type="button" data-testid="canvas-notice-show" onClick={() => { showWritten(notice.show!, true); setNotice(null); }} className="ml-2 font-medium text-primary hover:underline">
								Show
							</button>
						)}
						<button type="button" aria-label="Dismiss" onClick={() => setNotice(null)} className="ml-2 text-muted-foreground hover:text-foreground">
							×
						</button>
					</div>
				)}
				<input ref={fileRef} type="file" accept="image/png,image/jpeg" hidden data-testid="canvas-image-input" onChange={(e) => {
					const f = e.target.files?.[0];
					e.target.value = "";
					if (f && pendingImageAt.current) void addImage(f, pendingImageAt.current);
					pendingImageAt.current = null;
				}} />
			</div>

			{/* The newest hint, above the thinking box (capped, collapsible) */}
			{!free && !board && <HintStrip hints={hints} turnBusy={hintTurnBusy} />}

			{/* The bottom bar: Your thinking + Hint + Submit */}
			{!board && <div data-testid="canvas-bottom" className="mt-2 shrink-0 rounded-[10px] border border-border/70 bg-card transition-colors focus-within:border-primary/50">
				{!free && (<>
				<div className="px-2.5 pt-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
					Your thinking{requireThinking ? " (required)" : ""}
				</div>
				<textarea
					ref={fieldRef}
					data-testid="canvas-thinking"
					value={thinking}
					onChange={(e) => {
						thinkingRef.current = e.target.value;
						setThinking(e.target.value);
					}}
					onKeyDown={(e) => {
						if (enterSends(e, coarse)) {
							e.preventDefault();
							void submit();
						}
					}}
					placeholder="Work on the canvas, think out loud."
					enterKeyHint={coarse ? "enter" : "send"}
					rows={2}
					className="field-sizing-content lh-input max-h-[min(10rem,22dvh)] min-h-12 w-full resize-none bg-transparent px-2.5 pb-1 outline-none placeholder:text-muted-foreground"
				/>
				</>)}
				<div className="flex items-center justify-between gap-2 p-1">
					<span className="pl-1.5 text-xs text-destructive" role={error ? "alert" : undefined} data-testid="canvas-error">
						{error ?? ""}
					</span>
					<div className="ml-auto flex items-center gap-1.5">
						{onHint && !free && (
							<Button type="button" variant="outline" data-testid="canvas-hint" disabled={!canRequestHint({ loaded, compactionRunning, busy, turnBusy })} onClick={() => void hint()} className="h-9 rounded-[6px] px-3 text-sm">
								<LightbulbIcon className="size-4" /> Hint
							</Button>
						)}
						<Button type="button" data-testid="canvas-submit" disabled={!canSubmit} onClick={() => void submit()} className="h-9 rounded-[6px] px-3.5 text-sm font-medium">
							{free ? (busy ? "Attaching…" : "Attach drawing") : busy ? "Submitting…" : "Submit"}
						</Button>
					</div>
				</div>
			</div>}
		</div>
	);
}

/**
 * The tutor's marks on the live board, one group per annotate call (notesMarksOf), each with a dismiss button at the
 * top-right of its first mark's target. Targets resolve against the live board, so marks follow moved objects.
 */
function BoardInk({ marks, view, theme, onDismiss }: { marks: BoardMarks[]; view: Viewport; theme: "light" | "dark"; onDismiss: (callId: string) => void }) {
	const placed = new Map<string, number>();
	return (
		<>
			<svg data-testid="board-ink" className="pointer-events-none absolute inset-0 size-full overflow-hidden" aria-hidden>
				<g transform={`translate(${view.x} ${view.y}) scale(${view.zoom})`}>
					{marks.map((e) => (
						<TeacherInk key={e.callId} marks={e.marks} scene={e.scene} box={e.box} space="world" theme={theme} zoom={view.zoom} />
					))}
				</g>
			</svg>
			{marks.map((e) => {
				const first = e.marks[0];
				const target = first ? (first.kind === "arrow" ? first.from : first.target) : undefined;
				const r = target ? resolveTargetRect(target, e.scene, e.box) : null;
				if (!r) return null;
				// Two calls on the same spot: the second button sits beside the first.
				const key = `${r.x}:${r.y}:${r.w}`;
				const n = placed.get(key) ?? 0;
				placed.set(key, n + 1);
				return (
					<button
						key={e.callId}
						type="button"
						data-testid={`board-ink-dismiss-${e.callId}`}
						title="Dismiss this note"
						aria-label="Dismiss this note"
						onClick={() => onDismiss(e.callId)}
						className="absolute z-10 flex size-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border bg-popover text-muted-foreground shadow-sm hover:text-foreground"
						style={{ left: (r.x + r.w) * view.zoom + view.x - n * 22, top: r.y * view.zoom + view.y }}
					>
						<XIcon className="size-3" />
					</button>
				);
			})}
		</>
	);
}

/**
 * One sent drawing's marks (a submission or a hint snapshot) on the live canvas: cells are anchored to the SENT scene's grid box
 * (fetched, immutable), object ids resolve against the live scene first (so a moved object carries its
 * mark) and fall back to the submitted one; a mark whose object is gone from both is skipped. Once the
 * scenes are in, it reports the marks' boxes (teacherInkBoxes, per zoom) so the workspace can bring them into
 * view. Notes are drawn at the current zoom, so their text keeps its screen-size floor. Their spots are stable:
 * each note's side is solved once per set of marks, at the zoom after the reveal (teacherNoteSides), and kept
 * while he zooms, so only the text size follows the floor and a note never jumps to another side.
 */
function WorkspaceInk({ chatId, drawingId, marks, marksKey, live, theme, zoom, onReveal }: { chatId: string; drawingId: string; marks: AnnotationMark[]; marksKey: string; live: DrawingScene; theme: "light" | "dark"; zoom: number; onReveal: (key: string, boxesAt: (zoom: number) => Box[]) => number }) {
	const submitted = useDrawingScene(chatId, drawingId);
	const box = useMemo(() => (submitted ? sceneBoundingBox(submitted) : null), [submitted]);
	const merged = useMemo<DrawingScene | null>(() => {
		if (!submitted) return null;
		const ids = new Set(live.objects.map((o) => o.id));
		return { ...live, objects: [...live.objects, ...submitted.objects.filter((o) => !ids.has(o.id))] };
	}, [live, submitted]);
	const [fixed, setFixed] = useState<{ key: string; sides: Array<Side | undefined> } | null>(null);
	useEffect(() => {
		if (!merged || !box) return;
		const zoomAfter = onReveal(marksKey, (z) => teacherInkBoxes(marks, merged, box, z));
		setFixed((prev) => (prev?.key === marksKey ? prev : { key: marksKey, sides: teacherNoteSides(marks, merged, box, zoomAfter) }));
	}, [marksKey, merged, box, marks, onReveal]);
	if (!merged || !box) return null;
	return <TeacherInk marks={marks} scene={merged} box={box} space="world" theme={theme} zoom={zoom} sides={fixed?.key === marksKey ? fixed.sides : undefined} />;
}

/** Re-encodes an image whose long side exceeds IMAGE_MAX_SIDE (PNG stays PNG, others JPEG); small or undecodable images pass through unchanged. */
async function downscaleImage(file: Blob): Promise<{ blob: Blob; w: number; h: number }> {
	const dims = await imageSize(file);
	const to = fitImageSize(dims.w, dims.h);
	if (to.w === dims.w && to.h === dims.h) return { blob: file, ...dims };
	try {
		const bmp = await createImageBitmap(file);
		const c = document.createElement("canvas");
		c.width = to.w;
		c.height = to.h;
		const ctx = c.getContext("2d");
		if (!ctx) return { blob: file, ...dims };
		ctx.drawImage(bmp, 0, 0, to.w, to.h);
		bmp.close();
		const type = file.type === "image/png" ? "image/png" : "image/jpeg";
		const blob = await new Promise<Blob | null>((res) => c.toBlob(res, type, 0.9));
		return blob ? { blob, ...to } : { blob: file, ...dims };
	} catch {
		return { blob: file, ...dims };
	}
}

/** Natural size of an image blob (falls back to 300x200 when it cannot be decoded). */
function imageSize(file: Blob): Promise<{ w: number; h: number }> {
	return new Promise((resolve) => {
		const url = URL.createObjectURL(file);
		const img = new Image();
		img.onload = () => {
			URL.revokeObjectURL(url);
			resolve({ w: img.naturalWidth || 300, h: img.naturalHeight || 200 });
		};
		img.onerror = () => {
			URL.revokeObjectURL(url);
			resolve({ w: 300, h: 200 });
		};
		img.src = url;
	});
}

