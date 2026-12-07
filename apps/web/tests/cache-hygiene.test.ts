import { cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NodeChannel } from "../src/nodes/channel";
import { DETACH_GRACE_MS, MAX_WARM_ATTACHMENTS, MAX_WARM_THREADS, NodesClient } from "../src/nodes/client";
import type { AgentAttachEntry, AgentInfo, AgentSlashCommand, ClientMessage, NodeMessage } from "../src/nodes/contract";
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
import { FakeNode, nodeCrypto, settle, socketTo } from "./support/fakeNode";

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

function makeAgent(id: string, overrides: Partial<AgentInfo> = {}): AgentInfo {
	return {
		agentId: id,
		sessionId: `sess-${id}`,
		rootSessionId: `sess-${id}`,
		name: `Agent ${id}`,
		cwd: "/home/me/pika",
		runState: "idle",
		archived: false,
		pinned: false,
		generation: 1,
		leafId: `${id}-e1`,
		pendingRequests: [],
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		...overrides,
	};
}

function makeEntries(id: string, count = 2): AgentAttachEntry[] {
	const out: AgentAttachEntry[] = [];
	for (let i = 1; i <= count; i++) {
		out.push({
			id: `${id}-e${i}`,
			parentId: i === 1 ? null : `${id}-e${i - 1}`,
			type: "message",
			message: {
				role: i % 2 === 1 ? "user" : "assistant",
				content: i % 2 === 1 ? `prompt ${i}` : [{ type: "text", text: `reply ${i}` }],
			},
		});
	}
	return out;
}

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
	const node = await FakeNode.create("node-1");
	const baseWelcome = node.welcome.bind(node);
	node.welcome = () => ({
		...baseWelcome(),
		capabilities: [...baseWelcome().capabilities, "agent", "conversation"],
	});

	node.onMessage = (msg, fake) => {
		if (options.onMessage?.(msg, fake) === true) return;
		if (msg.type === "term.list") {
			void fake.send({ type: "reply", id: msg.id, result: { terminals: [] } } as NodeMessage);
		} else if (msg.type === "agent.list") {
			void fake.send({ type: "reply", id: msg.id, result: { agents: options.agents } } as NodeMessage);
		} else if (msg.type === "agent.detach") {
			void fake.send({ type: "reply", id: msg.id, result: {} } as NodeMessage);
		}
	};

	const client = new NodesClient({
		socketUrl: "ws://pika.test/api/v1/node/connect",
		store: new MemoryKeyStore(),
		label: "Test",
		socket: { create: socketTo(node, "mac") },
		...(options.slashStorage ? { slashCommandStorage: options.slashStorage } : {}),
	});
	disposers.push(() => client.dispose());
	await client.start();
	await settle();

	node.allowed.add(client.getSnapshot().fingerprint!);
	client.pair("node-1");
	await settle();
	await client.confirmPin("node-1");
	await settle();
	return { node, client };
}

describe("SWR FileListCache, QuickOpen, & retained FileTree dir cache", () => {
	it("serves fresh hits at 0ms, revalidates stale hits in background, normalizes ~ paths, enforces 16-root LRU, and NEVER poisons cache with [] on error", async () => {
		let now = 100_000;
		const cache = new FileListCache({ now: () => now });
		let listCalls = 0;
		let failNext = false;
		let currentPaths = ["src/a.ts", "README.md"];

		const fakeFiles = {
			request: vi.fn(async (_type: string, params: { root: string }) => {
				listCalls++;
				if (failNext) throw new Error("temporary network failure");
				return { paths: [...currentPaths], truncated: false, root: params.root };
			}),
		} as unknown as NodeFiles;

		// 1. Cold fetch with `~/pika/` normalizes via expandHome -> `/home/me/pika`.
		const first = await cache.get(fakeFiles, "~/pika/", { home: "/home/me" });
		expect(first).toEqual({ root: "/home/me/pika", paths: ["src/a.ts", "README.md"], truncated: false, stale: false });
		expect(listCalls).toBe(1);

		// 2. Fresh hit (< 30s) via canonical path returns at 0ms with 0 RPCs.
		now += FILE_LIST_FRESH_TTL_MS - 1_000;
		const fresh = await cache.get(fakeFiles, "/home/me/pika", { home: "/home/me" });
		expect(fresh.stale).toBe(false);
		expect(fresh.paths).toEqual(["src/a.ts", "README.md"]);
		expect(listCalls).toBe(1);

		// 3. Stale hit (>= 30s, <= 300s) returns old paths immediately AND triggers 1 deduplicated background refresh.
		now += 5_000;
		currentPaths = ["src/a.ts", "src/b.ts", "README.md"];
		const updates: string[][] = [];
		const stale = await cache.get(fakeFiles, "/home/me/pika", {
			onUpdate: (res) => updates.push([...res.paths]),
		});
		expect(stale.stale).toBe(true);
		expect(stale.paths).toEqual(["src/a.ts", "README.md"]);
		// Second stale call while refresh is in flight deduplicates!
		await cache.get(fakeFiles, "/home/me/pika");
		expect(listCalls).toBe(2);
		await new Promise((r) => setTimeout(r, 0));
		expect(updates).toEqual([["src/a.ts", "src/b.ts", "README.md"]]);
		expect(cache.peek(fakeFiles, "/home/me/pika")?.paths).toEqual(["src/a.ts", "src/b.ts", "README.md"]);

		// 4. Stale refresh failure MUST preserve valid cached paths (NEVER poison with []) and respect 5s backoff.
		cache.markStale(fakeFiles, "/home/me/pika/src/a.ts");
		expect(cache.peek(fakeFiles, "/home/me/pika")?.stale).toBe(true);
		failNext = true;
		const staleDespiteFail = await cache.get(fakeFiles, "/home/me/pika");
		expect(staleDespiteFail.paths).toEqual(["src/a.ts", "src/b.ts", "README.md"]);
		await new Promise((r) => setTimeout(r, 0));
		expect(listCalls).toBe(3);
		// Valid paths are still intact!
		expect(cache.peek(fakeFiles, "/home/me/pika")?.paths).toEqual(["src/a.ts", "src/b.ts", "README.md"]);

		// Within 5s error backoff: does NOT hammer fs.list again.
		now += FILE_LIST_ERROR_BACKOFF_MS - 1_000;
		await cache.get(fakeFiles, "/home/me/pika");
		expect(listCalls).toBe(3);

		// After 5s error backoff: retries cleanly and succeeds!
		now += 2_000;
		failNext = false;
		currentPaths = ["src/a.ts", "src/b.ts", "src/c.ts"];
		await cache.get(fakeFiles, "/home/me/pika");
		await new Promise((r) => setTimeout(r, 0));
		expect(listCalls).toBe(4);
		expect(cache.peek(fakeFiles, "/home/me/pika")?.paths).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);

		// 5. Cold error NEVER caches [] in peek() and retries cleanly after 5s backoff.
		failNext = true;
		await expect(cache.get(fakeFiles, "/cold-err")).rejects.toThrow("temporary network failure");
		expect(cache.peek(fakeFiles, "/cold-err")).toBeUndefined();
		const callsAfterColdErr = listCalls;
		// Within backoff -> immediate rejection, 0 extra RPCs.
		await expect(cache.get(fakeFiles, "/cold-err")).rejects.toThrow("temporary network failure");
		expect(listCalls).toBe(callsAfterColdErr);
		// After backoff -> retries and succeeds!
		now += FILE_LIST_ERROR_BACKOFF_MS + 1;
		failNext = false;
		const recovered = await cache.get(fakeFiles, "/cold-err");
		expect(recovered.paths).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);

		// 6. Beyond STALE_TTL_MS (300s), entry is no longer returned by peek() and refetches.
		now += FILE_LIST_STALE_TTL_MS + 1;
		expect(cache.peek(fakeFiles, "/cold-err")).toBeUndefined();

		// 7. Bounded LRU (MAX_ROOTS = 16).
		const lruCache = new FileListCache({ now: () => now });
		for (let i = 0; i < FILE_LIST_MAX_ROOTS + 3; i++) {
			await lruCache.get(fakeFiles, `/root-${i}`);
		}
		expect(lruCache.size(fakeFiles)).toBe(FILE_LIST_MAX_ROOTS);
		expect(lruCache.peek(fakeFiles, "/root-0")).toBeUndefined();
		expect(lruCache.peek(fakeFiles, `/root-${FILE_LIST_MAX_ROOTS + 2}`)).toBeDefined();
	});

	it("opens QuickOpen at 0ms when FileListCache is warm and refreshes cleanly when stale", async () => {
		const { files, fs, node } = await createFakeFiles("node-qo");
		fs.put("/home/me/pika/src/index.ts", "export {};", { silent: true });
		fs.put("/home/me/pika/src/app.tsx", "export {};", { silent: true });

		const cache = new FileListCache();

		// First open: cold -> 1 fs.list RPC.
		const first = render(
			createElement(QuickOpen, { files, root: "/home/me/pika", home: "/home/me", cache, onPick: () => {}, onClose: () => {} }),
		);
		await screen.findByText("app.tsx");
		expect(node.received.filter((m) => m.type === "fs.list")).toHaveLength(1);
		first.unmount();

		// Second open while fresh -> renders synchronously at 0ms with 0 extra fs.list RPCs!
		const second = render(
			createElement(QuickOpen, { files, root: "/home/me/pika", home: "/home/me", cache, onPick: () => {}, onClose: () => {} }),
		);
		expect(screen.getByText("app.tsx")).toBeTruthy();
		expect(screen.queryByText("Listing files…")).toBeNull();
		await settle();
		expect(node.received.filter((m) => m.type === "fs.list")).toHaveLength(1);
		second.unmount();

		// Mark stale + add a new file -> renders warm list at 0ms AND updates silently once SWR refresh finishes.
		fs.put("/home/me/pika/src/fresh.ts", "export {};", { silent: true });
		cache.markStale(files, "/home/me/pika");
		render(createElement(QuickOpen, { files, root: "/home/me/pika", home: "/home/me", cache, onPick: () => {}, onClose: () => {} }));
		expect(screen.getByText("app.tsx")).toBeTruthy();
		await screen.findByText("fresh.ts");
		expect(node.received.filter((m) => m.type === "fs.list")).toHaveLength(2);
	});

	it("marks sharedFileListCache stale on fs.changed, write/edit/bash tool_execution_end, and turn_end (not read)", async () => {
		const { node, client } = await createConnectedClient({
			agents: [makeAgent("ag-fs", { cwd: "/home/me/pika" })],
			onMessage: (msg, fake) => {
				if (msg.type === "fs.list") {
					void fake.send({
						type: "reply",
						id: msg.id,
						result: { paths: ["a.ts"], truncated: false },
					} as NodeMessage);
					return true;
				}
			},
		});
		const files = client.files("node-1")!;
		await sharedFileListCache.get(files, "/home/me/pika");
		expect(sharedFileListCache.peek(files, "/home/me/pika")?.stale).toBe(false);

		// Read-only tool does NOT mark stale.
		await node.send({
			type: "agent.event",
			agentId: "ag-fs",
			generation: 1,
			seq: 1,
			event: { type: "tool_execution_end", agentId: "ag-fs", toolName: "read" },
		});
		await settle();
		expect(sharedFileListCache.peek(files, "/home/me/pika")?.stale).toBe(false);

		// Mutating tool (`edit`) marks stale without root re-render.
		let rootEmits = 0;
		const unsub = client.subscribe(() => rootEmits++);
		await node.send({
			type: "agent.event",
			agentId: "ag-fs",
			generation: 1,
			seq: 2,
			event: { type: "tool_execution_end", agentId: "ag-fs", toolName: "edit" },
		});
		await settle();
		unsub();
		expect(sharedFileListCache.peek(files, "/home/me/pika")?.stale).toBe(true);
		expect(rootEmits).toBe(0);

		// Re-freshen, then verify `turn_end` marks stale.
		await sharedFileListCache.get(files, "/home/me/pika", { forceRefresh: true });
		expect(sharedFileListCache.peek(files, "/home/me/pika")?.stale).toBe(false);
		await node.send({
			type: "agent.event",
			agentId: "ag-fs",
			generation: 1,
			seq: 3,
			event: { type: "turn_end", agentId: "ag-fs" },
		});
		await settle();
		expect(sharedFileListCache.peek(files, "/home/me/pika")?.stale).toBe(true);

		// Re-freshen, then verify `fs.changed` marks stale.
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

		tree.expand("/repo/src");
		await settle();
		expect(
			tree
				.getSnapshot()
				.dirs.get("/repo/src")
				?.entries.map((e) => e.name),
		).toEqual(["a.ts"]);

		// Collapse: removed from active `dirs` and unwatched, but retained in cache!
		tree.collapse("/repo/src");
		await settle();
		expect(tree.getSnapshot().dirs.has("/repo/src")).toBe(false);
		expect(tree.hasCached("/repo/src")).toBe(true);

		// Add a file silently while collapsed, then re-expand -> 0ms synchronous `status: "ready"` with cached entries,
		// followed by silent background revalidation picking up the new file without ever flashing "loading"!
		fs.put("/repo/src/b.ts", "b", { silent: true });
		tree.expand("/repo/src");
		const syncView = tree.getSnapshot().dirs.get("/repo/src");
		expect(syncView?.status).toBe("ready");
		expect(syncView?.entries.map((e) => e.name)).toEqual(["a.ts"]);

		await settle();
		expect(
			tree
				.getSnapshot()
				.dirs.get("/repo/src")
				?.entries.map((e) => e.name),
		).toEqual(["a.ts", "b.ts"]);

		// Collapse again, then trigger `fs.changed` on watched parent `/repo` -> invalidates collapsed descendant cache!
		tree.collapse("/repo/src");
		await settle();
		expect(tree.hasCached("/repo/src")).toBe(true);
		fs.put("/repo/new-root-file.ts", "x");
		await settle();
		expect(tree.hasCached("/repo/src")).toBe(false);

		// Re-expanding after invalidation starts in "loading" until fresh readDir resolves.
		tree.expand("/repo/src");
		expect(tree.getSnapshot().dirs.get("/repo/src")?.status).toBe("loading");
		await settle();
		expect(tree.getSnapshot().dirs.get("/repo/src")?.status).toBe("ready");
	});
});

describe("Grace-Delayed Detach, 24-Thread LRU, Hover Prefetch, & Atomic Rotation", () => {
	it("keeps attachments warm for 15s (0 re-attach on A -> B -> A), enforces MAX_WARM_ATTACHMENTS = 6, and detaches after grace expiry", async () => {
		const agentIds = Array.from({ length: MAX_WARM_ATTACHMENTS + 2 }, (_, i) => `ag-${i + 1}`);
		const agents = agentIds.map((id) => makeAgent(id));
		const attachLog: Array<{ agentId: string; afterEntryId?: string }> = [];
		const detachLog: string[] = [];

		const { node, client } = await createConnectedClient({
			agents,
			onMessage: (msg, fake) => {
				if (msg.type === "agent.attach") {
					attachLog.push({
						agentId: msg.agentId,
						...(msg.afterEntryId ? { afterEntryId: msg.afterEntryId } : {}),
					});
					const entries = makeEntries(msg.agentId, 2);
					const slice = msg.afterEntryId ? [] : entries;
					void fake.send({
						type: "reply",
						id: msg.id,
						result: {
							generation: 1,
							sessionId: `sess-${msg.agentId}`,
							leafId: entries.at(-1)!.id,
							entries: slice,
							hasMoreBefore: false,
							resync: false,
							runState: "idle",
							pendingRequests: [],
							agent: makeAgent(msg.agentId, { leafId: entries.at(-1)!.id }),
						},
					} as NodeMessage);
					return true;
				}
				if (msg.type === "agent.detach") {
					detachLog.push(msg.agentId);
					void fake.send({ type: "reply", id: msg.id, result: {} } as NodeMessage);
					return true;
				}
			},
		});

		// Attach A, switch to B (detaching A into 15s grace window), switch back to A -> 0 detach & 0 re-attach for A!
		await client.attachAgent("node-1", "ag-1");
		await client.detachAgent("node-1", "ag-1");
		await client.attachAgent("node-1", "ag-2");
		await client.detachAgent("node-1", "ag-2");
		await client.attachAgent("node-1", "ag-1");
		await settle();

		expect(attachLog.filter((c) => c.agentId === "ag-1")).toHaveLength(1);
		expect(detachLog).toEqual([]);

		// Switch across 7 more agents rapidly -> MAX_WARM_ATTACHMENTS (6) evicts oldest grace-pending attachment immediately!
		await client.detachAgent("node-1", "ag-1");
		for (let i = 3; i <= MAX_WARM_ATTACHMENTS + 2; i++) {
			await client.attachAgent("node-1", `ag-${i}`);
			if (i < MAX_WARM_ATTACHMENTS + 2) {
				await client.detachAgent("node-1", `ag-${i}`);
			}
		}
		await settle();
		expect(detachLog.length).toBeGreaterThanOrEqual(2);
		expect(detachLog[0]).toBe("ag-2"); // ag-2 was scheduled for grace detach before ag-1's second detach.

		// Immediate detach option detaches right away on the wire.
		const lastId = `ag-${MAX_WARM_ATTACHMENTS + 2}`;
		await client.detachAgent("node-1", lastId, { immediate: true });
		expect(detachLog).toContain(lastId);
		expect(client.getSnapshot().nodes[0]?.agentThreads?.get(lastId)?.attached).toBe(false);
		// Entries remain cached in LRU so revisit uses incremental `afterEntryId`!
		expect(client.getSnapshot().nodes[0]?.agentThreads?.get(lastId)?.entries).toHaveLength(2);
		await client.attachAgent("node-1", lastId);
		expect(attachLog.at(-1)).toEqual({ agentId: lastId, afterEntryId: `${lastId}-e2` });

		// Verify 15s grace timer actually commits wire detach when elapsed (using fake timers on setTimeout only).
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
		const agents = Array.from({ length: total }, (_, i) => makeAgent(`lru-${i + 1}`));
		const chunkText = "x".repeat(512 * 1024); // 512 KiB per protocol chunk (under 1 MiB record limit)
		const totalBlobBytes = 9 * 1024 * 1024; // 9 MiB UTF-8 (~18 MiB UTF-16) across 18 chunks

		const { client } = await createConnectedClient({
			agents,
			onMessage: (msg, fake) => {
				if (msg.type === "agent.attach") {
					const entries = makeEntries(msg.agentId, 2);
					void fake.send({
						type: "reply",
						id: msg.id,
						result: {
							generation: 1,
							sessionId: `sess-${msg.agentId}`,
							leafId: entries.at(-1)!.id,
							entries,
							hasMoreBefore: false,
							resync: false,
							runState: "idle",
							pendingRequests: [],
							agent: makeAgent(msg.agentId),
						},
					} as NodeMessage);
					return true;
				}
				if (msg.type === "agent.entry_read") {
					const remaining = Math.max(0, totalBlobBytes - msg.offset);
					const take = Math.min(chunkText.length, msg.length, remaining);
					const data = take === chunkText.length ? chunkText : chunkText.slice(0, take);
					const eof = msg.offset + take >= totalBlobBytes;
					void fake.send({
						type: "reply",
						id: msg.id,
						result: { encoding: "utf8", data, byteLength: take, eof },
					} as NodeMessage);
					return true;
				}
			},
		});

		// Hydrate and immediately detach 28 threads; touch lru-1 before overflow so lru-2..lru-5 are evicted instead.
		for (let i = 1; i <= MAX_WARM_THREADS; i++) {
			await client.attachAgent("node-1", `lru-${i}`);
			await client.detachAgent("node-1", `lru-${i}`, { immediate: true });
		}
		// Re-touch lru-1 so it becomes MRU.
		await client.attachAgent("node-1", "lru-1");
		await client.detachAgent("node-1", "lru-1", { immediate: true });

		for (let i = MAX_WARM_THREADS + 1; i <= total; i++) {
			await client.attachAgent("node-1", `lru-${i}`);
			await client.detachAgent("node-1", `lru-${i}`, { immediate: true });
		}

		const threads = client.getSnapshot().nodes[0]!.agentThreads!;
		expect(threads.size).toBe(MAX_WARM_THREADS);
		expect(threads.has("lru-1")).toBe(true); // MRU survived!
		expect(threads.has("lru-2")).toBe(false); // Oldest evicted!
		expect(threads.has("lru-5")).toBe(false);
		expect(threads.has(`lru-${total}`)).toBe(true);

		// Memory budget (~32 MiB): load ~18 MiB blob on lru-6 (then detach) and ~18 MiB blob on lru-7 (foreground)
		// -> lru-6's `loadedEntries` blob is shed FIRST while its `entries` remain intact!
		await client.attachAgent("node-1", "lru-6");
		await client.readAgentEntry("node-1", "lru-6", "big-1");
		expect(Object.keys(client.getSnapshot().nodes[0]!.agentThreads!.get("lru-6")!.loadedEntries)).toEqual(["big-1"]);
		await client.detachAgent("node-1", "lru-6", { immediate: true });

		await client.attachAgent("node-1", "lru-7");
		await client.readAgentEntry("node-1", "lru-7", "big-2");
		const t6 = client.getSnapshot().nodes[0]!.agentThreads!.get("lru-6");
		const t7 = client.getSnapshot().nodes[0]!.agentThreads!.get("lru-7");
		expect(t6).toBeDefined();
		expect(t6?.entries).toHaveLength(2);
		expect(t6?.loadedEntries).toEqual({});
		expect(Object.keys(t7?.loadedEntries ?? {})).toEqual(["big-2"]);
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
						reply: () => {
							const entries = makeEntries(msg.agentId, 2);
							void fake.send({
								type: "reply",
								id: msg.id,
								result: {
									generation: 1,
									sessionId: `sess-${msg.agentId}`,
									leafId: entries.at(-1)!.id,
									entries,
									hasMoreBefore: false,
									resync: false,
									runState: "idle",
									pendingRequests: [],
									agent: makeAgent(msg.agentId),
								},
							} as NodeMessage);
						},
					});
					return true;
				}
				if (msg.type === "agent.detach") {
					detachLog.push(msg.agentId);
					void fake.send({ type: "reply", id: msg.id, result: {} } as NodeMessage);
					return true;
				}
			},
		});

		// 1. Concurrent prefetchAgent calls deduplicate to 1 disk-only attach and detach afterward (no subscription leak).
		const p1 = client.prefetchAgent("node-1", "ag-hover", { limit: 80 });
		const p2 = client.prefetchAgent("node-1", "ag-hover", { limit: 80 });
		await settle();
		expect(attachCalls).toHaveLength(1);
		expect(attachCalls[0]!.limit).toBe(80);
		attachCalls[0]!.reply();
		await Promise.all([p1, p2]);
		await settle();

		const prefetched = client.getSnapshot().nodes[0]?.agentThreads?.get("ag-hover");
		expect(prefetched?.hydrationState).toBe("hydrated");
		expect(prefetched?.attached).toBe(false);
		expect(prefetched?.entries).toHaveLength(2);
		expect(detachLog).toContain("ag-hover");

		// Already hydrated -> subsequent prefetchAgent is a 0-RPC no-op!
		await client.prefetchAgent("node-1", "ag-hover");
		expect(attachCalls).toHaveLength(1);

		// 2. Clicking a thread while prefetchAgent is in flight promotes it with 0 duplicate attach RPCs & keeps attached!
		attachCalls.length = 0;
		detachLog.length = 0;
		const hoverPromise = client.prefetchAgent("node-1", "ag-click", { limit: 80 });
		await settle();
		expect(attachCalls).toHaveLength(1);

		const clickPromise = client.attachAgent("node-1", "ag-click");
		expect(client.getSnapshot().nodes[0]?.agentThreads?.get("ag-click")?.hydrationState).toBe("loading");
		await settle();
		// Still only 1 RPC!
		expect(attachCalls).toHaveLength(1);
		attachCalls[0]!.reply();
		await Promise.all([hoverPromise, clickPromise]);
		await settle();

		const clicked = client.getSnapshot().nodes[0]?.agentThreads?.get("ag-click");
		expect(clicked?.hydrationState).toBe("hydrated");
		expect(clicked?.attached).toBe(true);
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
						reply: (sessionId, entries) => {
							void fake.send({
								type: "reply",
								id: msg.id,
								result: {
									generation: 2,
									sessionId,
									leafId: entries.at(-1)?.id ?? null,
									entries,
									hasMoreBefore: false,
									resync: false,
									runState: "idle",
									pendingRequests: [],
									agent: makeAgent("ag-rot", { sessionId, leafId: entries.at(-1)?.id ?? null, generation: 2 }),
								},
							} as NodeMessage);
						},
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

		// Server rotates sessionId (as on `/new` or `/fork`).
		await node.send({
			type: "agent.status",
			agent: makeAgent("ag-rot", { sessionId: "sess-new", leafId: "new-e1", generation: 2 }),
		});
		await settle();

		// While fresh attach is in flight: `rotating === true`, OLD entries stay visible (0 blank flash!),
		// AND the rotation attach does NOT send stale `afterEntryId: "old-e2"`!
		const midThread = client.getSnapshot().nodes[0]?.agentThreads?.get("ag-rot");
		expect(midThread?.rotating).toBe(true);
		expect(midThread?.entries.map((e) => e.id)).toEqual(["old-e1", "old-e2"]);
		expect(attachCalls).toHaveLength(2);
		expect(attachCalls[1]!.afterEntryId).toBeUndefined();

		// Fresh attach resolves -> atomic swap to new entries and `rotating: false`!
		attachCalls[1]!.reply("sess-new", makeEntries("new", 1));
		await settle();
		const finalThread = client.getSnapshot().nodes[0]?.agentThreads?.get("ag-rot");
		expect(finalThread?.rotating).toBe(false);
		expect(finalThread?.sessionId).toBe("sess-new");
		expect(finalThread?.entries.map((e) => e.id)).toEqual(["new-e1"]);
	});
});

describe("3-Tier Instant Slash Commands", () => {
	it("provides Tier 0 static catalogs partitioned by agent vs conversation aligned with manifest.ts", () => {
		const agentNames = new Set(BUILTIN_AGENT_SLASH_COMMANDS.map((c) => c.name));
		for (const required of [
			"compact",
			"new",
			"selfdrive",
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
			"workspace",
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

		const convNames = new Set(BUILTIN_CONVERSATION_SLASH_COMMANDS.map((c) => c.name));
		for (const required of ["compact", "new", "molt", "handoff", "language"]) {
			expect(convNames.has(required)).toBe(true);
		}
		for (const codingOnly of ["selfdrive", "goal", "herder", "agents", "ps", "scratch", "commit", "review", "verify"]) {
			expect(convNames.has(codingOnly)).toBe(false);
		}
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

		// Tier 0 -> Tier 1 -> Tier 2 precedence.
		expect(resolveSlashCommands("agent", undefined, undefined)).toBe(BUILTIN_AGENT_SLASH_COMMANDS);
		expect(resolveSlashCommands("agent", [], learnedAgent)).toBe(learnedAgent);
		expect(resolveSlashCommands("agent", liveAgent, learnedAgent)).toBe(liveAgent);
		expect(resolveSlashCommands("conversation", undefined, undefined)).toBe(BUILTIN_CONVERSATION_SLASH_COMMANDS);

		// LearnedSlashCommandsStore sanitizes untrusted/control-char entries and persists across instances.
		const store1 = new LearnedSlashCommandsStore();
		store1.learn("node-1", "agent", [
			{ name: "/council", description: "Run\u001b[31m council", source: "extension" },
			{ name: "invalid name with spaces", description: "dropped", source: "extension" },
		]);
		const store2 = new LearnedSlashCommandsStore();
		expect(store2.get("node-1", "agent")).toEqual([{ name: "council", description: "Run council", source: "extension" }]);
		expect(localStorage.getItem(LEARNED_SLASH_COMMANDS_STORAGE_KEY)).toContain("council");

		// NodesClient learns per-(node, kind) from agent.attach and exposes via `learnedCommands` & `resolveCommands`.
		localStorage.clear();
		const { client } = await createConnectedClient({
			agents: [makeAgent("ag-cmd", { kind: "agent" }), makeAgent("conv-cmd", { kind: "conversation" })],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.attach") {
					const cmds: AgentSlashCommand[] =
						msg.agentId === "conv-cmd"
							? [
									{ name: "compact", source: "builtin" },
									{ name: "conv-special", description: "Conversation command", source: "extension" },
								]
							: [
									{ name: "compact", source: "builtin" },
									{ name: "council", description: "Technical council", source: "extension" },
								];
					void fake.send({
						type: "reply",
						id: msg.id,
						result: {
							generation: 1,
							sessionId: `sess-${msg.agentId}`,
							leafId: null,
							entries: [],
							hasMoreBefore: false,
							resync: false,
							runState: "idle",
							pendingRequests: [],
							availableCommands: cmds,
						},
					} as NodeMessage);
					return true;
				}
			},
		});

		// Before attach: Tier 0 fallback at 0ms.
		expect(client.learnedCommands("node-1", "agent")).toEqual([]);
		expect(client.resolveCommands("node-1", undefined, "agent")).toBe(BUILTIN_AGENT_SLASH_COMMANDS);

		// After attach: learned per kind and persisted in localStorage!
		await client.attachAgent("node-1", "ag-cmd");
		await client.attachAgent("node-1", "conv-cmd");
		expect(client.learnedCommands("node-1", "agent").map((c) => c.name)).toEqual(["compact", "council"]);
		expect(client.learnedCommands("node-1", "conversation").map((c) => c.name)).toEqual(["compact", "conv-special"]);
		// Draft (agentId = undefined) now receives Tier 1 learned commands at 0ms!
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
