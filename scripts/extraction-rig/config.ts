/**
 * Where the rig keeps what must stay out of the public repo: the ssh target
 * and container (rig.env), the owner's cases (cases.json), and the cache with
 * the graph snapshot, worktrees and reports.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const CONFIG_DIR = path.join(os.homedir(), ".config", "learnharness");
export const ENV_FILE = path.join(CONFIG_DIR, "rig.env");
export const CASES_FILE = path.join(CONFIG_DIR, "rig", "cases.json");
export const CACHE = path.join(os.homedir(), ".cache", "learnharness-rig");
export const SNAPSHOT = path.join(CACHE, "snapshot");

/** Every ssh the rig runs: no prompts, and a dead connection fails within
 *  about a minute instead of hanging the comparison. A quiet one is fine: the
 *  keepalives are answered by the server's sshd, not the remote command. */
export const SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4"];

export interface RigEnv {
	ssh: string;
	container: string;
	dataDir: string;
	budgetUsd: number;
}

export function loadRigEnv(file: string = ENV_FILE): RigEnv {
	if (!fs.existsSync(file)) throw new Error(`rig: ${file} is missing (RIG_SSH=user@host, RIG_CONTAINER=name)`);
	const vars: Record<string, string> = {};
	for (const line of fs.readFileSync(file, "utf8").split("\n")) {
		const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
		if (m) vars[m[1]!] = m[2]!.replace(/^(["'])(.*)\1$/, "$2");
	}
	for (const key of ["RIG_SSH", "RIG_CONTAINER"]) if (!vars[key]) throw new Error(`rig: ${key} is not set in ${file}`);
	// The container name reaches the server's shell (ssh joins remote arguments into one line).
	if (!/^[\w.-]+$/.test(vars.RIG_CONTAINER!)) throw new Error(`rig: RIG_CONTAINER in ${file} is not a plain container name`);
	const budgetUsd = vars.RIG_BUDGET_USD === undefined ? 3 : Number(vars.RIG_BUDGET_USD);
	if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) throw new Error(`rig: RIG_BUDGET_USD in ${file} is not a positive number`);
	return { ssh: vars.RIG_SSH!, container: vars.RIG_CONTAINER!, dataDir: vars.RIG_DATA_DIR || "/data/data", budgetUsd };
}

export interface Case {
	name: string;
	doc: string;
	sections?: string[];
	anchors?: string[];
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && x !== "");

export function parseCases(json: string): Case[] {
	let raw: unknown;
	try {
		raw = JSON.parse(json);
	} catch (err) {
		throw new Error(`cases.json: not JSON (${(err as Error).message})`);
	}
	if (!Array.isArray(raw)) throw new Error("cases.json: expected a list of cases");
	const seen = new Set<string>();
	return raw.map((c: unknown, i) => {
		if (typeof c !== "object" || c === null) throw new Error(`cases.json: case ${i + 1} is not an object`);
		const { name, doc, sections, anchors } = c as Record<string, unknown>;
		if (typeof name !== "string" || name === "") throw new Error(`cases.json: case ${i + 1} has no name`);
		if (seen.has(name)) throw new Error(`cases.json: two cases are named "${name}"`);
		seen.add(name);
		if (typeof doc !== "string" || !/^doc_[0-9a-f]+$/.test(doc)) throw new Error(`cases.json: case "${name}" needs a doc id (doc_…)`);
		if (sections !== undefined && !isStrings(sections)) throw new Error(`cases.json: case "${name}": sections must be a list of section ids`);
		if (sections !== undefined && sections.length === 0) throw new Error(`cases.json: case "${name}": sections is empty; leave it out to take the whole document`);
		if (anchors !== undefined && !isStrings(anchors)) throw new Error(`cases.json: case "${name}": anchors must be a list of concept names`);
		return { name, doc, ...(sections ? { sections } : {}), ...(anchors ? { anchors } : {}) };
	});
}

export function loadCases(file: string = CASES_FILE): Case[] {
	if (!fs.existsSync(file)) throw new Error(`rig: ${file} is missing`);
	return parseCases(fs.readFileSync(file, "utf8"));
}
