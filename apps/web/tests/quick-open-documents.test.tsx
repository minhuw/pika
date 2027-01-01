/** Cloud documents in Quick Open: asked of the server while somebody types, beside what is matched on the device. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DocumentSummary } from "@pika/documents";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FileListCache } from "../src/nodes/file-list-cache";
import type { NodeFiles } from "../src/nodes/files";
import { IS_MAC } from "../src/nodes/keys";
import { QuickOpen } from "../src/nodes/QuickOpen";
import { nodeCrypto } from "./support/fakeNode";
import { firstRender, preloadWorkspace } from "./support/render";
import { createDeferred, DEFAULT_HOME, jsonResponse } from "./support/workspace";
import { mountWorkspacePage } from "./support/workspaceMount";

const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const doc = (id: string, title: string, more: Partial<DocumentSummary> = {}): DocumentSummary => ({
	id,
	type: "text",
	title,
	createdAt: 1,
	updatedAt: 1,
	openThreads: 0,
	...more,
});
const input = () => screen.getByRole<HTMLInputElement>("combobox");
const write = (value: string) => fireEvent.change(input(), { target: { value } });
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const shownDocuments = () => all("[data-document-id]").map((row) => row.dataset.documentId);
const scopes = () => screen.getAllByRole("tab").map((tab) => tab.textContent);

/** Longer than the pause that the search waits for after the last letter. */
const PAUSE = 200;
/** Longer than an answer may take before the dialog says that it searches. */
const SLOW = 600;

type Props = Partial<ComponentProps<typeof QuickOpen>>;
type Search = NonNullable<Props["searchDocuments"]>;
function open(props: Props = {}) {
	const onPickDocument = vi.fn();
	render(<QuickOpen home={DEFAULT_HOME} onPickDocument={onPickDocument} onClose={() => {}} {...props} />);
	return { onPickDocument };
}

/** Answers each question when the test says so. */
function slowServer() {
	const asked = new Map<string, ReturnType<typeof createDeferred<readonly DocumentSummary[]>>>();
	const search = vi.fn<Search>((query) => {
		const answer = createDeferred<readonly DocumentSummary[]>();
		asked.set(query, answer);
		return answer.promise;
	});
	const answer = (query: string, items: readonly DocumentSummary[]) => act(async () => asked.get(query)!.resolve(items));
	return { search, answer };
}

describe("documents in Quick Open", () => {
	beforeEach(() => void vi.useFakeTimers());
	afterEach(() => void vi.useRealTimers());

	it("shows what the server finds with the sign of its type, its title, and its folder", async () => {
		const search = vi.fn<Search>(async () => [
			doc("d-text", "Launch plan", { folder: "Work/2027" }),
			doc("d-deck", "Launch deck", { type: "slides" }),
			doc("d-new", "", { type: "hologram" as DocumentSummary["type"] }),
		]);
		open({ searchDocuments: search });
		await pass(PAUSE);
		expect(search.mock.calls).toEqual([[""]]);
		expect(q("[data-quick-open-section='document']")!.textContent).toBe("Documents");
		const rows = all("[data-document-id]");
		expect(rows.map((row) => row.textContent)).toEqual(["Launch planWork/2027", "Launch deck", "Untitled"]);
		expect(rows.map((row) => row.querySelector("svg")!.classList.value)).toEqual([
			expect.stringContaining("lucide-file-text"),
			expect.stringContaining("lucide-presentation"),
			expect.stringMatching(/lucide-file-question/),
		]);
	});

	it("finds a document that is not among the 50 changed last", async () => {
		const library = Array.from({ length: 120 }, (_, n) => doc(`d-${n}`, n === 110 ? "Hidden treasure" : `Note ${n}`));
		const search = vi.fn<Search>(async (query) =>
			library.filter(({ title }) => title.toLowerCase().includes(query.toLowerCase())).slice(0, 50),
		);
		open({ searchDocuments: search });
		fireEvent.click(screen.getByRole("tab", { name: "Documents" }));
		await pass(PAUSE);
		expect(shownDocuments()).toHaveLength(50);
		expect(shownDocuments()).not.toContain("d-110");
		write("treasure");
		await pass(PAUSE);
		expect(shownDocuments()).toEqual(["d-110"]);
	});

	it("asks once for letters typed in a row", async () => {
		const search = vi.fn<Search>(async () => []);
		open({ searchDocuments: search });
		await pass(PAUSE);
		for (const words of ["p", "pl", "pla", "plan "]) {
			write(words);
			await pass(50);
		}
		await pass(PAUSE);
		expect(search.mock.calls).toEqual([[""], ["plan"]]);
	});

	it("never lets the answer for older words replace the one for newer words", async () => {
		const { search, answer } = slowServer();
		open({ searchDocuments: search });
		write("plan");
		await pass(PAUSE);
		write("plan b");
		await pass(PAUSE);
		await answer("plan b", [doc("d-new", "Plan B")]);
		expect(shownDocuments()).toEqual(["d-new"]);
		await answer("plan", [doc("d-old", "Plan A")]);
		expect(shownDocuments()).toEqual(["d-new"]);
	});

	it("opens the document by its id, with Enter and with a click", async () => {
		const { onPickDocument } = open({ searchDocuments: async () => [doc("d-1", "Plan"), doc("d-2", "Plan")] });
		write("plan");
		await pass(PAUSE);
		fireEvent.keyDown(input(), { key: "Enter" });
		expect(onPickDocument.mock.calls).toEqual([["d-1"]]);
		fireEvent.click(q("[data-document-id='d-2']")!);
		expect(onPickDocument.mock.calls).toEqual([["d-1"], ["d-2"]]);
	});

	it("keeps the chosen row when the answer comes after somebody moved to it, and shows the answer below", async () => {
		const { search, answer } = slowServer();
		const onPick = vi.fn();
		const files = { request: async () => ({ paths: ["plan-a.ts", "plan-b.ts"], truncated: false }) } as unknown as NodeFiles;
		const { onPickDocument } = open({ searchDocuments: search, files, root: "/repo", cache: new FileListCache(), onPick });
		await pass(PAUSE);
		await answer("", [doc("d-0", "Plan 0"), doc("d-9", "Other")]);
		const highlighted = () => q("[data-highlighted]")?.textContent;
		act(() => input().focus());
		write("plan");
		const labels = () => all("[role='option']").map((row) => row.textContent);
		expect(labels()).toEqual(["Plan 0", "plan-a.ts", "plan-b.ts"]);
		fireEvent.keyDown(input(), { key: "ArrowDown" });
		expect(highlighted()).toBe("plan-a.ts");
		await pass(PAUSE);
		await answer("plan", [doc("d-1", "Plan 1"), doc("d-0", "Plan 0")]);
		expect(labels()).toEqual(["Plan 0", "plan-a.ts", "plan-b.ts", "Plan 1"]);
		expect(highlighted()).toBe("plan-a.ts");
		fireEvent.keyDown(input(), { key: "Enter" });
		expect(onPick.mock.calls).toEqual([["/repo/plan-a.ts"]]);
		expect(onPickDocument).not.toHaveBeenCalled();

		// Other words begin anew, with documents above files.
		write("plan-");
		await pass(PAUSE);
		await answer("plan-", [doc("d-2", "Plan-2")]);
		expect(labels()).toEqual(["Plan-2", "plan-a.ts", "plan-b.ts"]);
	});

	it("says that the documents could not be searched, keeps the other groups, and recovers", async () => {
		const search = vi.fn<Search>(async (query) => {
			if (query === "plan") throw new Error("The server is away");
			return [doc("d-1", "Plans")];
		});
		open({ searchDocuments: search, threads: [{ key: "t-1", id: "t-1", label: "Plans of the agent" }] });
		write("plan");
		await pass(PAUSE);
		expect(screen.getByRole("alert").textContent).toBe("Documents could not be searched: The server is away");
		expect(all("[role='option']").map((row) => row.dataset.kind)).toEqual(["thread"]);
		fireEvent.click(screen.getByRole("tab", { name: "Documents" }));
		await pass(PAUSE);
		expect(screen.getByRole("alert")).toBeTruthy();
		expect(screen.queryByText(/^No /)).toBeNull();
		write("plans");
		await pass(PAUSE);
		expect(screen.queryByRole("alert")).toBeNull();
		expect(shownDocuments()).toEqual(["d-1"]);
	});

	it("does not blink while letters are typed that match nothing, and says when the answer is slow", async () => {
		const { search, answer } = slowServer();
		open({ searchDocuments: search });
		// Nobody knows yet whether there are any.
		expect(screen.queryByText(/^No /)).toBeNull();
		await pass(PAUSE);
		await answer("", []);
		expect(screen.getByText("No agents, conversations, or documents yet.")).toBeTruthy();
		write("zz");
		await pass(PAUSE);
		await answer("zz", []);
		expect(screen.getByText("No matches for “zz”.")).toBeTruthy();
		write("zzz");
		expect(screen.getByText("No matches for “zz”.")).toBeTruthy();
		await pass(PAUSE);
		expect(screen.getByText("No matches for “zz”.")).toBeTruthy();
		await pass(SLOW);
		expect(screen.getByText("Searching…")).toBeTruthy();
		await answer("zzz", []);
		expect(screen.getByText("No matches for “zzz”.")).toBeTruthy();
		expect(screen.queryByText("Searching…")).toBeNull();
	});

	it("does not say of documents what was said of another scope", async () => {
		const { search } = slowServer();
		open({ searchDocuments: search });
		fireEvent.click(screen.getByRole("tab", { name: "Agents" }));
		expect(screen.getByText("No agents yet.")).toBeTruthy();
		fireEvent.click(screen.getByRole("tab", { name: "Documents" }));
		expect(screen.queryByText(/^No /)).toBeNull();
	});

	it("has the scope, and names documents, only where documents are on", async () => {
		const search = vi.fn<Search>(async () => [doc("d-1", "Plan")]);
		const first = render(<QuickOpen home={DEFAULT_HOME} onClose={() => {}} />);
		expect(scopes()).toEqual(["All", "Agents", "Conversations"]);
		expect(input().getAttribute("aria-label")).toBe("Search agents and conversations");
		expect(screen.getByText("No agents or conversations yet.")).toBeTruthy();
		first.unmount();

		open({ searchDocuments: search, onOpenChatrooms: () => {} });
		await pass(PAUSE);
		expect(scopes()).toEqual(["All", "Agents", "Conversations", "Chatrooms", "Documents"]);
		expect(input().getAttribute("aria-label")).toBe("Search agents, conversations, chatrooms, and documents");
		expect(input().placeholder).toBe("Search agents, conversations, chatrooms, and documents…");
		search.mockClear();
		fireEvent.click(screen.getByRole("tab", { name: "Agents" }));
		write("plan");
		await pass(PAUSE);
		expect(search).not.toHaveBeenCalled();
		expect(shownDocuments()).toEqual([]);
	});

	it("leaves the other groups as they were, in their order around the documents", async () => {
		const picked = vi.fn();
		const { onPickDocument } = open({
			searchDocuments: async () => [doc("d-1", "Plan")],
			threads: [{ key: "t-1", id: "t-1", label: "Plan the release" }],
			conversations: [{ key: "c-1", id: "c-1", label: "Plan talk" }],
			chatrooms: [{ name: "plan", memberCount: 2, onlineCount: 1 }],
			onPickThread: (key) => picked("thread", key),
			onPickConversation: (key) => picked("conversation", key),
			onPickChatroom: (name) => picked("chatroom", name),
		});
		write("plan");
		// Before the server answers, the rest is there already.
		expect(all("[role='option']").map((row) => row.dataset.kind)).toEqual(["thread", "conversation", "chatroom"]);
		await pass(PAUSE);
		const rows = all("[role='option']");
		expect(rows.map((row) => row.dataset.kind)).toEqual(["thread", "conversation", "chatroom", "document"]);
		for (const row of rows) fireEvent.click(row);
		expect(picked.mock.calls).toEqual([
			["thread", "t-1"],
			["conversation", "c-1"],
			["chatroom", "plan"],
		]);
		expect(onPickDocument).toHaveBeenCalledWith("d-1");
	});
});

describe("Quick Open in the workspace", () => {
	beforeAll(() => void vi.stubGlobal("crypto", nodeCrypto));
	beforeAll(preloadWorkspace, 180_000);

	const mount = async (features: readonly string[]) => {
		const asked: URL[] = [];
		await mountWorkspacePage({
			capabilities: ["terminal", "files", "agent"],
			moreRoutes: ["/workspace/documents/:documentId?"],
			fetchOverride: (address) => {
				const url = new URL(address, "http://pika.test");
				if (url.pathname.endsWith("/api/health")) return jsonResponse({ ok: true, version: "0.4.0", basePath: "/", features });
				if (!url.pathname.includes("/api/v1/documents")) return undefined;
				asked.push(url);
				const isFound = url.searchParams.get("query") === "treasure";
				return jsonResponse({ items: isFound ? [doc("doc_treasure", "Hidden treasure", { folder: "Maps" })] : [], types: ["text"] });
			},
		});
		fireEvent.keyDown(window, { key: IS_MAC ? "p" : "P", code: "KeyP", metaKey: IS_MAC, ctrlKey: !IS_MAC, shiftKey: !IS_MAC });
		const dialog = await screen.findByRole("dialog", { name: "Quick search" }, firstRender);
		return { asked, dialog };
	};

	it("asks the server for titles, and closes when a document is chosen", async () => {
		const { asked, dialog } = await mount(["nodes", "documents"]);
		const scope = await within(dialog).findByRole("tab", { name: "Documents" });
		fireEvent.click(scope);
		fireEvent.change(q("[data-quick-open-input]")!, { target: { value: "treasure" } });
		const row = await waitFor(() => {
			const found = q("[data-document-id='doc_treasure']");
			expect(found).not.toBeNull();
			return found!;
		}, firstRender);
		expect(row.textContent).toBe("Hidden treasureMaps");
		expect(asked.at(-1)!.search).toBe("?query=treasure&limit=50");
		fireEvent.click(row);
		await waitFor(() => expect(q("[data-quick-open]")).toBeNull());
		await waitFor(() => expect(screen.getByTestId("loc").textContent).toBe("/workspace/documents/doc_treasure"));
	});

	it("has no documents where the server has none", async () => {
		const { asked, dialog } = await mount(["nodes"]);
		expect(within(dialog).queryByRole("tab", { name: "Documents" })).toBeNull();
		expect(asked).toEqual([]);
	});

	it.each(["documents/titleSearch.ts", "documents/typeInfo.ts", "nodes/QuickOpen.tsx"])("takes only types of documents in %s", (file) => {
		const source = readFileSync(join(import.meta.dirname, "../src", file), "utf8");
		const imports = [...source.matchAll(/^(?:import|export)\b[^;]*?from "([^"]+)";/gm)];
		const engine = imports.filter(([, from]) => from!.startsWith("@pika/"));
		expect(engine.map(([, from]) => from)).toEqual(["@pika/documents"]);
		for (const [statement] of engine) expect(statement).toMatch(/^import type /);
		expect(source).not.toMatch(/\bimport\(/);
		const ownFolder = file.startsWith("documents/") ? "./" : "../documents/";
		const own = imports.map(([, from]) => from!).filter((from) => from.startsWith(ownFolder));
		expect(own).toEqual(file === "nodes/QuickOpen.tsx" ? ["../documents/titleSearch", "../documents/typeInfo"] : []);
	});
});
