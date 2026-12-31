/**
 * Settings-surface render tests (thin settings wave): SSR of the section
 * components pins the THIN markup — toggle rows, the graph ladder's
 * graying, the mode control's honest disabled state, the role rows and
 * tool rows. Fetches don't run under renderToStaticMarkup (effects never
 * fire), so the SSR state IS the loading state — asserted as such.
 * Same tsx classic-JSX shim as render-sidebar.test.tsx.
 */
import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TOGGLE_TOOLS, AgentSection, PromptTextEditor, slotCatalogFor } from "../components/settings/agent-section.tsx";
import { AppearanceSection, GraphSection } from "../components/settings/appearance-section.tsx";
import { KeysSection } from "../components/settings/keys-section.tsx";
import { KeyboardSection } from "../components/settings/keyboard-section.tsx";
import { ModulesEditor, moveItem } from "../components/settings/modules-section.tsx";
import type { GraphSettings } from "../src/core/index.ts";
import { SettingsDialogBody, SettingsDialogProvider } from "../components/settings/settings-dialog.tsx";
import { KEYBOARD_ACTIONS } from "../src/core/index.ts";

/** The full opening tag of the element carrying a testid — attribute
 *  order in React output is not contractual, so assertions run on the
 *  whole tag instead of ordered regex chains. */
function tagOf(html: string, testid: string): string {
	const i = html.indexOf(`data-testid="${testid}"`);
	assert.ok(i >= 0, `missing ${testid}`);
	return html.slice(html.lastIndexOf("<", i), html.indexOf(">", i) + 1);
}

describe("SettingsDialog (the designed surface, SSR)", () => {
	it("provider CLOSED: children only — no dialog, no portal content", () => {
		const html = renderToStaticMarkup(
			<SettingsDialogProvider>
				<p>the app</p>
			</SettingsDialogProvider>,
		);
		assert.ok(html.includes("the app"));
		assert.ok(!html.includes("settings-backdrop"));
		assert.ok(!html.includes("settings-dialog"));
	});

	it("the dialog frame: role=dialog + the ✕ + the eight-section nav, Providers first and General last", () => {
		const html = renderToStaticMarkup(<SettingsDialogBody onClose={() => {}} />);
		assert.ok(html.includes('role="dialog"'));
		assert.ok(html.includes('aria-modal="true"'));
		assert.ok(html.includes('aria-label="Close settings"'));
		for (const id of ["general", "keys", "agent", "modules", "appearance", "graph", "keyboard", "usage"]) {
			assert.ok(html.includes(`data-testid="settings-nav-${id}"`), id);
		}
		// Providers is the first landing section; internal keys deep links survive.
		assert.ok(tagOf(html, "settings-nav-keys").includes('aria-current="true"'));
		assert.ok(html.indexOf('data-testid="settings-nav-keys"') < html.indexOf('data-testid="settings-nav-general"'));
		assert.ok(tagOf(html, "settings-nav-keyboard").includes('aria-current="false"'));
		// Fetches don't run under SSR — the loading state IS the SSR state.
		assert.ok(html.includes("Loading settings…"));
		// Modal-only doctrine: no link back to /settings anywhere in it.
		assert.ok(!html.includes('href="/settings"'));
	});
});

describe("ModulesEditor", () => {
	const save = async () => {};
	const library = [{ id: "d1", title: "Lecture 1" }, { id: "d2", title: "Exercise sheet 1" }];

	it("shows a module's name, its switch and its documents in order; one that left the library stays removable", () => {
		const learning = { modules: [{ id: "m1", name: "Logic", documents: ["d2", "gone", "d1"], active: true }] };
		const html = renderToStaticMarkup(<ModulesEditor learning={learning} onSectionChange={save} library={library} />);
		assert.ok(tagOf(html, "module-name-m1").includes('value="Logic"'));
		assert.ok(tagOf(html, "toggle-logic-active").includes('aria-checked="true"'));
		const order = ["Exercise sheet 1", "Not in the library anymore", "Lecture 1"].map((t) => html.indexOf(t));
		assert.ok(order.every((at, i) => at > (order[i - 1] ?? -1)), order.join());
		assert.equal((html.match(/aria-label="Remove /g) ?? []).length, 3);
	});

	it("shows the exam day, and says so once it is over", () => {
		const at = (examDate: string) => renderToStaticMarkup(<ModulesEditor learning={{ modules: [{ id: "m1", name: "Logic", documents: [], active: true, examDate }] }} onSectionChange={save} library={library} />);
		assert.ok(tagOf(at("2999-02-27"), "module-exam-m1").includes('value="2999-02-27"'));
		assert.ok(!at("2999-02-27").includes("Over, so"));
		assert.ok(at("2020-02-27").includes("Over, so"));
	});

	it("without modules: the empty line and the way to add one", () => {
		const html = renderToStaticMarkup(<ModulesEditor learning={undefined} onSectionChange={save} library={library} />);
		assert.ok(html.includes("No modules yet"));
		assert.ok(html.includes('data-testid="add-module"'));
	});

	it("moveItem moves one place and stops at the ends", () => {
		assert.deepEqual(moveItem(["a", "b", "c"], 2, -1), ["a", "c", "b"]);
		assert.deepEqual(moveItem(["a", "b"], 0, -1), ["a", "b"]);
	});
});

describe("AgentSection (thin SSR)", () => {
	it("renders the three model SLOT rows (strong, cheap, vision) (slots-only, fix wave: unpicked reads —, no Default option)", () => {
		const html = renderToStaticMarkup(<AgentSection agent={undefined} models={undefined} graph={undefined} onSectionChange={() => {}} onModelsChange={() => {}} />);
		for (const slot of ["strong", "cheap", "vision"]) {
			assert.ok(html.includes(`data-testid="slot-row-${slot}"`), slot);
			// The shared model-picker dropdown as the opened menu (owner,
			// 2026-09-20), the thin trigger as the collapsed look.
			assert.ok(html.includes(`data-testid="slot-model-${slot}"`), `${slot} model trigger`);
			assert.ok(html.includes(`data-testid="slot-thinking-${slot}"`), `${slot} thinking trigger`);
			// the roster hint rides every row
			assert.ok(html.includes("The main model for your sessions") || slot !== "strong", "strong roster");
		}
		// Fix wave: no Default anywhere — an unpicked slot reads "—"
		// (the owner's no-factory-fallback language), and no menu
		// carries a Default row (menu-default testid is retired).
		assert.equal((html.match(/>Default<\/span>/g) ?? []).length, 0, "no Default trigger");
		assert.ok(!html.includes('data-testid="menu-default"'), "no Default row");
		assert.equal((html.match(/>—<\/span>/g) ?? []).length, 6, "three slots × two — triggers");
		// the per-role rows are GONE (slots-only)
		for (const role of ["researcher", "demoBuilder", "visualMaker"]) {
			assert.ok(!html.includes(`data-testid="role-row-${role}"`), `${role} retired`);
		}
		assert.ok(html.includes('data-testid="group-models"'), "Models sub-group");
		assert.ok(html.includes('data-testid="group-tools"'), "Tools sub-group");
		assert.ok(html.includes('data-testid="group-prompts"'), "System prompts sub-group");
	});

	it("the search-engine row renders with its live reason (search wave 2026-09-20)", () => {
		const html = renderToStaticMarkup(<AgentSection agent={undefined} models={undefined} graph={undefined} onSectionChange={() => {}} onModelsChange={() => {}} />);
		assert.ok(html.includes('data-testid="search-engine-row"'), "the row");
		assert.ok(html.includes('data-testid="search-engine-trigger"'), "the trigger");
		// SSR: /api/search never fired → no reason line yet, trigger reads Automatic
		assert.ok(html.includes("Automatic"), "unset engine reads Automatic");
		// the explicit preference shows the chosen engine in the trigger
		const html2 = renderToStaticMarkup(
			<AgentSection agent={{ search: { engine: "tavily" } }} models={undefined} graph={undefined} onSectionChange={() => {}} onModelsChange={() => {}} />,
		);
		assert.ok(html2.includes("Tavily"), "pinned engine visible in the trigger");
	});

	it("the prober graph-tools row: FIRST in the Tools group, default ON, its own key (wave 7)", () => {
		// Default state: graph on, graphTools absent → ON, the describing
		// hint rides (the search-row hint discipline).
		const html = renderToStaticMarkup(<AgentSection agent={undefined} models={undefined} graph={undefined} onSectionChange={() => {}} onModelsChange={() => {}} />);
		const toolsGroup = html.split('data-testid="group-tools"')[1] ?? "";
		const rows = [...toolsGroup.matchAll(/data-testid="(graph-tools-row|tool-row-\w+)"/g)].map((m) => m[1]);
		assert.equal(rows[0], "graph-tools-row", "graph tools is the FIRST row of the Tools group");
		// (the apostrophe in "sessions'" HTML-escapes — match up to it)
		assert.ok(html.includes("Lets the tutor consult your knowledge map between sessions"), "the describing hint");
		assert.ok((html.split('data-testid="graph-tools-row"')[1] ?? "").includes('aria-checked="true"'), "absent = on");
		const rowHtml = html.split('data-testid="graph-tools-row"')[1]?.split('data-testid="tool-row-')[0] ?? "";
		assert.ok(!rowHtml.includes("opacity-40"), "lit while the graph is on (the search row may dim — no keys in SSR)");
	});

	it("graph disabled dims the graph-tools row with the honest hint (the predicate composes)", () => {
		const html = renderToStaticMarkup(
			<AgentSection agent={undefined} models={undefined} graph={{ enabled: false }} onSectionChange={() => {}} onModelsChange={() => {}} />,
		);
		const row = html.split('data-testid="graph-tools-row"')[1]?.split('data-testid="tool-row-')[0] ?? "";
		assert.ok(row.includes("opacity-40"), "row dims when the graph is off");
		assert.ok(row.includes("Graph is disabled"), "the reason hint replaces the description");
		assert.ok(row.includes("disabled"), "toggle untouchable while the graph is off");
	});

	it("an explicit graphTools off shows stored-off (the record never lies)", () => {
		const html = renderToStaticMarkup(
			<AgentSection agent={{ graphTools: { enabled: false } }} models={undefined} graph={undefined} onSectionChange={() => {}} onModelsChange={() => {}} />,
		);
		const row = html.split('data-testid="graph-tools-row"')[1] ?? "";
		assert.ok(row.includes('aria-checked="false"'), "stored-off renders off");
	});

	it("renders the owner's FINAL tool list — research, demo, visual", () => {
		assert.deepEqual([...TOGGLE_TOOLS], ["research", "demo", "visual"]);
		const html = renderToStaticMarkup(<AgentSection agent={undefined} models={undefined} graph={undefined} onSectionChange={() => {}} onModelsChange={() => {}} />);
		for (const id of TOGGLE_TOOLS) assert.ok(html.includes(`data-testid="tool-row-${id}"`), id);
	});

	it("tools default ON (absent key = enabled)", () => {
		const html = renderToStaticMarkup(<AgentSection agent={undefined} models={undefined} graph={undefined} onSectionChange={() => {}} onModelsChange={() => {}} />);
		for (const id of TOGGLE_TOOLS) {
			assert.ok(tagOf(html, `toggle-tool-${id}`).includes('aria-checked="true"'), `${id} defaults on`);
		}
	});

	it("an overridden SLOT shows its model in the trigger, tools carry the delta", () => {
		const html = renderToStaticMarkup(
			<AgentSection
				agent={{ tools: { demo: false } }}
				models={{ strong: { model: { provider: "zai", id: "glm-4.7-flash" } } }}
				onSectionChange={() => {}}
				onModelsChange={() => {}}
			/>,
		);
		// The trigger shows the stored id even with no catalog loaded (a
		// trigger reading "Default" over a live override would lie).
		assert.ok(html.includes("glm-4.7-flash"), "the override id is visible (prettyModel form, no auto-caps)");
		assert.ok(tagOf(html, "toggle-tool-demo").includes('aria-checked="false"'), "demo off");
		assert.ok(tagOf(html, "toggle-tool-visual").includes('aria-checked="true"'), "visual still on");
	});

	it("prompts show the loading state under SSR (effects never fire)", () => {
		const html = renderToStaticMarkup(<AgentSection agent={undefined} models={undefined} graph={undefined} onSectionChange={() => {}} onModelsChange={() => {}} />);
		assert.ok(html.includes("Loading prompt segments"));
	});
});

describe("GraphSection — master switch + chunk budget (wave 7 + 2026-10-02)", () => {
	// Wave 7 (owner ruling 2026-09-23): the section is the master switch —
	// the embedding/clustering/labeling rungs and the BYOK model picker are
	// gone (clustering is the free birth-session partition, labels ARE
	// session names). The chunk budget (2026-10-02) joined as the second and
	// only other control — it denominates the coverage ring and gates the
	// auto-extraction trigger, resolved through the same core resolver the
	// server uses (the 4096-fallback fix).
	it("renders the master-switch row — EXTRACTION since 2026-10-06 (the data channel, renamed when rendering split off)", () => {
		const html = renderToStaticMarkup(<GraphSection graph={undefined} onSectionChange={() => {}} />);
		assert.ok(html.includes('data-testid="graph-row-enabled"'));
		assert.ok(html.includes(">Extraction<"), "the row names the DATA channel, not 'Graph'");
		assert.ok(!html.includes("graph-row-embedding"), "the dead rungs render nothing");
		assert.ok(!html.includes("Embedding model"), "the picker is gone");
		assert.ok(!html.includes("graph-row-clustering"));
		assert.ok(!html.includes("graph-row-labeling"));
		assert.ok(tagOf(html, "toggle-extraction-enabled").includes('aria-checked="true"'), "absent record = factory ON");
	});

	it("a stored off record shows the extraction switch off", () => {
		const html = renderToStaticMarkup(<GraphSection graph={{ enabled: false }} onSectionChange={() => {}} />);
		assert.ok(tagOf(html, "toggle-extraction-enabled").includes('aria-checked="false"'));
	});

	it("the GRAPH RENDERING row (2026-10-06): display-only — absent record = factory ON, stored off shows off", () => {
		const html = renderToStaticMarkup(<GraphSection graph={undefined} onSectionChange={() => {}} />);
		assert.ok(html.includes('data-testid="graph-row-rendering"'));
		assert.ok(html.includes(">Graph rendering<"));
		assert.ok(tagOf(html, "toggle-graph-rendering-enabled").includes('aria-checked="true"'), "the home defaults to the canvas");
		const off = renderToStaticMarkup(<GraphSection graph={{ rendering: false }} onSectionChange={() => {}} />);
		assert.ok(tagOf(html, "toggle-extraction-enabled").includes('aria-checked="true"'), "rendering off does NOT touch extraction");
		assert.ok(tagOf(off, "toggle-graph-rendering-enabled").includes('aria-checked="false"'));
	});

	it("the chunk-budget row: unset shows EMPTY with the factory placeholder + hint — one truth with the trigger", () => {
		const html = renderToStaticMarkup(<GraphSection graph={undefined} onSectionChange={() => {}} />);
		const input = tagOf(html, "input-chunk-tokens");
		assert.ok(input.includes('placeholder="4096"'), "the placeholder IS the resolved factory default");
		assert.ok(!/value="\d/.test(input), "unset renders EMPTY, not a materialized 4096");
		assert.ok(html.includes(">4096 tok</"), "the hint reports the resolved truth");
	});

	it("a stored budget shows its value and denominates the hint", () => {
		const html = renderToStaticMarkup(
			<GraphSection graph={{ enabled: true, extractionChunkTokens: 6000 }} onSectionChange={() => {}} />,
		);
		assert.ok(tagOf(html, "input-chunk-tokens").includes('value="6000"'));
		assert.ok(html.includes(">6000 tok</"));
	});

	it("the digest budget row: unset shows the factory 8000, a stored value shows itself", () => {
		const unset = renderToStaticMarkup(<GraphSection graph={undefined} onSectionChange={() => {}} />);
		assert.ok(tagOf(unset, "input-digest-tokens").includes('placeholder="8000"'));
		assert.ok(unset.includes(">8000 tok</"));
		const stored = renderToStaticMarkup(<GraphSection graph={{ extractionDigestTokens: 7000 }} onSectionChange={() => {}} />);
		assert.ok(tagOf(stored, "input-digest-tokens").includes('value="7000"'));
		assert.ok(stored.includes(">7000 tok</"));
	});
});

describe("KeysSection (thin SSR)", () => {
	it("SSR = the loading state (effects never fire)", () => {
		const html = renderToStaticMarkup(<KeysSection />);
		assert.ok(html.includes("Loading keys…"));
	});
});

describe("AppearanceSection (thin SSR)", () => {
	it("the theme cards replace the disabled mode row: Default, Ivory, Follow system", () => {
		const html = renderToStaticMarkup(<AppearanceSection appearance={undefined} onSectionChange={() => {}} />);
		assert.ok(!html.includes('data-testid="select-mode"'), "the dark-only mode control is gone");
		for (const choice of ["default", "ivory", "system"]) assert.ok(html.includes(`data-testid="theme-card-${choice}"`), choice);
		assert.ok(tagOf(html, "theme-card-default").includes('aria-pressed="true"'), "no record = Default");
	});

	it("hex inputs carry the theme's placeholders; prose size resolves against the factory", () => {
		const html = renderToStaticMarkup(<AppearanceSection appearance={undefined} onSectionChange={() => {}} />);
		assert.ok(html.includes(`placeholder="#141414"`), "the background row, Default's background");
		// The reading font is the searchable dropdown (font-menu wave): its
		// trigger shows the factory family. The emphasis inks' empty state is
		// the theme's own colour (Default: the text colour).
		assert.ok(html.includes('data-testid="font-trigger"'));
		assert.equal((html.match(/Empty = #e6e6e6/g) ?? []).length, 3, "text, bold and italic: Default's text colour");
		assert.ok(html.includes("16px"));
	});

	it("the grid shows the on-screen theme's own overrides, never the other theme's", () => {
		const html = renderToStaticMarkup(
			<AppearanceSection appearance={{ colors: { default: { background: "#1a1a2e" }, ivory: { accent: "#aa3300" } } }} onSectionChange={() => {}} />,
		);
		assert.ok(html.includes(`value="#1a1a2e"`), "Default (on screen outside a provider) shows its background");
		assert.ok(!html.includes(`value="#aa3300"`), "Ivory's accent is not Default's");
		assert.match(html, /Default&#x27;s own overrides|Default's own overrides/);
	});
});

describe("KeyboardSection (thin SSR)", () => {
	it("renders every registry action in its scope group", () => {
		const html = renderToStaticMarkup(<KeyboardSection />);
		for (const def of KEYBOARD_ACTIONS) {
			assert.ok(html.includes(`data-testid="kbd-row-${def.id}"`), def.id);
		}
		assert.ok(html.includes("kbd-scope-global"));
		assert.ok(html.includes("kbd-scope-chat"));
	});

	it("open-settings is in the registry with the settings chord", () => {
		const def = KEYBOARD_ACTIONS.find((a) => a.id === "open-settings");
		assert.ok(def, "the action exists");
		assert.equal(def?.scope, "global");
		assert.equal(def?.binding, "mod+,");
	});

	it("displayOnly actions list but never offer Rebind", () => {
		const html = renderToStaticMarkup(<KeyboardSection />);
		assert.ok(html.includes("Fixed — part of this screen"));
		assert.ok(!html.includes(`data-testid="kbd-rebind-question-next-row"`), "surface keys stay put");
		// The model-menu entries are GONE entirely (owner, 2026-10-10):
		// obvious in-field navigation, not settings material.
		assert.ok(!html.includes("Model menu"), "model-menu rows removed");
		assert.ok(!KEYBOARD_ACTIONS.some((a) => a.id as string === "model-menu-walk"));
		assert.ok(!KEYBOARD_ACTIONS.some((a) => a.id as string === "model-menu-pick"));
	});
});
describe("the slot pickers", () => {
	const entry = (provider: string, id: string, input: Array<"text" | "image"> = ["text", "image"]) => ({ provider, id, input }) as never;
	const catalog = [entry("openrouter", "z-ai/glm-5.3-flash"), entry("openai", "gpt-4", ["text"])];

	it("vision offers image-capable models; the others keep the full catalog; no catalog yet is undefined", () => {
		assert.equal(slotCatalogFor("strong", catalog)?.length, 2);
		assert.equal(slotCatalogFor("vision", catalog)?.length, 1);
		assert.equal(slotCatalogFor("strong", null), undefined);
	});
});

describe("PromptTextEditor: override text is admin-only to write", () => {
	const info = { path: "practice/10-doctrine.md", sourceText: "SOURCE", overrideText: "SAVED", enabled: true, shared: false };
	const render = (isAdmin: boolean, draft: string) =>
		renderToStaticMarkup(
			<PromptTextEditor info={info} draft={draft} isAdmin={isAdmin} status={null} onDraft={() => {}} onSave={() => {}} onDelete={() => {}} />,
		);

	it("a non-admin sees the text read-only: no edit, Save disabled, no Delete, a note", () => {
		const html = render(false, "SAVED");
		assert.ok(html.includes("SAVED"), "the override text is shown");
		assert.ok(html_has(html, "segment-readonly-note"));
		const overrideArea = html.match(/<textarea[^>]*aria-label="Your version of the instructions"[^>]*>/)?.[0] ?? "";
		assert.ok(/readonly/i.test(overrideArea), "the override textarea is read-only");
		assert.ok(/<button[^>]*disabled[^>]*>Save<\/button>/.test(render(false, "EDITED")), "Save disabled even with a changed draft");
		assert.ok(!html.includes(">Delete<"), "no Delete");
	});

	it("an admin edits as before: Save enabled when dirty, Delete when an override exists", () => {
		const dirty = render(true, "EDITED");
		assert.ok(!html_has(dirty, "segment-readonly-note"));
		assert.ok(!/readonly/i.test(dirty.match(/<textarea[^>]*aria-label="Your version of the instructions"[^>]*>/)?.[0] ?? ""));
		assert.ok(!/<button[^>]*disabled[^>]*>Save<\/button>/.test(dirty), "Save enabled when dirty");
		assert.ok(dirty.includes(">Delete<"));
		assert.ok(/<button[^>]*disabled[^>]*>Save<\/button>/.test(render(true, "SAVED")), "Save inert when unchanged");
	});
});

function html_has(html: string, testid: string): boolean {
	return html.includes(`data-testid="${testid}"`);
}
