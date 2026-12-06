/**
 * A case's text as the pipeline gets it: the whole stored document exactly as
 * the document service hands it over (front matter stripped, section offsets
 * shifted), or only the case's picked sections, joined in document order. Plus the
 * anchors, resolved by exact name.
 */
import type { DocumentSection } from "../../src/core/contracts/documents.ts";
import { parseFrontMatter } from "../../src/core/documents.ts";
import type { RigNode } from "./metrics.ts";

export function buildStretch(
	markdown: string,
	meta: { sections: DocumentSection[] },
	c?: { name: string; sections?: string[] },
): { text: string; sections: DocumentSection[] } {
	const pick = c?.sections;
	if (!c || !pick) {
		// Same as extract() in src/server/documents.ts: the sections index the
		// full stored markdown, the extractor reads the body.
		const body = parseFrontMatter(markdown).body;
		const shift = markdown.length - body.length;
		return { text: body, sections: meta.sections.map((s) => ({ ...s, start: s.start - shift, end: s.end - shift })) };
	}
	const byId = new Map(meta.sections.map((s) => [s.id, s]));
	for (const id of pick) if (!byId.has(id)) throw new Error(`case "${c.name}": unknown section ${id}`);
	const picked = meta.sections.filter((s) => pick.includes(s.id));
	let text = "";
	const sections: DocumentSection[] = [];
	for (const s of picked) {
		if (text !== "") text += "\n\n";
		const piece = markdown.slice(s.start, s.end);
		sections.push({ ...s, start: text.length, end: text.length + piece.length });
		text += piece;
	}
	return { text, sections };
}

/** Each anchor name -> every node with exactly that name. A graph can hold
 *  the same concept twice; a link to either one is the link the case wants. */
export function resolveAnchors(nodes: RigNode[], names: string[]): Record<string, string[]> {
	const out: Record<string, string[]> = {};
	for (const name of names) {
		const ids = nodes.filter((n) => n.name === name).map((n) => n.id);
		if (ids.length === 0) throw new Error(`anchor "${name}": no concept has this name once the case's own document is removed`);
		out[name] = ids;
	}
	return out;
}
