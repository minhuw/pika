import { describe, expect, it } from "vitest";
import { CLAIM_RETRY_MS, type ResizeNotice, SizeOwner } from "../src/nodes/size";

function owner(cols = 80, rows = 24) {
	const sent: ResizeNotice[] = [];
	let now = 1_000;
	const s = new SizeOwner(
		{ cols, rows },
		(n) => sent.push(n),
		() => now,
	);
	const o = {
		s,
		sent,
		fit: (c: number, r: number) => (s.fitChanged({ cols: c, rows: r }), o),
		res: (c: number, r: number, owned: boolean) => (s.resized({ cols: c, rows: r, owned }), o),
		att: (c: number, r: number) => (s.attached({ cols: c, rows: r }), o),
		input: () => (s.input(), o),
		fitHere: () => (s.fitHere(), o),
		adv: (ms: number) => ((now += ms), o),
		clear: () => ((sent.length = 0), o),
	};
	return o;
}

describe("one size owner", () => {
	it("proposes a passive fit without claiming", () => {
		const o = owner().fit(100, 30);
		expect(o.sent).toEqual([{ cols: 100, rows: 30 }]);
		expect(o.fit(100, 30).fit(80, 24).sent).toHaveLength(1);
	});
	it("claims on keyboard input while not the owner, once until the daemon answers", () => {
		const o = owner().fit(100, 30).clear().input().input();
		expect(o.sent).toEqual([{ cols: 100, rows: 30, claim: true }]);
		expect(o.adv(CLAIM_RETRY_MS).input().sent).toHaveLength(2);
		expect([o.res(100, 30, true).input().sent.length, o.s.owned]).toEqual([2, true]);
	});
	it("renders a non-owner at exactly the broadcast size, offering Fit here", () => {
		const o = owner().fit(100, 30).res(120, 40, false);
		expect([o.s.size, o.s.canFitHere]).toEqual([{ cols: 120, rows: 40 }, true]);
		expect(o.clear().fitHere().sent).toEqual([{ cols: 100, rows: 30, claim: true }]);
	});
	it("does not offer Fit here to the owner, or when the sizes already match", () => {
		const o = owner().fit(100, 30).res(100, 30, false);
		expect([o.s.canFitHere, o.fit(90, 30).res(120, 40, true).s.canFitHere]).toEqual([false, false]);
	});
	it("loses ownership when another client claims, and on a fresh attach", () => {
		const o = owner().res(100, 30, true).res(90, 20, false);
		expect([o.s.owned, o.res(90, 20, true).att(90, 20).s.owned]).toEqual([false, false]);
	});
	it("claims at the PTY's size before any fit is known", () => {
		expect(owner(70, 20).input().sent).toEqual([{ cols: 70, rows: 20, claim: true }]);
	});
});
