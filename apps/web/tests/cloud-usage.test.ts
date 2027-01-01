import { describe, expect, it } from "vitest";
import { cloudUsageTelemetry } from "../src/cloud/usage";

describe("cloudUsageTelemetry", () => {
	it("counts reasoning once, because the server reports it inside output", () => {
		const usage = cloudUsageTelemetry({
			models: {
				a: { input: 100, output: 50, reasoning: 20, cacheRead: 10, cacheWrite: 5 },
				b: { input: 1, output: 2 },
			},
		})?.usage;
		expect(usage).toMatchObject({ input: 101, output: 32, thinking: 20, cacheRead: 10, cacheWrite: 5, totalTokens: 168 });
	});
});
