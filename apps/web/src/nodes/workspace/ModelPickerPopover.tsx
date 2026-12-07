import {
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
	type FormEvent,
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
} from "react";
import { cx } from "../../components/ui";
import { Button } from "../../components/ui-shadcn/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../components/ui-shadcn/collapsible";
import { Input } from "../../components/ui-shadcn/input";
import { Popover, PopoverContent } from "../../components/ui-shadcn/popover";
import type { AgentThinkingLevel } from "../contract";
import { ModelCatalogChart, type ChartMode } from "./hud/ModelCatalogChart";
import {
	matchCatalogEntry,
	modelMetrics,
	useModelCatalog,
	type ModelCatalogEntry,
} from "./hud/modelCatalogClient";
import {
	CompanyLogo,
	CompareIcon,
	GreenCheckIcon,
	inferMaker,
	makerColorVar,
	makerCompanyName,
	MakerLogo,
	ParetoIcon,
	ServiceTierIcon,
} from "./hud/modelIcons";
import {
	isPointerAimingAtRightPane,
	pushPointerSample,
	SAFE_TRIANGLE_AIM_DWELL_MS,
	SAFE_TRIANGLE_SCAN_DWELL_MS,
	type PointerSample,
} from "./hud/safeTriangle";
import {
	fmtPrice,
	SERVICE_TIERS,
	thinkingToChartEffort,
	TIER_META,
	type ChartEffort,
	type ServiceTier,
} from "./hud/types";
import {
	findModelMetadata,
	formatContextWindow,
	formatModelKey,
	loadModelPreferences,
	parseModelKey,
	recordRecentModel,
	saveLastSelection,
	toggleFavoriteModel,
	type HarnessModelOption,
	type HarnessModelProvider,
	type ModelPreferences,
} from "./modelPreferences";

export type { HarnessModelOption, HarnessModelProvider } from "./modelPreferences";

export interface CleanedModelLabel {
	/** Clean human-readable model title without noisy `@ 500k` or `(200k)` gateway suffixes. */
	title: string;
	/** Clean compact context window tag (e.g. `"500k"`, `"200k"`, `"1M"`). */
	contextTag?: string;
	/** Context suffix extracted directly from a noisy gateway model name/ID (e.g. `"500k"` from `"Grok 4.7 @ 500k"`). */
	extractedContext?: string;
}

function normalizeContextToken(raw: string): string {
	const compact = raw.trim().replace(/\s+/g, "");
	const match = /^(\d+(?:\.\d+)?)([kKmM])$/.exec(compact);
	if (!match) return compact;
	return `${match[1]}${match[2]!.toLowerCase() === "m" ? "M" : "k"}`;
}

function splitNoisyContextSuffix(input: string): { base: string; extractedContext?: string } {
	const trimmed = input.trim();
	if (!trimmed) return { base: "" };

	const atMatch = /^(.*?)\s*@\s*(\d+(?:\.\d+)?\s*[kKmM])(?:\s*(?:ctx|context|tokens?))?\s*$/i.exec(trimmed);
	if (atMatch?.[1]?.trim() && atMatch[2]) {
		return { base: atMatch[1].trim(), extractedContext: normalizeContextToken(atMatch[2]) };
	}

	const parenMatch = /^(.*?)\s*\(\s*(\d+(?:\.\d+)?\s*[kKmM])(?:\s*(?:ctx|context|tokens?))?\s*\)\s*$/i.exec(trimmed);
	if (parenMatch?.[1]?.trim() && parenMatch[2]) {
		return { base: parenMatch[1].trim(), extractedContext: normalizeContextToken(parenMatch[2]) };
	}

	return { base: trimmed };
}

/**
 * Splits messy custom gateway model labels like `"Grok 4.7 @ 500k"` into a crisp title (`"Grok 4.7"`)
 * and quiet muted context tag (`"500k"`), while falling back cleanly to catalog names for raw slugs.
 */
export function cleanModelLabel(
	rawName: string | undefined,
	modelId: string | undefined,
	catalogName?: string,
	contextWindow?: number,
	catalogContextLabel?: string,
): CleanedModelLabel {
	const rawId = modelId?.trim() ?? "";
	const splitName = splitNoisyContextSuffix(rawName ?? "");
	const splitId = splitNoisyContextSuffix(rawId);
	const candidate = splitName.base;
	const extractedContext = splitName.extractedContext ?? splitId.extractedContext;

	const looksLikeRawSlug =
		!candidate ||
		candidate === rawId ||
		candidate === splitId.base ||
		candidate.startsWith("~") ||
		candidate.includes("/") ||
		candidate.includes("@") ||
		(/^[a-z0-9._:-]+$/.test(candidate) && candidate.includes("-"));

	const title = !looksLikeRawSlug ? candidate : (catalogName ?? (candidate || splitId.base || rawId || "Select model"));
	const contextTag = extractedContext ?? formatContextWindow(contextWindow) ?? catalogContextLabel;

	return {
		title,
		...(contextTag ? { contextTag } : {}),
		...(extractedContext ? { extractedContext } : {}),
	};
}

interface FlatModelRow {
	rowKey: string;
	section: "favorites" | "recent" | "configured" | "unconfigured";
	providerId: string;
	providerName: string;
	configured: boolean;
	model: HarnessModelOption;
	catalog?: ModelCatalogEntry;
	maker: string;
	colorVar: string;
}

export interface ModelPickerPopoverProps {
	providers: readonly HarnessModelProvider[];
	provider?: string;
	modelId?: string;
	disabled?: boolean;
	/** Controlled open state (allows parent to wire `⌘⇧M` and hover-to-open). */
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	onSelect: (provider: string, modelId: string, serviceTier?: ServiceTier, thinking?: AgentThinkingLevel) => void;
	/** Optional active thinking effort & callback for 1-click scatter point loadout selection. */
	thinking?: AgentThinkingLevel;
	onThinkingChange?: (level: AgentThinkingLevel) => void;
	/** True when the connected daemon advertises `"agent.atomic_config"`, allowing `onSelect` to pass `thinking` atomically instead of firing a separate `onThinkingChange` RPC. */
	supportsAtomicConfig?: boolean;
	/** Optional active service tier & callback. */
	serviceTier?: ServiceTier;
	onChangeServiceTier?: (tier: ServiceTier) => void;
	/** When `false`, suppresses the built-in trigger button so a parent composer button acts as the trigger. */
	renderTrigger?: boolean;
	/** Render inline above a composer dock (`inline-hud`) or portaled via Base UI Popover (`portal`, default). */
	position?: "portal" | "inline-hud";
	/** Optional external anchor element used when `renderTrigger={false}` and `position="portal"`. */
	anchor?: HTMLElement | null;
	/** Whether the popover was opened via hover (avoids stealing textarea focus when hovering). */
	openedByHover?: boolean;
	/** Optional mouse enter/leave hooks for parent hover-to-open & auto-close timers. */
	onPopoverMouseEnter?: () => void;
	onPopoverMouseLeave?: () => void;
	canManageProviders?: boolean;
	onConnectProvider?: (providerId?: string) => void;
	/** Optional externally managed preferences; defaults to `localStorage`-backed preferences. */
	preferences?: ModelPreferences;
	onPreferencesChange?: (prefs: ModelPreferences) => void;
	side?: "top" | "bottom";
	align?: "start" | "center" | "end";
	className?: string;
}

const AXIS_LABELS: Readonly<Record<ChartMode, string>> = {
	cost: "Score vs. Cost",
	speed: "Score vs. Speed",
};

const CURATED_PROVIDER_THRESHOLD = 16;

function isVariantSlug(id: string): boolean {
	return id.includes("@") || id.includes(":") || /^(?:auto|group|workers-ai)\//i.test(id);
}

function modelIdCleanliness(id: string, familyId?: string): number {
	const trimmed = id.trim();
	const lower = trimmed.toLowerCase();
	if (familyId && lower === familyId.toLowerCase()) return 0;
	let penalty = 10;
	if (trimmed.includes("@")) penalty += 40;
	if (trimmed.includes(":")) penalty += 35;
	if (trimmed.includes("/")) penalty += 30;
	if (trimmed.startsWith("~")) penalty += 15;
	if (/-fast$|-flex$|-pro$|-preview$/i.test(lower)) penalty += 12;
	if (trimmed !== lower) penalty += 5;
	return penalty + Math.min(20, trimmed.length * 0.2);
}

function matchesSearch(
	tokens: readonly string[],
	providerId: string,
	providerName: string,
	model: HarnessModelOption,
	catalog?: ModelCatalogEntry,
): boolean {
	if (tokens.length === 0) return true;
	const haystack = `${providerId} ${providerName} ${model.id} ${model.name ?? ""} ${providerId}/${model.id} ${catalog?.name ?? ""} ${catalog?.company ?? ""} ${catalog?.familyId ?? ""}`.toLowerCase();
	return tokens.every((token) => haystack.includes(token));
}

function SearchGlyph() {
	return (
		<svg
			width="13"
			height="13"
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className="shrink-0 text-subtle"
		>
			<circle cx="7" cy="7" r="4.5" />
			<path d="m10.5 10.5 3 3" />
		</svg>
	);
}

function BenchmarksGlyph() {
	return (
		<svg
			width="12"
			height="12"
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className="shrink-0"
		>
			<path d="M2.5 13.5h11" />
			<path d="M4.5 10.5v-3M8 10.5V4.5M11.5 10.5V7" />
		</svg>
	);
}

function ChevronGlyph({ className }: { className?: string }) {
	return (
		<svg
			width="9"
			height="9"
			viewBox="0 0 10 10"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className={cx("shrink-0 opacity-65", className)}
		>
			<path d="M2.25 3.75 5 6.5l2.75-2.75" />
		</svg>
	);
}

function SideChevronGlyph({ open }: { open: boolean }) {
	return (
		<svg
			width="10"
			height="10"
			viewBox="0 0 10 10"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.4}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className={cx("shrink-0 text-subtle transition-transform duration-100", open && "rotate-90")}
		>
			<path d="M3.75 2.25 6.5 5 3.75 7.75" />
		</svg>
	);
}

function StarGlyph({ filled }: { filled: boolean }) {
	return (
		<svg
			width="11"
			height="11"
			viewBox="0 0 16 16"
			fill={filled ? "currentColor" : "none"}
			stroke="currentColor"
			strokeWidth={1.35}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<path d="M8 2.2 9.8 5.8l4 .6-2.9 2.8.7 4-3.6-1.9-3.6 1.9.7-4-2.9-2.8 4-.6L8 2.2Z" />
		</svg>
	);
}

function ReasoningDotGlyph() {
	return (
		<svg
			width="11"
			height="11"
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.4}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className="shrink-0"
		>
			<path d="M8 2.4 9.2 6.3 13.1 7.5 9.2 8.7 8 12.6 6.8 8.7 2.9 7.5 6.8 6.3 8 2.4Z" />
		</svg>
	);
}

/**
 * Real-Data-First Adaptive Model Picker:
 * - Cleans noisy custom gateway model names (e.g. `"Grok 4.7 @ 500k"` -> `"Grok 4.7"` + quiet `"500k"` tag)
 * - Compact serene single-column `.surface-popover` (`356px`, `rounded-[14px]`, borderless rows) when
 *   previewing unmatched custom/local models — zero giant dashed empty-state box!
 * - Progressively expands into a 2-pane Intelligence Card (`720px`) ONLY when the previewed model has real
 *   catalog benchmark data (and can be collapsed/expanded anytime via the Benchmarks toggle)
 */
export function ModelPickerPopover({
	providers,
	provider,
	modelId,
	disabled = false,
	open: controlledOpen,
	onOpenChange,
	onSelect,
	thinking,
	onThinkingChange,
	supportsAtomicConfig = false,
	serviceTier = "standard",
	onChangeServiceTier,
	renderTrigger = true,
	position = "portal",
	anchor = null,
	openedByHover = false,
	onPopoverMouseEnter,
	onPopoverMouseLeave,
	canManageProviders = false,
	onConnectProvider,
	preferences: controlledPreferences,
	onPreferencesChange,
	side = "top",
	align = "start",
	className,
}: ModelPickerPopoverProps) {
	const [localOpen, setLocalOpen] = useState(false);
	const isOpen = controlledOpen ?? localOpen;

	const [localPrefs, setLocalPrefs] = useState<ModelPreferences>(() => loadModelPreferences());
	const prefs = controlledPreferences ?? localPrefs;

	const catalog = useModelCatalog(isOpen);

	const [query, setQuery] = useState("");
	const [highlightedIndex, setHighlightedIndex] = useState(0);
	const [unconfiguredOpen, setUnconfiguredOpen] = useState(false);
	const [expandedProviders, setExpandedProviders] = useState<ReadonlySet<string>>(() => new Set());
	const [showCustomForm, setShowCustomForm] = useState(false);
	const [customProvider, setCustomProvider] = useState(provider ?? "");
	const [customModelId, setCustomModelId] = useState(modelId ?? "");
	const [customError, setCustomError] = useState<string>();

	// Progressive right-pane Intelligence state (only visible when previewed model has real catalog benchmarks)
	const [showBenchmarks, setShowBenchmarks] = useState(true);
	const [previewKey, setPreviewKey] = useState<string | null>(null);
	const [previewTier, setPreviewTier] = useState<ServiceTier>(serviceTier);
	const [chartMode, setChartMode] = useState<ChartMode>("cost");
	const [comparedIds, setComparedIds] = useState<string[]>([]);
	const [showPareto, setShowPareto] = useState(false);
	const [axisMenuOpen, setAxisMenuOpen] = useState(false);
	const [compareMenuOpen, setCompareMenuOpen] = useState(false);

	const triggerRef = useRef<HTMLButtonElement>(null);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const rightPaneRef = useRef<HTMLDivElement>(null);
	const wasOpenRef = useRef(false);
	const mouseLocsRef = useRef<PointerSample[]>([]);
	const lastNavSourceRef = useRef<"keyboard" | "pointer">("keyboard");
	const lastHoverPointerRef = useRef<{ x: number; y: number } | null>(null);
	const hoverIntentTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const pendingHoverKeyRef = useRef<string | null>(null);
	const listId = useId();

	const clearHoverIntent = useCallback(() => {
		if (hoverIntentTimerRef.current !== null) {
			clearTimeout(hoverIntentTimerRef.current);
			hoverIntentTimerRef.current = null;
		}
		pendingHoverKeyRef.current = null;
	}, []);

	useEffect(() => {
		return () => clearHoverIntent();
	}, [clearHoverIntent]);

	const setOpen = useCallback(
		(next: boolean) => {
			if (!next) {
				clearHoverIntent();
				lastHoverPointerRef.current = null;
				setAxisMenuOpen(false);
				setCompareMenuOpen(false);
			}
			if (controlledOpen === undefined) setLocalOpen(next);
			onOpenChange?.(next);
		},
		[clearHoverIntent, controlledOpen, onOpenChange],
	);

	const updatePrefs = (next: ModelPreferences) => {
		if (controlledPreferences === undefined) setLocalPrefs(next);
		onPreferencesChange?.(next);
	};

	const activeEquippedKey = provider && modelId ? formatModelKey(provider, modelId) : "";
	const activeEffort: ChartEffort = thinkingToChartEffort(thinking);

	useEffect(() => {
		setPreviewTier(serviceTier);
	}, [serviceTier]);

	useEffect(() => {
		const justOpened = isOpen && !wasOpenRef.current;
		wasOpenRef.current = isOpen;
		if (!justOpened) return;
		if (controlledPreferences === undefined) {
			setLocalPrefs(loadModelPreferences());
		}
		setQuery("");
		setHighlightedIndex(0);
		setExpandedProviders(new Set());
		setShowCustomForm(false);
		setCustomProvider(provider ?? "");
		setCustomModelId(modelId ?? "");
		setCustomError(undefined);
		setPreviewKey(activeEquippedKey || null);
		setPreviewTier(serviceTier);
		setAxisMenuOpen(false);
		setCompareMenuOpen(false);
		if (!openedByHover) {
			searchInputRef.current?.focus();
		}
	}, [activeEquippedKey, controlledPreferences, isOpen, modelId, openedByHover, provider, serviceTier]);

	const tokens = useMemo(() => query.trim().toLowerCase().split(/\s+/).filter(Boolean), [query]);
	const isSearching = tokens.length > 0;
	const favoriteSet = useMemo(() => new Set(prefs.favorites), [prefs.favorites]);

	const makeRow = useCallback(
		(
			section: FlatModelRow["section"],
			rowPrefix: string,
			providerId: string,
			providerName: string,
			configured: boolean,
			model: HarnessModelOption,
		): FlatModelRow => {
			const matched = matchCatalogEntry(catalog.models, providerId, model.id);
			const maker = matched?.maker ?? inferMaker(providerId, model.id);
			return {
				rowKey: `${rowPrefix}:${providerId}/${model.id}`,
				section,
				providerId,
				providerName,
				configured,
				model,
				...(matched ? { catalog: matched } : {}),
				maker,
				colorVar: makerColorVar(maker),
			};
		},
		[catalog.models],
	);

	const sections = useMemo(() => {
		const resolveKey = (
			key: string,
		): { providerId: string; providerName: string; configured: boolean; model: HarnessModelOption } | undefined => {
			const parsed = parseModelKey(key);
			if (!parsed) return undefined;
			const meta = findModelMetadata(providers, parsed.provider, parsed.modelId);
			if (meta) {
				return {
					providerId: meta.providerId,
					providerName: meta.providerName,
					configured: meta.configured,
					model: {
						id: meta.modelId,
						name: meta.modelName,
						...(meta.reasoning !== undefined ? { reasoning: meta.reasoning } : {}),
						...(meta.contextWindow !== undefined ? { contextWindow: meta.contextWindow } : {}),
						...(meta.cost ? { cost: meta.cost } : {}),
					},
				};
			}
			return {
				providerId: parsed.provider,
				providerName: parsed.provider,
				configured: true,
				model: { id: parsed.modelId, name: parsed.modelId },
			};
		};

		const favoriteRows: FlatModelRow[] = [];
		for (const key of prefs.favorites) {
			const resolved = resolveKey(key);
			if (!resolved) continue;
			const matched = matchCatalogEntry(catalog.models, resolved.providerId, resolved.model.id);
			if (!matchesSearch(tokens, resolved.providerId, resolved.providerName, resolved.model, matched)) continue;
			favoriteRows.push(makeRow("favorites", "fav", resolved.providerId, resolved.providerName, resolved.configured, resolved.model));
		}

		const recentRows: FlatModelRow[] = [];
		if (!isSearching) {
			for (const key of prefs.recents) {
				if (favoriteSet.has(key)) continue;
				const resolved = resolveKey(key);
				if (!resolved) continue;
				recentRows.push(makeRow("recent", "recent", resolved.providerId, resolved.providerName, resolved.configured, resolved.model));
			}
		}

		const configuredGroups: Array<{ provider: HarnessModelProvider; rows: FlatModelRow[]; overflowRows: FlatModelRow[] }> = [];
		const unconfiguredGroups: Array<{ provider: HarnessModelProvider; rows: FlatModelRow[] }> = [];

		for (const entry of providers) {
			const matchingModels = entry.models.filter((model) => {
				const matched = matchCatalogEntry(catalog.models, entry.providerId, model.id);
				return matchesSearch(tokens, entry.providerId, entry.name, model, matched);
			});
			if (matchingModels.length === 0) continue;
			const indexedRows = matchingModels.map((model, originalIndex) => ({
				originalIndex,
				row: makeRow(
					entry.configured ? "configured" : "unconfigured",
					entry.configured ? "cfg" : "uncfg",
					entry.providerId,
					entry.name,
					entry.configured,
					model,
				),
			}));

			if (entry.configured) {
				indexedRows.sort((a, b) => {
					const aScore = a.row.catalog?.scoreByEffort.max ?? -1;
					const bScore = b.row.catalog?.scoreByEffort.max ?? -1;
					if (aScore !== bScore) return bScore - aScore;
					if (a.row.catalog && b.row.catalog) {
						const aEquipped = formatModelKey(a.row.providerId, a.row.model.id) === activeEquippedKey ? 0 : 1;
						const bEquipped = formatModelKey(b.row.providerId, b.row.model.id) === activeEquippedKey ? 0 : 1;
						if (aEquipped !== bEquipped) return aEquipped - bEquipped;
						const aClean = modelIdCleanliness(a.row.model.id, a.row.catalog.familyId);
						const bClean = modelIdCleanliness(b.row.model.id, b.row.catalog.familyId);
						if (aClean !== bClean) return aClean - bClean;
					} else if (isSearching) {
						const aVar = isVariantSlug(a.row.model.id) ? 1 : 0;
						const bVar = isVariantSlug(b.row.model.id) ? 1 : 0;
						if (aVar !== bVar) return aVar - bVar;
					}
					return a.originalIndex - b.originalIndex;
				});

				const allSorted = indexedRows.map((item) => item.row);
				if (!isSearching && allSorted.length > CURATED_PROVIDER_THRESHOLD) {
					const featured: FlatModelRow[] = [];
					const overflow: FlatModelRow[] = [];
					const seenFamilies = new Set<string>();
					const seenBareUncataloged = new Set<string>();
					let extraCleanCount = 0;

					for (const row of allSorted) {
						const isEq = formatModelKey(row.providerId, row.model.id) === activeEquippedKey;
						if (row.catalog) {
							if (!seenFamilies.has(row.catalog.familyId)) {
								seenFamilies.add(row.catalog.familyId);
								featured.push(row);
							} else if (isEq) {
								const prevIdx = featured.findIndex((r) => r.catalog?.familyId === row.catalog?.familyId);
								if (prevIdx >= 0) {
									overflow.push(featured[prevIdx]!);
									featured[prevIdx] = row;
								} else {
									featured.push(row);
								}
							} else {
								overflow.push(row);
							}
						} else if (isEq) {
							featured.push(row);
							seenBareUncataloged.add(row.model.id.toLowerCase());
						} else {
							const lower = row.model.id.toLowerCase();
							const canFeatureExtra =
								featured.length < 10 &&
								extraCleanCount < 4 &&
								!isVariantSlug(row.model.id) &&
								!row.model.id.startsWith("~") &&
								!seenBareUncataloged.has(lower);
							if (canFeatureExtra) {
								seenBareUncataloged.add(lower);
								extraCleanCount++;
								featured.push(row);
							} else {
								overflow.push(row);
							}
						}
					}
					configuredGroups.push({ provider: entry, rows: featured, overflowRows: overflow });
				} else {
					configuredGroups.push({ provider: entry, rows: allSorted, overflowRows: [] });
				}
			} else {
				unconfiguredGroups.push({ provider: entry, rows: indexedRows.map((item) => item.row) });
			}
		}

		return { favoriteRows, recentRows, configuredGroups, unconfiguredGroups };
	}, [activeEquippedKey, catalog.models, favoriteSet, isSearching, makeRow, prefs.favorites, prefs.recents, providers, tokens]);

	const effectiveUnconfiguredOpen = unconfiguredOpen || (isSearching && sections.unconfiguredGroups.length > 0);

	const navigableRows = useMemo(() => {
		const flat: FlatModelRow[] = [];
		flat.push(...sections.favoriteRows);
		flat.push(...sections.recentRows);
		for (const group of sections.configuredGroups) {
			flat.push(...group.rows);
			if (group.overflowRows.length > 0 && expandedProviders.has(group.provider.providerId)) {
				flat.push(...group.overflowRows);
			}
		}
		if (effectiveUnconfiguredOpen) {
			for (const group of sections.unconfiguredGroups) flat.push(...group.rows);
		}
		return flat;
	}, [effectiveUnconfiguredOpen, expandedProviders, sections]);

	const rowIndexByKey = useMemo(() => {
		const map = new Map<string, number>();
		for (let i = 0; i < navigableRows.length; i++) {
			map.set(navigableRows[i]!.rowKey, i);
		}
		return map;
	}, [navigableRows]);

	const liveByFamilyId = useMemo(() => {
		const map = new Map<string, { providerId: string; modelId: string; configured: boolean; rank: number }>();
		for (const pass of [true, false]) {
			for (const p of providers) {
				if (p.configured !== pass) continue;
				for (const m of p.models) {
					const matched = matchCatalogEntry(catalog.models, p.providerId, m.id);
					if (!matched) continue;
					const rank = (pass ? 0 : 1000) + modelIdCleanliness(m.id, matched.familyId);
					const existing = map.get(matched.familyId);
					if (!existing || rank < existing.rank) {
						map.set(matched.familyId, { providerId: p.providerId, modelId: m.id, configured: p.configured, rank });
					}
				}
			}
		}
		return map;
	}, [catalog.models, providers]);

	const activeIndex = navigableRows.length > 0 ? Math.min(highlightedIndex, navigableRows.length - 1) : -1;

	const previewRow = useMemo<FlatModelRow | undefined>(() => {
		if (previewKey) {
			const exact = navigableRows.find((r) => formatModelKey(r.providerId, r.model.id) === previewKey);
			if (exact) return exact;
		}
		if (activeEquippedKey) {
			const eq = navigableRows.find((r) => formatModelKey(r.providerId, r.model.id) === activeEquippedKey);
			if (eq) return eq;
		}
		return navigableRows[0];
	}, [activeEquippedKey, navigableRows, previewKey]);

	const previewCatalog = previewRow?.catalog;
	const equippedCatalog = useMemo(
		() => matchCatalogEntry(catalog.models, provider, modelId),
		[catalog.models, modelId, provider],
	);

	// Adaptive layout: NEVER render a giant dashed empty-state box for unmatched models!
	// When the list contains any catalog-matched model and benchmarks are enabled, lock the left
	// list width & panel height identically across single/split states so hovering between matched
	// (e.g. DeepSeek) and unmatched rows NEVER shifts rows underneath the user's cursor.
	const hasBenchmarkData = Boolean(previewCatalog);
	const showRightPane = hasBenchmarkData && showBenchmarks;
	const lockSplitGeometry = liveByFamilyId.size > 0 && showBenchmarks;

	const effectivePreviewTier: ServiceTier = useMemo(() => {
		if (!previewCatalog) return previewTier;
		return previewCatalog.tiers.includes(previewTier) ? previewTier : "standard";
	}, [previewCatalog, previewTier]);

	const previewMetrics = useMemo(() => {
		if (!previewCatalog) return undefined;
		return modelMetrics(previewCatalog, effectivePreviewTier, activeEffort);
	}, [activeEffort, effectivePreviewTier, previewCatalog]);

	const comparePeers = useMemo(() => {
		if (!previewCatalog) return [] as ModelCatalogEntry[];
		const peers = catalog.models.filter((m) => m.familyId !== previewCatalog.familyId);
		peers.sort((a, b) => {
			const aLive = liveByFamilyId.has(a.familyId) ? 0 : 1;
			const bLive = liveByFamilyId.has(b.familyId) ? 0 : 1;
			return aLive - bLive || b.scoreByEffort.max - a.scoreByEffort.max;
		});
		return peers;
	}, [catalog.models, liveByFamilyId, previewCatalog]);

	const activeComparedModels = useMemo(() => {
		if (!previewCatalog) return [] as ModelCatalogEntry[];
		return comparedIds
			.filter((id) => id !== previewCatalog.familyId)
			.map((id) => catalog.models.find((m) => m.familyId === id))
			.filter((m): m is ModelCatalogEntry => m !== undefined);
	}, [catalog.models, comparedIds, previewCatalog]);

	const isComparing = activeComparedModels.length > 0;
	const effectiveShowPareto = showPareto && isComparing;

	useEffect(() => {
		if (!isComparing && showPareto) {
			setShowPareto(false);
		}
	}, [isComparing, showPareto]);

	useEffect(() => {
		if (!isOpen || activeIndex < 0 || lastNavSourceRef.current !== "keyboard") return;
		const el = listRef.current?.querySelector<HTMLElement>(`[data-model-row-index="${activeIndex}"]`);
		el?.scrollIntoView?.({ block: "nearest" });
	}, [activeIndex, isOpen]);

	useEffect(() => {
		if (!isOpen || position !== "inline-hud") return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				setOpen(false);
			}
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [isOpen, position, setOpen]);

	const closePopover = (restoreFocus = true) => {
		setOpen(false);
		if (restoreFocus && renderTrigger) {
			queueMicrotask(() => triggerRef.current?.focus());
		}
	};

	const commitSelection = (
		nextProvider: string,
		nextModelId: string,
		opts?: { tier?: ServiceTier; effort?: ChartEffort },
	) => {
		const p = nextProvider.trim();
		const m = nextModelId.trim();
		if (!p || !m) return;
		const updated =
			opts?.tier || opts?.effort
				? saveLastSelection(
						{
							provider: p,
							modelId: m,
							...(opts.effort ? { thinking: opts.effort } : {}),
							...(opts.tier ? { serviceTier: opts.tier } : {}),
						},
						prefs,
					)
				: recordRecentModel(p, m, prefs);
		updatePrefs(updated);
		if (supportsAtomicConfig && opts?.effort !== undefined) {
			onSelect(p, m, opts.tier, opts.effort);
		} else {
			if (opts?.tier !== undefined) {
				onSelect(p, m, opts.tier);
			} else {
				onSelect(p, m);
			}
			if (opts?.effort) onThinkingChange?.(opts.effort);
		}
		closePopover(true);
	};

	const activatePreviewRow = useCallback(
		(row: FlatModelRow) => {
			const canonical = formatModelKey(row.providerId, row.model.id);
			setPreviewKey(canonical);
			if (canonical === activeEquippedKey) {
				setPreviewTier(serviceTier);
			} else {
				setPreviewTier("standard");
			}
		},
		[activeEquippedKey, serviceTier],
	);

	const schedulePreviewRow = useCallback(
		(row: FlatModelRow, flatIdx: number, pointer?: { x: number; y: number }) => {
			// Guard against synthetic mouseenter/mousemove events fired when layout changes under a stationary cursor.
			if (pointer && (pointer.x !== 0 || pointer.y !== 0)) {
				const prev = lastHoverPointerRef.current;
				if (prev && Math.abs(pointer.x - prev.x) < 1 && Math.abs(pointer.y - prev.y) < 1) {
					return;
				}
				lastHoverPointerRef.current = pointer;
			}
			lastNavSourceRef.current = "pointer";
			if (flatIdx >= 0 && flatIdx !== highlightedIndex) {
				setHighlightedIndex(flatIdx);
			}
			const canonical = formatModelKey(row.providerId, row.model.id);
			if (previewKey === canonical) {
				clearHoverIntent();
				return;
			}
			if (pendingHoverKeyRef.current === canonical && hoverIntentTimerRef.current !== null) {
				return;
			}
			clearHoverIntent();
			pendingHoverKeyRef.current = canonical;

			const rightRect = rightPaneRef.current?.getBoundingClientRect();
			const aiming = isPointerAimingAtRightPane(mouseLocsRef.current, rightRect);
			const delay = aiming ? SAFE_TRIANGLE_AIM_DWELL_MS : SAFE_TRIANGLE_SCAN_DWELL_MS;

			hoverIntentTimerRef.current = setTimeout(() => {
				hoverIntentTimerRef.current = null;
				const targetKey = pendingHoverKeyRef.current;
				pendingHoverKeyRef.current = null;
				if (!targetKey || targetKey !== canonical) return;
				const latestRect = rightPaneRef.current?.getBoundingClientRect();
				if (aiming && isPointerAimingAtRightPane(mouseLocsRef.current, latestRect)) {
					schedulePreviewRow(row, flatIdx);
					return;
				}
				activatePreviewRow(row);
			}, delay);
		},
		[activatePreviewRow, clearHoverIntent, highlightedIndex, previewKey],
	);

	const handlePopoverMouseMove = (event: ReactMouseEvent<HTMLDivElement>) => {
		pushPointerSample(mouseLocsRef.current, event.clientX, event.clientY, performance.now());
	};

	const handleToggleFavorite = (targetProvider: string, targetModelId: string) => {
		const updated = toggleFavoriteModel(targetProvider, targetModelId, prefs);
		updatePrefs(updated);
	};

	const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			closePopover(true);
			return;
		}
		if (event.key === "ArrowDown") {
			event.preventDefault();
			if (navigableRows.length === 0) return;
			lastNavSourceRef.current = "keyboard";
			const nextIdx = (activeIndex + 1) % navigableRows.length;
			setHighlightedIndex(nextIdx);
			const nextRow = navigableRows[nextIdx];
			if (nextRow) activatePreviewRow(nextRow);
			return;
		}
		if (event.key === "ArrowUp") {
			event.preventDefault();
			if (navigableRows.length === 0) return;
			lastNavSourceRef.current = "keyboard";
			const nextIdx = (activeIndex - 1 + navigableRows.length) % navigableRows.length;
			setHighlightedIndex(nextIdx);
			const nextRow = navigableRows[nextIdx];
			if (nextRow) activatePreviewRow(nextRow);
			return;
		}
		if (event.key === "Enter") {
			event.preventDefault();
			const row = activeIndex >= 0 ? navigableRows[activeIndex] : undefined;
			if (row) commitSelection(row.providerId, row.model.id);
		}
	};

	const handleCustomSubmit = (event: FormEvent) => {
		event.preventDefault();
		const p = customProvider.trim();
		const m = customModelId.trim();
		if (!p || !m) {
			setCustomError("Both provider and model ID are required.");
			return;
		}
		setCustomError(undefined);
		commitSelection(p, m);
	};

	const handleSelectChartPoint = (clickedModel: ModelCatalogEntry, clickedTier: ServiceTier, clickedEffort: ChartEffort) => {
		if (previewRow && previewCatalog && clickedModel.familyId === previewCatalog.familyId) {
			commitSelection(previewRow.providerId, previewRow.model.id, { tier: clickedTier, effort: clickedEffort });
			return;
		}
		const liveTarget = liveByFamilyId.get(clickedModel.familyId);
		if (liveTarget) {
			commitSelection(liveTarget.providerId, liveTarget.modelId, { tier: clickedTier, effort: clickedEffort });
		}
	};

	const activeMeta = findModelMetadata(providers, provider, modelId);
	const cleanTrigger = cleanModelLabel(
		activeMeta?.modelName,
		modelId,
		equippedCatalog?.name,
		activeMeta?.contextWindow,
		equippedCatalog?.contextLabel,
	);
	const hasSelection = Boolean(modelId?.trim());
	const triggerMaker = equippedCatalog?.maker ?? inferMaker(provider, modelId);

	const showProviderGroupHeaders = sections.configuredGroups.length > 1;

	const renderRow = (row: FlatModelRow, showProviderHint: boolean) => {
		const flatIdx = rowIndexByKey.get(row.rowKey) ?? -1;
		const isHighlighted = flatIdx === activeIndex && flatIdx >= 0;
		const canonicalKey = formatModelKey(row.providerId, row.model.id);
		const isPreview = previewRow ? formatModelKey(previewRow.providerId, previewRow.model.id) === canonicalKey : false;
		const isSelected = provider === row.providerId && modelId === row.model.id;
		const isFavorite = favoriteSet.has(canonicalKey);
		const cleaned = cleanModelLabel(
			row.model.name,
			row.model.id,
			row.catalog?.name,
			row.model.contextWindow,
			row.catalog?.contextLabel,
		);
		const rowTier: ServiceTier = isPreview ? effectivePreviewTier : isSelected ? serviceTier : "standard";
		const rowMetrics = row.catalog ? modelMetrics(row.catalog, rowTier, activeEffort) : undefined;
		const rowPriceIn = rowMetrics?.priceIn ?? row.model.cost?.input;
		const rowPriceOut = rowMetrics?.priceOut ?? row.model.cost?.output;
		const hasSubMeta = (rowPriceIn !== undefined && rowPriceOut !== undefined) || showProviderHint;

		return (
			<div
				key={row.rowKey}
				id={flatIdx >= 0 ? `${listId}-opt-${flatIdx}` : undefined}
				role="option"
				tabIndex={-1}
				aria-selected={isSelected}
				data-model-row={`${row.providerId}/${row.model.id}`}
				data-model-option={`${row.providerId}/${row.model.id}`}
				data-model-row-index={flatIdx >= 0 ? flatIdx : undefined}
				data-highlighted={isHighlighted ? "" : undefined}
				data-previewed={isPreview ? "true" : undefined}
				onMouseEnter={(event) => schedulePreviewRow(row, flatIdx, { x: event.clientX, y: event.clientY })}
				onMouseMove={(event) => {
					if (previewKey !== canonicalKey && hoverIntentTimerRef.current === null) {
						schedulePreviewRow(row, flatIdx, { x: event.clientX, y: event.clientY });
					}
				}}
				onClick={() => {
					const chosenTier = isPreview ? effectivePreviewTier : isSelected ? serviceTier : "standard";
					commitSelection(row.providerId, row.model.id, row.catalog ? { tier: chosenTier } : undefined);
				}}
				className={cx(
					"group/row flex w-full cursor-default items-center gap-2 rounded-[6px] px-2.5 text-left transition-colors duration-[100ms] select-none hover:bg-hover",
					hasSubMeta ? "min-h-[40px] py-1.5" : "h-[32px]",
					isSelected && "bg-soft font-medium text-ink",
					!isSelected && (isPreview || isHighlighted) && "bg-hover text-ink",
					!isSelected && !isPreview && !isHighlighted && "text-ink",
					!row.configured && "opacity-60",
				)}
			>
				<span className="shrink-0">
					<MakerLogo maker={row.maker} size={15} />
				</span>
				<span className="min-w-0 flex-1">
					<span className="flex items-center gap-1.5">
						<span
							className={cx(
								"hud-model-title truncate text-[13px] leading-snug",
								isSelected || isPreview ? "font-medium text-ink" : "font-normal text-ink",
							)}
						>
							{cleaned.title}
						</span>
						{!hasSubMeta && rowMetrics && rowMetrics.tier === "fast" && (
							<span className="inline-flex shrink-0 items-center gap-0.5 rounded-[4px] bg-yellow-soft px-1.5 py-px text-[11px] font-medium text-yellow">
								<ServiceTierIcon tier="fast" size={10} />
								<span>Fast</span>
							</span>
						)}
						{!hasSubMeta && rowMetrics && rowMetrics.tier === "flex" && (
							<span className="inline-flex shrink-0 items-center gap-0.5 rounded-[4px] bg-green-soft px-1.5 py-px text-[11px] font-medium text-green">
								<ServiceTierIcon tier="flex" size={10} />
								<span>Flex</span>
							</span>
						)}
						{isSelected && <GreenCheckIcon size={11} />}
					</span>
					{hasSubMeta && (
						<span className="mt-0.5 flex items-center gap-1.5 text-[11px] text-subtle tnum">
							{rowPriceIn !== undefined && rowPriceOut !== undefined && (
								<span data-model-price="">
									{fmtPrice(rowPriceIn)} / {fmtPrice(rowPriceOut)}
								</span>
							)}
							{rowMetrics && rowMetrics.tier === "fast" && (
								<span className="inline-flex shrink-0 items-center gap-0.5 rounded-[4px] bg-yellow-soft px-1.5 py-px text-[11px] font-medium text-yellow">
									<ServiceTierIcon tier="fast" size={10} />
									<span>Fast</span>
								</span>
							)}
							{rowMetrics && rowMetrics.tier === "flex" && (
								<span className="inline-flex shrink-0 items-center gap-0.5 rounded-[4px] bg-green-soft px-1.5 py-px text-[11px] font-medium text-green">
									<ServiceTierIcon tier="flex" size={10} />
									<span>Flex</span>
								</span>
							)}
							{showProviderHint && <span className="truncate">{row.providerName}</span>}
						</span>
					)}
				</span>

				<span className="flex shrink-0 items-center gap-1.5">
					<button
						type="button"
						tabIndex={-1}
						aria-label={isFavorite ? `Remove ${cleaned.title} from favorites` : `Add ${cleaned.title} to favorites`}
						aria-pressed={isFavorite}
						data-model-favorite-toggle={`${row.providerId}/${row.model.id}`}
						onClick={(event) => {
							event.stopPropagation();
							handleToggleFavorite(row.providerId, row.model.id);
						}}
						className={cx(
							"inline-flex size-5 items-center justify-center overflow-hidden rounded-[4px] transition-all outline-none hover:bg-hover focus-visible:w-5 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-accent",
							isFavorite
								? "w-5 text-ink opacity-100"
								: "w-0 text-subtle opacity-0 group-hover/row:w-5 group-hover/row:opacity-100 group-focus-within/row:w-5 group-focus-within/row:opacity-100",
						)}
					>
						<StarGlyph filled={isFavorite} />
					</button>
					{row.model.reasoning && (
						<span
							className="inline-flex items-center text-subtle/70"
							data-model-reasoning=""
							title="Supports extended reasoning"
						>
							<ReasoningDotGlyph />
						</span>
					)}
					{cleaned.contextTag && (
						<span className="font-mono text-[11px] text-subtle tnum" data-model-context="">
							{cleaned.contextTag}
						</span>
					)}
					{row.catalog && (
						<span
							data-model-score=""
							className={cx(
								"inline-flex h-[20px] min-w-[26px] shrink-0 items-center justify-center rounded-[4px] px-1.5 font-mono text-[11px] font-medium tnum",
								isPreview || isSelected ? "bg-hover text-ink" : "bg-soft text-muted",
							)}
						>
							{row.catalog.scoreByEffort.max}
						</span>
					)}
				</span>
			</div>
		);
	};

	const totalUnconfiguredModels = sections.unconfiguredGroups.reduce((sum, group) => sum + group.rows.length, 0);
	const hasAnyCatalogMatches =
		sections.favoriteRows.length > 0 ||
		sections.recentRows.length > 0 ||
		sections.configuredGroups.length > 0 ||
		sections.unconfiguredGroups.length > 0;

	const headerClean = previewRow
		? cleanModelLabel(
				previewRow.model.name,
				previewRow.model.id,
				previewCatalog?.name,
				previewRow.model.contextWindow,
				previewCatalog?.contextLabel,
			)
		: { title: previewCatalog?.name ?? "Model Intelligence", contextTag: previewCatalog?.contextLabel };
	const headerMaker = previewRow?.maker ?? previewCatalog?.maker ?? "other";
	const headerCompany = previewCatalog?.company ?? makerCompanyName(headerMaker) ?? previewRow?.providerName ?? "";
	const headerModelId = previewRow?.model.id ?? previewCatalog?.familyId ?? "";
	const showHeaderModelId = Boolean(headerModelId) && (headerModelId !== headerClean.title || !headerClean.contextTag);
	const headerViaGateway =
		previewRow && headerCompany && previewRow.providerName.toLowerCase() !== headerCompany.toLowerCase()
			? previewRow.providerName
			: undefined;
	const tierTag = previewMetrics ? TIER_META[previewMetrics.tier].tag : "";
	const inlineTierOptions: readonly ServiceTier[] =
		previewCatalog && previewCatalog.tiers.length > 1 ? previewCatalog.tiers : SERVICE_TIERS;

	const panelContent = (
		<div
			onMouseMove={handlePopoverMouseMove}
			onMouseEnter={onPopoverMouseEnter}
			onMouseLeave={onPopoverMouseLeave}
			onClick={() => {
				if (axisMenuOpen) setAxisMenuOpen(false);
				if (compareMenuOpen) setCompareMenuOpen(false);
			}}
			className={cx(
				"flex overflow-hidden text-[12px]",
				lockSplitGeometry
					? "h-[min(468px,calc(100vh-120px))] flex-row"
					: "flex-col",
			)}
			data-model-intelligence-panel=""
			data-picker-layout={showRightPane ? "split" : "single"}
			data-locked-geometry={lockSplitGeometry ? "true" : undefined}
		>
			{/* Primary Model List Pane */}
			<div
				className={cx(
					"flex min-h-0 flex-col bg-float",
					lockSplitGeometry ? "w-[min(296px,100%)] shrink-0" : "w-full",
					showRightPane && "border-r border-line",
				)}
			>
				{/* Clean Borderless Search Header */}
				<div className="flex h-[38px] shrink-0 items-center gap-2 border-b border-line px-3">
					<SearchGlyph />
					<input
						ref={searchInputRef}
						type="search"
						autoFocus={!openedByHover}
						value={query}
						onChange={(event) => {
							setQuery(event.target.value);
							setHighlightedIndex(0);
						}}
						onKeyDown={handleSearchKeyDown}
						placeholder="Search models…"
						aria-label="Search models"
						role="combobox"
						aria-expanded="true"
						aria-controls={listId}
						aria-activedescendant={activeIndex >= 0 ? `${listId}-opt-${activeIndex}` : undefined}
						data-model-picker-search=""
						className="h-full min-w-0 flex-1 border-0 bg-transparent text-[13px] text-ink outline-none placeholder:text-subtle"
					/>
					{hasBenchmarkData && (
						<button
							type="button"
							onClick={(event) => {
								event.stopPropagation();
								setShowBenchmarks((prev) => !prev);
							}}
							aria-pressed={showBenchmarks}
							aria-label={showBenchmarks ? "Hide benchmarks" : "Show benchmarks"}
							title={showBenchmarks ? "Hide benchmarks" : "Show benchmarks"}
							data-model-benchmarks-toggle=""
							className={cx(
								"inline-flex h-[24px] shrink-0 items-center gap-1 rounded-[6px] px-1.5 text-[11px] font-medium transition-colors",
								showBenchmarks ? "bg-soft text-ink" : "text-subtle hover:bg-hover hover:text-ink",
							)}
						>
							<BenchmarksGlyph />
							{!showRightPane && <span>Benchmarks</span>}
						</button>
					)}
					{!showRightPane && (
						<button
							type="button"
							onClick={() => closePopover(true)}
							aria-label="Close Model Picker"
							data-model-picker-close=""
							className="flex size-6 shrink-0 items-center justify-center rounded-[6px] text-[12px] text-subtle transition-colors hover:bg-hover hover:text-ink"
						>
							✕
						</button>
					)}
				</div>

				{/* Scrollable Borderless Model Rows */}
				<div
					ref={listRef}
					id={listId}
					role="listbox"
					aria-label="Models"
					onMouseLeave={clearHoverIntent}
					className={cx(
						"no-scrollbar min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5",
						!lockSplitGeometry && "max-h-[340px]",
					)}
					data-model-picker-list=""
				>
					{!hasAnyCatalogMatches && (
						<div className="px-3 py-5 text-center text-[12px] text-subtle" data-model-picker-empty="">
							{providers.length === 0 ? "No provider models loaded." : "No matching models."}
						</div>
					)}

					{!isSearching &&
						sections.configuredGroups.length === 0 &&
						sections.favoriteRows.length === 0 &&
						sections.recentRows.length === 0 && (
							<div className="mb-1.5 rounded-[8px] bg-soft px-3 py-2.5" data-model-picker-unconfigured-cta="">
								<div className="text-[12px] font-medium text-ink">No model providers configured</div>
								<p className="mt-0.5 text-[11px] leading-snug text-muted">
									Configure your Magpie gateway once in Settings to sync models across all nodes, or sign in to a direct provider.
								</p>
								{canManageProviders && onConnectProvider && (
									<button
										type="button"
										data-model-configure-magpie=""
										onClick={() => {
											closePopover(false);
											onConnectProvider("magpie");
										}}
										className="mt-2 inline-flex h-[28px] items-center rounded-[6px] bg-ink px-2.5 text-[12px] font-medium text-page transition-opacity hover:opacity-90"
									>
										Configure Magpie &amp; Models →
									</button>
								)}
							</div>
						)}

					{sections.favoriteRows.length > 0 && (
						<div className="mb-1 space-y-0.5" data-model-section="favorites">
							<div className="px-2.5 pt-1.5 pb-0.5 text-[11px] font-medium text-subtle">Favorites</div>
							{sections.favoriteRows.map((row) => renderRow(row, true))}
						</div>
					)}

					{sections.recentRows.length > 0 && (
						<div className="mb-1 space-y-0.5" data-model-section="recent">
							<div className="px-2.5 pt-1.5 pb-0.5 text-[11px] font-medium text-subtle">Recent</div>
							{sections.recentRows.map((row) => renderRow(row, true))}
						</div>
					)}

					{sections.configuredGroups.map(({ provider: entry, rows, overflowRows }) => {
						const moreOpen = expandedProviders.has(entry.providerId);
						return (
							<div key={entry.providerId} className="space-y-0.5" data-model-section={`provider:${entry.providerId}`}>
								{showProviderGroupHeaders && (
									<div className="px-2.5 pt-2 pb-0.5 text-[11px] font-medium text-subtle">{entry.name}</div>
								)}
								{rows.map((row) => renderRow(row, false))}
								{overflowRows.length > 0 && (
									<Collapsible
										open={moreOpen}
										onOpenChange={(nextOpen) => {
											setExpandedProviders((prev) => {
												const next = new Set(prev);
												if (nextOpen) next.add(entry.providerId);
												else next.delete(entry.providerId);
												return next;
											});
										}}
										className="mt-1 border-t border-line pt-1"
										data-provider-more={entry.providerId}
									>
										<CollapsibleTrigger
											type="button"
											data-provider-more-toggle={entry.providerId}
											className="flex h-[28px] w-full items-center gap-1.5 rounded-[6px] px-2.5 text-left text-[11px] font-medium text-subtle transition-colors hover:bg-hover hover:text-muted"
										>
											<SideChevronGlyph open={moreOpen} />
											<span className="truncate">All {entry.name} models</span>
											<span className="ml-auto font-mono font-normal text-subtle tnum">+{overflowRows.length}</span>
										</CollapsibleTrigger>
										<CollapsiblePanel className="mt-0.5 space-y-0.5">
											{overflowRows.map((row) => renderRow(row, false))}
										</CollapsiblePanel>
									</Collapsible>
								)}
							</div>
						);
					})}

					{sections.unconfiguredGroups.length > 0 && (
						<Collapsible
							open={effectiveUnconfiguredOpen}
							onOpenChange={setUnconfiguredOpen}
							className="mt-1.5 border-t border-line pt-1.5"
							data-model-section="unconfigured"
						>
							<CollapsibleTrigger
								type="button"
								data-unconfigured-toggle=""
								className="flex h-[28px] w-full items-center gap-1.5 rounded-[6px] px-2.5 text-left text-[11px] font-medium text-subtle transition-colors hover:bg-hover hover:text-muted"
							>
								<SideChevronGlyph open={effectiveUnconfiguredOpen} />
								<span>Unconfigured providers</span>
								<span className="ml-auto font-mono font-normal text-subtle tnum">{totalUnconfiguredModels}</span>
							</CollapsibleTrigger>
							<CollapsiblePanel className="mt-0.5 space-y-1">
								{sections.unconfiguredGroups.map(({ provider: entry, rows }) => (
									<div key={entry.providerId} data-unconfigured-provider={entry.providerId}>
										<div className="flex items-center justify-between px-2.5 pt-1.5 pb-0.5 text-[11px] text-subtle">
											<span className="truncate font-medium">{entry.name}</span>
											{canManageProviders && (
												<button
													type="button"
													data-connect-provider={entry.providerId}
													onClick={() => {
														closePopover(false);
														onConnectProvider?.(entry.providerId);
													}}
													className="rounded-[4px] px-1.5 py-0.5 text-[11px] font-medium text-ink transition-colors hover:bg-hover"
												>
													Connect
												</button>
											)}
										</div>
										{rows.map((row) => renderRow(row, false))}
									</div>
								))}
							</CollapsiblePanel>
						</Collapsible>
					)}
				</div>

				{/* Compact Service Tier Row in Single-Column Mode when model supports multiple tiers or a non-standard tier is active */}
				{!showRightPane && onChangeServiceTier && ((previewCatalog && previewCatalog.tiers.length > 1) || serviceTier !== "standard") && (
					<div className="flex shrink-0 items-center justify-between gap-2 border-t border-line px-3 py-1.5" data-mc-tier-switch="">
						<span className="text-[11px] text-subtle">Tier</span>
						<div className="inline-flex items-center gap-0.5 rounded-[6px] bg-soft p-0.5 text-[11px]">
							{inlineTierOptions.map((t) => {
								const sel = t === effectivePreviewTier;
								const activeCol =
									t === "fast" ? "var(--color-yellow)" : t === "flex" ? "var(--color-green)" : "var(--color-ink)";
								return (
									<button
										key={t}
										type="button"
										data-switch-tier={t}
										aria-pressed={sel}
										onClick={(event) => {
											event.stopPropagation();
											setPreviewTier(t);
											onChangeServiceTier(t);
										}}
										className={cx(
											"inline-flex h-[22px] items-center gap-1 rounded-[4px] px-2 leading-none whitespace-nowrap transition-colors",
											sel ? "bg-raised font-medium" : "text-subtle hover:text-ink",
										)}
										style={sel ? { color: activeCol } : undefined}
									>
										<ServiceTierIcon tier={t} size={11} />
										<span>{TIER_META[t].name}</span>
									</button>
								);
							})}
						</div>
					</div>
				)}

				{/* Quiet Flat Hairline Footer: Connect provider & Custom model ID */}
				<div className="shrink-0 border-t border-line px-2.5 py-1.5" data-model-picker-footer="">
					<div className="flex items-center justify-between gap-2">
						{canManageProviders && onConnectProvider ? (
							<button
								type="button"
								data-model-connect-provider=""
								onClick={() => {
									closePopover(false);
									onConnectProvider();
								}}
								className="rounded-[6px] px-2 py-1 text-[11px] font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
							>
								Connect provider…
							</button>
						) : (
							<span />
						)}
						<button
							type="button"
							data-model-custom-toggle=""
							aria-expanded={showCustomForm}
							onClick={() => {
								setShowCustomForm((prev) => !prev);
								setCustomError(undefined);
							}}
							className="rounded-[6px] px-2 py-1 text-[11px] text-subtle transition-colors hover:bg-hover hover:text-ink"
						>
							Custom model ID…
						</button>
					</div>

					{showCustomForm && (
						<form onSubmit={handleCustomSubmit} className="mt-2 space-y-1.5 border-t border-line pt-2" data-model-custom-form="">
							<div className="grid grid-cols-2 gap-1.5">
								<Input
									value={customProvider}
									onChange={(event) => setCustomProvider(event.target.value)}
									placeholder="provider"
									aria-label="Custom provider"
									data-custom-provider-input=""
								/>
								<Input
									value={customModelId}
									onChange={(event) => setCustomModelId(event.target.value)}
									placeholder="model id"
									aria-label="Custom model ID"
									data-custom-model-input=""
								/>
							</div>
							{customError && (
								<p role="alert" className="text-[11px] text-red">
									{customError}
								</p>
							)}
							<div className="flex justify-end gap-1.5">
								<Button
									type="button"
									variant="ghost"
									size="sm"
									onClick={() => {
										setShowCustomForm(false);
										setCustomError(undefined);
									}}
								>
									Cancel
								</Button>
								<Button type="submit" size="sm" data-custom-model-submit="">
									Use model
								</Button>
							</div>
						</form>
					)}
				</div>
			</div>

			{/* Progressive Right Pane: Model Intelligence & Benchmark Card (ONLY when catalog data exists!) */}
			{showRightPane && previewCatalog && (
				<div
					ref={rightPaneRef}
					onMouseEnter={() => {
						clearHoverIntent();
						lastHoverPointerRef.current = null;
					}}
					className="flex min-h-0 min-w-0 flex-1 flex-col bg-float p-4"
					data-model-right-pane=""
				>
					{/* Clean Header Lockup */}
					<div className="flex h-[46px] shrink-0 items-start justify-between gap-3">
						<button
							type="button"
							disabled={!previewRow}
							onClick={() => {
								if (!previewRow) return;
								commitSelection(previewRow.providerId, previewRow.model.id, { tier: effectivePreviewTier });
							}}
							title="Click to select this model"
							data-mc-header-select=""
							className="-mt-0.5 -ml-1.5 flex min-w-0 items-center gap-3 rounded-[8px] px-1.5 py-1 text-left transition-colors hover:bg-hover disabled:pointer-events-none"
						>
							<div className="flex size-8 shrink-0 items-center justify-center rounded-[8px] bg-soft text-ink">
								<MakerLogo maker={headerMaker} size={18} />
							</div>
							<div className="min-w-0">
								<div className="flex items-baseline gap-x-2 whitespace-nowrap">
									<h3 className="hud-model-title truncate text-[16px] leading-tight font-semibold text-ink" data-mc-name="">
										{headerClean.title}
									</h3>
									{headerCompany && (
										<span className="inline-flex shrink-0 items-center gap-1 text-[12px] leading-none text-subtle" data-mc-company="">
											<span>by</span>
											<span className="inline-flex items-center gap-1 font-medium text-muted">
												<CompanyLogo company={headerCompany} size={11} />
												<span>{headerCompany}</span>
											</span>
										</span>
									)}
								</div>
								<div className="mt-1 flex items-center gap-x-3 text-[11px] whitespace-nowrap text-subtle" data-mc-meta="">
									{previewCatalog.released && <span>Released {previewCatalog.released}</span>}
									{headerClean.contextTag && <span>{headerClean.contextTag} context</span>}
									{headerViaGateway && <span>via {headerViaGateway}</span>}
									{showHeaderModelId && <span className="truncate font-mono text-[11px] opacity-80">{headerModelId}</span>}
								</div>
							</div>
						</button>

						<button
							type="button"
							onClick={() => closePopover(true)}
							aria-label="Close Model Picker"
							data-model-picker-close=""
							className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-[6px] text-[12px] text-subtle transition-colors hover:bg-hover hover:text-ink"
						>
							✕
						</button>
					</div>

					{/* Flat Hairline Pricing Strip */}
					{previewMetrics && (
						<div
							className="mt-2.5 flex h-[28px] shrink-0 flex-nowrap items-center justify-between gap-2 border-b border-line pb-2.5 whitespace-nowrap tnum"
							data-mc-pricing-strip=""
						>
							<div className="flex min-w-0 flex-nowrap items-baseline gap-x-2.5">
								<span className="inline-flex items-baseline gap-1">
									<span className="text-[11px] text-subtle">Input</span>
									<strong className="text-[12px] font-semibold text-ink" data-mc-price-in="">
										{fmtPrice(previewMetrics.priceIn)}
									</strong>
								</span>
								<span className="inline-flex items-baseline gap-1">
									<span className="text-[11px] text-subtle">Output</span>
									<strong className="text-[12px] font-semibold text-ink" data-mc-price-out="">
										{fmtPrice(previewMetrics.priceOut)}
									</strong>
								</span>
								<span className="inline-flex items-baseline gap-1">
									<span className="text-[11px] text-subtle">Cached Read</span>
									<strong className="text-[12px] font-semibold text-green" data-mc-price-cache-read="">
										{fmtPrice(previewMetrics.priceCacheRead)}
									</strong>
								</span>
								{previewMetrics.priceCacheWrite != null && (
									<span className="inline-flex items-baseline gap-1" data-mc-cache-write="">
										<span className="text-[11px] text-subtle">Cached Write</span>
										<strong className="text-[12px] font-semibold text-ink" data-mc-price-cache-write="">
											{fmtPrice(previewMetrics.priceCacheWrite)}
										</strong>
									</span>
								)}
							</div>
							<div className="flex shrink-0 items-center gap-1.5 text-[11px] text-subtle">
								{tierTag && (
									<span
										data-mc-tier-mult=""
										className={cx(
											"rounded-[4px] px-1.5 py-px text-[11px] font-medium",
											effectivePreviewTier === "fast" ? "bg-yellow-soft text-yellow" : "bg-green-soft text-green",
										)}
									>
										{tierTag}
									</span>
								)}
								<span>/ 1M</span>
							</div>
						</div>
					)}

					{/* Borderless Toolbar + Scatter Chart */}
					<div className="mt-3 flex min-h-0 flex-1 flex-col">
						<div className="relative mb-2.5 flex h-[28px] shrink-0 flex-nowrap items-center justify-between gap-1.5 whitespace-nowrap">
							<div className="flex min-w-0 flex-nowrap items-center gap-1.5">
								{/* Axis Dropdown */}
								<div className="relative shrink-0">
									<button
										type="button"
										onClick={(event) => {
											event.stopPropagation();
											setCompareMenuOpen(false);
											setAxisMenuOpen((open) => !open);
										}}
										data-axis-dropdown-btn=""
										className="inline-flex h-[26px] items-center gap-1 rounded-[6px] bg-soft px-2 text-[11px] font-medium whitespace-nowrap text-ink transition-colors hover:bg-hover"
									>
										<span>{AXIS_LABELS[chartMode]}</span>
										<ChevronGlyph />
									</button>
									{axisMenuOpen && (
										<div
											onClick={(event) => event.stopPropagation()}
											data-axis-dropdown-menu=""
											className="surface-popover absolute top-[calc(100%+4px)] left-0 z-40 min-w-[148px] rounded-[10px] border border-menu-line bg-float p-1 text-[12px] shadow-[var(--shadow-popover,var(--shadow-float))]"
										>
											{(["cost", "speed"] as const).map((mode) => (
												<button
													key={mode}
													type="button"
													data-axis-opt={mode}
													onClick={() => {
														setChartMode(mode);
														setAxisMenuOpen(false);
													}}
													className="flex w-full items-center justify-between rounded-[6px] px-2 py-1.5 text-left text-ink transition-colors hover:bg-hover"
												>
													<span>{AXIS_LABELS[mode]}</span>
													{chartMode === mode && <span className="text-[11px] text-green">✓</span>}
												</button>
											))}
										</div>
									)}
								</div>

								{/* Service Tier Segmented Switch */}
								{previewCatalog.tiers.length > 1 && (
									<div
										data-mc-tier-switch=""
										title="Service tier (switching resets prompt cache)"
										className="inline-flex h-[26px] shrink-0 items-center gap-0.5 rounded-[6px] bg-soft p-0.5 text-[11px]"
									>
										{previewCatalog.tiers.map((t) => {
											const sel = t === effectivePreviewTier;
											const activeCol =
												t === "fast" ? "var(--color-yellow)" : t === "flex" ? "var(--color-green)" : "var(--color-ink)";
											return (
												<button
													key={t}
													type="button"
													data-switch-tier={t}
													aria-pressed={sel}
													onClick={(event) => {
														event.stopPropagation();
														setPreviewTier(t);
														if (previewRow && formatModelKey(previewRow.providerId, previewRow.model.id) === activeEquippedKey) {
															onChangeServiceTier?.(t);
														}
													}}
													className={cx(
														"inline-flex h-full items-center gap-1 rounded-[4px] px-2 leading-none whitespace-nowrap transition-colors",
														sel ? "bg-raised font-medium" : "text-subtle hover:text-ink",
													)}
													style={sel ? { color: activeCol } : undefined}
												>
													<ServiceTierIcon tier={t} size={11} />
													<span>{TIER_META[t].name}</span>
												</button>
											);
										})}
									</div>
								)}
							</div>

							{/* Right Controls: Strictly Conditional Pareto Toggle + Compare Dropdown */}
							<div className="flex shrink-0 items-center gap-1.5">
								{isComparing && (
									<button
										type="button"
										data-pareto-toggle=""
										aria-pressed={effectiveShowPareto}
										onClick={(event) => {
											event.stopPropagation();
											setAxisMenuOpen(false);
											setCompareMenuOpen(false);
											setShowPareto((prev) => !prev);
										}}
										title="Highlight Pareto frontier and fade dominated points"
										className={cx(
											"inline-flex h-[26px] items-center gap-1 rounded-[6px] px-2 text-[11px] whitespace-nowrap transition-colors",
											effectiveShowPareto
												? "bg-hover font-semibold text-ink"
												: "bg-soft font-normal text-muted hover:bg-hover hover:text-ink",
										)}
									>
										<ParetoIcon size={11} />
										<span>Pareto</span>
									</button>
								)}

								{comparePeers.length > 0 && (
									<div className="relative">
										<button
											type="button"
											data-compare-dropdown-btn=""
											onClick={(event) => {
												event.stopPropagation();
												setAxisMenuOpen(false);
												setCompareMenuOpen((open) => !open);
											}}
											className="inline-flex h-[26px] items-center gap-1 rounded-[6px] bg-soft px-2 text-[11px] whitespace-nowrap text-muted transition-colors hover:bg-hover hover:text-ink"
										>
											<CompareIcon size={11} />
											<span>{isComparing ? `Compare (${activeComparedModels.length})` : "Compare"}</span>
											<ChevronGlyph />
										</button>

										{compareMenuOpen && (
											<div
												onClick={(event) => event.stopPropagation()}
												data-compare-dropdown-menu=""
												className="surface-popover no-scrollbar absolute top-[calc(100%+4px)] right-0 z-40 max-h-[250px] w-[228px] overflow-y-auto rounded-[10px] border border-menu-line bg-float p-1 text-[12px] shadow-[var(--shadow-popover,var(--shadow-float))]"
											>
												<div className="mb-1 flex items-center justify-between border-b border-line px-2 py-1 text-[11px] text-subtle">
													<span>Models</span>
													<span className="flex items-center gap-2">
														<button
															type="button"
															data-compare-all=""
															onClick={() => setComparedIds(comparePeers.map((m) => m.familyId))}
															className="text-muted hover:text-ink"
														>
															All
														</button>
														<button
															type="button"
															data-compare-clear=""
															onClick={() => {
																setComparedIds([]);
																setShowPareto(false);
															}}
															className="text-muted hover:text-ink"
														>
															Clear
														</button>
													</span>
												</div>

												{comparePeers.map((peer) => {
													const checked = comparedIds.includes(peer.familyId);
													const peerColor = makerColorVar(peer.maker);
													return (
														<button
															key={peer.familyId}
															type="button"
															data-compare-opt={peer.familyId}
															onClick={() => {
																setComparedIds((prev) =>
																	prev.includes(peer.familyId)
																		? prev.filter((id) => id !== peer.familyId)
																		: [...prev.filter((id) => id !== previewCatalog.familyId), peer.familyId],
																);
															}}
															className="flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left transition-colors hover:bg-hover"
														>
															<span
																className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-[4px] text-[11px] leading-none"
																style={{
																	border: `1px solid ${checked ? peerColor : "var(--color-line-strong)"}`,
																	background: checked ? peerColor : "transparent",
																	color: "var(--color-page)",
																}}
															>
																{checked ? "✓" : ""}
															</span>
															<MakerLogo maker={peer.maker} size={13} />
															<span
																className="min-w-0 flex-1 truncate text-[12px]"
																style={{ color: checked ? "var(--color-ink)" : "var(--color-muted)" }}
															>
																{peer.short}
															</span>
															<span className="inline-flex h-[20px] min-w-[26px] shrink-0 items-center justify-center rounded-[4px] bg-soft px-1.5 font-mono text-[11px] font-medium text-muted tnum">
																{peer.scoreByEffort.max}
															</span>
														</button>
													);
												})}
											</div>
										)}
									</div>
								)}
							</div>
						</div>

						<ModelCatalogChart
							model={previewCatalog}
							tier={effectivePreviewTier}
							comparedModels={activeComparedModels}
							chartMode={chartMode}
							showPareto={effectiveShowPareto}
							equipped={{
								...(equippedCatalog ? { familyId: equippedCatalog.familyId } : {}),
								tier: serviceTier,
								effort: activeEffort,
							}}
							equippedModel={equippedCatalog}
							onSelectPoint={handleSelectChartPoint}
						/>
					</div>
				</div>
			)}
		</div>
	);

	if (position === "inline-hud") {
		if (!isOpen) return null;
		return (
			<div
				role="dialog"
				aria-label="Model Picker"
				data-model-picker-popover=""
				className={cx(
					"surface-popover hud-pop absolute bottom-[calc(100%+10px)] left-0 z-30 overflow-hidden rounded-[14px] border border-menu-line bg-float shadow-[var(--shadow-popover,var(--shadow-float))]",
					showRightPane
						? "w-[min(768px,100%)]"
						: lockSplitGeometry
							? "w-[min(296px,100%)]"
							: "w-[min(356px,100%)]",
					className,
				)}
			>
				{panelContent}
			</div>
		);
	}

	return (
		<div className={cx("relative inline-flex", className)}>
			{renderTrigger && (
				<button
					ref={triggerRef}
					type="button"
					disabled={disabled}
					aria-haspopup="dialog"
					aria-expanded={isOpen}
					aria-label={hasSelection ? `Model: ${cleanTrigger.title}` : "Select model"}
					data-model-picker-trigger=""
					data-tip="Switch model"
					data-tip-keys="⌘⇧M"
					onClick={() => setOpen(!isOpen)}
					className={cx(
						"inline-flex h-[28px] max-w-[248px] items-center gap-1.5 rounded-[6px] px-2 text-[13px] transition-colors duration-[120ms] outline-none select-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-45",
						hasSelection ? "font-medium text-ink" : "text-muted hover:text-ink",
					)}
				>
					{modelId && <MakerLogo maker={triggerMaker} size={14} />}
					<span className="min-w-0 truncate">{cleanTrigger.title}</span>
					{cleanTrigger.extractedContext && (
						<span className="shrink-0 font-mono text-[11px] font-normal text-subtle tnum">
							{cleanTrigger.extractedContext}
						</span>
					)}
					<ChevronGlyph className={cx("transition-transform duration-100", isOpen && "rotate-180")} />
				</button>
			)}

			{isOpen && (
				<Popover
					open
					modal={false}
					onOpenChange={(next, details) => {
						if (next) return;
						const anchorEl = anchor ?? triggerRef.current;
						if (details.reason === "outside-press" && anchorEl?.contains(details.event.target as Node)) return;
						setOpen(false);
					}}
				>
					<PopoverContent
						anchor={anchor ?? triggerRef.current}
						side={side}
						align={align}
						sideOffset={6}
						initialFocus={openedByHover ? false : searchInputRef}
						finalFocus={false}
						onKeyDown={(event) => {
							if (event.key === "Escape") {
								event.preventDefault();
								event.stopPropagation();
								closePopover(true);
							}
						}}
						className={cx(
							"surface-popover menu-in max-w-[calc(100vw-16px)] overflow-hidden rounded-[14px] border border-menu-line bg-float p-0 shadow-[var(--shadow-popover,var(--shadow-float))]",
							showRightPane
								? "w-[min(768px,calc(100vw-24px))]"
								: lockSplitGeometry
									? "w-[min(296px,calc(100vw-24px))]"
									: "w-[min(356px,calc(100vw-24px))]",
						)}
						data-model-picker-popover=""
					>
						{panelContent}
					</PopoverContent>
				</Popover>
			)}
		</div>
	);
}
