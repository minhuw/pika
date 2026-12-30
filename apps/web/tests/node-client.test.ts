import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agentLabel, compareCheckouts, NodesClient } from "../src/nodes/client";
import {
	type AgentInfo,
	type Body,
	type Checkout,
	type ClientMessage,
	type NodeMessage,
	type TerminalInfo,
	toBase64Url,
} from "../src/nodes/contract";
import { MemoryKeyStore } from "../src/nodes/identity";
import type { WebSocketLike } from "../src/nodes/socket";
import { gitCheckout, worktree } from "./support/checkouts";
import { FakeNode, nodeCrypto, settle } from "./support/fakeNode";
import { makeAgent, makeTerminal, reply, replyError } from "./support/workspace";

beforeAll(() => void vi.stubGlobal("crypto", nodeCrypto));

const shell = makeTerminal("t1", { title: "bash", cwd: "/home/me", pid: 7, createdAt: 1 });
const routes = new Map<string, { send(body: Body): void; close(code: string): void }>();

/** In-memory pika server: one browser socket routing channels to fake nodes verbatim. */
function createServer() {
	const server = {
		nodes: new Map<string, FakeNode>(),
		toServer: [] as Record<string, unknown>[],
		socket: undefined as (WebSocketLike & { emit(frame: object): void }) | undefined,
		online: true,
		channels: 0,
		nodeList: (): Record<string, unknown>[] => [...server.nodes.values()].map((n) => ({ id: n.id, name: "node01", online: server.online })),
		create: (): WebSocketLike => {
			const emit = (frame: object) => {
				const data = JSON.stringify(frame);
				queueMicrotask(() => sock.onmessage?.(new MessageEvent("message", { data })));
			};
			const sock: WebSocketLike & { emit(frame: object): void } = {
				readyState: 0,
				onopen: null,
				onmessage: null,
				onclose: null,
				onerror: null,
				emit,
				send: (text: string) => {
					const f = JSON.parse(text) as { type: string; ref?: string; node?: string; channel?: string; body?: Body; code?: string };
					server.toServer.push(f);
					if (f.type === "open") {
						const node = server.nodes.get(f.node!);
						if (!node) return emit({ type: "refused", ref: f.ref, code: "unknown_node" });
						const channel = `ch${++server.channels}`;
						const route = node.route(channel);
						route.onFrame = (body) => emit({ type: "frame", channel, body });
						route.onClose = (code) => emit({ type: "close", channel, code });
						routes.set(channel, route);
						emit({ type: "opened", ref: f.ref, channel, node: node.id });
					} else if (f.type === "frame") routes.get(f.channel!)?.send(f.body!);
					else if (f.type === "close") routes.get(f.channel!)?.close(f.code!);
				},
				close: () => void ((sock as { readyState: number }).readyState = 3),
			};
			queueMicrotask(() => {
				(sock as { readyState: number }).readyState = 1;
				sock.onopen?.(new Event("open"));
				emit({
					type: "welcome",
					serverVersion: "0.9.0",
					transportVersion: 2,
					limits: { heartbeatSeconds: 20, maxFrameBytes: 2 << 20, maxChannels: 16 },
				});
				emit({ type: "nodes", items: server.nodeList() });
			});
			return (server.socket = sock);
		},
	};
	return server;
}

let client: NodesClient | undefined;
afterEach(() => {
	client?.dispose();
	routes.clear();
});

async function pairNode(node: FakeNode, c: NodesClient, id = "node-1") {
	node.allowed.add(c.getSnapshot().fingerprint!);
	c.pair(id);
	await settle();
	await c.confirmPin(id);
	await settle();
}

async function setup(
	opts: {
		node?: FakeNode;
		store?: MemoryKeyStore;
		caps?: string[];
		terminals?: TerminalInfo[];
		agents?: AgentInfo[];
		pair?: boolean;
		onMessage?: (msg: ClientMessage, fake: FakeNode) => void;
		nodeList?: (server: ReturnType<typeof createServer>, node: FakeNode) => Record<string, unknown>[];
		clientOpts?: Partial<ConstructorParameters<typeof NodesClient>[0]>;
	} = {},
) {
	const server = createServer();
	const node = opts.node ?? (await FakeNode.create("node-1"));
	if (opts.caps?.length) {
		const baseWelcome = node.welcome.bind(node);
		node.welcome = () => ({ ...baseWelcome(), capabilities: [...baseWelcome().capabilities, ...opts.caps!] });
	}
	if (!opts.node || opts.terminals || opts.agents || opts.onMessage) {
		const terminals = opts.terminals ?? (opts.agents ? [] : [shell]);
		node.onMessage = (msg, fake) => {
			opts.onMessage?.(msg, fake);
			if (!("id" in msg)) return;
			if (msg.type === "term.list") reply(fake, msg.id, { terminals });
			if (msg.type === "agent.list" && opts.agents) reply(fake, msg.id, { agents: opts.agents });
		};
	}
	server.nodes.set(node.id, node);
	if (opts.nodeList) server.nodeList = () => opts.nodeList!(server, node);
	const store = opts.store ?? new MemoryKeyStore();
	client = new NodesClient({
		socketUrl: "ws://pika.test/api/v1/node/connect",
		store,
		label: "Test",
		socket: { create: server.create },
		...opts.clientOpts,
	});
	await client.start();
	await settle();
	if (opts.pair) await pairNode(node, client, node.id);
	const send = async (msg: NodeMessage, rounds?: number) => {
		await node.send(msg);
		await settle(rounds);
	};
	return { server, node, store, client, send };
}

const setupAgent = (agents: AgentInfo[], onMessage: (msg: ClientMessage, fake: FakeNode) => void, caps = ["agent"]) =>
	setup({ caps, agents, pair: true, onMessage });

const node0 = (c: NodesClient) => c.getSnapshot().nodes[0]!;
const link = (c: NodesClient) => node0(c).link;
const agentOf = (c: NodesClient, id?: string) => (id ? node0(c).agents?.find((a) => a.agentId === id) : node0(c).agents?.[0]);
const threadOf = (c: NodesClient, id: string) => node0(c).agentThreads?.get(id);
const attachReply = (agent: AgentInfo, entries: unknown[], extra: Record<string, unknown> = {}) => ({
	generation: 1,
	sessionId: agent.sessionId,
	leafId: (entries.at(-1) as { id?: string } | undefined)?.id ?? null,
	entries,
	hasMoreBefore: false,
	resync: false,
	runState: agent.runState,
	pendingRequests: [],
	agent,
	...extra,
});

describe("Deck client", () => {
	it("lists nodes and opens no channel to an unpinned node on its own", async () => {
		const { server, client: c } = await setup();
		expect(c.getSnapshot()).toMatchObject({ status: "open", nodes: [{ info: { id: "node-1", online: true }, link: { kind: "idle" } }] });
		expect(c.getSnapshot().fingerprint).toMatch(/^[0-9a-f]{64}$/);
		expect(server.toServer).toEqual([]);
	});

	it("shows a node's changed document permission although nothing else about the node changed", async () => {
		const { server, client } = await setup({ nodeList: () => [{ id: "node-1", name: "mac", online: false, documentAccess: false }] });
		expect(node0(client).info.documentAccess).toBe(false);
		server.socket!.onmessage?.({
			data: JSON.stringify({ type: "nodes", items: [{ id: "node-1", name: "mac", online: false, documentAccess: true }] }),
		} as MessageEvent);
		expect(node0(client).info.documentAccess).toBe(true);
	});

	it("enrols, confirms, pins, and then talks to the node on a new channel", async () => {
		const { server, node, store, client: c } = await setup();
		const fp = c.getSnapshot().fingerprint!;
		c.pair("node-1");
		await settle();
		expect(link(c)).toEqual({ kind: "enrol", clientFingerprint: fp, nodeFingerprint: node.identity.fingerprint });
		expect(node.pendingEnrolments).toEqual([fp]);

		node.allowed.add(fp);
		c.pair("node-1");
		await settle();
		expect(link(c)).toMatchObject({ kind: "confirm", nodeFingerprint: node.identity.fingerprint });
		expect(node.received).toEqual([]);

		await c.confirmPin("node-1");
		await settle();
		expect(link(c).kind).toBe("ready");
		expect((await store.pins()).map((p) => [p.node, p.fingerprint])).toEqual([["node-1", node.identity.fingerprint]]);
		expect(node0(c).terminals).toEqual([shell]);
		expect(node.received.map((m) => m.type)).toEqual(["term.list", "checkouts.list"]);
		expect(server.channels).toBe(3); // enrolment, confirmation, pinned
	});

	it("reconnects a pinned node by itself, and applies terminal updates in place", async () => {
		const { node, store, client: first } = await setup({ pair: true });
		first.dispose();
		const { client: c, send } = await setup({ node, store, terminals: [shell, { ...shell, terminalId: "t2", title: "pi" }] });
		expect(link(c).kind).toBe("ready");
		await send({ type: "term.title", terminalId: "t2", title: "updated" });
		expect(node0(c).terminals.map((t) => [t.terminalId, t.title])).toEqual([
			["t1", shell.title],
			["t2", "updated"],
		]);
	});

	it("lists terminals once per channel and then follows term.created and term.removed", async () => {
		const other = { ...shell, terminalId: "t2", title: "pi", createdAt: 2 };
		const {
			node,
			client: c,
			send,
		} = await setup({
			pair: true,
			onMessage: (m, fake) => {
				if (m.type === "term.create")
					void fake
						.send({ type: "reply", id: m.id, result: { terminal: other } })
						.then(() => fake.send({ type: "term.created", terminal: other }));
				else if (m.type === "term.kill") reply(fake, m.id, {});
			},
		});
		const ids = () => node0(c).terminals.map((t) => t.terminalId);
		expect(ids()).toEqual(["t1"]);

		await send({ type: "term.created", terminal: { ...shell, terminalId: "t3", title: "x\u001b[31my", createdAt: 3 } });
		expect(ids()).toEqual(["t3", "t1"]);
		expect(node0(c).terminals[0]!.title).not.toContain("\u001b");

		await c.createTerminal("node-1", { cols: 80, rows: 24 });
		await settle();
		expect(ids()).toEqual(["t2", "t3", "t1"]);

		await c.killTerminal("node-1", "t3");
		await send({ type: "term.removed", terminalId: "t3" });
		expect(ids()).toEqual(["t2", "t1"]);

		await send({ type: "term.title", terminalId: "t9", title: "ghost" });
		expect(ids()).toEqual(["t2", "t1"]);
		expect(node.received.filter((m) => m.type === "term.list")).toHaveLength(1);
	});

	it("reads the daemon's capabilities, follows term.renamed, and sends renames", async () => {
		const {
			node,
			client: c,
			send,
		} = await setup({
			caps: ["bots", "rtc"],
			onMessage: (m, fake) => void (m.type === "term.rename" && reply(fake, m.id, { terminal: { ...shell, label: "Built" } })),
		});
		expect(c.capabilities("node-1").size).toBe(0);
		await pairNode(node, c);
		expect(c.capabilities("node-1").has("bots")).toBe(true);
		expect(c.capabilities("node-1").has("browser")).toBe(false);
		const first = () => node0(c).terminals[0]!;

		await c.renameTerminal("node-1", "t1", "Built");
		expect(node.received.find((m) => m.type === "term.rename")).toMatchObject({ terminalId: "t1", label: "Built" });
		expect(first().label).toBe("Built");
		await send({ type: "term.renamed", terminalId: "t1", label: "Other" });
		expect(first().label).toBe("Other");
		await send({ type: "term.renamed", terminalId: "t1", label: null });
		expect(first()).not.toHaveProperty("label");
	});

	it("gives each ready channel its own file layer, and passes node events to listeners", async () => {
		const { node, client: c } = await setup();
		expect(c.files("node-1")).toBeUndefined();
		await pairNode(node, c);
		const files = c.files("node-1")!;
		expect(files).toBeDefined();
		expect(c.files("node-1")).toBe(files);

		const seen: string[] = [];
		const stop = c.onEvent((id, e) => seen.push(`${id}:${e.type}`));
		await node.send({ type: "term.resized", terminalId: "t1", cols: 100, rows: 30, owned: true });
		await node.send({ type: "term.title", terminalId: "t1", title: "updated" });
		await settle();
		expect(seen).toEqual(["node-1:term.resized", "node-1:term.title"]);
		stop();

		node.closeChannel("node_offline");
		await settle(40);
		expect(link(c).kind).toBe("ready");
		expect(c.files("node-1")).toBeDefined();
		expect(c.files("node-1")).not.toBe(files);
		expect(c.files("node-1")!.channel).toBe(c.channel("node-1"));
	});

	it("lists the node's checkouts, follows checkouts.changed and term.placed, and keeps the list in step with its edits", async () => {
		const repo = gitCheckout("a", "/home/me/repo");
		const zed = gitCheckout("b", "/home/me/Zed");
		const fix = worktree("/home/me/repo-fix", "fix");
		const withFix: Checkout = { ...repo, worktrees: [...repo.worktrees, fix] };
		const setupTerminal = {
			...shell,
			terminalId: "t9",
			argv: ["sh", "-c", "npm ci"],
			cwd: fix.path,
			checkoutId: repo.id,
			worktreePath: fix.path,
		};
		const responses: Record<string, object> = {
			"checkouts.list": { checkouts: [zed, repo], truncated: false },
			"worktree.create": { checkout: withFix, worktree: fix, setupTerminal },
			"worktree.remove": { checkout: repo, branch: { name: "fix", deleted: false, message: "not fully merged" } },
			"checkout.hide": {},
			"checkout.unhide": { checkout: zed },
			"checkout.update": { checkout: { ...repo, name: "Atlas", named: true } },
		};
		const {
			node,
			client: c,
			send,
		} = await setup({
			caps: ["checkouts"],
			pair: true,
			onMessage: (m, fake) => void ("id" in m && responses[m.type] && reply(fake, m.id, responses[m.type])),
		});
		const view = () => node0(c);
		expect(view().checkouts!.map((x) => x.id)).toEqual([zed.id, repo.id]);
		expect(view().checkoutsTruncated).toBe(false);
		expect(node.received.filter((m) => m.type === "checkouts.list")).toHaveLength(1);

		await node.send({ type: "checkouts.changed", checkouts: [repo], truncated: true });
		await send({ type: "term.placed", terminalId: "t1", checkoutId: repo.id, worktreePath: repo.path });
		expect(view().checkouts!.map((x) => x.id)).toEqual([repo.id]);
		expect(view().checkoutsTruncated).toBe(true);
		expect(view().terminals[0]).toMatchObject({ checkoutId: repo.id, worktreePath: repo.path });
		await send({ type: "term.placed", terminalId: "t1", checkoutId: null, worktreePath: null });
		expect(view().terminals[0]).not.toHaveProperty("checkoutId");
		expect(view().terminals[0]).not.toHaveProperty("worktreePath");

		const created = await c.createWorktree("node-1", { checkoutId: repo.id, name: "fix", base: "HEAD" });
		expect(created.setupTerminal?.terminalId).toBe("t9");
		expect(view().checkouts![0]!.worktrees.map((w) => w.path)).toEqual([repo.path, fix.path]);
		expect(view().terminals.map((t) => t.terminalId)).toEqual(["t9", "t1"]);
		const removed = await c.removeWorktree("node-1", { checkoutId: repo.id, path: fix.path, deleteBranch: true });
		expect(removed.branch).toEqual({ name: "fix", deleted: false, message: "not fully merged" });
		expect(node.received.find((m) => m.type === "worktree.remove")).toMatchObject({
			checkoutId: repo.id,
			path: fix.path,
			deleteBranch: true,
		});
		expect(view().checkouts![0]!.worktrees).toHaveLength(1);
		await c.updateCheckout("node-1", repo.id, { name: "Atlas" });
		expect(view().checkouts![0]).toMatchObject({ name: "Atlas", named: true });
		await c.unhideCheckout("node-1", zed.id);
		expect(view().checkouts!.map((x) => x.name)).toEqual(["Atlas", "Zed"]);
		await c.hideCheckout("node-1", zed.id);
		expect(view().checkouts!.map((x) => x.id)).toEqual([repo.id]);

		node.onMessage = (m, fake) => void ("id" in m && replyError(fake, m.id, "busy", "1 terminal uses it"));
		await expect(c.removeWorktree("node-1", { checkoutId: repo.id, path: fix.path })).rejects.toMatchObject({ code: "busy" });
		expect(view().error).toBeUndefined();
	});

	it("orders checkouts as the node does", () => {
		const list = [
			gitCheckout("a", "/x/b", { name: "beta" }),
			gitCheckout("b", "/x/a", { name: "Beta" }),
			gitCheckout("c", "/x/c", { name: "alpha" }),
		];
		expect(list.sort(compareCheckouts).map((x) => x.path)).toEqual(["/x/c", "/x/a", "/x/b"]);
	});

	it("shows node_key_changed and does not reconnect or send", async () => {
		const { node, store, client: first } = await setup();
		await store.pin({ node: "node-1", fingerprint: "f".repeat(64), publicKey: "x", name: "node01", pinnedAt: 1 });
		first.dispose();
		node.allowed.add((await store.loadIdentity())!.fingerprint);
		const { server, client: c } = await setup({ node, store });
		expect(link(c)).toMatchObject({
			kind: "closed",
			code: "node_key_changed",
			pinnedFingerprint: "f".repeat(64),
			nodeFingerprint: node.identity.fingerprint,
		});
		expect(node.received).toEqual([]);
		const opens = server.toServer.filter((f) => f.type === "open").length;
		await settle();
		expect(server.toServer.filter((f) => f.type === "open").length).toBe(opens);
	});

	it("auto-pins and connects to the local desktop node via localTrust without manual pairing", async () => {
		const node = await FakeNode.create("local-node-1");
		const nodePublicKey = toBase64Url(node.identity.spki);
		const store = new MemoryKeyStore();
		const trustedKeys: string[] = [];
		const { client: c } = await setup({
			node,
			store,
			nodeList: (server) => [{ id: node.id, name: "wangminhus-Mini", online: server.online, publicKey: nodePublicKey }],
			clientOpts: {
				socketUrl: "wss://pika.example/api/v1/node/connect?v=2",
				label: "pika Desktop",
				localTrust: {
					serverUrl: "https://pika.example",
					trustClientKey: async (publicKey) => {
						trustedKeys.push(publicKey);
						const id = await store.loadIdentity();
						if (id) node.allowed.add(id.fingerprint);
						return { ok: true, serverUrl: "https://pika.example", nodePublicKey, nodeFingerprint: node.identity.fingerprint };
					},
				},
			},
		});
		expect(trustedKeys).toHaveLength(1);
		expect(c.getSnapshot().nodes.find((n) => n.info.id === "local-node-1")?.link).toMatchObject({
			kind: "ready",
			nodeFingerprint: node.identity.fingerprint,
		});
		expect(store.pinned.get("local-node-1")?.fingerprint).toBe(node.identity.fingerprint);
	});

	it("auto-recovers from handshake_timeout when the node reconnects with a newer connectedAt", async () => {
		const { node, store, client: first } = await setup({ pair: true });
		first.dispose();
		let connectedAt = 1_000;
		const { server, client: c } = await setup({
			node,
			store,
			nodeList: () => [{ id: node.id, name: "node01", online: true, connectedAt }],
		});
		expect(link(c).kind).toBe("ready");

		node.closeChannel("handshake_timeout");
		await settle();
		expect(link(c)).toMatchObject({ kind: "closed", code: "handshake_timeout" });

		connectedAt = 2_000;
		server.socket!.emit({ type: "nodes", items: server.nodeList() });
		await settle(40);
		expect(link(c).kind).toBe("ready");
	});

	it("opens the channel again when a node that was stopped is back, and not before", async () => {
		const { node, store, client: first } = await setup({ pair: true });
		first.dispose();
		let info: Record<string, unknown> = { online: true, connectedAt: 1_000 };
		const { server, client: c } = await setup({ node, store, nodeList: () => [{ id: node.id, name: "node01", ...info }] });
		expect(link(c).kind).toBe("ready");
		const list = async () => {
			server.socket!.emit({ type: "nodes", items: server.nodeList() });
			await settle(40);
		};
		node.closeChannel("closed");
		await settle();
		await list();
		expect(link(c)).toMatchObject({ kind: "closed", code: "closed" });
		info = { online: false };
		await list();
		expect(link(c).kind).toBe("closed");
		info = { online: true, connectedAt: 2_000 };
		await list();
		expect(link(c).kind).toBe("ready");
	});

	it("setAgentServiceTier calls agent.command set_service_tier, updates cached AgentInfo, and rejects on not_found", async () => {
		const initial = makeAgent("ag-tier-1", {
			name: "Tier Worker",
			cwd: "/home/me/pika",
			provider: "openai",
			model: "gpt-5",
			serviceTier: "standard",
		});
		let mode: "ok" | "not_found" = "ok";
		const { node, client: c } = await setupAgent(
			[initial],
			(m, fake) => {
				if (m.type !== "agent.command" || m.command.type !== "set_service_tier") return;
				if (mode === "ok") reply(fake, m.id, { response: { command: "set_service_tier", data: { serviceTier: m.command.serviceTier } } });
				else replyError(fake, m.id, "not_found", "no agent ag-tier-1");
			},
			["agent"],
		);

		expect((await c.setAgentServiceTier("node-1", "ag-tier-1", "fast"))?.serviceTier).toBe("fast");
		expect(agentOf(c)?.serviceTier).toBe("fast");
		expect(node.received).toContainEqual(
			expect.objectContaining({ type: "agent.command", agentId: "ag-tier-1", command: { type: "set_service_tier", serviceTier: "fast" } }),
		);

		mode = "not_found";
		await expect(c.setAgentServiceTier("node-1", "ag-tier-1", "fast")).rejects.toThrow("no agent ag-tier-1");
	});

	it("anchors attachAgent on loaded entries (never agent.status leafId), preserves streaming across custom entries, and self-heals skipped entry gaps", async () => {
		const initial = makeAgent("ag-stream-1", {
			name: "Stream Worker",
			cwd: "/home/me/pika",
			leafId: "e-custom-tail",
			provider: "magpie",
			model: "grok/grok-4.7@500k",
		});
		const diskEntries = [
			{ id: "e1", parentId: null, type: "model_change", provider: "magpie", modelId: "grok/grok-4.7@500k" },
			{ id: "e2", parentId: "e1", type: "message", message: { role: "user", content: "hello" } },
			{ id: "e3", parentId: "e2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "world" }] } },
			{ id: "e-custom-tail", parentId: "e3", type: "custom", customType: "pi-extensions.timing", data: { ms: 42 } },
		];
		const attachCalls: Array<{ afterEntryId?: string }> = [];
		const { node, client: c } = await setupAgent([initial], (m, fake) => {
			if (m.type !== "agent.attach") return;
			attachCalls.push({ ...(m.afterEntryId ? { afterEntryId: m.afterEntryId } : {}) });
			const afterIdx = m.afterEntryId ? diskEntries.findIndex((e) => e.id === m.afterEntryId) : -1;
			const slice = m.afterEntryId && afterIdx >= 0 ? diskEntries.slice(afterIdx + 1) : diskEntries;
			const tail = diskEntries.at(-1)!.id;
			reply(
				fake,
				m.id,
				attachReply({ ...initial, leafId: tail }, slice, { leafId: tail, resync: Boolean(m.afterEntryId && afterIdx < 0) }),
			);
		});

		await c.attachAgent("node-1", "ag-stream-1");
		expect(attachCalls[0]).toEqual({});
		expect(threadOf(c, "ag-stream-1")?.entries.map((e) => e.id)).toEqual(["e1", "e2", "e3", "e-custom-tail"]);

		const emitEv = (seq: number, event: Record<string, unknown>) =>
			node.send({ type: "agent.event", agentId: "ag-stream-1", generation: 1, seq, event: { agentId: "ag-stream-1", ...event } } as never);
		await emitEv(1, { type: "message_update", messageId: "m1", contentIndex: 0, kind: "text_delta", delta: "draft reply" });
		await emitEv(2, {
			type: "entry_appended",
			entry: { id: "e5", parentId: "e-custom-tail", type: "custom", customType: "pi-extensions.pika-meta", data: {} },
		});
		await emitEv(3, { type: "message_end", message: { role: "user", content: "follow-up" } });
		await settle();
		expect(threadOf(c, "ag-stream-1")?.streamingMessages).toHaveLength(1);
		expect(threadOf(c, "ag-stream-1")?.streamingMessages[0]?.text).toBe("draft reply");

		diskEntries.push(
			{ id: "e5", parentId: "e-custom-tail", type: "custom", customType: "pi-extensions.pika-meta", data: { ms: 0 } },
			{ id: "e6", parentId: "e5", type: "message", message: { role: "user", content: "second turn" } },
			{ id: "e7", parentId: "e6", type: "message", message: { role: "assistant", content: [{ type: "text", text: "second answer" }] } },
			{ id: "e8", parentId: "e7", type: "custom", customType: "pi-extensions.timing", data: { ms: 99 } },
		);
		await emitEv(4, { type: "entry_appended", entry: diskEntries.at(-1)! });
		await settle(30);
		expect(attachCalls.at(-1)).toEqual({ afterEntryId: "e5" });
		expect(threadOf(c, "ag-stream-1")?.entries.map((e) => e.id)).toEqual(["e1", "e2", "e3", "e-custom-tail", "e5", "e6", "e7", "e8"]);
	});

	it("optimistically updates AgentInfo on set_model, resists stale agent.status flicker, and rolls back on failure", async () => {
		const initial = makeAgent("ag-opt-1", {
			name: "Model Worker",
			cwd: "/home/me/pika",
			provider: "anthropic",
			model: "claude-sonnet-5-5",
			thinking: "medium",
		});
		let replyCommand: ((ok: boolean) => void) | undefined;
		const { client: c, send } = await setupAgent([initial], (m, fake) => {
			if (m.type !== "agent.command") return;
			const { id, command: cmd } = m;
			replyCommand = (ok) =>
				ok
					? reply(fake, id, {
							response: { command: cmd.type, data: cmd.type === "set_model" ? { provider: cmd.provider, model: cmd.modelId } : {} },
						})
					: replyError(fake, id, "not_found", "model unavailable");
		});

		const pendingOk = c.commandAgent("node-1", "ag-opt-1", { type: "set_model", provider: "magpie", modelId: "grok/grok-4.7@500k" });
		expect(agentOf(c)).toMatchObject({ provider: "magpie", model: "grok/grok-4.7@500k" });
		await send({ type: "agent.status", agent: { ...initial, model: "claude-sonnet-5-5" } });
		expect(agentOf(c)?.model).toBe("grok/grok-4.7@500k");
		replyCommand!(true);
		await pendingOk;
		expect(agentOf(c)?.model).toBe("grok/grok-4.7@500k");

		const pendingFail = c.commandAgent("node-1", "ag-opt-1", { type: "set_model", provider: "openai", modelId: "bad-model" });
		expect(agentOf(c)?.model).toBe("bad-model");
		await settle();
		replyCommand!(false);
		await expect(pendingFail).rejects.toThrow("model unavailable");
		expect(agentOf(c)).toMatchObject({ provider: "magpie", model: "grok/grok-4.7@500k" });
	});

	it("hides revoked pinned nodes once the server sends an authoritative node list while preserving the TOFU pin in storage", async () => {
		const { server, store, client: c } = await setup({ pair: true });
		expect(c.getSnapshot().nodes.map((n) => n.info.id)).toEqual(["node-1"]);
		server.nodes.delete("node-1");
		server.socket?.emit({ type: "nodes", items: [] });
		await settle();
		expect(c.getSnapshot().nodes).toEqual([]);
		expect((await store.pins()).map((p) => p.node)).toEqual(["node-1"]);
	});

	it("updates agent labels from agent.status, live session_info events, and attach entries, and uses a clean unnamed conversation fallback", async () => {
		const unnamed = (a: AgentInfo): AgentInfo => {
			const { name: _, ...rest } = a;
			return rest;
		};
		const conv = unnamed(
			makeAgent("ag-conv-1", {
				sessionId: "sess_25adbfc369b93ad58e41025b",
				rootSessionId: "sess_25adbfc369b93ad58e41025b",
				cwd: "/Users/me/.pika-node/conversations/sess_25adbfc369b93ad58e41025b",
				kind: "conversation",
				conversationTools: { browser: false, mcp: true, memory: true, web: true },
			}),
		);
		const code = unnamed(
			makeAgent("ag-code-1", { sessionId: "sess_code_1", rootSessionId: "sess_code_1", cwd: "/Users/me/Code/carrel", kind: "agent" }),
		);
		expect(agentLabel(conv)).toBe("New conversation");
		expect(agentLabel(code)).toBe("carrel");
		expect(agentLabel({ ...conv, name: "Assessing a Defensible 100-Server Study Sample" })).toBe(
			"Assessing a Defensible 100-Server Study Sample",
		);

		// Home-directory coding agents must never collide with the human owner's username.
		expect(agentLabel(unnamed(makeAgent("ag-home-linux", { cwd: "/home/minhu", kind: "agent" })))).toBe("Coding agent");
		expect(agentLabel(unnamed(makeAgent("ag-home-linux-slash", { cwd: "/home/minhu/", kind: "agent" })))).toBe("Coding agent");
		expect(agentLabel(unnamed(makeAgent("ag-home-mac", { cwd: "/Users/minhu", kind: "agent" })))).toBe("Coding agent");
		expect(agentLabel(unnamed(makeAgent("ag-home-root", { cwd: "/root", kind: "agent" })))).toBe("Coding agent");
		expect(agentLabel(unnamed(makeAgent("ag-home-win", { cwd: "C:\\Users\\minhu", kind: "agent" })))).toBe("Coding agent");
		expect(agentLabel(unnamed(makeAgent("ag-home-tilde", { cwd: "~", kind: "agent" })))).toBe("Coding agent");
		expect(agentLabel(unnamed(makeAgent("ag-home-custom", { cwd: "/srv/users/alice", kind: "agent" })), "/srv/users/alice")).toBe(
			"Coding agent",
		);
		expect(agentLabel(unnamed(makeAgent("ag-home-sub", { cwd: "/home/minhu/pika/", kind: "agent" })), "/home/minhu")).toBe("pika");
		expect(
			agentLabel({ ...unnamed(makeAgent("ag-home-named", { cwd: "/home/minhu", kind: "agent" })), name: "LaTeX review" }, "/home/minhu"),
		).toBe("LaTeX review");

		const { client: c, send } = await setupAgent(
			[conv, code],
			(m, fake) => {
				if (m.type !== "agent.attach") return;
				const entries =
					m.agentId === "ag-code-1"
						? [
								{ id: "e1", type: "message", parentId: null, message: { role: "user", content: "hi" } },
								{ id: "e2", type: "session_info", parentId: "e1", name: "Carrel task kickoff" },
							]
						: [];
				reply(fake, m.id, attachReply(m.agentId === "ag-code-1" ? code : conv, entries));
			},
			["agent", "conversation"],
		);

		await c.attachAgent("node-1", "ag-code-1");
		await settle();
		expect(agentOf(c, "ag-code-1")?.name).toBe("Carrel task kickoff");
		await send({
			type: "agent.event",
			agentId: "ag-conv-1",
			event: { type: "session_info_changed", name: "Infrastructure Corpus Review" },
		});
		expect(agentOf(c, "ag-conv-1")?.name).toBe("Infrastructure Corpus Review");
		await send({ type: "agent.status", agent: { ...conv, name: "Benchmark Methodology Critique" } });
		expect(agentOf(c, "ag-conv-1")?.name).toBe("Benchmark Methodology Critique");
	});

	it("hydrates Swarm Board from hibernated attach entries and updates live on orchestration_state and entry_appended events", async () => {
		const initial = makeAgent("ag-swarm-1", {
			sessionId: "sess_swarm_1",
			rootSessionId: "sess_swarm_1",
			kind: "agent",
			cwd: "/home/me/pika",
			runState: "hibernated",
			sessionModes: ["swarm"],
			leafId: "sw-1",
		});
		const board = (updatedAt: number, cards: Array<Record<string, unknown>>) => ({
			version: 1,
			sessionId: "sess_swarm_1",
			updatedAt,
			cards,
		});
		const { client: c, send } = await setupAgent([initial], (m, fake) => {
			if (m.type === "agent.attach")
				reply(
					fake,
					m.id,
					attachReply(initial, [
						{
							id: "sw-1",
							type: "custom",
							parentId: null,
							customType: "swarm-board",
							data: board(1000, [{ id: "c1", title: "Persisted card", status: "todo" }]),
						},
					]),
				);
		});
		const cardsOf = (sb: unknown) => (sb as { cards?: Array<{ id: string; status: string }> })?.cards;

		await c.attachAgent("node-1", "ag-swarm-1");
		await settle();
		expect(cardsOf(threadOf(c, "ag-swarm-1")?.orchestrationState?.board)?.[0]?.id).toBe("c1");
		expect(cardsOf(c.getAgentStreamSnapshot("node-1", "ag-swarm-1").orchestrationState?.board)?.[0]?.id).toBe("c1");

		await send({
			type: "agent.event",
			agentId: "ag-swarm-1",
			event: {
				type: "orchestration_state",
				agentId: "ag-swarm-1",
				snapshot: {
					version: 1,
					sessionId: "sess_swarm_1",
					updatedAt: 2000,
					swarmActive: true,
					board: board(2000, [
						{ id: "c1", title: "Persisted card", status: "blocked", agent: "auditor", note: "Needs decision", updatedAt: 2000 },
						{ id: "c2", title: "Live worker card", status: "doing", agent: "builder", updatedAt: 2000 },
					]),
					workers: [],
					herderRuns: [],
					councils: [],
				},
			},
		});
		expect(cardsOf(threadOf(c, "ag-swarm-1")?.orchestrationState?.board)).toHaveLength(2);
		expect(cardsOf(c.getAgentStreamSnapshot("node-1", "ag-swarm-1").orchestrationState?.board)?.[0]?.status).toBe("blocked");

		await send({
			type: "agent.event",
			agentId: "ag-swarm-1",
			event: {
				type: "entry_appended",
				entry: {
					id: "sw-2",
					type: "custom",
					parentId: "sw-1",
					customType: "swarm-board",
					data: board(3000, [{ id: "c1", title: "Persisted card", status: "done" }]),
				},
			},
		});
		expect(cardsOf(threadOf(c, "ag-swarm-1")?.orchestrationState?.board)?.[0]?.status).toBe("done");
	});

	it("replaces entries cleanly without holes on afterEntryId resync+hasMoreBefore, handles event_truncated catch-up, and propagates agentsTruncated", async () => {
		const a1 = makeAgent("ag-sync-1", { name: "Sync Worker", cwd: "/home/me/pika", leafId: "e0" });
		let listTruncated = true;
		let attachStage = 0;
		const attachCalls: Array<{ afterEntryId?: string }> = [];
		const { client: c, send } = await setup({
			caps: ["agent"],
			pair: true,
			onMessage: (m, fake) => {
				if (!("id" in m)) return;
				if (m.type === "agent.list") {
					reply(fake, m.id, { agents: [a1], truncated: listTruncated });
					return;
				}
				if (m.type === "agent.attach") {
					attachCalls.push({ ...(m.afterEntryId ? { afterEntryId: m.afterEntryId } : {}) });
					if (attachStage === 0) {
						attachStage = 1;
						reply(
							fake,
							m.id,
							attachReply(a1, [{ id: "e0", parentId: null, type: "message", message: { role: "user", content: "start" } }], {
								leafId: "e0",
								hasMoreBefore: false,
								resync: false,
							}),
						);
					} else if (attachStage === 1) {
						attachStage = 2;
						// Simulate delta overflow resync: replaces [e0] cleanly with [e2, e3, e4] + hasMoreBefore: true.
						reply(
							fake,
							m.id,
							attachReply(
								{ ...a1, leafId: "e4" },
								[
									{ id: "e2", parentId: "e1", type: "message", message: { role: "assistant", content: "two" } },
									{ id: "e3", parentId: "e2", type: "message", message: { role: "assistant", content: "three" } },
									{ id: "e4", parentId: "e3", type: "message", message: { role: "assistant", content: "four" } },
								],
								{ leafId: "e4", hasMoreBefore: true, resync: true },
							),
						);
					} else {
						reply(
							fake,
							m.id,
							attachReply(
								{ ...a1, leafId: "e5" },
								[{ id: "e5", parentId: "e4", type: "message", message: { role: "assistant", content: "five" } }],
								{ leafId: "e5", hasMoreBefore: false, resync: false },
							),
						);
					}
				}
			},
		});

		expect(node0(c).agentsListed).toBe(true);
		expect(node0(c).agentsTruncated).toBe(true);

		listTruncated = false;
		await c.refreshAgents("node-1");
		expect(node0(c).agentsTruncated).toBe(false);

		await c.attachAgent("node-1", "ag-sync-1");
		expect(threadOf(c, "ag-sync-1")?.entries.map((e) => e.id)).toEqual(["e0"]);

		// Delta attach with overflow resync replaces [e0] -> [e2, e3, e4] (no [e0, e2, e3, e4] hole!) and sets hasMoreBefore: true.
		await c.attachAgent("node-1", "ag-sync-1", { afterEntryId: "e0", force: true });
		expect(attachCalls[1]).toEqual({ afterEntryId: "e0" });
		expect(threadOf(c, "ag-sync-1")?.entries.map((e) => e.id)).toEqual(["e2", "e3", "e4"]);
		expect(threadOf(c, "ag-sync-1")?.hasMoreBefore).toBe(true);

		// Compact event_truncated marker carrying a newer leafId cleanly triggers catch-up attach.
		await send(
			{
				type: "agent.event",
				agentId: "ag-sync-1",
				generation: 1,
				seq: 1,
				event: {
					type: "event_truncated",
					agentId: "ag-sync-1",
					originalType: "custom_blob",
					byteLength: 800_000,
					resync: true,
					leafId: "e5",
				},
			},
			30,
		);
		expect(attachCalls[2]).toEqual({ afterEntryId: "e4" });
		expect(threadOf(c, "ag-sync-1")?.entries.map((e) => e.id)).toEqual(["e2", "e3", "e4", "e5"]);
	});
});
