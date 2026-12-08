import { describe, expect, it } from "vitest";
import { addUsage, getLifetimeCost, getLifetimeTotal, getSessionContextPercent, getSessionTokens, PendingUsagePool } from "../src/usage.js";

describe("usage", () => {
	it("getSessionTokens uses billed-token semantics and returns 0 when missing or throwing", () => {
		const session = {
			getSessionStats: () => ({
				tokens: { input: 100, output: 200, cacheRead: 500_000, cacheWrite: 50, total: 500_350 } as any,
				contextUsage: { tokens: 50_300, contextWindow: 200_000, percent: 25 },
			}),
		};
		expect(getSessionTokens(session)).toBe(350);
		expect(getSessionTokens(undefined)).toBe(0);
		expect(
			getSessionTokens({
				getSessionStats: () => {
					throw new Error("nope");
				},
			} as any),
		).toBe(0);
	});

	it.each([
		[undefined, null],
		[{ tokens: null, contextWindow: 200_000, percent: null }, null],
		[{ tokens: 50_000, contextWindow: 200_000, percent: 25 }, 25],
	])("getSessionContextPercent(%j) -> %j", (contextUsage, expected) => {
		const session = { getSessionStats: () => ({ tokens: { input: 10, output: 20, cacheWrite: 5 }, contextUsage }) };
		expect(getSessionContextPercent(session)).toBe(expected);
	});

	it("getLifetimeTotal handles undefined, diverges from session tokens on compaction, and stays monotone", () => {
		expect(getLifetimeTotal(undefined)).toBe(0);
		expect(getLifetimeTotal({ input: 100, output: 200, cacheWrite: 50 })).toBe(350);

		let sessionTokens = { input: 100, output: 200, cacheWrite: 50 };
		const session = { getSessionStats: () => ({ tokens: sessionTokens }) };
		const lifetime = { input: 100, output: 200, cacheWrite: 50 };
		expect([getSessionTokens(session), getLifetimeTotal(lifetime)]).toEqual([350, 350]);

		sessionTokens = { input: 0, output: 0, cacheWrite: 0 };
		expect([getSessionTokens(session), getLifetimeTotal(lifetime)]).toEqual([0, 350]);

		sessionTokens = { input: 80, output: 150, cacheWrite: 30 };
		addUsage(lifetime, sessionTokens);
		expect([getSessionTokens(session), getLifetimeTotal(lifetime)]).toEqual([260, 610]);

		const mono = { input: 0, output: 0, cacheWrite: 0 };
		for (let i = 0; i < 5; i++) addUsage(mono, { input: 1000, output: 200, cacheWrite: 50 });
		const before = getLifetimeTotal(mono);
		expect(before).toBe(5 * 1250);
		for (let i = 0; i < 3; i++) addUsage(mono, { input: 800, output: 150, cacheWrite: 30 });
		expect(getLifetimeTotal(mono)).toBe(before + 3 * 980);
		expect(getLifetimeTotal(mono)).toBeGreaterThan(before);
		expect(mono.input + mono.output + mono.cacheWrite).toBe(getLifetimeTotal(mono));
	});

	it("cost accumulation sums cost and cacheRead without inflating display total, leaving zero-cost absent", () => {
		const priced: { input: number; output: number; cacheWrite: number; cacheRead?: number; cost?: number } = {
			input: 0,
			output: 0,
			cacheWrite: 0,
		};
		addUsage(priced, { input: 100, output: 50, cacheWrite: 10, cacheRead: 900, cost: 0.002 });
		addUsage(priced, { input: 200, output: 80, cacheWrite: 20, cacheRead: 1800, cost: 0.004 });
		expect(getLifetimeCost(priced)).toBeCloseTo(0.006, 10);
		expect(getLifetimeTotal(priced)).toBe(460);
		expect(priced.cacheRead).toBe(2700);

		const unpriced: { input: number; output: number; cacheWrite: number; cost?: number } = { input: 0, output: 0, cacheWrite: 0 };
		addUsage(unpriced, { input: 10, output: 5, cacheWrite: 0, cost: 0 });
		expect(unpriced.cost).toBeUndefined();
		expect([getLifetimeCost(unpriced), getLifetimeCost(undefined), getLifetimeCost({ input: 1, output: 1, cacheWrite: 0 })]).toEqual([
			0, 0, 0,
		]);
	});

	describe("PendingUsagePool", () => {
		const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

		it("drains accumulated spend into complete pi Usage and empties on drain", () => {
			const pool = new PendingUsagePool();
			pool.add({ input: 100, output: 50, cacheWrite: 10, cacheRead: 900, cost: 0.01 });
			pool.add({ input: 200, output: 80, cacheWrite: 20, cacheRead: 1800, cost: 0.02 });
			expect(pool.drain()).toEqual({
				input: 300,
				output: 130,
				cacheRead: 2700,
				cacheWrite: 30,
				totalTokens: 3160,
				cost: { ...zeroCost, total: 0.03 },
			});
			expect(pool.drain()).toBeUndefined();
		});

		it.each([
			[undefined, undefined],
			[{ input: 0, output: 0, cacheWrite: 0, cost: 0 }, undefined],
			[
				{ input: 100, output: 50, cacheWrite: 10 },
				{ input: 100, output: 50, cacheRead: 0, cacheWrite: 10, totalTokens: 160, cost: zeroCost },
			],
			[
				{ input: 100, output: 50, cacheWrite: 10, cost: 0 },
				{ input: 100, output: 50, cacheRead: 0, cacheWrite: 10, totalTokens: 160, cost: zeroCost },
			],
		])("drains entry=%j", (entry, expected) => {
			const pool = new PendingUsagePool();
			if (entry) pool.add(entry);
			expect(pool.drain()).toEqual(expected);
		});
	});
});
