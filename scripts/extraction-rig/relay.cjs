// The extraction rig's key relay. It runs INSIDE the app container, fed over
// ssh by relay-fetch.ts (sshTransport): that sends this file plus one call,
// relay(<request>), to `node -`. It adds the Anthropic key stored on the
// server to one Messages request, sends it, and writes the answer to stdout
// as JSON. It forwards nothing else and never prints the key.
"use strict";

/** Null when the request may go through, else why not. */
function checkRelayRequest(req) {
	if (req.method !== "POST") return `refused: ${req.method} is not POST`;
	let url;
	try {
		url = new URL(req.url);
	} catch {
		return "refused: not a URL";
	}
	if (url.protocol !== "https:" || url.host !== "api.anthropic.com" || url.pathname !== "/v1/messages") {
		return `refused: ${url.origin}${url.pathname}`;
	}
	return null;
}

const DROP_OUT = /^(x-api-key|authorization|host|content-length)$/i;
const DROP_BACK = /^(content-encoding|content-length|transfer-encoding|connection)$/i;

async function relay(req) {
	const answer = (a) => process.stdout.write(JSON.stringify(a));
	try {
		const refusal = checkRelayRequest(req);
		if (refusal) return answer({ status: 599, headers: {}, body: refusal });
		const file = process.env.LH_AUTH_FILE || "/data/auth.json";
		const key = JSON.parse(require("fs").readFileSync(file, "utf8")).ANTHROPIC_API_KEY;
		if (!key) return answer({ status: 599, headers: {}, body: "relay: no Anthropic key in the auth file" });
		const headers = {};
		for (const [name, value] of Object.entries(req.headers || {})) if (!DROP_OUT.test(name)) headers[name] = value;
		headers["x-api-key"] = key;
		const res = await fetch(req.url, { method: "POST", headers, body: req.body });
		const body = await res.text();
		const back = {};
		res.headers.forEach((value, name) => {
			if (!DROP_BACK.test(name)) back[name] = value;
		});
		answer({ status: res.status, headers: back, body });
	} catch (err) {
		answer({ status: 599, headers: {}, body: `relay: ${err && err.message ? err.message : String(err)}` });
	}
}

module.exports = { checkRelayRequest, relay };
