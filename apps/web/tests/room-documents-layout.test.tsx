/** The one right slot of a room: a document, else the details of a message, else the members. */
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomDocumentPaneProps } from "../src/components/RoomDocumentPane";
import type { RelayRoomMessage } from "../src/lib/types";
import { onlineSession } from "./support/fixtures";
import { nodeCrypto, settle } from "./support/fakeNode";
import { installMatchMedia } from "./support/media";
import { firstRender, preloadWorkspace } from "./support/render";
import { createFakeServer } from "./support/server";
import { jsonResponse } from "./support/workspace";
import { mountWorkspacePage } from "./support/workspaceMount";

// The editor has its own tests. Here it is a field that may use Escape, under the real bar.
vi.mock("../src/documents/DocumentBeside", async () => {
	const { PaneActions, PaneFrame } = await import("../src/components/RoomDocumentPane");
	return {
		DocumentBeside: ({ id, onClose, onOpenFull }: RoomDocumentPaneProps) => (
			<PaneFrame title={id} actions={<PaneActions onClose={onClose} onOpenFull={onOpenFull} />}>
				<textarea data-fake-editor={id} aria-label="Document text" />
			</PaneFrame>
		),
	};
});

const NOTES = "doc_AAAAAAAAAAAAAAAAAAAAAA";
const PAPER = "doc_BBBBBBBBBBBBBBBBBBBBBB";
const at = "2026-12-24T09:00:00Z";
const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const message = (room: string, seq: number, text: string): RelayRoomMessage => ({
	id: `${room}-${seq}`,
	seq,
	room,
	from: { kind: "session", sessionId: "s-lead", device: "mini", name: "Lead" },
	text,
	mentions: [],
	notified: [],
	urgent: false,
	hops: 0,
	at,
});
const room = (name: string, messages: RelayRoomMessage[]) => ({
	room: {
		name,
		createdAt: at,
		updatedAt: at,
		messageCount: messages.length,
		members: [{ sessionId: "s-lead", name: "Lead", device: "mini", state: "idle" as const, online: true, joinedAt: at }],
		...(messages.length > 0 ? { lastMessage: messages.at(-1)! } : {}),
	},
	messages,
});
const summary = (id: string, type: string, title: string) => ({ id, type, title, createdAt: 1, updatedAt: 2, openThreads: 0 });

let canvasWidth = 0;
let restore: (() => void)[] = [];
let leave: (() => Promise<void>) | undefined;

/** `wide`: the window has 1280 or more. */
async function open(path: string, { wide = true } = {}) {
	restore.push(installMatchMedia((query) => query.includes("min-width: 1280px") && wide));
	const server = createFakeServer({
		online: [onlineSession("s-lead", { name: "Lead" })],
		features: ["nodes", "relay", "documents"],
		relayRooms: [
			room("alpha", [message("alpha", 1, `The notes:\n${NOTES}`), message("alpha", 2, `The paper:\n${PAPER}`)]),
			room("beta", [message("beta", 1, "Nothing here.")]),
		],
	});
	const page = await mountWorkspacePage({
		initialPath: path,
		routePattern: "/workspace/chatrooms/:room?",
		moreRoutes: ["/workspace/documents/:documentId?"],
		fetchOverride: (url, init) => {
			const { pathname } = new URL(url, "http://localhost");
			if (pathname === `/api/v1/documents/${NOTES}`) return jsonResponse(summary(NOTES, "text", "Release notes"));
			if (pathname === `/api/v1/documents/${PAPER}`) return jsonResponse(summary(PAPER, "latex", "The paper"));
			if (pathname.includes("/relay/") || pathname === "/api/health") return server.fetch(url, init);
		},
	});
	leave = async () => {
		page.view.unmount();
		page.client.dispose();
		await act(() => settle(10));
	};
	await waitFor(() => expect($("[data-imessage-bubble]")).toBeTruthy(), firstRender);
	return server;
}

const address = () => screen.getByTestId("loc").textContent;
const rail = () => $("[data-imessage-member-drawer]");
const pane = () => $("[data-imessage-document]");
const members = () => $<HTMLButtonElement>("[data-imessage-manage-members]")!;
const input = () => $<HTMLTextAreaElement>("[data-imessage-input]")!;
const stream = () => $("[data-imessage-stream]")!;
const editor = (id = NOTES) =>
	waitFor(() => $(`[data-fake-editor="${id}"]`)!, firstRender).then((node) => (expect(node).toBeTruthy(), node));
const openCard = async (id = NOTES) => {
	fireEvent.click(
		await waitFor(() => screen.getByText(id === NOTES ? "Release notes" : "The paper", { selector: "[data-open-document-card] *" })),
	);
	return editor(id);
};
const close = () => fireEvent.click($("[data-room-document-close]")!);
const goTo = async (name: string) => {
	fireEvent.click($(`[data-imessage-thread="room:${name}"]`)!);
	await waitFor(() => expect($("[data-imessage-active-title]")?.textContent).toBe(`#${name}`));
};

beforeAll(preloadWorkspace, 60_000);
beforeEach(() => {
	localStorage.clear();
	vi.stubGlobal("crypto", nodeCrypto);
	canvasWidth = 0;
	for (const [key, value] of [
		["clientWidth", (node: HTMLElement) => (node.hasAttribute("data-imessage-canvas") ? canvasWidth : 0)],
		["clientHeight", (node: HTMLElement) => (node.hasAttribute("data-imessage-stream") ? 400 : 0)],
		["scrollHeight", (node: HTMLElement) => (node.hasAttribute("data-imessage-stream") ? 3_000 : 0)],
	] as const) {
		const saved = Object.getOwnPropertyDescriptor(HTMLElement.prototype, key);
		Object.defineProperty(HTMLElement.prototype, key, {
			configurable: true,
			get(this: HTMLElement) {
				return value(this);
			},
		});
		restore.push(() => {
			if (saved) Object.defineProperty(HTMLElement.prototype, key, saved);
			else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[key];
		});
	}
});
afterEach(async () => {
	await leave?.();
	leave = undefined;
	cleanup();
	for (const undo of restore) undo();
	restore = [];
	vi.unstubAllGlobals();
	localStorage.clear();
});

describe("a document beside a room", () => {
	it("opens from its address in place of the members, who come back after Close", async () => {
		await open(`/workspace/chatrooms/alpha?doc=${NOTES}`);
		await editor();
		expect(pane()?.getAttribute("data-imessage-document")).toBe("docked");
		expect([rail(), members().getAttribute("aria-pressed")]).toEqual([null, "false"]);
		close();
		await waitFor(() => expect(rail()).toBeTruthy());
		expect([pane(), address(), members().getAttribute("aria-pressed")]).toEqual([null, "/workspace/chatrooms/alpha", "true"]);
	});

	it("leaves the room its scroll position, its draft, and the focus", async () => {
		await open("/workspace/chatrooms/alpha");
		const [field, list] = [input(), stream()];
		act(() => field.focus());
		fireEvent.change(field, { target: { value: "half a tho" } });
		list.scrollTop = 700;
		fireEvent.scroll(list);
		const kept = () => [input() === field, stream() === list, list.scrollTop, field.value, document.activeElement === field];
		await openCard();
		expect(address()).toBe(`/workspace/chatrooms/alpha?doc=${NOTES}`);
		expect(kept()).toEqual([true, true, 700, "half a tho", true]);
		close();
		await waitFor(() => expect(rail()).toBeTruthy());
		expect(kept()).toEqual([true, true, 700, "half a tho", true]);
	});

	it("keeps the end of the stream in view when the room gets narrower", async () => {
		await open("/workspace/chatrooms/alpha");
		// The browser leaves the position where it was when the lines wrap anew.
		stream().scrollTop = 2_500;
		await openCard();
		expect(stream().scrollTop).toBe(3_000);
	});

	it("stays when Escape is pressed, docked and over the room", async () => {
		await open(`/workspace/chatrooms/alpha?doc=${NOTES}`);
		fireEvent.keyDown(await editor(), { key: "Escape" });
		await act(() => settle(30));
		expect(pane()?.getAttribute("data-imessage-document")).toBe("docked");
		await leave?.();
		cleanup();

		await open(`/workspace/chatrooms/alpha?doc=${NOTES}`, { wide: false });
		fireEvent.keyDown(await editor(), { key: "Escape" });
		await act(() => settle(30));
		expect(pane()?.getAttribute("data-imessage-document")).toBe("sheet");
		expect(address()).toContain(`?doc=${NOTES}`);
		close();
		await waitFor(() => expect(pane()).toBeNull());
	});

	it("opens over the room when both do not fit, also in a wide window", async () => {
		canvasWidth = 1_039;
		await open(`/workspace/chatrooms/alpha?doc=${NOTES}`);
		await editor();
		expect(pane()?.getAttribute("data-imessage-document")).toBe("sheet");
		await leave?.();
		cleanup();
		canvasWidth = 1_040;
		await open(`/workspace/chatrooms/alpha?doc=${NOTES}`);
		await editor();
		expect(pane()?.getAttribute("data-imessage-document")).toBe("docked");
	});

	it("goes when another room is chosen", async () => {
		await open(`/workspace/chatrooms/alpha?doc=${NOTES}`);
		await editor();
		await goTo("beta");
		expect([pane(), address(), Boolean(rail())]).toEqual([null, "/workspace/chatrooms/beta", true]);
	});
});

describe("the members of a room", () => {
	it("stay as the owner left them, through rooms, documents, details, and a reload", async () => {
		await open("/workspace/chatrooms/alpha");
		expect(rail()).toBeTruthy();
		await goTo("beta");
		expect(rail()).toBeTruthy();
		fireEvent.click(members());
		expect(rail()).toBeNull();
		await goTo("alpha");
		expect(rail()).toBeNull();
		await openCard();
		close();
		await waitFor(() => expect(pane()).toBeNull());
		fireEvent.click($('[data-imessage-inspect="alpha-1"]')!);
		fireEvent.click(within($("[data-imessage-reader]")!).getByRole("button", { name: "Close reader" }));
		expect([rail(), $("[data-imessage-reader]")]).toEqual([null, null]);
		await leave?.();
		cleanup();
		await open("/workspace/chatrooms/alpha");
		expect(rail()).toBeNull();
	});

	it("give way to details, and Members brings them back from under anything", async () => {
		await open("/workspace/chatrooms/alpha");
		fireEvent.click($('[data-imessage-inspect="alpha-1"]')!);
		expect([rail(), Boolean($("[data-imessage-reader]"))]).toEqual([null, true]);
		fireEvent.click(members());
		expect([Boolean(rail()), $("[data-imessage-reader]")]).toEqual([true, null]);

		await openCard();
		expect(rail()).toBeNull();
		fireEvent.click(members());
		await waitFor(() => expect([Boolean(rail()), pane()]).toEqual([true, null]));
	});

	it("give the slot to the details of a message when a document is open", async () => {
		await open(`/workspace/chatrooms/alpha?doc=${NOTES}`);
		await editor();
		fireEvent.click($('[data-imessage-inspect="alpha-1"]')!);
		await waitFor(() => expect([pane(), Boolean($("[data-imessage-reader]"))]).toEqual([null, true]));
	});

	it("open over a room below 1280, closed at first, without a change of the choice", async () => {
		await open("/workspace/chatrooms/alpha", { wide: false });
		expect(rail()).toBeNull();
		fireEvent.click(members());
		await waitFor(() => expect(screen.getByRole("dialog", { name: "Room members" }).contains(rail())).toBe(true));
		fireEvent.click(members());
		await waitFor(() => expect(rail()).toBeNull());
		await leave?.();
		cleanup();
		await open("/workspace/chatrooms/alpha");
		expect(rail()).toBeTruthy();
	});
});
