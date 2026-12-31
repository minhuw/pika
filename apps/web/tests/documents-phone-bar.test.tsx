import { typstModule } from "@pika/docs-source";
import { createMemoryDocuments } from "@pika/documents/memory";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DocumentsWorkspace } from "../src/documents/DocumentsWorkspace";
import type { DocumentAgents, DocumentKeys } from "../src/documents/host";
import textMode from "../src/documents/modes/text";
import typstMode from "../src/documents/modes/typst";
import type { ModeLoaders } from "../src/documents/registry";
import { ActivityRail } from "../src/nodes/chrome/ActivityRail";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { useSidebarColumn, WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { installMatchMedia } from "./support/media";
import { renderWithApi } from "./support/render";

const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);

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
});

describe("Phone bar (< 640 px)", () => {
	it("puts Search on its own line in DocumentsList at 390 px", async () => {
		const backend = createMemoryDocuments({ modules: [typstModule] });
		renderWithApi(<Harness backend={backend} />, noopFetch);
		const search = await waitFor(() => {
			const el = q("[data-search-documents]");
			if (!el) throw new Error("no search");
			return el;
		});
		const row = search.closest("[data-documents-controls]") ?? search.parentElement!.parentElement!;
		expect(row.className).toContain("max-sm:flex-col");
	});

	it("keeps only back, title, Comments, and More in the bar at 390 px and moves Direct/Review, views, zoom, and export into More", async () => {
		const backend = createMemoryDocuments({
			modules: [typstModule],
			seed: [{ id: "typ", type: "typst", title: "Quarterly Launch Report With Long Title" }],
		});
		renderWithApi(<Harness start="typ" backend={backend} />, noopFetch);

		await waitFor(() => expect(q("[data-document-title]")).not.toBeNull());
		// Bar keeps back (without "Documents" breadcrumb words), title, Comments, More
		const back = q("[data-close-document]")!;
		expect(back.textContent?.trim()).toBe("");
		expect(q("[data-document-title]")!.className).toContain("flex-1");
		expect(q("[data-document-panel-toggle='comments']")).not.toBeNull();
		expect(q("[data-document-menu]")).not.toBeNull();

		// AgentWritesMenu and second toolbar row are NOT in the bar on phone
		expect(q("[data-agent-writes]")).toBeNull();
		expect(q("[data-document-toolbar-row]")).toBeNull();

		// The status line stays at the bottom with a 44 px touch target, without zoom (which stays in More).
		const statusLine = await waitFor(() => {
			const found = q("[data-document-status-line]");
			if (!found) throw new Error("status line missing");
			return found;
		});
		expect(statusLine.className).toContain("h-11");
		expect(statusLine.className).toContain("sm:h-6");
		expect(statusLine.querySelector("[data-compile-trigger]")).not.toBeNull();
		expect(statusLine.querySelector("[data-zoom-menu-trigger]")).toBeNull();

		// Opening More shows Direct/Review, views, zoom, and export with words
		fireEvent.click(q("[data-document-menu]")!);
		await waitFor(() => expect(q("[role='menu']")).not.toBeNull());
		const menuText = q("[role='menu']")!.textContent ?? "";
		expect(menuText).toContain("Direct");
		expect(menuText).toContain("Review");
		expect(menuText).toContain("Preview");
		expect(menuText).toContain("Split");
		expect(menuText).toContain("Source");
		expect(menuText).toContain("Zoom in");
		expect(menuText).toContain("Zoom out");
		expect(menuText).toContain("Fit width");
		expect(menuText).toContain("Export as");
	});
});
