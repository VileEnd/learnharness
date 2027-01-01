/** The solution of an answered question stays held until the answer is right or the learner asks for it. */
import { act, mount, unmount } from "./helpers/modal-dom.tsx";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AnsweredCard } from "../components/answered-card.tsx";
import { AppearanceProvider } from "../components/settings/appearance.tsx";
import { GradeChip } from "../components/artifacts/grade-chip.tsx";
import { projectView } from "../src/core/view.ts";
import { buildExerciseAnswer, type QuestionAnswerData } from "../src/core/question-core.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const quiz = (over: Partial<QuestionAnswerData>) => ({
	kind: "quiz", questionText: "Which planet is closest to the Sun?",
	options: [{ index: 1, label: "Mercury" }, { index: 2, label: "Venus" }, { index: 3, label: "Mars" }],
	answers: [{ index: 2, label: "Venus", value: "Venus" }], correctIndices: [1],
	correct: false, explanation: "It orbits innermost.", dontKnow: false, answeredAt: "2027-01-02T00:00:00.000Z", ...over,
}) as QuestionAnswerData;
const explain = { kind: "explain", questionText: "Why?", answers: [], text: "my words", committed: "the committed answer", dontKnow: false, answeredAt: "2027-01-02T00:00:00.000Z" } as unknown as QuestionAnswerData;
const html = (node: React.ReactElement) => renderToStaticMarkup(node);

describe("a held solution", () => {
	afterEach(unmount);

	it("a quiz miss marks the pick and keeps the right option and the reason closed", () => {
		for (const answer of [quiz({}), quiz({ dontKnow: true, answers: [] })]) {
			const out = html(<AnsweredCard answer={answer} />);
			assert.ok(!out.includes('data-mark="check"'), "the right option is not marked");
			assert.ok(!out.includes("tucked-explanation"));
			assert.match(out, /Show answer/);
		}
		assert.ok(html(<AnsweredCard answer={quiz({})} />).includes('data-mark="x"'));
	});

	it("a multi-select miss marks the picks only", () => {
		const out = html(<AnsweredCard answer={quiz({ correctIndices: [1, 2] })} />);
		assert.equal(out.match(/data-mark="check"/g)?.length, 1, "Venus was picked and is right; Mercury is not given away");
	});

	it("a right quiz answer shows everything as before", () => {
		const out = html(<AnsweredCard answer={quiz({ correct: true, answers: [{ index: 1, label: "Mercury", value: "Mercury" }] })} />);
		assert.ok(out.includes('data-mark="check"') && out.includes("tucked-explanation"));
		assert.doesNotMatch(out, /Show answer/);
	});

	it("Start expanded: Why does not open a held solution", () => {
		const out = html(<AppearanceProvider initialAppearance={{ expandByDefault: { why: true } }}><AnsweredCard answer={quiz({})} /></AppearanceProvider>);
		assert.doesNotMatch(out, /innermost/);
	});

	it("an explain answer keeps the committed answer closed until it is solved", () => {
		const open = html(<AnsweredCard answer={explain} />);
		assert.match(open, /my words/);
		assert.doesNotMatch(open, /the committed answer/);
		assert.match(open, /Show answer/);
		assert.match(html(<AnsweredCard answer={explain} solved />), /the committed answer/);
	});

	it("an exercise answered with I don't know keeps the key closed; giving up opens it", () => {
		const input = { type: "check", nodeId: "n", question: "How many?", format: "numeric", spec: { answer: "4711", mode: "number" }, hints: ["a", "b"], explanation: "Count them." };
		const answer = (over: object) => buildExerciseAnswer(input as never, { value: "" }, { attempts: 0, hintsUsed: 0, gaveUp: false, ...over }, "exercise");
		const held = html(<AnsweredCard answer={answer({ dontKnow: true })} input={input} />);
		assert.doesNotMatch(held, /4711|Count them/);
		assert.match(held, /Show answer/);
		const gaveUp = html(<AnsweredCard answer={answer({ gaveUp: true })} input={input} />);
		assert.match(gaveUp, /4711/);
		assert.match(gaveUp, /Count them/);
	});

	it("a canvas task closed without being right keeps its solution closed", () => {
		const chip = (grade: string) => html(<GradeChip part={{ type: "tool-grade", state: "output-available", input: { question: "w", grade }, reveal: "two equal arrows" } as never} />);
		assert.match(chip("correct"), /two equal arrows/);
		assert.doesNotMatch(chip("partly"), /two equal arrows/);
		assert.match(chip("partly"), /Show answer/);
	});

	it("Show answer opens the right option and the reason", async () => {
		await mount(<AnsweredCard answer={quiz({})} />);
		const button = [...document.querySelectorAll("button")].find((b) => b.textContent === "Show answer")!;
		await act(async () => button.click());
		const out = document.body.innerHTML;
		assert.ok(out.includes('data-mark="check"') && out.includes("innermost"));
		assert.doesNotMatch(out, /Show answer/);
	});
});

describe("solved is read from the record", () => {
	const call = (id: string, name: string, args: object): LhMessage => ({ id: `a_${id}`, role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], stopReason: "toolUse", timestamp: 1 }) as unknown as LhMessage;
	const result = (id: string, name: string, over: object = {}): LhMessage => ({ id: `r_${id}`, role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text: "ok" }], details: null, isError: false, timestamp: 2, ...over }) as unknown as LhMessage;
	const asked = [call("e", "explain", { question: "Why?", correctAnswer: "c" }), result("e", "explain", { details: explain })];
	const solved = (messages: LhMessage[]) => projectView(messages).flatMap((m) => m.parts).find((p) => p.type === "tool-explain")?.solved;

	it("only a recorded grade of correct solves an explain", () => {
		const grade = (g: string, over = {}) => [...asked, call("g", "grade", { question: "e", grade: g, note: "n" }), result("g", "grade", over)];
		assert.equal(solved(asked), undefined);
		assert.equal(solved(grade("partly")), undefined);
		assert.equal(solved(grade("correct", { isError: true })), undefined, "a refused grade solves nothing");
		assert.equal(solved(grade("correct")), true);
	});
});
