import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { CloudBotRecord } from "../src/lib/api";
import type { LogicalProject, RelayBotTarget, RelayRoom, RelayRoomMember, RelayRoomMessage, RelaySuppressedBot } from "../src/lib/types";
import { onlineSession } from "./support/fixtures";
import { firstRender, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";

afterEach(cleanup);

const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const nowIso = () => new Date().toISOString();

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function makeBot(overrides: Partial<CloudBotRecord> & { id: string; slug: string; name: string }): CloudBotRecord {
	return {
		description: "",
		avatar: "",
		hostNodeId: null,
		soulMd: "",
		memoryMd: "",
		preset: "reader",
		enabled: true,
		paused: false,
		botEpoch: 1,
		projectIds: [],
		tools: {},
		chatrooms: [],
		createdAt: Date.now(),
		updatedAt: Date.now(),
		...overrides,
	};
}

function makeProject(id: string, name: string | null, repos: string[] = []): LogicalProject {
	const at = nowIso();
	return {
		id,
		key: id,
		name,
		collapsed: false,
		published: false,
		repos: repos.map((repoKey, index) => ({
			projectId: id,
			repoKey,
			isLegacyDefault: index === 0,
			reboundTo: null,
			createdAt: at,
			updatedAt: at,
		})),
		createdAt: at,
		updatedAt: at,
	};
}

function makeMember(sessionId: string, name: string, handle?: string): RelayRoomMember {
	return {
		sessionId,
		...(handle ? { handle } : {}),
		device: "studio",
		deviceName: "Studio Mac",
		name,
		project: "pika",
		state: "idle",
		online: true,
		joinedAt: nowIso(),
	};
}

function createRoutingFetch({
	rooms,
	bots = [],
	projects = [],
	botsStatus,
	projectsStatus,
	features = ["inline_timing_v1", "model_catalog", "bots", "cloud_bots", "relay"],
	onPostMessage,
	onSaveRoom,
}: {
	rooms: { room: RelayRoom; messages: RelayRoomMessage[] }[];
	bots?: CloudBotRecord[];
	projects?: LogicalProject[];
	botsStatus?: number;
	projectsStatus?: number;
	features?: string[];
	onPostMessage?: (body: Record<string, unknown>) => Response | null;
	onSaveRoom?: (body: Record<string, unknown>) => Response | null;
}) {
	const base = createFakeServer({
		online: [onlineSession("s-lead", { name: "Lead", handle: "Milo", project: "pika" })],
		handles: { "s-lead": "Milo" },
		relayRooms: rooms,
		features,
	});
	const postedRooms: Record<string, unknown>[] = [];
	const postedMessages: Record<string, unknown>[] = [];
	let botsGetCount = 0;

	const fetchImpl: typeof fetch = async (input, init) => {
		const url = new URL(String(input), "http://localhost");
		const method = init?.method ?? "GET";
		if (method === "GET" && url.pathname === "/api/v1/bots") {
			botsGetCount += 1;
			if (botsStatus) return json({ error: "bots_cloud_required" }, botsStatus);
			return json({ bots });
		}
		if (method === "GET" && url.pathname === "/api/v1/projects") {
			if (projectsStatus) return json({ error: "not_found" }, projectsStatus);
			return json({ projects });
		}
		if (method === "POST" && url.pathname === "/api/v1/relay/rooms") {
			const parsed = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
			postedRooms.push(parsed);
			const custom = onSaveRoom?.(parsed);
			if (custom) return custom;
			const name = String(parsed.name ?? "")
				.trim()
				.replace(/^#/, "");
			const projectId = typeof parsed.projectId === "string" ? parsed.projectId : undefined;
			const topic = typeof parsed.topic === "string" ? parsed.topic : undefined;
			const at = nowIso();
			const created: RelayRoom = {
				name,
				kind: "custom",
				...(topic ? { topic } : {}),
				...(projectId ? { projectId } : {}),
				createdAt: at,
				updatedAt: at,
				messageCount: 0,
				members: [],
			};
			base.state.relayRooms.unshift({ room: created, messages: [] });
			return json({ room: created, messages: [] });
		}
		if (method === "POST" && url.pathname === "/api/v1/relay/messages") {
			const parsed = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
			postedMessages.push(parsed);
			const custom = onPostMessage?.(parsed);
			if (custom) return custom;
		}
		return base.fetch(input, init);
	};

	return { fetch: fetchImpl, postedRooms, postedMessages, base, getBotsGetCount: () => botsGetCount };
}

describe("Decoupled #room Cloud Bot mention & routing UI", () => {
	it("shows Cloud Bots (name, @slug, Paused) in @mention autocomplete and says that Everyone never wakes Bots", async () => {
		const at = nowIso();
		const server = createRoutingFetch({
			rooms: [
				{
					room: {
						name: "triage",
						kind: "custom",
						createdAt: at,
						updatedAt: at,
						messageCount: 0,
						members: [makeMember("s-lead", "Lead", "Milo")],
					},
					messages: [],
				},
			],
			bots: [
				makeBot({ id: "bot_1", slug: "triage", name: "Triage Bot", preset: "proposer", enabled: true, paused: false }),
				makeBot({ id: "bot_2", slug: "deploy", name: "Deploy Bot", preset: "operator", enabled: true, paused: true }),
				makeBot({ id: "bot_3", slug: "audit", name: "Audit Bot", preset: "reader", enabled: false, paused: false }),
			],
		});

		renderApp("/chatrooms/triage", server.fetch);
		const input = await waitFor(() => {
			const el = $<HTMLTextAreaElement>("[data-imessage-input]");
			expect(el?.placeholder).toContain("#triage");
			return el!;
		}, firstRender);

		// Wait until Cloud Bots catalog has loaded, then open `@` autocomplete.
		await waitFor(() => {
			fireEvent.change(input, { target: { value: "Check @" } });
			expect($('[data-imessage-mention-option="triage"]')).toBeTruthy();
		});

		const listbox = screen.getByRole("listbox", { name: "Mention a room member" });
		const broadcast = $('[data-imessage-mention-option="all"]', listbox)!;
		expect(broadcast.textContent).toBe("Everyone1 agent. Never wakes Bots@all");

		const triageOpt = $('[data-imessage-mention-option="triage"]', listbox)!;
		expect(triageOpt.getAttribute("data-imessage-mention-kind")).toBe("bot");
		expect(triageOpt.textContent).toContain("@triage");
		expect(triageOpt.textContent).toContain("Triage Bot");
		expect(triageOpt.textContent).toMatch(/Bot$/);
		expect($("[data-imessage-mention-paused]", triageOpt)).toBeNull();

		const deployOpt = $('[data-imessage-mention-option="deploy"]', listbox)!;
		expect(deployOpt.textContent).toContain("@deploy");
		expect(deployOpt.textContent).toContain("Deploy Bot");
		expect($("[data-imessage-mention-paused]", deployOpt)?.textContent).toBe("Paused");

		const auditOpt = $('[data-imessage-mention-option="audit"]', listbox)!;
		expect(auditOpt.textContent).toContain("@audit");
		expect($("[data-imessage-mention-paused]", auditOpt)?.textContent).toBe("Paused");

		// Typing `@everyone` matches the broadcast explanation cleanly.
		fireEvent.change(input, { target: { value: "@everyone" } });
		const everyoneMatch = $('[data-imessage-mention-option="all"]');
		expect(everyoneMatch?.textContent).toContain("Never wakes Bots");

		// Selecting a Cloud Bot inserts `@<slug> `.
		fireEvent.change(input, { target: { value: "Ask @tri" } });
		// Away from the field the menu gives way to the popovers of the buttons, and comes back with it.
		const field = $("[data-imessage-input]")!;
		fireEvent.blur(field);
		expect($("[data-imessage-mention-menu]")).toBeNull();
		fireEvent.focus(field);
		fireEvent.click($('[data-imessage-mention-option="triage"]')!);
		expect(input.value).toBe("Ask @triage ");

		// Clicking @all in the Notify popover keeps the hint on the option and updates the recipient count.
		fireEvent.click($("[data-imessage-notify-trigger]")!);
		const allChip = $('[data-imessage-notify-chip="all"]')!;
		expect(allChip.title).toContain("Never wakes Bots");
		fireEvent.click(allChip);
		expect($("[data-imessage-mention-hint]")).toBeNull();
		expect($("[data-imessage-notify-count]")?.textContent).toBe("1");

		// The composer says who the draft will reach: the Bot of the text and everyone who was chosen.
		const readout = () => $("[data-imessage-wake-forecast]")?.textContent;
		expect(readout()).toBe("Wakes Triage Bot · Notifies Milo");
		fireEvent.change(input, { target: { value: "Ask @triage and @deploy or @audit" } });
		expect(readout()).toBe("Wakes Triage Bot · Notifies Milo · Deploy Bot is paused · Audit Bot is disabled");
		fireEvent.click(allChip);
		fireEvent.change(input, { target: { value: "Ask nobody" } });
		expect(readout()).toBe("Wakes no one");
		fireEvent.change(input, { target: { value: "" } });
		expect(readout()).toBeUndefined();
	});

	it("lists the Bots of the loaded history in the rail, and the readout opens the Notify popover", async () => {
		const at = nowIso();
		const post = { room: "triage", mentions: [], urgent: false, hops: 0, at };
		const messages: RelayRoomMessage[] = [
			{
				...post,
				id: "m-1",
				seq: 1,
				from: { kind: "web" },
				text: "@triage look",
				notified: [{ sessionId: "", kind: "bot", botId: "bot_1", slug: "triage", name: "Triage Bot" }],
			},
			{ ...post, id: "m-2", seq: 2, from: { kind: "bot", botId: "bot_2", slug: "deploy", name: "Old name" }, text: "Done.", notified: [] },
		];
		const server = createRoutingFetch({
			rooms: [
				{
					room: {
						name: "triage",
						kind: "custom",
						createdAt: at,
						updatedAt: at,
						messageCount: 2,
						members: [makeMember("s-lead", "Lead", "Milo")],
						lastMessage: messages[1],
					},
					messages,
				},
			],
			bots: [
				makeBot({ id: "bot_1", slug: "triage", name: "Triage Bot" }),
				makeBot({ id: "bot_2", slug: "deploy", name: "Deploy Bot", paused: true }),
				makeBot({ id: "bot_3", slug: "audit", name: "Audit Bot" }),
			],
		});
		renderApp("/chatrooms/triage", server.fetch);
		const input = await waitFor(() => {
			const el = $<HTMLTextAreaElement>("[data-imessage-input]");
			expect(el).toBeTruthy();
			return el!;
		}, firstRender);
		// One agent, two Bots, and the owner.
		await waitFor(() => expect($("[data-imessage-manage-members]")?.textContent).toContain("4"));
		fireEvent.click($("[data-imessage-manage-members]")!);
		const lines = () => [...document.querySelectorAll("[data-imessage-cloud-bot]")].map((row) => row.textContent);
		await waitFor(() => expect(lines()).toEqual(["Triage Bot@triage", "Deploy Bot@deploy · Paused"]));

		fireEvent.click($('[data-imessage-mention-bot="triage"]')!);
		expect(input.value).toBe("@triage ");
		// Over the room, the rail would hide what it just wrote.
		await waitFor(() => expect($("[data-imessage-member-drawer]")).toBeNull());
		expect($("[data-imessage-notify-popover]")).toBeNull();
		fireEvent.click($("[data-imessage-wake-forecast]")!);
		await waitFor(() => expect($("[data-imessage-notify-popover]")).toBeTruthy());
	});

	it("says once which Bots were not woken and why, and handles 403 bot_dm_not_supported", async () => {
		const at = nowIso();
		const wokenBots: RelayBotTarget[] = [{ kind: "bot", botId: "bot_1", slug: "triage", name: "Triage Bot" }];
		const suppressedBots: RelaySuppressedBot[] = [
			{ botId: "bot_2", slug: "deploy", reason: "bot_paused" },
			{ botId: "bot_3", slug: "watcher", reason: "max_hops_exceeded" },
			{ botId: "bot_4", slug: "alerts", reason: "rate_limited" },
			{ botId: "bot_5", slug: "legacy", reason: "bot_disabled" },
		];

		const server = createRoutingFetch({
			rooms: [
				{
					room: {
						name: "ops",
						kind: "custom",
						createdAt: at,
						updatedAt: at,
						messageCount: 0,
						members: [makeMember("s-lead", "Lead", "Milo")],
					},
					messages: [],
				},
			],
			bots: [
				makeBot({ id: "bot_1", slug: "triage", name: "Triage Bot" }),
				makeBot({ id: "bot_2", slug: "deploy", name: "Deploy Bot", paused: true }),
			],
			onPostMessage: (body) => {
				if (body.room === "ops") {
					return json({
						id: "msg_bot_routing_1",
						status: "delivered",
						room: "ops",
						to: { sessionId: "#ops", name: "#ops" },
						notified: wokenBots,
						wokenBots,
						suppressedBots,
					});
				}
				if (body.to === "actor:bot:bot_1") {
					return json({ error: "bot_dm_not_supported" }, 403);
				}
				return null;
			},
		});

		const first = renderApp("/chatrooms/ops", server.fetch);
		const input = await waitFor(() => {
			const el = $<HTMLTextAreaElement>("[data-imessage-input]");
			expect(el).toBeTruthy();
			return el!;
		}, firstRender);

		fireEvent.change(input, { target: { value: "@triage @deploy @watcher @alerts @legacy check prod" } });
		fireEvent.click($("[data-imessage-send]")!);

		const routingBanner = await waitFor(() => {
			const el = $("[data-imessage-bot-routing]");
			expect(el).toBeTruthy();
			return el!;
		});
		expect([...routingBanner.querySelectorAll("p")].map((line) => line.textContent)).toEqual([
			"Deploy Bot was not woken: paused.",
			"@watcher was not woken: hop limit reached.",
			"@alerts was not woken: rate limited.",
			"@legacy was not woken: disabled.",
		]);
		// Who was woken stands under the message.
		expect($("[data-imessage-feedback]")).toBeNull();

		// Dismissing the routing banner hides it cleanly.
		fireEvent.click($("[data-imessage-dismiss-routing]", routingBanner)!);
		expect($("[data-imessage-bot-routing]")).toBeNull();
		first.unmount();

		// Direct DM targeting a Bot receives 403 bot_dm_not_supported and instructs #room @<slug> usage.
		renderApp("/chatrooms?dm=actor:bot:bot_1", server.fetch);
		const dmInput = await waitFor(() => {
			const el = $<HTMLTextAreaElement>("[data-imessage-input]");
			expect(el).toBeTruthy();
			return el!;
		});
		fireEvent.change(dmInput, { target: { value: "Hello directly" } });
		fireEvent.click($("[data-imessage-send]")!);
		const err = await waitFor(() => {
			const el = $('[data-imessage-feedback="error"]');
			expect(el).toBeTruthy();
			return el!;
		});
		expect(err.textContent).toContain("#room");
		expect(err.textContent).toContain("@<slug>");
	});

	it("renders Bot senders and one receipt for woken Bots and notified agents, and says when the hop limit stopped a wake", async () => {
		const at = nowIso();
		const messages: RelayRoomMessage[] = [
			{
				id: "m-human-0",
				seq: 1,
				room: "ops",
				from: { kind: "web" },
				text: "@triage @Milo please investigate error spike.",
				mentions: ["s-lead"],
				notified: [
					{ sessionId: "s-lead", kind: "session", handle: "Milo", name: "Lead" },
					{ sessionId: "", kind: "bot", botId: "bot_1", slug: "triage", name: "Triage Bot" },
				],
				urgent: false,
				hops: 0,
				at,
			},
			{
				id: "m-bot-2",
				seq: 2,
				room: "ops",
				from: { kind: "bot", botId: "bot_1", slug: "triage", name: "Triage Bot" },
				text: "Found elevated 502s on edge worker; looping in @deploy.",
				mentions: [],
				notified: [{ sessionId: "", kind: "bot", botId: "bot_2", slug: "deploy", name: "Deploy Bot" }],
				urgent: false,
				hops: 2,
				at,
			},
			{
				id: "m-bot-4",
				seq: 3,
				room: "ops",
				from: { kind: "bot", botId: "bot_2", slug: "deploy", name: "Deploy Bot" },
				text: "Rollback complete; @triage please write the final summary.",
				mentions: [],
				notified: [],
				urgent: false,
				hops: 4,
				at,
			},
		];

		const server = createRoutingFetch({
			bots: [makeBot({ id: "bot_1", slug: "triage", name: "Triage Bot", createdAt: 1 })],
			rooms: [
				{
					room: {
						name: "ops",
						kind: "custom",
						createdAt: at,
						updatedAt: at,
						messageCount: messages.length,
						members: [makeMember("s-lead", "Lead", "Milo")],
						lastMessage: messages.at(-1),
					},
					messages,
				},
			],
		});

		renderApp("/chatrooms/ops", server.fetch);

		const humanBubble = await waitFor(() => {
			const el = $('[data-imessage-bubble="m-human-0"]');
			expect(el).toBeTruthy();
			return el!;
		}, firstRender);
		expect($("[data-notified]", humanBubble)?.textContent).toBe("Woke Triage Bot · Notified Milo");
		expect($('[data-notified-bot="triage"]', humanBubble)?.textContent).toBe("Triage Bot");

		// The number of hops is a fact of the details, not of the stream.
		const hop2Bubble = $('[data-imessage-bubble="m-bot-2"]')!;
		expect($('[data-sender-avatar="bot"]', hop2Bubble)).toBeTruthy();
		expect($('[data-sender][data-sender-kind="bot"]', hop2Bubble)?.textContent).toBe("Triage Bot");
		expect($("[data-sender-bot-slug]", hop2Bubble)?.textContent).toBe("@triage");
		expect($("[data-notified]", hop2Bubble)?.textContent).toBe("Woke Deploy Bot");
		expect(hop2Bubble.textContent).not.toMatch(/hop/i);

		// hops = 4 (> MAX_BOT_ROOM_HOPS = 3) and the text names a Bot: the message says why nobody was woken.
		const hop4Bubble = $('[data-imessage-bubble="m-bot-4"]')!;
		await waitFor(() => expect(hop4Bubble.textContent).toContain("Hop limit reached. This message woke no Bots."));
		expect($("[data-notified]", hop4Bubble)).toBeNull();
	});

	it("creates a #room bound to a logical projectId and names the resolved Project in the tooltip of its row", async () => {
		const at = nowIso();
		const projects = [
			makeProject("proj_core", "Core Platform", ["repo:github.com/acme/core"]),
			makeProject("proj_docs", "Docs Knowledge Base", []),
		];
		const server = createRoutingFetch({
			rooms: [
				{
					room: {
						name: "existing-physical",
						kind: "custom",
						projectKey: "repo:github.com/acme/core",
						createdAt: at,
						updatedAt: at,
						messageCount: 0,
						members: [],
					},
					messages: [],
				},
			],
			projects,
		});

		renderApp("/chatrooms/existing-physical", server.fetch);
		await waitFor(() => {
			expect($("[data-imessage-active-title]")?.textContent).toBe("#existing-physical");
		}, firstRender);
		const facts = (name: string) => $(`[data-imessage-thread="room:${name}"]`)?.title;
		// Physical repo keys are strictly NOT shown as logical Projects.
		expect(facts("existing-physical")).toBe("#existing-physical");

		// Open New Room dialog and bind to logical project `proj_core`.
		fireEvent.click($("[data-imessage-new-room]")!);
		const dialog = screen.getByRole("dialog", { name: "New room" });
		const form = $("[data-imessage-room-form]", dialog)!;
		expect(form.textContent).not.toContain("Multiple rooms can belong");
		expect(form.textContent).not.toContain("never auto-pruned");

		fireEvent.change(within(form).getByLabelText("Room name"), { target: { value: "release-train" } });
		const projectTrigger = $("[data-imessage-room-project-select]", form)!;
		expect(projectTrigger.textContent).toContain("None (unscoped)");
		fireEvent.click(projectTrigger);

		const coreOption = await screen.findByRole("option", { name: "Core Platform" });
		fireEvent.pointerDown(coreOption);
		fireEvent.click(coreOption);
		await waitFor(() => {
			expect(projectTrigger.textContent).toContain("Core Platform");
		});

		fireEvent.click(within(form).getByRole("button", { name: "Create room" }));

		await waitFor(() => {
			expect($("[data-imessage-active-title]")?.textContent).toBe("#release-train");
		});
		expect(server.postedRooms.at(-1)).toEqual({
			name: "release-train",
			projectId: "proj_core",
			members: [],
		});

		await waitFor(() => expect(facts("release-train")).toBe("#release-train\nCore Platform"));
	});

	it("gracefully falls back to empty bots/projects on standalone servers returning 404 and displays raw projectId fallback", async () => {
		const at = nowIso();
		const server = createRoutingFetch({
			rooms: [
				{
					room: {
						name: "fallback-room",
						kind: "custom",
						projectId: "proj_unlisted",
						createdAt: at,
						updatedAt: at,
						messageCount: 0,
						members: [],
					},
					messages: [],
				},
			],
			botsStatus: 404,
			projectsStatus: 404,
		});

		renderApp("/chatrooms/fallback-room", server.fetch);
		await waitFor(() => {
			expect($("[data-imessage-active-title]")?.textContent).toBe("#fallback-room");
		}, firstRender);
		await waitFor(() => expect($('[data-imessage-thread="room:fallback-room"]')?.title).toBe("#fallback-room\nproj_unlisted"));
		expect($('[role="alert"]')).toBeNull();
	});

	it("skips GET /api/v1/bots completely on standalone health lacking cloud_bots", async () => {
		const at = nowIso();
		const server = createRoutingFetch({
			rooms: [
				{
					room: {
						name: "standalone-room",
						kind: "custom",
						createdAt: at,
						updatedAt: at,
						messageCount: 0,
						members: [makeMember("s-lead", "Lead", "Milo")],
					},
					messages: [],
				},
			],
			features: ["inline_timing_v1", "model_catalog", "bots", "relay"],
			botsStatus: 404,
		});

		renderApp("/chatrooms/standalone-room", server.fetch);
		await waitFor(() => {
			expect($("[data-imessage-active-title]")?.textContent).toBe("#standalone-room");
		}, firstRender);
		expect(server.getBotsGetCount()).toBe(0);
	});
});
