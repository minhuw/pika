import { type FormEvent, useState } from "react";
import { normalizeAgentLanguage } from "../../nodes/contract";
import { loadDefaultLanguage, saveDefaultLanguage } from "../../nodes/workspace/modelPreferences";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";

const AUTO_PRESET = "__auto__";

export const RESPONSE_LANGUAGE_PRESETS: readonly { value: string; label: string }[] = [
	{ value: AUTO_PRESET, label: "Auto" },
	{ value: "简体中文", label: "简体中文" },
	{ value: "繁體中文", label: "繁體中文" },
	{ value: "English", label: "English" },
	{ value: "日本語", label: "日本語" },
	{ value: "한국어", label: "한국어" },
];

const PRESET_VALUES = new Set(RESPONSE_LANGUAGE_PRESETS.filter((p) => p.value !== AUTO_PRESET).map((p) => p.value.toLowerCase()));

function matchingPresetValue(language: string | undefined): string | undefined {
	if (!language) return AUTO_PRESET;
	const lower = language.toLowerCase();
	return RESPONSE_LANGUAGE_PRESETS.find((p) => p.value !== AUTO_PRESET && p.value.toLowerCase() === lower)?.value;
}

export interface ResponseLanguageSectionProps {
	onFeedback?: (message: string) => void;
}

export function ResponseLanguageSection({ onFeedback }: ResponseLanguageSectionProps = {}) {
	const [activeLanguage, setActiveLanguage] = useState<string | undefined>(() => loadDefaultLanguage());
	const matchedPreset = matchingPresetValue(activeLanguage);
	const isCustomActive = Boolean(activeLanguage && matchedPreset === undefined);

	const [customOpen, setCustomOpen] = useState(() => isCustomActive);
	const [customDraft, setCustomDraft] = useState(() => (isCustomActive && activeLanguage ? activeLanguage : ""));
	const [customError, setCustomError] = useState<string | null>(null);

	const applyLanguage = (next: string | undefined, opts?: { keepCustomOpen?: boolean }) => {
		const saved = saveDefaultLanguage(next);
		setActiveLanguage(saved);
		setCustomError(null);
		if (!opts?.keepCustomOpen) setCustomOpen(false);
		onFeedback?.(saved ? `Default response language set to ${saved}` : "Default response language set to Auto");
	};

	const handlePresetChange = (values: string[]) => {
		const next = values[0];
		if (next === undefined) return;
		setCustomDraft("");
		applyLanguage(next === AUTO_PRESET ? undefined : next);
	};

	const handleToggleCustom = () => {
		setCustomError(null);
		setCustomOpen((open) => {
			const nextOpen = !open;
			if (nextOpen && isCustomActive && activeLanguage) setCustomDraft(activeLanguage);
			return nextOpen;
		});
	};

	const handleCustomSubmit = (event: FormEvent) => {
		event.preventDefault();
		const raw = customDraft;
		if (!raw.trim()) {
			setCustomDraft("");
			applyLanguage(undefined);
			return;
		}
		const normalized = normalizeAgentLanguage(raw);
		if (!normalized) {
			setCustomError('Enter 1–40 characters with no control characters (cannot be "reset" or "default").');
			return;
		}
		const isPreset = PRESET_VALUES.has(normalized.toLowerCase());
		const canonical = isPreset ? (matchingPresetValue(normalized) ?? normalized) : normalized;
		setCustomDraft(isPreset ? "" : canonical);
		applyLanguage(canonical, { keepCustomOpen: !isPreset });
	};

	return (
		<section aria-labelledby="client-language-title" data-client-language-section="">
			<h2 id="client-language-title" className="text-ui font-semibold text-ink">
				Response language
			</h2>
			<div className="mt-3 border-t border-line">
				<div className="border-b border-line py-3">
					<div className="flex items-start justify-between gap-4">
						<div className="min-w-0 flex-1">
							<div className="text-ui font-medium text-ink">Default language</div>
							<div className="text-meta text-muted">
								{activeLanguage ? (
									<>
										Pinned at the start of new agents and conversations without breaking prompt cache. Switch per agent or conversation with{" "}
										<code className="code-chip">/language</code>.
									</>
								) : (
									<>
										Follows your prompt language (or the node&apos;s <code className="code-chip">language.json</code> if set). Switch per
										agent or conversation with <code className="code-chip">/language</code>.
									</>
								)}
							</div>
						</div>
						<span className="shrink-0" data-default-language-value="">
							<Badge variant={activeLanguage ? "accent" : "neutral"}>{activeLanguage ?? "Auto"}</Badge>
						</span>
					</div>

					<div className="mt-2.5 flex flex-wrap items-center gap-2">
						<ToggleGroup
							size="sm"
							aria-label="Default response language"
							value={matchedPreset !== undefined ? [matchedPreset] : []}
							onValueChange={handlePresetChange}
						>
							{RESPONSE_LANGUAGE_PRESETS.map((preset) => (
								<ToggleGroupItem
									key={preset.value}
									size="sm"
									value={preset.value}
									data-default-language-option={preset.value === AUTO_PRESET ? "auto" : preset.value}
								>
									{preset.label}
								</ToggleGroupItem>
							))}
						</ToggleGroup>
						<Button
							type="button"
							variant="outline"
							onClick={handleToggleCustom}
							aria-expanded={customOpen}
							data-default-language-custom-toggle=""
							className={isCustomActive && !customOpen ? "border-accent text-ink" : undefined}
						>
							{isCustomActive && !customOpen ? activeLanguage : "Custom…"}
						</Button>
					</div>

					{customOpen && (
						<form onSubmit={handleCustomSubmit} className="mt-2.5 space-y-1.5" data-default-language-custom-form="">
							<div className="flex flex-wrap items-center gap-2">
								<Input
									type="text"
									value={customDraft}
									onChange={(event) => {
										setCustomDraft(event.target.value);
										if (customError) setCustomError(null);
									}}
									placeholder="e.g. Français, Deutsch, Español"
									aria-label="Custom response language"
									maxLength={40}
									data-default-language-custom-input=""
									className="h-7 max-w-[240px] font-sans text-meta"
								/>
								<Button type="submit" data-default-language-custom-apply="">
									Apply
								</Button>
								{activeLanguage && (
									<Button
										type="button"
										variant="ghost"
										onClick={() => {
											setCustomDraft("");
											applyLanguage(undefined);
										}}
										data-default-language-custom-clear=""
									>
										Reset to Auto
									</Button>
								)}
							</div>
							{customError && (
								<p role="alert" data-default-language-custom-error="" className="text-meta text-red">
									{customError}
								</p>
							)}
						</form>
					)}
				</div>
			</div>
		</section>
	);
}
