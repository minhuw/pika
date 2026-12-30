import { readFileSync } from "node:fs";
import path from "node:path";
import { typstModule, webModule } from "@pika/docs-source";
import { textModule } from "@pika/docs-text";
import { createMemoryDocuments } from "@pika/documents/memory";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentsWorkspace } from "../src/documents/DocumentsWorkspace";
import type { DocumentAgents, DocumentKeys } from "../src/documents/host";
import textMode from "../src/documents/modes/text";
import typstMode from "../src/documents/modes/typst";
import webMode from "../src/documents/modes/web";
import type { ModeLoaders } from "../src/documents/registry";
import { ActivityRail } from "../src/nodes/chrome/ActivityRail";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { useSidebarColumn, WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { installMatchMedia } from "./support/media";
import { renderWithApi } from "./support/render";

const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const qa = <T extends Element = HTMLElement>(sel: string) => [...document.querySelectorAll<T>(sel)];

function widthMatcher(getWidth: () => number) {
	return (query: string) => {
		const max = /max-width:\s*(\d+)px/.exec(query);
		if (max) return getWidth() <= Number(max[1]);
		const min = /min-width:\s*(\d+)px/.exec(query);
		if (min) return getWidth() >= Number(min[1]);
		return false;
	};
}

const agents: DocumentAgents = {
	targets: [],
	missingAccess: () => undefined,
	activeId: undefined,
	select: () => {},
	track: () => {},
	ask: () => {},
};
const noopFetch: typeof fetch = async () => new Response("{}", { status: 200 });

const loaders: ModeLoaders = {
	text: async () => ({ default: textMode }),
	typst: async () => ({ default: typstMode }),
	web: async () => ({ default: webMode }),
};

function Harness({ start, backend }: { start?: string; backend: ReturnType<typeof createMemoryDocuments> }) {
	const [store] = useState(() => new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false }));
	return (
		<WorkspaceShellProvider store={store}>
			<HarnessInner {...(start ? { start } : {})} backend={backend} />
		</WorkspaceShellProvider>
	);
}

function HarnessInner({ start, backend }: { start?: string; backend: ReturnType<typeof createMemoryDocuments> }) {
	const [docId, setDocId] = useState<string | undefined>(start);
	const keysRef = useRef<DocumentKeys>({});
	const column = useSidebarColumn();
	return (
		<DocumentsWorkspace
			client={backend.client}
			loaders={loaders}
			darwinDesktop={false}
			activityRail={<ActivityRail domain="documents" onSelectDomain={() => {}} showDocuments socket="open" online={0} nodes={0} />}
			column={column}
			{...(docId ? { documentId: docId } : {})}
			onOpenDocument={setDocId}
			keysRef={keysRef}
			agents={agents}
		/>
	);
}

let width = 390;
let restoreMedia: () => void;

beforeEach(() => {
	localStorage.clear();
	width = 390;
	restoreMedia = installMatchMedia(widthMatcher(() => width));
});

afterEach(() => {
	cleanup();
	restoreMedia();
	vi.restoreAllMocks();
});

describe("Phone polish (< 640 px)", () => {
	it("omits the sidebar toggle in an open document bar on phone while keeping it on the list", async () => {
		const backend = createMemoryDocuments({
			modules: [typstModule],
			seed: [{ id: "typ", type: "typst", title: "Phone Bar Test" }],
		});
		renderWithApi(<Harness start="typ" backend={backend} />, noopFetch);
		await waitFor(() => expect(q("[data-document-title]")).not.toBeNull());
		expect(q("[data-toggle-rail]")).toBeNull();

		// Going back to the list brings the sidebar toggle back
		fireEvent.click(q("[data-close-document]")!);
		await waitFor(() => expect(q("[data-documents-list]")).not.toBeNull());
		expect(q("[data-toggle-rail]")).not.toBeNull();
	});

	it("gives sidebar rows and More menu items 44 px phone height, hides shortcuts, aligns icon columns, and scrolls", async () => {
		const backend = createMemoryDocuments({
			modules: [typstModule],
			seed: [{ id: "typ", type: "typst", title: "Menu Alignment Test" }],
		});
		renderWithApi(<Harness backend={backend} />, noopFetch);
		await waitFor(() => expect(q("[data-documents-list]")).not.toBeNull());

		// Open sidebar and verify 44 px height class on rail rows
		fireEvent.click(q("[data-toggle-rail]")!);
		await waitFor(() => expect(q("[data-activity-rail]")).not.toBeNull());
		const railRows = qa("[data-activity-rail] .ws-nav-row");
		expect(railRows.length).toBeGreaterThan(0);
		for (const row of railRows) expect(row.className).toContain("max-sm:h-11");

		// Close sidebar and open document to inspect More menu
		fireEvent.click(q("[data-activity-rail] [data-toggle-rail]")!);
		fireEvent.click(q("[data-open-document='typ']")!);
		await waitFor(() => expect(q("[data-document-menu]")).not.toBeNull());
		fireEvent.click(q("[data-document-menu]")!);
		await waitFor(() => expect(q("[role='menu']")).not.toBeNull());

		const menu = q("[role='menu']")!;
		expect(menu.className).toContain("overflow-y-auto");
		expect(menu.className).toContain("max-sm:max-h-");
		const items = qa("[role='menu'] [data-slot='dropdown-menu-item']");
		expect(items.length).toBeGreaterThan(0);
		for (const item of items) {
			expect(item.className).toContain("max-sm:h-11");
			// Every item in the document More menu reserves the icon column so words share one left edge.
			expect(item.querySelector("[data-slot='dropdown-menu-icon']"), item.textContent ?? "").not.toBeNull();
		}
	});

	it("hides keyboard shortcuts in dropdown menus on phone", async () => {
		const backend = createMemoryDocuments({
			modules: [textModule],
			seed: [{ id: "txt", type: "text", title: "Shortcut Test" }],
		});
		renderWithApi(<Harness start="txt" backend={backend} />, noopFetch);
		await waitFor(() => expect(q("[data-document-menu]")).not.toBeNull());
		fireEvent.click(q("[data-document-menu]")!);
		await waitFor(() => expect(q("[role='menu']")).not.toBeNull());

		const shortcuts = qa("[role='menu'] [data-slot='dropdown-menu-shortcut']");
		expect(shortcuts.length).toBeGreaterThan(0);
		for (const kbd of shortcuts) expect(kbd.className).toContain("max-sm:hidden");
	});

	it("renders a web page preview at full phone width and height (scale 1) below 640 px", async () => {
		let observeCallback: ResizeObserverCallback | undefined;
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(cb: ResizeObserverCallback) {
					observeCallback = cb;
				}
				observe(el: Element) {
					observeCallback?.(
						[{ target: el, contentRect: { width: 390, height: 800 } } as ResizeObserverEntry],
						this as unknown as ResizeObserver,
					);
				}
				disconnect() {}
				unobserve() {}
			},
		);
		const backend = createMemoryDocuments({
			modules: [webModule],
			seed: [{ id: "web", type: "web", title: "Phone Web" }],
		});
		renderWithApi(<Harness start="web" backend={backend} />, noopFetch);
		await waitFor(() => expect(q("[data-web-preview] iframe")).not.toBeNull());
		const iframe = q<HTMLIFrameElement>("[data-web-preview] iframe")!;
		expect(iframe.style.width).toBe("390px");
		expect(iframe.style.height).toBe("800px");
		expect(iframe.style.transform).toBe("scale(1)");
		vi.unstubAllGlobals();
	});

	it("uses 16 px horizontal padding for text documents below 640 px", () => {
		const css = readFileSync(path.resolve(process.cwd(), "src/documents/modes/text/text.css"), "utf8");
		expect(css).toMatch(/@media\s*\(max-width:\s*639px\)[\s\S]*\.doc-page\s*\{[^}]*padding:\s*16px\s+16px/);
	});
});
