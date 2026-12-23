import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseModels } from "../index.ts";
import { queryMagpieQuotas, QuotaLookupError } from "../quota.ts";
import {
	buildMagpieQuotaReport,
	fetchMagpieQuotaReport,
	filterQuotaReport,
	formatQuotaReportText,
	loadQuotaReport,
	type QuotaReport,
} from "../quota-report.ts";

const now = Date.parse("2030-01-01T00:00:00Z");
const secret = "owner@example.com private-name \x1b[31m";
const sensitive = /owner@|private-|acct-|\.example|\\u001b|\\n/;
const auth = { apiKey: "private-key", baseUrl: "https://active.example/v1/" };
const list = (...data: unknown[]) => Response.json({ object: "list", data });
const model = (id: string, owned_by = "codex") => ({ id, owned_by, display_name: secret });
const card = (provider: string, remaining: number, pin?: string) => ({
	provider,
	kind: "subscription",
	pin,
	name: secret,
	user: secret,
	plan: secret,
	alias: secret,
	windows: [{ name: secret, remaining }],
});
const account = (pin: string, ...models: string[]) => ({
	provider: "codex",
	pin,
	kind: "account",
	on: true,
	models,
	id: "private-id",
	user: secret,
	label: secret,
	providerName: secret,
});

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(now);
	vi.stubGlobal("fetch", vi.fn());
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function harness(rows = [model("codex/one")], selected?: string) {
	const catalog = rows.length ? parseModels({ data: rows }, "https://stale.example") : [];
	const other = { provider: "other", id: "codex/one" };
	const getAll = vi.fn(() => [other, ...catalog]);
	const resolve = vi.fn(async () => ({ ok: true, ...auth }));
	const providerAuth = vi.fn(async () => ({ auth }));
	const ctx = {
		model: selected ? catalog.find((row) => row.id === selected) : other,
		modelRegistry: { getAll, getApiKeyAndHeaders: resolve, getProviderAuth: providerAuth },
	} as unknown as ExtensionContext;
	async function load(signal = new AbortController().signal) {
		const report = await loadQuotaReport(ctx, signal);
		expect(JSON.stringify(report)).not.toMatch(sensitive);
		return report;
	}
	return { catalog, ctx, getAll, resolve, providerAuth, load };
}

async function failure(pending: Promise<unknown>, message: RegExp) {
	await expect(pending).rejects.toBeInstanceOf(QuotaLookupError);
	await expect(pending).rejects.toMatchObject({ message: expect.stringMatching(message) });
	await expect(pending).rejects.not.toThrow(sensitive);
}

it("groups exact aliases once, keeps nested paths and identical tails, and never borrows a parent's quota", async () => {
	const { load } = harness(
		[
			model("edge/team/claude-fixture", "edge"),
			model("team/claude-fixture", "edge"),
			model("edge/team/nested/same", "edge"),
			model("edge/team/same", "edge"),
			model("other/same", "other"),
			model("edge/wallet/same", "edge"),
			model("auto/choice"),
			model("group/choice"),
			model("bare"),
			model("missing/route"),
		],
		"claude-fixture",
	);
	vi.mocked(fetch).mockResolvedValueOnce(
		list(
			card("edge", 99),
			{ ...card("edge/team", 67, "edge/team/acct-1"), from: secret },
			card("other", 50),
			{ ...card("edge/wallet", 90), kind: "balance" },
			{ ...card("unused", 44), kind: "plan" },
		),
	);
	const { groups, fetchedAt } = await load();
	expect(fetchedAt).toBe(now);
	expect(groups[0]).toMatchObject({
		selected: true,
		provider: "edge/team",
		models: ["claude-fixture", "nested/same", "same"],
		note: expect.stringMatching(/provider-level.*unknown/i),
		cards: [{ windows: [{ remaining: 67 }] }],
	});
	expect(groups.find((g) => g.provider === "other")?.models).toEqual(["same"]);
	expect(groups.find((g) => g.provider === "edge/wallet")).toMatchObject({
		models: ["same"],
		cards: [],
		note: expect.stringMatching(/unknown/),
	});
	expect(groups.find((g) => g.provider === "Unassigned")).toMatchObject({
		models: ["auto/choice", "bare", "group/choice", "missing/route"],
		cards: [],
	});
	expect(groups.find((g) => g.provider === "unused")).toMatchObject({ models: [], cards: [{ label: "Plan 1" }] });
	expect(fetch).toHaveBeenCalledOnce();
});

it("joins each active account independently by exact pin, including overlapping models and a proven short selection", async () => {
	const { load, catalog, resolve, providerAuth } = harness(
		[model("codex/one"), model("one"), model("codex/two"), model("codex/both"), model("codex/off"), model("auto/both")],
		"one",
	);
	vi.mocked(fetch)
		.mockResolvedValueOnce(
			list(
				card("codex", 30, "codex/acct-1"),
				{ ...card("codex", 0, "codex/acct-2"), kind: "plan" },
				card("codex", 99, "codex/acct-off"),
			),
		)
		.mockResolvedValueOnce(
			list(
				{ ...account("codex/acct-2", "two", "both"), kind: "key" },
				account("codex/acct-1", "one", "both", "both"),
				{ ...account("codex/acct-off", "off", "one"), on: false },
				account("codex/acct-missing", "two"),
			),
		);
	const { groups } = await load();
	expect(groups[0]).toMatchObject({
		selected: true,
		provider: "codex",
		models: ["both", "one"],
		cards: [{ label: "Subscription 1", windows: [{ remaining: 30 }] }],
	});
	expect(groups.filter((g) => g.cards.length)).toHaveLength(2);
	expect(groups.find((g) => g.cards[0]?.label === "Plan 2")).toMatchObject({
		models: ["both", "two"],
		cards: [{ windows: [{ remaining: 0 }] }],
	});
	expect(groups.filter((g) => g.models.includes("two") && !g.cards.length)).toHaveLength(1);
	expect(groups.find((g) => g.models.includes("off"))?.cards).toEqual([]);
	expect(groups.find((g) => g.models.includes("auto/both"))?.cards).toEqual([]);
	expect(resolve).toHaveBeenCalledExactlyOnceWith(catalog[0]);
	expect(providerAuth).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(60_000);
	expect(fetch).toHaveBeenCalledTimes(2);
	for (const [i, path] of ["quotas", "accounts?models=1"].entries()) {
		expect(fetch).toHaveBeenNthCalledWith(i + 1, `https://active.example/v1/magpie/${path}`, {
			method: "GET",
			headers: { Authorization: "Bearer private-key", Accept: "application/json" },
			credentials: "omit",
			cache: "no-store",
			redirect: "error",
			signal: expect.any(AbortSignal),
		});
	}
});

it("separates unmatched readings from models when ownership, exact membership, enablement or pin uniqueness is unproven", async () => {
	const { load } = harness([model("codex/one"), model("codex/two", "wrong"), model("codex/nested/one"), model("bare")]);
	const pins = Array.from({ length: 6 }, (_, i) => `codex/acct-${i}`);
	vi.mocked(fetch)
		.mockResolvedValueOnce(list(...pins.map((pin) => card("codex", 30, pin)), card("codex", 20, pins[5]), card("codex", 10)))
		.mockResolvedValueOnce(
			list(
				account(pins[0]!, "codex/one", "two", "bare"),
				{ ...account(pins[1]!, "one"), provider: "other" },
				{ ...account(pins[2]!, "one"), on: "true" },
				account(pins[3]!, "one"),
				account(pins[3]!, "one"),
				account(pins[4]!.toUpperCase(), "one"),
				account(pins[5]!, "one"),
			),
		);
	const { groups } = await load();
	expect(groups.filter((g) => g.models.length).every((g) => !g.cards.length)).toBe(true);
	expect(groups.flatMap((g) => g.models).sort()).toEqual(["bare", "nested/one", "one", "two"]);
	expect(groups.find((g) => g.cards.length)).toMatchObject({ models: [], note: expect.stringMatching(/provider-level.*unknown/i) });
});

it("uses a catalog model even with a different provider selected and displays filtered, anonymous readings", async () => {
	const { load, resolve, catalog } = harness();
	const sample = card("codex", 88);
	const later = "2030-01-01T03:00:00.123456789+02:00";
	vi.mocked(fetch).mockResolvedValueOnce(
		list(
			{
				...sample,
				readAt: "2029-12-31T19:00:00-02:00",
				asOf: "2029-12-31T23:00:00Z",
				windows: [
					{ name: "5h", used: 100, credits: true, resetsAt: later },
					{ name: "7 days", used: 12.5 },
					{ name: "Weekly (Opus)", remaining: 65 },
					{ name: "5 hours", pool: "Gemini", remaining: 3 },
					{ name: secret, display: secret, used: 120, remaining: 0 },
					{ group: true, name: "Weekly", unlimited: true, remaining: 100 },
				],
			},
			{ ...sample, readWhenAsked: true },
			card("bad\nname", 89),
			card("owner@example.com", 89),
			card("https://private-host", 89),
		),
	);
	const { groups } = await load();
	expect(resolve).toHaveBeenCalledExactlyOnceWith(catalog[0]);
	expect(fetch).toHaveBeenCalledOnce();
	expect(groups).toHaveLength(1);
	expect(groups[0]!.selected).toBeUndefined();
	expect(groups[0]!.cards).toEqual([
		{
			label: "Subscription 1 (cached, read 2029-12-31T21:00:00.000Z)",
			windows: [
				{ label: "5 hours", remaining: 0, credits: true, resetsAt: now + 3_600_123 },
				{ label: "Weekly", remaining: 87.5 },
				{ label: "Opus · Weekly", remaining: 65 },
				{ label: "Gemini · 5 hours", remaining: 3 },
				{ label: "Window 5", remaining: 0 },
				{ label: "Window 6 · Unlimited" },
			],
		},
		{ label: "Subscription 2 (cached, reading time unknown)", windows: [{ label: "Window 1", remaining: 88 }] },
	]);
});

it("never turns stale, malformed, indirect or unread readings into remaining quota", async () => {
	const { load } = harness();
	const sample = card("codex", 100);
	const full = { remaining: 100, used: 0 };
	vi.mocked(fetch).mockResolvedValueOnce(
		list(
			null,
			{ ...sample, readError: secret },
			{ ...sample, stale: true },
			{ ...sample, error: secret },
			{ ...sample, asOf: "2030-02-30T00:00:00Z" },
			{ ...sample, readAt: "2031-01-01T00:00:00Z" },
			{
				...sample,
				windows: [
					null,
					{},
					{ used: -1 },
					{ remaining: 101 },
					{ used: 101 },
					{ ...full, remaining: 30 },
					{ remaining: "65" },
					{ ...full, resetsAt: new Date(now).toISOString() },
					{ ...full, resetsAt: "invalid" },
					{ ...full, notReadSince: secret },
					...["text", "stale", "aside", "apart", "lane", "balance"].map((key) => ({ ...full, [key]: true })),
				],
			},
		),
	);
	const { groups } = await load();
	expect(groups[0]!.cards).toHaveLength(6);
	expect(groups[0]!.cards.flatMap((c) => c.windows)).toEqual([]);
});

it("uses only paired provider auth without a catalog and advises refresh if the pair is incomplete", async () => {
	const { load, providerAuth, resolve } = harness([]);
	vi.mocked(fetch).mockResolvedValueOnce(list(card("codex", 70)));
	expect((await load()).groups[0]).toMatchObject({ models: [], note: expect.stringContaining("/magpie-refresh") });
	expect(providerAuth).toHaveBeenCalledExactlyOnceWith("magpie");
	expect(resolve).not.toHaveBeenCalled();
	providerAuth.mockResolvedValueOnce({ auth: { ...auth, baseUrl: "" } });
	await failure(load(), /\/magpie-refresh/);
	expect(fetch).toHaveBeenCalledOnce();
});

it("limits account failures to a provider-level note and still cancels a stalled account request", async () => {
	const { load, ctx } = harness();
	const quotas = () => list(card("codex", 70, "codex/acct-1"));
	for (const response of [
		new Response(secret, { status: 403 }),
		Response.json({ error: secret }),
		new Response(secret, { headers: { "content-length": "1048577" } }),
	]) {
		vi.mocked(fetch).mockResolvedValueOnce(quotas()).mockResolvedValueOnce(response);
		expect((await load()).groups[0]).toMatchObject({
			note: expect.stringMatching(/provider-level.*unknown.*unavailable/i),
			cards: [{ windows: [{ remaining: 70 }] }],
		});
	}
	const controller = new AbortController();
	ctx.signal = controller.signal;
	vi.mocked(fetch)
		.mockResolvedValueOnce(quotas())
		.mockImplementationOnce(() => new Promise<Response>(() => {}));
	const pending = load();
	await vi.advanceTimersByTimeAsync(0);
	controller.abort(secret);
	await failure(pending, /cancelled/);
	expect(vi.mocked(fetch).mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
	expect(vi.getTimerCount()).toBe(0);
});

it("bounds a stalled account lookup and drops readings that reset while it was pending", async () => {
	const { load } = harness();
	vi.mocked(fetch)
		.mockResolvedValueOnce(
			list({
				...card("codex", 0, "codex/acct-1"),
				windows: [
					{ name: "5 hours", remaining: 0, resetsAt: new Date(now + 10_000).toISOString() },
					{ name: "Weekly", remaining: 30 },
				],
			}),
		)
		.mockImplementationOnce(() => new Promise<Response>(() => {}));
	const pending = load();
	await vi.advanceTimersByTimeAsync(15_000);
	const { groups } = await pending;
	expect(groups[0]!.note).toMatch(/provider-level.*unknown.*unavailable/i);
	expect(groups[0]!.cards[0]!.windows).toEqual([{ label: "Weekly", remaining: 30 }]);
	expect(vi.mocked(fetch).mock.calls[1]![1]?.signal?.aborted).toBe(true);
	expect(vi.getTimerCount()).toBe(0);
});

it("sanitizes registry, credential, transport, HTTP, body and cancellation failures", async () => {
	const { load, getAll, resolve } = harness();
	await failure(load(AbortSignal.abort(secret)), /cancelled/);
	expect(getAll).not.toHaveBeenCalled();
	getAll.mockImplementationOnce(() => {
		throw new Error(secret);
	});
	await failure(load(), /\/magpie-refresh/);
	resolve.mockRejectedValueOnce(new Error(secret));
	await failure(load(), /\/login magpie/);
	expect(fetch).not.toHaveBeenCalled();
	vi.mocked(fetch)
		.mockRejectedValueOnce(new Error(secret))
		.mockResolvedValueOnce(new Response(secret, { status: 401 }))
		.mockResolvedValueOnce(new Response(secret))
		.mockResolvedValueOnce(Response.json({ error: secret }));
	for (const message of [/request failed/, /HTTP 401/, /invalid response/, /invalid list/]) await failure(load(), message);
});

it("keeps Foreman scoped and makes no account request even for usable pins", async () => {
	vi.mocked(fetch).mockResolvedValueOnce(list(card("codex", 50, "codex/acct-1"), card("elsewhere", 75)));
	const result = await queryMagpieQuotas(
		{ origin: "https://active.example", apiKey: auth.apiKey },
		["codex/one"],
		new AbortController().signal,
	);
	expect([...result.values()]).toEqual([{ provider: "codex", cards: ["card 1 [50% remaining, reset unknown]"] }]);
	expect(fetch).toHaveBeenCalledOnce();
});

it("supports direct headless fetchMagpieQuotaReport, buildMagpieQuotaReport, filtering, and sanitized text formatting", async () => {
	const catalog = parseModels({ data: [model("codex/one")] }, "https://active.example");
	vi.mocked(fetch)
		.mockResolvedValueOnce(list(card("codex", 73, "codex/acct-1")))
		.mockResolvedValueOnce(list(account("codex/acct-1", "one")));
	const report = await fetchMagpieQuotaReport({
		connection: { origin: "https://active.example", apiKey: auth.apiKey },
		catalog,
		selectedModelId: "codex/one",
	});
	expect(report).toMatchObject({
		fetchedAt: now,
		groups: [{ provider: "codex", selected: true, models: ["one"], cards: [{ windows: [{ remaining: 73 }] }] }],
	});

	const built = buildMagpieQuotaReport({
		catalog,
		selectedModelId: "codex/one",
		snapshot: {
			fetchedAt: now,
			providers: new Set(["codex"]),
			cards: [{ provider: "codex", kind: "subscription", info: "", windows: [{ name: "5h", remaining: 0.01 }] }],
		},
		now,
	});
	expect(built.groups[0]!.cards[0]!.windows[0]).toEqual({ label: "5 hours", remaining: 0.01 });

	const unsafe = "\x1b[31m\x1b]0;bad-title\x07\r\n\u009b\u202e";
	const raw: QuotaReport = {
		fetchedAt: now,
		groups: [
			{
				provider: `east${unsafe}`,
				selected: true,
				models: [`swift${unsafe}`, "robin"],
				note: `Shared${unsafe}`,
				cards: [
					{
						label: `Plan${unsafe}`,
						windows: [
							{ label: `Low${unsafe}`, remaining: 0.01 },
							{ label: "High", remaining: 99.99 },
							{ label: "Full", remaining: 100 },
							{ label: "Empty", remaining: 0, credits: true },
							{ label: "Daily" },
							{ label: "Window 6 · Unlimited" },
						],
					},
				],
			},
			{ provider: "west", models: ["condor"], cards: [] },
		],
	};
	expect(filterQuotaReport(raw, "EAST/swift").groups).toHaveLength(1);
	expect(filterQuotaReport(raw, "EAST/swift").groups[0]!.models).toEqual(["swift"]);
	const text = formatQuotaReportText(raw);
	expect(text).toContain("<0.1% remaining");
	expect(text).toContain(">99.9% remaining");
	expect(text).toContain("100% remaining");
	expect(text).toContain("0% remaining (exhausted)");
	expect(text).toContain("credits may apply");
	expect(text).toContain("Daily: percentage unknown");
	expect(text).toContain("Window 6 · Unlimited: reset unknown");
	expect(text).not.toMatch(/bad-title|\x1b\]|\x1b\[31m|[\u009b\u202e]/);
	expect(formatQuotaReportText(raw, "no-such-model")).toContain("No matching providers or models.");
	expect(formatQuotaReportText({ fetchedAt: now, groups: [] })).toContain("No quota data available.");
});
