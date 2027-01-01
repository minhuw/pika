// The documents of this device after a reload while the server gives no answer: `useDocumentsReachable`.
import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProviders, AppRoutes } from "../src/App";
import { PikaApi } from "../src/lib/api";
import { HEALTH_KEY } from "../src/lib/relay";
import { nodeCrypto } from "./support/fakeNode";
import { firstRender, preloadWorkspace } from "./support/render";
import { createFakeServer } from "./support/server";
import { jsonResponse } from "./support/workspace";
import { LocationProbe } from "./support/workspaceMount";

const DOCUMENT = "/workspace/documents/doc_1";
const SUMMARY = { id: "doc_1", type: "text", title: "Release notes", createdAt: 1_000, updatedAt: 2_000, openThreads: 0 };
const ALL = ["nodes", "documents", "relay", "cloud_conversations"];
const UNREACHABLE = "The server cannot be reached";
const NODES_OFF = "Nodes are off on this server";
const GONE = () => Promise.reject(new TypeError("Failed to fetch"));

class SilentSocket {
	static readonly OPEN = 1;
	readyState = 0;
	onopen = null;
	onmessage = null;
	onclose = null;
	onerror = null;
	send(): void {}
	close(): void {}
}

const q = (selector: string) => document.querySelector<HTMLElement>(selector);
const el = (selector: string) =>
	waitFor(() => {
		const found = q(selector);
		if (!found) throw new Error(`${selector} not found`);
		return found;
	}, firstRender);
const remembered = () => localStorage.getItem("pika-documents-server");
const path = () => q("[data-testid='loc']")?.dataset.locationPath;
const rail = (domain: string) => q(`[data-rail-domain='${domain}']`);

function serverWith(features: string[], options: Parameters<typeof createFakeServer>[0] = {}) {
	const server = createFakeServer({ features, ...options });
	const answer: typeof fetch = async (input, init) =>
		String(input).includes("/api/v1/documents")
			? jsonResponse(String(input).includes("doc_1") ? SUMMARY : { items: [SUMMARY] })
			: server.fetch(input, init);
	return answer;
}

/** The app in a page just loaded. `net.answer` can be replaced while it runs. */
function load(at: string, answer: typeof fetch, base = "/") {
	cleanup();
	const net = { answer, health: 0 };
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
	const api = new PikaApi(base, (input, init) => {
		if (String(input).endsWith("/api/health")) net.health++;
		return net.answer(input, init);
	});
	render(
		<AppProviders api={api} queryClient={queryClient}>
			<MemoryRouter initialEntries={[at]}>
				<LocationProbe />
				<AppRoutes />
			</MemoryRouter>
		</AppProviders>,
	);
	return { net, queryClient };
}
/** A visit while the server answers, so that this device knows what it offers. */
async function visit() {
	load("/workspace", serverWith(ALL));
	await el("[data-rail-domain='documents']");
	await waitFor(() => expect(remembered()).not.toBeNull());
}
const inDocuments = () => el("[data-rail-domain='documents'][data-active='true']");

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});
beforeAll(preloadWorkspace, 60_000);
beforeEach(() => {
	localStorage.clear();
	vi.stubGlobal("WebSocket", SilentSocket);
});
afterEach(() => {
	cleanup();
	localStorage.clear();
});

describe("Documents while the server gives no answer", () => {
	it("open after a reload, also while health is asked again, and only they go by what is remembered", async () => {
		await visit();
		const { net, queryClient } = load(DOCUMENT, GONE);
		await inDocuments();
		expect(path()).toBe(DOCUMENT);
		expect([rail("conversations"), rail("chatrooms"), screen.queryByText(NODES_OFF)]).toEqual([null, null, null]);

		// Past the quick retries the query has failed. Asked again, it is as at its start, and the document must stay.
		await waitFor(() => expect(queryClient.getQueryState(HEALTH_KEY)?.status).toBe("error"), { timeout: 8_000 });
		const asked = net.health;
		net.answer = () => new Promise(() => {});
		act(() => void queryClient.refetchQueries({ queryKey: HEALTH_KEY }));
		await waitFor(() => expect(net.health).toBe(asked + 1));
		await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
		expect([path(), rail("documents")?.dataset.active]).toEqual([DOCUMENT, "true"]);
	});

	it("are found from the workspace, which says that the server cannot be reached and returns by itself", async () => {
		await visit();
		const { net } = load("/workspace", GONE);
		await screen.findByText(UNREACHABLE, {}, firstRender);
		expect(screen.queryByText(NODES_OFF)).toBeNull();
		fireEvent.click(await el("[data-rail-domain='documents']"));
		await waitFor(() => expect(path()).toBe("/workspace/documents"));
		await inDocuments();
		net.answer = serverWith(ALL);
		await waitFor(() => expect(rail("conversations")).not.toBeNull(), { timeout: 8_000 });
		expect(path()).toBe("/workspace/documents");
	});

	it("go when an answer takes the feature away, and stay away at the next reload", async () => {
		await visit();
		const { net } = load(DOCUMENT, GONE);
		await inDocuments();
		net.answer = serverWith(["nodes"]);
		await waitFor(() => expect(path()).toBe("/workspace"), { timeout: 8_000 });
		expect(rail("documents")).toBeNull();
		load(DOCUMENT, GONE);
		await screen.findByText(UNREACHABLE, {}, firstRender);
		expect(rail("documents")).toBeNull();
	});

	it("are not offered when nothing is remembered, and nodes are not called off", async () => {
		load(DOCUMENT, GONE);
		await screen.findByText(UNREACHABLE, {}, firstRender);
		expect([rail("documents"), screen.queryByText(NODES_OFF)]).toEqual([null, null]);
	});

	it("are not offered for another server or base path", async () => {
		await visit();
		load(DOCUMENT, GONE, "/u/bob");
		await screen.findByText(UNREACHABLE, {}, firstRender);
		expect(rail("documents")).toBeNull();
	});

	it.each([
		[503, true],
		[403, false],
	])("health answering %i: offered %s", async (status, offered) => {
		await visit();
		const server = serverWith(ALL);
		load("/workspace", (input, init) =>
			String(input).endsWith("/api/health") ? Promise.resolve(new Response("", { status })) : server(input, init),
		);
		await screen.findByText(UNREACHABLE, {}, firstRender);
		expect(rail("documents") !== null).toBe(offered);
	});

	it("are forgotten when the server says that this browser is signed out", async () => {
		await visit();
		load(DOCUMENT, serverWith(ALL, { password: "hunter2" }));
		await screen.findByRole("heading", { name: "Sign in to pika" }, firstRender);
		expect(remembered()).toBeNull();
		load(DOCUMENT, GONE);
		await screen.findByText(UNREACHABLE, {}, firstRender);
		expect(rail("documents")).toBeNull();
	});

	it("are forgotten at a 401 of any request", async () => {
		await visit();
		const server = serverWith(ALL, { password: "hunter2" });
		load(DOCUMENT, (input, init) =>
			String(input).endsWith("/api/v1/me")
				? Promise.resolve(jsonResponse({ authenticated: true, passwordRequired: true, authMode: "password" }))
				: String(input).includes("/api/v1/")
					? Promise.resolve(new Response("", { status: 401 }))
					: server(input, init),
		);
		await screen.findByRole("heading", { name: "Sign in to pika" }, firstRender);
		await waitFor(() => expect(remembered()).toBeNull());
	});

	it("are forgotten by signing out, also when the server does not hear of it", async () => {
		const server = createFakeServer({ features: ALL, password: "hunter2", authenticated: true });
		const { net } = load("/", server.fetch);
		const button = await screen.findByRole("button", { name: "Sign out" }, firstRender);
		await waitFor(() => expect(remembered()).not.toBeNull());
		net.answer = GONE;
		// The rejected request reaches nobody: the button does not wait for it.
		const unheard = vi.fn();
		process.on("unhandledRejection", unheard);
		try {
			fireEvent.click(button);
			await waitFor(() => expect(path()).toBe("/login"));
			expect(remembered()).toBeNull();
			await new Promise((resolve) => setTimeout(resolve, 20));
		} finally {
			process.off("unhandledRejection", unheard);
		}
	});
});
