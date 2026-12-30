import { cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NodeChannel } from "../src/nodes/channel";
import { DETACH_GRACE_MS, MAX_WARM_ATTACHMENTS, MAX_WARM_THREADS } from "../src/nodes/client";
import type { AgentAttachEntry, AgentInfo, AgentSlashCommand, ClientMessage } from "../src/nodes/contract";
import {
	FILE_LIST_ERROR_BACKOFF_MS,
	FILE_LIST_FRESH_TTL_MS,
	FILE_LIST_MAX_ROOTS,
	FILE_LIST_STALE_TTL_MS,
	FileListCache,
	sharedFileListCache,
} from "../src/nodes/file-list-cache";
import { NodeFiles } from "../src/nodes/files";
import { clientIdentity, MemoryKeyStore } from "../src/nodes/identity";
import { QuickOpen } from "../src/nodes/QuickOpen";
import {
	BUILTIN_AGENT_SLASH_COMMANDS,
	BUILTIN_CONVERSATION_SLASH_COMMANDS,
	LEARNED_SLASH_COMMANDS_STORAGE_KEY,
	LearnedSlashCommandsStore,
	resolveSlashCommands,
} from "../src/nodes/slash-commands";
import { FileTree } from "../src/nodes/tree";
import { FakeFs } from "./support/fakeFs";
import { FakeNode, nodeCrypto, settle } from "./support/fakeNode";
import { makeAgent as baseAgent, connectFakeClient, makeAgentEntries as makeEntries, reply } from "./support/workspace";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});

const disposers: (() => void)[] = [];
beforeEach(() => {
	localStorage.clear();
	sharedFileListCache.clear();
});
afterEach(() => {
	cleanup();
	for (const dispose of disposers.splice(0)) dispose();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const makeAgent = (id: string, overrides: Partial<AgentInfo> = {}) =>
	baseAgent(id, {
		name: `Agent ${id}`,
		cwd: "/home/me/pika",
		leafId: `${id}-e1`,
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		...overrides,
	});

const attachPayload = (agentId: string, entries: AgentAttachEntry[], extra: Record<string, unknown> = {}) => ({
	generation: 1,
	sessionId: `sess-${agentId}`,
	leafId: entries.at(-1)?.id ?? null,
	entries,
	hasMoreBefore: false,
	resync: false,
	runState: "idle",
	pendingRequests: [],
	agent: makeAgent(agentId, { leafId: entries.at(-1)?.id ?? null }),
	...extra,
});

async function createFakeFiles(id = "node-files") {
	const node = await FakeNode.create(id);
	const fs = new FakeFs(node);
	const identity = await clientIdentity(new MemoryKeyStore());
	node.allowed.add(identity.fingerprint);
	const channel = new NodeChannel(node.route(), { identity, pinned: node.identity.fingerprint });
	await channel.start();
	await settle();
	const files = new NodeFiles(channel);
	disposers.push(() => {
		files.dispose();
		channel.close("closed");
	});
	return { node, fs, files };
}

async function createConnectedClient(options: {
	agents: AgentInfo[];
	onMessage?: (msg: ClientMessage, node: FakeNode) => boolean | void;
	slashStorage?: Storage;
}) {
	const res = await connectFakeClient({
		nodeId: "node-1",
		pairFlow: true,
		capabilities: ["terminal", "files", "agent"],
		checkouts: [],
		agents: options.agents,
		onMessage: options.onMessage,
		slashStorage: options.slashStorage,
	});
	disposers.push(() => res.client.dispose());
	return res;
}

describe("SWR FileListCache, QuickOpen, & retained FileTree dir cache", () => {
	it("serves fresh hits at 0ms, revalidates stale hits in background, normalizes ~ paths, enforces 16-root LRU, and NEVER poisons cache with [] on error", async () => {
		let now = 100_000;
		const cache = new FileListCache({ now: () => now });
		let listCalls = 0;
		let failNext = false;
		let currentPaths = ["src/a.ts", "README.md"];
		const fakeFiles = {
			request: vi.fn(async (_t: string, params: { root: string }) => {
				listCalls++;
				if (failNext) throw new Error("temporary network failure");
				return { paths: [...currentPaths], truncated: false, root: params.root };
			}),
		} as unknown as NodeFiles;

		expect(await cache.get(fakeFiles, "~/pika/", { home: "/home/me" })).toEqual({
			root: "/home/me/pika",
			paths: ["src/a.ts", "README.md"],
			truncated: false,
			stale: false,
		});
		expect(listCalls).toBe(1);

		now += FILE_LIST_FRESH_TTL_MS - 1_000;
		expect(await cache.get(fakeFiles, "/home/me/pika", { home: "/home/me" })).toMatchObject({
			stale: false,
			paths: ["src/a.ts", "README.md"],
		});
		expect(listCalls).toBe(1);

		now += 5_000;
		currentPaths = ["src/a.ts", "src/b.ts", "README.md"];
		const updates: string[][] = [];
		expect(await cache.get(fakeFiles, "/home/me/pika", { onUpdate: (res) => updates.push([...res.paths]) })).toMatchObject({
			stale: true,
			paths: ["src/a.ts", "README.md"],
		});
		await cache.get(fakeFiles, "/home/me/pika");
		expect(listCalls).toBe(2);
		await new Promise((r) => setTimeout(r, 0));
		expect(updates).toEqual([["src/a.ts", "src/b.ts", "README.md"]]);
		expect(cache.peek(fakeFiles, "/home/me/pika")?.paths).toEqual(["src/a.ts", "src/b.ts", "README.md"]);

		cache.markStale(fakeFiles, "/home/me/pika/src/a.ts");
		expect(cache.peek(fakeFiles, "/home/me/pika")?.stale).toBe(true);
		failNext = true;
		expect((await cache.get(fakeFiles, "/home/me/pika")).paths).toEqual(["src/a.ts", "src/b.ts", "README.md"]);
		await new Promise((r) => setTimeout(r, 0));
		expect(listCalls).toBe(3);
		expect(cache.peek(fakeFiles, "/home/me/pika")?.paths).toEqual(["src/a.ts", "src/b.ts", "README.md"]);

		now += FILE_LIST_ERROR_BACKOFF_MS - 1_000;
		await cache.get(fakeFiles, "/home/me/pika");
		expect(listCalls).toBe(3);

		now += 2_000;
		failNext = false;
		currentPaths = ["src/a.ts", "src/b.ts", "src/c.ts"];
		await cache.get(fakeFiles, "/home/me/pika");
		await new Promise((r) => setTimeout(r, 0));
		expect(listCalls).toBe(4);
		expect(cache.peek(fakeFiles, "/home/me/pika")?.paths).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);

		failNext = true;
		await expect(cache.get(fakeFiles, "/cold-err")).rejects.toThrow("temporary network failure");
		expect(cache.peek(fakeFiles, "/cold-err")).toBeUndefined();
		const callsAfterColdErr = listCalls;
		await expect(cache.get(fakeFiles, "/cold-err")).rejects.toThrow("temporary network failure");
		expect(listCalls).toBe(callsAfterColdErr);

		now += FILE_LIST_ERROR_BACKOFF_MS + 1;
		failNext = false;
		expect((await cache.get(fakeFiles, "/cold-err")).paths).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);

		now += FILE_LIST_STALE_TTL_MS + 1;
		expect(cache.peek(fakeFiles, "/cold-err")).toBeUndefined();

		const lruCache = new FileListCache({ now: () => now });
		for (let i = 0; i < FILE_LIST_MAX_ROOTS + 3; i++) await lruCache.get(fakeFiles, `/root-${i}`);
		expect(lruCache.size(fakeFiles)).toBe(FILE_LIST_MAX_ROOTS);
		expect(lruCache.peek(fakeFiles, "/root-0")).toBeUndefined();
		expect(lruCache.peek(fakeFiles, `/root-${FILE_LIST_MAX_ROOTS + 2}`)).toBeDefined();
	});

	it("opens QuickOpen at 0ms when FileListCache is warm and refreshes cleanly when stale", async () => {
		const { files, fs, node } = await createFakeFiles("node-qo");
		fs.put("/home/me/pika/src/index.ts", "export {};", { silent: true });
		fs.put("/home/me/pika/src/app.tsx", "export {};", { silent: true });
		const cache = new FileListCache();
		const open = () =>
			render(createElement(QuickOpen, { files, root: "/home/me/pika", home: "/home/me", cache, onPick: () => {}, onClose: () => {} }));

		const first = open();
		await screen.findByText("app.tsx");
		expect(node.received.filter((m) => m.type === "fs.list")).toHaveLength(1);
		first.unmount();

		const second = open();
		expect(screen.getByText("app.tsx")).toBeTruthy();
		expect(screen.queryByText("Listing files…")).toBeNull();
		await settle();
		expect(node.received.filter((m) => m.type === "fs.list")).toHaveLength(1);
		second.unmount();

		fs.put("/home/me/pika/src/fresh.ts", "export {};", { silent: true });
		cache.markStale(files, "/home/me/pika");
		open();
		expect(screen.getByText("app.tsx")).toBeTruthy();
		await screen.findByText("fresh.ts");
		expect(node.received.filter((m) => m.type === "fs.list")).toHaveLength(2);
	});

	it("marks sharedFileListCache stale on fs.changed, write/edit/bash tool_execution_end, and turn_end (not read)", async () => {
		const { node, client } = await createConnectedClient({
			agents: [makeAgent("ag-fs", { cwd: "/home/me/pika" })],
			onMessage: (msg, fake) => {
				if (msg.type === "fs.list") {
					reply(fake, msg.id, { paths: ["a.ts"], truncated: false });
					return true;
				}
			},
		});
		const files = client.files("node-1")!;
		await sharedFileListCache.get(files, "/home/me/pika");
		expect(sharedFileListCache.peek(files, "/home/me/pika")?.stale).toBe(false);

		const sendEv = (seq: number, event: Record<string, unknown>) =>
			node.send({ type: "agent.event", agentId: "ag-fs", generation: 1, seq, event } as never);

		await sendEv(1, { type: "tool_execution_end", agentId: "ag-fs", toolName: "read" });
		await settle();
		expect(sharedFileListCache.peek(files, "/home/me/pika")?.stale).toBe(false);

		let rootEmits = 0;
		const unsub = client.subscribe(() => rootEmits++);
		await sendEv(2, { type: "tool_execution_end", agentId: "ag-fs", toolName: "edit" });
		await settle();
		unsub();
		expect(sharedFileListCache.peek(files, "/home/me/pika")?.stale).toBe(true);
		expect(rootEmits).toBe(0);

		await sharedFileListCache.get(files, "/home/me/pika", { forceRefresh: true });
		expect(sharedFileListCache.peek(files, "/home/me/pika")?.stale).toBe(false);
		await sendEv(3, { type: "turn_end", agentId: "ag-fs" });
		await settle();
		expect(sharedFileListCache.peek(files, "/home/me/pika")?.stale).toBe(true);

		await sharedFileListCache.get(files, "/home/me/pika", { forceRefresh: true });
		expect(sharedFileListCache.peek(files, "/home/me/pika")?.stale).toBe(false);
		await node.send({ type: "fs.changed", watch: "w1", path: "/home/me/pika", kind: "change" });
		await settle();
		expect(sharedFileListCache.peek(files, "/home/me/pika")?.stale).toBe(true);
	});

	it("retains collapsed directory listings in FileTree for 0ms re-expand and invalidates on fs.changed", async () => {
		const { files, fs } = await createFakeFiles("node-tree");
		fs.put("/repo/README.md", "# hi");
		fs.put("/repo/src/a.ts", "a");
		const tree = new FileTree(files, "/repo");
		disposers.push(() => tree.dispose());
		await settle();

		const dirNames = () =>
			tree
				.getSnapshot()
				.dirs.get("/repo/src")
				?.entries.map((e) => e.name);
		tree.expand("/repo/src");
		await settle();
		expect(dirNames()).toEqual(["a.ts"]);

		tree.collapse("/repo/src");
		await settle();
		expect(tree.getSnapshot().dirs.has("/repo/src")).toBe(false);
		expect(tree.hasCached("/repo/src")).toBe(true);

		fs.put("/repo/src/b.ts", "b", { silent: true });
		tree.expand("/repo/src");
		expect(tree.getSnapshot().dirs.get("/repo/src")?.status).toBe("ready");
		expect(dirNames()).toEqual(["a.ts"]);
		await settle();
		expect(dirNames()).toEqual(["a.ts", "b.ts"]);

		tree.collapse("/repo/src");
		await settle();
		expect(tree.hasCached("/repo/src")).toBe(true);
		fs.put("/repo/new-root-file.ts", "x");
		await settle();
		expect(tree.hasCached("/repo/src")).toBe(false);

		tree.expand("/repo/src");
		expect(tree.getSnapshot().dirs.get("/repo/src")?.status).toBe("loading");
		await settle();
		expect(tree.getSnapshot().dirs.get("/repo/src")?.status).toBe("ready");
	});
});

describe("Grace-Delayed Detach, 24-Thread LRU, Hover Prefetch, & Atomic Rotation", () => {
	it("keeps attachments warm for 15s (0 re-attach on A -> B -> A), enforces MAX_WARM_ATTACHMENTS = 6, and detaches after grace expiry", async () => {
		const agents = Array.from({ length: MAX_WARM_ATTACHMENTS + 2 }, (_, i) => makeAgent(`ag-${i + 1}`));
		const attachLog: Array<{ agentId: string; afterEntryId?: string }> = [];
		const detachLog: string[] = [];

		const { node, client } = await createConnectedClient({
			agents,
			onMessage: (msg, fake) => {
				if (msg.type === "agent.attach") {
					attachLog.push({ agentId: msg.agentId, ...(msg.afterEntryId ? { afterEntryId: msg.afterEntryId } : {}) });
					const entries = makeEntries(msg.agentId, 2);
					reply(fake, msg.id, {
						...attachPayload(msg.agentId, msg.afterEntryId ? [] : entries),
						leafId: entries.at(-1)!.id,
						agent: makeAgent(msg.agentId, { leafId: entries.at(-1)!.id }),
					});
					return true;
				}
				if (msg.type === "agent.detach") {
					detachLog.push(msg.agentId);
					reply(fake, msg.id, {});
					return true;
				}
			},
		});

		await client.attachAgent("node-1", "ag-1");
		await client.detachAgent("node-1", "ag-1");
		await client.attachAgent("node-1", "ag-2");
		await client.detachAgent("node-1", "ag-2");
		await client.attachAgent("node-1", "ag-1");
		await settle();
		expect(attachLog.filter((c) => c.agentId === "ag-1")).toHaveLength(1);
		expect(detachLog).toEqual([]);

		await client.detachAgent("node-1", "ag-1");
		for (let i = 3; i <= MAX_WARM_ATTACHMENTS + 2; i++) {
			await client.attachAgent("node-1", `ag-${i}`);
			if (i < MAX_WARM_ATTACHMENTS + 2) await client.detachAgent("node-1", `ag-${i}`);
		}
		await settle();
		expect(detachLog.length).toBeGreaterThanOrEqual(2);
		expect(detachLog[0]).toBe("ag-2");

		const lastId = `ag-${MAX_WARM_ATTACHMENTS + 2}`;
		await client.detachAgent("node-1", lastId, { immediate: true });
		expect(detachLog).toContain(lastId);
		expect(client.getSnapshot().nodes[0]?.agentThreads?.get(lastId)).toMatchObject({ attached: false });
		expect(client.getSnapshot().nodes[0]?.agentThreads?.get(lastId)?.entries).toHaveLength(2);
		await client.attachAgent("node-1", lastId);
		expect(attachLog.at(-1)).toEqual({ agentId: lastId, afterEntryId: `${lastId}-e2` });

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const prevDetaches = detachLog.length;
		void client.detachAgent("node-1", lastId);
		vi.advanceTimersByTime(DETACH_GRACE_MS - 100);
		expect(client.getSnapshot().nodes[0]?.agentThreads?.get(lastId)?.attached).toBe(true);
		vi.advanceTimersByTime(200);
		vi.useRealTimers();
		await settle();
		expect(detachLog.length).toBeGreaterThan(prevDetaches);
		expect(client.getSnapshot().nodes[0]?.agentThreads?.get(lastId)?.attached).toBe(false);
		expect(node.received.some((m) => m.type === "agent.detach" && m.agentId === lastId)).toBe(true);
	});

	it("enforces bounded 24-thread LRU eviction and sheds loadedEntries blobs first when exceeding 32 MiB budget", async () => {
		const total = MAX_WARM_THREADS + 4;
		const chunkText = "x".repeat(512 * 1024);
		const totalBlobBytes = 9 * 1024 * 1024;

		const { client } = await createConnectedClient({
			agents: Array.from({ length: total }, (_, i) => makeAgent(`lru-${i + 1}`)),
			onMessage: (msg, fake) => {
				if (msg.type === "agent.attach") {
					reply(fake, msg.id, attachPayload(msg.agentId, makeEntries(msg.agentId, 2)));
					return true;
				}
				if (msg.type === "agent.entry_read") {
					const take = Math.min(chunkText.length, msg.length, Math.max(0, totalBlobBytes - msg.offset));
					reply(fake, msg.id, {
						encoding: "utf8",
						data: take === chunkText.length ? chunkText : chunkText.slice(0, take),
						byteLength: take,
						eof: msg.offset + take >= totalBlobBytes,
					});
					return true;
				}
			},
		});

		const cycle = async (id: string) => {
			await client.attachAgent("node-1", id);
			await client.detachAgent("node-1", id, { immediate: true });
		};
		for (let i = 1; i <= MAX_WARM_THREADS; i++) await cycle(`lru-${i}`);
		await cycle("lru-1");
		for (let i = MAX_WARM_THREADS + 1; i <= total; i++) await cycle(`lru-${i}`);

		const threads = client.getSnapshot().nodes[0]!.agentThreads!;
		expect(threads.size).toBe(MAX_WARM_THREADS);
		expect(threads.has("lru-1")).toBe(true);
		expect(threads.has("lru-2")).toBe(false);
		expect(threads.has("lru-5")).toBe(false);
		expect(threads.has(`lru-${total}`)).toBe(true);

		await client.attachAgent("node-1", "lru-6");
		await client.readAgentEntry("node-1", "lru-6", "big-1");
		expect(Object.keys(client.getSnapshot().nodes[0]!.agentThreads!.get("lru-6")!.loadedEntries)).toEqual(["big-1"]);
		await client.detachAgent("node-1", "lru-6", { immediate: true });

		await client.attachAgent("node-1", "lru-7");
		await client.readAgentEntry("node-1", "lru-7", "big-2");
		const t6 = client.getSnapshot().nodes[0]!.agentThreads!.get("lru-6");
		expect(t6?.entries).toHaveLength(2);
		expect(t6?.loadedEntries).toEqual({});
		expect(Object.keys(client.getSnapshot().nodes[0]!.agentThreads!.get("lru-7")?.loadedEntries ?? {})).toEqual(["big-2"]);
	});

	it("deduplicates read-only hover prefetchAgent, promotes in-flight prefetch on click, and tracks hydrationState", async () => {
		const attachCalls: Array<{ agentId: string; limit?: number; reply: () => void }> = [];
		const detachLog: string[] = [];

		const { client } = await createConnectedClient({
			agents: [makeAgent("ag-hover"), makeAgent("ag-click")],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.attach") {
					attachCalls.push({
						agentId: msg.agentId,
						limit: msg.limit,
						reply: () => reply(fake, msg.id, attachPayload(msg.agentId, makeEntries(msg.agentId, 2))),
					});
					return true;
				}
				if (msg.type === "agent.detach") {
					detachLog.push(msg.agentId);
					reply(fake, msg.id, {});
					return true;
				}
			},
		});

		const [p1, p2] = [client.prefetchAgent("node-1", "ag-hover", { limit: 80 }), client.prefetchAgent("node-1", "ag-hover", { limit: 80 })];
		await settle();
		expect(attachCalls).toHaveLength(1);
		expect(attachCalls[0]!.limit).toBe(80);
		attachCalls[0]!.reply();
		await Promise.all([p1, p2]);
		await settle();

		const prefetched = client.getSnapshot().nodes[0]?.agentThreads?.get("ag-hover");
		expect(prefetched).toMatchObject({ hydrationState: "hydrated", attached: false });
		expect(prefetched?.entries).toHaveLength(2);
		expect(detachLog).toContain("ag-hover");

		await client.prefetchAgent("node-1", "ag-hover");
		expect(attachCalls).toHaveLength(1);

		attachCalls.length = 0;
		detachLog.length = 0;
		const hoverPromise = client.prefetchAgent("node-1", "ag-click", { limit: 80 });
		await settle();
		expect(attachCalls).toHaveLength(1);

		const clickPromise = client.attachAgent("node-1", "ag-click");
		expect(client.getSnapshot().nodes[0]?.agentThreads?.get("ag-click")?.hydrationState).toBe("loading");
		await settle();
		expect(attachCalls).toHaveLength(1);
		attachCalls[0]!.reply();
		await Promise.all([hoverPromise, clickPromise]);
		await settle();

		expect(client.getSnapshot().nodes[0]?.agentThreads?.get("ag-click")).toMatchObject({ hydrationState: "hydrated", attached: true });
		expect(detachLog).not.toContain("ag-click");
	});

	it("performs atomic /new & /fork session swap without flashing blank entries or sending stale afterEntryId", async () => {
		const attachCalls: Array<{ afterEntryId?: string; reply: (sessionId: string, entries: AgentAttachEntry[]) => void }> = [];
		const { node, client } = await createConnectedClient({
			agents: [makeAgent("ag-rot", { sessionId: "sess-old", leafId: "old-2" })],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.attach") {
					attachCalls.push({
						...(msg.afterEntryId ? { afterEntryId: msg.afterEntryId } : {}),
						reply: (sessionId, entries) =>
							reply(
								fake,
								msg.id,
								attachPayload("ag-rot", entries, {
									generation: 2,
									sessionId,
									agent: makeAgent("ag-rot", { sessionId, leafId: entries.at(-1)?.id ?? null, generation: 2 }),
								}),
							),
					});
					return true;
				}
			},
		});

		const initialAttach = client.attachAgent("node-1", "ag-rot");
		await settle();
		attachCalls[0]!.reply("sess-old", makeEntries("old", 2));
		await initialAttach;
		expect(
			client
				.getSnapshot()
				.nodes[0]?.agentThreads?.get("ag-rot")
				?.entries.map((e) => e.id),
		).toEqual(["old-e1", "old-e2"]);

		await node.send({ type: "agent.status", agent: makeAgent("ag-rot", { sessionId: "sess-new", leafId: "new-e1", generation: 2 }) });
		await settle();
		const midThread = client.getSnapshot().nodes[0]?.agentThreads?.get("ag-rot");
		expect(midThread?.rotating).toBe(true);
		expect(midThread?.entries.map((e) => e.id)).toEqual(["old-e1", "old-e2"]);
		expect(attachCalls).toHaveLength(2);
		expect(attachCalls[1]!.afterEntryId).toBeUndefined();

		attachCalls[1]!.reply("sess-new", makeEntries("new", 1));
		await settle();
		const finalThread = client.getSnapshot().nodes[0]?.agentThreads?.get("ag-rot");
		expect(finalThread).toMatchObject({ rotating: false, sessionId: "sess-new" });
		expect(finalThread?.entries.map((e) => e.id)).toEqual(["new-e1"]);
	});
});

describe("3-Tier Instant Slash Commands", () => {
	it("provides Tier 0 static catalogs partitioned by agent vs conversation aligned with manifest.ts", () => {
		const agentNames = new Set(BUILTIN_AGENT_SLASH_COMMANDS.map((c) => c.name));
		for (const required of [
			"compact",
			"new",
			"goal",
			"herder",
			"molt",
			"handoff",
			"agents",
			"ps",
			"scratch",
			"language",
			"memory",
			"relay",
			"fast",
			"commit",
			"review",
			"verify",
			"simplify",
			"recap",
			"deslop",
			"agents-md",
		]) {
			expect(agentNames.has(required)).toBe(true);
		}
		expect(agentNames.has("selfdrive")).toBe(false);
		expect(agentNames.has("workspace")).toBe(false);
		const convNames = new Set(BUILTIN_CONVERSATION_SLASH_COMMANDS.map((c) => c.name));
		for (const required of ["compact", "new", "molt", "handoff", "language"]) expect(convNames.has(required)).toBe(true);
		for (const codingOnly of ["goal", "herder", "agents", "ps", "scratch", "commit", "review", "verify"])
			expect(convNames.has(codingOnly)).toBe(false);
	});

	it("resolves Tier 2 live -> Tier 1 learned (sanitized localStorage SWR) -> Tier 0 builtin seamlessly", async () => {
		const learnedAgent: AgentSlashCommand[] = [
			{ name: "compact", description: "Compact", source: "builtin" },
			{ name: "council", description: "Opt-in council", source: "extension" },
		];
		const liveAgent: AgentSlashCommand[] = [
			{ name: "compact", description: "Compact", source: "builtin" },
			{ name: "custom-live", description: "Live repo prompt", source: "prompt" },
		];

		expect(resolveSlashCommands("agent", undefined, undefined)).toBe(BUILTIN_AGENT_SLASH_COMMANDS);
		expect(resolveSlashCommands("agent", [], learnedAgent)).toBe(learnedAgent);
		expect(resolveSlashCommands("agent", liveAgent, learnedAgent)).toBe(liveAgent);
		expect(resolveSlashCommands("conversation", undefined, undefined)).toBe(BUILTIN_CONVERSATION_SLASH_COMMANDS);

		const store1 = new LearnedSlashCommandsStore();
		store1.learn("node-1", "agent", [
			{ name: "/council", description: "Run\u001b[31m council", source: "extension" },
			{ name: "invalid name with spaces", description: "dropped", source: "extension" },
		]);
		expect(new LearnedSlashCommandsStore().get("node-1", "agent")).toEqual([
			{ name: "council", description: "Run council", source: "extension" },
		]);
		expect(localStorage.getItem(LEARNED_SLASH_COMMANDS_STORAGE_KEY)).toContain("council");

		localStorage.clear();
		const { client } = await createConnectedClient({
			agents: [makeAgent("ag-cmd", { kind: "agent" }), makeAgent("conv-cmd", { kind: "conversation" })],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.attach") {
					const availableCommands: AgentSlashCommand[] =
						msg.agentId === "conv-cmd"
							? [
									{ name: "compact", source: "builtin" },
									{ name: "conv-special", description: "Conversation command", source: "extension" },
								]
							: [
									{ name: "compact", source: "builtin" },
									{ name: "council", description: "Technical council", source: "extension" },
								];
					const { agent: _omit, ...base } = attachPayload(msg.agentId, [], { availableCommands });
					reply(fake, msg.id, base);
					return true;
				}
			},
		});

		expect(client.learnedCommands("node-1", "agent")).toEqual([]);
		expect(client.resolveCommands("node-1", undefined, "agent")).toBe(BUILTIN_AGENT_SLASH_COMMANDS);

		await client.attachAgent("node-1", "ag-cmd");
		await client.attachAgent("node-1", "conv-cmd");
		expect(client.learnedCommands("node-1", "agent").map((c) => c.name)).toEqual(["compact", "council"]);
		expect(client.learnedCommands("node-1", "conversation").map((c) => c.name)).toEqual(["compact", "conv-special"]);
		expect(client.resolveCommands("node-1", undefined, "agent").map((c) => c.name)).toEqual(["compact", "council"]);
		expect(client.resolveCommands("node-1", undefined, "conversation").map((c) => c.name)).toEqual(["compact", "conv-special"]);
		expect(
			client
				.getSnapshot()
				.nodes[0]?.agentThreads?.get("ag-cmd")
				?.lastKnownCommands?.map((c) => c.name),
		).toEqual(["compact", "council"]);
	});
});
