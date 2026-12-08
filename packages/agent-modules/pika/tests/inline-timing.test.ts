import { chmod, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SessionCapture } from "../capture.ts";
import pikaExtension from "../index.ts";
import { Store } from "../store.ts";
import { currentUploader, Uploader } from "../uploader.ts";
import { TOKEN } from "./support/ingest-server.ts";
import { ingestSuite, jsonlEntries, sleep, spooledNames, waitFor, type Harness } from "./support/runtime.ts";

const env = ingestSuite();
const mkUploader = () => env.track(new Uploader({ url: env.ingest.url, token: TOKEN, dir: env.workspace.pikaDir }));
const infoPath = () => join(env.workspace.pikaDir, "server.json");
const readInfo = async () => JSON.parse(await readFile(infoPath(), "utf8"));
const toolExt = (name: string, text: string, parameters = Type.Object({})) => (pi: ExtensionAPI) => {
	pi.registerTool({ name, label: name, description: name, parameters, execute: async () => ({ content: [{ type: "text", text }], details: {} }) });
};
async function openInline(opts: Parameters<typeof env.open>[0] = {}, features = ["inline_timing_v1"]) {
	env.ingest.features = features; await env.workspace.enable(env.ingest.url);
	const h = await env.open({ extensions: [pikaExtension], ...opts });
	await waitFor(() => currentUploader()?.inlineTiming === true, 5_000, "inline_timing_v1");
	return h;
}
async function seedInlineUploader() {
	env.ingest.features = ["inline_timing_v1"];
	const u = mkUploader(); await u.ready; await waitFor(() => u.inlineTiming === true, 5_000, "inline_timing_v1");
	return u;
}
async function readEntries(h: Harness) {
	const entries = await jsonlEntries(h.session.sessionFile!);
	return {
		entries, snapshots: entries.filter((e) => e.type === "custom" && e.customType === "pi-extensions.context-snapshot"),
		timings: entries.filter((e) => e.type === "custom" && e.customType === "pi-extensions.timing"),
		assistants: entries.filter((e) => e.type === "message" && e.message?.role === "assistant"),
	};
}

it("retires .prq spooling and emits pi-extensions.timing + context-snapshot when server advertises inline_timing_v1", async () => {
	const h = await openInline({ openAiBaseUrl: (await env.provider()).baseUrl }, ["relay", "agent", "inline_timing_v1"]);
	const before = Date.now(); await h.session.prompt("hello inline"); const after = Date.now();
	await waitFor(() => Boolean(env.ingest.data(`session:${h.session.sessionId}`)?.includes("pi-extensions.timing")), 5_000, "uploaded inline timing");
	const { snapshots, timings, assistants } = await readEntries(h);
	expect([
		await spooledNames(join(env.workspace.pikaDir, "spool", "requests")), await spooledNames(join(env.workspace.pikaDir, "spool", "blobs")),
		env.ingest.bodies.flatMap((b) => b.requests ?? []), env.ingest.bodies.flatMap((b) => b.blobs ?? []), h.errors,
		snapshots.length, snapshots[0]!.data, timings.length, timings[0]!.data,
	]).toEqual([
		[], [], [], [], [], 1, expect.objectContaining({ hash: expect.stringMatching(/^[0-9a-f]{64}$/), sections: expect.any(Object), tools: expect.any(Array) }),
		1, { targetEntryId: assistants[0]!.id, sentAt: expect.any(Number), responseAt: expect.any(Number), firstTokenAt: expect.any(Number), firstToken: "text" },
	]);
	for (const f of ["sentAt", "responseAt", "firstTokenAt"] as const) { const v = timings[0]!.data[f] as number; expect(Number.isInteger(v) && v >= before && v <= after).toBe(true); }
});

it("falls back to legacy .prq capture when server omits inline_timing_v1", async () => {
	env.ingest.features = ["relay", "agent"]; await env.workspace.enable(env.ingest.url);
	const h = await env.open({ extensions: [pikaExtension], openAiBaseUrl: (await env.provider()).baseUrl });
	await waitFor(() => env.ingest.healthRequests >= 1, 5_000, "health checked");
	await h.session.prompt("hello legacy");
	await waitFor(() => env.ingest.sessionRequests(h.session.sessionId).length === 1, 5_000, "legacy request");
	const { snapshots, timings } = await readEntries(h);
	expect([timings, snapshots, h.errors]).toEqual([[], [], []]);
});

it("preserves prior turn_end entries and continue flag when appending pi-extensions.timing", async () => {
	let sawContinue: boolean | undefined;
	const priorTurnEnd = (pi: ExtensionAPI) => {
		pi.on("turn_end", (e) => ({
			entries: [...e.entries, ...(e.turnIndex === 0 ? [{ type: "custom_message" as const, customType: "prior.msg", content: "follow up", display: true }] : []),
				{ type: "custom" as const, customType: "prior.entry", data: { targetEntryId: e.messageEntryId } }],
			...(e.turnIndex === 0 ? { continue: true } : {}),
		}));
	};
	const h = await openInline({ extensions: [priorTurnEnd, pikaExtension, (pi) => { pi.on("turn_end", (e) => { if (e.turnIndex === 0) sawContinue = e.continue; }); }] });
	h.faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("continued")]); await h.session.prompt("check turn_end preservation");
	const { entries, assistants, timings } = await readEntries(h);
	expect([sawContinue, assistants.length, entries.filter((e) => e.customType === "prior.entry").length, timings.map((t) => t.data.targetEntryId), h.errors])
		.toEqual([true, 2, 2, assistants.map((a) => a.id), []]);
});

it("clears unsettled timing on interrupted turns without emitting orphan timing", async () => {
	await env.workspace.enable(env.ingest.url);
	const [u, snapshots] = [await seedInlineUploader(), [] as unknown[]];
	const cap = new SessionCapture("s-int", "session:s-int", () => u, {}, (s) => snapshots.push(s));
	const ctx = () => { cap.onContext([{ role: "system", content: "sys", timestamp: 1 }], { provider: "p", api: "a", model: "m" }); cap.onPayload({}, { provider: "p", api: "a", model: "m" }); };
	ctx(); cap.onResponse(); cap.onUpdate({ role: "assistant", timestamp: 100 }, "text_delta"); cap.settle();
	const r1 = cap.onTurnEnd({ messageEntryId: "m1" });
	ctx(); cap.onAssistant({ role: "assistant", timestamp: 200 }); cap.settle();
	const r2 = cap.onTurnEnd({ messageEntryId: "m2", message: { role: "assistant", timestamp: 200 } });
	ctx(); cap.onAssistant({ role: "assistant", timestamp: 300 });
	expect([r1, r2, cap.onTurnEnd({ messageEntryId: "m3", message: { role: "assistant", timestamp: 999 } }), snapshots.length]).toEqual([undefined, undefined, undefined, 1]);
	await u.stop();
	const h = await openInline();
	h.faux.setResponses([async () => { await sleep(400); return fauxAssistantMessage("too late"); }, fauxAssistantMessage("recovered")]);
	const pending = h.session.prompt("abort me"); setTimeout(() => { void h.session.abort(); }, 50);
	await pending.catch(() => undefined); await h.session.prompt("fresh turn");
	const { timings, assistants } = await readEntries(h);
	const assistantIds = new Set(assistants.map((e) => e.id));
	expect([timings.length >= 1, timings.every((t) => assistantIds.has(t.data.targetEntryId)), h.errors]).toEqual([true, true, []]);
});

it("deduplicates context-snapshot by hash, emits on tool changes, and resets on compaction", async () => {
	let apiRef!: ExtensionAPI;
	const h = await openInline({
		extensions: [toolExt("noop", "ok"), toolExt("alt_tool", "alt", Type.Object({ value: Type.String() })), (pi) => { apiRef = pi; }, pikaExtension],
		tools: ["noop"], keepRecentTokens: 1,
	});
	apiRef.setActiveTools(["noop"]);
	h.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("noop", {})]), fauxAssistantMessage("turn 1 done"), fauxAssistantMessage("turn 2 same context"),
		fauxAssistantMessage("turn 3 changed tools"), fauxAssistantMessage([fauxText("compaction summary")]), fauxAssistantMessage("turn 4 after compaction"),
	]);
	await h.session.prompt("turn 1"); await h.session.prompt("turn 2");
	let r = await readEntries(h);
	expect([r.snapshots.length, r.snapshots[0]!.data.tools.map((t: { name: string }) => t.name)]).toEqual([1, ["noop"]]);
	apiRef.setActiveTools(["noop", "alt_tool"]); await h.session.prompt("turn 3");
	r = await readEntries(h);
	expect([r.snapshots.length, r.snapshots[1]!.data.hash !== r.snapshots[0]!.data.hash, r.snapshots[1]!.data.tools.map((t: { name: string }) => t.name)]).toEqual([2, true, ["noop", "alt_tool"]]);
	await h.session.compact(); await h.session.prompt("turn 4");
	r = await readEntries(h);
	const compactionIdx = r.entries.findIndex((e) => e.type === "compaction");
	expect([r.snapshots.length, r.snapshots[2]!.data.hash, compactionIdx > -1, r.entries.lastIndexOf(r.snapshots[2]!) > compactionIdx, h.errors])
		.toEqual([3, r.snapshots[1]!.data.hash, true, true, []]);
});

it("persists server.json with 0600, works offline from cache, and clears when health omits inline_timing_v1", async () => {
	const first = await seedInlineUploader();
	expect([(await stat(infoPath())).mode & 0o777, await readInfo()]).toEqual([0o600, { url: env.ingest.url, features: ["inline_timing_v1"] }]);
	await chmod(infoPath(), 0o644); await new Store(env.workspace.pikaDir).init();
	expect((await stat(infoPath())).mode & 0o777).toBe(0o600); await first.stop();
	env.ingest.mode = "hang";
	const offline = mkUploader(); const initial = offline.inlineTiming; await offline.ready;
	expect([initial, offline.inlineTiming, offline.status().lastError]).toEqual([true, true, undefined]); await offline.stop();
	env.ingest.mode = "ok"; env.ingest.features = ["relay", "agent"];
	const downgraded = mkUploader(); await downgraded.ready;
	await waitFor(() => downgraded.inlineTiming === false, 5_000, "cleared inline_timing_v1");
	expect(await readInfo()).toEqual({ url: env.ingest.url, features: ["relay", "agent"] });
});

it("persists server.json before flipping uploader.inlineTiming on capability change", async () => {
	await (await seedInlineUploader()).stop();
	env.ingest.features = ["relay", "agent"];
	let resolveSave!: () => void; let markEntered!: () => void;
	const [saveEntered, saveGate, downgraded] = [new Promise<void>((r) => { markEntered = r; }), new Promise<void>((r) => { resolveSave = r; }), mkUploader()];
	const store = (downgraded as unknown as { store: Store }).store;
	const origSave = store.saveServerInfo.bind(store);
	store.saveServerInfo = async (info) => { markEntered(); await saveGate; await origSave(info); };
	try {
		expect(downgraded.inlineTiming).toBe(true);
		const refresh = (async () => { await downgraded.ready; await downgraded.refreshHealth(); })();
		await saveEntered;
		expect([downgraded.inlineTiming, await readInfo()]).toEqual([true, { url: env.ingest.url, features: ["inline_timing_v1"] }]);
		resolveSave(); await refresh;
		expect([downgraded.inlineTiming, await readInfo()]).toEqual([false, { url: env.ingest.url, features: ["relay", "agent"] }]);
	} finally { resolveSave(); }
});
