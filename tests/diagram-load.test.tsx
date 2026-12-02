/**
 * Chat diagrams load their pele code on demand (components/mermaid-render.ts,
 * the fork's rule that the diagram renderer stays out of the first load): a
 * mounted block shows the skeleton, loads the diagram type, then renders the
 * svg; a new chart replaces the old one with no stale frame.
 */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { it } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { MessageResponse } from "../components/ai-elements/message.tsx";
import { diagramReady } from "../components/mermaid-render.ts";

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); });

it("a mounted block shows the skeleton, loads the diagram type, then renders; a new chart replaces it", async () => {
	const dom = parseHTML("<!doctype html><html><body></body></html>");
	Object.assign(globalThis, { window: dom.window, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });
	const host = dom.document.createElement("div");
	dom.document.body.append(host);
	const root = createRoot(host);
	const pie = 'pie title Pets\n  "Dogs" : 40\n  "Cats" : 60';
	assert.equal(diagramReady(pie), false, "nothing is loaded up front");
	await act(async () => { root.render(<MessageResponse mode="static">{"```mermaid\n" + pie + "\n```"}</MessageResponse>); });
	await settle();
	assert.ok(diagramReady(pie), "the pie renderer loaded");
	assert.ok(host.querySelector("svg.pele")?.textContent?.includes("Dogs"), "the chart renders once its code is in");
	assert.equal(host.querySelector("[aria-busy='true']"), null, "no skeleton left");

	await act(async () => { root.render(<MessageResponse mode="static">{"```mermaid\nsequenceDiagram\nA->>B: Second chart\n```"}</MessageResponse>); });
	await settle();
	const svg = host.querySelector("svg.pele");
	assert.ok(svg?.textContent?.includes("Second chart"));
	assert.ok(!svg?.textContent?.includes("Dogs"), "the old chart is gone");
	await act(async () => { root.unmount(); });
});
