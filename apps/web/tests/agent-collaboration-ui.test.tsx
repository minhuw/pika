// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type ReactNode, useEffect } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NodeCloudControlPanel } from "../src/components/settings/NodeCloudControlPanel";
import { ApiContext, ApiError, PikaApi } from "../src/lib/api";
import type { BotPauseDrainStatus, NodeCloudControlStatusView, NodeSummary } from "../src/lib/types";
import { NodeRequestError } from "../src/nodes/channel";
import { NodesClient, type NodeView } from "../src/nodes/client";
import type { AgentControllerInfo, AgentInfo, BotRecord, ClientMessage } from "../src/nodes/contract";
import { NodesClientFactory, useWorkspaceRuntime, WorkspaceRuntimeProvider } from "../src/nodes/runtime";
import { NodeSocket, type WebSocketLike } from "../src/nodes/socket";
import { AgentOwnerMenu } from "../src/nodes/workspace/AgentBotMenu";
import {
	ActorBadge,
	BotCollaborationBar,
	ComposerOwnerHintCue,
	NeedsUpgradeBanner,
	PauseStatusLine,
} from "../src/nodes/workspace/AgentCollaboration";
import { railAgents } from "../src/nodes/workspace/AgentRail";
import { BotIdentityTab } from "../src/nodes/workspace/bots/BotIdentityTab";
import {
	assignAction,
	assignBotWarning,
	type BotCatalogEntry,
	CLOUD_AGENT_CAPABILITY,
	createBotNameLookup,
	deriveAgentActor,
	deriveBotPauseView,
	hasCloudCapability,
	isActiveTurnStatus,
	isBotControlledAgent,
	mapCollaborationError,
	needsCloudUpgrade,
	ownerHintAction,
	resolveCloudAgentCapability,
	resolveTurnRunState,
	takeOverAction,
} from "../src/nodes/workspace/cloudCollaboration";
import { ThreadTabShell } from "../src/nodes/workspace/ThreadTabShell";
import { FakeNode, nodeCrypto, settle, socketTo } from "./support/fakeNode";
import { DEFAULT_HOME, jsonResponse, makeAgent, makeNodeView, makeThread, pinFakeNode, reply } from "./support/workspace";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
	if (typeof ResizeObserver === "undefined") {
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
	}
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);

const ownerAssignment = (over: Partial<NonNullable<Parameters<typeof AgentOwnerMenu>[0]["assignment"]>> = {}) => ({
	node: "n1",
	agent: makeAgent({
		agentId: "ag-1",
		sessionId: "sess-1",
		controller: { actor: "actor:human:owner", actorKind: "human", controllerGeneration: 1 },
	}),
	runState: "idle" as const,
	connected: true,
	isOwner: true,
	cloudCapable: true,
	bots: [makeCloudBot()],
	...over,
});

const HUMAN = { kind: "human" as const };
const BOT_ACTOR = { kind: "bot" as const, botId: "bot-1", label: "Release Shepherd", generation: 3, execFloor: "full" as const };

function makeCloudBot(overrides: Partial<BotCatalogEntry> = {}): BotCatalogEntry {
	return {
		id: "bot-1",
		name: "Release Shepherd",
		slug: "release-shepherd",
		preset: "proposer",
		enabled: true,
		paused: false,
		botEpoch: 2,
		...overrides,
	};
}

function makePauseStatus(overrides: Partial<BotPauseDrainStatus> = {}): BotPauseDrainStatus {
	return {
		status: "pause_committed",
		botId: "bot-1",
		paused: true,
		botEpoch: 4,
		pauseCommitted: true,
		cascadeDrained: false,
		cloudDrained: false,
		pendingCloudAborts: ["conv-1"],
		connectedControlNodesAcked: false,
		pendingConnectedNodes: ["n1"],
		ackedNodeIds: [],
		knownNodeIds: ["n1", "n2"],
		offlineNodes: [],
		...overrides,
	};
}

class MockWebSocket implements WebSocketLike {
	readyState = 0;
	onopen: ((e: Event) => void) | null = null;
	onmessage: ((e: MessageEvent) => void) | null = null;
	onclose: ((e: CloseEvent) => void) | null = null;
	onerror: ((e: Event) => void) | null = null;
	readonly sent: string[] = [];
	open = () => {
		this.readyState = 1;
		this.onopen?.(new Event("open"));
	};
	receive = (frame: unknown) => this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame) }));
	send = (text: string) => void this.sent.push(text);
	close = () => {
		this.readyState = 3;
	};
}

describe("NodeSocket & NodesClient tri-state Cloud node presence extraction", () => {
	it("extracts supported / unsupported / unknown cloudAgentCapability, cloudAgentV1, and capabilities before schema stripping", () => {
		const sockets: MockWebSocket[] = [];
		const sock = new NodeSocket("ws://pika.test/api/v1/node/connect", {
			create: () => {
				const ws = new MockWebSocket();
				sockets.push(ws);
				return ws;
			},
		});
		try {
			const ws = sockets[0]!;
			ws.open();
			ws.receive({
				type: "welcome",
				serverVersion: "0.11.0",
				transportVersion: 2,
				limits: { heartbeatSeconds: 20, maxFrameBytes: 1_048_576, maxChannels: 16 },
			});
			ws.receive({
				type: "nodes",
				items: [
					{
						id: "n-supported",
						name: "Studio Mac",
						online: true,
						cloudAgentV1: true,
						cloudAgentCapability: "supported",
						capabilities: ["terminal", "agent", CLOUD_AGENT_CAPABILITY],
					},
					{
						id: "n-old",
						name: "Legacy Box",
						online: true,
						cloudAgentV1: false,
						cloudAgentCapability: "unsupported",
						capabilities: ["terminal", "agent"],
					},
					{
						id: "n-offline",
						name: "Sleeping Laptop",
						online: false,
						cloudAgentV1: false,
						cloudAgentCapability: "unknown",
					},
					{
						id: "n-legacy-server",
						name: "No Presence Field",
						online: true,
					},
					{
						id: "__cloud__",
						name: "Cloud",
						online: true,
						cloudAgentV1: true,
						cloudAgentCapability: "supported",
					},
				],
			});

			// `NodeInfo` keeps only protocol-defined fields; `cloudPresenceOf` preserves raw Cloud presence.
			expect(sock.nodes.map((n) => n.id)).toEqual(["n-supported", "n-old", "n-offline", "n-legacy-server"]);
			expect(sock.cloudPresenceOf("n-supported")).toEqual({
				cloudAgentCapability: "supported",
				cloudAgentV1: true,
				capabilities: ["terminal", "agent", CLOUD_AGENT_CAPABILITY],
			});
			expect(sock.cloudPresenceOf("n-old")).toEqual({
				cloudAgentCapability: "unsupported",
				cloudAgentV1: false,
				capabilities: ["terminal", "agent"],
			});
			expect(sock.cloudPresenceOf("n-offline")).toEqual({
				cloudAgentCapability: "unknown",
				cloudAgentV1: false,
			});
			expect(sock.cloudPresenceOf("n-legacy-server")).toBeUndefined();
			expect(sock.cloudPresenceOf("__cloud__")).toBeUndefined();
			expect(sock.cloudNodePresence.size).toBe(3);
		} finally {
			sock.dispose();
		}
	});

	it("surfaces cloudPresence onto NodeView in NodesClient snapshots and updates on subsequent nodes frames", async () => {
		const fake = await FakeNode.create("n1");
		const { store } = await pinFakeNode(fake, "n1");
		const sockets: MockWebSocket[] = [];
		const client = new NodesClient({
			socketUrl: "ws://pika.test/api/v1/node/connect",
			store,
			label: "Test",
			socket: {
				create: () => {
					const ws = new MockWebSocket();
					sockets.push(ws);
					return ws;
				},
			},
		});
		try {
			await client.start();
			const ws = sockets[0]!;
			ws.open();
			ws.receive({
				type: "welcome",
				serverVersion: "0.11.0",
				transportVersion: 2,
				limits: { heartbeatSeconds: 20, maxFrameBytes: 1_048_576, maxChannels: 16 },
			});
			ws.receive({
				type: "nodes",
				items: [
					{
						id: "n1",
						name: "Studio Mac",
						online: true,
						cloudAgentV1: false,
						cloudAgentCapability: "unsupported",
						capabilities: ["terminal"],
					},
				],
			});
			expect(client.getSnapshot().nodes[0]?.cloudPresence).toEqual({
				cloudAgentCapability: "unsupported",
				cloudAgentV1: false,
				capabilities: ["terminal"],
			});
			expect(needsCloudUpgrade(client.getSnapshot().nodes[0])).toBe(true);

			// Upgrade lands -> presence flips to "supported" and invalidates NodeView cache cleanly.
			ws.receive({
				type: "nodes",
				items: [
					{
						id: "n1",
						name: "Studio Mac",
						online: true,
						cloudAgentV1: true,
						cloudAgentCapability: "supported",
						capabilities: ["terminal", CLOUD_AGENT_CAPABILITY],
					},
				],
			});
			expect(client.getSnapshot().nodes[0]?.cloudPresence?.cloudAgentCapability).toBe("supported");
			expect(needsCloudUpgrade(client.getSnapshot().nodes[0])).toBe(false);
			expect(hasCloudCapability(client.getSnapshot().nodes[0])).toBe(true);
		} finally {
			client.dispose();
		}
	});
});

describe("Tri-state cloud_agent_v1 capability resolution & NeedsUpgradeBanner", () => {
	it("unknown / offline / legacy-server presence NEVER triggers a false upgrade banner", () => {
		const offlineView: NodeView = {
			...makeNodeView("n1", [], { ready: false }),
			cloudPresence: { cloudAgentCapability: "unknown", cloudAgentV1: false },
		};
		expect(resolveCloudAgentCapability(offlineView)).toBe("unknown");
		expect(needsCloudUpgrade(offlineView)).toBe(false);
		expect(hasCloudCapability(offlineView)).toBe(false);

		// Legacy server omits cloudPresence even when E2E welcome lacks cloud_agent_v1 -> still unknown, NO false warning!
		const legacyServerReady = makeNodeView("n2", [], { ready: true, capabilities: ["terminal", "agent"] });
		expect(resolveCloudAgentCapability(legacyServerReady)).toBe("unknown");
		expect(needsCloudUpgrade(legacyServerReady)).toBe(false);
		expect(hasCloudCapability(legacyServerReady)).toBe(false);

		// Unknown Cloud presence + E2E welcome explicitly advertising cloud_agent_v1 -> capable, still no warning.
		const e2eAdvertised: NodeView = {
			...makeNodeView("n3", [], { ready: true, capabilities: ["terminal", CLOUD_AGENT_CAPABILITY] }),
			cloudPresence: { cloudAgentCapability: "unknown" },
		};
		expect(needsCloudUpgrade(e2eAdvertised)).toBe(false);
		expect(hasCloudCapability(e2eAdvertised)).toBe(true);
		expect(needsCloudUpgrade(undefined)).toBe(false);
	});

	it("supported presence disables banner and marks node Cloud-capable", () => {
		const supportedView: NodeView = {
			...makeNodeView("n1", [], { ready: true, capabilities: ["terminal", "agent"] }),
			cloudPresence: { cloudAgentCapability: "supported", cloudAgentV1: true, capabilities: [CLOUD_AGENT_CAPABILITY] },
		};
		expect(needsCloudUpgrade(supportedView)).toBe(false);
		expect(hasCloudCapability(supportedView)).toBe(true);

		const supportedSummary: NodeSummary = {
			id: "n1",
			name: "Mac",
			online: true,
			readAccess: false,
			cloudAgentV1: true,
			cloudAgentCapability: "supported",
		};
		expect(needsCloudUpgrade(supportedSummary)).toBe(false);
		expect(hasCloudCapability(supportedSummary)).toBe(true);
	});

	it("unsupported presence shows upgrade banner while Human sessions keep working", () => {
		const unsupportedView: NodeView = {
			...makeNodeView("n1", [], { ready: true, capabilities: ["terminal", "agent"] }),
			cloudPresence: { cloudAgentCapability: "unsupported", cloudAgentV1: false, capabilities: ["terminal", "agent"] },
		};
		expect(needsCloudUpgrade(unsupportedView)).toBe(true);
		expect(hasCloudCapability(unsupportedView)).toBe(false);

		const unsupportedStatus: NodeCloudControlStatusView = {
			nodeId: "n1",
			name: "Studio Mac",
			online: true,
			cloudAgentV1: false,
			cloudAgentCapability: "unsupported",
			capabilities: ["terminal"],
		};
		expect(needsCloudUpgrade(unsupportedStatus)).toBe(true);

		const onUpgrade = vi.fn();
		const { rerender } = render(
			<NeedsUpgradeBanner nodeName="Studio Mac" version="0.10.2" needsUpgrade={needsCloudUpgrade(unsupportedView)} onUpgrade={onUpgrade} />,
		);
		const banner = q("[data-needs-upgrade-banner]");
		expect(banner).not.toBeNull();
		expect(banner?.getAttribute("role")).toBe("status");
		expect(banner?.textContent).toContain("Studio Mac needs upgrade");
		expect(banner?.textContent).toContain("0.11.0");
		expect(banner?.textContent).toContain("Human sessions keep working");
		fireEvent.click(q("[data-needs-upgrade-action]")!);
		expect(onUpgrade).toHaveBeenCalledTimes(1);

		rerender(<NeedsUpgradeBanner nodeName="Studio Mac" needsUpgrade={false} />);
		expect(q("[data-needs-upgrade-banner]")).toBeNull();
	});
});

describe("Authoritative AgentInfo.controller actor derivation & ActorBadge", () => {
	it("derives Bot actor for full-access Bot controller with NO sandbox (NEVER mislabeled You!)", () => {
		const fullAccessBotController: AgentControllerInfo = {
			actor: "actor:bot:b1",
			actorKind: "bot",
			botId: "b1",
			controllerGeneration: 3,
			execFloor: "full",
		};
		const agent = makeAgent({
			agentId: "ag-full-bot",
			controller: fullAccessBotController,
		});
		const botNameOf = createBotNameLookup([makeCloudBot({ id: "b1", name: "Deploy Shepherd", preset: "operator" })]);

		expect(isBotControlledAgent(agent)).toBe(true);
		const actor = deriveAgentActor(agent, botNameOf);
		expect(actor).toEqual({
			kind: "bot",
			botId: "b1",
			label: "Deploy Shepherd",
			generation: 3,
			execFloor: "full",
		});

		render(<ActorBadge actor={actor} explicit />);
		const badge = q("[data-actor-badge='bot']");
		expect(badge).not.toBeNull();
		expect(badge?.textContent).toContain("Deploy Shepherd");
		expect(badge?.textContent).not.toContain("You");
		expect(badge?.getAttribute("data-controller-generation")).toBe("3");
		expect(badge?.getAttribute("data-exec-floor")).toBe("full");
		expect(badge?.getAttribute("title")).toContain("gen 3");
		expect(badge?.getAttribute("title")).toContain("full access");
		expect(badge?.getAttribute("aria-label")).toContain("Deploy Shepherd");
	});

	it("keeps actor derivation strictly separate from sandbox (locked exec_floor sandbox without bot controller stays human)", () => {
		const sandboxedHuman = makeAgent({
			agentId: "ag-sandbox-human",
			sandbox: { enabled: true, source: "exec_floor", backend: "seatbelt", locked: true },
		});
		expect(isBotControlledAgent(sandboxedHuman)).toBe(false);
		expect(deriveAgentActor(sandboxedHuman)).toEqual({ kind: "human" });

		const botWithUnlockedSandbox = makeAgent({
			agentId: "ag-bot-unlocked",
			sandbox: { enabled: false, source: "user", backend: "seatbelt", locked: false },
			controller: {
				actor: "actor:bot:b2",
				actorKind: "bot",
				controllerGeneration: 5,
				execFloor: "full",
			},
		});
		expect(deriveAgentActor(botWithUnlockedSandbox)).toEqual({
			kind: "bot",
			botId: "b2",
			label: "b2",
			generation: 5,
			execFloor: "full",
		});
	});

	it("hides human ActorBadge in rail by default and renders explicit human badge in thread header", () => {
		const humanActor = deriveAgentActor(
			makeAgent({
				agentId: "ag-h1",
				controller: { actor: "actor:human:owner", actorKind: "human", controllerGeneration: 4 },
			}),
		);
		expect(humanActor).toEqual({ kind: "human", generation: 4 });

		const { rerender } = render(<ActorBadge actor={humanActor} />);
		expect(q("[data-actor-badge]")).toBeNull();

		rerender(<ActorBadge actor={humanActor} explicit />);
		const badge = q("[data-actor-badge='human']");
		expect(badge).not.toBeNull();
		expect(badge?.textContent).toContain("You");
		expect(badge?.getAttribute("data-controller-generation")).toBe("4");
		expect(badge?.getAttribute("title")).toContain("gen 4");
	});

	it("railAgents keeps Bot-controlled core agents and ActorBadge renders Bot label", () => {
		const botAgent = makeAgent({
			agentId: "cloud-1",
			controller: { actor: "actor:bot:b1", actorKind: "bot", botId: "b1", controllerGeneration: 2, execFloor: "full" },
		});
		const view: NodeView = makeNodeView("n1", [botAgent]);
		const rows = railAgents([view], () => "other");
		expect(rows.map((r) => r.agent.agentId)).toEqual(["cloud-1"]);
		const actor = deriveAgentActor(rows[0]!.agent, createBotNameLookup([makeCloudBot({ id: "b1", name: "Ops Bot" })]));
		render(<ActorBadge actor={actor} />);
		expect(q("[data-actor-badge='bot']")?.textContent).toContain("Ops Bot");
	});
});

describe("NodesClient typed E2E collaboration boundary (real client over fake channel)", () => {
	it("issues typed node.cloud_control_status, node.cloud_control_set, and agent.take_over (NO cloud_control_config or E2E agent.assign)", async () => {
		const requests: Array<{ type: string; params: unknown }> = [];
		const client = Object.create(NodesClient.prototype) as InstanceType<typeof NodesClient>;
		Object.defineProperty(client, "channel", {
			value: () => ({
				request: async (type: string, params: unknown) => {
					requests.push({ type, params });
					if (type === "node.cloud_control_status") return { mode: "propose-only", source: "default" };
					if (type === "node.cloud_control_set") return { mode: (params as { mode: string }).mode, source: "config" };
					if (type === "agent.take_over") {
						return {
							agentId: "agent-1",
							sessionId: "sess-1",
							controllerGeneration: 4,
							controllerActor: "actor:human:owner",
							handedOff: true,
						};
					}
					throw new Error(`unexpected rpc ${type}`);
				},
			}),
		});

		expect("nodeCloudControlConfig" in client).toBe(false);
		expect("agentAssignToBot" in client).toBe(false);

		expect(await client.nodeCloudControlStatus("node-1")).toEqual({ mode: "propose-only", source: "default" });
		expect(await client.nodeCloudControlSet("node-1", { mode: "full" })).toEqual({ mode: "full", source: "config" });
		expect(await client.agentTakeOver("node-1", "agent-1", "sess-1")).toEqual({
			agentId: "agent-1",
			sessionId: "sess-1",
			controllerGeneration: 4,
			controllerActor: "actor:human:owner",
			handedOff: true,
		});
		expect(requests).toEqual([
			{ type: "node.cloud_control_status", params: {} },
			{ type: "node.cloud_control_set", params: { mode: "full" } },
			{ type: "agent.take_over", params: { agentId: "agent-1", sessionId: "sess-1" } },
		]);
	});

	it("nodeCloudControlStatus degrades to undefined ONLY on unsupported/not_found; writes and take_over ALWAYS reject", async () => {
		const client = Object.create(NodesClient.prototype) as InstanceType<typeof NodesClient>;
		let nextError: unknown = new NodeRequestError({ code: "unsupported", message: "unknown request" }, "r1");
		Object.defineProperty(client, "channel", {
			value: () => ({
				request: async () => {
					throw nextError;
				},
			}),
		});

		await expect(client.nodeCloudControlStatus("node-1")).resolves.toBeUndefined();
		await expect(client.nodeCloudControlSet("node-1", { mode: "full" })).rejects.toMatchObject({ code: "unsupported" });
		await expect(client.agentTakeOver("node-1", "agent-1")).rejects.toMatchObject({ code: "unsupported" });

		nextError = new NodeRequestError({ code: "not_found", message: "missing" }, "r2");
		await expect(client.nodeCloudControlStatus("node-1")).resolves.toBeUndefined();
		await expect(client.nodeCloudControlSet("node-1", { mode: "off" })).rejects.toMatchObject({ code: "not_found" });

		nextError = new NodeRequestError({ code: "forbidden", message: "admin required" }, "r3");
		await expect(client.nodeCloudControlStatus("node-1")).rejects.toMatchObject({ code: "forbidden" });
		await expect(client.nodeCloudControlSet("node-1", { mode: "full" })).rejects.toMatchObject({ code: "forbidden" });
	});
});

describe("PikaApi live Cloud collaboration & Bot pause HTTP endpoints", () => {
	it("calls nodeCloudControl, assignNodeAgentToBot, takeOverNodeAgent, pauseBot, stopBot, resumeBot, and botPauseStatus", async () => {
		const calls: Array<{ method: string; url: string; body?: unknown }> = [];
		const api = new PikaApi("", async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ method, url, ...(body !== undefined ? { body } : {}) });
			if (url.endsWith("/cloud-control")) {
				return jsonResponse({
					nodeId: "n1",
					name: "Studio Mac",
					online: true,
					cloudAgentV1: true,
					cloudAgentCapability: "supported",
					capabilities: [CLOUD_AGENT_CAPABILITY],
					mode: "propose-only",
				});
			}
			if (url.endsWith("/assign")) {
				return jsonResponse({ agentId: "ag-1", botId: "b1", conversationId: "cc-1", execFloor: "propose-only", scratchRestricted: true });
			}
			if (url.endsWith("/take-over")) {
				return jsonResponse({
					agentId: "ag-1",
					sessionId: "sess-1",
					controllerGeneration: 5,
					controllerActor: "actor:human:owner",
					handedOff: true,
				});
			}
			if (url.endsWith("/pause") || url.endsWith("/stop")) {
				return jsonResponse({
					status: "pause_committed",
					botId: "b1",
					botEpoch: 3,
					alreadyPaused: false,
					cancelledWaits: 0,
					enqueuedCloudAborts: 1,
					pendingCloudAborts: ["cc-1"],
					connectedControlNodes: ["n1"],
					notifiedControlNodes: 1,
					drainStatus: makePauseStatus({ botId: "b1", botEpoch: 3 }),
				});
			}
			if (url.endsWith("/resume")) {
				return jsonResponse({ status: "resumed", botId: "b1", botEpoch: 3, paused: false });
			}
			if (url.endsWith("/pause-status")) {
				return jsonResponse(makePauseStatus({ botId: "b1", botEpoch: 3, status: "cascade_drained", cascadeDrained: true }));
			}
			return jsonResponse({}, 404);
		});

		const cloudStatus = await api.nodeCloudControl("n1");
		expect(cloudStatus.cloudAgentCapability).toBe("supported");
		expect(cloudStatus.mode).toBe("propose-only");

		const assignRes = await api.assignNodeAgentToBot("n1", "ag-1", {
			botId: "b1",
			sessionId: "sess-1",
			projectId: "proj_01ABC",
			expectedControllerGeneration: 2,
		});
		expect(assignRes.conversationId).toBe("cc-1");

		const takeOverRes = await api.takeOverNodeAgent("n1", "ag-1", { sessionId: "sess-1", controllerGeneration: 4 });
		expect(takeOverRes.handedOff).toBe(true);

		const paused = await api.pauseBot("b1");
		expect(paused.status).toBe("pause_committed");
		const stopped = await api.stopBot("b1");
		expect(stopped.botEpoch).toBe(3);
		const resumed = await api.resumeBot("b1");
		expect(resumed.status).toBe("resumed");
		const drain = await api.botPauseStatus("b1");
		expect(drain.status).toBe("cascade_drained");

		expect(calls).toEqual([
			{ method: "GET", url: "/api/v1/nodes/n1/cloud-control" },
			{
				method: "POST",
				url: "/api/v1/nodes/n1/agents/ag-1/assign",
				body: {
					botId: "b1",
					sessionId: "sess-1",
					projectId: "proj_01ABC",
					expectedControllerGeneration: 2,
				},
			},
			{
				method: "POST",
				url: "/api/v1/nodes/n1/agents/ag-1/take-over",
				body: { sessionId: "sess-1", controllerGeneration: 4 },
			},
			{ method: "POST", url: "/api/v1/bots/b1/pause", body: {} },
			{ method: "POST", url: "/api/v1/bots/b1/stop", body: {} },
			{ method: "POST", url: "/api/v1/bots/b1/resume", body: {} },
			{ method: "GET", url: "/api/v1/bots/b1/pause-status" },
		]);
	});
});

describe("NodeCloudControlPanel", () => {
	function stubClient(overrides: Record<string, unknown> = {}): NodesClient {
		return {
			nodeCloudControlStatus: vi.fn(async () => undefined),
			nodeCloudControlSet: vi.fn(async () => ({ mode: "off", source: "config" })),
			...overrides,
		} as unknown as NodesClient;
	}

	it("unsupported daemon read shows unavailable notice, no Segmented, and zero Node IAM policy UI", async () => {
		render(<NodeCloudControlPanel nodeId="n1" nodeName="Studio Mac" client={stubClient()} cloudCapable={false} />);
		await waitFor(() => expect(screen.getByText(/does not report Cloud control yet/)).toBeTruthy());
		expect(screen.queryByRole("radio")).toBeNull();
		expect(q("[data-cloud-control-unavailable]")).not.toBeNull();
		expect(screen.queryByText(/IAM/i)).toBeNull();
	});

	it("reported mode renders Segmented and change calls nodeCloudControlSet with new mode", async () => {
		const setMode = vi.fn(async (_node: string, params: { mode: string }) => ({ mode: params.mode, source: "config" as const }));
		const onFeedback = vi.fn();
		const client = stubClient({
			nodeCloudControlStatus: vi.fn(async () => ({ mode: "propose-only", source: "default" })),
			nodeCloudControlSet: setMode,
		});
		render(
			<NodeCloudControlPanel nodeId="n1" nodeName="Studio Mac" client={client} clientRole="admin" cloudCapable onFeedback={onFeedback} />,
		);
		await waitFor(() => expect(screen.getByRole("button", { name: "Propose only" })).toBeTruthy());
		const full = screen.getByRole("button", { name: "Full" });
		fireEvent.click(full);
		await waitFor(() => expect(setMode).toHaveBeenCalledWith("n1", { mode: "full" }));
		await waitFor(() => expect(onFeedback).toHaveBeenCalledWith("Updated Cloud control on Studio Mac to Full."));
		expect(screen.getByRole("button", { name: "Full" }).getAttribute("aria-pressed")).toBe("true");
	});

	it.each([
		["unsupported", new NodeRequestError({ code: "unsupported", message: "upgrade daemon" }, "r1")],
		["forbidden", new NodeRequestError({ code: "forbidden", message: "admin access required" }, "r2")],
		["network", new Error("connection lost")],
	])("write failure (%s) surfaces role=alert, preserves previous mode, and NEVER calls onFeedback", async (_label, err) => {
		const setMode = vi.fn(async () => {
			throw err;
		});
		const onFeedback = vi.fn();
		const client = stubClient({
			nodeCloudControlStatus: vi.fn(async () => ({ mode: "propose-only", source: "config" })),
			nodeCloudControlSet: setMode,
		});
		render(
			<NodeCloudControlPanel nodeId="n1" nodeName="Studio Mac" client={client} clientRole="admin" cloudCapable onFeedback={onFeedback} />,
		);
		await waitFor(() => expect(screen.getByRole("button", { name: "Propose only" })).toBeTruthy());
		fireEvent.click(screen.getByRole("button", { name: "Full" }));
		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toContain(err instanceof Error ? err.message : String(err));
		expect(onFeedback).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "Propose only" }).getAttribute("aria-pressed")).toBe("true");
		expect(screen.getByRole("button", { name: "Full" }).getAttribute("aria-pressed")).toBe("false");
	});

	it("non-admin sees reason and clicking Segmented is a no-op", async () => {
		const setMode = vi.fn(async () => ({ mode: "full", source: "config" as const }));
		const client = stubClient({
			nodeCloudControlStatus: vi.fn(async () => ({ mode: "off", source: "default" })),
			nodeCloudControlSet: setMode,
		});
		render(<NodeCloudControlPanel nodeId="n1" nodeName="Studio Mac" client={client} cloudCapable />);
		await waitFor(() => expect(screen.getByText(/Admin access is required/)).toBeTruthy());
		fireEvent.click(screen.getByRole("button", { name: "Full" }));
		expect(setMode).not.toHaveBeenCalled();
	});
});

describe("BotCollaborationBar — Owner Hint & Take over (no inline assign chips)", () => {
	it("shows Owner Hint cue + Take over on Bot-controlled agent", () => {
		const onTakeOver = vi.fn(async () => {});
		render(<BotCollaborationBar actor={BOT_ACTOR} runState="idle" connected isOwner cloudCapable onTakeOver={onTakeOver} />);
		expect(screen.getByText(/Controlled by Release Shepherd/)).toBeTruthy();
		expect(screen.getByText(/Owner Hint/)).toBeTruthy();
		fireEvent.click(q("[data-take-over-action]")!);
		expect(onTakeOver).toHaveBeenCalledTimes(1);
	});

	it.each(["running", "waiting_input"] as const)(
		"disables Take over when the thread cache holds stale idle but the live roster is %s",
		(rosterRunState) => {
			const onTakeOver = vi.fn(async () => {});
			render(
				<BotCollaborationBar
					actor={BOT_ACTOR}
					runState="idle"
					rosterRunState={rosterRunState}
					connected
					isOwner
					cloudCapable
					onTakeOver={onTakeOver}
				/>,
			);
			const takeOver = q<HTMLButtonElement>("[data-take-over-action]")!;
			expect(takeOver.disabled).toBe(true);
			expect(takeOver.getAttribute("title")).toBe("Stop the active turn before changing assignment.");
			fireEvent.click(takeOver);
			expect(onTakeOver).not.toHaveBeenCalled();
		},
	);

	it("renders nothing for human-controlled agents (assign lives in the owner menu)", () => {
		const { container } = render(<BotCollaborationBar actor={HUMAN} runState="idle" connected isOwner cloudCapable />);
		expect(container.firstChild).toBeNull();
		expect(q("[data-assign-bot]")).toBeNull();
	});

	it("ComposerOwnerHintCue renders only for Bot actors", () => {
		const { rerender } = render(<ComposerOwnerHintCue actor={BOT_ACTOR} />);
		expect(screen.getByText(/Owner Hint — Release Shepherd stays in control/)).toBeTruthy();
		rerender(<ComposerOwnerHintCue actor={HUMAN} />);
		expect(q("[data-owner-hint-cue]")).toBeNull();
	});

	it("shows propose-only / reader / node-ceiling scratch warnings, disables paused bots, and confirms assign in the owner pill dropdown", async () => {
		const assignBodies: Array<Record<string, unknown>> = [];
		const assignRoot = vi.fn(async () => ({}));
		const api = {
			assignNodeAgentToBot: vi.fn(async (_node: string, _agentId: string, body: Record<string, unknown>) => {
				assignBodies.push(body);
				return await assignRoot();
			}),
		} as unknown as PikaApi;
		const proposer = makeCloudBot({ id: "b-prop", name: "PR Proposer", preset: "proposer", enabled: true, paused: false });
		const reader = makeCloudBot({ id: "b-read", name: "Code Reader", preset: "reader", enabled: true, paused: false });
		const operator = makeCloudBot({ id: "b-op", name: "Deploy Operator", preset: "operator", enabled: true, paused: false });
		const pausedBot = makeCloudBot({ id: "b-paused", name: "Nightly Bot", preset: "operator", enabled: true, paused: true });

		const props = ownerAssignment({ bots: [proposer, reader, operator, pausedBot], api });
		const { rerender } = render(<AgentOwnerMenu actor={HUMAN} explicit assignment={props} />);
		fireEvent.click(q("[data-agent-owner-menu]")!);

		const pausedBtn = q("[data-assign-bot='b-paused']")!;
		expect(pausedBtn.getAttribute("aria-disabled")).toBe("true");
		expect(pausedBtn.getAttribute("title")).toBe("Nightly Bot is paused");
		expect(q("[data-assign-paused-reason]")?.textContent).toContain("Nightly Bot is paused");

		// Proposer shows propose-only scratch warning before confirm.
		fireEvent.click(q("[data-assign-bot='b-prop']")!);
		expect(q("[data-assign-warning]")?.textContent).toContain("isolated worktrees and scratch");
		expect(assignRoot).not.toHaveBeenCalled();

		// Reader shows read-only / scratch restriction warning.
		fireEvent.click(q("[data-assign-bot='b-read']")!);
		expect(q("[data-assign-warning]")?.textContent).toContain("Read-only Bot");

		// Operator on full node has no scratch warning.
		fireEvent.click(q("[data-assign-bot='b-op']")!);
		expect(q("[data-assign-warning]")).toBeNull();

		// Operator on propose-only node ceiling DOES show propose-only scratch warning!
		rerender(<AgentOwnerMenu actor={HUMAN} explicit assignment={{ ...props, nodeCloudControlMode: "propose-only" }} />);
		expect(q("[data-assign-warning]")?.textContent).toContain("Node Cloud control is propose-only");

		fireEvent.click(q("[data-assign-confirm-action]")!);
		await waitFor(() => expect(assignRoot).toHaveBeenCalledTimes(1));
		expect(assignBodies[0]).toEqual({ botId: "b-op", sessionId: "sess-1", expectedControllerGeneration: 1 });
	});

	it.each(["running", "waiting_input"] as const)("disables Bot assign items with a calm tooltip/hint while a turn is %s", (runState) => {
		const api = { assignNodeAgentToBot: vi.fn() } as unknown as PikaApi;
		render(<AgentOwnerMenu actor={HUMAN} explicit assignment={ownerAssignment({ runState, api })} />);
		fireEvent.click(q("[data-agent-owner-menu]")!);
		const item = q("[data-assign-bot='bot-1']")!;
		expect(item.getAttribute("aria-disabled")).toBe("true");
		expect(item.getAttribute("title")).toBe("Stop the active turn before assigning.");
		expect(q("[data-assign-reason]")?.textContent).toBe("Stop the active turn before assigning.");
	});

	it("offers Unassign Bot for a Bot-controlled agent through the owner pill dropdown", async () => {
		const onTakeOver = vi.fn(async () => ({}));
		const botAgent = makeAgent({
			agentId: "ag-bot",
			sessionId: "sess-bot",
			controller: { actor: "actor:bot:bot-1", actorKind: "bot", botId: "bot-1", controllerGeneration: 2, execFloor: "full" },
		});
		render(<AgentOwnerMenu actor={BOT_ACTOR} explicit assignment={ownerAssignment({ agent: botAgent, onTakeOver })} />);
		fireEvent.click(q("[data-agent-owner-menu]")!);
		fireEvent.click(q("[data-unassign-bot]")!);
		await waitFor(() => expect(onTakeOver).toHaveBeenCalledTimes(1));
	});

	it.each([
		["upgrade_activation_pending", /still activating/i],
		["busy", /Stop the active turn/i],
		["bot_paused", /Bot is paused/i],
		["project_not_granted", /Grant project access/i],
		["node_upgrade_required", /pika-node 0\.11\.0/i],
		["cloud_control_disabled", /Cloud Bot control is turned off/i],
		["stale_controller", /Controller changed/i],
		["controller_active_takeover_required", /Take over/i],
		["node_unavailable", /currently offline/i],
		["model_unavailable", /No configured model/i],
	])("maps real error code %s cleanly in the owner assign menu & mapCollaborationError", async (code, matcher) => {
		expect(mapCollaborationError(code).message).toMatch(matcher);

		const apiErr = new ApiError(409, "raw server failure", { error: code }, undefined, undefined, code);
		const api = {
			assignNodeAgentToBot: vi.fn(async () => {
				throw apiErr;
			}),
		} as unknown as PikaApi;
		render(
			<AgentOwnerMenu
				actor={HUMAN}
				explicit
				assignment={ownerAssignment({ bots: [makeCloudBot({ id: "b-1", name: "Ops Bot", preset: "operator" })], api })}
			/>,
		);
		fireEvent.click(q("[data-agent-owner-menu]")!);
		fireEvent.click(q("[data-assign-bot='b-1']")!);
		fireEvent.click(q("[data-assign-confirm-action]")!);
		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toMatch(matcher);
	});

	it("validates action descriptors and assignBotWarning", () => {
		const base = { actor: HUMAN, runState: "idle" as const, connected: true, isOwner: true, cloudCapable: true };
		expect(assignAction(base).enabled).toBe(true);
		expect(assignAction({ ...base, runState: "running" }).enabled).toBe(false);
		expect(assignAction({ ...base, runState: "waiting_input" })).toEqual({
			enabled: false,
			reason: "Stop the active turn before assigning.",
		});
		expect(assignAction({ ...base, isOwner: false }).enabled).toBe(false);
		expect(assignAction({ ...base, cloudCapable: false }).enabled).toBe(false);
		expect(takeOverAction({ ...base, actor: BOT_ACTOR }).enabled).toBe(true);
		expect(takeOverAction({ ...base, actor: BOT_ACTOR, runState: "running" })).toEqual({
			enabled: false,
			reason: "Stop the active turn before changing assignment.",
		});
		expect(takeOverAction({ ...base, actor: BOT_ACTOR, runState: "waiting_input" })).toEqual({
			enabled: false,
			reason: "Stop the active turn before changing assignment.",
		});
		// Stale detached idle thread cache + live roster active must still disable Assign and Unassign.
		expect(isActiveTurnStatus("waiting_input")).toBe(true);
		expect(resolveTurnRunState("idle", "running")).toBe("running");
		expect(resolveTurnRunState("idle", "waiting_input")).toBe("waiting_input");
		expect(resolveTurnRunState("hibernated", "idle")).toBe("hibernated");
		expect(assignAction({ ...base, runState: "idle", rosterRunState: "running" })).toEqual({
			enabled: false,
			reason: "Stop the active turn before assigning.",
		});
		expect(takeOverAction({ ...base, actor: BOT_ACTOR, runState: "idle", rosterRunState: "waiting_input" })).toEqual({
			enabled: false,
			reason: "Stop the active turn before changing assignment.",
		});
		expect(ownerHintAction({ ...base, actor: BOT_ACTOR }).enabled).toBe(true);
		expect(assignBotWarning({ preset: "operator" }, { scratchRestricted: true })).toContain("Scratch-restricted");
		expect(assignBotWarning({ permissionMode: "propose-only" })).toContain("isolated worktrees and scratch");
	});
});

function EnsureCollabClient({ children }: { children: ReactNode }) {
	const runtime = useWorkspaceRuntime();
	useEffect(() => {
		runtime.ensureClient();
	}, [runtime]);
	return <>{children}</>;
}

describe("ThreadTabShell Cloud Assign + E2E Take over live integration", () => {
	it("populates bots strictly from Cloud GET /api/v1/bots (ignoring nodeView.bots) and dispatches Cloud POST assign & E2E agent.take_over", async () => {
		const fake = await FakeNode.create("n1");
		const e2eCalls: ClientMessage[] = [];
		const baseWelcome = fake.welcome.bind(fake);
		fake.welcome = () => ({ ...baseWelcome(), capabilities: ["terminal", "files", "agent", CLOUD_AGENT_CAPABILITY] });
		const baseOnMessage = fake.onMessage;
		fake.onMessage = (msg, node) => {
			if ("id" in msg) {
				e2eCalls.push(msg);
				if (msg.type === "node.cloud_control_status") {
					reply(node, msg.id, { mode: "propose-only", source: "config" });
					return;
				}
				if (msg.type === "agent.take_over") {
					reply(node, msg.id, {
						agentId: msg.agentId ?? "ag-1",
						sessionId: msg.sessionId ?? "sess-ag-1",
						controllerGeneration: 3,
						controllerActor: "actor:human:owner",
						handedOff: true,
					});
					return;
				}
			}
			baseOnMessage(msg, node);
		};
		const { store } = await pinFakeNode(fake, "n1");
		const client = new NodesClient({ socketUrl: "ws://local", store, label: "admin", socket: { create: socketTo(fake) } });
		const httpCalls: Array<{ method: string; url: string; body?: unknown }> = [];
		const api = new PikaApi("", async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			httpCalls.push({ method, url, ...(body !== undefined ? { body } : {}) });
			if (url.endsWith("/api/v1/bots")) {
				return jsonResponse({
					bots: [{ id: "cloud-bot-1", name: "Cloud Shepherd", slug: "cloud-shepherd", preset: "operator", enabled: true, paused: false }],
				});
			}
			if (url.endsWith("/api/v1/nodes/n1/agents/ag-1/assign")) {
				return jsonResponse({ agentId: "ag-1", botId: "cloud-bot-1", conversationId: "cc-99", execFloor: "propose-only" });
			}
			return jsonResponse({});
		});

		function EnsureClient({ children }: { children: ReactNode }) {
			const runtime = useWorkspaceRuntime();
			useEffect(() => {
				runtime.ensureClient();
			}, [runtime]);
			return <>{children}</>;
		}

		let createdClient: NodesClient | undefined;
		try {
			const humanAgent: AgentInfo = makeAgent({
				agentId: "ag-1",
				sessionId: "sess-ag-1",
				projectKey: "repo:github.com/acme/pika",
				controller: { actor: "actor:human:owner", actorKind: "human", controllerGeneration: 1 },
			});
			const factory = () => {
				createdClient = client;
				return client;
			};
			const wrap = (agent: AgentInfo) => (
				<ApiContext.Provider value={api}>
					<NodesClientFactory.Provider value={factory}>
						<WorkspaceRuntimeProvider>
							<EnsureClient>
								<ThreadTabShell
									mode="agent"
									mountKey="mk-1"
									node="n1"
									nodeName="Studio Mac"
									home={DEFAULT_HOME}
									connected
									clientRole="admin"
									projectId="proj_01PIKA"
									agent={agent}
									thread={makeThread({ agentId: "ag-1", sessionId: "sess-ag-1" })}
								/>
							</EnsureClient>
						</WorkspaceRuntimeProvider>
					</NodesClientFactory.Provider>
				</ApiContext.Provider>
			);
			const { rerender } = render(wrap(humanAgent));
			await waitFor(() => expect(createdClient?.channel("n1")).toBeDefined());
			await settle();

			// Wait for Cloud Bot catalog to load from GET /api/v1/bots, then open the top-bar owner pill menu.
			const ownerTrigger = await waitFor(() => {
				const el = q("[data-agent-owner-menu]");
				if (!el) throw new Error("waiting for owner menu");
				return el;
			});
			await settle(10);
			fireEvent.click(ownerTrigger);
			const botBtn = await waitFor(() => {
				const el = q("[data-assign-bot='cloud-bot-1']");
				if (!el) throw new Error("waiting for cloud bot");
				return el;
			});
			fireEvent.click(botBtn);
			// Node returned mode: "propose-only", so scratch warning appears even for operator preset!
			await waitFor(() => expect(q("[data-assign-warning]")?.textContent).toContain("propose-only"));
			fireEvent.click(q("[data-assign-confirm-action]")!);

			await waitFor(() =>
				expect(httpCalls).toContainEqual({
					method: "POST",
					url: "/api/v1/nodes/n1/agents/ag-1/assign",
					body: {
						botId: "cloud-bot-1",
						sessionId: "sess-ag-1",
						projectId: "proj_01PIKA",
						expectedControllerGeneration: 1,
					},
				}),
			);
			// Verify ZERO E2E agent.assign requests were sent.
			expect(e2eCalls.some((c) => (c.type as string) === "agent.assign")).toBe(false);

			// Switch to Bot-controlled agent and verify Take over dispatches E2E agent.take_over!
			const botControlledAgent: AgentInfo = makeAgent({
				agentId: "ag-1",
				sessionId: "sess-ag-1",
				controller: {
					actor: "actor:bot:cloud-bot-1",
					actorKind: "bot",
					botId: "cloud-bot-1",
					controllerGeneration: 2,
					execFloor: "full",
				},
			});
			rerender(wrap(botControlledAgent));

			expect(screen.getByText(/Controlled by Cloud Shepherd/)).toBeTruthy();
			fireEvent.click(q("[data-take-over-action]")!);
			await waitFor(() =>
				expect(e2eCalls).toContainEqual(expect.objectContaining({ type: "agent.take_over", agentId: "ag-1", sessionId: "sess-ag-1" })),
			);
		} finally {
			client.dispose();
		}
	});

	it("fires node.cloud_control_status ONCE across streaming agent rerenders for the same session and guards standalone 404 api.bots()", async () => {
		const fake = await FakeNode.create("n1");
		let cloudControlReads = 0;
		const baseWelcome = fake.welcome.bind(fake);
		fake.welcome = () => ({ ...baseWelcome(), capabilities: ["terminal", "files", "agent", CLOUD_AGENT_CAPABILITY] });
		const baseOnMessage = fake.onMessage;
		fake.onMessage = (msg, node) => {
			if ("id" in msg && msg.type === "node.cloud_control_status") {
				cloudControlReads += 1;
				reply(node, msg.id, { mode: "propose-only", source: "config" });
				return;
			}
			baseOnMessage(msg, node);
		};
		const { store } = await pinFakeNode(fake, "n1");
		const client1 = new NodesClient({ socketUrl: "ws://local", store, label: "admin", socket: { create: socketTo(fake) } });
		const client2 = new NodesClient({ socketUrl: "ws://local", store, label: "admin", socket: { create: socketTo(fake) } });
		const client3 = new NodesClient({ socketUrl: "ws://local", store, label: "admin", socket: { create: socketTo(fake) } });
		let botsRequests = 0;
		const standaloneApi = new PikaApi("", async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/api/v1/bots")) {
				botsRequests += 1;
				return jsonResponse({ error: "bots_cloud_required" }, 404);
			}
			return jsonResponse({});
		});

		const factory1 = () => client1;
		const factory2 = () => client2;
		const factory3 = () => client3;

		try {
			const renderShell = (factory: () => NodesClient, agent: AgentInfo, bots?: readonly BotCatalogEntry[]) => (
				<ApiContext.Provider value={standaloneApi}>
					<NodesClientFactory.Provider value={factory}>
						<WorkspaceRuntimeProvider>
							<EnsureCollabClient>
								<ThreadTabShell
									mode="agent"
									mountKey={`mk-${agent.agentId}`}
									node="n1"
									nodeName="Studio Mac"
									home={DEFAULT_HOME}
									connected
									clientRole="admin"
									{...(bots !== undefined ? { bots } : {})}
									agent={agent}
									thread={makeThread({ agentId: agent.agentId, sessionId: agent.sessionId })}
								/>
							</EnsureCollabClient>
						</WorkspaceRuntimeProvider>
					</NodesClientFactory.Provider>
				</ApiContext.Provider>
			);

			// 1. With bots=[] passed, api.bots() is NEVER called and node.cloud_control_status is NOT eager: the
			//    owner menu fetches it only when opened, so streaming rerenders fire zero RPCs.
			const baseAgent = makeAgent({
				agentId: "ag-turn",
				sessionId: "sess-turn",
				runState: "running",
				updatedAt: 1000,
			});
			const { rerender, unmount } = render(renderShell(factory1, baseAgent, []));
			await waitFor(() => expect(client1.channel("n1")).toBeDefined());
			await act(() => settle(20));
			expect(cloudControlReads).toBe(0);
			expect(botsRequests).toBe(0);

			for (let step = 1; step <= 10; step++) {
				rerender(
					renderShell(
						factory1,
						makeAgent({
							...baseAgent,
							runState: step < 10 ? "running" : "idle",
							updatedAt: 1000 + step * 100,
							generation: step + 1,
						}),
						[],
					),
				);
			}
			await act(() => settle(25));
			expect(cloudControlReads).toBe(0);
			expect(botsRequests).toBe(0);

			// Switching to a different agent session still fires zero eager reads until the menu opens.
			rerender(renderShell(factory1, makeAgent({ agentId: "ag-other", sessionId: "sess-other" }), []));
			await act(() => settle(20));
			expect(cloudControlReads).toBe(0);
			unmount();

			// 2. When botsProp is omitted on standalone (404 bots_cloud_required), api.bots() is called at most ONCE
			//    and subsequent ThreadTabShell mounts on the same PikaApi do NOT re-hammer /api/v1/bots!
			const firstStandalone = render(renderShell(factory2, makeAgent({ agentId: "ag-s1", sessionId: "sess-s1" })));
			await waitFor(() => expect(client2.channel("n1")).toBeDefined());
			await waitFor(() => expect(botsRequests).toBe(1));
			await act(() => settle(20));
			firstStandalone.unmount();

			const secondStandalone = render(renderShell(factory3, makeAgent({ agentId: "ag-s2", sessionId: "sess-s2" })));
			await waitFor(() => expect(client3.channel("n1")).toBeDefined());
			await act(() => settle(25));
			expect(botsRequests).toBe(1);
			secondStandalone.unmount();
		} finally {
			client1.dispose();
			client2.dispose();
			client3.dispose();
		}
	});

	it("suppresses NeedsUpgradeBanner in compact docked Human sessions while keeping it in full views and compact Bot sessions", async () => {
		const fake = await FakeNode.create("n1");
		const { store } = await pinFakeNode(fake, "n1");
		const sockets: MockWebSocket[] = [];
		const client = new NodesClient({
			socketUrl: "ws://pika.test/api/v1/node/connect",
			store,
			label: "admin",
			socket: {
				create: () => {
					const ws = new MockWebSocket();
					sockets.push(ws);
					return ws;
				},
			},
		});
		const api = new PikaApi("", async () => jsonResponse({ bots: [] }));
		const factory = () => client;
		const humanAgent = makeAgent({
			agentId: "ag-human-docked",
			sessionId: "sess-human-docked",
			controller: { actor: "actor:human:owner", actorKind: "human", controllerGeneration: 1 },
		});
		const botAgent = makeAgent({
			agentId: "ag-bot-docked",
			sessionId: "sess-bot-docked",
			controller: {
				actor: "actor:bot:cloud-bot-1",
				actorKind: "bot",
				botId: "cloud-bot-1",
				controllerGeneration: 2,
				execFloor: "full",
			},
		});
		const renderShell = (agent: AgentInfo, compact: boolean, bots: readonly BotCatalogEntry[] = []) => (
			<ApiContext.Provider value={api}>
				<NodesClientFactory.Provider value={factory}>
					<WorkspaceRuntimeProvider>
						<EnsureCollabClient>
							<ThreadTabShell
								mode="agent"
								mountKey={`mk-upgrade-${agent.agentId}-${compact ? "compact" : "full"}`}
								node="n1"
								nodeName="Legacy Box"
								home={DEFAULT_HOME}
								connected
								clientRole="admin"
								compact={compact}
								bots={bots}
								agent={agent}
								thread={makeThread({ agentId: agent.agentId, sessionId: agent.sessionId })}
							/>
						</EnsureCollabClient>
					</WorkspaceRuntimeProvider>
				</NodesClientFactory.Provider>
			</ApiContext.Provider>
		);

		try {
			const { rerender } = render(renderShell(humanAgent, false));
			await waitFor(() => expect(sockets.length).toBeGreaterThan(0));
			const ws = sockets[0]!;
			act(() => {
				ws.open();
				ws.receive({
					type: "welcome",
					serverVersion: "0.11.0",
					transportVersion: 2,
					limits: { heartbeatSeconds: 20, maxFrameBytes: 1_048_576, maxChannels: 16 },
				});
				ws.receive({
					type: "nodes",
					items: [
						{
							id: "n1",
							name: "Legacy Box",
							online: true,
							version: "0.10.2",
							cloudAgentV1: false,
							cloudAgentCapability: "unsupported",
							capabilities: ["terminal", "agent"],
						},
					],
				});
			});

			// 1. Full non-compact Human view keeps the upgrade banner visible.
			await waitFor(() => expect(q("[data-needs-upgrade-banner]")).not.toBeNull());
			expect(q("[data-needs-upgrade-banner]")?.textContent).toContain("Legacy Box needs upgrade");

			// 2. Compact docked Human session suppresses the upgrade banner (and omits empty collaboration box).
			rerender(renderShell(humanAgent, true));
			expect(q("[data-needs-upgrade-banner]")).toBeNull();
			expect(q("[data-agent-collaboration]")).toBeNull();

			// 3. Compact docked Human session with Cloud bots suppresses the upgrade banner; assign lives in the owner pill menu.
			rerender(renderShell(humanAgent, true, [makeCloudBot({ id: "cloud-bot-1", name: "Cloud Shepherd" })]));
			expect(q("[data-needs-upgrade-banner]")).toBeNull();
			expect(q("[data-bot-collaboration-bar='human']")).toBeNull();
			expect(q("[data-agent-owner-menu]")).not.toBeNull();

			// 4. Compact Bot-controlled session still shows the upgrade banner alongside BotCollaborationBar.
			rerender(renderShell(botAgent, true, [makeCloudBot({ id: "cloud-bot-1", name: "Cloud Shepherd" })]));
			expect(q("[data-needs-upgrade-banner]")).not.toBeNull();
			expect(q("[data-bot-collaboration-bar='bot']")).not.toBeNull();
		} finally {
			client.dispose();
		}
	});
});

describe("PauseStatusLine & BotIdentityTab authoritative BotPauseDrainStatus", () => {
	it("renders nothing when running, null, undefined, or mismatched botEpoch", () => {
		const running = makePauseStatus({
			status: "running",
			paused: false,
			pauseCommitted: false,
			pendingCloudAborts: [],
			pendingConnectedNodes: [],
		});
		const { rerender } = render(<PauseStatusLine pauseStatus={running} currentBotEpoch={4} />);
		expect(q("[data-pause-status]")).toBeNull();

		rerender(<PauseStatusLine pauseStatus={null} />);
		expect(q("[data-pause-status]")).toBeNull();

		const stale = makePauseStatus({ status: "pause_committed", botEpoch: 3 });
		rerender(<PauseStatusLine pauseStatus={stale} currentBotEpoch={4} />);
		expect(q("[data-pause-status]")).toBeNull();
		expect(deriveBotPauseView(stale, { currentBotEpoch: 4 })).toEqual({ phase: "none" });
	});

	it("renders pause_committed detailing pending Cloud aborts, pending connected nodes, and offline nodes separately", () => {
		const status = makePauseStatus({
			status: "pause_committed",
			botEpoch: 5,
			pendingCloudAborts: ["cc-1", "cc-2"],
			pendingConnectedNodes: ["n1", "n2"],
			offlineNodes: [{ nodeId: "n3", name: "Offline Mac" }],
		});
		render(
			<PauseStatusLine
				pauseStatus={status}
				currentBotEpoch={5}
				nodes={[
					{ id: "n1", name: "Studio Mac" },
					{ id: "n2", name: "Linux Box" },
				]}
			/>,
		);
		const el = q("[data-pause-status='pause_committed']");
		expect(el).not.toBeNull();
		expect(el?.textContent).toContain("2 Cloud conversations");
		expect(el?.textContent).toContain("Studio Mac, Linux Box");
		expect(q("[data-pause-offline-nodes]")?.textContent).toBe("Offline: Offline Mac — will fence on reconnect");
	});

	it("renders cascade_drained cleanly with 0 offline vs offline node names listed separately", () => {
		const drainedClean = makePauseStatus({
			status: "cascade_drained",
			botEpoch: 6,
			cascadeDrained: true,
			cloudDrained: true,
			pendingCloudAborts: [],
			connectedControlNodesAcked: true,
			pendingConnectedNodes: [],
			offlineNodes: [],
		});
		const { rerender } = render(<PauseStatusLine pauseStatus={drainedClean} currentBotEpoch={6} />);
		const el = q("[data-pause-status='cascade_drained']");
		expect(el?.textContent).toContain("Paused — Cloud conversations and connected nodes drained.");
		expect(q("[data-pause-offline-nodes]")).toBeNull();

		const drainedWithOffline = {
			...drainedClean,
			offlineNodes: [
				{ nodeId: "n3", name: "Travel Air" },
				{ nodeId: "n4", name: "Lab GPU" },
			],
		};
		rerender(<PauseStatusLine pauseStatus={drainedWithOffline} currentBotEpoch={6} />);
		expect(q("[data-pause-status='cascade_drained']")?.textContent).toContain("Paused — Cloud conversations and connected nodes drained.");
		expect(q("[data-pause-offline-nodes]")?.textContent).toBe("Offline: Travel Air, Lab GPU — will fence on reconnect");
	});

	it("legacy enabled:false bot without real pauseStatus in BotIdentityTab does NOT fabricate pause_committed", async () => {
		const legacyDisabledBot: BotRecord = {
			id: "bot-legacy",
			slug: "legacy-bot",
			name: "Legacy Bot",
			hostGeneration: 1,
			permissionMode: "propose-only",
			enabled: false,
			revision: 1,
			createdAt: 1_700_000_000_000,
			updatedAt: 1_700_000_000_000,
		};
		await act(async () => {
			render(
				<BotIdentityTab bot={legacyDisabledBot} onUpdateBot={async () => {}} onUndoMemory={async () => {}} onDeleteBot={async () => {}} />,
			);
		});
		expect(q("[data-pause-status]")).toBeNull();
	});
});
