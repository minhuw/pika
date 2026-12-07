import { useMemo } from "react";
import { cx } from "../../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuHint,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../../components/ui-shadcn/dropdown-menu";

const RUNTIME_MODE_INFO: Readonly<Record<string, { label: string; description: string }>> = {
	goal: {
		label: "Goal",
		description: "Goal mode is active — autonomous multi-step execution toward the stated objective.",
	},
	herder: {
		label: "Herder",
		description: "Herder workflow is active — structured plan, execution, and verification run.",
	},
	swarm: {
		label: "Swarm",
		description: "Swarm mode is active — collaborating with peer agents on the shared message board.",
	},
};

function runtimeModeMeta(mode: string): { label: string; description: string } {
	const known = RUNTIME_MODE_INFO[mode];
	if (known) return known;
	const label = mode.length > 0 ? mode[0]!.toUpperCase() + mode.slice(1) : mode;
	return { label, description: `Runtime mode "${mode}" is active in this session.` };
}

function ModeGlyph({ selfdrive }: { selfdrive: boolean }) {
	return selfdrive ? (
		<svg
			width="12"
			height="12"
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.45}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className="shrink-0 text-accent"
		>
			<path d="M9.2 2 3.8 9h4.4L6.8 14l5.4-7H7.8L9.2 2Z" />
		</svg>
	) : (
		<svg
			width="12"
			height="12"
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.45}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className="shrink-0 text-muted"
		>
			<circle cx="8" cy="8" r="5.5" />
			<circle cx="8" cy="8" r="1.6" />
			<path d="M8 2.5v2M8 11.5v2M2.5 8h2M11.5 8h2" />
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
			strokeWidth={1.6}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<path d="M3.5 8.4 6.6 11.4 12.5 4.6" />
		</svg>
	);
}

function ChevronGlyph() {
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
			className="shrink-0 opacity-65"
		>
			<path d="M2.25 3.75 5 6.5l2.75-2.75" />
		</svg>
	);
}

export interface ModeStatusPillProps {
	/** Live session modes reported by `agent-host` (e.g. `["selfdrive", "goal", "herder", "swarm"]`). */
	sessionModes?: readonly string[];
	/** Optional explicit controlled override for Selfdrive (useful before session spawn, e.g. in `DraftThreadView`). */
	selfdrive?: boolean;
	onToggleSelfdrive?: (nextEnabled: boolean) => void;
	/** Shows a subtle bottom hairline sweep when a selfdrive toggle mutation exceeds 350ms in flight. */
	syncing?: boolean;
	disabled?: boolean;
	side?: "top" | "bottom";
	align?: "start" | "center" | "end";
	className?: string;
}

/**
 * Native Pika execution mode selector built on Base UI `DropdownMenu`.
 * Toggles between Interactive (default) and Selfdrive (autonomous with standing-approval guards),
 * and renders quiet neutral-framed indicator chips for active runtime modes (`goal`, `herder`, `swarm`).
 */
export function ModeStatusPill({
	sessionModes,
	selfdrive,
	onToggleSelfdrive,
	syncing = false,
	disabled = false,
	side = "top",
	align = "start",
	className,
}: ModeStatusPillProps) {
	const normalizedModes = useMemo(() => {
		const out: string[] = [];
		const seen = new Set<string>();
		for (const raw of sessionModes ?? []) {
			const clean = raw.trim().toLowerCase();
			if (!clean || seen.has(clean)) continue;
			seen.add(clean);
			out.push(clean);
		}
		return out;
	}, [sessionModes]);

	const isSelfdrive = selfdrive ?? normalizedModes.includes("selfdrive");
	const extraModes = useMemo(() => normalizedModes.filter((mode) => mode !== "selfdrive" && mode !== "interactive"), [normalizedModes]);

	const modeLabel = isSelfdrive ? "Selfdrive" : "Interactive";

	return (
		<div className={cx("inline-flex items-center gap-1", className)} data-mode-bar="">
			<DropdownMenu>
				<DropdownMenuTrigger
					type="button"
					disabled={disabled || !onToggleSelfdrive}
					aria-label={`Mode: ${modeLabel}`}
					data-mode-pill=""
					data-mode={isSelfdrive ? "selfdrive" : "interactive"}
					data-tip={
						isSelfdrive
							? "Selfdrive mode — autonomous execution with standing-approval guards"
							: "Interactive mode — asks before guarded approvals"
					}
					className={cx(
						"relative inline-flex h-[26px] items-center gap-1.5 overflow-hidden rounded-[6px] px-2 text-[12px] ws-ghost outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-45",
						isSelfdrive && "bg-[var(--ws-active,var(--color-hover))] text-ink",
					)}
				>
					{syncing && (
						<span
							aria-hidden="true"
							data-mode-syncing-hairline=""
							className="pika-hairline-sweep pointer-events-none absolute inset-x-0 bottom-0 h-[1.5px]"
						/>
					)}
					<ModeGlyph selfdrive={isSelfdrive} />
					<span className={cx("truncate", isSelfdrive && "font-medium")}>{modeLabel}</span>
					<ChevronGlyph />
				</DropdownMenuTrigger>
				<DropdownMenuContent side={side} align={align} sideOffset={6} className="min-w-[235px]" data-mode-menu="">
					<DropdownMenuGroup>
						<DropdownMenuLabel>Execution mode</DropdownMenuLabel>
						<DropdownMenuItem
							onClick={() => {
								if (isSelfdrive) onToggleSelfdrive?.(false);
							}}
							data-mode-option="interactive"
							data-selected={!isSelfdrive ? "true" : undefined}
						>
							<DropdownMenuIcon>{!isSelfdrive ? <CheckGlyph /> : null}</DropdownMenuIcon>
							<span className={cx("shrink-0", !isSelfdrive && "font-medium")}>Interactive</span>
							<DropdownMenuHint className="ml-auto">Ask on approvals</DropdownMenuHint>
						</DropdownMenuItem>
						<DropdownMenuItem
							onClick={() => {
								if (!isSelfdrive) onToggleSelfdrive?.(true);
							}}
							data-mode-option="selfdrive"
							data-selected={isSelfdrive ? "true" : undefined}
						>
							<DropdownMenuIcon>{isSelfdrive ? <CheckGlyph /> : null}</DropdownMenuIcon>
							<span className={cx("shrink-0", isSelfdrive && "font-medium")}>Selfdrive</span>
							<DropdownMenuHint className="ml-auto">Autonomous guards</DropdownMenuHint>
						</DropdownMenuItem>
					</DropdownMenuGroup>
					{extraModes.length > 0 && (
						<>
							<DropdownMenuSeparator />
							<div className="px-2 py-1 text-[11.5px] text-subtle">
								Active modes: {extraModes.map((m) => runtimeModeMeta(m).label).join(", ")}
							</div>
						</>
					)}
				</DropdownMenuContent>
			</DropdownMenu>

			{extraModes.map((mode) => {
				const meta = runtimeModeMeta(mode);
				return (
					<span
						key={mode}
						role="status"
						aria-label={`${meta.label}: ${meta.description}`}
						data-runtime-mode={mode}
						data-tip={meta.description}
						className="inline-flex h-[22px] items-center rounded-[5px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 text-[11px] font-medium text-muted select-none"
					>
						{meta.label}
					</span>
				);
			})}
		</div>
	);
}
