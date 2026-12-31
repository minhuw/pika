import type { DocumentSession } from "@pika/documents";
import { createStore } from "@pika/documents";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import type { SourceController, SourceState, SourceViewInfo } from "../src/documents/modes/source/controller";
import { SourceStatusLine } from "../src/documents/modes/source/StatusLine";
import { SourceToolbar } from "../src/documents/modes/source/Toolbar";

function fakeController() {
	const state = createStore({
		files: [],
		mainId: "main",
		activeId: "main",
		view: "split",
		zoom: "fit",
		phase: "ready",
		problems: [],
		current: true,
		pages: [{}],
	} as unknown as SourceState);
	const viewInfo = createStore<SourceViewInfo>({ fittedZoom: 0.85 });
	const patch = (change: Partial<SourceState>) => state.set({ ...state.get(), ...change });
	return {
		state,
		viewInfo,
		controller: {
			session: { id: "doc" } as DocumentSession,
			state,
			viewInfo,
			patch,
			mode: { words: { loading: "" } },
		} as unknown as SourceController,
	};
}

it("keeps the view switch icon-only in the top bar", () => {
	const { controller } = fakeController();
	render(<SourceToolbar controller={controller} />);
	for (const label of ["Source", "Split", "Preview"]) {
		const button = screen.getByRole("button", { name: label });
		expect(button.textContent).toBe("");
		expect(button.querySelector("svg")).toBeTruthy();
	}
	expect(screen.queryByRole("button", { name: /Zoom/ })).toBeNull();
});

it("puts the zoom menu in the status line and steps from the actual fitted scale", async () => {
	const { state, controller } = fakeController();
	render(
		<SourceStatusLine
			controller={controller}
			session={controller.session}
			compile={{ dataset: {}, label: "Up to date", tone: "ok", calm: true, spinning: false, popover: () => null }}
			showProblems={false}
		/>,
	);

	const trigger = screen.getByRole("button", { name: "Zoom: Fit width" });
	expect(trigger.textContent).toContain("Fit width");
	expect(screen.queryByRole("button", { name: "Zoom in" })).toBeNull();
	expect(screen.queryByRole("button", { name: "Zoom out" })).toBeNull();

	// From fitted 85%, zoom in steps to 100%, not from 100% to 125%.
	fireEvent.click(trigger);
	fireEvent.click(await screen.findByRole("menuitem", { name: "Zoom in" }));
	await waitFor(() => expect(state.get().zoom).toBe(1));

	fireEvent.click(trigger);
	fireEvent.click(await screen.findByRole("menuitem", { name: "Zoom in" }));
	await waitFor(() => expect(state.get().zoom).toBe(1.25));
	expect(trigger.textContent).toContain("125%");

	fireEvent.click(trigger);
	fireEvent.click(await screen.findByRole("menuitem", { name: "Fit width" }));
	await waitFor(() => expect(state.get().zoom).toBe("fit"));
	expect(trigger.textContent).toContain("Fit width");

	fireEvent.click(trigger);
	fireEvent.click(await screen.findByRole("menuitem", { name: "Actual size" }));
	await waitFor(() => expect(state.get().zoom).toBe(1));
	expect(trigger.textContent).toContain("100%");
});
