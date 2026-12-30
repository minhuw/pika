/** One rule says whether a chat is on screen: its events then make no alert, and only then can it be read. */
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentInfo, BotRecord } from "../src/nodes/contract";
import { SETTLE_MS } from "../src/nodes/onScreen";
import { splitTab } from "../src/nodes/workspace/model";
import { type NodeWorkspaces, WorkspaceHub } from "../src/nodes/workspace/store";
import { nodeCrypto, settle } from "./support/fakeNode";
import { firstRender } from "./support/render";
import { jsonResponse, makeAgent } from "./support/workspace";
import { mountWorkspacePage } from "./support/workspaceMount";

const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const see = (selector: string) =>
	waitFor(() => {
		if (!q(selector)) throw new Error(`${selector} missing`);
		return q(selector)!;
	}, firstRender);

const shown: FakeNotification[] = [];
class FakeNotification {
	static permission = "granted";
	closed = false;
	body?: string;
	onclick?: () => void;
	constructor(
		readonly title: string,
		options?: NotificationOptions,
	) {
		this.body = options?.body;
		shown.push(this);
	}
	close() {
		this.closed = true;
	}
}
const says = () => shown.map(({ title, body }) => `${title}: ${body}`);

let focused = true;
let visibility: DocumentVisibilityState = "visible";
/** The browser window: whether it is in front, and whether its tab is the one shown. */
const setWindow = (next: { focused?: boolean; visibility?: DocumentVisibilityState }) =>
	act(async () => {
		focused = next.focused ?? focused;
		visibility = next.visibility ?? visibility;
		window.dispatchEvent(new Event(focused ? "focus" : "blur"));
		document.dispatchEvent(new Event("visibilitychange"));
		await settle(20);
	});

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});
beforeEach(() => {
	shown.length = 0;
	focused = true;
	visibility = "visible";
	vi.stubGlobal("Notification", FakeNotification);
	vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
	vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
	// jsdom lays nothing out and has no styles: what `hidden` hides has no box here either.
	vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function (this: Element) {
		return (this.isConnected && !this.closest(".hidden") ? [new DOMRect()] : []) as unknown as DOMRectList;
	});
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const bot = {
	id: "b1",
	slug: "b1",
	name: "Bot",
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
} as unknown as BotRecord;
const running = (id: string, over: Partial<AgentInfo> = {}) => makeAgent(id, { runState: "running", completedTurn: 0, ...over });
const DOCUMENT = { id: "doc_1", type: "text", title: "Notes", createdAt: 1_000, updatedAt: 2_000, openThreads: 0 };

/** What can happen to a chat, and what its alert says. */
const EVENTS: Record<string, [Partial<AgentInfo>, string]> = {
	waiting: [
		{ runState: "waiting_approval", pendingRequests: [{ id: "ask", method: "confirm", title: "Run it?", message: "", createdAt: 5 }] },
		"Run it?",
	],
	finished: [{ runState: "idle", completedTurn: 1 }, "Finished on mac"],
	failed: [{ runState: "idle", completedTurn: 1, failedTurn: { turn: 1 } }, "Failed on mac"],
	interrupted: [
		{ runState: "interrupted", interruptedByRestart: { at: 100, doing: "Running bash" } },
		"Interrupted by a restart on mac: Running bash",
	],
};

const openPage = async (initialPath = "/workspace/n1/agent:here", agents = [running("here"), running("other")]) => {
	const read: string[] = [];
	const page = await mountWorkspacePage({
		agents,
		capabilities: ["agent", "files", "terminal"],
		initialPath,
		moreRoutes: ["/workspace/documents/:documentId?"],
		fetchOverride: (url, init) => {
			if (url.includes("/api/health"))
				return jsonResponse({ ok: true, version: "0.4.0", basePath: "/", uid: "alice", features: ["nodes", "documents", "agent_reads"] });
			if (url.includes("/agent-reads")) {
				read.push(...(JSON.parse(String(init!.body)) as { reads: { agent: string }[] }).reads.map(({ agent }) => agent));
				return jsonResponse({ items: [], more: false });
			}
			if (url.includes("/api/v1/documents")) return jsonResponse(url.includes("doc_1") ? DOCUMENT : { items: [DOCUMENT] });
			if (url.endsWith("/api/v1/bots")) return jsonResponse({ bots: [bot] });
			if (url.endsWith("/api/v1/bots/b1")) return jsonResponse({ bot, automations: [], webhooks: [], runs: [], needs: [] });
			return undefined;
		},
	} as Parameters<typeof mountWorkspacePage>[0]);
	await act(() => settle(60));
	const push = (agent: AgentInfo) =>
		act(async () => {
			await page.fake.send({ type: "agent.status", agent });
			await settle(SETTLE_MS + 50);
		});
	const close = async () => {
		page.view.unmount();
		page.client.dispose();
		await act(() => settle(10));
	};
	return { ...page, read, push, close };
};
type Page = Awaited<ReturnType<typeof openPage>>;

const settings = (open: boolean) =>
	act(async () => {
		if (open) window.dispatchEvent(new CustomEvent("pika:open-settings", { detail: { section: "general" } }));
		else fireEvent.click(q("[data-settings-close]")!);
		await settle(40);
	});
const rail = async (domain: string) => {
	fireEvent.click(await see(`[data-rail-domain='${domain}']`));
	await act(() => settle(60));
};
const dock = async (open: boolean) => {
	await see("[data-toggle-companion]");
	if (Boolean(q("[data-companion-agent]")) !== open) fireEvent.click(q("[data-toggle-companion]")!);
	await act(() => settle(60));
	expect(Boolean(q("[data-companion-agent] [data-agent-thread='here']"))).toBe(open);
};

/** Where the owner is while something happens to the chat "here", and the way back. */
const AWAY: Record<string, [leave: () => Promise<unknown>, back: () => Promise<unknown>]> = {
	"behind Settings": [() => settings(true), () => settings(false)],
	"behind Bots": [() => rail("bots"), () => rail("agents")],
	"behind Documents": [
		async () => {
			await rail("documents");
			await see("[data-workspace-subview='documents']");
		},
		() => rail("agents"),
	],
	"in a hidden tab": [() => setWindow({ focused: false, visibility: "hidden" }), () => setWindow({ focused: true, visibility: "visible" })],
	"in a window behind others": [() => setWindow({ focused: false }), () => setWindow({ focused: true })],
};

describe("a chat that is open but not on screen", () => {
	it.each(Object.keys(AWAY).flatMap((place) => Object.keys(EVENTS).map((event) => [place, event] as const)))(
		"%s, alerts once when it is %s",
		async (place, event) => {
			const [leave, back] = AWAY[place]!;
			const [change, body] = EVENTS[event]!;
			const page = await openPage();
			await see("[data-agent-thread='here']");
			await leave();
			await page.push(running("here", change));
			expect(says()).toEqual([`here: ${body}`]);
			expect(shown[0]!.closed).toBe(false);
			expect(page.read).toEqual([]);

			await back();
			await see("[data-agent-thread='here']");
			await waitFor(() => expect(shown[0]!.closed).toBe(true));
			if (change.completedTurn) await waitFor(() => expect(page.read).toEqual(["here"]));
			await leave();
			await page.push(running("here", { ...change, updatedAt: 99 }));
			expect(says()).toHaveLength(1);
			await page.close();
		},
	);
});

describe("a chat on screen", () => {
	const quiet = async (page: Page, agent: (over: Partial<AgentInfo>) => AgentInfo, leave = () => settings(true)) => {
		for (const [change] of [EVENTS.waiting!, EVENTS.finished!, EVENTS.interrupted!]) await page.push(agent(change));
		expect(says()).toEqual([]);
		expect(page.read).toEqual([agent({}).agentId]);
		await leave();
		await page.push(agent({ ...EVENTS.interrupted![0], updatedAt: 99 }));
		expect(says()).toEqual([]);
	};

	it("makes no alert, also not when the owner leaves it afterwards", async () => {
		const page = await openPage();
		await see("[data-agent-thread='here']");
		await quiet(page, (over) => running("here", over));
		await page.close();
	});

	it("counts as told also when it is scrolled away from its end, and stays unread", async () => {
		const page = await openPage();
		const stream = await see("[data-agent-stream]");
		vi.spyOn(stream, "scrollHeight", "get").mockReturnValue(5_000);
		vi.spyOn(stream, "clientHeight", "get").mockReturnValue(500);
		stream.scrollTop = 100;
		await act(async () => {
			fireEvent.wheel(stream, { deltaY: -100 });
			fireEvent.scroll(stream);
			await settle(20);
		});
		await page.push(running("here", EVENTS.finished![0]));
		expect([says(), page.read]).toEqual([[], []]);
		await settings(true);
		await page.push(running("here", { ...EVENTS.finished![0], updatedAt: 99 }));
		expect([says(), page.read]).toEqual([[], []]);
		await page.close();
	});

	it("can be one of two side by side", async () => {
		let places!: NodeWorkspaces;
		const { get } = WorkspaceHub.prototype;
		vi.spyOn(WorkspaceHub.prototype, "get").mockImplementation(function (this: WorkspaceHub, id) {
			return (places = get.call(this, id));
		});
		const page = await openPage();
		fireEvent.click(await see("[data-agent-row*='other']"));
		await see("[data-agent-thread='other']");
		await act(async () => {
			const place = places.active!;
			places.update(place, (ws) => splitTab(ws, "agent:other", ws.activeGroupId, "right"));
			await settle(60);
		});
		expect(document.querySelectorAll("[data-agent-thread]")).toHaveLength(2);
		for (const id of ["here", "other"]) await page.push(running(id, EVENTS.finished![0]));
		expect(says()).toEqual([]);
		expect(page.read.sort()).toEqual(["here", "other"]);
		await page.close();
	});

	it("is the docked agent beside a document and beside Code, while the dock is open", async () => {
		for (const path of ["/workspace/documents/doc_1", "/workspace/n1/agent:here"]) {
			localStorage.clear();
			shown.length = 0;
			const page = await openPage(path);
			if (!path.includes("documents"))
				await act(async () => {
					fireEvent.keyDown(window, { key: "F2", code: "F2", ctrlKey: true, shiftKey: true });
					await settle(40);
				});
			await dock(true);
			await page.push(running("here", EVENTS.waiting![0]));
			expect(says()).toEqual([]);
			await dock(false);
			await page.push(running("here", EVENTS.finished![0]));
			expect(says()).toEqual(["here: Finished on mac"]);
			expect(page.read).toEqual([]);
			await dock(true);
			await waitFor(() => expect(page.read).toEqual(["here"]));
			expect(shown[0]!.closed).toBe(true);
			await page.close();
		}
	});
});

describe("on the way from one place to another", () => {
	/** The event is there in the same moment as the press, before anything has been drawn. */
	const during = async (page: Page, press: () => void, agent: AgentInfo) => {
		await act(async () => {
			const sent = page.fake.send({ type: "agent.status", agent });
			press();
			await sent;
			await settle(5);
		});
		await act(() => settle(SETTLE_MS + 50));
	};
	const go = (domain: string) => () => void fireEvent.click(q(`[data-rail-domain='${domain}']`)!);

	it.each(Object.keys(EVENTS))("makes no false alert when a chat is %s while it opens", async (event) => {
		const [change] = EVENTS[event]!;
		const page = await openPage();
		await see("[data-agent-thread='here']");
		await during(page, () => fireEvent.click(q("[data-agent-row*='other']")!), running("other", change));
		await see("[data-agent-thread='other']");
		expect(says()).toEqual([]);

		await rail("documents");
		await during(page, go("agents"), running("other", { completedTurn: 7, updatedAt: 50 }));
		await see("[data-agent-thread='other']");
		expect(says()).toEqual([]);
		await page.close();
	});

	it("leaves a chat unread that shows for a moment between Settings and the chat of an alert", async () => {
		const page = await openPage();
		await see("[data-agent-thread='here']");
		await settings(true);
		await page.push(running("here", EVENTS.finished![0]));
		await page.push(running("other", EVENTS.finished![0]));
		expect(says()).toEqual(["here: Finished on mac", "other: Finished on mac"]);
		await act(async () => {
			shown[1]!.onclick!();
			await settle(5);
		});
		await act(() => settle(SETTLE_MS + 50));
		await see("[data-agent-thread='other']");
		expect(page.read).toEqual(["other"]);
		expect(shown.map(({ closed }) => closed)).toEqual([false, true]);
		await page.close();
	});

	it("tells nothing of a chat that is interrupted when the page opens on it", async () => {
		const page = await openPage(undefined, [running("here", EVENTS.interrupted![0])]);
		await see("[data-agent-thread='here']");
		expect(says()).toEqual([]);
		await page.close();
	});
});
