/** The home page's Continue button: what it says, and the session it starts. */
import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ContinueButton, unitSession } from "../components/continue-button.tsx";
import type { NextUnit } from "../src/core/index.ts";

const start: Extract<NextUnit, { kind: "start" }> = {
	kind: "start",
	module: { id: "m1", name: "Logic" },
	concepts: [
		{ id: "n_a", name: "Modus ponens", statement: "If P implies Q and P holds, Q holds." },
		{ id: "n_b", name: "Soundness", statement: "A valid argument from true premises has a true conclusion." },
	],
	new: ["n_b"],
};
const render = (unit: NextUnit) =>
	renderToStaticMarkup(<ContinueButton unit={unit} busy={false} onStart={() => {}} onResume={() => {}} onModules={() => {}} />);

describe("ContinueButton", () => {
	it("names the module and the concepts, for a new unit and for one to reopen", () => {
		for (const unit of [start, { kind: "resume", module: start.module, chatId: "c1", concepts: start.concepts } as const]) {
			const html = render(unit);
			assert.ok(html.includes("Logic"), unit.kind);
			assert.ok(html.includes("Modus ponens, Soundness"), unit.kind);
		}
	});

	it("says why there is no unit", () => {
		assert.ok(render({ kind: "none", activeModules: false }).includes("Choose your modules first"));
		assert.ok(render({ kind: "none", activeModules: true }).includes("Nothing new or due"));
	});

	it("a new unit is a practice session that carries the module and its new concepts", () => {
		assert.deepEqual(unitSession(start), {
			title: "Continue with Logic",
			kind: "practice",
			graphContext: { propositions: start.concepts, unit: { module: "m1", new: ["n_b"] } },
		});
	});
});
