import React, { act } from "react";
import assert from "node:assert/strict";
import { it } from "node:test";
import { parseHTML } from "linkedom";
import { FACTORY_SETTINGS, resolveSettings, sanitizeUserSettings, type AppearanceSettings } from "../src/core/index.ts";
import { parseAppearanceSettingsBody } from "../src/server/settings-body.ts";
import { AppearanceProvider, resolveAppearance } from "../components/settings/appearance.tsx";
import { AppearanceSection } from "../components/settings/appearance-section.tsx";
import { ThinkingBlock } from "../components/thinking-block.tsx";

(globalThis as Record<string, unknown>).React = React;

const FACTORY = { userThinking: true, why: false, agentThinking: false };

it("factory: your thinking expanded, Why and agent thinking collapsed, on both resolution paths", () => {
	assert.deepEqual(FACTORY_SETTINGS.appearance.expandByDefault, FACTORY);
	for (const appearance of [undefined, {}, { proseFontSize: 20 }, { expandByDefault: {} }]) {
		assert.deepEqual(resolveSettings({ version: 2, appearance }).appearance.expandByDefault, FACTORY);
		assert.deepEqual(resolveAppearance(appearance).expandByDefault, FACTORY);
	}
	assert.deepEqual(resolveSettings(null).appearance.expandByDefault, FACTORY);
});

it("each stored kind overrides only itself", () => {
	const appearance = { expandByDefault: { why: true } };
	const expected = { userThinking: true, why: true, agentThinking: false };
	assert.deepEqual(resolveSettings({ version: 2, appearance }).appearance.expandByDefault, expected);
	assert.deepEqual(resolveAppearance(appearance).expandByDefault, expected);
});

it("the sanitizer keeps known kinds with boolean values and drops everything else", () => {
	const record = sanitizeUserSettings({
		version: 2,
		appearance: { proseFontSize: 20, expandByDefault: { why: true, agentThinking: "yes", userThinking: null, planThinking: true } },
	});
	assert.deepEqual(record?.appearance, { proseFontSize: 20, expandByDefault: { why: true } });
	for (const expandByDefault of [null, true, "why", ["why"]]) {
		const dropped = sanitizeUserSettings({ version: 2, appearance: { proseFontSize: 20, expandByDefault } });
		assert.deepEqual(dropped?.appearance, { proseFontSize: 20 }, JSON.stringify(expandByDefault));
	}
});

it("the appearance PUT accepts per-kind booleans and rejects unknown kinds and non-booleans", () => {
	const body = { fontFamily: "Georgia", expandByDefault: { userThinking: false, why: true, agentThinking: true } };
	const parsed = parseAppearanceSettingsBody(body);
	assert.ok(parsed.ok);
	assert.deepEqual(parsed.settings, body);
	for (const expandByDefault of [null, true, [], { planThinking: true }, { why: "true" }, { why: null }]) {
		assert.equal(parseAppearanceSettingsBody({ expandByDefault }).ok, false, JSON.stringify(expandByDefault));
	}
});

it("Start expanded: three switches that write the appearance section and apply live to mounted blocks", async () => {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	Object.assign(dom.window, { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
	const globals = globalThis as Record<string, unknown>;
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const [key, value] of Object.entries({
		window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
	})) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(document.getElementById("root")!);
	const writes: AppearanceSettings[] = [];
	const stored: AppearanceSettings = { proseFontSize: 20 };
	const toggle = (label: string) => document.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`)!;
	const rowLabels = () => [...document.querySelectorAll('[data-testid^="row-expand-"]')].map((row) => row.getAttribute("data-testid"));
	// The dialog's write seam: keep the record, hand the section to the provider.
	let applyToProvider!: (next: AppearanceSettings) => void;
	function Section() {
		const [record, setRecord] = React.useState(stored);
		return <AppearanceSection appearance={record} onSectionChange={(next) => { writes.push(next); setRecord(next); applyToProvider(next); }} />;
	}
	const { useAppearance } = await import("../components/settings/appearance.tsx");
	function Bridge() {
		applyToProvider = useAppearance().onAppearanceChange;
		return null;
	}
	try {
		await act(async () => root.render(
			<AppearanceProvider initialAppearance={stored}>
				<Bridge /><Section /><ThinkingBlock testId="thinking" text="my thought" />
			</AppearanceProvider>,
		));
		assert.ok(document.body.textContent?.includes("Start expanded"));
		assert.deepEqual(rowLabels(), ["row-expand-userThinking", "row-expand-why", "row-expand-agentThinking"]);
		assert.deepEqual(["Your thinking", "Why explanations", "Agent thinking"].map((label) => toggle(label).getAttribute("aria-checked")), ["true", "false", "false"]);

		await act(async () => toggle("Why explanations").click());
		assert.deepEqual(writes.at(-1), { proseFontSize: 20, expandByDefault: { why: true } });
		await act(async () => toggle("Your thinking").click());
		assert.deepEqual(writes.at(-1), { proseFontSize: 20, expandByDefault: { why: true, userThinking: false } });
		assert.equal(toggle("Why explanations").getAttribute("aria-checked"), "true");
		assert.equal(document.querySelector('[data-testid="thinking-trigger"]')?.getAttribute("aria-expanded"), "false", "the mounted row collapses live");
	} finally {
		await act(async () => root.unmount());
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else delete globals[key];
		}
	}
});
