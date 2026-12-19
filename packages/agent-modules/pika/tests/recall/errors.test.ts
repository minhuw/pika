import { expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { get, timing } from "../../recall/client.ts";
import { FakePika } from "../support/pika-server.ts";
import { recallSuite, waitFor, withEnv } from "./support/runtime.ts";

const env = recallSuite();
const ALL_TOOLS = [["recall_search", { query: "x" }], ["recall_read", { sessionId: "s-1" }], ["recall_herder", {}]] as const;
const NO_CREDS = "recall needs pika-node connected to a pika server, and it is not configured.";

it("without daemon IPC bridge, tools fail clearly without sending requests", async () => {
	env.workspace.disableDaemon();
	for (const [name, args] of ALL_TOOLS) expect(await env.call(name, args)).toMatchObject({ isError: true, text: NO_CREDS });
	expect(env.pika.requests).toEqual([]);
});

it("refuses recall tools when cwd matches pika's exclude list with zero requests, and allows non-matching excludes", async () => {
	const message = `pika's exclude list covers this session's working directory (${env.workspace.cwd}), so recall is off in this session.`;
	const calls = [...ALL_TOOLS, ["recall_search", { query: "x", scope: "project" }], ["recall_read", { sessionId: "s-1", seq: 1 }], ["recall_herder", { scope: "project" }], ["recall_herder", { runId: "r-1" }]] as const;
	for (const exclude of [[env.workspace.cwd], [`${env.workspace.root}/my-*`]]) {
		env.workspace.enable({ pika: env.pika, config: { exclude } });
		for (const [name, args] of calls) expect(await env.call(name, args)).toMatchObject({ isError: true, text: message });
		expect(env.pika.requests).toEqual([]);
	}
	env.workspace.enable({ pika: env.pika, config: { exclude: [`${env.workspace.root}/other`] } });
	for (const [route, body] of [
		["search", { items: [], nextCursor: null }], ["sessions/s-1", { id: "s-1", children: [] }],
		["sessions/s-1/trace", { turns: [], records: [], children: [] }], ["sessions/s-1/turns", { items: [], nextCursor: null }],
		["herder/runs", { items: [], nextCursor: null }],
	] as const) env.pika.routes.set(route, { body });
	for (const [name, args] of ALL_TOOLS) expect((await env.call(name, args)).isError).toBe(false);
});

it.each([
	["a rejected token", () => { env.pika.authorized = false; }, "recall_search", { query: "x" },
		() => `the pika server at ${env.pika.url} rejected this device's token (HTTP 401). Ask the user to reconnect this node to the pika server.`],
	["a device without read access to how to grant it", () => { env.pika.readAccess = false; }, "recall_read", { sessionId: "s-1" },
		() => `this device may not read trajectories from the pika server (HTTP 403 read_access_denied). Ask the user to grant it read access: turn on "Agents can read" for this node on ${env.pika.url}/settings/nodes, or run \`pika node read-access <node> on\` on the server.`],
	["other HTTP failures with their status and code", () => env.pika.routes.set("search", { status: 400, body: { error: "bad_request" } }), "recall_search", { query: "x" },
		() => `unexpected HTTP 400 (bad_request) from the pika server at ${env.pika.url}.`],
] as const)("maps %s", async (_label, setup, tool, args, expected) => {
	setup();
	expect(await env.call(tool, args)).toMatchObject({ isError: true, text: expected() });
});

it("maps 404 directly to the missing message", async () => {
	expect(await env.call("recall_search", { query: "x" })).toMatchObject({ isError: true, text: "the pika server has no search route (HTTP 404)." });
	expect(await env.call("recall_read", { sessionId: "nope" })).toMatchObject({ isError: true, text: "no recorded session has id nope; use the full sessionId or find it with recall_search." });
});

it("reports unreachable, timed-out, and aborted requests", async () => {
	const url = env.pika.url;
	await env.pika.stop();
	const down = await env.call("recall_search", { query: "x" });
	expect(down.isError).toBe(true);
	expect(down.text).toMatch(new RegExp(`^could not reach the pika server at ${url.replace(/\./g, "\\.")}: .+\\.$`));

	env.pika = await new FakePika().start();
	env.workspace.enable({ pika: env.pika });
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
	env.workspace.enable({ pika: env.pika, serverUrl: env.pika.url.replace("http://", "http://alice:secret@") });
	for (const [name, args] of ALL_TOOLS) {
		const res = await env.call(name, args);
		expect(res).toMatchObject({
			isError: true,
			text: "recall is off because pika is disabled: invalid server url in host-config: the server URL must not contain credentials. Tell the user; /pika shows why.",
		});
		expect(res.text).not.toMatch(/alice|secret/);
	}
	expect(env.pika.requests).toEqual([]);

	env.workspace.enable({ pika: env.pika });
	env.pika.unreachable = "failed to reach https://alice:topsecret@pika.example/api/node/agent/search";
	const scrubbed = await env.call("recall_search", { query: "x" });
	expect(scrubbed).toMatchObject({ isError: true, text: `could not reach the pika server at ${env.pika.url}: failed to reach https://pika.example/api/node/agent/search.` });
	expect(scrubbed.text).not.toMatch(/alice|topsecret/);
	env.pika.unreachable = undefined;

	env.workspace.disableDaemon();
	await withEnv({ PIKA_DISABLED: "1" }, async () => {
		expect(await env.call("recall_search", { query: "x" })).toMatchObject({ isError: true, text: "recall is off because pika is disabled: PIKA_DISABLED=1 is set. Tell the user; /pika shows why." });
	});
	expect(await env.call("recall_search", { query: "x" })).toMatchObject({ isError: true, text: NO_CREDS });
	expect(env.pika.requests).toEqual([]);
});

it("reports abort directly via get()", async () => {
	env.pika.routes.set("search", { delayMs: 5_000, body: { items: [] } });
	const controller = new AbortController();
	const reading = get(env.workspace.host, env.workspace.cwd, "/search", { query: { q: "x" }, signal: controller.signal, missing: "missing" });
	setTimeout(() => controller.abort(), 50);
	await expect(reading).rejects.toThrow(/^recall was cancelled\.$/);
});
