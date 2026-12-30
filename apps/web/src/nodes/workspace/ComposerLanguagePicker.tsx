import { Check, Languages } from "lucide-react";
import { type FormEvent, useMemo, useRef, useState } from "react";
import { uiIcon } from "../../components/icons";
import { Button, cn, IconButton, Pressable } from "../../components/ui";
import { Input } from "../../components/ui/input";
import { Popover, PopoverContent } from "../../components/ui/popover";
import { normalizeAgentLanguage } from "../contract";
import { COMPOSER_LANGUAGE_PRESETS } from "./sessionLanguage";

const sameLang = (a: string | undefined, b: string | undefined): boolean =>
	a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

export interface ComposerLanguagePickerProps {
	/** Currently active response language (`undefined` = Auto). */
	language?: string;
	/** Pinned default language for a live session (`undefined` on draft or Auto-pinned threads). */
	sessionDefault?: string;
	/** Whether the live session has already pinned its default language on turn 1. */
	pinned?: boolean;
	/** Whether the picker is temporarily unavailable (e.g. disconnected or agent streaming). */
	disabled?: boolean;
	/** Optional reason shown in the tooltip when disabled during a running turn. */
	disabledHint?: string;
	compact?: boolean;
	onOpen?: () => void;
	onSelect: (language: string | undefined) => void | Promise<void>;
}

export function ComposerLanguagePicker({
	language,
	sessionDefault,
	pinned = false,
	disabled = false,
	disabledHint,
	compact = false,
	onOpen,
	onSelect,
}: ComposerLanguagePickerProps) {
	const [open, setOpen] = useState(false);
	const [customDraft, setCustomDraft] = useState("");
	const [customError, setCustomError] = useState<string | null>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);

	const active = normalizeAgentLanguage(language);
	const base = normalizeAgentLanguage(sessionDefault);
	const switched = pinned && active !== undefined && !sameLang(active, base);
	const showAutoOption = !pinned || base === undefined;

	const options = useMemo(() => {
		const list: string[] = [];
		const pushUnique = (name: string | undefined) => {
			if (!name) return;
			if (list.some((item) => sameLang(item, name))) return;
			list.push(name);
		};
		for (const preset of COMPOSER_LANGUAGE_PRESETS) pushUnique(preset);
		pushUnique(base);
		pushUnique(active);
		return list;
	}, [active, base]);

	const commit = (next: string | undefined) => {
		setOpen(false);
		setCustomDraft("");
		setCustomError(null);
		try {
			const res = onSelect(next);
			if (res && typeof (res as PromiseLike<unknown>).then === "function") {
				void Promise.resolve(res).catch(() => {});
			}
		} catch {
			/* handled by caller */
		}
	};

	const handleCustomSubmit = (event: FormEvent) => {
		event.preventDefault();
		const normalized = normalizeAgentLanguage(customDraft);
		if (!normalized) {
			setCustomError('1–40 chars, not "reset" or "default".');
			return;
		}
		commit(normalized);
	};

	const tipText = disabledHint
		? disabledHint
		: switched && base
			? `Response language: ${active} (session default: ${base})`
			: active
				? `Response language: ${active}`
				: "Response language: Auto";

	return (
		<Popover
			open={open && !disabled}
			onOpenChange={(next) => {
				setOpen(next);
				if (next) {
					setCustomError(null);
					onOpen?.();
				}
			}}
			modal={false}
		>
			<Pressable
				ref={triggerRef}
				type="button"
				disabled={disabled}
				aria-haspopup="dialog"
				aria-expanded={open && !disabled}
				aria-label={active ? `Response language: ${active}` : "Response language: Auto"}
				data-language-picker=""
				data-active-language={active ?? "auto"}
				data-language-switched={switched ? "true" : undefined}
				data-tip={tipText}
				onClick={() => {
					if (disabled) return;
					setOpen((cur) => {
						const next = !cur;
						if (next) {
							setCustomError(null);
							onOpen?.();
						}
						return next;
					});
				}}
				className={cn(
					"inline-flex h-7 items-center gap-1.5 rounded-sm px-2 text-ui transition-colors duration-[120ms] outline-none select-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-blue-glyph disabled:opacity-45",
					open && "bg-hover",
					switched ? "font-medium text-ink" : "text-muted hover:text-ink",
				)}
			>
				<Languages {...uiIcon(14)} className="shrink-0" />
				{active ? <span className="max-w-[84px] truncate">{active}</span> : !compact && <span className="truncate">Auto</span>}
			</Pressable>

			<PopoverContent anchor={triggerRef} side="top" align="end" sideOffset={6} className="w-[224px] p-1" data-language-menu="">
				<div className="flex items-center justify-between gap-2 px-2 py-1">
					<span className="text-meta font-medium text-subtle">Response language</span>
					{switched && (
						<Button
							type="button"
							onClick={() => commit(undefined)}
							data-language-reset=""
							className="rounded-xs px-1.5 py-0.5 text-meta font-medium text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink"
							variant="ghost"
							size="xs"
						>
							Reset
						</Button>
					)}
				</div>

				<div className="space-y-0.5">
					{showAutoOption && (
						<Pressable
							type="button"
							onClick={() => commit(undefined)}
							data-language-option="auto"
							data-selected={!active ? "true" : undefined}
							className="flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left text-ui text-ink transition-colors duration-[120ms] hover:bg-hover"
							variant="row"
						>
							<span className="inline-flex size-3.5 shrink-0 items-center justify-center text-ink">
								{!active && <Check {...uiIcon(14)} />}
							</span>
							<span className={cn("min-w-0 flex-1 truncate", !active && "font-medium")}>Auto</span>
							<span className="shrink-0 text-meta text-subtle">Follow prompt</span>
						</Pressable>
					)}

					{options.map((name) => {
						const isSelected = sameLang(active, name);
						const isDefault = pinned && sameLang(base, name);
						return (
							<Pressable
								key={name}
								type="button"
								onClick={() => commit(isDefault ? undefined : name)}
								data-language-option={name}
								data-selected={isSelected ? "true" : undefined}
								className="flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left text-ui text-ink transition-colors duration-[120ms] hover:bg-hover"
								variant="row"
							>
								<span className="inline-flex size-3.5 shrink-0 items-center justify-center text-ink">
									{isSelected && <Check {...uiIcon(14)} />}
								</span>
								<span className={cn("min-w-0 flex-1 truncate", isSelected && "font-medium")}>{name}</span>
								{isDefault && <span className="shrink-0 text-meta text-subtle">Default</span>}
							</Pressable>
						);
					})}
				</div>

				<form onSubmit={handleCustomSubmit} className="mt-1 border-t border-line px-1.5 pt-1.5 pb-1">
					<div className="flex items-center gap-1">
						<Input
							type="text"
							value={customDraft}
							onChange={(event) => {
								setCustomDraft(event.target.value);
								if (customError) setCustomError(null);
							}}
							maxLength={40}
							placeholder="Custom (e.g. Français)…"
							aria-label="Custom response language"
							data-language-custom-input=""
							className="h-6 min-w-0 flex-1 rounded-xs border border-line bg-page px-2 font-sans text-ui text-ink outline-none placeholder:text-subtle focus:border-blue-glyph"
						/>
						<IconButton
							type="submit"
							disabled={!customDraft.trim()}
							data-language-custom-apply=""
							className="inline-flex size-6 shrink-0 items-center justify-center rounded-xs bg-ink text-page transition-opacity duration-[120ms] hover:opacity-85 disabled:opacity-30"
							label="Apply custom language"
						>
							<Check {...uiIcon(14)} />
						</IconButton>
					</div>
					{customError && (
						<p role="alert" data-language-custom-error="" className="mt-1 px-0.5 text-meta text-red">
							{customError}
						</p>
					)}
				</form>
			</PopoverContent>
		</Popover>
	);
}
