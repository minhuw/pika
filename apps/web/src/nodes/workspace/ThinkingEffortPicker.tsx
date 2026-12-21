import { ChevronDown } from "lucide-react";
import { type KeyboardEvent, useRef, useState } from "react";
import { KeycapGroup } from "../../components/Keycap";
import { cx } from "../../components/ui";
import { Popover, PopoverContent } from "../../components/ui-shadcn/popover";
import type { AgentThinkingLevel } from "../contract";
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

export function normalizeThinkingLevel(level: AgentThinkingLevel | undefined): AgentThinkingLevel {
	if (!level) return "medium";
	if (level === "max") return "xhigh";
	return THINKING_EFFORT_OPTIONS.some((o) => o.level === level) ? level : "medium";
}

export const thinkingLevelLabel = (level: AgentThinkingLevel | undefined): string =>
	THINKING_EFFORT_OPTIONS.find((o) => o.level === normalizeThinkingLevel(level))?.label ?? "Medium";

/** Cycles to the next thinking effort level (`off -> minimal -> low -> medium -> high -> xhigh -> off`). */
export function cycleThinkingLevel(current: AgentThinkingLevel | undefined): AgentThinkingLevel {
	const normalized: AgentThinkingLevel = current === undefined ? "off" : current === "max" ? "xhigh" : current;
	const index = THINKING_EFFORT_OPTIONS.findIndex((o) => o.level === normalized);
	return THINKING_EFFORT_OPTIONS[index < 0 ? 0 : (index + 1) % THINKING_EFFORT_OPTIONS.length]!.level;
}

function resolveOption(level: AgentThinkingLevel | undefined, includeMax: boolean): ThinkingEffortOption {
	const options = includeMax ? THINKING_EFFORT_OPTIONS_WITH_MAX : THINKING_EFFORT_OPTIONS;
	if (includeMax && level === "max") return options[options.length - 1]!;
	const normalized = normalizeThinkingLevel(level);
	return options.find((o) => o.level === normalized) ?? options[3]!;
}

export interface ThinkingEffortPickerProps {
	value?: AgentThinkingLevel;
	onChange: (level: AgentThinkingLevel) => void;
	reasoningSupported?: boolean;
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
	className?: string;
}

export function ThinkingEffortPicker({
	value,
	onChange,
	reasoningSupported,
	hideWhenUnsupported = false,
	includeMax = false,
	disabled = false,
	open: controlledOpen,
	onOpenChange,
	side = "top",
	align = "start",
	showChevron = true,
	className,
}: ThinkingEffortPickerProps) {
	const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
	const [hoveredLevel, setHoveredLevel] = useState<AgentThinkingLevel | null>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);

	if (reasoningSupported === false) {
		if (hideWhenUnsupported) {
			return <button type="button" hidden disabled aria-hidden="true" tabIndex={-1} data-thinking-picker="" data-thinking-unsupported="true" />;
		}
		return (
			<button
				type="button"
				disabled
				aria-disabled="true"
				aria-label="Thinking not supported by this model"
				data-thinking-picker=""
				data-thinking-unsupported="true"
				data-tip="This model does not support extended thinking"
				className={cx("inline-flex h-[26px] items-center gap-1.5 rounded-[4px] px-1.5 text-[12px] text-subtle/75 opacity-70 select-none", className)}
			>
				<EffortBars bars={0} muted />
				<span>No thinking</span>
			</button>
		);
	}

	const options = includeMax ? THINKING_EFFORT_OPTIONS_WITH_MAX : THINKING_EFFORT_OPTIONS;
	const current = resolveOption(value, includeMax);
	const activeIndex = Math.max(0, options.findIndex((o) => o.level === current.level));
	const hoveredIndex = hoveredLevel ? options.findIndex((o) => o.level === hoveredLevel) : -1;
	const previewIndex = hoveredIndex >= 0 ? hoveredIndex : activeIndex;
	const previewOption = options[previewIndex] ?? current;
	const maxStep = options.length - 1;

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

	const handleGroupKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		const focusedIdx = optionRefs.current.findIndex((el) => el === document.activeElement);
		const baseIdx = focusedIdx >= 0 ? focusedIdx : previewIndex;
		if (event.key === "ArrowRight" || event.key === "ArrowUp") {
			event.preventDefault();
			focusStep(baseIdx + 1);
		} else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
			event.preventDefault();
			focusStep(baseIdx - 1);
		} else if (event.key === "Home") {
			event.preventDefault();
			focusStep(0);
		} else if (event.key === "End") {
			event.preventDefault();
			focusStep(options.length - 1);
		}
	};

	const scaleTag =
		previewOption.level === "off"
			? "OFF"
			: previewOption.level === "max"
				? "MAX"
				: `${previewIndex}/${maxStep}`;

	return (
		<Popover open={isOpen} onOpenChange={setOpen} modal={false}>
			<button
				ref={triggerRef}
				type="button"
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
				className={cx(
					"inline-flex h-[26px] items-center gap-1.5 rounded-[4px] px-1.5 text-[12px] text-muted transition-colors duration-100 outline-none select-none hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-45",
					className,
					isOpen && "bg-hover text-ink",
				)}
			>
				<EffortBars bars={current.bars} />
				<span className="truncate">{current.label}</span>
				{showChevron && <ChevronDown size={11} strokeWidth={1.6} aria-hidden="true" className="shrink-0 opacity-65" />}
			</button>

			<PopoverContent
				anchor={triggerRef}
				side={side}
				align={align}
				sideOffset={6}
				className={cx("p-2.5", includeMax ? "w-[324px]" : "w-[282px]")}
				data-thinking-menu=""
			>
				<div className="flex items-center justify-between gap-2 px-0.5 pb-2">
					<span className="text-[11px] font-medium text-subtle">Thinking effort</span>
					<KeycapGroup keys={["cmd", "shift", "E"]} size="xs" title="Cycle thinking effort" />
				</div>

				<div
					role="radiogroup"
					aria-label="Thinking effort"
					onMouseLeave={() => setHoveredLevel(null)}
					onBlur={(event) => {
						if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
							setHoveredLevel(null);
						}
					}}
					onKeyDown={handleGroupKeyDown}
					className={cx("grid gap-1 rounded-[6px] border border-line bg-soft p-1", includeMax ? "grid-cols-7" : "grid-cols-6")}
				>
					{options.map((option, idx) => {
						const isSelected = option.level === current.level;
						const isHovered = option.level === hoveredLevel;
						const lit = previewIndex > 0 && idx > 0 && idx <= previewIndex;
						const isPeak = idx === previewIndex;
						const litOpacity = isPeak ? 1 : Number((0.46 + (idx / maxStep) * 0.42).toFixed(2));
						const offActive = option.level === "off" && previewIndex === 0;

						return (
							<button
								key={option.level}
								ref={(el) => {
									optionRefs.current[idx] = el;
								}}
								type="button"
								role="radio"
								aria-checked={isSelected}
								onClick={() => commit(option.level)}
								onMouseEnter={() => setHoveredLevel(option.level)}
								onFocus={() => setHoveredLevel(option.level)}
								data-thinking-option={option.level}
								data-selected={isSelected ? "true" : undefined}
								className={cx(
									"relative flex h-[60px] flex-col items-center justify-end gap-1.5 rounded-[4px] border px-0.5 pt-2 pb-1.5 outline-none transition-[background-color,border-color,color] duration-100 select-none focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-accent",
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
								<span className="flex h-[26px] w-full items-end justify-center" aria-hidden="true">
									{option.level === "off" ? (
										<span
											className="mb-[1px] h-[2px] w-[10px] rounded-full transition-[background-color,opacity] duration-100"
											style={{
												background: offActive ? "var(--color-ink)" : "var(--color-line-strong)",
												opacity: offActive ? 0.9 : 0.65,
											}}
										/>
									) : (
										<span
											className="w-[8px] rounded-[2px] transition-[background-color,opacity] duration-100"
											style={{
												height: `${option.stepHeight}px`,
												background: lit ? "var(--color-hud-think)" : "var(--color-line-strong)",
												opacity: lit ? litOpacity : 0.5,
											}}
										/>
									)}
								</span>
								<span
									aria-hidden={option.shortLabel !== option.label ? "true" : undefined}
									className={cx(
										"font-mono text-[11px] leading-none tracking-[-0.02em] tnum",
										isSelected ? "font-semibold text-ink" : isHovered ? "font-medium text-ink" : "font-normal",
									)}
								>
									{option.shortLabel}
								</span>
								{option.shortLabel !== option.label && <span className="sr-only">{option.label}</span>}
							</button>
						);
					})}
				</div>

				<div className="mt-2 flex items-center justify-between gap-2 px-0.5" data-thinking-readout="">
					<div className="flex min-w-0 items-baseline gap-1.5">
						<span className="shrink-0 text-[12px] font-medium text-ink" data-thinking-readout-label="">
							{previewOption.label}
						</span>
						<span aria-hidden="true" className="text-[11px] text-subtle/60">
							·
						</span>
						<span className="min-w-0 truncate text-[11px] text-subtle" data-thinking-readout-desc="">
							{previewOption.description}
						</span>
					</div>
					<span
						className={cx(
							"shrink-0 font-mono text-[11px] leading-none tnum",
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
