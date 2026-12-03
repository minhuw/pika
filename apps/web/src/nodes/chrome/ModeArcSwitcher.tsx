/**
 * Game-style Left ↔ Right Magnetic Arc Fan Mode Switcher for Workspace v2 (`docs/specs/DESIGN.workspace.v2.md` §2.3).
 *
 * Renders a single compact resting trigger pill in the 40 px top strip (`Agent` / `Code` / `Write` / `Browser` /
 * `Desktop`), freeing >200 px of horizontal chrome. Clicking (`<=180 ms`) opens a frosted-glass horizontal arc fan
 * ordered `Browser ← Code ← Agent → Write → Desktop` where sweeping the pointer left or right magnetically lifts
 * and magnifies cards (`1.14×`, `-16 px`, `±3.5°` gentle arc tilt). Press-holding (`>180 ms`), sweeping, and
 * releasing commits immediately like a game weapon wheel. Pure iconic craft: crisp 1.5 px stroke vector icon,
 * 1-word label, and optional live activity dot only — zero subtitles, zero instruction hints, zero emojis.
 */

import { type ReactNode, type PointerEvent as ReactPointerEvent, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cx } from "../../components/ui";
import { usePortalContainer } from "../../components/ui-shadcn/portal";
import { getMajorModeMeta, type MajorMode } from "../workspace/majorMode";
import { tip } from "./Tooltips";

export type ModeActivityTone = "accent" | "warn" | "ok";

export interface ModeActivity {
	active?: boolean;
	tone?: ModeActivityTone;
}

export type ModeActivityMap = Partial<Record<MajorMode, ModeActivity>>;

export interface ModeArcSwitcherProps {
	mode: MajorMode;
	onSelectMode: (mode: MajorMode) => void;
	activity?: ModeActivityMap;
	/** Controlled open state so external keyboard shortcuts can summon the arc fan. */
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	/** Optional explicit portal mount target; defaults to Workspace's `PortalContainer` or `document.body`. */
	portalContainer?: HTMLElement | null;
	className?: string;
}

/** Balanced left-to-right arc order with `agent` centered for symmetric left/right sweeping. */
export const ARC_MODE_ORDER: readonly MajorMode[] = ["browser", "code", "agent", "writing", "desktop"] as const;

/** Hold duration threshold (ms) separating quick-click toggle from press-hold-drag-release commit. */
export const ARC_HOLD_THRESHOLD_MS = 180;

const SPRING_TRANSITION =
	"transform 240ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease, background-color 160ms ease, border-color 160ms ease, box-shadow 220ms cubic-bezier(0.22, 1, 0.36, 1)";

function prefersReducedMotion(): boolean {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
	try {
		return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
	} catch {
		return false;
	}
}

function ModeGlyph({ mode, size }: { mode: MajorMode; size: number }) {
	const paths: Record<MajorMode, ReactNode> = {
		agent: <path d="M12 3l1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3z" />,
		code: (
			<>
				<path d="m16 18 6-6-6-6" />
				<path d="m8 6-6 6 6 6" />
			</>
		),
		writing: (
			<>
				<path d="M12 20h9" />
				<path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
			</>
		),
		browser: (
			<>
				<circle cx="12" cy="12" r="9" />
				<path d="M3 12h18" />
				<path d="M12 3a13 13 0 0 1 0 18" />
				<path d="M12 3a13 13 0 0 0 0 18" />
			</>
		),
		desktop: (
			<>
				<rect x="2.5" y="3.5" width="19" height="13" rx="2" />
				<path d="M8 20.5h8" />
				<path d="M12 16.5v4" />
			</>
		),
	};

	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			className="shrink-0"
			aria-hidden="true"
		>
			{paths[mode]}
		</svg>
	);
}

function toneDotClass(tone: ModeActivityTone | undefined): string {
	switch (tone) {
		case "warn":
			return "bg-yellow-glyph";
		case "ok":
			return "bg-green-glyph";
		default:
			return "bg-accent";
	}
}

function resolveOtherModeActivity(currentMode: MajorMode, activity: ModeActivityMap | undefined): ModeActivityTone | undefined {
	if (!activity) return undefined;
	let best: ModeActivityTone | undefined;
	for (const id of ARC_MODE_ORDER) {
		if (id === currentMode) continue;
		const entry = activity[id];
		if (!entry?.active) continue;
		const tone = entry.tone ?? "accent";
		if (tone === "warn") return "warn";
		if (tone === "accent" || !best) best = tone;
	}
	return best;
}

export function ModeArcSwitcher({
	mode,
	onSelectMode,
	activity,
	open: controlledOpen,
	onOpenChange,
	portalContainer,
	className,
}: ModeArcSwitcherProps) {
	const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
	const isControlled = controlledOpen !== undefined;
	const isOpen = isControlled ? controlledOpen : uncontrolledOpen;

	const [focusedMode, setFocusedMode] = useState<MajorMode>(mode);
	const focusedModeRef = useRef<MajorMode>(mode);
	const triggerRef = useRef<HTMLButtonElement | null>(null);
	const arcRowRef = useRef<HTMLDivElement | null>(null);
	const draggingRef = useRef(false);
	const dragMovedRef = useRef(false);
	const downTimeRef = useRef(0);
	const downXRef = useRef(0);
	const dragStartIdxRef = useRef(2);
	const openClientXRef = useRef<number | null>(null);
	const suppressClickRef = useRef(false);
	const prevOpenRef = useRef(false);

	const contextPortal = usePortalContainer();
	const mountTarget =
		portalContainer !== undefined ? portalContainer : (contextPortal ?? (typeof document !== "undefined" ? document.body : null));

	const setOpenState = useCallback(
		(next: boolean) => {
			if (!isControlled) {
				setUncontrolledOpen(next);
			}
			onOpenChange?.(next);
		},
		[isControlled, onOpenChange],
	);

	const updateFocused = useCallback((next: MajorMode) => {
		focusedModeRef.current = next;
		setFocusedMode(next);
	}, []);

	// Sync focused card to current mode whenever the overlay opens (including externally controlled opens).
	useEffect(() => {
		if (isOpen && !prevOpenRef.current) {
			updateFocused(mode);
		}
		if (!isOpen) {
			draggingRef.current = false;
			dragMovedRef.current = false;
			openClientXRef.current = null;
		}
		prevOpenRef.current = isOpen;
	}, [isOpen, mode, updateFocused]);

	const commitMode = useCallback(
		(nextMode: MajorMode) => {
			draggingRef.current = false;
			dragMovedRef.current = false;
			setOpenState(false);
			onSelectMode(nextMode);
		},
		[onSelectMode, setOpenState],
	);

	const cancelAndClose = useCallback(() => {
		draggingRef.current = false;
		dragMovedRef.current = false;
		setOpenState(false);
	}, [setOpenState]);

	// Track left/right magnetic sweep, drag-release commit, and keyboard navigation while open.
	useEffect(() => {
		if (!isOpen) return;
		let clearSuppressTimer: ReturnType<typeof setTimeout> | undefined;

		const handlePointerMove = (event: PointerEvent) => {
			const row = arcRowRef.current;
			if (!row) return;
			const rect = row.getBoundingClientRect();
			if (rect.width <= 0) return;

			if (draggingRef.current) {
				const dx = event.clientX - downXRef.current;
				if (!dragMovedRef.current && Math.abs(dx) < 10) return;
				dragMovedRef.current = true;
				if (event.clientX >= rect.left && event.clientX <= rect.right) {
					const ratio = Math.max(0, Math.min(0.9999, (event.clientX - rect.left) / rect.width));
					const idx = Math.floor(ratio * ARC_MODE_ORDER.length);
					const next = ARC_MODE_ORDER[idx];
					if (next && next !== focusedModeRef.current) updateFocused(next);
				} else {
					// Sweeping left/right directly from the top-right trigger pill moves smoothly from the starting mode.
					const deltaSteps = Math.round(dx / 64);
					const idx = Math.max(0, Math.min(ARC_MODE_ORDER.length - 1, dragStartIdxRef.current + deltaSteps));
					const next = ARC_MODE_ORDER[idx];
					if (next && next !== focusedModeRef.current) updateFocused(next);
				}
				return;
			}

			// After opening via click, ignore tiny hand tremor over the top-right trigger pill until
			// the pointer enters the arc row or moves deliberately.
			if (openClientXRef.current !== null && Math.abs(event.clientX - openClientXRef.current) < 10) {
				if (event.clientX < rect.left || event.clientX > rect.right) return;
			}
			openClientXRef.current = null;
			const ratio = Math.max(0, Math.min(0.9999, (event.clientX - rect.left) / rect.width));
			const idx = Math.floor(ratio * ARC_MODE_ORDER.length);
			const next = ARC_MODE_ORDER[idx];
			if (next && next !== focusedModeRef.current) {
				updateFocused(next);
			}
		};

		const handlePointerUp = () => {
			if (!draggingRef.current) return;
			const heldMs = Date.now() - downTimeRef.current;
			const didDrag = dragMovedRef.current;
			draggingRef.current = false;
			dragMovedRef.current = false;
			// Only commit on release when the user actually swept while holding — a deliberate
			// click (>180 ms without dragging on a trackpad) keeps the arc fan open for selection.
			if (heldMs > ARC_HOLD_THRESHOLD_MS && didDrag) {
				commitMode(focusedModeRef.current);
			}
			// Clear click suppression after the synchronous browser click turn completes.
			clearSuppressTimer = setTimeout(() => {
				suppressClickRef.current = false;
			}, 0);
		};

		const handlePointerCancel = () => {
			draggingRef.current = false;
			dragMovedRef.current = false;
			suppressClickRef.current = false;
		};

		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.metaKey || event.ctrlKey || event.altKey) return;

			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				cancelAndClose();
				triggerRef.current?.focus();
				return;
			}

			if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
				event.preventDefault();
				event.stopPropagation();
				const currentIdx = ARC_MODE_ORDER.indexOf(focusedModeRef.current);
				const baseIdx = currentIdx >= 0 ? currentIdx : 2;
				const delta = event.key === "ArrowRight" ? 1 : -1;
				const nextIdx = (baseIdx + delta + ARC_MODE_ORDER.length) % ARC_MODE_ORDER.length;
				const next = ARC_MODE_ORDER[nextIdx];
				if (next) updateFocused(next);
				return;
			}

			if (event.key === "Home") {
				event.preventDefault();
				event.stopPropagation();
				updateFocused(ARC_MODE_ORDER[0]);
				return;
			}

			if (event.key === "End") {
				event.preventDefault();
				event.stopPropagation();
				updateFocused(ARC_MODE_ORDER[ARC_MODE_ORDER.length - 1]);
				return;
			}

			if (event.key === "Enter" || event.key === " ") {
				event.preventDefault();
				event.stopPropagation();
				commitMode(focusedModeRef.current);
				return;
			}

			if (/^[1-5]$/.test(event.key)) {
				const idx = Number(event.key) - 1;
				const target = ARC_MODE_ORDER[idx];
				if (target) {
					event.preventDefault();
					event.stopPropagation();
					commitMode(target);
				}
			}
		};

		window.addEventListener("pointermove", handlePointerMove);
		window.addEventListener("pointerup", handlePointerUp);
		window.addEventListener("pointercancel", handlePointerCancel);
		window.addEventListener("keydown", handleKeyDown, true);
		return () => {
			if (clearSuppressTimer !== undefined) clearTimeout(clearSuppressTimer);
			window.removeEventListener("pointermove", handlePointerMove);
			window.removeEventListener("pointerup", handlePointerUp);
			window.removeEventListener("pointercancel", handlePointerCancel);
			window.removeEventListener("keydown", handleKeyDown, true);
		};
	}, [cancelAndClose, commitMode, isOpen, updateFocused]);

	const handleTriggerPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
		if (event.button !== undefined && event.button !== 0) return;
		event.preventDefault();
		downTimeRef.current = Date.now();
		downXRef.current = event.clientX;
		openClientXRef.current = event.clientX;
		dragMovedRef.current = false;
		const startIdx = ARC_MODE_ORDER.indexOf(mode);
		dragStartIdxRef.current = startIdx >= 0 ? startIdx : 2;
		suppressClickRef.current = true;
		if (!isOpen) {
			draggingRef.current = true;
			updateFocused(mode);
			setOpenState(true);
		} else {
			draggingRef.current = false;
			setOpenState(false);
			setTimeout(() => {
				suppressClickRef.current = false;
			}, 0);
		}
	};

	const handleTriggerClick = () => {
		if (suppressClickRef.current) {
			suppressClickRef.current = false;
			return;
		}
		if (!isOpen) {
			updateFocused(mode);
			setOpenState(true);
		} else {
			cancelAndClose();
		}
	};

	const currentMeta = getMajorModeMeta(mode);
	const otherActivityTone = resolveOtherModeActivity(mode, activity);
	const reducedMotion = prefersReducedMotion();
	const focusIdx = Math.max(0, ARC_MODE_ORDER.indexOf(focusedMode));

	const overlay =
		isOpen && mountTarget
			? createPortal(
					<div
						role="dialog"
						aria-modal="true"
						aria-label="Mode switcher"
						data-mode-arc-overlay=""
						onClick={cancelAndClose}
						className="fixed inset-0 z-50 flex items-center justify-center px-4 select-none"
						style={{
							background: "color-mix(in srgb, var(--ws-inset, var(--color-page)) 78%, transparent)",
							backdropFilter: "blur(8px)",
							WebkitBackdropFilter: "blur(8px)",
						}}
					>
						<div
							ref={arcRowRef}
							data-mode-arc-row=""
							className="relative flex h-[132px] w-full max-w-[520px] items-end justify-center gap-2.5"
						>
							{ARC_MODE_ORDER.map((id, idx) => {
								const meta = getMajorModeMeta(id);
								const dist = Math.abs(idx - focusIdx);
								const isFocus = idx === focusIdx;
								const isCurrent = id === mode;
								const cardActivity = activity?.[id];
								const scale = isFocus ? 1.14 : dist === 1 ? 0.96 : 0.86;
								const lift = isFocus ? -16 : dist === 1 ? -4 : 6;
								const rot = isFocus ? 0 : (idx - 2) * 3.5;
								const opacity = isFocus ? 1 : dist === 1 ? 0.84 : 0.62;
								const dotRingColor = isFocus ? "var(--color-ink)" : "var(--ws-inset, var(--color-raised))";

								return (
									<button
										key={id}
										type="button"
										data-major-mode={id}
										data-arc-focused={isFocus ? "true" : "false"}
										data-arc-current={isCurrent ? "true" : "false"}
										aria-current={isCurrent ? "true" : undefined}
										onPointerEnter={() => updateFocused(id)}
										onClick={(event) => {
											event.stopPropagation();
											commitMode(id);
										}}
										className={cx(
											"relative flex h-[88px] w-[84px] shrink-0 flex-col items-center justify-center gap-1.5 rounded-2xl border outline-none motion-reduce:transition-none",
											"focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
										)}
										style={{
											transform: `translateY(${lift}px) scale(${scale}) rotate(${rot}deg)`,
											opacity,
											transition: reducedMotion ? "none" : SPRING_TRANSITION,
											background: isFocus ? "var(--color-ink)" : "var(--ws-inset, var(--color-raised))",
											color: isFocus ? "var(--color-page)" : "var(--color-ink)",
											borderColor: isFocus ? "var(--color-ink)" : "var(--ws-line, var(--color-line))",
											boxShadow: isFocus ? "0 12px 28px rgb(15 17 21 / 0.22)" : "0 2px 8px rgb(15 17 21 / 0.06)",
										}}
									>
										<span className="relative inline-flex items-center justify-center">
											<ModeGlyph mode={id} size={20} />
											{cardActivity?.active && (
												<span
													data-mode-activity-dot={id}
													className={cx("absolute -top-0.5 -right-1 size-1.5 rounded-full", toneDotClass(cardActivity.tone))}
													style={{ boxShadow: `0 0 0 2px ${dotRingColor}` }}
													aria-hidden="true"
												/>
											)}
										</span>
										<span className="text-[12px] leading-none font-medium tracking-tight">{meta.shortLabel}</span>
									</button>
								);
							})}
						</div>
					</div>,
					mountTarget,
				)
			: null;

	return (
		<>
			<button
				ref={triggerRef}
				type="button"
				data-mode-switcher-trigger=""
				data-current-mode={mode}
				data-major-mode-trigger={mode}
				data-active={isOpen ? "true" : undefined}
				aria-haspopup="dialog"
				aria-expanded={isOpen}
				onPointerDown={handleTriggerPointerDown}
				onClick={handleTriggerClick}
				{...tip("Switch mode")}
				className={cx(
					"relative inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium text-ink ws-ghost",
					"focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
					className,
				)}
			>
				<ModeGlyph mode={mode} size={13.5} />
				<span className="leading-none">{currentMeta.shortLabel}</span>
				{otherActivityTone && (
					<span
						data-mode-activity-dot="other"
						className={cx("size-[5px] shrink-0 rounded-full", toneDotClass(otherActivityTone))}
						aria-hidden="true"
					/>
				)}
			</button>
			{overlay}
		</>
	);
}
