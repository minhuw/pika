import docsData from "virtual:pi-docs";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppRoutes } from "../src/App";
import { searchDocs } from "../src/docs/search";
import { firstRender } from "./support/render";

const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
afterEach(() => {
	vi.unstubAllGlobals();
	if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
	else Reflect.deleteProperty(navigator, "clipboard");
});
function Location() {
	const { pathname, search, hash } = useLocation();
	return (
		<output data-testid="location">
			{pathname}
			{search}
			{hash}
		</output>
	);
}
const openDocs = (path = "/docs", basename = "/") =>
	render(
		<MemoryRouter basename={basename} initialEntries={[path]}>
			<AppRoutes />
			<Location />
		</MemoryRouter>,
	);
const mockClipboard = () => {
	const writeText = vi.fn().mockResolvedValue(undefined);
	Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
	return writeText;
};
const loc = () => screen.getByTestId("location").textContent;
const findH1 = (name: string) => screen.findByRole("heading", { level: 1, name }, firstRender);
const mainLink = (name: string) => within(screen.getByRole("main")).getByRole("link", { name });

describe("public documentation", () => {
	it("opens the reference without an authentication or data request", async () => {
		const fetch = vi.fn().mockRejectedValue(new Error("Documentation must not request private data"));
		vi.stubGlobal("fetch", fetch);
		document.title = "pika";
		const view = openDocs();
		expect([
			Boolean(await findH1("Reference")),
			document.title,
			screen.getByRole("table").textContent?.includes("/herder"),
			fetch.mock.calls.length,
		]).toEqual([true, "Reference · Pi extensions", true, 0]);
		fireEvent.click(screen.getByRole("button", { name: "Delegation" }));
		expect(["/herder", "/swarm", "/agents", "/council"].every((cmd) => screen.getByRole("table").textContent?.includes(cmd))).toBe(true);
		view.unmount();
		expect(document.title).toBe("pika");
	});
	it("renders canonical articles and follows relative links under a deployment basename", async () => {
		openDocs("/pika/docs/guides/delegation", "/pika");
		expect(await findH1("Delegation")).toBeTruthy();
		expect([mainLink("Orchestration").getAttribute("href"), mainLink("View source on GitHub").getAttribute("href")]).toEqual([
			"/pika/docs/extensions/orchestration",
			"https://github.com/minhuw/pi-extensions/blob/master/docs/guides/delegation.md",
		]);
		for (const h of docsData.pages.find((p) => p.slug === "guides/delegation")!.headings)
			expect(document.getElementById(h.id)?.textContent).toBe(h.title);
		fireEvent.click(mainLink("Orchestration"));
		expect(await findH1("Orchestration")).toBeTruthy();
	});
	it("keeps the query in the URL and supports a useful empty result", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			openDocs("/docs/search?q=%2Fherder");
			const input = (await screen.findByLabelText("Search documentation content", {}, firstRender)) as HTMLInputElement;
			const links = within(within(screen.getByRole("main")).getByRole("list")).getAllByRole("link");
			const first = links[0];
			expect([
				input.value,
				first.textContent?.includes("/herder"),
				first.getAttribute("href"),
				links.length >= 3,
				consoleError.mock.calls.length,
			]).toEqual(["/herder", true, "/docs/extensions/orchestration", true, 0]);
			fireEvent.change(input, { target: { value: "not-a-real-docs-term-923" } });
			expect([Boolean(await screen.findByRole("heading", { name: "No results" })), loc()]).toEqual([
				true,
				"/docs/search?q=not-a-real-docs-term-923",
			]);
			fireEvent.change(input, { target: { value: "" } });
			expect([Boolean(await screen.findByRole("heading", { name: "Browse documentation" })), loc()]).toEqual([true, "/docs/search"]);
		} finally {
			consoleError.mockRestore();
		}
	});
	it("submits masthead search and leaves ordinary input typing alone", async () => {
		openDocs();
		const input = await screen.findByLabelText("Search documentation", { selector: "input" }, firstRender);
		fireEvent.keyDown(window, { key: "/" });
		const key = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
		input.dispatchEvent(key);
		expect([document.activeElement, key.defaultPrevented]).toEqual([input, false]);
		fireEvent.change(input, { target: { value: "/herder" } });
		fireEvent.submit(input.closest("form")!);
		expect([Boolean(await screen.findByLabelText("Search documentation content")), loc()]).toEqual([true, "/docs/search?q=%2Fherder"]);
	});
	it("copies the actual command and reports clipboard failure with recovery", async () => {
		const writeText = mockClipboard();
		openDocs();
		const button = await screen.findByRole("button", { name: "Copy code" }, firstRender);
		fireEvent.click(button);
		expect(await screen.findByText("Code copied")).toBeTruthy();
		expect(writeText).toHaveBeenCalledWith(
			"/goal --budget 100000 Investigate the slow build and identify its largest bottleneck with evidence",
		);
		writeText.mockRejectedValueOnce(new Error("denied"));
		fireEvent.click(button);
		expect(await screen.findByText("Select and copy the code below")).toBeTruthy();
	});
	it("preserves fenced code text when rendering Markdown examples", async () => {
		const writeText = mockClipboard();
		openDocs("/docs/extensions/language");
		await findH1("Language");
		fireEvent.click(screen.getAllByRole("button", { name: "Copy code" })[0]);
		await waitFor(() => expect(writeText).toHaveBeenCalled());
		expect(writeText.mock.calls[0][0]).toBe(
			[
				"/language                  show the active language, this session's default, and the default for new sessions",
				"/language <name>           switch this session to <name>",
				"/language reset            return to this session's default",
				"/language default          show the default for new sessions",
				"/language default <name>   set the default for new sessions",
				"/language default off      remove the default for new sessions",
			].join("\n"),
		);
	});
	it("exposes the directory as a disclosure and retains theme preference", async () => {
		openDocs();
		const menu = await screen.findByRole("button", { name: "Browse documentation" }, firstRender);
		expect(menu.getAttribute("aria-expanded")).toBe("false");
		fireEvent.click(menu);
		expect(menu.getAttribute("aria-expanded")).toBe("true");
		fireEvent.click(screen.getByRole("button", { name: "Switch to dark theme" }));
		fireEvent.click(menu);
		expect([document.documentElement.dataset.theme, localStorage.getItem("pika-theme"), menu.getAttribute("aria-expanded")]).toEqual([
			"dark",
			"dark",
			"false",
		]);
	});
	it("offers navigation for an unknown page and tolerates malformed fragments", async () => {
		openDocs("/docs/missing-reference#%E0%A4%A");
		expect([
			Boolean(await screen.findByRole("heading", { name: "Page not found" }, firstRender)),
			mainLink("Reference overview").getAttribute("href"),
		]).toEqual([true, "/docs"]);
	});
});

describe("documentation search", () => {
	it("ranks exact commands first, finds sections, and requires every query term", () => {
		expect([
			searchDocs(docsData, "/herder")[0],
			searchDocs(docsData, "Slash Commands").some((r) => r.href === "/docs/extensions/orchestration#slash-commands"),
			searchDocs(docsData, "herder not-a-real-docs-term-923"),
			searchDocs(docsData, "   "),
		]).toEqual([expect.objectContaining({ title: "/herder", kind: "command" }), true, [], []]);
	});
	it("does not emit every chapter when only the page title matched", () => {
		expect(searchDocs(docsData, "herder").some((r) => r.kind === "heading" && r.title === "Development")).toBe(false);
	});
});
