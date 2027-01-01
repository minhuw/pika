/** A document beside a chatroom: its bar, its address, and the way to the whole view and back. */
import type { AgentRef } from "@pika/documents";
import { createMemoryDocuments, type MemoryDocuments } from "@pika/documents/memory";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomDocumentAccess, RoomDocumentPane } from "../src/components/RoomDocumentPane";
import { sampleMode, sampleModule } from "../src/documents/dev/sampleMode";
import type { DocumentAgents } from "../src/documents/host";
import { LateError } from "../src/lib/late";
import type { RelayRoom } from "../src/lib/types";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { installMatchMedia } from "./support/media";
import { firstRender, preloadWorkspace, renderApp, renderWithApi } from "./support/render";
import { jsonResponse } from "./support/workspace";
import { mountWorkspacePage } from "./support/workspaceMount";

const late = vi.hoisted(() => ({ load: undefined as (() => Promise<never>) | undefined }));
vi.mock("../src/documents/registry", async (original) => ({
	...(await original<typeof import("../src/documents/registry")>()),
	MODE_LOADERS: { text: () => late.load?.() ?? Promise.resolve({ default: sampleMode }) },
}));

const A = "doc_AAAAAAAAAAAAAAAAAAAAAA";
const B = "doc_BBBBBBBBBBBBBBBBBBBBBB";
const ATLAS: AgentRef = { sessionId: "s-atlas", name: "Atlas", nodeId: "n1", agentId: "atlas" };
const showcase = window as { __PIKA_SHOWCASE_DOCUMENTS_CLIENT__?: unknown };
let backend: MemoryDocuments;

const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const el = <T extends Element = HTMLElement>(selector: string, options = {}): Promise<T> =>
	waitFor(() => {
		const found = q<T>(selector);
		if (!found) throw new Error(`${selector} not found in ${document.body.textContent}`);
		return found;
	}, options);
const click = async (selector: string, init = {}) => {
	const target = await el(selector);
	await act(async () => void fireEvent.click(target, init));
};

beforeEach(() => {
	backend = createMemoryDocuments({
		modules: [sampleModule],
		seed: [
			{ id: A, type: "text", title: "Notes", source: "The first line." },
			{ id: B, type: "text", title: "Plan", source: "Another line." },
		],
	});
	showcase.__PIKA_SHOWCASE_DOCUMENTS_CLIENT__ = backend.client;
	late.load = undefined;
});
afterEach(() => {
	cleanup();
	delete showcase.__PIKA_SHOWCASE_DOCUMENTS_CLIENT__;
	vi.restoreAllMocks();
});

const agents = (more: Partial<DocumentAgents> = {}): DocumentAgents => ({
	targets: [{ id: "n1:atlas", label: "Atlas", ref: ATLAS }],
	missingAccess: () => undefined,
	activeId: undefined,
	select: vi.fn(),
	track: vi.fn(),
	ask: vi.fn(),
	...more,
});
function Shell({ children }: { children: ReactNode }) {
	const [store] = useState(() => new WorkspaceShellStore({ routeView: "chatrooms", hasNodeTarget: false }));
	return <WorkspaceShellProvider store={store}>{children}</WorkspaceShellProvider>;
}

describe("the pane", () => {
	const onClose = vi.fn();
	const onOpenFull = vi.fn();
	beforeEach(() => {
		onClose.mockClear();
		onOpenFull.mockClear();
	});
	const open = (id = A, parts = agents()) =>
		renderWithApi(
			<Shell>
				<RoomDocumentPane id={id} beside={{ agents: parts }} onClose={onClose} onOpenFull={onOpenFull} />
			</Shell>,
			(async () => jsonResponse({}, 500)) as typeof fetch,
		);

	it("holds the editor under a bar with the sign, the title, and the way out", async () => {
		const parts = agents();
		open(A, parts);
		// The way out is there before the editor is.
		expect(q("[data-room-document-close]")).not.toBeNull();
		expect((await el<HTMLTextAreaElement>("[data-document-canvas] textarea", firstRender)).value).toBe("The first line.");
		const bar = q("[data-room-document-bar]")!;
		expect(bar.querySelector("[data-document-title]")!.textContent).toBe("Notes");
		await waitFor(() => expect(bar.querySelector("[data-workspace-identity] > svg")).not.toBeNull());
		expect(q("[data-close-document]")).toBeNull();
		expect([...bar.querySelectorAll("button")].slice(-2).map((button) => button.getAttribute("aria-label"))).toEqual([
			"Open in Documents",
			"Close document",
		]);
		await click("[data-room-document-full]");
		expect(onOpenFull).toHaveBeenCalledTimes(1);
		await click("[data-room-document-close]");
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("does not dock the agent that worked on the document last", async () => {
		backend.agent(ATLAS).edit(A, [{ op: "replace", expected: "first", text: "only" }]);
		expect((await backend.client.get(A)).lastAgent).toMatchObject(ATLAS);
		const parts = agents();
		open(A, parts);
		await el("[data-document-canvas] textarea", firstRender);
		expect(parts.select).not.toHaveBeenCalled();
		expect(parts.track).not.toHaveBeenCalled();
	});

	it("keeps the way out when the type does not load, and for a document that is gone", async () => {
		late.load = () => Promise.reject(new LateError("failed"));
		const view = open();
		await el("[data-late-failure]", firstRender);
		await click("[data-room-document-close]");
		expect(onClose).toHaveBeenCalledTimes(1);
		view.unmount();

		open("doc_CCCCCCCCCCCCCCCCCCCCCC");
		await el("[data-document-problem]", firstRender);
		await click("[data-room-document-close]");
		expect(onClose).toHaveBeenCalledTimes(2);
	});
});

it("offers to allow documents once for each machine whose agents are named", async () => {
	const allow = vi.fn(async () => {
		throw new Error("no");
	});
	const missingAccess = { nodeName: "linux-build-01", allow };
	const targets = ["s1", "s2", "s3"].map((sessionId) => ({
		id: sessionId,
		label: sessionId,
		ref: { sessionId, name: sessionId, nodeId: sessionId === "s3" ? "n3" : "n1", agentId: sessionId },
		missingAccess,
	}));
	renderWithApi(<RoomDocumentAccess beside={{ agents: agents({ targets }) }} sessionIds={["s1", "s2"]} />, (async () =>
		jsonResponse({})) as typeof fetch);
	await click("[data-allow-documents]");
	expect(document.querySelectorAll("[data-missing-document-access]")).toHaveLength(1);
	expect(document.body.textContent).toContain("Agents on linux-build-01 cannot use documents yet.");
	await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Could not allow documents for linux-build-01: no"));
});

describe("in the workspace", () => {
	beforeAll(preloadWorkspace, 60_000);

	const at = "2026-12-30T10:00:00.000Z";
	const room: RelayRoom = {
		name: "release",
		kind: "custom",
		createdAt: at,
		updatedAt: at,
		messageCount: 1,
		members: [],
	};
	const messages = [
		{ id: "m1", seq: 1, room: "release", from: { kind: "web" }, text: `${A}\n${B}`, sentAt: at, at, hops: 0, notified: [] },
	];
	const answer = (url: string) => {
		const { pathname } = new URL(url, "http://localhost");
		if (pathname === "/api/health") {
			return jsonResponse({ ok: true, version: "0.12.0", basePath: "/", features: ["nodes", "relay", "documents"] });
		}
		if (pathname === "/api/v1/relay/rooms") return jsonResponse({ items: [room] });
		if (pathname.startsWith("/api/v1/relay/rooms/")) return jsonResponse({ room, messages, boards: [] });
		if (pathname.startsWith("/api/v1/relay/")) return jsonResponse({ items: [] });
		if (pathname.startsWith("/api/v1/documents/")) return jsonResponse({ error: "unavailable" }, 503);
		return undefined;
	};
	const place = () => screen.getByTestId("loc").textContent;
	const mount = (initialPath: string) =>
		mountWorkspacePage({
			initialPath,
			routePattern: "/workspace/chatrooms/:room?",
			moreRoutes: ["/workspace/documents/:documentId?"],
			fetchOverride: answer,
		});
	const card = (id: string) => `[data-open-document-card="${id}"]`;

	it("opens beside the room from the list of rooms, switches, closes, and leads to the whole view and back", async () => {
		const { view, client } = await mount("/workspace/chatrooms");
		try {
			await el(card(A), firstRender);
			await click(card(A));
			// The address names the room, too, so that a reload or a way back does not lead to another one.
			expect(place()).toBe(`/workspace/chatrooms/release?doc=${A}`);
			await el(`[data-room-document-pane="${A}"] [data-document-canvas] textarea`, firstRender);
			expect(q(card(A))!.getAttribute("aria-pressed")).toBe("true");

			await click(card(B));
			expect(place()).toBe(`/workspace/chatrooms/release?doc=${B}`);
			await el(`[data-room-document-pane="${B}"] [data-document-canvas] textarea`, firstRender);

			await click("[data-room-document-full]");
			expect(place()).toBe(`/workspace/documents/${B}`);
			expect((await el("[data-back-to-room]", firstRender)).textContent).toBe("#release");
			await click("[data-back-to-room]");
			expect(place()).toBe(`/workspace/chatrooms/release?doc=${B}`);

			await click("[data-room-document-close]");
			expect(place()).toBe("/workspace/chatrooms/release");
			await waitFor(() => expect(q("[data-room-document-pane]")).toBeNull());
			await click(card(A), { metaKey: true });
			expect(place()).toBe(`/workspace/documents/${A}`);
		} finally {
			view.unmount();
			client.dispose();
		}
	}, 60_000);

	it("opens from the address, and ignores one that names no document", async () => {
		const first = await mount(`/workspace/chatrooms/release?doc=${A}`);
		await el(`[data-room-document-pane="${A}"]`, firstRender);
		first.view.unmount();
		first.client.dispose();

		const second = await mount("/workspace/chatrooms/release?doc=notes");
		await el(card(A), firstRender);
		expect(q("[data-room-document-pane]")).toBeNull();
		second.view.unmount();
		second.client.dispose();
	}, 60_000);

	it("opens the whole view on a phone", async () => {
		const restore = installMatchMedia((query) => query.includes("max-width"));
		const { view, client } = await mount(`/workspace/chatrooms/release?doc=${B}`);
		try {
			await el(card(A), firstRender);
			expect(q("[data-room-document-pane]")).toBeNull();
			await click(card(A));
			expect(place()).toBe(`/workspace/documents/${A}`);
		} finally {
			view.unmount();
			client.dispose();
			restore();
		}
	}, 60_000);
});

describe("other addresses", () => {
	beforeAll(preloadWorkspace, 60_000);
	const TRASHED = {
		id: B,
		type: "text",
		title: "Old plan",
		createdAt: 1,
		updatedAt: 1,
		openThreads: 0,
		trashedAt: Date.now(),
		purgeAt: Date.now() + 1e9,
	};
	const fetchImpl = (async (input: RequestInfo | URL) => {
		const { pathname } = new URL(String(input), "http://localhost");
		if (pathname === "/api/health") return jsonResponse({ ok: true, version: "0.12.0", basePath: "/", features: ["nodes", "documents"] });
		if (pathname === "/api/v1/documents/trash") return jsonResponse({ items: [TRASHED] });
		return jsonResponse({ items: [], bots: [], keys: [], nodes: [] });
	}) as typeof fetch;

	it("Trash has one", async () => {
		delete showcase.__PIKA_SHOWCASE_DOCUMENTS_CLIENT__;
		renderApp("/workspace/documents?trash=1", fetchImpl);
		await waitFor(() => expect(document.body.textContent).toContain("Old plan"), firstRender);
	}, 60_000);
});
