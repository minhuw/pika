import { useEffect, useRef, useState } from "react";

export const DEFAULT_SHOW_DELAY_MS = 200;
export const DEFAULT_MIN_HOLD_MS = 300;

export interface DelayedPendingOptions {
	/** Quiet window before surfacing pending feedback (default: 200ms). */
	showDelayMs?: number;
	/** Minimum time feedback stays visible once shown to avoid flicker (default: 300ms). */
	minHoldMs?: number;
}

function nowMs(): number {
	return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

/**
 * Asymmetric anti-flash hysteresis hook for remote-RTT pending indicators (`remote-zero-latency-motion-design.md` §5.2).
 *
 * - Absorbs fast replies within `showDelayMs` (default 200ms) with zero spinner/hairline flash.
 * - Once visible, holds for at least `minHoldMs` (default 300ms) so slow feedback settles calmly without blinking.
 * - React 19 / React Compiler safe: never reads or writes refs during render.
 */
export function useDelayedPending(active: boolean, options?: DelayedPendingOptions): boolean {
	const showDelayMs = Math.max(0, options?.showDelayMs ?? DEFAULT_SHOW_DELAY_MS);
	const minHoldMs = Math.max(0, options?.minHoldMs ?? DEFAULT_MIN_HOLD_MS);

	const [visible, setVisible] = useState<boolean>(() => active && showDelayMs === 0);
	const shownAtRef = useRef<number | null>(null);

	useEffect(() => {
		if (active) {
			if (visible) {
				if (shownAtRef.current === null) {
					shownAtRef.current = nowMs();
				}
				return;
			}
			if (showDelayMs === 0) {
				shownAtRef.current = nowMs();
				setVisible(true);
				return;
			}
			const timer = globalThis.setTimeout(() => {
				shownAtRef.current = nowMs();
				setVisible(true);
			}, showDelayMs);
			return () => globalThis.clearTimeout(timer);
		}

		if (!visible) {
			shownAtRef.current = null;
			return;
		}

		const shownAt = shownAtRef.current;
		const elapsed = shownAt === null ? minHoldMs : Math.max(0, nowMs() - shownAt);
		const remaining = minHoldMs - elapsed;

		if (remaining <= 0) {
			shownAtRef.current = null;
			setVisible(false);
			return;
		}

		const timer = globalThis.setTimeout(() => {
			shownAtRef.current = null;
			setVisible(false);
		}, remaining);
		return () => globalThis.clearTimeout(timer);
	}, [active, visible, showDelayMs, minHoldMs]);

	return visible;
}
