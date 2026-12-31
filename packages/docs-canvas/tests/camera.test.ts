import { describe, expect, it } from "vitest";
import { type CameraState, fitBounds, panCamera, screenToWorld, worldToScreen, ZOOM_BOUNDS, zoomCameraAt } from "../src/camera.ts";

const viewport = { w: 900, h: 600 };
const camera: CameraState = { x: 120, y: -45, zoom: 1.7 };

function near(point: { x: number; y: number }, x: number, y: number): void {
	expect(point.x).toBeCloseTo(x, 8);
	expect(point.y).toBeCloseTo(y, 8);
}

describe("camera", () => {
	it("shows its own point in the middle, and goes to the world and back", () => {
		near(worldToScreen(camera, 120, -45, viewport), 450, 300);
		near(worldToScreen(camera, 130, -45, viewport), 467, 300);
		const world = screenToWorld(camera, 33, 512, viewport);
		near(worldToScreen(camera, world.x, world.y, viewport), 33, 512);
	});

	it("pans with the pointer at every zoom", () => {
		const before = worldToScreen(camera, 10, 20, viewport);
		near(worldToScreen(panCamera(camera, 35, -12), 10, 20, viewport), before.x + 35, before.y - 12);
	});

	it.each([1.25, 0.4, 1000, 0.00001])("keeps the point under the pointer when it zooms by %d", (factor) => {
		const under = screenToWorld(camera, 71, 540, viewport);
		const next = zoomCameraAt(camera, factor, 71, 540, viewport);
		near(worldToScreen(next, under.x, under.y, viewport), 71, 540);
		expect(next.zoom).toBeCloseTo(Math.max(ZOOM_BOUNDS.minZoom, Math.min(ZOOM_BOUNDS.maxZoom, 1.7 * factor)), 10);
	});

	it("takes other limits", () => {
		expect(zoomCameraAt(camera, 100, 0, 0, viewport, { minZoom: 0.5, maxZoom: 2 }).zoom).toBe(2);
		expect(zoomCameraAt(camera, 0.01, 0, 0, viewport, { minZoom: 0.5, maxZoom: 2 }).zoom).toBe(0.5);
	});
});

describe("fitBounds", () => {
	it("shows a whole box in the middle, with room around it", () => {
		const box = { x: -1000, y: 400, w: 4100, h: 900 };
		const fitted = fitBounds(box, viewport, 40);
		near(worldToScreen(fitted, box.x, box.y + box.h / 2, viewport), 40, 300);
		near(worldToScreen(fitted, box.x + box.w, box.y + box.h / 2, viewport), 860, 300);
	});

	it("shows a point and a small box at their natural size, unless told otherwise", () => {
		expect(fitBounds({ x: 7, y: 9, w: 0, h: 0 }, viewport)).toEqual({ x: 7, y: 9, zoom: 1 });
		expect(fitBounds({ x: 0, y: 0, w: 20, h: 0 }, viewport)).toEqual({ x: 10, y: 0, zoom: 1 });
		expect(fitBounds({ x: 0, y: 0, w: 20, h: 0 }, viewport, 40, ZOOM_BOUNDS).zoom).toBe(4);
	});

	it.each([
		{ x: 10, y: 20, w: 0, h: 100 },
		{ x: 10, y: 20, w: 100, h: 0 },
	])("fits a box that is only a line: $w by $h", (line) => {
		const centre = { x: 10 + line.w / 2, y: 20 + line.h / 2 };
		expect(fitBounds(line, viewport)).toEqual({ ...centre, zoom: 1 });
		// Only the side with a length decides: 820 or 520 pixels of room for 100 units, and then for 10,000.
		const room = line.w > 0 ? 820 : 520;
		expect(fitBounds(line, viewport, 40, { minZoom: 0.01, maxZoom: 50 }).zoom).toBeCloseTo(room / 100, 10);
		expect(fitBounds({ ...line, w: line.w * 100, h: line.h * 100 }, viewport).zoom).toBeCloseTo(Math.max(0.08, room / 10_000), 10);
		expect(fitBounds({ ...line, w: line.w * 1e6, h: line.h * 1e6 }, viewport).zoom).toBe(ZOOM_BOUNDS.minZoom);
	});

	it("gives the origin for a box or a viewport that is none", () => {
		const box = { x: 5, y: 5, w: 100, h: 100 };
		const origin = { x: 0, y: 0, zoom: 1 };
		for (const side of ["x", "y", "w", "h"]) {
			for (const value of [Number.NaN, Number.POSITIVE_INFINITY]) expect(fitBounds({ ...box, [side]: value }, viewport)).toEqual(origin);
		}
		for (const side of ["w", "h"]) {
			expect(fitBounds({ ...box, [side]: -1 }, viewport)).toEqual(origin);
			for (const value of [Number.NaN, Number.POSITIVE_INFINITY, -1])
				expect(fitBounds(box, { ...viewport, [side]: value })).toEqual(origin);
		}
	});

	it("has an answer without a box and without room", () => {
		expect(fitBounds(null, viewport)).toEqual({ x: 0, y: 0, zoom: 1 });
		expect(fitBounds({ x: 0, y: 0, w: 500, h: 500 }, { w: 0, h: 0 })).toEqual({ x: 250, y: 250, zoom: ZOOM_BOUNDS.minZoom });
	});
});
