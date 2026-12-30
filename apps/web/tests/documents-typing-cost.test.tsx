// @vitest-environment jsdom
/** What a letter must not cost in an open document: a rendering of the whole of it, or a layout for each note. */
import { sourceOf, textModule } from "@pika/docs-text";
import type { DocumentSession } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { DocumentsWorkspace } from "../src/documents/DocumentsWorkspace";
import { useSteadyConnection } from "../src/documents/hooks";
import type { DocumentAgents } from "../src/documents/host";
import textMode from "../src/documents/modes/text";
import { Notes } from "../src/documents/Notes";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { renderWithApi } from "./support/render";
import { cleanup } from "./support/text-document";

const agents: DocumentAgents = {
	targets: [],
	missingAccess: () => undefined,
	activeId: "",
	select: () => {},
	track: () => {},
	ask: () => {},
};
const column = { open: true, onOpenChange: () => {}, width: null, onWidthChange: () => {} };

async function open() {
	const { client } = createMemoryDocuments({
		modules: [textModule],
		seed: [{ id: "doc", type: "text", title: "Notes", source: "First words here.\n" }],
	});
	const session = client.open("doc");
	cleanup.push(() => session.close());
	await waitFor(() => expect(session.connection.get().state).toBe("live"));
	/** Types a letter and waits until the server has it. */
	const letter = () =>
		act(async () => {
			session.doc.transact(() => sourceOf(session.doc).insert(0, "a"), session.localOrigin);
			await session.flush();
		});
	return { client, session, letter };
}

describe("a letter in a document", () => {
	it("does not change what the frame knows of the connection", async () => {
		const { session, letter } = await open();
		const counts = new Set<number>();
		session.connection.subscribe(() => counts.add(session.connection.get().unsavedUpdates));
		let rendered = 0;
		const { result } = renderHook(() => {
			rendered++;
			return useSteadyConnection(session);
		});
		rendered = 0;
		for (let i = 0; i < 5; i++) await letter();
		expect([...counts].sort()).toEqual([0, 1]);
		expect(rendered).toBe(0);
		expect(result.current).toEqual({ state: "live", atRisk: false });
	});

	it("does not render the docked agent", async () => {
		const { client, session, letter } = await open();
		const same: typeof client = { ...client, open: (): DocumentSession => session };
		let docked = 0;
		const dock = () => {
			docked++;
			return <div />;
		};
		function Harness() {
			const [store] = useState(() => new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false }));
			const [keysRef] = useState(() => ({ current: {} }));
			return (
				<WorkspaceShellProvider store={store}>
					<DocumentsWorkspace
						client={same}
						loaders={{ text: async () => ({ default: textMode }) }}
						darwinDesktop={false}
						column={column}
						activityRail={null}
						documentId="doc"
						onOpenDocument={() => {}}
						keysRef={keysRef}
						agents={agents}
						dock={dock}
					/>
				</WorkspaceShellProvider>
			);
		}
		renderWithApi(<Harness />, (async () => new Response("{}")) as typeof fetch);
		await waitFor(() => expect(document.querySelector(".doc-prose")).not.toBeNull());
		await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
		docked = 0;
		const begun = performance.now();
		for (let i = 0; i < 20; i++) await letter();
		// The places of comments and changes are looked up again every 150 ms at most.
		expect(docked).toBeLessThanOrEqual(1 + (performance.now() - begun) / 150);
	});
});

describe("the notes beside the text", () => {
	it("are all measured before the first one is moved", async () => {
		const { session } = await open();
		const host = document.body.appendChild(document.createElement("div"));
		cleanup.push(() => host.remove());
		const tops = () => [...host.querySelectorAll<HTMLElement>("[data-note]")].map((note) => note.style.top);
		let seen: string[] = [];
		let shift = 100;
		const measure = () => void seen.push(tops().join());
		const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")!;
		Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
			configurable: true,
			get() {
				measure();
				return 20;
			},
		});
		cleanup.push(() => void Object.defineProperty(HTMLElement.prototype, "offsetHeight", height));
		const threads = ["a", "b", "c"].map((id, order) => ({
			item: {
				id,
				anchor: { kind: "text", data: { order }, quote: id, label: id },
				status: "open" as const,
				createdAt: 0,
				messages: [{ id: `m-${id}`, author: { kind: "owner" as const }, text: id, createdAt: 0 }],
			},
			place: { state: "attached" as const, order, address: id, label: id, excerpt: id },
		}));
		const handle = {
			notesHost: host,
			reveal: () => true,
			focus: () => {},
			rectOf: ({ data }: { data: unknown }) => {
				measure();
				return new DOMRect(0, shift + (data as { order: number }).order * 200, 10, 20);
			},
		};
		const notes = (revision: number) => (
			<Notes
				handle={handle}
				threads={threads}
				revision={revision}
				session={session}
				agents={agents}
				lastAgent={undefined}
				activeThread={null}
				readOnly={false}
				wide
				onThread={() => {}}
				onReveal={() => {}}
				notify={() => {}}
			/>
		);
		const { rerender } = render(notes(0));
		const before = tops();
		expect(before).toHaveLength(3);
		seen = [];
		shift = 150;
		rerender(notes(1));
		expect(new Set(seen)).toEqual(new Set([before.join()]));
		expect(tops().map((top) => Number.parseInt(top))).toEqual(before.map((top) => Number.parseInt(top) + 50));
	});
});
