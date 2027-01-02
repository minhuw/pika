import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	ApiContext,
	ApiError,
	type BotConversationSummary,
	type BotPauseActionResult,
	type BotPauseDrainStatus,
	type BotSlugEntry,
	type CloudBotAutomation,
	type CloudBotRecord,
	type CloudBotWebhook,
	type CloudBotWebhookDelivery,
	type LogicalProject,
	PikaApi,
} from "../src/lib/api";
import type { CloudApiClient, CloudConversationDetail, CloudSseEvent } from "../src/lib/cloud";
import { type BotDetailData, BotsCanvas, type BotsCanvasProps, BotsSidebar, NewBotDialog } from "../src/nodes/workspace/BotsView";
import { BotChatTab, resolveBotChatModelSelection } from "../src/nodes/workspace/bots/BotChatTab";
import { useBotsWorkspace } from "../src/pages/workspace/useBotsWorkspace";
import { nodeCrypto } from "./support/fakeNode";
import { jsonResponse } from "./support/workspace";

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
const saveSettingsButton = (root: ParentNode = document) => {
	const buttons = [...root.querySelectorAll<HTMLButtonElement>("[data-bot-settings-savebar] button")];
	const button = buttons[buttons.length - 1];
	if (!button) throw new Error("Missing settings save button");
	return button;
};
const chooseRowMenuAction = async (rowSelector: string, menuName: string, itemName: string) => {
	const row = q(rowSelector)!;
	fireEvent.click(within(row).getByRole("button", { name: menuName }));
	fireEvent.click(await screen.findByRole("menuitem", { name: itemName }));
};

const NOW_MS = Date.now() - 60_000;

const SAMPLE_PROJECTS: LogicalProject[] = [
	{
		id: "proj_pika",
		key: "pika",
		name: "Pika Monorepo",
		collapsed: false,
		published: false,
		repos: [],
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-01T00:00:00Z",
	},
	{
		id: "proj_infra",
		key: "infra",
		name: "Cloud Infra",
		collapsed: false,
		published: false,
		repos: [],
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-01T00:00:00Z",
	},
];

function makeCloudBot(overrides: Partial<CloudBotRecord> = {}): CloudBotRecord {
	return {
		id: "bot_cloud_1",
		botId: "bot_cloud_1",
		slug: "release-bot",
		name: "Release Bot",
		description: "Handles CI triage and release checks in Cloud",
		soulMd: "# Release Bot\n\nKeep builds green and concise.",
		preset: "proposer",
		enabled: true,
		paused: false,
		botEpoch: 3,
		defaultModel: "anthropic/claude-sonnet-4-5",
		defaultThinking: "medium",
		budgetCapUsdMicros: null,
		budgetCapTokens: null,
		budgetPeriod: "monthly",
		blockUnpricedModels: false,
		projectIds: ["proj_pika"],
		createdAt: NOW_MS,
		updatedAt: NOW_MS,
		openNeedsCount: 0,
		...overrides,
	};
}

function makeCanvasProps(overrides: Partial<BotsCanvasProps> = {}): BotsCanvasProps {
	const bot = makeCloudBot();
	const slugs: BotSlugEntry[] = [
		{ slug: "release-bot", botId: bot.id, status: "active", slugRev: 2, updatedAt: NOW_MS },
		{ slug: "ci-bot", botId: bot.id, status: "tombstone", slugRev: 1, updatedAt: NOW_MS - 3_600_000 },
	];
	const detail: BotDetailData<CloudBotRecord> = {
		bot,
		projectIds: bot.projectIds,
		slugs,
		automations: [],
		webhooks: [],
		conversations: [],
		runs: [],
		needs: [],
		pauseStatus: null,
	};
	return {
		bots: [bot],
		detail,
		nodes: [],
		projects: SAMPLE_PROJECTS,
		deliveriesByWebhook: new Map(),
		onCreateBot: vi.fn(async () => {}),
		onUpdateBot: vi.fn(async () => {}),
		onDeleteBot: vi.fn(async () => {}),
		onCreateAutomation: vi.fn(async () => {}),
		onUpdateAutomation: vi.fn(async () => {}),
		onDeleteAutomation: vi.fn(async () => {}),
		onCreateWebhook: vi.fn(async (_botId, input) => ({
			webhook: {
				id: "whk_new",
				botId: bot.id,
				name: input.name,
				provider: input.provider ?? "generic",
				secretPreview: "whsec_••••11aa",
				ingestUrl: "https://pika.example.com/api/public/webhooks/whk_new",
				eventFilter: input.eventFilter,
				projectId: input.projectId ?? null,
				automationId: input.automationId ?? null,
				enabled: true,
				createdAt: NOW_MS,
				updatedAt: NOW_MS,
			},
			secret: "whsec_once_secret_abc",
		})),
		onUpdateWebhook: vi.fn(async () => {}),
		onDeleteWebhook: vi.fn(async () => {}),
		onRotateWebhook: vi.fn(async () => ({
			webhook: {
				id: "whk_1",
				botId: bot.id,
				name: "GitHub PRs",
				provider: "github" as const,
				secretPreview: "whsec_••••99zz",
				ingestUrl: "https://pika.example.com/api/public/webhooks/whk_1",
				enabled: true,
				createdAt: NOW_MS,
				updatedAt: NOW_MS,
			},
			secret: "whsec_rotated_xyz",
		})),
		onLoadDeliveries: vi.fn(async () => []),
		onResolveNeed: vi.fn(async () => {}),
		...overrides,
	};
}

/** The canvas with an owner of its selection, as in the workspace. */
function OwnedCanvas(props: BotsCanvasProps) {
	const [selected, setSelected] = useState<string>();
	const [conversations, setConversations] = useState<BotConversationSummary[]>([]);
	return (
		<BotsCanvas
			{...props}
			draftIntent="new"
			conversations={conversations}
			{...(selected ? { selectedConversationId: selected } : {})}
			onSelectConversation={(_botId, convId) => setSelected(convId)}
			onConversationCreated={(_botId, conv) => setConversations((cur) => [conv, ...cur])}
		/>
	);
}

describe("Cloud Bot v2 — Creation with 0 nodes, reserved slugs, 8 KiB SOUL.md, and IAM presets", () => {
	it("creates a Cloud Bot with 0 nodes connected, project multi-select, and IAM preset", async () => {
		const onCreate = vi.fn(async () => {});
		render(<NewBotDialog open nodes={[]} projects={SAMPLE_PROJECTS} onOpenChange={() => {}} onCreate={onCreate} />);

		const dialog = await waitForEl("[data-new-bot-dialog]");
		expect(q("[data-new-bot-host]", dialog)).toBeNull();
		expect(q("[data-new-bot-preset]", dialog)?.textContent).toContain("Proposer");

		fireEvent.change(q<HTMLInputElement>("[data-new-bot-name]", dialog)!, { target: { value: "Deploy Operator" } });
		expect(q<HTMLInputElement>("[data-new-bot-slug]", dialog)?.value).toBe("deploy-operator");

		fireEvent.change(q<HTMLInputElement>("[data-new-bot-description]", dialog)!, {
			target: { value: "Manages staging rollouts" },
		});
		await pickSelect(q("[data-new-bot-preset]", dialog)!, "Operator");
		expect(q("[data-new-bot-preset-desc]", dialog)?.textContent).toContain("Full project operator");

		fireEvent.change(q<HTMLTextAreaElement>("[data-new-bot-soul]", dialog)!, {
			target: { value: "# Deploy Operator\nVerify canary metrics before promoting." },
		});
		fireEvent.click(q<HTMLInputElement>("[data-new-bot-project='proj_pika']", dialog)!);
		fireEvent.click(q<HTMLInputElement>("[data-new-bot-project='proj_infra']", dialog)!);

		fireEvent.click(q("[data-new-bot-submit]", dialog)!);
		await waitFor(() =>
			expect(onCreate).toHaveBeenCalledWith({
				name: "Deploy Operator",
				slug: "deploy-operator",
				description: "Manages staging rollouts",
				soulMd: "# Deploy Operator\nVerify canary metrics before promoting.",
				preset: "operator",
				projectIds: ["proj_pika", "proj_infra"],
				enabled: true,
			}),
		);
	});

	it("explicitly rejects reserved slugs 'all', 'ALL', 'everyone', and 'Everyone' case-insensitively", async () => {
		const onCreate = vi.fn(async () => {});
		render(<NewBotDialog open nodes={[]} onOpenChange={() => {}} onCreate={onCreate} />);
		const dialog = await waitForEl("[data-new-bot-dialog]");
		fireEvent.change(q<HTMLInputElement>("[data-new-bot-name]", dialog)!, { target: { value: "Broadcast Bot" } });

		for (const badSlug of ["all", "ALL", "everyone", "Everyone"]) {
			fireEvent.change(q<HTMLInputElement>("[data-new-bot-slug]", dialog)!, { target: { value: badSlug } });
			fireEvent.click(q("[data-new-bot-submit]", dialog)!);
			await waitFor(() => expect(dialog.textContent).toContain("reserved"));
			expect(onCreate).not.toHaveBeenCalled();
		}
	});

	it("refuses SOUL.md exceeding 8,192 UTF-8 bytes with live byte meter", async () => {
		const onCreate = vi.fn(async () => {});
		render(<NewBotDialog open nodes={[]} onOpenChange={() => {}} onCreate={onCreate} />);
		const dialog = await waitForEl("[data-new-bot-dialog]");

		fireEvent.change(q<HTMLInputElement>("[data-new-bot-name]", dialog)!, { target: { value: "Verbose Bot" } });
		// 8,193 ASCII bytes -> refused
		fireEvent.change(q<HTMLTextAreaElement>("[data-new-bot-soul]", dialog)!, { target: { value: "a".repeat(8_193) } });
		expect(q("[data-new-bot-soul-bytes]", dialog)?.textContent).toContain("8,193 / 8,192 B");
		expect(q("[data-new-bot-soul-error]", dialog)?.textContent).toContain("8,192");

		fireEvent.click(q("[data-new-bot-submit]", dialog)!);
		await act(async () => void (await Promise.resolve()));
		expect(onCreate).not.toHaveBeenCalled();

		// 3-byte UTF-8 chars: 2,731 * 3 = 8,193 bytes -> also refused
		fireEvent.change(q<HTMLTextAreaElement>("[data-new-bot-soul]", dialog)!, { target: { value: "漢".repeat(2_731) } });
		expect(q("[data-new-bot-soul-bytes]", dialog)?.textContent).toContain("8,193 / 8,192 B");
		fireEvent.click(q("[data-new-bot-submit]", dialog)!);
		await act(async () => void (await Promise.resolve()));
		expect(onCreate).not.toHaveBeenCalled();
	});

	it("names all 3 IAM presets (Reader, Proposer, Operator) in Bot Home and shows Cloud status in BotsSidebar", async () => {
		const bots = [
			makeCloudBot({ id: "b1", name: "Reader Bot", slug: "reader-bot", preset: "reader", paused: false }),
			makeCloudBot({ id: "b2", name: "Proposer Bot", slug: "proposer-bot", preset: "proposer", paused: true }),
			makeCloudBot({ id: "b3", name: "Operator Bot", slug: "operator-bot", preset: "operator", paused: false }),
		];
		const sidebar = render(
			<BotsSidebar
				bots={bots}
				nodes={[]}
				projects={SAMPLE_PROJECTS}
				selectedBotId="b1"
				onSelectBot={() => {}}
				onCreateBot={async () => {}}
			/>,
		);
		expect(q("[data-bot-row='b1']")?.textContent).toContain("Reader Bot");
		expect(q("[data-bot-row='b1']")?.textContent).not.toContain("Paused");
		expect(q("[data-bot-row='b2'] [data-bot-line]")?.textContent).toBe("Paused");
		expect(q("[data-bot-row='b3']")?.textContent).not.toContain("Paused");
		sidebar.unmount();

		for (const [index, words] of ["@reader-bot·Reader", "@proposer-bot·Proposer", "@operator-bot·Operator"].entries()) {
			const base = makeCanvasProps();
			const view = render(<BotsCanvas {...base} bots={bots} detail={{ ...base.detail!, bot: bots[index]! }} />);
			expect(q("[data-bot-home-head]")?.textContent).toContain(words);
			view.unmount();
		}
	});
});

describe("Cloud Bot v2 — Identity, Slugs history, M:N Projects, Pause/Resume & PauseStatusLine", () => {
	it("edits SOUL.md, IAM preset, slug (rendering active + tombstone bot_slugs), and budget caps", async () => {
		const props = makeCanvasProps({ settingsTarget: { panel: "identity" } });
		render(<BotsCanvas {...props} />);

		// Confirms the memory_notes lesson is gone and there is no legacy MEMORY.md editor/undo
		expect(q("[data-bot-soul-section]")?.textContent).not.toContain("memory_notes");
		expect(q("[data-bot-memory-editor]")).toBeNull();
		expect(q("[data-undo-memory]")).toBeNull();

		// Renders active + tombstoned bot_slugs
		const slugsList = q("[data-bot-slugs-list]")!;
		expect(q("[data-bot-slug-entry='release-bot']", slugsList)?.dataset.botSlugStatus).toBe("active");
		expect(q("[data-bot-slug-entry='ci-bot']", slugsList)?.dataset.botSlugStatus).toBe("tombstone");

		// Rejects reserved slugs case-insensitively on rename
		fireEvent.change(q<HTMLInputElement>("[data-bot-settings-slug]")!, { target: { value: "ALL" } });
		expect(q("[data-bot-slug-error]")?.textContent).toContain("reserved");
		fireEvent.click(saveSettingsButton());
		await act(async () => void (await Promise.resolve()));
		expect(props.onUpdateBot).not.toHaveBeenCalled();

		// Valid slug + preset + budget update
		fireEvent.change(q<HTMLInputElement>("[data-bot-settings-slug]")!, { target: { value: "release-shepherd" } });
		await pickSelect(q("[data-bot-settings-preset]")!, "Operator");
		fireEvent.change(q<HTMLInputElement>("[data-bot-budget-usd]")!, { target: { value: "12.5" } });
		fireEvent.change(q<HTMLInputElement>("[data-bot-budget-tokens]")!, { target: { value: "250000" } });
		await pickSelect(q("[data-bot-budget-period]")!, "Daily (UTC)");
		fireEvent.click(q("[data-bot-budget-block-unpriced]")!);

		fireEvent.click(saveSettingsButton());
		await waitFor(() =>
			expect(props.onUpdateBot).toHaveBeenCalledWith(
				"bot_cloud_1",
				expect.objectContaining({
					slug: "release-shepherd",
					preset: "operator",
					budgetCapUsdMicros: 12_500_000,
					budgetCapTokens: 250_000,
					budgetPeriod: "daily",
					blockUnpricedModels: true,
				}),
			),
		);
	});

	it("manages M:N bot_projects grants and revocations via /api/v1/bots/:id/projects", async () => {
		const calls: Array<{ method: string; url: string; body?: unknown }> = [];
		const api = new PikaApi("", async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ method, url, body });
			if (method === "POST" && url.endsWith("/api/v1/bots/bot_cloud_1/projects")) {
				return jsonResponse({ ok: true, botId: "bot_cloud_1", projectId: "proj_infra", projectIds: ["proj_pika", "proj_infra"] });
			}
			if (method === "DELETE" && url.endsWith("/api/v1/bots/bot_cloud_1/projects/proj_pika")) {
				return jsonResponse({ ok: true, botId: "bot_cloud_1", projectId: "proj_pika", projectIds: ["proj_infra"] });
			}
			throw new Error(`Unexpected request: ${method} ${url}`);
		});

		const props = makeCanvasProps({ settingsTarget: { panel: "identity" }, cloudProviders: [] });
		render(
			<ApiContext.Provider value={api}>
				<BotsCanvas {...props} />
			</ApiContext.Provider>,
		);

		expect(q("[data-bot-granted-project='proj_pika']")?.textContent).toContain("Pika Monorepo");
		expect(q("[data-bot-grant-project='proj_infra']")?.textContent).toContain("Cloud Infra");

		// Grant proj_infra
		fireEvent.click(q("[data-bot-grant-project='proj_infra']")!);
		await waitFor(() => expect(q("[data-bot-granted-project='proj_infra']")).not.toBeNull());
		expect(calls[0]).toEqual({
			method: "POST",
			url: "/api/v1/bots/bot_cloud_1/projects",
			body: { projectId: "proj_infra" },
		});

		// Revoke proj_pika
		fireEvent.click(q("[data-bot-revoke-project='proj_pika']")!);
		await waitFor(() => expect(q("[data-bot-granted-project='proj_pika']")).toBeNull());
		expect(calls[1]).toEqual({
			method: "DELETE",
			url: "/api/v1/bots/bot_cloud_1/projects/proj_pika",
			body: undefined,
		});
	});

	it("wires Pause -> PauseStatusLine (pause_committed -> cascade_drained via pause-status) -> Resume", async () => {
		const committingDrain: BotPauseDrainStatus = {
			status: "pause_committed",
			botId: "bot_cloud_1",
			paused: true,
			botEpoch: 4,
			pauseCommitted: true,
			cascadeDrained: false,
			cloudDrained: false,
			pendingCloudAborts: ["cc_active_1"],
			connectedControlNodesAcked: false,
			pendingConnectedNodes: ["node_1"],
			ackedNodeIds: [],
			knownNodeIds: ["node_1", "node_2"],
			offlineNodes: [{ nodeId: "node_2", name: "Travel Mac" }],
		};
		const drainedStatus: BotPauseDrainStatus = {
			...committingDrain,
			status: "cascade_drained",
			cascadeDrained: true,
			cloudDrained: true,
			pendingCloudAborts: [],
			connectedControlNodesAcked: true,
			pendingConnectedNodes: [],
			ackedNodeIds: ["node_1"],
		};
		const pauseResult: BotPauseActionResult = {
			status: "pause_committed",
			botId: "bot_cloud_1",
			botEpoch: 4,
			alreadyPaused: false,
			cancelledWaits: 0,
			enqueuedCloudAborts: 1,
			pendingCloudAborts: ["cc_active_1"],
			connectedControlNodes: ["node_1"],
			notifiedControlNodes: 1,
			drainStatus: committingDrain,
		};

		const calls: string[] = [];
		const api = new PikaApi("", async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			calls.push(`${method} ${url}`);
			if (method === "POST" && url.endsWith("/api/v1/bots/bot_cloud_1/pause")) return jsonResponse(pauseResult);
			if (method === "GET" && url.endsWith("/api/v1/bots/bot_cloud_1/pause-status")) return jsonResponse(drainedStatus);
			if (method === "POST" && url.endsWith("/api/v1/bots/bot_cloud_1/resume")) {
				return jsonResponse({ status: "resumed", botId: "bot_cloud_1", botEpoch: 4, paused: false });
			}
			throw new Error(`Unexpected request: ${method} ${url}`);
		});

		const props = makeCanvasProps({
			settingsTarget: { panel: "identity" },
			cloudProviders: [],
			nodes: [
				{
					info: { id: "node_1", name: "Studio Mac", online: true },
					link: { kind: "idle" },
					terminals: [],
					listed: true,
					agents: [],
					agentsListed: true,
					checkouts: [],
					epoch: 1,
				},
			],
		});

		render(
			<ApiContext.Provider value={api}>
				<BotsCanvas {...props} />
			</ApiContext.Provider>,
		);

		// Pause bot
		const drawer = await waitForEl("[data-bot-settings-drawer='identity']");
		fireEvent.click(q("[data-bot-pause]", drawer)!);
		const committedEl = await waitForEl("[data-pause-status='pause_committed']", drawer);
		expect(committedEl.textContent).toContain("1 Cloud conversation");
		expect(committedEl.textContent).toContain("Studio Mac");
		expect(q("[data-pause-offline-nodes]", drawer)?.textContent).toContain("Travel Mac");
		expect(q("[data-bot-state-label]")?.textContent).toBe("Paused");
		// Bot Home shows the drain as well, while it lasts.
		expect(q("[data-bot-home] [data-pause-status='pause_committed']")).not.toBeNull();

		// Refresh pause-status -> cascade_drained
		fireEvent.click(q("[data-bot-pause-refresh]", drawer)!);
		const drainedEl = await waitForEl("[data-pause-status='cascade_drained']", drawer);
		expect(drainedEl.textContent).toContain("Cloud conversations and connected nodes drained");
		expect(q("[data-bot-home] [data-pause-status]")).toBeNull();

		// Resume bot
		fireEvent.click(q("[data-bot-resume]", drawer)!);
		await waitFor(() => expect(q("[data-pause-status]")).toBeNull());
		expect(q("[data-bot-pause-badge]", drawer)?.textContent).toContain("Active");
		expect(q("[data-bot-state-label]")).toBeNull();
		expect(calls).toEqual([
			"POST /api/v1/bots/bot_cloud_1/pause",
			"GET /api/v1/bots/bot_cloud_1/pause-status",
			"POST /api/v1/bots/bot_cloud_1/resume",
		]);
	});
});

describe("Cloud Bot v2 — Schedules, Ingest-Filtered Webhooks, and Outbox Deliveries (0 nodes)", () => {
	it("creates and edits schedules with conversationMode, overlapPolicy, projectId, maxTurns, and lastConvId link", async () => {
		const existingAuto: CloudBotAutomation = {
			id: "auto_existing",
			botId: "bot_cloud_1",
			name: "Nightly Scan",
			prompt: "Look around for broken builds.",
			triggerKind: "look_around",
			scheduleSpec: "4h",
			timezone: "UTC",
			projectId: "proj_pika",
			conversationMode: "persistent",
			overlapPolicy: "skip",
			maxTurns: 20,
			missedRunGraceMin: 45,
			enabled: true,
			nextRunAt: Date.now() + 3_600_000,
			lastConvId: "cc_last_auto",
			createdAt: NOW_MS,
			updatedAt: NOW_MS,
		};
		const onSelectConversation = vi.fn();
		const props = makeCanvasProps({
			settingsTarget: { panel: "automations" },
			onSelectConversation,
			detail: {
				...makeCanvasProps().detail!,
				automations: [existingAuto],
			},
		});
		render(<BotsCanvas {...props} />);

		// Renders v2 metadata & clickable lastConvId
		const row = q("[data-automation-row='auto_existing']")!;
		expect(row.textContent).toContain("Look around");
		expect(row.textContent).toContain("Persistent");
		expect(row.textContent).toContain("Skip overlap");
		expect(row.textContent).toContain("Pika Monorepo");
		expect(q("[data-automation-next-run='auto_existing']", row)).not.toBeNull();
		fireEvent.click(q("[data-automation-last-conv='auto_existing']", row)!);
		expect(onSelectConversation).toHaveBeenCalledWith("bot_cloud_1", "cc_last_auto");

		// Create new schedule with fresh + queue_one + projectId + maxTurns
		fireEvent.click(q("[data-add-automation]")!);
		fireEvent.change(q<HTMLInputElement>("[data-automation-name]")!, { target: { value: "Release Check" } });
		await pickSelect(q("[data-automation-trigger]")!, "Interval");
		fireEvent.change(q<HTMLInputElement>("[data-automation-spec]")!, { target: { value: "30m" } });
		fireEvent.change(q<HTMLTextAreaElement>("[data-automation-prompt]")!, { target: { value: "Check open release blockers." } });
		await pickSelect(q("[data-automation-conversation-mode]")!, "Fresh conversation");
		await pickSelect(q("[data-automation-overlap-policy]")!, "Queue one");
		await pickSelect(q("[data-automation-project]")!, "Cloud Infra");
		fireEvent.change(q<HTMLInputElement>("[data-automation-max-turns]")!, { target: { value: "40" } });
		fireEvent.change(q<HTMLInputElement>("[data-automation-grace-min]")!, { target: { value: "90" } });

		fireEvent.click(q("[data-automation-save]")!);
		await waitFor(() =>
			expect(props.onCreateAutomation).toHaveBeenCalledWith("bot_cloud_1", {
				name: "Release Check",
				prompt: "Check open release blockers.",
				triggerKind: "interval",
				scheduleSpec: "30m",
				timezone: "UTC",
				projectId: "proj_infra",
				conversationMode: "fresh",
				overlapPolicy: "queue_one",
				maxTurns: 40,
				missedRunGraceMin: 90,
				enabled: true,
			}),
		);

		// Edit existing schedule (switch conversationMode & overlapPolicy)
		await chooseRowMenuAction("[data-automation-row='auto_existing']", "Actions for Nightly Scan", "Edit");
		await pickSelect(q("[data-automation-conversation-mode]")!, "Fresh conversation");
		await pickSelect(q("[data-automation-overlap-policy]")!, "Queue one");
		fireEvent.click(q("[data-automation-save]")!);
		await waitFor(() =>
			expect(props.onUpdateAutomation).toHaveBeenCalledWith(
				"bot_cloud_1",
				"auto_existing",
				expect.objectContaining({
					conversationMode: "fresh",
					overlapPolicy: "queue_one",
				}),
			),
		);

		// Legacy node-hosted Memory upkeep block is removed
		expect(q("[data-proactive-memory-upkeep]")).toBeNull();
	});

	it("creates/edits ingest-filtered webhooks (events, actions, repos, projectId — no unsupported rooms filter), rotates secrets, and shows v2 outbox deliveries", async () => {
		const hook: CloudBotWebhook = {
			id: "whk_1",
			botId: "bot_cloud_1",
			name: "GitHub PRs",
			provider: "github",
			secretPreview: "whsec_••••42fa",
			ingestUrl: "https://pika.example.com/api/public/webhooks/whk_1",
			eventFilter: {
				events: ["pull_request"],
				actions: ["opened"],
				repos: ["pika/pika"],
			},
			projectId: "proj_pika",
			enabled: true,
			createdAt: NOW_MS,
			updatedAt: NOW_MS,
		};
		const deliveries: CloudBotWebhookDelivery[] = [
			{
				id: "whr_1",
				receiptId: "whr_1",
				webhookId: "whk_1",
				botId: "bot_cloud_1",
				dedupKey: "p:deadbeef01",
				convId: "cc_wh_1",
				status: "pending",
				expiresAt: Date.now() + 1_800_000,
				createdAt: NOW_MS,
			},
			{
				id: "whr_2",
				receiptId: "whr_2",
				webhookId: "whk_1",
				botId: "bot_cloud_1",
				dedupKey: "p:deadbeef02",
				convId: "cc_wh_2",
				status: "settled",
				expiresAt: Date.now() + 1_800_000,
				createdAt: NOW_MS - 60_000,
			},
			{
				id: "whr_3",
				receiptId: "whr_3",
				webhookId: "whk_1",
				botId: "bot_cloud_1",
				dedupKey: "p:deadbeef03",
				convId: "",
				status: "filtered",
				expiresAt: Date.now() + 1_800_000,
				createdAt: NOW_MS - 120_000,
			},
			{
				id: "whr_4",
				receiptId: "whr_4",
				webhookId: "whk_1",
				botId: "bot_cloud_1",
				dedupKey: "p:deadbeef04",
				convId: "cc_wh_4",
				status: "expired",
				expiresAt: NOW_MS - 60_000,
				createdAt: NOW_MS - 4_000_000,
			},
		];

		const props = makeCanvasProps({
			settingsTarget: { panel: "automations" },
			detail: { ...makeCanvasProps().detail!, webhooks: [hook] },
			deliveriesByWebhook: new Map([["whk_1", deliveries]]),
		});
		render(<BotsCanvas {...props} />);

		// Existing webhook filter chips & project badge
		expect(q("[data-webhook-project-badge='whk_1']")?.textContent).toBe("Pika Monorepo");
		const filtersEl = q("[data-webhook-filters='whk_1']")!;
		expect(filtersEl.textContent).toContain("events: pull_request");
		expect(filtersEl.textContent).toContain("actions: opened");
		expect(filtersEl.textContent).toContain("repos: pika/pika");
		expect(filtersEl.textContent).not.toContain("rooms:");

		// Outbox deliveries show pending, settled, filtered, expired + dedupKey + convId + expiresAt
		fireEvent.click(q("[data-webhook-deliveries-toggle='whk_1']")!);
		const log = await waitForEl("[data-webhook-deliveries='whk_1']");
		expect(q("[data-delivery-row='whr_1']", log)?.dataset.deliveryStatus).toBe("pending");
		expect(q("[data-delivery-dedup-key='whr_1']", log)?.textContent).toBe("p:deadbeef01");
		expect(q("[data-delivery-conv-id='whr_1']", log)?.textContent).toBe("cc_wh_1");
		expect(q("[data-delivery-expires-at='whr_1']", log)).not.toBeNull();
		expect(q("[data-delivery-row='whr_2']", log)?.textContent).toContain("Settled");
		expect(q("[data-delivery-row='whr_3']", log)?.textContent).toContain("Filtered");
		expect(q("[data-delivery-row='whr_4']", log)?.textContent).toContain("Expired");

		// Create new ingest-filtered webhook (strictly backend-enforced events/actions/repos — zero unsupported rooms input)
		fireEvent.click(q("[data-add-webhook]")!);
		expect(q("[data-webhook-filter-rooms]")).toBeNull();
		fireEvent.change(q<HTMLInputElement>("[data-webhook-name]")!, { target: { value: "CI Alerts" } });
		await pickSelect(q("[data-webhook-provider]")!, "GitHub (X-Hub-Signature-256)");
		await pickSelect(q("[data-webhook-project]")!, "Cloud Infra");
		fireEvent.change(q<HTMLInputElement>("[data-webhook-filter-events]")!, { target: { value: "workflow_run, push" } });
		fireEvent.change(q<HTMLInputElement>("[data-webhook-filter-actions]")!, { target: { value: "completed" } });
		fireEvent.change(q<HTMLInputElement>("[data-webhook-filter-repos]")!, { target: { value: "org/infra" } });
		fireEvent.click(q("[data-webhook-save]")!);

		await waitFor(() =>
			expect(props.onCreateWebhook).toHaveBeenCalledWith("bot_cloud_1", {
				name: "CI Alerts",
				provider: "github",
				automationId: null,
				projectId: "proj_infra",
				eventFilter: {
					events: ["workflow_run", "push"],
					actions: ["completed"],
					repos: ["org/infra"],
				},
				enabled: true,
			}),
		);
		expect(q("[data-webhook-secret-value]")?.textContent).toBe("whsec_once_secret_abc");

		// Edit existing webhook
		await chooseRowMenuAction("[data-webhook-row='whk_1']", "Actions for GitHub PRs", "Edit");
		expect(q("[data-webhook-filter-rooms]")).toBeNull();
		fireEvent.change(q<HTMLInputElement>("[data-webhook-filter-repos]")!, { target: { value: "pika/core" } });
		fireEvent.click(q("[data-webhook-save]")!);
		await waitFor(() =>
			expect(props.onUpdateWebhook).toHaveBeenCalledWith(
				"bot_cloud_1",
				"whk_1",
				expect.objectContaining({
					eventFilter: { events: ["pull_request"], actions: ["opened"], repos: ["pika/core"] },
				}),
			),
		);

		// Rotate secret (confirmation required)
		await chooseRowMenuAction("[data-webhook-row='whk_1']", "Actions for GitHub PRs", "Rotate secret");
		const rotateDialog = await waitForEl("[data-dialog='confirm-rotate-webhook']");
		fireEvent.click(within(rotateDialog).getByRole("button", { name: "Rotate secret" }));
		await waitFor(() => expect(q("[data-webhook-secret-value]")?.textContent).toBe("whsec_rotated_xyz"));
	});
});

describe("Cloud Bot v2 — Bot Home & Live Cloud Bot Direct Chat on ConversationDO", () => {
	it("shows who the Bot is, its projects & recent Cloud conversations in Bot Home and opens them in the chat", async () => {
		const conv: BotConversationSummary = {
			id: "cc_bot_hist_1",
			name: "Release readiness audit",
			status: "idle",
			projectId: "proj_pika",
			ownerKind: "bot_persistent",
			botId: "bot_cloud_1",
			createdAt: NOW_MS,
			updatedAt: NOW_MS,
			lastTurnAt: NOW_MS,
		};
		const onSelectConversation = vi.fn();
		const props = makeCanvasProps({
			onSelectConversation,
			detail: { ...makeCanvasProps().detail!, conversations: [conv] },
		});
		render(<BotsCanvas {...props} />);

		expect(q("[data-bot-title]")?.textContent).toBe("Release Bot");
		const head = q("[data-bot-home-head]")!;
		expect(head.textContent).toContain("@release-bot");
		expect(head.textContent).toContain("Proposer");
		expect(head.textContent).toContain("Handles CI triage and release checks in Cloud");
		expect(q("[data-bot-home-projects] [data-bot-home-project='proj_pika']")?.textContent).toContain("Pika Monorepo");

		const convRow = q("[data-bot-home-recent] [data-bot-home-conversation='cc_bot_hist_1']")!;
		expect(convRow.textContent).toContain("Release readiness audit");
		fireEvent.click(convRow);
		expect(onSelectConversation).toHaveBeenCalledWith("bot_cloud_1", "cc_bot_hist_1");
	});

	it("creates a bot_persistent ConversationDO, sends a message, renders transcript, and aborts active turns cleanly", async () => {
		const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
		let convStatus: "running" | "idle" | "interrupted" = "running";

		const api = new PikaApi("", async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
			calls.push({ method, url, body });

			if (method === "POST" && url.endsWith("/api/v1/cloud/conversations")) {
				return jsonResponse(
					{
						id: "cc_direct_1",
						lifecycleState: "active",
						dataAccessMode: "unrestricted",
						name: "Direct Bot Chat",
						ownerKind: body?.ownerKind ?? "bot_persistent",
						botId: body?.botId ?? "bot_cloud_1",
						projectId: body?.projectId ?? null,
						tools: { memory: true, web: false, mcp: false },
						sessionId: "sess_direct_1",
						pinned: false,
						archived: false,
						status: "idle",
						archiveState: "ok",
						createdAt: NOW_MS,
						updatedAt: NOW_MS,
					},
					201,
				);
			}
			if (method === "POST" && url.endsWith("/api/v1/cloud/conversations/cc_direct_1/messages")) {
				convStatus = "running";
				return jsonResponse({ accepted: true, requestId: body?.requestId, status: "running" });
			}
			if (method === "GET" && url.endsWith("/api/v1/cloud/conversations/cc_direct_1")) {
				return jsonResponse({
					id: "cc_direct_1",
					lifecycleState: "active",
					dataAccessMode: "unrestricted",
					name: "Direct Bot Chat",
					ownerKind: "bot_persistent",
					botId: "bot_cloud_1",
					projectId: "proj_pika",
					tools: { memory: true, web: false, mcp: false },
					sessionId: "sess_direct_1",
					pinned: false,
					archived: false,
					status: convStatus,
					archiveState: "ok",
					createdAt: NOW_MS,
					updatedAt: NOW_MS,
				});
			}
			if (method === "GET" && url.includes("/api/v1/cloud/conversations/cc_direct_1/messages")) {
				return jsonResponse({
					items: [
						{ id: 1, type: "message", message: { role: "user", content: "Check latest CI status" } },
						{ id: 2, type: "message", message: { role: "assistant", content: "All CI checks on main are green." } },
					],
				});
			}
			if (method === "POST" && url.endsWith("/api/v1/cloud/conversations/cc_direct_1/commands")) {
				convStatus = "interrupted";
				return jsonResponse({ ok: true, status: "interrupted" });
			}
			throw new Error(`Unexpected request: ${method} ${url}`);
		});

		const props = makeCanvasProps({ nodes: [] });
		render(
			<ApiContext.Provider value={api}>
				<OwnedCanvas {...props} />
			</ApiContext.Provider>,
		);

		// Pick optional project scope from bot.projectIds
		await pickSelect(q("[data-bot-chat-project]")!, "Pika Monorepo");

		// Send first prompt -> creates ConversationDO with ownerKind: "bot_persistent", botId, projectId
		fireEvent.change(q<HTMLTextAreaElement>("[data-composer-textarea]")!, { target: { value: "Check latest CI status" } });
		fireEvent.click(q("[data-composer-send]")!);

		await waitFor(() => expect(q("[data-bot-chat-active='cc_direct_1']")).not.toBeNull());
		await waitFor(() => expect(q("[data-bot-chat-transcript]")?.textContent).toContain("All CI checks on main are green."));

		const createCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/api/v1/cloud/conversations"));
		expect(createCall?.body).toMatchObject({
			ownerKind: "bot_persistent",
			botId: "bot_cloud_1",
			projectId: "proj_pika",
		});

		const msgCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/api/v1/cloud/conversations/cc_direct_1/messages"));
		expect(msgCall?.body).toMatchObject({
			message: "Check latest CI status",
			delivery: "prompt",
		});

		// Stop active turn cleanly via commands { type: "abort" }
		const stopBtn = await waitForEl("[data-composer-stop]");
		fireEvent.click(stopBtn);
		await waitFor(() =>
			expect(
				calls.some(
					(c) => c.method === "POST" && c.url.endsWith("/api/v1/cloud/conversations/cc_direct_1/commands") && c.body?.type === "abort",
				),
			).toBe(true),
		);

		// Switch back to New chat draft and back to existing conversation cleanly
		fireEvent.click(q("[data-bot-new-chat]")!);
		await waitFor(() => expect(q("[data-bot-chat-draft]")).not.toBeNull());
		fireEvent.click(q("[data-bot-switcher]")!);
		fireEvent.click(await waitForEl("[data-bot-switcher-item='cc_direct_1']"));
		await waitFor(() => expect(q("[data-bot-chat-active='cc_direct_1']")).not.toBeNull());
	});

	it("wires useBotsWorkspace directly to Cloud Bot v2 APIs with zero 'coming soon' stubs", async () => {
		const bot = makeCloudBot();
		const requests: string[] = [];
		const api = new PikaApi("", async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			requests.push(`${method} ${url}`);
			if (method === "GET" && url.endsWith("/api/v1/bots")) return jsonResponse({ bots: [bot] });
			if (method === "GET" && url.endsWith("/api/v1/bots/bot_cloud_1")) {
				return jsonResponse({
					bot,
					projectIds: ["proj_pika"],
					slugs: [],
					automations: [],
					webhooks: [],
					conversations: [],
					runs: [],
					needs: [],
				});
			}
			if (method === "POST" && url.endsWith("/api/v1/cloud/conversations")) {
				return jsonResponse(
					{
						id: "cc_hook_1",
						lifecycleState: "active",
						dataAccessMode: "unrestricted",
						ownerKind: "bot_persistent",
						botId: "bot_cloud_1",
						tools: { memory: true, web: false, mcp: false },
						sessionId: "sess_hook_1",
						pinned: false,
						archived: false,
						status: "running",
						archiveState: "ok",
						createdAt: NOW_MS,
						updatedAt: NOW_MS,
					},
					201,
				);
			}
			if (method === "POST" && url.endsWith("/api/v1/cloud/conversations/cc_hook_1/messages")) {
				return jsonResponse({ accepted: true, requestId: "req_1", status: "running" });
			}
			throw new Error(`Unexpected request: ${method} ${url}`);
		});

		const { result, unmount } = renderHook(() =>
			useBotsWorkspace({ api, client: null, snapshot: { status: "open", nodes: [] }, domain: "bots" }),
		);
		await waitFor(() => expect(result.current.detail?.bot.id).toBe("bot_cloud_1"));

		await act(async () => {
			await result.current.handleSpawnBotChat("cloud", "bot_cloud_1", { message: "Hello from hook" });
		});
		expect(result.current.selectedConversationId).toBe("cc_hook_1");

		expect(requests).toContain("POST /api/v1/cloud/conversations");
		expect(requests).toContain("POST /api/v1/cloud/conversations/cc_hook_1/messages");
		unmount();

		// Static regression check: zero "coming soon" strings in useBotsWorkspace.ts or BotChatTab.tsx
		const cwd = process.cwd();
		const webDir = existsSync(path.join(cwd, "src/pages/workspace/useBotsWorkspace.ts")) ? cwd : path.join(cwd, "apps/web");
		const workspaceHookSrc = readFileSync(path.join(webDir, "src/pages/workspace/useBotsWorkspace.ts"), "utf8");
		const chatTabSrc = readFileSync(path.join(webDir, "src/nodes/workspace/bots/BotChatTab.tsx"), "utf8");
		expect(workspaceHookSrc.toLowerCase()).not.toContain("coming soon");
		expect(chatTabSrc.toLowerCase()).not.toContain("coming soon");
	});

	it("renders v2 attention items in Bot Home and resolves strictly via POST /api/v1/attention/:id/resolve", async () => {
		const bot = makeCloudBot();
		const v2Needs = [
			{
				id: "att_appr_1",
				botId: bot.id,
				kind: "host_approval",
				title: "Run git push",
				body: "Allow pushing branch fix/ci",
				targetSummary: "git push origin fix/ci",
				toolName: "bash",
				convId: "cc_appr_1",
				status: "open",
				createdAt: NOW_MS - 60_000,
			},
			{
				id: "att_q_1",
				botId: bot.id,
				kind: "bot_question",
				title: "Target release tag?",
				body: "Should I tag v0.11.0-rc1?",
				status: "open",
				createdAt: NOW_MS - 30_000,
			},
			{
				id: "att_mem_1",
				botId: bot.id,
				kind: "bot_memory_proposal",
				title: "Remember CI flake",
				body: "Always rerun integration step once.",
				status: "open",
				createdAt: NOW_MS - 10_000,
			},
		] as unknown as BotDetailData<CloudBotRecord>["needs"];

		const onResolveNeed = vi.fn(async () => {});
		const onSelectConversation = vi.fn();
		const props = makeCanvasProps({
			detail: {
				bot,
				projectIds: ["proj_pika"],
				slugs: [],
				automations: [],
				webhooks: [],
				conversations: [],
				runs: [],
				needs: v2Needs,
			},
			onResolveNeed,
			onSelectConversation,
		});
		render(<BotsCanvas {...props} />);

		const show = async (id: string) => {
			fireEvent.click(q(`[data-bot-need-toggle='${id}']`)!);
			return within(await waitForEl(`[data-bot-need-body='${id}']`));
		};
		expect(q("[data-bot-need-toggle='att_appr_1'] .sr-only")?.textContent).toBe("Approval");
		expect(q("[data-bot-need-toggle='att_q_1'] .sr-only")?.textContent).toBe("Question");
		expect(q("[data-bot-need-toggle='att_mem_1'] .sr-only")?.textContent).toBe("Memory");
		expect((await show("att_mem_1")).getByRole("button", { name: "Accept" })).toBeTruthy();

		// Open run jumps straight into the chat with that conversation selected
		const approval = await show("att_appr_1");
		expect(approval.getByRole("button", { name: "Approve" })).toBeTruthy();
		expect(approval.getByRole("button", { name: "Deny" })).toBeTruthy();
		expect(q("[data-bot-need-body='att_appr_1']")?.textContent).toContain("git push origin fix/ci");
		fireEvent.click(approval.getByRole("button", { name: "Open run" }));
		expect(onSelectConversation).toHaveBeenCalledWith(bot.id, "cc_appr_1");

		// The answer on bot_question enables Send answer and passes the answer payload
		const question = await show("att_q_1");
		const sendAnswer = question.getByRole<HTMLButtonElement>("button", { name: "Send answer" });
		expect(sendAnswer.disabled).toBe(true);
		fireEvent.change(q("[data-bot-need-body='att_q_1'] [data-ask-user-text-input='0']")!, { target: { value: "Yes, tag v0.11.0-rc1" } });
		expect(sendAnswer.disabled).toBe(false);
		fireEvent.click(sendAnswer);
		await waitFor(() =>
			expect(onResolveNeed).toHaveBeenCalledWith(bot.id, "att_q_1", "answer", {
				answers: ["Yes, tag v0.11.0-rc1"],
				from: "bot_home",
			}),
		);

		// Hook-level verification: useBotsWorkspace calls POST /api/v1/attention/:id/resolve (NEVER /bots/:id/needs/:id/resolve)
		const resolvedCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
		const api = new PikaApi("", async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.includes("/needs/")) throw new Error(`Retired route called: ${url}`);
			if (method === "GET" && url.endsWith("/api/v1/bots")) return jsonResponse({ bots: [bot] });
			if (method === "GET" && url.endsWith(`/api/v1/bots/${bot.id}`)) {
				return jsonResponse({
					bot,
					projectIds: ["proj_pika"],
					slugs: [],
					automations: [],
					webhooks: [],
					conversations: [],
					runs: [],
					needs: v2Needs,
				});
			}
			if (method === "POST" && url.includes("/api/v1/attention/")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				resolvedCalls.push({ url, body });
				const itemId = url.split("/api/v1/attention/")[1]!.replace("/resolve", "");
				return jsonResponse({
					ok: true,
					attentionSeq: 9,
					item: {
						id: itemId,
						itemId,
						kind: itemId === "att_appr_1" ? "host_approval" : itemId === "att_q_1" ? "bot_question" : "bot_memory_proposal",
						source: "cloud_bot",
						state: body.action === "deny" || body.action === "dismiss" ? "dismissed" : "resolved",
						priority: "normal",
						attentionSeq: 9,
						projRev: 1,
						createdAt: NOW_MS,
						updatedAt: NOW_MS,
						resolvedAt: NOW_MS,
					},
				});
			}
			throw new Error(`Unexpected request: ${method} ${url}`);
		});

		const { result, unmount } = renderHook(() =>
			useBotsWorkspace({ api, client: null, snapshot: { status: "open", nodes: [] }, domain: "bots" }),
		);
		await waitFor(() => expect(result.current.detail?.needs).toHaveLength(3));

		await act(async () => {
			await result.current.handleResolveNeed(bot.id, "att_appr_1", "approve");
			await result.current.handleResolveNeed(bot.id, "att_q_1", "answer", { answers: ["Yes, tag v0.11.0-rc1"], from: "bot_home" });
			await result.current.handleResolveNeed(bot.id, "att_mem_1", "approve");
		});
		expect(resolvedCalls).toEqual([
			{ url: "/api/v1/attention/att_appr_1/resolve", body: { action: "approve" } },
			{
				url: "/api/v1/attention/att_q_1/resolve",
				body: { action: "answer", answers: ["Yes, tag v0.11.0-rc1"], from: "bot_home" },
			},
			{ url: "/api/v1/attention/att_mem_1/resolve", body: { action: "approve" } },
		]);
		unmount();
	});

	it("loads Cloud models with zero local nodes, avoids stale local lastModel, and forwards bot.defaultModel + thinking on Run now", async () => {
		const cloudProviders = [
			{
				providerId: "anthropic",
				name: "Anthropic",
				configured: true,
				models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }],
			},
		];
		// Stale local-only lastModel is ignored in favor of configured Cloud catalog when defaultModel is unset
		expect(resolveBotChatModelSelection(null, cloudProviders, { provider: "local-ollama", modelId: "llama3" })).toEqual({
			provider: "anthropic",
			modelId: "claude-sonnet-4-5",
		});

		// handleTriggerRun forwards bot.defaultModel & defaultThinking and opens the created conversation
		const bot = makeCloudBot({ defaultModel: "anthropic/claude-sonnet-4-5", defaultThinking: "high" });
		const createBodies: Array<Record<string, unknown>> = [];
		const api = new PikaApi("", async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (method === "GET" && url.endsWith("/api/v1/bots")) return jsonResponse({ bots: [bot] });
			if (method === "GET" && url.endsWith(`/api/v1/bots/${bot.id}`)) {
				return jsonResponse({
					bot,
					projectIds: ["proj_pika"],
					slugs: [],
					automations: [
						{
							id: "auto_1",
							botId: bot.id,
							name: "Nightly sweep",
							enabled: true,
							triggerKind: "cron",
							schedule: "0 9 * * *",
							timezone: "UTC",
							prompt: "Run nightly sweep",
							projectId: "proj_pika",
							conversationMode: "fresh",
							overlapPolicy: "skip",
							createdAt: NOW_MS,
							updatedAt: NOW_MS,
						},
					],
					webhooks: [],
					conversations: [],
					runs: [],
					needs: [],
				});
			}
			if (method === "POST" && url.endsWith("/api/v1/cloud/conversations")) {
				createBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return jsonResponse(
					{
						id: "cc_run_now_1",
						lifecycleState: "active",
						dataAccessMode: "unrestricted",
						ownerKind: "bot_persistent",
						botId: bot.id,
						projectId: "proj_pika",
						tools: { memory: true, web: false, mcp: false },
						sessionId: "sess_run_1",
						pinned: false,
						archived: false,
						status: "running",
						archiveState: "ok",
						createdAt: NOW_MS,
						updatedAt: NOW_MS,
					},
					201,
				);
			}
			if (method === "POST" && url.endsWith("/api/v1/cloud/conversations/cc_run_now_1/messages")) {
				return jsonResponse({ accepted: true, requestId: "req_rn_1", status: "running" });
			}
			throw new Error(`Unexpected request: ${method} ${url}`);
		});

		const { result, unmount } = renderHook(() =>
			useBotsWorkspace({
				api,
				client: null,
				snapshot: { status: "open", nodes: [] },
				domain: "bots",
				cloudProviders,
			}),
		);
		await waitFor(() => expect(result.current.detail?.automations).toHaveLength(1));

		await act(async () => {
			await result.current.handleTriggerRun(bot.id, { automationId: "auto_1" });
		});
		expect(createBodies[0]).toMatchObject({
			ownerKind: "bot_persistent",
			botId: bot.id,
			projectId: "proj_pika",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			thinking: "high",
		});
		expect(result.current.selectedConversationId).toBe("cc_run_now_1");
		unmount();
	});

	it("streams live SSE message_update deltas and renders failure/completion on status & agent_settled events", async () => {
		const bot = makeCloudBot();
		let convDetail: CloudConversationDetail = {
			id: "cc_sse_1",
			lifecycleState: "active",
			dataAccessMode: "unrestricted",
			ownerKind: "bot_persistent",
			botId: bot.id,
			tools: { memory: true, web: false, mcp: false },
			sessionId: "sess_sse_1",
			pinned: false,
			archived: false,
			status: "running",
			archiveState: "ok",
			createdAt: NOW_MS,
			updatedAt: NOW_MS,
		};
		let messages = [{ id: 1, type: "message", message: { role: "user", content: [{ type: "text", text: "Check deploys" }] } }];
		let emitSse!: (evt: CloudSseEvent) => void;
		let refreshCalls = 0;

		const fakeCloudClient = {
			getConversation: vi.fn(async () => {
				refreshCalls += 1;
				return convDetail;
			}),
			listMessages: vi.fn(async () => ({ items: messages, hasMore: false })),
			subscribeEvents: vi.fn((_convId: string, opts: { onEvent: (evt: CloudSseEvent) => void }) => {
				emitSse = opts.onEvent;
				return { close: vi.fn(), wake: vi.fn() };
			}),
			sendMessage: vi.fn(),
			sendCommand: vi.fn(),
			createConversation: vi.fn(),
			listModels: vi.fn(async () => ({ providers: [], models: [] })),
		} as unknown as CloudApiClient;

		render(
			<BotChatTab
				bot={bot}
				cloudClient={fakeCloudClient}
				selectedConversationId="cc_sse_1"
				sseSupported
				conversations={[
					{
						id: "cc_sse_1",
						name: "Deploy check",
						status: "running",
						createdAt: NOW_MS,
						updatedAt: NOW_MS,
					},
				]}
			/>,
		);

		await waitFor(() => expect(q("[data-bot-chat-message='user']")).not.toBeNull());
		expect(emitSse).toBeTypeOf("function");

		// Stream message_start -> message_update text deltas (matching workers/pika-conv/src/sse.ts:577)
		const sse = (event: string, data: Record<string, unknown>): CloudSseEvent => ({
			event,
			data,
			rawData: JSON.stringify(data),
		});
		act(() => {
			emitSse(sse("message_start", { type: "message_start", message: { role: "assistant" } }));
			emitSse(
				sse("message_update", {
					type: "message_update",
					kind: "text_delta",
					delta: "Checking ",
					assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Checking " },
				}),
			);
			emitSse(
				sse("message_update", {
					type: "message_update",
					kind: "text_delta",
					delta: "production…",
					assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "production…" },
				}),
			);
		});

		expect(q("[data-bot-chat-streaming]")?.textContent).toContain("Checking production…");

		// Emit status error + agent_settled (matching workers/pika-conv/src/sse.ts:703)
		const callsBeforeSettled = refreshCalls;
		convDetail = { ...convDetail, status: "error", lastError: "Upstream provider returned 502" };
		messages = [
			...messages,
			{ id: 2, type: "message", message: { role: "assistant", content: [{ type: "text", text: "Partial check" }] } },
		];
		act(() => {
			emitSse(sse("agent_settled", { type: "agent_settled", aborted: false }));
			emitSse(
				sse("status", {
					type: "status",
					conversationId: "cc_sse_1",
					status: "error",
					sealed: false,
					lastError: "Upstream provider returned 502",
				}),
			);
		});

		await waitFor(() => expect(q("[data-bot-chat-streaming]")).toBeNull());
		expect(screen.getByRole("alert").textContent).toContain("Upstream provider returned 502");
		await waitFor(() => expect(refreshCalls).toBeGreaterThan(callsBeforeSettled));
		await waitFor(() => expect(q("[data-bot-chat-message='assistant']")?.textContent).toContain("Partial check"));
	});

	it("drops late async responses and SSE events from a previously selected conversation when switching A -> B", async () => {
		const bot = makeCloudBot();
		let resolveConvA!: (val: { items: Array<Record<string, unknown>>; hasMore: boolean }) => void;
		const convAMessagesPromise = new Promise<{ items: Array<Record<string, unknown>>; hasMore: boolean }>((resolve) => {
			resolveConvA = resolve;
		});
		const emitters = new Map<string, (evt: CloudSseEvent) => void>();

		const detailOf = (id: string, name: string): CloudConversationDetail => ({
			id,
			name,
			lifecycleState: "active",
			dataAccessMode: "unrestricted",
			ownerKind: "bot_persistent",
			botId: bot.id,
			tools: { memory: true, web: false, mcp: false },
			sessionId: `sess_${id}`,
			pinned: false,
			archived: false,
			status: "idle",
			archiveState: "ok",
			createdAt: NOW_MS,
			updatedAt: NOW_MS,
		});

		const fakeCloudClient = {
			getConversation: vi.fn(async (id: string) => detailOf(id, id === "conv_A" ? "Thread A" : "Thread B")),
			listMessages: vi.fn(async (id: string) => {
				if (id === "conv_A") return convAMessagesPromise;
				return {
					items: [{ id: 10, type: "message", message: { role: "assistant", content: [{ type: "text", text: "Fresh reply in B" }] } }],
					hasMore: false,
				};
			}),
			subscribeEvents: vi.fn((convId: string, opts: { onEvent: (evt: CloudSseEvent) => void }) => {
				emitters.set(convId, opts.onEvent);
				return { close: vi.fn(), wake: vi.fn() };
			}),
			sendMessage: vi.fn(),
			sendCommand: vi.fn(),
			createConversation: vi.fn(),
		} as unknown as CloudApiClient;

		const conversations: BotConversationSummary[] = [
			{ id: "conv_A", name: "Thread A", status: "running", createdAt: NOW_MS, updatedAt: NOW_MS },
			{ id: "conv_B", name: "Thread B", status: "idle", createdAt: NOW_MS - 1_000, updatedAt: NOW_MS - 1_000 },
		];

		const { rerender } = render(
			<BotChatTab bot={bot} cloudClient={fakeCloudClient} selectedConversationId="conv_A" sseSupported conversations={conversations} />,
		);
		await waitFor(() => expect(emitters.has("conv_A")).toBe(true));

		// Switch immediately from A -> B before conv_A's fetch settles
		rerender(
			<BotChatTab bot={bot} cloudClient={fakeCloudClient} selectedConversationId="conv_B" sseSupported conversations={conversations} />,
		);
		await waitFor(() => expect(q("[data-bot-chat-transcript]")?.textContent).toContain("Fresh reply in B"));

		// Now resolve stale conv_A HTTP response AND fire a late conv_A SSE delta + error status
		await act(async () => {
			resolveConvA({
				items: [{ id: 1, type: "message", message: { role: "assistant", content: [{ type: "text", text: "STALE LEAK FROM A" }] } }],
				hasMore: false,
			});
			emitters.get("conv_A")?.({
				event: "message_update",
				data: { type: "message_update", kind: "text_delta", delta: "STALE SSE FROM A" },
				rawData: JSON.stringify({ type: "message_update", kind: "text_delta", delta: "STALE SSE FROM A" }),
			});
			emitters.get("conv_A")?.({
				event: "status",
				data: { type: "status", status: "error", lastError: "STALE ERROR FROM A" },
				rawData: JSON.stringify({ type: "status", status: "error", lastError: "STALE ERROR FROM A" }),
			});
			await Promise.resolve();
		});

		const transcriptText = q("[data-bot-chat-transcript]")?.textContent ?? "";
		expect(transcriptText).toContain("Fresh reply in B");
		expect(transcriptText).not.toContain("STALE LEAK FROM A");
		expect(transcriptText).not.toContain("STALE SSE FROM A");
		expect(transcriptText).not.toContain("STALE ERROR FROM A");
		expect(q("[data-bot-chat-streaming]")).toBeNull();
	});
});

describe("QA regressions — long project keys (#5) and standalone Bots UX (#6)", () => {
	it("renders distinct readable project names above truncated long local project keys with zero horizontal overflow", async () => {
		const sharedLongKey = "local:976c313a-789a-464c-879e-a7c4ff84137a:bf2f8ea736e0d70a1b2c3d4e5f6a7b8c9d0e";
		const projects: LogicalProject[] = [
			{
				id: "proj_alpha",
				key: sharedLongKey,
				name: "Alpha Project",
				collapsed: false,
				published: false,
				repos: [],
				createdAt: "2026-01-01T00:00:00Z",
				updatedAt: "2026-01-01T00:00:00Z",
			},
			{
				id: "proj_beta",
				key: sharedLongKey,
				name: "Beta Project",
				collapsed: false,
				published: false,
				repos: [],
				createdAt: "2026-01-01T00:00:00Z",
				updatedAt: "2026-01-01T00:00:00Z",
			},
		];
		const onCreate = vi.fn(async () => {});
		render(<NewBotDialog open nodes={[]} projects={projects} onOpenChange={() => {}} onCreate={onCreate} />);

		const dialog = await waitForEl("[data-new-bot-dialog]");
		const projectsBox = q("[data-new-bot-projects]", dialog)!;
		const listContainer = projectsBox.querySelector<HTMLElement>(".overflow-y-auto")!;
		expect(listContainer.className).toContain("overflow-x-hidden");

		const alphaName = q("[data-new-bot-project-name='proj_alpha']", dialog)!;
		const betaName = q("[data-new-bot-project-name='proj_beta']", dialog)!;
		const alphaKey = q("[data-new-bot-project-key='proj_alpha']", dialog)!;
		const betaKey = q("[data-new-bot-project-key='proj_beta']", dialog)!;

		expect(alphaName.textContent).toBe("Alpha Project");
		expect(betaName.textContent).toBe("Beta Project");
		expect(alphaName.className).toContain("block");
		expect(alphaName.className).toContain("truncate");
		expect(alphaKey.textContent).toBe(sharedLongKey);
		expect(alphaKey.className).toContain("block");
		expect(alphaKey.className).toContain("truncate");
		expect(alphaKey.className).not.toContain("shrink-0");
		expect(betaKey.getAttribute("title")).toBe(sharedLongKey);

		const betaCheckbox = q<HTMLInputElement>("[data-new-bot-project='proj_beta']", dialog)!;
		expect(betaCheckbox.className).toContain("shrink-0");
		fireEvent.change(q<HTMLInputElement>("[data-new-bot-name]", dialog)!, { target: { value: "QA Bot" } });
		fireEvent.click(betaCheckbox);
		fireEvent.click(q("[data-new-bot-submit]", dialog)!);

		await waitFor(() =>
			expect(onCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					name: "QA Bot",
					projectIds: ["proj_beta"],
				}),
			),
		);
	});

	it("skips GET /api/v1/bots completely when cloudBotsAvailable=false and exposes a human-readable Cloud requirement", async () => {
		const botsCalls = vi.fn(async () => ({ bots: [] }));
		const createCalls = vi.fn(async () => makeCloudBot());
		const api = { bots: botsCalls, createBot: createCalls } as unknown as PikaApi;

		const { result, rerender, unmount } = renderHook(
			({ domain }: { domain: "agents" | "bots" }) =>
				useBotsWorkspace({
					api,
					client: null,
					snapshot: { status: "open", nodes: [] },
					domain,
					cloudBotsAvailable: false,
				}),
			{ initialProps: { domain: "agents" as "agents" | "bots" } },
		);

		rerender({ domain: "bots" });
		await act(async () => {
			await result.current.refreshBots();
		});

		expect(botsCalls).not.toHaveBeenCalled();
		expect(result.current.cloudUnavailable).toBe(true);
		expect(result.current.cloudUnavailableMessage).toMatch(/Cloud Bots require/i);
		expect(result.current.cloudUnavailableMessage).not.toContain("bots_cloud_required");
		expect(result.current.error).toBeNull();

		await expect(result.current.handleCreateBot({ name: "Standalone Bot", slug: "standalone-bot", preset: "proposer" })).rejects.toThrow(
			/Cloud Bots require/i,
		);
		expect(createCalls).not.toHaveBeenCalled();
		unmount();
	});

	it("latches unavailable on fallback 404 bots_cloud_required, stops re-polling, and never exposes the raw error code", async () => {
		const botsCalls = vi.fn(async () => {
			throw new ApiError(404, "bots_cloud_required", { error: "bots_cloud_required" });
		});
		const api = { bots: botsCalls } as unknown as PikaApi;

		const { result, rerender, unmount } = renderHook(
			({ domain }: { domain: "agents" | "bots" }) =>
				useBotsWorkspace({
					api,
					client: null,
					snapshot: { status: "open", nodes: [] },
					domain,
				}),
			{ initialProps: { domain: "agents" as "agents" | "bots" } },
		);

		await waitFor(() => expect(result.current.cloudUnavailable).toBe(true));
		expect(botsCalls).toHaveBeenCalledTimes(1);
		expect(result.current.cloudUnavailableMessage).toMatch(/Cloud Bots require/i);
		expect(result.current.cloudUnavailableMessage).not.toContain("bots_cloud_required");
		expect(result.current.error).toBeNull();

		// Switching tabs to Bots and calling refreshBots again must NOT spam /api/v1/bots.
		rerender({ domain: "bots" });
		await act(async () => {
			await result.current.refreshBots();
		});
		expect(botsCalls).toHaveBeenCalledTimes(1);
		unmount();
	});

	it("disables New bot and Create bot actions with clear Cloud requirement text in BotsSidebar, BotsCanvas, and NewBotDialog", async () => {
		const onCreateBot = vi.fn(async () => {
			throw new ApiError(404, "bots_cloud_required", { error: "bots_cloud_required" });
		});

		const { unmount: unmountSidebar } = render(
			<BotsSidebar bots={[]} nodes={[]} cloudUnavailable onSelectBot={() => {}} onCreateBot={onCreateBot} />,
		);
		const sidebarNewBot = q<HTMLButtonElement>("[data-new-bot]")!;
		expect(sidebarNewBot.disabled).toBe(true);
		expect(q("[data-bots-sidebar-unavailable]")?.textContent).toMatch(/Cloud Bots require/i);
		expect(document.body.textContent).not.toContain("bots_cloud_required");
		fireEvent.click(sidebarNewBot);
		expect(q("[data-new-bot-dialog]")).toBeNull();
		unmountSidebar();

		// BotsCanvas with cloudUnavailable=true disables New bot and shows explanation
		const emptyCanvasProps = makeCanvasProps({
			bots: [],
			detail: null,
			cloudUnavailable: true,
			error: null,
		});
		const { rerender: rerenderCanvas, unmount: unmountCanvas } = render(<BotsCanvas {...emptyCanvasProps} />);
		const emptyNewBot = q<HTMLButtonElement>("[data-empty-new-bot]")!;
		expect(emptyNewBot.disabled).toBe(true);
		expect(q("[data-bots-cloud-unavailable]")?.textContent).toMatch(/Cloud Bots require/i);
		expect(q("[data-bots-error]")).toBeNull();
		expect(document.body.textContent).not.toContain("bots_cloud_required");

		// Even if a legacy caller passes raw error="bots_cloud_required", BotsCanvas translates it cleanly
		rerenderCanvas(<BotsCanvas {...emptyCanvasProps} cloudUnavailable={false} error="bots_cloud_required" />);
		expect(q<HTMLButtonElement>("[data-empty-new-bot]")?.disabled).toBe(true);
		expect(q("[data-bots-cloud-unavailable]")?.textContent).toMatch(/Cloud Bots require/i);
		expect(document.body.textContent).not.toContain("bots_cloud_required");
		unmountCanvas();

		// NewBotDialog with cloudUnavailable=true disables Create bot even when Name is filled
		const { rerender: rerenderDialog } = render(
			<NewBotDialog open nodes={[]} cloudUnavailable onOpenChange={() => {}} onCreate={onCreateBot} />,
		);
		const dialog = await waitForEl("[data-new-bot-dialog]");
		expect(q("[data-new-bot-unavailable]", dialog)?.textContent).toMatch(/Cloud Bots require/i);
		fireEvent.change(q<HTMLInputElement>("[data-new-bot-name]", dialog)!, { target: { value: "QA Bot" } });
		expect(q<HTMLButtonElement>("[data-new-bot-submit]", dialog)?.disabled).toBe(true);

		// Fallback: if onCreate throws raw bots_cloud_required, NewBotDialog translates it instead of showing the raw code
		rerenderDialog(<NewBotDialog open nodes={[]} cloudUnavailable={false} onOpenChange={() => {}} onCreate={onCreateBot} />);
		fireEvent.change(q<HTMLInputElement>("[data-new-bot-name]", dialog)!, { target: { value: "QA Bot" } });
		fireEvent.click(q("[data-new-bot-submit]", dialog)!);
		await waitFor(() => expect(q("[data-new-bot-error]", dialog)?.textContent).toMatch(/Cloud Bots require/i));
		expect(q("[data-new-bot-error]", dialog)?.textContent).not.toContain("bots_cloud_required");
	});
});
