import { rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { get, timing } from "../../recall/client.ts";
import { FakePika } from "../support/pika-server.ts";
import { recallSuite, setCredentials, waitFor, withEnv } from "./support/runtime.ts";

const env = recallSuite();
const ALL_TOOLS = [["recall_search", { query: "x" }], ["recall_read", { sessionId: "s-1" }], ["recall_herder", {}]] as const;
const NO_CREDS = "recall needs the pika extension logged in to a pika server, and it is not. Ask the user to run /pika login.";

it("without credentials, both tools fail and ask for /pika login", async () => {
	setCredentials(undefined);
	for (const [name, args] of ALL_TOOLS) expect(await env.call(name, args)).toMatchObject({ isError: true, text: NO_CREDS });
	expect(env.pika.requests).toEqual([]);
});

it("refuses recall tools when cwd matches pika's exclude list with zero HTTP requests, and allows non-matching excludes", async () => {
	const message = `pika's exclude list covers this session's working directory (${env.workspace.cwd}), so recall is off in this session.`;
	const calls = [...ALL_TOOLS, ["recall_search", { query: "x", scope: "project" }], ["recall_read", { sessionId: "s-1", seq: 1 }], ["recall_herder", { scope: "project" }], ["recall_herder", { runId: "r-1" }]] as const;
	for (const exclude of [[env.workspace.cwd], [`${env.workspace.root}/my-*`]]) {
		let resolved = 0;
		setCredentials(env.pika.url, { exclude, repository: async () => { resolved++; return { project: "p" }; } });
		for (const [name, args] of calls) expect(await env.call(name, args)).toMatchObject({ isError: true, text: message });
		expect(env.pika.requests).toEqual([]);
		expect(resolved).toBe(0);
	}
	setCredentials(env.pika.url, { exclude: [`${env.workspace.root}/other`] });
	for (const [route, body] of [
		["search", { items: [], nextCursor: null }], ["sessions/s-1", { id: "s-1", children: [] }],
		["sessions/s-1/trace", { turns: [], records: [], children: [] }], ["sessions/s-1/turns", { items: [], nextCursor: null }],
		["herder/runs", { items: [], nextCursor: null }],
	] as const) env.pika.routes.set(route, { body });
	for (const [name, args] of ALL_TOOLS) expect((await env.call(name, args)).isError).toBe(false);
});

it.each([
	["a rejected token to /pika login", () => setCredentials(env.pika.url, { token: "revoked" }), "recall_search", { query: "x" },
		() => `the pika server at ${env.pika.url} rejected this device's token (HTTP 401). Ask the user to run /pika login to pair this device again.`,
		() => expect(env.pika.requests[0]!.authorization).toBe("Bearer revoked")],
	["a device without read access to how to grant it", () => { env.pika.readAccess = false; }, "recall_read", { sessionId: "s-1" },
		() => `this device may not read trajectories from the pika server (HTTP 403 read_access_denied). Ask the user to grant it read access: turn on "Agents can read" for this device on ${env.pika.url}/devices, or run \`pika token read-access <device> on\` on the server.`,
		undefined],
	["other HTTP failures with their status and code", () => env.pika.routes.set("search", { status: 400, body: { error: "bad_request" } }), "recall_search", { query: "x" },
		() => `unexpected HTTP 400 (bad_request) from the pika server at ${env.pika.url}.`, undefined],
] as const)("maps %s", async (_label, setup, tool, args, expected, extra) => {
	setup();
	expect(await env.call(tool, args)).toMatchObject({ isError: true, text: expected() });
	extra?.();
});

it("tells a server without the agent API from an unknown session", async () => {
	env.pika.features = ["relay"];
	const old = `the pika server at ${env.pika.url} has no agent read API (HTTP 404): it needs a newer pika. Ask the user to upgrade the server.`;
	expect(await env.call("recall_search", { query: "x" })).toMatchObject({ isError: true, text: old });
	expect(await env.call("recall_read", { sessionId: "s-1", seq: 3 })).toMatchObject({ isError: true, text: old });
	env.pika.features = ["relay", "agent"];
	expect(await env.call("recall_read", { sessionId: "nope" })).toMatchObject({ isError: true, text: "no recorded session has id nope; use the full sessionId or find it with recall_search." });
});

it("reports unreachable, timed-out, and aborted requests", async () => {
	const url = env.pika.url;
	await env.pika.stop();
	const down = await env.call("recall_search", { query: "x" });
	expect(down.isError).toBe(true);
	expect(down.text).toMatch(new RegExp(`^could not reach the pika server at ${url.replace(/\./g, "\\.")}: .+\\.$`));

	env.pika = await new FakePika().start();
	setCredentials(env.pika.url);
	timing.httpTimeoutMs = 200;
	env.pika.routes.set("search", { delayMs: 2_000, body: { items: [] } });
	const t0 = Date.now();
	expect(await env.call("recall_search", { query: "x" })).toMatchObject({ isError: true, text: `could not reach the pika server at ${env.pika.url}: no answer within 0.2 s.` });
	expect(Date.now() - t0).toBeLessThan(1_500);

	timing.httpTimeoutMs = 15_000;
	env.pika.routes.set("search", { delayMs: 5_000, body: { items: [] } });
	env.h.faux.appendResponses([fauxAssistantMessage([fauxToolCall("recall_search", { query: "x" })], { stopReason: "toolUse" })]);
	const t1 = Date.now();
	const run = env.h.session.prompt("search");
	await waitFor(() => env.pika.requestsTo("search").length >= 2);
	await env.h.session.abort();
	await run;
	expect(Date.now() - t1).toBeLessThan(3_000);
	expect(env.h.session.messages.find((m) => m.role === "toolResult" && m.toolName === "recall_search" && m.isError && JSON.stringify(m.content).includes("recall was cancelled."))).toBeDefined();
});

it("refuses credentialed URLs, scrubs transport errors, and names why pika is disabled", async () => {
	setCredentials(env.pika.url.replace("http://", "http://alice:secret@"));
	const urlCreds = "pika's server URL contains a user name or password, which pika never sends, so recall is off. Ask the user to remove them from PIKA_URL or the url in pika.json.";
	for (const [name, args] of ALL_TOOLS) {
		const res = await env.call(name, args);
		expect(res).toMatchObject({ isError: true, text: urlCreds });
		expect(res.text).not.toMatch(/alice|secret/);
	}
	expect(env.pika.requests).toEqual([]);

	setCredentials(env.pika.url);
	const spy = vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new TypeError("failed to reach https://alice:topsecret@pika.example/api/agent/v1/search"));
	try {
		const res = await env.call("recall_search", { query: "x" });
		expect(res).toMatchObject({ isError: true, text: `could not reach the pika server at ${env.pika.url}: failed to reach https://pika.example/api/agent/v1/search.` });
		expect(res.text).not.toMatch(/alice|topsecret/);
	} finally { spy.mockRestore(); }

	setCredentials(undefined);
	await withEnv({ PIKA_DISABLED: "1" }, async () => {
		expect(await env.call("recall_search", { query: "x" })).toMatchObject({ isError: true, text: "recall is off because pika is disabled: PIKA_DISABLED=1 is set. Tell the user; /pika shows why." });
	});
	const file = join(env.workspace.agentDir, "pika.json");
	await writeFile(file, JSON.stringify({ url: "https://alice:secret@pika.example", token: "pika_secret_token" }));
	const creds = await env.call("recall_search", { query: "x" });
	expect(creds).toMatchObject({ isError: true, text: `recall is off because pika is disabled: invalid server url in ${file}: the server URL must not contain credentials. Tell the user; /pika shows why.` });
	expect(creds.text).not.toMatch(/alice|secret/);
	await rm(file);
	expect(await env.call("recall_search", { query: "x" })).toMatchObject({ isError: true, text: NO_CREDS });
	expect(env.pika.requests).toEqual([]);
});

it("reports a timeout or an abort while the answer arrives as such, not as an unreadable answer", async () => {
	const stalling = createServer((_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.write('{"items":['); });
	await new Promise<void>((resolve) => stalling.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${(stalling.address() as AddressInfo).port}`;
	try {
		setCredentials(url);
		timing.httpTimeoutMs = 300;
		expect(await env.call("recall_search", { query: "x" })).toMatchObject({ isError: true, text: `the pika server at ${url} did not finish its answer within 0.3 s.` });
		timing.httpTimeoutMs = 15_000;
		const controller = new AbortController();
		const reading = get(env.workspace.cwd, "search?q=x", { signal: controller.signal, missing: "missing" });
		setTimeout(() => controller.abort(), 200);
		await expect(reading).rejects.toThrow(/^recall was cancelled\.$/);
	} finally { stalling.closeAllConnections(); await new Promise((resolve) => stalling.close(resolve)); }
});
