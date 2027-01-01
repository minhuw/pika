import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ComponentProps, useRef } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NO_LIVE_AGENTS } from "../src/components/messenger/memberFace";
import { AddAgentDialog } from "../src/components/messenger/RoomDialogs";
import { RoomMembersRail } from "../src/components/messenger/RoomMembersRail";
import { Sidebar } from "../src/components/messenger/Sidebar";
import { DmHeader, RoomHeader, useTopicEditor } from "../src/components/messenger/ThreadHeader";
import type { DmThread, RoomBot, RoomThread } from "../src/components/messenger/types";
import type { RelayRoom, RelayRoomMember } from "../src/lib/types";
import { onlineSession } from "./support/fixtures";
import { renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";

vi.mock("../src/components/DocumentEmbed", () => ({
	useRoomDocumentRows: (ids: readonly string[]) => ids.map((id) => ({ id, title: `Title ${id}`, type: "text", waits: 0 })),
	DocumentRow: ({ row }: { row: { id: string; title?: string } }) => <span data-document-row={row.id}>{row.title}</span>,
}));

afterEach(cleanup);

const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const $$ = (sel: string, root: ParentNode = document) => [...root.querySelectorAll<HTMLElement>(sel)];

const member = (sessionId: string, extra: Partial<RelayRoomMember> = {}): RelayRoomMember => ({
	sessionId,
	handle: sessionId.replace(/^s-/, ""),
	title: `Work of ${sessionId}`,
	project: "pika",
	device: "mini",
	state: "idle",
	online: true,
	joinedAt: "2026-12-01T09:00:00Z",
	...extra,
});

const ROOM: RelayRoom = {
	name: "ops",
	createdAt: "2026-12-01T09:00:00Z",
	updatedAt: "2026-12-01T09:00:00Z",
	messageCount: 0,
	topic: "Keep it running",
	members: [member("s-milo"), member("s-atlas", { state: "busy" })],
	representative: "s-milo",
};
const BOTS: RoomBot[] = [
	{ botId: "b-1", slug: "pika-dev", name: "Pika Dev", paused: false },
	{ botId: "b-2", slug: "ci-watcher", name: "CI Watcher", paused: true },
];

function renderRail(props: Partial<ComponentProps<typeof RoomMembersRail>> = {}) {
	const spies = {
		onToggleMember: vi.fn(async () => {}),
		onToggleRepresentative: vi.fn(async () => {}),
		onMention: vi.fn(),
		onAddAgent: vi.fn(),
	};
	const view = (more: typeof props = {}) => (
		<MemoryRouter>
			<RoomMembersRail
				room={ROOM}
				live={NO_LIVE_AGENTS}
				bots={BOTS}
				documentIds={[]}
				memberBusyId={null}
				docked
				{...spies}
				{...props}
				{...more}
			/>
		</MemoryRouter>
	);
	const { rerender } = render(view());
	return { ...spies, update: (more: typeof props) => rerender(view(more)) };
}

const row = (id: string) => $(`[data-imessage-member="${id}"]`)!;
const openRowMenu = async (id: string) => {
	fireEvent.contextMenu(row(id), { clientX: 10, clientY: 10 });
	return screen.findByRole("menu", { name: /^Actions for/ });
};

describe("RoomMembersRail", () => {
	it("lists agents, Bots and the owner, a list item for each of the bar's count", () => {
		renderRail();
		const groups = $$("section").map((section) => section.getAttribute("aria-label"));
		expect(groups).toEqual(["Agents", "Bots", "People"]);
		expect($$("[data-imessage-member-drawer] li")).toHaveLength(ROOM.members.length + BOTS.length + 1);
		expect($$("[data-imessage-room-members] li")).toHaveLength(2);
		expect(row("s-milo").textContent).toContain("Work of s-milo");
		expect($$("[data-imessage-representative]").map((badge) => badge.closest("li"))).toEqual([row("s-milo")]);
		expect($('[data-imessage-cloud-bots] [data-imessage-cloud-bot="ci-watcher"]')?.textContent).toContain("@ci-watcher · Paused");
		expect($('[data-imessage-cloud-bot="pika-dev"]')?.textContent).not.toContain("Paused");
	});

	it("puts a mention in the composer and opens agents and Bots", () => {
		const onOpenAgent = vi.fn();
		const onOpenBot = vi.fn();
		const { onMention } = renderRail({ onOpenAgent, onOpenBot });
		fireEvent.click(screen.getByRole("button", { name: "Mention atlas" }));
		fireEvent.click(screen.getByRole("button", { name: "Mention Pika Dev" }));
		expect(onMention.mock.calls).toEqual([["atlas"], ["pika-dev"]]);
		fireEvent.click(screen.getByRole("button", { name: "Open atlas" }));
		fireEvent.click(screen.getByRole("button", { name: "Open Pika Dev" }));
		expect([onOpenAgent.mock.calls, onOpenBot.mock.calls]).toEqual([[["s-atlas"]], [["b-1"]]]);
	});

	it("leads to the page of a recorded session where no agent can be opened", () => {
		renderRail({ canLinkSession: (id) => id === "s-milo" });
		expect($('[data-imessage-open-member="s-milo"]')?.getAttribute("href")).toBe("/s/s-milo");
		expect($('[data-imessage-open-member="s-atlas"]')).toBeNull();
		expect($("[data-imessage-open-bot]")).toBeNull();
	});

	it("holds the two buttons of a row in the menu of a phone", async () => {
		const { onMention } = renderRail({ canLinkSession: (id) => id === "s-milo" });
		const itemsOf = async (name: string) => {
			fireEvent.click(screen.getByRole("button", { name: `Actions for ${name}` }));
			return within(await screen.findByRole("menu", { name: `Actions for ${name}` })).getAllByRole("menuitem");
		};
		const words = (items: HTMLElement[]) => items.map((item) => item.textContent);
		expect(words(await itemsOf("milo"))).toEqual(["Mention", "Open", "Clear rep", "Remove"]);
		expect(words(await itemsOf("atlas"))).toEqual(["Mention", "Make rep", "Remove"]);
		const [mention] = await itemsOf("Pika Dev");
		fireEvent.click(mention!);
		expect(onMention).toHaveBeenCalledExactlyOnceWith("pika-dev");
	});

	it("shows the menu button, and not the two others, where nothing can hover", () => {
		renderRail();
		const menu = $("[data-imessage-member-menu]", row("s-atlas"))!;
		expect(menu.classList).toContain("size-11");
		expect([...menu.classList].filter((name) => /hidden|flex$/.test(name))).toEqual([
			"inline-flex",
			"sm:hidden",
			"[@media(hover:none)]:inline-flex",
		]);
		expect($("[data-imessage-mention-member]", row("s-atlas"))!.parentElement!.classList).toContain("[@media(hover:none)]:hidden");
	});

	it("changes the representative and removes a member from the row menu, by right click and by key", async () => {
		const { onToggleMember, onToggleRepresentative } = renderRail();
		let menu = await openRowMenu("s-milo");
		expect(
			within(menu)
				.getAllByRole("menuitem")
				.map((item) => item.textContent),
		).toEqual(["Clear rep", "Remove"]);
		await act(async () => void fireEvent.click(within(menu).getByRole("menuitem", { name: "Clear rep" })));
		expect(onToggleRepresentative).toHaveBeenCalledWith("ops", "s-milo", true);

		fireEvent.keyDown($("button", row("s-atlas"))!, { key: "F10", shiftKey: true });
		menu = await screen.findByRole("menu", { name: "Actions for atlas" });
		expect(within(menu).getByRole("menuitem", { name: "Make rep" })).toBeTruthy();
		await act(async () => void fireEvent.click(within(menu).getByRole("menuitem", { name: "Remove" })));
		expect(onToggleMember).toHaveBeenCalledWith("ops", "s-atlas", true);
	});

	it("keeps an error in the rail until it is dismissed or the room changes", async () => {
		const onToggleMember = vi.fn(async () => {
			throw new Error("member mutation failed");
		});
		const { update } = renderRail({ onToggleMember });
		const fail = async () => {
			const menu = await openRowMenu("s-atlas");
			await act(async () => void fireEvent.click(within(menu).getByRole("menuitem", { name: "Remove" })));
			expect($("[data-imessage-member-error]")?.textContent).toContain("member mutation failed");
		};
		await fail();
		fireEvent.click(screen.getByRole("button", { name: "Dismiss member error" }));
		expect($("[data-imessage-member-error]")).toBeNull();
		await fail();
		update({ room: { ...ROOM, name: "infra" } });
		expect($("[data-imessage-member-error]")).toBeNull();
	});

	it("offers neither Remove nor Add agent in a managed room", async () => {
		renderRail({ room: { ...ROOM, kind: "workspace" } });
		expect($("[data-imessage-add-agent]")).toBeNull();
		const menu = await openRowMenu("s-atlas");
		expect(
			within(menu)
				.getAllByRole("menuitem")
				.map((item) => item.textContent),
		).toEqual(["Make rep"]);
	});

	it("offers Add agent at the end of Agents in an own room", () => {
		const { onAddAgent } = renderRail();
		const add = $("[data-imessage-add-agent]")!;
		expect(add.closest("section")?.getAttribute("aria-label")).toBe("Agents");
		fireEvent.click(add);
		expect(onAddAgent).toHaveBeenCalledOnce();
	});

	it("has Documents only when there are some, ten at first", () => {
		const { update } = renderRail();
		expect($("[data-imessage-room-documents]")).toBeNull();
		update({ documentIds: Array.from({ length: 12 }, (_, i) => `doc_${i}`) });
		expect($$("[data-document-row]")).toHaveLength(10);
		fireEvent.click(screen.getByRole("button", { name: "Show all 12" }));
		expect($$("[data-document-row]")).toHaveLength(12);
		expect($("[data-imessage-all-documents]")).toBeNull();
	});
});

describe("AddAgentDialog", () => {
	const renderDialog = (onAdd: (id: string) => Promise<void>) => {
		const onCancel = vi.fn();
		const server = createFakeServer({ online: [onlineSession("s-juno", { name: "Juno" })] });
		renderWithApi(
			<AddAgentDialog
				room={ROOM}
				onlineSessions={[onlineSession("s-juno", { name: "Juno" }), onlineSession("s-milo", { name: "Milo" })]}
				memberBusyId={null}
				onAdd={onAdd}
				onCancel={onCancel}
			/>,
			server.fetch,
		);
		return { onCancel, search: screen.getByRole("searchbox", { name: "Agent to add" }) };
	};

	it("offers agents that are not in the room, and stays open with the error when adding fails", async () => {
		const onAdd = vi.fn<(id: string) => Promise<void>>().mockRejectedValueOnce(new Error("room is full")).mockResolvedValueOnce();
		const { onCancel } = renderDialog(onAdd);
		expect($('[data-imessage-toggle-member="s-milo"]')).toBeNull();
		await act(async () => void fireEvent.click($('[data-imessage-toggle-member="s-juno"]')!));
		expect($("[data-imessage-add-error]")?.textContent).toBe("room is full");
		expect(onCancel).not.toHaveBeenCalled();
		await act(async () => void fireEvent.click($('[data-imessage-toggle-member="s-juno"]')!));
		expect(onCancel).toHaveBeenCalledOnce();
	});

	it("takes a pasted session ID, but not one that is in the room", async () => {
		const onAdd = vi.fn(async () => {});
		const { search } = renderDialog(onAdd);
		fireEvent.change(search, { target: { value: "s-milo" } });
		await screen.findByText("This agent is in the room already.");
		fireEvent.change(search, { target: { value: " 0199-pasted " } });
		await act(async () => void fireEvent.submit(search.closest("form")!));
		expect(onAdd).toHaveBeenCalledExactlyOnceWith("0199-pasted");
	});
});

function Bar({ room = ROOM, onAskDelete = () => {} }: { room?: RelayRoom; onAskDelete?: () => void }) {
	const resolvedKeyRef = useRef("room:ops");
	const topicEditor = useTopicEditor({ resolvedKey: "room:ops", resolvedKeyRef });
	return (
		<RoomHeader
			room={room}
			memberCount={5}
			membersShown
			onToggleMembers={() => {}}
			onAskDelete={onAskDelete}
			topicEditor={topicEditor}
			roomLink="https://pika.test/chatrooms/ops"
		/>
	);
}

describe("the bar and the sidebar", () => {
	const openMenu = async () => {
		fireEvent.click($("[data-imessage-room-menu]")!);
		return screen.findByRole("menu");
	};
	const items = (menu: HTMLElement) =>
		within(menu)
			.getAllByRole("menuitem")
			.map((item) => item.textContent);

	it("opens the topic form from the menu and leaves the focus in its field", async () => {
		renderWithApi(<Bar />, createFakeServer({}).fetch);
		expect($("[data-imessage-manage-members]")?.textContent).toBe("Members5");
		expect($("[data-imessage-manage-members]")?.getAttribute("aria-pressed")).toBe("true");
		const menu = await openMenu();
		expect(items(menu)).toEqual(["Edit topic", "Copy link", "Delete room"]);
		fireEvent.click(within(menu).getByRole("menuitem", { name: "Edit topic" }));
		await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
		const field = screen.getByRole<HTMLInputElement>("textbox", { name: "Room topic" });
		expect(field.value).toBe("Keep it running");
		await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
		expect(document.activeElement).toBe(field);
	});

	it("has only Copy link in a managed room", async () => {
		const writeText = vi.fn(async () => {});
		vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
		try {
			renderWithApi(<Bar room={{ ...ROOM, kind: "project" }} />, createFakeServer({}).fetch);
			const menu = await openMenu();
			expect(items(menu)).toEqual(["Copy link"]);
			await act(async () => void fireEvent.click(within(menu).getByRole("menuitem", { name: "Copy link" })));
			expect(writeText).toHaveBeenCalledWith("https://pika.test/chatrooms/ops");
		} finally {
			vi.unstubAllGlobals();
		}
	});

	const DM: DmThread = {
		kind: "dm",
		key: "dm:s-milo",
		sessionId: "s-milo",
		label: "milo",
		title: "Sidebar work",
		named: true,
		device: "mini",
		project: "pika",
		state: "idle",
		recorded: true,
		lastAt: 0,
		preview: "",
	};

	it("shows a direct message's name and title, and opens only a recorded session", async () => {
		const { unmount } = renderWithApi(<DmHeader dm={DM} />, createFakeServer({}).fetch);
		expect($("[data-imessage-header]")?.textContent).toBe("miloSidebar work");
		const menu = await openMenu();
		expect(items(menu)).toEqual(["Open session", "Copy session ID"]);
		expect($("[data-imessage-open-session]")?.getAttribute("href")).toBe("/s/s-milo");
		unmount();
		renderWithApi(<DmHeader dm={{ ...DM, recorded: false }} />, createFakeServer({}).fetch);
		expect(items(await openMenu())).toEqual(["Copy session ID"]);
	});

	it("lists rooms and direct messages in the sidebar and says what is unread", () => {
		const thread = (name: string, at: number): RoomThread => ({
			kind: "room",
			key: `room:${name}`,
			room: { ...ROOM, name },
			lastAt: at,
			preview: "Milo: done",
		});
		renderWithApi(
			<Sidebar
				search=""
				onSearchChange={() => {}}
				restingCount={3}
				roomMatches={[thread("ops", 2), thread("infra", 1)]}
				dmMatches={[DM]}
				idleOnlineMatches={[]}
				live={NO_LIVE_AGENTS}
				isUnread={(room) => room.name === "infra"}
				resolvedKey="room:ops"
				now={3}
				roomsError={null}
				retryingRooms={false}
				onRetryRooms={() => {}}
				onNewRoom={() => {}}
				onMessageAgent={() => {}}
				onSelectThread={() => {}}
			/>,
			createFakeServer({}).fetch,
		);
		expect($$('[data-room-group="rooms"] [data-imessage-thread]').map((el) => el.dataset.imessageThread)).toEqual([
			"room:ops",
			"room:infra",
		]);
		expect($$('[data-room-group="direct"] [data-imessage-thread]').map((el) => el.textContent)).toEqual(["miloIdle"]);
		expect($$("[data-unread]").map((el) => el.textContent)).toEqual(["infraUnread"]);
		expect($('[data-imessage-thread="room:infra"]')?.title).toBe("#infra\nMilo: done");
		expect(screen.getByRole("button", { name: "Message an agent" })).toBeTruthy();
	});
});
