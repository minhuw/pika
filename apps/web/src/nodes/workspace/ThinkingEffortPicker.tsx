import { Check, ChevronDown } from "lucide-react";
import { cx } from "../../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuHint,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuTrigger,
} from "../../components/ui-shadcn/dropdown-menu";
import type { AgentThinkingLevel } from "../contract";

export interface ThinkingEffortOption {
	level: AgentThinkingLevel;
	label: string;
	description: string;
	bars: number;
}

export const THINKING_EFFORT_OPTIONS: readonly ThinkingEffortOption[] = [
	{ level: "off", label: "Off", description: "Direct answers", bars: 0 },
	{ level: "minimal", label: "Minimal", description: "Brief reasoning", bars: 1 },
	{ level: "low", label: "Low", description: "Light reasoning", bars: 1 },
	{ level: "medium", label: "Medium", description: "Balanced reasoning", bars: 2 },
	{ level: "high", label: "High", description: "Deep reasoning", bars: 3 },
	{ level: "xhigh", label: "Extra High", description: "Maximum budget", bars: 3 },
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

function EffortBarsGlyph({ bars, muted = false }: { bars: number; muted?: boolean }) {
	return (
		<svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true" className={cx("shrink-0", muted ? "text-subtle/60" : "text-muted")}>
			<rect x="1.5" y="7.5" width="2" height="3" rx="0.5" fill="currentColor" opacity={bars >= 1 ? 1 : 0.25} />
			<rect x="5" y="4.8" width="2" height="5.7" rx="0.5" fill="currentColor" opacity={bars >= 2 ? 1 : 0.25} />
			<rect x="8.5" y="2" width="2" height="8.5" rx="0.5" fill="currentColor" opacity={bars >= 3 ? 1 : 0.25} />
		</svg>
	);
}

export interface ThinkingEffortPickerProps {
	value?: AgentThinkingLevel;
	onChange: (level: AgentThinkingLevel) => void;
	reasoningSupported?: boolean;
	disabled?: boolean;
	side?: "top" | "bottom";
	align?: "start" | "center" | "end";
	className?: string;
}

export function ThinkingEffortPicker({ value, onChange, reasoningSupported, disabled = false, side = "top", align = "start", className }: ThinkingEffortPickerProps) {
	if (reasoningSupported === false) {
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
				<EffortBarsGlyph bars={0} muted />
				<span>No thinking</span>
			</button>
		);
	}

	const normalized = normalizeThinkingLevel(value);
	const current = THINKING_EFFORT_OPTIONS.find((o) => o.level === normalized) ?? THINKING_EFFORT_OPTIONS[3]!;
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				type="button"
				disabled={disabled}
				aria-label={`Thinking effort: ${current.label}`}
				data-thinking-picker=""
				data-thinking-level={current.level}
				data-tip="Thinking effort"
				data-tip-keys="⌘⇧E"
				className={cx(
					"inline-flex h-[26px] items-center gap-1.5 rounded-[4px] px-1.5 text-[12px] text-muted transition-colors duration-100 outline-none select-none hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-45",
					className,
				)}
			>
				<EffortBarsGlyph bars={current.bars} />
				<span className="truncate">{current.label}</span>
				<ChevronDown size={9} strokeWidth={1.6} aria-hidden="true" className="shrink-0 opacity-65" />
			</DropdownMenuTrigger>
			<DropdownMenuContent side={side} align={align} sideOffset={6} className="min-w-[210px]" data-thinking-menu="">
				<DropdownMenuGroup>
					<DropdownMenuLabel>Thinking effort</DropdownMenuLabel>
					{THINKING_EFFORT_OPTIONS.map((option) => {
						const active = option.level === current.level;
						return (
							<DropdownMenuItem
								key={option.level}
								onClick={() => onChange(option.level)}
								data-thinking-option={option.level}
								data-selected={active ? "true" : undefined}
							>
								<DropdownMenuIcon>{active ? <Check size={12} strokeWidth={1.8} aria-hidden="true" /> : null}</DropdownMenuIcon>
								<span className={cx("shrink-0", active && "font-medium")}>{option.label}</span>
								<DropdownMenuHint className="ml-auto">{option.description}</DropdownMenuHint>
							</DropdownMenuItem>
						);
					})}
				</DropdownMenuGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
