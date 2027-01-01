/** The first run: a node is connected, and no project or agent leads to it from the sidebar. */
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { nodeCrypto, settle } from "./support/fakeNode";
import { firstRender } from "./support/render";
import { mountWorkspacePage } from "./support/workspaceMount";

const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);

beforeAll(() => void vi.stubGlobal("crypto", nodeCrypto));
afterEach(() => {
	cleanup();
	localStorage.clear();
});

it("lists the nodes where none is chosen, and opens one with a click", async () => {
	const page = await mountWorkspacePage({
		checkouts: [],
		capabilities: ["terminal", "files", "agent"],
		initialPath: "/workspace",
		routePattern: "/workspace/:node?/:terminal?",
	});
	try {
		await waitFor(() => expect(q("[data-node-choice]")).not.toBeNull(), firstRender);
		expect(q("[data-node-choice] h2")?.textContent).toBe("Open a node");
		expect(q("[data-agent-list] [data-node]")).toBeNull();
		const rows = [...document.querySelectorAll("[data-choose-node]")];
		expect(rows.map((row) => [row.getAttribute("data-choose-node"), row.textContent])).toEqual([["n1", "macOnline"]]);
		expect(q("[data-choose-node-fleet]")).toBeNull();
		fireEvent.click(rows[0]!);
		await waitFor(() => expect(q("[data-location-path]")?.getAttribute("data-location-path")).toBe("/workspace/n1"));
		await waitFor(() => expect(q("[data-machine-canvas='n1']")).not.toBeNull());
		expect(q("[data-node-choice]")).toBeNull();
	} finally {
		page.view.unmount();
		page.client.dispose();
		await act(() => settle(10));
	}
});
