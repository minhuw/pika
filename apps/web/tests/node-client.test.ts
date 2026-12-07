import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agentLabel, compareCheckouts, liveBridge, NodesClient } from "../src/nodes/client";
import { toBase64Url, type AgentInfo, type Body, type Checkout, type TerminalInfo } from "../src/nodes/contract";
import { gitCheckout, worktree } from "./support/checkouts";
import { MemoryKeyStore } from "../src/nodes/identity";
import type { WebSocketLike } from "../src/nodes/socket";
import { FakeNode, nodeCrypto, settle } from "./support/fakeNode";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
});

const shell: TerminalInfo = {
	terminalId: "t1",
	title: "bash",
	cwd: "/home/me",
	cols: 80,
	rows: 24,
	pid: 7,
	createdAt: 1,
	argv: ["/bin/bash", "-l"],
};

/** The pika server in memory: one browser socket, routing channels to fake nodes, frames verbatim. */
class FakeServer {
	readonly nodes = new Map<string, FakeNode>();
	readonly toServer: Record<string, unknown>[] = [];
	socket: FakeSocket | undefined;
	online = true;
	channels = 0;

	create = (): WebSocketLike => {
		this.socket = new FakeSocket(this);
		return this.socket;
	};

	nodeList() {
		return [...this.nodes.values()].map((node) => ({ id: node.id, name: "node01", online: this.online }));
	}
}

class FakeSocket implements WebSocketLike {
	readyState = 0;
	onopen: ((event: Event) => void) | null = null;
	onmessage: ((event: MessageEvent) => void) | null = null;
	onclose: ((event: CloseEvent) => void) | null = null;
	onerror: ((event: Event) => void) | null = null;
	readonly #server: FakeServer;

	constructor(server: FakeServer) {
		this.#server = server;
		queueMicrotask(() => {
			this.readyState = 1;
			this.onopen?.(new Event("open"));
			this.emit({ type: "welcome", serverVersion: "0.9.0", limits: { heartbeatSeconds: 20, maxFrameBytes: 2 << 20, maxChannels: 16 } });
			this.emit({ type: "nodes", items: server.nodeList() });
		});
	}

	emit(frame: object) {
		const data = JSON.stringify(frame);
		queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data })));
	}

	send(text: string) {
		const frame = JSON.parse(text) as { type: string; ref?: string; node?: string; channel?: string; body?: Body; code?: string };
		this.#server.toServer.push(frame);
		if (frame.type === "open") {
			const node = this.#server.nodes.get(frame.node!);
			if (!node) return this.emit({ type: "refused", ref: frame.ref, code: "unknown_node" });
			const channel = `ch${++this.#server.channels}`;
			const route = node.route(channel);
			route.onFrame = (body) => this.emit({ type: "frame", channel, body });
			route.onClose = (code) => this.emit({ type: "close", channel, code });
			routes.set(channel, route);
			this.emit({ type: "opened", ref: frame.ref, channel, node: node.id });
		} else if (frame.type === "frame") routes.get(frame.channel!)?.send(frame.body!);
		else if (frame.type === "close") routes.get(frame.channel!)?.close(frame.code!);
	}

	close() {
		this.readyState = 3;
	}
}

const routes = new Map<string, { send(body: Body): void; close(code: string): void }>();

let client: NodesClient | undefined;
afterEach(() => {
	client?.dispose();
	routes.clear();
});

async function setup() {
	const server = new FakeServer();
	const node = await FakeNode.create("node-1");
	node.onMessage = (message, fake) => {
		if (message.type === "term.list") void fake.send({ type: "reply", id: message.id, result: { terminals: [shell] } });
	};
	server.nodes.set(node.id, node);
	const store = new MemoryKeyStore();
	client = new NodesClient({ socketUrl: "ws://pika.test/api/v1/node/connect", store, label: "Test", socket: { create: server.create } });
	await client.start();
	await settle();
	return { server, node, store, client };
}

const link = (c: NodesClient) => c.getSnapshot().nodes[0]!.link;

describe("Deck client", () => {
	it("lists nodes and opens no channel to an unpinned node on its own", async () => {
		const { server, client: c } = await setup();
		expect(c.getSnapshot()).toMatchObject({ status: "open", nodes: [{ info: { id: "node-1", online: true }, link: { kind: "idle" } }] });
		expect(c.getSnapshot().fingerprint).toMatch(/^[0-9a-f]{64}$/);
		expect(server.toServer).toEqual([]);
	});

	it("enrols, confirms, pins, and then talks to the node on a new channel", async () => {
		const { server, node, store, client: c } = await setup();
		const fingerprint = c.getSnapshot().fingerprint!;

		c.pair("node-1");
		await settle();
		expect(link(c)).toEqual({ kind: "enrol", clientFingerprint: fingerprint, nodeFingerprint: node.identity.fingerprint });
		expect(node.pendingEnrolments).toEqual([fingerprint]);

		// `pika-node clients add <prefix>` on the node.
		node.allowed.add(fingerprint);
		c.pair("node-1");
		await settle();
		expect(link(c)).toMatchObject({ kind: "confirm", nodeFingerprint: node.identity.fingerprint });
		expect(node.received).toEqual([]);

		await c.confirmPin("node-1");
		await settle();
		expect(link(c).kind).toBe("ready");
		expect((await store.pins()).map((pin) => [pin.node, pin.fingerprint])).toEqual([["node-1", node.identity.fingerprint]]);
		expect(c.getSnapshot().nodes[0]!.terminals).toEqual([shell]);
		expect(node.received.map((message) => message.type)).toEqual(["term.list"]);
		// Three channels: the enrolment, the confirmation, and the pinned one.
		expect(server.channels).toBe(3);
	});

	it("reconnects a pinned node by itself, and applies pane status in place", async () => {
		const { node, store, client: first } = await setup();
		node.allowed.add(first.getSnapshot().fingerprint!);
		first.pair("node-1");
		await settle();
		await first.confirmPin("node-1");
		await settle();
		first.dispose();

		// A new page load: the pin is stored, so the channel opens without asking.
		const server = new FakeServer();
		server.nodes.set(node.id, node);
		node.onMessage = (message, fake) => {
			if (message.type === "term.list") {
				void fake.send({ type: "reply", id: message.id, result: { terminals: [shell, { ...shell, terminalId: "t2", title: "pi" }] } });
			}
		};
		client = new NodesClient({ socketUrl: "ws://pika.test/x", store, label: "Test", socket: { create: server.create } });
		await client.start();
		await settle();
		expect(link(client).kind).toBe("ready");
		await node.send({
			type: "pane.status",
			terminalId: "t2",
			status: {
				state: "waiting",
				bridgeConnected: false,
				unread: false,
				program: { state: "blocked", app: "pi", kind: "question", at: 1 },
			},
		});
		await settle();
		const terminals = client.getSnapshot().nodes[0]!.terminals;
		// The node's order stays; the rail sorts by status itself (workspace/inbox.ts).
		expect(terminals.map((item) => [item.terminalId, item.status?.state])).toEqual([
			["t1", undefined],
			["t2", "waiting"],
		]);
	});

	it("lists terminals once per channel and then follows term.created and term.removed", async () => {
		const { node, client: c } = await setup();
		const other = { ...shell, terminalId: "t2", title: "pi", createdAt: 2 };
		node.onMessage = (message, fake) => {
			if (message.type === "term.list") void fake.send({ type: "reply", id: message.id, result: { terminals: [shell] } });
			if (message.type === "term.create") {
				void fake
					.send({ type: "reply", id: message.id, result: { terminal: other } })
					.then(() => fake.send({ type: "term.created", terminal: other }));
			}
			if (message.type === "term.kill") void fake.send({ type: "reply", id: message.id, result: {} });
		};
		node.allowed.add(c.getSnapshot().fingerprint!);
		c.pair("node-1");
		await settle();
		await c.confirmPin("node-1");
		await settle();
		const ids = () => c.getSnapshot().nodes[0]!.terminals.map((item) => item.terminalId);
		expect(ids()).toEqual(["t1"]);

		// Another tab creates a terminal: it arrives as an event, first in the list, with its text cleaned.
		await node.send({ type: "term.created", terminal: { ...shell, terminalId: "t3", title: "x\u001b[31my", createdAt: 3 } });
		await settle();
		expect(ids()).toEqual(["t3", "t1"]);
		expect(c.getSnapshot().nodes[0]!.terminals[0]!.title).not.toContain("\u001b");

		// This tab creates one: its reply and its own term.created leave one entry.
		await c.createTerminal("node-1", { cols: 80, rows: 24 });
		await settle();
		expect(ids()).toEqual(["t2", "t3", "t1"]);

		await c.killTerminal("node-1", "t3");
		await node.send({ type: "term.removed", terminalId: "t3" });
		await settle();
		expect(ids()).toEqual(["t2", "t1"]);

		// Status for a terminal the list does not hold is dropped, not answered with another term.list.
		await node.send({ type: "term.title", terminalId: "t9", title: "ghost" });
		await settle();
		expect(ids()).toEqual(["t2", "t1"]);
		expect(node.received.filter((message) => message.type === "term.list")).toHaveLength(1);
	});

	it("reads the daemon's capabilities, follows term.renamed, and sends renames and unread marks", async () => {
		const { node, client: c } = await setup();
		node.onMessage = (message, fake) => {
			if (message.type === "term.list") void fake.send({ type: "reply", id: message.id, result: { terminals: [shell] } });
			if (message.type === "term.rename")
				void fake.send({ type: "reply", id: message.id, result: { terminal: { ...shell, label: "Built" } } });
		};
		const welcome = node.welcome.bind(node);
		node.welcome = () => ({ ...welcome(), capabilities: [...welcome().capabilities, "term.rename", "pane.unread"] });
		expect(c.capabilities("node-1").size).toBe(0);
		node.allowed.add(c.getSnapshot().fingerprint!);
		c.pair("node-1");
		await settle();
		await c.confirmPin("node-1");
		await settle();
		expect(c.capabilities("node-1").has("term.rename")).toBe(true);
		expect(c.capabilities("node-1").has("checkouts")).toBe(false);
		const first = () => c.getSnapshot().nodes[0]!.terminals[0]!;

		await c.renameTerminal("node-1", "t1", "Built");
		expect(node.received.find((message) => message.type === "term.rename")).toMatchObject({ terminalId: "t1", label: "Built" });
		expect(first().label).toBe("Built");
		// A label with control characters is invalid on the wire (the daemon trims and checks names), so none comes.
		await node.send({ type: "term.renamed", terminalId: "t1", label: "Other" });
		await settle();
		expect(first().label).toBe("Other");
		await node.send({ type: "term.renamed", terminalId: "t1", label: null });
		await settle();
		expect(first()).not.toHaveProperty("label");

		c.markUnread("node-1", "t1");
		await settle();
		expect(node.received.some((message) => message.type === "pane.unread" && message.terminalId === "t1")).toBe(true);
	});

	it("gives each ready channel its own file layer, and passes the bridge's requests to listeners", async () => {
		const { node, client: c } = await setup();
		expect(c.files("node-1")).toBeUndefined();
		node.allowed.add(c.getSnapshot().fingerprint!);
		c.pair("node-1");
		await settle();
		await c.confirmPin("node-1");
		await settle();
		const files = c.files("node-1")!;
		expect(files).toBeDefined();
		expect(c.files("node-1")).toBe(files);
		const seen: string[] = [];
		const stop = c.onEvent((id, event) => seen.push(`${id}:${event.type}`));
		await node.send({ type: "pane.open", terminalId: "t1", path: "/home/me/a.ts", line: 4 });
		await node.send({ type: "pane.diff", terminalId: "t1", path: "/home/me/a.ts", staged: false });
		await settle();
		expect(seen).toEqual(["node-1:pane.open", "node-1:pane.diff"]);
		stop();

		// A transient close reconnects: a new channel, a new file layer, as the old one's watches ended with its channel.
		node.closeChannel("node_offline");
		await settle(40);
		expect(link(c).kind).toBe("ready");
		expect(c.files("node-1")).toBeDefined();
		expect(c.files("node-1")).not.toBe(files);
		expect(c.files("node-1")!.channel).toBe(c.channel("node-1"));
	});

	it("lists the node's checkouts, follows checkouts.changed and term.placed, and keeps the list in step with its edits", async () => {
		const { node, client: c } = await setup();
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
		node.onMessage = (message, fake) => {
			const reply = (result: object) => void fake.send({ type: "reply", id: (message as { id: string }).id, result } as never);
			if (message.type === "term.list") reply({ terminals: [shell] });
			if (message.type === "checkouts.list") reply({ checkouts: [zed, repo], truncated: false });
			if (message.type === "worktree.create") reply({ checkout: withFix, worktree: fix, setupTerminal });
			if (message.type === "worktree.remove")
				reply({ checkout: repo, branch: { name: "fix", deleted: false, message: "not fully merged" } });
			if (message.type === "checkout.hide") reply({});
			if (message.type === "checkout.unhide") reply({ checkout: zed });
			if (message.type === "checkout.update") reply({ checkout: { ...repo, name: "Atlas", named: true } });
		};
		const welcome = node.welcome.bind(node);
		node.welcome = () => ({ ...welcome(), capabilities: [...welcome().capabilities, "checkouts"] });
		node.allowed.add(c.getSnapshot().fingerprint!);
		c.pair("node-1");
		await settle();
		await c.confirmPin("node-1");
		await settle();
		const view = () => c.getSnapshot().nodes[0]!;
		expect(view().checkouts!.map((item) => item.id)).toEqual([zed.id, repo.id]);
		expect(view().checkoutsTruncated).toBe(false);
		expect(node.received.filter((message) => message.type === "checkouts.list")).toHaveLength(1);

		// A full snapshot replaces the list; term.placed moves a terminal, null takes it out of every checkout.
		await node.send({ type: "checkouts.changed", checkouts: [repo], truncated: true });
		await node.send({ type: "term.placed", terminalId: "t1", checkoutId: repo.id, worktreePath: repo.path });
		await settle();
		expect(view().checkouts!.map((item) => item.id)).toEqual([repo.id]);
		expect(view().checkoutsTruncated).toBe(true);
		expect(view().terminals[0]).toMatchObject({ checkoutId: repo.id, worktreePath: repo.path });
		await node.send({ type: "term.placed", terminalId: "t1", checkoutId: null, worktreePath: null });
		await settle();
		expect(view().terminals[0]).not.toHaveProperty("checkoutId");
		expect(view().terminals[0]).not.toHaveProperty("worktreePath");

		// Each edit's answer shows at once, before its checkouts.changed.
		const created = await c.createWorktree("node-1", { checkoutId: repo.id, name: "fix", base: "HEAD" });
		expect(created.setupTerminal?.terminalId).toBe("t9");
		expect(view().checkouts![0]!.worktrees.map((item) => item.path)).toEqual([repo.path, fix.path]);
		expect(view().terminals.map((item) => item.terminalId)).toEqual(["t9", "t1"]);
		const removed = await c.removeWorktree("node-1", { checkoutId: repo.id, path: fix.path, deleteBranch: true });
		expect(removed.branch).toEqual({ name: "fix", deleted: false, message: "not fully merged" });
		expect(node.received.find((message) => message.type === "worktree.remove")).toMatchObject({
			checkoutId: repo.id,
			path: fix.path,
			deleteBranch: true,
		});
		expect(view().checkouts![0]!.worktrees).toHaveLength(1);
		await c.updateCheckout("node-1", repo.id, { name: "Atlas" });
		expect(view().checkouts![0]).toMatchObject({ name: "Atlas", named: true });
		await c.unhideCheckout("node-1", zed.id);
		// By name, case aside: Atlas, then Zed.
		expect(view().checkouts!.map((item) => item.name)).toEqual(["Atlas", "Zed"]);
		await c.hideCheckout("node-1", zed.id);
		expect(view().checkouts!.map((item) => item.id)).toEqual([repo.id]);
		// The node's refusals are the caller's to show, not the node's error line.
		node.onMessage = (message, fake) =>
			void fake.send({ type: "reply", id: (message as { id: string }).id, error: { code: "busy", message: "1 terminal uses it" } });
		await expect(c.removeWorktree("node-1", { checkoutId: repo.id, path: fix.path })).rejects.toMatchObject({ code: "busy" });
		expect(view().error).toBeUndefined();
	});

	it("has no checkouts to list from a daemon without the capability", async () => {
		const { node, client: c } = await setup();
		node.allowed.add(c.getSnapshot().fingerprint!);
		c.pair("node-1");
		await settle();
		await c.confirmPin("node-1");
		await settle();
		expect(c.getSnapshot().nodes[0]!.checkouts).toEqual([]);
		expect(node.received.some((message) => message.type === "checkouts.list")).toBe(false);
	});

	it("orders checkouts as the node does", () => {
		const a = gitCheckout("a", "/x/b", { name: "beta" });
		const b = gitCheckout("b", "/x/a", { name: "Beta" });
		const c = gitCheckout("c", "/x/c", { name: "alpha" });
		expect([a, b, c].sort(compareCheckouts).map((item) => item.path)).toEqual(["/x/c", "/x/a", "/x/b"]);
	});

	it("shows node_key_changed and does not reconnect or send", async () => {
		const { node, store, client: c } = await setup();
		await store.pin({ node: "node-1", fingerprint: "f".repeat(64), publicKey: "x", name: "node01", pinnedAt: 1 });
		c.dispose();
		const server = new FakeServer();
		server.nodes.set(node.id, node);
		node.allowed.add((await store.loadIdentity())!.fingerprint);
		client = new NodesClient({ socketUrl: "ws://pika.test/x", store, label: "Test", socket: { create: server.create } });
		await client.start();
		await settle();
		expect(link(client)).toMatchObject({
			kind: "closed",
			code: "node_key_changed",
			pinnedFingerprint: "f".repeat(64),
			nodeFingerprint: node.identity.fingerprint,
		});
		expect(node.received).toEqual([]);
		const opens = server.toServer.filter((frame) => frame.type === "open").length;
		await settle();
		expect(server.toServer.filter((frame) => frame.type === "open").length).toBe(opens);
	});

	it("auto-pins and connects to the local desktop node via localTrust without manual pairing", async () => {
		const server = new FakeServer();
		const node = await FakeNode.create("local-node-1");
		const nodePublicKey = toBase64Url(node.identity.spki);
		server.nodes.set(node.id, node);
		server.nodeList = () => [{ id: node.id, name: "wangminhus-Mini", online: server.online, publicKey: nodePublicKey }];

		const store = new MemoryKeyStore();
		const trustedKeys: string[] = [];
		client = new NodesClient({
			socketUrl: "wss://pika.example/api/v1/node/connect?v=2",
			store,
			label: "pika Desktop",
			socket: { create: server.create },
			localTrust: {
				serverUrl: "https://pika.example",
				trustClientKey: async (publicKey) => {
					trustedKeys.push(publicKey);
					const id = await store.loadIdentity();
					if (id) node.allowed.add(id.fingerprint);
					return {
						ok: true,
						serverUrl: "https://pika.example",
						nodePublicKey,
						nodeFingerprint: node.identity.fingerprint,
					};
				},
			},
		});

		await client.start();
		await settle();

		expect(trustedKeys).toHaveLength(1);
		expect(client.getSnapshot().nodes.find((n) => n.info.id === "local-node-1")?.link).toMatchObject({
			kind: "ready",
			nodeFingerprint: node.identity.fingerprint,
		});
		expect(store.pinned.get("local-node-1")?.fingerprint).toBe(node.identity.fingerprint);
	});

	it("auto-recovers from handshake_timeout when the node reconnects with a newer connectedAt", async () => {
		const { node, store, client: first } = await setup();
		node.allowed.add(first.getSnapshot().fingerprint!);
		first.pair("node-1");
		await settle();
		await first.confirmPin("node-1");
		await settle();
		first.dispose();

		// Next client connects to a node whose initial socket drops hs1 (producing handshake_timeout),
		// then the node reconnects with a newer `connectedAt`.
		const server2 = new FakeServer();
		server2.nodes.set(node.id, node);
		let connectedAt = 1_000;
		server2.nodeList = () => [{ id: node.id, name: "node01", online: true, connectedAt }];
		client = new NodesClient({ socketUrl: "ws://pika.test/x", store, label: "Test", socket: { create: server2.create } });
		await client.start();
		await settle();
		expect(link(client).kind).toBe("ready");

		// Simulate a channel closing with `handshake_timeout` on the old connection epoch.
		node.closeChannel("handshake_timeout");
		await settle();
		expect(link(client)).toMatchObject({ kind: "closed", code: "handshake_timeout" });

		// Hub broadcasts the node's fresh connection (`connectedAt` advanced) -> client immediately reconnects.
		connectedAt = 2_000;
		server2.socket!.emit({ type: "nodes", items: server2.nodeList() });
		await settle(40);
		expect(link(client).kind).toBe("ready");
	});

	it("setAgentServiceTier calls agent.set_service_tier, updates cached AgentInfo, and degrades gracefully on older nodes", async () => {
		const { node, client: c } = await setup();
		const baseWelcome = node.welcome.bind(node);
		node.welcome = () => ({ ...baseWelcome(), capabilities: [...baseWelcome().capabilities, "agent", "agent.service_tier"] });

		const initialAgent: AgentInfo = {
			agentId: "ag-tier-1",
			sessionId: "sess-tier-1",
			rootSessionId: "sess-tier-1",
			name: "Tier Worker",
			cwd: "/home/me/pika",
			runState: "idle",
			archived: false,
			pinned: false,
			generation: 1,
			leafId: null,
			pendingRequests: [],
			provider: "openai",
			model: "gpt-5",
			serviceTier: "standard",
		};
		let mode: "ok" | "unsupported" | "unknown_method" | "not_found" = "ok";

		node.onMessage = (message, fake) => {
			if (message.type === "term.list") void fake.send({ type: "reply", id: message.id, result: { terminals: [] } });
			if (message.type === "agent.list") void fake.send({ type: "reply", id: message.id, result: { agents: [initialAgent] } });
			if (message.type === "agent.set_service_tier") {
				if (mode === "ok") {
					const updated: AgentInfo = { ...initialAgent, serviceTier: message.serviceTier };
					void fake.send({ type: "reply", id: message.id, result: { agent: updated } });
				} else if (mode === "unsupported") {
					void fake.send({
						type: "reply",
						id: message.id,
						error: { code: "unsupported", message: "unknown request agent.set_service_tier" },
					});
				} else if (mode === "unknown_method") {
					void fake.send({
						type: "reply",
						id: message.id,
						error: { code: "invalid", message: "unknown method agent.set_service_tier" },
					});
				} else {
					void fake.send({
						type: "reply",
						id: message.id,
						error: { code: "not_found", message: "no agent ag-tier-1" },
					});
				}
			}
		};

		node.allowed.add(c.getSnapshot().fingerprint!);
		c.pair("node-1");
		await settle();
		await c.confirmPin("node-1");
		await settle();

		// Supported node updates agent in snapshot and returns cleaned AgentInfo.
		const updated = await c.setAgentServiceTier("node-1", "ag-tier-1", "fast");
		expect(updated?.serviceTier).toBe("fast");
		expect(c.getSnapshot().nodes[0]?.agents?.[0]?.serviceTier).toBe("fast");
		expect(node.received).toContainEqual(
			expect.objectContaining({ type: "agent.set_service_tier", agentId: "ag-tier-1", serviceTier: "fast" }),
		);

		// Older node replying `unsupported` degrades gracefully without throwing or setting node error.
		mode = "unsupported";
		await expect(c.setAgentServiceTier("node-1", "ag-tier-1", "flex")).resolves.toBeUndefined();
		expect(c.getSnapshot().nodes[0]?.error).toBeUndefined();
		expect(link(c).kind).toBe("ready");

		// Older peer returning an unknown-method error message also degrades gracefully.
		mode = "unknown_method";
		await expect(c.setAgentServiceTier("node-1", "ag-tier-1", "standard")).resolves.toBeUndefined();
		expect(c.getSnapshot().nodes[0]?.error).toBeUndefined();

		// Real errors (e.g. `not_found`) still reject so callers can roll back optimistic UI.
		mode = "not_found";
		await expect(c.setAgentServiceTier("node-1", "ag-tier-1", "fast")).rejects.toThrow("no agent ag-tier-1");
	});

	it("anchors attachAgent on loaded entries (never agent.status leafId), preserves streaming across custom entries, and self-heals skipped entry gaps", async () => {
		const { node, client: c } = await setup();
		const baseWelcome = node.welcome.bind(node);
		node.welcome = () => ({ ...baseWelcome(), capabilities: [...baseWelcome().capabilities, "agent"] });

		const initialAgent: AgentInfo = {
			agentId: "ag-stream-1",
			sessionId: "sess-stream-1",
			rootSessionId: "sess-stream-1",
			name: "Stream Worker",
			cwd: "/home/me/pika",
			runState: "idle",
			archived: false,
			pinned: false,
			generation: 1,
			leafId: "e-custom-tail",
			pendingRequests: [],
			provider: "magpie",
			model: "grok/grok-4.7@500k",
		};
		const diskEntries = [
			{ id: "e1", parentId: null, type: "model_change", provider: "magpie", modelId: "grok/grok-4.7@500k" },
			{ id: "e2", parentId: "e1", type: "message", message: { role: "user", content: "hello" } },
			{ id: "e3", parentId: "e2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "world" }] } },
			{ id: "e-custom-tail", parentId: "e3", type: "custom", customType: "pi-extensions.timing", data: { ms: 42 } },
		];
		const attachCalls: Array<{ afterEntryId?: string }> = [];

		node.onMessage = (message, fake) => {
			if (message.type === "term.list") void fake.send({ type: "reply", id: message.id, result: { terminals: [] } });
			if (message.type === "agent.list") void fake.send({ type: "reply", id: message.id, result: { agents: [initialAgent] } });
			if (message.type === "agent.attach") {
				attachCalls.push({ ...(message.afterEntryId ? { afterEntryId: message.afterEntryId } : {}) });
				const afterIdx = message.afterEntryId ? diskEntries.findIndex((e) => e.id === message.afterEntryId) : -1;
				const slice = message.afterEntryId ? (afterIdx >= 0 ? diskEntries.slice(afterIdx + 1) : diskEntries) : diskEntries;
				void fake.send({
					type: "reply",
					id: message.id,
					result: {
						generation: 1,
						sessionId: "sess-stream-1",
						leafId: diskEntries.at(-1)!.id,
						entries: slice,
						hasMoreBefore: false,
						resync: Boolean(message.afterEntryId && afterIdx < 0),
						runState: "idle",
						pendingRequests: [],
						agent: { ...initialAgent, leafId: diskEntries.at(-1)!.id },
					},
				});
			}
		};

		node.allowed.add(c.getSnapshot().fingerprint!);
		c.pair("node-1");
		await settle();
		await c.confirmPin("node-1");
		await settle();

		// Even though `initialAgent.leafId` is already `"e-custom-tail"`, initial attach has 0 loaded entries
		// and must NOT send `afterEntryId: "e-custom-tail"`.
		await c.attachAgent("node-1", "ag-stream-1");
		expect(attachCalls[0]).toEqual({});
		expect(c.getSnapshot().nodes[0]?.agentThreads?.get("ag-stream-1")?.entries.map((e) => e.id)).toEqual([
			"e1",
			"e2",
			"e3",
			"e-custom-tail",
		]);

		// Streaming deltas must survive non-assistant `custom` entries and `user` message_end events.
		await node.send({
			type: "agent.event",
			agentId: "ag-stream-1",
			generation: 1,
			seq: 1,
			event: { type: "message_update", agentId: "ag-stream-1", messageId: "m1", contentIndex: 0, kind: "text_delta", delta: "draft reply" },
		});
		await node.send({
			type: "agent.event",
			agentId: "ag-stream-1",
			generation: 1,
			seq: 2,
			event: {
				type: "entry_appended",
				agentId: "ag-stream-1",
				entry: { id: "e5", parentId: "e-custom-tail", type: "custom", customType: "pi-extensions.pika-meta", data: {} },
			},
		});
		await node.send({
			type: "agent.event",
			agentId: "ag-stream-1",
			generation: 1,
			seq: 3,
			event: { type: "message_end", agentId: "ag-stream-1", message: { role: "user", content: "follow-up" } },
		});
		await settle();
		const midThread = c.getSnapshot().nodes[0]?.agentThreads?.get("ag-stream-1");
		expect(midThread?.streamingMessages).toHaveLength(1);
		expect(midThread?.streamingMessages[0]?.text).toBe("draft reply");

		// Simulate an older daemon that skips persisted `e6` (user) and `e7` (assistant) and emits only tail `e8` (custom).
		diskEntries.push(
			{ id: "e5", parentId: "e-custom-tail", type: "custom", customType: "pi-extensions.pika-meta", data: { ms: 0 } },
			{ id: "e6", parentId: "e5", type: "message", message: { role: "user", content: "second turn" } },
			{ id: "e7", parentId: "e6", type: "message", message: { role: "assistant", content: [{ type: "text", text: "second answer" }] } },
			{ id: "e8", parentId: "e7", type: "custom", customType: "pi-extensions.timing", data: { ms: 99 } },
		);
		await node.send({
			type: "agent.event",
			agentId: "ag-stream-1",
			generation: 1,
			seq: 4,
			event: {
				type: "entry_appended",
				agentId: "ag-stream-1",
				entry: diskEntries.at(-1)!,
			},
		});
		await settle(30);

		// Gap detection must keep pre-gap cursor `e5` and self-heal by fetching `e6`, `e7`, `e8`!
		expect(attachCalls.at(-1)).toEqual({ afterEntryId: "e5" });
		expect(c.getSnapshot().nodes[0]?.agentThreads?.get("ag-stream-1")?.entries.map((e) => e.id)).toEqual([
			"e1",
			"e2",
			"e3",
			"e-custom-tail",
			"e5",
			"e6",
			"e7",
			"e8",
		]);
	});

	it("optimistically updates AgentInfo on set_model, resists stale agent.status flicker, and rolls back on failure", async () => {
		const { node, client: c } = await setup();
		const baseWelcome = node.welcome.bind(node);
		node.welcome = () => ({ ...baseWelcome(), capabilities: [...baseWelcome().capabilities, "agent"] });

		const initialAgent: AgentInfo = {
			agentId: "ag-opt-1",
			sessionId: "sess-opt-1",
			rootSessionId: "sess-opt-1",
			name: "Model Worker",
			cwd: "/home/me/pika",
			runState: "idle",
			archived: false,
			pinned: false,
			generation: 1,
			leafId: null,
			pendingRequests: [],
			provider: "anthropic",
			model: "claude-sonnet-5-5",
			thinking: "medium",
		};
		let replyCommand: ((ok: boolean) => void) | undefined;

		node.onMessage = (message, fake) => {
			if (message.type === "term.list") void fake.send({ type: "reply", id: message.id, result: { terminals: [] } });
			if (message.type === "agent.list") void fake.send({ type: "reply", id: message.id, result: { agents: [initialAgent] } });
			if (message.type === "agent.command") {
				const id = message.id;
				const cmd = message.command;
				replyCommand = (ok: boolean) => {
					if (ok) {
						void fake.send({
							type: "reply",
							id,
							result: {
								response: {
									command: cmd.type,
									data: cmd.type === "set_model" ? { provider: cmd.provider, model: cmd.modelId } : {},
								},
							},
						});
					} else {
						void fake.send({
							type: "reply",
							id,
							error: { code: "not_found", message: "model unavailable" },
						});
					}
				};
			}
		};

		node.allowed.add(c.getSnapshot().fingerprint!);
		c.pair("node-1");
		await settle();
		await c.confirmPin("node-1");
		await settle();

		// 1. Start set_model -> cached AgentInfo switches immediately before server replies.
		const pendingOk = c.commandAgent("node-1", "ag-opt-1", {
			type: "set_model",
			provider: "magpie",
			modelId: "grok/grok-4.7@500k",
		});
		expect(c.getSnapshot().nodes[0]?.agents?.[0]?.provider).toBe("magpie");
		expect(c.getSnapshot().nodes[0]?.agents?.[0]?.model).toBe("grok/grok-4.7@500k");

		// 2. A stale telemetry agent.status carrying the old model must NOT flicker the UI back.
		await node.send({ type: "agent.status", agent: { ...initialAgent, model: "claude-sonnet-5-5" } });
		await settle();
		expect(c.getSnapshot().nodes[0]?.agents?.[0]?.model).toBe("grok/grok-4.7@500k");

		replyCommand!(true);
		await pendingOk;
		expect(c.getSnapshot().nodes[0]?.agents?.[0]?.model).toBe("grok/grok-4.7@500k");

		// 3. Failed set_model cleanly rolls back to the previous model.
		const pendingFail = c.commandAgent("node-1", "ag-opt-1", {
			type: "set_model",
			provider: "openai",
			modelId: "bad-model",
		});
		expect(c.getSnapshot().nodes[0]?.agents?.[0]?.model).toBe("bad-model");
		await settle();
		replyCommand!(false);
		await expect(pendingFail).rejects.toThrow("model unavailable");
		expect(c.getSnapshot().nodes[0]?.agents?.[0]?.provider).toBe("magpie");
		expect(c.getSnapshot().nodes[0]?.agents?.[0]?.model).toBe("grok/grok-4.7@500k");
	});

	it("hides revoked pinned nodes once the server sends an authoritative node list while preserving the TOFU pin in storage", async () => {
		const { server, node, store, client: c } = await setup();
		node.allowed.add(c.getSnapshot().fingerprint!);
		c.pair("node-1");
		await settle();
		await c.confirmPin("node-1");
		await settle();
		expect(c.getSnapshot().nodes.map((n) => n.info.id)).toEqual(["node-1"]);

		// Server revokes `node-1` and broadcasts an updated authoritative `nodes` list omitting it.
		server.nodes.delete("node-1");
		server.socket?.emit({ type: "nodes", items: [] });
		await settle();

		// Revoked node disappears immediately from the UI snapshot (no ghost offline node).
		expect(c.getSnapshot().nodes).toEqual([]);
		// Cryptographic TOFU pin stays preserved in storage so a compromised server cannot erase it by omission.
		expect((await store.pins()).map((p) => p.node)).toEqual(["node-1"]);
	});
	it("updates agent labels from agent.status, live session_info events, and attach entries, and uses a clean unnamed conversation fallback", async () => {
		const initialConversation: AgentInfo = {
			agentId: "ag-conv-1",
			sessionId: "sess_25adbfc369b93ad58e41025b",
			rootSessionId: "sess_25adbfc369b93ad58e41025b",
			cwd: "/Users/me/.pika-node/conversations/sess_25adbfc369b93ad58e41025b",
			kind: "conversation",
			runState: "idle",
			archived: false,
			pinned: false,
			generation: 1,
			leafId: null,
			pendingRequests: [],
			conversationTools: { browser: false, mcp: true, memory: true, web: true },
		};
		const initialCoding: AgentInfo = {
			agentId: "ag-code-1",
			sessionId: "sess_code_1",
			rootSessionId: "sess_code_1",
			cwd: "/Users/me/Code/carrel",
			kind: "agent",
			runState: "idle",
			archived: false,
			pinned: false,
			generation: 1,
			leafId: null,
			pendingRequests: [],
		};

		expect(agentLabel(initialConversation)).toBe("New conversation");
		expect(agentLabel(initialCoding)).toBe("carrel");
		expect(agentLabel({ ...initialConversation, name: "Assessing a Defensible 100-Server Study Sample" })).toBe(
			"Assessing a Defensible 100-Server Study Sample",
		);

		const { node, client: c } = await setup();
		const baseWelcome = node.welcome.bind(node);
		node.welcome = () => ({ ...baseWelcome(), capabilities: [...baseWelcome().capabilities, "agent", "conversation"] });
		node.onMessage = (message, fake) => {
			if (message.type === "term.list") void fake.send({ type: "reply", id: message.id, result: { terminals: [] } });
			if (message.type === "agent.list") {
				void fake.send({ type: "reply", id: message.id, result: { agents: [initialConversation, initialCoding] } });
			}
			if (message.type === "agent.attach") {
				const result =
					message.agentId === "ag-code-1"
						? {
								generation: 1,
								sessionId: "sess_code_1",
								leafId: "e2",
								entries: [
									{ id: "e1", type: "message", parentId: null, message: { role: "user", content: "hi" } },
									{ id: "e2", type: "session_info", parentId: "e1", name: "Carrel task kickoff" },
								],
								hasMoreBefore: false,
								resync: false,
								runState: "idle",
								pendingRequests: [],
								agent: initialCoding,
							}
						: {
								generation: 1,
								sessionId: initialConversation.sessionId,
								leafId: null,
								entries: [],
								hasMoreBefore: false,
								resync: false,
								runState: "idle",
								pendingRequests: [],
								agent: initialConversation,
							};
				void fake.send({ type: "reply", id: message.id, result });
			}
		};
		node.allowed.add(c.getSnapshot().fingerprint!);
		c.pair("node-1");
		await settle();
		await c.confirmPin("node-1");
		await settle();

		// 1. N-1 fallback: attaching a session whose entries contain `session_info` backfills the title immediately.
		await c.attachAgent("node-1", "ag-code-1");
		await settle();
		const codeAfterAttach = c.getSnapshot().nodes[0]?.agents?.find((a) => a.agentId === "ag-code-1");
		expect(codeAfterAttach?.name).toBe("Carrel task kickoff");

		// 2. Live `session_info_changed` event updates the label immediately.
		await node.send({
			type: "agent.event",
			agentId: "ag-conv-1",
			event: { type: "session_info_changed", name: "Infrastructure Corpus Review" },
		});
		await settle();
		const convAfterEvent = c.getSnapshot().nodes[0]?.agents?.find((a) => a.agentId === "ag-conv-1");
		expect(convAfterEvent?.name).toBe("Infrastructure Corpus Review");

		// 3. Authoritative `agent.status` with refreshed model-summarized title wins and re-emits.
		await node.send({
			type: "agent.status",
			agent: { ...initialConversation, name: "Benchmark Methodology Critique" },
		});
		await settle();
		const convAfterStatus = c.getSnapshot().nodes[0]?.agents?.find((a) => a.agentId === "ag-conv-1");
		expect(convAfterStatus?.name).toBe("Benchmark Methodology Critique");
	});

	it("hydrates Swarm Board from hibernated attach entries and updates live on swarm_board and entry_appended events", async () => {
		const initialAgent: AgentInfo = {
			agentId: "ag-swarm-1",
			sessionId: "sess_swarm_1",
			rootSessionId: "sess_swarm_1",
			kind: "agent",
			cwd: "/home/me/pika",
			runState: "hibernated",
			sessionModes: ["swarm"],
			archived: false,
			pinned: false,
			generation: 1,
			leafId: "sw-1",
			pendingRequests: [],
		};

		const { node, client: c } = await setup();
		const baseWelcome = node.welcome.bind(node);
		node.welcome = () => ({ ...baseWelcome(), capabilities: [...baseWelcome().capabilities, "agent"] });
		node.onMessage = (message, fake) => {
			if (message.type === "term.list") void fake.send({ type: "reply", id: message.id, result: { terminals: [] } });
			if (message.type === "agent.list") void fake.send({ type: "reply", id: message.id, result: { agents: [initialAgent] } });
			if (message.type === "agent.attach") {
				void fake.send({
					type: "reply",
					id: message.id,
					result: {
						generation: 1,
						sessionId: "sess_swarm_1",
						leafId: "sw-1",
						entries: [
							{
								id: "sw-1",
								type: "custom",
								parentId: null,
								customType: "swarm-board",
								data: {
									version: 1,
									sessionId: "sess_swarm_1",
									updatedAt: 1000,
									cards: [{ id: "c1", title: "Persisted card", status: "todo" }],
								},
							},
						],
						hasMoreBefore: false,
						resync: false,
						runState: "hibernated",
						pendingRequests: [],
						agent: initialAgent,
					},
				});
			}
		};
		node.allowed.add(c.getSnapshot().fingerprint!);
		c.pair("node-1");
		await settle();
		await c.confirmPin("node-1");
		await settle();

		// 1. Hibernated attach hydrates thread.swarmBoard + isolated stream snapshot from persisted `swarm-board` custom entry.
		await c.attachAgent("node-1", "ag-swarm-1");
		await settle();
		const threadAfterAttach = c.getSnapshot().nodes[0]?.agentThreads?.get("ag-swarm-1");
		expect((threadAfterAttach?.swarmBoard as { cards?: Array<{ id: string }> })?.cards?.[0]?.id).toBe("c1");
		expect((c.getAgentStreamSnapshot("node-1", "ag-swarm-1").swarmBoard as { cards?: Array<{ id: string }> })?.cards?.[0]?.id).toBe("c1");

		// 2. Live `swarm_board` event updates both `thread.swarmBoard` and isolated stream snapshot immediately.
		await node.send({
			type: "agent.event",
			agentId: "ag-swarm-1",
			event: {
				type: "swarm_board",
				board: {
					version: 1,
					sessionId: "sess_swarm_1",
					updatedAt: 2000,
					cards: [
						{ id: "c1", title: "Persisted card", status: "blocked", agent: "auditor", note: "Needs decision" },
						{ id: "c2", title: "Live worker card", status: "doing", agent: "builder" },
					],
				},
			},
		});
		await settle();
		const threadAfterLive = c.getSnapshot().nodes[0]?.agentThreads?.get("ag-swarm-1");
		expect((threadAfterLive?.swarmBoard as { cards?: Array<{ status: string }> })?.cards).toHaveLength(2);
		expect((c.getAgentStreamSnapshot("node-1", "ag-swarm-1").swarmBoard as { cards?: Array<{ status: string }> })?.cards?.[0]?.status).toBe("blocked");

		// 3. Persisted `entry_appended` with `customType: "swarm-board"` also refreshes state (N-1 fallback).
		await node.send({
			type: "agent.event",
			agentId: "ag-swarm-1",
			event: {
				type: "entry_appended",
				entry: {
					id: "sw-2",
					type: "custom",
					parentId: "sw-1",
					customType: "swarm-board",
					data: {
						version: 1,
						sessionId: "sess_swarm_1",
						updatedAt: 3000,
						cards: [{ id: "c1", title: "Persisted card", status: "done" }],
					},
				},
			},
		});
		await settle();
		const threadAfterAppend = c.getSnapshot().nodes[0]?.agentThreads?.get("ag-swarm-1");
		expect((threadAfterAppend?.swarmBoard as { cards?: Array<{ status: string }> })?.cards?.[0]?.status).toBe("done");
	});
});

describe("liveBridge", () => {
	const bridge = {
		state: "busy" as const,
		activities: [{ source: "subagents", id: "a1", label: "reviewer", state: "running" as const }],
		activityCount: 1,
		session: { id: "s1", name: "review", cwd: "/home/me/app" },
		model: "magpie/claude-opus-5-5",
		updatedAt: 1,
	};

	it("is the bridge's status while its socket is open", () => {
		expect(liveBridge({ state: "busy", bridge, bridgeConnected: true, unread: false })).toBe(bridge);
	});

	it("drops a closed bridge's activities and model: pi may have been killed while they ran", () => {
		expect(liveBridge({ state: "idle", bridge, bridgeConnected: false, unread: false })).toBeUndefined();
		expect(liveBridge(undefined)).toBeUndefined();
	});
});
