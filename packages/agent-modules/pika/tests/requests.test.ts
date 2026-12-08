import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { splitPayload } from "../blocks.ts";
import { SessionCapture } from "../capture.ts";
import pikaExtension, { CHILD_SESSION_HOOKS, type ChildSessionHook } from "../index.ts";
import { currentUploader, releaseUploader, Uploader } from "../uploader.ts";
import { MockIngest, TOKEN } from "./support/ingest-server.ts";
import { exitedPid, ingestSuite, jsonlEntries, sleep, spooledNames, waitFor } from "./support/runtime.ts";

const env = ingestSuite({ restoreMocks: true });
const assistants = async (file: string) => (await jsonlEntries(file)).filter((e) => e.type === "message" && e.message.role === "assistant").map((e) => e.message);
const spooled = (sub: "requests" | "blobs") => spooledNames(join(env.workspace.pikaDir, "spool", sub));
const spooledReqs = async () => (await spooled("requests")).filter((n) => n.endsWith(".json"));
const waitEmpty = (sub: "requests" | "blobs") => waitFor(async () => (await (sub === "requests" ? spooledReqs() : spooled("blobs"))).length === 0, 2_000, `empty ${sub}`);
const mkUploader = () => env.track(new Uploader({ url: env.ingest.url, token: TOKEN, dir: env.workspace.pikaDir }));
const reconstructs = (srv: MockIngest, id: string) => { try { srv.payload(id); return true; } catch { return false; } };
const uploaderBlobs = (u: Uploader) => (u as unknown as { blobs: Map<string, { size: number; refs: number; text?: string }> }).blobs;
const msg = (content: string, role = "user") => ({ role, content });
const hashOf = (m: object) => splitPayload({ model: "m", messages: [m] }).blocks[0]!;
const enq = (u: Uploader, sessionId: string, id: string, seq: number, messages: object[], awaiting = false) =>
	u.enqueueRequest({ id, sessionId, seq, at: new Date().toISOString(), fidelity: "payload" }, { value: { model: "m", messages } }, awaiting ? { awaiting: true } : undefined);
const waitReqs = async (id: string, n: number, srv = env.ingest) => { await waitFor(() => srv.sessionRequests(id).length === n, 5_000, `${n} requests`); return srv.sessionRequests(id); };
const noop = (pi: ExtensionAPI) => {
	pi.registerTool({ name: "noop", label: "noop", description: "Does nothing", parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }) });
};
const openPika = async (opts: Parameters<typeof env.open>[0] = {}) => { await env.workspace.enable(env.ingest.url); return env.open({ extensions: [pikaExtension], ...opts }); };
const openNoop = (opts: Parameters<typeof env.open>[0] = {}) => openPika({ extensions: [noop, pikaExtension], tools: ["noop"], ...opts });

async function simulateCrash(): Promise<void> {
	const u = currentUploader(); if (u) await releaseUploader(u);
	const g = globalThis as Record<symbol, unknown>;
	delete g[Symbol.for("pi-extensions.pika")];
	for (const hook of (g[CHILD_SESSION_HOOKS] as Set<ChildSessionHook> | undefined) ?? []) if (hook.name === "pika") (g[CHILD_SESSION_HOOKS] as Set<ChildSessionHook>).delete(hook);
	const [dir, pid] = [join(env.workspace.pikaDir, "spool", "requests"), exitedPid()];
	for (const name of await spooledReqs()) {
		const rec = JSON.parse(await readFile(join(dir, name), "utf8")) as { awaiting?: object };
		if (rec.awaiting) await writeFile(join(dir, name), JSON.stringify({ ...rec, awaiting: { ...rec.awaiting, pid } }));
	}
}
async function assertCrashRecovery(id: string, faux?: NonNullable<Parameters<typeof env.open>[0]>["faux"]) {
	await waitFor(async () => (await spooledReqs()).length === 1, 2_000, "the spooled request");
	await sleep(500); expect(env.ingest.sessionRequests(id)).toEqual([]);
	await simulateCrash(); await env.open({ ...(faux ? { faux } : {}), extensions: [pikaExtension] });
	const [req] = await waitReqs(id, 1); expect(req!.assistant).toBeUndefined(); await waitEmpty("requests");
	return req!;
}
async function seedAcked(sid: string, messages: object[]) {
	const u = mkUploader(); await u.ready; await enq(u, sid, "req-1", 1, messages); await u.flush();
	expect([env.ingest.payload("req-1"), await spooled("blobs"), uploaderBlobs(u).size]).toEqual([{ model: "m", messages }, [], 0]);
	return u;
}

it("records the payload the provider received, after earlier extensions changed it, linked to its assistant message", async () => {
	const provider = await env.provider();
	const modify = (pi: ExtensionAPI) => { pi.on("before_provider_request", (e) => ({ ...(e.payload as object), metadata: { pika: "modified" }, pika_long: "y".repeat(3000) })); };
	const h = await openPika({ extensions: [modify, pikaExtension], openAiBaseUrl: provider.baseUrl });
	await h.session.prompt("first question"); await h.session.prompt("second question");
	expect(provider.bodies).toHaveLength(2);
	const [requests, messages] = [await waitReqs(h.session.sessionId, 2), await assistants(h.session.sessionFile!)];
	for (const [i, req] of requests.entries()) {
		const sent = JSON.parse(provider.bodies[i]!);
		expect([sent, env.ingest.payload(req.id)]).toEqual([expect.objectContaining({ metadata: { pika: "modified" } }), sent]);
		expect(req).toMatchObject({
			fidelity: "payload", seq: i + 1, provider: "pika-mock-openai", api: "openai-completions", model: "mock-model",
			assistant: { timestamp: messages[i].timestamp, responseId: `chatcmpl-${i + 1}` },
			skeleton: { pika_long: { $pika: expect.any(String), $type: "string" } },
		});
	}
	const sentBlobs = env.ingest.bodies.flatMap((b) => b.blobs ?? []).map((b) => b.hash);
	expect([new Set(sentBlobs).size, requests[0]!.blocks.some((hash) => requests[1]!.blocks.includes(hash)), h.errors]).toEqual([sentBlobs.length, true, []]);
});

it("records the pi context with fidelity context, including the system message, when no payload is exposed", async () => {
	const h = await openPika();
	h.faux.setResponses([fauxAssistantMessage("from faux")]);
	await h.session.prompt("what do you see?");
	const [req] = await waitReqs(h.session.sessionId, 1);
	const payload = env.ingest.payload(req!.id) as { messages: { role: string; content: unknown }[] };
	expect([payload.messages[0]!.role, JSON.stringify(payload.messages.find((m) => m.role === "user")), h.errors]).toEqual(["system", expect.stringContaining("what do you see?"), []]);
	expect(req).toMatchObject({ fidelity: "context", provider: "pika-test", model: "test", assistant: { timestamp: (await assistants(h.session.sessionFile!))[0].timestamp } });
});

it("records one request per model call, and a payload without an assistant message keeps no assistant field", async () => {
	const h = await openNoop();
	h.faux.setResponses([fauxAssistantMessage([fauxToolCall("noop", {})]), fauxAssistantMessage("done")]);
	await h.session.prompt("call a tool");
	expect((await waitReqs(h.session.sessionId, 2)).map((r) => r.assistant?.timestamp)).toEqual((await assistants(h.session.sessionFile!)).map((m) => m.timestamp));
	await h.session.extensionRunner.emitBeforeProviderRequest({ model: "side", messages: [msg("summarize")] });
	h.faux.appendResponses([fauxAssistantMessage("after")]); await h.session.prompt("after the side request");
	const requests = await waitReqs(h.session.sessionId, 4);
	const side = requests.find((r) => (env.ingest.payload(r.id) as { model?: string }).model === "side")!;
	expect([side, side.assistant, requests[3], h.errors]).toEqual([
		expect.objectContaining({ fidelity: "payload", seq: 3 }), undefined,
		expect.objectContaining({ fidelity: "context", seq: 4, assistant: { timestamp: (await assistants(h.session.sessionFile!)).at(-1).timestamp } }), [],
	]);
});

it("never blocks a turn when the server accepts connections but never answers", async () => {
	env.ingest.mode = "hang";
	const h = await openNoop();
	h.faux.setResponses([fauxAssistantMessage([fauxToolCall("noop", {})]), fauxAssistantMessage([fauxToolCall("noop", {})]), fauxAssistantMessage("done")]);
	await h.session.prompt("warm up");
	const started = Date.now();
	h.faux.appendResponses([fauxAssistantMessage([fauxToolCall("noop", {})]), fauxAssistantMessage("done again")]);
	await h.session.prompt("use the tool");
	const closing = Date.now(); await h.shutdown();
	expect([closing - started < 1_500, h.faux.state.callCount, env.ingest.responses, h.errors, Date.now() - closing < 3_000, (await spooledReqs()).length]).toEqual([true, 5, [], [], true, 5]);
});

it("does not fail a turn when pika's internals throw", async () => {
	for (const m of ["onContext", "onPayload", "onResponse", "onUpdate", "onAssistantStart", "onAssistant", "settle"] as const) {
		vi.spyOn(SessionCapture.prototype, m).mockImplementation(() => { throw new Error(`simulated ${m} failure`); });
	}
	vi.spyOn(Uploader.prototype, "poke").mockImplementation(() => { throw new Error("simulated poke failure"); });
	const h = await openNoop();
	h.faux.setResponses([fauxAssistantMessage([fauxToolCall("noop", {})]), fauxAssistantMessage("still fine")]);
	await h.session.prompt("hello");
	expect([h.session.messages.at(-1), h.errors, currentUploader()!.status().lastError])
		.toEqual([expect.objectContaining({ role: "assistant", stopReason: "stop" }), [], expect.stringMatching(/simulated/)]);
	await h.shutdown();
	expect(currentUploader()).toBeUndefined();
});

it("records when the payload was sent, the response came back, and the first token arrived", async () => {
	const h = await openPika({ openAiBaseUrl: (await env.provider()).baseUrl });
	const before = Date.now(); await h.session.prompt("question"); const after = Date.now();
	const t = (await waitReqs(h.session.sessionId, 1))[0]!.timing as { sentAt: number; responseAt: number; firstTokenAt: number; firstToken: string };
	expect(t).toEqual({ sentAt: expect.any(Number), responseAt: expect.any(Number), firstTokenAt: expect.any(Number), firstToken: "text" });
	for (const v of [t.sentAt, t.responseAt, t.firstTokenAt]) expect(Number.isInteger(v) && v >= before && v <= after).toBe(true);
	expect([t.sentAt <= t.responseAt && t.responseAt <= t.firstTokenAt, h.errors]).toEqual([true, []]);
});

it("names the first token's kind, and leaves out the send time of a call without a payload", async () => {
	const h = await openNoop();
	h.faux.setResponses([
		fauxAssistantMessage([fauxThinking("let me think"), fauxToolCall("noop", {})]),
		fauxAssistantMessage([fauxToolCall("noop", {})]),
		fauxAssistantMessage([fauxText("the answer"), fauxThinking("afterthought")]),
	]);
	await h.session.prompt("think, then call a tool");
	const requests = await waitReqs(h.session.sessionId, 3);
	expect(requests.map((r) => (r.timing as { firstToken?: string }).firstToken)).toEqual(["thinking", "toolCall", "text"]);
	for (const req of requests) {
		const t = req.timing as { responseAt: number; firstTokenAt: number };
		expect([req.fidelity, Object.keys(t).sort(), t.responseAt <= t.firstTokenAt]).toEqual(["context", ["firstToken", "firstTokenAt", "responseAt"], true]);
	}
	expect(h.errors).toEqual([]);
});

it("keeps only the first token and the first response, and adds no timing when no time is known", async () => {
	await env.workspace.enable(env.ingest.url);
	const [u, now] = [mkUploader(), vi.spyOn(Date, "now")];
	const s = new SessionCapture("s1", "session:s1", () => u, {});
	const a = { role: "assistant" as const, timestamp: 1 };
	s.onContext([msg("first")], { provider: "p", model: "m" }); s.onAssistant(a);
	s.onContext([msg("second")], { provider: "p", model: "m" });
	now.mockReturnValue(100); s.onResponse(); now.mockReturnValue(150); s.onResponse();
	s.onUpdate(a, "start"); s.onUpdate(a, "text_start"); s.onUpdate({ role: "user", timestamp: 1 }, "text_delta");
	now.mockReturnValue(200); s.onUpdate(a, "thinking_delta");
	now.mockReturnValue(300); s.onUpdate(a, "text_delta"); s.onUpdate(a, "toolcall_delta"); s.onAssistant({ ...a, timestamp: 2 });
	s.onContext([msg("third")], { provider: "p", model: "m" });
	now.mockReturnValue(400); s.onPayload({ model: "m", messages: [] }, { provider: "p", model: "m" }); s.onAssistant({ ...a, timestamp: 3 });
	now.mockRestore();
	const [first, second, third] = await waitReqs("s1", 3);
	expect([first, "timing" in first!, second, third]).toEqual([
		expect.objectContaining({ assistant: { timestamp: 1 } }), false,
		expect.objectContaining({ fidelity: "context", assistant: { timestamp: 2 }, timing: { responseAt: 100, firstTokenAt: 200, firstToken: "thinking" } }),
		expect.objectContaining({ fidelity: "payload", assistant: { timestamp: 3 }, timing: { sentAt: 400 } }),
	]);
});

it("splits payloads by the spec's block rules", () => {
	const payload = { model: "m", messages: [msg("a"), msg("a")], tools: [], instructions: "z".repeat(2049), short: "z".repeat(2048), n: 1 };
	const split = splitPayload(payload);
	const messages = (split.skeleton as { messages: { $pika: string }[] }).messages;
	expect([split.skeleton, messages[0]!.$pika, split.blocks.length, split.data.get(messages[0]!.$pika)])
		.toEqual([expect.objectContaining({ model: "m", short: payload.short, n: 1, tools: [], instructions: expect.objectContaining({ $type: "string" }) }), messages[1]!.$pika, 2, JSON.stringify(payload.messages[0])]);
});

it("spools a payload when the provider request starts, so a crash mid-stream still delivers it", async () => {
	const provider = await env.provider(); provider.hold = true;
	const first = await openPika({ openAiBaseUrl: provider.baseUrl });
	const prompt = first.session.prompt("a long answer").catch(() => undefined);
	try {
		await waitFor(() => provider.bodies.length === 1, 5_000, "the provider request");
		const req = await assertCrashRecovery(first.session.sessionId, first.faux);
		expect([req, env.ingest.payload(req.id)]).toEqual([expect.objectContaining({ fidelity: "payload", seq: 1, provider: "pika-mock-openai", model: "mock-model" }), JSON.parse(provider.bodies[0]!)]);
	} finally { await provider.stop(); await prompt; }
});

it("spools a context-fidelity call when its response starts, so a crash mid-stream still delivers it", async () => {
	const faux = fauxProvider({ api: "pika-slow-api", provider: "pika-slow", models: [{ id: "test" }], tokensPerSecond: 2 });
	faux.setResponses([fauxAssistantMessage("a slow answer ".repeat(50))]);
	const first = await openPika({ faux });
	const started = new Promise<void>((r) => first.session.subscribe((e) => { if (e.type === "message_start" && e.message.role === "assistant") r(); }));
	const prompt = first.session.prompt("a long answer").catch(() => undefined);
	try {
		await started;
		const req = await assertCrashRecovery(first.session.sessionId);
		const sent = env.ingest.payload(req.id) as { messages: { role: string }[] };
		expect([req, sent.messages[0]!.role, JSON.stringify(sent.messages)])
			.toEqual([expect.objectContaining({ fidelity: "context", seq: 1, provider: "pika-slow", model: "test" }), "system", expect.stringContaining("a long answer")]);
	} finally { first.session.abort(); await prompt; }
});

it("replaces a spooled context call with the payload that arrives after it, under the same id", async () => {
	await env.workspace.enable(env.ingest.url);
	const u = mkUploader();
	const s = new SessionCapture("s1", "session:s1", () => u, {});
	s.onContext([msg("hello")], { provider: "p", model: "m" }); s.onAssistantStart({ role: "assistant", timestamp: 1 });
	s.onPayload({ model: "m", messages: [msg("hello")] }, { provider: "p", model: "m" }); s.onAssistant({ role: "assistant", timestamp: 5, responseId: "r1" });
	const requests = await waitReqs("s1", 1); await u.flush();
	await waitEmpty("requests");
	expect([requests.length, requests[0], env.ingest.payload(requests[0]!.id), await spooled("blobs")])
		.toEqual([1, expect.objectContaining({ fidelity: "payload", seq: 1, assistant: { timestamp: 5, responseId: "r1" } }), { model: "m", messages: [msg("hello")] }, []]);
});

it("rewrites the spooled payload with its assistant message before uploading it", async () => {
	const provider = await env.provider(); provider.hold = true;
	const h = await openPika({ openAiBaseUrl: provider.baseUrl });
	const prompt = h.session.prompt("question");
	await waitFor(() => provider.bodies.length === 1, 5_000, "the provider request");
	await waitFor(async () => (await spooledReqs()).length === 1, 2_000, "the spooled request");
	const [name] = await spooledReqs(); await sleep(500);
	expect([name !== undefined, env.ingest.sessionRequests(h.session.sessionId)]).toEqual([true, []]);
	provider.hold = false; await provider.stop(); await prompt.catch(() => undefined);
	const [req] = await waitReqs(h.session.sessionId, 1);
	expect([req, h.errors]).toEqual([expect.objectContaining({ id: name!.replace(/\.json$/, ""), assistant: expect.objectContaining({ timestamp: (await assistants(h.session.sessionFile!))[0].timestamp }) }), []]);
});

it("resends previously acknowledged blocks when the client points at a fresh server", async () => {
	const provider = await env.provider();
	const first = await openNoop({ openAiBaseUrl: provider.baseUrl });
	await first.session.prompt("same question"); await waitReqs(first.session.sessionId, 1); await first.shutdown();
	const fresh = env.track(await new MockIngest().start()); await env.workspace.enable(fresh.url);
	const second = await env.open({ extensions: [noop, pikaExtension], tools: ["noop"], openAiBaseUrl: provider.baseUrl });
	await second.session.prompt("same question");
	const [req] = await waitReqs(second.session.sessionId, 1, fresh);
	await waitFor(() => reconstructs(fresh, req!.id), 5_000, "every block on the fresh server");
	expect([req!.blocks.filter((h) => env.ingest.blobs.has(h)).length > 0, fresh.payload(req!.id), fresh.requestReceipts.get(req!.id)]).toEqual([true, JSON.parse(provider.bodies[1]!), 1]);
});

it("answers missingBlobs when the server lost acknowledged blocks, and then deletes the spooled blocks", async () => {
	const h = await openPika();
	h.faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
	await h.session.prompt("first"); await waitReqs(h.session.sessionId, 1); await waitEmpty("blobs");
	env.ingest.blobs.clear();
	await h.session.prompt("second");
	const [, second] = await waitReqs(h.session.sessionId, 2);
	await waitFor(() => reconstructs(env.ingest, second!.id), 5_000, "the lost blocks resent");
	await waitEmpty("blobs");
	expect([env.ingest.requestReceipts.get(second!.id), h.errors]).toEqual([2, []]);
});

it("skips rewriting and deleting already-acknowledged blocks on disk while refcounting in-memory texts until completion", async () => {
	const [s1, s2, t2, t3] = [msg("shared-1"), msg("shared-2", "assistant"), msg("turn-2"), msg("turn-3")];
	const [h1, h2, hT2, hT3] = [s1, s2, t2, t3].map(hashOf) as [string, string, string, string];
	const u = await seedAcked("s-acked", [s1, s2]);
	const [saveBlob, deleteBlob] = [vi.spyOn(u.store, "saveBlob"), vi.spyOn(u.store, "deleteBlob")];
	await enq(u, "s-acked", "req-2", 2, [s1, s2, t2], true);
	expect([saveBlob.mock.calls.map(([h]) => h), await spooled("blobs"), uploaderBlobs(u).get(hT2), uploaderBlobs(u).get(h1), uploaderBlobs(u).get(h2)]).toEqual([
		[hT2], [hT2], { size: Buffer.byteLength(JSON.stringify(t2)), refs: 1 }, expect.objectContaining({ refs: 1, text: JSON.stringify(s1) }), expect.objectContaining({ refs: 1, text: JSON.stringify(s2) }),
	]);
	await enq(u, "s-acked", "req-3", 3, [s1, t3], true);
	expect([saveBlob.mock.calls.map(([h]) => h), (await spooled("blobs")).sort(), uploaderBlobs(u).get(h1)])
		.toEqual([[hT2, hT3], [hT2, hT3].sort(), expect.objectContaining({ refs: 2, text: JSON.stringify(s1) })]);
	await u.completeRequest("req-2"); await u.flush();
	expect([env.ingest.payload("req-2"), uploaderBlobs(u).get(h1), uploaderBlobs(u).has(h2), uploaderBlobs(u).has(hT2), deleteBlob.mock.calls.map(([h]) => h)])
		.toEqual([{ model: "m", messages: [s1, s2, t2] }, expect.objectContaining({ refs: 1, text: JSON.stringify(s1) }), false, false, [hT2]]);
	await u.completeRequest("req-3"); await u.flush();
	expect([env.ingest.payload("req-3"), deleteBlob.mock.calls.map(([h]) => h), uploaderBlobs(u).size, await spooled("blobs")])
		.toEqual([{ model: "m", messages: [s1, t3] }, [hT2, hT3], 0, []]);
});

it("resends an already-acked block from refcounted in-memory text on missingBlobs and cleans up references afterward", async () => {
	const [shared, followUp] = [msg("shared-lost"), msg("follow-up")];
	const [hShared, hFollowUp] = [hashOf(shared), hashOf(followUp)];
	const u = await seedAcked("s-missing", [shared]);
	env.ingest.blobs.clear();
	const saveBlob = vi.spyOn(u.store, "saveBlob");
	await enq(u, "s-missing", "req-2", 2, [shared, followUp], true);
	expect([saveBlob.mock.calls.map(([h]) => h), await spooled("blobs"), uploaderBlobs(u).get(hShared)])
		.toEqual([[hFollowUp], [hFollowUp], expect.objectContaining({ refs: 1, text: JSON.stringify(shared) })]);
	await u.completeRequest("req-2"); await u.flush();
	expect([env.ingest.requestReceipts.get("req-2"), env.ingest.payload("req-2"), uploaderBlobs(u).size, await spooled("blobs"), u.status().lastError])
		.toEqual([2, { model: "m", messages: [shared, followUp] }, 0, [], undefined]);
});
