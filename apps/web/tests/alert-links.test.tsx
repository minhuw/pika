/** A press on an alert leads to exactly what it speaks of, from every place of the app, or says that it is gone. */
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PikaDesktopBridge } from "../src/lib/desktop";
import type { AgentInfo, BotRecord, ClientMessage, NodeMessage } from "../src/nodes/contract";
import { SETTLE_MS } from "../src/nodes/onScreen";
import { saveSessionMajorMode } from "../src/nodes/workspace/majorMode";
import { type FakeNode, nodeCrypto, settle } from "./support/fakeNode";
import { firstRender } from "./support/render";
import { jsonResponse, makeAgent, reply } from "./support/workspace";
import { mountWorkspacePage } from "./support/workspaceMount";

const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const see = (selector: string) =>
	waitFor(
		() => {
			if (!q(selector)) throw new Error(`${selector} missing`);
			return q(selector)!;
		},
		{ timeout: 5_000 },
	);
const at = () => q("[data-testid='loc']")!.textContent!;

const shown: { title: string; body?: string; onclick?: () => void }[] = [];
class FakeNotification {
	static permission = "granted";
	body?: string;
	onclick?: () => void;
	constructor(
		readonly title: string,
		options?: NotificationOptions,
	) {
		this.body = options?.body;
		shown.push(this);
	}
	close() {}
}

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
	if (typeof ResizeObserver === "undefined")
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
});
beforeEach(() => {
	localStorage.clear();
	shown.length = 0;
	vi.stubGlobal("Notification", FakeNotification);
});
afterEach(() => {
	cleanup();
	delete window.electronAPI;
	vi.restoreAllMocks();
});

const bot = (id: string) =>
	({
		id,
		slug: id,
		name: `Bot ${id}`,
		description: "",
		hostNodeId: "n1",
		hostGeneration: 1,
		soulMd: "",
		memoryMd: "",
		hasUndo: false,
		permissionMode: "read-only",
		defaultModel: null,
		enabled: true,
		openNeedsCount: 0,
		createdAt: 1,
		updatedAt: 1,
	}) as unknown as BotRecord;
const target = (over: Partial<AgentInfo> = {}) => makeAgent("t", { runState: "running", completedTurn: 0, ...over });
const cut = (agents: number) =>
	target({ runState: "interrupted", interruptedByRestart: { at: 100, doing: "Running bash", restart: { id: `r${agents}`, agents } } });

interface Kind {
	event: NodeMessage;
	lands: string;
	url: string;
}
const status = (agent: AgentInfo): NodeMessage => ({ type: "agent.status", agent });
const KINDS: Record<string, Kind> = {
	waiting: {
		event: status(
			target({
				runState: "waiting_approval",
				pendingRequests: [{ id: "ask", method: "confirm", title: "Run it?", message: "", createdAt: 5 }],
			}),
		),
		lands: "[data-agent-thread='t']",
		url: "/workspace/n1/agent:t",
	},
	finished: {
		event: status(target({ runState: "idle", completedTurn: 1 })),
		lands: "[data-agent-thread='t']",
		url: "/workspace/n1/agent:t",
	},
	failed: {
		event: status(target({ runState: "idle", completedTurn: 1, failedTurn: { turn: 1 } })),
		lands: "[data-agent-thread='t']",
		url: "/workspace/n1/agent:t",
	},
	interrupted: { event: status(cut(1)), lands: "[data-agent-thread='t']", url: "/workspace/n1/agent:t" },
	"interrupted, many": { event: status(cut(4)), lands: "[data-machine-agent-row='t']", url: "/workspace/n1" },
};
const PLACES: Record<string, () => Promise<unknown>> = {
	Agents: () => see("[data-agent-thread='here']"),
	Bots: async () => {
		fireEvent.click(q("[data-rail-domain='bots']")!);
		await see("[data-bot-id='b1']");
	},
	Documents: async () => {
		fireEvent.click(await see("[data-rail-domain='documents']"));
		await waitFor(() => expect(q("[data-workspace-subview='documents']")).not.toBeNull(), firstRender);
	},
	Settings: async () => {
		act(() => void window.dispatchEvent(new CustomEvent("pika:open-settings", { detail: { section: "general" } })));
		await see("[data-client-settings]");
	},
};

const open = async (
	initialPath = "/workspace/n1/agent:here",
	server: { bots: BotRecord[]; archived?: AgentInfo[] } = { bots: [bot("b1"), bot("b2")] },
) => {
	const agents = [makeAgent("here"), target()];
	const page = await mountWorkspacePage({
		agents,
		capabilities: ["agent"],
		initialPath,
		moreRoutes: ["/workspace/documents/:documentId?"],
		fetchOverride: (url) => {
			if (url.includes("/api/health"))
				return jsonResponse({ ok: true, version: "0.4.0", basePath: "/", features: ["nodes", "documents", "cloud_bots"] });
			if (url.includes("/api/v1/documents")) return jsonResponse({ items: [] });
			if (url.includes("/api/v1/attention")) return jsonResponse({ attentionSeq: 0, items: [] });
			if (url.endsWith("/api/v1/bots")) return jsonResponse({ bots: server.bots });
			const found = server.bots.find((item) => url.endsWith(`/api/v1/bots/${item.id}`));
			if (found) return jsonResponse({ bot: found, automations: [], webhooks: [], runs: [], needs: [] });
			if (url.includes("/api/v1/bots/")) return jsonResponse({ error: "not_found" }, 404);
			return undefined;
		},
		onMessage: (msg: ClientMessage, node: FakeNode) => {
			if (msg.type === "agent.list" && msg.includeArchived) {
				reply(node, msg.id, { agents: [makeAgent("here"), ...(server.archived ?? [])] });
				return true;
			}
			return undefined;
		},
	} as Parameters<typeof mountWorkspacePage>[0]);
	await act(() => settle(30));
	const push = (event: NodeMessage) =>
		act(async () => {
			await page.fake.send(event);
			await settle(20);
		});
	// In a window in front an alert waits until the place has settled.
	const press = async () => {
		await act(() => settle(SETTLE_MS));
		expect(shown).toHaveLength(1);
		await act(async () => {
			shown[0]!.onclick!();
			await settle(60);
		});
	};
	const close = async () => {
		page.view.unmount();
		page.client.dispose();
		await act(() => settle(10));
	};
	return { ...page, server, push, press, close };
};

describe("a press on an alert", () => {
	const table = Object.keys(KINDS).flatMap((kind) => Object.keys(PLACES).map((place) => [kind, place] as const));
	it.each(table)("%s, from %s", async (kind, place) => {
		const { event, lands, url } = KINDS[kind]!;
		const page = await open();
		await PLACES[place]!();
		await page.push(event);
		await page.press();
		await see(lands);
		expect(q("[data-client-settings]")).toBeNull();
		expect(q("[data-workspace-subview='documents']")).toBeNull();
		expect(document.querySelectorAll("[data-agent-thread], [data-bots-canvas]")).toHaveLength(lands.includes("machine") ? 0 : 1);
		expect(at()).toBe(url);
		await page.close();
	});

	it("opens the thread also when that chat was last used in Code", async () => {
		saveSessionMajorMode("n1:t", "code");
		const page = await open();
		await page.push(KINDS.finished!.event);
		await page.press();
		await see("[data-agent-stream]");
		expect(q("[data-companion-agent]")).toBeNull();
		await page.close();
	});

	it("shows the machine also when the chat that is open was last used in Code", async () => {
		saveSessionMajorMode("n1:here", "code");
		const page = await open();
		await page.push(KINDS["interrupted, many"]!.event);
		await page.press();
		await see("[data-machine-agent-row='t']");
		await page.close();
	});

	it.each(Object.keys(KINDS))("desktop only sends a thread link for a completed run (%s)", async (kind) => {
		const notify = vi.fn<PikaDesktopBridge["notify"]>();
		const nothing = () => () => {};
		window.electronAPI = {
			platform: "darwin",
			getConfig: async () => ({ origin: "", basePath: "/", paired: true }),
			notify,
			closeNotification: vi.fn(),
			setBadgeCount: vi.fn(),
			onNavigate: nothing,
			onConfigChange: nothing,
			onToggleWorkspace: nothing,
		} as unknown as PikaDesktopBridge;
		const { event, lands, url } = KINDS[kind]!;
		const page = await open();
		await page.push(event);
		await page.close();
		expect(shown).toHaveLength(0);
		if (kind !== "finished" && kind !== "failed") {
			expect(notify).not.toHaveBeenCalled();
			return;
		}
		expect(notify).toHaveBeenCalledTimes(1);
		delete window.electronAPI;
		const started = await open(notify.mock.calls[0]![0].target);
		await see(lands);
		expect(at()).toBe(url);
		await started.close();
	});
});

describe("what an alert speaks of is gone", () => {
	const alone = (sentence: string) => {
		expect(document.body.textContent).toContain(sentence);
		expect(q("[data-agent-thread]")).toBeNull();
		expect(q("[data-bot-id]")).toBeNull();
	};

	it.each(Object.keys(PLACES))("says that the chat is gone and shows its machine, from %s", async (place) => {
		const page = await open();
		await PLACES[place]!();
		await page.push(KINDS.finished!.event);
		await page.push({ type: "agent.removed", agentId: "t" });
		await page.press();
		await see("[data-machine-agent-row='here']");
		alone("This chat is no longer on mac.");
		await page.close();
	});

	it("opens a chat that was archived, known to the page or not", async () => {
		const archived = target({ runState: "hibernated", completedTurn: 1, archived: true });
		const page = await open();
		await page.push(KINDS.finished!.event);
		await page.push(status(archived));
		await page.press();
		await see("[data-agent-thread='t']");
		await page.push(status(makeAgent("here", { updatedAt: 99 })));
		expect(q("[data-agent-thread='t']")).not.toBeNull();
		await page.close();

		const later = await open("/workspace/n1/agent:put-away?alert=1", {
			bots: [],
			archived: [makeAgent("put-away", { archived: true, runState: "hibernated" })],
		});
		await see("[data-agent-thread='put-away']");
		await later.close();
	});

	it("says that the machine is gone", async () => {
		for (const url of ["/workspace/n9/agent:t?alert=1", "/workspace/n9?machine=1"]) {
			const page = await open(url);
			alone("This machine is no longer there.");
			expect(at()).toBe("/workspace");
			await page.close();
		}
	});

	it("shows for a machine that is only offline what the app shows for it, and the chat once it is back", async () => {
		const page = await open();
		await page.push(KINDS.finished!.event);
		// It answers no new connection until it is back.
		const { route } = page.fake;
		page.fake.route = () => ({ send() {}, close() {} }) as unknown as ReturnType<FakeNode["route"]>;
		await act(async () => {
			page.fake.closeChannel("node_offline");
			await settle(10);
		});
		await page.press();
		expect(at()).toBe("/workspace/n1/agent:t");
		expect(document.body.textContent).not.toContain("no longer");
		expect(q("[data-agent-thread]")).toBeNull();
		page.fake.route = route;
		act(() => page.client.retry("n1"));
		await see("[data-agent-thread='t']");
		await page.close();
	});

	it("says that the bot was deleted and shows no other", async () => {
		const page = await open("/workspace?bot=b2", { bots: [bot("b1")] });
		await waitFor(() => expect(q("[data-bots-canvas]")).not.toBeNull());
		alone("This bot was deleted.");
		await page.close();
	});
});

describe("words at the place that an alert leaves", () => {
	const typed = "Half a sentence";
	const value = () => q<HTMLTextAreaElement>("[data-composer-textarea]")?.value;
	const rail = async (domain: string) => {
		fireEvent.click(q(`[data-rail-domain='${domain}']`)!);
		await act(() => settle(40));
	};
	const round = async (leave: (page: Awaited<ReturnType<typeof open>>) => Promise<unknown>) => {
		const page = await open();
		await see("[data-agent-thread='here'] [data-composer-textarea]");
		fireEvent.change(q("[data-composer-textarea]")!, { target: { value: typed } });
		expect(value()).toBe(typed);
		await leave(page);
		expect(q("[data-agent-thread='here']")).toBeNull();
		await rail("agents");
		const row = q("[data-agent-row*='here']");
		if (!q("[data-agent-thread='here']") && row) {
			fireEvent.click(row);
			await act(() => settle(40));
		}
		await see("[data-agent-thread='here'] [data-composer-textarea]");
		const kept = value();
		await page.close();
		localStorage.clear();
		shown.length = 0;
		return kept;
	};

	it("stay when the alert leads back to the chat they stand in", async () => {
		const page = await open();
		await see("[data-agent-thread='here'] [data-composer-textarea]");
		fireEvent.change(q("[data-composer-textarea]")!, { target: { value: typed } });
		await PLACES.Settings!();
		// The window is behind another one: the chat on the screen gets no alert else.
		vi.spyOn(document, "hasFocus").mockReturnValue(false);
		await page.push(
			status(
				makeAgent("here", {
					runState: "waiting_approval",
					pendingRequests: [{ id: "ask", method: "confirm", title: "Run it?", message: "", createdAt: 5 }],
				}),
			),
		);
		await page.press();
		expect(q("[data-client-settings]")).toBeNull();
		expect(value()).toBe(typed);
		await page.close();
	});

	it("meet the same as at any other change of place", async () => {
		const toChat = [
			await round(async () => {
				fireEvent.click(q("[data-agent-row*='t']:not([data-agent-row*='here'])")!);
				await act(() => settle(40));
			}),
			await round(async (page) => {
				await page.push(KINDS.finished!.event);
				await page.press();
			}),
		];
		expect(toChat[1]).toBe(toChat[0]);
	}, 60_000);
});
