import { useState } from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	chooseTooltipCorner,
	computeParetoFrontier,
	placeLabels,
	rectsOverlap,
	segIntersectsRect,
	type LabelRequest,
	type Point2D,
	type Segment2D,
} from "../src/nodes/workspace/hud/ModelCatalogChart";
import {
	fetchModelCatalog,
	getCachedModelCatalog,
	matchCatalogEntry,
	MODEL_CATALOG_MAX_AGE_MS,
	MODEL_CATALOG_STORAGE_KEY,
	MODEL_CATALOG_SWR_MS,
	modelMetrics,
	resetModelCatalogCacheForTests,
	SEED_MODEL_CATALOG,
} from "../src/nodes/workspace/hud/modelCatalogClient";
import { isPointerAimingAtRightPane, pushPointerSample, type PointerSample } from "../src/nodes/workspace/hud/safeTriangle";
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

describe("modelCatalogClient L2 cache & matching", () => {
	it("fetches /api/v1/model-catalog, persists L2 cache with ETag, handles 304 Not Modified, and falls back on 404/offline", async () => {
		const calls: Array<{ url: string; ifNoneMatch: string | null }> = [];
		const baseNow = 1_800_000_000_000;

		const liveCatalog = {
			...SEED_MODEL_CATALOG,
			fetchedAt: baseNow,
			models: SEED_MODEL_CATALOG.models.map((m) =>
				m.familyId === "claude-fable-5-2" ? { ...m, price: { ...m.price, input: 7.5 } } : m,
			),
		};

		const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const headers = new Headers(init?.headers);
			calls.push({ url, ifNoneMatch: headers.get("if-none-match") });
			expect(url).toBe("/api/v1/model-catalog");
			if (headers.get("if-none-match") === '"etag-v1"') {
				return new Response(null, { status: 304 });
			}
			return new Response(JSON.stringify(liveCatalog), {
				status: 200,
				headers: { "Content-Type": "application/json", ETag: '"etag-v1"' },
			});
		}) as typeof fetch;

		// Initial cold read returns built-in seed synchronously.
		const initial = getCachedModelCatalog(baseNow);
		expect(initial.source).toBe("seed");
		expect(initial.catalog.models.length).toBe(SEED_MODEL_CATALOG.models.length);

		// First fetch populates L2 cache + localStorage.
		const first = await fetchModelCatalog({ fetchImpl: fetchMock, nowMs: baseNow });
		expect(first.source).toBe("network");
		expect(first.catalog.models[0]?.price.input).toBe(7.5);
		const stored = JSON.parse(localStorage.getItem(MODEL_CATALOG_STORAGE_KEY)!) as { etag?: string };
		expect(stored.etag).toBe('"etag-v1"');

		// Within 6h SWR window, returns cached catalog with ZERO extra network calls.
		const fresh = await fetchModelCatalog({ fetchImpl: fetchMock, nowMs: baseNow + MODEL_CATALOG_SWR_MS - 10_000 });
		expect(fresh.source).toBe("cache");
		expect(calls).toHaveLength(1);

		// Past 6h SWR window, revalidates with If-None-Match and refreshes cachedAt on 304.
		const revalidated = await fetchModelCatalog({ fetchImpl: fetchMock, nowMs: baseNow + MODEL_CATALOG_SWR_MS + 1_000 });
		expect(calls).toHaveLength(2);
		expect(calls[1]?.ifNoneMatch).toBe('"etag-v1"');
		expect(revalidated.catalog.models[0]?.price.input).toBe(7.5);

		// Expired past 7d max age + 404 (older server) gracefully falls back to built-in seed.
		const fetch404 = (async () => new Response("Not Found", { status: 404 })) as typeof fetch;
		const fallback404 = await fetchModelCatalog({
			fetchImpl: fetch404,
			nowMs: baseNow + MODEL_CATALOG_SWR_MS + MODEL_CATALOG_MAX_AGE_MS + 10_000,
		});
		expect(fallback404.source).toBe("seed");
		expect(fallback404.catalog.models[0]?.price.input).toBe(8.0);

		// Network error (offline) falls back cleanly without throwing.
		resetModelCatalogCacheForTests();
		localStorage.clear();
		const fetchOffline = (async () => {
			throw new TypeError("Failed to fetch");
		}) as typeof fetch;
		const offlineRes = await fetchModelCatalog({ fetchImpl: fetchOffline, nowMs: baseNow });
		expect(offlineRes.source).toBe("seed");
		expect(offlineRes.catalog.models.length).toBeGreaterThan(0);
	});

	it("matches canonical, dated, regional, and Magpie ~*-latest alias model IDs without false positives", () => {
		expect(matchCatalogEntry(SEED_MODEL_CATALOG.models, "anthropic", "claude-fable-5-2")?.familyId).toBe("claude-fable-5-2");
		expect(matchCatalogEntry(SEED_MODEL_CATALOG.models, "magpie", "anthropic/claude-fable-5-2-20261115")?.familyId).toBe(
			"claude-fable-5-2",
		);
		expect(matchCatalogEntry(SEED_MODEL_CATALOG.models, "magpie", "~claude-fable-latest")?.familyId).toBe("claude-fable-5-2");
		expect(matchCatalogEntry(SEED_MODEL_CATALOG.models, "magpie", "~claude-opus-latest")?.familyId).toBe("claude-opus-5-5");
		expect(matchCatalogEntry(SEED_MODEL_CATALOG.models, "magpie", "~claude-sonnet-latest")?.familyId).toBe("claude-sonnet-5-5");
		expect(matchCatalogEntry(SEED_MODEL_CATALOG.models, "magpie", "~gpt-astra-latest")?.familyId).toBe("gpt-6.2-astra");
		expect(matchCatalogEntry(SEED_MODEL_CATALOG.models, "magpie", "~gpt-sol-latest")?.familyId).toBe("gpt-6.2-sol");
		expect(matchCatalogEntry(SEED_MODEL_CATALOG.models, "magpie", "~gemini-pro-latest")?.familyId).toBe("gemini-4-neon");
		expect(matchCatalogEntry(SEED_MODEL_CATALOG.models, "magpie", "~glm-latest")?.familyId).toBe("glm-5.4");
		expect(matchCatalogEntry(SEED_MODEL_CATALOG.models, "magpie", "~grok-latest")?.familyId).toBe("grok-4.7");
		expect(matchCatalogEntry(SEED_MODEL_CATALOG.models, "magpie", "~deepseek-flash-latest")?.familyId).toBe("deepseek-flash");
		expect(matchCatalogEntry(SEED_MODEL_CATALOG.models, "magpie", "claude-opus-5-5@us")?.familyId).toBe("claude-opus-5-5");
		expect(matchCatalogEntry(SEED_MODEL_CATALOG.models, "magpie", "deepseek-flash:tee")?.familyId).toBe("deepseek-flash");
		expect(matchCatalogEntry(SEED_MODEL_CATALOG.models, "zai", "glm-5.4")?.familyId).toBe("glm-5.4");
		expect(matchCatalogEntry(SEED_MODEL_CATALOG.models, "ollama", "llama3-local")).toBeUndefined();
		expect(matchCatalogEntry(SEED_MODEL_CATALOG.models, "anthropic", "claude-haiku-3-5")).toBeUndefined();
	});
});

describe("120Hz-aware Ben Kamens Safe-Triangle (Menu-Aim)", () => {
	const rightRect = { left: 264, top: 0, bottom: 492, width: 516 };

	it("protects diagonal rightward glide toward the right pane and yields on vertical scanning", () => {
		const diagonal: PointerSample[] = [];
		for (let i = 0; i < 12; i++) {
			pushPointerSample(diagonal, 120 + i * 9, 140 + i * 6, 1000 + i * 8.33);
		}
		expect(isPointerAimingAtRightPane(diagonal, rightRect)).toBe(true);

		const vertical: PointerSample[] = [];
		for (let i = 0; i < 12; i++) {
			pushPointerSample(vertical, 120, 140 + i * 10, 2000 + i * 8.33);
		}
		expect(isPointerAimingAtRightPane(vertical, rightRect)).toBe(false);

		const alreadyInsideRight: PointerSample[] = [
			{ x: 240, y: 150, t: 3000 },
			{ x: 280, y: 160, t: 3090 },
		];
		expect(isPointerAimingAtRightPane(alreadyInsideRight, rightRect)).toBe(false);
	});
});

describe("ModelCatalogChart algorithms: Pareto, Liang-Barsky collision-free labels & corner docking", () => {
	it("computes strict Pareto frontier scoped ONLY to the compared series in both cost and speed modes", () => {
		const fable = SEED_MODEL_CATALOG.models.find((m) => m.familyId === "claude-fable-5-2")!;
		const astra = SEED_MODEL_CATALOG.models.find((m) => m.familyId === "gpt-6.2-astra")!;

		const pts = [fable, astra].flatMap((m) =>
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
		// Every frontier point must strictly increase score as cost increases.
		for (let i = 1; i < costFrontier.length; i++) {
			expect(costFrontier[i]!.score).toBeGreaterThan(costFrontier[i - 1]!.score);
			expect(costFrontier[i]!.cost).toBeGreaterThanOrEqual(costFrontier[i - 1]!.cost);
		}
		// Must never include models outside the compared set.
		expect(costFrontier.every((p) => p.familyId === "claude-fable-5-2" || p.familyId === "gpt-6.2-astra")).toBe(true);

		const speedFrontier = computeParetoFrontier(pts, "speed");
		expect(speedFrontier.length).toBeGreaterThan(0);
		// In speed mode (reversed for left-to-right drawing), faster points on the right have lower/equal score unless strictly dominating.
		for (let i = 1; i < speedFrontier.length; i++) {
			expect(speedFrontier[i]!.speed).toBeGreaterThanOrEqual(speedFrontier[i - 1]!.speed);
		}
	});

	it("places dense multi-model labels with zero label-to-label overlaps and checks Liang-Barsky segment intersection", () => {
		expect(segIntersectsRect(0, 0, 100, 100, 40, 40, 60, 60)).toBe(true);
		expect(segIntersectsRect(0, 0, 20, 20, 40, 40, 60, 60)).toBe(false);

		const W = 484;
		const H = 328;
		const padL = 24;
		const padR = 4;
		const padT = 12;
		const padB = 20;
		const bounds = { minX: padL + 3, maxX: W - padR - 3, minY: padT + 1, maxY: H - padB - 4 };

		const allSegments: Segment2D[] = [];
		const allDots: Point2D[] = [];
		const requests: LabelRequest[] = SEED_MODEL_CATALOG.models.map((m, idx) => {
			const baseX = padL + 60 + idx * 45;
			const baseY = padT + 40 + (idx % 3) * 70;
			const pts: Point2D[] = CHART_EFFORTS.map((_, i) => ({
				x: Math.min(bounds.maxX - 20, baseX + i * 16),
				y: Math.max(bounds.minY + 15, baseY - i * 8),
			}));
			for (let i = 0; i < pts.length - 1; i++) {
				allSegments.push({ x1: pts[i]!.x, y1: pts[i]!.y, x2: pts[i + 1]!.x, y2: pts[i + 1]!.y });
			}
			allDots.push(...pts);
			return {
				id: m.familyId,
				text: m.short,
				color: "var(--color-ink)",
				opacity: 1,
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

		// Verify zero label-to-label box overlaps.
		for (let i = 0; i < placed.length; i++) {
			for (let j = i + 1; j < placed.length; j++) {
				expect(rectsOverlap(placed[i]!.box, placed[j]!.box, 1)).toBe(false);
			}
		}

		// Tooltip corner selection avoids covering the hovered dot.
		const pos = chooseTooltipCorner(420, 260, W, H, padL, padR, padT, padB, "cost", allDots, allSegments);
		const coversDot = 420 >= pos.left && 420 <= pos.left + 212 && 260 >= pos.top && 260 <= pos.top + 122;
		expect(coversDot).toBe(false);
	});
});

describe("ModelPickerPopover interactive Model Intelligence UX", () => {
	it("shows pricing strip with conditional Cached Write, Service Tier live multiplier, Compare-gated Pareto, and 1-click scatter selection", () => {
		const onSelect = vi.fn();
		const onThinkingChange = vi.fn();
		const onChangeServiceTier = vi.fn();

		render(
			<ModelPickerPopover
				providers={FRONTIER_PROVIDERS}
				provider="anthropic"
				modelId="claude-fable-5-2"
				thinking="high"
				serviceTier="standard"
				onSelect={onSelect}
				onThinkingChange={onThinkingChange}
				onChangeServiceTier={onChangeServiceTier}
			/>,
		);

		fireEvent.click(document.querySelector("[data-model-picker-trigger]")!);
		const popover = document.querySelector("[data-model-picker-popover]")!;
		expect(popover).not.toBeNull();

		// Zero "Select" button — clicking a row or chart dot selects immediately.
		expect(popover.textContent).not.toContain("·");

		// Claude Fable 5.2 shows Cached Write ($10) + Standard pricing ($8 / $40).
		expect(popover.querySelector("[data-mc-name]")?.textContent).toBe("Claude Fable 5.2");
		expect(popover.querySelector("[data-mc-company]")?.textContent).toContain("Anthropic");
		expect(popover.querySelector("[data-mc-price-in]")?.textContent).toBe("$8");
		expect(popover.querySelector("[data-mc-price-out]")?.textContent).toBe("$40");
		expect(popover.querySelector("[data-mc-cache-write]")?.textContent).toContain("$10");

		// Z.ai row renders monochrome logo mark.
		const zaiRow = popover.querySelector("[data-model-row='zai/glm-5.4']")!;
		expect(zaiRow.querySelector("[data-hud-maker='zai']")).not.toBeNull();

		// Switching Service Tier to Fast doubles prices live ($16 / $80 / $20, 2× badge) and notifies active model tier change.
		fireEvent.click(popover.querySelector("[data-switch-tier='fast']")!);
		expect(onChangeServiceTier).toHaveBeenCalledWith("fast");
		expect(popover.querySelector("[data-mc-price-in]")?.textContent).toBe("$16");
		expect(popover.querySelector("[data-mc-price-out]")?.textContent).toBe("$80");
		expect(popover.querySelector("[data-mc-tier-mult]")?.textContent).toBe("2×");

		// Pareto toggle is strictly hidden when Compare has 0 peers!
		expect(popover.querySelector("[data-pareto-toggle]")).toBeNull();

		// Open Compare dropdown and pick GPT-6.2 Astra -> Pareto toggle appears!
		fireEvent.click(popover.querySelector("[data-compare-dropdown-btn]")!);
		fireEvent.click(popover.querySelector("[data-compare-opt='gpt-6.2-astra']")!);
		const paretoBtn = popover.querySelector<HTMLButtonElement>("[data-pareto-toggle]")!;
		expect(paretoBtn).not.toBeNull();

		// Toggle Pareto on -> chart activates Pareto frontier strictly over compared models.
		fireEvent.click(paretoBtn);
		expect(popover.querySelector("[data-model-chart-svg]")?.getAttribute("data-pareto-active")).toBe("true");
		expect(popover.querySelector("[data-pareto-frontier-line]")).not.toBeNull();

		// Switch axis to Score vs. Speed.
		fireEvent.click(popover.querySelector("[data-axis-dropdown-btn]")!);
		fireEvent.click(popover.querySelector("[data-axis-opt='speed']")!);
		expect(popover.querySelector("[data-model-chart-svg]")?.getAttribute("data-chart-mode")).toBe("speed");

		// Hover a scatter point -> crosshair + frosted glass tooltip appear.
		const astraHighDot = popover.querySelector("[data-chart-point='gpt-6.2-astra:standard:high']")!;
		fireEvent.mouseEnter(astraHighDot);
		expect(popover.querySelector("[data-chart-crosshair]")).not.toBeNull();
		const tooltip = popover.querySelector<HTMLElement>("[data-chart-tooltip]")!;
		expect(tooltip).not.toBeNull();
		expect(tooltip.textContent).toContain("GPT-6.2 Astra");
		expect(tooltip.style.backdropFilter).toContain("blur(10px)");

		// Click the scatter point -> atomically equips (openai, gpt-6.2-astra, standard) + effort without a colliding split tier RPC and closes!
		fireEvent.click(astraHighDot);
		expect(onSelect).toHaveBeenCalledWith("openai", "gpt-6.2-astra", "standard");
		expect(onChangeServiceTier).toHaveBeenCalledTimes(1);
		expect(onThinkingChange).toHaveBeenCalledWith("high");
		expect(document.querySelector("[data-model-picker-popover]")).toBeNull();
	});

	it("hides Cached Write when previewing a model without cache write pricing and renders clean fallback for uncataloged local models", () => {
		const onSelect = vi.fn();
		render(
			<ModelPickerPopover
				providers={FRONTIER_PROVIDERS}
				provider="google"
				modelId="gemini-4-neon"
				onSelect={onSelect}
			/>,
		);

		fireEvent.click(document.querySelector("[data-model-picker-trigger]")!);
		const popover = document.querySelector("[data-model-picker-popover]")!;
		expect(popover.querySelector("[data-mc-name]")?.textContent).toBe("Gemini 4 Neon");
		expect(popover.querySelector("[data-mc-cache-write]")).toBeNull();
		expect(popover.querySelector("[data-switch-tier='flex']")).not.toBeNull();

		// Navigate with keyboard to uncataloged local model -> adaptively collapses into sleek single-column picker with zero empty-state void.
		const search = popover.querySelector<HTMLInputElement>("[data-model-picker-search]")!;
		fireEvent.change(search, { target: { value: "llama3" } });
		expect(popover.querySelector("[data-model-intelligence-panel]")?.getAttribute("data-picker-layout")).toBe("single");
		expect(popover.querySelector("[data-model-right-pane]")).toBeNull();
		expect(popover.querySelector("[data-model-chart-unavailable]")).toBeNull();
		expect(popover.querySelector("[data-model-row='ollama/llama3-local']")).not.toBeNull();
	});

	it("does not allow selecting a compared catalog reference peer that is absent from live node providers", () => {
		const onSelect = vi.fn();
		render(
			<ModelPickerPopover
				providers={[FRONTIER_PROVIDERS[0]!]}
				provider="anthropic"
				modelId="claude-fable-5-2"
				onSelect={onSelect}
			/>,
		);

		fireEvent.click(document.querySelector("[data-model-picker-trigger]")!);
		const popover = document.querySelector("[data-model-picker-popover]")!;
		fireEvent.click(popover.querySelector("[data-compare-dropdown-btn]")!);
		fireEvent.click(popover.querySelector("[data-compare-opt='deepseek-flash']")!);

		const unavailableDot = popover.querySelector("[data-chart-point='deepseek-flash:standard:high']")!;
		expect(unavailableDot).not.toBeNull();
		fireEvent.click(unavailableDot);
		expect(onSelect).not.toHaveBeenCalled();
	});

	it("preserves active search query and previewed model while open when starring favorites or toggling Service Tier", () => {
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
					onSelect={() => {}}
				/>
			);
		}

		render(<ControlledPickerHarness />);
		fireEvent.click(document.querySelector("[data-model-picker-trigger]")!);
		const popover = document.querySelector("[data-model-picker-popover]")!;
		const search = popover.querySelector<HTMLInputElement>("[data-model-picker-search]")!;

		// Type a search query so GPT-6.2 Astra is previewed in the right pane.
		fireEvent.change(search, { target: { value: "astra" } });
		expect(search.value).toBe("astra");
		expect(popover.querySelector("[data-mc-name]")?.textContent).toBe("GPT-6.2 Astra");

		// Starring a favorite updates controlled `preferences` prop — must NOT reset query or previewKey!
		const favBtn = popover.querySelector<HTMLButtonElement>("[data-model-favorite-toggle='openai/gpt-6.2-astra']")!;
		expect(favBtn).not.toBeNull();
		fireEvent.click(favBtn);
		expect(search.value).toBe("astra");
		expect(popover.querySelector("[data-mc-name]")?.textContent).toBe("GPT-6.2 Astra");

		// Switching query to the equipped Claude Fable model and toggling Service Tier must also preserve query!
		fireEvent.change(search, { target: { value: "fable" } });
		expect(popover.querySelector("[data-mc-name]")?.textContent).toBe("Claude Fable 5.2");
		fireEvent.click(popover.querySelector("[data-switch-tier='fast']")!);
		expect(search.value).toBe("fable");
		expect(popover.querySelector("[data-mc-name]")?.textContent).toBe("Claude Fable 5.2");
		expect(popover.querySelector("[data-mc-tier-mult]")?.textContent).toBe("2×");

		// Closing and re-opening cleanly resets the search query back to empty.
		fireEvent.keyDown(popover, { key: "Escape" });
		expect(document.querySelector("[data-model-picker-popover]")).toBeNull();
		fireEvent.click(document.querySelector("[data-model-picker-trigger]")!);
		const reopenedSearch = document.querySelector<HTMLInputElement>("[data-model-picker-search]")!;
		expect(reopenedSearch.value).toBe("");
	});

	it("curates large Magpie catalogs by Intelligence Score, folds regional/variant overflow until searched, and shows live fallback pricing + maker icons", () => {
		const largeMagpie: HarnessModelProvider[] = [
			{
				providerId: "magpie",
				name: "Magpie",
				configured: true,
				models: [
					{ id: "minimax-m3", contextWindow: 128_000, cost: { input: 0.4, output: 1.6 } },
					{ id: "kimi-k3", reasoning: true, contextWindow: 256_000, cost: { input: 1.2, output: 4.8, cacheRead: 0.15 } },
					{ id: "qwen3.8-max", contextWindow: 256_000, cost: { input: 0.8, output: 3.2 } },
					{ id: "mistral-large-2", contextWindow: 128_000 },
					{ id: "claude-opus-5-5@eu", contextWindow: 1_000_000 },
					{ id: "claude-opus-5-5", contextWindow: 1_000_000 },
					{ id: "~claude-opus-latest", contextWindow: 1_000_000 },
					{ id: "claude-fable-5-2@us", contextWindow: 1_000_000 },
					{ id: "claude-fable-5-2", contextWindow: 1_000_000 },
					{ id: "gpt-6.2-astra", contextWindow: 1_050_000 },
					{ id: "gpt-6.2-astra:free", contextWindow: 1_050_000 },
					{ id: "gemini-4-neon", contextWindow: 1_000_000 },
					{ id: "gpt-6.2-sol", contextWindow: 1_050_000 },
					{ id: "glm-5.4", contextWindow: 1_000_000 },
					{ id: "grok-4.7", contextWindow: 500_000 },
					{ id: "deepseek-flash", contextWindow: 1_000_000 },
					{ id: "deepseek-flash:tee", contextWindow: 1_000_000 },
					{ id: "auto/claude-sonnet-5-5", contextWindow: 1_000_000 },
					{ id: "claude-sonnet-5-5", contextWindow: 1_000_000 },
					{ id: "legacy-model-1@eu", contextWindow: 64_000 },
					{ id: "legacy-model-2@us", contextWindow: 64_000 },
				],
			},
		];

		render(
			<ModelPickerPopover
				providers={largeMagpie}
				provider="magpie"
				modelId="~claude-opus-latest"
				onSelect={() => {}}
			/>,
		);

		fireEvent.click(document.querySelector("[data-model-picker-trigger]")!);
		const popover = document.querySelector("[data-model-picker-popover]")!;
		expect(popover).not.toBeNull();
		expect(popover.textContent).not.toContain("·");

		// Active ~claude-opus-latest matches Claude Opus 5.5 in catalog -> renders scatter chart immediately!
		expect(popover.querySelector("[data-mc-name]")?.textContent).toBe("Claude Opus 5.5");
		expect(popover.querySelector("[data-model-chart-svg]")).not.toBeNull();

		// Top curated rows are sorted by Intelligence Score descending (Claude Fable 5.2 first, deduplicated per family).
		const visibleRows = [...popover.querySelectorAll<HTMLElement>("[data-model-row]")].map((el) => el.dataset.modelRow);
		expect(visibleRows[0]).toBe("magpie/claude-fable-5-2");
		expect(visibleRows).toContain("magpie/~claude-opus-latest");
		expect(visibleRows).not.toContain("magpie/claude-opus-5-5@eu");
		expect(visibleRows).not.toContain("magpie/claude-fable-5-2@us");
		expect(visibleRows).not.toContain("magpie/gpt-6.2-astra:free");

		// Overflow drawer holds the folded regional/variant/long-tail models.
		expect(popover.querySelector("[data-provider-more-toggle='magpie']")).not.toBeNull();

		// Searching reveals folded uncataloged models with live node pricing & Kimi SVG in sleek single-column layout (zero empty-state chart void).
		const search = popover.querySelector<HTMLInputElement>("[data-model-picker-search]")!;
		fireEvent.change(search, { target: { value: "kimi" } });
		const kimiRow = popover.querySelector("[data-model-row='magpie/kimi-k3']")!;
		expect(kimiRow).not.toBeNull();
		expect(kimiRow.querySelector("[data-hud-maker='kimi']")).not.toBeNull();
		expect(kimiRow.querySelector("[data-model-price]")?.textContent).toContain("$1.2 / $4.8");
		expect(kimiRow.querySelector("[data-model-context]")?.textContent).toBe("256k");
		expect(kimiRow.querySelector("[data-model-reasoning]")).not.toBeNull();
		expect(popover.querySelector("[data-model-intelligence-panel]")?.getAttribute("data-picker-layout")).toBe("single");
		expect(popover.querySelector("[data-model-right-pane]")).toBeNull();
		expect(popover.querySelector("[data-model-chart-unavailable]")).toBeNull();

		// Searching a regional variant still finds it immediately.
		fireEvent.change(search, { target: { value: "@eu" } });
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
			const { container } = render(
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

			const popover = container.querySelector<HTMLElement>("[data-model-picker-popover]")!;
			const panel = popover.querySelector<HTMLElement>("[data-model-intelligence-panel]")!;
			// Mixed list locks height + left column width identically in both single and split layouts.
			expect(panel.getAttribute("data-locked-geometry")).toBe("true");
			expect(panel.getAttribute("data-picker-layout")).toBe("single");
			expect(popover.className).not.toContain("transition-[width]");
			expect(popover.className).toContain("w-[min(296px,100%)]");

			const matchedRow = popover.querySelector<HTMLElement>("[data-model-row='magpie/deepseek-flash']")!;
			const unmatchedRow = popover.querySelector<HTMLElement>("[data-model-row='magpie/deepseek-r1-custom']")!;

			// Hovering onto the matched model with real pointer coordinates expands rightward without calling scrollIntoView.
			scrollSpy.mockClear();
			fireEvent.mouseEnter(matchedRow, { clientX: 120, clientY: 220 });
			act(() => {
				vi.advanceTimersByTime(100);
			});
			expect(panel.getAttribute("data-picker-layout")).toBe("split");
			expect(panel.getAttribute("data-locked-geometry")).toBe("true");
			expect(popover.className).toContain("w-[min(768px,100%)]");
			expect(scrollSpy).not.toHaveBeenCalled();

			// A synthetic mouseenter on a neighbor at the exact same stationary pointer coordinate must NOT oscillate back.
			fireEvent.mouseEnter(unmatchedRow, { clientX: 120, clientY: 220 });
			act(() => {
				vi.advanceTimersByTime(100);
			});
			expect(panel.getAttribute("data-picker-layout")).toBe("split");

			// Genuine pointer movement to the unmatched row smoothly switches back to single layout.
			fireEvent.mouseEnter(unmatchedRow, { clientX: 120, clientY: 180 });
			act(() => {
				vi.advanceTimersByTime(100);
			});
			expect(panel.getAttribute("data-picker-layout")).toBe("single");

			// Keyboard navigation still calls scrollIntoView.
			const search = popover.querySelector<HTMLInputElement>("[data-model-picker-search]")!;
			fireEvent.keyDown(search, { key: "ArrowDown" });
			expect(scrollSpy).toHaveBeenCalled();
		} finally {
			Element.prototype.scrollIntoView = origScrollIntoView;
			vi.useRealTimers();
		}
	});
});
