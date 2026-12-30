import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NodesClient } from "../src/nodes/client";
import { fingerprintHexToBase64Url, formatPairLink, parsePairLink, toBase64Url } from "../src/nodes/contract";
import { MemoryKeyStore } from "../src/nodes/identity";
import { NodeClientsPanel } from "../src/nodes/NodeClientsPanel";
import { PairFlow } from "../src/nodes/PairFlow";
import { NodeGate } from "../src/pages/workspace/WorkspaceSidebars";
import { FakeNode, nodeCrypto, settle, socketTo } from "./support/fakeNode";
import { renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	sessionStorage.clear();
});

const rnd = (n: number) => toBase64Url(nodeCrypto.getRandomValues(new Uint8Array(n)));

function makeLink(fake: FakeNode, mode: "direct" | "confirm_on_approver" = "confirm_on_approver") {
	return formatPairLink({
		origin: "https://pika.example",
		nodeId: fake.id,
		pid: rnd(6),
		secret: rnd(16),
		nodeFingerprintB64: fingerprintHexToBase64Url(fake.identity.fingerprint)!,
		mode,
	});
}

function LivePair({ client, link, onAskNew }: { client: NodesClient; link: string; onAskNew: () => void }) {
	const snap = useSyncExternalStore(client.subscribe, client.getSnapshot);
	const parsed = parsePairLink(link)!;
	const view = snap.nodes.find((n) => n.info.id === parsed.nodeId);
	return <PairFlow client={client} parsed={parsed} {...(view ? { view } : {})} onCancel={onAskNew} />;
}

describe("Item 1: Cancel, Deny, expired, and used links never lead to the old fingerprint screen", () => {
	it("removed browser pressing Cancel stays off 'Allow this browser', shows one sentence + 'Ask for a new link', and hides old way behind 'Pair with fingerprint instead'", async () => {
		const fake = await FakeNode.create("node-qa");
		const store = new MemoryKeyStore();
		// Browser was previously paired (has a pin) and then removed from the node's allowlist.
		await store.pin({
			node: fake.id,
			fingerprint: fake.identity.fingerprint,
			publicKey: toBase64Url(fake.identity.spki),
			name: "qa",
			pinnedAt: 1,
		});
		const client = new NodesClient({
			socketUrl: "ws://local",
			store,
			label: "Firefox on macOS",
			socket: { create: socketTo(fake, "qa") },
		});
		await client.start();
		await settle();

		// Simulate opening a fresh QR invite link on the removed browser, clicking Connect, then clicking Cancel.
		const link = makeLink(fake, "confirm_on_approver");
		const parsed = parsePairLink(link)!;
		fake.welcome = () => ({ type: "hs_wait", pid: parsed.pid, checkCode: "4829", remainingMs: 200_000 }) as never;
		// Allow only during the pair-link waiting phase (then removed).
		const fp = client.identityFingerprint()!;
		fake.allowed.add(fp);

		let askedNewLink = false;
		render(
			<LivePair
				client={client}
				link={link}
				onAskNew={() => {
					askedNewLink = true;
				}}
			/>,
		);
		fireEvent.click(document.querySelector("[data-pair-connect]")!);
		await act(async () => {
			await settle();
		});
		expect(document.querySelector("[data-pair-check-code]")).toBeTruthy();

		// Remove from allowlist (simulating previously removed browser) and press Cancel.
		fake.allowed.delete(fp);
		fireEvent.click(document.querySelector("[data-pair-cancel]")!);
		await act(async () => {
			await settle();
		});

		// Page stays on a clear one-sentence cancelled screen with "Ask for a new link" and no legacy fingerprint prompt.
		expect(askedNewLink).toBe(false);
		expect(document.body.textContent).not.toMatch(/Allow this browser/i);
		expect(document.body.textContent).not.toContain("pika-node clients add");
		expect(screen.getByRole("button", { name: "Ask for a new link" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Pair with fingerprint instead" })).toBeTruthy();

		// NodeGate after Cancel must ALSO stay off "Allow this browser" even though this browser still has an old pin.
		cleanup();
		renderWithApi(<NodeGate client={client} view={client.getSnapshot().nodes[0]!} fingerprint={fp} />, createFakeServer({}).fetch);
		await act(async () => {
			await settle();
		});
		expect(document.body.textContent).not.toMatch(/Allow this browser/i);
		expect(document.body.textContent).not.toContain("pika-node clients add");
		expect(screen.getByRole("button", { name: "Pair with fingerprint instead" })).toBeTruthy();

		// Only clicking "Pair with fingerprint instead" enters the legacy fingerprint enrolment flow.
		fireEvent.click(screen.getByRole("button", { name: "Pair with fingerprint instead" }));
		await act(async () => {
			await settle();
		});
		cleanup();
		renderWithApi(<NodeGate client={client} view={client.getSnapshot().nodes[0]!} fingerprint={fp} />, createFakeServer({}).fetch);
		await waitFor(() => expect(document.body.textContent).toMatch(/Allow this browser on qa/i));

		client.dispose();
	});

	it.each([
		["pair_denied", /denied/i],
		["pair_token_expired", /expired/i],
		["pair_token_used", /already used/i],
	] as const)(
		"%s says what happened in one sentence, offers 'Ask for a new link', and keeps old way behind 'Pair with fingerprint instead'",
		(code, pattern) => {
			const snap = { status: "open", nodes: [] };
			const pairSpy = vi.fn();
			const cancelSpy = vi.fn();
			const client = {
				subscribe: () => () => {},
				getSnapshot: () => snap,
				connectWithPairLink() {},
				cancelPairConnect: cancelSpy,
				pair: pairSpy,
			} as never;
			const parsed = parsePairLink(`n1#${rnd(6)}.${rnd(16)}.${rnd(32)}`)!;
			const onAskNew = vi.fn();
			const r = render(
				<PairFlow
					client={client}
					parsed={parsed}
					view={{ info: { id: "n1", name: "qa", online: true }, link: { kind: "idle" } } as never}
					onCancel={onAskNew}
				/>,
			);
			fireEvent.click(document.querySelector("[data-pair-connect]")!);
			r.rerender(
				<PairFlow
					client={client}
					parsed={parsed}
					view={{ info: { id: "n1", name: "qa", online: true }, link: { kind: "closed", code } } as never}
					onCancel={onAskNew}
				/>,
			);

			expect(document.querySelector("h1")?.textContent ?? "").toMatch(pattern);
			const askNewBtn = screen.getByRole("button", { name: "Ask for a new link" });
			expect(askNewBtn).toBeTruthy();
			expect(askNewBtn.className).toContain("max-sm:h-11");
			expect(screen.getByRole("button", { name: "Pair with fingerprint instead" })).toBeTruthy();
			expect(document.body.textContent).not.toMatch(/Allow this browser/i);
			expect(document.body.textContent).not.toContain("pika-node clients add");

			fireEvent.click(askNewBtn);
			expect(cancelSpy).toHaveBeenCalledWith("n1");
			expect(onAskNew).toHaveBeenCalledTimes(1);
		},
	);

	it("allowed browser with a pin reconnects by itself after Cancel while offline or still connecting", async () => {
		const fake = await FakeNode.create("n1");
		const store = new MemoryKeyStore();
		await store.pin({
			node: fake.id,
			fingerprint: fake.identity.fingerprint,
			publicKey: toBase64Url(fake.identity.spki),
			name: "Demo",
			pinnedAt: 1,
		});
		let sock: { onmessage: ((ev: MessageEvent) => void) | null } | undefined;
		const make = socketTo(fake, "Demo");
		const client = new NodesClient({
			socketUrl: "ws://local",
			store,
			label: "Firefox",
			socket: { create: () => (sock = make()) as never },
		});
		const presence = (online: boolean) =>
			sock!.onmessage?.(
				new MessageEvent("message", { data: JSON.stringify({ type: "nodes", items: [{ id: "n1", name: "Demo", online }] }) }),
			);
		await client.start();
		fake.allowed.add(client.identityFingerprint()!);
		await settle();
		expect(client.getSnapshot().nodes[0]!.link.kind).toBe("ready");

		// 1. Cancel while machine is offline, then machine returns online -> reconnects automatically.
		await act(async () => {
			presence(false);
			fake.closeChannel("node_offline");
			await settle();
		});
		const r1 = render(<LivePair client={client} link={makeLink(fake, "direct")} onAskNew={() => {}} />);
		fireEvent.click(document.querySelector("[data-pair-cancel]")!);
		await act(async () => {
			await settle();
		});
		await act(async () => {
			presence(true);
			await settle();
		});
		expect(client.getSnapshot().nodes[0]!.link.kind).toBe("ready");
		r1.unmount();

		// 2. Cancel while channel is still connecting -> reconnects automatically.
		const fake2 = await FakeNode.create("n2");
		const store2 = new MemoryKeyStore();
		await store2.pin({
			node: fake2.id,
			fingerprint: fake2.identity.fingerprint,
			publicKey: toBase64Url(fake2.identity.spki),
			name: "Demo2",
			pinnedAt: 1,
		});
		const client2 = new NodesClient({
			socketUrl: "ws://local",
			store: store2,
			label: "Firefox",
			socket: { create: socketTo(fake2, "Demo2") },
		});
		await client2.start();
		fake2.allowed.add(client2.identityFingerprint()!);
		await vi.waitFor(() => expect(client2.getSnapshot().nodes.length).toBe(1), { interval: 1 });
		const r2 = render(<LivePair client={client2} link={makeLink(fake2, "direct")} onAskNew={() => {}} />);
		const cancelBtn = document.querySelector("[data-pair-cancel]");
		if (cancelBtn) fireEvent.click(cancelBtn);
		await act(async () => {
			await settle();
		});
		expect(client2.getSnapshot().nodes[0]!.link.kind).toBe("ready");
		r2.unmount();

		client.dispose();
		client2.dispose();
	});

	it("unpinned browser after Cancel neither connects nor enrols on its own, even when presence updates", async () => {
		const fake = await FakeNode.create("n1");
		const store = new MemoryKeyStore();
		let sock: { onmessage: ((ev: MessageEvent) => void) | null } | undefined;
		const make = socketTo(fake, "Demo");
		const client = new NodesClient({
			socketUrl: "ws://local",
			store,
			label: "Firefox",
			socket: { create: () => (sock = make()) as never },
		});
		await client.start();
		await settle();
		render(<LivePair client={client} link={makeLink(fake, "direct")} onAskNew={() => {}} />);
		fireEvent.click(document.querySelector("[data-pair-cancel]")!);
		await act(async () => {
			sock!.onmessage?.(
				new MessageEvent("message", { data: JSON.stringify({ type: "nodes", items: [{ id: "n1", name: "Demo", online: true }] }) }),
			);
			await settle();
		});
		expect(client.getSnapshot().nodes[0]!.link.kind).toBe("idle");
		expect(fake.wire).toEqual([]);
		expect(await store.pins()).toEqual([]);
		client.dispose();
	});
});

describe("Item 2b: received browser labels cannot spoof 'This browser'", () => {
	it("replaces a received label containing 'This browser' with 'Unknown browser' in rows and approval banners", async () => {
		const fpSelf = "11".repeat(32);
		const fpOther = "22".repeat(32);
		const fpPending = "33".repeat(32);
		const snap = {
			status: "open",
			nodes: [
				{
					info: { id: "n1", name: "Demo", online: true },
					link: { kind: "ready" },
					capabilities: new Set(["pair-v2"]),
					pairRequests: [{ pid: "PidSpoof", label: "This browser", checkCode: "4829", remainingMs: 240_000, createdAt: 1 }],
				},
			],
		};
		const client = {
			subscribe: () => () => {},
			getSnapshot: () => snap,
			hasCapability: () => true,
			identityFingerprint: () => fpSelf,
			onEvent: () => () => {},
			findClientOnOtherNodes: async () => [],
			listClients: async () => ({
				clients: [
					{ fingerprint: fpSelf, publicKey: "pk1", label: "Chrome on macOS", addedAt: Date.now(), role: "admin" },
					{ fingerprint: fpOther, publicKey: "pk2", label: "This browser", addedAt: Date.now(), role: "admin" },
				],
				pending: [{ fingerprint: fpPending, publicKey: "pk3", label: "Chrome (This browser)", at: Date.now() }],
			}),
		} as never;

		render(<NodeClientsPanel nodeId="n1" nodeName="Demo" client={client} supportsPairV2 />);
		await waitFor(() => expect(document.querySelector(`[data-allowed-client="${fpOther}"]`)).toBeTruthy());

		// Self row keeps the page's own "This browser" badge.
		const selfRow = document.querySelector(`[data-allowed-client="${fpSelf}"]`)!.textContent ?? "";
		expect(selfRow).toContain("Chrome on macOS");
		expect(selfRow).toContain("This browser");

		// Other browser row must NOT contain "This browser" at all.
		const otherRow = document.querySelector(`[data-allowed-client="${fpOther}"]`)!.textContent ?? "";
		expect(otherRow).not.toMatch(/this browser/i);
		expect(otherRow).toContain("Unknown browser");

		// Pending row must NOT contain "This browser" either.
		const pendingRow = document.querySelector(`[data-pending-client="${fpPending}"]`)!.textContent ?? "";
		expect(pendingRow).not.toMatch(/this browser/i);
		expect(pendingRow).toContain("Unknown browser");

		// Approval banner must NOT say "This browser wants to connect" or "Confirm that This browser shows".
		const banner = document.querySelector('[data-pair-request="PidSpoof"]')!.textContent ?? "";
		expect(banner).not.toMatch(/this browser/i);
		expect(banner).toContain("Unknown browser");
	});
});

describe("Item 2: live browser list via clients.changed and focus refresh on older nodes", () => {
	it("updates the list immediately on clients.changed and closes stale removal confirmation", async () => {
		const fpChrome = "11".repeat(32);
		const fpFirefox = "22".repeat(32);
		let currentClients = [
			{ fingerprint: fpChrome, publicKey: "pk1", label: "Chrome on macOS", addedAt: Date.now(), role: "admin" as const },
			{ fingerprint: fpFirefox, publicKey: "pk2", label: "Firefox on macOS", addedAt: Date.now(), role: "admin" as const },
		];
		const listeners = new Set<(node: string, event: { type: string }) => void>();
		const snap = { status: "open", nodes: [{ info: { id: "n1", name: "qa", online: true }, link: { kind: "ready" } }] };
		const client = {
			subscribe: () => () => {},
			getSnapshot: () => snap,
			hasCapability: () => true,
			identityFingerprint: () => fpChrome,
			onEvent: (fn: (node: string, event: { type: string }) => void) => {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
			findClientOnOtherNodes: async () => [],
			listClients: vi.fn(async () => ({ clients: [...currentClients], pending: [] })),
		} as never;

		render(<NodeClientsPanel nodeId="n1" nodeName="qa" client={client} supportsPairV2 />);
		await waitFor(() => expect(screen.getByText("Firefox on macOS")).toBeTruthy());

		// Open inline Remove confirm for Firefox, then simulate CLI removal + daemon `clients.changed` push.
		await new Promise((r) => setTimeout(r, 550));
		fireEvent.click(document.querySelector(`[data-remove-client="${fpFirefox}"]`)!);
		expect(document.querySelector(`[data-remove-client-confirm="${fpFirefox}"]`)).toBeTruthy();

		currentClients = [currentClients[0]!];
		await act(async () => {
			for (const fn of listeners) fn("n1", { type: "clients.changed" });
			await settle();
		});

		await waitFor(() => expect(screen.queryByText("Firefox on macOS")).toBeNull());
		expect(document.querySelector(`[data-remove-client-confirm="${fpFirefox}"]`)).toBeNull();
	});

	it("refreshes on window focus when talking to an older node without clients.changed", async () => {
		const fpChrome = "11".repeat(32);
		const fpFirefox = "22".repeat(32);
		let currentClients = [
			{ fingerprint: fpChrome, publicKey: "pk1", label: "Chrome on macOS", addedAt: Date.now(), role: "admin" as const },
			{ fingerprint: fpFirefox, publicKey: "pk2", label: "Firefox on macOS", addedAt: Date.now(), role: "admin" as const },
		];
		const snap = { status: "open", nodes: [{ info: { id: "n1", name: "qa", online: true }, link: { kind: "ready" } }] };
		const listClients = vi.fn(async () => ({ clients: [...currentClients], pending: [] }));
		const client = {
			subscribe: () => () => {},
			getSnapshot: () => snap,
			hasCapability: () => false,
			identityFingerprint: () => fpChrome,
			onEvent: () => () => {},
			findClientOnOtherNodes: async () => [],
			listClients,
		} as never;

		render(<NodeClientsPanel nodeId="n1" nodeName="qa" client={client} supportsPairV2={false} />);
		await waitFor(() => expect(screen.getByText("Firefox on macOS")).toBeTruthy());
		expect(listClients).toHaveBeenCalledTimes(1);

		// CLI removes Firefox on an older daemon; returning focus to the window refreshes the list.
		currentClients = [currentClients[0]!];
		await act(async () => {
			window.dispatchEvent(new Event("focus"));
			await settle();
		});

		await waitFor(() => expect(screen.queryByText("Firefox on macOS")).toBeNull());
		expect(listClients).toHaveBeenCalledTimes(2);
	});
});

describe("Item 3: copy names the requesting browser or says 'your other device' instead of 'your phone'", () => {
	it("approval banner names the requesting browser and QR invite says 'your other device'", async () => {
		const fpChrome = "11".repeat(32);
		const snap = {
			status: "open",
			nodes: [
				{
					info: { id: "n1", name: "qa", online: true },
					link: { kind: "ready" },
					capabilities: new Set(["pair-v2"]),
					pairRequests: [{ pid: "PidKey01", label: "Firefox on macOS", checkCode: "4829", remainingMs: 240_000, createdAt: 1 }],
				},
			],
		};
		const client = {
			subscribe: () => () => {},
			getSnapshot: () => snap,
			hasCapability: () => true,
			identityFingerprint: () => fpChrome,
			onEvent: () => () => {},
			findClientOnOtherNodes: async () => [],
			listClients: async () => ({
				clients: [{ fingerprint: fpChrome, publicKey: "pk1", label: "Chrome on macOS", addedAt: Date.now(), role: "admin" }],
				pending: [],
			}),
			createPairInvite: async () => ({
				pid: "OtherPid",
				secret: rnd(16),
				nodeFingerprint: "ab".repeat(32),
				remainingMs: 300_000,
			}),
		} as never;

		render(<NodeClientsPanel nodeId="n1" nodeName="qa" client={client} supportsPairV2 />);
		await waitFor(() => expect(document.querySelector('[data-pair-request="PidKey01"]')).toBeTruthy());
		expect(document.body.textContent).toContain("Confirm that Firefox on macOS shows the same code:");
		expect(document.body.textContent).not.toMatch(/your phone/i);

		// Also check the QR invite panel copy.
		fireEvent.click(document.querySelector("[data-add-browser-btn]")!);
		await waitFor(() => expect(document.querySelector('[data-pair-invite-panel="OtherPid"]')).toBeTruthy());
		expect(document.body.textContent).toContain("your other device");
		expect(document.body.textContent).not.toMatch(/your phone/i);
	});

	it("waiting screen in PairFlow says 'your other device' instead of 'your computer' or 'your phone'", async () => {
		const fake = await FakeNode.create("n1");
		const parsed = parsePairLink(makeLink(fake, "confirm_on_approver"))!;
		const snap = { status: "open", nodes: [] };
		const client = {
			subscribe: () => () => {},
			getSnapshot: () => snap,
			connectWithPairLink() {},
			cancelPairConnect() {},
			pair() {},
		} as never;
		const r = render(
			<PairFlow
				client={client}
				parsed={parsed}
				view={{ info: { id: "n1", name: "qa", online: true }, link: { kind: "idle" } } as never}
				onCancel={() => {}}
			/>,
		);
		fireEvent.click(document.querySelector("[data-pair-connect]")!);
		r.rerender(
			<PairFlow
				client={client}
				parsed={parsed}
				view={
					{
						info: { id: "n1", name: "qa", online: true },
						link: { kind: "awaiting_approval", pid: parsed.pid, checkCode: "4829", expiresMono: performance.now() + 200_000 },
					} as never
				}
				onCancel={() => {}}
			/>,
		);
		expect(document.body.textContent).toContain("your other device");
		expect(document.body.textContent).not.toMatch(/your phone|your computer/i);
	});
});

describe("Item 4: initial focus starts on Cancel and Tab moves straight to Connect", () => {
	it("focuses Cancel on mount and places Cancel before Connect in DOM/Tab order even without a name clash", async () => {
		const fake = await FakeNode.create("n1");
		const parsed = parsePairLink(makeLink(fake, "direct"))!;
		const snap = { status: "open", nodes: [] };
		const client = {
			subscribe: () => () => {},
			getSnapshot: () => snap,
			connectWithPairLink() {},
			cancelPairConnect() {},
			pair() {},
		} as never;

		render(
			<PairFlow
				client={client}
				parsed={parsed}
				view={{ info: { id: "n1", name: "qa", online: true }, link: { kind: "idle" } } as never}
				onCancel={() => {}}
			/>,
		);

		const cancelBtn = document.querySelector("[data-pair-cancel]")!;
		const connectBtn = document.querySelector("[data-pair-connect]")!;
		expect(document.activeElement).toBe(cancelBtn);
		const buttons = Array.from(document.querySelectorAll("button")).map((b) => b.textContent?.trim());
		expect(buttons.indexOf("Cancel")).toBeLessThan(buttons.indexOf("Connect"));
		expect(cancelBtn.compareDocumentPosition(connectBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});
});

describe("Points 1–3 from manual run on 430bbf02", () => {
	it("Point 1: a removed browser does not auto-enrol when opening a fresh invite or after Cancel; only Connect or 'Pair with fingerprint instead' asks", async () => {
		const fake = await FakeNode.create("node-qa");
		const store = new MemoryKeyStore();
		await store.pin({
			node: fake.id,
			fingerprint: fake.identity.fingerprint,
			publicKey: toBase64Url(fake.identity.spki),
			name: "qa",
			pinnedAt: 1,
		});
		const client1 = new NodesClient({
			socketUrl: "ws://local",
			store,
			label: "Firefox on macOS",
			socket: { create: socketTo(fake, "qa") },
		});
		await client1.start();
		const fp = client1.identityFingerprint()!;
		fake.allowed.add(fp);
		await settle();
		expect(client1.getSnapshot().nodes[0]!.link.kind).toBe("ready");

		// Remove Firefox on the node -> live channel closes with `client_removed`.
		fake.allowed.delete(fp);
		fake.closeChannel("client_removed");
		await settle();
		expect(client1.getSnapshot().nodes[0]!.link).toMatchObject({ kind: "closed", code: "client_removed" });
		client1.dispose();

		// Now open a fresh invite in the same browser profile (same IndexedDB/KeyStore) BEFORE pressing Connect.
		fake.pendingEnrolments.length = 0;
		const hs1Before = fake.wire.filter((w) => "body" in w && w.body.t === "hs1").length;
		const client2 = new NodesClient({
			socketUrl: "ws://local",
			store,
			label: "Firefox on macOS",
			socket: { create: socketTo(fake, "qa") },
		});
		await client2.start();
		await settle();

		const link = makeLink(fake, "confirm_on_approver");
		render(<LivePair client={client2} link={link} onAskNew={() => {}} />);
		await act(async () => {
			await settle();
		});

		// Opening the invite MUST NOT auto-connect or create a legacy pending enrolment before Connect.
		expect(fake.pendingEnrolments).toEqual([]);
		expect(fake.wire.filter((w) => "body" in w && w.body.t === "hs1").length).toBe(hs1Before);

		// Pressing Cancel MUST ALSO NOT trigger background legacy enrolment.
		fireEvent.click(document.querySelector("[data-pair-cancel]")!);
		await act(async () => {
			await settle();
		});
		expect(fake.pendingEnrolments).toEqual([]);
		expect(fake.wire.filter((w) => "body" in w && w.body.t === "hs1").length).toBe(hs1Before);

		// Explicitly choosing "Pair with fingerprint instead" still triggers the old enrolment flow.
		fireEvent.click(screen.getByRole("button", { name: "Pair with fingerprint instead" }));
		await act(async () => {
			await settle();
		});
		expect(fake.pendingEnrolments).toEqual([fp]);

		client2.dispose();
	});

	it("Point 2: pair_denied copy is truthful for both Cancel invite and Deny, mentioning the invite was closed and a new link is needed", async () => {
		const snap = { status: "open", nodes: [] };
		const client = {
			subscribe: () => () => {},
			getSnapshot: () => snap,
			connectWithPairLink() {},
			cancelPairConnect() {},
			pair() {},
		} as never;
		const parsed = parsePairLink(`n1#${rnd(6)}.${rnd(16)}.${rnd(32)}`)!;
		const r = render(
			<PairFlow
				client={client}
				parsed={parsed}
				view={{ info: { id: "n1", name: "qa", online: true }, link: { kind: "idle" } } as never}
				onCancel={() => {}}
			/>,
		);
		fireEvent.click(document.querySelector("[data-pair-connect]")!);
		r.rerender(
			<PairFlow
				client={client}
				parsed={parsed}
				view={{ info: { id: "n1", name: "qa", online: true }, link: { kind: "closed", code: "pair_denied" } } as never}
				onCancel={() => {}}
			/>,
		);

		const text = document.body.textContent ?? "";
		expect(text).toMatch(/invite was closed/i);
		expect(text).toMatch(/new link/i);
		expect(document.querySelector("h1")?.textContent ?? "").toMatch(/closed/i);
	});

	it("Point 3: after Cancel while offline, once the allowed browser reconnects, the page switches from 'nothing was connected' to connected with a button to open the machine", async () => {
		const fake = await FakeNode.create("n1");
		const store = new MemoryKeyStore();
		await store.pin({
			node: fake.id,
			fingerprint: fake.identity.fingerprint,
			publicKey: toBase64Url(fake.identity.spki),
			name: "qa",
			pinnedAt: 1,
		});
		let sock: { onmessage: ((ev: MessageEvent) => void) | null } | undefined;
		const make = socketTo(fake, "qa");
		const client = new NodesClient({
			socketUrl: "ws://local",
			store,
			label: "Chrome on macOS",
			socket: { create: () => (sock = make()) as never },
		});
		const presence = (online: boolean) =>
			sock!.onmessage?.(
				new MessageEvent("message", { data: JSON.stringify({ type: "nodes", items: [{ id: "n1", name: "qa", online }] }) }),
			);
		await client.start();
		fake.allowed.add(client.identityFingerprint()!);
		await settle();
		expect(client.getSnapshot().nodes[0]!.link.kind).toBe("ready");

		// Node goes offline; user presses Cancel on the pair page -> shows cancelled.
		await act(async () => {
			presence(false);
			fake.closeChannel("node_offline");
			await settle();
		});
		const onOpen = vi.fn();
		function LiveWithOpen() {
			const snap = useSyncExternalStore(client.subscribe, client.getSnapshot);
			const parsed = parsePairLink(makeLink(fake, "direct"))!;
			return <PairFlow client={client} parsed={parsed} view={snap.nodes[0]} onCancel={() => {}} onConnected={onOpen} />;
		}
		render(<LiveWithOpen />);
		fireEvent.click(document.querySelector("[data-pair-cancel]")!);
		await act(async () => {
			await settle();
		});
		expect(document.querySelector("[data-pair-cancelled]")).toBeTruthy();
		expect(document.body.textContent).toMatch(/nothing was connected/i);

		// Node comes back online and channel reopens -> page MUST NOT stay on "nothing was connected".
		await act(async () => {
			presence(true);
			await settle();
		});
		expect(client.getSnapshot().nodes[0]!.link.kind).toBe("ready");
		expect(document.querySelector("[data-pair-cancelled]")).toBeNull();
		expect(document.body.textContent).not.toMatch(/nothing was connected/i);
		expect(document.body.textContent).toMatch(/connected/i);
		const openBtn = document.querySelector<HTMLButtonElement>("[data-pair-open-workspace]");
		expect(openBtn).toBeTruthy();
		fireEvent.click(openBtn!);
		expect(onOpen).toHaveBeenCalledTimes(1);

		client.dispose();
	});
});
