/** Review 3: the approval banner through its ends, and removing this very browser, with the real NodesClient. */
import { act, cleanup, render, screen } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { NodesClient } from "../../src/nodes/client";
import { type Body, toBase64Url } from "../../src/nodes/contract";
import { clientIdentity, MemoryKeyStore } from "../../src/nodes/identity";
import { NodeClientsPanel } from "../../src/nodes/NodeClientsPanel";
import type { WebSocketLike } from "../../src/nodes/socket";
import { FakeNode, nodeCrypto, settle } from "../support/fakeNode";
import { reply } from "../support/workspace";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
});
afterEach(cleanup);
async function world() {
	const store = new MemoryKeyStore();
	const me = await clientIdentity(store);
	const fakes = [await FakeNode.create("n1"), await FakeNode.create("n2")];
	const waiting: object[] = [];
	for (const f of fakes) {
		const w = f.welcome.bind(f);
		f.welcome = () => ({ ...w(), capabilities: ["terminal", "files", "pair-v2"] });
		f.allowed.add(me.fingerprint);
		await store.pin({ node: f.id, name: f.id, fingerprint: f.identity.fingerprint, publicKey: toBase64Url(f.identity.spki), pinnedAt: 1 });
		f.onMessage = (m, n) => {
			if (m.type === "clients.list") reply(n, m.id, { clients: [], pending: [], pairRequests: f.id === "n1" ? waiting : [] });
			else if (m.type === "term.list") reply(n, m.id, { terminals: [] });
			else if (m.type === "checkouts.list") reply(n, m.id, { checkouts: [], truncated: false });
			// As the daemon does it: the channel of the removed browser is closed inside the removal, before the reply.
			else if (m.type === "clients.remove") n.closeChannel("client_removed");
		};
	}
	const create = (): WebSocketLike => {
		const routes = new Map<string, ReturnType<FakeNode["route"]>>();
		let seq = 0;
		const s = {
			readyState: 1,
			onopen: null,
			onmessage: null,
			onclose: null,
			onerror: null,
			close() {},
			send(t: string) {
				const f = JSON.parse(t) as { type: string; ref: string; node: string; channel: string; body: Body; code: string };
				if (f.type === "open") {
					const c = `c${++seq}`;
					const r = fakes.find((x) => x.id === f.node)!.route(c);
					r.onFrame = (body) => emit({ type: "frame", channel: c, body });
					r.onClose = (code) => emit({ type: "close", channel: c, code });
					routes.set(c, r);
					emit({ type: "opened", ref: f.ref, channel: c, node: f.node });
				} else if (f.type === "frame") routes.get(f.channel)?.send(f.body);
				else if (f.type === "close") routes.get(f.channel)?.close(f.code);
			},
		} as unknown as WebSocketLike;
		const emit = (f: object) => queueMicrotask(() => s.onmessage?.(new MessageEvent("message", { data: JSON.stringify(f) })));
		queueMicrotask(() => {
			s.onopen?.(new Event("open"));
			emit({
				type: "welcome",
				serverVersion: "1",
				transportVersion: 2,
				limits: { heartbeatSeconds: 20, maxFrameBytes: 1 << 20, maxChannels: 9 },
			});
			emit({ type: "nodes", items: fakes.map((f) => ({ id: f.id, name: f.id, online: true })) });
		});
		return s;
	};
	const client = new NodesClient({ socketUrl: "ws://x", store, label: "L", socket: { create } });
	await client.start();
	await settle();
	return { client, fakes, waiting, me };
}
/** Settings shows the panel only while the channel is there (NodesSettingsSection.tsx, activeConnected). */
function Section({ client }: { client: NodesClient }) {
	useSyncExternalStore(client.subscribe, client.getSnapshot);
	return client.channel("n1") ? <NodeClientsPanel nodeId="n1" nodeName="n1" client={client} /> : <p>not connected</p>;
}
const code = () => document.querySelector("[data-pair-approve-code]")?.textContent;
const calm = () =>
	act(async () => {
		await settle();
	});

it("banner: the value of the node; gone when resolved, expired, or the channel drops; back only if the node still lists it", async () => {
	const { client, fakes, waiting } = await world();
	render(<Section client={client} />);
	await calm();
	const ask = async (pid: string, checkCode: string, ms = 200_000) => {
		await act(async () => {
			await fakes[0]!.send({ type: "clients.pair_requested", pid, label: "Phone", checkCode, expiresAt: Date.now() + ms });
			await settle();
		});
	};
	const out: Record<string, unknown> = {};
	await ask("AAAAAAAA", "4829");
	expect(code()).toBe("4829");
	for (const outcome of ["cancelled", "denied", "expired", "conflict"] as const) {
		await ask("AAAAAAAA", "4829");
		await act(async () => {
			await fakes[0]!.send({ type: "clients.pair_resolved", pid: "AAAAAAAA", outcome });
			await settle();
		});
		expect(code()).toBeUndefined();
		out[outcome] = /cancelled|denied|expired/i.exec(document.body.textContent!)?.[0] ?? "no word";
	}
	await ask("BBBBBBBB", "1111", 1_500);
	await act(async () => {
		await new Promise((r) => setTimeout(r, 2_600));
	});
	expect(code()).toBeUndefined();
	await ask("CCCCCCCC", "2222");
	waiting.push({ pid: "CCCCCCCC", label: "Phone", checkCode: "2222", expiresAt: Date.now() + 200_000, createdAt: Date.now() });
	fakes[0]!.closeChannel("disconnected");
	await calm();
	await calm();
	expect(code()).toBe("2222");
	waiting.length = 0;
	fakes[0]!.closeChannel("node_offline");
	await calm();
	await calm();
	expect(client.channel("n1")).toBeDefined();
	expect(code()).toBeUndefined();
	console.log("BANNER", JSON.stringify(out));
	client.dispose();
});
it("removing this browser here and elsewhere counts the closed channel as a failure", async () => {
	const { client, me } = await world();
	const res = await client.removeClientAcrossNodes(["n1", "n2"], me.fingerprint);
	await settle();
	console.log("SELF", JSON.stringify(res), JSON.stringify(client.getSnapshot().nodes.map((n) => n.link)));
	expect(res.failed).toEqual([]);
	client.dispose();
});
void screen;
