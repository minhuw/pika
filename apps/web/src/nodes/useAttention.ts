import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, type AttentionAckResponse, type AttentionResolveResponse, apiErrorCode, type PikaApi } from "../lib/api";
import type { NodesClient } from "./client";
import {
	type AttentionItem,
	type AttentionItemKind,
	type AttentionItemState,
	type AttentionListResponse,
	type AttentionResolveRequest,
	type AttentionUpdated,
	isAttentionItemState,
	type Question,
	sanitize,
} from "./contract";
import { type AnswerToQuestion, hasOwnTypedAnswerWords, useMessageDrafts } from "./message-drafts";

const TERMINAL_ATTENTION_STATES: ReadonlySet<AttentionItemState> = new Set([
	"completed",
	"denied",
	"expired",
	"cancelled",
	"unknown",
	"resolved",
	"dismissed",
]);

/** Whether an attention item state is terminal (closed; cannot regress back to open). */
export function isTerminalAttentionState(state: AttentionItemState | string): boolean {
	return TERMINAL_ATTENTION_STATES.has(state as AttentionItemState);
}

/** Whether an attention item currently waits for the owner ("Needs you"). */
export function isOpenAttentionItem(item: Pick<AttentionItem, "state">): boolean {
	return item.state === "open";
}

/** Whether a question item can still accept an answer from the owner (`open`, or `with_bot` for an `agent_question`). */
export function isInteractiveQuestionState(item: { readonly kind: string; readonly state: string }): boolean {
	return item.state === "open" || (item.kind === "agent_question" && item.state === "with_bot");
}

/** Deterministic longest-wait-first ordering: smallest `createdAt` first, tie-broken by `itemId`. */
export function sortAttentionItems(items: readonly AttentionItem[]): AttentionItem[] {
	return [...items].sort((a, b) => {
		const diff = a.createdAt - b.createdAt;
		if (diff !== 0) return diff;
		return a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0;
	});
}

/** Count of items currently open and waiting for the owner. */
export function countOpenAttention(items: readonly AttentionItem[]): number {
	let count = 0;
	for (const item of items) {
		if (isOpenAttentionItem(item)) count += 1;
	}
	return count;
}

export interface AttentionStoreState {
	items: readonly AttentionItem[];
	attentionSeq: number;
	/** Highest closed tombstone `attentionSeq` observed per `itemId` to reject stale resurrections. */
	closedSeqs?: ReadonlyMap<string, number>;
}

export function emptyAttentionState(): AttentionStoreState {
	return { items: [], attentionSeq: 0, closedSeqs: new Map() };
}

function shouldAcceptAttentionItem(existing: AttentionItem | undefined, incoming: AttentionItem, closedSeq: number | undefined): boolean {
	if (closedSeq !== undefined && incoming.attentionSeq <= closedSeq) {
		return false;
	}
	if (!existing) return true;
	if (incoming.projRev < existing.projRev) return false;
	if (incoming.projRev === existing.projRev && incoming.attentionSeq < existing.attentionSeq) return false;
	if (isTerminalAttentionState(existing.state) && !isTerminalAttentionState(incoming.state)) return false;
	return true;
}

const MAX_ATTENTION_PAGES = 100;

/**
 * Computes the largest contiguous `attention_seq` cursor guaranteed to skip ZERO unseen rows across
 * separately capped `items` and `closed` server lists (`attention_routes.rs:328-336`):
 * - When `hasMore` is false, all rows up to `resp.attentionSeq` have been delivered.
 * - When `hasMore` is true and BOTH `items` and `closed` are non-empty, one list may have hit its
 *   `limit` cap before the other; advancing to `min(max(items.seq), max(closed.seq))` guarantees
 *   strict monotone progress (`>= sinceSeq + 1`) while never jumping past unseen rows in the capped list.
 */
export function computeSafeNextAttentionSeq(sinceSeq: number, resp: AttentionListResponse): number {
	let itemsMax: number | undefined;
	for (const item of resp.items) {
		if (itemsMax === undefined || item.attentionSeq > itemsMax) itemsMax = item.attentionSeq;
	}
	let closedMax: number | undefined;
	for (const entry of resp.closed ?? []) {
		if (closedMax === undefined || entry.attentionSeq > closedMax) closedMax = entry.attentionSeq;
	}
	if (!resp.hasMore) {
		return Math.max(sinceSeq, resp.attentionSeq, itemsMax ?? 0, closedMax ?? 0);
	}
	if (itemsMax !== undefined && closedMax !== undefined) {
		return Math.max(sinceSeq, Math.min(itemsMax, closedMax));
	}
	if (itemsMax !== undefined) {
		return Math.max(sinceSeq, itemsMax);
	}
	if (closedMax !== undefined) {
		return Math.max(sinceSeq, closedMax);
	}
	return sinceSeq;
}

/**
 * Pure reducer merging a `GET /api/v1/attention` (initial or `sinceSeq` delta) response into local state:
 * - Upserts returned `items`, ignoring stale `projRev` / `attentionSeq` regressions and terminal regressions.
 * - Removes any `closed` tombstones (recording closed `attentionSeq` so stale items cannot resurrect).
 * - Advances `attentionSeq` monotonically using the contiguous safe cursor bound when `hasMore` is true.
 */
export function mergeAttentionDelta(current: AttentionStoreState, delta: AttentionListResponse): AttentionStoreState {
	const map = new Map<string, AttentionItem>();
	for (const item of current.items) {
		map.set(item.itemId, item);
	}
	const closedSeqs = new Map<string, number>(current.closedSeqs ?? []);

	for (const item of delta.items) {
		const existing = map.get(item.itemId);
		const closedSeq = closedSeqs.get(item.itemId);
		if (!shouldAcceptAttentionItem(existing, item, closedSeq)) continue;
		map.set(item.itemId, item);
		if (isTerminalAttentionState(item.state)) {
			const prevClosed = closedSeqs.get(item.itemId);
			if (prevClosed === undefined || item.attentionSeq > prevClosed) {
				closedSeqs.set(item.itemId, item.attentionSeq);
			}
		}
	}

	for (const entry of delta.closed ?? []) {
		const prevClosed = closedSeqs.get(entry.itemId);
		if (prevClosed === undefined || entry.attentionSeq >= prevClosed) {
			closedSeqs.set(entry.itemId, entry.attentionSeq);
		}
		const existing = map.get(entry.itemId);
		if (existing && existing.attentionSeq <= entry.attentionSeq) {
			map.delete(entry.itemId);
		}
	}

	const nextSeq = computeSafeNextAttentionSeq(current.attentionSeq, delta);

	return {
		items: sortAttentionItems([...map.values()]),
		attentionSeq: nextSeq,
		closedSeqs,
	};
}

/** Applies a `POST /api/v1/attention/:id/resolve` response (either PikaDO or ConversationDO approval command shape). */
export function applyAttentionResolveResult(
	current: AttentionStoreState,
	itemId: string,
	req: AttentionResolveRequest,
	result: AttentionResolveResponse | Record<string, unknown> | undefined,
): AttentionStoreState {
	const map = new Map<string, AttentionItem>();
	for (const item of current.items) {
		map.set(item.itemId, item);
	}
	const closedSeqs = new Map<string, number>(current.closedSeqs ?? []);
	let nextSeq = current.attentionSeq;

	if (result && typeof result === "object" && "item" in result && result.item && typeof result.item === "object") {
		const res = result as AttentionResolveResponse;
		const incoming = res.item;
		if (shouldAcceptAttentionItem(map.get(incoming.itemId), incoming, closedSeqs.get(incoming.itemId))) {
			map.set(incoming.itemId, incoming);
		}
		if (isTerminalAttentionState(incoming.state)) {
			const prevClosed = closedSeqs.get(incoming.itemId);
			if (prevClosed === undefined || incoming.attentionSeq > prevClosed) {
				closedSeqs.set(incoming.itemId, incoming.attentionSeq);
			}
		}
		if (typeof res.attentionSeq === "number" && res.attentionSeq > nextSeq) {
			nextSeq = res.attentionSeq;
		}
		if (incoming.attentionSeq > nextSeq) {
			nextSeq = incoming.attentionSeq;
		}
		return { items: sortAttentionItems([...map.values()]), attentionSeq: nextSeq, closedSeqs };
	}

	const existing = map.get(itemId);
	if (existing) {
		const rec = result && typeof result === "object" ? (result as Record<string, unknown>) : undefined;
		const rawState = rec?.state;
		const inferredState: AttentionItemState = isAttentionItemState(rawState)
			? rawState
			: req.action === "deny"
				? "denied"
				: req.action === "dismiss"
					? "dismissed"
					: req.action === "approve"
						? "approved"
						: "resolved";
		const rawProjRev = typeof rec?.projRev === "number" ? rec.projRev : existing.projRev;
		const rawSeq = typeof rec?.attentionSeq === "number" ? rec.attentionSeq : existing.attentionSeq;
		const now = Date.now();
		const updated: AttentionItem = {
			...existing,
			state: inferredState,
			projRev: Math.max(existing.projRev, rawProjRev),
			attentionSeq: Math.max(existing.attentionSeq, rawSeq),
			updatedAt: now,
			...(isTerminalAttentionState(inferredState) ? { resolvedAt: existing.resolvedAt ?? now } : {}),
		};
		map.set(itemId, updated);
		if (isTerminalAttentionState(updated.state)) {
			const prevClosed = closedSeqs.get(itemId);
			if (prevClosed === undefined || updated.attentionSeq > prevClosed) {
				closedSeqs.set(itemId, updated.attentionSeq);
			}
		}
		if (updated.attentionSeq > nextSeq) nextSeq = updated.attentionSeq;
	}

	return { items: sortAttentionItems([...map.values()]), attentionSeq: nextSeq, closedSeqs };
}

export type AttentionApiLike = Pick<PikaApi, "attention" | "resolveAttention" | "ackAttention"> &
	Partial<Pick<PikaApi, "getAttention">>;
export type AttentionClientLike = Pick<NodesClient, "attentionSeq" | "onAttentionUpdated"> & {
	getSnapshot: () => { readonly status: string };
	subscribe?: NodesClient["subscribe"];
};

export interface UseAttentionOptions {
	api: AttentionApiLike | null | undefined;
	client?: AttentionClientLike | null | undefined;
	enabled?: boolean;
	botId?: string;
	kind?: AttentionItemKind;
}

export interface LostAttentionItem {
	readonly item: AttentionItem;
	/** Server error code (e.g. `already_answered`, `already_resolved`, `destination_changed`, `destination_not_recorded`). */
	readonly code?: string;
	/** Server message to display on the kept row (e.g. why a host approval was cancelled). */
	readonly message?: string;
}

const LOST_APPROVAL_STATES: ReadonlySet<string> = new Set(["cancelled", "denied", "expired"]);
const QUESTION_KINDS: ReadonlySet<string> = new Set(["bot_question", "agent_question"]);
const LOST_KINDS: ReadonlySet<string> = new Set(["bot_question", "agent_question", "host_approval"]);
const ATTENTION_DRAFT_SCOPE = "attention";

function hasUnsentQuestionWords(answers: Readonly<Record<string, AnswerToQuestion>> | undefined): boolean {
	return hasOwnTypedAnswerWords(answers);
}

/** Normalized answer string sent for one question from a draft entry (trimmed, matching server comparison). */
export function normalizedAnswerForQuestion(question: Question, draft: AnswerToQuestion | undefined): string {
	if (!draft) return "";
	if (question.options.length === 0) return draft.otherText.trim();
	if (draft.otherActive) return draft.otherText.trim();
	if (draft.selected.length > 0) {
		const idx = Number(draft.selected[0]);
		const opt = Number.isInteger(idx) ? question.options[idx] : undefined;
		return opt ? sanitize(opt.label).trim() : "";
	}
	return "";
}

/** True when a closed question's recorded `answers` equal the owner's draft in normalized form (trimmed, in question order). */
export function draftMatchesRecordedAnswers(
	item: {
		readonly state: string;
		readonly questions?: readonly Question[] | undefined;
		readonly body?: string | null | undefined;
		readonly title?: string | null | undefined;
		readonly answers?: readonly string[] | undefined;
	},
	draftAnswers: Readonly<Record<string, AnswerToQuestion>> | undefined,
): boolean {
	if (!draftAnswers || !item.answers || item.answers.length === 0) return false;
	if (item.state !== "resolved" && item.state !== "answered") return false;
	const questions: readonly Question[] =
		item.questions && item.questions.length > 0
			? item.questions
			: [{ question: sanitize(item.body).trim() || sanitize(item.title).trim(), options: [] }];
	if (questions.length !== item.answers.length) return false;
	return questions.every((q, idx) => normalizedAnswerForQuestion(q, draftAnswers[String(idx)]) === sanitize(item.answers![idx]).trim());
}

function parseAttentionDraftItemId(key: string): string | null {
	try {
		const parsed: unknown = JSON.parse(key);
		if (Array.isArray(parsed) && parsed.length === 2 && parsed[0] === ATTENTION_DRAFT_SCOPE && typeof parsed[1] === "string" && parsed[1]) {
			return parsed[1];
		}
	} catch {
		// Ignore malformed keys.
	}
	return null;
}

export function isLostApprovalState(state: string | undefined): boolean {
	return Boolean(state && LOST_APPROVAL_STATES.has(state));
}

export function lostApprovalStateLabel(state: string | undefined): string {
	switch (state) {
		case "denied":
			return "Denied";
		case "expired":
			return "Expired";
		default:
			return "Cancelled";
	}
}

function conflictItemFromError(error: unknown): AttentionItem | null {
	if (!(error instanceof ApiError) || error.status !== 409) return null;
	const body = error.body && typeof error.body === "object" ? (error.body as Record<string, unknown>) : undefined;
	const details = body?.details && typeof body.details === "object" ? (body.details as Record<string, unknown>) : undefined;
	const rawItem = details?.item;
	if (rawItem && typeof rawItem === "object" && typeof (rawItem as { itemId?: unknown }).itemId === "string") {
		return rawItem as AttentionItem;
	}
	return null;
}

/**
 * Extracts a `lost` entry from a `409` resolve failure:
 * - Only questions (`bot_question`, `agent_question`) and `host_approval` enter `lost`.
 * - For `action === "approve"`, every `409` whose state is `cancelled`, `denied`, or `expired` is kept with the server message.
 */
export function lostFromResolveError(
	error: unknown,
	previous: AttentionItem | undefined,
	itemId: string,
	action?: AttentionResolveRequest["action"],
): LostAttentionItem | null {
	if (!(error instanceof ApiError) || error.status !== 409) return null;
	const code = apiErrorCode(error);
	const body = error.body && typeof error.body === "object" ? (error.body as Record<string, unknown>) : undefined;
	const details = body?.details && typeof body.details === "object" ? (body.details as Record<string, unknown>) : undefined;
	const rawItem = conflictItemFromError(error);
	const serverMessage = typeof body?.message === "string" && body.message.trim() ? body.message.trim() : error.message;
	if (rawItem) {
		if (!LOST_KINDS.has(rawItem.kind)) return null;
		return {
			item: rawItem,
			...(code ? { code } : {}),
			...(serverMessage ? { message: serverMessage } : {}),
		};
	}
	const rawState =
		typeof body?.state === "string" ? body.state : typeof details?.state === "string" ? details.state : undefined;
	const isApproval = previous ? previous.kind === "host_approval" : action === "approve";
	if (action === "approve" && isApproval && rawState && LOST_APPROVAL_STATES.has(rawState)) {
		const now = Date.now();
		const rawProjRev =
			typeof body?.projRev === "number" ? body.projRev : typeof details?.projRev === "number" ? details.projRev : (previous?.projRev ?? 1);
		const base: AttentionItem = previous ?? {
			id: itemId,
			itemId,
			kind: "host_approval",
			source: "conv",
			state: rawState as AttentionItem["state"],
			priority: "high",
			attentionSeq: 0,
			projRev: rawProjRev,
			createdAt: now,
			updatedAt: now,
		};
		return {
			item: {
				...base,
				state: rawState as AttentionItem["state"],
				projRev: Math.max(base.projRev, rawProjRev),
				updatedAt: now,
				resolvedAt: base.resolvedAt ?? now,
			},
			...(code ? { code } : {}),
			...(serverMessage ? { message: serverMessage } : {}),
		};
	}
	return null;
}

export interface UseAttentionResult {
	items: readonly AttentionItem[];
	openItems: readonly AttentionItem[];
	openCount: number;
	/** Closed items kept after a 409 conflict (lost answer or cancelled approval) until `forget(itemId)`. */
	lost: readonly LostAttentionItem[];
	attentionSeq: number;
	ackedSeq: number;
	loading: boolean;
	unsupported: boolean;
	error: string | null;
	refresh: () => Promise<void>;
	syncDelta: () => Promise<void>;
	resolve: (itemId: string, req: AttentionResolveRequest) => Promise<AttentionResolveResponse>;
	forget: (itemId: string) => void;
	ack: (attentionSeq: number) => Promise<AttentionAckResponse>;
}

function isUnsupportedAttentionError(error: unknown): boolean {
	return error instanceof ApiError && (error.status === 404 || error.status === 405 || error.status === 501);
}

function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Unified Needs-you (`AttentionItem` + `attention_seq`) controller hook.
 *
 * - Loads open items via `GET /api/v1/attention?state=open` (degrading silently on 404/N-1 servers).
 * - Tracks monotone `attentionSeq` initialized from HTTP and `client.attentionSeq` (`welcome.attentionSeq`).
 * - Subscribes to `client.onAttentionUpdated` and socket reconnect `welcome.attentionSeq` changes, triggering
 *   serialized `GET /api/v1/attention?sinceSeq=<cursor>` delta syncs whenever the server cursor advances.
 */
export function useAttention({ api, client = null, enabled = true, botId, kind }: UseAttentionOptions): UseAttentionResult {
	const drafts = useMessageDrafts();
	const [state, setState] = useState<AttentionStoreState>(emptyAttentionState);
	const [lost, setLost] = useState<readonly LostAttentionItem[]>([]);
	const [ackedSeq, setAckedSeq] = useState(0);
	const [loading, setLoading] = useState(true);
	const [initialized, setInitialized] = useState(false);
	const [unsupported, setUnsupported] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const mountedRef = useRef(true);
	const stateRef = useRef(state);
	stateRef.current = state;
	const lostRef = useRef(lost);
	lostRef.current = lost;
	const draftsRef = useRef(drafts);
	draftsRef.current = drafts;
	const generationRef = useRef(0);
	const initializedRef = useRef(false);
	const unsupportedRef = useRef(false);
	const syncedCursorRef = useRef<number | null>(null);
	const targetSeqRef = useRef(0);
	const initialInFlightRef = useRef<number | null>(null);
	const deltaInFlightRef = useRef(false);
	const lastOpenQuestionsRef = useRef(new Map<string, AttentionItem>());
	const closedStatesRef = useRef(new Map<string, AttentionItemState>());
	const resolvingOwnRef = useRef(new Set<string>());
	const resolvedHereRef = useRef(new Set<string>());
	const checkedClosedDraftsRef = useRef(new Set<string>());

	const apiRef = useRef(api);
	apiRef.current = api;
	const filterRef = useRef({ botId, kind });
	filterRef.current = { botId, kind };

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const runDeltaSync = useCallback(async (gen: number) => {
		const currentApi = apiRef.current;
		if (!currentApi || unsupportedRef.current || !initializedRef.current || deltaInFlightRef.current) return;
		if (syncedCursorRef.current === null) return;
		deltaInFlightRef.current = true;
		try {
			let pages = 0;
			while (mountedRef.current && gen === generationRef.current && !unsupportedRef.current && pages < MAX_ATTENTION_PAGES) {
				pages += 1;
				const sinceSeq: number | null = syncedCursorRef.current;
				if (sinceSeq === null) break;
				const { botId: curBotId, kind: curKind } = filterRef.current;
				const resp = await currentApi.attention({
					sinceSeq,
					...(curBotId ? { botId: curBotId } : {}),
					...(curKind ? { kind: curKind } : {}),
				});
				if (!mountedRef.current || gen !== generationRef.current) break;

				const nextCursor: number = computeSafeNextAttentionSeq(sinceSeq, resp);
				syncedCursorRef.current = nextCursor;
				if (nextCursor > targetSeqRef.current) targetSeqRef.current = nextCursor;

				for (const closed of resp.closed ?? []) {
					if (isAttentionItemState(closed.closedState)) {
						closedStatesRef.current.set(closed.itemId, closed.closedState);
					}
				}
				setState((prev) => mergeAttentionDelta(prev, resp));
				setError(null);

				if (resp.hasMore && nextCursor > sinceSeq) continue;
				if (!resp.hasMore && targetSeqRef.current > nextCursor) continue;
				break;
			}
		} catch (err) {
			if (!mountedRef.current || gen !== generationRef.current) return;
			if (isUnsupportedAttentionError(err)) {
				unsupportedRef.current = true;
				setUnsupported(true);
				setError(null);
			} else {
				setError(formatError(err));
			}
		} finally {
			deltaInFlightRef.current = false;
		}
	}, []);

	const loadInitial = useCallback(
		async (gen: number, filterBotId?: string, filterKind?: AttentionItemKind) => {
			const currentApi = apiRef.current;
			if (!currentApi || initialInFlightRef.current !== null) return;
			initialInFlightRef.current = gen;
			setLoading(true);
			setError(null);
			try {
				const resp = await currentApi.attention({
					state: "open",
					...(filterBotId ? { botId: filterBotId } : {}),
					...(filterKind ? { kind: filterKind } : {}),
				});
				if (!mountedRef.current || gen !== generationRef.current) return;

				let nextState: AttentionStoreState = {
					items: sortAttentionItems(resp.items),
					attentionSeq: resp.hasMore ? 0 : resp.attentionSeq,
					closedSeqs: new Map(),
				};
				let initialCursor = resp.attentionSeq;

				// When >limit (default 100) open items exist, the initial `state=open` query only returns
				// the newest slice ordered by `updated_at DESC`. Drain all open items in ascending
				// `attention_seq` order (`sinceSeq=0&state=open`) using safe lower-bound pagination so
				// older open items are never skipped.
				if (resp.hasMore) {
					let cursor = 0;
					let drained = false;
					for (let page = 0; page < MAX_ATTENTION_PAGES; page += 1) {
						const pageResp = await currentApi.attention({
							sinceSeq: cursor,
							state: "open",
							...(filterBotId ? { botId: filterBotId } : {}),
							...(filterKind ? { kind: filterKind } : {}),
						});
						if (!mountedRef.current || gen !== generationRef.current) return;

						nextState = mergeAttentionDelta(nextState, pageResp);
						const prevCursor = cursor;
						const nextCursor = computeSafeNextAttentionSeq(prevCursor, pageResp);
						cursor = nextCursor;
						if (!pageResp.hasMore) {
							drained = true;
							initialCursor = Math.max(cursor, pageResp.attentionSeq, resp.attentionSeq);
							nextState = { ...nextState, attentionSeq: initialCursor };
							break;
						}
						if (nextCursor <= prevCursor) {
							break;
						}
					}
					if (!drained) {
						initialCursor = cursor;
						nextState = { ...nextState, attentionSeq: initialCursor };
					}
				}

				syncedCursorRef.current = initialCursor;
				initializedRef.current = true;
				unsupportedRef.current = false;
				setUnsupported(false);

				setState(nextState);
				setInitialized(true);
				setLoading(false);

				if (targetSeqRef.current > initialCursor) {
					void runDeltaSync(gen);
				}
			} catch (err) {
				if (!mountedRef.current || gen !== generationRef.current) return;
				if (isUnsupportedAttentionError(err)) {
					unsupportedRef.current = true;
					initializedRef.current = false;
					setUnsupported(true);
					setError(null);
				} else {
					setError(formatError(err));
				}
				setLoading(false);
			} finally {
				if (initialInFlightRef.current === gen) initialInFlightRef.current = null;
			}
		},
		[runDeltaSync],
	);

	useEffect(() => {
		const gen = ++generationRef.current;
		initializedRef.current = false;
		setInitialized(false);
		unsupportedRef.current = false;
		syncedCursorRef.current = null;
		initialInFlightRef.current = null;
		deltaInFlightRef.current = false;
		checkedClosedDraftsRef.current.clear();
		setUnsupported(false);

		if (!enabled || !api) {
			// On enable, the first render must already be waiting for the initial snapshot.
			setLoading(true);
			return;
		}
		if (typeof client?.attentionSeq === "number" && client.attentionSeq > targetSeqRef.current) {
			targetSeqRef.current = client.attentionSeq;
			const seq = client.attentionSeq;
			setState((prev) => (seq > prev.attentionSeq ? { ...prev, attentionSeq: seq } : prev));
		}
		void loadInitial(gen, botId, kind);
	}, [enabled, api, client, botId, kind, loadInitial]);

	useEffect(() => {
		if (!enabled || !api || !client) return;
		const retryInitial = () => {
			if (initializedRef.current || syncedCursorRef.current !== null || unsupportedRef.current) return;
			const { botId: curBotId, kind: curKind } = filterRef.current;
			void loadInitial(generationRef.current, curBotId, curKind);
		};
		const observeSeq = (seq: number | undefined) => {
			if (typeof seq !== "number" || !Number.isFinite(seq) || seq < 0) return;
			if (seq > targetSeqRef.current) {
				targetSeqRef.current = seq;
			}
			if (!initializedRef.current && syncedCursorRef.current === null) {
				setState((prev) => (seq > prev.attentionSeq ? { ...prev, attentionSeq: seq } : prev));
				return;
			}
			if (syncedCursorRef.current !== null && seq > syncedCursorRef.current) {
				void runDeltaSync(generationRef.current);
			}
		};

		observeSeq(client.attentionSeq);
		let connected = client.getSnapshot().status === "open";
		const offUpdated =
			typeof client.onAttentionUpdated === "function"
				? client.onAttentionUpdated((event: AttentionUpdated) => {
						if (event.kind === "agent_question" || event.kind === "bot_question") {
							if (event.state !== "open" && event.state !== "with_bot") {
								checkedClosedDraftsRef.current.delete(event.itemId);
								const existingDraft = draftsRef.current?.answers.read(ATTENTION_DRAFT_SCOPE, event.itemId);
								if (
									hasUnsentQuestionWords(existingDraft?.answers) &&
									!resolvingOwnRef.current.has(event.itemId) &&
									!resolvedHereRef.current.has(event.itemId)
								) {
									checkedClosedDraftsRef.current.add(event.itemId);
									void adoptClosedDraftQuestion(event.itemId, generationRef.current);
								}
							}
						}
						observeSeq(event.attentionSeq);
						retryInitial();
					})
				: undefined;
		const offSub = client.subscribe?.(() => {
			const nextConnected = client.getSnapshot().status === "open";
			if (nextConnected && !connected) retryInitial();
			connected = nextConnected;
			observeSeq(client.attentionSeq);
		});
		return () => {
			offUpdated?.();
			offSub?.();
		};
	}, [enabled, api, client, loadInitial, runDeltaSync]);

	const refresh = useCallback(async () => {
		if (!enabled || !apiRef.current) return;
		const gen = ++generationRef.current;
		initializedRef.current = false;
		unsupportedRef.current = false;
		syncedCursorRef.current = null;
		initialInFlightRef.current = null;
		deltaInFlightRef.current = false;
		const { botId: curBotId, kind: curKind } = filterRef.current;
		await loadInitial(gen, curBotId, curKind);
	}, [enabled, loadInitial]);

	const syncDelta = useCallback(async () => {
		if (!enabled || !apiRef.current || unsupportedRef.current) return;
		if (!initializedRef.current) {
			const { botId: curBotId, kind: curKind } = filterRef.current;
			await loadInitial(generationRef.current, curBotId, curKind);
			return;
		}
		await runDeltaSync(generationRef.current);
	}, [enabled, loadInitial, runDeltaSync]);

	const adoptClosedDraftQuestion = useCallback(async (itemId: string, gen: number) => {
		const matchesFilter = (candidate: AttentionItem): boolean => {
			const { botId: curBotId, kind: curKind } = filterRef.current;
			if (curBotId && candidate.botId !== curBotId) return false;
			if (curKind && candidate.kind !== curKind) return false;
			return true;
		};
		const commitLost = (candidate: AttentionItem) => {
			if (!mountedRef.current || gen !== generationRef.current) return;
			if (resolvingOwnRef.current.has(itemId) || resolvedHereRef.current.has(itemId)) return;
			if (isInteractiveQuestionState(candidate)) {
				checkedClosedDraftsRef.current.delete(itemId);
				return;
			}
			if (!QUESTION_KINDS.has(candidate.kind) || !matchesFilter(candidate)) return;
			const currentDraft = draftsRef.current?.answers.read(ATTENTION_DRAFT_SCOPE, itemId);
			if (!hasUnsentQuestionWords(currentDraft?.answers)) return;
			if (draftMatchesRecordedAnswers(candidate, currentDraft?.answers)) {
				draftsRef.current?.answers.remove(ATTENTION_DRAFT_SCOPE, itemId);
				return;
			}
			setLost((prev) =>
				prev.some((existing) => existing.item.itemId === itemId) ? prev : [...prev, { item: candidate }],
			);
		};

		const currentApi = apiRef.current;
		const snapshot = lastOpenQuestionsRef.current.get(itemId);
		const closedState = closedStatesRef.current.get(itemId);
		if (currentApi?.getAttention) {
			try {
				const res = await currentApi.getAttention(itemId);
				if (res?.item) {
					commitLost(res.item);
					return;
				}
			} catch (err) {
				if (err instanceof ApiError && err.status === 404 && !snapshot) return;
			}
		}
		if (snapshot) {
			commitLost({
				...snapshot,
				state: closedState ?? "resolved",
				updatedAt: Date.now(),
				resolvedAt: snapshot.resolvedAt ?? Date.now(),
			});
		}
	}, []);

	// Track open questions seen in this session, and promote any question closed elsewhere while unsent words exist into `lost`.
	useEffect(() => {
		for (const item of state.items) {
			if (isOpenAttentionItem(item)) {
				if (QUESTION_KINDS.has(item.kind)) {
					lastOpenQuestionsRef.current.set(item.itemId, item);
				}
				checkedClosedDraftsRef.current.delete(item.itemId);
				resolvedHereRef.current.delete(item.itemId);
			}
		}
		if (!initialized || !drafts) return;

		const scanDrafts = () => {
			const gen = generationRef.current;
			const currentOpenIds = new Set(stateRef.current.items.filter(isOpenAttentionItem).map((item) => item.itemId));
			const currentLostIds = new Set(lostRef.current.map((entry) => entry.item.itemId));
			for (const entry of drafts.answers.all.get()) {
				const itemId = parseAttentionDraftItemId(entry.id);
				if (!itemId || !hasUnsentQuestionWords(entry.answers)) continue;
				if (
					currentOpenIds.has(itemId) ||
					currentLostIds.has(itemId) ||
					resolvingOwnRef.current.has(itemId) ||
					resolvedHereRef.current.has(itemId) ||
					checkedClosedDraftsRef.current.has(itemId)
				) {
					continue;
				}
				checkedClosedDraftsRef.current.add(itemId);
				void adoptClosedDraftQuestion(itemId, gen);
			}
		};

		scanDrafts();
		return drafts.answers.all.subscribe(scanDrafts);
	}, [adoptClosedDraftQuestion, drafts, initialized, state.items]);

	const forget = useCallback((itemId: string) => {
		checkedClosedDraftsRef.current.add(itemId);
		setLost((prev) => (prev.some((entry) => entry.item.itemId === itemId) ? prev.filter((entry) => entry.item.itemId !== itemId) : prev));
	}, []);

	const resolve = useCallback(async (itemId: string, req: AttentionResolveRequest): Promise<AttentionResolveResponse> => {
		const currentApi = apiRef.current;
		if (!currentApi) throw new Error("Attention API is unavailable");
		const before = stateRef.current.items.find((item) => item.itemId === itemId);
		const ownDecision = req.action === "answer" || req.action === "dismiss";
		if (ownDecision) resolvingOwnRef.current.add(itemId);
		try {
			const res = await currentApi.resolveAttention(itemId, req);
			if (mountedRef.current) {
				if (ownDecision) resolvedHereRef.current.add(itemId);
				setState((prev) => applyAttentionResolveResult(prev, itemId, req, res));
				const draftForResolve =
					req.action === "resolve" && res?.item && QUESTION_KINDS.has(res.item.kind) && !isOpenAttentionItem(res.item)
						? draftsRef.current?.answers.read(ATTENTION_DRAFT_SCOPE, itemId)
						: undefined;
				if (res?.item && draftForResolve && draftMatchesRecordedAnswers(res.item, draftForResolve.answers)) {
					draftsRef.current?.answers.remove(ATTENTION_DRAFT_SCOPE, itemId);
				}
				const keepDraftAsLost =
					Boolean(res?.item && draftForResolve && hasUnsentQuestionWords(draftForResolve.answers)) &&
					!(res?.item && draftMatchesRecordedAnswers(res.item, draftForResolve?.answers));
				if (keepDraftAsLost && res.item) {
					checkedClosedDraftsRef.current.add(itemId);
					setLost((prev) => [...prev.filter((existing) => existing.item.itemId !== itemId), { item: res.item! }]);
				} else {
					setLost((prev) => (prev.some((entry) => entry.item.itemId === itemId) ? prev.filter((entry) => entry.item.itemId !== itemId) : prev));
				}
				if (res && typeof res === "object" && typeof res.attentionSeq === "number" && syncedCursorRef.current !== null) {
					if (res.attentionSeq === syncedCursorRef.current + 1) {
						syncedCursorRef.current = res.attentionSeq;
					}
					if (res.attentionSeq > targetSeqRef.current) {
						targetSeqRef.current = res.attentionSeq;
					}
				}
			}
			return res;
		} catch (err) {
			if (mountedRef.current) {
				const entry = lostFromResolveError(err, before, itemId, req.action);
				if (entry) {
					setState((prev) =>
						applyAttentionResolveResult(prev, itemId, req, { ok: true, attentionSeq: entry.item.attentionSeq, item: entry.item }),
					);
					const currentDraft = draftsRef.current?.answers.read(ATTENTION_DRAFT_SCOPE, itemId);
					const sameAsRecorded = draftMatchesRecordedAnswers(entry.item, currentDraft?.answers);
					if (sameAsRecorded) {
						draftsRef.current?.answers.remove(ATTENTION_DRAFT_SCOPE, itemId);
					}
					const allowLost =
						!sameAsRecorded && (req.action !== "resolve" || hasUnsentQuestionWords(currentDraft?.answers));
					if (allowLost) {
						checkedClosedDraftsRef.current.add(itemId);
						setLost((prev) => [...prev.filter((existing) => existing.item.itemId !== entry.item.itemId), entry]);
					}
				} else {
					const closed = conflictItemFromError(err);
					if (closed) {
						setState((prev) =>
							applyAttentionResolveResult(prev, itemId, req, { ok: true, attentionSeq: closed.attentionSeq, item: closed }),
						);
					}
				}
			}
			throw err;
		} finally {
			if (ownDecision) resolvingOwnRef.current.delete(itemId);
		}
	}, []);

	const ack = useCallback(async (attentionSeq: number): Promise<AttentionAckResponse> => {
		const currentApi = apiRef.current;
		if (!currentApi) throw new Error("Attention API is unavailable");
		const res = await currentApi.ackAttention(attentionSeq);
		if (mountedRef.current && typeof res.ackedSeq === "number") {
			setAckedSeq((prev) => Math.max(prev, res.ackedSeq));
		}
		return res;
	}, []);

	const openItems = useMemo(() => sortAttentionItems(state.items.filter(isOpenAttentionItem)), [state.items]);

	return {
		items: state.items,
		openItems,
		openCount: openItems.length,
		lost,
		attentionSeq: state.attentionSeq,
		ackedSeq,
		loading: enabled && !!api && loading,
		unsupported,
		error,
		refresh,
		syncDelta,
		resolve,
		forget,
		ack,
	};
}
