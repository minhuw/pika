import type { Box, Point } from "./geometry.ts";

/** What a canvas shows: the world point in the middle of the viewport, and screen pixels for each world unit. */
export interface CameraState {
	x: number;
	y: number;
	zoom: number;
}

/** The size of the canvas in CSS pixels. */
export interface Viewport {
	w: number;
	h: number;
}

export interface ZoomBounds {
	minZoom: number;
	maxZoom: number;
}

export const ZOOM_BOUNDS: Readonly<ZoomBounds> = { minZoom: 0.08, maxZoom: 4 };
/** A fitted figure is never larger than it is, so two nodes beside each other do not fill the window. */
const FIT_BOUNDS: Readonly<ZoomBounds> = { minZoom: ZOOM_BOUNDS.minZoom, maxZoom: 1 };

const clampZoom = (zoom: number, { minZoom, maxZoom }: ZoomBounds): number => Math.max(minZoom, Math.min(maxZoom, zoom));

export const screenToWorld = (camera: CameraState, sx: number, sy: number, viewport: Viewport): Point => ({
	x: camera.x + (sx - viewport.w / 2) / camera.zoom,
	y: camera.y + (sy - viewport.h / 2) / camera.zoom,
});

export const worldToScreen = (camera: CameraState, wx: number, wy: number, viewport: Viewport): Point => ({
	x: (wx - camera.x) * camera.zoom + viewport.w / 2,
	y: (wy - camera.y) * camera.zoom + viewport.h / 2,
});

/** Moves the figure by the way of the pointer: it goes right when `dxScreen` is positive. */
export const panCamera = (camera: CameraState, dxScreen: number, dyScreen: number): CameraState => ({
	x: camera.x - dxScreen / camera.zoom,
	y: camera.y - dyScreen / camera.zoom,
	zoom: camera.zoom,
});

/** Zooms by `factor`, and keeps the world point under the anchor in its place, also when the zoom reaches its limit. */
export function zoomCameraAt(
	camera: CameraState,
	factor: number,
	anchorScreenX: number,
	anchorScreenY: number,
	viewport: Viewport,
	bounds: ZoomBounds = ZOOM_BOUNDS,
): CameraState {
	const zoom = clampZoom(camera.zoom * factor, bounds);
	const anchor = screenToWorld(camera, anchorScreenX, anchorScreenY, viewport);
	return {
		x: anchor.x - (anchorScreenX - viewport.w / 2) / zoom,
		y: anchor.y - (anchorScreenY - viewport.h / 2) / zoom,
		zoom,
	};
}

const isLength = (side: number): boolean => Number.isFinite(side) && side >= 0;

/**
 * Shows the whole box in the middle of the viewport, with `padding` screen pixels around it. A single point is shown at
 * its natural size. `null` (nothing to show), and a box or viewport that is none, give the origin.
 */
export function fitBounds(bounds: Box | null, viewport: Viewport, padding = 40, zoomBounds: ZoomBounds = FIT_BOUNDS): CameraState {
	const natural = clampZoom(1, zoomBounds);
	if (
		!bounds ||
		![bounds.w, bounds.h, viewport.w, viewport.h].every(isLength) ||
		!Number.isFinite(bounds.x) ||
		!Number.isFinite(bounds.y)
	) {
		return { x: 0, y: 0, zoom: natural };
	}
	const centre = { x: bounds.x + bounds.w / 2, y: bounds.y + bounds.h / 2 };
	// A padding wider than the viewport still leaves something to divide.
	const room = (side: number): number => Math.max(1, side - 2 * padding);
	const zooms: number[] = [];
	if (bounds.w > 0) zooms.push(room(viewport.w) / bounds.w);
	if (bounds.h > 0) zooms.push(room(viewport.h) / bounds.h);
	return { ...centre, zoom: zooms.length === 0 ? natural : clampZoom(Math.min(...zooms), zoomBounds) };
}
