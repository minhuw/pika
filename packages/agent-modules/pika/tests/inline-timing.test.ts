import { chmod, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SessionCapture } from "../capture.ts";
import pikaExtension from "../index.ts";
import { Store } from "../store.ts";
import { currentUploader, Uploader } from "../uploader.ts";
import { MockIngest, TOKEN } from "./support/ingest-server.ts";
import { MockProvider } from "./support/provider-server.ts";
import { readText, startSession, waitFor, Workspace } from "./support/runtime.ts";

let workspace: Workspace;
let ingest: MockIngest;
beforeEach(async () => {
	workspace = await Workspace.create();
	ingest = await new MockIngest().start();
});
afterEach(async () => {
	await ingest.stop();
	await workspace.cleanup();
});

const jsonlEntries = async (file: string) =>
	(await readText(file))
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, any>);

const spooledNames = async (dir: string) =>
	(await readdir(dir).catch(() => [])).filter((name) => !name.endsWith(".tmp"));

const noopTool = (pi: ExtensionAPI) => {
	pi.registerTool({
		name: "noop",
		label: "noop",
		description: "Does nothing",
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	});
};

const altTool = (pi: ExtensionAPI) => {
	pi.registerTool({
		name: "alt_tool",
		label: "alt_tool",
		description: "Alternate tool",
		parameters: Type.Object({ value: Type.String() }),
		execute: async () => ({ content: [{ type: "text", text: "alt" }], details: {} }),
	});
};

it("retires .prq spooling and emits pi-extensions.timing + context-snapshot when server advertises inline_timing_v1", async () => {
	const provider = await new MockProvider().start();
	ingest.features = ["relay", "agent", "inline_timing_v1"];
	await workspace.enable(ingest.url);
	const h = await startSession({ workspace, extensions: [pikaExtension], openAiBaseUrl: provider.baseUrl });
	try {
		await waitFor(() => currentUploader()?.inlineTiming === true, 5_000, "inline_timing_v1 capability");
		const before = Date.now();
		await h.session.prompt("hello inline");
		const after = Date.now();

		await waitFor(() => {
			const uploaded = ingest.data(`session:${h.session.sessionId}`);
			return Boolean(uploaded && uploaded.includes("pi-extensions.timing"));
		}, 5_000, "uploaded inline timing");

		expect(await spooledNames(join(workspace.pikaDir, "spool", "requests"))).toEqual([]);
		expect(await spooledNames(join(workspace.pikaDir, "spool", "blobs"))).toEqual([]);
		expect(ingest.bodies.flatMap((b) => b.requests ?? [])).toEqual([]);
		expect(ingest.bodies.flatMap((b) => b.blobs ?? [])).toEqual([]);

		const entries = await jsonlEntries(h.session.sessionFile!);
		const snapshots = entries.filter((e) => e.type === "custom" && e.customType === "pi-extensions.context-snapshot");
		const timings = entries.filter((e) => e.type === "custom" && e.customType === "pi-extensions.timing");
		const assistant = entries.find((e) => e.type === "message" && e.message?.role === "assistant")!;
		expect(snapshots).toHaveLength(1);
		expect(snapshots[0]!.data).toMatchObject({
			hash: expect.stringMatching(/^[0-9a-f]{64}$/),
			sections: expect.any(Object),
			tools: expect.any(Array),
		});
		expect(timings).toHaveLength(1);
		expect(timings[0]!.data).toEqual({
			targetEntryId: assistant.id,
			sentAt: expect.any(Number),
			responseAt: expect.any(Number),
			firstTokenAt: expect.any(Number),
			firstToken: "text",
		});
		for (const field of ["sentAt", "responseAt", "firstTokenAt"] as const) {
			const v = timings[0]!.data[field] as number;
			expect(Number.isInteger(v)).toBe(true);
			expect(v).toBeGreaterThanOrEqual(before);
			expect(v).toBeLessThanOrEqual(after);
		}
		expect(h.errors).toEqual([]);
	} finally {
		await h.shutdown();
		await provider.stop();
	}
}, 20_000);

it("falls back to legacy .prq capture when server omits inline_timing_v1", async () => {
	const provider = await new MockProvider().start();
	ingest.features = ["relay", "agent"];
	await workspace.enable(ingest.url);
	const h = await startSession({ workspace, extensions: [pikaExtension], openAiBaseUrl: provider.baseUrl });
	try {
		await waitFor(() => ingest.healthRequests >= 1, 5_000, "health checked");
		await h.session.prompt("hello legacy");
		await waitFor(() => ingest.sessionRequests(h.session.sessionId).length === 1, 5_000, "legacy request");
		const entries = await jsonlEntries(h.session.sessionFile!);
		expect(entries.some((e) => e.customType === "pi-extensions.timing")).toBe(false);
		expect(entries.some((e) => e.customType === "pi-extensions.context-snapshot")).toBe(false);
		expect(h.errors).toEqual([]);
	} finally {
		await h.shutdown();
		await provider.stop();
	}
}, 20_000);

it("preserves prior turn_end entries and continue flag when appending pi-extensions.timing", async () => {
	ingest.features = ["inline_timing_v1"];
	await workspace.enable(ingest.url);
	let sawContinue: boolean | undefined;
	const priorTurnEnd = (pi: ExtensionAPI) => {
		pi.on("turn_end", (event) => {
			if (event.turnIndex === 0) {
				return {
					entries: [
						...event.entries,
						{ type: "custom_message", customType: "prior.msg", content: "follow up", display: true },
						{ type: "custom", customType: "prior.entry", data: { targetEntryId: event.messageEntryId } },
					],
					continue: true,
				};
			}
			return {
				entries: [
					...event.entries,
					{ type: "custom", customType: "prior.entry", data: { targetEntryId: event.messageEntryId } },
				],
			};
		});
	};
	const observerTurnEnd = (pi: ExtensionAPI) => {
		pi.on("turn_end", (event) => {
			if (event.turnIndex === 0) sawContinue = event.continue;
		});
	};
	const h = await startSession({ workspace, extensions: [priorTurnEnd, pikaExtension, observerTurnEnd] });
	try {
		await waitFor(() => currentUploader()?.inlineTiming === true, 5_000, "inline_timing_v1 capability");
		h.faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("continued")]);
		await h.session.prompt("check turn_end preservation");

		expect(sawContinue).toBe(true);
		const entries = await jsonlEntries(h.session.sessionFile!);
		const assistants = entries.filter((e) => e.type === "message" && e.message?.role === "assistant");
		expect(assistants).toHaveLength(2);
		const priors = entries.filter((e) => e.customType === "prior.entry");
		const timings = entries.filter((e) => e.customType === "pi-extensions.timing");
		expect(priors).toHaveLength(2);
		expect(timings).toHaveLength(2);
		expect(timings[0]!.data.targetEntryId).toBe(assistants[0]!.id);
		expect(timings[1]!.data.targetEntryId).toBe(assistants[1]!.id);
		expect(h.errors).toEqual([]);
	} finally {
		await h.shutdown();
	}
}, 20_000);

it("clears unsettled timing on interrupted turns without emitting orphan timing", async () => {
	ingest.features = ["inline_timing_v1"];
	await workspace.enable(ingest.url);

	// Unit-level verification of mid-stream abort / settle / onContext clearing.
	const uploader = new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });
	try {
		await uploader.ready;
		await waitFor(() => uploader.inlineTiming === true, 5_000, "inline_timing_v1");
		const snapshots: unknown[] = [];
		const capture = new SessionCapture("s-int", "session:s-int", () => uploader, {}, (s) => snapshots.push(s));
		capture.onContext([{ role: "system", content: "sys", timestamp: 1 }], { provider: "p", api: "a", model: "m" });
		capture.onPayload({}, { provider: "p", api: "a", model: "m" });
		capture.onResponse();
		capture.onUpdate({ role: "assistant", timestamp: 100 }, "text_delta");
		// Interrupted before message_end: settle() discards partial timing.
		capture.settle();
		expect(capture.onTurnEnd({ messageEntryId: "m1" })).toBeUndefined();

		// Completed assistant whose turn_end never fired, followed by agent_end settle() and next turn:
		capture.onContext([{ role: "system", content: "sys", timestamp: 1 }], { provider: "p", api: "a", model: "m" });
		capture.onPayload({}, { provider: "p", api: "a", model: "m" });
		capture.onAssistant({ role: "assistant", timestamp: 200 });
		capture.settle();
		expect(capture.onTurnEnd({ messageEntryId: "m2", message: { role: "assistant", timestamp: 200 } })).toBeUndefined();

		// Mismatched assistantTimestamp also produces no timing entry.
		capture.onContext([{ role: "system", content: "sys", timestamp: 1 }], { provider: "p", api: "a", model: "m" });
		capture.onPayload({}, { provider: "p", api: "a", model: "m" });
		capture.onAssistant({ role: "assistant", timestamp: 300 });
		expect(capture.onTurnEnd({ messageEntryId: "m3", message: { role: "assistant", timestamp: 999 } })).toBeUndefined();
		expect(snapshots).toHaveLength(1);
	} finally {
		await uploader.stop();
	}

	// Real Pi session abort mid-stream before assistant completion.
	const h = await startSession({ workspace, extensions: [pikaExtension] });
	try {
		await waitFor(() => currentUploader()?.inlineTiming === true, 5_000, "inline_timing_v1 capability");
		h.faux.setResponses([
			async () => {
				await new Promise((resolve) => setTimeout(resolve, 400));
				return fauxAssistantMessage("too late");
			},
			fauxAssistantMessage("recovered"),
		]);
		const pendingPrompt = h.session.prompt("abort me");
		setTimeout(() => {
			void h.session.abort();
		}, 50);
		await pendingPrompt.catch(() => undefined);

		await h.session.prompt("fresh turn");
		const entries = await jsonlEntries(h.session.sessionFile!);
		const timings = entries.filter((e) => e.customType === "pi-extensions.timing");
		const assistantIds = new Set(entries.filter((e) => e.type === "message" && e.message?.role === "assistant").map((e) => e.id));
		expect(timings.length).toBeGreaterThanOrEqual(1);
		for (const timing of timings) {
			expect(assistantIds.has(timing.data.targetEntryId)).toBe(true);
		}
		expect(h.errors).toEqual([]);
	} finally {
		await h.shutdown();
	}
}, 20_000);

it("deduplicates context-snapshot by hash, emits on tool changes, and resets on compaction", async () => {
	ingest.features = ["inline_timing_v1"];
	await workspace.enable(ingest.url);
	let apiRef!: ExtensionAPI;
	const captureApi = (pi: ExtensionAPI) => {
		apiRef = pi;
	};
	const h = await startSession({
		workspace,
		extensions: [noopTool, altTool, captureApi, pikaExtension],
		tools: ["noop"],
		keepRecentTokens: 1,
	});
	try {
		await waitFor(() => currentUploader()?.inlineTiming === true, 5_000, "inline_timing_v1 capability");
		apiRef.setActiveTools(["noop"]);
		h.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("noop", {})]),
			fauxAssistantMessage("turn 1 done"),
			fauxAssistantMessage("turn 2 same context"),
			fauxAssistantMessage("turn 3 changed tools"),
			fauxAssistantMessage([fauxText("compaction summary")]),
			fauxAssistantMessage("turn 4 after compaction"),
		]);

		await h.session.prompt("turn 1");
		await h.session.prompt("turn 2");
		let entries = await jsonlEntries(h.session.sessionFile!);
		let snapshots = entries.filter((e) => e.customType === "pi-extensions.context-snapshot");
		// Turn 1 (2 LLM calls) + Turn 2 (1 LLM call) share identical prompt+tools -> 1 snapshot.
		expect(snapshots).toHaveLength(1);
		expect(snapshots[0]!.data.tools.map((t: { name: string }) => t.name)).toEqual(["noop"]);

		// Changing active tools emits a new snapshot with a new hash.
		apiRef.setActiveTools(["noop", "alt_tool"]);
		await h.session.prompt("turn 3");
		entries = await jsonlEntries(h.session.sessionFile!);
		snapshots = entries.filter((e) => e.customType === "pi-extensions.context-snapshot");
		expect(snapshots).toHaveLength(2);
		expect(snapshots[1]!.data.hash).not.toBe(snapshots[0]!.data.hash);
		expect(snapshots[1]!.data.tools.map((t: { name: string }) => t.name)).toEqual(["noop", "alt_tool"]);

		// Compaction resets deduplication so the next call emits a fresh snapshot even with unchanged prompt+tools.
		await h.session.compact();
		await h.session.prompt("turn 4");
		entries = await jsonlEntries(h.session.sessionFile!);
		snapshots = entries.filter((e) => e.customType === "pi-extensions.context-snapshot");
		expect(snapshots).toHaveLength(3);
		expect(snapshots[2]!.data.hash).toBe(snapshots[1]!.data.hash);
		const compactionIdx = entries.findIndex((e) => e.type === "compaction");
		const lastSnapIdx = entries.lastIndexOf(snapshots[2]!);
		expect(compactionIdx).toBeGreaterThan(-1);
		expect(lastSnapIdx).toBeGreaterThan(compactionIdx);
		expect(h.errors).toEqual([]);
	} finally {
		await h.shutdown();
	}
}, 20_000);

it("persists server.json with 0600, works offline from cache, and clears when health omits inline_timing_v1", async () => {
	ingest.features = ["inline_timing_v1"];
	const first = new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });
	try {
		await first.ready;
		await waitFor(() => first.inlineTiming === true, 5_000, "cached inline_timing_v1");
		const infoPath = join(workspace.pikaDir, "server.json");
		expect((await stat(infoPath)).mode & 0o777).toBe(0o600);
		expect(JSON.parse(await readFile(infoPath, "utf8"))).toEqual({
			url: ingest.url,
			features: ["inline_timing_v1"],
		});
		// Store.init tightens looser permissions on server.json.
		await chmod(infoPath, 0o644);
		await new Store(workspace.pikaDir).init();
		expect((await stat(infoPath)).mode & 0o777).toBe(0o600);
	} finally {
		await first.stop();
	}

	// While server is unreachable (hang), cached server.json enables inlineTiming synchronously from call #1.
	ingest.mode = "hang";
	const offline = new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });
	try {
		expect(offline.inlineTiming).toBe(true);
		await offline.ready;
		expect(offline.inlineTiming).toBe(true);
		expect(offline.status().lastError).toBeUndefined();
	} finally {
		await offline.stop();
	}

	// When server comes back without inline_timing_v1, cached capability clears.
	ingest.mode = "ok";
	ingest.features = ["relay", "agent"];
	const downgraded = new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });
	try {
		await downgraded.ready;
		await waitFor(() => downgraded.inlineTiming === false, 5_000, "cleared inline_timing_v1");
		expect(JSON.parse(await readFile(join(workspace.pikaDir, "server.json"), "utf8"))).toEqual({
			url: ingest.url,
			features: ["relay", "agent"],
		});
	} finally {
		await downgraded.stop();
	}
}, 20_000);

it("persists server.json before flipping uploader.inlineTiming on capability change", async () => {
	ingest.features = ["inline_timing_v1"];
	const infoPath = join(workspace.pikaDir, "server.json");
	const seed = new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });
	try {
		await seed.ready;
		await waitFor(() => seed.inlineTiming === true, 5_000, "initial inline_timing_v1");
	} finally {
		await seed.stop();
	}

	ingest.features = ["relay", "agent"];
	let resolveSave!: () => void;
	let markEntered!: () => void;
	const saveEntered = new Promise<void>((resolve) => { markEntered = resolve; });
	const saveGate = new Promise<void>((resolve) => { resolveSave = resolve; });

	const downgraded = new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });
	const store = (downgraded as unknown as { store: Store }).store;
	const origSave = store.saveServerInfo.bind(store);
	store.saveServerInfo = async (info) => {
		markEntered();
		await saveGate;
		await origSave(info);
	};

	try {
		expect(downgraded.inlineTiming).toBe(true);
		const refreshPromise = (async () => {
			await downgraded.ready;
			await downgraded.refreshHealth();
		})();
		await saveEntered;
		// While saveServerInfo is still pending, inlineTiming must NOT have flipped yet.
		expect(downgraded.inlineTiming).toBe(true);
		expect(JSON.parse(await readFile(infoPath, "utf8"))).toEqual({
			url: ingest.url,
			features: ["inline_timing_v1"],
		});
		resolveSave();
		await refreshPromise;
		expect(downgraded.inlineTiming).toBe(false);
		expect(JSON.parse(await readFile(infoPath, "utf8"))).toEqual({
			url: ingest.url,
			features: ["relay", "agent"],
		});
	} finally {
		resolveSave();
		await downgraded.stop();
	}
}, 20_000);
