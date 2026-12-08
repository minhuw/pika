import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	getOrchestrationBridge,
	type OrchestrationBoard,
	type OrchestrationBoardCard,
	type OrchestrationBoardCardStatus,
	type OrchestrationHostBridge,
	type OrchestrationStateSnapshot,
} from "../orchestration-contract.ts";
import { credentialsRegistry, type PikaCredentials } from "./credentials.ts";
import { errorText, isConversation, isTopLevelMode, raceTimeout, unrefTimer } from "./util.ts";

export type CardStatus = OrchestrationBoardCardStatus;
export type SwarmBoard = OrchestrationBoard;
export type SwarmCard = OrchestrationBoardCard;

const BOARD_INTERVAL_MS = 1_000;
const BOARD_RETRY_MS = 5_000;
const BOARD_RETRY_MAX_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 10_000;
const SHUTDOWN_FLUSH_MS = 2_000;
const PERMANENT = new Set([400, 401, 403, 404, 413]);
const SYNC = Symbol.for("pi-extensions.pika.boards");
const global = globalThis as { [SYNC]?: BoardSync };

export interface BoardSyncOptions { noteError(message: string): void; intervalMs?: number; retryMs?: number; retryMaxMs?: number }
interface BoardState {
	dirty: boolean; lastDigest?: string; timer?: NodeJS.Timeout; inFlight?: Promise<void>;
	lastAttemptAt: number; retryAt: number; failures: number; stopped?: string; noted?: string;
}

const boardDigest = (board: OrchestrationBoard): string => JSON.stringify({ updatedAt: board.updatedAt ?? 0, cards: board.cards });

function serializeBoard(sessionId: string, snapshot: OrchestrationStateSnapshot): string {
	const { board } = snapshot;
	const updatedAt = board.updatedAt ?? snapshot.updatedAt;
	const cards = board.cards.map((c) => ({
		id: c.id,
		title: c.title,
		status: c.status,
		...(c.workerId ? { workerId: c.workerId } : {}),
		...(c.agent ? { agent: c.agent } : {}),
		...(c.note ? { note: c.note } : {}),
		createdBy: c.createdBy ?? "coordinator",
		updatedBy: c.updatedBy ?? "coordinator",
		createdAt: c.createdAt ?? updatedAt,
		updatedAt: c.updatedAt ?? updatedAt,
	}));
	return JSON.stringify({ version: board.version, sessionId: board.sessionId ?? sessionId, updatedAt, cards });
}

/** Uploads tracked sessions' swarm boards from `OrchestrationHostBridge`, coalesced to one PUT per interval per board. */
export class BoardSync {
	private readonly sessions = new Map<string, { count: number; captured: () => boolean }>();
	private readonly states = new Map<string, BoardState>();
	private readonly onSnapshot = (snapshot: OrchestrationStateSnapshot) => this.handleSnapshot(snapshot);
	private readonly onCredentials = () => this.credentialsChanged();
	private attached = false;
	private subscribedBridge?: OrchestrationHostBridge;
	private unsubBridge?: () => void;

	constructor(private readonly options: BoardSyncOptions) {}
	private get interval() { return this.options.intervalMs ?? BOARD_INTERVAL_MS; }

	track(sessionId: string, captured: () => boolean): () => void {
		const entry = this.sessions.get(sessionId);
		if (entry) entry.count++;
		else this.sessions.set(sessionId, { count: 1, captured });
		this.setAttached(true);
		const snap = getOrchestrationBridge()?.getSnapshot(sessionId);
		if (snap) this.handleSnapshot(snap);
		let done = false;
		return () => {
			if (done) return;
			done = true;
			const current = this.sessions.get(sessionId);
			if (current && --current.count === 0) {
				this.sessions.delete(sessionId);
				clearTimeout(this.states.get(sessionId)?.timer);
				this.states.delete(sessionId);
			}
			if (this.sessions.size === 0) this.setAttached(false);
		};
	}

	async flush(sessionId: string, timeoutMs: number): Promise<void> {
		const state = this.states.get(sessionId);
		if (!state) return;
		const deadline = Date.now() + timeoutMs;
		for (let first = true; ; first = false) {
			if (this.states.get(sessionId) !== state) return;
			if (!state.inFlight) {
				if (!state.dirty || state.stopped) { clearTimeout(state.timer); state.timer = undefined; return; }
				if (!first && (state.failures > 0 || Date.now() >= deadline)) return;
				clearTimeout(state.timer);
				state.timer = undefined;
				this.send(sessionId, state);
				if (!state.inFlight) return;
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) return;
			const settled = await raceTimeout(state.inFlight.then(() => true), remaining);
			if (!settled) return;
		}
	}

	private syncBridgeSubscription(attach: boolean): void {
		const bridge = attach ? getOrchestrationBridge() : undefined;
		if (bridge === this.subscribedBridge) return;
		this.unsubBridge?.();
		this.unsubBridge = undefined;
		this.subscribedBridge = undefined;
		if (bridge) {
			this.subscribedBridge = bridge;
			this.unsubBridge = bridge.subscribe(this.onSnapshot);
		}
	}

	private setAttached(next: boolean): void {
		this.syncBridgeSubscription(next);
		if (this.attached === next) return;
		this.attached = next;
		const op = next ? "add" : "delete";
		credentialsRegistry().listeners[op](this.onCredentials);
	}

	private handleSnapshot(snapshot: OrchestrationStateSnapshot): void {
		const { sessionId } = snapshot;
		if (!this.sessions.has(sessionId)) return;
		const existing = this.states.get(sessionId);
		if (!snapshot.swarmActive && snapshot.board.cards.length === 0 && !existing) return;
		const digest = boardDigest(snapshot.board);
		if (existing?.lastDigest === digest) return;
		let state = existing;
		if (!state) this.states.set(sessionId, (state = { dirty: false, lastAttemptAt: 0, retryAt: 0, failures: 0 }));
		state.lastDigest = digest;
		state.dirty = true;
		this.schedule(sessionId, state);
	}

	private credentialsChanged(): void {
		const bridge = getOrchestrationBridge();
		for (const [sessionId, state] of this.states) {
			const snap = bridge?.getSnapshot(sessionId);
			Object.assign(state, { stopped: undefined, noted: undefined, failures: 0, retryAt: 0, dirty: snap !== undefined });
			this.schedule(sessionId, state);
		}
	}

	private schedule(sessionId: string, state: BoardState): void {
		if (!state.dirty || state.stopped || state.timer || state.inFlight || !credentialsRegistry().current) return;
		const now = Date.now();
		const delay = Math.max(0, state.lastAttemptAt + this.interval - now, state.retryAt - now);
		state.timer = unrefTimer(setTimeout(() => { state.timer = undefined; this.send(sessionId, state); }, delay));
	}

	private send(sessionId: string, state: BoardState): void {
		const credentials = credentialsRegistry().current;
		const snapshot = getOrchestrationBridge()?.getSnapshot(sessionId);
		if (!credentials || !snapshot || !this.sessions.get(sessionId)?.captured()) return;
		const body = serializeBoard(sessionId, snapshot);
		state.dirty = false;
		state.lastAttemptAt = Date.now();
		state.inFlight = this.upload(credentials, sessionId, body)
			.then((failure) => this.settle(sessionId, state, failure))
			.finally(() => {
				state.inFlight = undefined;
				if (this.states.get(sessionId) === state) this.schedule(sessionId, state);
			});
	}

	private async upload(credentials: PikaCredentials, sessionId: string, body: string): Promise<{ message: string; permanent: boolean } | undefined> {
		let response: Response;
		try {
			response = await fetch(`${credentials.url}/api/relay/v1/boards/${encodeURIComponent(sessionId)}`, {
				method: "PUT",
				headers: { Authorization: `Bearer ${credentials.token}`, "Content-Type": "application/json", Accept: "application/json" },
				body, signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS), redirect: "error",
			});
		} catch (error) { return { message: errorText(error), permanent: false }; }
		if (response.ok) { await response.body?.cancel(); return undefined; }
		let detail = "";
		try {
			const answer = (await response.json()) as { error?: unknown; message?: unknown };
			detail = [answer.error, answer.message].filter((part) => typeof part === "string").join(": ");
		} catch { /* status suffices */ }
		return { message: `HTTP ${response.status}${detail ? ` ${detail}` : ""}`, permanent: PERMANENT.has(response.status) };
	}

	private settle(sessionId: string, state: BoardState, failure: { message: string; permanent: boolean } | undefined): void {
		if (!failure) { Object.assign(state, { failures: 0, retryAt: 0, noted: undefined }); return; }
		const message = `board upload for session ${sessionId}: ${failure.message}${failure.permanent ? "; not retried until credentials change" : ""}`;
		if (state.noted !== message) { state.noted = message; this.options.noteError(message); }
		if (failure.permanent) { state.stopped = failure.message; return; }
		state.dirty = true;
		state.failures++;
		const retryMs = this.options.retryMs ?? BOARD_RETRY_MS;
		state.retryAt = Date.now() + Math.min(retryMs * 2 ** (state.failures - 1), this.options.retryMaxMs ?? BOARD_RETRY_MAX_MS);
	}
}

const boardSync = (options: BoardSyncOptions): BoardSync => (global[SYNC] ??= new BoardSync(options));

export function boardExtension(pi: ExtensionAPI, options: BoardSyncOptions & { captured(sessionId: string): boolean }): void {
	let untrack: (() => void) | undefined;
	let sessionId: string | undefined;
	pi.on("session_start", (_event, ctx: ExtensionContext) => {
		untrack?.();
		untrack = undefined;
		if (isConversation() || !isTopLevelMode(ctx) || ctx.sessionManager.getHeader()?.parentSession) return;
		const id = (sessionId = ctx.sessionManager.getSessionId());
		untrack = boardSync(options).track(id, () => options.captured(id));
	});
	pi.on("session_shutdown", async () => {
		if (!untrack || !sessionId) return;
		const stop = untrack;
		untrack = undefined;
		try { await boardSync(options).flush(sessionId, SHUTDOWN_FLUSH_MS); } finally { stop(); }
	});
}
