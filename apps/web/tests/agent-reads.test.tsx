// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { PikaApi } from "../src/lib/api";
import { AgentReadContext, useAgentReads, useReadAtEnd } from "../src/nodes/agentReads";
import type { NodesSnapshot } from "../src/nodes/client";
import { agentInboxKey } from "../src/nodes/workspace/inbox";

const key = agentInboxKey("node", "agent");
const snapshot = (turn: number | undefined, running = false) =>
	({
		nodes: [
			{
				info: { id: "node" },
				agents: [
					{
						agentId: "agent",
						sessionId: "s",
						runState: running ? "running" : "idle",
						leafId: running ? "old" : "new",
						pendingRequests: [],
						completedTurn: turn,
					},
				],
			},
		],
	}) as unknown as NodesSnapshot;

const server = () => {
	let through = 0;
	let revision = 0;
	const sync = vi.fn(async ({ reads, after }: { reads: { through: number }[]; after: number }) => {
		if (reads[0] && reads[0].through > through) {
			through = reads[0].through;
			revision++;
		}
		return { items: after < revision ? [{ node: "node", agent: "agent", through, revision }] : [], more: false };
	});
	const api = { origin: "", base: "/", syncAgentReads: sync } as unknown as PikaApi;
	return { sync, api, through: () => through };
};

const mount = (api: PikaApi, initialProps: NodesSnapshot, uid = "alice", enabled = true) =>
	renderHook((state) => useAgentReads(state, api, { uid, features: enabled ? ["agent_reads"] : [] }, [{ id: "bot", hostNodeId: "node" }]), {
		initialProps,
	});
const flush = async (ms = 0) =>
	act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});
afterEach(() => {
	cleanup();
	localStorage.clear();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

it("keeps a finished agent unread in the next window and after reload", async () => {
	vi.useFakeTimers();
	const { api, through } = server();
	const a = mount(api, snapshot(0, true));
	await flush();
	a.rerender(snapshot(1));
	await flush();
	expect(a.result.current.unread.has(key)).toBe(true);
	const b = mount(api, snapshot(1));
	a.unmount();
	const reload = mount(api, snapshot(1));
	await flush();
	expect(b.result.current.unread.has(key)).toBe(true);
	expect(reload.result.current.unread.has(key)).toBe(true);
	act(() => b.result.current.store.mark("node", "agent", 1));
	await flush(31_000);
	expect(through()).toBe(1);
	expect(reload.result.current.unread.has(key)).toBe(false);
	expect(reload.result.current.botUnread).toBe(0);
});

it("retries offline reads across reload, isolates accounts and never regresses", async () => {
	vi.useFakeTimers();
	const { api, sync, through } = server();
	sync.mockRejectedValue(new Error("offline"));
	const a = mount(api, snapshot(3));
	await flush();
	act(() => a.result.current.store.mark("node", "agent", 3));
	await flush();
	a.unmount();
	const other = mount(api, snapshot(3), "bob");
	await flush();
	expect(other.result.current.unread.has(key)).toBe(true);
	other.unmount();
	const b = mount(api, snapshot(3));
	await flush();
	expect(b.result.current.unread.has(key)).toBe(false);
	sync.mockReset();
	act(() => window.dispatchEvent(new Event("online")));
	await flush(4000);
	expect(through()).toBe(3);
	act(() => b.result.current.store.mark("node", "agent", 2));
	b.rerender(snapshot(2));
	await flush();
	expect(b.result.current.unread.has(key)).toBe(false);
});

it("neither the old catalog nor a metadata edit makes old work unread, and old servers receive no requests", async () => {
	vi.useFakeTimers();
	const { api, sync } = server();
	const a = mount(api, snapshot(0), "alice", false);
	expect(a.result.current.unread.size).toBe(0);
	a.rerender(snapshot(undefined));
	expect(a.result.current.unread.size).toBe(0);
	a.rerender(snapshot(undefined, true));
	a.rerender(snapshot(undefined));
	expect(a.result.current.unread.has(key)).toBe(true);
	await flush(4000);
	expect(sync).not.toHaveBeenCalled();
});

it("only reads a mounted conversation at its end in a foreground window", async () => {
	vi.useFakeTimers();
	const { api, through } = server();
	const a = mount(api, snapshot(1));
	const el = document.createElement("div");
	vi.spyOn(el, "getClientRects").mockReturnValue([new DOMRect()] as unknown as DOMRectList);
	const focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
	const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
	const hook = renderHook(({ turn, pinned }) => useReadAtEnd("node", "agent", turn, pinned, el), {
		initialProps: { turn: 1, pinned: true },
		wrapper: ({ children }: { children: ReactNode }) => (
			<AgentReadContext.Provider value={a.result.current.store}>{children}</AgentReadContext.Provider>
		),
	});
	await flush(4000);
	expect(through()).toBe(0);
	visibility.mockReturnValue("visible");
	act(() => document.dispatchEvent(new Event("visibilitychange")));
	await flush();
	expect(through()).toBe(0);
	focused.mockReturnValue(true);
	act(() => window.dispatchEvent(new Event("focus")));
	await flush();
	expect(through()).toBe(1);
	a.rerender(snapshot(2));
	hook.rerender({ turn: 2, pinned: false });
	await flush(4000);
	expect(through()).toBe(1);
	hook.rerender({ turn: 2, pinned: true });
	await flush();
	expect(through()).toBe(2);
});

it("follows the revision cursor across pages and keeps a newer click made during a request", async () => {
	vi.useFakeTimers();
	const { api, sync } = server();
	let release!: () => void;
	const waitForNetwork = new Promise<void>((resolve) => {
		release = resolve;
	});
	sync.mockImplementationOnce(async () => {
		await waitForNetwork;
		return { items: [{ node: "node", agent: "agent", through: 1, revision: 5 }], more: true };
	});
	const a = mount(api, snapshot(3));
	act(() => a.result.current.store.mark("node", "agent", 3));
	release();
	await flush();
	expect(sync).toHaveBeenNthCalledWith(2, { uid: "alice", after: 5, reads: [{ node: "node", agent: "agent", through: 3 }] });
	expect(a.result.current.unread.has(key)).toBe(false);
});

it("shares the same cached value with an older server without using its missing route", async () => {
	vi.useFakeTimers();
	const { api, sync } = server();
	const a = mount(api, snapshot(1), "alice", false);
	expect(a.result.current.unread.has(key)).toBe(true);
	act(() => a.result.current.store.mark("node", "agent", 1));
	a.unmount();
	const reload = mount(api, snapshot(1), "alice", false);
	await flush(4000);
	expect(reload.result.current.unread.size).toBe(0);
	expect(sync).not.toHaveBeenCalled();
});

it("picks up a same-browser read while offline, ignoring other accounts and older events", async () => {
	vi.useFakeTimers();
	const { api, sync } = server();
	sync.mockRejectedValue(new Error("offline"));
	const a = mount(api, snapshot(2));
	await flush();
	const send = (uid: string, through: number) =>
		act(() => {
			window.dispatchEvent(
				new StorageEvent("storage", {
					key: "pika.agent-read.v1:" + JSON.stringify(["", "/", uid]) + ":" + key,
					newValue: String(through),
				}),
			);
		});
	send("bob", 2);
	expect(a.result.current.unread.has(key)).toBe(true);
	send("alice", 2);
	send("alice", 1);
	expect(a.result.current.unread.has(key)).toBe(false);
});
