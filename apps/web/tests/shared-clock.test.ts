/** The clock of the relative times in the rail, which `useSyncExternalStore` reads before anybody listens to it. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSharedClock } from "../src/nodes/workspace/AgentRail";

beforeEach(() => void vi.useFakeTimers({ now: 1_000_000 }));
afterEach(() => void vi.useRealTimers());

it("gives the same time twice while nobody listens, as React asks for, and a new one once it is old", () => {
	const clock = createSharedClock(30_000);
	const first = clock.getSnapshot();
	expect(first).toBe(1_000_000);
	vi.setSystemTime(1_000_005);
	expect(clock.getSnapshot()).toBe(first);
	vi.setSystemTime(1_030_000);
	expect(clock.getSnapshot()).toBe(1_030_000);
});

it("moves with its timer for those who listen", () => {
	const clock = createSharedClock(30_000);
	const listener = vi.fn();
	const stop = clock.subscribe(listener);
	vi.advanceTimersByTime(29_999);
	expect([listener.mock.calls.length, clock.getSnapshot()]).toEqual([0, 1_000_000]);
	vi.advanceTimersByTime(1);
	expect([listener.mock.calls.length, clock.getSnapshot()]).toEqual([1, 1_030_000]);
	stop();
	expect(vi.getTimerCount()).toBe(0);
});
