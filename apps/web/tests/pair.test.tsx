import { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProviders, AppRoutes } from "../src/App";
import { PikaApi } from "../src/lib/api";
import { NodeChannel } from "../src/nodes/channel";
import { NodesClient } from "../src/nodes/client";
import {
	answerHandshake,
	type Body,
	type ClientMessage,
	fingerprintHexToBase64Url,
	finishNodeHandshake,
	formatPairLink,
	generateIdentity,
	type Identity,
	type NodePending,
	parseChannelBody,
	parsePairLink,
	type Session,
	toBase64Url,
	verifyPairProof,
} from "../src/nodes/contract";
import { clientIdentity, MemoryKeyStore } from "../src/nodes/identity";
import { NodeClientsPanel } from "../src/nodes/NodeClientsPanel";
import { PENDING_PAIR_STORAGE_KEY } from "../src/nodes/pair";
import { NodesClientFactory } from "../src/nodes/runtime";
import type { WebSocketLike } from "../src/nodes/socket";
import { NodeGate } from "../src/pages/workspace/WorkspaceSidebars";
import { FakeNode, nodeCrypto, settle, socketTo } from "./support/fakeNode";
import { firstRender, renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";
import { reply } from "./support/workspace";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	sessionStorage.clear();
});

function randomB64(bytes: number): string {
	const buf = new Uint8Array(bytes);
	nodeCrypto.getRandomValues(buf);
	return toBase64Url(buf);
}

async function makePairFragment(nodeFpHex: string, opts?: { expiresAt?: number; mode?: "direct" | "confirm_on_approver" }) {
	const pid = randomB64(6);
	const secret = randomB64(16);
	const nodeFingerprintB64 = fingerprintHexToBase64Url(nodeFpHex)!;
	const full = formatPairLink({
		origin: "https://pika.example",
		nodeId: "node-1",
		pid,
		secret,
		nodeFingerprintB64,
		...(opts?.expiresAt !== undefined ? { expiresAt: opts.expiresAt } : {}),
		...(opts?.mode ? { mode: opts.mode } : {}),
	});
	const hash = full.slice(full.indexOf("#"));
	return { pid, secret, nodeFingerprintB64, full, hash };
}

/** In-memory multi-node socket connecting one browser `NodesClient` to multiple `FakeNode`s. */
function multiNodeSocket(nodes: Array<{ fake: FakeNode; name: string }>): () => WebSocketLike {
	return () => {
		const routes = new Map<string, ReturnType<FakeNode["route"]>>();
		let channels = 0;
		const socket: WebSocketLike = {
			readyState: 0,
			onopen: null,
			onmessage: null,
			onclose: null,
			onerror: null,
			send(text: string) {
				const frame = JSON.parse(text) as { type: string; ref?: string; node?: string; channel?: string; body?: Body; code?: string };
				if (frame.type === "open") {
					const target = nodes.find((n) => n.fake.id === frame.node)?.fake;
					if (!target) {
						emit({ type: "refused", ref: frame.ref, code: "unknown_node" });
						return;
					}
					const channel = `ch${++channels}`;
					const route = target.route(channel);
					route.onFrame = (body) => emit({ type: "frame", channel, body });
					route.onClose = (code) => emit({ type: "close", channel, code });
					routes.set(channel, route);
					emit({ type: "opened", ref: frame.ref, channel, node: target.id });
				} else if (frame.type === "frame") routes.get(frame.channel!)?.send(frame.body!);
				else if (frame.type === "close") routes.get(frame.channel!)?.close(frame.code!);
				else if (frame.type === "ping") emit({ type: "pong" });
			},
			close() {
				(socket as { readyState: number }).readyState = 3;
			},
		} as WebSocketLike;
		const emit = (frame: object) => {
			const data = JSON.stringify(frame);
			queueMicrotask(() => socket.onmessage?.(new MessageEvent("message", { data })));
		};
		queueMicrotask(() => {
			(socket as { readyState: number }).readyState = 1;
			socket.onopen?.(new Event("open"));
			emit({
				type: "welcome",
				serverVersion: "0.9.0",
				transportVersion: 2,
				limits: { heartbeatSeconds: 20, maxFrameBytes: 2 << 20, maxChannels: 16 },
			});
			emit({
				type: "nodes",
				items: nodes.map((n) => ({ id: n.fake.id, name: n.name, online: true })),
			});
		});
		return socket;
	};
}

describe("pair-v2 channel & crypto handshake", () => {
	let client: Identity;
	let nodeIdentity: Identity;

	beforeEach(async () => {
		[client, nodeIdentity] = await Promise.all([clientIdentity(new MemoryKeyStore()), generateIdentity({ extractable: true })]);
	});

	it("aborts with node_key_mismatch BEFORE sending hs3 when the node key disagrees with expectedNodeFingerprintB64", async () => {
		const fake = await FakeNode.create("node-1");
		const wrongFpB64 = fingerprintHexToBase64Url("aa".repeat(32))!;
		const route = fake.route("ch-mismatch");
		const channel = new NodeChannel(route, {
			identity: client,
			pair: { pid: randomB64(6), secret: randomB64(16), expectedNodeFingerprintB64: wrongFpB64 },
		});
		await channel.start();
		await settle();

		expect(channel.state).toMatchObject({ kind: "closed", code: "node_key_mismatch" });
		const sent = fake.wire.flatMap((w) => (w.from !== "client" ? [] : "body" in w ? [w.body.t] : [`close:${w.close}`]));
		expect(sent).toEqual(["hs1", "close:node_key_mismatch"]);
	});

	it("receives node-drawn checkCode inside encrypted hs_wait, replaces the 10s timer, and transitions to ready on welcome", async () => {
		const secretBytes = new Uint8Array(16);
		nodeCrypto.getRandomValues(secretBytes);
		const secret = toBase64Url(secretBytes);
		const pid = randomB64(6);
		const nodeFpB64 = fingerprintHexToBase64Url(nodeIdentity.fingerprint)!;

		let nodePending: NodePending | undefined;
		let nodeSession: Session | undefined;
		const nodeCheckCode = "4829";
		let proofValid = false;

		let onFrame: (body: Body) => void = () => {};
		const remainingMs = 300_000;
		const route = {
			channel: "ch-wait",
			node: "node-1",
			send(body: Body) {
				queueMicrotask(async () => {
					const parsed = parseChannelBody(body);
					if (!parsed.ok) return;
					if (parsed.message.t === "hs1") {
						const ans = await answerHandshake(nodeIdentity, { channel: "ch-wait", node: "node-1" }, parsed.message);
						nodePending = ans.pending;
						onFrame(ans.hs2 as unknown as Body);
					} else if (parsed.message.t === "hs3") {
						const fin = await finishNodeHandshake(nodePending!, parsed.message);
						nodeSession = fin.session;
						proofValid = await verifyPairProof(secretBytes, fin.th, parsed.message.pair!.proof);
						onFrame(
							(await nodeSession.seal(JSON.stringify({ type: "hs_wait", pid, checkCode: nodeCheckCode, remainingMs }))) as unknown as Body,
						);
					}
				});
			},
			close() {},
			set onFrame(fn: (body: Body) => void) {
				onFrame = fn;
			},
			get onFrame() {
				return onFrame;
			},
			onClose: () => {},
		};

		const channel = new NodeChannel(route, {
			identity: client,
			pair: { pid, secret, expectedNodeFingerprintB64: nodeFpB64, mode: "confirm_on_approver" },
		});
		await channel.start();
		await settle();

		expect(proofValid).toBe(true);
		expect(channel.state).toMatchObject({
			kind: "awaiting_approval",
			pid,
			checkCode: nodeCheckCode,
			remainingMs,
			nodeFingerprint: nodeIdentity.fingerprint,
		});

		// Node approves -> sends encrypted welcome -> transitions to ready with paired: true.
		const welcomeRec = await nodeSession!.seal(
			JSON.stringify({
				type: "welcome",
				node: "node-1",
				name: "Demo",
				host: "MacBookAir",
				home: "/home/me",
				version: "0.6.0",
				buildNumber: 6,
				activeRuns: 0,
				role: "admin",
				protocolVersion: 1,
				capabilities: ["terminal", "files", "pair-v2"],
				limits: {
					maxRecordBytes: 1 << 20,
					maxSnapshotBytes: 512 << 10,
					maxReadBytes: 512 << 10,
					maxUploadBytes: 256 << 20,
					maxUploadChunkBytes: 512 << 10,
				},
			}),
		);
		onFrame(welcomeRec as unknown as Body);
		await settle();

		expect(channel.state).toMatchObject({
			kind: "ready",
			paired: true,
			nodeFingerprint: nodeIdentity.fingerprint,
		});
	});
});

describe("AuthGate fragment hygiene & /pair/:nodeId route", () => {
	it("stashes #fragment into sessionStorage and redirects to /login?next=/pair/<id> WITHOUT leaking any secret into ?next=", async () => {
		const fake = await FakeNode.create("node-1");
		const { hash, secret } = await makePairFragment(fake.identity.fingerprint, { expiresAt: Date.now() + 290_000 });
		const server = createFakeServer({ password: "secret-pass" });

		let observedLoginUrl = "";
		function LocationProbe() {
			const loc = useLocation();
			observedLoginUrl = loc.pathname + loc.search + loc.hash;
			return null;
		}

		const api = new PikaApi("/", server.fetch);
		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<AppProviders api={api} queryClient={qc}>
				<NodesClientFactory.Provider
					value={(opts) =>
						new NodesClient({
							...opts,
							store: new MemoryKeyStore(),
							socket: { create: socketTo(fake, "Demo") },
						})
					}
				>
					<MemoryRouter initialEntries={[`/pair/node-1${hash}`]}>
						<LocationProbe />
						<AppRoutes />
					</MemoryRouter>
				</NodesClientFactory.Provider>
			</AppProviders>,
		);

		await screen.findByRole("heading", { name: "Sign in to pika" }, firstRender);

		// Critical security invariant: `?next=` contains ONLY `/pair/node-1`, NEVER `#fragment` or `secret`!
		expect(observedLoginUrl).toBe("/login?next=%2Fpair%2Fnode-1");
		expect(observedLoginUrl).not.toContain(secret);
		expect(observedLoginUrl).not.toContain("#");

		// Fragment is safely stashed in sessionStorage.
		const stashed = JSON.parse(sessionStorage.getItem(PENDING_PAIR_STORAGE_KEY) ?? "null") as {
			nodeId: string;
			hash: string;
			savedAt: number;
		} | null;
		expect(stashed?.nodeId).toBe("node-1");
		expect(stashed?.hash).toBe(hash);

		// Sign in -> returns to `/pair/node-1`, consumes & removes sessionStorage item, shows Confirm without connecting.
		fireEvent.change(screen.getByLabelText("Password"), { target: { value: "secret-pass" } });
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));

		await screen.findByRole("heading", { name: /Connect this browser to/ }, firstRender);
		expect(sessionStorage.getItem(PENDING_PAIR_STORAGE_KEY)).toBeNull();
		expect(fake.wire).toEqual([]);
	});

	it("scrubs #fragment immediately via history.replaceState and makes ZERO channel calls on mount or with ?auto=1", async () => {
		const fake = await FakeNode.create("node-1");
		const { hash } = await makePairFragment(fake.identity.fingerprint, { expiresAt: Date.now() + 290_000 });
		const server = createFakeServer({});
		const replaceSpy = vi.spyOn(window.history, "replaceState").mockImplementation(() => {});

		const api = new PikaApi("/", server.fetch);
		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<AppProviders api={api} queryClient={qc}>
				<NodesClientFactory.Provider
					value={(opts) =>
						new NodesClient({
							...opts,
							store: new MemoryKeyStore(),
							socket: { create: socketTo(fake, "Demo") },
						})
					}
				>
					<MemoryRouter initialEntries={[`/pair/node-1?auto=1${hash}`]}>
						<AppRoutes />
					</MemoryRouter>
				</NodesClientFactory.Provider>
			</AppProviders>,
		);

		const heading = await screen.findByRole("heading", { name: "Connect this browser to Demo?" }, firstRender);
		expect(heading).toBeTruthy();

		// history.replaceState scrubbed the `#fragment` immediately.
		expect(replaceSpy).toHaveBeenCalled();
		const lastUrl = String(replaceSpy.mock.calls.at(-1)?.[2] ?? "");
		expect(lastUrl).not.toContain("#");

		// Zero channel frames sent despite `?auto=1`.
		await settle();
		expect(fake.wire).toEqual([]);

		// Cancel has initial focus, NOT Connect.
		const connectBtn = screen.getByRole("button", { name: "Connect" });
		const cancelBtn = screen.getByRole("button", { name: "Cancel" });
		expect(document.activeElement).toBe(cancelBtn);
		expect(document.activeElement).not.toBe(connectBtn);

		// Explicit human click on Connect opens the channel.
		fireEvent.click(connectBtn);
		await waitFor(() => expect(fake.wire.length).toBeGreaterThan(0));
	});
});

describe("NodeGate Paste link & legacy N-1 fallback", () => {
	it("parses cross-origin pasted links onto current origin and opens Confirm without auto-connecting", async () => {
		const fake = await FakeNode.create("node-1");
		const store = new MemoryKeyStore();
		const client = new NodesClient({
			socketUrl: "ws://local",
			store,
			label: "Chrome on macOS",
			socket: { create: socketTo(fake, "Demo") },
		});
		await client.start();
		await waitFor(() => expect(client.getSnapshot().nodes).toHaveLength(1));

		const view = client.getSnapshot().nodes[0]!;
		const server = createFakeServer({});
		renderWithApi(<NodeGate client={client} view={view} fingerprint={client.identityFingerprint()} />, server.fetch);

		// Shows pair-v2 default command and legacy fallback link.
		expect(screen.getByText("Connect this browser to Demo")).toBeTruthy();
		expect(screen.getByText("pika-node pair")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Pair with fingerprint instead" })).toBeTruthy();

		// Open Paste link and submit a cross-origin link from a different address/port.
		fireEvent.click(screen.getByRole("button", { name: "Paste link" }));
		const { hash } = await makePairFragment(fake.identity.fingerprint, { expiresAt: Date.now() + 290_000 });
		const crossOriginUrl = `http://192.168.1.42:5301/pair/node-1${hash}`;
		const input = screen.getByLabelText("Paste pair link");
		fireEvent.change(input, { target: { value: crossOriginUrl } });
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));

		// Confirm screen opens without auto-connecting.
		expect(await screen.findByRole("heading", { name: "Connect this browser to Demo?" })).toBeTruthy();
		await settle();
		expect(fake.wire).toEqual([]);

		// Confirm parsePairLink preserved nodeId and fp from cross-origin URL.
		const parsed = parsePairLink(crossOriginUrl);
		expect(parsed?.nodeId).toBe("node-1");
		expect(parsed?.nodeFingerprintHex).toBe(fake.identity.fingerprint);

		client.dispose();
	});
});

describe("NodeClientsPanel: pair-v2 QR/approval, N-1 fallback, cooldown, & multi-node revocation", () => {
	async function setupConnectedNodes(opts: { pairV2: boolean; secondNode?: boolean }) {
		const fake1 = await FakeNode.create("n1");
		const fake2 = opts.secondNode ? await FakeNode.create("n2") : undefined;
		const calls: Array<{ node: string; msg: ClientMessage }> = [];

		const fpThis = "11".repeat(32);
		const fpPhone = "22".repeat(32);
		const fpPending = "33".repeat(32);

		const configure = (fake: FakeNode, name: string) => {
			const baseWelcome = fake.welcome.bind(fake);
			fake.welcome = () => ({
				...baseWelcome(),
				name,
				capabilities: opts.pairV2 ? ["terminal", "files", "pair-v2"] : ["terminal", "files"],
			});
			fake.onMessage = (msg, node) => {
				calls.push({ node: fake.id, msg });
				if (msg.type === "clients.list") {
					reply(node, msg.id, {
						clients: [
							{ fingerprint: fpThis, publicKey: "pk1", label: "Chrome on macOS", addedAt: Date.now(), role: "admin" },
							{ fingerprint: fpPhone, publicKey: "pk2", label: "Safari on iOS", addedAt: Date.now(), role: "admin" },
						],
						pending: opts.pairV2 ? [] : [{ fingerprint: fpPending, publicKey: "pk3", label: "Old Browser", at: Date.now() }],
						...(opts.pairV2 ? { pairRequests: [] } : {}),
					});
				} else if (msg.type === "clients.pair_create") {
					reply(node, msg.id, {
						pid: "AbCdEfGh",
						secret: randomB64(16),
						nodeFingerprint: fake.identity.fingerprint,
						expiresAt: Date.now() + 300_000,
					});
				} else if (msg.type === "clients.pair_cancel") {
					reply(node, msg.id, { cancelled: true });
				} else if (msg.type === "clients.pair_approve") {
					reply(node, msg.id, {
						client: { fingerprint: "44".repeat(32), publicKey: "pk4", label: "Safari on iOS", addedAt: Date.now(), role: "admin" },
					});
				} else if (msg.type === "clients.pair_deny") {
					reply(node, msg.id, { denied: true });
				} else if (msg.type === "clients.remove") {
					reply(node, msg.id, { removed: true });
				} else if (msg.type === "term.list") {
					reply(node, msg.id, { terminals: [] });
				} else if (msg.type === "checkouts.list") {
					reply(node, msg.id, { checkouts: [], truncated: false });
				}
			};
		};

		configure(fake1, "Demo");
		if (fake2) configure(fake2, "Mac Studio");

		const store = new MemoryKeyStore();
		const id = await clientIdentity(store);
		fake1.allowed.add(id.fingerprint);
		await store.pin({
			node: fake1.id,
			fingerprint: fake1.identity.fingerprint,
			publicKey: toBase64Url(fake1.identity.spki),
			name: "Demo",
			pinnedAt: 1,
		});
		if (fake2) {
			fake2.allowed.add(id.fingerprint);
			await store.pin({
				node: fake2.id,
				fingerprint: fake2.identity.fingerprint,
				publicKey: toBase64Url(fake2.identity.spki),
				name: "Mac Studio",
				pinnedAt: 1,
			});
		}

		const client = new NodesClient({
			socketUrl: "ws://local",
			store,
			label: "Chrome on macOS",
			socket: {
				create: multiNodeSocket([{ fake: fake1, name: "Demo" }, ...(fake2 ? [{ fake: fake2, name: "Mac Studio" }] : [])]),
			},
		});
		await client.start();
		await waitFor(() => {
			expect(client.channel("n1")).toBeDefined();
			if (fake2) expect(client.channel("n2")).toBeDefined();
		});
		return { fake1, fake2, client, calls, fpPhone };
	}

	it("hides Add browser on old N-1 nodes without pair-v2 and shows legacy Refresh + Approve UI", async () => {
		const { client } = await setupConnectedNodes({ pairV2: false });
		render(<NodeClientsPanel nodeId="n1" nodeName="Demo" client={client} clientRole="admin" />);

		expect(await screen.findByText("Old Browser")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Add browser" })).toBeNull();
		expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
		client.dispose();
	});

	it("renders QR invite on Add browser, displays live 4-digit check-code approval, and enforces 500ms cooldown on Allow", async () => {
		const { fake1, client, calls } = await setupConnectedNodes({ pairV2: true });
		render(<NodeClientsPanel nodeId="n1" nodeName="Demo" client={client} clientRole="admin" />);

		const addBtn = await screen.findByRole("button", { name: "Add browser" });
		fireEvent.click(addBtn);

		// Crisp SVG QR + Copy link + Cancel invite appear.
		expect(await screen.findByRole("img", { name: /QR code to connect another browser to Demo/ })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Copy link" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Cancel invite" })).toBeTruthy();

		// Push encrypted `clients.pair_requested` event from daemon -> amber approval banner appears with 4829.
		await act(async () => {
			await fake1.send({
				type: "clients.pair_requested",
				pid: "AbCdEfGh",
				label: "Safari on iOS",
				checkCode: "4829",
				expiresAt: Date.now() + 270_000,
			});
			await settle();
		});

		expect(await screen.findByText(/Safari on iOS wants to connect to Demo/)).toBeTruthy();
		expect(screen.getByText("4829")).toBeTruthy();
		const allowBtn = screen.getByRole("button", { name: "Allow" });

		// Click during 500ms post-list-change cooldown is ignored.
		fireEvent.click(allowBtn);
		await settle();
		expect(calls.some((c) => c.msg.type === "clients.pair_approve")).toBe(false);

		// Wait PAST the 500ms cooldown, then click normally -> approves with exact pid + checkCode.
		await new Promise((r) => setTimeout(r, 550));
		fireEvent.click(allowBtn);
		await waitFor(() =>
			expect(calls).toContainEqual(
				expect.objectContaining({
					node: "n1",
					msg: expect.objectContaining({ type: "clients.pair_approve", pid: "AbCdEfGh", checkCode: "4829" }),
				}),
			),
		);
		// Wait for the post-approval clients reload to finish cleanly before pushing the next event.
		await waitFor(() => expect(screen.queryByText(/Safari on iOS wants to connect/)).toBeNull());
		await settle();

		client.dispose();
	});

	it("expands inline revocation confirmation focusing Cancel, states files stay, and supports multi-node removal checkbox", async () => {
		const { client, calls, fpPhone } = await setupConnectedNodes({ pairV2: true, secondNode: true });
		render(<NodeClientsPanel nodeId="n1" nodeName="Demo" client={client} clientRole="admin" />);

		await screen.findByText("Safari on iOS");
		const removeTrigger = document.querySelector<HTMLButtonElement>(`[data-remove-client='${fpPhone}']`)!;
		// Click during 500ms post-list-change cooldown is ignored.
		fireEvent.click(removeTrigger);
		expect(screen.queryByRole("button", { name: "Remove browser" })).toBeNull();
		// After 500ms cooldown, Remove opens inline confirmation.
		await new Promise((r) => setTimeout(r, 550));
		fireEvent.click(removeTrigger);

		// Inline confirmation focuses Cancel and states files & history stay.
		const cancelBtn = await screen.findByRole("button", { name: "Cancel" });
		expect(document.activeElement).toBe(cancelBtn);
		expect(
			screen.getByText("Open terminals and agent views on that browser will close right away. Files and history on Demo stay."),
		).toBeTruthy();

		// Multi-node checkbox detects Mac Studio.
		const checkbox = await screen.findByRole("checkbox", {
			name: "Also remove from 1 other connected machine (Mac Studio)",
		});
		fireEvent.click(checkbox);

		// Wait for the 500ms post-list-change cooldown before confirming removal.
		await new Promise((r) => setTimeout(r, 550));
		// Confirming removes from BOTH Demo (n1) and Mac Studio (n2).
		fireEvent.click(screen.getByRole("button", { name: "Remove browser" }));
		await waitFor(() => {
			expect(calls).toContainEqual(
				expect.objectContaining({ node: "n1", msg: expect.objectContaining({ type: "clients.remove", fingerprint: fpPhone }) }),
			);
			expect(calls).toContainEqual(
				expect.objectContaining({ node: "n2", msg: expect.objectContaining({ type: "clients.remove", fingerprint: fpPhone }) }),
			);
		});

		client.dispose();
	});
});
