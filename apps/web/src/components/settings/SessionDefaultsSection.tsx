import { useMemo, useState } from "react";
import type { AgentThinkingLevel } from "../../nodes/contract";
import { SERVICE_TIERS, TIER_META, type ServiceTier } from "../../nodes/workspace/hud/types";
import {
	formatContextWindow,
	formatModelKey,
	type HarnessModelProvider,
	loadModelPreferences,
	type ModelPreferences,
	parseModelKey,
	saveLastSelection,
	toggleFavoriteModel,
} from "../../nodes/workspace/modelPreferences";
import { Icon } from "../icons";
import { cx } from "../ui";
import { Button } from "../ui-shadcn/button";
import { Input } from "../ui-shadcn/input";
import { ToggleGroup, ToggleGroupItem } from "../ui-shadcn/toggle-group";

const THINKING_CHOICES: readonly { id: AgentThinkingLevel; label: string; shortLabel: string }[] = [
	{ id: "off", label: "Off", shortLabel: "Off" },
	{ id: "low", label: "Low", shortLabel: "Low" },
	{ id: "medium", label: "Medium", shortLabel: "Med" },
	{ id: "high", label: "High", shortLabel: "High" },
	{ id: "xhigh", label: "XHigh", shortLabel: "XHigh" },
	{ id: "max", label: "Max", shortLabel: "Max" },
];

interface ModelChoice {
	key: string;
	providerId: string;
	providerName: string;
	modelId: string;
	modelName: string;
	contextWindow?: number;
	configured: boolean;
}

function collectModelChoices(
	providers: readonly HarnessModelProvider[] | undefined,
	prefs: ModelPreferences,
): ModelChoice[] {
	const map = new Map<string, ModelChoice>();

	for (const provider of providers ?? []) {
		for (const model of provider.models) {
			const key = formatModelKey(provider.providerId, model.id);
			if (!key) continue;
			const existing = map.get(key);
			if (!existing || (!existing.configured && provider.configured)) {
				map.set(key, {
					key,
					providerId: provider.providerId,
					providerName: provider.name || provider.providerId,
					modelId: model.id,
					modelName: model.name?.trim() || model.id,
					...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
					configured: provider.configured,
				});
			}
		}
	}

	const ensureSavedKey = (key: string) => {
		if (map.has(key)) return;
		const parsed = parseModelKey(key);
		if (!parsed) return;
		map.set(key, {
			key,
			providerId: parsed.provider,
			providerName: parsed.provider,
			modelId: parsed.modelId,
			modelName: parsed.modelId,
			configured: true,
		});
	};

	if (prefs.lastModel) {
		const lastKey = formatModelKey(prefs.lastModel.provider, prefs.lastModel.modelId);
		if (lastKey) ensureSavedKey(lastKey);
	}
	for (const fav of prefs.favorites) ensureSavedKey(fav);
	for (const rec of prefs.recents) ensureSavedKey(rec);

	return [...map.values()].sort((a, b) => {
		if (a.configured !== b.configured) return a.configured ? -1 : 1;
		return a.modelName.localeCompare(b.modelName);
	});
}

export interface SessionDefaultsSectionProps {
	/** Optional live providers aggregated from connected Workspace nodes. */
	providers?: readonly HarnessModelProvider[];
	onFeedback?: (message: string) => void;
}

export function SessionDefaultsSection({ providers, onFeedback }: SessionDefaultsSectionProps = {}) {
	const [prefs, setPrefs] = useState<ModelPreferences>(() => loadModelPreferences());
	const [pickerOpen, setPickerOpen] = useState(false);
	const [filter, setFilter] = useState("");

	const choices = useMemo(() => collectModelChoices(providers, prefs), [providers, prefs]);
	const choiceByKey = useMemo(() => new Map(choices.map((c) => [c.key, c])), [choices]);

	const activeModelKey = prefs.lastModel ? formatModelKey(prefs.lastModel.provider, prefs.lastModel.modelId) : "";
	const activeChoice = activeModelKey ? choiceByKey.get(activeModelKey) : undefined;
	const activeThinking: AgentThinkingLevel = prefs.lastThinking ?? "medium";
	const activeTier: ServiceTier = prefs.lastServiceTier ?? "standard";

	const filteredChoices = useMemo(() => {
		const q = filter.trim().toLowerCase();
		if (!q) return choices;
		return choices.filter((c) => `${c.modelName} ${c.providerName} ${c.key}`.toLowerCase().includes(q));
	}, [choices, filter]);

	const selectModel = (choice: ModelChoice) => {
		setPrefs((current) => saveLastSelection({ provider: choice.providerId, modelId: choice.modelId }, current));
		setPickerOpen(false);
		onFeedback?.(`Default model set to ${choice.modelName}`);
	};

	const toggleFav = (choice: ModelChoice) => {
		const wasFav = prefs.favorites.includes(choice.key);
		setPrefs((current) => toggleFavoriteModel(choice.providerId, choice.modelId, current));
		onFeedback?.(wasFav ? `Removed ${choice.modelName} from favorites` : `Pinned ${choice.modelName} to favorites`);
	};

	const updateThinking = (thinking: AgentThinkingLevel) => {
		setPrefs((current) => saveLastSelection({ thinking }, current));
		const meta = THINKING_CHOICES.find((item) => item.id === thinking);
		onFeedback?.(`Default thinking set to ${meta?.label ?? thinking}`);
	};

	const updateTier = (serviceTier: ServiceTier) => {
		setPrefs((current) => saveLastSelection({ serviceTier }, current));
		onFeedback?.(`Default service tier set to ${TIER_META[serviceTier].name}`);
	};

	return (
		<section aria-labelledby="client-defaults-title" data-client-defaults-section="">
			<h2 id="client-defaults-title" className="text-[14px] font-semibold text-ink">
				New session defaults
			</h2>
			<p className="mt-0.5 text-[12px] text-muted">
				Preselected model, reasoning effort, and service tier when starting a new Agent or Conversation thread.
			</p>

			<div className="mt-3 border-t border-line">
				{/* Default Model & Favorites */}
				<div className="border-b border-line py-3">
					<div className="flex flex-col justify-between gap-2.5 sm:flex-row sm:items-center">
						<div className="min-w-0 flex-1">
							<div className="text-[13px] font-medium text-ink">Default model</div>
							<div className="text-[12px] text-muted">
								{choices.length > 0
									? "Choose a default model or star quick-pick favorites."
									: "Connect a node or configure Magpie below to browse available models."}
							</div>
						</div>
						<Button
							type="button"
							variant="outline"
							disabled={choices.length === 0}
							onClick={() => setPickerOpen((open) => !open)}
							aria-expanded={pickerOpen}
							data-default-model-trigger=""
						>
							<span className="max-w-[180px] truncate" data-last-model="">
								{activeChoice
									? activeChoice.modelName
									: activeModelKey || (choices.length > 0 ? "Select model" : "Auto")}
							</span>
							{activeChoice && <span className="font-normal text-muted">{activeChoice.providerName}</span>}
							<Icon name={pickerOpen ? "chevronDown" : "chevronRight"} size={12} className="text-subtle" />
						</Button>
					</div>

					{/* Favorites strip */}
					{prefs.favorites.length > 0 && (
						<div className="mt-2.5 flex flex-wrap items-center gap-1.5" data-favorite-models-strip="">
							<span className="inline-flex items-center text-yellow-glyph" title="Favorite models">
								<Icon name="starFill" size={12} />
							</span>
							{prefs.favorites.map((key) => {
								const choice = choiceByKey.get(key);
								const parsed = parseModelKey(key);
								const label = choice?.modelName ?? parsed?.modelId ?? key;
								const isDefault = key === activeModelKey;
								return (
									<button
										key={key}
										type="button"
										onClick={() => {
											if (choice) selectModel(choice);
											else if (parsed) {
												setPrefs((cur) => saveLastSelection({ provider: parsed.provider, modelId: parsed.modelId }, cur));
												onFeedback?.(`Default model set to ${label}`);
											}
										}}
										data-favorite-model-chip={key}
										className={cx(
											"inline-flex h-6 items-center rounded-[4px] px-2 text-[12px] font-medium transition-colors duration-[120ms]",
											isDefault
												? "bg-accent text-on-accent"
												: "border border-line bg-page text-ink hover:bg-hover",
										)}
									>
										{label}
									</button>
								);
							})}
						</div>
					)}

					{pickerOpen && choices.length > 0 && (
						<div className="mt-3 border-t border-line pt-2.5" data-default-model-picker="">
							<Input
								type="search"
								value={filter}
								onChange={(event) => setFilter(event.target.value)}
								placeholder="Filter models or star favorites…"
								aria-label="Filter models"
								data-default-model-filter=""
								className="font-sans"
							/>
							<div className="mt-2 max-h-[210px] overflow-y-auto border-t border-line">
								{filteredChoices.length === 0 ? (
									<p className="py-2.5 text-[12px] text-muted">No models match “{filter}”.</p>
								) : (
									filteredChoices.map((choice) => {
										const isFav = prefs.favorites.includes(choice.key);
										const isDef = choice.key === activeModelKey;
										const ctx = formatContextWindow(choice.contextWindow);
										return (
											<div
												key={choice.key}
												data-model-choice={choice.key}
												className="flex items-center justify-between gap-2 border-b border-line px-1 py-1.5 transition-colors duration-[120ms] hover:bg-hover"
											>
												<button
													type="button"
													onClick={() => selectModel(choice)}
													data-pick-default-model={choice.key}
													className="flex min-w-0 flex-1 items-center gap-2 text-left"
												>
													<span className="truncate text-[13px] font-medium text-ink">{choice.modelName}</span>
													<span className="shrink-0 text-[11px] text-subtle tnum">
														{choice.providerName}
														{ctx ? ` · ${ctx}` : ""}
													</span>
													{isDef && (
														<span className="inline-flex items-center text-green" title="Current default model">
															<Icon name="checkCircle" size={13} />
														</span>
													)}
												</button>
												<button
													type="button"
													onClick={() => toggleFav(choice)}
													title={isFav ? `Remove ${choice.modelName} from favorites` : `Star ${choice.modelName}`}
													aria-label={isFav ? `Remove ${choice.modelName} from favorites` : `Star ${choice.modelName}`}
													data-toggle-favorite-model={choice.key}
													className={cx(
														"inline-flex size-6 shrink-0 items-center justify-center rounded-[4px] transition-colors duration-[120ms] hover:bg-hover",
														isFav ? "text-yellow-glyph" : "text-subtle hover:text-ink",
													)}
												>
													<Icon name={isFav ? "starFill" : "star"} size={13} />
												</button>
											</div>
										);
									})
								)}
							</div>
						</div>
					)}
				</div>

				{/* Thinking effort */}
				<div className="flex flex-col justify-between gap-2.5 border-b border-line py-3 sm:flex-row sm:items-center">
					<div className="min-w-0 flex-1">
						<div className="text-[13px] font-medium text-ink">Thinking effort</div>
						<div className="text-[12px] text-muted">Adjustable per thread in the bottom composer.</div>
					</div>
					<ToggleGroup
						size="sm"
						aria-label="Default thinking effort"
						value={[activeThinking]}
						onValueChange={(values) => {
							const next = values[0] as AgentThinkingLevel | undefined;
							if (next) updateThinking(next);
						}}
					>
						{THINKING_CHOICES.map((opt) => (
							<ToggleGroupItem
								key={opt.id}
								size="sm"
								value={opt.id}
								data-default-thinking={opt.id}
								title={opt.label}
							>
								{opt.shortLabel}
							</ToggleGroupItem>
						))}
					</ToggleGroup>
				</div>

				{/* Service tier */}
				<div className="flex flex-col justify-between gap-2.5 border-b border-line py-3 sm:flex-row sm:items-center">
					<div className="min-w-0 flex-1">
						<div className="text-[13px] font-medium text-ink">Service tier</div>
						<div className="text-[12px] text-muted">Speed vs. cost preference when supported by the provider.</div>
					</div>
					<ToggleGroup
						size="sm"
						aria-label="Default service tier"
						value={[activeTier]}
						onValueChange={(values) => {
							const next = values[0] as ServiceTier | undefined;
							if (next) updateTier(next);
						}}
					>
						{SERVICE_TIERS.map((tier) => (
							<ToggleGroupItem key={tier} size="sm" value={tier} data-default-tier={tier}>
								{TIER_META[tier].name}
							</ToggleGroupItem>
						))}
					</ToggleGroup>
				</div>
			</div>
		</section>
	);
}
