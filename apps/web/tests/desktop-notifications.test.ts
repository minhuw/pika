// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PikaDesktopBridge } from "../src/lib/desktop";
import type { NodesSnapshot } from "../src/nodes/client";
import type { AgentInfo, AttentionItem, AttentionListResponse, AttentionUpdated } from "../src/nodes/contract";
import {
	getDesktopNotificationsEnabled,
	setDesktopNotificationsEnabled,
	useDesktopNotificationsEnabled,
} from "../src/nodes/desktopNotificationPreferences";
import { agentCompletionNotifications, useDesktopNotifications } from "../src/nodes/desktopNotifications";
import { type AttentionApiLike, useAttention } from "../src/nodes/useAttention";
import { createDeferred, makeAgent, makeNodeView } from "./support/workspace";

afterEach(() => {
	cleanup();
	localStorage.clear();
});

function item(itemId: string, attentionSeq: number, overrides: Partial<AttentionItem> = {}): AttentionItem {
	return {
		id: itemId,
		itemId,
		attentionSeq,
		kind: "bot_question",
		source: "conv",
		state: "open",
		priority: "normal",
		projRev: 1,
		createdAt: 1,
		updatedAt: 1,
		title: "Which region should we deploy to?",
		...overrides,
	};
}

const snapshot = (agent: AgentInfo, epoch = 1, agentsListed = true): NodesSnapshot => ({
	status: "open",
	nodes: [{ ...makeNodeView("mac", [agent]), epoch, agentsListed }],
});
const running = makeAgent("agent_123", { name: "Review the release", runState: "running", completedTurn: 1 });
const done = { ...running, runState: "idle", completedTurn: 2 } as const;

function mount(initial: AttentionListResponse | Promise<AttentionListResponse>) {
	const bridge = {
		notify: vi.fn<PikaDesktopBridge["notify"]>(),
		closeNotification: vi.fn<PikaDesktopBridge["closeNotification"]>(),
		setBadgeCount: vi.fn<PikaDesktopBridge["setBadgeCount"]>(),
	};
	let nodes = snapshot(running);
	const updates = new Set<(event: AttentionUpdated) => void>();
	const subscriptions = new Set<() => void>();
	const client = {
		attentionSeq: 0,
		getSnapshot: () => nodes,
		subscribe(callback: () => void) {
			subscriptions.add(callback);
			return () => subscriptions.delete(callback);
		},
		onAttentionUpdated(callback: (event: AttentionUpdated) => void) {
			updates.add(callback);
			return () => updates.delete(callback);
		},
	};
	const publish = (next: NodesSnapshot, seq = client.attentionSeq) => {
		nodes = next;
		client.attentionSeq = seq;
		for (const notify of subscriptions) notify();
	};
	const push = ({ itemId, attentionSeq, kind, state, updatedAt }: AttentionItem) => {
		client.attentionSeq = Math.max(client.attentionSeq, attentionSeq);
		for (const notify of updates) notify({ type: "attention_updated", itemId, attentionSeq, kind, state, updatedAt });
	};
	const list = vi.fn<AttentionApiLike["attention"]>().mockImplementationOnce(async () => initial);
	const api = { attention: list, resolveAttention: vi.fn(), ackAttention: vi.fn() };
	const hook = renderHook(() => {
		const attention = useAttention({ api, client });
		useDesktopNotifications(bridge, client, attention);
		return attention.openCount;
	});
	return { ...hook, ...bridge, list, push, publish };
}

describe("desktop notifications", () => {
	it("hydrates and catches up silently, even when a reconnect replay and a new arrival share one delta", async () => {
		const initial = createDeferred<AttentionListResponse>();
		const page = mount(initial.promise);
		const old = item("old", 1);
		await act(async () => {
			page.push(old);
			initial.resolve({ attentionSeq: 1, items: [old] });
		});
		expect(page.setBadgeCount).toHaveBeenLastCalledWith(1);
		expect(page.notify).not.toHaveBeenCalled();

		const replay = item("missed", 2);
		const fresh = item("need:1/2 & 3", 3);
		page.list.mockResolvedValueOnce({ attentionSeq: 3, items: [replay, fresh] });
		await act(async () => {
			page.publish({ status: "closed", nodes: [] });
			page.publish(snapshot(done, 2), 2);
			page.push(replay);
			page.push(fresh);
		});
		expect(page.setBadgeCount).toHaveBeenLastCalledWith(3);
		expect(page.notify).toHaveBeenCalledExactlyOnceWith({
			id: "attention:need:1/2 & 3",
			title: "Needs you",
			body: fresh.title,
			target: "/workspace?attention=need%3A1%2F2%20%26%203",
		});
	});

	it("retries failed initial hydration on reconnect and wakeup and keeps the recovered baseline silent", async () => {
		const initial = createDeferred<AttentionListResponse>();
		const page = mount(initial.promise);
		await act(async () => {
			initial.reject(new Error("temporary network failure"));
		});
		expect(page.list).toHaveBeenCalledTimes(1);

		// A push retries hydration even while the first attempt failed, and a failed retry stays retryable.
		page.list.mockRejectedValueOnce(new Error("still offline"));
		await act(async () => {
			page.push(item("wake", 1));
		});
		expect(page.list).toHaveBeenCalledTimes(2);
		expect(page.result.current).toBe(0);

		const old = item("old", 1);
		const missed = item("missed", 2);
		page.list.mockResolvedValueOnce({ attentionSeq: 2, items: [old, missed] });
		await act(async () => {
			page.publish({ status: "closed", nodes: [] });
			page.publish(snapshot(done, 2), 2);
		});
		expect(page.list).toHaveBeenCalledTimes(3);
		expect(page.result.current).toBe(2);
		expect(page.setBadgeCount).toHaveBeenLastCalledWith(2);
		expect(page.notify).not.toHaveBeenCalled();

		const fresh = item("fresh", 3);
		page.list.mockResolvedValueOnce({ attentionSeq: 3, items: [fresh] });
		await act(async () => page.push(fresh));
		expect(page.result.current).toBe(3);
		expect(page.setBadgeCount).toHaveBeenLastCalledWith(3);
		expect(page.notify).toHaveBeenCalledExactlyOnceWith({
			id: "attention:fresh",
			title: "Needs you",
			body: fresh.title,
			target: "/workspace?attention=fresh",
		});
	});

	it("does not announce unrelated catch-up rows or an arrival that closed before its details loaded", async () => {
		const page = mount({ attentionSeq: 0, items: [] });
		await act(async () => {});
		const arrival = item("brief", 2);
		const closed = item("brief", 3, { state: "resolved", projRev: 2 });
		page.list.mockResolvedValueOnce({ attentionSeq: 3, items: [item("missed", 1), closed] });
		await act(async () => {
			page.push(arrival);
			page.push(closed);
		});
		expect(page.setBadgeCount).toHaveBeenLastCalledWith(1);
		expect(page.notify).not.toHaveBeenCalled();
	});

	it("deduplicates by item ID, limits the preview and removes the notification when resolved", async () => {
		const page = mount({ attentionSeq: 0, items: [] });
		await act(async () => {});
		const entry = item("need_42", 1, { title: `Please\nreview\t${"a".repeat(500)}` });
		page.list.mockResolvedValueOnce({ attentionSeq: 1, items: [entry] });
		await act(async () => {
			page.push(entry);
			page.push(entry);
		});
		const revision = { ...entry, attentionSeq: 2, projRev: 2 };
		page.list.mockResolvedValueOnce({ attentionSeq: 2, items: [revision] });
		await act(async () => page.push(revision));
		expect(page.notify).toHaveBeenCalledTimes(1);
		const [payload] = page.notify.mock.calls[0]!;
		expect(payload.body).toMatch(/^Please review a+…$/);
		expect(payload.body.length).toBe(120);
		expect(page.setBadgeCount).toHaveBeenLastCalledWith(1);

		const closed = item(entry.itemId, 3, { state: "resolved", projRev: 3 });
		page.list.mockResolvedValueOnce({ attentionSeq: 3, items: [closed] });
		await act(async () => page.push(closed));
		expect(page.closeNotification).toHaveBeenCalledExactlyOnceWith(payload.id);
		expect(page.setBadgeCount).toHaveBeenLastCalledWith(0);
	});

	it("reports each completed turn once and distinguishes a failure from a previous failed turn", async () => {
		const page = mount({ attentionSeq: 0, items: [] });
		await act(async () => {
			page.publish(snapshot({ ...done, failedTurn: { turn: 1 } }));
			page.publish(snapshot(done));
			page.publish(snapshot({ ...running, completedTurn: 2 }));
			page.publish(snapshot({ ...done, completedTurn: 3, failedTurn: { turn: 3 } }));
		});
		expect(page.notify.mock.calls.map(([alert]) => alert.body)).toEqual(["Run completed", "Run failed"]);
		expect(page.notify).toHaveBeenCalledWith({
			id: "agent:mac:agent_123",
			title: "Review the release",
			body: "Run completed",
			target: "/workspace/mac/agent:agent_123?alert=1",
		});
		expect(page.setBadgeCount).toHaveBeenLastCalledWith(0);
	});

	it("ignores aborted turns, first listings, changed channels and cached agents during reconnect", () => {
		expect(agentCompletionNotifications(snapshot(running), snapshot({ ...done, completedTurn: 1 }))).toEqual([]);
		expect(agentCompletionNotifications(snapshot(running, 1, false), snapshot(done))).toEqual([]);
		expect(agentCompletionNotifications(snapshot(running), snapshot(done, 2))).toEqual([]);
		expect(agentCompletionNotifications(snapshot(running), snapshot(done, 1, false))).toEqual([]);
	});

	it("disabling clears the badge and re-enabling restores only the current count, without a backlog", async () => {
		const settings = renderHook(useDesktopNotificationsEnabled);
		expect(settings.result.current).toBe(true);
		const page = mount({ attentionSeq: 1, items: [item("old", 1)] });
		await act(async () => {});
		expect(page.setBadgeCount).toHaveBeenLastCalledWith(1);
		act(() => setDesktopNotificationsEnabled(false));
		expect(settings.result.current).toBe(false);
		expect(getDesktopNotificationsEnabled()).toBe(false);
		expect(page.setBadgeCount).toHaveBeenLastCalledWith(0);
		const arrived = item("quiet", 2);
		page.list.mockResolvedValueOnce({ attentionSeq: 2, items: [arrived] });
		await act(async () => {
			page.push(arrived);
			page.publish(snapshot(done));
		});
		expect(page.result.current).toBe(2);
		expect(page.setBadgeCount).toHaveBeenLastCalledWith(0);
		act(() => setDesktopNotificationsEnabled(true));
		expect(page.setBadgeCount).toHaveBeenLastCalledWith(2);
		expect(page.notify).not.toHaveBeenCalled();
		page.unmount();
		expect(page.setBadgeCount).toHaveBeenLastCalledWith(0);
	});
});
