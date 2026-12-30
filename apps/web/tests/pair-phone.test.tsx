import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientSettingsView } from "../src/nodes/chrome/ClientSettingsView";
import type { NodesClient, NodesSnapshot, NodeView } from "../src/nodes/client";
import type { ParsedPairLink } from "../src/nodes/contract";
import { NodeClientsPanel } from "../src/nodes/NodeClientsPanel";
import { PairFlow } from "../src/nodes/PairFlow";
import { renderWithApi } from "./support/render";

const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const qa = <T extends Element = HTMLElement>(sel: string) => [...document.querySelectorAll<T>(sel)];

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

function makeMockClient(initial: NodesSnapshot, overrides?: Partial<NodesClient>): NodesClient {
	let snap = initial;
	const listeners = new Set<() => void>();
	const base = {
		subscribe: (fn: () => void) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		getSnapshot: () => snap,
		onEvent: () => () => {},
		identityFingerprint: () => "aa".repeat(16),
		hasCapability: () => true,
		connectWithPairLink: () => {},
		cancelPairConnect: () => {},
		listClients: async () => ({
			clients: [{ fingerprint: "bb".repeat(16), label: "iPhone Safari", role: "admin" as const, addedAt: Date.now() }],
			pending: [],
		}),
		createPairInvite: async () => ({
			pid: "pid123",
			secret: "sec1234567890abcdef",
			nodeFingerprint: "cc".repeat(32),
			remainingMs: 300_000,
			expiresAt: Date.now() + 300_000,
		}),
		cancelPairInvite: async () => {},
		approvePairRequest: async () => {},
		denyPairRequest: async () => {},
		removeClient: async () => {},
		findClientOnOtherNodes: async () => [],
		...overrides,
	};
	return Object.assign(base, {
		__setSnapshot(next: NodesSnapshot) {
			snap = next;
			for (const fn of listeners) fn();
		},
	}) as unknown as NodesClient;
}

const sampleParsed: ParsedPairLink = {
	nodeId: "node-1",
	pid: "pid123",
	secret: "sec1234567890abcdef",
	nodeFingerprintB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
	nodeFingerprintHex: "00".repeat(32),
	modeHint: "confirm_on_approver",
};

describe("Pairing touch targets on phone (< 640 px)", () => {
	it("gives /pair Connect, Cancel, Details, and waiting 4-digit Cancel 44 px phone height", () => {
		const view: NodeView = {
			info: { id: "node-1", name: "Mac Studio", online: true, host: "mac.local" },
			link: { kind: "idle" },
			terminals: [],
			agents: [],
			agentThreads: new Map(),
			checkouts: [],
			capabilities: new Set(["pair-v2"]),
			listed: true,
			epoch: 1,
		};
		const client = makeMockClient({ status: "open", nodes: [view], nodesListed: true });

		const { rerender } = render(<PairFlow client={client} parsed={sampleParsed} view={view} onCancel={() => {}} />);

		const connectBtn = q<HTMLButtonElement>("[data-pair-connect]")!;
		const cancelBtn = q<HTMLButtonElement>("[data-pair-cancel]")!;
		const summary = q<HTMLElement>("[data-pair-details] summary")!;
		expect(connectBtn.className).toContain("max-sm:h-11");
		expect(cancelBtn.className).toContain("max-sm:h-11");
		expect(summary.className).toContain("max-sm:min-h-11");

		// Transition into 4-digit waiting approval state
		fireEvent.click(connectBtn);
		const waitingView: NodeView = {
			...view,
			link: {
				kind: "awaiting_approval",
				pid: "pid123",
				checkCode: "4829",
				remainingMs: 240_000,
				expiresMono: performance.now() + 240_000,
				nodeFingerprint: "00".repeat(32),
			},
		};
		rerender(<PairFlow client={client} parsed={sampleParsed} view={waitingView} onCancel={() => {}} />);

		expect(q("[data-pair-check-code='4829']")).not.toBeNull();
		expect(q<HTMLButtonElement>("[data-pair-cancel]")!.className).toContain("max-sm:h-11");
	});

	it("gives Add browser, Copy link, Cancel invite, Allow, Deny, and Remove 44 px phone height in Settings", async () => {
		const view: NodeView = {
			info: { id: "node-1", name: "Mac Studio", online: true },
			link: { kind: "idle" },
			terminals: [],
			agents: [],
			agentThreads: new Map(),
			checkouts: [],
			capabilities: new Set(["pair-v2"]),
			listed: true,
			epoch: 1,
			pairRequests: [
				{
					pid: "req-1",
					label: "Safari on iPhone",
					checkCode: "4829",
					expiresMono: performance.now() + 240_000,
				},
			],
		};
		const client = makeMockClient({ status: "open", nodes: [view], nodesListed: true });

		render(<NodeClientsPanel nodeId="node-1" nodeName="Mac Studio" client={client} supportsPairV2 embedded />);

		const addBtn = q<HTMLButtonElement>("[data-add-browser-btn]")!;
		const allowBtn = q<HTMLButtonElement>("[data-allow-pair='req-1']")!;
		const denyBtn = q<HTMLButtonElement>("[data-deny-pair='req-1']")!;
		expect(addBtn.className).toContain("max-sm:h-11");
		expect(allowBtn.className).toContain("max-sm:h-11");
		expect(denyBtn.className).toContain("max-sm:h-11");

		await waitFor(() => expect(q("[data-remove-client]")).not.toBeNull());
		expect(q<HTMLButtonElement>("[data-remove-client]")!.className).toContain("max-sm:h-11");

		// Click Add browser to inspect QR invite buttons
		fireEvent.click(addBtn);
		await waitFor(() => expect(q("[data-copy-invite-link]")).not.toBeNull());
		expect(q<HTMLButtonElement>("[data-copy-invite-link]")!.className).toContain("max-sm:h-11");
		expect(q<HTMLButtonElement>("[data-cancel-invite-btn]")!.className).toContain("max-sm:h-11");
	});

	it("gives mobile Settings header Back, Search, and section tabs 44 px phone height", async () => {
		const fetchImpl: typeof fetch = async (input) => {
			const url = String(input);
			if (url.includes("/api/v1/me")) return new Response(JSON.stringify({ uid: "alice", authMode: "password" }), { status: 200 });
			if (url.includes("/api/v1/nodes")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
			return new Response(JSON.stringify({}), { status: 200 });
		};
		renderWithApi(<ClientSettingsView section="nodes" onSelectSection={() => {}} onClose={() => {}} />, fetchImpl);
		await waitFor(() => expect(q("[data-client-settings='nodes']")).not.toBeNull());
		const mobileBar = q("[data-settings-mobile-bar]")!;
		expect(mobileBar).not.toBeNull();
		const mobileButtons = qa<HTMLButtonElement>("[data-settings-mobile-bar] button");
		expect(mobileButtons.length).toBeGreaterThan(2);
		for (const btn of mobileButtons) {
			expect(btn.className, btn.textContent ?? btn.getAttribute("aria-label") ?? "").toMatch(/max-sm:(?:h-11|size-11)/);
		}
	});
});
