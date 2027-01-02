import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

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
	instant?: boolean;
}

export interface UseStickyScrollOptions {
	scrollRef: RefObject<HTMLElement | null>;
	contentRef?: RefObject<HTMLElement | null>;
	threadKey?: string | null;
	enabled?: boolean;
}

export interface UseStickyScrollResult {
	readonly isDetached: boolean;
	readonly hasUnread: boolean;
	readonly scrollToBottom: (options?: ScrollToBottomOptions) => void;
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

const OPEN_CONTROL_SELECTOR =
	'button, summary, a[href], input, select, textarea, [role="button"], [aria-expanded], [data-expand-button], [data-unmodified-lines], [data-expand-line]';
const SHADOW_EXPANDER_SELECTOR = "[data-expand-button], [data-unmodified-lines], [data-expand-line]";

function pendingOpenFromEvent(event: Event, el: HTMLElement) {
	const path = typeof event.composedPath === "function" ? event.composedPath() : [];
	const at = path.indexOf(el);
	const inside = at < 0 ? path : path.slice(0, at);
	const control = inside.find((node): node is Element => node instanceof Element && node.matches(OPEN_CONTROL_SELECTOR));
	if (!control || (control as HTMLButtonElement).disabled || control.getAttribute("aria-disabled") === "true") return null;
	if (control.hasAttribute("aria-haspopup")) return null;
	const shadowExpander = inside.some(
		(node) => node instanceof Element && node.matches(SHADOW_EXPANDER_SELECTOR) && node.getRootNode() instanceof ShadowRoot,
	);
	return { control, ariaExpanded: control.getAttribute("aria-expanded"), shadowExpander, raf: null as number | null };
}
type PendingOpen = NonNullable<ReturnType<typeof pendingOpenFromEvent>>;
function pendingOpenChanged(pending: PendingOpen): boolean {
	if (pending.shadowExpander) return true;
	if (!pending.control.isConnected) return pending.ariaExpanded === "false";
	return pending.ariaExpanded === "false" && pending.control.getAttribute("aria-expanded") === "true";
}

const nowMs = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
const readReducedMotion = () =>
	typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const maxScrollTop = (el: HTMLElement) => Math.max(0, el.scrollHeight - el.clientHeight);
const distanceFromBottom = (el: HTMLElement) => Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop);
const isScrollable = (el: HTMLElement) => el.scrollHeight > el.clientHeight + STICKY_SCROLLABLE_EPSILON_PX;
const isEffectivelyAtBottom = (el: HTMLElement) => !isScrollable(el) || distanceFromBottom(el) <= STICKY_REPIN_THRESHOLD_PX;

function saveScrollOffset(threadKey: string, pos: StoredScrollPosition): void {
	scrollOffsetLru.delete(threadKey);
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

export function captureScrollAnchor(el: HTMLElement | null): ScrollAnchor | null {
	return el ? { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop } : null;
}

export function preservePrependScrollAnchor(el: HTMLElement | null, before: ScrollAnchor | null): number {
	if (!el || !before) return 0;
	const delta = el.scrollHeight - before.scrollHeight;
	if (delta > 0) {
		recentPrependAt.set(el, nowMs() + PREPEND_SUPPRESS_MS);
		el.scrollTop = before.scrollTop + delta;
	}
	return delta;
}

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
		if (
			prev &&
			prev.threadKey === threadKey &&
			leadingKey != null &&
			prev.leadingKey != null &&
			leadingKey !== prev.leadingKey &&
			itemCount > prev.itemCount
		) {
			preservePrependScrollAnchor(el, { scrollHeight: prev.scrollHeight, scrollTop: prev.scrollTop });
		}
		prevRef.current = { threadKey, leadingKey, itemCount, scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
	}, [itemCount, leadingKey, scrollRef, threadKey]);

	useEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		const onScroll = () => {
			if (!prevRef.current) return;
			prevRef.current.scrollTop = el.scrollTop;
			prevRef.current.scrollHeight = el.scrollHeight;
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

/** Critically-damped rAF sticky-bottom scroll state machine with 32-thread LRU offset retention. */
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
	const programmaticUntilRef = useRef(0);
	const lastScrollHeightRef = useRef(0);
	const lastClientHeightRef = useRef(0);
	const touchStartYRef = useRef<number | null>(null);
	const scrollbarDragRef = useRef(false);
	const upwardIntentUntilRef = useRef(0);
	const threadKeyRef = useRef<string | null>(threadKey);
	const pendingOpenRef = useRef<PendingOpen | null>(null);

	const cancelAnimation = useCallback(() => {
		if (rafRef.current !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafRef.current);
		rafRef.current = null;
		lastFrameTimeRef.current = null;
		glideRef.current = null;
	}, []);

	const cancelPendingOpen = useCallback(() => {
		const pending = pendingOpenRef.current;
		if (!pending) return;
		if (pending.raf !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(pending.raf);
		pendingOpenRef.current = null;
	}, []);

	const persistOffset = useCallback((el: HTMLElement | null, mode: StickyScrollMode, scrollTop?: number) => {
		if (el && threadKeyRef.current) saveScrollOffset(threadKeyRef.current, { mode, scrollTop: scrollTop ?? el.scrollTop });
	}, []);

	const syncDetached = useCallback(
		(el = scrollRef.current) => {
			const visible = modeRef.current === "detached" && (!el || !isEffectivelyAtBottom(el));
			setIsDetached((current) => (current === visible ? current : visible));
		},
		[scrollRef],
	);

	const setMode = useCallback(
		(next: StickyScrollMode, clearUnread: boolean, el = scrollRef.current) => {
			modeRef.current = next;
			syncDetached(el);
			if (clearUnread) setHasUnread(false);
			persistOffset(el, next);
		},
		[persistOffset, syncDetached],
	);

	const setScrollTopProgrammatic = useCallback(
		(el: HTMLElement, nextTop: number) => {
			const clamped = Math.max(0, Math.min(maxScrollTop(el), nextTop));
			programmaticTopRef.current = clamped;
			programmaticUntilRef.current = nowMs() + PROGRAMMATIC_GUARD_MS;
			el.scrollTop = clamped;
			persistOffset(el, modeRef.current, clamped);
		},
		[persistOffset],
	);

	const detachNow = useCallback(() => {
		cancelAnimation();
		const el = scrollRef.current;
		if (!el || isEffectivelyAtBottom(el)) setMode("pinned", true, el);
		else setMode("detached", false, el);
	}, [cancelAnimation, scrollRef, setMode]);

	const repinNow = useCallback(() => {
		upwardIntentUntilRef.current = 0;
		setMode("pinned", true);
	}, [setMode]);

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
			if (pendingOpenRef.current) {
				lastFrameTimeRef.current = null;
				rafRef.current = requestAnimationFrame(step);
				return;
			}
			const now = Number.isFinite(timestamp) ? timestamp : nowMs();
			const liveTarget = maxScrollTop(currentEl);
			const activeGlide = glideRef.current;

			if (activeGlide) {
				const t = Math.max(0, Math.min(1, (now - activeGlide.startTime) / activeGlide.durationMs));
				const nextTop = activeGlide.startTop + (liveTarget - activeGlide.startTop) * (1 - (1 - t) ** 5);
				if (t >= 1 || Math.abs(liveTarget - nextTop) < STICKY_SNAP_EPSILON_PX || Math.round(nextTop) === Math.round(currentEl.scrollTop)) {
					glideRef.current = null;
					lastFrameTimeRef.current = null;
					setScrollTopProgrammatic(currentEl, liveTarget);
					return;
				}
				setScrollTopProgrammatic(currentEl, nextTop);
				rafRef.current = requestAnimationFrame(step);
				return;
			}

			const dt = lastFrameTimeRef.current !== null ? Math.min(0.05, Math.max(0.001, (now - lastFrameTimeRef.current) / 1000)) : 1 / 60;
			lastFrameTimeRef.current = now;
			const currentDiff = liveTarget - currentEl.scrollTop;
			if (Math.abs(currentDiff) < STICKY_SNAP_EPSILON_PX) {
				lastFrameTimeRef.current = null;
				setScrollTopProgrammatic(currentEl, liveTarget);
				return;
			}
			const nextTop = currentEl.scrollTop + currentDiff * (1 - Math.exp(-STICKY_LERP_LAMBDA * dt));
			if (Math.round(nextTop) === Math.round(currentEl.scrollTop)) {
				lastFrameTimeRef.current = null;
				setScrollTopProgrammatic(currentEl, liveTarget);
				return;
			}
			setScrollTopProgrammatic(currentEl, nextTop);
			rafRef.current = requestAnimationFrame(step);
		};

		rafRef.current = requestAnimationFrame(step);
	}, [cancelAnimation, scrollRef, setScrollTopProgrammatic]);

	const scrollToBottom = useCallback(
		(options?: ScrollToBottomOptions) => {
			const el = scrollRef.current;
			cancelPendingOpen();
			repinNow();
			if (!el) return;
			const target = maxScrollTop(el);
			if (
				options?.instant ||
				readReducedMotion() ||
				typeof requestAnimationFrame !== "function" ||
				Math.abs(target - el.scrollTop) < STICKY_SNAP_EPSILON_PX
			) {
				cancelAnimation();
				setScrollTopProgrammatic(el, target);
				return;
			}
			glideRef.current = { startTop: el.scrollTop, startTime: nowMs(), durationMs: STICKY_GLIDE_DURATION_MS };
			lastFrameTimeRef.current = null;
			startFollowLoop();
		},
		[cancelAnimation, cancelPendingOpen, repinNow, scrollRef, setScrollTopProgrammatic, startFollowLoop],
	);

	const onContentMutate = useCallback(
		(options?: { forcePin?: boolean }) => {
			const el = scrollRef.current;
			if (options?.forcePin) {
				cancelPendingOpen();
				repinNow();
				if (el) {
					// Intentionally not lastClientHeightRef: a viewport shrink pending its
					// ResizeObserver callback must still be seen as a shrink there.
					lastScrollHeightRef.current = el.scrollHeight;
					startFollowLoop();
				}
				return;
			}
			if (el) lastScrollHeightRef.current = el.scrollHeight;
			if (modeRef.current === "pinned") startFollowLoop();
			else setHasUnread(true);
		},
		[cancelPendingOpen, repinNow, scrollRef, startFollowLoop],
	);

	useLayoutEffect(() => {
		cancelPendingOpen();
		threadKeyRef.current = threadKey;
		if (!enabled) return;
		const el = scrollRef.current;
		if (!el) return;
		cancelAnimation();

		const stored = threadKey ? getStoredScrollOffset(threadKey) : undefined;
		const maxTop = maxScrollTop(el);
		const clamped = stored ? Math.max(0, Math.min(maxTop, stored.scrollTop)) : maxTop;
		const restoreDetached = stored?.mode === "detached" && isScrollable(el) && maxTop - clamped > STICKY_REPIN_THRESHOLD_PX;
		modeRef.current = restoreDetached ? "detached" : "pinned";
		setIsDetached(restoreDetached);
		setHasUnread(false);
		setScrollTopProgrammatic(el, restoreDetached ? clamped : maxTop);
		lastScrollHeightRef.current = el.scrollHeight;
		lastClientHeightRef.current = el.clientHeight;

		return () => {
			cancelAnimation();
		};
	}, [cancelAnimation, cancelPendingOpen, enabled, scrollRef, setScrollTopProgrammatic, threadKey]);

	useEffect(() => {
		if (!enabled) return;
		const el = scrollRef.current;
		if (!el) return;
		lastScrollHeightRef.current = el.scrollHeight;
		lastClientHeightRef.current = el.clientHeight;

		const markUpwardIntent = () => {
			cancelPendingOpen();
			if (!isScrollable(el)) {
				if (modeRef.current === "detached") repinNow();
				return;
			}
			cancelAnimation();
			upwardIntentUntilRef.current = nowMs() + UPWARD_INTENT_WINDOW_MS;
			if (!isEffectivelyAtBottom(el)) detachNow();
		};

		const cleanups: Array<() => void> = [];
		const listen = (target: EventTarget, type: string, handler: EventListener, options?: AddEventListenerOptions) => {
			target.addEventListener(type, handler, options);
			cleanups.push(() => target.removeEventListener(type, handler));
		};
		const clearDrag = () => {
			scrollbarDragRef.current = false;
		};
		const rememberOpen = (event: Event) => {
			const pending = pendingOpenFromEvent(event, el);
			cancelPendingOpen();
			if (!pending) return;
			pendingOpenRef.current = pending;
			const check = () => {
				if (pendingOpenRef.current !== pending) return;
				pendingOpenRef.current = null;
				if (!pendingOpenChanged(pending)) return;
				cancelAnimation();
				setMode("detached", false, el);
			};
			pending.raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame(check) : (queueMicrotask(check), null);
		};
		listen(el, "click", rememberOpen, { capture: true, passive: true });
		listen(
			el,
			"keydown",
			((event: KeyboardEvent) => {
				if (event.key === "Enter" || event.key === " ") rememberOpen(event);
			}) as EventListener,
			{ capture: true, passive: true },
		);

		listen(
			el,
			"wheel",
			((e: WheelEvent) => {
				cancelPendingOpen();
				if (e.deltaY < 0) markUpwardIntent();
			}) as EventListener,
			{ passive: true },
		);
		listen(
			el,
			"touchstart",
			((e: TouchEvent) => {
				cancelPendingOpen();
				touchStartYRef.current = e.touches[0]?.clientY ?? null;
			}) as EventListener,
			{ passive: true },
		);
		listen(
			el,
			"touchmove",
			((e: TouchEvent) => {
				const y = e.touches[0]?.clientY;
				if (y !== undefined && touchStartYRef.current !== null && y > touchStartYRef.current + 2) markUpwardIntent();
			}) as EventListener,
			{ passive: true },
		);
		listen(
			el,
			"touchend",
			() => {
				touchStartYRef.current = null;
			},
			{ passive: true },
		);
		listen(
			el,
			"pointerdown",
			((e: PointerEvent) => {
				const rect = el.getBoundingClientRect();
				const gutter =
					el.offsetWidth > el.clientWidth ? Math.max(SCROLLBAR_GUTTER_PX, el.offsetWidth - el.clientWidth) : SCROLLBAR_GUTTER_PX;
				if (rect.width > 0 && e.clientX >= rect.right - gutter && e.clientX <= rect.right) scrollbarDragRef.current = true;
			}) as EventListener,
			{ passive: true },
		);
		listen(el, "keydown", ((e: KeyboardEvent) => {
			const active = typeof document !== "undefined" ? document.activeElement : null;
			if (active && active !== el && !el.contains(active) && active !== document.body) return;
			if (e.key === "PageUp" || e.key === "ArrowUp" || e.key === "Home") markUpwardIntent();
			else if (e.key === "End") repinNow();
		}) as EventListener);
		listen(
			el,
			"scroll",
			() => {
				if (el.clientHeight === 0) return;
				const now = nowMs();
				if (
					!scrollbarDragRef.current &&
					programmaticTopRef.current !== null &&
					now <= programmaticUntilRef.current &&
					Math.abs(el.scrollTop - programmaticTopRef.current) <= 2
				) {
					return;
				}
				if (isEffectivelyAtBottom(el)) {
					if (modeRef.current === "detached") repinNow();
					else persistOffset(el, "pinned");
					return;
				}
				const dist = distanceFromBottom(el);
				if (
					((scrollbarDragRef.current || now <= upwardIntentUntilRef.current) && dist > STICKY_REPIN_THRESHOLD_PX) ||
					(modeRef.current === "pinned" && dist > STICKY_DETACH_THRESHOLD_PX)
				) {
					detachNow();
				} else if (modeRef.current === "detached" && dist <= STICKY_REPIN_THRESHOLD_PX) {
					repinNow();
				} else {
					persistOffset(el, modeRef.current);
					syncDetached(el);
				}
			},
			{ passive: true },
		);

		if (typeof window !== "undefined") {
			listen(window, "pointerup", clearDrag, { passive: true });
			listen(window, "pointercancel", clearDrag, { passive: true });
		}

		let resizeObserver: ResizeObserver | null = null;
		const observedTarget = contentRef?.current ?? (el.firstElementChild instanceof HTMLElement ? el.firstElementChild : el);
		if (typeof ResizeObserver === "function") {
			resizeObserver = new ResizeObserver(() => {
				const nextHeight = el.scrollHeight;
				const nextClientHeight = el.clientHeight;
				if (nextClientHeight === 0) return;
				const grew = nextHeight > lastScrollHeightRef.current;
				// Viewport shrink (context tray mounts, composer wraps) raises maxScrollTop
				// without scrollHeight growing; pinned mode must follow it or the last
				// line sits slammed above the composer instead of in the pb-10 tail room.
				const viewportShrank = nextClientHeight < lastClientHeightRef.current;
				const shrank = nextHeight < lastScrollHeightRef.current;
				lastScrollHeightRef.current = nextHeight;
				lastClientHeightRef.current = nextClientHeight;
				if (modeRef.current === "detached") {
					if (shrank && isEffectivelyAtBottom(el)) {
						repinNow();
						return;
					}
					syncDetached(el);
					return;
				}
				if (nowMs() <= (recentPrependAt.get(el) ?? 0)) return;
				if (modeRef.current === "pinned" && (grew || viewportShrank)) startFollowLoop();
			});
			resizeObserver.observe(el);
			if (observedTarget && observedTarget !== el) resizeObserver.observe(observedTarget);
		}

		return () => {
			cancelAnimation();
			cancelPendingOpen();
			resizeObserver?.disconnect();
			for (const off of cleanups) off();
		};
	}, [
		cancelAnimation,
		cancelPendingOpen,
		contentRef,
		detachNow,
		enabled,
		persistOffset,
		repinNow,
		scrollRef,
		setMode,
		startFollowLoop,
		syncDetached,
	]);

	return { isDetached, hasUnread, scrollToBottom, onContentMutate };
}
