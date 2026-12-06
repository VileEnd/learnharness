/**
 * The rig's snapshot: copies the tenant's graph, settings and the case
 * documents (text and meta only) from the app container into the cache. Reads
 * only; nothing on the server changes. Run: npm run rig -- pull
 */
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { SNAPSHOT, SSH_OPTIONS, loadCases, loadRigEnv } from "./config.ts";

const PLAIN_PATH = /^[\w/.-]+$/;

/** producer | consumer. Settles only once BOTH have exited, and fails unless
 *  both exited 0: the consumer can finish first, on a producer that has closed
 *  its output but not yet reported its failure (tar's "file changed as we
 *  read it" during a running extraction), and that snapshot is torn. */
export function pipe(producer: [string, string[], string?], consumer: [string, string[], string?]): Promise<void> {
	const from = spawn(producer[0], producer[1], { stdio: ["ignore", "pipe", "inherit"] });
	const to = spawn(consumer[0], consumer[1], { stdio: ["pipe", "inherit", "inherit"] });
	from.stdout.pipe(to.stdin);
	to.stdin.on("error", () => {}); // EPIPE when the consumer stops early: its exit code says why
	const exit = (p: typeof from | typeof to) =>
		new Promise<number | null>((resolve) => {
			p.on("error", () => resolve(null));
			p.on("close", (code) => resolve(code));
		});
	return Promise.all([exit(from), exit(to)]).then(([a, b]) => {
		for (const [code, [cmd, , label]] of [
			[a, producer],
			[b, consumer],
		] as const) {
			if (code !== 0) throw new Error(`rig: ${label ?? cmd} ${code === null ? "did not run to the end" : `exited ${code}`}`);
		}
	});
}

export async function pull(): Promise<void> {
	const env = loadRigEnv();
	const cases = loadCases();
	if (!PLAIN_PATH.test(env.dataDir)) throw new Error(`rig: RIG_DATA_DIR "${env.dataDir}" is not a plain path`);
	const ssh = (...remote: string[]) => [...SSH_OPTIONS, env.ssh, "docker", "exec", ...remote];
	const tenants = execFileSync("ssh", ssh(env.container, "ls", `${env.dataDir}/users`), { encoding: "utf8" })
		.split("\n")
		.filter((t) => t.trim() !== "");
	if (tenants.length !== 1 || !/^[\w-]+$/.test(tenants[0]!)) throw new Error(`rig: expected one tenant, found ${tenants.length}`);
	const tenantDir = `${env.dataDir}/users/${tenants[0]}`;
	const docs = [...new Set(cases.map((c) => c.doc))];
	const wanted = ["graph", "settings.json", ...docs.flatMap((d) => [`documents/${d}/document.md`, `documents/${d}/meta.json`])];

	const tmp = `${SNAPSHOT}.tmp`;
	fs.rmSync(tmp, { recursive: true, force: true });
	fs.mkdirSync(tmp, { recursive: true });
	// The pattern is quoted for the server's shell, which ssh hands the command to.
	await pipe(
		["ssh", ssh(env.container, "tar", "-C", tenantDir, "-cf", "-", "'--exclude=graph/positions.json.*'", ...wanted), "the remote tar"],
		["tar", ["-xf", "-", "-C", tmp], "the local tar"],
	);
	for (const d of docs) {
		if (!fs.existsSync(path.join(tmp, "documents", d, "meta.json"))) throw new Error(`rig: document ${d} is not in the library`);
	}
	fs.writeFileSync(path.join(tmp, "pulled-at"), new Date().toISOString());
	fs.rmSync(SNAPSHOT, { recursive: true, force: true });
	fs.renameSync(tmp, SNAPSHOT);
	console.log(`rig: snapshot of ${docs.length} documents and the graph in ${SNAPSHOT}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	pull().catch((err: unknown) => {
		console.error((err as Error).message);
		process.exit(1);
	});
}
