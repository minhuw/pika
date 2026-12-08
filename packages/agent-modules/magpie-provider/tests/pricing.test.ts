import { calculateCost, type Model, type ModelCost, type Provider } from "@earendil-works/pi-ai";
import { createExtensionRuntime } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";

vi.mock("../catalog-pricing.ts", async (o) => ({ ...(await o<object>()), loadModelsDevPricing: async () => undefined }));

import { parseModels } from "../index.ts";
import { magpieModelName, magpiePricingNames } from "../model-identity.ts";
import { usageFromResponse } from "../native-compaction/native-compaction.ts";
import { createMagpiePricingResolver, withMagpiePricing } from "../pricing.ts";
import * as fx from "./helpers/fixtures.ts";

const tier0 = { inputTokensAbove: 200000, input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 };
const rates: ModelCost = { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5, tiers: [tier0] };
const est = (c: ModelCost = rates) => ({ ...c, magpiePricing: "estimate" });
const unavail = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, magpiePricing: "unavailable" };
const cat = (id: string, mId: string, cost = rates) => ({ id, getModels: () => [{ id: mId, provider: id, cost } as Model<any>] });
const mk = (...ps: Pick<Provider, "id" | "getModels">[]) => createMagpiePricingResolver(ps);
const parse = (data: unknown[]) => parseModels({ data }, "https://gateway.example");

it("prices names across prefixes, deep clones, normalizes canonical IDs, handles @ params, and rejects bad IDs", () => {
	const c4 = [
		["openai", "gpt"],
		["anthropic", "claude"],
		["deepseek", "deepseek"],
		["xai", "grok"],
	].map(([p, n]) => cat(p, `${n}-fixture`));
	const r = mk(...c4);
	const pList = "openai,codex,auto,mercerrouter,anthropic,deepseek,grok,xai,unknown-vendor,group,gateway/nested/group";
	const pfx = ["", ...pList.split(",").map((p) => `${p}/`)];
	for (const n of ["gpt-fixture", "claude-fixture", "deepseek-fixture", "grok-fixture"])
		for (const p of pfx) expect(r(p + n)).toEqual(est());
	for (const id of ["gpt-fixture-new", "gpt-fixture-build-fast", "GPT-fixture", "gpt", "unknown/claude-fixture-v2"])
		expect(r(id)).toEqual(unavail);

	const source = structuredClone(rates);
	const rClone = mk(cat("openai", "gpt-fixture", source));
	const cost = rClone("group/gpt-fixture");
	cost.input = cost.cacheRead = cost.tiers![0].input = cost.tiers![0].cacheWrite = 999;
	cost.tiers!.push({ ...cost.tiers![0], inputTokensAbove: 900000 });
	expect([source, rClone("gpt-fixture")]).toEqual([rates, est()]);

	const rCanon = mk(cat("anthropic", "canonical/nested/Unexpected.Model@500k-build-fast"));
	for (const id of ["Unexpected.Model@500k-build-fast", "unknown/Unexpected.Model@500k-build-fast"])
		expect([magpieModelName(id), rCanon(id)]).toEqual(["Unexpected.Model@500k-build-fast", est()]);
	for (const id of ["Unexpected.Model", "unexpected.model@500k-build-fast", "Unexpected.Model@500k"]) expect(rCanon(id)).toEqual(unavail);

	const atA = [cat("openai", "gpt-fixture"), cat("xai", "grok-fixture"), cat("anthropic", "model")];
	const rAt = mk(...atA, cat("deepseek", "model@a", { ...rates, input: 8 }));
	for (const id of ["gpt-fixture@500k", "group/grok-fixture@500k", "model@a@b"]) expect(rAt(id)).toEqual(est());
	expect([rAt("model@a"), rAt("@500k")]).toEqual([est({ ...rates, input: 8 }), unavail]);
	const exact = { ...rates, input: 9 };
	const both = mk(cat("openai", "gpt-fixture"), cat("anthropic", "nested/gpt-fixture@500k", exact));
	const c2 = both("gpt-fixture@500k");
	expect(c2).toEqual(est(exact));
	c2.tiers![0].input = 999;
	expect([both("group/gpt-fixture@500k").tiers![0].input, both("gpt-fixture")]).toEqual([exact.tiers![0].input, est()]);
	const amb = mk(
		cat("openai", "gpt-fixture@500k"),
		cat("anthropic", "gpt-fixture@500k", { ...rates, output: 99 }),
		cat("xai", "gpt-fixture"),
	);
	expect([amb("vendor/gpt-fixture@500k"), amb("gpt-fixture")]).toEqual([unavail, est()]);
	const chkNames = (id: string, exp: string[]) => expect(magpiePricingNames(id)).toEqual(exp);
	chkNames("grok/grok-4.7@500k", ["grok-4.7@500k", "grok-4.7"]), chkNames("model@a@b", ["model@a@b", "model"]);
	chkNames("grok-4.7", ["grok-4.7"]), chkNames("@500k", ["@500k"]), chkNames("gateway/@500k", ["@500k"]);
	for (const id of ["", "a/", "/a", "a//b", "a b", "a*b"]) chkNames(id, []);
	const inv1 = "|/|//gpt-fixture|/gpt-fixture|gateway/|gateway//gpt-fixture| gpt-fixture|gpt-fixture |gate way/gpt-fixture".split("|");
	const inv2 = "gateway/gpt-fixture\n|gateway\t/gpt-fixture|gateway/\u0000gpt-fixture|gateway/\u001fgpt-fixture|gateway\u007f/gpt-fixture";
	const inv3 =
		"gateway\u0085/gpt-fixture|gateway/\u00a0gpt-fixture|gate*/gpt-fixture|gate?/gpt-fixture|gate[ab]/gpt-fixture|gate{a,b}/gpt-fixture";
	const r1 = mk(cat("openai", "gpt-fixture"));
	for (const id of [...inv1, ...inv2.split("|"), ...inv3.split("|"), ..."?*[]{}".split("").map((c) => `gateway/gpt-fixture${c}`)])
		expect([magpieModelName(id), r1(id), mk(cat("openai", id))("gpt-fixture")]).toEqual([undefined, unavail, unavail]);
});

it("filters upstreams, validates rates/tiers, and handles free, duplicate, conflicting, and discovered prices", () => {
	const excluded = ["codex", "grok", "openrouter", "unknown"];
	const upA = [cat("openai", "unfamiliar-name"), cat("anthropic", "gpt-fixture"), ...excluded.map((p) => cat(p, `excluded-${p}`))];
	const rUp = mk(...upA, cat("openrouter", "unfamiliar-name", { ...rates, output: 99 }));
	expect([rUp("grok/unfamiliar-name"), rUp("anthropic/gpt-fixture")]).toEqual([est(), est()]);
	for (const p of excluded) expect(rUp(`excluded-${p}`)).toEqual(unavail);

	const baseKeys = ["input", "output", "cacheRead", "cacheWrite"] as const;
	const tierKeys = ["inputTokensAbove", ...baseKeys] as const;
	const badNums = [Number.NaN, Number.POSITIVE_INFINITY, -1];
	const invB = badNums.flatMap((v) => baseKeys.map((k) => ({ ...rates, [k]: v })));
	const invT = badNums.flatMap((v) => tierKeys.map((k) => ({ ...rates, tiers: [{ ...tier0, [k]: v }] })));
	for (const cost of [...invB, ...invT]) {
		const cBad = cat("openai", "fixture", cost);
		const sets = [[cBad], [cBad, cat("deepseek", "fixture")], [cat("deepseek", "fixture"), cBad]];
		for (const ps of sets) expect(mk(...ps)("any/fixture")).toEqual(ps.length === 1 ? unavail : est());
	}

	const free = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const rFree = mk(cat("openai", "free", free));
	expect([rFree("any/free"), rFree("any/missing")]).toEqual([est(free), unavail]);
	expect(mk(cat("openai", "free", free), cat("xai", "free", { ...free, tiers: [] }))("free")).toEqual(est(free));

	const rTier = { cacheWrite: 5, cacheRead: 0.4, output: 20, input: 4, inputTokensAbove: 200000 };
	const reordered: ModelCost = { tiers: [rTier], cacheWrite: 2.5, output: 10, input: 2, cacheRead: 0.2 };
	const eq = [cat("openai", "canonical/fixture"), cat("anthropic", "nested/fixture", reordered)];
	for (const order of [eq, [...eq].reverse()]) {
		const res = mk(...order);
		for (const id of ["fixture", "openai/fixture", "anthropic/fixture", "unknown/nested/fixture"]) expect(res(id)).toEqual(est());
	}

	const confA = baseKeys.map((k) => ({ ...rates, [k]: rates[k] + 1 }));
	const confB = tierKeys.map((k) => ({ ...rates, tiers: [{ ...tier0, [k]: tier0[k] + 1 }] }));
	const confC: ModelCost[] = [
		{ ...rates, tiers: [] },
		{ ...rates, tiers: [tier0, { ...tier0, inputTokensAbove: 500000 }] },
	];
	for (const cost of [...confA, ...confB, ...confC]) {
		const [a, b, c] = [cat("openai", "fixture"), cat("anthropic", "canonical/fixture", cost), cat("xai", "fixture")];
		for (const order of [
			[a, b, c],
			[b, a, c],
			[c, a, b],
		]) {
			const res = mk(...order);
			for (const id of ["fixture", "openai/fixture", "anthropic/fixture", "xai/fixture", "unknown/nested/fixture"])
				expect(res(id)).toEqual(unavail);
		}
	}
	const [gpt41] = parse([{ id: "codex/gpt-4.1", context_window: 12345, native_endpoints: ["/v1/responses"] }]);
	const exp41A = { id: "codex/gpt-4.1", provider: "magpie", baseUrl: "https://gateway.example/v1", api: "openai-responses" };
	expect(gpt41).toMatchObject({ ...exp41A, contextWindow: 12345, magpiePricing: "estimate" });
	const u41 = calculateCost(gpt41, fx.emptyUsage({ input: 1000, output: 100 })).total;
	expect([gpt41.cost.input > 0, gpt41.cost.output > 0, u41 > 0]).toEqual([true, true, true]);
	const metaA = { native_endpoints: ["/v1/responses"], display_name: "Advertised model", context_window: 400000, max_output_tokens: 12345 };
	const meta = { ...metaA, modalities: { input: ["text", "image"] }, reasoning_levels: ["none", "high"] };
	const qRow = { ...meta, id: "unfamiliar/nested/gpt-5.4", owned_by: "contradictory-owner" };
	const [bare, q] = parse([{ ...meta, id: "gpt-5.4" }, qRow]);
	const tierExp = expect.objectContaining({ inputTokensAbove: expect.any(Number) });
	expect(bare.cost).toEqual(q.cost);
	expect(bare.cost).toMatchObject({ magpiePricing: "estimate", tiers: [tierExp] });
	expect(bare.cost.input).toBeGreaterThan(0);
	const [{ magpieRoute: _a, ...pubBare }, { magpieRoute: _b, ...pubQ }] = [bare, q];
	expect(pubBare).toEqual({ ...pubQ, id: "gpt-5.4" });
	const threshold = bare.cost.tiers![0].inputTokensAbove;
	for (const input of [1000, threshold + 1]) {
		const u = fx.emptyUsage({ input, output: 100, cacheRead: 50, cacheWrite: 25 });
		expect(calculateCost(bare, structuredClone(u))).toEqual(calculateCost(q, structuredClone(u)));
	}
	const tierU = fx.emptyUsage({ input: threshold + 1 });
	expect(calculateCost(bare, tierU).input).toBeCloseTo((tierU.input * bare.cost.tiers![0].input) / 1000000);
	const expected = createMagpiePricingResolver()("gpt-5.4");
	const m1 = { owned_by: "openai", native_endpoints: ["/v1/responses"] };
	const m2 = { owned_by: "anthropic", native_endpoints: ["/v1/messages"] };
	const m3 = { owned_by: "unknown-vendor", native_endpoints: [] };
	const m4 = { owned_by: null, native_endpoints: ["/v1/unknown"] };
	const mBadA = { owned_by: "malformed owner/*", magpieQualifiedId: "anthropic/nonexistent" };
	const mBad = { ...mBadA, cost: { input: 999 }, magpiePricing: "unavailable" };
	for (const md of [{}, m1, m2, m3, m4, mBad]) {
		for (const id of ["gpt-5.4", "group/gpt-5.4", "anthropic/gpt-5.4", "unknown/nested/gpt-5.4"]) {
			const [m] = parse([{ ...md, id }]);
			expect([m.id, m.cost, "magpieQualifiedId" in m]).toEqual([id, expected, false]);
			expect(m.cost).toMatchObject({ magpiePricing: "estimate" });
		}
	}
});

it("preserves provenance across streaming, serialization, native compaction, invalidation, and errors", async () => {
	const [base] = parse([{ id: "fixture", native_endpoints: ["/v1/responses"] }]);
	for (const pricing of ["estimate", "unavailable"] as const) {
		const model = { ...base, cost: { ...(pricing === "estimate" ? rates : base.cost), magpiePricing: pricing } };
		const usage = fx.emptyUsage({ input: 300000, output: 100, totalTokens: 300100 });
		calculateCost(model, usage);
		const msg = fx.assistantMessage({ model: model.id, api: "openai-responses", timestamp: 0, usage });
		const [rec, src] = [vi.fn(), fx.eventStream({ type: "start", partial: msg }, { type: "done", reason: "stop", message: msg })];
		const stream = withMagpiePricing(src, model, rec);
		const result = await stream.result();
		expect(rec).toHaveBeenCalledExactlyOnceWith(pricing);
		const events = await fx.drain(stream);
		expect(events[0]).toMatchObject({ type: "start", partial: { usage: { cost: { magpiePricing: pricing } } } });
		expect(events[1]).toMatchObject({ type: "done", message: { usage: { cost: { magpiePricing: pricing } } } });
		expect([JSON.parse(JSON.stringify(result)).usage.cost.magpiePricing, result.usage.cost.total]).toEqual([pricing, usage.cost.total]);
		expect(msg.usage.cost).not.toHaveProperty("magpiePricing");
		const nativeUsage = usageFromResponse(model, { input_tokens: 300000, output_tokens: 100 });
		expect(nativeUsage?.cost).toMatchObject({ magpiePricing: pricing });
		expect(nativeUsage?.cost.total).toBeCloseTo(usage.cost.total);
	}

	const [unpriced] = parse([{ id: "unpriced" }]);
	for (const terminal of ["done", "error", "aborted"] as const) {
		const runtime = createExtensionRuntime();
		runtime.appendEntry = vi.fn();
		const rec = vi.fn(() => (runtime.assertActive(), runtime.appendEntry("magpie-pricing", { pricing: "unavailable" })));
		runtime.invalidate();
		const content = [{ type: "text" as const, text: "The release monitor completed." }];
		const u = fx.emptyUsage({ input: 10, output: 2, totalTokens: 12 });
		const stopReason = terminal === "done" ? ("stop" as const) : terminal;
		const errF = terminal === "done" ? {} : { errorMessage: "original delegated failure" };
		const msg = fx.assistantMessage({ model: unpriced.id, api: unpriced.api, content, timestamp: 0, usage: u, stopReason, ...errF });
		const end =
			terminal === "done"
				? { type: "done" as const, reason: "stop" as const, message: msg }
				: { type: "error" as const, reason: terminal, error: msg };
		const stream = withMagpiePricing(fx.eventStream({ type: "start", partial: msg }, end), unpriced, rec);
		const result = await stream.result();
		expect([rec.mock.calls.length, (runtime.appendEntry as ReturnType<typeof vi.fn>).mock.calls.length]).toEqual([1, 0]);
		expect(rec).toHaveBeenCalledWith("unavailable");
		expect(result).toMatchObject({ ...msg, usage: { ...msg.usage, cost: { ...msg.usage.cost, magpiePricing: "unavailable" } } });
		expect((await fx.drain(stream)).map((e) => e.type)).toEqual(["start", terminal === "done" ? "done" : "error"]);
	}

	const errA = { model: unpriced.id, api: "openai-completions" as const, stopReason: "aborted" as const };
	const err = fx.assistantMessage({ ...errA, errorMessage: "cancelled", timestamp: 0 });
	const res = await withMagpiePricing(fx.eventStream({ type: "error", reason: "aborted", error: err }), unpriced).result();
	expect(res).toMatchObject({ stopReason: "aborted", errorMessage: "cancelled", usage: { cost: { magpiePricing: "unavailable" } } });
});
