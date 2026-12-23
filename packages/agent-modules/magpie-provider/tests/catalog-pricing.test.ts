import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { calculateCost } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { createAgentHostContext } from "../../host-context.ts";
import * as cp from "../catalog-pricing.ts";
import { createMagpieProvider, discoverModels, readConfig } from "../index.ts";
import * as fx from "./helpers/fixtures.ts";

const pm = (id: string, name: string, cost: Record<string, unknown>) => ({ id, name, cost });
const pro = { input: 2, output: 10, cache_read: 0.2, cache_write: 2 };
const priceCatalog = () => {
	const m1 = pm("kimi-k3.1-pro", "Kimi K3.1 Pro", { ...pro });
	const m2 = pm("kimi-k3.1-pro-highspeed", "Kimi K3.1 Pro Highspeed", { ...pro, input: 4, output: 20, cache_write: 4 });
	const p1 = pm("k3.1-pro", "Kimi K3.1 Pro", { input: 0, output: 0 });
	const p2 = pm("k3.1-pro-highspeed", "Kimi K3.1 Pro Highspeed", { input: 0, output: 0 });
	return {
		moonshotai: { models: { "kimi-k3.1-pro": m1, "kimi-k3.1-pro-highspeed": m2 } },
		"coding-plan": { models: { "k3.1-pro": p1, "k3.1-pro-highspeed": p2 } },
		reseller: { models: { "kimi-k3.1-pro": pm("kimi-k3.1-pro", "Kimi K3.1 Pro", { input: 3.75, output: 18.75 }) } },
		another: { models: { "kimi-k3.1-pro": pm("kimi-k3.1-pro", "Kimi K3.1 Pro", { ...pro }) } },
		newlab: { models: { unfamiliar: pm("unfamiliar", "Unfamiliar", { input: 7, output: 9 }) } },
	};
};

const regular = { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2, magpiePricing: "estimate" };
const temp = fx.useTempAgentDir("magpie-prices-");
const cachePath = () => join(temp.dir, "magpie-prices.json");
const load = (dir = temp.dir, sig?: AbortSignal, host?: ReturnType<typeof createAgentHostContext>) =>
	cp.loadModelsDevPricing(sig, dir, host);
const refreshed = (dir = temp.dir, host?: ReturnType<typeof createAgentHostContext>) =>
	cp.getPricingRefreshes(host).get(join(dir, "magpie-prices.json"));
/** Fetch stalls until the returned timer, standing in for the pricing timeout, is aborted. */
function stall(mode: string) {
	const timer = new AbortController();
	const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timer.signal);
	const fetch = fx.stubFetch(() =>
		mode === "headers" ? new Promise(() => {}) : Promise.resolve(new Response(new ReadableStream({ start() {} }))),
	);
	return { timer, timeout, fetch };
}
const writeCache = (stale = false) => {
	const fetchedAt = Date.now() - (stale ? cp.PRICING_TTL_MS + 1000 : 1000);
	return writeFile(cachePath(), JSON.stringify({ version: 2, fetchedAt, prices: cp.modelsDevPrices(priceCatalog()) }));
};

it("resolves aliases, tiers, legacy context_over_200k, invalid costs, ties, and renamed providers", () => {
	const resolve = cp.createModelsDevPricingResolver(priceCatalog());
	for (const p of ["", "anthropic/", "codex/", "unknown/nested/group/"]) {
		for (const n of ["kimi-k3.1-pro", "k3.1-pro", "k3.1-pro@500k"]) expect(resolve(p + n)).toEqual(regular);
		for (const n of ["kimi-k3.1-pro-highspeed", "k3.1-pro-highspeed"])
			expect(resolve(p + n)).toEqual({ ...regular, input: 4, output: 20, cacheWrite: 4 });
	}
	expect(resolve("unfamiliar")).toMatchObject({ input: 7, output: 9, cacheRead: 0, cacheWrite: 0 });
	for (const n of ["Kimi-k3.1-pro", "k3.1", "k3.1-pro-fast", "k3.1-pro-20260101", "k3.1-pro "]) expect(resolve(n)).toBeUndefined();
	const copy = resolve("k3.1-pro")!;
	copy.input = 99;
	expect(resolve("k3.1-pro")).toEqual(regular);

	const tiered = { ...pro, tiers: [{ input: 4, output: 20, cache_read: 0.4, cache_write: 5, tier: { type: "context", size: 200000 } }] };
	const p500 = pm("priced@500k", "Priced parameter", { input: 9, output: 9, cache_read: 1, cache_write: 1 });
	const labM = {
		"grok-4.7": pm("grok-4.7", "Grok 4.7", tiered),
		priced: pm("priced", "Priced base", { input: 1, output: 1 }),
		"priced@500k": p500,
	};
	const tieA = { models: { "tied@500k": pm("tied@500k", "Tied parameter", { input: 1, output: 1 }) } };
	const tieB = { models: { "tied@500k": pm("tied@500k", "Tied parameter", { input: 2, output: 2 }) } };
	const base = { models: { tied: pm("tied", "Tied base", { input: 3, output: 3 }) } };
	const r2 = cp.createModelsDevPricingResolver({ lab: { models: labM }, tieA, tieB, base });
	const tiers = [{ input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5, inputTokensAbove: 200000 }];
	const fb = r2("lab/grok-4.7@500k")!;
	expect(fb).toEqual({ ...regular, tiers });
	fb.tiers![0].input = 999;
	fb.tiers!.push({ ...fb.tiers![0], inputTokensAbove: 900000 });
	expect(r2("grok-4.7")!.tiers).toEqual(tiers);
	expect(r2("vendor/priced@500k")).toEqual({ input: 9, output: 9, cacheRead: 1, cacheWrite: 1, magpiePricing: "estimate" });
	expect(r2("priced")).toEqual({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0, magpiePricing: "estimate" });
	expect(r2("tied@500k")).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, magpiePricing: "unavailable" });
	expect(r2("tied")).toEqual({ input: 3, output: 3, cacheRead: 0, cacheWrite: 0, magpiePricing: "estimate" });

	const single = () => {
		const v: any = priceCatalog();
		delete v.another, delete v.reseller;
		return v;
	};
	const v1 = single();
	const c1 = v1.moonshotai.models["kimi-k3.1-pro"].cost;
	c1.tiers = [{ input: 5, output: 25, tier: { type: "context", size: 272000 } }];
	c1.context_over_200k = { input: 99, output: 99 };
	expect(cp.createModelsDevPricingResolver(v1)("k3.1-pro")?.tiers).toEqual([
		{ input: 5, output: 25, cacheRead: 0, cacheWrite: 0, inputTokensAbove: 272000 },
	]);
	delete c1.tiers;
	expect(cp.createModelsDevPricingResolver(v1)("k3.1-pro")?.tiers?.[0].inputTokensAbove).toBe(200000);

	const badTier = (t: unknown) => ({ input: 1, output: 1, tiers: [t] });
	const ctxTier = (size: number, ex: Record<string, unknown> = {}) => ({ input: 1, output: 1, ...ex, tier: { type: "context", size } });
	const checkBadCost = (cost: unknown) => {
		const v = single();
		v.moonshotai.models["kimi-k3.1-pro"].cost = cost;
		expect(cp.createModelsDevPricingResolver(v)("k3.1-pro")?.magpiePricing).toBe("unavailable");
	};
	for (const c of [
		{ input: -1, output: 1 },
		{ input: NaN, output: 1 },
		{ input: 1, output: Infinity },
		{ input: "2", output: 1 },
	])
		checkBadCost(c);
	for (const c of [{ cache_read: -1 }, { cache_write: null }, { context_over_200k: { input: 2 } }])
		checkBadCost({ input: 1, output: 1, ...c });
	checkBadCost(badTier({ input: 1, output: 1, tier: { type: "time", size: 100 } }));
	for (const s of [0, 1.2]) checkBadCost(badTier(ctxTier(s)));
	checkBadCost(badTier(ctxTier(100, { cache_read: Infinity })));
	checkBadCost({ input: 1, output: 1, tiers: [ctxTier(100), ctxTier(100, { input: 2, output: 2 })] });

	const mkDup = (input: number, output: number) => ({ models: { duplicate: pm("duplicate", "Duplicate", { input, output }) } });
	const [a, b, plan] = [mkDup(1, 2), mkDup(2, 2), mkDup(0, 0)];
	for (const v of [
		{ a, b },
		{ b, a },
	])
		expect(cp.createModelsDevPricingResolver(v)("duplicate")?.magpiePricing).toBe("unavailable");
	for (const v of [
		{ a, b, c: structuredClone(b), plan },
		{ plan, c: structuredClone(b), b, a },
	])
		expect(cp.createModelsDevPricingResolver(v)("duplicate")).toMatchObject({ input: 2, output: 2, magpiePricing: "estimate" });
	expect(cp.createModelsDevPricingResolver({ plan })("duplicate")).toMatchObject({ input: 0, output: 0, magpiePricing: "estimate" });

	const v2: any = priceCatalog();
	v2.moonshotai.models["kimi-k3.1-pro-highspeed"].canonical_model_id = "irrelevant/regular";
	v2["coding-plan"].models["k3.1-pro"].canonical_model_id = { malformed: true };
	const renamed = Object.fromEntries(Object.values(v2).map((d, i) => [`unknown-${i}`, d]));
	expect(cp.modelsDevPrices(renamed)).toEqual(cp.modelsDevPrices(priceCatalog()));
});

it("caches atomically, recovers from corrupt/unwritable/rename/stale errors, and honors cancellation", async () => {
	const f = fx.stubJson(priceCatalog());
	expect((await load())!("x/k3.1-pro")).toEqual(regular);
	expect(f).toHaveBeenCalledExactlyOnceWith(cp.MODELS_DEV_URL, { signal: expect.any(AbortSignal), redirect: "error", credentials: "omit" });
	const expSnap = { version: 2, fetchedAt: expect.any(Number), prices: cp.modelsDevPrices(priceCatalog()) };
	expect(JSON.parse(await readFile(cachePath(), "utf8"))).toEqual(expSnap);
	expect([await readdir(temp.dir), (await load())!("k3.1-pro"), f.mock.calls.length]).toEqual([["magpie-prices.json"], regular, 1]);

	for (const bad of ["{", '{"version":2,"fetchedAt":1,"prices":{"bad":{"input":-1}}}', '{"version":1,"fetchedAt":1,"prices":{}}']) {
		await writeFile(cachePath(), bad), fx.stubJson(priceCatalog());
		expect([(await load())!("k3.1-pro"), JSON.parse(await readFile(cachePath(), "utf8")).version]).toEqual([regular, 2]);
	}
	const notDir = join(temp.dir, "not-a-directory");
	await writeFile(notDir, "fixture"), fx.stubReject();
	expect(await load(join(temp.dir, "missing-dir"))).toBeUndefined();
	fx.stubJson(priceCatalog()), expect((await load(notDir))!("k3.1-pro")).toEqual(regular);

	const renameDir = join(temp.dir, "rename-fail");
	await mkdir(join(renameDir, "magpie-prices.json"), { recursive: true }), fx.stubJson(priceCatalog());
	expect((await load(renameDir))!("k3.1-pro")).toEqual(regular);
	expect([await readdir(renameDir), await readdir(join(renameDir, "magpie-prices.json"))]).toEqual([["magpie-prices.json"], []]);

	for (const mode of ["network", "http", "json", "validation", "empty", "header-cap", "body-cap"] as const) {
		await writeCache(true);
		const fetch = fx.stubFetch(async () => {
			if (mode === "network") throw new Error("offline");
			if (mode === "http") return new Response(null, { status: 503 });
			if (mode === "json") return new Response("{");
			if (mode === "validation") return Response.json({ providers: {} });
			if (mode === "empty") return Response.json({});
			if (mode === "header-cap") return new Response("{}", { headers: { "content-length": String(cp.PRICING_MAX_BYTES + 1) } });
			return new Response(new Uint8Array(cp.PRICING_MAX_BYTES + 1));
		});
		const orig = await readFile(cachePath(), "utf8");
		expect((await load())!("k3.1-pro")).toEqual(regular);
		await refreshed();
		expect(fetch).toHaveBeenCalledOnce();
		expect(await readFile(cachePath(), "utf8")).toBe(orig);
	}

	await rm(cachePath(), { force: true });
	const [c1, c2, f1] = [new AbortController(), new AbortController(), fx.stubJson(priceCatalog())];
	c1.abort(), await expect(load(temp.dir, c1.signal)).rejects.toThrow(), expect(f1).not.toHaveBeenCalled();
	await writeCache(true);
	await expect(load(temp.dir, c1.signal)).rejects.toThrow(), expect(f1).not.toHaveBeenCalled();
	await rm(cachePath(), { force: true });
	fx.stubFetch(async () => (c2.abort(), Response.json(priceCatalog())));
	await expect(load(temp.dir, c2.signal)).rejects.toThrow();
	expect(await readdir(temp.dir)).toEqual(["not-a-directory", "rename-fail"]);
});

it.each(["headers", "body"])("returns stale pricing without waiting for a stalled %s request, which stays bounded", async (mode) => {
	await writeCache(true);
	const { timer, timeout } = stall(mode);
	const orig = await readFile(cachePath(), "utf8");
	expect((await load())!("k3.1-pro")).toEqual(regular);
	const refresh = refreshed();
	expect(refresh).toBeInstanceOf(Promise);
	expect(timeout.mock.calls).toEqual([[3000]]);
	timer.abort();
	await refresh;
	expect(refreshed()).toBeUndefined();
	expect(await readFile(cachePath(), "utf8")).toBe(orig);
});

it.each(["headers", "body"])("waits for a stalled %s request only up to the timeout without a usable cache", async (mode) => {
	const { timer, timeout, fetch } = stall(mode);
	const loading = load();
	await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
	expect(timeout.mock.calls).toEqual([[3000]]);
	timer.abort();
	expect(await loading).toBeUndefined();
});

it("refreshes a stale cache once per host/module for the next load, independently of its callers' signals", async () => {
	await writeCache(true);
	let respond!: (response: Response) => void;
	const fetch = fx.stubFetch(() => new Promise<Response>((resolve) => void (respond = resolve)));
	const caller = new AbortController();
	const host = createAgentHostContext();
	vi.resetModules();
	const reloaded = await import("../catalog-pricing.ts");
	expect(reloaded.loadModelsDevPricing).not.toBe(cp.loadModelsDevPricing);
	for (const resolve of await Promise.all([
		load(temp.dir, caller.signal, host),
		load(temp.dir, undefined, host),
		reloaded.loadModelsDevPricing(undefined, temp.dir, host),
	])) {
		expect(resolve!("k3.1-pro")).toEqual(regular);
	}
	caller.abort();
	const refresh = refreshed(temp.dir, host);
	respond(Response.json({ lab: { models: { "k3.1-pro": { id: "k3.1-pro", name: "K3.1 Pro", cost: { input: 3, output: 11 } } } } }));
	await refresh;
	expect((await load(temp.dir, undefined, host))!("k3.1-pro")).toMatchObject({ input: 3, output: 11 });
	expect(fetch).toHaveBeenCalledOnce();
	expect(await readdir(temp.dir)).toEqual(["magpie-prices.json"]);
});

it("integrates live pricing, fallback, ties, login/offline skips, separate timeouts, and cancellation", async () => {
	const config = readConfig({ MAGPIE_BASE_URL: "https://gateway.example", MAGPIE_API_KEY: "secret-gateway-key" });
	const gw = () => ({ data: [{ id: "wrong/nested/k3.1-pro", owned_by: "anthropic", native_endpoints: ["/v1/responses"] }] });
	const calls: string[] = [];
	fx.stubFetch(async (url: string, init: RequestInit) => {
		calls.push(url);
		if (url === `${config.origin}/v1/models`) {
			expect(init.headers).toEqual({ Authorization: "Bearer secret-gateway-key" });
			return Response.json(gw());
		}
		expect([url, init.headers, init.credentials]).toEqual([cp.MODELS_DEV_URL, undefined, "omit"]);
		return Response.json(priceCatalog());
	});
	const [model] = await discoverModels(config);
	expect(model).toMatchObject({ id: "wrong/nested/k3.1-pro", api: "openai-responses", provider: "magpie", cost: regular });
	const usage = fx.emptyUsage({ input: 1000, output: 100, cacheRead: 500, cacheWrite: 100, totalTokens: 1700 });
	expect(calculateCost(model, usage).total).toBeCloseTo(0.0033);
	await discoverModels(config);
	expect(calls).toEqual([`${config.origin}/v1/models`, cp.MODELS_DEV_URL, `${config.origin}/v1/models`]);

	await rm(cachePath(), { force: true });
	const data = { data: [{ id: "gpt-4.1" }, { id: "new-model" }] };
	fx.stubFetch(async (u: string) => (u === cp.MODELS_DEV_URL ? new Response(null, { status: 503 }) : Response.json(data)));
	let models = await discoverModels(config);
	expect([models[0].cost.input > 0, models[1].cost]).toEqual([true, expect.objectContaining({ magpiePricing: "unavailable" })]);
	const tA = { models: { "gpt-4.1": pm("gpt-4.1", "A", { input: 1, output: 2 }) } };
	const tB = { models: { "gpt-4.1": pm("gpt-4.1", "A", { input: 3, output: 4 }) } };
	fx.stubFetch(async (u: string) => Response.json(u === cp.MODELS_DEV_URL ? { a: tA, b: tB } : data));
	models = await discoverModels(config);
	expect(models[0].cost).toMatchObject({ magpiePricing: "unavailable" });

	const f = fx.stubJson({ data: [] });
	await expect(discoverModels(config)).rejects.toThrow("no usable"), expect(f).toHaveBeenCalledOnce(), f.mockClear();
	expect([await discoverModels(config, undefined, true), f.mock.calls.length]).toEqual([[], 1]);
	f.mockImplementation(async () => Response.json(gw())), f.mockClear();
	await discoverModels(config, undefined, true), expect(f).toHaveBeenCalledOnce(), f.mockClear();
	const prov = createMagpieProvider({ MAGPIE_BASE_URL: config.origin, MAGPIE_API_KEY: config.apiKey });
	await fx.ref(prov, { allowNetwork: false }), expect(f).not.toHaveBeenCalled();

	await rm(cachePath(), { force: true });
	const c = new AbortController();
	fx.stubFetch(async (u: string) => (u === cp.MODELS_DEV_URL && c.abort(), Response.json(u === cp.MODELS_DEV_URL ? priceCatalog() : gw())));
	await expect(fx.ref(prov, { signal: c.signal })).rejects.toThrow(), expect(prov.getModels()).toEqual([]);

	await rm(cachePath(), { force: true });
	const timers: AbortController[] = [];
	const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
		const t = new AbortController();
		return (timers.push(t), t.signal);
	});
	let gwSig: AbortSignal | undefined;
	fx.stubFetch(async (u: string, init: RequestInit) => {
		if (u !== cp.MODELS_DEV_URL) return ((gwSig = init.signal as AbortSignal), Response.json(gw()));
		timers[0].abort();
		expect([gwSig?.aborted, init.signal?.aborted, init.signal !== gwSig]).toEqual([true, false, true]);
		return Response.json(priceCatalog());
	});
	expect([(await discoverModels(config))[0].cost.input, timeout.mock.calls]).toEqual([2, [[3000], [3000]]]);
});
