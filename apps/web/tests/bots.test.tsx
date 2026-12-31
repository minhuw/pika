import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type CloudBotAutomation, type CloudBotRecord, type CloudBotWebhook, PikaApi } from "../src/lib/api";
import type { AgentThreadState, NodeView } from "../src/nodes/client";
import type { AgentInfo, BotNeedRecord, BotRunRecord, BotWebhookDeliveryRecord } from "../src/nodes/contract";
import { railAgents } from "../src/nodes/workspace/AgentRail";
import { type BotDetailData, BotsCanvas, type BotsCanvasProps, BotsSidebar } from "../src/nodes/workspace/BotsView";
import { parseLookAroundScheduleInput } from "../src/nodes/workspace/bots/BotAutomationsTab";
import { resolveBotChatModelSelection } from "../src/nodes/workspace/bots/BotChatTab";
import { saveLastSelection } from "../src/nodes/workspace/modelPreferences";
import { mergeBotNeeds, useBotsWorkspace } from "../src/pages/workspace/useBotsWorkspace";
import { nodeCrypto, settle } from "./support/fakeNode";
import { connectFakeClient, jsonResponse, makeAgent } from "./support/workspace";
import { mountWorkspacePage } from "./support/workspaceMount";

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
const lastButtonIn = (root: ParentNode, selector: string) => {
	const buttons = [...root.querySelectorAll<HTMLButtonElement>(`${selector} button`)];
	const button = buttons[buttons.length - 1];
	if (!button) throw new Error(`Missing button in ${selector}`);
	return button;
};
const saveSoulButton = (root: ParentNode = document) => lastButtonIn(root, "[data-bot-soul-savebar]");
const saveSettingsButton = (root: ParentNode = document) => lastButtonIn(root, "[data-bot-settings-savebar]");
const chooseRowMenuAction = async (rowSelector: string, menuName: string, itemName: string) => {
	const row = q(rowSelector)!;
	fireEvent.click(within(row).getByRole("button", { name: menuName }));
	fireEvent.click(await screen.findByRole("menuitem", { name: itemName }));
};

const NOW_MS = Date.now() - 60_000;
const EXPIRES_MS = Date.now() + 86_400_000;

function sampleBot(overrides: Partial<CloudBotRecord> = {}): CloudBotRecord {
	return {
		id: "bot_1",
		slug: "release-shepherd",
		name: "Release Shepherd",
		description: "Checks release health",
		hostNodeId: "n1",
		hostGeneration: 1,
		soulMd: "# Release Shepherd\n\nWatch CI and propose fixes.",
		preset: "proposer",
		paused: false,
		botEpoch: 1,
		projectIds: [],
		permissionMode: "propose-only",
		defaultModel: "claude-sonnet-4-5",
		defaultThinking: "medium",
		enabled: true,
		revision: 2,
		createdAt: NOW_MS,
		updatedAt: NOW_MS,
		openNeedsCount: 1,
		...overrides,
	};
}

function sampleAutomation(overrides: Partial<CloudBotAutomation> = {}): CloudBotAutomation {
	return {
		id: "auto_1",
		botId: "bot_1",
		name: "Morning CI sweep",
		prompt: "Inspect failed CI workflows and report blockers.",
		triggerKind: "cron",
		scheduleSpec: "0 9 * * 1-5",
		timezone: "UTC",
		conversationMode: "persistent",
		overlapPolicy: "skip",
		permissionMode: null,
		enabled: true,
		maxTurns: 16,
		missedRunGraceMin: 60,
		lastRunAt: NOW_MS,
		lastStatus: "succeeded",
		createdAt: NOW_MS,
		updatedAt: NOW_MS,
		...overrides,
	};
}

function sampleWebhook(overrides: Partial<CloudBotWebhook> = {}): CloudBotWebhook {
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
	const capabilities = opts.capabilities ?? ["agent"];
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
	const detail: BotDetailData<CloudBotRecord> = {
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
			if (method === "POST" && url.endsWith("/api/v1/bots/bot_1/move"))
				return jsonResponse({ bot: { ...bot, hostNodeId: "n2", hostGeneration: 2 } });
			if (method === "POST" && url.endsWith("/api/v1/bots/bot_1/memory/undo"))
				return jsonResponse({ bot: { ...bot, hasUndo: false }, memoryMd: "old", hasUndo: false });
			if (method === "POST" && url.endsWith("/api/v1/bots/bot_1/automations")) return jsonResponse({ automation: auto }, 201);
			if (method === "PATCH" && url.endsWith("/api/v1/bots/bot_1/automations/auto_1"))
				return jsonResponse({ automation: { ...auto, enabled: false } });
			if (method === "DELETE" && url.endsWith("/api/v1/bots/bot_1/automations/auto_1")) return jsonResponse({ ok: true });
			if (method === "POST" && url.endsWith("/api/v1/bots/bot_1/webhooks"))
				return jsonResponse({ webhook: hook, secret: "whsec_raw_create" }, 201);
			if (method === "PATCH" && url.endsWith("/api/v1/bots/bot_1/webhooks/wh_1"))
				return jsonResponse({ webhook: { ...hook, enabled: false } });
			if (method === "POST" && url.endsWith("/api/v1/bots/bot_1/webhooks/wh_1/rotate"))
				return jsonResponse({ webhook: hook, secret: "whsec_raw_rotate" });
			if (method === "GET" && url.includes("/api/v1/bots/bot_1/webhooks/wh_1/deliveries")) return jsonResponse({ deliveries: [delivery] });
			if (method === "DELETE" && url.endsWith("/api/v1/bots/bot_1/webhooks/wh_1")) return jsonResponse({ ok: true });
			if (method === "POST" && url.endsWith("/api/v1/bots/bot_1/needs/need_1/resolve"))
				return jsonResponse({ need: { ...need, status: "resolved" } });
			if (method === "DELETE" && url.endsWith("/api/v1/bots/bot_1")) return jsonResponse({ ok: true });
			throw new Error(`Unexpected request: ${method} ${url}`);
		};

		const api = new PikaApi("", fetcher);
		expect((await api.bots()).bots).toHaveLength(1);
		expect((await api.bot("bot_1")).webhooks).toHaveLength(1);
		expect((await api.createBot({ name: "Release Shepherd", slug: "release-shepherd", preset: "proposer" })).id).toBe("bot_1");
		expect((await api.updateBot("bot_1", { name: "Renamed" })).name).toBe("Renamed");
		expect((await api.moveBot("bot_1", "n2")).hostNodeId).toBe("n2");
		expect((await api.undoBotMemory("bot_1")).hasUndo).toBe(false);
		expect(
			(await api.createBotAutomation("bot_1", { name: "Sweep", prompt: "Check", triggerKind: "cron", scheduleSpec: "0 9 * * *" })).id,
		).toBe("auto_1");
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

describe("AgentRail agent filtering", () => {
	it("includes coding agents and excludes conversation agents from AgentRail", async () => {
		const convAgent = makeAgent({ agentId: "ag-conv-1", kind: "conversation", name: "Scratchpad" });
		const codingAgent = makeAgent({ agentId: "ag-code-1", name: "Feature Work" });

		const { client } = await connectFakeClient({
			nodeId: "n1",
			capabilities: ["agent"],
			agents: [codingAgent, convAgent],
			checkouts: [],
		});

		const snap0 = client.getSnapshot();
		const listedRail = railAgents(
			snap0.nodes,
			() => "other",
			() => undefined,
		);
		expect(listedRail.map((item) => item.agent?.agentId)).toEqual(["ag-code-1"]);

		client.dispose();
		await act(() => settle(10));
	});
});

describe("the link to a bot (`?bot=`)", () => {
	it("opens that bot's overview, also when it is not the first one, and leaves the address clean", async () => {
		localStorage.clear();
		const first = sampleBot({ id: "bot_first", name: "First Bot" });
		const linked = sampleBot({ id: "bot_linked", name: "Linked Bot" });
		const failed = sampleRun({ id: "run_f", botId: "bot_linked", status: "failed", error: "401 invalid key" });
		await mountWorkspacePage({
			initialPath: "/workspace?bot=bot_linked",
			fetchOverride: (url) => {
				if (url.includes("/api/health"))
					return jsonResponse({ ok: true, version: "0.4.0", basePath: "/", features: ["nodes", "cloud_bots"] });
				if (url.endsWith("/api/v1/bots")) return jsonResponse({ bots: [first, linked] });
				if (url.endsWith("/api/v1/bots/bot_linked"))
					return jsonResponse({ bot: linked, automations: [], webhooks: [], runs: [failed], needs: [] });
				return undefined;
			},
		});
		await waitFor(() => expect(q("[data-bot-title]")?.textContent).toBe("Linked Bot"), { timeout: 5_000 });
		expect(q("[data-bot-run-row='run_f']")?.textContent).toContain("401 invalid key");
		expect(screen.getByTestId("loc").textContent).toBe("/workspace");
	});
});

describe("BotsSidebar & NewBotDialog", () => {
	it("renders Cloud Bot rows with @slug, IAM preset, status, and Needs you count, and creates a bot with 0 nodes", async () => {
		const onSelectBot = vi.fn();
		const onCreateBot = vi.fn(async () => {});
		const bots = [
			sampleBot({ id: "b1", name: "Release Shepherd", slug: "release-shepherd", preset: "proposer", openNeedsCount: 2 }),
			sampleBot({ id: "b2", name: "Docs Gardener", slug: "docs-gardener", preset: "reader", paused: true, openNeedsCount: 0 }),
		];

		render(<BotsSidebar bots={bots} nodes={[]} selectedBotId="b1" onSelectBot={onSelectBot} onCreateBot={onCreateBot} />);

		const row1 = q("[data-bot-row='b1']")!;
		expect(row1.dataset.active).toBe("true");
		expect(row1.textContent).toContain("Release Shepherd");
		expect(row1.textContent).toContain("@release-shepherd");
		expect(row1.textContent).toContain("Proposer");
		expect(q("[data-bot-status-dot]", row1)?.getAttribute("data-bot-status-dot")).toBe("active");
		expect(q("[data-bot-status-dot]", row1)?.getAttribute("aria-label")).toBe("Active");
		expect(q("[data-bot-needs-badge]", row1)?.textContent).toBe("2");

		const row2 = q("[data-bot-row='b2']")!;
		expect(row2.textContent).toContain("Paused");
		expect(row2.textContent).toContain("Reader");
		expect(q("[data-bot-status-dot]", row2)?.getAttribute("data-bot-status-dot")).toBe("paused");
		fireEvent.click(row2);
		expect(onSelectBot).toHaveBeenCalledWith("b2");

		fireEvent.click(q("[data-new-bot]")!);
		const dialog = await waitForEl("[data-new-bot-dialog]");
		fireEvent.change(q<HTMLInputElement>("[data-new-bot-name]", dialog)!, { target: { value: "QA Triage Bot" } });
		expect(q<HTMLInputElement>("[data-new-bot-slug]", dialog)?.value).toBe("qa-triage-bot");
		expect(q("[data-new-bot-preset]", dialog)?.textContent).toContain("Proposer");
		fireEvent.change(q<HTMLTextAreaElement>("[data-new-bot-soul]", dialog)!, { target: { value: "Triage nightly flake logs." } });
		fireEvent.click(q("[data-new-bot-submit]", dialog)!);

		await waitFor(() =>
			expect(onCreateBot).toHaveBeenCalledWith(
				expect.objectContaining({
					name: "QA Triage Bot",
					slug: "qa-triage-bot",
					soulMd: "Triage nightly flake logs.",
					preset: "proposer",
					enabled: true,
				}),
			),
		);
	});
});

describe("BotsCanvas 4-tab workspace", () => {
	it("renders Cloud Bot top strip with @slug, Active status, IAM preset pill, and needs count (no host machine badge)", () => {
		const props = makeBotCanvasProps();
		render(<BotsCanvas {...props} />);

		expect(q("[data-bots-top-strip]")?.className).toContain("h-11");
		expect(q("[data-bot-tab-needs-count]")?.textContent).toBe("1");
		expect(q("[data-bot-slug-badge]")?.textContent).toBe("@release-shepherd");
		expect(q("[data-bot-status-badge]")?.textContent).toContain("Active");
		expect(q("[data-bot-preset-badge='proposer']")?.textContent).toContain("Proposer");
		expect(q("[data-bot-host-badge]")).toBeNull();
		expect(q("[data-bot-host-switcher]")).toBeNull();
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

	it("shows a failed or missed task with its reason, its newest time, Run again, and Dismiss", async () => {
		const failure = {
			kind: "failed",
			task: "auto_1",
			triggerKind: "cron",
			automationId: "auto_1",
			count: 3,
			lastAt: Date.now() - 5 * 60_000,
		};
		const failed = sampleNeed({
			id: "need_f",
			kind: "suggestion",
			title: "Morning CI sweep failed 3 times",
			body: "The model provider refused the request: the key is not valid.",
			metadata: { failure },
			createdAt: Date.now() - 3 * 86_400_000,
		});
		const missed = sampleNeed({
			...failed,
			id: "need_m",
			title: "Look around missed a run",
			metadata: { failure: { ...failure, kind: "missed", task: "__look_around__", triggerKind: "look_around", automationId: undefined } },
		});
		const gone = sampleNeed({ ...failed, id: "need_gone", metadata: { failure: { ...failure, task: "auto_x", automationId: "auto_x" } } });
		const hook = sampleNeed({
			...failed,
			id: "need_h",
			title: "PR triage failed",
			metadata: { failure: { ...failure, task: "webhook:auto_1", triggerKind: "webhook" } },
		});
		const broken = sampleNeed({ ...failed, id: "need_old", metadata: { failure: { kind: "later" } } });
		const props = makeBotCanvasProps();
		props.detail = { ...props.detail!, runs: [], needs: [failed, missed, gone, hook, broken] };
		render(<BotsCanvas {...props} />);
		const row = q("[data-bot-need-row='need_f']")!;
		expect(row.textContent).toContain(
			"FailedMorning CI sweep failed 3 times5mThe model provider refused the request: the key is not valid.",
		);
		expect(row.querySelector("[data-bot-need-resolve]")).toBeNull();
		fireEvent.click(q("[data-bot-need-run-again='need_f']")!);
		await waitFor(() => expect(props.onTriggerRun).toHaveBeenCalledWith("bot_1", { automationId: "auto_1", triggerKind: "cron" }));
		fireEvent.click(q("[data-bot-need-run-again='need_m']")!);
		await waitFor(() => expect(props.onTriggerRun).toHaveBeenLastCalledWith("bot_1", { triggerKind: "look_around" }));
		fireEvent.click(q("[data-bot-need-dismiss='need_f']")!);
		await waitFor(() => expect(props.onResolveNeed).toHaveBeenCalledWith("bot_1", "need_f", "dismissed", undefined));
		expect(q("[data-bot-need-run-again='need_gone']")).toBeNull();
		expect(q("[data-bot-need-dismiss='need_gone']")).not.toBeNull();
		expect(q("[data-bot-need-row='need_h']")!.textContent).toContain("FailedPR triage failed");
		expect(q("[data-bot-need-run-again='need_h']")).toBeNull();
		expect(q("[data-bot-need-dismiss='need_h']")).not.toBeNull();
		expect(q("[data-bot-need-row='need_old']")!.textContent).toContain("Suggestion");
		expect(q("[data-bot-need-resolve='need_old']")).not.toBeNull();
	});

	it("runs the newest lost event of a webhook again when unexpired and enabled", async () => {
		const lost = {
			kind: "failed",
			task: "webhook:auto_1",
			triggerKind: "webhook",
			automationId: "auto_1",
			count: 3,
			lastAt: Date.now() - 60_000,
			deliveries: [
				{ id: "whd_2", expiresAt: Date.now() + 60_000 },
				{ id: "whd_1", expiresAt: Date.now() + 30_000 },
			],
		};
		const entry = (failure: Record<string, unknown> = {}) =>
			sampleNeed({ id: "need_h", kind: "suggestion", title: "PR triage failed 3 times", metadata: { failure: { ...lost, ...failure } } });
		const show = (
			over: { need?: ReturnType<typeof entry>; bot?: Partial<CloudBotRecord>; auto?: Partial<CloudBotAutomation>; run?: BotRunRecord } = {},
		) => {
			cleanup();
			const props = makeBotCanvasProps({ nodes: [] });
			const bot = sampleBot(over.bot);
			props.bots = [bot];
			props.detail = {
				...props.detail!,
				bot,
				automations: [sampleAutomation(over.auto)],
				runs: over.run ? [over.run] : [],
				needs: [over.need ?? entry()],
			};
			render(<BotsCanvas {...props} />);
			expect(q("[data-bot-need-dismiss='need_h']")).not.toBeNull();
			return { props, button: q("[data-bot-need-run-again='need_h']") as HTMLButtonElement | null };
		};
		const { props, button } = show();
		fireEvent.click(button!);
		await waitFor(() =>
			expect(props.onTriggerRun).toHaveBeenCalledWith("bot_1", { webhookAgain: { needId: "need_h", deliveryId: "whd_2" } }),
		);

		const running = sampleRun({ id: "run_again", status: "running", triggerKind: "webhook", automationId: "auto_1" });
		expect(show({ need: entry({ againRunId: "run_again" }), run: running }).button!.textContent).toBe("Running…");
		expect(show({ run: running }).button!.disabled).toBe(false);
		expect(show({ bot: { enabled: false } }).button).toBeNull();
		expect(show({ bot: { paused: true } }).button).toBeNull();
		expect(show({ auto: { enabled: false } }).button).toBeNull();
		expect(show({ auto: { id: "auto_2" } }).button).toBeNull();
		expect(show({ need: entry({ deliveries: [] }) }).button).toBeNull();
		expect(show({ need: entry({ deliveries: [{ id: "whd_1", expiresAt: Date.now() - 1 }] }) }).button).toBeNull();
	});

	it("renders Automations tab: Cloud Schedules CRUD & Signed Webhooks with one-time secret reveal & deliveries log", async () => {
		const props = makeBotCanvasProps({ activeTab: "automations", nodes: [] });
		render(<BotsCanvas {...props} />);

		fireEvent.click(q("[data-automation-run='auto_1']")!);
		await waitFor(() => expect(props.onTriggerRun).toHaveBeenCalledWith("bot_1", { automationId: "auto_1", triggerKind: "cron" }));

		// Overflow menu keeps secondary/destructive actions out of the row controls
		await chooseRowMenuAction("[data-automation-row='auto_1']", "Actions for Morning CI sweep", "Pause");
		await waitFor(() => expect(props.onUpdateAutomation).toHaveBeenCalledWith("bot_1", "auto_1", { enabled: false }));
		await chooseRowMenuAction("[data-automation-row='auto_1']", "Actions for Morning CI sweep", "Delete");
		const deleteAutoDialog = await waitForEl("[data-dialog='confirm-delete-automation']");
		fireEvent.click(within(deleteAutoDialog).getByRole("button", { name: "Delete schedule" }));
		await waitFor(() => expect(props.onDeleteAutomation).toHaveBeenCalledWith("bot_1", "auto_1"));

		fireEvent.click(q("[data-add-automation]")!);
		expect(q("[data-automation-trigger]")?.textContent).toContain("Cron");
		expect(q("[data-automation-conversation-mode]")?.textContent).toContain("Persistent conversation");
		expect(q("[data-automation-overlap-policy]")?.textContent).toContain("Skip if busy");
		await pickSelect(q("[data-automation-conversation-mode]")!, "Fresh conversation");
		await pickSelect(q("[data-automation-overlap-policy]")!, "Queue one");
		fireEvent.change(q<HTMLInputElement>("[data-automation-name]")!, { target: { value: "Hourly audit" } });
		fireEvent.change(q<HTMLTextAreaElement>("[data-automation-prompt]")!, { target: { value: "Audit open PRs." } });
		fireEvent.click(q("[data-automation-save]")!);
		await waitFor(() =>
			expect(props.onCreateAutomation).toHaveBeenCalledWith(
				"bot_1",
				expect.objectContaining({
					name: "Hourly audit",
					prompt: "Audit open PRs.",
					triggerKind: "cron",
					conversationMode: "fresh",
					overlapPolicy: "queue_one",
				}),
			),
		);

		// Webhook overflow menu toggles enablement without a row button matrix
		await chooseRowMenuAction("[data-webhook-row='wh_1']", "Actions for GitHub main push", "Disable");
		await waitFor(() => expect(props.onUpdateWebhook).toHaveBeenCalledWith("bot_1", "wh_1", { enabled: false }));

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

		// Rotate secret -> confirms, then reveals rotated secret
		await chooseRowMenuAction("[data-webhook-row='wh_1']", "Actions for GitHub main push", "Rotate secret");
		const rotateDialog = await waitForEl("[data-dialog='confirm-rotate-webhook']");
		fireEvent.click(within(rotateDialog).getByRole("button", { name: "Rotate secret" }));
		await waitFor(() => expect(q("[data-webhook-secret-value]")?.textContent).toBe("whsec_rotated_secret_9999"));
	});

	it("renders Identity tab: SOUL.md editor, IAM preset settings save, and Delete confirmation", async () => {
		const props = makeBotCanvasProps({ activeTab: "identity" });
		render(<BotsCanvas {...props} />);

		fireEvent.change(q<HTMLTextAreaElement>("[data-bot-soul-editor]")!, { target: { value: "# Updated Soul\nBe concise." } });
		fireEvent.click(saveSoulButton());
		await waitFor(() => expect(props.onUpdateBot).toHaveBeenCalledWith("bot_1", { soulMd: "# Updated Soul\nBe concise." }));

		expect(q("[data-bot-settings-thinking]")?.textContent).toContain("Medium");
		await pickSelect(q("[data-bot-settings-preset]")!, "Reader");
		await pickSelect(q("[data-bot-settings-thinking]")!, "Model default");
		expect(q("[data-bot-settings-thinking]")?.textContent).toContain("Model default");
		fireEvent.click(saveSettingsButton());
		await waitFor(() =>
			expect(props.onUpdateBot).toHaveBeenCalledWith("bot_1", expect.objectContaining({ preset: "reader", defaultThinking: null })),
		);

		fireEvent.click(q("[data-delete-bot]")!);
		const dialog = await waitForEl("[data-delete-bot-dialog]");
		fireEvent.click(q("[data-confirm-delete-bot]", dialog)!);
		await waitFor(() => expect(props.onDeleteBot).toHaveBeenCalledWith("bot_1"));
	});

	it("clears a revealed webhook signing secret when switching to another bot", async () => {
		const props = makeBotCanvasProps({ activeTab: "automations", nodes: [] });
		const secondBot = sampleBot({ id: "bot_2", slug: "second-bot", name: "Second Bot" });
		const { rerender } = render(<BotsCanvas {...props} />);

		fireEvent.click(q("[data-add-webhook]")!);
		fireEvent.change(q<HTMLInputElement>("[data-webhook-name]")!, { target: { value: "Buildkite" } });
		fireEvent.click(q("[data-webhook-save]")!);
		expect((await waitForEl("[data-webhook-secret-value]")).textContent).toBe("whsec_once_secret_1234");

		rerender(
			<BotsCanvas
				{...props}
				bots={[sampleBot(), secondBot]}
				detail={{ bot: secondBot, automations: [], webhooks: [], runs: [], needs: [] }}
			/>,
		);
		expect(q("[data-webhook-secret-reveal]")).toBeNull();
		expect(q("[data-webhook-secret-value]")).toBeNull();
	});

	it("requires target-specific confirmation naming the schedule or webhook before deleting or rotating secrets", async () => {
		const props = makeBotCanvasProps({ activeTab: "automations", nodes: [] });
		render(<BotsCanvas {...props} />);

		// Schedule deletion
		await chooseRowMenuAction("[data-automation-row='auto_1']", "Actions for Morning CI sweep", "Delete");
		const deleteAuto = await waitForEl("[data-dialog='confirm-delete-automation']");
		expect(deleteAuto.textContent).toContain("Morning CI sweep");
		const deleteAutoCancel = within(deleteAuto).getByRole("button", { name: "Cancel" });
		await waitFor(() => expect(document.activeElement).toBe(deleteAutoCancel));
		expect(props.onDeleteAutomation).not.toHaveBeenCalled();
		fireEvent.click(deleteAutoCancel);
		await waitFor(() => expect(q("[data-dialog='confirm-delete-automation']")).toBeNull());
		expect(props.onDeleteAutomation).not.toHaveBeenCalled();
		await chooseRowMenuAction("[data-automation-row='auto_1']", "Actions for Morning CI sweep", "Delete");
		const deleteAutoAgain = await waitForEl("[data-dialog='confirm-delete-automation']");
		fireEvent.click(within(deleteAutoAgain).getByRole("button", { name: "Delete schedule" }));
		await waitFor(() => expect(props.onDeleteAutomation).toHaveBeenCalledWith("bot_1", "auto_1"));

		// Webhook deletion
		await chooseRowMenuAction("[data-webhook-row='wh_1']", "Actions for GitHub main push", "Delete");
		const deleteHook = await waitForEl("[data-dialog='confirm-delete-webhook']");
		expect(deleteHook.textContent).toContain("GitHub main push");
		const deleteHookCancel = within(deleteHook).getByRole("button", { name: "Cancel" });
		await waitFor(() => expect(document.activeElement).toBe(deleteHookCancel));
		expect(props.onDeleteWebhook).not.toHaveBeenCalled();
		fireEvent.click(within(deleteHook).getByRole("button", { name: "Delete webhook" }));
		await waitFor(() => expect(props.onDeleteWebhook).toHaveBeenCalledWith("bot_1", "wh_1"));

		// Signing-secret rotation
		await chooseRowMenuAction("[data-webhook-row='wh_1']", "Actions for GitHub main push", "Rotate secret");
		const rotate = await waitForEl("[data-dialog='confirm-rotate-webhook']");
		expect(rotate.textContent).toContain("GitHub main push");
		const rotateCancel = within(rotate).getByRole("button", { name: "Cancel" });
		await waitFor(() => expect(document.activeElement).toBe(rotateCancel));
		expect(props.onRotateWebhook).not.toHaveBeenCalled();
		fireEvent.click(rotateCancel);
		await waitFor(() => expect(q("[data-dialog='confirm-rotate-webhook']")).toBeNull());
		expect(props.onRotateWebhook).not.toHaveBeenCalled();
		await chooseRowMenuAction("[data-webhook-row='wh_1']", "Actions for GitHub main push", "Rotate secret");
		const rotateAgain = await waitForEl("[data-dialog='confirm-rotate-webhook']");
		fireEvent.click(within(rotateAgain).getByRole("button", { name: "Rotate secret" }));
		await waitFor(() => expect(props.onRotateWebhook).toHaveBeenCalledWith("bot_1", "wh_1"));
		await waitFor(() => expect(q("[data-webhook-secret-value]")?.textContent).toBe("whsec_rotated_secret_9999"));
	});

	it("renders Chat tab draft spawn with 0 nodes and shows paused notice when paused", async () => {
		// Draft chat spawn works cleanly with 0 nodes connected
		const draftProps = makeBotCanvasProps({ activeTab: "chat", nodes: [] });
		const draftView = render(<BotsCanvas {...draftProps} />);
		expect(q("[data-bot-chat-preset='proposer']")).not.toBeNull();
		expect(q("[data-mode-pill]")).toBeNull();
		fireEvent.change(q<HTMLTextAreaElement>("[data-composer-textarea]")!, { target: { value: "Summarize nightly status" } });
		fireEvent.click(q("[data-composer-send]")!);
		await waitFor(() =>
			expect(draftProps.onSpawnBotChat).toHaveBeenCalledWith(
				"cloud",
				"bot_1",
				expect.objectContaining({ message: "Summarize nightly status" }),
			),
		);
		draftView.unmount();

		// Paused bot banner
		const pausedBot = sampleBot({ paused: true });
		const pausedProps = makeBotCanvasProps({
			activeTab: "chat",
			bots: [pausedBot],
			detail: { bot: pausedBot, automations: [], webhooks: [], runs: [], needs: [] },
			nodes: [],
		});
		render(<BotsCanvas {...pausedProps} />);
		const pausedBanner = q("[data-bot-chat-paused]")!;
		expect(pausedBanner.textContent).toContain("is paused");
		const resumeIdentity = pausedBanner.querySelector<HTMLButtonElement>("[data-bot-chat-resume-identity]")!;
		expect(resumeIdentity.textContent).toBe("Resume in Identity");
		fireEvent.click(resumeIdentity);
		expect(pausedProps.onSelectTab).toHaveBeenCalledWith("identity");
	});

	it("prevents stale open live needs from overwriting server-resolved needs", () => {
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
	});

	it("parses provider/model & bare defaultModel cleanly and resets BotChatTab on bot switch", async () => {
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

		expect(resolveBotChatModelSelection("anthropic/claude-sonnet-4-5", providers, { provider: "openai", modelId: "gpt-5" })).toEqual({
			provider: "anthropic",
			modelId: "claude-sonnet-4-5",
		});
		expect(resolveBotChatModelSelection("claude-sonnet-4-5", providers, { provider: "openai", modelId: "gpt-5" })).toEqual({
			provider: "anthropic",
			modelId: "claude-sonnet-4-5",
		});
		expect(resolveBotChatModelSelection("custom-local-model", providers, { provider: "openai", modelId: "gpt-5" })).toEqual({
			modelId: "custom-local-model",
		});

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

		rerender(<BotsCanvas {...baseProps} detail={{ bot: botB, automations: [], webhooks: [], runs: [], needs: [] }} />);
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
	});

	it("normalizes Look around interval schedules and rejects reserved slugs in Identity tab", async () => {
		expect(parseLookAroundScheduleInput("every 4h")).toEqual({ intervalMinutes: 240, scheduleSpec: "4h" });
		expect(parseLookAroundScheduleInput("every 1d")).toEqual({ intervalMinutes: 1440, scheduleSpec: "1d" });
		expect(parseLookAroundScheduleInput("every 240m")).toEqual({ intervalMinutes: 240 });
		expect(parseLookAroundScheduleInput("0 */4 * * *")).toEqual({ scheduleSpec: "0 */4 * * *" });
		expect("error" in parseLookAroundScheduleInput("not-a-schedule")).toBe(true);

		const idProps = makeBotCanvasProps({ activeTab: "identity" });
		render(<BotsCanvas {...idProps} />);
		const modelInput = q<HTMLInputElement>("[data-bot-settings-model]")!;
		const slugInput = q<HTMLInputElement>("[data-bot-settings-slug]")!;
		expect(modelInput.placeholder).toContain("anthropic/");

		fireEvent.change(slugInput, { target: { value: "Everyone" } });
		fireEvent.click(saveSettingsButton());
		await waitFor(() => expect(q("[data-bot-slug-error]")?.textContent).toContain("reserved"));
		expect(idProps.onUpdateBot).not.toHaveBeenCalled();
	});

	it("keeps the true failed run state after a node restart instead of overlaying a stale running live snapshot", async () => {
		const bot = sampleBot();
		const runningRun = sampleRun({ id: "run_cut", status: "running", finishedAt: undefined });
		const failedRun = sampleRun({
			id: "run_cut",
			status: "failed",
			finishedAt: NOW_MS + 10_000,
			error: "interrupted: the daemon stopped while the run was working",
		});
		const failedNeed = sampleNeed({
			id: "need_cut",
			status: "open",
			kind: "question",
			title: "Count maps failed",
			body: "The machine or Pika stopped while the bot was working.",
			metadata: { failureKind: "failed", triggerKind: "cron", automationId: "auto_1", lastAt: NOW_MS + 10_000 },
		});

		const api = {
			bots: vi.fn(async () => ({ bots: [bot] })),
			bot: vi.fn(async () => ({
				bot,
				automations: [sampleAutomation()],
				webhooks: [],
				runs: [failedRun],
				needs: [failedNeed],
			})),
		} as unknown as Parameters<typeof useBotsWorkspace>[0]["api"];
		const hostNode = {
			...makeNode("n1", "qa"),
			botRuns: new Map([[bot.id, [runningRun]]]),
		};
		const snapshot = { status: "open" as const, nodes: [hostNode] };
		const { result, unmount } = renderHook(() => useBotsWorkspace({ api, client: null, snapshot, domain: "bots" }));
		await waitFor(() => expect(result.current.detail?.runs[0]?.id).toBe("run_cut"));
		expect(result.current.detail?.runs[0]?.status).toBe("failed");
		expect(result.current.detail?.runs[0]?.error).toContain("daemon stopped");
		unmount();
	});
});
