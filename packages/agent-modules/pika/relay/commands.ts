import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { completeSubcommand } from "../util.ts";
import { hasMode } from "./modes.ts";
import { deviceLabel, headerField, roomLine, sessionLine } from "./protocol.ts";
import type { RoomManager } from "./rooms.ts";
import type { SideScheduler } from "./side.ts";
import { blocked, errorText, guard, offlineReason, ownHandle, type RelayState, roomKey, type SendFn, sideSettings, SWARM } from "./state.ts";
import { logItems, showRelayLog } from "./viewer.ts";

const USAGE = "Usage: /relay [status|send <name|sessionId> <text>|rooms|join <room> [topic]|leave <room>|represent <room>|represent off [<room>]|log|side [on|off]|off|on]";
const SUBCOMMANDS = ["status", "send", "join", "leave", "represent", "rooms", "log", "side", "off", "on"];

export interface CommandDeps { rooms: RoomManager; scheduler: SideScheduler; send: SendFn; stay(): void; evaluate(restart?: boolean): void }

const runNotifying = async (context: ExtensionCommandContext, fn: () => Promise<void>): Promise<void> => {
	try { await fn(); } catch (error) { context.ui.notify(errorText(error), "error"); }
};

export function registerRelayCommand(pi: ExtensionAPI, state: RelayState, deps: CommandDeps): void {
	const mutateRoom = (context: ExtensionCommandContext, room: string, action: "join" | "leave", verb: string, topic?: string) =>
		runNotifying(context, async () => {
			const detail = await deps.rooms.updateRoomMembership(room, action, topic);
			guard(() => deps.rooms.learnRoom(detail.room));
			const handle = action === "join" ? ownHandle(state) : undefined;
			context.ui.notify(`${verb} room #${headerField(detail.room.name)}${handle ? ` as ${handle}` : ""}.`, "info");
		});

	async function statusCommand(context: ExtensionCommandContext): Promise<void> {
		const serverUrl = state.host.config.serverUrl;
		const reason = offlineReason(state);
		const connState = state.connection?.state;
		let sessions: string | undefined;
		if (!reason) {
			try { const items = await deps.rooms.relayRooms(); guard(() => deps.rooms.learnRooms(items)); } catch { /* cached rooms */ }
			try {
				const others = (await deps.rooms.onlineSessions()).filter((s) => s.id !== state.sessionId);
				sessions = others.length ? `Online sessions:\n${others.map((s) => `  ${sessionLine(s)}`).join("\n")}` : "No other pi session is online.";
			} catch (error) { sessions = `Online sessions: ${errorText(error)}`; }
		}
		const id = state.sessionId ?? context.sessionManager.getSessionId();
		const handle = ownHandle(state);
		const lines = [
			reason ? `Relay is offline: ${reason}.` : `Relay is online${connState?.kind === "online" ? ` as device ${deviceLabel(connState.welcome)}` : ""}.`,
			`Server: ${state.host.daemon?.relay ? (serverUrl ?? "connected via pika-node") : "none (pika is not configured)"}`,
			`This session: ${handle ? `${handle} (${id})` : id}`,
			...deps.rooms.roleLines(),
			...(sessions ? [sessions] : []),
		];
		context.ui.notify(lines.join("\n"), "info");
	}

	async function representCommand(context: ExtensionCommandContext, rest: string[]): Promise<void> {
		const id = state.sessionId ?? context.sessionManager.getSessionId();
		await runNotifying(context, async () => {
			if (rest[0] !== "off") {
				if (!hasMode(state.host, id, SWARM)) { context.ui.notify("Turn on /swarm first: a representative must stay responsive.", "warning"); return; }
				const detail = await deps.rooms.updateRoomMembership(rest[0]!, "represent");
				deps.rooms.learnRoom(detail.room);
				const handle = ownHandle(state);
				context.ui.notify(`This session${handle ? ` (${handle})` : ""} now represents you in #${headerField(detail.room.name)}: the room's other members report to it.`, "info");
				return;
			}
			if (!state.rooms) deps.rooms.learnRooms(await deps.rooms.relayRooms());
			if (rest[1]) {
				const name = roomKey(rest[1]);
				const was = state.rooms?.get(name)?.representative === id;
				const detail = await deps.rooms.updateRoomMembership(name, "unrepresent");
				deps.rooms.learnRoom(detail.room);
				context.ui.notify(`This session ${was ? "no longer represents" : "does not represent"} you in #${headerField(detail.room.name)}.`, "info");
				return;
			}
			const { done, failed } = await deps.rooms.stopRepresenting();
			if (!done.length && !failed.length) context.ui.notify("This session represents you in no room.", "info");
			if (done.length) context.ui.notify(`This session no longer represents you in ${done.join(", ")}.`, "info");
			if (failed.length) context.ui.notify(`This session could not stop representing you in ${failed.join("; ")}.`, "error");
		});
	}

	pi.registerCommand("relay", {
		description: "Show pika relay status, send a message to another pi session, join or represent you in chatrooms, browse this branch's relay messages, or turn side answers or relay off or on for this session",
		getArgumentCompletions: (prefix) => completeSubcommand(SUBCOMMANDS, prefix),
		handler: async (args, context) => {
			pi.appendEntry("pi-extensions.command", { command: "relay", kind: "extension", extension: "pika" });
			guard(deps.stay);
			const trimmed = args.trim();
			const [command = "status", ...rest] = trimmed.split(/\s+/).filter(Boolean);
			if (command === "status" && !rest.length) await statusCommand(context);
			else if (command === "send") {
				const match = /^(\S+)\s+([\s\S]+)$/.exec(trimmed.slice(4).trim());
				if (!match) context.ui.notify("Usage: /relay send <name|sessionId> <text>", "error");
				else await runNotifying(context, async () => context.ui.notify((await deps.send(match[1]!, match[2]!.trim(), { hops: 1 })).text, "info"));
			} else if (command === "log" && !rest.length) {
				await showRelayLog(context, logItems(context.sessionManager.getBranch(), (id) => state.sent.find((r) => r.id === id)?.status));
			} else if (command === "represent" && (rest.length === 1 || (rest.length === 2 && rest[0] === "off"))) await representCommand(context, rest);
			else if (command === "rooms" && !rest.length) {
				await runNotifying(context, async () => {
					const items = await deps.rooms.relayRooms();
					guard(() => deps.rooms.learnRooms(items));
					context.ui.notify(items.length ? `Chatrooms:\n${items.map((r) => `  ${roomLine(r)}`).join("\n")}` : "No active chatrooms.", "info");
				});
			} else if (command === "join" && rest.length >= 1) await mutateRoom(context, rest[0]!, "join", "Joined", rest.slice(1).join(" ").trim() || undefined);
			else if (command === "leave" && rest.length === 1) await mutateRoom(context, rest[0]!, "leave", "Left");
			else if (command === "side" && (!rest.length || (rest.length === 1 && (rest[0] === "on" || rest[0] === "off")))) {
				if (rest[0]) state.sideOverride = rest[0] === "on";
				if (state.sideOverride === false) deps.scheduler.clear();
				const side = sideSettings(state);
				const line = side.on
					? `Side answers are on: while this session is busy, another session's message that stays unread for ${side.afterMs / 1000} s is answered beside the turn.`
					: "Side answers are off.";
				context.ui.notify(`${line}${rest[0] ? " This holds for this session; relay.sideAnswers in host config sets the default." : ""}`, "info");
			} else if (command === "off" && !rest.length) {
				state.off = true;
				guard(() => deps.evaluate());
				context.ui.notify("Relay is off for this session: it is offline and receives no messages. /relay on reconnects it.", "info");
			} else if (command === "on" && !rest.length) {
				state.off = false;
				const kind = state.connection?.state.kind;
				guard(() => deps.evaluate(kind !== "online"));
				const reason = blocked(state);
				context.ui.notify(reason ? `Relay stays offline: ${reason}.` : "Relay is on for this session; /relay shows the connection.", reason ? "warning" : "info");
			} else context.ui.notify(USAGE, "error");
		},
	});
}
