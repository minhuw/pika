import { createContext, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import { type AgentRead, ApiError, type PikaApi } from "../lib/api";
import type { Health } from "../lib/types";
import type { NodesSnapshot } from "./client";
import type { AgentInfo, BotRecord } from "./contract";
import { isOnScreen, onScreenChange } from "./onScreen";
import { agentInboxKey, agentRawSection, cutOffByRestart, type UnreadTurn } from "./workspace/inbox";

/** Only a read on another browser or computer waits this long: windows of one browser hear of it by the storage event. */
const PERIOD = 30_000;
const PREFIX = "pika.agent-read.v1:";

/** What the server takes (`agent_reads.rs`). It refuses a whole batch for one entry that is not like this. */
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const sendable = (read: AgentRead): boolean =>
	ID.test(read.node) && ID.test(read.agent) && Number.isSafeInteger(read.through) && read.through >= 1;

/** The server read the batch and does not take what is in it. Everything else (offline, 401, 429, 5xx) may pass. */
const refusesContent = (error: unknown): boolean => error instanceof ApiError && (error.status === 400 || error.status === 422);
const lacksRoute = (error: unknown): boolean => error instanceof ApiError && (error.status === 404 || error.status === 405);

/** Only counters and opaque IDs. Separate outbox keys mean two offline
 * windows can never overwrite a newer, unacknowledged read with an older one. */
export class AgentReads {
	private readonly seen = new Map<string, number>();
	private readonly pending = new Map<string, AgentRead>();
	private readonly listeners = new Set<() => void>();
	private readonly prefix: string;
	private after = 0;
	private syncing = false;
	private stopped = true;
	private loaded: boolean;
	private unread: ReadonlyMap<string, UnreadTurn> = new Map();
	/** The server was replaced by one without the route. A reload asks again. */
	private routeGone = false;
	private agents = new Map<string, AgentInfo>();
	private readonly legacy = new Set<string>();

	constructor(
		private readonly api: PikaApi,
		private readonly uid: string,
		private readonly enabled: boolean,
	) {
		this.loaded = !enabled;
		this.prefix = PREFIX + JSON.stringify([api.origin, api.base, uid]) + ":";
	}

	getSnapshot = (): ReadonlyMap<string, UnreadTurn> => this.unread;
	/** Whether the server has told how far the owner has read, or cannot. */
	isLoaded = (): boolean => this.loaded;
	subscribe = (callback: () => void) => {
		this.listeners.add(callback);
		return () => {
			this.listeners.delete(callback);
		};
	};

	private publish() {
		const next = new Map<string, UnreadTurn>();
		for (const [key, agent] of this.agents) {
			// An interrupted agent that another one woke may have finished a turn since.
			if (agent.archived || (!cutOffByRestart(agent) && agentRawSection(agent, "finished") !== "done")) continue;
			const through = this.seen.get(key) ?? 0;
			const unread = agent.completedTurn === undefined ? this.legacy.has(key) : this.loaded && agent.completedTurn > through;
			if (unread) next.set(key, (agent.failedTurn?.turn ?? 0) > through ? "failed" : "finished");
		}
		if (next.size === this.unread.size && [...next].every(([k, how]) => this.unread.get(k) === how)) return;
		this.unread = next;
		for (const notify of this.listeners) notify();
	}

	observe(snapshot: NodesSnapshot) {
		const next = new Map<string, AgentInfo>();
		for (const node of snapshot.nodes) {
			for (const agent of node.agents ?? []) {
				const key = agentInboxKey(node.info.id, agent.agentId);
				next.set(key, agent);
				// Older nodes have no durable completion counter. Retain the
				// transition signal without guessing from renames or timestamps.
				if (
					agent.completedTurn === undefined &&
					this.agents.get(key)?.runState === "running" &&
					(agent.runState === "idle" || agent.runState === "waiting_input")
				)
					this.legacy.add(key);
			}
		}
		this.agents = next;
		this.publish();
	}

	private advance({ node, agent, through }: AgentRead) {
		const key = agentInboxKey(node, agent);
		if ((this.seen.get(key) ?? 0) >= through) return false;
		this.seen.set(key, through);
		return true;
	}

	private cache(read: AgentRead) {
		const key = this.prefix + agentInboxKey(read.node, read.agent);
		try {
			if (Number(localStorage.getItem(key)) < read.through) localStorage.setItem(key, String(read.through));
		} catch {
			/* Storage can be unavailable. Keep syncing this window. */
		}
	}

	mark(node: string, agent: string, through: number | undefined) {
		if (through === undefined) {
			if (this.legacy.delete(agentInboxKey(node, agent))) this.publish();
			return;
		}
		const read = { node, agent, through };
		if (!this.advance(read)) return;
		const id = this.prefix + "pending:" + JSON.stringify(read);
		if (this.enabled && sendable(read)) {
			this.pending.set(id, read);
			try {
				localStorage.setItem(id, "1");
			} catch {
				/* Retain the in-memory queue. */
			}
		}
		this.cache(read);
		this.publish();
		void this.sync();
	}

	private receiveLocal = (event: StorageEvent) => {
		if (!event.key?.startsWith(this.prefix) || !event.newValue) return;
		const key = event.key.slice(this.prefix.length);
		const next = Number(event.newValue);
		if (key.startsWith("pending:") || !Number.isSafeInteger(next) || next <= (this.seen.get(key) ?? 0)) return;
		this.seen.set(key, next);
		this.publish();
	};

	private restore() {
		try {
			for (const name of Object.keys(localStorage)) {
				if (!name.startsWith(this.prefix)) continue;
				const key = name.slice(this.prefix.length);
				if (key.startsWith("pending:")) {
					let read: AgentRead;
					try {
						read = JSON.parse(key.slice(8));
					} catch {
						continue;
					}
					if (!read || typeof read.node !== "string" || typeof read.agent !== "string" || !sendable(read)) {
						localStorage.removeItem(name);
						continue;
					}
					this.pending.set(name, read);
					this.advance(read);
				} else {
					const through = Number(localStorage.getItem(name));
					if (Number.isSafeInteger(through) && through > (this.seen.get(key) ?? 0)) this.seen.set(key, through);
				}
			}
		} catch {
			/* A server refresh still works without the local cache. */
		}
	}

	/** Sends `batch`, takes in what others have read since, and says whether there is more of that. */
	private async exchange(batch: [string, AgentRead][]): Promise<boolean> {
		const page = await this.api.syncAgentReads({ uid: this.uid, after: this.after, reads: batch.map(([, r]) => r) });
		for (const read of page.items) {
			if (this.advance(read)) this.cache(read);
			this.after = Math.max(read.revision, this.after);
		}
		for (const [id] of batch) this.forget(id);
		return page.more;
	}

	/** After a refusal: each entry once by itself, so that the bad one goes and the others arrive. */
	private async exchangeAlone(batch: [string, AgentRead][]): Promise<void> {
		// Refused without any entry, it is not about them (the account has changed): this throws, and all are kept.
		await this.exchange([]);
		for (const entry of batch) {
			try {
				await this.exchange([entry]);
			} catch (error) {
				if (!refusesContent(error)) throw error;
				console.warn("pika: the server refused a read position, which stays in this browser only", entry[1], error);
				this.forget(entry[0]);
			}
		}
	}

	private forget(id: string) {
		this.pending.delete(id);
		try {
			localStorage.removeItem(id);
		} catch {
			/* Replays are idempotent. */
		}
	}

	private whenShown = () => {
		if (document.visibilityState === "visible") void this.sync();
	};

	private sync = async () => {
		if (this.stopped || !this.enabled || this.routeGone || this.syncing) return;
		this.syncing = true;
		try {
			let more: boolean;
			do {
				const batch = [...this.pending].slice(0, 64);
				try {
					more = (await this.exchange(batch)) || this.pending.size > 0;
				} catch (error) {
					if (!batch.length || !refusesContent(error)) throw error;
					await this.exchangeAlone(batch);
					more = true;
				}
			} while (!this.stopped && more);
		} catch (error) {
			// Retry the same positions on reconnect and on the next tick.
			this.routeGone = lacksRoute(error);
		} finally {
			this.syncing = false;
			this.loaded = true;
			this.publish();
		}
	};

	start = () => {
		this.stopped = false;
		this.restore();
		this.publish();
		void this.sync();
		const poll = window.setInterval(() => {
			if (this.pending.size || this.unread.size) this.whenShown();
		}, PERIOD);
		window.addEventListener("storage", this.receiveLocal);
		window.addEventListener("online", this.sync);
		window.addEventListener("focus", this.sync);
		document.addEventListener("visibilitychange", this.whenShown);
		return () => {
			this.stopped = true;
			window.clearInterval(poll);
			window.removeEventListener("storage", this.receiveLocal);
			window.removeEventListener("online", this.sync);
			window.removeEventListener("focus", this.sync);
			document.removeEventListener("visibilitychange", this.whenShown);
		};
	};
}

export const AgentReadContext = createContext<AgentReads | null>(null);

export function useAgentReads(
	snapshot: NodesSnapshot,
	api: PikaApi,
	health: Pick<Health, "uid" | "features"> | undefined,
	_bots: readonly Pick<BotRecord, "id" | "hostNodeId">[],
) {
	const uid = health?.uid ?? "";
	const enabled = Boolean(uid && health?.features?.includes("agent_reads"));
	const store = useMemo(() => new AgentReads(api, uid, enabled), [api, uid, enabled]);
	const unread = useSyncExternalStore(store.subscribe, store.getSnapshot);
	useEffect(store.start, [store]);
	useEffect(() => store.observe(snapshot), [store, snapshot]);
	const botChats = new Map<string, UnreadTurn>();
	return { store, unread, botUnread: 0, botFailed: 0, botChats };
}

/** Only a displayed transcript can acknowledge its own rendered turn. A
 * selected route can be behind another tab, detached, or still attaching. */
export function useReadAtEnd(node: string, agent: string, turn: number | undefined, pinned: boolean, el: HTMLElement | null) {
	const store = useContext(AgentReadContext);
	useEffect(() => {
		if (!store || !pinned || !el) return;
		const read = () => {
			if (isOnScreen(el) && el.scrollHeight - el.scrollTop <= el.clientHeight + 2) store.mark(node, agent, turn);
		};
		read();
		const stopLegacy = turn === undefined ? store.subscribe(read) : undefined;
		// The end of Settings, or of a hidden pane, exposes it without a focus or scroll event.
		const stopScreen = onScreenChange(read);
		el.addEventListener("scroll", read);
		return () => {
			stopLegacy?.();
			stopScreen();
			el.removeEventListener("scroll", read);
		};
	}, [store, node, agent, turn, pinned, el]);
}
