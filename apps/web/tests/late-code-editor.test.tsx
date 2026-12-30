/** "Open as code" while the code editor cannot be fetched: the document stays, with what was typed. */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ErrorBoundary } from "../src/components/ErrorBoundary";
import type { Requests, RequestType, Results } from "../src/nodes/contract";
import { EditorStore, type FileTab } from "../src/nodes/editor";
import { EditorTabBody } from "../src/nodes/FilePanel";
import { NodeFiles } from "../src/nodes/files";
import "./support/text-document";

const net = vi.hoisted(() => ({ cut: true, asked: 0 }));
vi.mock("../src/nodes/CodeEditor", () => {
	net.asked++;
	if (net.cut) throw new TypeError("Failed to fetch dynamically imported module");
	return { default: ({ tab }: { tab: FileTab }) => <pre data-stub-editor="">{tab.body.kind === "text" ? tab.body.text : ""}</pre> };
});

const PATH = "/r/plan.md";
const KEY = `file:${PATH}`;
const FIRST = "# Plan\n\nThe lazy dog.\n";
const TYPED = "# Plan\n\nThe lazy dog. 中文\n";
Range.prototype.getBoundingClientRect ??= () => new DOMRect(0, 0, 10, 10);
const settle = (ms = 30) => act(async () => void (await new Promise((resolve) => setTimeout(resolve, ms))));
const notice = () => document.querySelector<HTMLElement>("[data-code-notice]")?.dataset.codeNotice;
const editor = () => document.querySelector("[data-stub-editor]");
const openAsCode = async () => {
	fireEvent.click(document.querySelector("[data-file-menu]")!);
	fireEvent.click(await waitFor(() => document.querySelector("[data-open-as-code]")!));
	await settle();
};

beforeEach(() => {
	localStorage.clear();
	vi.spyOn(navigator, "onLine", "get").mockImplementation(() => !net.cut);
	for (const kind of ["warn", "error", "debug"] as const) vi.spyOn(console, kind).mockImplementation(() => {});
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

it("keeps the document and its words, and opens as code when the connection is back", async () => {
	const store = new EditorStore();
	const files = new NodeFiles({
		request: async <K extends RequestType>(type: K, _params: Requests[K]) => {
			if (type === "fs.read") return { encoding: "utf8", data: FIRST, stat: { size: FIRST.length, mtimeMs: 1, hash: "1" } } as Results[K];
			return (
				type === "fs.watch" ? { watch: "w" } : type === "git.status" ? { top: "/r", branch: "main", entries: [], truncated: false } : {}
			) as Results[K];
		},
		onEvent: () => () => {},
	});
	await store.setFiles(files);
	await store.open(PATH);
	function View() {
		const { tabs } = useSyncExternalStore(store.subscribe, store.getSnapshot);
		return (
			<EditorTabBody
				node="n"
				nodeName="Mac Studio"
				home="/r"
				keys={[KEY]}
				tab={tabs[0]!}
				store={store}
				offline
				theme="light"
				diffInline={false}
				onDiffInline={() => {}}
			/>
		);
	}
	render(
		<ErrorBoundary label="the workspace" fallback={() => <p>Workspace failed to render</p>}>
			<aside>beside</aside>
			<View />
		</ErrorBoundary>,
	);
	await waitFor(() => expect(document.querySelector(".doc-prose")).toBeTruthy(), { timeout: 20_000 });
	await act(async () => void (await store.setFiles(undefined)));
	act(() => store.editDocument(KEY, TYPED));
	// It was tried early, without a word.
	await waitFor(() => expect(net.asked).toBeGreaterThan(0), { timeout: 5_000 });
	await settle();
	expect(notice()).toBeUndefined();

	await openAsCode();
	expect(screen.queryByText("Workspace failed to render")).toBeNull();
	expect(screen.getByText("beside")).toBeTruthy();
	expect(notice()).toBe("offline");
	expect(document.querySelector(".doc-prose")!.textContent).toContain("The lazy dog. 中文");
	expect(localStorage.getItem("pika-file-view")).toBeNull();
	const asked = net.asked;
	fireEvent.click(screen.getByText("Try again"));
	await settle();
	expect(notice()).toBe("offline");
	expect(net.asked).toBeGreaterThan(asked);

	net.cut = false;
	act(() => void window.dispatchEvent(new Event("online")));
	await waitFor(() => expect(notice()).toBe("ready"));
	// The owner may be writing: the view is theirs to change.
	expect(editor()).toBeNull();
	fireEvent.click(document.querySelector("[data-code-notice] button")!);
	await settle();
	expect(editor()!.textContent).toBe(TYPED);
});
