import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

export type StickyScrollMode = "pinned" | "detached";

export interface StoredScrollPosition {
	readonly mode: StickyScrollMode;
	readonly scrollTop: number;
}

export interface ScrollAnchor {
	readonly scrollHeight: number;
	readonly scrollTop: number;
}

export interface ScrollToBottomOptions {
	/** Jump immediately instead of the 220ms ease-out glide (also forced under reduced motion). */
	instant?: boolean;
}

export interface UseStickyScrollOptions {
	/** Scrollable viewport element (`overflow-y-auto` container). */
	scrollRef: RefObject<HTMLElement | null>;
	/** Optional inner transcript wrapper observed by `ResizeObserver` (defaults to `scrollRef.current.firstElementChild`). */
	contentRef?: RefObject<HTMLElement | null>;
	/** Stable thread identity key for the 32-thread scroll-offset LRU (e.g. `${node}:${agentId}`). */
	threadKey?: string | null;
	/** Set false to disable observers/listeners when inactive. Defaults to true. */
	enabled?: boolean;
}

export interface UseStickyScrollResult {
	/** True when the user has scrolled up / detached from live bottom following. */
	readonly isDetached: boolean;
	/** True when new content arrived while detached (drives unread indicator on "Jump to bottom"). */
	readonly hasUnread: boolean;
	/** Re-pins to the bottom (220ms ease-out glide by default, or instant if `{ instant: true }` / reduced motion). */
	readonly scrollToBottom: (options?: ScrollToBottomOptions) => void;
	/** Notify the scroll controller that transcript content mutated (streaming delta, new entry, or submitted prompt). */
	readonly onContentMutate: (options?: { forcePin?: boolean }) => void;
}

export const STICKY_DETACH_THRESHOLD_PX = 48;
export const STICKY_REPIN_THRESHOLD_PX = 24;
export const STICKY_SCROLLABLE_EPSILON_PX = 2;
export const STICKY_SNAP_EPSILON_PX = 0.75;
export const STICKY_LERP_LAMBDA = 16;
export const STICKY_GLIDE_DURATION_MS = 220;
export const SCROLL_OFFSET_LRU_LIMIT = 32;

const SCROLLBAR_GUTTER_PX = 20;
const PROGRAMMATIC_GUARD_MS = 48;
const PREPEND_SUPPRESS_MS = 80;
const UPWARD_INTENT_WINDOW_MS = 200;

const scrollOffsetLru = new Map<string, StoredScrollPosition>();
const recentPrependAt = new WeakMap<HTMLElement, number>();

function nowMs(): number {
	return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function readReducedMotion(): boolean {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
	return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function maxScrollTop(el: HTMLElement): number {
	return Math.max(0, el.scrollHeight - el.clientHeight);
}

function distanceFromBottom(el: HTMLElement): number {
	return Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop);
}

function isScrollable(el: HTMLElement): boolean {
	return el.scrollHeight > el.clientHeight + STICKY_SCROLLABLE_EPSILON_PX;
}

function isEffectivelyAtBottom(el: HTMLElement): boolean {
	return !isScrollable(el) || distanceFromBottom(el) <= STICKY_REPIN_THRESHOLD_PX;
}

function saveScrollOffset(threadKey: string, pos: StoredScrollPosition): void {
	if (scrollOffsetLru.has(threadKey)) {
		scrollOffsetLru.delete(threadKey);
	}
	scrollOffsetLru.set(threadKey, Object.freeze({ mode: pos.mode, scrollTop: Math.max(0, pos.scrollTop) }));
	while (scrollOffsetLru.size > SCROLL_OFFSET_LRU_LIMIT) {
		const oldest = scrollOffsetLru.keys().next().value;
		if (oldest === undefined) break;
		scrollOffsetLru.delete(oldest);
	}
}

export function getStoredScrollOffset(threadKey: string): StoredScrollPosition | undefined {
	const hit = scrollOffsetLru.get(threadKey);
	if (!hit) return undefined;
	scrollOffsetLru.delete(threadKey);
	scrollOffsetLru.set(threadKey, hit);
	return hit;
}

export function clearScrollOffsetCache(): void {
	scrollOffsetLru.clear();
}

/** Captures a viewport's scroll anchor immediately before prepending earlier entries (`loadMore`). */
export function captureScrollAnchor(el: HTMLElement | null): ScrollAnchor | null {
	if (!el) return null;
	return { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
}

/**
 * Restores visual scroll position after prepending earlier entries above the viewport.
 * Marks the container so `useStickyScroll` does not mistake prepend height growth for unread live output.
 */
export function preservePrependScrollAnchor(el: HTMLElement | null, before: ScrollAnchor | null): number {
	if (!el || !before) return 0;
	const delta = el.scrollHeight - before.scrollHeight;
	if (delta > 0) {
		recentPrependAt.set(el, nowMs() + PREPEND_SUPPRESS_MS);
		el.scrollTop = before.scrollTop + delta;
	}
	return delta;
}

/**
 * Preserves scroll position across upward `loadMore` pagination in `useLayoutEffect` (before paint).
 * Tracks the leading entry ID, entry count, and optional `threadKey` (so switching between cached
 * threads resets the baseline cleanly without firing a false prepend adjustment) with zero render-time ref reads/writes.
 */
export function useLoadMoreScrollAnchor(
	scrollRef: RefObject<HTMLElement | null>,
	leadingKey: string | number | null | undefined,
	itemCount: number,
	threadKey?: string | null,
): void {
	const prevRef = useRef<{
		threadKey: string | null | undefined;
		leadingKey: string | number | null | undefined;
		itemCount: number;
		scrollHeight: number;
		scrollTop: number;
	} | null>(null);

	useLayoutEffect(() => {
		const el = scrollRef.current;
		if (!el) {
			prevRef.current = null;
			return;
		}
		const prev = prevRef.current;
		const sameThread = prev !== null && prev.threadKey === threadKey;
		if (
			sameThread &&
			leadingKey !== null &&
			leadingKey !== undefined &&
			prev.leadingKey !== null &&
			prev.leadingKey !== undefined &&
			leadingKey !== prev.leadingKey &&
			itemCount > prev.itemCount
		) {
			preservePrependScrollAnchor(el, { scrollHeight: prev.scrollHeight, scrollTop: prev.scrollTop });
		}
		prevRef.current = {
			threadKey,
			leadingKey,
			itemCount,
			scrollHeight: el.scrollHeight,
			scrollTop: el.scrollTop,
		};
	}, [itemCount, leadingKey, scrollRef, threadKey]);

	useEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		const onScroll = () => {
			if (prevRef.current) {
				prevRef.current.scrollTop = el.scrollTop;
				prevRef.current.scrollHeight = el.scrollHeight;
			}
		};
		el.addEventListener("scroll", onScroll, { passive: true });
		return () => el.removeEventListener("scroll", onScroll);
	}, [scrollRef]);
}

interface ActiveGlide {
	readonly startTop: number;
	readonly startTime: number;
	readonly durationMs: number;
}

/**
 * Critically-damped rAF sticky-bottom scroll state machine (`"pinned" | "detached"`).
 * - Smoothly follows growing live content via `alpha = 1 - Math.exp(-16 * dt)` (snapping `< 0.75px`).
 * - Immediately detaches on upward wheel, touch drag, scrollbar drag, `PageUp`/`ArrowUp`/`Home`, or
 *   scrolling `> 48px` away from bottom outside programmatic writes.
 * - Auto re-pins within `24px` of bottom or when `onContentMutate({ forcePin: true })` / `scrollToBottom()` is called.
 * - Retains per-thread scroll positions in a 32-thread LRU cache across thread switches.
 * - 100% React Compiler compliant (zero render-time ref reads/writes).
 */
export function useStickyScroll({
	scrollRef,
	contentRef,
	threadKey = null,
	enabled = true,
}: UseStickyScrollOptions): UseStickyScrollResult {
	const [isDetached, setIsDetached] = useState(false);
	const [hasUnread, setHasUnread] = useState(false);

	const modeRef = useRef<StickyScrollMode>("pinned");
	const rafRef = useRef<number | null>(null);
	const lastFrameTimeRef = useRef<number | null>(null);
	const glideRef = useRef<ActiveGlide | null>(null);
	const programmaticTopRef = useRef<number | null>(null);
	const programmaticUntilRef = useRef<number>(0);
	const lastScrollHeightRef = useRef<number>(0);
	const touchStartYRef = useRef<number | null>(null);
	const scrollbarDragRef = useRef<boolean>(false);
	const upwardIntentUntilRef = useRef<number>(0);
	const threadKeyRef = useRef<string | null>(threadKey);

	const cancelAnimation = useCallback(() => {
		if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
			cancelAnimationFrame(rafRef.current);
		}
		rafRef.current = null;
		lastFrameTimeRef.current = null;
		glideRef.current = null;
	}, []);

	const setScrollTopProgrammatic = useCallback((el: HTMLElement, nextTop: number) => {
		const clamped = Math.max(0, Math.min(maxScrollTop(el), nextTop));
		programmaticTopRef.current = clamped;
		programmaticUntilRef.current = nowMs() + PROGRAMMATIC_GUARD_MS;
		el.scrollTop = clamped;
		if (threadKeyRef.current) {
			saveScrollOffset(threadKeyRef.current, { mode: modeRef.current, scrollTop: clamped });
		}
	}, []);

	const detachNow = useCallback(() => {
		cancelAnimation();
		const el = scrollRef.current;
		if (!el || isEffectivelyAtBottom(el)) {
			if (modeRef.current !== "pinned") {
				modeRef.current = "pinned";
				setIsDetached(false);
			}
			setHasUnread(false);
			if (el && threadKeyRef.current) {
				saveScrollOffset(threadKeyRef.current, { mode: "pinned", scrollTop: el.scrollTop });
			}
			return;
		}
		if (modeRef.current !== "detached") {
			modeRef.current = "detached";
			setIsDetached(true);
		}
		if (threadKeyRef.current) {
			saveScrollOffset(threadKeyRef.current, { mode: "detached", scrollTop: el.scrollTop });
		}
	}, [cancelAnimation, scrollRef]);

	const repinNow = useCallback(() => {
		upwardIntentUntilRef.current = 0;
		if (modeRef.current !== "pinned") {
			modeRef.current = "pinned";
			setIsDetached(false);
		}
		setHasUnread(false);
		const el = scrollRef.current;
		if (el && threadKeyRef.current) {
			saveScrollOffset(threadKeyRef.current, { mode: "pinned", scrollTop: el.scrollTop });
		}
	}, [scrollRef]);

	const startFollowLoop = useCallback(() => {
		const el = scrollRef.current;
		if (!el || modeRef.current !== "pinned") return;
		const target = maxScrollTop(el);
		const diff = target - el.scrollTop;
		if (Math.abs(diff) < STICKY_SNAP_EPSILON_PX) {
			if (diff !== 0) setScrollTopProgrammatic(el, target);
			return;
		}
		if (readReducedMotion() || typeof requestAnimationFrame !== "function") {
			cancelAnimation();
			setScrollTopProgrammatic(el, target);
			return;
		}
		if (rafRef.current !== null) return;

		const step = (timestamp: number) => {
			rafRef.current = null;
			const currentEl = scrollRef.current;
			if (!currentEl || modeRef.current !== "pinned") {
				lastFrameTimeRef.current = null;
				glideRef.current = null;
				return;
			}
			const now = Number.isFinite(timestamp) ? timestamp : nowMs();
			const liveTarget = maxScrollTop(currentEl);
			const activeGlide = glideRef.current;

			if (activeGlide) {
				const elapsed = now - activeGlide.startTime;
				const t = Math.max(0, Math.min(1, elapsed / activeGlide.durationMs));
				const eased = 1 - (1 - t) ** 5; // ease-out-quint
				const nextTop = activeGlide.startTop + (liveTarget - activeGlide.startTop) * eased;
				if (t >= 1 || Math.abs(liveTarget - nextTop) < STICKY_SNAP_EPSILON_PX) {
					glideRef.current = null;
					lastFrameTimeRef.current = null;
					setScrollTopProgrammatic(currentEl, liveTarget);
					return;
				}
				setScrollTopProgrammatic(currentEl, nextTop);
				rafRef.current = requestAnimationFrame(step);
				return;
			}

			const dt =
				lastFrameTimeRef.current !== null ? Math.min(0.05, Math.max(0.001, (now - lastFrameTimeRef.current) / 1000)) : 1 / 60;
			lastFrameTimeRef.current = now;
			const currentDiff = liveTarget - currentEl.scrollTop;
			if (Math.abs(currentDiff) < STICKY_SNAP_EPSILON_PX) {
				lastFrameTimeRef.current = null;
				setScrollTopProgrammatic(currentEl, liveTarget);
				return;
			}
			const alpha = 1 - Math.exp(-STICKY_LERP_LAMBDA * dt);
			setScrollTopProgrammatic(currentEl, currentEl.scrollTop + currentDiff * alpha);
			rafRef.current = requestAnimationFrame(step);
		};

		rafRef.current = requestAnimationFrame(step);
	}, [cancelAnimation, scrollRef, setScrollTopProgrammatic]);

	const scrollToBottom = useCallback(
		(options?: ScrollToBottomOptions) => {
			const el = scrollRef.current;
			repinNow();
			if (!el) return;
			const target = maxScrollTop(el);
			if (options?.instant || readReducedMotion() || typeof requestAnimationFrame !== "function") {
				cancelAnimation();
				setScrollTopProgrammatic(el, target);
				return;
			}
			if (Math.abs(target - el.scrollTop) < STICKY_SNAP_EPSILON_PX) {
				cancelAnimation();
				setScrollTopProgrammatic(el, target);
				return;
			}
			glideRef.current = {
				startTop: el.scrollTop,
				startTime: nowMs(),
				durationMs: STICKY_GLIDE_DURATION_MS,
			};
			lastFrameTimeRef.current = null;
			startFollowLoop();
		},
		[cancelAnimation, repinNow, scrollRef, setScrollTopProgrammatic, startFollowLoop],
	);

	const onContentMutate = useCallback(
		(options?: { forcePin?: boolean }) => {
			const el = scrollRef.current;
			if (options?.forcePin) {
				repinNow();
				if (el) {
					lastScrollHeightRef.current = el.scrollHeight;
					startFollowLoop();
				}
				return;
			}
			if (el) {
				lastScrollHeightRef.current = el.scrollHeight;
				if (modeRef.current === "detached" && isEffectivelyAtBottom(el)) {
					repinNow();
					return;
				}
			}
			if (modeRef.current === "pinned") {
				startFollowLoop();
			} else {
				setHasUnread(true);
			}
		},
		[repinNow, scrollRef, startFollowLoop],
	);

	// Restore or initialize scroll state cleanly on thread switch (32-thread LRU).
	useLayoutEffect(() => {
		threadKeyRef.current = threadKey;
		if (!enabled) return;
		const el = scrollRef.current;
		if (!el) return;
		cancelAnimation();

		const stored = threadKey ? getStoredScrollOffset(threadKey) : undefined;
		if (stored && stored.mode === "detached") {
			const maxTop = maxScrollTop(el);
			const clamped = Math.max(0, Math.min(maxTop, stored.scrollTop));
			const dist = Math.max(0, maxTop - clamped);
			if (isScrollable(el) && dist > STICKY_REPIN_THRESHOLD_PX) {
				modeRef.current = "detached";
				setIsDetached(true);
				setHasUnread(false);
				setScrollTopProgrammatic(el, clamped);
			} else {
				modeRef.current = "pinned";
				setIsDetached(false);
				setHasUnread(false);
				setScrollTopProgrammatic(el, maxTop);
			}
		} else {
			modeRef.current = "pinned";
			setIsDetached(false);
			setHasUnread(false);
			setScrollTopProgrammatic(el, maxScrollTop(el));
		}
		lastScrollHeightRef.current = el.scrollHeight;

		return () => {
			cancelAnimation();
			if (threadKey) {
				saveScrollOffset(threadKey, { mode: modeRef.current, scrollTop: el.scrollTop });
			}
		};
	}, [cancelAnimation, enabled, scrollRef, setScrollTopProgrammatic, threadKey]);

	// Attach scroll intent listeners + ResizeObserver.
	useEffect(() => {
		if (!enabled) return;
		const el = scrollRef.current;
		if (!el) return;
		lastScrollHeightRef.current = el.scrollHeight;

		const markUpwardIntent = () => {
			if (!isScrollable(el)) {
				if (modeRef.current === "detached") repinNow();
				return;
			}
			cancelAnimation();
			upwardIntentUntilRef.current = nowMs() + UPWARD_INTENT_WINDOW_MS;
			if (!isEffectivelyAtBottom(el)) {
				detachNow();
			}
		};

		const onWheel = (event: WheelEvent) => {
			if (event.deltaY < 0) {
				markUpwardIntent();
			}
		};

		const onTouchStart = (event: TouchEvent) => {
			const first = event.touches[0];
			touchStartYRef.current = first ? first.clientY : null;
		};

		const onTouchMove = (event: TouchEvent) => {
			const first = event.touches[0];
			if (!first || touchStartYRef.current === null) return;
			// Dragging finger downward scrolls viewport upward toward older content.
			if (first.clientY > touchStartYRef.current + 2) {
				markUpwardIntent();
			}
		};

		const onTouchEnd = () => {
			touchStartYRef.current = null;
		};

		const onPointerDown = (event: PointerEvent) => {
			const rect = el.getBoundingClientRect();
			const hasNativeScrollbar = el.offsetWidth > el.clientWidth;
			const gutterWidth = hasNativeScrollbar ? Math.max(SCROLLBAR_GUTTER_PX, el.offsetWidth - el.clientWidth) : SCROLLBAR_GUTTER_PX;
			if (rect.width > 0 && event.clientX >= rect.right - gutterWidth && event.clientX <= rect.right) {
				scrollbarDragRef.current = true;
			}
		};

		const onPointerUp = () => {
			scrollbarDragRef.current = false;
		};

		const onKeyDown = (event: KeyboardEvent) => {
			const active = typeof document !== "undefined" ? document.activeElement : null;
			if (active && active !== el && !el.contains(active) && active !== document.body) return;
			if (event.key === "PageUp" || event.key === "ArrowUp" || event.key === "Home") {
				markUpwardIntent();
			} else if (event.key === "End") {
				repinNow();
			}
		};

		const onScroll = () => {
			if (isEffectivelyAtBottom(el)) {
				if (modeRef.current === "detached") {
					repinNow();
				} else if (threadKeyRef.current) {
					saveScrollOffset(threadKeyRef.current, { mode: "pinned", scrollTop: el.scrollTop });
				}
				return;
			}

			const now = nowMs();
			const isProgrammatic =
				!scrollbarDragRef.current &&
				programmaticTopRef.current !== null &&
				now <= programmaticUntilRef.current &&
				Math.abs(el.scrollTop - programmaticTopRef.current) <= 2;

			if (isProgrammatic) return;

			const dist = distanceFromBottom(el);
			const hasUpwardIntent = now <= upwardIntentUntilRef.current;
			if ((scrollbarDragRef.current || hasUpwardIntent) && dist > STICKY_REPIN_THRESHOLD_PX) {
				detachNow();
				return;
			}
			if (modeRef.current === "pinned" && dist > STICKY_DETACH_THRESHOLD_PX) {
				detachNow();
				return;
			}
			if (modeRef.current === "detached" && dist <= STICKY_REPIN_THRESHOLD_PX) {
				repinNow();
				return;
			}
			if (threadKeyRef.current) {
				saveScrollOffset(threadKeyRef.current, { mode: modeRef.current, scrollTop: el.scrollTop });
			}
		};

		el.addEventListener("wheel", onWheel, { passive: true });
		el.addEventListener("touchstart", onTouchStart, { passive: true });
		el.addEventListener("touchmove", onTouchMove, { passive: true });
		el.addEventListener("touchend", onTouchEnd, { passive: true });
		el.addEventListener("pointerdown", onPointerDown, { passive: true });
		el.addEventListener("keydown", onKeyDown);
		el.addEventListener("scroll", onScroll, { passive: true });
		if (typeof window !== "undefined") {
			window.addEventListener("pointerup", onPointerUp, { passive: true });
			window.addEventListener("pointercancel", onPointerUp, { passive: true });
		}

		let resizeObserver: ResizeObserver | null = null;
		const observedTarget = contentRef?.current ?? (el.firstElementChild instanceof HTMLElement ? el.firstElementChild : el);
		if (typeof ResizeObserver === "function") {
			resizeObserver = new ResizeObserver(() => {
				const nextHeight = el.scrollHeight;
				const grew = nextHeight > lastScrollHeightRef.current;
				lastScrollHeightRef.current = nextHeight;
				if (modeRef.current === "detached" && isEffectivelyAtBottom(el)) {
					repinNow();
					return;
				}
				if (!grew) return;
				const prependSuppressUntil = recentPrependAt.get(el) ?? 0;
				if (nowMs() <= prependSuppressUntil) return;
				if (modeRef.current === "pinned") {
					startFollowLoop();
				} else {
					setHasUnread(true);
				}
			});
			resizeObserver.observe(el);
			if (observedTarget && observedTarget !== el) {
				resizeObserver.observe(observedTarget);
			}
		}

		return () => {
			cancelAnimation();
			resizeObserver?.disconnect();
			el.removeEventListener("wheel", onWheel);
			el.removeEventListener("touchstart", onTouchStart);
			el.removeEventListener("touchmove", onTouchMove);
			el.removeEventListener("touchend", onTouchEnd);
			el.removeEventListener("pointerdown", onPointerDown);
			el.removeEventListener("keydown", onKeyDown);
			el.removeEventListener("scroll", onScroll);
			if (typeof window !== "undefined") {
				window.removeEventListener("pointerup", onPointerUp);
				window.removeEventListener("pointercancel", onPointerUp);
			}
		};
	}, [cancelAnimation, contentRef, detachNow, enabled, repinNow, scrollRef, startFollowLoop]);

	return {
		isDetached,
		hasUnread,
		scrollToBottom,
		onContentMutate,
	};
}
