/**
 * Compact Left ↔ Right Magnetic Arc Fan Mode Switcher for Workspace v2 (`docs/specs/DESIGN_SYSTEM.md`, "Bar").
 *
 * Renders a single compact resting trigger pill in the top strip (`Agent` / `Code` / `Write` / `Browser` /
 * `Desktop`). Opens as a compact centered floating arc fan (no full-screen blur backdrop) ordered
 * `Browser ← Code ← Agent → Write → Desktop` with `1`–`5` `<Keycap>` badges via:
 * - Solo-holding `Ctrl` (`>= 250 ms` without other keys/pointer actions): press `1`–`5` while holding `Ctrl` to
 *   switch immediately, arrow left/right + release `Ctrl` to commit, or release `Ctrl` alone to dismiss.
 * - Quick-clicking the trigger pill or pressing `mode.switcher` (`⌘⌃M` / `Ctrl+Shift+Alt+M`): press `1`–`5`,
 *   arrow + `Enter`/`Space`, hover/click a card, or press `Esc` / click outside to close.
 * - Press-holding (`> 180 ms`) the trigger pill, sweeping left/right, and releasing to commit.
 */

import { Code, FileText, Globe, Monitor, PencilLine, Sparkles } from "lucide-react";
import { type PointerEvent as ReactPointerEvent, useCallback, useEffect, useRef, useState } from "react";
import { UI_ICON_STROKE } from "../../components/icons";
import { Keycap } from "../../components/Keycap";
import { Button, cn, Dialog, DialogContent, Pressable } from "../../components/ui";
import { getMajorModeMeta, type MajorMode } from "../workspace/majorMode";
import { tip } from "./Tooltips";

export type ModeActivityTone = "accent" | "warn" | "ok";

export interface ModeActivity {
	active?: boolean;
	tone?: ModeActivityTone;
}

/** What the switcher lists: the session's Major Modes, and the one entry that opens Documents (its modes follow from the open document). */
export type SwitcherEntry = MajorMode | "documents";

export type ModeActivityMap = Partial<Record<MajorMode, ModeActivity>>;

export interface ModeArcSwitcherProps {
	mode: SwitcherEntry;
	onSelectMode: (mode: SwitcherEntry) => void;
	/** Lists the `Documents` entry; off on a server without the document backend. */
	documents?: boolean;
	activity?: ModeActivityMap;
	/** Controlled open state so external keyboard shortcuts can summon the switcher. */
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	/** Optional explicit portal mount target; defaults to Workspace's `PortalContainer` or `document.body`. */
	portalContainer?: HTMLElement | null;
	className?: string;
}

/** Balanced left-to-right mode order with `agent` centered (`1`–`5` hotkeys match this order). */
export const ARC_MODE_ORDER: readonly MajorMode[] = ["browser", "code", "agent", "writing", "desktop"] as const;

/** The same order with `Documents` appended, so the hotkeys `1`–`5` keep their modes. */
export const ARC_ORDER_WITH_DOCUMENTS: readonly SwitcherEntry[] = [...ARC_MODE_ORDER, "documents"];

/** Hold duration threshold (ms) separating quick-click toggle from press-hold-drag-release commit. */
export const ARC_HOLD_THRESHOLD_MS = 180;

/** Solo `Control` hold duration (ms) before peeking the compact arc fan, avoiding `Ctrl+C`/`Ctrl+R` combos. */
export const CTRL_HOLD_THRESHOLD_MS = 250;

const SPRING_TRANSITION =
	"transform 220ms cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms ease, background-color 140ms ease, border-color 140ms ease, box-shadow 200ms cubic-bezier(0.22, 1, 0.36, 1)";

function prefersReducedMotion(): boolean {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
	try {
		return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
	} catch {
		return false;
	}
}

function digitSlotOfEvent(event: KeyboardEvent): number | undefined {
	if (/^[1-6]$/.test(event.key)) return Number(event.key) - 1;
	const match = /^Digit([1-6])$/.exec(event.code ?? "");
	return match ? Number(match[1]) - 1 : undefined;
}

function ModeGlyph({ mode, size }: { mode: SwitcherEntry; size: number }) {
	const common = { size, strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, className: "shrink-0", "aria-hidden": true as const };
	switch (mode) {
		case "agent":
			return <Sparkles {...common} />;
		case "code":
			return <Code {...common} />;
		case "writing":
			return <PencilLine {...common} />;
		case "browser":
			return <Globe {...common} />;
		case "desktop":
			return <Monitor {...common} />;
		case "documents":
			return <FileText {...common} />;
	}
}

const entryLabel = (entry: SwitcherEntry): string => (entry === "documents" ? "Documents" : getMajorModeMeta(entry).shortLabel);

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

function resolveOtherModeActivity(currentMode: SwitcherEntry, activity: ModeActivityMap | undefined): ModeActivityTone | undefined {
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
	documents = false,
	activity,
	open: controlledOpen,
	onOpenChange,
	portalContainer,
	className,
}: ModeArcSwitcherProps) {
	const order = documents ? ARC_ORDER_WITH_DOCUMENTS : ARC_MODE_ORDER;
	const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
	const isControlled = controlledOpen !== undefined;
	const isOpen = isControlled ? controlledOpen : uncontrolledOpen;

	const [focusedMode, setFocusedMode] = useState<SwitcherEntry>(mode);
	const focusedModeRef = useRef<SwitcherEntry>(mode);
	const isOpenRef = useRef(isOpen);
	isOpenRef.current = isOpen;
	const modeRef = useRef(mode);
	modeRef.current = mode;

	const triggerRef = useRef<HTMLButtonElement | null>(null);
	const cardRefs = useRef(new Map<SwitcherEntry, HTMLButtonElement>());
	const arcRowRef = useRef<HTMLDivElement | null>(null);
	const draggingRef = useRef(false);
	const dragMovedRef = useRef(false);
	const downTimeRef = useRef(0);
	const downXRef = useRef(0);
	const dragStartIdxRef = useRef(2);
	const suppressClickRef = useRef(false);
	const prevOpenRef = useRef(false);
	const ctrlHeldOpenRef = useRef(false);
	const ctrlNavigatedRef = useRef(false);
	/** Whether closing should return real focus to the trigger (false for a Ctrl-hold peek, which must not steal focus). */
	const returnFocusRef = useRef(true);

	// `portalContainer` is accepted for compatibility; the Base UI Dialog portals into the workspace PortalContainer.
	void portalContainer;

	const setOpenState = useCallback(
		(next: boolean) => {
			if (!isControlled) {
				setUncontrolledOpen(next);
			}
			onOpenChange?.(next);
		},
		[isControlled, onOpenChange],
	);

	const updateFocused = useCallback((next: SwitcherEntry) => {
		focusedModeRef.current = next;
		setFocusedMode(next);
	}, []);

	// Sync focused item to current mode whenever the switcher opens (including externally controlled opens), and move
	// real DOM focus onto that card so keyboard focus is never merely visual. A Ctrl-hold peek keeps focus where it was.
	useEffect(() => {
		if (isOpen && !prevOpenRef.current) {
			updateFocused(mode);
			if (!ctrlHeldOpenRef.current) {
				queueMicrotask(() => cardRefs.current.get(mode)?.focus());
			}
		}
		if (!isOpen) {
			draggingRef.current = false;
			dragMovedRef.current = false;
			ctrlHeldOpenRef.current = false;
			ctrlNavigatedRef.current = false;
		}
		prevOpenRef.current = isOpen;
	}, [isOpen, mode, updateFocused]);

	const commitMode = useCallback(
		(nextMode: SwitcherEntry) => {
			returnFocusRef.current = !ctrlHeldOpenRef.current;
			draggingRef.current = false;
			dragMovedRef.current = false;
			ctrlHeldOpenRef.current = false;
			ctrlNavigatedRef.current = false;
			setOpenState(false);
			onSelectMode(nextMode);
		},
		[onSelectMode, setOpenState],
	);

	const cancelAndClose = useCallback(() => {
		returnFocusRef.current = !ctrlHeldOpenRef.current;
		draggingRef.current = false;
		dragMovedRef.current = false;
		ctrlHeldOpenRef.current = false;
		ctrlNavigatedRef.current = false;
		setOpenState(false);
	}, [setOpenState]);

	// Solo Ctrl-hold trigger: hold bare Control for CTRL_HOLD_THRESHOLD_MS to peek the switcher;
	// any other key, modifier, pointer action, or blur cancels before opening.
	useEffect(() => {
		let holdTimer: ReturnType<typeof setTimeout> | undefined;
		let ctrlPending = false;

		const cancelPending = () => {
			ctrlPending = false;
			if (holdTimer !== undefined) {
				clearTimeout(holdTimer);
				holdTimer = undefined;
			}
		};

		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Control") {
				if (event.repeat || event.metaKey || event.altKey || event.shiftKey) {
					cancelPending();
					return;
				}
				if (isOpenRef.current) return;
				if (document.querySelector("[aria-modal='true']") || document.querySelector("[data-client-settings]")) {
					return;
				}
				cancelPending();
				ctrlPending = true;
				holdTimer = setTimeout(() => {
					holdTimer = undefined;
					if (!ctrlPending || isOpenRef.current) return;
					ctrlPending = false;
					if (document.querySelector("[aria-modal='true']") || document.querySelector("[data-client-settings]")) {
						return;
					}
					ctrlHeldOpenRef.current = true;
					ctrlNavigatedRef.current = false;
					updateFocused(modeRef.current);
					setOpenState(true);
				}, CTRL_HOLD_THRESHOLD_MS);
				return;
			}
			// Any other key pressed while waiting cancels the solo Ctrl hold (protects Ctrl+C, Ctrl+R, Cmd+Ctrl+M, etc.).
			if (ctrlPending) {
				cancelPending();
			}
		};

		const onKeyUp = (event: KeyboardEvent) => {
			if (event.key !== "Control") return;
			cancelPending();
			if (!ctrlHeldOpenRef.current) return;
			const shouldCommit = ctrlNavigatedRef.current;
			ctrlNavigatedRef.current = false;
			if (shouldCommit) {
				commitMode(focusedModeRef.current);
			} else {
				cancelAndClose();
			}
		};

		const onPointerDown = () => {
			if (ctrlPending) cancelPending();
		};

		const onBlurOrHide = () => {
			cancelPending();
			if (ctrlHeldOpenRef.current) {
				cancelAndClose();
			}
		};

		const onVisibilityChange = () => {
			if (document.visibilityState !== "visible") onBlurOrHide();
		};

		window.addEventListener("keydown", onKeyDown, true);
		window.addEventListener("keyup", onKeyUp, true);
		window.addEventListener("pointerdown", onPointerDown, true);
		window.addEventListener("blur", onBlurOrHide);
		document.addEventListener("visibilitychange", onVisibilityChange);
		return () => {
			cancelPending();
			window.removeEventListener("keydown", onKeyDown, true);
			window.removeEventListener("keyup", onKeyUp, true);
			window.removeEventListener("pointerdown", onPointerDown, true);
			window.removeEventListener("blur", onBlurOrHide);
			document.removeEventListener("visibilitychange", onVisibilityChange);
		};
	}, [cancelAndClose, commitMode, setOpenState, updateFocused]);

	// Track left/right pointer sweep, drag-release commit, click-outside dismissal, and keyboard navigation while open.
	useEffect(() => {
		if (!isOpen) return;
		let clearSuppressTimer: ReturnType<typeof setTimeout> | undefined;

		const handlePointerDownOutside = (event: PointerEvent) => {
			const target = event.target as Node | null;
			if (!target) return;
			if (arcRowRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
			cancelAndClose();
		};

		const handlePointerMove = (event: PointerEvent) => {
			// Only track global pointer sweep while actively press-hold-dragging from the trigger;
			// passive mouse movement outside the cards must never hijack the focused mode.
			if (!draggingRef.current) return;
			const row = arcRowRef.current;
			if (!row) return;
			const rect = row.getBoundingClientRect();
			if (rect.width <= 0) return;

			const dx = event.clientX - downXRef.current;
			if (!dragMovedRef.current && Math.abs(dx) < 10) return;
			dragMovedRef.current = true;
			if (event.clientX >= rect.left && event.clientX <= rect.right) {
				const ratio = Math.max(0, Math.min(0.9999, (event.clientX - rect.left) / rect.width));
				const idx = Math.floor(ratio * order.length);
				const next = order[idx];
				if (next && next !== focusedModeRef.current) updateFocused(next);
			} else {
				// Sweeping left/right directly from the top-right trigger pill moves smoothly from the starting mode.
				const deltaSteps = Math.round(dx / 64);
				const idx = Math.max(0, Math.min(order.length - 1, dragStartIdxRef.current + deltaSteps));
				const next = order[idx];
				if (next && next !== focusedModeRef.current) updateFocused(next);
			}
		};

		const handlePointerUp = () => {
			if (!draggingRef.current) return;
			const heldMs = Date.now() - downTimeRef.current;
			const didDrag = dragMovedRef.current;
			draggingRef.current = false;
			dragMovedRef.current = false;
			// Only commit on release when the user actually swept while holding — a deliberate
			// click (>180 ms without dragging on a trackpad) keeps the bar open for selection.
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
			if (event.key === "Control") return;
			const ctrlHeld = ctrlHeldOpenRef.current;
			if (event.metaKey || event.altKey) {
				if (ctrlHeld) cancelAndClose();
				return;
			}
			if (event.ctrlKey && !ctrlHeld) return;

			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				cancelAndClose();
				if (!ctrlHeld) triggerRef.current?.focus();
				return;
			}

			if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
				event.preventDefault();
				event.stopPropagation();
				const currentIdx = order.indexOf(focusedModeRef.current);
				const baseIdx = currentIdx >= 0 ? currentIdx : 2;
				const delta = event.key === "ArrowRight" ? 1 : -1;
				const nextIdx = (baseIdx + delta + order.length) % order.length;
				const next = order[nextIdx];
				if (next) {
					if (ctrlHeld) ctrlNavigatedRef.current = true;
					updateFocused(next);
					if (!ctrlHeld) queueMicrotask(() => cardRefs.current.get(next)?.focus());
				}
				return;
			}

			if (event.key === "Home") {
				event.preventDefault();
				event.stopPropagation();
				if (ctrlHeld) ctrlNavigatedRef.current = true;
				updateFocused(order[0]!);
				if (!ctrlHeld) queueMicrotask(() => cardRefs.current.get(order[0]!)?.focus());
				return;
			}

			if (event.key === "End") {
				event.preventDefault();
				event.stopPropagation();
				if (ctrlHeld) ctrlNavigatedRef.current = true;
				updateFocused(order[order.length - 1]!);
				if (!ctrlHeld) queueMicrotask(() => cardRefs.current.get(order[order.length - 1]!)?.focus());
				return;
			}

			if (event.key === "Enter" || event.key === " ") {
				event.preventDefault();
				event.stopPropagation();
				commitMode(focusedModeRef.current);
				return;
			}

			const slot = digitSlotOfEvent(event);
			if (slot !== undefined) {
				const target = order[slot];
				if (target) {
					event.preventDefault();
					event.stopPropagation();
					commitMode(target);
					return;
				}
			}

			// If opened via Ctrl-hold and the user presses an unrelated Ctrl+<key> (e.g. slow Ctrl+C),
			// dismiss quietly without swallowing the keystroke so it still reaches the terminal/editor.
			if (ctrlHeld) {
				cancelAndClose();
			}
		};

		window.addEventListener("pointerdown", handlePointerDownOutside, true);
		window.addEventListener("pointermove", handlePointerMove);
		window.addEventListener("pointerup", handlePointerUp);
		window.addEventListener("pointercancel", handlePointerCancel);
		window.addEventListener("keydown", handleKeyDown, true);
		return () => {
			if (clearSuppressTimer !== undefined) clearTimeout(clearSuppressTimer);
			window.removeEventListener("pointerdown", handlePointerDownOutside, true);
			window.removeEventListener("pointermove", handlePointerMove);
			window.removeEventListener("pointerup", handlePointerUp);
			window.removeEventListener("pointercancel", handlePointerCancel);
			window.removeEventListener("keydown", handleKeyDown, true);
		};
	}, [cancelAndClose, commitMode, isOpen, order, updateFocused]);

	const handleTriggerPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
		if (event.button !== undefined && event.button !== 0) return;
		event.preventDefault();
		downTimeRef.current = Date.now();
		downXRef.current = event.clientX;
		dragMovedRef.current = false;
		const startIdx = order.indexOf(mode);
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

	const otherActivityTone = resolveOtherModeActivity(mode, activity);
	const reducedMotion = prefersReducedMotion();
	const focusIdx = Math.max(0, order.indexOf(focusedMode));

	const overlay = (
		<Dialog
			open={isOpen}
			modal={!ctrlHeldOpenRef.current}
			onOpenChange={(next) => {
				if (!next) cancelAndClose();
			}}
		>
			<DialogContent
				aria-modal={false as never}
				aria-label="Mode switcher"
				forceBackdrop={false}
				backdropClassName="bg-transparent"
				initialFocus={() => (ctrlHeldOpenRef.current ? false : (cardRefs.current.get(modeRef.current) ?? true))}
				finalFocus={() => (returnFocusRef.current ? (triggerRef.current ?? false) : false)}
				onClick={cancelAndClose}
				className="top-1/2 flex max-w-none -translate-x-1/2 -translate-y-1/2 items-center justify-center border-0 bg-transparent p-0 shadow-none select-none"
				data-mode-arc-overlay=""
			>
				<div
					ref={arcRowRef}
					data-mode-arc-row=""
					onClick={(event) => event.stopPropagation()}
					className="relative flex h-[96px] items-end justify-center gap-2"
				>
					{order.map((id, idx) => {
						const dist = Math.abs(idx - focusIdx);
						const isFocus = idx === focusIdx;
						const isCurrent = id === mode;
						const cardActivity = id === "documents" ? undefined : activity?.[id];
						const hotkey = String(idx + 1);
						const scale = isFocus ? 1.08 : dist === 1 ? 0.97 : 0.9;
						const lift = isFocus ? -10 : dist === 1 ? -2 : 5;
						const rot = isFocus ? 0 : (idx - (order.length - 1) / 2) * 3;
						const opacity = isFocus ? 1 : dist === 1 ? 0.92 : 0.78;
						const dotRingColor = isFocus ? "var(--color-ink)" : "var(--color-float)";

						return (
							<Pressable
								key={id}
								ref={(el) => {
									if (el) cardRefs.current.set(id, el);
									else cardRefs.current.delete(id);
								}}
								type="button"
								data-major-mode={id}
								data-mode-hotkey={hotkey}
								data-arc-focused={isFocus ? "true" : "false"}
								data-arc-current={isCurrent ? "true" : "false"}
								aria-current={isCurrent ? "true" : undefined}
								onPointerEnter={() => updateFocused(id)}
								onClick={() => commitMode(id)}
								className={cn(
									"pointer-events-auto relative flex h-[68px] w-[70px] shrink-0 flex-col items-center justify-center gap-1 rounded-md border pt-2.5 pb-1.5 motion-reduce:transition-none",
								)}
								style={{
									transform: `translateY(${lift}px) scale(${scale}) rotate(${rot}deg)`,
									opacity,
									transition: reducedMotion ? "none" : SPRING_TRANSITION,
									background: isFocus ? "var(--color-ink)" : "var(--color-float)",
									color: isFocus ? "var(--color-page)" : "var(--color-ink)",
									borderColor: isFocus ? "var(--color-ink)" : isCurrent ? "var(--color-line-strong)" : "var(--color-menu-line)",
									boxShadow: isFocus ? "var(--shadow-popover)" : "var(--shadow-float)",
								}}
							>
								<Keycap token={hotkey} size="xs" tone={isFocus ? "solid" : "subtle"} as="span" className="absolute top-1 left-1" />
								<span className="relative inline-flex items-center justify-center">
									<ModeGlyph mode={id} size={16} />
									{cardActivity?.active && (
										<span
											data-mode-activity-dot={id}
											className={cn("absolute -top-0.5 -right-1 size-1.5 rounded-full", toneDotClass(cardActivity.tone))}
											style={{ boxShadow: `0 0 0 2px ${dotRingColor}` }}
											aria-hidden="true"
										/>
									)}
								</span>
								<span className="text-meta leading-none font-medium">{entryLabel(id)}</span>
							</Pressable>
						);
					})}
				</div>
			</DialogContent>
		</Dialog>
	);

	return (
		<>
			<Button
				ref={triggerRef}
				type="button"
				variant="ghost"
				data-mode-switcher-trigger=""
				data-current-mode={mode}
				data-major-mode-trigger={mode}
				data-active={isOpen ? "true" : undefined}
				aria-haspopup="dialog"
				aria-expanded={isOpen}
				onPointerDown={handleTriggerPointerDown}
				onClick={handleTriggerClick}
				{...tip("Switch mode (hold Ctrl)")}
				className={cn(
					"relative gap-1.5 rounded-full px-2.5 font-medium text-ink data-active:bg-active data-active:text-ink aria-expanded:bg-active aria-expanded:text-ink",
					className,
				)}
			>
				<ModeGlyph mode={mode} size={14} />
				<span className="leading-none">{entryLabel(mode)}</span>
				{otherActivityTone && (
					<span
						data-mode-activity-dot="other"
						className={cn("size-[5px] shrink-0 rounded-full", toneDotClass(otherActivityTone))}
						aria-hidden="true"
					/>
				)}
			</Button>
			{overlay}
		</>
	);
}
