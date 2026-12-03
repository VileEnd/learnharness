/**
 * The rig's snapshot: copies the tenant's graph, settings and the case
 * documents (text and meta only) from the app container into the cache. Reads
 * only; nothing on the server changes. Run: npm run rig -- pull
 */
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { SNAPSHOT, loadCases, loadRigEnv } from "./config.ts";

const PLAIN_PATH = /^[\w/.-]+$/;

export async function pull(): Promise<void> {
	const env = loadRigEnv();
	const cases = loadCases();
	if (!PLAIN_PATH.test(env.dataDir)) throw new Error(`rig: RIG_DATA_DIR "${env.dataDir}" is not a plain path`);
	const ssh = (...remote: string[]) => ["-o", "BatchMode=yes", env.ssh, "docker", "exec", ...remote];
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
	await new Promise<void>((resolve, reject) => {
		// The pattern is quoted for the server's shell, which ssh hands the command to.
		const remote = spawn("ssh", ssh(env.container, "tar", "-C", tenantDir, "-cf", "-", "'--exclude=graph/positions.json.*'", ...wanted), {
			stdio: ["ignore", "pipe", "inherit"],
		});
		const local = spawn("tar", ["-xf", "-", "-C", tmp], { stdio: ["pipe", "inherit", "inherit"] });
		remote.stdout.pipe(local.stdin);
		let failed = false;
		const fail = (what: string) => {
			if (!failed) reject(new Error(`rig: ${what}`));
			failed = true;
		};
		remote.on("close", (code) => code !== 0 && fail(`remote tar exited ${code}`));
		local.on("close", (code) => (code === 0 ? !failed && resolve() : fail(`local tar exited ${code}`)));
	});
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
