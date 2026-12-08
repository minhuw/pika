import { describe, expect, it, vi } from "vitest";
import { resolveAgentInvocationConfig } from "../src/invocation-config.js";
import * as st from "../src/service-tier.js";
import type { AgentConfig } from "../src/types.js";

describe("local service tiers", () => {
	it("gives frontmatter precedence, maps tiers, and validates APIs/values", () => {
		const r1 = resolveAgentInvocationConfig({ serviceTier: "standard" } as AgentConfig, { service_tier: "fast" });
		expect(r1).toMatchObject({ serviceTier: "standard", serviceTierFromParams: false });
		expect(resolveAgentInvocationConfig(undefined, { service_tier: "fast" })).toMatchObject({
			serviceTier: "fast",
			serviceTierFromParams: true,
		});
		expect(resolveAgentInvocationConfig(undefined, {})).toMatchObject({ serviceTier: undefined, serviceTierFromParams: false });

		for (const [input, expected] of [
			["fast", "priority"],
			["standard", "default"],
			["flex", "flex"],
			["auto", "auto"],
		]) {
			expect(st.serviceTierRequestValue(input)).toBe(expected);
			expect(st.parseServiceTier(` ${input.toUpperCase()} `)).toBe(input);
		}
		for (const v of [42, {}, "invalid"]) expect(() => st.parseServiceTier(v)).toThrow("Invalid service_tier");
		expect(st.parseServiceTier(undefined)).toBeUndefined();
		for (const api of ["openai-responses", "openai-codex-responses", "cliproxyapi-codex-responses"]) {
			expect(st.modelSupportsServiceTier({ api })).toBe(true);
		}
		expect(st.modelSupportsServiceTier({ api: "anthropic-messages" })).toBe(false);
		expect(st.modelSupportsServiceTier(undefined)).toBe(false);
	});

	it("pins each request after async or mutating payload hooks and rejects non-object payloads", async () => {
		const base = vi.fn((..._args: unknown[]) => "stream");
		const s1 = { agent: { streamFunction: base } };
		st.applyServiceTier(s1 as any, "fast");
		const model = { api: "openai-responses" };
		const hook = vi.fn(async () => ({ transformed: true, service_tier: "flex" }));
		for (let i = 0; i < 2; i++) {
			expect(s1.agent.streamFunction(model, {}, { temperature: 0, onPayload: hook } as any)).toBe("stream");
			const opts = (base.mock.calls.at(-1) as any)[2];
			expect(opts).toMatchObject({ temperature: 0, serviceTier: "priority" });
			expect(await opts.onPayload({ original: true }, model)).toEqual({ transformed: true, service_tier: "priority" });
		}
		expect(hook).toHaveBeenCalledTimes(2);

		const base2 = vi.fn();
		const s2 = { agent: { streamFunction: base2 } };
		st.applyServiceTier(s2 as any, "standard");
		s2.agent.streamFunction({}, {}, { onPayload: (p: any) => void (p.kept = true) } as any);
		const opts2 = (base2.mock.calls[0] as any)[2];
		expect(await opts2.onPayload({ service_tier: "priority" }, {})).toEqual({ kept: true, service_tier: "default" });
		await expect(opts2.onPayload([], {})).rejects.toThrow("non-object");
	});
});
