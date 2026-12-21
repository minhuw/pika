import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PikaApi } from "../src/lib/api";
import type { AgentThreadState, NodeView } from "../src/nodes/client";
import type {
	AgentInfo,
	BotAutomation,
	BotNeedRecord,
	BotRecord,
	BotRunRecord,
	BotWebhookDeliveryRecord,
	BotWebhookRecord,
	ClientMessage,
	NodeMessage,
} from "../src/nodes/contract";
import { railAgents } from "../src/nodes/workspace/AgentRail";
import { type BotDetailData, BotsCanvas, type BotsCanvasProps, BotsSidebar, type BotWorkspaceTab } from "../src/nodes/workspace/BotsView";
import { parseLookAroundScheduleInput } from "../src/nodes/workspace/bots/BotAutomationsTab";
import { resolveBotChatModelSelection } from "../src/nodes/workspace/bots/BotChatTab";
import { saveLastSelection } from "../src/nodes/workspace/modelPreferences";
import { mergeBotNeeds } from "../src/pages/workspace/useBotsWorkspace";
import { nodeCrypto, settle } from "./support/fakeNode";
import { connectFakeClient, jsonResponse, makeAgent, reply } from "./support/workspace";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
	if (typeof ResizeObserver === "undefined") {
		vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
	}
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const waitForEl = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) =>
	waitFor(() => {
		const el = q<T>(sel, root);
		if (!el) throw new Error(`Missing element: ${sel}`);
		return el;
	});
const pickSelect = async (trigger: HTMLElement, optionLabel: string) => {
	fireEvent.click(trigger);
	const option = await screen.findByRole("option", { name: optionLabel });
	fireEvent.pointerDown(option);
	fireEvent.click(option);
};

const NOW_MS = Date.now() - 60_000;
const EXPIRES_MS = Date.now() + 86_400_000;

function sampleBot(overrides: Partial<BotRecord> = {}): BotRecord {
	return {
		id: "bot_1",
		slug: "release-shepherd",
		name: "Release Shepherd",
		description: "Checks release health",
		hostNodeId: "n1",
		hostGeneration: 1,
		soulMd: "# Release Shepherd\n\nWatch CI and propose fixes.",
		memoryMd: "## Facts\n- Keep pika last in manifest.",
		hasUndo: true,
		permissionMode: "propose-only",
		defaultModel: "claude-sonnet-4-5",
		defaultThinking: "medium",
		defaultCwd: "/home/dev/pika",
		chatrooms: ["ops"],
		lookAround: { enabled: false, scheduleSpec: "0 */4 * * *", targets: ["crates/pika-server"], maxProposalsPerDay: 3 },
		memoryUpkeep: { enabled: true, scheduleSpec: "0 3 * * *", timezone: "UTC" },
		enabled: true,
		revision: 2,
		createdAt: NOW_MS,
		updatedAt: NOW_MS,
		openNeedsCount: 1,
		...overrides,
	};
}

function sampleAutomation(overrides: Partial<BotAutomation> = {}): BotAutomation {
	return {
		id: "auto_1",
		botId: "bot_1",
		name: "Morning CI sweep",
		prompt: "Inspect failed CI workflows and report blockers.",
		triggerKind: "cron",
		scheduleSpec: "0 9 * * 1-5",
		timezone: "UTC",
		permissionMode: null,
		enabled: true,
		maxTurns: 16,
		lastRunAt: NOW_MS,
		lastStatus: "succeeded",
		createdAt: NOW_MS,
		updatedAt: NOW_MS,
		...overrides,
	};
}

function sampleWebhook(overrides: Partial<BotWebhookRecord> = {}): BotWebhookRecord {
	return {
		id: "wh_1",
		botId: "bot_1",
		name: "GitHub main push",
		provider: "github",
		secretPreview: "whsec_••••9f2a",
		ingestUrl: "https://pika.example.com/api/public/webhooks/wh_1",
		enabled: true,
		createdAt: NOW_MS,
		updatedAt: NOW_MS,
		lastDeliveryAt: NOW_MS,
		...overrides,
	};
}

function sampleDelivery(overrides: Partial<BotWebhookDeliveryRecord> = {}): BotWebhookDeliveryRecord {
	return {
		id: "deliv_1",
		webhookId: "wh_1",
		botId: "bot_1",
		targetNodeId: "n1",
		provider: "github",
		eventName: "push",
		deliveryId: "gh-delivery-01",
		status: "acked",
		receivedAt: NOW_MS,
		expiresAt: EXPIRES_MS,
		dispatchedAt: NOW_MS,
		ackedAt: NOW_MS,
		...overrides,
	};
}

function sampleRun(overrides: Partial<BotRunRecord> = {}): BotRunRecord {
	return {
		id: "run_1",
		botId: "bot_1",
		hostNodeId: "n1",
		triggerKind: "cron",
		permissionMode: "propose-only",
		status: "running",
		summary: "Checking workspace clippy…",
		startedAt: NOW_MS,
		finishedAt: null,
		...overrides,
	};
}

function sampleNeed(overrides: Partial<BotNeedRecord> = {}): BotNeedRecord {
	return {
		id: "need_1",
		botId: "bot_1",
		runId: "run_1",
		hostNodeId: "n1",
		kind: "proposal",
		title: "Stage patch for webhook clock skew",
		body: "Isolated branch verified with worker tests.",
		metadata: { workerBranch: "bot/release-shepherd/skew-fix", url: "https://github.com/pika-labs/pika/pull/412" },
		status: "open",
		createdAt: NOW_MS,
		...overrides,
	};
}

function makeNode(
	id: string,
	name: string,
	opts: { online?: boolean; capabilities?: string[]; agents?: AgentInfo[]; threads?: Map<string, AgentThreadState> } = {},
): NodeView {
	const online = opts.online ?? true;
	const capabilities = opts.capabilities ?? ["agent", "bots"];
	return {
		info: { id, name, online },
		link: online
			? ({
					kind: "ready",
					welcome: { home: "/home/dev", role: "admin", capabilities },
				} as unknown as NodeView["link"])
			: { kind: "idle" },
		terminals: [],
		listed: online,
		agents: opts.agents ?? [],
		agentsListed: online,
		...(opts.threads ? { agentThreads: opts.threads } : {}),
		checkouts: [],
		epoch: 1,
	};
}

function makeBotCanvasProps(overrides: Partial<BotsCanvasProps> = {}): BotsCanvasProps {
	const bot = sampleBot();
	const detail: BotDetailData = {
		bot,
		automations: [sampleAutomation()],
		webhooks: [sampleWebhook()],
		runs: [sampleRun(), sampleRun({ id: "run_2", status: "failed", error: "Timed out", finishedAt: NOW_MS })],
		needs: [sampleNeed()],
	};
	return {
		bots: [bot],
		detail,
		nodes: [makeNode("n1", "mac-studio"), makeNode("n2", "gpu-dev-01", { online: false })],
		activeTab: "overview",
		onSelectTab: vi.fn(),
		sidebarOpen: true,
		deliveriesByWebhook: new Map([
			[
				"wh_1",
				[
					sampleDelivery({ id: "d1", status: "acked" }),
					sampleDelivery({ id: "d2", status: "buffered" }),
					sampleDelivery({ id: "d3", status: "rejected", error: "Bad HMAC" }),
				],
			],
		]),
		onCreateBot: vi.fn(async () => {}),
		onUpdateBot: vi.fn(async () => {}),
		onDeleteBot: vi.fn(async () => {}),
		onMoveBot: vi.fn(async () => {}),
		onUndoMemory: vi.fn(async () => {}),
		onCreateAutomation: vi.fn(async () => {}),
		onUpdateAutomation: vi.fn(async () => {}),
		onDeleteAutomation: vi.fn(async () => {}),
		onTriggerRun: vi.fn(async () => {}),
		onStopRun: vi.fn(async () => {}),
		onCreateWebhook: vi.fn(async (_botId, input) => ({
			webhook: sampleWebhook({ id: "wh_new", name: input.name, provider: input.provider ?? "generic" }),
			secret: "whsec_once_secret_1234",
		})),
		onUpdateWebhook: vi.fn(async () => {}),
		onDeleteWebhook: vi.fn(async () => {}),
		onRotateWebhook: vi.fn(async () => ({
			webhook: sampleWebhook({ secretPreview: "whsec_••••rot9" }),
			secret: "whsec_rotated_secret_9999",
		})),
		onLoadDeliveries: vi.fn(async () => [sampleDelivery()]),
		onResolveNeed: vi.fn(async () => {}),
		onSpawnBotChat: vi.fn(async () => {}),
		onAttachAgent: vi.fn(),
		onDetachAgent: vi.fn(),
		onCommandAgent: vi.fn(async () => {}),
		onRespondAgent: vi.fn(async () => {}),
		onStopAgent: vi.fn(async () => {}),
		...overrides,
	};
}

describe("PikaApi /api/v1/bots/* HTTP client", () => {
	it("issues all bot, automation, webhook, delivery, memory undo, and need resolution requests", async () => {
		const calls: Array<{ method: string; url: string; body?: unknown }> = [];
		const bot = sampleBot();
		const auto = sampleAutomation();
		const hook = sampleWebhook();
		const delivery = sampleDelivery();
		const run = sampleRun();
		const need = sampleNeed();

		const fetcher: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ method, url, body });

			if (method === "GET" && url.endsWith("/api/v1/bots")) return jsonResponse({ bots: [bot] });
			if (method === "GET" && url.endsWith("/api/v1/bots/bot_1")) {
				return jsonResponse({ bot, automations: [auto], webhooks: [hook], runs: [run], needs: [need] });
			}
			if (method === "POST" && url.endsWith("/api/v1/bots")) return jsonResponse({ bot }, 201);
			if (method === "PATCH" && url.endsWith("/api/v1/bots/bot_1")) return jsonResponse({ bot: { ...bot, name: "Renamed" } });
			if (method === "POST" && url.endsWith("/api/v1/bots/bot_1/move")) return jsonResponse({ bot: { ...bot, hostNodeId: "n2", hostGeneration: 2 } });
			if (method === "POST" && url.endsWith("/api/v1/bots/bot_1/memory/undo")) return jsonResponse({ bot: { ...bot, hasUndo: false }, memoryMd: "old", hasUndo: false });
			if (method === "POST" && url.endsWith("/api/v1/bots/bot_1/automations")) return jsonResponse({ automation: auto }, 201);
			if (method === "PATCH" && url.endsWith("/api/v1/bots/bot_1/automations/auto_1")) return jsonResponse({ automation: { ...auto, enabled: false } });
			if (method === "DELETE" && url.endsWith("/api/v1/bots/bot_1/automations/auto_1")) return jsonResponse({ ok: true });
			if (method === "POST" && url.endsWith("/api/v1/bots/bot_1/webhooks")) return jsonResponse({ webhook: hook, secret: "whsec_raw_create" }, 201);
			if (method === "PATCH" && url.endsWith("/api/v1/bots/bot_1/webhooks/wh_1")) return jsonResponse({ webhook: { ...hook, enabled: false } });
			if (method === "POST" && url.endsWith("/api/v1/bots/bot_1/webhooks/wh_1/rotate")) return jsonResponse({ webhook: hook, secret: "whsec_raw_rotate" });
			if (method === "GET" && url.includes("/api/v1/bots/bot_1/webhooks/wh_1/deliveries")) return jsonResponse({ deliveries: [delivery] });
			if (method === "DELETE" && url.endsWith("/api/v1/bots/bot_1/webhooks/wh_1")) return jsonResponse({ ok: true });
			if (method === "POST" && url.endsWith("/api/v1/bots/bot_1/needs/need_1/resolve")) return jsonResponse({ need: { ...need, status: "resolved" } });
			if (method === "DELETE" && url.endsWith("/api/v1/bots/bot_1")) return jsonResponse({ ok: true });
			throw new Error(`Unexpected request: ${method} ${url}`);
		};

		const api = new PikaApi("", fetcher);
		expect((await api.bots()).bots).toHaveLength(1);
		expect((await api.bot("bot_1")).webhooks).toHaveLength(1);
		expect((await api.createBot({ name: "Release Shepherd", slug: "release-shepherd", permissionMode: "propose-only" })).id).toBe("bot_1");
		expect((await api.updateBot("bot_1", { name: "Renamed" })).name).toBe("Renamed");
		expect((await api.moveBot("bot_1", "n2")).hostNodeId).toBe("n2");
		expect((await api.undoBotMemory("bot_1")).hasUndo).toBe(false);
		expect((await api.createBotAutomation("bot_1", { name: "Sweep", prompt: "Check", triggerKind: "cron", scheduleSpec: "0 9 * * *" })).id).toBe("auto_1");
		expect((await api.updateBotAutomation("bot_1", "auto_1", { enabled: false })).enabled).toBe(false);
		await api.deleteBotAutomation("bot_1", "auto_1");

		const createdHook = await api.createBotWebhook("bot_1", { name: "GitHub", provider: "github" });
		expect(createdHook.secret).toBe("whsec_raw_create");
		expect((await api.updateBotWebhook("bot_1", "wh_1", { enabled: false })).enabled).toBe(false);
		expect((await api.rotateBotWebhook("bot_1", "wh_1")).secret).toBe("whsec_raw_rotate");
		expect((await api.botWebhookDeliveries("bot_1", "wh_1")).deliveries).toEqual([delivery]);
		await api.deleteBotWebhook("bot_1", "wh_1");
		expect((await api.resolveBotNeed("bot_1", "need_1", { status: "resolved", resolution: "Shipped" })).status).toBe("resolved");
		await api.deleteBot("bot_1");

		expect(calls.find((c) => c.url.endsWith("/move"))?.body).toEqual({ hostNodeId: "n2" });
		expect(calls.find((c) => c.url.endsWith("/resolve"))?.body).toEqual({ status: "resolved", resolution: "Shipped" });
	});
});

describe("NodesClient bot.* RPCs & live events", () => {
	it("wires bot.* RPCs, reduces bot.updated / bot.run.updated / bot.need.updated events, and excludes bot agents from AgentRail", async () => {
		const bot = sampleBot();
		const run = sampleRun();
		const need = sampleNeed();
		const botAgent = makeAgent({ agentId: "ag-bot-1", kind: "bot", botId: "bot_1", botPermissionMode: "propose-only", name: "Release Shepherd" });
		const codingAgent = makeAgent({ agentId: "ag-code-1", name: "Feature Work" });
		const sent: ClientMessage[] = [];

		const { fake, client } = await connectFakeClient({
			nodeId: "n1",
			capabilities: ["agent", "bots"],
			agents: [codingAgent, botAgent],
			checkouts: [],
			onMessage: (msg, node) => {
				sent.push(msg);
				if (!("id" in msg)) return;
				switch (msg.type) {
					case "bot.list":
						reply(node, msg.id, { bots: [bot] });
						return true;
					case "bot.sync":
						reply(node, msg.id, { synced: 1 });
						return true;
					case "agent.spawn":
						if (msg.profile.kind === "bot") {
							reply(node, msg.id, { agent: botAgent, attached: true, promptAccepted: true });
							return true;
						}
						return;
					case "bot.run.trigger":
						reply(node, msg.id, { run });
						return true;
					case "bot.run.stop":
						reply(node, msg.id, { ok: true });
						return true;
					case "bot.runs.list":
						reply(node, msg.id, { runs: [run] });
						return true;
					case "bot.needs.list":
						reply(node, msg.id, { needs: [need] });
						return true;
					case "bot.needs.resolve":
						reply(node, msg.id, { need: { ...need, status: msg.status, resolution: msg.resolution ?? null } });
						return true;
					case "bot.memory.read":
						reply(node, msg.id, { soulMd: bot.soulMd ?? "", memoryMd: bot.memoryMd ?? "", hasUndo: true });
						return true;
					case "bot.memory.write":
						reply(node, msg.id, { soulMd: msg.soulMd ?? "", memoryMd: msg.memoryMd ?? "", hasUndo: true });
						return true;
					case "bot.memory.undo":
						reply(node, msg.id, { memoryMd: "previous memory", hasUndo: false });
						return true;
				}
			},
		});

		// AgentRail must not mix bot agents into coding threads
		const snap0 = client.getSnapshot();
		const listedRail = railAgents(snap0.nodes, () => "other", () => undefined);
		expect(listedRail.map((item) => item.agent?.agentId)).toEqual(["ag-code-1"]);
		expect(snap0.nodes[0]?.agents?.find((a) => a.agentId === "ag-bot-1")).toMatchObject({
			kind: "bot",
			botId: "bot_1",
			botPermissionMode: "propose-only",
		});

		expect(await client.listBots("n1")).toHaveLength(1);
		expect(await client.syncBots("n1", "bot_1")).toBe(1);
		expect((await client.spawnBotChat("n1", { botId: "bot_1", autoAttach: true, initialPrompt: { message: "Check main" } })).agentId).toBe("ag-bot-1");
		expect((await client.triggerBotRun("n1", { botId: "bot_1", automationId: "auto_1", triggerKind: "cron" })).id).toBe("run_1");
		expect(await client.stopBotRun("n1", "bot_1", "run_1")).toBe(true);
		expect(await client.listBotRuns("n1", "bot_1")).toHaveLength(1);
		expect(await client.listBotNeeds("n1", { botId: "bot_1" })).toHaveLength(1);
		expect((await client.resolveBotNeed("n1", { botId: "bot_1", needId: "need_1", status: "resolved", resolution: "Done" })).status).toBe("resolved");
		expect((await client.readBotMemory("n1", "bot_1")).hasUndo).toBe(true);
		expect((await client.writeBotMemory("n1", { botId: "bot_1", memoryMd: "updated" })).memoryMd).toBe("updated");
		expect((await client.undoBotMemory("n1", "bot_1")).hasUndo).toBe(false);

		// Live events update NodeView state
		await fake.send({ type: "bot.updated", bot: { ...bot, name: "Live Updated Bot" } } as NodeMessage);
		await fake.send({ type: "bot.run.updated", run: { ...run, status: "succeeded", finishedAt: NOW_MS } } as NodeMessage);
		await fake.send({ type: "bot.need.updated", need: { ...need, id: "need_live", title: "Live question", status: "open" } } as NodeMessage);
		await settle(15);

		const snap = client.getSnapshot().nodes[0]!;
		expect(snap.bots?.find((b) => b.id === "bot_1")?.name).toBe("Live Updated Bot");
		expect(snap.botRuns?.get("bot_1")?.find((r) => r.id === "run_1")?.status).toBe("succeeded");
		expect(snap.botNeeds?.get("bot_1")?.some((n) => n.id === "need_live")).toBe(true);
		expect(sent.some((m) => m.type === "agent.spawn" && m.profile.kind === "bot" && m.profile.botId === "bot_1")).toBe(true);

		client.dispose();
		await act(() => settle(10));
	});
});

describe("BotsSidebar & NewBotDialog", () => {
	it("renders bot rows with host badge, paused state, and Needs you count, and creates a bot with auto-derived slug", async () => {
		const onSelectBot = vi.fn();
		const onCreateBot = vi.fn(async () => {});
		const bots = [
			sampleBot({ id: "b1", name: "Release Shepherd", hostNodeId: "n1", openNeedsCount: 2 }),
			sampleBot({ id: "b2", name: "Docs Gardener", slug: "docs-gardener", hostNodeId: "n2", enabled: false, openNeedsCount: 0 }),
		];
		const nodes = [makeNode("n1", "mac-studio"), makeNode("n2", "gpu-dev-01", { online: false })];

		render(
			<BotsSidebar
				bots={bots}
				nodes={nodes}
				selectedBotId="b1"
				onSelectBot={onSelectBot}
				onCreateBot={onCreateBot}
			/>,
		);

		const row1 = q("[data-bot-row='b1']")!;
		expect(row1.dataset.active).toBe("true");
		expect(row1.textContent).toContain("Release Shepherd");
		expect(row1.textContent).toContain("mac-studio");
		expect(q("[data-bot-needs-badge]", row1)?.textContent).toBe("2");

		const row2 = q("[data-bot-row='b2']")!;
		expect(row2.textContent).toContain("Paused");
		fireEvent.click(row2);
		expect(onSelectBot).toHaveBeenCalledWith("b2");

		fireEvent.click(q("[data-new-bot]")!);
		const dialog = await waitForEl("[data-new-bot-dialog]");
		fireEvent.change(q<HTMLInputElement>("[data-new-bot-name]", dialog)!, { target: { value: "QA Triage Bot" } });
		expect(q<HTMLInputElement>("[data-new-bot-slug]", dialog)?.value).toBe("qa-triage-bot");
		expect(q("[data-new-bot-host]", dialog)?.textContent).toContain("mac-studio (online)");
		expect(q("[data-new-bot-permission]", dialog)?.textContent).toContain("Propose only");
		fireEvent.change(q<HTMLTextAreaElement>("[data-new-bot-purpose]", dialog)!, { target: { value: "Triage nightly flake logs." } });
		fireEvent.click(q("[data-new-bot-submit]", dialog)!);

		await waitFor(() =>
			expect(onCreateBot).toHaveBeenCalledWith(
				expect.objectContaining({
					name: "QA Triage Bot",
					slug: "qa-triage-bot",
					hostNodeId: "n1",
					permissionMode: "propose-only",
					enabled: true,
				}),
			),
		);
	});
});

describe("BotsCanvas 4-tab workspace", () => {
	it("handles Host Machine Switcher ('Move to machine…') with clear non-carryover warning", async () => {
		const props = makeBotCanvasProps();
		render(<BotsCanvas {...props} />);

		expect(q("[data-bots-top-strip]")?.className).toContain("h-11");
		expect(q("[data-bot-tab-needs-count]")?.textContent).toBe("1");

		fireEvent.click(q("[data-bot-host-switcher]")!);
		fireEvent.click(await waitForEl("[data-bot-host-option='n2']"));
		const dialog = await waitForEl("[data-move-bot-dialog]");
		expect(dialog.textContent).toContain("do not carry over");
		expect(dialog.textContent).toContain("informed of this machine change");

		fireEvent.click(q("[data-confirm-move-bot]", dialog)!);
		await waitFor(() => expect(props.onMoveBot).toHaveBeenCalledWith("bot_1", "n2"));
	});

	it("renders Overview tab with Needs you resolution and Recent runs Stop action", async () => {
		const props = makeBotCanvasProps({ activeTab: "overview" });
		render(<BotsCanvas {...props} />);

		const needRow = q("[data-bot-need-row='need_1']")!;
		expect(needRow.textContent).toContain("Stage patch for webhook clock skew");
		expect(needRow.textContent).toContain("bot/release-shepherd/skew-fix");
		expect(needRow.querySelector("a")?.getAttribute("href")).toBe("https://github.com/pika-labs/pika/pull/412");

		fireEvent.click(q("[data-bot-need-resolve='need_1']")!);
		await waitFor(() => expect(props.onResolveNeed).toHaveBeenCalledWith("bot_1", "need_1", "resolved", undefined));

		fireEvent.click(q("[data-bot-need-dismiss='need_1']")!);
		await waitFor(() => expect(props.onResolveNeed).toHaveBeenCalledWith("bot_1", "need_1", "dismissed", undefined));

		expect(q("[data-bot-run-row='run_1']")?.textContent).toContain("Checking workspace clippy");
		expect(q("[data-bot-run-row='run_2']")?.textContent).toContain("Timed out");
		fireEvent.click(q("[data-bot-run-stop='run_1']")!);
		await waitFor(() => expect(props.onStopRun).toHaveBeenCalledWith("bot_1", "run_1"));
	});

	it("renders Automations tab: Schedules CRUD, Signed Webhooks with one-time secret reveal & deliveries log, and proactive jobs with Memory Undo", async () => {
		const props = makeBotCanvasProps({ activeTab: "automations" });
		render(<BotsCanvas {...props} />);

		// Run existing schedule & add a new schedule
		fireEvent.click(q("[data-automation-run='auto_1']")!);
		await waitFor(() => expect(props.onTriggerRun).toHaveBeenCalledWith("bot_1", { automationId: "auto_1", triggerKind: "cron" }));

		fireEvent.click(q("[data-add-automation]")!);
		expect(q("[data-automation-trigger]")?.textContent).toContain("Cron");
		expect(q("[data-automation-permission]")?.textContent).toContain("Bot default (Propose only)");
		await pickSelect(q("[data-automation-permission]")!, "Read only");
		expect(q("[data-automation-permission]")?.textContent).toContain("Read only");
		await pickSelect(q("[data-automation-permission]")!, "Bot default (Propose only)");
		expect(q("[data-automation-permission]")?.textContent).toContain("Bot default (Propose only)");
		fireEvent.change(q<HTMLInputElement>("[data-automation-name]")!, { target: { value: "Hourly audit" } });
		fireEvent.change(q<HTMLTextAreaElement>("[data-automation-prompt]")!, { target: { value: "Audit open PRs." } });
		fireEvent.click(q("[data-automation-save]")!);
		await waitFor(() =>
			expect(props.onCreateAutomation).toHaveBeenCalledWith(
				"bot_1",
				expect.objectContaining({ name: "Hourly audit", prompt: "Audit open PRs.", triggerKind: "cron", permissionMode: null }),
			),
		);

		// Expand deliveries log on existing webhook
		fireEvent.click(q("[data-webhook-deliveries-toggle='wh_1']")!);
		const log = await waitForEl("[data-webhook-deliveries='wh_1']");
		expect(props.onLoadDeliveries).toHaveBeenCalledWith("bot_1", "wh_1");
		expect(log.textContent).toContain("Acked");
		expect(log.textContent).toContain("Buffered");
		expect(log.textContent).toContain("Rejected");
		expect(log.textContent).toContain("Bad HMAC");

		// Create new signed webhook -> reveals one-time raw secret with warning
		fireEvent.click(q("[data-add-webhook]")!);
		expect(q("[data-webhook-provider]")?.textContent).toContain("Generic (HMAC-SHA256)");
		expect(q("[data-webhook-automation]")?.textContent).toContain("None (direct webhook run)");
		await pickSelect(q("[data-webhook-automation]")!, "Morning CI sweep");
		expect(q("[data-webhook-automation]")?.textContent).toContain("Morning CI sweep");
		await pickSelect(q("[data-webhook-automation]")!, "None (direct webhook run)");
		expect(q("[data-webhook-automation]")?.textContent).toContain("None (direct webhook run)");
		fireEvent.change(q<HTMLInputElement>("[data-webhook-name]")!, { target: { value: "Buildkite" } });
		fireEvent.click(q("[data-webhook-save]")!);
		const reveal = await waitForEl("[data-webhook-secret-reveal]");
		expect(reveal.textContent).toContain("Shown once");
		expect(q("[data-webhook-secret-value]", reveal)?.textContent).toBe("whsec_once_secret_1234");

		// Rotate secret -> reveals rotated secret
		fireEvent.click(q("[data-webhook-rotate='wh_1']")!);
		await waitFor(() => expect(q("[data-webhook-secret-value]")?.textContent).toBe("whsec_rotated_secret_9999"));

		// Built-in proactive jobs: Memory upkeep Undo button
		fireEvent.click(q("[data-bot-memory-undo]")!);
		await waitFor(() => expect(props.onUndoMemory).toHaveBeenCalledWith("bot_1"));
	});

	it("renders Identity tab: SOUL.md & MEMORY.md editors with Save/Undo, settings save, and Delete confirmation", async () => {
		const props = makeBotCanvasProps({ activeTab: "identity" });
		render(<BotsCanvas {...props} />);

		fireEvent.change(q<HTMLTextAreaElement>("[data-bot-soul-editor]")!, { target: { value: "# Updated Soul\nBe concise." } });
		fireEvent.click(q("[data-save-soul]")!);
		await waitFor(() => expect(props.onUpdateBot).toHaveBeenCalledWith("bot_1", { soulMd: "# Updated Soul\nBe concise." }));

		fireEvent.change(q<HTMLTextAreaElement>("[data-bot-memory-editor]")!, { target: { value: "## Updated Memory\n- Fact A" } });
		fireEvent.click(q("[data-save-memory]")!);
		await waitFor(() => expect(props.onUpdateBot).toHaveBeenCalledWith("bot_1", { memoryMd: "## Updated Memory\n- Fact A" }));

		fireEvent.click(q("[data-undo-memory]")!);
		await waitFor(() => expect(props.onUndoMemory).toHaveBeenCalledWith("bot_1"));

		expect(q("[data-bot-settings-thinking]")?.textContent).toContain("Medium");
		await pickSelect(q("[data-bot-settings-permission]")!, "Read only");
		await pickSelect(q("[data-bot-settings-thinking]")!, "Model default");
		expect(q("[data-bot-settings-thinking]")?.textContent).toContain("Model default");
		fireEvent.click(q("[data-save-bot-settings]")!);
		await waitFor(() =>
			expect(props.onUpdateBot).toHaveBeenCalledWith("bot_1", expect.objectContaining({ permissionMode: "read-only", defaultThinking: null })),
		);

		fireEvent.click(q("[data-delete-bot]")!);
		const dialog = await waitForEl("[data-delete-bot-dialog]");
		fireEvent.click(q("[data-confirm-delete-bot]", dialog)!);
		await waitFor(() => expect(props.onDeleteBot).toHaveBeenCalledWith("bot_1"));
	});

	it("renders Chat tab with active AgentThreadView + botPermissionMode pill (no selfdrive pill), draft spawn, and graceful offline notice", async () => {
		const botAgent = makeAgent({
			agentId: "ag-bot-1",
			kind: "bot",
			botId: "bot_1",
			botPermissionMode: "propose-only",
			name: "Release Shepherd",
		});
		const botThread: AgentThreadState = {
			agentId: "ag-bot-1",
			attached: true,
			hydrationState: "hydrated",
			generation: 1,
			sessionId: botAgent.sessionId,
			leafId: null,
			entries: [],
			hasMoreBefore: false,
			resync: false,
			runState: "idle",
			streamingMessages: [],
			bashExecutions: [],
			processes: [],
			loadedEntries: {},
			notices: [],
		};
		const activeProps = makeBotCanvasProps({
			activeTab: "chat" as BotWorkspaceTab,
			nodes: [
				makeNode("n1", "mac-studio", { agents: [botAgent], threads: new Map([["ag-bot-1", botThread]]) }),
				makeNode("n2", "gpu-dev-01", { online: false }),
			],
		});
		const view = render(<BotsCanvas {...activeProps} />);
		expect(q("[data-bot-chat-active='ag-bot-1']")).not.toBeNull();
		expect(q("[data-bot-permission-pill='propose-only']")).not.toBeNull();
		expect(q("[data-mode-pill]")).toBeNull();
		view.unmount();

		// Draft chat spawn when no chat agent exists yet
		const draftProps = makeBotCanvasProps({ activeTab: "chat" });
		const draftView = render(<BotsCanvas {...draftProps} />);
		fireEvent.change(q<HTMLTextAreaElement>("[data-composer-textarea]")!, { target: { value: "Summarize nightly status" } });
		fireEvent.click(q("[data-composer-send]")!);
		await waitFor(() =>
			expect(draftProps.onSpawnBotChat).toHaveBeenCalledWith("n1", "bot_1", expect.objectContaining({ message: "Summarize nightly status" })),
		);
		draftView.unmount();

		// Offline host machine notice with Move to another machine CTA
		const offlineBot = sampleBot({ hostNodeId: "n2" });
		const offlineProps = makeBotCanvasProps({
			activeTab: "chat",
			bots: [offlineBot],
			detail: { bot: offlineBot, automations: [], webhooks: [], runs: [], needs: [] },
			nodes: [makeNode("n1", "mac-studio", { online: true }), makeNode("n2", "gpu-dev-01", { online: false })],
		});
		render(<BotsCanvas {...offlineProps} />);
		const offlineEl = q("[data-bot-chat-offline]")!;
		expect(offlineEl.textContent).toContain("gpu-dev-01 is offline");
		expect(q("[data-bot-move-cta]", offlineEl)?.textContent).toContain("Move to another machine");
	});

	it("prevents stale open live needs from overwriting server-resolved needs and syncs NodesClient cache", async () => {
		const serverResolved = sampleNeed({
			id: "need_1",
			status: "resolved",
			resolution: "Approved via HTTP",
			resolvedAt: NOW_MS,
		});
		const staleLiveOpen = sampleNeed({ id: "need_1", status: "open" });
		const brandNewLive = sampleNeed({ id: "need_2", status: "open", createdAt: Date.now() + 5_000 });

		const merged = mergeBotNeeds([serverResolved], [staleLiveOpen, brandNewLive]);
		expect(merged.find((n) => n.id === "need_1")?.status).toBe("resolved");
		expect(merged.find((n) => n.id === "need_1")?.resolution).toBe("Approved via HTTP");
		expect(merged.find((n) => n.id === "need_2")?.status).toBe("open");

		// NodesClient.syncBotNeed updates cached botNeeds immediately upon HTTP resolve
		const { client, node } = await connectFakeClient({
			nodeId: "n1",
			capabilities: ["terminal", "files", "agent", "bots"],
			agents: [],
			checkouts: [],
		});
		await node.send({ type: "bot.need.updated", need: staleLiveOpen } as NodeMessage);
		await settle(15);
		expect(client.getSnapshot().nodes[0]?.botNeeds?.get("bot_1")?.[0]?.status).toBe("open");

		client.syncBotNeed("n1", serverResolved);
		expect(client.getSnapshot().nodes[0]?.botNeeds?.get("bot_1")?.[0]?.status).toBe("resolved");
		client.dispose();
		await act(() => settle(10));
	});

	it("parses provider/model & bare defaultModel cleanly, resets BotChatTab on bot switch, and ignores automated runs in Chat tab", async () => {
		const providers = [
			{
				providerId: "anthropic",
				name: "Anthropic",
				configured: true,
				models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }],
			},
			{
				providerId: "openai",
				name: "OpenAI",
				configured: true,
				models: [{ id: "gpt-5", name: "GPT-5" }],
			},
		];

		// Splitting provider/model never pairs with unrelated prefs.lastModel.provider
		expect(
			resolveBotChatModelSelection("anthropic/claude-sonnet-4-5", providers, { provider: "openai", modelId: "gpt-5" }),
		).toEqual({ provider: "anthropic", modelId: "claude-sonnet-4-5" });
		// Bare model ID resolves provider from catalog
		expect(
			resolveBotChatModelSelection("claude-sonnet-4-5", providers, { provider: "openai", modelId: "gpt-5" }),
		).toEqual({ provider: "anthropic", modelId: "claude-sonnet-4-5" });
		// Unknown bare model ID does NOT inherit unrelated provider
		expect(
			resolveBotChatModelSelection("custom-local-model", providers, { provider: "openai", modelId: "gpt-5" }),
		).toEqual({ modelId: "custom-local-model" });

		// Switching bot mounts fresh BotChatTab via key={bot.id} with each bot's own model/thinking
		saveLastSelection({ provider: "openai", modelId: "gpt-5", thinking: "low" }, { favorites: [], recents: [] });
		const botA = sampleBot({ id: "bot_a", name: "Bot A", defaultModel: "anthropic/claude-sonnet-4-5", defaultThinking: "high" });
		const botB = sampleBot({ id: "bot_b", name: "Bot B", defaultModel: "openai/gpt-5", defaultThinking: "low" });
		const onSpawnBotChat = vi.fn().mockResolvedValue(undefined);
		const baseProps = makeBotCanvasProps({
			activeTab: "chat",
			bots: [botA, botB],
			detail: { bot: botA, automations: [], webhooks: [], runs: [], needs: [] },
			providersByNode: new Map([["n1", providers]]),
			onSpawnBotChat,
		});
		const { rerender, unmount } = render(<BotsCanvas {...baseProps} />);
		fireEvent.change(q<HTMLTextAreaElement>("[data-composer-textarea]")!, { target: { value: "Hello A" } });
		fireEvent.click(q("[data-composer-send]")!);
		await waitFor(() =>
			expect(onSpawnBotChat).toHaveBeenCalledWith(
				"n1",
				"bot_a",
				expect.objectContaining({ provider: "anthropic", model: "claude-sonnet-4-5", thinking: "high" }),
			),
		);

		rerender(
			<BotsCanvas
				{...baseProps}
				detail={{ bot: botB, automations: [], webhooks: [], runs: [], needs: [] }}
			/>,
		);
		fireEvent.change(q<HTMLTextAreaElement>("[data-composer-textarea]")!, { target: { value: "Hello B" } });
		fireEvent.click(q("[data-composer-send]")!);
		await waitFor(() =>
			expect(onSpawnBotChat).toHaveBeenCalledWith(
				"n1",
				"bot_b",
				expect.objectContaining({ provider: "openai", model: "gpt-5", thinking: "low" }),
			),
		);
		unmount();

		// Automated background bot runs do NOT hijack the interactive Chat tab
		const interactiveChat = makeAgent({
			agentId: "ag-chat",
			kind: "bot",
			botId: "bot_1",
			botPermissionMode: "propose-only",
			botTriggerKind: "chat",
			updatedAt: 1_000,
		});
		const newerAutomatedRun = makeAgent({
			agentId: "ag-look-around",
			kind: "bot",
			botId: "bot_1",
			botPermissionMode: "read-only",
			botTriggerKind: "look_around",
			updatedAt: 9_999,
		});
		const autoProps = makeBotCanvasProps({
			activeTab: "chat",
			nodes: [makeNode("n1", "mac-studio", { agents: [interactiveChat, newerAutomatedRun] })],
		});
		const autoView = render(<BotsCanvas {...autoProps} />);
		expect(q("[data-bot-chat-active='ag-chat']")).not.toBeNull();
		expect(q("[data-bot-chat-active='ag-look-around']")).toBeNull();
		autoView.unmount();
	});

	it("normalizes Look around interval schedules, preserves maxProposalsPerDay = 0, and validates absolute CWD in Identity tab", async () => {
		expect(parseLookAroundScheduleInput("every 4h")).toEqual({ intervalMinutes: 240, scheduleSpec: "4h" });
		expect(parseLookAroundScheduleInput("every 1d")).toEqual({ intervalMinutes: 1440, scheduleSpec: "1d" });
		expect(parseLookAroundScheduleInput("every 240m")).toEqual({ intervalMinutes: 240 });
		expect(parseLookAroundScheduleInput("0 */4 * * *")).toEqual({ scheduleSpec: "0 */4 * * *" });
		expect("error" in parseLookAroundScheduleInput("not-a-schedule")).toBe(true);

		const autoProps = makeBotCanvasProps({ activeTab: "automations" });
		const autoView = render(<BotsCanvas {...autoProps} />);
		fireEvent.change(q<HTMLInputElement>("[data-look-around-schedule]")!, { target: { value: "every 4h" } });
		fireEvent.change(q<HTMLInputElement>("[data-look-around-cap]")!, { target: { value: "0" } });
		const saveLookBtn = Array.from(document.querySelectorAll("button")).find(
			(btn) => btn.textContent?.trim() === "Save" && btn.closest("[data-proactive-look-around]"),
		)!;
		fireEvent.click(saveLookBtn);
		await waitFor(() =>
			expect(autoProps.onUpdateBot).toHaveBeenCalledWith(
				"bot_1",
				expect.objectContaining({
					lookAround: expect.objectContaining({
						intervalMinutes: 240,
						scheduleSpec: "4h",
						maxProposalsPerDay: 0,
					}),
				}),
			),
		);
		autoView.unmount();

		const idProps = makeBotCanvasProps({ activeTab: "identity" });
		render(<BotsCanvas {...idProps} />);
		const modelInput = q<HTMLInputElement>("[data-bot-settings-model]")!;
		const cwdInput = q<HTMLInputElement>("[data-bot-settings-cwd]")!;
		expect(modelInput.placeholder).toContain("anthropic/");
		expect(cwdInput.placeholder.startsWith("/")).toBe(true);

		fireEvent.change(cwdInput, { target: { value: "~/relative/path" } });
		fireEvent.click(q("[data-save-bot-settings]")!);
		await waitFor(() => expect(q("[role='alert']")?.textContent).toContain("absolute path"));
		expect(idProps.onUpdateBot).not.toHaveBeenCalled();
	});
});
