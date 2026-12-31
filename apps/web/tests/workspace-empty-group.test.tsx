/** A view without anything open stays quiet, and leads to the files. */
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { firstRender } from "./support/render";
import { mountWorkspacePage } from "./support/workspaceMount";

afterEach(() => {
	cleanup();
	localStorage.clear();
});

it("leads from the empty Agent view to the files, which only Code and Write list", async () => {
	await mountWorkspacePage();
	const empty = await waitFor(() => {
		const found = document.querySelector<HTMLElement>("[data-group-empty]");
		expect(found).toBeTruthy();
		return found!;
	}, firstRender);
	expect(document.querySelector("[data-file-panel]")).toBeNull();
	expect(empty.textContent).not.toContain("explorer");
	expect(empty.textContent).toContain("Nothing open here.");
	await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Show files in Code" })));
	await waitFor(() => expect(document.querySelector("[data-file-panel] [data-explorer]")).toBeTruthy());
	expect(document.querySelector("[data-code-empty]")).toBeTruthy();
});
