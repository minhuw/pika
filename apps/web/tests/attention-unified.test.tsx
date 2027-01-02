import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PikaApi } from "../src/lib/api";
import { AttentionAlerts, useAttentionAlerts } from "../src/nodes/bot-alerts";
import { ActivityRail } from "../src/nodes/chrome/ActivityRail";
import type {
	AttentionClosedEntry,
	AttentionItem,
	AttentionItemKind,
	AttentionListResponse,
	AttentionResolveRequest,
	AttentionUpdated,
} from "../src/nodes/contract";
import {
	type AttentionClientLike,
	computeSafeNextAttentionSeq,
	countOpenAttention,
	emptyAttentionState,
	isOpenAttentionItem,
	isTerminalAttentionState,
	type LostAttentionItem,
	mergeAttentionDelta,
	sortAttentionItems,
	useAttention,
} from "../src/nodes/useAttention";
import { AgentRail, RAIL_KEY, railAgents, useInbox } from "../src/nodes/workspace/AgentRail";
import { gitCheckout, rail } from "./support/checkouts";
import { DEFAULT_REPO, jsonResponse, makeAgent, makeNodeView } from "./support/workspace";

const HOUR = 3_600_000;

function makeAttentionItem(itemId: string, kind: AttentionItemKind = "host_approval", over: Partial<AttentionItem> = {}): AttentionItem {
	return {
		id: itemId,
		itemId,
		kind,
		source: kind === "host_approval" ? "conv" : kind.startsWith("doc_") ? "docs" : kind === "node_offline" ? "node" : "pika",
		state: "open",
		priority: "normal",
		attentionSeq: 1,
		projRev: 1,
		title: `Item ${itemId}`,
		createdAt: 10_000,
		updatedAt: 10_000,
		...over,
	};
}

class FakeAttentionClient implements AttentionClientLike {
	#attentionSeq: number | undefined;
	#updatedListeners = new Set<(event: AttentionUpdated) => void>();
	#subListeners = new Set<() => void>();

	constructor(initialSeq?: number) {
		this.#attentionSeq = initialSeq;
	}

	get attentionSeq(): number | undefined {
		return this.#attentionSeq;
	}

	getSnapshot = (): { readonly status: string } => ({ status: "open" });

	onAttentionUpdated(listener: (event: AttentionUpdated) => void): () => void {
		this.#updatedListeners.add(listener);
		return () => this.#updatedListeners.delete(listener);
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#subListeners.add(listener);
		return () => this.#subListeners.delete(listener);
	};

	emitWelcome(seq: number): void {
		this.#attentionSeq = seq;
		for (const listener of this.#subListeners) listener();
	}

	emitAttentionUpdated(event: Omit<AttentionUpdated, "type">): void {
		if (this.#attentionSeq === undefined || event.attentionSeq > this.#attentionSeq) {
			this.#attentionSeq = event.attentionSeq;
		}
		const frame: AttentionUpdated = { type: "attention_updated", ...event };
		for (const listener of this.#updatedListeners) listener(frame);
	}
}

beforeEach(() => {
	localStorage.clear();
});

afterEach(() => {
	cleanup();
	localStorage.clear();
	vi.unstubAllGlobals();
});

describe("useAttention pure reducer and helpers", () => {
	it("classifies open vs terminal states and sorts longest-wait-first with deterministic itemId tie-break", () => {
		const a = makeAttentionItem("att_b", "bot_question", { createdAt: 2_000, state: "open" });
		const b = makeAttentionItem("att_a", "host_approval", { createdAt: 2_000, state: "open" });
		const oldest = makeAttentionItem("att_old", "bot_failure", { createdAt: 1_000, state: "open" });
		const resolved = makeAttentionItem("att_done", "bot_need", { createdAt: 500, state: "resolved" });
		const executing = makeAttentionItem("att_exec", "host_approval", { createdAt: 800, state: "executing" });

		expect(isOpenAttentionItem(a)).toBe(true);
		expect(isOpenAttentionItem(resolved)).toBe(false);
		expect(isOpenAttentionItem(executing)).toBe(false);
		expect(isTerminalAttentionState("resolved")).toBe(true);
		expect(isTerminalAttentionState("completed")).toBe(true);
		expect(isTerminalAttentionState("dismissed")).toBe(true);
		expect(isTerminalAttentionState("executing")).toBe(false);
		expect(isTerminalAttentionState("open")).toBe(false);

		expect(sortAttentionItems([a, b, oldest]).map((i) => i.itemId)).toEqual(["att_old", "att_a", "att_b"]);
		expect(countOpenAttention([a, b, oldest, resolved, executing])).toBe(3);
	});

	it("merges deltas cleanly: inserts new items, updates higher projRev, removes closed tombstones, and ignores stale regressions", () => {
		const initial = mergeAttentionDelta(emptyAttentionState(), {
			attentionSeq: 5,
			items: [
				makeAttentionItem("att_1", "bot_failure", { attentionSeq: 3, projRev: 2, title: "Failed 2 times", createdAt: 1_000 }),
				makeAttentionItem("att_2", "host_approval", { attentionSeq: 5, projRev: 1, title: "Approve git push", createdAt: 2_000 }),
			],
			closed: [],
			hasMore: false,
		});
		expect(initial.attentionSeq).toBe(5);
		expect(initial.items.map((i) => i.itemId)).toEqual(["att_1", "att_2"]);

		// Delta with: updated projRev for att_1, new att_3, closed att_2, and stale regression for att_1 (projRev 1 < 3)
		const closedEntry: AttentionClosedEntry = {
			itemId: "att_2",
			kind: "host_approval",
			closedState: "completed",
			attentionSeq: 7,
			closedAt: 5_000,
		};
		const merged = mergeAttentionDelta(initial, {
			attentionSeq: 8,
			items: [
				makeAttentionItem("att_1", "bot_failure", { attentionSeq: 6, projRev: 3, title: "Failed 3 times", createdAt: 1_000 }),
				makeAttentionItem("att_3", "doc_proposal", {
					attentionSeq: 8,
					projRev: 1,
					title: "Review RFC edits",
					docId: "doc_1",
					createdAt: 500,
				}),
			],
			closed: [closedEntry],
			hasMore: false,
		});
		expect(merged.attentionSeq).toBe(8);
		expect(merged.items.map((i) => [i.itemId, i.title, i.projRev])).toEqual([
			["att_3", "Review RFC edits", 1],
			["att_1", "Failed 3 times", 3],
		]);

		// Stale delta attempting to regress att_1 projRev or resurrect closed att_2 at older seq must be ignored!
		const afterStale = mergeAttentionDelta(merged, {
			attentionSeq: 4,
			items: [
				makeAttentionItem("att_1", "bot_failure", { attentionSeq: 2, projRev: 1, title: "Stale title", createdAt: 1_000 }),
				makeAttentionItem("att_2", "host_approval", { attentionSeq: 5, projRev: 1, title: "Resurrected", createdAt: 2_000 }),
			],
			closed: [],
			hasMore: false,
		});
		expect(afterStale.attentionSeq).toBe(8);
		expect(afterStale.items.map((i) => [i.itemId, i.title, i.projRev])).toEqual([
			["att_3", "Review RFC edits", 1],
			["att_1", "Failed 3 times", 3],
		]);
	});
});

describe("useAttention hook (HTTP initial load, WS welcome/attention_updated delta sync, resolve & ack)", () => {
	it("loads initial open items via GET /api/v1/attention?state=open and syncs deltas on WS welcome.attentionSeq and attention_updated", async () => {
		const requests: Array<{ url: string; method: string; body?: unknown }> = [];
		const item1 = makeAttentionItem("att_1", "bot_question", {
			attentionSeq: 5,
			projRev: 1,
			title: "Which region?",
			createdAt: 1_000,
		});
		const item1Updated = makeAttentionItem("att_1", "bot_question", {
			attentionSeq: 7,
			projRev: 2,
			title: "Which region? (urgent)",
			createdAt: 1_000,
		});
		const item2 = makeAttentionItem("att_2", "doc_proposal", {
			attentionSeq: 8,
			projRev: 1,
			title: "Edit architecture doc",
			docId: "doc_9",
			createdAt: 500,
		});

		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			requests.push({ url, method, body });

			if (url.includes("/api/v1/attention?") && url.includes("state=open")) {
				const resp: AttentionListResponse = {
					attentionSeq: 5,
					items: [item1],
					closed: [],
					hasMore: false,
				};
				return jsonResponse(resp);
			}
			if (url.includes("/api/v1/attention?") && url.includes("sinceSeq=5")) {
				const resp: AttentionListResponse = {
					attentionSeq: 8,
					items: [item1Updated, item2],
					closed: [],
					hasMore: false,
				};
				return jsonResponse(resp);
			}
			if (url.includes("/api/v1/attention?") && url.includes("sinceSeq=8")) {
				const resp: AttentionListResponse = {
					attentionSeq: 10,
					items: [],
					closed: [
						{
							itemId: "att_1",
							kind: "bot_question",
							closedState: "resolved",
							attentionSeq: 10,
							closedAt: 9_000,
						},
					],
					hasMore: false,
				};
				return jsonResponse(resp);
			}
			if (url.includes("/api/v1/attention/ack") && method === "POST") {
				return jsonResponse({ ok: true, ackedSeq: (body as { attentionSeq: number }).attentionSeq });
			}
			return jsonResponse({ error: "unexpected" }, 500);
		};

		const api = new PikaApi("/", fetchImpl);
		const client = new FakeAttentionClient(5);
		const { result } = renderHook(() => useAttention({ api, client, enabled: true }));

		await waitFor(() => expect(result.current.loading).toBe(false));
		expect(result.current.attentionSeq).toBe(5);
		expect(result.current.openItems.map((i) => i.itemId)).toEqual(["att_1"]);
		expect(requests.map((r) => r.url)).toEqual(["/api/v1/attention?state=open"]);

		// WS reconnect welcome carries a newer attentionSeq (8 > 5) -> triggers sinceSeq=5 delta sync
		act(() => {
			client.emitWelcome(8);
		});
		await waitFor(() => expect(result.current.attentionSeq).toBe(8));
		expect(result.current.openItems.map((i) => [i.itemId, i.title])).toEqual([
			["att_2", "Edit architecture doc"],
			["att_1", "Which region? (urgent)"],
		]);
		expect(requests.at(-1)?.url).toBe("/api/v1/attention?sinceSeq=5");

		// Duplicate / stale attention_updated frame (seq 8 <= 8) must NOT trigger another fetch
		const countBeforeStale = requests.length;
		act(() => {
			client.emitAttentionUpdated({
				attentionSeq: 8,
				itemId: "att_2",
				kind: "doc_proposal",
				state: "open",
				updatedAt: 5_000,
			});
		});
		expect(requests.length).toBe(countBeforeStale);

		// Live attention_updated frame (seq 10 > 8) triggers sinceSeq=8 delta sync and removes closed att_1
		act(() => {
			client.emitAttentionUpdated({
				attentionSeq: 10,
				itemId: "att_1",
				kind: "bot_question",
				state: "resolved",
				updatedAt: 9_000,
			});
		});
		await waitFor(() => expect(result.current.openItems.map((i) => i.itemId)).toEqual(["att_2"]));
		expect(result.current.attentionSeq).toBe(10);
		expect(requests.at(-1)?.url).toBe("/api/v1/attention?sinceSeq=8");

		// POST /api/v1/attention/ack advances ackedSeq
		const ackRes = await act(() => result.current.ack(10));
		expect(ackRes).toEqual({ ok: true, ackedSeq: 10 });
		expect(result.current.ackedSeq).toBe(10);
		expect(requests.at(-1)).toEqual({
			url: "/api/v1/attention/ack",
			method: "POST",
			body: { attentionSeq: 10 },
		});
	});

	it("degrades silently on 404 (N-1 server without /api/v1/attention)", async () => {
		const fetchImpl: typeof fetch = async () => jsonResponse({ error: "not_found" }, 404);
		const api = new PikaApi("/", fetchImpl);
		const { result } = renderHook(() => useAttention({ api, enabled: true }));

		await waitFor(() => expect(result.current.loading).toBe(false));
		expect(result.current.unsupported).toBe(true);
		expect(result.current.error).toBeNull();
		expect(result.current.openItems).toEqual([]);
	});

	it("catches up immediately when welcome.attentionSeq exceeds initial HTTP snapshot and serializes overlapping attention_updated frames", async () => {
		const urls: string[] = [];
		let resolveDelta5!: (resp: Response) => void;
		const delta5Promise = new Promise<Response>((resolve) => {
			resolveDelta5 = resolve;
		});

		const fetchImpl: typeof fetch = async (input) => {
			const url = String(input);
			urls.push(url);
			if (url.includes("state=open")) {
				return jsonResponse({ attentionSeq: 5, items: [], closed: [], hasMore: false });
			}
			if (url.includes("sinceSeq=5")) {
				return delta5Promise;
			}
			if (url.includes("sinceSeq=8")) {
				return jsonResponse({
					attentionSeq: 10,
					items: [makeAttentionItem("att_10", "bot_paused", { attentionSeq: 10, title: "Paused at 10", createdAt: 2_000 })],
					closed: [],
					hasMore: false,
				});
			}
			return jsonResponse({ error: "unexpected" }, 500);
		};

		const api = new PikaApi("/", fetchImpl);
		const client = new FakeAttentionClient(8);
		const { result } = renderHook(() => useAttention({ api, client, enabled: true }));

		// Initial snapshot returns seq 5, while welcome.attentionSeq is already 8 -> kicks off sinceSeq=5
		await waitFor(() => expect(urls).toEqual(["/api/v1/attention?state=open", "/api/v1/attention?sinceSeq=5"]));

		// While sinceSeq=5 is still in flight, attention_updated(seq=10) arrives -> queued, not overlapping!
		act(() => {
			client.emitAttentionUpdated({
				attentionSeq: 10,
				itemId: "att_10",
				kind: "bot_paused",
				state: "open",
				updatedAt: 2_000,
			});
		});
		expect(urls).toEqual(["/api/v1/attention?state=open", "/api/v1/attention?sinceSeq=5"]);

		// Completing sinceSeq=5 immediately chains sinceSeq=8 to drain seq 10
		resolveDelta5(
			jsonResponse({
				attentionSeq: 8,
				items: [makeAttentionItem("att_8", "node_offline", { attentionSeq: 8, title: "Node offline at 8", createdAt: 1_000 })],
				closed: [],
				hasMore: false,
			}),
		);
		await waitFor(() => expect(result.current.attentionSeq).toBe(10));
		expect(urls).toEqual(["/api/v1/attention?state=open", "/api/v1/attention?sinceSeq=5", "/api/v1/attention?sinceSeq=8"]);
		expect(result.current.openItems.map((i) => i.itemId)).toEqual(["att_8", "att_10"]);
	});

	it("follows hasMore pagination on initial open load so >100 older open items are never skipped", async () => {
		// Simulate 130 open items: initial `state=open` returns the newest 100 (seqs 31..130) with hasMore=true;
		// ascending pagination (`sinceSeq=0&state=open`, then `sinceSeq=100&state=open`) delivers all 130.
		const allOpen = Array.from({ length: 130 }, (_, idx) => {
			const seq = idx + 1;
			return makeAttentionItem(`att_${String(seq).padStart(3, "0")}`, "bot_question", {
				attentionSeq: seq,
				title: `Open #${seq}`,
				createdAt: seq * 1_000,
				updatedAt: seq * 1_000,
			});
		});
		const urls: string[] = [];
		const fetchImpl: typeof fetch = async (input) => {
			const url = String(input);
			urls.push(url);
			const parsed = new URL(url, "http://localhost");
			const sinceParam = parsed.searchParams.get("sinceSeq");
			if (sinceParam === null) {
				// Newest 100 ordered updated_at DESC (missing oldest 1..30)
				return jsonResponse({
					attentionSeq: 130,
					items: [...allOpen.slice(30)].reverse(),
					closed: [],
					hasMore: true,
				});
			}
			const since = Number(sinceParam);
			const remaining = allOpen.filter((item) => item.attentionSeq > since);
			const page = remaining.slice(0, 100);
			return jsonResponse({
				attentionSeq: 130,
				items: page,
				closed: [],
				hasMore: remaining.length > 100,
			});
		};

		const api = new PikaApi("/", fetchImpl);
		const { result } = renderHook(() => useAttention({ api, enabled: true }));
		await waitFor(() => expect(result.current.loading).toBe(false));

		expect(urls).toEqual([
			"/api/v1/attention?state=open",
			"/api/v1/attention?sinceSeq=0&state=open",
			"/api/v1/attention?sinceSeq=100&state=open",
		]);
		expect(result.current.openCount).toBe(130);
		expect(result.current.openItems[0]?.itemId).toBe("att_001");
		expect(result.current.openItems[29]?.itemId).toBe("att_030");
		expect(result.current.openItems[129]?.itemId).toBe("att_130");
		expect(result.current.attentionSeq).toBe(130);
	});

	it("uses the contiguous lower-bound cursor across separately capped items and closed delta lists so zero unseen items are skipped", async () => {
		// Pure helper checks for both asymmetric cap directions
		expect(
			computeSafeNextAttentionSeq(10, {
				attentionSeq: 200,
				items: [makeAttentionItem("i_110", "bot_question", { attentionSeq: 110 })],
				closed: [{ itemId: "c_200", kind: "bot_question", closedState: "resolved", attentionSeq: 200, closedAt: 1 }],
				hasMore: true,
			}),
		).toBe(110);
		expect(
			computeSafeNextAttentionSeq(10, {
				attentionSeq: 250,
				items: [makeAttentionItem("i_250", "bot_question", { attentionSeq: 250 })],
				closed: [{ itemId: "c_120", kind: "bot_question", closedState: "resolved", attentionSeq: 120, closedAt: 1 }],
				hasMore: true,
			}),
		).toBe(120);

		// End-to-end delta sync:
		// 1) Initial load has att_old_1 (seq 1) and att_old_2 (seq 2) at head seq 10.
		// 2) Delta from sinceSeq=10 has capped items (seqs 11, 12; more at 13, 14) + uncapped closed (att_old_1 at seq 20).
		//    Cursor MUST advance to min(12, 20) = 12 (NOT 20!), then fetch sinceSeq=12 to receive unseen items 13 & 14!
		// 3) Next delta from sinceSeq=20 has uncapped item (seq 40) + capped closed (att_old_2 at seq 25, more closed att_13 at seq 30).
		//    Cursor MUST advance to min(40, 25) = 25 (NOT 40!), then fetch sinceSeq=25 to receive unseen closed att_13 at seq 30!
		const initialOld1 = makeAttentionItem("att_old_1", "bot_paused", { attentionSeq: 1, createdAt: 100 });
		const initialOld2 = makeAttentionItem("att_old_2", "bot_paused", { attentionSeq: 2, createdAt: 200 });
		const urls: string[] = [];
		const fetchImpl: typeof fetch = async (input) => {
			const url = String(input);
			urls.push(url);
			if (url === "/api/v1/attention?state=open") {
				return jsonResponse({ attentionSeq: 10, items: [initialOld1, initialOld2], closed: [], hasMore: false });
			}
			if (url === "/api/v1/attention?sinceSeq=10") {
				return jsonResponse({
					attentionSeq: 20,
					items: [
						makeAttentionItem("att_11", "bot_question", { attentionSeq: 11, createdAt: 1_100 }),
						makeAttentionItem("att_12", "bot_question", { attentionSeq: 12, createdAt: 1_200 }),
					],
					closed: [{ itemId: "att_old_1", kind: "bot_paused", closedState: "dismissed", attentionSeq: 20, closedAt: 2_000 }],
					hasMore: true,
				});
			}
			if (url === "/api/v1/attention?sinceSeq=12") {
				return jsonResponse({
					attentionSeq: 20,
					items: [
						makeAttentionItem("att_13", "bot_question", { attentionSeq: 13, createdAt: 1_300 }),
						makeAttentionItem("att_14", "bot_question", { attentionSeq: 14, createdAt: 1_400 }),
					],
					closed: [{ itemId: "att_old_1", kind: "bot_paused", closedState: "dismissed", attentionSeq: 20, closedAt: 2_000 }],
					hasMore: false,
				});
			}
			if (url === "/api/v1/attention?sinceSeq=20") {
				return jsonResponse({
					attentionSeq: 40,
					items: [makeAttentionItem("att_40", "host_approval", { attentionSeq: 40, createdAt: 4_000 })],
					closed: [{ itemId: "att_old_2", kind: "bot_paused", closedState: "dismissed", attentionSeq: 25, closedAt: 2_500 }],
					hasMore: true,
				});
			}
			if (url === "/api/v1/attention?sinceSeq=25") {
				return jsonResponse({
					attentionSeq: 40,
					items: [makeAttentionItem("att_40", "host_approval", { attentionSeq: 40, createdAt: 4_000 })],
					closed: [{ itemId: "att_13", kind: "bot_question", closedState: "resolved", attentionSeq: 30, closedAt: 3_000 }],
					hasMore: false,
				});
			}
			return jsonResponse({ error: `unexpected ${url}` }, 500);
		};

		const api = new PikaApi("/", fetchImpl);
		const client = new FakeAttentionClient(10);
		const { result } = renderHook(() => useAttention({ api, client, enabled: true }));
		await waitFor(() => expect(result.current.loading).toBe(false));

		act(() => {
			client.emitAttentionUpdated({ attentionSeq: 20, itemId: "att_old_1", kind: "bot_paused", state: "dismissed", updatedAt: 2_000 });
		});
		await waitFor(() => expect(result.current.attentionSeq).toBe(20));
		expect(result.current.openItems.map((i) => i.itemId)).toEqual(["att_old_2", "att_11", "att_12", "att_13", "att_14"]);

		act(() => {
			client.emitAttentionUpdated({ attentionSeq: 40, itemId: "att_40", kind: "host_approval", state: "open", updatedAt: 4_000 });
		});
		await waitFor(() => expect(result.current.attentionSeq).toBe(40));
		expect(result.current.openItems.map((i) => i.itemId)).toEqual(["att_11", "att_12", "att_14", "att_40"]);
		expect(urls).toEqual([
			"/api/v1/attention?state=open",
			"/api/v1/attention?sinceSeq=10",
			"/api/v1/attention?sinceSeq=12",
			"/api/v1/attention?sinceSeq=20",
			"/api/v1/attention?sinceSeq=25",
		]);
	});

	it("updates local state on PikaDO resolve and ConversationDO host_approval resolve, and rethrows errors", async () => {
		const approval = makeAttentionItem("apr_1", "host_approval", {
			attentionSeq: 2,
			projRev: 1,
			toolName: "shell_exec",
			title: "Run deploy script",
			convId: "conv_1",
		});
		const memory = makeAttentionItem("mem_1", "bot_memory_proposal", {
			attentionSeq: 3,
			projRev: 1,
			botId: "bot_1",
			title: "Remember staging URL",
		});

		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			if (url.includes("/api/v1/attention?state=open")) {
				return jsonResponse({ attentionSeq: 3, items: [approval, memory], closed: [], hasMore: false });
			}
			if (url.endsWith("/api/v1/attention/apr_1/resolve")) {
				// ConversationDO approval command shape (no `.item` wrapper)
				return jsonResponse({
					ok: true,
					command: "approval_approve",
					approvalId: "apr_1",
					state: "completed",
					projRev: 3,
				});
			}
			if (url.endsWith("/api/v1/attention/mem_1/resolve")) {
				if ((body as { action: string }).action === "dismiss") {
					return jsonResponse({ error: "conflict", message: "Item locked by sync" }, 409);
				}
				return jsonResponse({
					ok: true,
					attentionSeq: 4,
					noteId: "note_42",
					item: { ...memory, state: "resolved", projRev: 2, attentionSeq: 4, resolvedAt: 20_000 },
				});
			}
			return jsonResponse({ error: "unexpected" }, 500);
		};

		const api = new PikaApi("/", fetchImpl);
		const { result } = renderHook(() => useAttention({ api, enabled: true }));
		await waitFor(() => expect(result.current.openItems).toHaveLength(2));

		// Resolve host_approval via ConversationDO response shape
		await act(async () => {
			await result.current.resolve("apr_1", { action: "approve" });
		});
		expect(result.current.openItems.map((i) => i.itemId)).toEqual(["mem_1"]);

		// Error is rethrown (never swallowed)
		await expect(
			act(async () => {
				await result.current.resolve("mem_1", { action: "dismiss" });
			}),
		).rejects.toThrow("Item locked by sync");
		expect(result.current.openItems.map((i) => i.itemId)).toEqual(["mem_1"]);

		// Accept memory proposal -> PikaDO response with noteId & bumped attentionSeq
		const res = await act(() => result.current.resolve("mem_1", { action: "approve" }));
		expect(res.noteId).toBe("note_42");
		expect(result.current.openItems).toEqual([]);
		expect(result.current.attentionSeq).toBe(4);
	});
});

const TEST_REPO = gitCheckout("a", DEFAULT_REPO);
const TEST_RAIL = rail("mac", [TEST_REPO]);

function UnifiedRailHarness({
	waitingAgents,
	attentionItems,
	lostAttention,
	onResolveAttention,
	onForgetAttention,
	onAckAttention,
	onOpenAttentionDocument,
	onOpenAttentionBot,
	onOpenAttentionConversation,
}: {
	waitingAgents: ReturnType<typeof makeAgent>[];
	attentionItems: AttentionItem[];
	lostAttention?: readonly LostAttentionItem[];
	onResolveAttention?: (itemId: string, req: AttentionResolveRequest) => Promise<unknown>;
	onForgetAttention?: (itemId: string) => void;
	onAckAttention?: (seq: number) => Promise<unknown>;
	onOpenAttentionDocument?: (docId: string) => void;
	onOpenAttentionBot?: (botId: string) => void;
	onOpenAttentionConversation?: (convId: string) => void;
}) {
	const nodes = [makeNodeView("mac", waitingAgents)];
	const agents = railAgents(nodes, () => "other");
	const map = new Map(agents.map((a) => [a.key, a]));
	const inbox = useInbox(agents, undefined, false);
	return (
		<div data-workspace="">
			<AgentRail
				nodes={nodes}
				agents={map}
				inbox={inbox}
				railNodeOf={() => TEST_RAIL}
				homeOf={() => "/home/dev"}
				onHover={() => {}}
				onAgent={() => {}}
				onNode={() => {}}
				onPlace={() => {}}
				canClosePane={() => false}
				onClosePane={() => {}}
				onKill={() => {}}
				attentionItems={attentionItems}
				{...(lostAttention ? { lostAttention } : {})}
				{...(onResolveAttention ? { onResolveAttention } : {})}
				{...(onForgetAttention ? { onForgetAttention } : {})}
				{...(onAckAttention ? { onAckAttention } : {})}
				{...(onOpenAttentionDocument ? { onOpenAttentionDocument } : {})}
				{...(onOpenAttentionBot ? { onOpenAttentionBot } : {})}
				{...(onOpenAttentionConversation ? { onOpenAttentionConversation } : {})}
			/>
		</div>
	);
}

function expandRailAttentionRow(container: HTMLElement, itemId: string): HTMLElement {
	const bell = container.querySelector<HTMLButtonElement>("[data-rail-needs-filter]");
	if (bell && bell.getAttribute("aria-pressed") === "false") fireEvent.click(bell);
	const row = container.querySelector<HTMLButtonElement>(`[data-pinned-attention-row="${itemId}"]`)!;
	expect(row).not.toBeNull();
	if (row.getAttribute("aria-expanded") !== "true") fireEvent.click(row);
	const panel = container.querySelector<HTMLElement>(`[data-attention-inline-panel="${itemId}"]`)!;
	expect(panel).not.toBeNull();
	return panel;
}

describe("AgentRail Needs you sidebar rows across every AttentionItem kind", () => {
	it("renders and resolves host_approval (Approve & Deny)", async () => {
		localStorage.setItem(RAIL_KEY, JSON.stringify({ view: "project" }));
		const onResolve = vi.fn().mockResolvedValue({ ok: true });
		const onOpenConversation = vi.fn();
		const item = makeAttentionItem("apr_ui", "host_approval", {
			toolName: "git_push",
			targetSummary: "origin/main (3 commits)",
			title: "Push commits to main",
			convId: "conv_push",
		});

		const { container } = render(
			<UnifiedRailHarness
				waitingAgents={[]}
				attentionItems={[item]}
				onResolveAttention={onResolve}
				onOpenAttentionConversation={onOpenConversation}
			/>,
		);
		const panel = expandRailAttentionRow(container, "apr_ui");

		expect(panel.querySelector('[data-attention-tool="apr_ui"]')?.textContent).toBe("Git push");
		const solidButtons = [...panel.querySelectorAll("button")].filter((b) => b.className.includes("bg-accent"));
		expect(solidButtons.map((b) => b.getAttribute("data-attention-action"))).toEqual(["approve"]);
		expect(panel.className).toContain("border-l-2");
		expect(panel.textContent).toContain("origin/main (3 commits)");

		fireEvent.click(panel.querySelector<HTMLButtonElement>('[data-attention-action="approve"]')!);
		await waitFor(() => expect(onResolve).toHaveBeenCalledWith("apr_ui", { action: "approve" }));

		fireEvent.click(panel.querySelector<HTMLButtonElement>('[data-attention-action="deny"]')!);
		await waitFor(() => expect(onResolve).toHaveBeenCalledWith("apr_ui", { action: "deny" }));

		fireEvent.click(panel.querySelector<HTMLButtonElement>('[data-attention-jump="conversation"]')!);
		expect(onOpenConversation).toHaveBeenCalledWith("conv_push");
	});

	it("renders bot_question with inline answer form and Dismiss", async () => {
		localStorage.setItem(RAIL_KEY, JSON.stringify({ view: "project" }));
		const onResolve = vi.fn().mockResolvedValue({ ok: true });
		const item = makeAttentionItem("q_1", "bot_question", {
			title: "Should I cut v0.12 today?",
			body: "All release checks passed on staging.",
			botId: "bot_rel",
		});

		const { container } = render(<UnifiedRailHarness waitingAgents={[]} attentionItems={[item]} onResolveAttention={onResolve} />);
		const panel = expandRailAttentionRow(container, "q_1");
		const input = panel.querySelector<HTMLTextAreaElement>('[data-ask-user-text-input="0"]')!;
		const submitBtn = panel.querySelector<HTMLButtonElement>('[data-attention-action="answer"]')!;
		expect(submitBtn.disabled).toBe(true);

		fireEvent.change(input, { target: { value: "Yes, ship after noon" } });
		expect(submitBtn.disabled).toBe(false);
		fireEvent.click(submitBtn);
		await waitFor(() =>
			expect(onResolve).toHaveBeenCalledWith("q_1", { action: "answer", answers: ["Yes, ship after noon"], from: "needs_you" }),
		);

		fireEvent.click(panel.querySelector<HTMLButtonElement>('[data-attention-action="dismiss"]')!);
		await waitFor(() => expect(onResolve).toHaveBeenCalledWith("q_1", { action: "dismiss" }));
	});

	it("renders bot_memory_proposal preview (title, hook, body) with Accept into memory & Dismiss", async () => {
		localStorage.setItem(RAIL_KEY, JSON.stringify({ view: "project" }));
		const onResolve = vi.fn().mockResolvedValue({ ok: true, noteId: "note_9" });
		const item = makeAttentionItem("mem_ui", "bot_memory_proposal", {
			botId: "bot_mem",
			title: "Staging deploy window",
			metadata: {
				title: "Staging deploy window",
				hook: "Always check maintenance window before staging deploys",
				category: "ops",
				body: "Deployments run Mondays and Thursdays at 14:00 UTC.",
			},
		});

		const { container } = render(<UnifiedRailHarness waitingAgents={[]} attentionItems={[item]} onResolveAttention={onResolve} />);
		const panel = expandRailAttentionRow(container, "mem_ui");
		expect(panel.querySelector('[data-attention-memory-hook="mem_ui"]')?.textContent).toContain("Always check maintenance window");
		expect(panel.querySelector('[data-attention-memory-body="mem_ui"]')?.textContent).toContain("Mondays and Thursdays");

		fireEvent.click(panel.querySelector<HTMLButtonElement>('[data-attention-action="approve"]')!);
		await waitFor(() => expect(onResolve).toHaveBeenCalledWith("mem_ui", { action: "approve" }));

		fireEvent.click(panel.querySelector<HTMLButtonElement>('[data-attention-action="dismiss"]')!);
		await waitFor(() => expect(onResolve).toHaveBeenCalledWith("mem_ui", { action: "dismiss" }));
	});

	it("renders doc_proposal and doc_mention with Review/Open document jump and Dismiss", async () => {
		localStorage.setItem(RAIL_KEY, JSON.stringify({ view: "project" }));
		const onResolve = vi.fn().mockResolvedValue({ ok: true });
		const onOpenDocument = vi.fn();
		const proposal = makeAttentionItem("doc_p1", "doc_proposal", {
			docId: "doc_rfc",
			title: "Proposed edits to RFC-016",
			targetSummary: "3 hunks in section 4",
			createdAt: 1_000,
		});
		const mention = makeAttentionItem("doc_m1", "doc_mention", {
			docId: "doc_notes",
			title: "Mentioned in Launch Notes",
			body: "@owner please confirm rollout timing",
			createdAt: 2_000,
		});

		const { container } = render(
			<UnifiedRailHarness
				waitingAgents={[]}
				attentionItems={[proposal, mention]}
				onResolveAttention={onResolve}
				onOpenAttentionDocument={onOpenDocument}
			/>,
		);

		const propPanel = expandRailAttentionRow(container, "doc_p1");
		fireEvent.click(propPanel.querySelector<HTMLButtonElement>('[data-attention-action="open-document"]')!);
		expect(onOpenDocument).toHaveBeenCalledWith("doc_rfc");
		fireEvent.click(propPanel.querySelector<HTMLButtonElement>('[data-attention-action="dismiss"]')!);
		await waitFor(() => expect(onResolve).toHaveBeenCalledWith("doc_p1", { action: "dismiss" }));

		const mentionPanel = expandRailAttentionRow(container, "doc_m1");
		fireEvent.click(mentionPanel.querySelector<HTMLButtonElement>('[data-attention-action="open-document"]')!);
		expect(onOpenDocument).toHaveBeenCalledWith("doc_notes");
	});

	it.each([
		["bot_paused", "Bot paused due to budget cap", 21],
		["bot_failure", "Nightly sweep failed 3 times", 22],
		["node_offline", "Mac Studio went offline", 23],
		["isolated_quota_full", "Isolated workspace quota reached", 24],
		["bot_need", "Review PR #412", 25],
	] as const)("renders %s with Ack, Resolve, Dismiss, and bot/conversation jumps", async (kind, title, seq) => {
		localStorage.setItem(RAIL_KEY, JSON.stringify({ view: "project" }));
		const onResolve = vi.fn().mockResolvedValue({ ok: true });
		const onAck = vi.fn().mockResolvedValue({ ok: true, ackedSeq: seq });
		const onOpenBot = vi.fn();
		const onOpenConversation = vi.fn();
		const item = makeAttentionItem(`inc_${kind}`, kind, {
			attentionSeq: seq,
			title,
			body: `Details for ${kind}`,
			botId: "bot_ops",
			convId: "conv_ops",
		});

		const { container } = render(
			<UnifiedRailHarness
				waitingAgents={[]}
				attentionItems={[item]}
				onResolveAttention={onResolve}
				onAckAttention={onAck}
				onOpenAttentionBot={onOpenBot}
				onOpenAttentionConversation={onOpenConversation}
			/>,
		);
		const panel = expandRailAttentionRow(container, `inc_${kind}`);

		expect(container.textContent).toContain(title);
		fireEvent.click(panel.querySelector<HTMLButtonElement>('[data-attention-action="ack"]')!);
		await waitFor(() => expect(onAck).toHaveBeenCalledWith(seq));

		fireEvent.click(panel.querySelector<HTMLButtonElement>('[data-attention-action="resolve"]')!);
		await waitFor(() => expect(onResolve).toHaveBeenCalledWith(`inc_${kind}`, { action: "resolve" }));

		fireEvent.click(panel.querySelector<HTMLButtonElement>('[data-attention-action="dismiss"]')!);
		await waitFor(() => expect(onResolve).toHaveBeenCalledWith(`inc_${kind}`, { action: "dismiss" }));

		fireEvent.click(panel.querySelector<HTMLButtonElement>('[data-attention-jump="bot"]')!);
		expect(onOpenBot).toHaveBeenCalledWith("bot_ops");

		fireEvent.click(panel.querySelector<HTMLButtonElement>('[data-attention-jump="conversation"]')!);
		expect(onOpenConversation).toHaveBeenCalledWith("conv_ops");
	});

	it("shows inline role='alert' error when resolve or ack fails (never silently swallows)", async () => {
		localStorage.setItem(RAIL_KEY, JSON.stringify({ view: "project" }));
		const onResolve = vi.fn().mockRejectedValue(new Error("Approval already expired"));
		const item = makeAttentionItem("apr_err", "host_approval", {
			toolName: "deploy",
			title: "Deploy prod",
		});

		const { container } = render(<UnifiedRailHarness waitingAgents={[]} attentionItems={[item]} onResolveAttention={onResolve} />);
		const panel = expandRailAttentionRow(container, "apr_err");
		fireEvent.click(panel.querySelector<HTMLButtonElement>('[data-attention-action="approve"]')!);

		const alert = await waitFor(() => {
			const el = panel.querySelector('[role="alert"]');
			expect(el).not.toBeNull();
			return el!;
		});
		expect(alert.textContent).toContain("Approval already expired");
	});
});

describe("Unified AgentRail Needs you & ActivityRail attention badge", () => {
	it("unifies local agents and Cloud AttentionItems under Needs you (longest wait first, 5-row cap, inline expand & resolve)", async () => {
		localStorage.setItem(RAIL_KEY, JSON.stringify({ view: "project" }));
		const now = Date.now();
		const localAgents = [1, 2, 3].map((i) =>
			makeAgent(`ag_${i}`, {
				checkoutId: TEST_REPO.id,
				worktreePath: DEFAULT_REPO,
				runState: "waiting_approval",
				pendingRequests: [{ id: `req_${i}`, method: "confirm", title: `Confirm ${i}`, message: "", createdAt: now - (6 - i) * HOUR }],
			}),
		);
		const cloudItems = [
			makeAttentionItem("att_oldest", "host_approval", {
				title: "Oldest Cloud Approval",
				toolName: "shell_exec",
				createdAt: now - 10 * HOUR,
			}),
			makeAttentionItem("att_mid", "bot_question", {
				title: "Mid Cloud Question",
				createdAt: now - 4 * HOUR + 1_000,
			}),
			makeAttentionItem("att_newest", "bot_failure", {
				title: "Newest Cloud Failure",
				createdAt: now - 1 * HOUR,
			}),
		];
		const onResolve = vi.fn().mockResolvedValue({ ok: true });

		const { container } = render(
			<UnifiedRailHarness waitingAgents={localAgents} attentionItems={cloudItems} onResolveAttention={onResolve} />,
		);
		const bell = container.querySelector<HTMLButtonElement>("[data-rail-needs-filter]")!;
		if (bell.getAttribute("aria-pressed") === "false") fireEvent.click(bell);

		const group = container.querySelector("[data-pinned-needs-you]")!;
		expect(group).not.toBeNull();
		expect(group.className).toContain("bg-yellow-soft");
		expect(group.querySelector("[data-needs-count]")?.textContent).toBe("6");

		// Capped at 5 rows collapsed, with "1 more" button; oldest Cloud item is first!
		const collapsedRows = [...group.querySelectorAll<HTMLElement>("li > button[data-sidebar-row]")];
		expect(collapsedRows).toHaveLength(5);
		expect(collapsedRows[0]?.dataset.pinnedAttentionRow).toBe("att_oldest");

		const moreBtn = group.querySelector<HTMLButtonElement>("[data-needs-more]")!;
		expect(moreBtn.textContent).toBe("1 more");
		fireEvent.click(moreBtn);
		expect(group.querySelectorAll("li > button[data-sidebar-row]")).toHaveLength(6);

		// Clicking collapsed Cloud AttentionItem row expands inline controls without leaving the sidebar
		const oldestRow = group.querySelector<HTMLButtonElement>('[data-pinned-attention-row="att_oldest"]')!;
		expect(oldestRow.getAttribute("aria-expanded")).toBe("false");
		fireEvent.click(oldestRow);
		expect(oldestRow.getAttribute("aria-expanded")).toBe("true");
		const inlinePanel = group.querySelector('[data-attention-inline-panel="att_oldest"]')!;
		expect(inlinePanel).not.toBeNull();

		fireEvent.click(inlinePanel.querySelector<HTMLButtonElement>('[data-attention-action="approve"]')!);
		await waitFor(() => expect(onResolve).toHaveBeenCalledWith("att_oldest", { action: "approve" }));
	});

	it("renders Cloud AttentionItems inside Recents NeedsSection even with zero waiting local agents", () => {
		localStorage.setItem(RAIL_KEY, JSON.stringify({ view: "recents" }));
		const cloudItem = makeAttentionItem("att_recents", "bot_paused", {
			title: "Release bot paused",
			createdAt: Date.now() - 2 * HOUR,
		});
		const { container } = render(<UnifiedRailHarness waitingAgents={[]} attentionItems={[cloudItem]} />);
		const section = container.querySelector('[data-rail-section="needs"]')!;
		expect(section).not.toBeNull();
		expect(section.className).toContain("bg-yellow-soft");
		expect(section.querySelector("[data-needs-count]")?.textContent).toBe("1");
		expect(section.querySelector('[data-pinned-attention-row="att_recents"]')?.textContent).toContain("Release bot paused");
	});

	it("renders ActivityRail unified attentionCount on Agents row, never on Fleet", () => {
		const { container } = render(
			<ActivityRail domain="bots" onSelectDomain={vi.fn()} socket="open" online={1} nodes={1} attentionCount={2} />,
		);
		expect(container.querySelector('[data-rail-dot="attention"]')).not.toBeNull();
		expect(container.querySelector("[data-rail-attention-count]")?.textContent).toBe("2");
		const fleet = container.querySelector("[data-fleet-trigger]")!;
		expect(fleet.textContent).toBe("Fleet");
		expect([fleet.getAttribute("aria-label"), fleet.getAttribute("data-tip"), fleet.textContent].join(" ")).not.toMatch(/needs? you/i);
	});
});

describe("Multi-tab AttentionAlerts deduplication", () => {
	it("deduplicates across separate tabs by itemId + attentionSeq via localStorage and alerts again on newer attentionSeq", () => {
		const tabA = new AttentionAlerts();
		const tabB = new AttentionAlerts();

		const openApproval = makeAttentionItem("att_multi", "host_approval", {
			attentionSeq: 11,
			title: "Approve prod migration",
			toolName: "sql_migrate",
			convId: "conv_mig",
		});

		const alertsA = tabA.update([openApproval]);
		expect(alertsA).toHaveLength(1);
		expect(alertsA[0]).toMatchObject({
			key: "att_multi@11",
			itemId: "att_multi",
			attentionSeq: 11,
			title: "Approve prod migration",
			body: "sql_migrate",
			route: "/workspace/cloud/conv_mig",
		});

		// Second browser tab seeing the same itemId + attentionSeq must NOT duplicate the notification!
		expect(tabB.update([openApproval])).toEqual([]);

		// Reloaded tab seeing same key also suppressed
		expect(new AttentionAlerts().update([openApproval])).toEqual([]);

		// Closed item never notifies
		expect(tabB.update([{ ...openApproval, state: "resolved", attentionSeq: 12 }])).toEqual([]);

		// Escalated/re-surfaced open item with a newer attentionSeq notifies once across tabs
		const escalated = { ...openApproval, attentionSeq: 14, title: "Approve prod migration (escalated)" };
		expect(tabB.update([escalated])).toHaveLength(1);
		expect(tabA.update([escalated])).toEqual([]);
	});

	it("useAttentionAlerts dispatches browser Notification once and navigates on click", () => {
		const shown: Array<{ title: string; body?: string; tag?: string; onclick?: () => void }> = [];
		class FakeNotification {
			static permission = "granted";
			onclick?: () => void;
			body?: string;
			tag?: string;
			constructor(
				readonly title: string,
				options?: NotificationOptions,
			) {
				this.body = options?.body;
				this.tag = options?.tag;
				shown.push(this);
			}
			close() {}
		}
		vi.stubGlobal("Notification", FakeNotification);
		const open = vi.fn();
		const docItem = makeAttentionItem("att_doc", "doc_proposal", {
			attentionSeq: 3,
			docId: "doc_spec",
			title: "Spec edits ready",
			targetSummary: "2 proposals waiting",
		});

		const view = renderHook(({ items }) => useAttentionAlerts(items, open), {
			initialProps: { items: [docItem] as AttentionItem[] },
		});
		view.rerender({ items: [docItem] });

		expect(shown).toHaveLength(1);
		expect(shown[0]).toMatchObject({
			title: "Spec edits ready",
			body: "2 proposals waiting",
			tag: "pika-attention:att_doc@3",
		});
		shown[0]!.onclick!();
		expect(open).toHaveBeenCalledWith("/workspace/documents/doc_spec");
	});
});

describe("conversation storage attention label", () => {
	it("distinguishes conversation storage full from the generic quota label", () => {
		localStorage.setItem(RAIL_KEY, JSON.stringify({ view: "project" }));
		const storage = makeAttentionItem("inc_storage", "isolated_quota_full", {
			title: "Conversation storage full",
			convId: "conv_1",
			metadata: { sourceKind: "conversation_storage", conversationId: "conv_1", storageBytes: 10, storageLimitBytes: 10 },
		});
		const generic = makeAttentionItem("inc_quota", "isolated_quota_full", {
			title: "Isolated workspace quota reached",
			metadata: {},
		});
		const { container } = render(<UnifiedRailHarness waitingAgents={[]} attentionItems={[storage, generic]} />);
		const bell = container.querySelector<HTMLButtonElement>("[data-rail-needs-filter]")!;
		if (bell.getAttribute("aria-pressed") === "false") fireEvent.click(bell);
		const storageRow = container.querySelector('[data-pinned-attention-row="inc_storage"]');
		const genericRow = container.querySelector('[data-pinned-attention-row="inc_quota"]');
		expect(storageRow?.textContent).toContain("Storage full");
		expect(storageRow?.textContent).not.toContain("Quota reached");
		expect(genericRow?.textContent).toContain("Quota reached");
		expect(genericRow?.textContent).not.toContain("Storage full");
	});
});
