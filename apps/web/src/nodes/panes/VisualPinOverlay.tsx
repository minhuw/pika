/**
 * Interactive Visual Pin & Region Crop Overlay (`docs/specs/DESIGN_SYSTEM.md`, "Conversations and the composer").
 *
 * Mounts directly over a Browser `<img>` or Desktop `<video>` viewport when `active === true`:
 * - `mode="point"`: single click pins normalized `(x, y)` in `[0, 1]` for CDP `browser.inspect`.
 * - `mode="region"`: drag draws a crisp 1.5 px dashed marquee and commits a normalized `{ x, y, width, height }`
 *   crop box; a click below `dragThresholdPx` commits the full frame `{ x: 0, y: 0, width: 1, height: 1 }`.
 * - Pressing `Escape` cancels immediately (`onCancel`).
 */

import { useEffect, useRef, useState, type MouseEvent, type PointerEvent, type WheelEvent } from "react";
import { cn } from "../../components/ui";

export type VisualPinMode = "point" | "region";

export interface NormalizedPoint {
	/** Normalized horizontal coordinate in `[0, 1]`. */
	x: number;
	/** Normalized vertical coordinate in `[0, 1]`. */
	y: number;
}

export interface NormalizedRect {
	/** Normalized left coordinate in `[0, 1]`. */
	x: number;
	/** Normalized top coordinate in `[0, 1]`. */
	y: number;
	/** Normalized width in `[0, 1]` with `x + width <= 1`. */
	width: number;
	/** Normalized height in `[0, 1]` with `y + height <= 1`. */
	height: number;
}

export type BoundsLike = Pick<DOMRectReadOnly, "left" | "top" | "width" | "height">;

export interface CaptureRegionOptions {
	mimeType?: "image/png" | "image/jpeg" | "image/webp";
	quality?: number;
	maxDimension?: number;
}

export interface VisualPinOverlayProps {
	/** When false, renders nothing so all viewport input passes straight through. */
	active: boolean;
	/** `"point"` = single-click normalized point pin; `"region"` = drag-to-crop or click-to-full-frame. */
	mode: VisualPinMode;
	/** Fired in `"point"` mode with normalized `(x, y)` in `[0, 1]`. */
	onPinPoint?: (point: NormalizedPoint) => void;
	/** Fired in `"region"` mode with the normalized rect and whether it came from a `"crop"` drag or `"full"` click. */
	onSelectRegion?: (rect: NormalizedRect, kind: "crop" | "full") => void;
	/** Fired when the user presses `Escape` to cancel picking/cropping. */
	onCancel?: () => void;
	/** Minimum drag distance in CSS pixels (on either axis) before `"region"` mode becomes a crop box. Defaults to `8`. */
	dragThresholdPx?: number;
	/** Optional accessible label for the overlay region. */
	ariaLabel?: string;
	className?: string;
}

export const FULL_FRAME_RECT: Readonly<NormalizedRect> = Object.freeze({ x: 0, y: 0, width: 1, height: 1 });
const DEFAULT_DRAG_THRESHOLD_PX = 8;

function clamp01(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.min(1, value));
}

/**
 * Normalizes a viewport client coordinate `(clientX, clientY)` against `bounds` into `[0, 1]`.
 * Non-finite inputs or zero-sized bounds safely clamp to `0`.
 */
export function normalizeClientPoint(clientX: number, clientY: number, bounds: BoundsLike): NormalizedPoint {
	const x =
		Number.isFinite(bounds.width) && bounds.width > 0 && Number.isFinite(bounds.left)
			? clamp01((clientX - bounds.left) / bounds.width)
			: 0;
	const y =
		Number.isFinite(bounds.height) && bounds.height > 0 && Number.isFinite(bounds.top)
			? clamp01((clientY - bounds.top) / bounds.height)
			: 0;
	return { x, y };
}

/**
 * Computes a valid clamped normalized rectangle from two corners (in any drag direction).
 * When `bounds` is provided, `start` and `end` are treated as client coordinates and normalized first;
 * when omitted, `start` and `end` are clamped as already-normalized `[0, 1]` points.
 */
export function normalizeDragRect(start: NormalizedPoint, end: NormalizedPoint, bounds?: BoundsLike): NormalizedRect {
	const a = bounds ? normalizeClientPoint(start.x, start.y, bounds) : { x: clamp01(start.x), y: clamp01(start.y) };
	const b = bounds ? normalizeClientPoint(end.x, end.y, bounds) : { x: clamp01(end.x), y: clamp01(end.y) };
	const x = Math.min(a.x, b.x);
	const y = Math.min(a.y, b.y);
	const x2 = Math.max(a.x, b.x);
	const y2 = Math.max(a.y, b.y);
	return {
		x,
		y,
		width: Math.max(0, Math.min(1 - x, x2 - x)),
		height: Math.max(0, Math.min(1 - y, y2 - y)),
	};
}

function resolveMediaSourceSize(mediaEl: HTMLImageElement | HTMLVideoElement): { width: number; height: number } {
	if ("videoWidth" in mediaEl) {
		return {
			width: mediaEl.videoWidth || mediaEl.clientWidth || 0,
			height: mediaEl.videoHeight || mediaEl.clientHeight || 0,
		};
	}
	return {
		width: mediaEl.naturalWidth || mediaEl.width || mediaEl.clientWidth || 0,
		height: mediaEl.naturalHeight || mediaEl.height || mediaEl.clientHeight || 0,
	};
}

/**
 * Captures the full frame (when `rect` is omitted) or a normalized `[0, 1]` cropped region of an
 * `<img>` or `<video>` element into a data URL. Safely returns `null` in headless/jsdom environments
 * or when media dimensions / canvas 2D context / export permissions are unavailable.
 */
export function captureElementRegionDataUrl(
	mediaEl: HTMLImageElement | HTMLVideoElement | null | undefined,
	rect?: NormalizedRect | null,
	options?: CaptureRegionOptions,
): string | null {
	if (!mediaEl || typeof document === "undefined") return null;

	const { width: sourceWidth, height: sourceHeight } = resolveMediaSourceSize(mediaEl);
	if (!Number.isFinite(sourceWidth) || !Number.isFinite(sourceHeight) || sourceWidth <= 0 || sourceHeight <= 0) {
		return null;
	}

	const normX = rect ? clamp01(rect.x) : 0;
	const normY = rect ? clamp01(rect.y) : 0;
	const normW = rect ? Math.max(0, Math.min(1 - normX, clamp01(rect.width))) : 1;
	const normH = rect ? Math.max(0, Math.min(1 - normY, clamp01(rect.height))) : 1;
	if (normW <= 0 || normH <= 0) return null;

	const sx = Math.min(sourceWidth - 1, Math.round(normX * sourceWidth));
	const sy = Math.min(sourceHeight - 1, Math.round(normY * sourceHeight));
	const sw = Math.max(1, Math.min(sourceWidth - sx, Math.round(normW * sourceWidth)));
	const sh = Math.max(1, Math.min(sourceHeight - sy, Math.round(normH * sourceHeight)));

	let dw = sw;
	let dh = sh;
	if (typeof options?.maxDimension === "number" && Number.isFinite(options.maxDimension) && options.maxDimension > 0) {
		const largest = Math.max(sw, sh);
		if (largest > options.maxDimension) {
			const scale = options.maxDimension / largest;
			dw = Math.max(1, Math.round(sw * scale));
			dh = Math.max(1, Math.round(sh * scale));
		}
	}

	try {
		const canvas = document.createElement("canvas");
		canvas.width = dw;
		canvas.height = dh;
		const ctx = canvas.getContext("2d");
		if (!ctx || typeof ctx.drawImage !== "function") return null;
		ctx.drawImage(mediaEl, sx, sy, sw, sh, 0, 0, dw, dh);
		const mimeType = options?.mimeType ?? "image/png";
		const dataUrl = typeof options?.quality === "number" ? canvas.toDataURL(mimeType, options.quality) : canvas.toDataURL(mimeType);
		return typeof dataUrl === "string" && dataUrl.startsWith("data:") ? dataUrl : null;
	} catch {
		return null;
	}
}

interface ActiveDragState {
	mode: VisualPinMode;
	pointerId: number;
	startClientX: number;
	startClientY: number;
	bounds: BoundsLike;
}

export function VisualPinOverlay({
	active,
	mode,
	onPinPoint,
	onSelectRegion,
	onCancel,
	dragThresholdPx = DEFAULT_DRAG_THRESHOLD_PX,
	ariaLabel,
	className,
}: VisualPinOverlayProps) {
	const dragRef = useRef<ActiveDragState | null>(null);
	const suppressClickRef = useRef(false);
	const suppressTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const [selection, setSelection] = useState<{ mode: VisualPinMode; rect: NormalizedRect } | null>(null);
	const selectionRect = active && mode === "region" && selection?.mode === mode ? selection.rect : null;

	useEffect(() => {
		if (!active) {
			dragRef.current = null;
			return;
		}
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			dragRef.current = null;
			setSelection(null);
			onCancel?.();
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => {
			window.removeEventListener("keydown", onKeyDown, true);
		};
	}, [active, onCancel]);

	useEffect(() => {
		return () => {
			if (suppressTimerRef.current !== undefined) {
				clearTimeout(suppressTimerRef.current);
			}
		};
	}, []);

	if (!active) return null;

	const armClickSuppression = () => {
		suppressClickRef.current = true;
		if (suppressTimerRef.current !== undefined) clearTimeout(suppressTimerRef.current);
		suppressTimerRef.current = setTimeout(() => {
			suppressClickRef.current = false;
			suppressTimerRef.current = undefined;
		}, 0);
	};

	const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
		event.stopPropagation();
		if (typeof event.button === "number" && event.button !== 0) return;
		event.preventDefault();
		suppressClickRef.current = false;
		const bounds = event.currentTarget.getBoundingClientRect();
		dragRef.current = {
			mode,
			pointerId: event.pointerId,
			startClientX: event.clientX,
			startClientY: event.clientY,
			bounds,
		};
		try {
			event.currentTarget.setPointerCapture?.(event.pointerId);
		} catch {
			// Guarded for jsdom / synthetic pointer events without an active pointer.
		}
	};

	const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
		const drag = dragRef.current;
		if (!drag || drag.mode !== mode) return;
		if (Number.isFinite(drag.pointerId) && Number.isFinite(event.pointerId) && drag.pointerId !== event.pointerId) return;
		event.preventDefault();
		event.stopPropagation();
		if (mode !== "region") return;
		const dx = Math.abs(event.clientX - drag.startClientX);
		const dy = Math.abs(event.clientY - drag.startClientY);
		if (dx >= dragThresholdPx || dy >= dragThresholdPx) {
			setSelection({
				mode,
				rect: normalizeDragRect({ x: drag.startClientX, y: drag.startClientY }, { x: event.clientX, y: event.clientY }, drag.bounds),
			});
		} else {
			setSelection(null);
		}
	};

	const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
		event.stopPropagation();
		try {
			event.currentTarget.releasePointerCapture?.(event.pointerId);
		} catch {
			// Guarded for jsdom / synthetic pointer events.
		}
		const drag = dragRef.current;
		dragRef.current = null;
		setSelection(null);
		if (!drag || drag.mode !== mode) return;
		event.preventDefault();
		armClickSuppression();

		const { bounds } = drag;
		if (bounds.width <= 0 || bounds.height <= 0) return;

		if (mode === "point") {
			onPinPoint?.(normalizeClientPoint(event.clientX, event.clientY, bounds));
			return;
		}

		const dx = Math.abs(event.clientX - drag.startClientX);
		const dy = Math.abs(event.clientY - drag.startClientY);
		if (dx >= dragThresholdPx || dy >= dragThresholdPx) {
			const rect = normalizeDragRect(
				{ x: drag.startClientX, y: drag.startClientY },
				{ x: event.clientX, y: event.clientY },
				bounds,
			);
			if (rect.width > 0 && rect.height > 0) {
				onSelectRegion?.(rect, "crop");
				return;
			}
		}
		onSelectRegion?.({ ...FULL_FRAME_RECT }, "full");
	};

	const handlePointerCancel = (event: PointerEvent<HTMLDivElement>) => {
		event.stopPropagation();
		dragRef.current = null;
		setSelection(null);
	};

	const handleClick = (event: MouseEvent<HTMLDivElement>) => {
		event.preventDefault();
		event.stopPropagation();
		if (suppressClickRef.current) {
			suppressClickRef.current = false;
			return;
		}
		const bounds = event.currentTarget.getBoundingClientRect();
		if (bounds.width <= 0 || bounds.height <= 0) return;
		if (mode === "point") {
			onPinPoint?.(normalizeClientPoint(event.clientX, event.clientY, bounds));
		} else {
			onSelectRegion?.({ ...FULL_FRAME_RECT }, "full");
		}
	};

	const stopMouseLeak = (event: MouseEvent<HTMLDivElement>) => {
		event.stopPropagation();
	};

	const stopWheelLeak = (event: WheelEvent<HTMLDivElement>) => {
		event.stopPropagation();
	};

	return (
		<div
			role="region"
			aria-label={ariaLabel ?? (mode === "point" ? "Pin element overlay" : "Select region overlay")}
			data-visual-pin-overlay={mode}
			data-pin-dragging={selectionRect ? "true" : "false"}
			onPointerDown={handlePointerDown}
			onPointerMove={handlePointerMove}
			onPointerUp={handlePointerUp}
			onPointerCancel={handlePointerCancel}
			onClick={handleClick}
			onMouseDown={stopMouseLeak}
			onMouseUp={stopMouseLeak}
			onMouseMove={stopMouseLeak}
			onWheel={stopWheelLeak}
			className={cn(
				"absolute inset-0 z-20 cursor-crosshair touch-none bg-black/[0.03] ring-1 ring-inset ring-accent/45 outline-none select-none",
				className,
			)}
		>
			{selectionRect && (
				<div
					data-visual-pin-marquee=""
					className="pointer-events-none absolute border-[1.5px] border-dashed border-accent bg-accent/10 shadow-[0_0_0_1px_rgb(255_255_255/0.55)]"
					style={{
						left: `${selectionRect.x * 100}%`,
						top: `${selectionRect.y * 100}%`,
						width: `${selectionRect.width * 100}%`,
						height: `${selectionRect.height * 100}%`,
					}}
				/>
			)}
		</div>
	);
}
