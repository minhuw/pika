/** Zoom steps of a typeset preview, shared by the status line, the menu and the phone controls. */
import type { SourceController } from "./controller";

export const ZOOMS = [0.5, 0.67, 0.8, 1, 1.25, 1.5, 2];

/** The zoom that is on screen now: the fitted scale while the zoom follows the pane width. */
export function zoomNow(controller: SourceController): number {
	const state = controller.state.get();
	if (state.zoom !== "fit") return state.zoom;
	return controller.viewInfo.get().fittedZoom ?? 1;
}

export function stepZoom(controller: SourceController, by: 1 | -1): void {
	const now = zoomNow(controller);
	const next = by > 0 ? ZOOMS.find((zoom) => zoom > now) : [...ZOOMS].reverse().find((zoom) => zoom < now);
	if (next !== undefined) controller.patch({ zoom: next });
}
