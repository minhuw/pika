// Relay on the web: availability, the shared queries, and labels for sessions and messages (docs/RELAY.md).
import { type QueryClient, type UseQueryResult, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, apiErrorCode, type PikaApi, useApi } from "./api";
import { deviceLabel } from "./devices";
import { plainDocuments } from "./documentRefs";
import { withBase } from "./base";
import { formatDuration } from "./format";
import { useFailure, useNow } from "./hooks";
import { readLocal, removeLocal, writeLocal } from "./storage";
import type { RoomUpdated } from "../nodes/contract";
import { useOptionalWorkspaceRuntime } from "../nodes/runtime";
import { NodeSocket, nodeSocketUrl } from "../nodes/socket";
import type { CloudCapability, CloudMode, Health, OnlineSession, RelayRejection, RelaySender, RelayTarget } from "./types";

export type { CloudMode };
export type ServerHealth = Health;

/** How often the Active sessions page polls sessions and messages while visible. */
export const RELAY_POLL_MS = 3_000;
/** How often Chatrooms polls while the browser socket is open; changes arrive as frames. */
export const RELAY_LIVE_POLL_MS = 30_000;
/** Relative times and online durations refresh this often between polls. */
export const RELAY_CLOCK_MS = 10_000;
/** How often the sidebar badge and the session page refresh the online sessions elsewhere. */
export const RELAY_BADGE_POLL_MS = 15_000;
/** How often health is asked again while it is failing, after its quick retries; it hides the sidebar item meanwhile. */
export const HEALTH_RETRY_MS = 30_000;
/** Quick retries of a failed health request, with TanStack's exponential backoff (1 s, 2 s). */
const HEALTH_RETRIES = 2;
/** The server's limit on message text, in UTF-8 bytes. */
export const MAX_TEXT_BYTES = 32 * 1024;

export const HEALTH_KEY = ["health"] as const;
export const RELAY_SESSIONS_KEY = ["relay", "sessions"] as const;
export const RELAY_EVENTS_KEY = ["relay", "events"] as const;
export const RELAY_ROOMS_KEY = ["relay", "rooms"] as const;
export const relayRoomKey = (name: string) => ["relay", "room", name.replace(/^#/, "")] as const;
export const relayRoomBoardsKey = (name: string) => ["relay", "room", name.replace(/^#/, ""), "boards"] as const;

/**
 * `on`, or why the dashboard can't show anything: `off` when the server runs with `PIKA_RELAY=off`,
 * `loading` and `error` while health is unknown.
 */
export type RelayAvailability = "loading" | "error" | "on" | "off";

/** A 404 `relay_disabled`, which every relay route answers when relay is off. */
export function isRelayDisabled(error: unknown): boolean {
	return error instanceof ApiError && error.status === 404 && apiErrorCode(error) === "relay_disabled";
}

export function relayAvailability(health: UseQueryResult<Health>, ...errors: unknown[]): RelayAvailability {
	if (health.isPending) return "loading";
	if (!health.data) return "error";
	if (!health.data.features.includes("relay")) return "off";
	return errors.some(isRelayDisabled) ? "off" : "on";
}

export function useHealth(): UseQueryResult<Health> {
	const api = useApi();
	// Window-focus refetches are off, so a failed request would otherwise stand until something else refetches.
	return useQuery({
		queryKey: HEALTH_KEY,
		queryFn: () => api.health(),
		staleTime: 5 * 60_000,
		retry: HEALTH_RETRIES,
		refetchInterval: (query) => (query.state.status === "error" ? HEALTH_RETRY_MS : false),
	});
}

/** Subscribes to `room_updated` frames from the open browser socket; returns whether the socket is open. */
export function useRelayRoomUpdates(enabled: boolean): boolean {
	const api = useApi();
	const queryClient = useQueryClient();
	const runtime = useOptionalWorkspaceRuntime();
	const runtimeClient = runtime?.client;
	const hasRuntime = runtime !== null;
	const health = useHealth();
	const [open, setOpen] = useState(false);
	const socketAvailable = enabled && (hasNodesFeature(health.data) || hasCloudConversationsFeature(health.data));
	const pendingRef = useRef({ list: false, rooms: new Set<string>(), openRooms: false, inFlight: false });
	const visibleRef = useRef(typeof document === "undefined" || document.visibilityState !== "hidden");
	const flushRef = useRef<() => void>(() => {});
	flushRef.current = () => {
		const pending = pendingRef.current;
		if (!visibleRef.current || pending.inFlight) return;
		if (!pending.list && pending.rooms.size === 0 && !pending.openRooms) return;
		pending.inFlight = true;
		void (async () => {
			try {
				while (visibleRef.current && (pending.list || pending.rooms.size > 0 || pending.openRooms)) {
					const list = pending.list;
					const rooms = [...pending.rooms];
					const openRooms = pending.openRooms;
					pending.list = false;
					pending.rooms.clear();
					pending.openRooms = false;
					const retryList =
						list && queryClient.isFetching({ queryKey: RELAY_ROOMS_KEY, type: "active" }) > 0;
					const retryRooms = rooms.filter(
						(room) => queryClient.isFetching({ queryKey: relayRoomKey(room), type: "active" }) > 0,
					);
					const retryOpenRooms =
						openRooms &&
						queryClient.isFetching({ queryKey: ["relay", "room"], type: "active" }) > 0;
					const tasks: Promise<void>[] = [];
					if (list) tasks.push(queryClient.invalidateQueries({ queryKey: RELAY_ROOMS_KEY }, { cancelRefetch: false }));
					for (const room of rooms) {
						tasks.push(queryClient.invalidateQueries({ queryKey: relayRoomKey(room) }, { cancelRefetch: false }));
					}
					if (openRooms) tasks.push(queryClient.invalidateQueries({ queryKey: ["relay", "room"] }, { cancelRefetch: false }));
					await Promise.all(tasks);
					if (retryList) pending.list = true;
					for (const room of retryRooms) pending.rooms.add(room);
					if (retryOpenRooms) pending.openRooms = true;
				}
			} finally {
				pending.inFlight = false;
				if (visibleRef.current && (pending.list || pending.rooms.size > 0 || pending.openRooms)) flushRef.current();
			}
		})();
	};
	useEffect(() => {
		if (typeof document === "undefined") return;
		const onVisibility = () => {
			const visible = document.visibilityState !== "hidden";
			const becameVisible = visible && !visibleRef.current;
			visibleRef.current = visible;
			if (becameVisible) flushRef.current();
		};
		document.addEventListener("visibilitychange", onVisibility);
		return () => document.removeEventListener("visibilitychange", onVisibility);
	}, []);
	useEffect(() => {
		if (!socketAvailable) {
			setOpen(false);
			return;
		}
		const onUpdated = (event: RoomUpdated) => {
			const pending = pendingRef.current;
			pending.rooms.add(event.room);
			pending.list = true;
			flushRef.current();
		};
		const onOpened = () => {
			const pending = pendingRef.current;
			pending.list = true;
			pending.openRooms = true;
			flushRef.current();
		};
		let disposed = false;
		if (hasRuntime) {
			if (!runtimeClient) {
				setOpen(false);
				return;
			}
			let wasOpen = runtimeClient.getSnapshot().status === "open";
			const off = runtimeClient.onRoomUpdated(onUpdated);
			const update = () => {
				if (disposed) return;
				const isOpen = runtimeClient.getSnapshot().status === "open";
				setOpen(isOpen);
				if (isOpen && !wasOpen) onOpened();
				wasOpen = isOpen;
			};
			if (wasOpen) onOpened();
			update();
			const unsubscribe = runtimeClient.subscribe(update);
			return () => {
				disposed = true;
				off();
				unsubscribe();
				setOpen(false);
			};
		}
		if (typeof WebSocket === "undefined") {
			setOpen(false);
			return;
		}
		const socket = new NodeSocket(
			nodeSocketUrl(withBase(api.base, "api/v1/node/connect?v=2"), api.origin ? { href: api.origin } : window.location),
		);
		let wasOpen = socket.status === "open";
		const off = socket.onRoomUpdated(onUpdated);
		const update = () => {
			if (disposed) return;
			const isOpen = socket.status === "open";
			setOpen(isOpen);
			if (isOpen && !wasOpen) onOpened();
			wasOpen = isOpen;
		};
		if (wasOpen) onOpened();
		update();
		const unsubscribe = socket.subscribe(update);
		return () => {
			disposed = true;
			off();
			unsubscribe();
			socket.dispose();
			setOpen(false);
		};
	}, [socketAvailable, hasRuntime, runtimeClient, api.base, api.origin]);
	return open;
}

/** Whether `/api/health` advertises physical `nodes` support. */
export function hasNodesFeature(health: Health | undefined): boolean {
	return Boolean(health?.features?.includes("nodes"));
}

/** Whether `/api/health` advertises RFC-010 `cloud_conversations` support. */
export function hasCloudConversationsFeature(health: Health | undefined): boolean {
	return Boolean(health?.features?.includes("cloud_conversations"));
}

/** Whether `/api/health` advertises Cloud Bots (`cloud_bots`) support. */
export function hasCloudBotsFeature(health: Health | undefined): boolean {
	return Boolean(health?.features?.includes("cloud_bots"));
}

/** Human-readable explanation shown whenever Cloud Bots are accessed on standalone `pika-server`. */
export const CLOUD_BOTS_UNAVAILABLE_MESSAGE =
	"Cloud Bots require a Cloudflare Edge (Cloud) Pika server and are unavailable on standalone pika-server.";

/** A 404 `bots_cloud_required`, which standalone `pika-server` answers for `/api/v1/bots*`. */
export function isBotsCloudRequired(error: unknown): boolean {
	if (error instanceof ApiError) {
		return error.status === 404 && (apiErrorCode(error) === "bots_cloud_required" || error.message.trim() === "bots_cloud_required");
	}
	return error instanceof Error && error.message.trim() === "bots_cloud_required";
}

/** Translates raw `bots_cloud_required` errors into a clear Cloud requirement notice. */
export function formatBotsError(error: unknown, fallback: (cause: unknown) => string): string {
	if (isBotsCloudRequired(error)) return CLOUD_BOTS_UNAVAILABLE_MESSAGE;
	const message = fallback(error);
	return message.trim() === "bots_cloud_required" ? CLOUD_BOTS_UNAVAILABLE_MESSAGE : message;
}

/** Whether `/api/health` advertises cloud documents. */
export function hasDocumentsFeature(health: Health | undefined): boolean {
	return Boolean(health?.features?.includes("documents"));
}

/** The address of the server that offered documents when it last answered; in the desktop app two can share a base path. */
const DOCUMENTS_SERVER_KEY = "pika-documents-server";

export function rememberDocuments(api: PikaApi, health: Health): void {
	if (hasDocumentsFeature(health)) writeLocal(DOCUMENTS_SERVER_KEY, api.url(""));
	else forgetDocuments();
}

export const forgetDocuments = (): void => removeLocal(DOCUMENTS_SERVER_KEY);

/**
 * Whether Documents can be reached, and why health failed. This device keeps documents, so while the server gives no
 * answer, its last one counts. A refusal is an answer; a 5xx is none.
 */
export function useDocumentsReachable(): { documents: boolean; failure: Error | null } {
	const api = useApi();
	const health = useHealth();
	const failure = useFailure(health);
	const unanswered = failure !== null && !(failure instanceof ApiError && failure.status < 500);
	return {
		documents: health.data ? hasDocumentsFeature(health.data) : unanswered && readLocal(DOCUMENTS_SERVER_KEY) === api.url(""),
		failure,
	};
}

/** Whether `/api/health` allows entering Workspace (physical nodes, Cloud Conversations, or documents). */
export function hasWorkspaceFeature(health: Health | undefined): boolean {
	return hasNodesFeature(health) || hasCloudConversationsFeature(health) || hasDocumentsFeature(health);
}

/** Parses additive RFC-010 `cloudCapabilities` from `/api/health`. */
export function cloudCapabilitiesOf(health: Health | undefined): ReadonlySet<CloudCapability> {
	return new Set(health?.cloudCapabilities ?? []);
}

export function hasCloudCapability(health: Health | undefined, capability: CloudCapability): boolean {
	return Boolean(health?.cloudCapabilities?.includes(capability));
}

/** Parses additive RFC-010 `cloudMode` operational state from `/api/health` (undefined on N-1 servers). */
export function cloudModeOf(health: ServerHealth | undefined): CloudMode | undefined {
	const raw = health?.cloudMode;
	if (!raw || typeof raw !== "object") return undefined;
	return {
		enabled: Boolean(raw.enabled),
		acceptNew: Boolean(raw.acceptNew),
		drainMode: Boolean(raw.drainMode),
		pauseExec: Boolean(raw.pauseExec),
	};
}

/** Whether Cloud Conversations are currently in drain mode (prefers additive `cloudMode.drainMode` over legacy capability heuristic). */
export function isCloudDrainMode(cloudMode: CloudMode | undefined, capabilities: ReadonlySet<CloudCapability>): boolean {
	return cloudMode ? cloudMode.drainMode : capabilities.has("drain") && !capabilities.has("messages");
}

/** Whether the `Seal` action may be shown: strictly `cloudMode.drainMode` when `cloudMode` is advertised, else `cloudCapabilities.includes("drain")`. */
export function canSealCloudConversations(cloudMode: CloudMode | undefined, capabilities: ReadonlySet<CloudCapability>): boolean {
	return cloudMode ? cloudMode.drainMode : capabilities.has("drain");
}

/** Explicitly invalidates the 5-minute `/api/health` cache (e.g. on auth/settings changes or 404/503 responses). */
export function invalidateHealthCache(queryClient: QueryClient): Promise<void> {
	return queryClient.invalidateQueries({ queryKey: HEALTH_KEY });
}

/** Invalidates the `/api/health` cache when a Cloud or feature route responds with `404` or `503`. */
export function invalidateHealthOnDegradedStatus(queryClient: QueryClient, error: unknown): boolean {
	if (error instanceof ApiError && (error.status === 404 || error.status === 503)) {
		void invalidateHealthCache(queryClient);
		return true;
	}
	return false;
}

export function useInvalidateHealth(): () => Promise<void> {
	const queryClient = useQueryClient();
	return useCallback(() => invalidateHealthCache(queryClient), [queryClient]);
}

/**
 * The online sessions, polled every `pollMs` (paused while the tab is hidden, and never once relay answers
 * `relay_disabled`). Observers that pass `false` read what another one polls.
 */
export function useOnlineSessions(pollMs: number | false, enabledOverride = true) {
	const api = useApi();
	const health = useHealth();
	const enabled = enabledOverride && !api.publicView && health.data?.features?.includes("relay") === true;
	const sessions = useQuery({
		queryKey: RELAY_SESSIONS_KEY,
		queryFn: () => api.relaySessions(),
		enabled,
		staleTime: pollMs === false ? RELAY_BADGE_POLL_MS : 0,
		refetchInterval: (query) => (!enabledOverride || pollMs === false || isRelayDisabled(query.state.error) ? false : pollMs),
	});
	return { health, sessions, availability: relayAvailability(health, sessions.error) };
}

/**
 * Shared live relay feed (online sessions + recent events + availability + relative-time clock)
 * used by `/active`, `/chatrooms`, `/workspace/active`, and `/workspace/chatrooms`.
 * Polling stops while the tab is hidden, when relay answers `relay_disabled`, and once signing out starts.
 */
export function useRelayLiveFeed(opts: {
	signingOut: boolean;
	enabled?: boolean;
	cancelRoomQueries?: boolean;
	tickOnlyWhenOn?: boolean;
	roomUpdates?: boolean;
}) {
	const { signingOut, enabled = true, cancelRoomQueries = false, tickOnlyWhenOn = false, roomUpdates = false } = opts;
	const api = useApi();
	const queryClient = useQueryClient();
	const live = useRelayRoomUpdates(enabled && !signingOut && roomUpdates);
	const {
		health,
		sessions,
		availability: sessionsAvailability,
	} = useOnlineSessions(signingOut || !enabled ? false : RELAY_POLL_MS, enabled);
	const events = useQuery({
		queryKey: RELAY_EVENTS_KEY,
		queryFn: () => api.relayEvents(),
		enabled: enabled && sessionsAvailability === "on" && !signingOut,
		staleTime: 0,
		refetchInterval: (query) => (!enabled || signingOut || isRelayDisabled(query.state.error) ? false : RELAY_POLL_MS),
	});
	useEffect(() => {
		if (!signingOut) return;
		void queryClient.cancelQueries({ queryKey: RELAY_SESSIONS_KEY });
		void queryClient.cancelQueries({ queryKey: RELAY_EVENTS_KEY });
		void queryClient.cancelQueries({ queryKey: RELAY_ROOMS_KEY });
		if (cancelRoomQueries) void queryClient.cancelQueries({ queryKey: ["relay", "room"] });
	}, [signingOut, queryClient, cancelRoomQueries]);
	const availability = relayAvailability(health, sessions.error, events.error);
	const now = useNow(enabled && (tickOnlyWhenOn ? availability === "on" : true), RELAY_CLOCK_MS);
	const sessionsLoaded = sessions.data !== undefined;
	return { health, sessions, events, availability, now, live, sessionsLoaded };
}

const REASONS: Record<string, { short: string; long: string }> = {
	invalid: { short: "invalid", long: "The message is empty, or the target, replyTo, or mention is not valid." },
	self: { short: "sent to itself", long: "A session can't message itself." },
	too_large: { short: "too large", long: "The message is too long: the limit is 32 KiB." },
	rate_limited: { short: "rate limited", long: "Too many messages in the last minute. Wait a moment and try again." },
	unknown_session: { short: "unknown session", long: "pika doesn't know this session: it is offline and was never uploaded." },
	unknown_room: { short: "unknown room", long: "No such room. Create it here or with /relay join." },
	not_member: { short: "not a member", long: "The sender is not a member of the room." },
	mailbox_full: { short: "mailbox full", long: "Too many messages are waiting to be delivered. Try again later." },
	relay_disabled: { short: "relay off", long: "Relay is turned off on this server." },
	managed_room: { short: "managed room", long: "This room is managed automatically by Pika and cannot be edited or deleted directly." },
	reserved_room_prefix: {
		short: "reserved prefix",
		long: "Room names starting with ws- or proj- are reserved for managed Workspace and Project rooms.",
	},
	room_archived: { short: "archived room", long: "This project room is archived and read-only until peer agents become active again." },
	room_full: { short: "room full", long: "This room has reached its member limit." },
	empty_message: { short: "empty message", long: "The message cannot be empty." },
	invalid_room_name: { short: "invalid room name", long: "That room name is not valid." },
	workspace_limit_reached: {
		short: "limit reached",
		long: "Workspace limit reached (200 maximum). Delete an unused Workspace before creating another.",
	},
};

/** A rejection reason as a few words, for a status badge. */
export function shortReason(reason: RelayRejection | undefined): string {
	if (!reason) return "unknown reason";
	return REASONS[reason]?.short ?? reason.replace(/_/g, " ");
}

/** A rejection reason as a sentence, for the composer. */
export function reasonMessage(reason: string): string {
	return REASONS[reason]?.long ?? `The server refused the message: ${reason}.`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A UUID's first 8 characters; any other id in full, since a cut one reads as broken ("no-such-"). */
export function shortId(id: string): string {
	return UUID.test(id) ? id.slice(0, 8) : id;
}

/** What a session is called: its name, its title, or its id, cut short when it is a UUID. */
export function sessionLabel(session: { id?: string; sessionId?: string; name?: string; title?: string }): string {
	return session.name || session.title || shortId(session.id ?? session.sessionId ?? "");
}

/** What rooms and direct messages call a session: its handle, or its label when it has none. */
export function relayName(session: { handle?: string; id?: string; sessionId?: string; name?: string; title?: string }): string {
	return session.handle || sessionLabel(session);
}

/** The session's own name or title, shown beside its handle, unless it says the same; without a handle `relayName` says it already. */
export function relayTitle(session: { handle?: string; name?: string; title?: string }): string | undefined {
	const { handle } = session;
	if (!handle) return undefined;
	return [session.name, session.title].find((words) => words && words.toLowerCase() !== handle.toLowerCase());
}

export function senderLabel(sender: RelaySender): string {
	if (sender.kind === "web") return "You (web)";
	if (sender.kind === "bot") {
		const name = sender.name?.trim();
		const slug = sender.slug?.trim();
		if (name && slug) return `${name} (@${slug})`;
		return name || (slug ? `@${slug}` : sender.botId);
	}
	return `${sessionLabel(sender)} on ${deviceLabel(sender)}`;
}

export function targetLabel(target: RelayTarget): string {
	if (target.kind === "bot") {
		const name = target.name?.trim();
		const slug = target.slug?.trim();
		if (name && slug) return `${name} (@${slug})`;
		return name || (slug ? `@${slug}` : (target.botId ?? target.sessionId));
	}
	if (target.sessionId.startsWith("#")) return target.sessionId;
	const label = sessionLabel(target);
	return target.device ? `${label} on ${deviceLabel({ device: target.device, deviceName: target.deviceName })}` : label;
}

/**
 * Online sessions by device id, devices by name (case-insensitively, then id), and within one the oldest connection
 * first, so newcomers append. A group's name is its newest session's, in case a rename lands between them.
 */
export function groupByDevice(items: readonly OnlineSession[]): { device: string; name: string; sessions: OnlineSession[] }[] {
	const groups = new Map<string, OnlineSession[]>();
	for (const item of items) {
		const group = groups.get(item.device);
		if (group) group.push(item);
		else groups.set(item.device, [item]);
	}
	return [...groups.entries()]
		.map(([device, sessions]) => {
			sessions.sort((a, b) => Date.parse(a.connectedAt) - Date.parse(b.connectedAt) || a.id.localeCompare(b.id));
			return { device, name: deviceLabel(sessions[sessions.length - 1]), sessions };
		})
		.sort((a, b) => {
			const x = a.name.toLowerCase();
			const y = b.name.toLowerCase();
			return x < y ? -1 : x > y ? 1 : a.device < b.device ? -1 : a.device > b.device ? 1 : 0;
		});
}

/** How long ago `since` was, to the minute: "<1m", "12m", "1h 5m". */
export function formatSince(since: string, now: number): string {
	const ms = now - Date.parse(since);
	if (!Number.isFinite(ms)) return "—";
	if (ms < 60_000) return "<1m";
	return formatDuration(Math.floor(ms / 60_000) * 60_000);
}

export function utf8Length(text: string): number {
	return new TextEncoder().encode(text).length;
}

/** A key that changes when items come or go, for the layout guard. */
export function idsKey(items: readonly { id: string }[] | undefined): string | undefined {
	return items
		?.map((item) => item.id)
		.sort()
		.join(" ");
}

/** Messages longer than this many lines or characters show a preview in the conversation and open in full on demand. */
export const PREVIEW_LINES = 8;
export const PREVIEW_CHARS = 700;

export interface MessageShape {
	lines: number;
	bytes: number;
	/** Level 1–3 ATX headings outside code fences, in order: the sections an agent's report is organised into. */
	sections: string[];
	long: boolean;
}

/** What a message is made of, for the size line under a long one. */
export function messageShape(text: string): MessageShape {
	const lines = text.split("\n");
	const sections: string[] = [];
	let fence: string | null = null;
	for (const line of lines) {
		const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
		if (marker) {
			if (fence === null) fence = marker[0];
			else if (marker[0] === fence) fence = null;
			continue;
		}
		if (fence !== null) continue;
		const heading = /^\s{0,3}#{1,3}\s+(.+?)\s*#*\s*$/.exec(line);
		if (heading) sections.push(heading[1]);
	}
	return {
		lines: lines.length,
		bytes: utf8Length(text),
		sections,
		long: lines.length > PREVIEW_LINES || text.length > PREVIEW_CHARS,
	};
}

/** The start of a long message: its first lines, cut at a word near the character limit. */
export function previewSource(text: string): string {
	let head = text.split("\n").slice(0, PREVIEW_LINES).join("\n");
	if (head.length > PREVIEW_CHARS) {
		head = head.slice(0, PREVIEW_CHARS);
		const cut = head.lastIndexOf(" ");
		if (cut > PREVIEW_CHARS * 0.6) head = head.slice(0, cut);
		head += "…";
	}
	return head;
}

/** A message as one line of plain words, for a conversation's preview in the thread list. A document is only called that: its title is not in the message. */
export function plainLine(text: string): string {
	// First, while the ids still have their `_`.
	return plainDocuments(text)
		.replace(/^\s{0,3}(`{3,}|~{3,}).*$/gm, "")
		.replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
		.replace(/[*_`]+/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

/** A byte count as B or KB, for message sizes. */
export function formatBytes(bytes: number): string {
	return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}
