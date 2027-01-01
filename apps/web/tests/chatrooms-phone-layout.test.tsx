import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer } from "../src/components/messenger/Composer";
import { MessageList } from "../src/components/messenger/MessageList";
import type { ChatMessage } from "../src/components/messenger/types";
import type { ComposerController } from "../src/components/messenger/useComposer";
import { ApiContext, PikaApi } from "../src/lib/api";
import type { RelayRoom } from "../src/lib/types";
import { InspectorRoomDrilldown } from "../src/nodes/workspace/InspectorDrilldown";

afterEach(cleanup);

const ROOM: RelayRoom = {
	name: "ws-graphite",
	kind: "workspace",
	topic: "Design system",
	representative: "sess-1",
	createdAt: "2026-12-24T09:00:00Z",
	messageCount: 0,
	updatedAt: new Date().toISOString(),
	members: [
		{
			sessionId: "sess-1",
			handle: "token-verifier",
			name: "token-verifier",
			project: "pika",
			device: "studio-mac",
			state: "idle",
			online: true,
			joinedAt: "2026-12-24T09:00:00Z",
		},
		{
			sessionId: "sess-2",
			handle: "visual-critic",
			name: "visual-critic",
			project: "pika",
			device: "studio-mac",
			state: "busy",
			online: true,
			joinedAt: "2026-12-24T09:00:00Z",
		},
		{
			sessionId: "sess-3",
			handle: "docs-shell",
			name: "docs-shell",
			project: "pika",
			device: "mbp-16",
			state: "idle",
			online: true,
			joinedAt: "2026-12-24T09:00:00Z",
		},
	],
};

function stubComposer(): ComposerController {
	return {
		inputRef: createRef<HTMLTextAreaElement>(),
		fieldProps: {},
		text: "",
		bytes: 0,
		tooLong: false,
		urgent: false,
		sending: false,
		canSend: false,
		sendFeedback: null,
		selectedMentions: new Set(),
		activeMentionMatch: null,
		mentionCandidates: [],
		activeMentionIndex: 0,
		onTextChange: vi.fn(),
		onCursorChange: vi.fn(),
		onKeyDown: vi.fn(),
		onInsertMention: vi.fn(),
		onToggleMention: vi.fn(),
		onToggleUrgent: vi.fn(),
		onSend: vi.fn(async () => {}),
		focusInput: vi.fn(),
	};
}

describe("Chatrooms phone (<640px) layout invariants", () => {
	it("puts the Composer Notify popover on a single sideways-scrolling line below 640px without a permanent footer while keeping 44px chips", () => {
		const { container } = render(
			<Composer
				selection={{ kind: "room", room: "ws-graphite" }}
				activeRoom={ROOM}
				replyTo={null}
				onClearReply={vi.fn()}
				composer={stubComposer()}
			/>,
		);

		// The glued gray Notify bar is retired: one quiet Notify trigger opens a popover
		// whose chip row still scrolls sideways on phones with 44px chips.
		const trigger = container.querySelector<HTMLButtonElement>("[data-imessage-notify-trigger]")!;
		expect(trigger).not.toBeNull();
		expect(container.querySelector("[data-imessage-mention-bar]")).toBeNull();
		fireEvent.click(trigger);

		const bar = document.querySelector<HTMLElement>("[data-imessage-mention-bar]")!;
		expect(bar.className).toContain("flex-wrap");
		expect(bar.className).toContain("max-sm:flex-nowrap");
		expect(bar.className).toContain("max-sm:overflow-x-auto");

		const group = bar.querySelector<HTMLElement>('[role="group"]')!;
		expect(group.className).toContain("flex-wrap");
		expect(group.className).toContain("max-sm:flex-nowrap");

		const chips = [...bar.querySelectorAll<HTMLButtonElement>("button")];
		expect(chips.length).toBeGreaterThanOrEqual(5);
		for (const chip of chips) {
			expect(chip.className).toContain("max-sm:h-11");
			expect(chip.className).toContain("max-sm:shrink-0");
		}

		expect(document.querySelector("[data-imessage-mention-hint]")).toBeNull();
	});

	it("puts the Inspector room Notify bar on a single sideways-scrolling line below 640px with 44px chips", async () => {
		const fetchImpl = vi.fn(
			async () =>
				new Response(JSON.stringify({ room: ROOM, messages: [] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		) as unknown as typeof fetch;
		const api = new PikaApi("/", fetchImpl, false, "http://127.0.0.1");

		const { container } = render(
			<ApiContext.Provider value={api}>
				<InspectorRoomDrilldown roomName="ws-graphite" onBack={vi.fn()} onClose={vi.fn()} />
			</ApiContext.Provider>,
		);

		const notifyBar = await waitFor(() => {
			const el = container.querySelector<HTMLElement>("[data-inspector-notify-bar]");
			if (!el) throw new Error("waiting for notify bar");
			return el;
		});

		expect(notifyBar.className).toContain("flex-wrap");
		expect(notifyBar.className).toContain("max-sm:flex-nowrap");
		expect(notifyBar.className).toContain("max-sm:overflow-x-auto");
		const chips = [...notifyBar.querySelectorAll<HTMLButtonElement>("button")];
		expect(chips.length).toBeGreaterThanOrEqual(4);
		for (const chip of chips) {
			expect(chip.className).toContain("max-sm:h-11");
			expect(chip.className).toContain("max-sm:shrink-0");
		}
	});

	it("keeps message time and 44px actions beside a long sender name below 640px while the name truncates and internal facts stay out", () => {
		const msg: ChatMessage = {
			id: "m-long",
			at: new Date(Date.now() - 60_000).toISOString(),
			from: {
				kind: "session",
				sessionId: "sess-visual-critic",
				handle: "visual-critic",
				name: "visual-critic",
				title: "Viewport and contrast check",
				project: "pika-monorepo",
				device: "studio-mac",
			},
			text: "Checking phone message header wrapping.",
			urgent: false,
			hops: 0,
		};

		const { container } = render(
			<MemoryRouter>
				<MessageList
					streamRef={createRef<HTMLDivElement>()}
					messages={[msg]}
					messagesById={new Map([[msg.id, msg]])}
					canLinkSession={() => true}
					now={Date.now()}
					readerMode={false}
					highlightedId={null}
					expanded={new Set()}
					scrolledUp={false}
					roomLoadError={null}
					retryingRoom={false}
					onRetryRoom={vi.fn()}
					dmLoadError={null}
					retryingDm={false}
					onRetryDm={vi.fn()}
					emptyConversation={null}
					onAtBottomChange={vi.fn()}
					onJumpLatest={vi.fn()}
					onRead={vi.fn()}
					onInspect={vi.fn()}
					onReply={vi.fn()}
					onJumpToMessage={vi.fn()}
				/>
			</MemoryRouter>,
		);

		const head = container.querySelector<HTMLElement>("[data-imessage-msg-head]")!;
		expect(head).not.toBeNull();
		expect(head.className).not.toContain("flex-wrap");
		// The head keeps the width of three 44px actions free.
		expect(head.className).toContain("max-sm:pr-[136px]");

		// Session title, project and machine stand in the message details.
		expect(head.textContent).toMatch(/^visual-critic\d\d:\d\d$/);
		expect(head.querySelector("[data-sender]")!.className).toContain("truncate");

		const time = head.querySelector<HTMLElement>("time")!;
		expect(time.className).toContain("whitespace-nowrap");
		expect(time.className).toContain("shrink-0");
		const actions = container.querySelector<HTMLElement>("[data-message-actions]")!;
		expect(actions.className).toContain("max-sm:opacity-100");
		const buttons = [...actions.querySelectorAll<HTMLButtonElement>("button")];
		expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual(["Reply", "Copy message", "Message details"]);
		for (const button of buttons) expect(button.className).toContain("max-sm:size-11");
	});

	it("hides the byte counter below half capacity and shows it quietly at/above half, amber near the limit", () => {
		const stub = (bytes: number, tooLong = false): ComposerController => ({
			...stubComposer(),
			bytes,
			tooLong,
			text: "x".repeat(10),
			canSend: !tooLong,
		});
		const byteEl = () => document.querySelector<HTMLElement>("[data-imessage-bytes]");

		const { rerender } = render(
			<Composer
				selection={{ kind: "room", room: "ws-graphite" }}
				activeRoom={ROOM}
				replyTo={null}
				onClearReply={vi.fn()}
				composer={stub(0)}
			/>,
		);
		expect(byteEl()).toBeNull();
		const send = document.querySelector<HTMLButtonElement>("[data-imessage-send]")!;
		expect(send.getAttribute("data-slot")).toBe("composer-submit");

		rerender(
			<Composer
				selection={{ kind: "room", room: "ws-graphite" }}
				activeRoom={ROOM}
				replyTo={null}
				onClearReply={vi.fn()}
				composer={stub(20 * 1024)}
			/>,
		);
		expect(byteEl()?.textContent).toContain("20.0 KB");
		expect(byteEl()?.getAttribute("data-bytes-state")).toBe("half");

		rerender(
			<Composer
				selection={{ kind: "room", room: "ws-graphite" }}
				activeRoom={ROOM}
				replyTo={null}
				onClearReply={vi.fn()}
				composer={stub(31 * 1024)}
			/>,
		);
		expect(byteEl()?.getAttribute("data-bytes-state")).toBe("near");
		expect(byteEl()?.className).toContain("text-yellow");
	});
});
