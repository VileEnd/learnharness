/**
 * THE CANVAS SURFACE (PR 2) - SSR render pins and pure seams: the work dock (open-canvas on a tablet, the
 * text fallback on a phone), the Canvas pill (hidden on a phone, off by default in a draft, reflecting the
 * session setting), the submission card's thumbnail, the draft merge (pickDraft), the dock priority, the
 * draft-session create call, the practice `canvas` refusal, and the closing grade's reveal.
 */

import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { WorkDock } from "../components/work-dock.tsx";
import { PracticeDock } from "../components/practice-dock.tsx";
import { CanvasPill } from "../components/model-picker.tsx";
import { StatsBar } from "../components/stats-bar.tsx";
import { DrawingThumb, WorkSubmissionCard, drawingPngUrl } from "../components/work-cards.tsx";
import { GradeChip } from "../components/artifacts/grade-chip.tsx";
import { AnnotateCard } from "../components/artifacts/annotate-card.tsx";
import { artifactRenderers } from "../components/artifacts/index.ts";
import { TeacherInk, teacherInkBoxes, teacherNoteSides, wobblePath } from "../components/canvas/teacher-ink.tsx";
import { canRequestHint, canSubmitWork, CanvasWorkspace } from "../components/canvas/canvas-workspace.tsx";
import { arrivedHints } from "../components/canvas/hints.tsx";
import { pickDraft } from "../components/canvas/draft.ts";
import { tableAddCol, tableAddRow, tableNextCell, tableRemoveCol, tableRemoveRow } from "../components/canvas/object-edit.ts";
import { isCanvasCapable } from "../components/use-canvas-capable.ts";
import { startDraftSession } from "../components/new-session.tsx";
import { canvasTargetOf, dockKindOf } from "../components/chat.tsx";
import { createPracticeGate, problemTool } from "../src/agent/tools/practice.ts";
import { projectView } from "../src/core/view.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { sceneBoundingBox, submittedDrawingIds, type AnnotationMark, type DrawingScene } from "../src/core";

const noop = () => {};
const dock = (over: Partial<React.ComponentProps<typeof WorkDock>> = {}) =>
	renderToStaticMarkup(
		<WorkDock chatId="c1" callId="call_w" question="Sketch the free-body diagram." active requiresReveal={false} canvasCapable onOpenCanvas={noop} onSubmit={noop} onHint={noop} onDismiss={noop} {...over} />,
	);

const sceneOf = (n: number): DrawingScene => ({
	version: 1,
	objects: Array.from({ length: n }, (_, i) => ({ id: `s${i + 1}`, z: i, type: "stroke" as const, brush: "pen" as const, color: "ink", size: 4, points: [[0, 0, 0.5] as [number, number, number]] })),
});

describe("WorkDock", () => {
	it("renders open-canvas and the text fallback", () => {
		const html = dock();
		assert.match(html, /data-testid="open-canvas"/);
		assert.match(html, /data-testid="work-thinking-field"/);
		assert.match(html, /Sketch the free-body diagram\./);
		assert.match(html, /data-testid="work-hint"/);
		assert.match(html, /data-testid="work-send"/);
	});

	it("phone fallback: no open-canvas, the hint text instead, the field stays", () => {
		const html = dock({ canvasCapable: false });
		assert.ok(!html.includes('data-testid="open-canvas"'));
		assert.match(html, /Draw on a tablet or computer/);
		assert.match(html, /data-testid="work-thinking-field"/);
	});

	it("phone: Add photo (a file input for images) sits with the hint; the tablet has none", () => {
		const html = dock({ canvasCapable: false });
		assert.match(html, /data-testid="photo-add"/);
		assert.match(html, /<input[^>]*type="file"[^>]*accept="image\/\*"|<input[^>]*accept="image\/\*"[^>]*type="file"/);
		assert.ok(!html.includes("capture="), "the OS chooser offers camera and library");
		assert.ok(!html.includes('data-testid="photo-preview"'), "nothing is previewed before a photo is picked");
		assert.ok(!dock({ canvasCapable: true }).includes("photo-add"));
		assert.ok(!dock({ canvasCapable: false, requiresReveal: true }).includes("photo-add"));
	});

	it("a teach check arrives behind the reveal bar", () => {
		const html = dock({ requiresReveal: true });
		assert.match(html, /data-testid="work-dock-reveal"/);
		assert.ok(!html.includes('data-testid="open-canvas"'));
	});
});

describe("PracticeDock photo", () => {
	const practice = (props: Partial<React.ComponentProps<typeof PracticeDock>>, canvas = true) =>
		renderToStaticMarkup(<PracticeDock problemCallId="p1" input={{ statement: "Sketch it", canvas }} expanded onExpand={noop} onSubmit={noop} {...props} />);

	it("a canvas problem on a phone offers Add photo; a tablet, a plain problem or no chat does not", () => {
		assert.match(practice({ chatId: "c1" }), /data-testid="photo-add"/);
		assert.ok(!practice({ chatId: "c1", canvasCapable: true }).includes("photo-add"));
		assert.ok(!practice({ chatId: "c1" }, false).includes("photo-add"));
		assert.ok(!practice({}).includes("photo-add"));
	});
});

describe("CanvasPill", () => {
	it("hidden when not canvas-capable", () => {
		assert.equal(renderToStaticMarkup(<CanvasPill capable={false} />), "");
		// SSR / first paint is never capable (useCanvasCapable's server snapshot is false).
		assert.equal(renderToStaticMarkup(<CanvasPill />), "");
		assert.ok(!renderToStaticMarkup(<StatsBar turns={[]} />).includes("stats-canvas"));
	});

	it("off by default in a draft", () => {
		const html = renderToStaticMarkup(<CanvasPill capable />);
		assert.match(html, /data-testid="stats-canvas"/);
		assert.match(html, /aria-pressed="false"/);
	});

	it("reflects the session setting", () => {
		const html = renderToStaticMarkup(<CanvasPill capable chatId="c1" value />);
		assert.match(html, /aria-pressed="true"/);
	});

	it("capability is the PHYSICAL screen's short side, at least 600", () => {
		assert.equal(isCanvasCapable({ width: 390, height: 844 }), false);
		assert.equal(isCanvasCapable({ width: 820, height: 1180 }), true);
		assert.equal(isCanvasCapable({ width: 1180, height: 820 }), true);
		assert.equal(isCanvasCapable({ width: 599, height: 2000 }), false);
		assert.equal(isCanvasCapable(undefined), false);
	});
});

describe("startDraftSession", () => {
	it("sends canvas when the draft pill is on, and nothing when off", async () => {
		const mem = new Map<string, string>();
		Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
			getItem: (k: string) => mem.get(k) ?? null,
			setItem: (k: string, v: string) => { mem.set(k, v); },
			removeItem: (k: string) => { mem.delete(k); },
		} });
		const bodies: Array<Record<string, unknown>> = [];
		const fakeFetch = (async (_url: unknown, init?: RequestInit) => {
			bodies.push(JSON.parse(String(init?.body)));
			return Response.json({ id: "chat_new" });
		}) as typeof fetch;
		await startDraftSession("Teach me torque", fakeFetch, undefined, undefined, true);
		await startDraftSession("Teach me torque", fakeFetch);
		assert.deepEqual(bodies[0], { title: "Teach me torque", canvas: true });
		assert.deepEqual(bodies[1], { title: "Teach me torque" });
	});
});

describe("cards", () => {
	it("WorkSubmissionCard shows the thumbnail url and the text", () => {
		const html = renderToStaticMarkup(<WorkSubmissionCard chatId="c1" data={{ workCallId: "call_w", text: "I drew the forces.", drawingId: "drw_abc123def456" }} />);
		assert.match(html, /data-testid="drawing-thumb"/);
		assert.ok(html.includes(drawingPngUrl("c1", "drw_abc123def456")));
		assert.ok(html.includes("/api/chats/c1/drawings/drw_abc123def456?format=png"));
		assert.match(html, /I drew the forces\./);
	});

	it("a text-only submission has no thumbnail; an absent drawing renders nothing", () => {
		const html = renderToStaticMarkup(<WorkSubmissionCard chatId="c1" data={{ workCallId: "call_w", text: "Just words." }} />);
		assert.ok(!html.includes("drawing-thumb"));
		assert.equal(renderToStaticMarkup(<DrawingThumb chatId="c1" />), "");
	});

	it("a grade closing a canvas task reveals the committed correctAnswer; other grades do not", () => {
		const posed = (name: string, id: string, args: Record<string, unknown>): LhMessage[] => [
			{ id: `a_${id}`, role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], stopReason: "toolUse", timestamp: 1 } as unknown as LhMessage,
			{ id: `r_${id}`, role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text: "ok" }], isError: false, timestamp: 2 } as unknown as LhMessage,
		];
		const grade = (id: string, question: string): LhMessage => ({ id: `g_${id}`, role: "assistant", content: [{ type: "toolCall", id, name: "grade", arguments: { question, grade: "correct" } }], stopReason: "stop", timestamp: 3 } as unknown as LhMessage);
		const messages = [...posed("work", "call_w", { question: "Q", correctAnswer: "Two arrows, equal length." }), grade("call_g", "call_w")];
		const view = projectView(messages);
		const gradePart = view.flatMap((m) => m.parts).find((p) => p.type === "tool-grade");
		assert.equal(gradePart?.reveal, "Two arrows, equal length.");
		const html = renderToStaticMarkup(<GradeChip part={gradePart as never} />);
		assert.match(html, /data-testid="grade-reveal"/);
		assert.match(html, /Two arrows, equal length\./);
		// A grade on a quiz call reveals nothing.
		const other = projectView([...posed("quiz", "call_q", { question: "Q" }), grade("call_g2", "call_q")]).flatMap((m) => m.parts).find((p) => p.type === "tool-grade");
		assert.equal(other?.reveal, undefined);
		assert.ok(!renderToStaticMarkup(<GradeChip part={other as never} />).includes("grade-reveal"));
	});
});

describe("canvas workspace seams", () => {
	it("local draft wins when newer (pickDraft)", () => {
		const server = { scene: sceneOf(1), rev: 3 };
		const unsynced = { scene: sceneOf(2), rev: 3, dirty: true };
		assert.equal(pickDraft(server, unsynced)?.from, "local", "unacknowledged local edits on the server's revision win");
		assert.equal(pickDraft(server, unsynced)?.rev, 3, "and are saved against the server's current revision");
		assert.equal(pickDraft(server, { scene: sceneOf(2), rev: 2, dirty: true })?.from, "server", "another device moved on: the server wins");
		assert.equal(pickDraft(server, { scene: sceneOf(2), rev: 3, dirty: false })?.from, "server", "a clean mirror never beats the server");
		assert.equal(pickDraft(null, unsynced)?.from, "local", "offline from the start: the mirror carries it");
		assert.equal(pickDraft(server, null)?.from, "server");
		assert.equal(pickDraft(null, null), null);
	});

	it("requireThinking gates Submit; an empty scene submits text only", () => {
		assert.equal(canSubmitWork({ text: "", objectCount: 3, requireThinking: true, busy: false }), false);
		assert.equal(canSubmitWork({ text: "  ", objectCount: 3, requireThinking: true, busy: false }), false);
		assert.equal(canSubmitWork({ text: "because", objectCount: 3, requireThinking: true, busy: false }), true);
		assert.equal(canSubmitWork({ text: "", objectCount: 3, requireThinking: false, busy: false }), true);
		assert.equal(canSubmitWork({ text: "words only", objectCount: 0, requireThinking: false, busy: false }), true);
		assert.equal(canSubmitWork({ text: "", objectCount: 0, requireThinking: false, busy: false }), false, "nothing to submit");
		assert.equal(canSubmitWork({ text: "x", objectCount: 1, requireThinking: false, busy: true }), false);
	});

	it("the workspace shell: question strip, toolbar tools, palette, Hint and Submit", () => {
		const html = renderToStaticMarkup(<CanvasWorkspace chatId="c1" callId="call_w" question="Draw the circuit." requireThinking onSubmit={noop} onHint={noop} onMinimize={noop} />);
		assert.match(html, /data-testid="canvas-workspace"/);
		assert.match(html, /Draw the circuit\./);
		for (const t of ["select", "pan", "pen", "pencil", "marker", "line", "arrow", "rect", "ellipse", "eraser", "text", "markdown", "latex", "table", "image"]) {
			assert.ok(html.includes(`data-testid="canvas-tool-${t}"`), `tool ${t}`);
		}
		assert.equal((html.match(/data-testid="canvas-color-/g) ?? []).length, 8);
		assert.match(html, /data-testid="canvas-undo"/);
		assert.match(html, /data-testid="canvas-redo"/);
		assert.match(html, /data-testid="canvas-zoom-reset"/);
		assert.match(html, /data-testid="canvas-minimize"/);
		assert.match(html, /Your thinking \(required\)/);
		assert.match(html, /data-testid="canvas-hint"/);
		assert.match(html, /data-testid="canvas-submit"[^>]*disabled/, "Submit starts disabled (nothing to submit yet)");
		assert.ok(!html.includes("fixed inset-0"), "mounted in the session area, never fixed inset-0");
	});

	it("the Teacher marks toggle appears only once the teacher annotated a drawing of this task", () => {
		const sub = { role: "custom", customType: "work-submission", details: { workCallId: "call_w", drawingId: "drw_a" } };
		const call = { role: "assistant", content: [{ type: "toolCall", id: "a1", name: "annotate", arguments: { drawingId: "drw_a", marks: [{ kind: "check", target: { cell: "A1" } }] } }] };
		const ok = { role: "toolResult", toolCallId: "a1", toolName: "annotate", isError: false, content: [] };
		const render = (messages: unknown[]) => renderToStaticMarkup(<CanvasWorkspace chatId="c1" callId="call_w" question="q" onSubmit={noop} onMinimize={noop} messages={messages} />);
		assert.match(render([sub, call, ok]), /data-testid="canvas-ink-toggle"/);
		assert.ok(!render([sub]).includes("canvas-ink-toggle"));
		assert.ok(!render([sub, call, { ...ok, isError: true }]).includes("canvas-ink-toggle"), "a refused call leaves no marks");
	});

	it("table edits: add/remove row and column, Tab walks reading order", () => {
		const t = [["a", "b"], ["c", "d"]];
		assert.deepEqual(tableAddRow(t), [["a", "b"], ["c", "d"], ["", ""]]);
		assert.deepEqual(tableAddCol(t), [["a", "b", ""], ["c", "d", ""]]);
		assert.deepEqual(tableRemoveRow(t, 0), [["c", "d"]]);
		assert.deepEqual(tableRemoveCol(t, 1), [["a"], ["c"]]);
		assert.deepEqual(tableRemoveRow([["x"]], 0), [["x"]], "the last row stays");
		assert.deepEqual(tableNextCell(t, 0, 1, false), { r: 1, c: 0 });
		assert.deepEqual(tableNextCell(t, 1, 0, true), { r: 0, c: 1 });
		assert.equal(tableNextCell(t, 1, 1, false), null);
	});
});

describe("dock priority and the canvas target", () => {
	it("side question takes the dock over an open work task", () => {
		assert.equal(dockKindOf({ pending: true, work: true, practice: false }), "question");
		assert.equal(dockKindOf({ pending: false, work: true, practice: false }), "work", "the work dock returns once the question is answered");
		assert.equal(dockKindOf({ pending: false, work: false, practice: true }), "practice");
		assert.equal(dockKindOf({ pending: false, work: false, practice: false }), "composer");
	});

	it("the workspace subject: an open task, or a practice problem posed with canvas", () => {
		assert.equal(canvasTargetOf(null, null), null);
		assert.equal(canvasTargetOf(null, { toolCallId: "p1", input: { statement: "S" } }), null, "a plain practice problem has no canvas");
		assert.deepEqual(canvasTargetOf(null, { toolCallId: "p1", input: { statement: "S", canvas: true } }), { kind: "practice", callId: "p1", question: "S" });
		assert.deepEqual(canvasTargetOf({ toolCallId: "w1", input: { question: "Q", details: "D", requireThinking: true } }, null), { kind: "work", callId: "w1", question: "Q", details: "D", requireThinking: true });
	});
});

describe("practice canvas problems", () => {
	const input = { statement: "Sketch the field lines.", mode: "recall", modelSolution: "Lines leave +, enter -.", canvas: true } as never;
	const gate = () => createPracticeGate({ chatId: "c", chatStore: { getChat: () => null } } as never);

	it("practice problem canvas refused when session canvas off", async () => {
		const refused = await problemTool(gate()).execute("call_x", input);
		assert.equal(refused.isError, true);
		assert.match(JSON.stringify(refused.content), /canvas/);
	});

	it("accepted when the session canvas is on", async () => {
		const ok = await problemTool(gate(), undefined, undefined, true).execute("call_x", input);
		assert.equal(ok.isError, undefined);
	});
});

describe("teacher ink", () => {
	const inkScene: DrawingScene = {
		version: 1,
		objects: [
			{ id: "o1", z: 0, type: "text", x: 100, y: 100, w: 200, h: 60, source: "x = 3" },
			{ id: "o2", z: 1, type: "text", x: 100, y: 300, w: 200, h: 60, source: "y = 4" },
		],
	};
	const box = sceneBoundingBox(inkScene)!;
	const ink = (marks: AnnotationMark[], space: "world" | "percent") => renderToStaticMarkup(<TeacherInk marks={marks} scene={inkScene} box={box} space={space} />);

	it("teacherInkBoxes gives each mark's extent and its note's box, where the note is drawn", () => {
		const marks: AnnotationMark[] = [{ kind: "circle", target: { object: "o1" }, label: "which x?" }];
		const boxes = teacherInkBoxes(marks, inkScene, box);
		assert.equal(boxes.length, 2, "the circle and its note");
		const [circle, note] = boxes as [{ x: number; y: number; w: number; h: number }, { x: number; y: number; w: number; h: number }];
		// the circle loops round o1 (100..300 x 100..160), so its extent covers it
		assert.ok(circle.x < 100 && circle.x + circle.w > 300 && circle.y < 100 && circle.y + circle.h > 160);
		// the note is drawn in its box (which holds the 0.2 fs halo): first tspan at (x + 0.2 fs, y + 1.1 fs), and the box sits below the circle
		const html = ink(marks, "world");
		const fs = Number(html.match(/<text[^>]*font-size="([\d.]+)"/)?.[1]);
		const [, tx, ty] = html.match(/<tspan x="([\d.]+)" y="([\d.]+)"/)!.map(Number);
		assert.ok(Math.abs(note.x + fs * 0.2 - tx!) < 0.01 && Math.abs(note.y + fs * 1.1 - ty!) < 0.01);
		assert.ok(note.y >= circle.y + circle.h - 0.01, "below the circle");
		assert.equal(teacherInkBoxes([{ kind: "circle", target: { object: "gone" } }], inkScene, box).length, 0);
	});

	it("TeacherInk renders a circle for an object target as a hand-drawn path", () => {
		const html = ink([{ kind: "circle", target: { object: "o1" } }], "world");
		assert.match(html, /data-testid="teacher-ink"/);
		assert.match(html, /data-mark="circle"><path d="M/);
		assert.ok(!html.includes("<ellipse"));
	});

	it("each kind draws its glyph, an arrow joins two rects, an unresolved target is skipped", () => {
		const html = ink(
			[
				{ kind: "underline", target: { object: "o1" } },
				{ kind: "check", target: { cell: "A1" } },
				{ kind: "cross", target: { object: "o2" } },
				{ kind: "note", target: { object: "o2" }, label: "sign slip" },
				{ kind: "arrow", from: { object: "o1" }, to: { object: "o2" } },
				{ kind: "circle", target: { object: "gone" } },
			],
			"percent",
		);
		for (const k of ["underline", "check", "cross", "note", "arrow"]) assert.match(html, new RegExp(`data-mark="${k}"`));
		assert.ok(!html.includes('data-mark="circle"'));
		assert.match(html, /sign slip/);
		assert.match(html, /<svg viewBox="/);
	});

	it("colours come from the palette helper, not literals in the component", () => {
		assert.match(ink([{ kind: "circle", target: { object: "o1" } }], "world"), /#f87171/);
		assert.match(renderToStaticMarkup(<TeacherInk marks={[{ kind: "circle", target: { object: "o1" } }]} scene={inkScene} box={box} space="percent" theme="light" />), /#d62828/);
	});

	// B2 red-pen hand (2026-10-28): every mark red but the green check, notes in Shantell Sans on a paper halo.
	const light = (marks: AnnotationMark[]) => renderToStaticMarkup(<TeacherInk marks={marks} scene={inkScene} box={box} space="percent" theme="light" />);
	const allKinds: AnnotationMark[] = [
		{ kind: "circle", target: { object: "o1" } },
		{ kind: "underline", target: { object: "o1" } },
		{ kind: "check", target: { object: "o2" } },
		{ kind: "cross", target: { object: "o2" } },
		{ kind: "arrow", from: { object: "o1" }, to: { object: "o2" } },
		{ kind: "note", target: { object: "o2" }, label: "sign slip" },
	];
	/** The markup of each mark, keyed by kind (each `data-mark` group up to the next one). */
	const byKind = (html: string) => Object.fromEntries(html.split('data-mark="').slice(1).map((seg) => [seg.slice(0, seg.indexOf('"')), seg]));

	it("every kind renders; the check is green, every other mark red", () => {
		const parts = byKind(light(allKinds));
		assert.deepEqual(Object.keys(parts).sort(), ["arrow", "check", "circle", "cross", "note", "underline"]);
		assert.match(parts.check!, /stroke="#15803d"/);
		assert.ok(!parts.check!.includes("#d62828"));
		for (const k of ["circle", "underline", "cross", "arrow", "note"]) {
			assert.match(parts[k]!, /stroke="#d62828"|fill="#d62828"/, k);
			assert.ok(!parts[k]!.includes("#15803d"), k);
		}
	});

	it("a note and a label are written in the teacher hand on a paper halo", () => {
		const parts = byKind(light([{ kind: "note", target: { object: "o2" }, label: "sign slip" }, { kind: "check", target: { object: "o1" }, label: "right" }]));
		for (const [k, colour] of [["note", "#d62828"], ["check", "#15803d"]] as const) {
			const text = parts[k]!.match(/<text[^>]*>/)?.[0] ?? "";
			assert.match(text, /font-family="[^"]*var\(--font-teacher-hand\)/, k);
			assert.match(text, /paint-order="stroke"/, k);
			assert.match(text, /stroke="#f5f5f5"/, k); // the paper: the opposite-theme ink
			assert.match(text, new RegExp(`fill="${colour}"`), k); // a label takes its mark's colour
		}
	});

	it("a long label is never shortened: every word is written, on as many lines as it needs; the tooltip keeps the full text", () => {
		const long = "Check the sign of the second term: it flips when you move it across the equals sign, redo.";
		assert.equal(long.length, 90);
		const html = light([{ kind: "circle", target: { object: "o1" }, label: long }]);
		const lines = [...html.matchAll(/<tspan[^>]*>([^<]*)<\/tspan>/g)].map((m) => m[1]);
		assert.ok(lines.length > 2, `${lines.length} lines`);
		assert.equal(lines.join(" "), long);
		assert.ok(!html.includes("\u2026"));
		assert.ok(html.includes(`<title>${long}</title>`));
	});

	it("a note moved away from its mark is joined to it by a thin leader in the mark's colour", () => {
		assert.ok(!light([{ kind: "check", target: { object: "o1" }, label: "right" }]).includes("<line"), "an adjacent note has none");
		// nine notes on one mark: the eight spots round it are taken, so at least one note is pushed outward
		const html = light(Array.from({ length: 9 }, (_, i): AnnotationMark => ({ kind: "check", target: { object: "o1" }, label: `step ${i + 1} is right` })));
		assert.match(html, /<line [^>]*stroke="#15803d"/);
	});

	it("the thumbnail's view box grows to hold every note; the drawing stays where it was inside it", () => {
		const html = light([
			{ kind: "underline", target: { object: "o2" }, label: "this line needs its units written out" },
			{ kind: "circle", target: { object: "o1" }, label: "which x makes the bracket zero?" },
			{ kind: "note", target: { object: "o2" }, label: "sign slip" },
		]);
		const [vx, vy, vw, vh] = html.match(/<svg viewBox="([-\d.]+) ([-\d.]+) ([\d.]+) ([\d.]+)"/)!.slice(1).map(Number) as [number, number, number, number];
		const H = (100 * box.h) / box.w;
		assert.ok(vx <= 0 && vy <= 0 && vx + vw >= 100 && vy + vh >= H, "holds the drawing");
		assert.ok(vw > 100 || vh > H, "and grew past it");
		const texts = [...html.matchAll(/<text[^>]*font-size="([\d.]+)"[^>]*>(.*?)<\/text>/g)];
		assert.equal(texts.length, 3);
		for (const [, size, body] of texts) {
			const fs = Number(size);
			const spans = [...body!.matchAll(/<tspan x="([-\d.]+)" y="([-\d.]+)">([^<]*)</g)].map((m) => ({ x: Number(m[1]), y: Number(m[2]), n: m[3]!.length }));
			const left = spans[0]!.x, top = spans[0]!.y - fs * 0.9;
			const right = left + Math.max(...spans.map((s) => s.n)) * fs * 0.6, bottom = top + spans.length * fs * 1.2;
			assert.ok(left >= vx - 0.01 && top >= vy - 0.01 && right <= vx + vw + 0.01 && bottom <= vy + vh + 0.01, `note ${left},${top}..${right},${bottom} in ${vx} ${vy} ${vw} ${vh}`);
		}
	});

	it("a workspace note keeps the side it was given (the stable spot) at any zoom", () => {
		const marks: AnnotationMark[] = [{ kind: "circle", target: { object: "o1" }, label: "which x?" }];
		const sides = teacherNoteSides(marks, inkScene, box, 1);
		assert.deepEqual(sides, ["below"]);
		const [circle, note] = teacherInkBoxes(marks, inkScene, box, 0.3, ["above"]);
		assert.ok(note!.y + note!.h <= circle!.y, "above the circle");
	});

	it("a thumbnail note is 7% of the drawing's height (about 11px on the 160px chat thumbnail), unless a 24-char line would overflow the width", () => {
		const html = light([{ kind: "note", target: { object: "o2" }, label: "sign slip" }]);
		const vbH = (100 * box.h) / box.w;
		const fs = Number(html.match(/<text[^>]*font-size="([\d.]+)"/)?.[1]);
		assert.ok(Math.abs(fs - Math.min(vbH * 0.07, 100 / (24 * 0.6))) < 0.01, `${fs} vs ${vbH}`);
	});

	it("a note on a small drawing is at least 14px on the workspace (world space, zoom 1)", () => {
		const html = ink([{ kind: "note", target: { object: "o2" }, label: "sign slip" }], "world");
		assert.ok(Number(html.match(/<text[^>]*font-size="([\d.]+)"/)?.[1]) >= 14);
	});

	it("a workspace note stays at least 13px on screen whatever the zoom; the marks keep scaling with the drawing", () => {
		const marks: AnnotationMark[] = [{ kind: "circle", target: { object: "o1" }, label: "which x makes the bracket zero?" }];
		const at = (zoom?: number) => renderToStaticMarkup(<TeacherInk marks={marks} scene={inkScene} box={box} space="world" zoom={zoom} />);
		const fontOf = (html: string) => Number(html.match(/<text[^>]*font-size="([\d.]+)"/)?.[1]);
		const pathOf = (html: string) => html.match(/<path d="([^"]+)"/)?.[1];
		assert.ok(fontOf(at(0.65)) >= 13 / 0.65 - 0.01, `font ${fontOf(at(0.65))}`);
		assert.ok(fontOf(at(1)) >= 14);
		assert.equal(pathOf(at(0.65)), pathOf(at(1)), "the circle is the same world path at any zoom");
		// the reveal's note box is the rendered one at that zoom
		const note = teacherInkBoxes(marks, inkScene, box, 0.65)[1]!;
		const [, , ty] = at(0.65).match(/<tspan x="([\d.]+)" y="([\d.]+)"/)!.map(Number);
		assert.ok(Math.abs(note.y + fontOf(at(0.65)) * 1.1 - ty!) < 0.01);
		assert.ok(note.h >= 13 / 0.65);
	});

	it("an arrow's label sits clear of its shaft's midpoint", () => {
		// o1 -> o2 is a vertical arrow from (200, 130) to (200, 330); the world unit u is 3 on this drawing.
		const html = ink([{ kind: "arrow", from: { object: "o1" }, to: { object: "o2" }, label: "moves down" }], "world");
		const fs = Number(html.match(/<text[^>]*font-size="([\d.]+)"/)?.[1]);
		const [, x, y] = html.match(/<tspan x="([\d.]+)" y="([\d.]+)"/)!.map(Number);
		const top = y! - fs * 0.9; // the first tspan's baseline is 0.9em below the label's top
		assert.ok(Math.abs(top - 230) >= 3, `label top ${top}`);
		assert.ok(x! >= 200 + 3, `label x ${x}`);
	});

	it("the wobble is seeded by the mark: re-rendering gives identical markup", () => {
		assert.equal(light(allKinds), light(allKinds));
		assert.equal(wobblePath([[0, 0], [10, 0], [20, 5]], 7, 1), wobblePath([[0, 0], [10, 0], [20, 5]], 7, 1));
		assert.notEqual(wobblePath([[0, 0], [10, 0], [20, 5]], 7, 1), wobblePath([[0, 0], [10, 0], [20, 5]], 8, 1));
	});

	it("submittedDrawingIds lists the drawings submitted for one task, in order", () => {
		const m = (customType: string, details: object) => ({ role: "custom", customType, details });
		const ids = submittedDrawingIds(
			[m("work-submission", { workCallId: "w1", drawingId: "drw_a" }), m("work-submission", { workCallId: "w2", drawingId: "drw_b" }), m("work-submission", { workCallId: "w1", drawingId: "drw_c" }), m("practice-thinking", { problemCallId: "w1", drawingId: "drw_a" })],
			"w1",
		);
		assert.deepEqual(ids, ["drw_a", "drw_c"]);
	});

	it("submittedDrawingIds includes a hint snapshot of the task", () => {
		const m = (customType: string, details: object) => ({ role: "custom", customType, details });
		const ids = submittedDrawingIds([m("work-submission", { workCallId: "w1", drawingId: "drw_a" }), m("hint-request", { callId: "w1", n: 1, drawingId: "drw_h" }), m("hint-request", { callId: "w2", n: 1, drawingId: "drw_x" }), m("hint-request", { callId: "w1", n: 2 })], "w1");
		assert.deepEqual(ids, ["drw_a", "drw_h"]);
	});

	it("the canvas Hint is disabled while any turn runs (its send would be dropped)", () => {
		const idle = { loaded: true, compactionRunning: false, busy: false, turnBusy: false };
		assert.equal(canRequestHint(idle), true);
		assert.equal(canRequestHint({ ...idle, turnBusy: true }), false);
		assert.equal(canRequestHint({ ...idle, busy: true }), false);
		assert.equal(canRequestHint({ ...idle, loaded: false }), false);
	});
});

describe("AnnotateCard", () => {
	const part = (over: object) => ({ type: "tool-annotate", state: "output-available", toolCallId: "t1", ...over });
	it("AnnotateCard lists marks", () => {
		const html = renderToStaticMarkup(
			<AnnotateCard part={part({ input: { drawingId: "drw_a", marks: [{ kind: "circle", target: { object: "o2" }, label: "check this" }, { kind: "arrow", from: { cell: "A1" }, to: { cells: "B2:D3" } }] } })} />,
		);
		assert.match(html, /data-testid="annotate-card"/);
		assert.match(html, /circle/);
		assert.match(html, /o2/);
		assert.match(html, /check this/);
		assert.match(html, /A1/);
		assert.match(html, /B2:D3/);
	});
	it("AnnotateCard lists marks the model sent as a JSON string (the record keeps raw arguments)", () => {
		const html = renderToStaticMarkup(<AnnotateCard part={part({ input: { drawingId: "drw_a", marks: JSON.stringify([{ kind: "cross", target: { cell: "C4" } }]) } })} />);
		assert.match(html, /cross/);
		assert.match(html, /C4/);
	});
	it("a refused call or a malformed input renders nothing; the renderer is registered", () => {
		assert.equal(renderToStaticMarkup(<AnnotateCard part={part({ state: "output-error", input: { drawingId: "d", marks: [{ kind: "check", target: { cell: "A1" } }] } })} />), "");
		assert.equal(renderToStaticMarkup(<AnnotateCard part={part({ input: { drawingId: "d" } })} />), "");
		assert.equal(artifactRenderers.annotate, AnnotateCard);
	});
});

describe("CanvasWriteCard", () => {
	const part = (over: object) => ({ type: "tool-canvas_write", state: "output-available", toolCallId: "t1", input: { blocks: [{ type: "markdown", source: "What does the 3 do?" }] }, ...over });
	const Card = artifactRenderers.canvas_write!;
	it("is one quiet line that opens to what was written", () => {
		const html = renderToStaticMarkup(<Card part={part({})} />);
		assert.match(html, /^<details(?![^>]* open)[^>]*data-testid="canvas-write-card"/);
		assert.match(html, /Written on your canvas/);
		assert.match(html, /What does the 3 do\?/);
	});
	it("renders nothing for a refused, unfinished or malformed call", () => {
		for (const over of [{ state: "output-error" }, { state: "input-available" }, { input: { blocks: [] } }]) assert.equal(renderToStaticMarkup(<Card part={part(over)} />), "");
	});
});

describe("hints inside the canvas", () => {
	const reqs = (callId: string, id: string) => ({ id, role: "custom", customType: "hint-request", content: "Hint", display: true, details: { callId }, timestamp: 1 });
	const reply = (id: string, text: string) => ({ id, role: "assistant", content: [{ type: "text", text }], stopReason: "stop" });
	const render = (messages: unknown[], turnBusy = false) =>
		renderToStaticMarkup(<CanvasWorkspace chatId="c1" callId="call_w" question="q" onSubmit={noop} onHint={noop} onMinimize={noop} messages={messages} turnBusy={turnBusy} />);

	const write = (id: string, source: string) => [
		{ id: `c_${id}`, role: "assistant", content: [{ type: "toolCall", id, name: "canvas_write", arguments: { blocks: [{ type: "markdown", source }] } }], stopReason: "toolUse" },
		{ id: `t_${id}`, role: "toolResult", toolCallId: id, toolName: "canvas_write", isError: false, content: [] },
	];
	it("a hint written on the canvas is read there: no strip, but it counts in the list", () => {
		const html = render([reqs("call_w", "r1"), reply("a1", "earlier, in text"), reqs("call_w", "r2"), ...write("c1", "on the canvas"), reply("a2", "I wrote beside line 2.")]);
		assert.ok(!html.includes("canvas-hint-strip"));
		assert.match(html, /data-testid="canvas-hints-count"[^>]*>2</);
	});
	it("the list shows what was written, not the line that points at it", () => {
		const items = arrivedHints([{ requestId: "r1", text: "nudge" }, { requestId: "r2", text: "I wrote beside line 2.", onCanvas: "on the canvas" }, { requestId: "r3", text: null, onCanvas: "silent" }, { requestId: "r4", text: null }]);
		assert.deepEqual(items, [{ n: 1, text: "nudge" }, { n: 2, text: "on the canvas" }, { n: 3, text: "silent" }]);
	});
	it("while the hint is on its way the strip says so, until it is on the canvas", () => {
		assert.match(render([reqs("call_w", "r1")], true), /Getting a hint/);
		assert.ok(!render([reqs("call_w", "r1"), ...write("c1", "on the canvas")], true).includes("canvas-hint-strip"));
	});

	it("renders nothing without hints", () => {
		const html = render([]);
		assert.ok(!html.includes("canvas-hint-strip"));
		assert.ok(!html.includes("canvas-hints-button"));
	});

	it("shows the newest hint in the strip and the count on the button", () => {
		const html = render([reqs("call_w", "r1"), reply("a1", "first hint text"), reqs("call_w", "r2"), reply("a2", "second hint text"), reqs("other", "r3"), reply("a3", "not mine")]);
		assert.match(html, /data-testid="canvas-hint-strip"/);
		assert.match(html, /Hint 2/);
		assert.match(html, /second hint text/);
		assert.ok(!html.includes("first hint text"), "earlier hints live in the panel");
		assert.ok(!html.includes("not mine"));
		assert.match(html, /data-testid="canvas-hints-count"[^>]*>2</);
	});

	it("a pending request shows Getting a hint and still counts", () => {
		const html = render([reqs("call_w", "r1"), reply("a1", "one"), reqs("call_w", "r2")], true);
		assert.match(html, /Getting a hint/);
		assert.match(html, /data-testid="canvas-hints-count"[^>]*>2</);
		assert.ok(!html.includes("canvas-hint-text"));
	});

	it("a request superseded by a later submission is not pending while another turn runs", () => {
		const sub = { id: "s1", role: "custom", customType: "work-submission", content: "x", display: true, details: { workCallId: "call_w" }, timestamp: 2 };
		assert.ok(!render([reqs("call_w", "r1"), sub], true).includes("Getting a hint"));
	});

	it("an unanswered request with no running turn shows no strip", () => {
		assert.ok(!render([reqs("call_w", "r1")], false).includes("canvas-hint-strip"));
	});
});
