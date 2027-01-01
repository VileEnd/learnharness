import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import React, { useState } from "react";
import { act, dom, mount, unmount } from "./helpers/modal-dom.tsx";
import { PlanPopup } from "../components/plan-block.tsx";

const mediaQuery = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
Object.assign(dom.window, { matchMedia: mediaQuery, history: { state: null, pushState() {}, back() {} } });
Object.assign(globalThis, { matchMedia: mediaQuery });
afterEach(unmount);

it("a click on a linked node follows it; the click that ends a drag does not", async () => {
	const messages = [{ parts: [{ type: "tool-plan_init", state: "output-available",
		output: { ok: true, tree: { nodes: [{ id: "a", title: "Alpha" }], edges: [], version: 1 } } }] }];
	const href = "#message-teaching";
	let followed: string | undefined;
	function LinkedPlan() {
		const [open, setOpen] = useState(true);
		return open && <PlanPopup messages={messages} onClose={() => setOpen(false)}
			nodeLink={() => ({ href, label: "Go to teaching step" })}
			onFollowNode={(target) => { followed = target; setOpen(false); }} />;
	}
	await mount(<LinkedPlan />);
	const popup = () => dom.document.querySelector('[data-testid="plan-popup"]');
	const node = popup()!.querySelector("[data-testid=plan-node-a] rect")!;
	// linkedom has no pointer capture and never turns a press into a click.
	Object.assign(dom.window.Element.prototype, { setPointerCapture() {} });
	const fire = (type: string, x: number, detail = 0) => act(async () => {
		const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
		Object.assign(event, { button: 0, pointerId: 1, clientX: x, clientY: 10, detail });
		node.dispatchEvent(event);
	});

	await fire("pointerdown", 10);
	await fire("pointermove", 32);
	await fire("pointerup", 32);
	await fire("click", 32, 1);
	assert.equal(followed, undefined);
	assert.ok(popup(), "the plan stays open after a drag");

	await fire("pointerdown", 32);
	await fire("pointerup", 32);
	await fire("click", 32, 1);
	assert.equal(followed, href);
	assert.equal(popup(), null);
});
