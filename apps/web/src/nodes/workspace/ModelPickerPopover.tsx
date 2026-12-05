import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ModelMark } from "../../components/ModelName";
import { cx } from "../../components/ui";
import { Button } from "../../components/ui-shadcn/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../components/ui-shadcn/collapsible";
import { Input } from "../../components/ui-shadcn/input";
import { Popover, PopoverContent } from "../../components/ui-shadcn/popover";
import {
	findModelMetadata,
	formatContextWindow,
	formatModelKey,
	loadModelPreferences,
	parseModelKey,
	recordRecentModel,
	toggleFavoriteModel,
	type HarnessModelOption,
	type HarnessModelProvider,
	type ModelPreferences,
} from "./modelPreferences";

export type { HarnessModelOption, HarnessModelProvider } from "./modelPreferences";

interface FlatModelRow {
	rowKey: string;
	section: "favorites" | "recent" | "configured" | "unconfigured";
	providerId: string;
	providerName: string;
	configured: boolean;
	model: HarnessModelOption;
}

export interface ModelPickerPopoverProps {
	providers: readonly HarnessModelProvider[];
	provider?: string;
	modelId?: string;
	disabled?: boolean;
	/** Controlled open state (allows parent to wire `⌘⇧M`). */
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	onSelect: (provider: string, modelId: string) => void;
	canManageProviders?: boolean;
	onConnectProvider?: (providerId?: string) => void;
	/** Optional externally managed preferences; defaults to `localStorage`-backed preferences. */
	preferences?: ModelPreferences;
	onPreferencesChange?: (prefs: ModelPreferences) => void;
	side?: "top" | "bottom";
	align?: "start" | "center" | "end";
	className?: string;
}

function matchesSearch(tokens: readonly string[], providerId: string, providerName: string, model: HarnessModelOption): boolean {
	if (tokens.length === 0) return true;
	const haystack = `${providerId} ${providerName} ${model.id} ${model.name ?? ""} ${providerId}/${model.id}`.toLowerCase();
	return tokens.every((token) => haystack.includes(token));
}

function ChevronGlyph({ className }: { className?: string }) {
	return (
		<svg
			width="9"
			height="9"
			viewBox="0 0 10 10"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.4}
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

function CheckGlyph() {
	return (
		<svg
			width="12"
			height="12"
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.65}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<path d="M3.5 8.4 6.6 11.4 12.5 4.6" />
		</svg>
	);
}

function StarGlyph({ filled }: { filled: boolean }) {
	return (
		<svg
			width="12"
			height="12"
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

function ReasoningGlyph() {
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
			<path d="M8 2.2 9.3 6.2 13.3 7.5 9.3 8.8 8 12.8 6.7 8.8 2.7 7.5 6.7 6.2 8 2.2Z" />
		</svg>
	);
}

/**
 * Searchable, keyboard-navigable model catalog picker built on Base UI `Popover`.
 * Organizes models into Favorites, Recent (when not searching), Configured providers, and a collapsible
 * Unconfigured providers section, with a Connect provider shortcut and inline Custom model ID fallback.
 */
export function ModelPickerPopover({
	providers,
	provider,
	modelId,
	disabled = false,
	open: controlledOpen,
	onOpenChange,
	onSelect,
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

	const [query, setQuery] = useState("");
	const [highlightedIndex, setHighlightedIndex] = useState(0);
	const [unconfiguredOpen, setUnconfiguredOpen] = useState(false);
	const [showCustomForm, setShowCustomForm] = useState(false);
	const [customProvider, setCustomProvider] = useState(provider ?? "");
	const [customModelId, setCustomModelId] = useState(modelId ?? "");
	const [customError, setCustomError] = useState<string>();

	const triggerRef = useRef<HTMLButtonElement>(null);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const listId = useId();

	const setOpen = (next: boolean) => {
		if (controlledOpen === undefined) setLocalOpen(next);
		onOpenChange?.(next);
	};

	const updatePrefs = (next: ModelPreferences) => {
		if (controlledPreferences === undefined) setLocalPrefs(next);
		onPreferencesChange?.(next);
	};

	// Reset transient search & highlight state each time the popover opens.
	useEffect(() => {
		if (!isOpen) return;
		if (controlledPreferences === undefined) {
			setLocalPrefs(loadModelPreferences());
		}
		setQuery("");
		setHighlightedIndex(0);
		setShowCustomForm(false);
		setCustomProvider(provider ?? "");
		setCustomModelId(modelId ?? "");
		setCustomError(undefined);
	}, [controlledPreferences, isOpen, modelId, provider]);

	const tokens = useMemo(() => query.trim().toLowerCase().split(/\s+/).filter(Boolean), [query]);
	const isSearching = tokens.length > 0;

	const favoriteSet = useMemo(() => new Set(prefs.favorites), [prefs.favorites]);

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
			if (!matchesSearch(tokens, resolved.providerId, resolved.providerName, resolved.model)) continue;
			favoriteRows.push({
				rowKey: `fav:${key}`,
				section: "favorites",
				...resolved,
			});
		}

		const recentRows: FlatModelRow[] = [];
		if (!isSearching) {
			for (const key of prefs.recents) {
				if (favoriteSet.has(key)) continue;
				const resolved = resolveKey(key);
				if (!resolved) continue;
				recentRows.push({
					rowKey: `recent:${key}`,
					section: "recent",
					...resolved,
				});
			}
		}

		const configuredGroups: Array<{ provider: HarnessModelProvider; rows: FlatModelRow[] }> = [];
		const unconfiguredGroups: Array<{ provider: HarnessModelProvider; rows: FlatModelRow[] }> = [];

		for (const entry of providers) {
			const matchingModels = entry.models.filter((model) => matchesSearch(tokens, entry.providerId, entry.name, model));
			if (matchingModels.length === 0) continue;
			const rows: FlatModelRow[] = matchingModels.map((model) => ({
				rowKey: `${entry.configured ? "cfg" : "uncfg"}:${entry.providerId}/${model.id}`,
				section: entry.configured ? "configured" : "unconfigured",
				providerId: entry.providerId,
				providerName: entry.name,
				configured: entry.configured,
				model,
			}));
			if (entry.configured) configuredGroups.push({ provider: entry, rows });
			else unconfiguredGroups.push({ provider: entry, rows });
		}

		return { favoriteRows, recentRows, configuredGroups, unconfiguredGroups };
	}, [favoriteSet, isSearching, prefs.favorites, prefs.recents, providers, tokens]);

	const effectiveUnconfiguredOpen = unconfiguredOpen || (isSearching && sections.unconfiguredGroups.length > 0);

	const navigableRows = useMemo(() => {
		const flat: FlatModelRow[] = [];
		flat.push(...sections.favoriteRows);
		flat.push(...sections.recentRows);
		for (const group of sections.configuredGroups) flat.push(...group.rows);
		if (effectiveUnconfiguredOpen) {
			for (const group of sections.unconfiguredGroups) flat.push(...group.rows);
		}
		return flat;
	}, [effectiveUnconfiguredOpen, sections]);

	const rowIndexByKey = useMemo(() => {
		const map = new Map<string, number>();
		for (let i = 0; i < navigableRows.length; i++) {
			map.set(navigableRows[i]!.rowKey, i);
		}
		return map;
	}, [navigableRows]);

	const activeIndex = navigableRows.length > 0 ? Math.min(highlightedIndex, navigableRows.length - 1) : -1;

	useEffect(() => {
		if (!isOpen || activeIndex < 0) return;
		const el = listRef.current?.querySelector<HTMLElement>(`[data-model-row-index="${activeIndex}"]`);
		el?.scrollIntoView?.({ block: "nearest" });
	}, [activeIndex, isOpen]);

	const closePopover = (restoreFocus = true) => {
		setOpen(false);
		if (restoreFocus) {
			queueMicrotask(() => triggerRef.current?.focus());
		}
	};

	const commitSelection = (nextProvider: string, nextModelId: string) => {
		const p = nextProvider.trim();
		const m = nextModelId.trim();
		if (!p || !m) return;
		const updated = recordRecentModel(p, m, prefs);
		updatePrefs(updated);
		onSelect(p, m);
		closePopover(true);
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
			setHighlightedIndex((current) => (current + 1) % navigableRows.length);
			return;
		}
		if (event.key === "ArrowUp") {
			event.preventDefault();
			if (navigableRows.length === 0) return;
			setHighlightedIndex((current) => (current - 1 + navigableRows.length) % navigableRows.length);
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

	const activeMeta = findModelMetadata(providers, provider, modelId);
	const triggerLabel = activeMeta?.modelName ?? (modelId?.trim() || "Select model");
	const hasSelection = Boolean(modelId?.trim());

	const renderRow = (row: FlatModelRow, showProviderHint: boolean) => {
		const flatIdx = rowIndexByKey.get(row.rowKey) ?? -1;
		const isHighlighted = flatIdx === activeIndex && flatIdx >= 0;
		const isSelected = provider === row.providerId && modelId === row.model.id;
		const canonicalKey = formatModelKey(row.providerId, row.model.id);
		const isFavorite = favoriteSet.has(canonicalKey);
		const ctxLabel = formatContextWindow(row.model.contextWindow);
		const displayName = row.model.name?.trim() || row.model.id;

		return (
			<div
				key={row.rowKey}
				id={flatIdx >= 0 ? `${listId}-opt-${flatIdx}` : undefined}
				role="option"
				tabIndex={-1}
				aria-selected={isSelected}
				data-model-row={`${row.providerId}/${row.model.id}`}
				data-model-row-index={flatIdx >= 0 ? flatIdx : undefined}
				data-highlighted={isHighlighted ? "" : undefined}
				onMouseEnter={() => {
					if (flatIdx >= 0 && flatIdx !== highlightedIndex) setHighlightedIndex(flatIdx);
				}}
				onClick={() => commitSelection(row.providerId, row.model.id)}
				className={cx(
					"group/row flex h-[28px] w-full cursor-default items-center gap-1.5 rounded-[4px] pr-1 pl-1.5 text-[12.5px] text-ink select-none",
					isHighlighted && "bg-menu-hi",
					!row.configured && "opacity-65",
				)}
			>
				<span className="flex w-4 shrink-0 items-center justify-center text-accent" aria-hidden="true">
					{isSelected ? <CheckGlyph /> : null}
				</span>
				<span className={cx("min-w-0 flex-1 truncate", isSelected && "font-medium")}>
					{displayName}
					{showProviderHint && <span className="ml-1.5 text-[11.5px] font-normal text-subtle">{row.providerName}</span>}
				</span>
				<span className="flex shrink-0 items-center gap-1.5 text-[11px] text-subtle">
					{row.model.reasoning && (
						<span className="inline-flex items-center gap-0.5 text-subtle" data-model-reasoning="">
							<ReasoningGlyph />
							<span>reasoning</span>
						</span>
					)}
					{ctxLabel && (
						<span className="tnum text-subtle" data-model-context="">
							{ctxLabel}
						</span>
					)}
					<button
						type="button"
						tabIndex={-1}
						aria-label={isFavorite ? `Remove ${displayName} from favorites` : `Add ${displayName} to favorites`}
						aria-pressed={isFavorite}
						data-model-favorite-toggle={`${row.providerId}/${row.model.id}`}
						onClick={(event) => {
							event.stopPropagation();
							handleToggleFavorite(row.providerId, row.model.id);
						}}
						className={cx(
							"inline-flex size-5 items-center justify-center rounded-[3px] transition-opacity outline-none hover:bg-hover focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-accent",
							isFavorite ? "text-ink opacity-100" : "text-subtle opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100",
						)}
					>
						<StarGlyph filled={isFavorite} />
					</button>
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

	return (
		<div className={cx("relative inline-flex", className)}>
			<button
				ref={triggerRef}
				type="button"
				disabled={disabled}
				aria-haspopup="dialog"
				aria-expanded={isOpen}
				aria-label={hasSelection ? `Model: ${triggerLabel}` : "Select model"}
				data-model-picker-trigger=""
				data-tip="Switch model"
				data-tip-keys="⌘⇧M"
				onClick={() => setOpen(!isOpen)}
				className={cx(
					"inline-flex h-[26px] max-w-[220px] items-center gap-1.5 rounded-[4px] px-1.5 text-[12px] transition-colors duration-100 outline-none select-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-45",
					hasSelection ? "font-medium text-ink" : "text-muted hover:text-ink",
				)}
			>
				{modelId && <ModelMark model={modelId} size={12} mono className="shrink-0 text-muted" />}
				<span className="min-w-0 truncate">{triggerLabel}</span>
				<ChevronGlyph className={cx("transition-transform duration-100", isOpen && "rotate-180")} />
			</button>

			{isOpen && (
				<Popover
					open
					modal={false}
					onOpenChange={(next, details) => {
						if (next) return;
						if (details.reason === "outside-press" && triggerRef.current?.contains(details.event.target as Node)) return;
						setOpen(false);
					}}
				>
					<PopoverContent
						anchor={triggerRef.current}
						side={side}
						align={align}
						sideOffset={6}
						initialFocus={searchInputRef}
						finalFocus={false}
						onKeyDown={(event) => {
							if (event.key === "Escape") {
								event.preventDefault();
								event.stopPropagation();
								closePopover(true);
							}
						}}
						className="menu-in flex w-[348px] max-w-[calc(100vw-16px)] flex-col overflow-hidden p-0"
						data-model-picker-popover=""
					>
						<div className="border-b border-line p-2">
							<input
								ref={searchInputRef}
								type="search"
								autoFocus
								value={query}
								onChange={(event) => {
									setQuery(event.target.value);
									setHighlightedIndex(0);
								}}
								onKeyDown={handleSearchKeyDown}
								placeholder="Search models or providers…"
								aria-label="Search models"
								role="combobox"
								aria-expanded="true"
								aria-controls={listId}
								aria-activedescendant={activeIndex >= 0 ? `${listId}-opt-${activeIndex}` : undefined}
								data-model-picker-search=""
								className="h-7 w-full rounded-[4px] border border-line-strong bg-page px-2 text-[12.5px] text-ink outline-none placeholder:text-subtle focus:border-accent"
							/>
						</div>

						<div
							ref={listRef}
							id={listId}
							role="listbox"
							aria-label="Models"
							className="max-h-[300px] min-h-0 overflow-y-auto p-1"
							data-model-picker-list=""
						>
							{!hasAnyCatalogMatches && (
								<div className="px-2.5 py-4 text-center text-[12px] text-subtle" data-model-picker-empty="">
									{providers.length === 0 ? "No provider models loaded." : "No matching models."}
								</div>
							)}

							{!isSearching &&
								sections.configuredGroups.length === 0 &&
								sections.favoriteRows.length === 0 &&
								sections.recentRows.length === 0 && (
									<div
										className="mb-1 border-b border-line bg-sidebar/55 px-2.5 py-2.5"
										data-model-picker-unconfigured-cta=""
									>
										<div className="text-[12px] font-medium text-ink">No model providers configured</div>
										<p className="mt-0.5 text-[11.5px] leading-snug text-muted">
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
												className="mt-2 inline-flex h-7 items-center rounded-[4px] bg-ink px-2.5 text-[11.5px] font-medium text-page transition-opacity hover:opacity-90"
											>
												Configure Magpie &amp; Models →
											</button>
										)}
									</div>
								)}

							{sections.favoriteRows.length > 0 && (
								<div className="mb-1" data-model-section="favorites">
									<div className="px-2 pt-1 pb-0.5 text-[11.5px] font-semibold text-subtle">Favorites</div>
									{sections.favoriteRows.map((row) => renderRow(row, true))}
								</div>
							)}

							{sections.recentRows.length > 0 && (
								<div className="mb-1" data-model-section="recent">
									<div className="px-2 pt-1 pb-0.5 text-[11.5px] font-semibold text-subtle">Recent</div>
									{sections.recentRows.map((row) => renderRow(row, true))}
								</div>
							)}

							{sections.configuredGroups.map(({ provider: entry, rows }) => (
								<div key={entry.providerId} className="mb-1" data-model-section={`provider:${entry.providerId}`}>
									<div className="px-2 pt-1 pb-0.5 text-[11.5px] font-semibold text-subtle">{entry.name}</div>
									{rows.map((row) => renderRow(row, false))}
								</div>
							))}

							{sections.unconfiguredGroups.length > 0 && (
								<Collapsible
									open={effectiveUnconfiguredOpen}
									onOpenChange={setUnconfiguredOpen}
									className="mt-1 border-t border-line pt-1"
									data-model-section="unconfigured"
								>
									<CollapsibleTrigger
										type="button"
										data-unconfigured-toggle=""
										className="flex h-[26px] w-full items-center gap-1.5 rounded-[4px] px-2 text-left text-[11.5px] font-semibold text-subtle hover:bg-hover hover:text-muted"
									>
										<SideChevronGlyph open={effectiveUnconfiguredOpen} />
										<span>Unconfigured providers</span>
										<span className="ml-auto tnum font-normal text-subtle">{totalUnconfiguredModels}</span>
									</CollapsibleTrigger>
									<CollapsiblePanel className="mt-0.5 space-y-1">
										{sections.unconfiguredGroups.map(({ provider: entry, rows }) => (
											<div key={entry.providerId} data-unconfigured-provider={entry.providerId}>
												<div className="flex items-center justify-between px-2 pt-1 pb-0.5 text-[11.5px] text-subtle">
													<span className="truncate font-medium opacity-75">{entry.name}</span>
													{canManageProviders && (
														<button
															type="button"
															data-connect-provider={entry.providerId}
															onClick={() => {
																closePopover(false);
																onConnectProvider?.(entry.providerId);
															}}
															className="rounded-[3px] px-1 text-[11px] font-medium text-accent hover:bg-accent-soft"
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

						<div className="border-t border-line bg-sidebar/70 px-2 py-1.5" data-model-picker-footer="">
							<div className="flex items-center justify-between gap-2">
								{canManageProviders && onConnectProvider ? (
									<button
										type="button"
										data-model-connect-provider=""
										onClick={() => {
											closePopover(false);
											onConnectProvider();
										}}
										className="rounded-[4px] px-1.5 py-1 text-[12px] font-medium text-ink hover:bg-hover"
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
									className="rounded-[4px] px-1.5 py-1 text-[11.5px] text-muted hover:bg-hover hover:text-ink"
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
											placeholder="provider (e.g. anthropic)"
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
										<p role="alert" className="text-[11.5px] text-red">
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
					</PopoverContent>
				</Popover>
			)}
		</div>
	);
}
