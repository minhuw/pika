import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelClosed, NodeChannel, NodeRequestError } from "../src/nodes/channel";
import { ChannelError, generateIdentity, type Identity, LIMITS, maxInnerJsonForFrame } from "../src/nodes/contract";
import { clientIdentity, MemoryKeyStore } from "../src/nodes/identity";
import { FakeNode, nodeCrypto, settle } from "./support/fakeNode";
import { DEFAULT_HOME, makeTerminal, reply, replyError } from "./support/workspace";

let client: Identity, node: FakeNode;
beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
});
afterEach(() => vi.useRealTimers());
beforeEach(async () => {
	[client, node] = await Promise.all([clientIdentity(new MemoryKeyStore()), FakeNode.create("node-1")]);
});

const sentTypes = (fake: FakeNode) =>
	fake.wire.flatMap((i) => (i.from !== "client" ? [] : "body" in i ? [i.body.t as string] : [`close:${i.close}`]));
const terminal = makeTerminal("t1", { cwd: DEFAULT_HOME, createdAt: 1, argv: [] });

async function openChannel(
	opts: { target?: FakeNode; allow?: boolean; pinned?: string | true; label?: string; maxFrameBytes?: number } = {},
) {
	const target = opts.target ?? node,
		events: string[] = [];
	if (opts.allow) target.allowed.add(client.fingerprint);
	const pinned = opts.pinned === true ? target.identity.fingerprint : opts.pinned;
	const route = target.route();
	if (opts.maxFrameBytes !== undefined) route.maxFrameBytes = () => opts.maxFrameBytes!;
	const channel = new NodeChannel(route, { identity: client, ...(pinned ? { pinned } : {}), ...(opts.label ? { label: opts.label } : {}) });
	channel.onEvent((e) => events.push(e.type));
	await channel.start();
	await settle();
	return { channel, events };
}
async function expectClosedOps(ch: NodeChannel, notify?: Parameters<NodeChannel["notify"]>[0]) {
	await expect(ch.request("term.list", {})).rejects.toBeInstanceOf(ChannelClosed);
	if (notify) await expect(ch.notify(notify)).rejects.toBeInstanceOf(ChannelClosed);
}

describe("the client identity", () => {
	it("is a non-extractable P-256 key, kept across loads", async () => {
		const store = new MemoryKeyStore(),
			first = await clientIdentity(store);
		expect([first.privateKey.extractable, (await clientIdentity(store)).fingerprint]).toEqual([false, first.fingerprint]);
		expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/);
	});
	it("refuses a stored extractable key", async () => {
		const store = new MemoryKeyStore();
		store.identity = await generateIdentity({ extractable: true });
		await expect(clientIdentity(store)).rejects.toThrow(/extractable/);
	});
});

describe("a channel to a pinned node", () => {
	it("handshakes, gets welcome, and carries requests and events", async () => {
		node.onMessage = (msg, fake) => {
			if (msg.type === "term.list") reply(fake, msg.id, { terminals: [terminal] });
			if (msg.type === "term.kill") replyError(fake, msg.id, "not_found", "no such terminal");
		};
		const { channel, events } = await openChannel({ allow: true, pinned: true, label: "Test browser" });
		expect([channel.state.kind, sentTypes(node)]).toEqual(["ready", ["hs1", "hs3"]]);
		await expect(channel.request("term.list", {})).resolves.toEqual({ terminals: [terminal] });
		await expect(channel.request("term.kill", { terminalId: "t9" })).rejects.toBeInstanceOf(NodeRequestError);
		await channel.notify({ type: "term.input", terminalId: "t1", data: "ls\r" });
		await settle();
		expect(node.received.map((m) => m.type)).toEqual(["term.list", "term.kill", "term.input"]);
		await Promise.all([
			node.send({ type: "term.output", terminalId: "t1", seq: 1, data: "hi" }),
			node.send({ type: "term.title", terminalId: "t1", title: "hi" }),
		]);
		await settle();
		expect(events).toEqual(["term.output", "term.title"]);
	});
	it("rejects open requests when the node closes the channel", async () => {
		const { channel } = await openChannel({ allow: true, pinned: true });
		const pending = channel.request("term.list", {});
		await settle();
		node.closeChannel("client_removed");
		await expect(pending).rejects.toBeInstanceOf(ChannelClosed);
		expect(channel.state).toEqual({ kind: "closed", code: "client_removed" });
	});
	it("fails loudly with node_key_changed and sends nothing after hs1", async () => {
		node.allowed.add(client.fingerprint);
		const impostor = await FakeNode.create("node-1"),
			pinned = node.identity.fingerprint;
		const { channel } = await openChannel({ target: impostor, allow: true, pinned });
		expect(channel.state).toEqual({
			kind: "closed",
			code: "node_key_changed",
			reason: expect.any(String),
			nodeFingerprint: impostor.identity.fingerprint,
			pinnedFingerprint: pinned,
		});
		expect(sentTypes(impostor)).toEqual(["hs1", "close:node_key_changed"]);
		await expectClosedOps(channel, { type: "term.input", terminalId: "t1", data: "x" });
		expect(sentTypes(impostor)).toEqual(["hs1", "close:node_key_changed"]);
	});
});

describe("a channel to an unpinned node", () => {
	it("enrols: shows both fingerprints and records the client, sending no record", async () => {
		const { channel } = await openChannel();
		expect(channel.state).toEqual({ kind: "enrol", clientFingerprint: client.fingerprint, nodeFingerprint: node.identity.fingerprint });
		expect([node.pendingEnrolments, sentTypes(node)]).toEqual([[client.fingerprint], ["hs1", "hs3"]]);
		await expectClosedOps(channel);
		expect(sentTypes(node)).toEqual(["hs1", "hs3"]);
	});
	it("asks for confirmation when the node already allows the client, and never sends an inner message", async () => {
		const { channel, events } = await openChannel({ allow: true });
		expect(channel.state).toMatchObject({ kind: "confirm", nodeFingerprint: node.identity.fingerprint, welcome: { node: "node-1" } });
		await expectClosedOps(channel, { type: "term.input", terminalId: "t1", data: "x" });
		await node.send({ type: "term.output", terminalId: "t1", seq: 1, data: "x" });
		await settle();
		expect([events, sentTypes(node), node.received]).toEqual([[], ["hs1", "hs3"], []]);
	});
});

describe("a broken channel", () => {
	it("closes with protocol_error on an inner message that fails its spec", async () => {
		const { channel } = await openChannel({ allow: true, pinned: true });
		await node.send({ type: "term.output", terminalId: "t1", seq: 0, data: "x" });
		await settle();
		expect([channel.state, sentTypes(node).at(-1)]).toEqual([
			expect.objectContaining({ kind: "closed", code: "protocol_error" }),
			"close:protocol_error",
		]);
	});
	it("closes with handshake_timeout when the node never answers", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const route = node.route();
		route.send = () => {};
		const channel = new NodeChannel(route, { identity: client, pinned: "0".repeat(64) });
		await channel.start();
		vi.advanceTimersByTime(10_000);
		expect(channel.state).toEqual({ kind: "closed", code: "handshake_timeout" });
	});
});

describe("pre-seal frame budget guard", () => {
	it("rejects oversized inner JSON with ChannelError('too_large') without closing the channel or drifting counters", async () => {
		node.onMessage = (msg, fake) => {
			if (msg.type === "term.list") reply(fake, msg.id, { terminals: [terminal] });
		};
		// Route omits maxFrameBytes -> defaults to 1 MiB (maxInnerJsonForFrame = 778,122 B).
		const { channel } = await openChannel({ allow: true, pinned: true });
		const wireBefore = node.wire.length;

		// 400 KiB of newlines is <= maxReadBytes (512 KiB) raw, but JSON-escapes to > 800 KiB (> 778,122 B).
		const err = await channel
			.request("fs.write", {
				path: "/tmp/newlines.txt",
				encoding: "utf8",
				data: "\n".repeat(400 * 1024),
				expected: { absent: true },
			})
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(ChannelError);
		expect((err as ChannelError).code).toBe("too_large");

		// Channel stayed open, no wire frames or close were emitted, and subsequent requests succeed.
		expect(channel.state.kind).toBe("ready");
		expect(node.wire).toHaveLength(wireBefore);
		await expect(channel.request("term.list", {})).resolves.toEqual({ terminals: [terminal] });
	});

	it("respects dynamic route.maxFrameBytes() ceilings", async () => {
		node.onMessage = (msg, fake) => {
			if (msg.type === "fs.write") reply(fake, msg.id, { stat: { size: 1, mtimeMs: 1 } });
		};
		const smallFrame = 256 * 1024;
		const smallLimit = maxInnerJsonForFrame(smallFrame);
		const { channel } = await openChannel({ allow: true, pinned: true, maxFrameBytes: smallFrame });

		const tooBig = await channel
			.request("fs.write", {
				path: "/tmp/small-cap.txt",
				encoding: "utf8",
				data: "a".repeat(smallLimit),
				expected: { absent: true },
			})
			.catch((e: unknown) => e);
		expect(tooBig).toBeInstanceOf(ChannelError);
		expect((tooBig as ChannelError).code).toBe("too_large");
		expect(channel.state.kind).toBe("ready");

		// A payload that fits within the smaller frame ceiling succeeds immediately after.
		await expect(
			channel.request("fs.write", {
				path: "/tmp/small-cap.txt",
				encoding: "utf8",
				data: "a".repeat(smallLimit - 512),
				expected: { absent: true },
			}),
		).resolves.toEqual({ stat: { size: 1, mtimeMs: 1 } });

		// A 2 MiB server frame allows records above 778 KiB up to LIMITS.maxRecordBytes.
		const node2 = await FakeNode.create("node-2");
		node2.onMessage = (msg, fake) => {
			if (msg.type === "fs.write") reply(fake, msg.id, { stat: { size: 2, mtimeMs: 2 } });
		};
		const { channel: bigChannel } = await openChannel({ target: node2, allow: true, pinned: true, maxFrameBytes: 2 * 1024 * 1024 });
		await expect(
			bigChannel.request("fs.write", {
				path: "/tmp/newlines-2m.txt",
				encoding: "utf8",
				data: "\n".repeat(400 * 1024),
				expected: { absent: true },
			}),
		).resolves.toEqual({ stat: { size: 2, mtimeMs: 2 } });

		// Still rejects payloads exceeding LIMITS.maxRecordBytes without closing.
		const overRecord = await bigChannel
			.request("fs.write", {
				path: "/tmp/too-big-2m.txt",
				encoding: "utf8",
				data: "a".repeat(LIMITS.maxRecordBytes),
				expected: { absent: true },
			})
			.catch((e: unknown) => e);
		expect(overRecord).toBeInstanceOf(ChannelError);
		expect((overRecord as ChannelError).code).toBe("too_large");
		expect(bigChannel.state.kind).toBe("ready");
	});
});

describe("requestCancelable", () => {
	it("returns requestId immediately and resolves normally when not aborted", async () => {
		let seenId: string | undefined;
		node.onMessage = (msg, fake) => {
			if (msg.type === "term.list") {
				seenId = msg.id;
				reply(fake, msg.id, { terminals: [terminal] });
			}
		};
		const { channel } = await openChannel({ allow: true, pinned: true });
		const controller = new AbortController();
		const { requestId, promise } = channel.requestCancelable("term.list", {}, controller.signal);
		expect(requestId).toMatch(/^r\d+$/);
		await expect(promise).resolves.toEqual({ terminals: [terminal] });
		expect(seenId).toBe(requestId);
		// Aborting after settlement is a no-op.
		controller.abort();
		expect(channel.state.kind).toBe("ready");
	});

	it("rejects immediately with AbortError and sends nothing when signal is already aborted", async () => {
		const { channel } = await openChannel({ allow: true, pinned: true });
		const wireBefore = node.wire.length;
		const controller = new AbortController();
		controller.abort();

		const { requestId, promise } = channel.requestCancelable("term.list", {}, controller.signal);
		expect(requestId).toMatch(/^r\d+$/);
		const err = await promise.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).name).toBe("AbortError");
		expect(node.wire).toHaveLength(wireBefore);
		expect(channel.state.kind).toBe("ready");
	});

	it("rejects with AbortError on in-flight abort and silently suppresses late replies and errors", async () => {
		const deferred: Array<{ id: string; mode: "ok" | "err" }> = [];
		node.onMessage = (msg, fake) => {
			if (msg.type === "term.list") deferred.push({ id: msg.id, mode: "ok" });
			if (msg.type === "term.kill") deferred.push({ id: msg.id, mode: "err" });
			if (msg.type === "term.cwd") reply(fake, msg.id, { cwd: "/work" });
		};
		const { channel } = await openChannel({ allow: true, pinned: true });

		const c1 = new AbortController();
		const req1 = channel.requestCancelable("term.list", {}, c1.signal);
		const c2 = new AbortController();
		const req2 = channel.requestCancelable("term.kill", { terminalId: "t1" }, c2.signal);
		await settle();
		expect(deferred.map((d) => d.id)).toEqual([req1.requestId, req2.requestId]);

		c1.abort("user cancelled");
		c2.abort();

		const [err1, err2] = await Promise.all([req1.promise.catch((e: unknown) => e), req2.promise.catch((e: unknown) => e)]);
		expect(err1).toBeInstanceOf(Error);
		expect((err1 as Error).name).toBe("AbortError");
		expect(err2).toBeInstanceOf(Error);
		expect((err2 as Error).name).toBe("AbortError");

		// Deliver late replies (both success and error) for the aborted requests.
		reply(node, req1.requestId, { terminals: [terminal] });
		replyError(node, req2.requestId, "not_found", "gone");
		await settle();

		// Channel stays healthy and answers subsequent requests cleanly.
		expect(channel.state.kind).toBe("ready");
		await expect(channel.request("term.cwd", { terminalId: "t1" })).resolves.toEqual({ cwd: "/work" });
	});

	it("rejects with ChannelClosed when channel closes before abort and ignores later aborts", async () => {
		const { channel } = await openChannel({ allow: true, pinned: true });
		const controller = new AbortController();
		const { promise } = channel.requestCancelable("term.list", {}, controller.signal);
		await settle();

		node.closeChannel("client_removed");
		await expect(promise).rejects.toBeInstanceOf(ChannelClosed);
		controller.abort();
	});
});
