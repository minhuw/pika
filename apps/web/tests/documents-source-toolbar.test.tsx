import { createStore } from "@pika/documents";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import type { SourceController, SourceState } from "../src/documents/modes/source/controller";
import { SourceToolbar } from "../src/documents/modes/source/Toolbar";

it("collapses zoom into one dropdown trigger, and steps, fits, and resets to actual size from the menu", async () => {
	const state = createStore({
		view: "split",
		zoom: "fit",
		phase: "ready",
		problems: [],
		current: true,
		pages: [{}],
	} as unknown as SourceState);
	const patch = (change: Partial<SourceState>) => state.set({ ...state.get(), ...change });
	render(<SourceToolbar controller={{ state, patch, mode: { words: { loading: "" } } } as unknown as SourceController} />);

	// One compact zoom control — no separate -, Fit width, + buttons in the topbar.
	const trigger = screen.getByRole("button", { name: "Zoom: Fit width" });
	expect(trigger.textContent).toContain("Fit width");
	expect(screen.queryByRole("button", { name: "Zoom in" })).toBeNull();
	expect(screen.queryByRole("button", { name: "Zoom out" })).toBeNull();

	// Zoom in from the menu steps to 125% and the trigger reflects it.
	fireEvent.click(trigger);
	fireEvent.click(await screen.findByRole("menuitem", { name: "Zoom in" }));
	await waitFor(() => expect(trigger.textContent).toContain("125%"));
	expect(state.get().zoom).toBe(1.25);

	// Fit width from the menu returns to fit.
	fireEvent.click(trigger);
	fireEvent.click(await screen.findByRole("menuitem", { name: "Fit width" }));
	await waitFor(() => expect(state.get().zoom).toBe("fit"));
	expect(trigger.textContent).toContain("Fit width");

	// Actual size pins 100%.
	fireEvent.click(trigger);
	fireEvent.click(await screen.findByRole("menuitem", { name: "Actual size" }));
	await waitFor(() => expect(state.get().zoom).toBe(1));
	expect(trigger.textContent).toContain("100%");
});
