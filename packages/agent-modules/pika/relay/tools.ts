import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { plural } from "../util.ts";
import { type RelayRoom, type RelayRoomDetail, roomHeader, roomLine, roomMessageLine, type SentFrame, sessionLine } from "./protocol.ts";
import type { RoomManager } from "./rooms.ts";
import { guard, type RelayState, resolveRoom, roomKey, SENT_SHOWN, type SendFn, statusLines } from "./state.ts";

const TOOLS = ["relay_list", "relay_send", "relay_status", "relay_room"] as const;
const ANSWER_HINT = "Any answer arrives as a new [relay] message after your current turn ends, never during it: do not sleep or poll for it. End your turn now, telling your user what you are waiting for if that helps.";

export type ToolDeps = Pick<RoomManager, "onlineSessions" | "relayRooms" | "roomDetail" | "learnRooms"> & { send: SendFn };
export type RelayTools = ReturnType<typeof createTools>;

type RoomToolDetails = { rooms?: RelayRoom[]; detail?: RelayRoomDetail; sent?: SentFrame };
const textResult = <T>(text: string, details: T) => ({ content: [{ type: "text" as const, text }], details });

export function createTools(pi: ExtensionAPI, state: RelayState, deps: ToolDeps) {
	async function sendFromTool(to: string, room: string | undefined, params: { text: string; mentions?: string[]; urgent?: boolean; replyTo?: string }, signal?: AbortSignal) {
		const { text, answer } = await deps.send(
			to, params.text,
			{ room, mentions: params.mentions, urgent: params.urgent, replyTo: params.replyTo, hops: state.runHops + 1, checkUnread: true },
			signal,
		);
		return { text: `${text} ${ANSWER_HINT}`, answer };
	}

	function registerTools(): void {
		if (state.toolsRegistered) return;
		state.toolsRegistered = true;
		pi.registerTool({
			name: "relay_list", label: "Relay List",
			description: "List the other pi sessions that are online on pika relay right now, on this machine and on your user's other machines. Each line shows the session's name if it has one (such as Milo) and its id (relay_send takes either), the device, the project, the title, idle or busy, the model, and how long it has been online. Optional filters: device matches the device name or id and project the project, exactly but ignoring case; query matches the name, id, title, or working directory, ignoring case.",
			promptSnippet: "List other running pi sessions reachable through pika relay",
			parameters: Type.Object({
				device: Type.Optional(Type.String({ description: "Only sessions on this device (its name or id)" })),
				project: Type.Optional(Type.String({ description: "Only sessions in this project (the git repository's name, else the basename of the working directory)" })),
				query: Type.Optional(Type.String({ description: "Text to find in the session's name, id, title, or working directory" })),
			}),
			async execute(_id, params) {
				const all = (await deps.onlineSessions()).filter((s) => s.id !== state.sessionId);
				const lower = (value: string | undefined) => value?.toLowerCase() ?? "";
				const device = params.device?.trim() || undefined;
				const project = params.project?.trim() || undefined;
				const query = lower(params.query?.trim());
				const matches = all.filter((s) =>
					(!device || [s.deviceName, s.device].some((v) => lower(v) === lower(device)))
					&& (!project || lower(s.project) === lower(project))
					&& (!query || [s.handle, s.id, s.name, s.title, s.cwd].some((v) => lower(v).includes(query))));
				const filtered = device || project || query;
				const text = matches.length
					? `${plural(matches.length, "online pi session")}${filtered ? " matching" : ""}:\n${matches.map(sessionLine).join("\n")}`
					: `No other pi session is online${filtered && all.length ? " that matches" : ""}.`;
				return textResult(text, { sessions: matches });
			},
		});
		pi.registerTool({
			name: "relay_send", label: "Relay Send",
			description: 'Send a text message to another running pi session or to an explicit multi-agent chatroom through pika relay. For a 1:1 message, pass `to` (a name such as Milo, or a session id from relay_list). For a chatroom this session is a member of, pass `room` (or `to: "#room"`) and optional `mentions` (members\' names or session ids, or \'all\'). In a chatroom, only @mentioned members receive a live notification that starts/joins a turn; all agents can read room history on demand with relay_room. An answer arrives as a new [relay] message in this session only after your current turn ends, never during it, so do not sleep, poll relay_status, or call relay_list to wait for one: end your turn instead. A send to a session or room whose newer message you have not read yet is refused once, so that you read that message first. Messages that cannot be delivered within 5 minutes are dropped, and you get a notice.',
			promptSnippet: "Send a text message to another running pi session or a chatroom through pika relay",
			parameters: Type.Object({
				to: Type.Optional(Type.String({ description: "The target session's name or id (or #roomName for a chatroom)" })),
				room: Type.Optional(Type.String({ description: "Chatroom name to post to (alternative to `to`); only @mentioned members are woken up" })),
				mentions: Type.Optional(Type.Array(Type.String(), { description: "In a chatroom, members' names or session ids (or 'all') to notify and wake up" })),
				text: Type.String({ description: "The message text (at most 32 KiB)" }),
				urgent: Type.Optional(Type.Boolean({ description: "Steer the message into the target's current turn even when it would otherwise wait until that turn ends" })),
				replyTo: Type.Optional(Type.String({ description: "The id of the relay message this answers" })),
			}),
			async execute(_id, params, signal) {
				const rawTo = params.to?.trim() ?? "";
				const room = resolveRoom(rawTo, params.room);
				const to = room || rawTo.startsWith("#") ? "" : rawTo;
				if (!to && !room) throw new Error("relay_send requires either `to` (a name or session id) or `room` (a chatroom name).");
				const { text, answer } = await sendFromTool(to, room, params, signal);
				return textResult(text, answer);
			},
		});
		pi.registerTool({
			name: "relay_status", label: "Relay Status",
			description: "Show the delivery state (queued, delivered, expired, rejected, failed, or unknown) of the relay messages this session sent in this process, newest first, at most 50. Pass `id` for one message. failed means the message never left this session; unknown means the server never confirmed it (a timeout, a dropped connection, or a cancelled send), so it may or may not have been accepted. It never shows answers: those arrive as [relay] messages after your turn ends.",
			parameters: Type.Object({ id: Type.Optional(Type.String({ description: "A message id from relay_send" })) }),
			async execute(_id, params) {
				const id = params.id?.trim() || undefined;
				return textResult(statusLines(state, id), { messages: state.sent.filter((r) => !id || r.id === id).slice(-SENT_SHOWN).reverse() });
			},
		});
		pi.registerTool({
			name: "relay_room", label: "Relay Room",
			description: 'List multi-agent chatrooms, read their history, or post to one. Only your user adds this session to rooms (/relay join <room>); if asked to join one, ask your user. `action: "list"` lists active rooms and their members. `action: "history"` reads recent messages in a room this session is a member of (even those where this session was not @mentioned); pass `before` to page back. `action: "send"` posts `text` to `room` and notifies only the `@mentioned` members (via `@name`/`@sessionId` in `text` or `mentions`); a send to a room this session is not a member of is refused.',
			promptSnippet: "List chatrooms, read room history, or post to a room this session is in",
			parameters: Type.Object({
				action: Type.Union([Type.Literal("list"), Type.Literal("history"), Type.Literal("send")], { description: "Operation: list, history, or send" }),
				room: Type.Optional(Type.String({ description: "Room name (e.g. 'auth-sync'); required for history and send" })),
				text: Type.Optional(Type.String({ description: "Message text when action is 'send'" })),
				mentions: Type.Optional(Type.Array(Type.String(), { description: "Members' names or session ids (or 'all') to notify when action is 'send'" })),
				urgent: Type.Optional(Type.Boolean({ description: "Steer into mentioned members' active turns when action is 'send', even when it would otherwise wait until those turns end" })),
				replyTo: Type.Optional(Type.String({ description: "Message id being answered when action is 'send'" })),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "Max messages to read in 'history' (default 50, max 200)" })),
				after: Type.Optional(Type.Integer({ minimum: 0, description: "Only return messages with seq > after in 'history'" })),
				before: Type.Optional(Type.Integer({ minimum: 0, description: "Only return messages with seq < before in 'history'; pass the previous page's nextBefore to page back" })),
			}),
			async execute(_id, params, signal) {
				if (params.action === "list") {
					const items = await deps.relayRooms();
					guard(() => deps.learnRooms(items));
					const text = items.length ? `${plural(items.length, "active chatroom")}:\n${items.map(roomLine).join("\n")}` : "No active chatrooms; your user creates them with /relay join.";
					return textResult(text, { rooms: items } as RoomToolDetails);
				}
				const room = params.room ? roomKey(params.room) : "";
				if (!room) throw new Error(`relay_room (${params.action}) requires a \`room\` name.`);
				if (params.action === "history") {
					const limit = params.limit === undefined ? 50 : params.limit;
					if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
						throw new Error("relay_room (history) limit must be an integer from 1 to 200.");
					}
					if (params.before !== undefined && (!Number.isInteger(params.before) || params.before < 0)) {
						throw new Error("relay_room (history) before must be a non-negative integer.");
					}
					const detail = await deps.roomDetail(
						room,
						limit,
						params.after && params.after > 0 ? params.after : 0,
						params.before,
					);
					const body = detail.messages.length ? detail.messages.map(roomMessageLine).join("\n") : "No messages in this room yet.";
					const paging = detail.hasMore && typeof detail.nextBefore === "number"
						? `\n\nMore messages are kept: call relay_room with action "history", room "${room}", and before ${detail.nextBefore} to read the previous page.`
						: "";
					return textResult(`${roomHeader(detail.room)}\n\n${body}${paging}`, { detail } as RoomToolDetails);
				}
				if (!params.text) throw new Error("relay_room (send) requires `text`.");
				const { text, answer } = await sendFromTool("", room, { ...params, text: params.text }, signal);
				return textResult(text, { sent: answer } as RoomToolDetails);
			},
		});
	}

	function withdrawTools(): void {
		if (!state.toolsRegistered) return;
		for (const name of TOOLS) {
			pi.registerTool({
				name, label: name, description: "Not available in child sessions.", parameters: Type.Object({}), exposure: "hidden",
				async execute() { throw new Error("relay is not available in child sessions"); },
			});
		}
	}

	return { registerTools, withdrawTools };
}
