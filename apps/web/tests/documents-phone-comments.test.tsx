import { encodeTextRange } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DocumentsWorkspace } from "../src/documents/DocumentsWorkspace";
import { sampleMode, sampleModule } from "../src/documents/dev/sampleMode";
import type { DocumentAgents, DocumentKeys } from "../src/documents/host";
import type { ModeLoaders } from "../src/documents/registry";
import { ActivityRail } from "../src/nodes/chrome/ActivityRail";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { useSidebarColumn, WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { installMatchMedia } from "./support/media";
import { renderWithApi } from "./support/render";

const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const noopFetch: typeof fetch = async () => new Response("{}", { status: 200 });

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
const loaders: ModeLoaders = { text: async () => ({ default: sampleMode }) };

function Harness({ backend }: { backend: ReturnType<typeof createMemoryDocuments> }) {
	const [store] = useState(() => new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false }));
	return (
		<WorkspaceShellProvider store={store}>
			<HarnessInner backend={backend} />
		</WorkspaceShellProvider>
	);
}

function HarnessInner({ backend }: { backend: ReturnType<typeof createMemoryDocuments> }) {
	const keysRef = useRef<DocumentKeys>({});
	const column = useSidebarColumn();
	return (
		<DocumentsWorkspace
			client={backend.client}
			loaders={loaders}
			darwinDesktop={false}
			activityRail={<ActivityRail domain="documents" onSelectDomain={() => {}} showDocuments socket="open" online={0} nodes={0} />}
			column={column}
			documentId="doc"
			onOpenDocument={() => {}}
			keysRef={keysRef}
			agents={agents}
		/>
	);
}

let restoreMedia: () => void;
const origInnerWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
const origInnerHeight = Object.getOwnPropertyDescriptor(window, "innerHeight");
const origVisualViewport = Object.getOwnPropertyDescriptor(window, "visualViewport");

beforeEach(() => {
	localStorage.clear();
	restoreMedia = installMatchMedia(widthMatcher(() => 390));
	Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
	Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
});

afterEach(() => {
	cleanup();
	restoreMedia();
	if (origInnerWidth) Object.defineProperty(window, "innerWidth", origInnerWidth);
	if (origInnerHeight) Object.defineProperty(window, "innerHeight", origInnerHeight);
	if (origVisualViewport) Object.defineProperty(window, "visualViewport", origVisualViewport);
	else delete (window as { visualViewport?: unknown }).visualViewport;
});

describe("Comments on phone (< 640 px) and without hover", () => {
	it("opens a bottom-edge comment sheet with visible Edit, Delete, Resolve, Reply, Close, and adjusts for visualViewport keyboard", async () => {
		const listeners = new Map<string, Set<() => void>>();
		const vv = {
			width: 390,
			height: 844,
			offsetTop: 0,
			addEventListener: (type: string, fn: () => void) => {
				if (!listeners.has(type)) listeners.set(type, new Set());
				listeners.get(type)!.add(fn);
			},
			removeEventListener: (type: string, fn: () => void) => listeners.get(type)?.delete(fn),
		};
		Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });

		const backend = createMemoryDocuments({
			modules: [sampleModule],
			seed: [{ id: "doc", type: "text", title: "Phone Notes", source: "Hello world paragraph." }],
		});
		const session = backend.client.open("doc");
		await waitFor(() => expect(session.connection.get().state).toBe("live"));
		session.createThread(
			{ kind: "text", label: "Hello", quote: "Hello", data: encodeTextRange(session.doc.getText("body"), 0, 5) },
			"Check this line",
		);
		session.close();

		renderWithApi(<Harness backend={backend} />, noopFetch);
		const mark = await waitFor(() => {
			const el = q<HTMLButtonElement>("[data-note-mark]");
			if (!el) throw new Error("no mark");
			return el;
		});
		fireEvent.click(mark);

		const sheet = await waitFor(() => {
			const el = q<HTMLElement>("[data-phone-note-sheet]");
			if (!el) throw new Error("no phone sheet");
			return el;
		});
		expect(sheet.querySelector("[data-resolve-thread]")).not.toBeNull();
		expect(sheet.querySelector("[data-comment-field] textarea")).not.toBeNull();
		const editBtn = sheet.querySelector<HTMLButtonElement>("[data-edit-message]")!;
		const delBtn = sheet.querySelector<HTMLButtonElement>("[data-delete-thread]")!;
		expect(editBtn).not.toBeNull();
		expect(delBtn).not.toBeNull();
		expect(editBtn.className).toContain("max-sm:opacity-100");
		expect(editBtn.className).toContain("[@media(hover:none)]:opacity-100");
		expect(editBtn.className).toContain("max-sm:h-11");
		expect(delBtn.className).toContain("max-sm:opacity-100");
		expect(delBtn.className).toContain("[@media(hover:none)]:opacity-100");
		expect(delBtn.className).toContain("max-sm:h-11");

		// On phone, Edit and Delete sit together on one 44 px line at the right under the comment text, Edit first; Time stays in the header without Edit beside it.
		const actionsRow = sheet.querySelector<HTMLElement>("[data-comment-actions]")!;
		expect(actionsRow).not.toBeNull();
		expect(actionsRow.className).toContain("h-11");
		expect(actionsRow.contains(editBtn)).toBe(true);
		expect(actionsRow.contains(delBtn)).toBe(true);
		expect(Boolean(editBtn.compareDocumentPosition(delBtn) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
		const timeEl = sheet.querySelector("time")!;
		expect(timeEl).not.toBeNull();
		expect(timeEl.parentElement!.querySelector("[data-edit-message]")).toBeNull();

		// Simulate soft keyboard shrinking visualViewport to 390 x 480
		act(() => {
			vv.height = 480;
			for (const fn of listeners.get("resize") ?? []) fn();
		});
		expect(sheet.style.bottom).toBe("364px");
		expect(Number.parseInt(sheet.style.maxHeight, 10)).toBeLessThanOrEqual(450);

		// Close button dismisses the sheet
		const closeBtn = sheet.querySelector<HTMLButtonElement>("[data-close-note-sheet]")!;
		expect(closeBtn).not.toBeNull();
		fireEvent.click(closeBtn);
		expect(q("[data-phone-note-sheet]")).toBeNull();
	});
});
