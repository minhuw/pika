import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NodeRequestError } from "../src/nodes/channel";
import { ClientSettingsView } from "../src/nodes/chrome/ClientSettingsView";
import { NodesClient } from "../src/nodes/client";
import {
	formatQuotaPercent,
	formatQuotaReset,
	normalizeMagpieQuotaReport,
	resolveModelQuota,
} from "../src/nodes/client/magpie-quota";
import type { Body, ClientMessage, MagpieQuotaReport } from "../src/nodes/contract";
import { MemoryKeyStore } from "../src/nodes/identity";
import type { WebSocketLike } from "../src/nodes/socket";
import { resetModelCatalogCacheForTests } from "../src/nodes/workspace/hud/modelCatalogClient";
import { ModelPickerPopover } from "../src/nodes/workspace/ModelPickerPopover";
import type { HarnessModelProvider } from "../src/nodes/workspace/modelPreferences";
import { FakeNode, nodeCrypto, settle } from "./support/fakeNode";
import { renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";
import { makeNodeView, reply, replyError } from "./support/workspace";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});
beforeEach(() => {
	localStorage.clear();
	resetModelCatalogCacheForTests();
});

const routes = new Map<string, { send(body: Body): void; close(code: string): void }>();
let activeClient: NodesClient | undefined;

afterEach(() => {
	cleanup();
	activeClient?.dispose();
	activeClient = undefined;
	routes.clear();
	vi.restoreAllMocks();
});

function createNodeServer() {
	const server = {
		nodes: new Map<string, FakeNode>(),
		channels: 0,
		create: (): WebSocketLike => {
			const emit = (frame: object) => {
				const data = JSON.stringify(frame);
				queueMicrotask(() => sock.onmessage?.(new MessageEvent("message", { data })));
			};
			const sock: WebSocketLike = {
				readyState: 0,
				onopen: null,
				onmessage: null,
				onclose: null,
				onerror: null,
				send: (text: string) => {
					const f = JSON.parse(text) as { type: string; ref?: string; node?: string; channel?: string; body?: Body; code?: string };
					if (f.type === "open") {
						const node = server.nodes.get(f.node!);
						if (!node) return emit({ type: "refused", ref: f.ref, code: "unknown_node" });
						const channel = `ch${++server.channels}`;
						const route = node.route(channel);
						route.onFrame = (body) => emit({ type: "frame", channel, body });
						route.onClose = (code) => emit({ type: "close", channel, code });
						routes.set(channel, route);
						emit({ type: "opened", ref: f.ref, channel, node: node.id });
					} else if (f.type === "frame") {
						routes.get(f.channel!)?.send(f.body!);
					} else if (f.type === "close") {
						routes.get(f.channel!)?.close(f.code!);
					}
				},
				close: () => void ((sock as { readyState: number }).readyState = 3),
			};
			queueMicrotask(() => {
				(sock as { readyState: number }).readyState = 1;
				sock.onopen?.(new Event("open"));
				emit({ type: "welcome", serverVersion: "0.8.0", transportVersion: 2, limits: { heartbeatSeconds: 20, maxFrameBytes: 2 << 20, maxChannels: 16 } });
				emit({ type: "nodes", items: [...server.nodes.values()].map((n) => ({ id: n.id, name: "node-alpha", online: true })) });
			});
			return sock;
		},
	};
	return server;
}

async function setupClientNode(opts: {
	caps?: string[];
	onMessage?: (msg: ClientMessage, fake: FakeNode) => void;
} = {}) {
	const server = createNodeServer();
	const node = await FakeNode.create("node-1");
	const baseWelcome = node.welcome.bind(node);
	node.welcome = () => ({ ...baseWelcome(), capabilities: opts.caps ?? ["terminal", "files", "agent", "magpie-quota"] });
	const received: ClientMessage[] = [];
	node.onMessage = (msg, fake) => {
		received.push(msg);
		opts.onMessage?.(msg, fake);
		if (!("id" in msg)) return;
		if (msg.type === "term.list") reply(fake, msg.id, { terminals: [] });
		if (msg.type === "agent.list") reply(fake, msg.id, { agents: [] });
		if (msg.type === "checkouts.list") reply(fake, msg.id, { checkouts: [], truncated: false });
	};
	server.nodes.set(node.id, node);
	const client = new NodesClient({
		socketUrl: "ws://pika.test/api/v1/node/connect",
		store: new MemoryKeyStore(),
		label: "Test",
		socket: { create: server.create },
	});
	activeClient = client;
	await client.start();
	await settle();
	node.allowed.add(client.getSnapshot().fingerprint!);
	client.pair(node.id);
	await settle();
	await client.confirmPin(node.id);
	await settle();
	return { client, node, received };
}

const SAMPLE_NOW = Date.now();
const SAMPLE_REPORT: MagpieQuotaReport = {
	fetchedAt: SAMPLE_NOW,
	groups: [
		{
			provider: "anthropic",
			models: ["claude-opus-5-5", "claude-fable-5-2"],
			catalogModelIds: ["anthropic/claude-opus-5-5", "claude-opus-5-5", "claude-fable-5-2"],
			selected: true,
			shared: true,
			note: "Account quota shared across models. Individual windows may apply to different models.",
			cards: [
				{
					label: "Subscription 1",
					windows: [
						{ label: "5 hours", remaining: 73, resetsAt: SAMPLE_NOW + 2 * 3_600_000 + 15 * 60_000 },
						{ label: "Weekly", remaining: 88, credits: true },
					],
				},
			],
		},
		{
			provider: "codex",
			models: ["gpt-6.2-astra"],
			catalogModelIds: ["gpt-6.2-astra"],
			uncertain: true,
			note: "Provider-level only. Model applicability unknown.",
			cards: [
				{
					label: "Plan 1",
					windows: [{ label: "Daily", remaining: 15, resetsAt: SAMPLE_NOW + 45 * 60_000 }],
				},
			],
		},
		{
			provider: "google",
			models: ["gemini-4-neon"],
			catalogModelIds: ["gemini-4-neon"],
			shared: true,
			note: "Account quota shared across models.",
			cards: [
				{
					label: "Subscription 1",
					windows: [{ label: "5 hours", remaining: 0, resetsAt: SAMPLE_NOW + 30 * 60_000, credits: true }],
				},
			],
		},
		{
			provider: "Unassigned",
			models: ["auto/claude-sonnet-5-5"],
			uncertain: true,
			note: "Quota unknown for automatic, group and unmatched routes.",
			cards: [],
		},
	],
};

describe("Magpie quota helpers & tolerant reader", () => {
	it("normalizes reports tolerantly, ignores unknown future fields, and strips control sequences", () => {
		const normalized = normalizeMagpieQuotaReport({
			report: {
				fetchedAt: 1_700_000_000_000,
				futureVersion: 99,
				groups: [
					{
						provider: "anthropic\x1b[31m",
						models: ["claude-opus-5-5"],
						catalogModelIds: ["claude-opus-5-5"],
						shared: true,
						futureFlag: "ignored",
						apiKey: "should-be-dropped",
						cards: [
							{
								label: "Subscription 1\nline2",
								pin: "should-be-dropped",
								windows: [{ label: "5 hours", remaining: 42.5, resetsAt: 1_700_003_600_000, credits: true, extra: 1 }],
							},
						],
					},
				],
			},
		});
		expect(normalized).toEqual({
			fetchedAt: 1_700_000_000_000,
			groups: [
				{
					provider: "anthropic",
					models: ["claude-opus-5-5"],
					catalogModelIds: ["claude-opus-5-5"],
					shared: true,
					cards: [
						{
							label: "Subscription 1 line2",
							windows: [{ label: "5 hours", remaining: 42.5, resetsAt: 1_700_003_600_000, credits: true }],
						},
					],
				},
			],
		});
		expect(JSON.stringify(normalized)).not.toContain("should-be-dropped");
	});

	it("formats percentages and relative reset durations cleanly and matches concrete/alias models without matching auto routes", () => {
		expect(formatQuotaPercent(0)).toBe("0%");
		expect(formatQuotaPercent(0.04)).toBe("<0.1%");
		expect(formatQuotaPercent(99.96)).toBe(">99.9%");
		expect(formatQuotaPercent(73.4, false, true)).toBe("73%");
		expect(formatQuotaPercent(undefined, true, true)).toBe("∞");
		expect(formatQuotaPercent(undefined, true, false)).toBe("Unlimited");
		expect(formatQuotaReset(SAMPLE_NOW + 2 * 3_600_000 + 15 * 60_000, SAMPLE_NOW)).toBe("in 2h 15m");
		expect(formatQuotaReset(SAMPLE_NOW - 1000, SAMPLE_NOW)).toBeUndefined();

		const opus = resolveModelQuota(SAMPLE_REPORT, "claude-opus-5-5", SAMPLE_NOW);
		expect(opus).toMatchObject({ badgeText: "73%", remaining: 73, shared: true, uncertain: false, tone: "green" });
		expect(opus?.tooltip).toContain("5 hours: 73% remaining");
		expect(opus?.tooltip).toContain("credits may apply");

		const astra = resolveModelQuota(SAMPLE_REPORT, "gpt-6.2-astra", SAMPLE_NOW);
		expect(astra).toMatchObject({ badgeText: "~15%", remaining: 15, uncertain: true, tone: "yellow" });

		const gemini = resolveModelQuota(SAMPLE_REPORT, "gemini-4-neon", SAMPLE_NOW);
		expect(gemini).toMatchObject({ badgeText: "0%", remaining: 0, tone: "red" });

		expect(resolveModelQuota(SAMPLE_REPORT, "auto/claude-sonnet-5-5", SAMPLE_NOW)).toBeUndefined();
	});

	it("uses min within each card and max across multiple subscription cards in the same provider pool", () => {
		const multiCardReport: MagpieQuotaReport = {
			fetchedAt: SAMPLE_NOW,
			groups: [
				{
					provider: "token-zhang-s-gateway/claude",
					models: ["claude-opus-5-6"],
					catalogModelIds: ["token-zhang-s-gateway/claude/claude-opus-5-6", "claude-opus-5-6"],
					uncertain: true,
					note: "Provider-level only. Model applicability unknown.",
					cards: [
						{
							label: "Subscription 1 (read 2026-12-24T07:30:11Z)",
							windows: [
								{ label: "5 hours", remaining: 100, resetsAt: SAMPLE_NOW + 3_600_000 },
								{ label: "Weekly", remaining: 78, resetsAt: SAMPLE_NOW + 86_400_000 },
							],
						},
						{
							label: "Subscription 2 (read 2026-12-24T07:30:11Z)",
							windows: [
								{ label: "5 hours", remaining: 64, resetsAt: SAMPLE_NOW + 3_600_000 },
								{ label: "Weekly", remaining: 20, resetsAt: SAMPLE_NOW + 86_400_000 },
							],
						},
						{
							label: "Subscription 3 (reading unavailable)",
							windows: [],
						},
					],
				},
			],
		};

		// Card 1 binding = min(100, 78) = 78; Card 2 binding = min(64, 20) = 20; pool headroom = max(78, 20) = 78.
		const summary = resolveModelQuota(multiCardReport, "claude-opus-5-6", SAMPLE_NOW);
		expect(summary).toMatchObject({
			badgeText: "~78%",
			remaining: 78,
			uncertain: true,
			shared: true,
			tone: "neutral",
		});
		expect(summary?.tooltip).toContain("Subscription 1 — Weekly: 78% remaining");
		expect(summary?.tooltip).toContain("Subscription 2 — Weekly: 20% remaining");
		expect(summary?.tooltip).not.toContain("·");
	});
});

describe("NodesClient.fetchMagpieQuota capability gating & N-1 tolerance", () => {
	it("returns undefined with zero RPCs on N-1 nodes without magpie-quota capability", async () => {
		const { client, received } = await setupClientNode({ caps: ["terminal", "files", "agent"] });
		expect(client.hasCapability("node-1", "magpie-quota")).toBe(false);
		const report = await client.fetchMagpieQuota("node-1");
		expect(report).toBeUndefined();
		expect(received.some((m) => m.type === "magpie.quota")).toBe(false);
	});

	it("returns undefined silently when a peer replies unsupported or not_found", async () => {
		const { client } = await setupClientNode({
			onMessage: (msg, fake) => {
				if (msg.type === "magpie.quota") replyError(fake, msg.id, "unsupported", "unknown request magpie.quota");
			},
		});
		expect(await client.fetchMagpieQuota("node-1")).toBeUndefined();
	});

	it("fetches, normalizes, caches, supports force refresh, invalidates on sync, and propagates structured errors", async () => {
		let calls = 0;
		let mode: "ok" | "unconfigured" = "ok";
		const { client } = await setupClientNode({
			onMessage: (msg, fake) => {
				if (msg.type === "magpie.quota") {
					calls += 1;
					if (mode === "unconfigured") {
						replyError(fake, msg.id, "magpie_unconfigured", "Magpie is not configured on this node.");
						return;
					}
					reply(fake, msg.id, { report: { ...SAMPLE_REPORT, futureField: true } });
				} else if (msg.type === "models.sync_magpie") {
					reply(fake, msg.id, { providerId: "magpie", synced: true, modelCount: 3 });
				}
			},
		});

		const first = await client.fetchMagpieQuota("node-1");
		expect(first?.groups).toHaveLength(4);
		expect(calls).toBe(1);
		expect(client.peekMagpieQuota("node-1")?.fetchedAt).toBe(SAMPLE_REPORT.fetchedAt);

		// Cached hit within TTL makes zero extra RPCs.
		const cached = await client.fetchMagpieQuota("node-1");
		expect(cached).toEqual(first);
		expect(calls).toBe(1);

		// Force refresh bypasses cache.
		await client.fetchMagpieQuota("node-1", { force: true });
		expect(calls).toBe(2);

		// Syncing Magpie clears cached quota.
		await client.modelsSyncMagpie("node-1", { apiKey: "fresh-key" });
		expect(client.peekMagpieQuota("node-1")).toBeUndefined();

		mode = "unconfigured";
		await expect(client.fetchMagpieQuota("node-1")).rejects.toMatchObject({
			code: "magpie_unconfigured",
		});
	});
});

describe("ModelPickerPopover Magpie quota badges", () => {
	const MAGPIE_AND_DIRECT: HarnessModelProvider[] = [
		{
			providerId: "magpie",
			name: "Magpie",
			configured: true,
			models: [
				{ id: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: true, contextWindow: 1_000_000 },
				{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra", reasoning: true, contextWindow: 1_050_000 },
				{ id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, contextWindow: 1_000_000 },
				{ id: "auto/claude-sonnet-5-5", name: "Auto Sonnet", reasoning: true, contextWindow: 1_000_000 },
			],
		},
		{
			providerId: "anthropic",
			name: "Anthropic",
			configured: true,
			models: [{ id: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: true, contextWindow: 1_000_000 }],
		},
	];

	it("shows compact inline quota badges and tooltips on Magpie models only, with zero middle-dots in visible text", () => {
		render(
			<ModelPickerPopover
				providers={MAGPIE_AND_DIRECT}
				provider="magpie"
				modelId="claude-opus-5-5"
				magpieQuota={SAMPLE_REPORT}
				onSelect={vi.fn()}
			/>,
		);
		fireEvent.click(document.querySelector("[data-model-picker-trigger]")!);
		const popover = document.querySelector<HTMLElement>("[data-model-picker-popover]")!;
		expect(popover).not.toBeNull();
		expect(popover.textContent).not.toContain("·");

		const opusRow = popover.querySelector<HTMLElement>("[data-model-row='magpie/claude-opus-5-5']")!;
		const opusBadge = opusRow.querySelector<HTMLElement>("[data-model-quota]")!;
		expect(opusBadge.textContent).toBe("73%");
		expect(opusBadge.getAttribute("data-quota-shared")).toBe("true");
		expect(opusBadge.getAttribute("data-quota-uncertain")).toBeNull();
		expect(opusBadge.getAttribute("title")).toContain("5 hours: 73% remaining");

		const astraBadge = popover.querySelector<HTMLElement>("[data-model-row='magpie/gpt-6.2-astra'] [data-model-quota]")!;
		expect(astraBadge.textContent).toBe("~15%");
		expect(astraBadge.getAttribute("data-quota-uncertain")).toBe("true");

		const geminiBadge = popover.querySelector<HTMLElement>("[data-model-row='magpie/gemini-4-neon'] [data-model-quota]")!;
		expect(geminiBadge.textContent).toBe("0%");

		// Unassigned auto route & direct Anthropic provider show zero Magpie quota badges.
		expect(popover.querySelector("[data-model-row='magpie/auto/claude-sonnet-5-5'] [data-model-quota]")).toBeNull();
		expect(popover.querySelector("[data-model-row='anthropic/claude-opus-5-5'] [data-model-quota]")).toBeNull();

		// Right-pane preview meta surfaces compact quota for the previewed Magpie model.
		const metaQuota = popover.querySelector<HTMLElement>("[data-mc-quota]");
		expect(metaQuota?.textContent).toContain("73% quota");
	});

	it("renders modelsError and Retry button inside the empty picker state", () => {
		const onRetry = vi.fn();
		render(
			<ModelPickerPopover
				providers={[]}
				modelsError="upstream Magpie returned HTTP 502"
				onRetryModels={onRetry}
				onSelect={vi.fn()}
			/>,
		);
		fireEvent.click(document.querySelector("[data-model-picker-trigger]")!);
		expect(document.querySelector("[data-model-picker-error]")?.textContent).toContain("HTTP 502");
		fireEvent.click(document.querySelector("[data-model-retry]")!);
		expect(onRetry).toHaveBeenCalledTimes(1);
	});

	it("auto-fetches quota via capability-gated NodesClient on open and degrades silently on N-1 nodes", async () => {
		const n1Client = {
			hasCapability: vi.fn(() => false),
			peekMagpieQuota: vi.fn(() => undefined),
			fetchMagpieQuota: vi.fn(async () => undefined),
			getSnapshot: () => ({ status: "open" as const, nodes: [makeNodeView("node-old", [], { capabilities: ["terminal", "files", "agent"] })] }),
		} as unknown as NodesClient;

		render(
			<ModelPickerPopover
				providers={MAGPIE_AND_DIRECT}
				provider="magpie"
				modelId="claude-opus-5-5"
				nodeId="node-old"
				nodesClient={n1Client}
				onSelect={vi.fn()}
			/>,
		);
		fireEvent.click(document.querySelector("[data-model-picker-trigger]")!);
		expect(n1Client.fetchMagpieQuota).not.toHaveBeenCalled();
		expect(document.querySelector("[data-model-quota]")).toBeNull();
		cleanup();

		const capableClient = {
			hasCapability: vi.fn((_node: string, cap: string) => cap === "magpie-quota"),
			peekMagpieQuota: vi.fn(() => undefined),
			fetchMagpieQuota: vi.fn(async () => SAMPLE_REPORT),
			getSnapshot: () => ({
				status: "open" as const,
				nodes: [makeNodeView("node-new", [], { capabilities: ["terminal", "files", "agent", "magpie-quota"] })],
			}),
		} as unknown as NodesClient;

		render(
			<ModelPickerPopover
				providers={MAGPIE_AND_DIRECT}
				provider="magpie"
				modelId="claude-opus-5-5"
				nodesClient={capableClient}
				onSelect={vi.fn()}
			/>,
		);
		fireEvent.click(document.querySelector("[data-model-picker-trigger]")!);
		await waitFor(() => {
			expect(document.querySelector("[data-model-row='magpie/claude-opus-5-5'] [data-model-quota]")?.textContent).toBe("73%");
		});
		expect(capableClient.fetchMagpieQuota).toHaveBeenCalledWith("node-new", expect.objectContaining({ signal: expect.any(AbortSignal) }));
	});
});

describe("ClientSettingsView Magpie Subscription Quota panel", () => {
	const noop = () => {};

	it("renders refreshable quota summary with shared/uncertain indicators and handles refresh cleanly", async () => {
		const fetchMagpieQuota = vi
			.fn()
			.mockResolvedValueOnce(SAMPLE_REPORT)
			.mockResolvedValueOnce({
				...SAMPLE_REPORT,
				fetchedAt: SAMPLE_NOW + 60_000,
				groups: [
					{
						...SAMPLE_REPORT.groups[0]!,
						cards: [{ label: "Subscription 1", windows: [{ label: "5 hours", remaining: 68, resetsAt: SAMPLE_NOW + 3_600_000 }] }],
					},
				],
			});
		const nodeView = makeNodeView("node-1", [], {
			name: "Studio Mac",
			capabilities: ["terminal", "files", "agent", "magpie-quota"],
		});
		const snapshot = { status: "open" as const, nodes: [nodeView] };
		const mockClient = {
			subscribe: () => () => {},
			getSnapshot: () => snapshot,
			hasCapability: (_id: string, cap: string) => cap === "magpie-quota",
			peekMagpieQuota: () => undefined,
			fetchMagpieQuota,
		} as unknown as NodesClient;

		renderWithApi(
			<ClientSettingsView
				section="models"
				onSelectSection={noop}
				onClose={noop}
				workspace={{ client: mockClient, nodes: [nodeView] }}
			/>,
			createFakeServer({ features: ["nodes"] }).fetch,
			"/workspace",
		);

		await waitFor(() => expect(document.querySelector("[data-magpie-quota-groups]")).not.toBeNull());
		const anthropicGroup = document.querySelector("[data-magpie-quota-group='anthropic']")!;
		expect(anthropicGroup.querySelector("[data-magpie-quota-shared]")?.textContent).toBe("Shared limit");
		expect(anthropicGroup.textContent).toContain("73%");
		expect(anthropicGroup.textContent).toContain("Resets in 2h 15m");
		expect(anthropicGroup.textContent).toContain("Credits may apply");

		const codexGroup = document.querySelector("[data-magpie-quota-group='codex']")!;
		expect(codexGroup.querySelector("[data-magpie-quota-uncertain]")?.textContent).toBe("Provider-level");
		expect(codexGroup.textContent).toContain("15%");

		// Clicking refresh forces a fresh fetch and updates the UI.
		fireEvent.click(document.querySelector("[data-magpie-quota-refresh]")!);
		await waitFor(() => expect(document.querySelector("[data-magpie-quota-group='anthropic']")?.textContent).toContain("68%"));
		expect(fetchMagpieQuota).toHaveBeenNthCalledWith(2, "node-1", expect.objectContaining({ force: true }));
	});

	it("renders calm unconfigured & unavailable states and hides silently on N-1 nodes without magpie-quota", async () => {
		const n1Node = makeNodeView("node-old", [], { name: "Legacy Node", capabilities: ["terminal", "files", "agent"] });
		const n1Snapshot = { status: "open" as const, nodes: [n1Node] };
		const n1Client = {
			subscribe: () => () => {},
			getSnapshot: () => n1Snapshot,
			hasCapability: () => false,
			peekMagpieQuota: () => undefined,
			fetchMagpieQuota: vi.fn(),
		} as unknown as NodesClient;

		renderWithApi(
			<ClientSettingsView
				section="models"
				onSelectSection={noop}
				onClose={noop}
				workspace={{ client: n1Client, nodes: [n1Node] }}
			/>,
			createFakeServer({ features: ["nodes"] }).fetch,
			"/workspace",
		);
		expect(document.querySelector("[data-magpie-quota-section]")).toBeNull();
		expect(n1Client.fetchMagpieQuota).not.toHaveBeenCalled();
		cleanup();

		const nodeView = makeNodeView("node-1", [], { name: "Studio Mac", capabilities: ["terminal", "files", "agent", "magpie-quota"] });
		const nodeSnapshot = { status: "open" as const, nodes: [nodeView] };
		const unconfiguredClient = {
			subscribe: () => () => {},
			getSnapshot: () => nodeSnapshot,
			hasCapability: (_id: string, cap: string) => cap === "magpie-quota",
			peekMagpieQuota: () => undefined,
			fetchMagpieQuota: vi
				.fn()
				.mockRejectedValueOnce(new NodeRequestError({ code: "magpie_unconfigured", message: "Magpie is not configured on this node." }))
				.mockRejectedValueOnce(new NodeRequestError({ code: "quota_unavailable", message: "Magpie quotas request failed (HTTP 502)." })),
		} as unknown as NodesClient;

		renderWithApi(
			<ClientSettingsView
				section="models"
				onSelectSection={noop}
				onClose={noop}
				workspace={{ client: unconfiguredClient, nodes: [nodeView] }}
			/>,
			createFakeServer({ features: ["nodes"] }).fetch,
			"/workspace",
		);

		await waitFor(() => expect(document.querySelector("[data-magpie-quota-unconfigured]")).not.toBeNull());
		expect(document.querySelector("[data-magpie-quota-unconfigured]")?.textContent).toContain("Magpie is not configured");

		fireEvent.click(document.querySelector("[data-magpie-quota-refresh]")!);
		await waitFor(() => expect(document.querySelector("[data-magpie-quota-error]")).not.toBeNull());
		expect(document.querySelector("[data-magpie-quota-error]")?.textContent).toContain("HTTP 502");
	});
});
