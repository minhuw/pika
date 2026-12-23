import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FsReplaceResult, FsSearchResult, Requests } from "../src/nodes/contract";
import { EditorStore } from "../src/nodes/editor";
import type { NodeFiles } from "../src/nodes/files";
import { previewMatchReplacement, replaceInOpenText } from "../src/nodes/search-helpers";
import { ComposerDock } from "../src/nodes/workspace/ComposerDock";
import { addTab, createWorkspace, fileTab } from "../src/nodes/workspace/model";
import { resetSearchPanelState, SearchPanel } from "../src/nodes/workspace/SearchPanel";
import { buildCodeSelectionChip } from "../src/nodes/workspace/surfaceContext";
import { tabMenuItems, type WorkspaceActions } from "../src/nodes/workspace/WorkspaceView";
import { CodeSidebar } from "../src/pages/workspace/WorkspaceSidebars";
import { makeNodeView } from "./support/workspace";

afterEach(() => {
	cleanup();
	resetSearchPanelState();
});

function makeFakeFiles(handlers: {
	search?: (params: Requests["fs.search"]) => Promise<FsSearchResult>;
	replace?: (params: Requests["fs.replace"]) => Promise<FsReplaceResult>;
	read?: (path: string) => Promise<{ encoding: "utf8"; data: string; stat: { size: number; mtimeMs: number; hash: string } }>;
	write?: (params: Requests["fs.write"]) => Promise<{ stat: { size: number; mtimeMs: number; hash: string } }>;
}): NodeFiles {
	return {
		search: (params: Requests["fs.search"]) =>
			handlers.search?.(params) ??
			Promise.resolve({ files: [], totalMatches: 0, totalFiles: 0, truncated: false, engine: "rg", durationMs: 2 }),
		replace: (params: Requests["fs.replace"]) =>
			handlers.replace?.(params) ?? Promise.resolve({ files: [], totalReplacements: 0, totalFiles: 0, skipped: [] }),
		read: (path: string) =>
			handlers.read?.(path) ?? Promise.resolve({ encoding: "utf8", data: "", stat: { size: 0, mtimeMs: 1, hash: "h0" } }),
		readDir: () => Promise.resolve({ entries: [], truncated: false }),
		watch: () => ({ ready: Promise.resolve(true), stop: () => {} }),
		request: (type: string, params: unknown) => {
			if (type === "fs.write" && handlers.write) return handlers.write(params as Requests["fs.write"]);
			return Promise.resolve({ stat: { size: 0, mtimeMs: 2, hash: "h1" } });
		},
	} as unknown as NodeFiles;
}

describe("SearchPanel & Cursor-style CodeSidebar", () => {
	it("previews regex and preserveCase replacements and replaces open buffers cleanly", () => {
		expect(previewMatchReplacement("ALPHA", "alpha", "beta", { preserveCase: true })).toBe("BETA");
		expect(previewMatchReplacement("Alpha", "alpha", "beta", { preserveCase: true })).toBe("Beta");
		expect(previewMatchReplacement("foo(1, 2)", "foo\\((\\d+), (\\d+)\\)", "bar($2, $1)", { regex: true })).toBe("bar(2, 1)");

		const replaced = replaceInOpenText("const a = alpha;\r\nconst b = alpha;\r\n", "alpha", "omega", {
			target: { line: 2, column: 11, length: 5 },
		});
		expect(replaced).toEqual({ text: "const a = alpha;\r\nconst b = omega;\r\n", replacements: 1 });
	});

	it("searches with ripgrep options, jumps to match line/column, previews inline replace, and splits open-tab vs disk replace", async () => {
		const searchCalls: Requests["fs.search"][] = [];
		const replaceCalls: Requests["fs.replace"][] = [];
		const writes: Requests["fs.write"][] = [];
		const openedMatches: Array<{ path: string; line: number; column: number; how: string }> = [];
		const refreshed = vi.fn();

		const files = makeFakeFiles({
			search: async (params) => {
				searchCalls.push(params);
				return {
					engine: "rg",
					durationMs: 4,
					truncated: false,
					totalFiles: 2,
					totalMatches: 2,
					files: [
						{
							path: "/repo/src/open.ts",
							relativePath: "src/open.ts",
							matchCount: 1,
							matches: [
								{
									line: 1,
									column: 14,
									lineText: "const name = Alpha;",
									lineOffset: 0,
									submatches: [{ start: 13, end: 18, match: "Alpha" }],
								},
							],
						},
						{
							path: "/repo/src/closed.ts",
							relativePath: "src/closed.ts",
							matchCount: 1,
							matches: [
								{
									line: 3,
									column: 7,
									lineText: "const alpha = 1;",
									lineOffset: 0,
									submatches: [{ start: 6, end: 11, match: "alpha" }],
								},
							],
						},
					],
				};
			},
			replace: async (params) => {
				replaceCalls.push(params);
				return { files: [{ path: "/repo/src/closed.ts", replacements: 1 }], totalReplacements: 1, totalFiles: 1, skipped: [] };
			},
			read: async () => ({
				encoding: "utf8",
				data: "const name = Alpha;\n",
				stat: { size: 20, mtimeMs: 10, hash: "h-open" },
			}),
			write: async (params) => {
				writes.push(params);
				return { stat: { size: params.data.length, mtimeMs: 20, hash: "h-saved" } };
			},
		});

		const editors = new EditorStore();
		await editors.setFiles(files);
		await editors.open("/repo/src/open.ts");

		const readyNode = makeNodeView("node-1", [], {
			name: "dev",
			capabilities: ["terminal", "files", "search"],
		});

		render(
			<SearchPanel
				nodeView={readyNode}
				files={files}
				editors={editors}
				root="/repo"
				onOpenMatch={(path, at, how) => openedMatches.push({ path, line: at.line, column: at.column, how })}
				onRefreshChanges={refreshed}
			/>,
		);

		// Type query + toggle Match Case & filter include glob
		fireEvent.change(screen.getByLabelText("Search in files"), { target: { value: "alpha" } });
		fireEvent.click(screen.getByRole("button", { name: "Match Case" }));
		fireEvent.click(screen.getByRole("button", { name: "Toggle search filters" }));
		fireEvent.change(screen.getByLabelText("files to include"), { target: { value: "src/**" } });

		await waitFor(() => {
			expect(screen.getByText(/2 results in 2 files/)).toBeTruthy();
		});
		const lastSearch = searchCalls.at(-1)!;
		expect(lastSearch).toMatchObject({ root: "/repo", query: "alpha", caseSensitive: true, include: "src/**" });

		// Clicking a match jumps to exact line & column
		const closedRow = document.querySelector("[data-search-match='src/closed.ts:3'] button")!;
		fireEvent.click(closedRow);
		expect(openedMatches).toEqual([{ path: "/repo/src/closed.ts", line: 3, column: 7, how: "preview" }]);

		// Expand Replace, switch back to case-insensitive + Preserve Case -> inline preview shows `Beta` alongside `Alpha`!
		fireEvent.click(screen.getByRole("button", { name: "Match Case" }));
		fireEvent.click(screen.getByRole("button", { name: "Show replace" }));
		fireEvent.change(screen.getByLabelText("Replace with"), { target: { value: "beta" } });
		fireEvent.click(screen.getByRole("button", { name: "Preserve Case" }));
		expect(screen.getByText("Beta")).toBeTruthy();

		// Replace All across 2 files shows confirmation bar, then replaces open tab via EditorStore + closed file via fs.replace!
		fireEvent.click(screen.getByRole("button", { name: "Replace All" }));
		const confirmBtn = await screen.findByRole("button", { name: /^Replace$/ });
		fireEvent.click(confirmBtn);

		await waitFor(() => {
			expect(replaceCalls).toHaveLength(1);
		});
		expect(replaceCalls[0]!.paths).toEqual(["/repo/src/closed.ts"]);
		expect(replaceCalls[0]!.excludePaths).toEqual(["/repo/src/open.ts"]);
		expect(replaceCalls[0]!.preserveCase).toBe(true);
		// Open clean tab was replaced via EditorStore AND auto-saved!
		expect(writes).toHaveLength(1);
		expect(writes[0]!.data).toBe("const name = Beta;\n");
		expect(refreshed).toHaveBeenCalledTimes(1);

		editors.dispose();
	});

	it("degrades cleanly when an older pika-node lacks the search capability", () => {
		const oldNode = makeNodeView("node-old", [], {
			name: "old",
			capabilities: ["terminal", "files"],
		});

		render(
			<SearchPanel
				nodeView={oldNode}
				files={makeFakeFiles({})}
				root="/repo"
				onOpenMatch={() => {}}
			/>,
		);
		expect(screen.getByText(/Search unavailable/i)).toBeTruthy();
	});

	it("renders Cursor-style single-row icon switcher (Files, Search, Changes) in CodeSidebar", () => {
		const onSidebar = vi.fn();
		render(
			<CodeSidebar
				sidebar="files"
				onSidebar={onSidebar}
				onCollapse={() => {}}
				readyFiles={undefined}
				root="/repo"
				roots={[{ path: "/repo", label: "repo" }]}
				home="/home/dev"
				changesView={{
					status: "ready",
					top: "/repo",
					groups: { conflicts: [], staged: [], unstaged: [], untracked: [] },
					count: 2,
					truncated: false,
				}}
				hidden={false}
				onHidden={() => {}}
				onRoot={() => {}}
				onOpenChange={() => {}}
				onRefreshChanges={() => {}}
				onOpenFile={() => {}}
				onOpenSearchMatch={() => {}}
			/>,
		);

		expect(document.querySelector("[data-activity='files']")?.getAttribute("aria-pressed")).toBe("true");
		expect(document.querySelector("[data-activity='search']")).toBeTruthy();
		expect(document.querySelector("[data-activity='changes']")?.textContent).toContain("2");

		fireEvent.click(document.querySelector("[data-activity='search']")!);
		expect(onSidebar).toHaveBeenCalledWith("search");
	});

	it("supports Cursor-style Add to Chat: deterministic chips, Search hover actions, tab menu, chip click-to-jump, and auto-clear on send", async () => {
		// 1. Deterministic persistent chips for ranges and whole files
		const rangeChip = buildCodeSelectionChip({
			path: "/repo/src/auth.ts",
			startLine: 12,
			endLine: 18,
			snippet: "export function verify() {}",
		});
		const fileChip = buildCodeSelectionChip({ path: "/repo/src/types.ts" });
		expect(rangeChip).toMatchObject({
			id: "code-pin:/repo/src/auth.ts:L12-18",
			kind: "code-selection",
			label: "auth.ts:L12-18",
			file: "/repo/src/auth.ts",
			startLine: 12,
			endLine: 18,
		});
		expect(fileChip).toMatchObject({
			id: "code-pin:/repo/src/types.ts",
			kind: "code-selection",
			label: "types.ts",
			file: "/repo/src/types.ts",
		});

		// 2. Editor tab context menu exposes "Add to Chat"
		const ws0 = addTab(createWorkspace(), fileTab("/repo/src/auth.ts"));
		const tabId = Object.keys(ws0.tabs)[0]!;
		const addedFromTab: Array<{ path: string }> = [];
		const menu = tabMenuItems(ws0, tabId, {} as WorkspaceActions, undefined, (sel) => addedFromTab.push(sel));
		const addItem = menu.find(
			(entry) => typeof entry === "object" && "id" in entry && entry.id === "add-to-chat",
		);
		expect(addItem && typeof addItem === "object" && "run" in addItem).toBe(true);
		if (addItem && typeof addItem === "object" && "run" in addItem) addItem.run?.();
		expect(addedFromTab).toEqual([{ path: "/repo/src/auth.ts" }]);

		// 3. ComposerDock: clicking chip jumps back to code, and submitting consumes/clears attached chips
		const jumpedChips: string[] = [];
		const consumedIds: string[] = [];
		const submitted: string[] = [];
		render(
			<ComposerDock
				providers={[]}
				onSubmit={(payload) => {
					submitted.push(payload.message);
				}}
				surfaceChips={[rangeChip, fileChip]}
				onDismissSurfaceChip={() => {}}
				onSelectSurfaceChip={(chip) => jumpedChips.push(chip.id)}
				onConsumeSurfaceChips={(chips) => consumedIds.push(...chips.map((c) => c.id))}
			/>,
		);

		fireEvent.click(document.querySelector(`[data-open-surface-chip="${rangeChip.id}"]`)!);
		expect(jumpedChips).toEqual([rangeChip.id]);

		const textarea = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(textarea, { target: { value: "Explain these two" } });
		fireEvent.keyDown(textarea, { key: "Enter" });

		await waitFor(() => {
			expect(submitted).toHaveLength(1);
		});
		expect(submitted[0]).toContain("<workspace_context>");
		expect(submitted[0]).toContain('label="auth.ts:L12-18"');
		expect(submitted[0]).toContain('label="types.ts"');
		expect(consumedIds).toEqual([rangeChip.id, fileChip.id]);
		cleanup();

		// 4. SearchPanel hover "Add to Chat" on file & match rows
		const searchAdded: Array<{ path: string; startLine?: number; snippet?: string }> = [];
		const fakeFiles = makeFakeFiles({
			search: async () => ({
				engine: "rg",
				durationMs: 2,
				truncated: false,
				totalFiles: 1,
				totalMatches: 1,
				files: [
					{
						path: "/repo/src/auth.ts",
						relativePath: "src/auth.ts",
						matchCount: 1,
						matches: [
							{
								line: 42,
								column: 5,
								lineText: "const token = sign();",
								lineOffset: 0,
								submatches: [{ start: 6, end: 11, match: "token" }],
							},
						],
					},
				],
			}),
		});
		render(
			<SearchPanel
				files={fakeFiles}
				root="/repo"
				onOpenMatch={() => {}}
				onAddToChat={(sel) => searchAdded.push(sel)}
			/>,
		);
		fireEvent.change(screen.getByLabelText("Search in files"), { target: { value: "token" } });
		await waitFor(() => {
			expect(document.querySelector("[data-search-add-match='src/auth.ts:42']")).toBeTruthy();
		});
		fireEvent.click(document.querySelector("[data-search-add-file='src/auth.ts']")!);
		fireEvent.click(document.querySelector("[data-search-add-match='src/auth.ts:42']")!);
		expect(searchAdded).toEqual([
			{ path: "/repo/src/auth.ts" },
			{ path: "/repo/src/auth.ts", startLine: 42, endLine: 42, snippet: "const token = sign();" },
		]);
	});
});
