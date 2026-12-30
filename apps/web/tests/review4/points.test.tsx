/** Review 4, web half: each test states a promise; a red one is a broken promise. */
import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { MemoryRouter, useNavigate } from "react-router";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { AppProviders, AppRoutes } from "../../src/App";
import { PikaApi } from "../../src/lib/api";
import { NodesClient } from "../../src/nodes/client";
import { type Body, fingerprintHexToBase64Url, formatPairLink, parsePairLink, toBase64Url } from "../../src/nodes/contract";
import { clientIdentity, MemoryKeyStore } from "../../src/nodes/identity";
import { NodeClientsPanel } from "../../src/nodes/NodeClientsPanel";
import { PairFlow } from "../../src/nodes/PairFlow";
import { NodesClientFactory } from "../../src/nodes/runtime";
import type { WebSocketLike } from "../../src/nodes/socket";
import { NodeGate } from "../../src/pages/workspace/WorkspaceSidebars";
import { FakeNode, nodeCrypto, settle, socketTo } from "../support/fakeNode";
import { renderWithApi } from "../support/render";
import { createFakeServer } from "../support/server";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	sessionStorage.clear();
});
const rnd = (n: number) => toBase64Url(nodeCrypto.getRandomValues(new Uint8Array(n)));
const linkText = (f: FakeNode, mode: "direct" | "confirm_on_approver" = "direct") =>
	formatPairLink({
		origin: "https://pika.example",
		nodeId: f.id,
		pid: rnd(6),
		secret: rnd(16),
		nodeFingerprintB64: fingerprintHexToBase64Url(f.identity.fingerprint)!,
		mode,
	});
const q = (s: string) => document.querySelector<HTMLButtonElement>(s);
const says = () => (document.body.textContent ?? "").replace(/\s+/g, " ").slice(0, 200);
const pinOf = (f: FakeNode, name = "Mac") => ({
	node: f.id,
	fingerprint: f.identity.fingerprint,
	publicKey: toBase64Url(f.identity.spki),
	name,
	pinnedAt: 1,
});
const calm = () =>
	act(async () => {
		await settle();
	});

/** One node; the socket opens when `go()` is called, the list and `opened` can be held back. */
function hub(fake: FakeNode, o: { holdOpened?: boolean; holdList?: boolean; auto?: boolean } = {}) {
	const h = {
		o,
		go: () => {},
		opened: () => {},
		list: () => {},
		drop: (_c: string) => {},
		opens: 0,
		lose: () => {},
		create: null as unknown as () => WebSocketLike,
	};
	h.create = () => {
		const routes = new Map<string, ReturnType<FakeNode["route"]>>();
		let seq = 0;
		const s = {
			readyState: 0,
			onopen: null,
			onmessage: null,
			onclose: null,
			onerror: null,
			close() {},
			send(t: string) {
				const f = JSON.parse(t) as { type: string; ref: string; node: string; channel: string; body: Body; code: string };
				if (f.type === "open") {
					h.opens++;
					const c = `c${++seq}`;
					const r = fake.route(c);
					r.onFrame = (body) => emit({ type: "frame", channel: c, body });
					r.onClose = (code) => emit({ type: "close", channel: c, code });
					routes.set(c, r);
					h.drop = (code) => emit({ type: "close", channel: c, code });
					h.opened = () => emit({ type: "opened", ref: f.ref, channel: c, node: f.node });
					if (!h.o.holdOpened) h.opened();
				} else if (f.type === "frame") routes.get(f.channel)?.send(f.body);
				else if (f.type === "close") routes.get(f.channel)?.close(f.code);
			},
		} as unknown as WebSocketLike;
		const emit = (f: object) => queueMicrotask(() => s.onmessage?.(new MessageEvent("message", { data: JSON.stringify(f) })));
		h.list = () => emit({ type: "nodes", items: [{ id: fake.id, name: "Mac", online: true }] });
		h.lose = () => s.onclose?.({ code: 1006, reason: "" } as CloseEvent);
		h.go = () => {
			(s as { readyState: number }).readyState = 1;
			s.onopen?.(new Event("open"));
			emit({
				type: "welcome",
				serverVersion: "1",
				transportVersion: 2,
				limits: { heartbeatSeconds: 20, maxFrameBytes: 1 << 20, maxChannels: 9 },
			});
			if (!h.o.holdList) h.list();
		};
		if (h.o.auto !== false) queueMicrotask(() => h.go());
		return s;
	};
	return h;
}
async function started(h: ReturnType<typeof hub>, store = new MemoryKeyStore(), backoffMs = [500]) {
	const client = new NodesClient({ socketUrl: "ws://x", store, label: "Chrome", socket: { create: h.create, backoffMs } });
	await client.start();
	await settle();
	return { client, store };
}
function Live({ client, link }: { client: NodesClient; link: string }) {
	const snap = useSyncExternalStore(client.subscribe, client.getSnapshot);
	const parsed = parsePairLink(link)!;
	const view = snap.nodes.find((n) => n.info.id === parsed.nodeId);
	return <PairFlow client={client} parsed={parsed} {...(view ? { view } : {})} onCancel={() => {}} />;
}
const linkOf = (c: NodesClient) => c.getSnapshot().nodes[0]?.link;

it("a: Cancel before the server answers `open` really cancels", async () => {
	const fake = await FakeNode.create("n1");
	const h = hub(fake, { holdOpened: true });
	const { client, store } = await started(h);
	fake.allowed.add(client.identityFingerprint()!);
	render(<Live client={client} link={linkText(fake)} />);
	fireEvent.click(q("[data-pair-connect]")!);
	await calm();
	fireEvent.click(q("[data-pair-cancel]")!);
	await calm();
	h.opened();
	await calm();
	console.log(
		"A",
		linkOf(client)?.kind,
		"pins",
		(await store.pins()).length,
		"sent",
		fake.wire.map((w) => ("body" in w ? w.body.t : w.close)),
	);
	expect(await store.pins()).toEqual([]);
	client.dispose();
});
it("b: leaving the page with a Connect in the queue: it does not fire later", async () => {
	const fake = await FakeNode.create("n1");
	const h = hub(fake, { auto: false });
	const { client, store } = await started(h);
	fake.allowed.add(client.identityFingerprint()!);
	const r = render(<Live client={client} link={linkText(fake)} />);
	fireEvent.click(q("[data-pair-connect]")!);
	await calm();
	r.unmount();
	h.go();
	await calm();
	console.log("B opens", h.opens, "pins", (await store.pins()).length);
	expect(await store.pins()).toEqual([]);
	client.dispose();
});
it("b2: Cancel with a Connect in the queue: it does not fire later", async () => {
	const fake = await FakeNode.create("n1");
	const h = hub(fake, { auto: false });
	const { client } = await started(h);
	render(<Live client={client} link={linkText(fake)} />);
	fireEvent.click(q("[data-pair-connect]")!);
	await calm();
	fireEvent.click(q("[data-pair-cancel]")!);
	h.go();
	await calm();
	expect(h.opens).toBe(0);
	client.dispose();
});
it("c: Cancel while waiting, at a machine pinned before: the digits go", async () => {
	const fake = await FakeNode.create("n1");
	const store = new MemoryKeyStore();
	await store.pin(pinOf(fake));
	const h = hub(fake);
	const { client } = await started(h, store);
	const text = linkText(fake, "confirm_on_approver");
	const parsed = parsePairLink(text)!;
	fake.allowed.add(client.identityFingerprint()!);
	fake.welcome = () => ({ type: "hs_wait", pid: parsed.pid, checkCode: "4829", remainingMs: 200_000 }) as never;
	render(<Live client={client} link={text} />);
	fireEvent.click(q("[data-pair-connect]")!);
	await calm();
	expect(q("[data-pair-check-code]")).toBeTruthy();
	fireEvent.click(q("[data-pair-cancel]")!);
	await calm();
	cleanup();
	await settle();
	renderWithApi(<NodeGate client={client} view={client.getSnapshot().nodes[0]!} />, createFakeServer({}).fetch);
	await calm();
	console.log("C", linkOf(client)?.kind, says());
	expect(q("[data-pair-check-code]")).toBeNull();
	client.dispose();
});
it("d: Connect while the socket waits for its next try: the page does not say it ended", async () => {
	const fake = await FakeNode.create("n1");
	const h = hub(fake, { auto: false });
	const { client } = await started(h, undefined, [60_000]);
	h.lose();
	await settle();
	render(<Live client={client} link={linkText(fake)} />);
	fireEvent.click(q("[data-pair-connect]")!);
	await calm();
	console.log("D status", client.getSnapshot().status, says());
	expect(q("[data-pair-error]")).toBeNull();
	client.dispose();
});
it("e: Connect before the list of machines came: the name kept is the machine's, not its id", async () => {
	const fake = await FakeNode.create("n1");
	const h = hub(fake, { holdList: true });
	const { client, store } = await started(h);
	fake.allowed.add(client.identityFingerprint()!);
	render(<Live client={client} link={linkText(fake)} />);
	fireEvent.click(q("[data-pair-connect]")!);
	await calm();
	console.log("E before the list", says());
	h.list();
	await calm();
	console.log("E", JSON.stringify((await store.pins()).map((p) => [p.name, p.nameLocked])), client.getSnapshot().nodes[0]?.info.name);
	expect(client.getSnapshot().nodes[0]!.info.name).toBe("Mac");
	client.dispose();
});
it("f: a second link for a machine that is connected does not cut the connection", async () => {
	const fake = await FakeNode.create("n1");
	const store = new MemoryKeyStore();
	fake.allowed.add((await clientIdentity(store)).fingerprint);
	await store.pin(pinOf(fake));
	let client!: NodesClient;
	let go: (to: string) => void = () => {};
	const Nav = () => {
		go = useNavigate();
		return null;
	};
	const hash = () => {
		const l = linkText(fake);
		return `/pair/n1${l.slice(l.indexOf("#"))}`;
	};
	const err = vi.spyOn(console, "error");
	render(
		<AppProviders
			api={new PikaApi("/", createFakeServer({}).fetch)}
			queryClient={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
		>
			<NodesClientFactory.Provider value={(o) => (client = new NodesClient({ ...o, store, socket: { create: socketTo(fake, "Mac") } }))}>
				<MemoryRouter initialEntries={[hash()]}>
					<Nav />
					<AppRoutes />
				</MemoryRouter>
			</NodesClientFactory.Provider>
		</AppProviders>,
	);
	await waitFor(() => expect(q("[data-pair-already-connected]")).toBeTruthy(), { timeout: 15_000 });
	expect(client.channel("n1")).toBeDefined();
	await act(async () => {
		go(hash());
		await settle();
	});
	console.log(
		"F link",
		linkOf(client)?.kind,
		"channel",
		Boolean(client.channel("n1")),
		"render warnings",
		err.mock.calls.filter((c) => String(c[0]).includes("Cannot update a component")).length,
		says(),
	);
	expect(client.channel("n1")).toBeDefined();
}, 30_000);
it("g: a link without a mode refuses hs_wait", async () => {
	const fake = await FakeNode.create("n1");
	const { client } = await started(hub(fake));
	fake.allowed.add(client.identityFingerprint()!);
	const l = linkText(fake);
	const compact = `n1${l.slice(l.indexOf("#"))}`;
	const parsed = parsePairLink(compact)!;
	expect(parsed.modeHint).toBeUndefined();
	fake.welcome = () => ({ type: "hs_wait", pid: parsed.pid, checkCode: "4829", remainingMs: 200_000 }) as never;
	client.connectWithPairLink(parsed);
	await settle();
	expect(linkOf(client)).toMatchObject({ kind: "closed", code: "protocol_error" });
	client.dispose();
});
it("h: a machine pinned before, the channel drops while waiting: the reason is the lost connection", async () => {
	const fake = await FakeNode.create("n1");
	const store = new MemoryKeyStore();
	await store.pin(pinOf(fake));
	const h = hub(fake);
	const { client } = await started(h, store);
	const text = linkText(fake, "confirm_on_approver");
	const me = client.identityFingerprint()!;
	fake.allowed.add(me);
	fake.welcome = () => ({ type: "hs_wait", pid: parsePairLink(text)!.pid, checkCode: "4829", remainingMs: 200_000 }) as never;
	render(<Live client={client} link={text} />);
	fireEvent.click(q("[data-pair-connect]")!);
	await calm();
	fake.allowed.delete(me);
	h.drop("node_offline");
	await calm();
	console.log("H", linkOf(client)?.kind, says());
	expect(says()).not.toMatch(/not allowed/i);
	client.dispose();
});

function panel(over: object = {}) {
	const snap = { status: "open", nodes: ["n1", "n9"].map((id) => ({ info: { id, name: id, online: true }, link: { kind: "ready" } })) };
	return {
		subscribe: () => () => {},
		getSnapshot: () => snap,
		hasCapability: () => true,
		identityFingerprint: () => "11".repeat(32),
		onEvent: () => () => {},
		findClientOnOtherNodes: async () => [],
		listClients: async () => ({
			clients: [{ fingerprint: "22".repeat(32), label: "Phone", addedAt: Date.now(), publicKey: "k", role: "admin" }],
			pending: [],
		}),
		...over,
	} as never;
}
it("i: a failed removal at one machine alone stays across a change of machine", async () => {
	const client = panel({
		removeClient: async () => {
			throw new Error("disk is full");
		},
	});
	const r = render(<NodeClientsPanel nodeId="n1" nodeName="A" client={client} supportsPairV2 />);
	await calm();
	await new Promise((x) => setTimeout(x, 550));
	fireEvent.click(q("[data-remove-client]")!);
	await new Promise((x) => setTimeout(x, 550));
	fireEvent.click(q("[data-confirm-remove-client]")!);
	await calm();
	expect(says()).toContain("disk is full");
	r.rerender(<NodeClientsPanel nodeId="n9" nodeName="B" client={client} supportsPairV2 />);
	await calm();
	console.log("I", says());
	expect(document.body.textContent).toContain("disk is full");
});
it("j: an invite asked for at A does not appear under B", async () => {
	let answer: (v: object) => void = () => {};
	const client = panel({
		createPairInvite: () =>
			new Promise((ok) => {
				answer = ok;
			}),
	});
	const r = render(<NodeClientsPanel nodeId="n1" nodeName="A" client={client} supportsPairV2 />);
	await calm();
	fireEvent.click(q("[data-add-browser-btn]")!);
	r.rerender(<NodeClientsPanel nodeId="n9" nodeName="B" client={client} supportsPairV2 />);
	await calm();
	await act(async () => {
		answer({ pid: rnd(6), secret: rnd(16), nodeFingerprint: "ab".repeat(32), remainingMs: 200_000 });
		await settle();
	});
	console.log("J", says());
	expect(q("[data-pair-invite-panel]")).toBeNull();
});
it("k: matches found for one browser are not offered for another", async () => {
	const late: ((v: object[]) => void)[] = [];
	const two = ["22", "55"].map((x) => ({ fingerprint: x.repeat(32), label: `P${x}`, addedAt: 1, publicKey: "k", role: "admin" }));
	const client = panel({
		listClients: async () => ({ clients: two, pending: [] }),
		findClientOnOtherNodes: () => new Promise((ok) => late.push(ok)),
	});
	render(<NodeClientsPanel nodeId="n1" nodeName="A" client={client} supportsPairV2 />);
	await calm();
	for (const x of ["22", "55"]) {
		await new Promise((ok) => setTimeout(ok, 550));
		fireEvent.click(q(`[data-remove-client="${x.repeat(32)}"]`)!);
	}
	await act(async () => {
		late[1]!([]);
		await settle();
		late[0]!([{ nodeId: "n2", nodeName: "Studio" }]);
		await settle();
	});
	console.log("K", says());
	expect(screen.queryByRole("checkbox")).toBeNull();
});
