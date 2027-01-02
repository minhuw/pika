import { ChevronDown } from "lucide-react";
import { useRef, useState } from "react";
import { uiIcon } from "../../components/icons";
import { KeycapGroup } from "../../components/Keycap";
import { Button, cn, RadioGroup, RadioGroupItem } from "../../components/ui";
import { Popover, PopoverContent } from "../../components/ui/popover";
import type { AgentThinkingLevel } from "../contract";
import { withAlpha } from "../../lib/color";
import { EffortBars } from "./hud/modelIcons";

export interface ThinkingEffortOption {
	level: AgentThinkingLevel;
	label: string;
	shortLabel: string;
	description: string;
	bars: number;
	stepHeight: number;
}

export const THINKING_EFFORT_OPTIONS: readonly ThinkingEffortOption[] = [
	{ level: "off", label: "Off", shortLabel: "Off", description: "No reasoning pass", bars: 0, stepHeight: 0 },
	{ level: "minimal", label: "Minimal", shortLabel: "Min", description: "Quick sanity check", bars: 1, stepHeight: 6 },
	{ level: "low", label: "Low", shortLabel: "Low", description: "Light step-by-step", bars: 1, stepHeight: 10 },
	{ level: "medium", label: "Medium", shortLabel: "Med", description: "Balanced speed & depth", bars: 2, stepHeight: 14 },
	{ level: "high", label: "High", shortLabel: "High", description: "Thorough multi-step", bars: 3, stepHeight: 18 },
	{ level: "xhigh", label: "Extra High", shortLabel: "XHi", description: "Deep analysis budget", bars: 4, stepHeight: 22 },
];

export const THINKING_EFFORT_OPTIONS_WITH_MAX: readonly ThinkingEffortOption[] = [
	...THINKING_EFFORT_OPTIONS,
	{ level: "max", label: "Max", shortLabel: "Max", description: "Unrestricted peak depth", bars: 5, stepHeight: 26 },
];

const THINKING_ORDER: readonly AgentThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Matches `@earendil-works/pi-ai` `clampThinkingLevel`: returns `level` when supported, else walks upward then downward. */
export function clampThinkingToSupported(
	level: AgentThinkingLevel | undefined,
	supported: readonly AgentThinkingLevel[] | undefined,
): AgentThinkingLevel {
	if (!supported || supported.length === 0) return normalizeThinkingLevel(level);
	const requested = level ?? "medium";
	if (supported.includes(requested)) return requested;
	const idx = THINKING_ORDER.indexOf(requested);
	if (idx === -1) return supported[0] ?? "off";
	for (let i = idx; i < THINKING_ORDER.length; i++) {
		const candidate = THINKING_ORDER[i]!;
		if (supported.includes(candidate)) return candidate;
	}
	for (let i = idx - 1; i >= 0; i--) {
		const candidate = THINKING_ORDER[i]!;
		if (supported.includes(candidate)) return candidate;
	}
	return supported[0] ?? "off";
}

export function normalizeThinkingLevel(level: AgentThinkingLevel | undefined): AgentThinkingLevel {
	if (!level) return "medium";
	if (level === "max") return "xhigh";
	return THINKING_EFFORT_OPTIONS.some((o) => o.level === level) ? level : "medium";
}

export const thinkingLevelLabel = (level: AgentThinkingLevel | undefined): string =>
	THINKING_EFFORT_OPTIONS_WITH_MAX.find((o) => o.level === (level ?? "medium"))?.label ?? "Medium";

/** Cycles to the next supported thinking effort level. */
export function cycleThinkingLevel(current: AgentThinkingLevel | undefined, supported?: readonly AgentThinkingLevel[]): AgentThinkingLevel {
	const pool =
		supported && supported.length > 0
			? THINKING_EFFORT_OPTIONS_WITH_MAX.filter((o) => supported.includes(o.level))
			: THINKING_EFFORT_OPTIONS;
	if (pool.length === 0) return "off";
	const effective =
		supported && supported.length > 0
			? clampThinkingToSupported(current, supported)
			: current === undefined
				? "off"
				: current === "max"
					? "xhigh"
					: current;
	const index = pool.findIndex((o) => o.level === effective);
	return pool[index < 0 ? 0 : (index + 1) % pool.length]!.level;
}

function resolveOptions(includeMax: boolean, supported: readonly AgentThinkingLevel[] | undefined): readonly ThinkingEffortOption[] {
	if (supported && supported.length > 0) {
		const filtered = THINKING_EFFORT_OPTIONS_WITH_MAX.filter((o) => supported.includes(o.level));
		if (filtered.length > 0) return filtered;
	}
	return includeMax ? THINKING_EFFORT_OPTIONS_WITH_MAX : THINKING_EFFORT_OPTIONS;
}

function resolveOption(
	level: AgentThinkingLevel | undefined,
	includeMax: boolean,
	supported: readonly AgentThinkingLevel[] | undefined,
): ThinkingEffortOption {
	const options = resolveOptions(includeMax, supported);
	if (supported && supported.length > 0) {
		const clamped = clampThinkingToSupported(level, supported);
		return options.find((o) => o.level === clamped) ?? options[0]!;
	}
	if (includeMax && level === "max") return options[options.length - 1]!;
	const normalized = normalizeThinkingLevel(level);
	return options.find((o) => o.level === normalized) ?? options[3] ?? options[0]!;
}

export interface ThinkingEffortPickerProps {
	value?: AgentThinkingLevel;
	onChange: (level: AgentThinkingLevel) => void;
	reasoningSupported?: boolean;
	/** Explicit thinking levels supported by the active model (from `AgentModelOption.thinkingLevels`). */
	supportedLevels?: readonly AgentThinkingLevel[];
	/** When true, renders a hidden placeholder button if `reasoningSupported === false` (used in ComposerDock). */
	hideWhenUnsupported?: boolean;
	/** Include the peak `max` detent alongside `off..xhigh`. */
	includeMax?: boolean;
	disabled?: boolean;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	side?: "top" | "bottom";
	align?: "start" | "center" | "end";
	showChevron?: boolean;
	showBars?: boolean;
	className?: string;
}

export function ThinkingEffortPicker({
	value,
	onChange,
	reasoningSupported,
	supportedLevels,
	hideWhenUnsupported = false,
	includeMax = false,
	disabled = false,
	open: controlledOpen,
	onOpenChange,
	side = "top",
	align = "start",
	showChevron = true,
	showBars = true,
	className,
}: ThinkingEffortPickerProps) {
	const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
	const [hoveredLevel, setHoveredLevel] = useState<AgentThinkingLevel | null>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const optionRefs = useRef<(HTMLElement | null)[]>([]);

	if (reasoningSupported === false) {
		if (hideWhenUnsupported) {
			return (
				<Button
					type="button"
					variant="ghost"
					hidden
					disabled
					aria-hidden="true"
					tabIndex={-1}
					data-thinking-picker=""
					data-thinking-unsupported="true"
				/>
			);
		}
		return (
			<Button
				type="button"
				variant="ghost"
				disabled
				aria-disabled="true"
				aria-label="Thinking not supported by this model"
				data-thinking-picker=""
				data-thinking-unsupported="true"
				data-tip="This model does not support extended thinking"
				className={cn("h-7 gap-1.5 rounded-xs px-1.5 text-ui text-ink select-none", className)}
			>
				<EffortBars bars={0} muted />
				<span>No thinking</span>
			</Button>
		);
	}

	const options = resolveOptions(includeMax, supportedLevels);
	const current = resolveOption(value, includeMax, supportedLevels);
	const activeIndex = Math.max(
		0,
		options.findIndex((o) => o.level === current.level),
	);
	const hoveredIndex = hoveredLevel ? options.findIndex((o) => o.level === hoveredLevel) : -1;
	const previewIndex = hoveredIndex >= 0 ? hoveredIndex : activeIndex;
	const previewOption = options[previewIndex] ?? current;
	const maxStep = Math.max(1, options.length - 1);

	const isOpen = (controlledOpen ?? uncontrolledOpen) && !disabled;

	const setOpen = (next: boolean) => {
		if (controlledOpen === undefined) setUncontrolledOpen(next);
		if (!next) setHoveredLevel(null);
		onOpenChange?.(next);
	};

	const commit = (level: AgentThinkingLevel) => {
		setOpen(false);
		onChange(level);
	};

	const focusStep = (nextIndex: number) => {
		const clamped = Math.max(0, Math.min(options.length - 1, nextIndex));
		const nextOption = options[clamped];
		if (!nextOption) return;
		setHoveredLevel(nextOption.level);
		optionRefs.current[clamped]?.focus();
	};

	const scaleTag = previewOption.level === "off" ? "OFF" : previewOption.level === "max" ? "MAX" : `${previewIndex}/${maxStep}`;

	return (
		<Popover open={isOpen} onOpenChange={setOpen} modal={false}>
			<Button
				ref={triggerRef}
				type="button"
				variant="ghost"
				disabled={disabled}
				aria-haspopup="dialog"
				aria-expanded={isOpen}
				aria-label={`Thinking effort: ${current.label}`}
				data-thinking-picker=""
				data-thinking-level={current.level}
				data-tip="Thinking effort"
				data-tip-keys="⌘⇧E"
				onClick={() => {
					if (disabled) return;
					setOpen(!isOpen);
				}}
				className={cn(
					"h-7 gap-1.5 rounded-xs px-1.5 text-ui text-ink transition-colors duration-100 select-none",
					className,
					isOpen && "bg-hover text-ink",
				)}
			>
				{showBars && <EffortBars bars={current.bars} className={showChevron ? "hidden @max-[308px]:inline-flex" : undefined} />}
				<span className="truncate @max-[308px]:hidden">{current.label}</span>
				{showChevron && <ChevronDown {...uiIcon(14)} className="shrink-0 text-subtle @max-[308px]:hidden" />}
			</Button>

			<PopoverContent
				anchor={triggerRef}
				side={side}
				align={align}
				sideOffset={6}
				className={cn("p-2.5", includeMax ? "w-[324px]" : "w-[282px]")}
				data-thinking-menu=""
			>
				<div className="flex items-center justify-between gap-2 px-0.5 pb-2">
					<span className="text-meta font-medium text-subtle">Thinking effort</span>
					<KeycapGroup keys={["cmd", "shift", "E"]} size="xs" title="Cycle thinking effort" />
				</div>

				<RadioGroup
					value={previewOption.level}
					onValueChange={(next) => setHoveredLevel(next as AgentThinkingLevel)}
					aria-label="Thinking effort"
					onMouseLeave={() => setHoveredLevel(null)}
					onBlur={(event) => {
						if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
							setHoveredLevel(null);
						}
					}}
					onKeyDownCapture={(event) => {
						if (event.key.startsWith("Arrow")) {
							event.preventBaseUIHandler();
						}
					}}
					onKeyDown={(event) => {
						const focusedIdx = optionRefs.current.findIndex((el) => el === document.activeElement);
						const baseIdx = focusedIdx >= 0 ? focusedIdx : previewIndex;
						if (event.key === "ArrowRight" || event.key === "ArrowUp") {
							event.preventDefault();
							event.preventBaseUIHandler();
							focusStep(baseIdx + 1);
						} else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
							event.preventDefault();
							event.preventBaseUIHandler();
							focusStep(baseIdx - 1);
						} else if (event.key === "Home") {
							event.preventDefault();
							event.preventBaseUIHandler();
							focusStep(0);
						} else if (event.key === "End") {
							event.preventDefault();
							event.preventBaseUIHandler();
							focusStep(options.length - 1);
						}
					}}
					style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
					className="grid gap-1 rounded-sm border border-line bg-soft p-1"
				>
					{options.map((option, idx) => {
						const isSelected = option.level === current.level;
						const isHovered = option.level === hoveredLevel;
						const lit = previewIndex > 0 && idx > 0 && idx <= previewIndex;
						const isPeak = idx === previewIndex;
						const litPercent = isPeak ? 100 : Math.round((0.46 + (idx / maxStep) * 0.42) * 100);
						const offActive = option.level === "off" && previewIndex === 0;

						return (
							<RadioGroupItem
								bare
								key={option.level}
								ref={(el) => {
									optionRefs.current[idx] = el;
								}}
								value={option.level}
								onClick={() => commit(option.level)}
								onKeyDown={(event) => {
									if (event.key === "Enter" || event.key === " ") {
										event.preventDefault();
										event.preventBaseUIHandler();
										commit(option.level);
									}
								}}
								onKeyUp={(event) => {
									if (event.key === " ") {
										event.preventDefault();
										event.preventBaseUIHandler();
									}
								}}
								onMouseEnter={() => setHoveredLevel(option.level)}
								onFocus={() => setHoveredLevel(option.level)}
								data-thinking-option={option.level}
								data-selected={isSelected ? "true" : undefined}
								className={cn(
									"relative flex h-[60px] flex-col items-center justify-end gap-1.5 rounded-xs border px-0.5 pt-2 pb-1.5 transition-[background-color,border-color,color] duration-100 select-none",
									isSelected
										? "border-line-strong bg-raised text-ink shadow-inset"
										: isHovered
											? "border-transparent bg-hover text-ink"
											: "border-transparent text-subtle hover:bg-hover hover:text-ink",
								)}
							>
								{isSelected && (
									<span
										aria-hidden="true"
										className="pointer-events-none absolute top-[4px] h-[2px] w-3 rounded-full"
										style={{ background: option.level === "off" ? "var(--color-ink)" : "var(--color-hud-think)" }}
									/>
								)}
								<span className="flex h-7 w-full items-end justify-center" aria-hidden="true">
									{option.level === "off" ? (
										<span
											className="mb-[1px] h-[2px] w-[10px] rounded-full transition-colors duration-100"
											style={{
												background: withAlpha(offActive ? "var(--color-ink)" : "var(--color-line-strong)", offActive ? 90 : 65),
											}}
										/>
									) : (
										<span
											className="w-[8px] rounded-full transition-colors duration-100"
											style={{
												height: `${option.stepHeight}px`,
												background: withAlpha(lit ? "var(--color-hud-think)" : "var(--color-line-strong)", lit ? litPercent : 50),
											}}
										/>
									)}
								</span>
								<span
									aria-hidden={option.shortLabel !== option.label ? "true" : undefined}
									className={cn(
										"font-mono text-meta leading-none tnum",
										isSelected ? "font-semibold text-ink" : isHovered ? "font-medium text-ink" : "font-normal",
									)}
								>
									{option.shortLabel}
								</span>
								{option.shortLabel !== option.label && <span className="sr-only">{option.label}</span>}
							</RadioGroupItem>
						);
					})}
				</RadioGroup>

				<div className="mt-2 flex items-center justify-between gap-2 px-0.5" data-thinking-readout="">
					<div className="flex min-w-0 items-baseline gap-1.5">
						<span className="shrink-0 text-meta font-medium text-ink" data-thinking-readout-label="">
							{previewOption.label}
						</span>
						<span aria-hidden="true" className="text-meta text-subtle">
							·
						</span>
						<span className="min-w-0 truncate text-meta text-subtle" data-thinking-readout-desc="">
							{previewOption.description}
						</span>
					</div>
					<span
						className={cn(
							"shrink-0 font-mono text-meta leading-none tnum",
							previewOption.level === "max"
								? "font-medium text-[var(--color-hud-think)]"
								: previewOption.level === "off"
									? "text-subtle"
									: "text-muted",
						)}
						data-thinking-readout-scale=""
					>
						{scaleTag}
					</span>
				</div>
			</PopoverContent>
		</Popover>
	);
}
