import { expect, it } from "vitest";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SessionCapture } from "../capture.ts";
import pikaExtension from "../index.ts";
import { type Harness, ingestSuite, jsonlEntries, sleep, waitFor } from "./support/runtime.ts";

const env = ingestSuite();
const toolExt = (name: string, text: string, parameters = Type.Object({})) => (pi: ExtensionAPI) => {
	pi.registerTool({ name, label: name, description: name, parameters, execute: async () => ({ content: [{ type: "text", text }], details: {} }) });
};
async function openInline(opts: Parameters<typeof env.open>[0] = {}) {
	await env.workspace.enable(env.ingest.url);
	return env.open({ extensions: [pikaExtension], ...opts });
}
async function readEntries(h: Harness) {
	const entries = await jsonlEntries(h.session.sessionFile!);
	return {
		entries, snapshots: entries.filter((e) => e.type === "custom" && e.customType === "pi-extensions.context-snapshot"),
		timings: entries.filter((e) => e.type === "custom" && e.customType === "pi-extensions.timing"),
		assistants: entries.filter((e) => e.type === "message" && e.message?.role === "assistant"),
	};
}

it("unconditionally emits pi-extensions.timing + context-snapshot without request/blob spooling", async () => {
	const h = await openInline({ openAiBaseUrl: (await env.provider()).baseUrl });
	const before = Date.now(); await h.session.prompt("hello inline"); const after = Date.now();
	await waitFor(() => Boolean(env.ingest.data(`session:${h.session.sessionId}`)?.includes("pi-extensions.timing")), 5_000, "uploaded inline timing");
	const { snapshots, timings, assistants } = await readEntries(h);
	expect([
		h.errors, snapshots.length, snapshots[0]!.data, timings.length, timings[0]!.data,
	]).toEqual([
		[], 1, expect.objectContaining({ hash: expect.stringMatching(/^[0-9a-f]{64}$/), sections: expect.any(Object), tools: expect.any(Array) }),
		1, { targetEntryId: assistants[0]!.id, sentAt: expect.any(Number), responseAt: expect.any(Number), firstTokenAt: expect.any(Number), firstToken: "text" },
	]);
	for (const f of ["sentAt", "responseAt", "firstTokenAt"] as const) { const v = timings[0]!.data[f] as number; expect(Number.isInteger(v) && v >= before && v <= after).toBe(true); }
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
	const snapshots: unknown[] = [];
	const cap = new SessionCapture("s-int", "session:s-int", {}, (s) => snapshots.push(s));
	const ctx = () => { cap.onContext([{ role: "system", content: "sys", timestamp: 1 }]); cap.onPayload(); };
	ctx(); cap.onResponse(); cap.onUpdate({ role: "assistant", timestamp: 100 }, "text_delta"); cap.settle();
	const r1 = cap.onTurnEnd({ messageEntryId: "m1" });
	ctx(); cap.onAssistant({ role: "assistant", timestamp: 200 }); cap.settle();
	const r2 = cap.onTurnEnd({ messageEntryId: "m2", message: { role: "assistant", timestamp: 200 } });
	ctx(); cap.onAssistant({ role: "assistant", timestamp: 300 });
	expect([r1, r2, cap.onTurnEnd({ messageEntryId: "m3", message: { role: "assistant", timestamp: 999 } }), snapshots.length]).toEqual([undefined, undefined, undefined, 1]);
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
