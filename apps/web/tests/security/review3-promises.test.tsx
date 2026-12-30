/**
 * Review-3 web promise regression suite (B1, B2, S3, S7, Item 1 drawn digits).
 * Mirrors every promise from `review3/promises.test.tsx`, updated for Item 1 (node-drawn `checkCode`
 * inside encrypted `hs_wait` + `mode: "confirm_on_approver"`) and S3 (no local wall-clock expiry).
 */
import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { MemoryRouter, useNavigate } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AppProviders, AppRoutes } from "../../src/App";
import { PikaApi } from "../../src/lib/api";
import { NodeChannel } from "../../src/nodes/channel";
import { NodesClient } from "../../src/nodes/client";
import {
	answerHandshake,
	type Body,
	fingerprintHexToBase64Url,
	finishNodeHandshake,
	formatPairLink,
	generateIdentity,
	type NodePending,
	parseChannelBody,
	parsePairLink,
	toBase64Url,
} from "../../src/nodes/contract";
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
	vi.useRealTimers();
	vi.restoreAllMocks();
	sessionStorage.clear();
});

const rnd = (n: number) => toBase64Url(nodeCrypto.getRandomValues(new Uint8Array(n)));
const linkText = (fake: FakeNode, mode: "direct" | "confirm_on_approver" = "direct", exp?: number) =>
	formatPairLink({
		origin: "https://pika.example",
		nodeId: fake.id,
		pid: rnd(6),
		secret: rnd(16),
		nodeFingerprintB64: fingerprintHexToBase64Url(fake.identity.fingerprint)!,
		...(exp !== undefined ? { expiresAt: Date.now() + exp } : {}),
		mode,
	});
const q = <T extends HTMLElement = HTMLButtonElement>(s: string) => document.querySelector<T>(s);
const says = () => (document.body.textContent ?? "").replace(/\s+/g, " ").slice(0, 260);
const pinOf = (fake: FakeNode, name: string) => ({
	node: fake.id,
	fingerprint: fake.identity.fingerprint,
	publicKey: toBase64Url(fake.identity.spki),
	name,
	pinnedAt: 1,
});

function hub(nodes: { fake: FakeNode; name: string }[], opts: { refuse?: string; mute?: boolean } = {}) {
	const h = { opts, close: (_code: string) => {}, list: (_items: object[]) => {}, create: null as unknown as () => WebSocketLike };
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
			send(text: string) {
				const f = JSON.parse(text) as { type: string; ref: string; node: string; channel: string; body: Body; code: string };
				if (f.type === "open") {
					if (h.opts.refuse) return emit({ type: "refused", ref: f.ref, code: h.opts.refuse });
					const channel = `c${++seq}`;
					const route = nodes.find((n) => n.fake.id === f.node)!.fake.route(channel);
					route.onFrame = (body) => emit({ type: "frame", channel, body });
					route.onClose = (code) => emit({ type: "close", channel, code });
					routes.set(channel, route);
					emit({ type: "opened", ref: f.ref, channel, node: f.node });
					h.close = (code) => emit({ type: "close", channel, code });
				} else if (f.type === "frame") routes.get(f.channel)?.send(f.body);
				else if (f.type === "close") routes.get(f.channel)?.close(f.code);
			},
		} as unknown as WebSocketLike;
		const emit = (f: object) => queueMicrotask(() => s.onmessage?.(new MessageEvent("message", { data: JSON.stringify(f) })));
		h.list = (items) => emit({ type: "nodes", items });
		if (!h.opts.mute) {
			queueMicrotask(() => {
				(s as { readyState: number }).readyState = 1;
				s.onopen?.(new Event("open"));
				emit({
					type: "welcome",
					serverVersion: "1",
					transportVersion: 2,
					limits: { heartbeatSeconds: 20, maxFrameBytes: 1 << 20, maxChannels: 9 },
				});
				h.list(nodes.map((n) => ({ id: n.fake.id, name: n.name, online: true })));
			});
		}
		return s;
	};
	return h;
}
async function started(h: ReturnType<typeof hub>, store = new MemoryKeyStore()) {
	const client = new NodesClient({ socketUrl: "ws://x", store, label: "Chrome", socket: { create: h.create } });
	await client.start();
	await settle();
	return { client, store };
}
function LiveFlow({ client, link, id }: { client: NodesClient; link: string; id: string }) {
	const snap = useSyncExternalStore(client.subscribe, client.getSnapshot);
	const view = snap.nodes.find((n) => n.info.id === id);
	return <PairFlow client={client} parsed={parsePairLink(link)!} {...(view ? { view } : {})} onCancel={() => {}} />;
}
const press = async () => {
	fireEvent.click(q("[data-pair-connect]")!);
	await act(async () => {
		await settle();
	});
};

describe("B2 & S7: every end after Connect shows a distinct error, never a dead Connect button", () => {
	it.each(["too_many_channels", "node_offline", "unknown_node"])("the server refuses the channel: %s", async (code) => {
		const fake = await FakeNode.create("n1");
		const { client } = await started(hub([{ fake, name: "Mac" }], { refuse: code }));
		render(<LiveFlow client={client} link={linkText(fake)} id="n1" />);
		await press();
		expect(q("[data-pair-error]")).toBeTruthy();
		expect(q("[data-pair-connect]")).toBeNull();
		client.dispose();
	});
	it("Connect before the socket is open waits for the socket", async () => {
		const fake = await FakeNode.create("n1");
		const { client } = await started(hub([{ fake, name: "Mac" }], { mute: true }));
		render(<LiveFlow client={client} link={linkText(fake)} id="n1" />);
		await press();
		expect(q("[data-pair-connecting]")).toBeTruthy();
		expect(q("[data-pair-connect]")).toBeNull();
		client.dispose();
	});
	it("the machine leaves the list while the handshake runs", async () => {
		const fake = await FakeNode.create("n1");
		const h = hub([{ fake, name: "Mac" }]);
		const { client } = await started(h);
		vi.spyOn(fake, "deliver").mockImplementation(() => {});
		render(<LiveFlow client={client} link={linkText(fake)} id="n1" />);
		await press();
		expect(q("[data-pair-connecting]")).toBeTruthy();
		h.list([]);
		await act(async () => {
			await settle();
		});
		expect(q("[data-pair-error='node_offline']")).toBeTruthy();
		expect(q("[data-pair-connect]")).toBeNull();
		client.dispose();
	});
	it("a machine pinned before: channel drop shows error, never falls back to Connect", async () => {
		const fake = await FakeNode.create("n1");
		const store = new MemoryKeyStore();
		await store.pin(pinOf(fake, "Mac"));
		const h = hub([{ fake, name: "Mac" }]);
		const { client } = await started(h, store);
		const real = fake.deliver.bind(fake);
		const mute = vi.spyOn(fake, "deliver").mockImplementation(() => {});
		render(<LiveFlow client={client} link={linkText(fake)} id="n1" />);
		await press();
		mute.mockImplementation(real);
		h.close("disconnected");
		await act(async () => {
			await settle();
		});
		expect(q("[data-pair-connect]")).toBeNull();
		expect(q("[data-pair-error]")).toBeTruthy();
		client.dispose();
	});
	it("each close code renders an accurate reason and never shows Connect", () => {
		const expectations: Record<string, RegExp> = {
			closed: /Connection interrupted/i,
			node_offline: /is offline/i,
			disconnected: /Connection interrupted/i,
			too_many_channels: /Too many open connections/i,
			handshake_timeout: /Connection timed out/i,
			handshake_failed: /Secure handshake failed/i,
			unsupported_version: /Update required/i,
			client_not_allowed: /Browser not allowed/i,
			client_removed: /browser was removed/i,
			node_key_changed: /key changed/i,
			node_key_mismatch: /Could not verify/i,
			pair_token_invalid: /no longer valid/i,
			pair_token_expired: /This link expired/i,
			pair_token_used: /already used/i,
			pair_token_conflict: /invite was cancelled/i,
			pair_denied: /request denied/i,
			protocol_error: /Secure handshake failed/i,
		};
		for (const [code, rx] of Object.entries(expectations)) {
			const v = (link: object) => ({ info: { id: "n1", name: "Mac", online: true }, link }) as never;
			const snap = { status: "open", nodes: [] };
			const client = { subscribe: () => () => {}, getSnapshot: () => snap, connectWithPairLink() {}, cancelPairConnect() {} } as never;
			const fake = parsePairLink(`n1#${rnd(6)}.${rnd(16)}.${rnd(32)}`)!;
			const r = render(<PairFlow client={client} parsed={fake} view={v({ kind: "idle" })} onCancel={() => {}} />);
			fireEvent.click(q("[data-pair-connect]")!);
			r.rerender(<PairFlow client={client} parsed={fake} view={v({ kind: "closed", code })} onCancel={() => {}} />);
			expect(document.querySelector("h1")?.textContent ?? "", code).toMatch(rx);
			expect(q("[data-pair-connect]"), code).toBeNull();
			cleanup();
		}
	});
});

describe("B1 & S7: machine naming and cross-machine paste", () => {
	it("B1: a link pasted at machine A that belongs to machine B is never shown as A", async () => {
		const [a, b] = [await FakeNode.create("node-a"), await FakeNode.create("node-b")];
		const h = hub([
			{ fake: a, name: "Laptop A" },
			{ fake: b, name: "Server B" },
		]);
		const { client } = await started(h);
		b.allowed.add(client.identityFingerprint()!);
		renderWithApi(
			<NodeGate client={client} view={client.getSnapshot().nodes.find((n) => n.info.id === "node-a")!} />,
			createFakeServer({}).fetch,
		);
		fireEvent.click(screen.getByRole("button", { name: "Paste link" }));
		fireEvent.change(screen.getByLabelText("Paste pair link"), { target: { value: linkText(b) } });
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));
		await settle();
		const heading = document.querySelector("h1")?.textContent ?? "";
		expect(heading).toContain("Server B");
		expect(heading).not.toContain("Laptop A");
		client.dispose();
	});
	it("S7: a machine renamed before the update keeps its present name in the workspace", async () => {
		const fake = await FakeNode.create("n1");
		const store = new MemoryKeyStore();
		await store.pin(pinOf(fake, "name when it was pinned"));
		const { client } = await started(hub([{ fake, name: "name the owner gave since" }]), store);
		expect(client.getSnapshot().nodes[0]!.info.name).toBe("name the owner gave since");
		client.dispose();
	});
	it("New machine without a view, and equal name while only pins are known", () => {
		const snap = { status: "connecting", nodes: [], pins: [{ node: "n-old", name: "N1", fingerprint: "x" }] };
		const client = { subscribe: () => () => {}, getSnapshot: () => snap } as never;
		render(<PairFlow client={client} parsed={parsePairLink(`n1#${rnd(6)}.${rnd(16)}.${rnd(32)}`)!} onCancel={() => {}} />);
		expect(q("[data-pair-new-machine]")).toBeTruthy();
		expect(q("[data-pair-name-clash]")).toBeTruthy();
	});
});

describe("S3 & Item 1: clock skew immunity and direct-link hs_wait rejection", () => {
	const shift = (ms: number) => vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
	it.each([10, -60])("a fresh link, page clock %i minutes off", async (min) => {
		const fake = await FakeNode.create("n1");
		const link = linkText(fake, "direct", 290_000);
		shift(min * 60_000);
		const snap = { nodes: [] };
		const client = { subscribe: () => () => {}, getSnapshot: () => snap } as never;
		render(<PairFlow client={client} parsed={parsePairLink(link)!} onCancel={() => {}} />);
		expect(q("[data-pair-connect]")).toBeTruthy();
		expect(says()).not.toMatch(/6[0-9]:[0-9]{2}/);
	});
	it.each([10, -60])("a fresh request for the approving page, clock %i minutes off", async (min) => {
		const req = { pid: "AAAAAAAA", label: "Phone", checkCode: "4829", remainingMs: 290_000, createdAt: Date.now() };
		shift(min * 60_000);
		const p = panelClient({ pairRequests: [req] });
		render(<NodeClientsPanel nodeId="n1" nodeName="Mac" client={p.client} supportsPairV2 />);
		await act(async () => {
			await settle();
		});
		expect(q("[data-allow-pair]")).toBeTruthy();
		expect(says()).not.toMatch(/6[0-9]:[0-9]{2}/);
	});
	it("encrypted hs_wait on direct link closes channel; confirm link waits monotonically even with skewed clock", async () => {
		const run = async (mode: "direct" | "confirm_on_approver", waitPayload: object) => {
			const [me, node] = [await clientIdentity(new MemoryKeyStore()), await generateIdentity()];
			let pending: NodePending;
			const parsed = parsePairLink(
				formatPairLink({
					nodeId: "n1",
					pid: rnd(6),
					secret: rnd(16),
					nodeFingerprintB64: fingerprintHexToBase64Url(node.fingerprint)!,
					mode,
				}),
			)!;
			const route = {
				channel: "c",
				node: "n1",
				close() {},
				onClose() {},
				onFrame: (_b: Body) => {},
				send(body: Body) {
					queueMicrotask(async () => {
						const m = parseChannelBody(body);
						if (!m.ok) return;
						if (m.message.t === "hs1") {
							const a = await answerHandshake(node, { channel: "c", node: "n1" }, m.message);
							pending = a.pending;
							route.onFrame(a.hs2 as unknown as Body);
						} else if (m.message.t === "hs3") {
							const { session } = await finishNodeHandshake(pending, m.message);
							route.onFrame((await session.seal(JSON.stringify({ type: "hs_wait", pid: parsed.pid, ...waitPayload }))) as unknown as Body);
						}
					});
				},
			};
			const ch = new NodeChannel(route, {
				identity: me,
				pair: { pid: parsed.pid, secret: parsed.secret, expectedNodeFingerprintB64: parsed.nodeFingerprintB64, mode },
			});
			await ch.start();
			await settle();
			return ch;
		};
		expect((await run("direct", { checkCode: "4829", remainingMs: 290_000 })).state).toMatchObject({
			kind: "closed",
			code: "protocol_error",
		});
		const ch = await run("confirm_on_approver", { checkCode: "4829", remainingMs: 290_000 });
		expect(ch.state).toMatchObject({ kind: "awaiting_approval", checkCode: "4829" });
		await new Promise((r) => setTimeout(r, 1_500));
		expect(ch.state.kind).toBe("awaiting_approval");
	});
});

function panelClient(view: object, over: object = {}) {
	let snap = {
		status: "open",
		nodes: ["n1", "n9"].map((id) => ({ info: { id, name: id, online: true }, link: { kind: "ready" }, ...view })),
	};
	const subs = new Set<() => void>();
	const calls: string[] = [];
	let on: (n: string, e: object) => void = () => {};
	const list = {
		clients: ["22", "55"].map((x) => ({
			fingerprint: x.repeat(32),
			label: `Phone ${x}`,
			addedAt: Date.now(),
			publicKey: "k",
			role: "admin",
		})),
		pending: [],
	};
	const client = {
		subscribe: (f: () => void) => {
			subs.add(f);
			return () => subs.delete(f);
		},
		getSnapshot: () => snap,
		hasCapability: () => true,
		identityFingerprint: () => "11".repeat(32),
		onEvent: (f: typeof on) => {
			on = f;
			return () => {};
		},
		listClients: async () => structuredClone(list),
		approvePairRequest: async () => {
			calls.push("allow");
		},
		denyPairRequest: async () => {},
		findClientOnOtherNodes: async () => [{ nodeId: "n2", nodeName: "Studio" }],
		removeClientAcrossNodes: async () => ({ removed: ["n1"], failed: [{ nodeId: "n2", nodeName: "Studio", reason: "offline" }] }),
		...over,
	} as never;
	return {
		client,
		calls,
		emit: (e: object) => on("n1", e),
		set: (v: object) => {
			snap = { status: "open", nodes: snap.nodes.map((n) => ({ ...n, ...v })) };
			for (const s of subs) s();
		},
	};
}

describe("S7: removal failure persists across reload, nodeId switch, and unmount/remount", () => {
	async function failed() {
		const p = panelClient({});
		const r = render(<NodeClientsPanel nodeId="n1" nodeName="Mac" client={p.client} supportsPairV2 />);
		await act(async () => {
			await settle();
		});
		await new Promise((x) => setTimeout(x, 550));
		fireEvent.click(q(`[data-remove-client='${"22".repeat(32)}']`)!);
		fireEvent.click(await screen.findByRole("checkbox"));
		await new Promise((x) => setTimeout(x, 550));
		fireEvent.click(q("[data-confirm-remove-client]")!);
		await act(async () => {
			await settle();
		});
		expect(q("[data-remove-failure-banner]")).toBeTruthy();
		return { ...p, r };
	}
	it("persists across reload, machine switch, and panel unmount/remount until dismissed", async () => {
		const { emit, client, r } = await failed();
		await act(async () => {
			emit({ type: "clients.pair_resolved", pid: "x", outcome: "approved" });
			await settle();
		});
		expect(q("[data-remove-failure-banner]")).toBeTruthy();
		r.rerender(<NodeClientsPanel nodeId="n9" nodeName="Other" client={client} supportsPairV2 />);
		await act(async () => {
			await settle();
		});
		expect(q("[data-remove-failure-banner]")).toBeTruthy();
		r.rerender(<p>Nodes</p>);
		r.rerender(<NodeClientsPanel nodeId="n1" nodeName="Mac" client={client} supportsPairV2 />);
		await act(async () => {
			await settle();
		});
		expect(q("[data-remove-failure-banner]")).toBeTruthy();
		fireEvent.click(q("[data-dismiss-remove-failure]")!);
		expect(q("[data-remove-failure-banner]")).toBeNull();
	});
});

describe("S7: a second link in the same tab replaces the first", () => {
	it("replaces an ended first link with a fresh link for the same machine", async () => {
		const fake = await FakeNode.create("n1");
		const link1 = linkText(fake);
		const link2 = linkText(fake);
		let go: (to: string) => void = () => {};
		const Nav = () => {
			go = useNavigate();
			return null;
		};
		render(
			<AppProviders
				api={new PikaApi("/", createFakeServer({}).fetch)}
				queryClient={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
			>
				<NodesClientFactory.Provider
					value={(o) => new NodesClient({ ...o, store: new MemoryKeyStore(), socket: { create: socketTo(fake, "Mac") } })}
				>
					<MemoryRouter initialEntries={[`/pair/n1${link1.slice(link1.indexOf("#"))}`]}>
						<Nav />
						<AppRoutes />
					</MemoryRouter>
				</NodesClientFactory.Provider>
			</AppProviders>,
		);
		await waitFor(() => expect(q("[data-pair-connect]")).toBeTruthy(), { timeout: 10_000 });
		// Simulate first link failing on the node (`client_not_allowed` from FakeNode)
		fireEvent.click(q("[data-pair-connect]")!);
		await waitFor(() => expect(q("[data-pair-error]")).toBeTruthy(), { timeout: 10_000 });
		// Navigate to second fresh link for the same machine in the same tab -> fresh Connect screen!
		await act(async () => {
			go(`/pair/n1${link2.slice(link2.indexOf("#"))}`);
			await settle();
		});
		await waitFor(() => expect(q("[data-pair-connect]")).toBeTruthy(), { timeout: 10_000 });
	}, 30_000);
});

describe("Review 4: digits are hidden at 0:00 with 'This request has ended.'", () => {
	it("hides checkCode in PairFlow and NodeGate once countdown reaches 0:00", async () => {
		const fake = await FakeNode.create("n1");
		const parsed = parsePairLink(linkText(fake, "confirm_on_approver"))!;
		const snap = { status: "open", nodes: [] };
		const client = {
			subscribe: () => () => {},
			getSnapshot: () => snap,
			connectWithPairLink() {},
			cancelPairConnect() {},
		} as never;

		const vIdle = { info: { id: "n1", name: "Mac", online: true }, link: { kind: "idle" } } as never;
		const r = render(<PairFlow client={client} parsed={parsed} view={vIdle} onCancel={() => {}} />);
		fireEvent.click(q("[data-pair-connect]")!);

		// Waiting with 120 ms remaining -> digits visible initially
		const vWait = {
			info: { id: "n1", name: "Mac", online: true },
			link: {
				kind: "awaiting_approval",
				pid: parsed.pid,
				checkCode: "4829",
				remainingMs: 120,
				expiresMono: performance.now() + 120,
				nodeFingerprint: fake.identity.fingerprint,
			},
		} as never;
		r.rerender(<PairFlow client={client} parsed={parsed} view={vWait} onCancel={() => {}} />);
		expect(q("[data-pair-check-code='4829']")).toBeTruthy();

		// Once 0:00 passes, digits are hidden and "This request has ended." is shown
		await waitFor(() => expect(q("[data-pair-check-code]")).toBeNull(), { timeout: 3_000 });
		expect(document.body.textContent).toContain("This request has ended.");
		expect(document.body.textContent).not.toContain("4829");
		cleanup();

		// Same check for NodeGate's PairAwaitingBanner
		renderWithApi(<NodeGate client={client} view={vWait} />, createFakeServer({}).fetch);
		expect(q("[data-pair-check-code]")).toBeNull();
		expect(document.body.textContent).toContain("This request has ended.");
	});
});
