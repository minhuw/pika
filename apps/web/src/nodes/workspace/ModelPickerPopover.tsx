import { ChartColumn, ChevronDown, ChevronRight, Search, Sparkle, Star } from "lucide-react";
import {
	type FormEvent,
	type MouseEvent as ReactMouseEvent,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { uiIcon } from "../../components/icons";
import { cn } from "../../components/ui";
import { Button, IconButton } from "../../components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../components/ui/collapsible";
import { Combobox, ComboboxGroup, ComboboxGroupLabel, ComboboxInput, ComboboxItem, ComboboxList } from "../../components/ui/combobox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../components/ui/dropdown-menu";
import { Input } from "../../components/ui/input";
import { Popover, PopoverContent } from "../../components/ui/popover";
import { PortalContainer } from "../../components/ui/portal";
import { Pressable } from "../../components/ui/pressable";
import { SegmentedControl, SegmentedControlItem } from "../../components/ui/segmented-control";
import type { NodesClient } from "../client";
import { resolveModelQuota } from "../client/magpie-quota";
import type { AgentThinkingLevel, MagpieQuotaReport } from "../contract";
import { useOptionalWorkspaceRuntime } from "../runtime";
import { type ChartMode, type EquippedLoadoutRef, ModelCatalogChart } from "./hud/ModelCatalogChart";
import { type ModelCatalogEntry, matchCatalogEntry, modelMetrics, useModelCatalog } from "./hud/modelCatalogClient";
import {
	CompanyLogo,
	CompareIcon,
	GreenCheckIcon,
	inferMaker,
	MakerLogo,
	makerColorVar,
	makerCompanyName,
	ParetoIcon,
	ServiceTierIcon,
} from "./hud/modelIcons";
import {
	isPointerAimingAtRightPane,
	type PointerSample,
	pushPointerSample,
	SAFE_TRIANGLE_AIM_DWELL_MS,
	SAFE_TRIANGLE_SCAN_DWELL_MS,
} from "./hud/safeTriangle";
import { type ChartEffort, fmtPrice, SERVICE_TIERS, type ServiceTier, TIER_META, thinkingToChartEffort } from "./hud/types";
import {
	findModelMetadata,
	formatContextWindow,
	formatModelKey,
	type HarnessModelOption,
	type HarnessModelProvider,
	loadModelPreferences,
	type ModelPreferences,
	parseModelKey,
	recordRecentModel,
	saveLastSelection,
	toggleFavoriteModel,
} from "./modelPreferences";

export type { HarnessModelOption, HarnessModelProvider } from "./modelPreferences";

export interface CleanedModelLabel {
	title: string;
	contextTag?: string;
	extractedContext?: string;
}

const CONTEXT_SUFFIX_PATTERNS = [
	/^(.*?)\s*@\s*(\d+(?:\.\d+)?\s*[kKmM])(?:\s*(?:ctx|context|tokens?))?\s*$/i,
	/^(.*?)\s*\(\s*(\d+(?:\.\d+)?\s*[kKmM])(?:\s*(?:ctx|context|tokens?))?\s*\)\s*$/i,
] as const;

function normalizeContextToken(raw: string): string {
	const compact = raw.trim().replace(/\s+/g, "");
	const match = /^(\d+(?:\.\d+)?)([kKmM])$/.exec(compact);
	return match ? `${match[1]}${match[2]!.toLowerCase() === "m" ? "M" : "k"}` : compact;
}

function splitNoisyContextSuffix(input: string): { base: string; extractedContext?: string } {
	const trimmed = input.trim();
	if (!trimmed) return { base: "" };
	for (const pattern of CONTEXT_SUFFIX_PATTERNS) {
		const m = pattern.exec(trimmed);
		if (m?.[1]?.trim() && m[2]) return { base: m[1].trim(), extractedContext: normalizeContextToken(m[2]) };
	}
	return { base: trimmed };
}

/** Splits noisy gateway labels like `"Grok 4.7 @ 500k"` into a clean title + compact context tag. */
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
	return { title, ...(contextTag ? { contextTag } : {}), ...(extractedContext ? { extractedContext } : {}) };
}

interface FlatModelRow {
	rowKey: string;
	canonicalKey: string;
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
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	onSelect: (provider: string, modelId: string, serviceTier?: ServiceTier, thinking?: AgentThinkingLevel) => void;
	thinking?: AgentThinkingLevel;
	serviceTier?: ServiceTier;
	onChangeServiceTier?: (tier: ServiceTier) => void;
	renderTrigger?: boolean;
	position?: "portal" | "inline-hud";
	anchor?: HTMLElement | null;
	openedByHover?: boolean;
	onPopoverMouseEnter?: () => void;
	onPopoverMouseLeave?: () => void;
	canManageProviders?: boolean;
	onConnectProvider?: (providerId?: string) => void;
	preferences?: ModelPreferences;
	onPreferencesChange?: (prefs: ModelPreferences) => void;
	/** Optional pre-fetched Magpie quota report (skips automatic node lookup when supplied). */
	magpieQuota?: MagpieQuotaReport | null;
	/** Optional node id to query for Magpie quota when `magpieQuota` is omitted. */
	nodeId?: string;
	/** Optional `NodesClient` override for Magpie quota lookup (defaults to workspace runtime client). */
	nodesClient?: NodesClient | null;
	/** Optional error message shown when model loading failed and no providers are available. */
	modelsError?: string;
	/** Optional retry callback paired with `modelsError`. */
	onRetryModels?: () => void;
	side?: "top" | "bottom";
	align?: "start" | "center" | "end";
	className?: string;
}

const AXIS_LABELS: Readonly<Record<ChartMode, string>> = { cost: "Score vs. Cost", speed: "Score vs. Speed" };
const CURATED_PROVIDER_THRESHOLD = 16;
const COLLAPSIBLE_TRIGGER_CLS =
	"flex h-7 w-full items-center gap-1.5 rounded-sm px-2.5 text-left text-meta font-medium text-subtle transition-colors hover:bg-hover hover:text-muted";
const PANEL_WIDTHS = {
	split: ["w-[min(768px,100%)]", "w-[min(768px,calc(100vw-24px))]"],
	locked: ["w-[min(296px,100%)]", "w-[min(296px,calc(100vw-24px))]"],
	single: ["w-[min(356px,100%)]", "w-[min(356px,calc(100vw-24px))]"],
} as const;

const isVariantSlug = (id: string) => id.includes("@") || id.includes(":") || /^(?:auto|group|workers-ai)\//i.test(id);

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
	const haystack =
		`${providerId} ${providerName} ${model.id} ${model.name ?? ""} ${providerId}/${model.id} ${catalog?.name ?? ""} ${catalog?.company ?? ""} ${catalog?.familyId ?? ""}`.toLowerCase();
	return tokens.every((token) => haystack.includes(token));
}

function curateProviderRows(allSorted: FlatModelRow[], activeEquippedKey: string): { rows: FlatModelRow[]; overflowRows: FlatModelRow[] } {
	const featured: FlatModelRow[] = [];
	const overflow: FlatModelRow[] = [];
	const seenFamilies = new Set<string>();
	const seenBare = new Set<string>();
	let extraClean = 0;

	for (const row of allSorted) {
		const isEq = row.canonicalKey === activeEquippedKey;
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
			seenBare.add(row.model.id.toLowerCase());
		} else {
			const lower = row.model.id.toLowerCase();
			if (featured.length < 10 && extraClean < 4 && !isVariantSlug(row.model.id) && !row.model.id.startsWith("~") && !seenBare.has(lower)) {
				seenBare.add(lower);
				extraClean++;
				featured.push(row);
			} else {
				overflow.push(row);
			}
		}
	}
	return { rows: featured, overflowRows: overflow };
}

function ChevronGlyph({ className }: { className?: string }) {
	return <ChevronDown {...uiIcon(14)} className={cn("shrink-0 opacity-65", className)} />;
}

function SideChevronGlyph({ open }: { open: boolean }) {
	return <ChevronRight {...uiIcon(14)} className={cn("shrink-0 text-subtle transition-transform duration-100", open && "rotate-90")} />;
}

function TierBadge({ tier }: { tier: ServiceTier }) {
	if (tier !== "fast" && tier !== "flex") return null;
	return (
		<span
			className={cn(
				"inline-flex shrink-0 items-center gap-0.5 rounded-xs px-1.5 py-px text-meta font-medium",
				tier === "fast" ? "bg-soft text-ink" : "bg-green-soft text-green",
			)}
		>
			<ServiceTierIcon tier={tier} size={14} />
			<span>{TIER_META[tier].name}</span>
		</span>
	);
}

function ClosePickerButton({ onClick, className }: { onClick: () => void; className?: string }) {
	return (
		<IconButton
			label="Close Model Picker"
			variant="ghost"
			size="icon-xs"
			onClick={onClick}
			data-model-picker-close=""
			className={cn("text-ui text-subtle hover:text-ink", className)}
		>
			✕
		</IconButton>
	);
}

function ServiceTierSwitch(props: {
	options: readonly ServiceTier[];
	value: ServiceTier;
	onSelect: (tier: ServiceTier) => void;
	buttonClass: string;
	className?: string;
	title?: string;
	dataAttr?: boolean;
}) {
	return (
		<SegmentedControl
			label={props.title ?? "Service tier"}
			title={props.title}
			value={props.value}
			onChange={props.onSelect}
			size="sm"
			variant="quiet"
			data-mc-tier-switch={props.dataAttr ? "" : undefined}
			className={props.className}
		>
			{props.options.map((t) => {
				const sel = t === props.value;
				const activeCol = t === "flex" ? "var(--color-green)" : "var(--color-ink)";
				return (
					<SegmentedControlItem
						key={t}
						value={t}
						data-switch-tier={t}
						aria-label={TIER_META[t].name}
						title={TIER_META[t].name}
						className={cn(props.buttonClass, sel && "font-medium")}
						style={sel ? { color: activeCol } : undefined}
					>
						<ServiceTierIcon tier={t} size={14} />
						<span>{TIER_META[t].name}</span>
					</SegmentedControlItem>
				);
			})}
		</SegmentedControl>
	);
}

/** Real-Data-First Adaptive Model Picker with progressive 2-pane Benchmark Intelligence card. */
export function ModelPickerPopover({
	providers,
	provider,
	modelId,
	disabled = false,
	open: controlledOpen,
	onOpenChange,
	onSelect,
	thinking,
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
	magpieQuota,
	nodeId,
	nodesClient,
	modelsError,
	onRetryModels,
	side = "top",
	align = "start",
	className,
}: ModelPickerPopoverProps) {
	const runtime = useOptionalWorkspaceRuntime();
	const effectiveNodesClient = nodesClient !== undefined ? nodesClient : (runtime?.client ?? null);
	const [localOpen, setLocalOpen] = useState(false);
	const isOpen = controlledOpen ?? localOpen;
	const [localPrefs, setLocalPrefs] = useState<ModelPreferences>(() => loadModelPreferences());
	const prefs = controlledPreferences ?? localPrefs;
	const catalog = useModelCatalog(isOpen);
	const [loadedQuota, setLoadedQuota] = useState<MagpieQuotaReport | undefined>(undefined);
	const hasConfiguredMagpie = useMemo(() => providers.some((p) => p.providerId === "magpie" && p.configured), [providers]);

	useEffect(() => {
		if (
			!isOpen ||
			magpieQuota !== undefined ||
			!hasConfiguredMagpie ||
			!effectiveNodesClient ||
			typeof effectiveNodesClient.fetchMagpieQuota !== "function" ||
			typeof effectiveNodesClient.hasCapability !== "function"
		) {
			return;
		}
		const targetNodeId = nodeId
			? effectiveNodesClient.hasCapability(nodeId, "magpie-quota")
				? nodeId
				: undefined
			: typeof effectiveNodesClient.getSnapshot === "function"
				? effectiveNodesClient
						.getSnapshot()
						.nodes.find((n) => n.link.kind === "ready" && effectiveNodesClient.hasCapability(n.info.id, "magpie-quota"))?.info.id
				: undefined;
		if (!targetNodeId) {
			setLoadedQuota(undefined);
			return;
		}
		const cached =
			typeof effectiveNodesClient.peekMagpieQuota === "function" ? effectiveNodesClient.peekMagpieQuota(targetNodeId) : undefined;
		if (cached) setLoadedQuota(cached);
		const controller = new AbortController();
		void effectiveNodesClient
			.fetchMagpieQuota(targetNodeId, { signal: controller.signal })
			.then((report) => {
				if (!controller.signal.aborted) setLoadedQuota(report);
			})
			.catch(() => {
				// Degrade silently in the picker when Magpie is unconfigured, offline, or N-1.
			});
		return () => controller.abort();
	}, [effectiveNodesClient, hasConfiguredMagpie, isOpen, magpieQuota, nodeId]);

	const effectiveQuota = magpieQuota !== undefined ? (magpieQuota ?? undefined) : loadedQuota;

	const [query, setQuery] = useState("");
	const [unconfiguredOpen, setUnconfiguredOpen] = useState(false);
	const [expandedProviders, setExpandedProviders] = useState<ReadonlySet<string>>(() => new Set());
	const [showCustomForm, setShowCustomForm] = useState(false);
	const [customProvider, setCustomProvider] = useState(provider ?? "");
	const [customModelId, setCustomModelId] = useState(modelId ?? "");
	const [customError, setCustomError] = useState<string>();

	const [showBenchmarks, setShowBenchmarks] = useState(true);
	const [previewKey, setPreviewKey] = useState<string | null>(null);
	const [previewTier, setPreviewTier] = useState<ServiceTier>(serviceTier);
	const [chartMode, setChartMode] = useState<ChartMode>("cost");
	const [comparedIds, setComparedIds] = useState<string[]>([]);
	const [showPareto, setShowPareto] = useState(false);
	const [panelEl, setPanelEl] = useState<HTMLDivElement | null>(null);

	const triggerRef = useRef<HTMLButtonElement>(null);
	const hudAnchorRef = useRef<HTMLDivElement>(null);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const rightPaneRef = useRef<HTMLDivElement>(null);
	const wasOpenRef = useRef(false);
	const mouseLocsRef = useRef<PointerSample[]>([]);
	const lastHoverPointerRef = useRef<{ x: number; y: number } | null>(null);
	const hoverIntentTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const pendingHoverKeyRef = useRef<string | null>(null);

	const clearHoverIntent = useCallback(() => {
		if (hoverIntentTimerRef.current !== null) {
			clearTimeout(hoverIntentTimerRef.current);
			hoverIntentTimerRef.current = null;
		}
		pendingHoverKeyRef.current = null;
	}, []);
	useEffect(() => clearHoverIntent, [clearHoverIntent]);

	const setOpen = useCallback(
		(next: boolean) => {
			if (!next) {
				clearHoverIntent();
				lastHoverPointerRef.current = null;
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

	useEffect(() => setPreviewTier(serviceTier), [serviceTier]);

	useEffect(() => {
		const justOpened = isOpen && !wasOpenRef.current;
		wasOpenRef.current = isOpen;
		if (!justOpened) return;
		if (controlledPreferences === undefined) setLocalPrefs(loadModelPreferences());
		setQuery("");
		setExpandedProviders(new Set());
		setShowCustomForm(false);
		setCustomProvider(provider ?? "");
		setCustomModelId(modelId ?? "");
		setCustomError(undefined);
		setPreviewKey(activeEquippedKey || null);
		setPreviewTier(serviceTier);
		if (!openedByHover) searchInputRef.current?.focus();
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
				canonicalKey: formatModelKey(providerId, model.id),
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
		const resolveKey = (key: string) => {
			const parsed = parseModelKey(key);
			if (!parsed) return undefined;
			const meta = findModelMetadata(providers, parsed.provider, parsed.modelId);
			return meta
				? {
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
					}
				: {
						providerId: parsed.provider,
						providerName: parsed.provider,
						configured: true,
						model: { id: parsed.modelId, name: parsed.modelId },
					};
		};

		const favoriteRows: FlatModelRow[] = [];
		for (const key of prefs.favorites) {
			const r = resolveKey(key);
			if (!r) continue;
			if (!matchesSearch(tokens, r.providerId, r.providerName, r.model, matchCatalogEntry(catalog.models, r.providerId, r.model.id)))
				continue;
			favoriteRows.push(makeRow("favorites", "fav", r.providerId, r.providerName, r.configured, r.model));
		}

		const recentRows: FlatModelRow[] = [];
		if (!isSearching) {
			for (const key of prefs.recents) {
				if (favoriteSet.has(key)) continue;
				const r = resolveKey(key);
				if (r) recentRows.push(makeRow("recent", "recent", r.providerId, r.providerName, r.configured, r.model));
			}
		}

		const pinnedKeys = new Set<string>();
		const pinnedProviderFamilies = new Set<string>();
		for (const row of favoriteRows) {
			pinnedKeys.add(row.canonicalKey);
			if (row.catalog) pinnedProviderFamilies.add(`${row.providerId}\0${row.catalog.familyId}`);
		}
		for (const row of recentRows) {
			pinnedKeys.add(row.canonicalKey);
			if (row.catalog) pinnedProviderFamilies.add(`${row.providerId}\0${row.catalog.familyId}`);
		}

		const configuredGroups: Array<{ provider: HarnessModelProvider; rows: FlatModelRow[]; overflowRows: FlatModelRow[] }> = [];
		const unconfiguredGroups: Array<{ provider: HarnessModelProvider; rows: FlatModelRow[] }> = [];

		for (const entry of providers) {
			const matching = entry.models.filter((m) => {
				const key = formatModelKey(entry.providerId, m.id);
				if (pinnedKeys.has(key)) return false;
				return matchesSearch(tokens, entry.providerId, entry.name, m, matchCatalogEntry(catalog.models, entry.providerId, m.id));
			});
			if (matching.length === 0) continue;
			const indexed = matching.map((m, originalIndex) => ({
				originalIndex,
				row: makeRow(
					entry.configured ? "configured" : "unconfigured",
					entry.configured ? "cfg" : "uncfg",
					entry.providerId,
					entry.name,
					entry.configured,
					m,
				),
			}));

			if (!entry.configured) {
				unconfiguredGroups.push({ provider: entry, rows: indexed.map((i) => i.row) });
				continue;
			}
			indexed.sort((a, b) => {
				const scoreDiff = (b.row.catalog?.scoreByEffort.max ?? -1) - (a.row.catalog?.scoreByEffort.max ?? -1);
				if (scoreDiff !== 0) return scoreDiff;
				if (a.row.catalog && b.row.catalog) {
					const eqDiff = (a.row.canonicalKey === activeEquippedKey ? 0 : 1) - (b.row.canonicalKey === activeEquippedKey ? 0 : 1);
					if (eqDiff !== 0) return eqDiff;
					const cleanDiff =
						modelIdCleanliness(a.row.model.id, a.row.catalog.familyId) - modelIdCleanliness(b.row.model.id, b.row.catalog.familyId);
					if (cleanDiff !== 0) return cleanDiff;
				} else if (isSearching) {
					const varDiff = (isVariantSlug(a.row.model.id) ? 1 : 0) - (isVariantSlug(b.row.model.id) ? 1 : 0);
					if (varDiff !== 0) return varDiff;
				}
				return a.originalIndex - b.originalIndex;
			});
			const allSorted = indexed.map((i) => i.row);
			if (!isSearching && allSorted.length > CURATED_PROVIDER_THRESHOLD) {
				const curated = curateProviderRows(allSorted, activeEquippedKey);
				const rows: FlatModelRow[] = [];
				const overflowRows: FlatModelRow[] = [...curated.overflowRows];
				for (const row of curated.rows) {
					if (row.catalog && pinnedProviderFamilies.has(`${row.providerId}\0${row.catalog.familyId}`)) {
						overflowRows.unshift(row);
					} else {
						rows.push(row);
					}
				}
				if (rows.length > 0 || overflowRows.length > 0) configuredGroups.push({ provider: entry, rows, overflowRows });
			} else if (!isSearching) {
				const rows: FlatModelRow[] = [];
				const overflowRows: FlatModelRow[] = [];
				const seenFamilyInProvider = new Set<string>();
				for (const row of allSorted) {
					const familyId = row.catalog?.familyId;
					if (familyId && (pinnedProviderFamilies.has(`${row.providerId}\0${familyId}`) || seenFamilyInProvider.has(familyId))) {
						overflowRows.push(row);
					} else {
						if (familyId) seenFamilyInProvider.add(familyId);
						rows.push(row);
					}
				}
				if (rows.length > 0 || overflowRows.length > 0) configuredGroups.push({ provider: entry, rows, overflowRows });
			} else {
				configuredGroups.push({ provider: entry, rows: allSorted, overflowRows: [] });
			}
		}
		return { favoriteRows, recentRows, configuredGroups, unconfiguredGroups };
	}, [activeEquippedKey, catalog.models, favoriteSet, isSearching, makeRow, prefs.favorites, prefs.recents, providers, tokens]);

	const effectiveUnconfiguredOpen = unconfiguredOpen || (isSearching && sections.unconfiguredGroups.length > 0);

	const navigableRows = useMemo(() => {
		const flat: FlatModelRow[] = [...sections.favoriteRows, ...sections.recentRows];
		for (const group of sections.configuredGroups) {
			flat.push(...group.rows);
			if (group.overflowRows.length > 0 && expandedProviders.has(group.provider.providerId)) flat.push(...group.overflowRows);
		}
		if (effectiveUnconfiguredOpen) {
			for (const group of sections.unconfiguredGroups) flat.push(...group.rows);
		}
		return flat;
	}, [effectiveUnconfiguredOpen, expandedProviders, sections]);

	const rowIndexByKey = useMemo(() => new Map(navigableRows.map((row, idx) => [row.rowKey, idx])), [navigableRows]);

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

	const selectedRow = useMemo<FlatModelRow | null>(
		() => (activeEquippedKey ? (navigableRows.find((r) => r.canonicalKey === activeEquippedKey) ?? null) : null),
		[activeEquippedKey, navigableRows],
	);

	const previewRow = useMemo<FlatModelRow | undefined>(
		() =>
			(previewKey ? navigableRows.find((r) => r.canonicalKey === previewKey) : undefined) ??
			(activeEquippedKey ? navigableRows.find((r) => r.canonicalKey === activeEquippedKey) : undefined) ??
			navigableRows[0],
		[activeEquippedKey, navigableRows, previewKey],
	);

	const previewCatalog = previewRow?.catalog;
	const equippedCatalog = useMemo(() => matchCatalogEntry(catalog.models, provider, modelId), [catalog.models, modelId, provider]);
	const hasBenchmarkData = Boolean(previewCatalog);
	const showRightPane = hasBenchmarkData && showBenchmarks;
	const lockSplitGeometry = liveByFamilyId.size > 0 && showBenchmarks;

	const effectivePreviewTier: ServiceTier = useMemo(
		() => (!previewCatalog ? previewTier : previewCatalog.tiers.includes(previewTier) ? previewTier : "standard"),
		[previewCatalog, previewTier],
	);
	const previewMetrics = useMemo(
		() => (previewCatalog ? modelMetrics(previewCatalog, effectivePreviewTier, activeEffort) : undefined),
		[activeEffort, effectivePreviewTier, previewCatalog],
	);
	const comparePeers = useMemo(() => {
		if (!previewCatalog) return [] as ModelCatalogEntry[];
		return catalog.models
			.filter((m) => m.familyId !== previewCatalog.familyId)
			.sort(
				(a, b) =>
					(liveByFamilyId.has(a.familyId) ? 0 : 1) - (liveByFamilyId.has(b.familyId) ? 0 : 1) || b.scoreByEffort.max - a.scoreByEffort.max,
			);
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
		if (!isComparing && showPareto) setShowPareto(false);
	}, [isComparing, showPareto]);

	useEffect(() => {
		if (!isOpen || position !== "inline-hud") return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape" && !event.defaultPrevented) setOpen(false);
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [isOpen, position, setOpen]);

	const closePopover = (restoreFocus = true) => {
		setOpen(false);
		if (restoreFocus && renderTrigger) queueMicrotask(() => triggerRef.current?.focus());
	};

	const commitSelection = (nextProvider: string, nextModelId: string, opts?: { tier?: ServiceTier; effort?: ChartEffort }) => {
		const p = nextProvider.trim();
		const m = nextModelId.trim();
		if (!p || !m) return;
		updatePrefs(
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
				: recordRecentModel(p, m, prefs),
		);
		if (opts?.effort !== undefined) onSelect(p, m, opts.tier, opts.effort);
		else if (opts?.tier !== undefined) onSelect(p, m, opts.tier);
		else onSelect(p, m);
		closePopover(true);
	};

	const commitRowSelection = (row: FlatModelRow) => {
		const isPreview = previewRow?.canonicalKey === row.canonicalKey;
		const isSelected = provider === row.providerId && modelId === row.model.id;
		const rowTier: ServiceTier = isPreview ? effectivePreviewTier : isSelected ? serviceTier : "standard";
		commitSelection(row.providerId, row.model.id, row.catalog ? { tier: rowTier } : undefined);
	};

	const activatePreviewRow = useCallback(
		(row: FlatModelRow) => {
			setPreviewKey(row.canonicalKey);
			setPreviewTier(row.canonicalKey === activeEquippedKey ? serviceTier : "standard");
		},
		[activeEquippedKey, serviceTier],
	);

	const schedulePreviewRow = useCallback(
		(row: FlatModelRow, pointer?: { x: number; y: number }) => {
			if (pointer && (pointer.x !== 0 || pointer.y !== 0)) {
				const prev = lastHoverPointerRef.current;
				if (prev && Math.abs(pointer.x - prev.x) < 1 && Math.abs(pointer.y - prev.y) < 1) return;
				lastHoverPointerRef.current = pointer;
			}
			if (previewKey === row.canonicalKey) {
				clearHoverIntent();
				return;
			}
			if (pendingHoverKeyRef.current === row.canonicalKey && hoverIntentTimerRef.current !== null) return;
			clearHoverIntent();
			pendingHoverKeyRef.current = row.canonicalKey;

			const aiming = isPointerAimingAtRightPane(mouseLocsRef.current, rightPaneRef.current?.getBoundingClientRect());
			hoverIntentTimerRef.current = setTimeout(
				() => {
					hoverIntentTimerRef.current = null;
					const targetKey = pendingHoverKeyRef.current;
					pendingHoverKeyRef.current = null;
					if (!targetKey || targetKey !== row.canonicalKey) return;
					if (aiming && isPointerAimingAtRightPane(mouseLocsRef.current, rightPaneRef.current?.getBoundingClientRect())) {
						schedulePreviewRow(row);
						return;
					}
					activatePreviewRow(row);
				},
				aiming ? SAFE_TRIANGLE_AIM_DWELL_MS : SAFE_TRIANGLE_SCAN_DWELL_MS,
			);
		},
		[activatePreviewRow, clearHoverIntent, previewKey],
	);

	const handleItemHighlighted = useCallback(
		(row: FlatModelRow | undefined, details: { reason: "keyboard" | "pointer" | "none"; event: Event; index: number }) => {
			if (!row) return;
			if (details.reason === "keyboard") {
				clearHoverIntent();
				activatePreviewRow(row);
				if (details.index >= 0) {
					listRef.current?.querySelector<HTMLElement>(`[data-model-row-index="${details.index}"]`)?.scrollIntoView?.({ block: "nearest" });
				}
			} else if (details.reason === "pointer") {
				const ptr =
					"clientX" in details.event && "clientY" in details.event
						? { x: (details.event as MouseEvent).clientX, y: (details.event as MouseEvent).clientY }
						: undefined;
				schedulePreviewRow(row, ptr);
			}
		},
		[activatePreviewRow, clearHoverIntent, schedulePreviewRow],
	);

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

	const equippedRef = useMemo<EquippedLoadoutRef>(
		() => ({ ...(equippedCatalog ? { familyId: equippedCatalog.familyId } : {}), tier: serviceTier, effort: activeEffort }),
		[equippedCatalog?.familyId, serviceTier, activeEffort],
	);

	const handleSelectChartPointRef = useRef<(clickedModel: ModelCatalogEntry, clickedTier: ServiceTier, clickedEffort: ChartEffort) => void>(
		() => {},
	);
	useLayoutEffect(() => {
		handleSelectChartPointRef.current = (clickedModel, clickedTier, clickedEffort) => {
			if (previewRow && previewCatalog && clickedModel.familyId === previewCatalog.familyId) {
				commitSelection(previewRow.providerId, previewRow.model.id, { tier: clickedTier, effort: clickedEffort });
				return;
			}
			const liveTarget = liveByFamilyId.get(clickedModel.familyId);
			if (liveTarget) commitSelection(liveTarget.providerId, liveTarget.modelId, { tier: clickedTier, effort: clickedEffort });
		};
	});
	const handleSelectChartPoint = useCallback(
		(clickedModel: ModelCatalogEntry, clickedTier: ServiceTier, clickedEffort: ChartEffort) =>
			handleSelectChartPointRef.current(clickedModel, clickedTier, clickedEffort),
		[],
	);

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
	const configuredProviderIds = useMemo(() => providers.filter((p) => p.configured).map((p) => p.providerId), [providers]);
	const soleConfiguredProviderId = configuredProviderIds.length === 1 ? configuredProviderIds[0] : undefined;
	const showProviderGroupHeaders =
		sections.configuredGroups.length > 1 || sections.favoriteRows.length > 0 || sections.recentRows.length > 0;

	const renderRow = (row: FlatModelRow, showProviderHint: boolean) => {
		const flatIdx = rowIndexByKey.get(row.rowKey) ?? -1;
		const isPreview = previewRow?.canonicalKey === row.canonicalKey;
		const isSelected = provider === row.providerId && modelId === row.model.id;
		const isFavorite = favoriteSet.has(row.canonicalKey);
		const cleaned = cleanModelLabel(row.model.name, row.model.id, row.catalog?.name, row.model.contextWindow, row.catalog?.contextLabel);
		const rowTier: ServiceTier = isPreview ? effectivePreviewTier : isSelected ? serviceTier : "standard";
		const rowMetrics = row.catalog ? modelMetrics(row.catalog, rowTier, activeEffort) : undefined;
		const rowPriceIn = rowMetrics?.priceIn ?? row.model.cost?.input;
		const rowPriceOut = rowMetrics?.priceOut ?? row.model.cost?.output;
		const hasSubMeta = (rowPriceIn !== undefined && rowPriceOut !== undefined) || showProviderHint;
		const rowQuota = row.providerId === "magpie" && row.configured ? resolveModelQuota(effectiveQuota, row.model.id) : undefined;

		return (
			<ComboboxItem
				key={row.rowKey}
				value={row}
				{...(flatIdx >= 0 ? { index: flatIdx } : {})}
				data-model-row={row.canonicalKey}
				data-model-option={row.canonicalKey}
				data-model-row-index={flatIdx >= 0 ? flatIdx : undefined}
				data-previewed={isPreview ? "true" : undefined}
				onMouseEnter={(e) => schedulePreviewRow(row, { x: e.clientX, y: e.clientY })}
				onMouseMove={(e) => {
					if (previewKey !== row.canonicalKey && hoverIntentTimerRef.current === null) {
						schedulePreviewRow(row, { x: e.clientX, y: e.clientY });
					}
				}}
				className={cn(
					"group/row flex w-full cursor-default items-center gap-2 rounded-sm px-2.5 text-left text-ink transition-colors duration-[100ms] select-none hover:bg-hover data-highlighted:bg-hover",
					hasSubMeta ? "min-h-11 py-1.5" : "min-h-0 h-7 py-0",
					isSelected ? "bg-soft font-medium data-highlighted:bg-soft" : isPreview && "bg-hover",
					!row.configured && "opacity-60",
				)}
			>
				<span className="shrink-0">
					<MakerLogo maker={row.maker} size={16} />
				</span>
				<span className="min-w-0 flex-1">
					<span className="flex items-center gap-1.5">
						<span className={cn("hud-model-title truncate text-ui text-ink", isSelected || isPreview ? "font-medium" : "font-normal")}>
							{cleaned.title}
						</span>
						{!hasSubMeta && rowMetrics && <TierBadge tier={rowMetrics.tier} />}
						{isSelected && <GreenCheckIcon size={14} />}
					</span>
					{hasSubMeta && (
						<span className="mt-0.5 flex items-center gap-1.5 text-meta text-subtle tnum">
							{rowPriceIn !== undefined && rowPriceOut !== undefined && (
								<span data-model-price="">
									{fmtPrice(rowPriceIn)} / {fmtPrice(rowPriceOut)}
								</span>
							)}
							{rowMetrics && <TierBadge tier={rowMetrics.tier} />}
							{showProviderHint && <span className="truncate">{row.providerName}</span>}
						</span>
					)}
				</span>

				<span className="flex shrink-0 items-center gap-1.5">
					<IconButton
						variant="ghost"
						size="icon-xs"
						type="button"
						tabIndex={-1}
						label={isFavorite ? `Remove ${cleaned.title} from favorites` : `Add ${cleaned.title} to favorites`}
						aria-pressed={isFavorite}
						data-model-favorite-toggle={row.canonicalKey}
						onClick={(e) => {
							e.stopPropagation();
							updatePrefs(toggleFavoriteModel(row.providerId, row.model.id, prefs));
						}}
						className={cn(
							"inline-flex size-5 items-center justify-center overflow-hidden rounded-xs transition-all outline-none hover:bg-hover focus-visible:w-5 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph",
							isFavorite
								? "w-5 text-ink opacity-100"
								: "w-0 text-subtle opacity-0 group-hover/row:w-5 group-hover/row:opacity-100 group-focus-within/row:w-5 group-focus-within/row:opacity-100",
						)}
					>
						<Star {...uiIcon(14)} fill={isFavorite ? "currentColor" : "none"} className="shrink-0" />
					</IconButton>
					{row.model.reasoning && (
						<span className="inline-flex items-center text-subtle" data-model-reasoning="" title="Supports extended reasoning">
							<Sparkle {...uiIcon(14)} className="shrink-0" />
						</span>
					)}
					{rowQuota && (
						<span
							data-model-quota=""
							data-quota-uncertain={rowQuota.uncertain ? "true" : undefined}
							data-quota-shared={rowQuota.shared ? "true" : undefined}
							title={rowQuota.tooltip}
							className={cn(
								"inline-flex h-5 shrink-0 items-center rounded-xs px-1.5 font-mono text-meta font-medium tnum",
								rowQuota.tone === "red"
									? "bg-red-soft text-red"
									: rowQuota.tone === "yellow"
										? "bg-yellow-soft text-yellow"
										: rowQuota.uncertain
											? "bg-soft text-muted"
											: "bg-green-soft text-green",
							)}
						>
							{rowQuota.badgeText}
						</span>
					)}
					{cleaned.contextTag && (
						<span className="font-mono text-meta text-subtle tnum" data-model-context="">
							{cleaned.contextTag}
						</span>
					)}
					{row.catalog && (
						<span
							data-model-score=""
							className={cn(
								"inline-flex h-5 min-w-[26px] shrink-0 items-center justify-center rounded-xs px-1.5 font-mono text-meta font-medium tnum",
								isPreview || isSelected ? "bg-hover text-ink" : "bg-soft text-muted",
							)}
						>
							{row.catalog.scoreByEffort.max}
						</span>
					)}
				</span>
			</ComboboxItem>
		);
	};

	const totalUnconfiguredModels = sections.unconfiguredGroups.reduce((sum, g) => sum + g.rows.length, 0);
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
	const previewQuota =
		previewRow?.providerId === "magpie" && previewRow.configured ? resolveModelQuota(effectiveQuota, previewRow.model.id) : undefined;
	const tierTag = previewMetrics ? TIER_META[previewMetrics.tier].tag : "";
	const inlineTierOptions: readonly ServiceTier[] =
		previewCatalog && previewCatalog.tiers.length > 1 ? previewCatalog.tiers : SERVICE_TIERS;

	const panelWidthKey = showRightPane ? "split" : lockSplitGeometry ? "locked" : "single";

	const panelContent = (
		<div
			ref={setPanelEl}
			onMouseMove={(e: ReactMouseEvent<HTMLDivElement>) => pushPointerSample(mouseLocsRef.current, e.clientX, e.clientY, performance.now())}
			onMouseEnter={onPopoverMouseEnter}
			onMouseLeave={onPopoverMouseLeave}
			className={cn("flex overflow-hidden text-meta", lockSplitGeometry ? "h-[min(510px,calc(100vh-120px))] flex-row" : "flex-col")}
			data-model-intelligence-panel=""
			data-picker-layout={showRightPane ? "split" : "single"}
			data-locked-geometry={lockSplitGeometry ? "true" : undefined}
		>
			<div
				className={cn(
					"flex min-h-0 flex-col bg-float",
					lockSplitGeometry ? "w-[min(296px,100%)] shrink-0" : "w-full",
					showRightPane && "border-r border-line",
				)}
			>
				<Combobox<FlatModelRow>
					inline
					open
					autoHighlight
					loopFocus
					items={navigableRows}
					filter={null}
					value={selectedRow}
					inputValue={query}
					onInputValueChange={(next) => setQuery(next)}
					itemToStringLabel={(row) => row.model.name ?? row.model.id}
					itemToStringValue={(row) => row.rowKey}
					isItemEqualToValue={(a, b) => a.canonicalKey === b.canonicalKey}
					onItemHighlighted={handleItemHighlighted}
					onValueChange={(next) => {
						if (next) commitRowSelection(next);
					}}
				>
					<div className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-3">
						<Search {...uiIcon(14)} className="shrink-0 text-subtle" />
						<ComboboxInput
							ref={searchInputRef}
							type="search"
							autoFocus={!openedByHover}
							onChange={(event) => {
								const native = event.nativeEvent as Event & { inputType?: string };
								if (!native.isTrusted && native.inputType === undefined) {
									Object.defineProperty(native, "inputType", { value: "insertText", configurable: true });
								}
							}}
							onKeyDown={(event) => {
								if (event.key === "Escape") {
									event.preventDefault();
									event.stopPropagation();
									closePopover(true);
								}
							}}
							placeholder="Search models…"
							aria-label="Search models"
							data-model-picker-search=""
							className="h-full min-w-0 flex-1 rounded-none border-0 bg-transparent px-0 text-ui text-ink outline-none placeholder:text-subtle focus-visible:border-transparent"
						/>
						{hasBenchmarkData && (
							<Button
								variant="ghost"
								size="xs"
								type="button"
								onClick={(e) => {
									e.stopPropagation();
									setShowBenchmarks((prev) => !prev);
								}}
								aria-pressed={showBenchmarks}
								aria-label={showBenchmarks ? "Hide benchmarks" : "Show benchmarks"}
								title={showBenchmarks ? "Hide benchmarks" : "Show benchmarks"}
								data-model-benchmarks-toggle=""
								className={cn(
									"inline-flex h-6 shrink-0 items-center gap-1 rounded-sm px-1.5 text-meta font-medium transition-colors",
									showBenchmarks ? "bg-soft text-ink" : "text-subtle hover:bg-hover hover:text-ink",
								)}
							>
								<ChartColumn {...uiIcon(14)} className="shrink-0" />
								{!showRightPane && <span>Benchmarks</span>}
							</Button>
						)}
						{!showRightPane && <ClosePickerButton onClick={() => closePopover(true)} />}
					</div>

					<ComboboxList
						ref={listRef}
						aria-label="Models"
						onMouseLeave={clearHoverIntent}
						className={cn("no-scrollbar min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5", !lockSplitGeometry && "max-h-[340px]")}
						data-model-picker-list=""
					>
						{!hasAnyCatalogMatches && (
							<div className="px-3 py-5 text-center text-meta text-subtle" data-model-picker-empty="">
								{providers.length === 0 ? "No provider models loaded." : "No matching models."}
							</div>
						)}

						{!isSearching &&
							sections.configuredGroups.length === 0 &&
							sections.favoriteRows.length === 0 &&
							sections.recentRows.length === 0 && (
								<div className="mb-1.5 rounded-sm bg-soft px-3 py-2.5" data-model-picker-unconfigured-cta="">
									<div className="text-meta font-medium text-ink">
										{modelsError ? "Could not load models" : "No model providers configured"}
									</div>
									<p className="mt-0.5 text-meta text-muted" data-model-picker-error={modelsError ? "" : undefined}>
										{modelsError
											? modelsError
											: "Configure model providers once in Settings to sync models across Cloud and all paired nodes."}
									</p>
									<div className="mt-2 flex flex-wrap items-center gap-1.5">
										{modelsError && onRetryModels && (
											<Button
												variant="outline"
												size="sm"
												type="button"
												data-model-retry=""
												onClick={() => onRetryModels()}
												className="inline-flex h-7 items-center rounded-sm border border-line-strong bg-raised px-2.5 text-ui font-medium text-ink transition-colors hover:bg-hover"
											>
												Retry
											</Button>
										)}
										{canManageProviders && onConnectProvider && (
											<Button
												variant="default"
												size="sm"
												type="button"
												data-model-configure-magpie=""
												onClick={() => {
													closePopover(false);
													onConnectProvider("magpie");
												}}
												className="inline-flex h-7 items-center rounded-sm bg-ink px-2.5 text-ui font-medium text-page transition-opacity hover:opacity-90"
											>
												Configure Model Providers →
											</Button>
										)}
									</div>
								</div>
							)}

						{(
							[
								{ key: "favorites", label: "Favorites", rows: sections.favoriteRows },
								{ key: "recent", label: "Recent", rows: sections.recentRows },
							] as const
						).map(
							(sec) =>
								sec.rows.length > 0 && (
									<ComboboxGroup key={sec.key} className="mb-1 space-y-0.5" data-model-section={sec.key}>
										<ComboboxGroupLabel className="px-2.5 pt-1.5 pb-0.5 text-meta font-medium text-subtle">{sec.label}</ComboboxGroupLabel>
										{sec.rows.map((row) => renderRow(row, !soleConfiguredProviderId || row.providerId !== soleConfiguredProviderId))}
									</ComboboxGroup>
								),
						)}

						{sections.configuredGroups.map(({ provider: entry, rows, overflowRows }) => {
							const moreOpen = expandedProviders.has(entry.providerId);
							return (
								<ComboboxGroup key={entry.providerId} className="space-y-0.5" data-model-section={`provider:${entry.providerId}`}>
									{showProviderGroupHeaders && (
										<ComboboxGroupLabel className="px-2.5 pt-2 pb-0.5 text-meta font-medium text-subtle">{entry.name}</ComboboxGroupLabel>
									)}
									{rows.map((row) => renderRow(row, false))}
									{overflowRows.length > 0 && (
										<Collapsible
											open={moreOpen}
											onOpenChange={(nextOpen) =>
												setExpandedProviders((prev) => {
													const next = new Set(prev);
													if (nextOpen) next.add(entry.providerId);
													else next.delete(entry.providerId);
													return next;
												})
											}
											className="mt-1 border-t border-line pt-1"
											data-provider-more={entry.providerId}
										>
											<CollapsibleTrigger type="button" data-provider-more-toggle={entry.providerId} className={COLLAPSIBLE_TRIGGER_CLS}>
												<SideChevronGlyph open={moreOpen} />
												<span className="truncate">All {entry.name} models</span>
												<span className="ml-auto font-mono font-normal text-subtle tnum">+{overflowRows.length}</span>
											</CollapsibleTrigger>
											<CollapsiblePanel className="mt-0.5 space-y-0.5">{overflowRows.map((row) => renderRow(row, false))}</CollapsiblePanel>
										</Collapsible>
									)}
								</ComboboxGroup>
							);
						})}

						{sections.unconfiguredGroups.length > 0 && (
							<Collapsible
								open={effectiveUnconfiguredOpen}
								onOpenChange={setUnconfiguredOpen}
								className="mt-1.5 border-t border-line pt-1.5"
								data-model-section="unconfigured"
							>
								<CollapsibleTrigger type="button" data-unconfigured-toggle="" className={COLLAPSIBLE_TRIGGER_CLS}>
									<SideChevronGlyph open={effectiveUnconfiguredOpen} />
									<span>Unconfigured providers</span>
									<span className="ml-auto font-mono font-normal text-subtle tnum">{totalUnconfiguredModels}</span>
								</CollapsibleTrigger>
								<CollapsiblePanel className="mt-0.5 space-y-1">
									{sections.unconfiguredGroups.map(({ provider: entry, rows }) => (
										<div key={entry.providerId} data-unconfigured-provider={entry.providerId}>
											<div className="flex items-center justify-between px-2.5 pt-1.5 pb-0.5 text-meta text-subtle">
												<span className="truncate font-medium">{entry.name}</span>
												{canManageProviders && (
													<Button
														variant="ghost"
														size="xs"
														type="button"
														data-connect-provider={entry.providerId}
														title="Configure in tenant Model Providers settings"
														onClick={() => {
															closePopover(false);
															onConnectProvider?.(entry.providerId);
														}}
														className="rounded-xs px-1.5 py-0.5 text-meta font-medium text-ink transition-colors hover:bg-hover"
													>
														Configure
													</Button>
												)}
											</div>
											{rows.map((row) => renderRow(row, false))}
										</div>
									))}
								</CollapsiblePanel>
							</Collapsible>
						)}
					</ComboboxList>
				</Combobox>

				{!showRightPane && onChangeServiceTier && ((previewCatalog && previewCatalog.tiers.length > 1) || serviceTier !== "standard") && (
					<div className="flex shrink-0 items-center justify-between gap-2 border-t border-line px-3 py-1.5" data-mc-tier-switch="">
						<span className="text-meta text-subtle">Tier</span>
						<ServiceTierSwitch
							options={inlineTierOptions}
							value={effectivePreviewTier}
							buttonClass="h-6"
							onSelect={(t) => {
								setPreviewTier(t);
								onChangeServiceTier(t);
							}}
						/>
					</div>
				)}

				<div className="shrink-0 border-t border-line px-2.5 py-1.5" data-model-picker-footer="">
					<div className="flex items-center justify-between gap-2">
						{canManageProviders && onConnectProvider ? (
							<Button
								variant="ghost"
								size="xs"
								type="button"
								data-model-connect-provider=""
								title="Open unified tenant Model Providers settings"
								onClick={() => {
									closePopover(false);
									onConnectProvider();
								}}
								className="rounded-sm px-2 py-1 text-meta font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
							>
								Configure providers…
							</Button>
						) : (
							<span />
						)}
						<Button
							variant="ghost"
							size="xs"
							type="button"
							data-model-custom-toggle=""
							aria-expanded={showCustomForm}
							onClick={() => {
								setShowCustomForm((prev) => !prev);
								setCustomError(undefined);
							}}
							className="rounded-sm px-2 py-1 text-meta text-subtle transition-colors hover:bg-hover hover:text-ink"
						>
							Custom model ID…
						</Button>
					</div>

					{showCustomForm && (
						<form onSubmit={handleCustomSubmit} className="mt-2 space-y-1.5 border-t border-line pt-2" data-model-custom-form="">
							<div className="grid grid-cols-2 gap-1.5">
								<Input
									mono
									value={customProvider}
									onChange={(e) => setCustomProvider(e.target.value)}
									placeholder="provider"
									aria-label="Custom provider"
									data-custom-provider-input=""
								/>
								<Input
									mono
									value={customModelId}
									onChange={(e) => setCustomModelId(e.target.value)}
									placeholder="model id"
									aria-label="Custom model ID"
									data-custom-model-input=""
								/>
							</div>
							{customError && (
								<p role="alert" className="text-meta text-red">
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
					<div className="flex h-[46px] shrink-0 items-start justify-between gap-3">
						<Pressable
							type="button"
							disabled={!previewRow}
							onClick={() => previewRow && commitSelection(previewRow.providerId, previewRow.model.id, { tier: effectivePreviewTier })}
							title="Click to select this model"
							data-mc-header-select=""
							className="-mt-0.5 -ml-1.5 flex min-w-0 shrink items-center gap-3 rounded-sm px-1.5 py-1 text-left transition-colors hover:bg-hover disabled:pointer-events-none"
						>
							<div className="flex size-8 shrink-0 items-center justify-center rounded-sm bg-soft text-ink">
								<MakerLogo maker={headerMaker} size={18} />
							</div>
							<div className="min-w-0">
								<div className="flex items-baseline gap-x-2 whitespace-nowrap">
									<h3 className="hud-model-title truncate text-heading font-semibold text-ink" data-mc-name="">
										{headerClean.title}
									</h3>
									{headerCompany && (
										<span className="inline-flex shrink-0 items-center gap-1 text-meta leading-none text-subtle" data-mc-company="">
											<span>by</span>
											<span className="inline-flex items-center gap-1 font-medium text-muted">
												<CompanyLogo company={headerCompany} size={14} />
												<span>{headerCompany}</span>
											</span>
										</span>
									)}
								</div>
								<div className="flex items-center gap-x-2 text-meta whitespace-nowrap text-subtle" data-mc-meta="">
									{previewCatalog.released && <span>Released {previewCatalog.released}</span>}
									{headerClean.contextTag && <span>{headerClean.contextTag} context</span>}
									{headerViaGateway && <span>via {headerViaGateway}</span>}
									{previewQuota && (
										<span
											data-mc-quota=""
											title={previewQuota.tooltip}
											className={cn(
												"inline-flex items-center gap-1 font-mono text-meta tnum",
												previewQuota.tone === "red"
													? "text-red"
													: previewQuota.tone === "yellow"
														? "text-yellow"
														: previewQuota.uncertain
															? "text-muted"
															: "text-green",
											)}
										>
											<span>{previewQuota.badgeText} quota</span>
											{previewQuota.resetsLabel && <span className="opacity-80">({previewQuota.resetsLabel})</span>}
										</span>
									)}
									{showHeaderModelId && <span className="truncate font-mono text-meta opacity-80">{headerModelId}</span>}
								</div>
							</div>
						</Pressable>
						<ClosePickerButton onClick={() => closePopover(true)} className="mt-0.5" />
					</div>

					{previewMetrics && (
						<div
							className="mt-2.5 flex min-h-7 shrink-0 flex-nowrap items-end justify-between gap-2 border-b border-line pb-2.5 whitespace-nowrap tnum"
							data-mc-pricing-strip=""
						>
							<div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
								{(
									[
										{ label: "Input", value: previewMetrics.priceIn, valAttr: "data-mc-price-in" },
										{ label: "Output", value: previewMetrics.priceOut, valAttr: "data-mc-price-out" },
										{ label: "Cached Read", value: previewMetrics.priceCacheRead, valAttr: "data-mc-price-cache-read", tone: "text-green" },
										...(previewMetrics.priceCacheWrite != null
											? [
													{
														label: "Cached Write",
														value: previewMetrics.priceCacheWrite,
														valAttr: "data-mc-price-cache-write",
														wrapAttr: "data-mc-cache-write",
													},
												]
											: []),
									] as Array<{ label: string; value: number; valAttr: string; tone?: string; wrapAttr?: string }>
								).map((metric) => (
									<span
										key={metric.label}
										className="inline-flex items-baseline gap-1"
										{...(metric.wrapAttr ? { [metric.wrapAttr]: "" } : {})}
									>
										<span className="text-meta text-subtle">{metric.label}</span>
										<strong className={cn("text-meta font-semibold", metric.tone ?? "text-ink")} {...{ [metric.valAttr]: "" }}>
											{fmtPrice(metric.value)}
										</strong>
									</span>
								))}
							</div>
							<div className="flex shrink-0 items-center gap-1.5 text-meta text-subtle">
								{tierTag && (
									<span
										data-mc-tier-mult=""
										className={cn(
											"rounded-xs px-1.5 py-px text-meta font-medium",
											effectivePreviewTier === "fast" ? "bg-soft text-ink" : "bg-green-soft text-green",
										)}
									>
										{tierTag}
									</span>
								)}
								<span>/ 1M</span>
							</div>
						</div>
					)}

					<PortalContainer.Provider value={panelEl}>
						<div className="mt-3 flex min-h-0 flex-1 flex-col">
							<div className="relative mb-2.5 flex h-7 shrink-0 flex-nowrap items-center justify-between gap-1.5 whitespace-nowrap">
								<div className="flex min-w-0 flex-nowrap items-center gap-1.5">
									<DropdownMenu modal={false}>
										<DropdownMenuTrigger
											type="button"
											data-axis-dropdown-btn=""
											className="inline-flex h-7 shrink-0 items-center gap-1 rounded-sm bg-soft px-2 text-meta font-medium whitespace-nowrap text-ink transition-colors outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph"
										>
											<span>{AXIS_LABELS[chartMode]}</span>
											<ChevronGlyph />
										</DropdownMenuTrigger>
										<DropdownMenuContent
											align="start"
											sideOffset={4}
											data-axis-dropdown-menu=""
											onKeyDown={(e) => {
												if (e.key === "Escape") e.stopPropagation();
											}}
											className="surface-popover min-w-[148px] rounded-md"
										>
											{(["cost", "speed"] as const).map((mode) => (
												<DropdownMenuItem
													key={mode}
													data-axis-opt={mode}
													onClick={() => setChartMode(mode)}
													className="justify-between rounded-sm"
												>
													<span>{AXIS_LABELS[mode]}</span>
													{chartMode === mode && <span className="text-meta text-green">✓</span>}
												</DropdownMenuItem>
											))}
										</DropdownMenuContent>
									</DropdownMenu>

									{previewCatalog.tiers.length > 1 && (
										<ServiceTierSwitch
											dataAttr
											title="Service tier (switching resets prompt cache)"
											className="h-7 shrink-0"
											buttonClass="h-full"
											options={previewCatalog.tiers}
											value={effectivePreviewTier}
											onSelect={(t) => {
												setPreviewTier(t);
												if (previewRow?.canonicalKey === activeEquippedKey) onChangeServiceTier?.(t);
											}}
										/>
									)}
								</div>

								<div className="flex shrink-0 items-center gap-1.5">
									{isComparing && (
										<Button
											variant="ghost"
											size="sm"
											type="button"
											data-pareto-toggle=""
											aria-pressed={effectiveShowPareto}
											onClick={(e) => {
												e.stopPropagation();
												setShowPareto((prev) => !prev);
											}}
											title="Highlight Pareto frontier and fade dominated points"
											className={cn(
												"inline-flex h-7 items-center gap-1 rounded-sm px-2 text-meta whitespace-nowrap transition-colors",
												effectiveShowPareto
													? "bg-hover font-semibold text-ink"
													: "bg-soft font-normal text-muted hover:bg-hover hover:text-ink",
											)}
										>
											<ParetoIcon size={14} />
											<span>Pareto</span>
										</Button>
									)}

									{comparePeers.length > 0 && (
										<DropdownMenu modal={false}>
											<DropdownMenuTrigger
												type="button"
												data-compare-dropdown-btn=""
												className="inline-flex h-7 shrink-0 items-center gap-1 rounded-sm bg-soft px-2 text-meta whitespace-nowrap text-muted transition-colors outline-none hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph"
											>
												<CompareIcon size={14} />
												<span>{isComparing ? `Compare (${activeComparedModels.length})` : "Compare"}</span>
												<ChevronGlyph />
											</DropdownMenuTrigger>
											<DropdownMenuContent
												align="end"
												sideOffset={4}
												data-compare-dropdown-menu=""
												onKeyDown={(e) => {
													if (e.key === "Escape") e.stopPropagation();
												}}
												className="surface-popover no-scrollbar max-h-[250px] w-[228px] min-w-[228px] rounded-md"
											>
												<div className="mb-1 flex items-center justify-between border-b border-line px-2 py-1 text-meta text-subtle">
													<span>Models</span>
													<span className="flex items-center gap-2">
														<Button
															variant="ghost"
															size="xs"
															type="button"
															data-compare-all=""
															onClick={() => setComparedIds(comparePeers.map((m) => m.familyId))}
															className="text-muted hover:text-ink"
														>
															All
														</Button>
														<Button
															variant="ghost"
															size="xs"
															type="button"
															data-compare-clear=""
															onClick={() => {
																setComparedIds([]);
																setShowPareto(false);
															}}
															className="text-muted hover:text-ink"
														>
															Clear
														</Button>
													</span>
												</div>

												{comparePeers.map((peer) => {
													const checked = comparedIds.includes(peer.familyId);
													const peerColor = makerColorVar(peer.maker);
													return (
														<DropdownMenuItem
															key={peer.familyId}
															closeOnClick={false}
															data-compare-opt={peer.familyId}
															onClick={() =>
																setComparedIds((prev) =>
																	prev.includes(peer.familyId)
																		? prev.filter((id) => id !== peer.familyId)
																		: [...prev.filter((id) => id !== previewCatalog.familyId), peer.familyId],
																)
															}
															className="h-auto rounded-sm px-2 py-1.5"
														>
															<span
																className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-xs text-meta leading-none"
																style={{
																	border: `1px solid ${checked ? peerColor : "var(--color-line-strong)"}`,
																	background: checked ? peerColor : "transparent",
																	color: "var(--color-page)",
																}}
															>
																{checked ? "✓" : ""}
															</span>
															<MakerLogo maker={peer.maker} size={14} />
															<span
																className="min-w-0 flex-1 truncate text-meta"
																style={{ color: checked ? "var(--color-ink)" : "var(--color-muted)" }}
															>
																{peer.short}
															</span>
															<span className="inline-flex h-5 min-w-[26px] shrink-0 items-center justify-center rounded-xs bg-soft px-1.5 font-mono text-meta font-medium text-muted tnum">
																{peer.scoreByEffort.max}
															</span>
														</DropdownMenuItem>
													);
												})}
											</DropdownMenuContent>
										</DropdownMenu>
									)}
								</div>
							</div>

							<ModelCatalogChart
								model={previewCatalog}
								tier={effectivePreviewTier}
								comparedModels={activeComparedModels}
								chartMode={chartMode}
								showPareto={effectiveShowPareto}
								equipped={equippedRef}
								equippedModel={equippedCatalog}
								onSelectPoint={handleSelectChartPoint}
							/>
						</div>
					</PortalContainer.Provider>
				</div>
			)}
		</div>
	);

	if (position === "inline-hud" && isOpen) {
		return (
			<div ref={hudAnchorRef} className="h-0 w-full">
				<Popover
					open
					modal={false}
					onOpenChange={(next, details) => {
						if (next) return;
						const anchorEl = anchor ?? triggerRef.current;
						const target = details.event.target as Node;
						if (
							details.reason === "outside-press" &&
							(anchorEl?.contains(target) ||
								triggerRef.current?.contains(target) ||
								hudAnchorRef.current?.contains(target) ||
								document.querySelector("[data-composer-dock]")?.contains(target))
						)
							return;
						setOpen(false);
					}}
				>
					<PopoverContent
						anchor={anchor ?? hudAnchorRef.current}
						side="top"
						align="start"
						sideOffset={10}
						initialFocus={openedByHover ? false : searchInputRef}
						finalFocus={false}
						onKeyDown={(e) => {
							if (e.key === "Escape") {
								e.preventDefault();
								e.stopPropagation();
								closePopover(true);
							}
						}}
						className={cn(
							"surface-popover menu-in hud-pop max-w-[calc(100vw-16px)] overflow-hidden rounded-md border border-menu-line bg-float p-0 shadow-[var(--shadow-popover,var(--shadow-float))]",
							PANEL_WIDTHS[panelWidthKey][0],
							className,
						)}
						data-model-picker-popover=""
						aria-label="Model Picker"
					>
						{panelContent}
					</PopoverContent>
				</Popover>
			</div>
		);
	}

	return (
		<div className={cn("relative inline-flex", className)}>
			{renderTrigger && (
				<Button
					ref={triggerRef}
					type="button"
					variant="ghost"
					size="sm"
					disabled={disabled}
					aria-haspopup="dialog"
					aria-expanded={isOpen}
					aria-label={hasSelection ? `Model: ${cleanTrigger.title}` : "Select model"}
					data-model-picker-trigger=""
					data-tip="Switch model"
					data-tip-keys="⌘⇧M"
					onClick={() => setOpen(!isOpen)}
					className={cn("max-w-[248px] gap-1.5", hasSelection ? "font-medium text-ink" : "text-muted hover:text-ink")}
				>
					{modelId && <MakerLogo maker={triggerMaker} size={14} />}
					<span className="min-w-0 truncate">{cleanTrigger.title}</span>
					{cleanTrigger.extractedContext && (
						<span className="shrink-0 font-mono text-meta font-normal text-subtle tnum">{cleanTrigger.extractedContext}</span>
					)}
					<ChevronGlyph className={cn("transition-transform duration-100", isOpen && "rotate-180")} />
				</Button>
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
						onKeyDown={(e) => {
							if (e.key === "Escape") {
								e.preventDefault();
								e.stopPropagation();
								closePopover(true);
							}
						}}
						className={cn(
							"surface-popover menu-in max-w-[calc(100vw-16px)] overflow-hidden rounded-md border border-menu-line bg-float p-0 shadow-[var(--shadow-popover,var(--shadow-float))]",
							PANEL_WIDTHS[panelWidthKey][1],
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
