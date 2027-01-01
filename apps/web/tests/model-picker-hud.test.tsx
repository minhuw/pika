import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { type ComponentProps, useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	chooseTooltipCorner,
	computeParetoFrontier,
	type LabelRequest,
	type Point2D,
	placeLabels,
	rectsOverlap,
	type Segment2D,
	segIntersectsRect,
} from "../src/nodes/workspace/hud/ModelCatalogChart";
import {
	fetchModelCatalog,
	getCachedModelCatalog,
	MODEL_CATALOG_MAX_AGE_MS,
	MODEL_CATALOG_STORAGE_KEY,
	MODEL_CATALOG_SWR_MS,
	matchCatalogEntry,
	modelMetrics,
	resetModelCatalogCacheForTests,
	SEED_MODEL_CATALOG,
} from "../src/nodes/workspace/hud/modelCatalogClient";
import { isPointerAimingAtRightPane, type PointerSample, pushPointerSample } from "../src/nodes/workspace/hud/safeTriangle";
import { CHART_EFFORTS, type ServiceTier } from "../src/nodes/workspace/hud/types";
import { ModelPickerPopover } from "../src/nodes/workspace/ModelPickerPopover";
import type { HarnessModelProvider, ModelPreferences } from "../src/nodes/workspace/modelPreferences";

beforeAll(() => {
	Element.prototype.scrollIntoView = () => {};
});
beforeEach(() => {
	localStorage.clear();
	resetModelCatalogCacheForTests();
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const noop = () => {};
const q = <T extends Element = HTMLElement>(root: ParentNode, sel: string) => root.querySelector<T>(sel)!;
const click = (root: ParentNode, sel: string) => fireEvent.click(q(root, sel));
const txt = (root: ParentNode, sel: string) => root.querySelector(sel)?.textContent;
const attr = (root: ParentNode, sel: string, name: string) => root.querySelector(sel)?.getAttribute(name);
const advance = (ms: number) =>
	act(() => {
		vi.advanceTimersByTime(ms);
	});
const setSearch = (root: ParentNode, value: string) =>
	fireEvent.change(q<HTMLInputElement>(root, "[data-model-picker-search]"), { target: { value } });
const expectSingleColumn = (popover: ParentNode) => {
	expect(attr(popover, "[data-model-intelligence-panel]", "data-picker-layout")).toBe("single");
	expect(popover.querySelector("[data-model-right-pane]")).toBeNull();
	expect(popover.querySelector("[data-model-chart-unavailable]")).toBeNull();
};

const FRONTIER_PROVIDERS: HarnessModelProvider[] = [
	{
		providerId: "anthropic",
		name: "Anthropic",
		configured: true,
		models: [
			{ id: "claude-fable-5-2", name: "Claude Fable 5.2", reasoning: true, contextWindow: 1_000_000 },
			{ id: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: true, contextWindow: 1_000_000 },
		],
	},
	{
		providerId: "openai",
		name: "OpenAI",
		configured: true,
		models: [
			{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra", reasoning: true, contextWindow: 1_050_000 },
			{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol", reasoning: true, contextWindow: 1_050_000 },
		],
	},
	{
		providerId: "google",
		name: "Google",
		configured: true,
		models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, contextWindow: 1_000_000 }],
	},
	{
		providerId: "zai",
		name: "Z.ai",
		configured: true,
		models: [{ id: "glm-5.4", name: "GLM-5.4", reasoning: true, contextWindow: 1_000_000 }],
	},
	{
		providerId: "ollama",
		name: "Ollama",
		configured: true,
		models: [{ id: "llama3-local", name: "Llama 3 Local", reasoning: false, contextWindow: 128_000 }],
	},
];

function openPicker(props: Partial<ComponentProps<typeof ModelPickerPopover>> = {}) {
	const view = render(
		<ModelPickerPopover providers={FRONTIER_PROVIDERS} provider="anthropic" modelId="claude-fable-5-2" onSelect={noop} {...props} />,
	);
	click(document, "[data-model-picker-trigger]");
	return { ...view, popover: q(document, "[data-model-picker-popover]") };
}

function ControlledPickerHarness() {
	const [prefs, setPrefs] = useState<ModelPreferences>({ favorites: [], recents: [] });
	const [tier, setTier] = useState<ServiceTier>("standard");
	return (
		<ModelPickerPopover
			providers={FRONTIER_PROVIDERS}
			provider="anthropic"
			modelId="claude-fable-5-2"
			thinking="high"
			serviceTier={tier}
			onChangeServiceTier={setTier}
			preferences={prefs}
			onPreferencesChange={setPrefs}
			onSelect={noop}
		/>
	);
}

describe("modelCatalogClient L2 cache & matching", () => {
	it("fetches /api/v1/model-catalog, persists L2 cache with ETag, handles 304 Not Modified, and falls back on 404/offline", async () => {
		const calls: Array<{ url: string; ifNoneMatch: string | null }> = [];
		const baseNow = 1_800_000_000_000;
		const liveCatalog = {
			...SEED_MODEL_CATALOG,
			fetchedAt: baseNow,
			models: SEED_MODEL_CATALOG.models.map((m) => (m.familyId === "claude-fable-5-2" ? { ...m, price: { ...m.price, input: 7.5 } } : m)),
		};
		const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const ifNoneMatch = new Headers(init?.headers).get("if-none-match");
			calls.push({ url, ifNoneMatch });
			expect(url).toBe("/api/v1/model-catalog");
			if (ifNoneMatch === '"etag-v1"') return new Response(null, { status: 304 });
			return new Response(JSON.stringify(liveCatalog), { status: 200, headers: { "Content-Type": "application/json", ETag: '"etag-v1"' } });
		}) as typeof fetch;

		const initial = getCachedModelCatalog(baseNow);
		expect(initial.source).toBe("seed");
		expect(initial.catalog.models.length).toBe(SEED_MODEL_CATALOG.models.length);

		const first = await fetchModelCatalog({ fetchImpl: fetchMock, nowMs: baseNow });
		expect(first.source).toBe("network");
		expect(first.catalog.models[0]?.price.input).toBe(7.5);
		expect((JSON.parse(localStorage.getItem(MODEL_CATALOG_STORAGE_KEY)!) as { etag?: string }).etag).toBe('"etag-v1"');

		// Within 6h SWR window -> cache hit with zero extra fetches; past 6h -> revalidates with If-None-Match 304.
		expect((await fetchModelCatalog({ fetchImpl: fetchMock, nowMs: baseNow + MODEL_CATALOG_SWR_MS - 10_000 })).source).toBe("cache");
		expect(calls).toHaveLength(1);
		const revalidated = await fetchModelCatalog({ fetchImpl: fetchMock, nowMs: baseNow + MODEL_CATALOG_SWR_MS + 1_000 });
		expect(calls).toHaveLength(2);
		expect(calls[1]?.ifNoneMatch).toBe('"etag-v1"');
		expect(revalidated.catalog.models[0]?.price.input).toBe(7.5);

		// Past 7d max age + 404 -> falls back to seed; offline network error -> falls back to seed.
		const fallback404 = await fetchModelCatalog({
			fetchImpl: (async () => new Response("Not Found", { status: 404 })) as typeof fetch,
			nowMs: baseNow + MODEL_CATALOG_SWR_MS + MODEL_CATALOG_MAX_AGE_MS + 10_000,
		});
		expect(fallback404.source).toBe("seed");
		expect(fallback404.catalog.models[0]?.price.input).toBe(8.0);

		resetModelCatalogCacheForTests();
		localStorage.clear();
		const offlineRes = await fetchModelCatalog({
			fetchImpl: (async () => {
				throw new TypeError("Failed to fetch");
			}) as typeof fetch,
			nowMs: baseNow,
		});
		expect(offlineRes.source).toBe("seed");
		expect(offlineRes.catalog.models.length).toBeGreaterThan(0);
	});

	it("matches canonical, dated, regional, and Magpie ~*-latest alias model IDs without false positives", () => {
		const cases: ReadonlyArray<[string, string, string | undefined]> = [
			["anthropic", "claude-fable-5-2", "claude-fable-5-2"],
			["magpie", "anthropic/claude-fable-5-2-20261115", "claude-fable-5-2"],
			["magpie", "~claude-fable-latest", "claude-fable-5-2"],
			["magpie", "~claude-opus-latest", "claude-opus-5-5"],
			["magpie", "~claude-sonnet-latest", "claude-sonnet-5-5"],
			["magpie", "~gpt-astra-latest", "gpt-6.2-astra"],
			["magpie", "~gpt-sol-latest", "gpt-6.2-sol"],
			["magpie", "~gemini-pro-latest", "gemini-4-neon"],
			["magpie", "~glm-latest", "glm-5.4"],
			["magpie", "~grok-latest", "grok-4.7"],
			["magpie", "~deepseek-flash-latest", "deepseek-flash"],
			["magpie", "claude-opus-5-5@us", "claude-opus-5-5"],
			["magpie", "deepseek-flash:tee", "deepseek-flash"],
			["zai", "glm-5.4", "glm-5.4"],
			["ollama", "llama3-local", undefined],
			["anthropic", "claude-haiku-3-5", undefined],
		];
		for (const [provider, id, expected] of cases)
			expect(matchCatalogEntry(SEED_MODEL_CATALOG.models, provider, id)?.familyId).toBe(expected);
	});
});

describe("120Hz-aware Ben Kamens Safe-Triangle (Menu-Aim)", () => {
	const rightRect = { left: 264, top: 0, bottom: 492, width: 516 };
	const sampleLine = (x0: number, dx: number, y0: number, dy: number, t0: number) => {
		const samples: PointerSample[] = [];
		for (let i = 0; i < 12; i++) pushPointerSample(samples, x0 + i * dx, y0 + i * dy, t0 + i * 8.33);
		return samples;
	};
	it("protects diagonal rightward glide toward the right pane and yields on vertical scanning", () => {
		expect(isPointerAimingAtRightPane(sampleLine(120, 9, 140, 6, 1000), rightRect)).toBe(true);
		expect(isPointerAimingAtRightPane(sampleLine(120, 0, 140, 10, 2000), rightRect)).toBe(false);
		expect(
			isPointerAimingAtRightPane(
				[
					{ x: 240, y: 150, t: 3000 },
					{ x: 280, y: 160, t: 3090 },
				],
				rightRect,
			),
		).toBe(false);
	});
});

describe("ModelCatalogChart algorithms: Pareto, Liang-Barsky collision-free labels & corner docking", () => {
	it("computes strict Pareto frontier scoped ONLY to the compared series in both cost and speed modes", () => {
		const pts = ["claude-fable-5-2", "gpt-6.2-astra"]
			.map((id) => SEED_MODEL_CATALOG.models.find((m) => m.familyId === id)!)
			.flatMap((m) =>
				CHART_EFFORTS.map((ef, i) => {
					const pm = modelMetrics(m, "standard", ef);
					return {
						id: `${m.familyId}:${ef}`,
						familyId: m.familyId,
						score: pm.score,
						cost: pm.taskCost,
						speed: Math.max(10, pm.tps - i * 4.5),
					};
				}),
			);

		const costFrontier = computeParetoFrontier(pts, "cost");
		expect(costFrontier.length).toBeGreaterThan(0);
		for (let i = 1; i < costFrontier.length; i++) {
			expect(costFrontier[i]!.score).toBeGreaterThan(costFrontier[i - 1]!.score);
			expect(costFrontier[i]!.cost).toBeGreaterThanOrEqual(costFrontier[i - 1]!.cost);
		}
		expect(costFrontier.every((p) => p.familyId === "claude-fable-5-2" || p.familyId === "gpt-6.2-astra")).toBe(true);

		const speedFrontier = computeParetoFrontier(pts, "speed");
		expect(speedFrontier.length).toBeGreaterThan(0);
		for (let i = 1; i < speedFrontier.length; i++) expect(speedFrontier[i]!.speed).toBeGreaterThanOrEqual(speedFrontier[i - 1]!.speed);
	});

	it("places dense multi-model labels with zero label-to-label overlaps and checks Liang-Barsky segment intersection", () => {
		expect(segIntersectsRect(0, 0, 100, 100, 40, 40, 60, 60)).toBe(true);
		expect(segIntersectsRect(0, 0, 20, 20, 40, 40, 60, 60)).toBe(false);

		const [W, H, padL, padR, padT, padB] = [484, 328, 24, 4, 12, 20];
		const bounds = { minX: padL + 3, maxX: W - padR - 3, minY: padT + 1, maxY: H - padB - 4 };
		const allSegments: Segment2D[] = [];
		const allDots: Point2D[] = [];
		const requests: LabelRequest[] = SEED_MODEL_CATALOG.models.map((m, idx) => {
			const [baseX, baseY] = [padL + 60 + idx * 45, padT + 40 + (idx % 3) * 70];
			const pts: Point2D[] = CHART_EFFORTS.map((_, i) => ({
				x: Math.min(bounds.maxX - 20, baseX + i * 16),
				y: Math.max(bounds.minY + 15, baseY - i * 8),
			}));
			for (let i = 0; i < pts.length - 1; i++) allSegments.push({ x1: pts[i]!.x, y1: pts[i]!.y, x2: pts[i + 1]!.x, y2: pts[i + 1]!.y });
			allDots.push(...pts);
			return {
				id: m.familyId,
				text: m.short,
				color: "var(--color-ink)",
				alpha: 100,
				weight: 500,
				priority: idx,
				anchors: [
					{ x: pts[pts.length - 1]!.x, y: pts[pts.length - 1]!.y, pref: 0 },
					{ x: pts[0]!.x, y: pts[0]!.y, pref: 16 },
				],
			};
		});

		const placed = placeLabels(requests, allSegments, allDots, bounds);
		expect(placed).toHaveLength(SEED_MODEL_CATALOG.models.length);
		for (let i = 0; i < placed.length; i++) {
			for (let j = i + 1; j < placed.length; j++) expect(rectsOverlap(placed[i]!.box, placed[j]!.box, 1)).toBe(false);
		}
		const pos = chooseTooltipCorner(420, 260, W, H, padL, padR, padT, padB, "cost", allDots, allSegments);
		expect(420 >= pos.left && 420 <= pos.left + 212 && 260 >= pos.top && 260 <= pos.top + 122).toBe(false);
	});
});

describe("ModelPickerPopover interactive Model Intelligence UX", () => {
	it("shows pricing strip with conditional Cached Write, Service Tier live multiplier, Compare-gated Pareto, and 1-click scatter selection", () => {
		const onSelect = vi.fn();
		const onChangeServiceTier = vi.fn();
		const { popover } = openPicker({ thinking: "high", serviceTier: "standard", onSelect, onChangeServiceTier });

		expect(popover).not.toBeNull();
		expect(popover.textContent).not.toContain("·");
		for (const [sel, val] of [
			["[data-mc-name]", "Claude Fable 5.2"],
			["[data-mc-price-in]", "$8"],
			["[data-mc-price-out]", "$40"],
		] as const)
			expect(txt(popover, sel)).toBe(val);
		expect(txt(popover, "[data-mc-company]")).toContain("Anthropic");
		expect(txt(popover, "[data-mc-cache-write]")).toContain("$10");
		expect(q(popover, "[data-model-row='zai/glm-5.4']").querySelector("[data-hud-maker='zai']")).not.toBeNull();

		click(popover, "[data-switch-tier='fast']");
		expect(onChangeServiceTier).toHaveBeenCalledWith("fast");
		for (const [sel, val] of [
			["[data-mc-price-in]", "$16"],
			["[data-mc-price-out]", "$80"],
			["[data-mc-tier-mult]", "2×"],
		] as const)
			expect(txt(popover, sel)).toBe(val);

		// Pareto toggle appears only after selecting a comparison peer; axis switches to speed.
		expect(popover.querySelector("[data-pareto-toggle]")).toBeNull();
		click(popover, "[data-compare-dropdown-btn]");
		click(popover, "[data-compare-opt='gpt-6.2-astra']");
		const paretoBtn = q<HTMLButtonElement>(popover, "[data-pareto-toggle]");
		expect(paretoBtn).not.toBeNull();
		fireEvent.click(paretoBtn);
		expect(attr(popover, "[data-model-chart-svg]", "data-pareto-active")).toBe("true");
		expect(popover.querySelector("[data-pareto-frontier-line]")).not.toBeNull();

		click(popover, "[data-axis-dropdown-btn]");
		const axisMenu = q(popover, "[data-axis-dropdown-menu]");
		fireEvent.keyDown(axisMenu, { key: "Escape" });
		expect(popover.querySelector("[data-axis-dropdown-menu]")).toBeNull();
		expect(document.querySelector("[data-model-picker-popover]")).not.toBeNull();

		click(popover, "[data-axis-dropdown-btn]");
		click(popover, "[data-axis-opt='speed']");
		expect(attr(popover, "[data-model-chart-svg]", "data-chart-mode")).toBe("speed");

		// Hover dot -> crosshair + compositor-positioned tooltip; click -> atomic selection + effort + close.
		const astraHighDot = q(popover, "[data-chart-point='gpt-6.2-astra:standard:high']");
		fireEvent.mouseEnter(astraHighDot);
		expect(popover.querySelector("[data-chart-crosshair]")).not.toBeNull();
		const tooltip = q(popover, "[data-chart-tooltip]");
		expect(tooltip).not.toBeNull();
		expect(tooltip.textContent).toContain("GPT-6.2 Astra");
		expect(tooltip.style.transform).toMatch(/^translate3d\(/);
		expect(tooltip.style.backdropFilter).toBe("");

		fireEvent.click(astraHighDot);
		expect(onSelect).toHaveBeenCalledWith("openai", "gpt-6.2-astra", "standard", "high");
		expect(onChangeServiceTier).toHaveBeenCalledTimes(1);
		expect(document.querySelector("[data-model-picker-popover]")).toBeNull();
	});

	it("hides Cached Write when previewing a model without cache write pricing and renders clean fallback for uncataloged local models", () => {
		const { popover } = openPicker({ provider: "google", modelId: "gemini-4-neon", onSelect: vi.fn() });
		expect(txt(popover, "[data-mc-name]")).toBe("Gemini 4 Neon");
		expect(popover.querySelector("[data-mc-cache-write]")).toBeNull();
		expect(popover.querySelector("[data-switch-tier='flex']")).not.toBeNull();
		setSearch(popover, "llama3");
		expectSingleColumn(popover);
		expect(popover.querySelector("[data-model-row='ollama/llama3-local']")).not.toBeNull();
	});

	it("does not allow selecting a compared catalog reference peer that is absent from live node providers", () => {
		const onSelect = vi.fn();
		const { popover } = openPicker({ providers: [FRONTIER_PROVIDERS[0]!], onSelect });
		click(popover, "[data-compare-dropdown-btn]");
		click(popover, "[data-compare-opt='deepseek-flash']");
		const unavailableDot = q(popover, "[data-chart-point='deepseek-flash:standard:high']");
		expect(unavailableDot).not.toBeNull();
		fireEvent.click(unavailableDot);
		expect(onSelect).not.toHaveBeenCalled();
	});

	it("preserves active search query and previewed model while open when starring favorites or toggling Service Tier", () => {
		render(<ControlledPickerHarness />);
		click(document, "[data-model-picker-trigger]");
		const popover = q(document, "[data-model-picker-popover]");
		const search = q<HTMLInputElement>(popover, "[data-model-picker-search]");

		setSearch(popover, "astra");
		expect(search.value).toBe("astra");
		expect(txt(popover, "[data-mc-name]")).toBe("GPT-6.2 Astra");
		const favBtn = q<HTMLButtonElement>(popover, "[data-model-favorite-toggle='openai/gpt-6.2-astra']");
		expect(favBtn).not.toBeNull();
		fireEvent.click(favBtn);
		expect(search.value).toBe("astra");
		expect(txt(popover, "[data-mc-name]")).toBe("GPT-6.2 Astra");

		setSearch(popover, "fable");
		expect(txt(popover, "[data-mc-name]")).toBe("Claude Fable 5.2");
		click(popover, "[data-switch-tier='fast']");
		expect(search.value).toBe("fable");
		expect(txt(popover, "[data-mc-name]")).toBe("Claude Fable 5.2");
		expect(txt(popover, "[data-mc-tier-mult]")).toBe("2×");

		fireEvent.keyDown(popover, { key: "Escape" });
		expect(document.querySelector("[data-model-picker-popover]")).toBeNull();
		click(document, "[data-model-picker-trigger]");
		expect(q<HTMLInputElement>(document, "[data-model-picker-search]").value).toBe("");
	});

	it("curates large Magpie catalogs by Intelligence Score, folds regional/variant overflow until searched, and shows live fallback pricing + maker icons", () => {
		const m = (id: string, contextWindow = 1_000_000) => ({ id, contextWindow });
		const largeMagpie: HarnessModelProvider[] = [
			{
				providerId: "magpie",
				name: "Magpie",
				configured: true,
				models: [
					{ id: "minimax-m3", contextWindow: 128_000, cost: { input: 0.4, output: 1.6 } },
					{ id: "kimi-k3", reasoning: true, contextWindow: 256_000, cost: { input: 1.2, output: 4.8, cacheRead: 0.15 } },
					{ id: "qwen3.8-max", contextWindow: 256_000, cost: { input: 0.8, output: 3.2 } },
					m("mistral-large-2", 128_000),
					m("claude-opus-5-5@eu"),
					m("claude-opus-5-5"),
					m("~claude-opus-latest"),
					m("claude-fable-5-2@us"),
					m("claude-fable-5-2"),
					m("gpt-6.2-astra", 1_050_000),
					m("gpt-6.2-astra:free", 1_050_000),
					m("gemini-4-neon"),
					m("gpt-6.2-sol", 1_050_000),
					m("glm-5.4"),
					m("grok-4.7", 500_000),
					m("deepseek-flash"),
					m("deepseek-flash:tee"),
					m("auto/claude-sonnet-5-5"),
					m("claude-sonnet-5-5"),
					m("legacy-model-1@eu", 64_000),
					m("legacy-model-2@us", 64_000),
				],
			},
		];

		const { popover } = openPicker({ providers: largeMagpie, provider: "magpie", modelId: "~claude-opus-latest" });
		expect(popover).not.toBeNull();
		expect(popover.textContent).not.toContain("·");
		expect(txt(popover, "[data-mc-name]")).toBe("Claude Opus 5.5");
		expect(popover.querySelector("[data-model-chart-svg]")).not.toBeNull();

		const visibleRows = [...popover.querySelectorAll<HTMLElement>("[data-model-row]")].map((el) => el.dataset.modelRow);
		expect(visibleRows[0]).toBe("magpie/claude-fable-5-2");
		expect(visibleRows).toContain("magpie/~claude-opus-latest");
		for (const hidden of ["magpie/claude-opus-5-5@eu", "magpie/claude-fable-5-2@us", "magpie/gpt-6.2-astra:free"])
			expect(visibleRows).not.toContain(hidden);
		expect(popover.querySelector("[data-provider-more-toggle='magpie']")).not.toBeNull();

		setSearch(popover, "kimi");
		const kimiRow = q(popover, "[data-model-row='magpie/kimi-k3']");
		expect(kimiRow).not.toBeNull();
		expect(kimiRow.querySelector("[data-hud-maker='kimi']")).not.toBeNull();
		expect(txt(kimiRow, "[data-model-price]")).toContain("$1.2 / $4.8");
		expect(txt(kimiRow, "[data-model-context]")).toBe("256k");
		expect(kimiRow.querySelector("[data-model-reasoning]")).not.toBeNull();
		expectSingleColumn(popover);

		setSearch(popover, "@eu");
		expect(popover.querySelector("[data-model-row='magpie/claude-opus-5-5@eu']")).not.toBeNull();
	});

	it("locks left-pane geometry across matched/unmatched hover transitions and ignores stationary synthetic mouseenter oscillation", () => {
		vi.useFakeTimers();
		const mixedProviders: HarnessModelProvider[] = [
			{
				providerId: "magpie",
				name: "Magpie",
				configured: true,
				models: [
					{ id: "deepseek-r1-custom", name: "DeepSeek R1 Custom", contextWindow: 128_000, reasoning: true },
					{ id: "deepseek-flash", name: "DeepSeek V4 Flash", reasoning: true },
				],
			},
		];
		const scrollSpy = vi.fn();
		const origScrollIntoView = Element.prototype.scrollIntoView;
		Element.prototype.scrollIntoView = scrollSpy;
		try {
			render(
				<ModelPickerPopover
					providers={mixedProviders}
					provider="magpie"
					modelId="deepseek-r1-custom"
					open
					position="inline-hud"
					renderTrigger={false}
					onSelect={vi.fn()}
				/>,
			);
			const popover = q(document, "[data-model-picker-popover]");
			const panel = q(popover, "[data-model-intelligence-panel]");
			expect(panel.getAttribute("data-locked-geometry")).toBe("true");
			expect(panel.getAttribute("data-picker-layout")).toBe("single");
			expect(popover.className).not.toContain("transition-[width]");
			expect(popover.className).toContain("w-[min(296px,100%)]");

			const matchedRow = q(popover, "[data-model-row='magpie/deepseek-flash']");
			const unmatchedRow = q(popover, "[data-model-row='magpie/deepseek-r1-custom']");

			// Flush Base UI Combobox's mount-time rAF scrollIntoView for the equipped selection before testing hover.
			advance(20);
			scrollSpy.mockClear();
			fireEvent.mouseEnter(matchedRow, { clientX: 120, clientY: 220 });
			advance(100);
			expect(panel.getAttribute("data-picker-layout")).toBe("split");
			expect(panel.getAttribute("data-locked-geometry")).toBe("true");
			expect(popover.className).toContain("w-[min(768px,100%)]");
			expect(scrollSpy).not.toHaveBeenCalled();

			// Stationary synthetic mouseenter does not oscillate; genuine move returns to single; keyboard still scrolls.
			fireEvent.mouseEnter(unmatchedRow, { clientX: 120, clientY: 220 });
			advance(100);
			expect(panel.getAttribute("data-picker-layout")).toBe("split");
			fireEvent.mouseEnter(unmatchedRow, { clientX: 120, clientY: 180 });
			advance(100);
			expect(panel.getAttribute("data-picker-layout")).toBe("single");
			fireEvent.keyDown(q<HTMLInputElement>(popover, "[data-model-picker-search]"), { key: "ArrowDown" });
			expect(scrollSpy).toHaveBeenCalled();
		} finally {
			Element.prototype.scrollIntoView = origScrollIntoView;
			vi.useRealTimers();
		}
	});

	it("separates Recent/Favorites from a single configured provider with a header and never duplicates the same model or same-provider family alias", () => {
		const singleMagpie: HarnessModelProvider[] = [
			{
				providerId: "magpie",
				name: "Magpie",
				configured: true,
				models: [
					{ id: "claude-fable-5-2", name: "Claude Fable 5.2", reasoning: true, contextWindow: 1_000_000 },
					{ id: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: true, contextWindow: 1_000_000 },
					{ id: "~claude-opus-latest", name: "Claude Opus 5.5", reasoning: true, contextWindow: 1_000_000 },
				],
			},
		];

		const { popover } = openPicker({
			providers: singleMagpie,
			provider: "magpie",
			modelId: "claude-opus-5-5",
			preferences: { favorites: [], recents: ["magpie/claude-opus-5-5"] },
		});

		const recentSection = q(popover, "[data-model-section='recent']");
		const magpieSection = q(popover, "[data-model-section='provider:magpie']");
		expect(recentSection.textContent).toContain("Claude Opus 5.5");
		expect(recentSection.textContent).not.toContain("Magpie");
		expect(magpieSection.textContent).toContain("Magpie");
		expect(magpieSection.querySelector("[data-model-row='magpie/claude-opus-5-5']")).toBeNull();
		expect(magpieSection.querySelector("[data-model-row='magpie/~claude-opus-latest']")).toBeNull();
		const list = q(popover, "[data-model-picker-list]");
		const allVisibleTitles = [...list.querySelectorAll<HTMLElement>(".hud-model-title")].map((el) => el.textContent);
		expect(allVisibleTitles.filter((t) => t === "Claude Opus 5.5")).toHaveLength(1);
	});
});
