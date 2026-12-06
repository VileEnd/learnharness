/**
 * The rig's fetch: every Anthropic Messages request goes to the key relay in
 * the app container (relay.cjs), so the key never leaves the server. Anything
 * else is refused: the document path makes no other paid call.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { SSH_OPTIONS } from "./config.ts";

const RELAY_PATH = fileURLToPath(new URL("./relay.cjs", import.meta.url));
const { checkRelayRequest } = createRequire(import.meta.url)(RELAY_PATH) as {
	checkRelayRequest: (req: { method: string; url: string }) => string | null;
};

/** Sends one request envelope (JSON) to the relay and resolves its answer
 *  (JSON); an aborted signal stops it and rejects. */
export type RelayTransport = (envelope: string, signal?: AbortSignal) => Promise<string>;

interface RelayAnswer {
	status: number;
	headers: Record<string, string>;
	body: string;
}

export function relayFetch(transport: RelayTransport): typeof fetch {
	const viaRelay = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const req = new Request(input, init);
		if (checkRelayRequest({ method: req.method, url: req.url }) !== null) throw new Error(`rig: refused ${req.url}`);
		const headers: Record<string, string> = {};
		req.headers.forEach((value, name) => {
			if (name !== "x-api-key" && name !== "authorization") headers[name] = value;
		});
		const envelope = JSON.stringify({ method: req.method, url: req.url, headers, body: await req.text() });
		// The pipeline's timeouts abort the request: that has to reach the transport.
		const answer = JSON.parse(await transport(envelope, req.signal)) as RelayAnswer;
		return new Response(answer.body, { status: answer.status, headers: answer.headers });
	};
	return viaRelay as typeof fetch;
}

/** The relay over ssh: `ssh <host> docker exec -i <container> node -`, with
 *  the relay's source and the call on stdin. Nothing travels as a remote
 *  argument except the fixed command and the container name, because ssh
 *  hands remote arguments to the server's shell as one line. */
export function sshTransport(cfg: { ssh: string; container: string }): RelayTransport {
	if (!/^[\w.-]+$/.test(cfg.container)) throw new Error(`rig: container name "${cfg.container}" is not plain`);
	const source = fs.readFileSync(RELAY_PATH, "utf8");
	return (envelope, signal) =>
		new Promise((resolve, reject) => {
			// With the signal, an abort kills ssh and rejects through "error".
			const child = spawn("ssh", [...SSH_OPTIONS, cfg.ssh, "docker", "exec", "-i", cfg.container, "node", "-"], {
				stdio: ["pipe", "pipe", "pipe"],
				...(signal ? { signal } : {}),
			});
			let out = "";
			let err = "";
			child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
			child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
			child.on("error", reject);
			child.stdin.on("error", () => {}); // EPIPE once ssh is gone: its exit says why
			child.on("close", (code) =>
				code === 0 && out !== "" ? resolve(out) : reject(new Error(`rig relay: ssh exited ${code}: ${err.trim().slice(0, 300)}`)),
			);
			child.stdin.end(`${source}\nrelay(${envelope});\n`);
		});
}
