// @vitest-environment jsdom
/** Incoming/outbound Agent ↔ Agent/Bot/#room collaboration strips, quiet transcript footer, and owner/overflow Assign menu. */
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PikaApi } from "../src/lib/api";
import type { AgentAttachEntry, AgentInfo } from "../src/nodes/contract";
import { AgentOwnerMenu } from "../src/nodes/workspace/AgentBotMenu";
import { AgentOverflowMenu, AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import type { BotCatalogEntry } from "../src/nodes/workspace/cloudCollaboration";
import {
	collaborationDedupeKey,
	collaborationFromEntry,
	collaborationFromFailedRelayTool,
	collaborationPeerLabel,
	collaborationStatus,
	collaborationTags,
	collectRelayExpiredIds,
	reconcileCollaborationDelivery,
	stripRelayMessageWrapper,
	withCollaborationExpiry,
} from "../src/nodes/workspace/collaboration";
import { ThreadTabShell } from "../src/nodes/workspace/ThreadTabShell";
import { groupTranscriptEntries, type WorklogBlock } from "../src/nodes/workspace/WorklogGroup";
import { DEFAULT_HOME, makeAgent, makeThread } from "./support/workspace";

beforeAll(() => {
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
const qa = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => [...root.querySelectorAll<T>(sel)];

const agent = (over: Partial<AgentInfo> = {}) =>
	makeAgent({ agentId: "ag-1", sessionId: "sess-agent", rootSessionId: "sess-agent", name: "Researcher", runState: "idle", ...over });

const transcript = (
	entries: AgentAttachEntry[],
	extra: Partial<ComponentProps<typeof AgentThreadView>> = {},
	over: Partial<AgentInfo> = {},
) =>
	render(
		<AgentThreadView
			node="n1"
			nodeName="mac"
			home={DEFAULT_HOME}
			agent={agent(over)}
			thread={makeThread({ agentId: "ag-1", sessionId: "sess-agent", runState: "idle", entries })}
			connected
			onAttach={() => {}}
			onDetach={() => {}}
			onCommand={async () => {}}
			onRespond={async () => {}}
			onStop={async () => {}}
			{...extra}
		/>,
	);

const userEntry = (id: string, text: string): AgentAttachEntry => ({
	type: "message",
	id,
	timestamp: "2026-12-07T10:00:00.000Z",
	message: { role: "user", content: [{ type: "text", text }] },
});

const assistantEntry = (id: string, content: unknown[], timestamp = "2026-12-07T10:00:01.000Z"): AgentAttachEntry => ({
	type: "message",
	id,
	timestamp,
	message: { role: "assistant", content },
});

const toolResultEntry = (
	id: string,
	toolCallId: string,
	toolName: string,
	text: string,
	options: { isError?: boolean; details?: unknown } = {},
): AgentAttachEntry => ({
	type: "message",
	id,
	timestamp: "2026-12-07T10:00:02.000Z",
	message: {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError: options.isError ?? false,
		...(options.details !== undefined ? { details: options.details } : {}),
	},
});

const relayMessageEntry = (details: unknown, content: string, id = "e-relay-msg"): AgentAttachEntry => ({
	type: "custom_message",
	id,
	customType: "relay-message",
	display: true,
	timestamp: "2026-12-07T10:00:00.000Z",
	content,
	details,
});

const relayReceivedEntry = (data: unknown, id = "e-relay-received"): AgentAttachEntry => ({
	type: "custom",
	id,
	customType: "relay-received",
	data,
});

const relaySentEntry = (data: unknown, id = "e-relay-sent"): AgentAttachEntry => ({
	type: "custom",
	id,
	customType: "relay-sent",
	data,
});

const relayNoticeEntry = (details: unknown, id = "e-relay-notice"): AgentAttachEntry => ({
	type: "custom_message",
	id,
	customType: "relay-notice",
	display: true,
	timestamp: "2026-12-07T10:05:00.000Z",
	content: "[relay] Your message expired and was dropped.",
	details,
});

const fromPeer = {
	kind: "session",
	sessionId: "sess-peer-0123456789",
	handle: "pika-dev",
	name: "Atlas",
	device: "mini",
	deviceName: "mini",
	project: "pika",
};

const LONG_INBOUND =
	"Please review the release notes for pika-012-release before we publish the cut.\nThe draft covers the new collaboration strips, and I want a second pair of eyes on the migration section and the rollback steps before the owner signs off on the release.";

describe("relay collaboration entries (packages/agent-modules/pika/relay shapes)", () => {
	it("parses relay-message / relay-received / relay-sent and dedupes relay twins by message id", () => {
		const message = collaborationFromEntry(
			relayMessageEntry({ id: "m-1", from: fromPeer, room: "pika-012-release", text: "hello" }, "raw"),
		)!;
		const received = collaborationFromEntry(relayReceivedEntry({ id: "m-1", from: fromPeer, room: "pika-012-release", text: "hello" }))!;
		expect(message.direction).toBe("inbound");
		expect(message.source).toBe("relay-message");
		expect(message.room).toBe("pika-012-release");
		expect(message.text).toBe("hello");
		expect(collaborationPeerLabel(message.peer)).toBe("@pika-dev");
		expect(collaborationDedupeKey(message)).toBe(collaborationDedupeKey(received));

		const sent = collaborationFromEntry(
			relaySentEntry({
				id: "m-2",
				room: "pika-012-release",
				mentions: ["pika-dev"],
				text: "ship it",
				urgent: false,
				status: "delivered",
				at: "2026-12-07T10:00:03.000Z",
			}),
		)!;
		expect(sent.direction).toBe("outbound");
		expect(sent.status).toBe("delivered");
		// A raw mention request is not confirmation that anyone woke.
		expect(collaborationStatus(sent)).toEqual({ label: "Delivered", tone: "delivered" });
		const reconciled = reconcileCollaborationDelivery(sent, {
			id: "m-2",
			status: "delivered",
			room: "pika-012-release",
			notified: [{ kind: "session", sessionId: "sess-peer", handle: "pika-dev" }],
			wokenBots: [{ kind: "bot", botId: "b-1", slug: "ci-watcher", name: "CI Watcher" }],
			unmatched: ["ghost"],
			ambiguous: [{ token: "pika", members: [] }],
			suppressedBots: [{ botId: "b-2", slug: "paused-bot", reason: "bot_paused" }],
		});
		expect(collaborationStatus(reconciled)).toEqual({
			label: "Woke @ci-watcher · Notified @pika-dev",
			tone: "delivered",
			note: "unmatched @ghost · ambiguous @pika · not woken @paused-bot",
		});
		// Offline mailbox recipients appear in `notified`; they must read Notified, never Woke.
		const notifiedOnly = reconcileCollaborationDelivery(sent, {
			id: "m-2",
			status: "delivered",
			room: "pika-012-release",
			notified: [{ kind: "session", sessionId: "sess-offline", handle: "atlas" }],
		});
		expect(collaborationStatus(notifiedOnly)).toEqual({ label: "Notified @atlas", tone: "delivered" });
		const wokenOnly = reconcileCollaborationDelivery(sent, {
			id: "m-2",
			status: "delivered",
			room: "pika-012-release",
			notified: [],
			wokenBots: [{ kind: "bot", botId: "b-1", slug: "ci-watcher", name: "CI Watcher" }],
		});
		expect(collaborationStatus(wokenOnly)).toEqual({ label: "Woke @ci-watcher", tone: "delivered" });
		// The server includes woken bots in BOTH `wokenBots` and `notified`; the same bot must appear once.
		const duplicateWoken = reconcileCollaborationDelivery(sent, {
			id: "m-2",
			status: "delivered",
			room: "pika-012-release",
			notified: [
				{ kind: "session", sessionId: "sess-peer", handle: "pika-dev" },
				{ kind: "bot", botId: "b-1", slug: "ci-watcher", name: "CI Watcher" },
			],
			wokenBots: [{ kind: "bot", botId: "b-1", slug: "ci-watcher", name: "CI Watcher" }],
		});
		expect(collaborationStatus(duplicateWoken)).toEqual({ label: "Woke @ci-watcher · Notified @pika-dev", tone: "delivered" });
		const onlyWokenBotInBoth = reconcileCollaborationDelivery(sent, {
			id: "m-2",
			status: "delivered",
			room: "pika-012-release",
			notified: [{ kind: "bot", botId: "b-1", slug: "ci-watcher", name: "CI Watcher" }],
			wokenBots: [{ kind: "bot", botId: "b-1", slug: "ci-watcher", name: "CI Watcher" }],
		});
		expect(collaborationStatus(onlyWokenBotInBoth)).toEqual({ label: "Woke @ci-watcher", tone: "delivered" });
		// No notified targets confirmed: still Delivered, never Woke.
		const unmatchedOnly = reconcileCollaborationDelivery(sent, {
			id: "m-2",
			status: "delivered",
			room: "pika-012-release",
			notified: [],
			unmatched: ["ghost"],
		});
		expect(collaborationStatus(unmatchedOnly)).toEqual({
			label: "Delivered",
			tone: "delivered",
			note: "unmatched @ghost",
		});
		// Durable relay-notice expiry wins over queued/delivered status.
		const expiredEntries = [
			relaySentEntry({ id: "m-exp", room: "pika-012-release", text: "queued msg", status: "queued" }),
			relayNoticeEntry({ id: "m-exp", to: { sessionId: "#pika-012-release" }, status: "expired" }),
		];
		expect([...collectRelayExpiredIds(expiredEntries)]).toEqual(["m-exp"]);
		const queued = collaborationFromEntry(expiredEntries[0]!)!;
		expect(collaborationStatus(withCollaborationExpiry(queued, collectRelayExpiredIds(expiredEntries)))).toEqual({
			label: "Expired",
			tone: "failed",
		});

		const direct = collaborationFromEntry(
			relaySentEntry({ id: "m-3", to: "sess-other-01234567", label: "Milo on mini · pika", text: "ping", status: "queued" }),
		)!;
		expect(collaborationPeerLabel(direct.peer)).toBe("@Milo");
		expect(collaborationStatus(direct)).toEqual({ label: "Pending", tone: "pending" });

		const failed = collaborationFromFailedRelayTool("relay_send", { to: "Milo", text: "ping" }, "e-tr", "tc-1")!;
		expect(failed.status).toBe("failed");
		expect(collaborationStatus(failed)).toEqual({ label: "Failed", tone: "failed" });
		expect(collaborationStatus(collaborationFromEntry(relaySentEntry({ id: "m-4", room: "x", text: "t", status: "expired" }))!)).toEqual({
			label: "Expired",
			tone: "failed",
		});
	});

	it("derives expired delivery copies immutably instead of mutating cached settled worklogs", () => {
		const entries: AgentAttachEntry[] = [
			userEntry("u-1", "Post the note"),
			assistantEntry("a-1", [
				{ type: "toolCall", id: "tc-cache", name: "relay_send", arguments: { room: "pika-012-release", text: "cached note" } },
			]),
			relaySentEntry({ id: "m-cache", room: "pika-012-release", text: "cached note", status: "delivered" }),
			toolResultEntry("tr-1", "tc-cache", "relay_send", "Posted message m-cache.", {
				details: { id: "m-cache", status: "delivered", room: "pika-012-release", notified: [] },
			}),
			assistantEntry("a-2", [{ type: "text", text: "Done." }], "2026-12-07T10:00:05.000Z"),
		];
		const before = groupTranscriptEntries(entries);
		const beforeWorklog = before.find((item): item is WorklogBlock => item.kind === "worklog")!;
		const beforeEvent = beforeWorklog.collaboration?.find((event) => event.messageId === "m-cache");
		expect(beforeEvent?.status).toBe("delivered");

		const tailToolCall = assistantEntry("a-tail", [{ type: "toolCall", id: "tc-tail", name: "read", arguments: { path: "docs/x.md" } }]);
		const withNoticeEntries = [
			...entries,
			tailToolCall,
			relayNoticeEntry({ id: "m-cache", to: { sessionId: "#pika-012-release" }, status: "expired" }),
		];
		const after = groupTranscriptEntries(withNoticeEntries);
		const afterWorklog = after.find((item): item is WorklogBlock => item.kind === "worklog")!;
		expect(afterWorklog.collaboration?.find((event) => event.messageId === "m-cache")?.status).toBe("expired");
		expect(afterWorklog).not.toBe(beforeWorklog);
		// Earlier cached grouped items must stay untouched.
		expect(beforeWorklog.collaboration?.find((event) => event.messageId === "m-cache")?.status).toBe("delivered");
		expect(beforeEvent?.status).toBe("delivered");
		// Removing the relay-notice restores the unexpired prefix from cache (no stale Expired).
		const withoutNotice = groupTranscriptEntries([...entries, tailToolCall]);
		const liveWorklog = withoutNotice.find((item): item is WorklogBlock => item.kind === "worklog")!;
		expect(liveWorklog.collaboration?.find((event) => event.messageId === "m-cache")?.status).toBe("delivered");
	});

	it("derives wake tags without the hop count and strips the relay header wrapper for fallback content", () => {
		const inbound = collaborationFromEntry(
			relayMessageEntry(
				{ id: "m-5", from: fromPeer, room: "pika-012-release", mentions: ["sess-agent"], text: "review this", hops: 2 },
				"raw",
			),
		)!;
		expect(collaborationTags(inbound)).toEqual(["mention"]);
		expect(stripRelayMessageWrapper("[relay] Message m-5 in room #x from Milo:\n\nbody text\n\naction text")).toBe("body text");
		expect(stripRelayMessageWrapper("plain body")).toBe("plain body");
		expect(collaborationPeerLabel({ kind: "web" })).toBe("Your user");
		expect(collaborationPeerLabel({ kind: "bot", slug: "ci-watcher" })).toBe("@ci-watcher");
	});
});

describe("Agent transcript collaboration strips", () => {
	it("renders an inbound strip at the turn start with sender/room links, tags, time, and a Show full toggle", () => {
		const onSelectChatroom = vi.fn();
		const entries: AgentAttachEntry[] = [
			relayMessageEntry(
				{
					id: "m-1",
					from: fromPeer,
					room: "pika-012-release",
					text: LONG_INBOUND,
					urgent: false,
					hops: 1,
					replyTo: "m-0",
					mentions: ["sess-agent"],
					sentAt: "2026-12-07T10:00:00.000Z",
				},
				`[relay] Message m-1 in room #pika-012-release from pika-dev:\n\n${LONG_INBOUND}`,
			),
			// The durable twin the relay also appends; the strip must appear once.
			relayReceivedEntry({ id: "m-1", from: fromPeer, room: "pika-012-release", text: LONG_INBOUND, at: "2026-12-07T10:00:00.000Z" }),
			assistantEntry("a-1", [{ type: "text", text: "On it." }]),
		];
		transcript(entries, { onSelectChatroom });

		const strips = qa("[data-collaboration-strip='inbound']");
		expect(strips).toHaveLength(1);
		const strip = strips[0]!;
		expect(strip.className).toContain("border-l-2");
		expect(q("[data-collaboration-arrow='inbound']", strip)).not.toBeNull();
		expect(q("[data-collaboration-peer]", strip)?.textContent).toBe("@pika-dev");
		expect(q("[data-collaboration-tags]", strip)?.textContent).toContain("mention");
		expect(q("[data-collaboration-tags]", strip)?.textContent).not.toContain("hop");
		expect(q("[data-collaboration-time]", strip)).not.toBeNull();

		const roomLink = q("[data-collaboration-room-link='pika-012-release']", strip)!;
		expect(roomLink.textContent).toBe("#pika-012-release");
		fireEvent.click(roomLink);
		expect(onSelectChatroom).toHaveBeenCalledWith("pika-012-release");

		const preview = q("[data-collaboration-preview]", strip)!;
		expect(preview.textContent).toBe(LONG_INBOUND);
		expect(preview.className).toContain("line-clamp-3");
		const toggle = q("[data-collaboration-toggle]", strip)!;
		expect(toggle.textContent).toBe("Show full");
		fireEvent.click(toggle);
		expect(q("[data-collaboration-toggle]", strip)?.textContent).toBe("Collapse");
		expect(q("[data-collaboration-preview]", strip)?.className).not.toContain("line-clamp-3");
	});

	it("renders an inbound Bot sender strip and a direct delivered outbound strip to an agent handle", () => {
		const entries: AgentAttachEntry[] = [
			relayMessageEntry(
				{
					id: "m-bot",
					from: { kind: "bot", botId: "bot-9", slug: "ci-watcher", name: "CI Watcher" },
					text: "Build 42 passed on main.",
					sentAt: "2026-12-07T10:00:00.000Z",
				},
				"[relay] Message m-bot from ci-watcher:\n\nBuild 42 passed on main.",
			),
			assistantEntry("a-1", [
				{ type: "toolCall", id: "tc-direct", name: "relay_send", arguments: { to: "ci-watcher", text: "Thanks for the green build." } },
			]),
			relaySentEntry({
				id: "m-out",
				to: "sess-bot-0123456789",
				label: "ci-watcher on mini",
				text: "Thanks for the green build.",
				status: "delivered",
				at: "2026-12-07T10:00:03.000Z",
			}),
			toolResultEntry("tr-1", "tc-direct", "relay_send", "Delivered message m-out to ci-watcher."),
		];
		transcript(entries);

		const inbound = q("[data-collaboration-strip='inbound']")!;
		expect(q("[data-collaboration-peer]", inbound)?.textContent).toBe("@ci-watcher");
		expect(q("[data-collaboration-preview]", inbound)?.textContent).toBe("Build 42 passed on main.");

		const outbound = q("[data-collaboration-strip='outbound']")!;
		expect(q("[data-collaboration-peer]", outbound)?.textContent).toBe("@ci-watcher");
		expect(q("[data-collaboration-status='delivered']", outbound)?.textContent).toBe("Delivered");
		expect(q("[data-collaboration-preview]", outbound)?.textContent).toBe("Thanks for the green build.");
	});

	it("renders a symmetric outbound strip for a relay_send room post while keeping the raw tool in the worklog", () => {
		const onSelectChatroom = vi.fn();
		const outgoing = "Release notes are ready for review in docs/specs — please check the rollback section.";
		const entries: AgentAttachEntry[] = [
			userEntry("u-1", "Post the release notes to the room"),
			assistantEntry("a-1", [
				{ type: "thinking", thinking: "Notify the review room about the release notes." },
				{
					type: "toolCall",
					id: "tc-relay",
					name: "relay_send",
					arguments: { room: "pika-012-release", mentions: ["pika-dev"], text: outgoing },
				},
			]),
			relaySentEntry({
				id: "m-9",
				room: "pika-012-release",
				mentions: ["pika-dev"],
				text: outgoing,
				urgent: false,
				status: "delivered",
				at: "2026-12-07T10:00:03.000Z",
			}),
			toolResultEntry("tr-1", "tc-relay", "relay_send", "Posted message m-9 to room #pika-012-release (notified pika-dev).", {
				details: {
					id: "m-9",
					status: "delivered",
					room: "pika-012-release",
					notified: [{ kind: "session", sessionId: "sess-peer", handle: "pika-dev" }],
				},
			}),
			assistantEntry("a-2", [{ type: "text", text: "Posted." }], "2026-12-07T10:00:04.000Z"),
		];
		transcript(entries, { onSelectChatroom });

		const strip = q("[data-collaboration-strip='outbound']")!;
		expect(strip).not.toBeNull();
		expect(strip.className).toContain("border-l-2");
		expect(strip.className).toContain("border-line");
		expect(q("[data-collaboration-arrow='outbound']", strip)).not.toBeNull();
		expect(q("[data-collaboration-preview]", strip)?.textContent).toBe(outgoing);
		expect(q("[data-collaboration-status='delivered']", strip)?.textContent).toBe("Notified @pika-dev");
		const roomLink = q("[data-collaboration-room-link='pika-012-release']", strip)!;
		fireEvent.click(roomLink);
		expect(onSelectChatroom).toHaveBeenCalledWith("pika-012-release");

		// The raw relay_send tool call is still inspectable in the Thought/Worklog accordion.
		const summary = q("[data-worklog-summary]")!;
		expect(summary).not.toBeNull();
		fireEvent.click(summary);
		expect(q("[data-worklog-step*='tc-relay']")).not.toBeNull();
	});

	it("renders a Failed outbound strip from a failed relay_send tool result with no relay-sent entry", () => {
		const entries: AgentAttachEntry[] = [
			userEntry("u-1", "Ping Milo"),
			assistantEntry("a-1", [{ type: "toolCall", id: "tc-fail", name: "relay_send", arguments: { to: "Milo", text: "ping" } }]),
			toolResultEntry("tr-1", "tc-fail", "relay_send", "relay_send failed: this session is not connected to pika relay.", {
				isError: true,
			}),
		];
		transcript(entries);

		const strip = q("[data-collaboration-strip='outbound']")!;
		expect(strip).not.toBeNull();
		expect(q("[data-collaboration-peer]", strip)?.textContent).toBe("@Milo");
		expect(q("[data-collaboration-status='failed']", strip)?.textContent).toBe("Failed");
		expect(q("[data-collaboration-preview]", strip)?.textContent).toBe("ping");
	});

	it("renders a relay_room send (action=send) as a Delivered outbound strip", () => {
		const outgoing = "Status update for the room.";
		const entries: AgentAttachEntry[] = [
			assistantEntry("a-1", [
				{ type: "toolCall", id: "tc-room", name: "relay_room", arguments: { action: "send", room: "pika-012-release", text: outgoing } },
			]),
			relaySentEntry({ id: "m-10", room: "pika-012-release", text: outgoing, status: "delivered", at: "2026-12-07T10:00:03.000Z" }),
			toolResultEntry("tr-1", "tc-room", "relay_room", "Posted message m-10 to room #pika-012-release.", {
				details: { sent: { status: "delivered", room: "pika-012-release" } },
			}),
		];
		const onSelectChatroom = vi.fn();
		transcript(entries, { onSelectChatroom });

		const strip = q("[data-collaboration-strip='outbound']")!;
		expect(strip).not.toBeNull();
		expect(q("[data-collaboration-room-link='pika-012-release']", strip)?.textContent).toBe("#pika-012-release");
		expect(q("[data-collaboration-status='delivered']", strip)?.textContent).toBe("Delivered");
	});

	it("shows Delivered instead of Woke for unmatched mentions and marks durable relay expiry as Expired", () => {
		const outgoing = "Please check the release checklist.";
		const entries: AgentAttachEntry[] = [
			assistantEntry("a-1", [
				{
					type: "toolCall",
					id: "tc-unmatched",
					name: "relay_send",
					arguments: { room: "pika-012-release", mentions: ["ghost"], text: outgoing },
				},
			]),
			relaySentEntry({ id: "m-u", room: "pika-012-release", mentions: ["ghost"], text: outgoing, status: "delivered" }),
			toolResultEntry("tr-1", "tc-unmatched", "relay_send", "Posted message m-u.", {
				details: {
					id: "m-u",
					status: "delivered",
					room: "pika-012-release",
					notified: [],
					unmatched: ["ghost"],
					suppressedBots: [{ botId: "b-2", slug: "paused-bot", reason: "bot_paused" }],
				},
			}),
			assistantEntry("a-2", [{ type: "text", text: "Sent." }], "2026-12-07T10:00:04.000Z"),
		];
		transcript(entries);
		const strip = q("[data-collaboration-strip='outbound']")!;
		expect(q("[data-collaboration-status='delivered']", strip)?.textContent).toBe("Delivered");
		expect(strip.textContent ?? "").not.toContain("Woke");
		expect(q("[data-collaboration-status-note]", strip)?.textContent).toContain("unmatched @ghost");
		expect(q("[data-collaboration-status-note]", strip)?.textContent).toContain("not woken @paused-bot");

		cleanup();
		const expiredEntries: AgentAttachEntry[] = [
			assistantEntry("a-exp", [
				{ type: "toolCall", id: "tc-exp", name: "relay_send", arguments: { room: "pika-012-release", text: "queued note" } },
			]),
			relaySentEntry({ id: "m-exp", room: "pika-012-release", text: "queued note", status: "queued" }),
			toolResultEntry("tr-exp", "tc-exp", "relay_send", "Queued message m-exp.", {
				details: { id: "m-exp", status: "queued", room: "pika-012-release", notified: [] },
			}),
			relayNoticeEntry({ id: "m-exp", to: { sessionId: "#pika-012-release" }, status: "expired" }),
		];
		transcript(expiredEntries);
		const expired = q("[data-collaboration-strip='outbound']")!;
		expect(q("[data-collaboration-status='failed']", expired)?.textContent).toBe("Expired");
	});

	it("resolves a failed relay_send tool result across an intervening inbound receipt without dropping the strip or leaving a running step", () => {
		const entries: AgentAttachEntry[] = [
			userEntry("u-1", "Post to the room"),
			assistantEntry("a-1", [
				{ type: "thinking", thinking: "Send the status update to the room." },
				{ type: "toolCall", id: "tc-relay", name: "relay_send", arguments: { room: "pika-012-release", text: "ping" } },
			]),
			relayMessageEntry(
				{ id: "m-inbound", from: fromPeer, room: "pika-012-release", text: "Intervening inbound receipt" },
				"[relay] inbound",
			),
			toolResultEntry("tr-1", "tc-relay", "relay_send", "relay_send failed: relay unavailable.", { isError: true }),
		];
		transcript(entries);

		const strip = q("[data-collaboration-strip='outbound']")!;
		expect(strip).not.toBeNull();
		expect(q("[data-collaboration-status='failed']", strip)?.textContent).toBe("Failed");
		const summary = q("[data-worklog-summary]")!;
		fireEvent.click(summary);
		const step = q("[data-worklog-step='a-1:tool:tc-relay']")!;
		expect(step).not.toBeNull();
		expect(step.getAttribute("data-step-status")).toBe("error");
	});

	it("resolves a successful relay_send tool result across an intervening inbound receipt and keeps one running-free step", () => {
		const outgoing = "Intervening success send";
		const entries: AgentAttachEntry[] = [
			assistantEntry("a-1", [
				{ type: "toolCall", id: "tc-succ", name: "relay_send", arguments: { room: "pika-012-release", text: outgoing } },
			]),
			relayMessageEntry(
				{ id: "m-inbound-2", from: fromPeer, room: "pika-012-release", text: "Intervening inbound receipt" },
				"[relay] inbound",
			),
			relaySentEntry({ id: "m-succ", room: "pika-012-release", text: outgoing, status: "delivered" }),
			toolResultEntry("tr-2", "tc-succ", "relay_send", "Posted message m-succ.", {
				details: {
					id: "m-succ",
					status: "delivered",
					room: "pika-012-release",
					notified: [{ kind: "session", sessionId: "sess-peer", handle: "pika-dev" }],
					wokenBots: [{ kind: "bot", botId: "b-1", slug: "ci-watcher", name: "CI Watcher" }],
				},
			}),
		];
		transcript(entries);

		const strip = q("[data-collaboration-strip='outbound']")!;
		expect(q("[data-collaboration-status='delivered']", strip)?.textContent).toBe("Woke @ci-watcher · Notified @pika-dev");
		fireEvent.click(q("[data-worklog-summary]")!);
		const steps = qa("[data-worklog-step*='tc-succ']");
		expect(steps).toHaveLength(1);
		expect(steps[0]?.getAttribute("data-step-status")).toBe("done");
	});

	it("clamps a long single-paragraph preview at 3 lines and shows the Show full/Collapse toggle for soft-wrapped text", () => {
		const longParagraph =
			"This single paragraph deliberately has no newline characters at all but is long enough to wrap over more than three lines in the transcript preview, so the collapsed strip must clamp it cleanly at three lines and offer a Show full toggle.";
		const entries: AgentAttachEntry[] = [
			relayMessageEntry(
				{ id: "m-wrap", from: fromPeer, room: "pika-012-release", text: longParagraph },
				`[relay] Message m-wrap from pika-dev:\n\n${longParagraph}`,
			),
		];
		transcript(entries);

		const strip = q("[data-collaboration-strip='inbound']")!;
		const preview = q("[data-collaboration-preview]", strip)!;
		expect(preview.textContent).toBe(longParagraph);
		expect(preview.className).toContain("line-clamp-3");
		const toggle = q("[data-collaboration-toggle]", strip)!;
		expect(toggle.textContent).toBe("Show full");
		fireEvent.click(toggle);
		expect(q("[data-collaboration-toggle]", strip)?.textContent).toBe("Collapse");
		expect(q("[data-collaboration-preview]", strip)?.className).not.toContain("line-clamp-3");

		cleanup();
		// Narrow docked width: ~190 single-paragraph characters wrap past 3 lines even though the old length/newline check missed it.
		const wrappedCompact = `${"A single paragraph that keeps wrapping in the narrow docked transcript until it passes three lines".padEnd(190, ".")}`;
		transcript([relayMessageEntry({ id: "m-wrap-compact", from: fromPeer, text: wrappedCompact }, "[relay] compact")], { compact: true });
		const compactStrip = q("[data-collaboration-strip='inbound']")!;
		expect(q("[data-collaboration-preview]", compactStrip)?.className).toContain("line-clamp-3");
		expect(q("[data-collaboration-toggle]", compactStrip)?.textContent).toBe("Show full");

		cleanup();
		const shortParagraph = "A short single-line collaboration note.";
		render(
			<ThreadTabShell
				mode="agent"
				mountKey="mk-short"
				node="n1"
				nodeName="mac"
				home={DEFAULT_HOME}
				connected
				agent={agent()}
				thread={makeThread({
					agentId: "ag-1",
					sessionId: "sess-agent",
					entries: [relayMessageEntry({ id: "m-short", from: fromPeer, text: shortParagraph }, "[relay] short")],
				})}
			/>,
		);
		expect(q("[data-collaboration-toggle]")).toBeNull();
	});

	it("navigates to a peer when clicking sender/recipient links through ThreadTabShell onSelectPeer", () => {
		const onSelectPeer = vi.fn();
		const entries: AgentAttachEntry[] = [relayMessageEntry({ id: "m-nav", from: fromPeer, text: "Open my session" }, "[relay] nav")];
		render(
			<ThreadTabShell
				mode="agent"
				mountKey="mk-peer"
				node="n1"
				nodeName="mac"
				home={DEFAULT_HOME}
				connected
				agent={agent()}
				thread={makeThread({ agentId: "ag-1", sessionId: "sess-agent", entries })}
				onSelectPeer={onSelectPeer}
			/>,
		);
		const link = q("[data-collaboration-peer-link='@pika-dev']")!;
		fireEvent.click(link);
		expect(onSelectPeer).toHaveBeenCalledWith(expect.objectContaining({ handle: "pika-dev", sessionId: "sess-peer-0123456789" }));
	});
});

describe("Transcript clutter removal", () => {
	it("renders neither inline Assign-to-Bot chips nor the redundant Run # footer line", () => {
		const entries: AgentAttachEntry[] = [
			userEntry("u-1", "Explain the build cache."),
			assistantEntry("a-1", [
				{ type: "thinking", thinking: "Look at the cache docs." },
				{ type: "toolCall", id: "tc-read", name: "read", arguments: { path: "docs/cache.md" } },
			]),
			toolResultEntry("tr-1", "tc-read", "read", "cache notes"),
			assistantEntry("a-2", [{ type: "text", text: "The cache stores parsed entries." }], "2026-12-07T10:00:05.000Z"),
		];
		const { container } = transcript(
			entries,
			{},
			{
				controller: { actor: "actor:human:owner", actorKind: "human", controllerGeneration: 1 },
			},
		);

		expect(container.textContent ?? "").not.toContain("Assign this agent to a Bot");
		expect(container.textContent ?? "").not.toContain("Stop the active turn before assigning.");
		expect(container.textContent ?? "").not.toMatch(/Run #\d/);
		expect(q("[data-assign-bot]")).toBeNull();
		expect(q("[data-run-checkpoint]")).toBeNull();
		// The action footer slot survives without the repeated run metadata.
		expect(q("[data-assistant-footer-slot='settled']")).not.toBeNull();
	});
});

describe("Owner pill & overflow menu Bot assignment", () => {
	const bot: BotCatalogEntry = { id: "bot-1", name: "Release Shepherd", slug: "release-shepherd", enabled: true, paused: false };
	const assignmentBase = (over: Record<string, unknown> = {}) => ({
		node: "n1",
		agent: agent({ controller: { actor: "actor:human:owner", actorKind: "human", controllerGeneration: 1 } }),
		runState: "idle" as const,
		connected: true,
		isOwner: true,
		cloudCapable: true,
		bots: [bot],
		api: { assignNodeAgentToBot: vi.fn(async () => ({})) } as unknown as PikaApi,
		...over,
	});

	it("exposes Assign to Bot in the top-bar owner pill dropdown", async () => {
		const assignment = assignmentBase();
		render(<AgentOwnerMenu actor={{ kind: "human" }} explicit assignment={assignment} />);
		fireEvent.click(q("[data-agent-owner-menu]")!);
		await waitFor(() => expect(q("[data-assign-bot='bot-1']")).not.toBeNull());
		expect(q("[data-bot-assignment='human']")?.textContent).toContain("Assign to Bot");
	});

	it.each(["running", "waiting_input"] as const)(
		"exposes the same assignment entries in the ⋯ overflow menu (WorkspaceView tab strip) and disables them during %s",
		async (runState) => {
			const assignment = assignmentBase({ runState });
			render(
				<AgentOverflowMenu
					agent={assignment.agent}
					home={DEFAULT_HOME}
					connected
					running={false}
					onCommand={async () => {}}
					onStop={async () => {}}
					assignment={assignment}
				/>,
			);
			fireEvent.click(q("[data-agent-overflow-menu]")!);
			await waitFor(() => expect(q("[data-assign-bot='bot-1']")).not.toBeNull());
			const item = q("[data-assign-bot='bot-1']")!;
			expect(item.getAttribute("aria-disabled")).toBe("true");
			expect(item.getAttribute("title")).toBe("Stop the active turn before assigning.");
		},
	);

	it.each(["running", "waiting_input"] as const)("disables Unassign Bot during %s so it cannot SIGTERM the live turn", async (runState) => {
		const onTakeOver = vi.fn(async () => ({}));
		const botAgent = agent({
			agentId: "ag-bot",
			controller: { actor: "actor:bot:bot-1", actorKind: "bot", botId: "bot-1", controllerGeneration: 2, execFloor: "full" },
		});
		render(
			<AgentOwnerMenu
				actor={{ kind: "bot", botId: "bot-1", label: "Release Shepherd", generation: 2, execFloor: "full" }}
				explicit
				assignment={assignmentBase({ agent: botAgent, runState, onTakeOver })}
			/>,
		);
		fireEvent.click(q("[data-agent-owner-menu]")!);
		const item = q("[data-unassign-bot]")!;
		expect(item.getAttribute("aria-disabled")).toBe("true");
		expect(item.getAttribute("title")).toBe("Stop the active turn before changing assignment.");
		expect(q("[data-unassign-reason]")?.textContent).toBe("Stop the active turn before changing assignment.");
		fireEvent.click(item);
		expect(onTakeOver).not.toHaveBeenCalled();
	});

	it("treats a stale detached idle thread as active when the live roster is running or waiting_input", async () => {
		const api = { assignNodeAgentToBot: vi.fn(async () => ({})) } as unknown as PikaApi;
		render(
			<AgentOwnerMenu
				actor={{ kind: "human" }}
				explicit
				assignment={assignmentBase({ runState: "idle", rosterRunState: "running", api })}
			/>,
		);
		fireEvent.click(q("[data-agent-owner-menu]")!);
		const assignItem = q("[data-assign-bot='bot-1']")!;
		expect(assignItem.getAttribute("aria-disabled")).toBe("true");
		expect(assignItem.getAttribute("title")).toBe("Stop the active turn before assigning.");
		expect(q("[data-assign-reason]")?.textContent).toBe("Stop the active turn before assigning.");
		cleanup();

		const onTakeOver = vi.fn(async () => ({}));
		const botAgent = agent({
			agentId: "ag-bot-stale",
			controller: { actor: "actor:bot:bot-1", actorKind: "bot", botId: "bot-1", controllerGeneration: 2, execFloor: "full" },
		});
		render(
			<AgentOwnerMenu
				actor={{ kind: "bot", botId: "bot-1", label: "Release Shepherd", generation: 2, execFloor: "full" }}
				explicit
				assignment={assignmentBase({ agent: botAgent, runState: "idle", rosterRunState: "waiting_input", onTakeOver })}
			/>,
		);
		fireEvent.click(q("[data-agent-owner-menu]")!);
		const unassignItem = q("[data-unassign-bot]")!;
		expect(unassignItem.getAttribute("aria-disabled")).toBe("true");
		expect(unassignItem.getAttribute("title")).toBe("Stop the active turn before changing assignment.");
		expect(q("[data-unassign-reason]")?.textContent).toBe("Stop the active turn before changing assignment.");
		fireEvent.click(unassignItem);
		expect(onTakeOver).not.toHaveBeenCalled();
	});

	it.each(["running", "waiting_input"] as const)("guards an already-open assign confirmation if a turn becomes %s", async (runState) => {
		const assign = vi.fn(async () => ({}));
		const api = { assignNodeAgentToBot: assign } as unknown as PikaApi;
		const assignment = assignmentBase({ api });
		const { rerender } = render(<AgentOwnerMenu actor={{ kind: "human" }} explicit assignment={assignment} />);
		fireEvent.click(q("[data-agent-owner-menu]")!);
		fireEvent.click(await waitFor(() => q("[data-assign-bot='bot-1']")!));
		const confirm = q("[data-assign-confirm-action]")!;
		expect(confirm.getAttribute("aria-disabled")).not.toBe("true");

		rerender(<AgentOwnerMenu actor={{ kind: "human" }} explicit assignment={{ ...assignment, runState }} />);
		const guarded = q("[data-assign-confirm-action]")!;
		expect(guarded.getAttribute("aria-disabled")).toBe("true");
		expect(guarded.getAttribute("title")).toBe("Stop the active turn before assigning.");
		fireEvent.click(guarded);
		expect(assign).not.toHaveBeenCalled();
	});
});
