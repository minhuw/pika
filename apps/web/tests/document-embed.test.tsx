/** Documents in messages: what a card shows, and that nothing of a document stays on the screen once it is gone. */
import type { DocumentSummary, LocalDocument } from "@pika/documents";
import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProviders } from "../src/App";
import {
	DocumentChip,
	DocumentPicker,
	type DocumentPlaces,
	DocumentPlacesContext,
	DocumentRow,
	MessageText,
	useRoomDocumentRows,
} from "../src/components/DocumentEmbed";
import { Markdown, MarkdownDocumentLinkContext } from "../src/components/Markdown";
import { PikaApi } from "../src/lib/api";
import { excerptOf } from "../src/lib/documentFacts";
import { InspectorRoomDrilldown } from "../src/nodes/workspace/InspectorDrilldown";

const local = vi.hoisted(() => ({ items: [] as LocalDocument[] }));
vi.mock("../src/documents/client", async (original) => {
	const real = await original<typeof import("../src/documents/client")>();
	return {
		...real,
		documentsClientFor: (api: PikaApi) => ({ ...real.documentsClientFor(api), listLocal: async () => local.items }),
	};
});

const A = "doc_ab-_cdEFgh_-ijkLMNop12";
const B = "doc_BBBBBBBBBBBBBBBBBBBBBB";
const TITLE = "Release notes for October";
const EXCERPT = "Chatrooms are the thing people will notice.";
const NOW = Date.now();

const summary = (id: string, more: Partial<DocumentSummary> & { openProposals?: number } = {}): DocumentSummary => ({
	id,
	type: "text",
	title: TITLE,
	createdAt: NOW - 86_400_000,
	updatedAt: NOW - 4 * 60_000,
	lastEditor: { kind: "agent", agent: { sessionId: "s1", name: "Pika Dev" } },
	openThreads: 0,
	...more,
});
const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const refused = (status: number) => {
	const error = { 403: "forbidden", 404: "not_found", 410: "deleted" }[status];
	return error ? json({ error, message: "No" }, status) : new Response("bad gateway", { status });
};

/** The server. Each answer can be changed while the test runs. */
const server = {
	documents: new Map<string, DocumentSummary | number>(),
	exports: new Map<string, () => Response>(),
	trash: true,
	reachable: true,
	asked: [] as string[],
	room: {},
};
const fetchImpl = (async (input: RequestInfo | URL) => {
	const { pathname, search } = new URL(String(input), "http://localhost");
	server.asked.push(pathname + search);
	if (!server.reachable) throw new TypeError("Failed to fetch");
	const path = pathname.replace("/api/v1/", "");
	if (path === "relay/rooms/release") return json(server.room);
	if (path === "documents/trash") return server.trash ? json({ items: [] }) : refused(404);
	if (path === "documents") return json({ items: [...server.documents.values()].filter((item) => typeof item === "object") });
	const [, id, what] = /^documents\/([^/]+)(\/export)?$/.exec(path) ?? [];
	if (!id) return json({});
	if (what) return server.exports.get(id)?.() ?? refused(500);
	const found = server.documents.get(id) ?? 404;
	return typeof found === "number" ? refused(found) : json(found);
}) as typeof fetch;
const asked = (path: string) => server.asked.filter((each) => each.startsWith(`/api/v1/${path}`));
const markdown = (text: string) => () => new Response(text, { headers: { "content-type": "text/markdown" } });

let queries: QueryClient;
const places = { server: `${window.location.origin}/`, open: vi.fn(), openFull: vi.fn(), showTrash: vi.fn() };
const tree = (ui: ReactNode, more: Partial<DocumentPlaces> = {}, on = true) => (
	<AppProviders api={api} queryClient={queries}>
		<MemoryRouter>
			<DocumentPlacesContext.Provider value={on ? { ...places, ...more } : undefined}>{ui}</DocumentPlacesContext.Provider>
		</MemoryRouter>
	</AppProviders>
);
let api: PikaApi;

const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const card = (state: string, id = A) =>
	waitFor(() => {
		const found = q(`[data-document-embed="${id}"][data-document-state="${state}"]`);
		if (!found) throw new Error(`no ${state} card: ${document.body.innerHTML.slice(0, 600)}`);
		return found;
	});
const askAgain = () => act(() => queries.invalidateQueries({ queryKey: ["documents", "facts"] }));

function Everywhere() {
	const rows = useRoomDocumentRows([A]);
	return (
		<>
			<MessageText text={`${A}\nSee ${A} there`} />
			<DocumentChip id={A} onRemove={() => {}} />
			<div data-rows="">
				{rows.map((row) => (
					<DocumentRow key={row.id} row={row} />
				))}
			</div>
		</>
	);
}

const Drawn = ({ id, children }: { id: string; children: ReactNode }) => <i data-drawn={id}>{children}</i>;

function Rail() {
	return (
		<>
			{useRoomDocumentRows([A]).map((row) => (
				<DocumentRow key={row.id} row={row} />
			))}
		</>
	);
}

beforeEach(() => {
	server.documents = new Map([[A, summary(A)]]);
	server.exports = new Map([[A, markdown(`# ${TITLE}\n\n${EXCERPT}\n`)]]);
	server.trash = true;
	server.reachable = true;
	server.asked = [];
	local.items = [];
	api = new PikaApi("/", fetchImpl);
	queries = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
	for (const each of [places.open, places.openFull, places.showTrash]) each.mockClear();
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("a card", () => {
	it("is drawn once, with its title, its facts and the start of the text", async () => {
		let send: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			send = resolve;
		});
		const answer = markdown(`# ${TITLE}\n\n${EXCERPT}\n`);
		server.exports.set(
			A,
			() =>
				new Response(
					new ReadableStream({
						start: (to) => void held.then(() => answer().arrayBuffer()).then((bytes) => (to.enqueue(new Uint8Array(bytes)), to.close())),
					}),
				),
		);
		render(tree(<MessageText text={`Ready:\n${A}\nsays @milo`} />));
		await waitFor(() => expect(asked(`documents/${A}/export?format=md`)).toHaveLength(1));
		// The title is known, but the card waits for its text.
		expect(await card("loading")).toBeTruthy();
		expect(document.body.textContent).not.toContain(TITLE);
		send();
		const { textContent } = await card("ready");
		expect(textContent).toContain(TITLE);
		expect(textContent).toContain("Text · Edited 4m ago by Pika Dev");
		expect(q("[data-document-excerpt]")!.textContent).toBe(EXCERPT);
		expect(q("[data-mention]")!.textContent).toBe("@milo");
		expect(document.body.textContent).not.toContain(A);
	});

	it("says who waits: proposals before comments, one of them, or nothing", async () => {
		server.exports.clear();
		server.documents.set(A, summary(A, { openThreads: 3, openProposals: 2 }));
		const view = render(tree(<MessageText text={A} />));
		await card("ready");
		expect(q("[data-slot='status-label']")!.textContent).toBe("2 proposals");
		expect(document.body.textContent).not.toContain("open comment");

		server.documents.set(A, summary(A, { openThreads: 1, openProposals: 0 }));
		await askAgain();
		await waitFor(() => expect(document.body.textContent).toContain("1 open comment"));
		expect(q("[data-slot='status-label']")).toBeNull();

		// The document beside the room says it.
		view.rerender(tree(<MessageText text={A} />, { openId: A }));
		expect(document.body.textContent).not.toContain("open comment");
		expect(q(`[data-open-document-card="${A}"]`)!.getAttribute("aria-pressed")).toBe("true");

		view.rerender(tree(<MessageText text={A} />));
		server.documents.set(A, summary(A, { lastEditor: { kind: "owner" } }));
		await askAgain();
		await waitFor(() => expect(document.body.textContent).toContain("by you"));
		expect(document.body.textContent).not.toContain("open comment");
	});

	it("opens beside the room, and with Command, Control or the arrow in Documents", async () => {
		render(tree(<MessageText text={A} />));
		await card("ready");
		const button = q(`[data-open-document-card="${A}"]`)!;
		fireEvent.click(button);
		expect(places.open).toHaveBeenCalledWith(A);
		fireEvent.click(button, { metaKey: true });
		fireEvent.click(button, { ctrlKey: true });
		fireEvent.click(q(`[data-open-document-full="${A}"]`)!);
		expect(places.openFull.mock.calls).toEqual([[A], [A], [A]]);
		expect(places.open).toHaveBeenCalledTimes(1);
	});

	it("has no text when the export fails, and asks for none of a type without one", async () => {
		server.exports.set(A, () => refused(500));
		server.documents.set(B, summary(B, { type: "latex", title: "Rebuttal" }));
		render(tree(<MessageText text={`${A}\n${B}`} />));
		expect((await card("ready")).textContent).toContain(TITLE);
		expect((await card("ready", B)).textContent).toContain("LaTeX · Edited");
		expect(q("[data-document-excerpt]")).toBeNull();
		expect(asked(`documents/${B}/export`)).toEqual([]);
	});

	it("reads only the start of a long text", async () => {
		const cancel = vi.fn();
		let sent = 0;
		const piece = new TextEncoder().encode("word ".repeat(200));
		server.exports.set(
			A,
			() => new Response(new ReadableStream({ pull: (to) => (sent++ < 2_000 ? to.enqueue(piece) : to.close()), cancel })),
		);
		render(tree(<MessageText text={A} />));
		await card("ready");
		expect(q("[data-document-excerpt]")!.textContent).toMatch(/^word word .*…$/);
		expect(cancel).toHaveBeenCalled();
		expect(sent).toBeLessThan(20);
	});
});

describe("a document that is gone", () => {
	it.each([
		[404, "missing", "This document is not available."],
		[403, "missing", "This document is not available."],
		[410, "trash", "This document is in Trash."],
	])("loses its title and its text everywhere after a %i", async (status, state, words) => {
		render(tree(<Everywhere />));
		await card("ready");
		expect(document.body.textContent!.split(TITLE)).toHaveLength(5);

		server.documents.set(A, status);
		await askAgain();
		expect((await card(state)).textContent).toContain(words);
		expect(document.body.innerHTML).not.toContain(TITLE);
		expect(document.body.innerHTML).not.toContain(EXCERPT);
		expect(q("[data-rows]")!.childElementCount).toBe(0);
		expect(q("a[data-document-link]")).toBeNull();
		expect(
			JSON.stringify(
				queries
					.getQueryCache()
					.getAll()
					.map(({ state }) => state.data),
			),
		).not.toMatch(/Release notes|Chatrooms/);

		// An unreachable server does not bring it back, whatever this device still has.
		server.reachable = false;
		local.items = [{ id: A, summary: summary(A, { updatedAt: NOW }), waiting: 0 }];
		await askAgain();
		await card(state);
		expect(document.body.innerHTML).not.toContain(TITLE);
	});

	it.each([
		[404, "missing"],
		[403, "missing"],
		[410, "trash"],
	])("loses its title when only the export says %i", async (status, state) => {
		server.exports.set(A, () => refused(status));
		render(tree(<MessageText text={A} />));
		await card(state);
		expect(document.body.innerHTML).not.toContain(TITLE);
	});

	it("can be shown in Trash where the server has one", async () => {
		server.documents.set(A, 410);
		const view = render(tree(<MessageText text={A} />));
		await card("trash");
		fireEvent.click(q("[data-show-in-trash]")!);
		expect(places.showTrash).toHaveBeenCalled();
		view.unmount();

		server.trash = false;
		api = new PikaApi("/", fetchImpl);
		queries = new QueryClient();
		render(tree(<MessageText text={A} />));
		await card("trash");
		expect(q("[data-show-in-trash]")).toBeNull();
	});
});

describe("a server that cannot be reached", () => {
	it("leaves the copy of this device, without the text", async () => {
		server.reachable = false;
		local.items = [{ id: A, summary: summary(A), waiting: 0 }];
		render(tree(<MessageText text={A} />));
		expect((await card("ready")).textContent).toContain(TITLE);
		expect(asked(`documents/${A}/export`)).toEqual([]);
	});

	it("keeps the last answer", async () => {
		render(tree(<MessageText text={A} />));
		await card("ready");
		server.reachable = false;
		await askAgain();
		expect((await card("ready")).textContent).toContain(EXCERPT);
	});

	it("is said, with a way to try again", async () => {
		server.reachable = false;
		render(tree(<MessageText text={A} />));
		expect((await card("unreachable")).textContent).toContain("Documents cannot be reached.");
		server.reachable = true;
		await act(async () => void fireEvent.click(q("[data-retry-document]")!));
		await card("ready");
	});
});

describe("a diagram", () => {
	const svg = (size: number) => `<svg xmlns="http://www.w3.org/2000/svg"><a href="https://x.example">${"x".repeat(size)}</a></svg>`;
	const revoke = vi.fn();
	beforeEach(() => {
		revoke.mockClear();
		Object.assign(URL, { createObjectURL: () => "blob:picture", revokeObjectURL: revoke });
		server.documents.set(A, summary(A, { type: "diagram" }));
	});

	it("is a picture and never part of the page", async () => {
		server.exports.set(A, () => new Response(svg(10)));
		const view = render(tree(<MessageText text={A} />));
		await card("ready");
		await waitFor(() => expect(q<HTMLImageElement>("[data-document-picture] img")!.src).toBe("blob:picture"));
		expect(q("a")).toBeNull();
		expect(asked(`documents/${A}/export?format=svg`)).toHaveLength(1);
		view.unmount();
		expect(revoke).toHaveBeenCalledWith("blob:picture");
	});

	it.each([
		["says so", { "content-length": String(1024 * 1024 + 1) }, 10],
		["does not say so", undefined, 1024 * 1024],
	])("above 1 MB is left out, when the server %s", async (_how, headers, size) => {
		server.exports.set(A, () => new Response(svg(size), headers ? { headers } : {}));
		render(tree(<MessageText text={A} />));
		await card("ready");
		expect(q("[data-document-picture]")).toBeNull();
	});
});

describe("references together", () => {
	it("share one request", async () => {
		render(
			tree(
				<>
					<MessageText text={`${A}\nSee ${A} and [the notes](/x)`} />
					<MessageText text={`${A}`} />
					<DocumentChip id={A} onRemove={() => {}} />
				</>,
			),
		);
		await waitFor(() => expect(document.querySelectorAll('[data-document-embed][data-document-state="ready"]')).toHaveLength(2));
		expect(asked(`documents/${A}`)).toEqual([`/api/v1/documents/${A}`, `/api/v1/documents/${A}/export?format=md`]);
	});

	it("are links in a sentence, which keep the sign with the first word and the words of the author", async () => {
		render(tree(<MessageText text={`Compare ${A} with [**our** notes](${window.location.origin}/workspace/documents/${A}).`} />));
		await waitFor(() => expect(document.body.textContent).toContain(TITLE));
		const [plain, labelled] = document.querySelectorAll<HTMLAnchorElement>("a[data-document-link]");
		expect(plain!.textContent).toBe(TITLE);
		expect(plain!.querySelector("span")!.textContent).toBe("Release");
		expect(plain!.querySelector("span svg")).not.toBeNull();
		expect(plain!.getAttribute("href")).toBe(`${window.location.origin}/workspace/documents/${A}`);
		expect(labelled!.textContent).toContain("our notes");
		expect(fireEvent.click(plain!)).toBe(false);
		expect(places.open).toHaveBeenCalledWith(A);
		fireEvent.click(plain!, { metaKey: true });
		expect(places.openFull).toHaveBeenCalledWith(A);
	});

	it.each(["", "#Next%20steps"])("open from their canonical address, with the words of the author: %j", async (heading) => {
		render(tree(<MessageText text={`Read [Spec](doc:cloud:${A}${heading}) now`} />));
		const link = await waitFor(() => {
			const found = q<HTMLAnchorElement>('a[data-document-link][data-document-state="ready"]');
			if (!found) throw new Error("no link");
			return found;
		});
		expect(document.body.textContent).toBe("Read Spec now");
		expect(link.getAttribute("href")).toBe(`${places.server}workspace/documents/${A}`);
		fireEvent.click(link);
		expect(places.open.mock.calls).toEqual([[A]]);
		fireEvent.click(link, { metaKey: true });
		expect(places.openFull.mock.calls).toEqual([[A]]);
	});

	it("are understood by Markdown alone, and are only words where nothing draws them", () => {
		const source = `[Spec](doc:cloud:${A}) [Part](<doc:cloud:${A}#a heading>) [Ref][r]\n\n[r]: doc:cloud:${A}#h`;
		const view = render(
			<MarkdownDocumentLinkContext.Provider value={Drawn}>
				<Markdown text={source} />
			</MarkdownDocumentLinkContext.Provider>,
		);
		const drawn = [...document.querySelectorAll<HTMLElement>("[data-drawn]")];
		expect(drawn.map((each) => [each.dataset.drawn, each.textContent])).toEqual([
			[A, "Spec"],
			[A, "Part"],
			[A, "Ref"],
		]);
		view.unmount();
		render(<Markdown text={source} />);
		expect(document.body.textContent).toBe("Spec Part Ref");
		expect(q("a")).toBeNull();
	});

	it.each([
		"javascript:alert(1)",
		"JavaScript:alert(1)",
		"java&#10;script:alert(1)",
		"&#1;javascript:alert(1)",
		"data:text/html,x",
		"vbscript:x",
		`doc:local:n1:${A}`,
		"doc:cloud:doc_short",
		`doc:cloud:${A}x`,
		`doc:cloud:${A}?a`,
		`DOC:CLOUD:${A}`,
		"doc:cloud:javascript:alert(1)",
		`doc:cloud:&#10;${A}`,
	])("are not made of %s", (address) => {
		const source = `[Spec](${address}) and <${address}> and [web](https://e.example/)`;
		render(
			tree(
				<>
					<MessageText text={source} />
					<Markdown text={source} />
				</>,
			),
		);
		expect([...document.querySelectorAll("a")].map((each) => each.getAttribute("href"))).toEqual([
			"https://e.example/",
			"https://e.example/",
		]);
		expect(document.body.textContent).toContain("Spec and");
	});

	it("stay as they were written while documents are off", () => {
		render(tree(<MessageText text="See `x` and doc_BBBBBBBBBBBBBBBBBBBBBB" />, {}, false));
		expect(document.body.textContent).toContain(`and ${B}`);
		expect(server.asked).toEqual([]);
	});
});

describe("the members rail and the composer", () => {
	it("lists a document with a dot for what waits", async () => {
		server.documents.set(A, summary(A, { openProposals: 1 }));
		render(tree(<Rail />));
		await waitFor(() => expect(q(`[data-room-document="${A}"]`)!.textContent).toBe(TITLE));
		expect(q("[role='img']")!.getAttribute("aria-label")).toBe("1 proposal waits for you");
		fireEvent.click(q(`[data-room-document="${A}"]`)!);
		expect(places.open).toHaveBeenCalledWith(A);
	});

	it("finds a document by its title, and attaches it", async () => {
		const onPick = vi.fn();
		const onRemove = vi.fn();
		render(
			tree(
				<>
					<DocumentPicker onPick={onPick} />
					<DocumentChip id={A} onRemove={onRemove} />
				</>,
			),
		);
		fireEvent.click(q("[data-attach-document]")!);
		const row = await waitFor(() => {
			const found = q(`[data-pick-document="${A}"]`);
			if (!found) throw new Error("no row");
			return found;
		});
		fireEvent.change(q("[data-search-attachable]")!, { target: { value: "notes" } });
		await waitFor(() => expect(asked("documents?query=notes")).toHaveLength(1));
		fireEvent.click(row.isConnected ? row : q(`[data-pick-document="${A}"]`)!);
		expect(onPick).toHaveBeenCalledWith(A);
		await waitFor(() => expect(q("[data-document-picker]")).toBeNull());
		fireEvent.click(document.querySelector(`button[aria-label="Remove ${TITLE}"]`)!);
		expect(onRemove).toHaveBeenCalled();
	});
});

describe("the room in the Inspector of an agent", () => {
	const message = (id: string, text: string, more = {}) => ({
		id,
		at: new Date(NOW).toISOString(),
		from: { kind: "web" },
		text,
		hops: 0,
		...more,
	});

	it("names the documents of its messages by title, as the room does, and opens them", async () => {
		server.room = {
			room: { name: "release", kind: "workspace", members: [], messageCount: 3 },
			messages: [message("m1", A), message("m2", `See ${A} and doc:cloud:${A}#upgrade.`), message("m3", "Done", { replyTo: "m2" })],
		};
		const open = vi.fn();
		render(tree(<InspectorRoomDrilldown roomName="release" onBack={vi.fn()} onClose={vi.fn()} />, { open }));
		const feed = () => q("[data-inspector-room-feed]")!;
		expect((await card("ready")).textContent).toContain(TITLE);
		const links = () => [...feed().querySelectorAll(`a[data-document-link="${A}"]`)];
		await waitFor(() => expect(links().map((link) => link.textContent?.replace("\u2060", ""))).toEqual([TITLE, TITLE]));
		expect(feed().textContent).not.toContain("doc_");
		fireEvent.click(links()[0]!);
		expect(open).toHaveBeenCalledWith(A);
	});
});

describe("the start of a text", () => {
	it.each([
		["# Title\n\nFirst *words*, `code` and snake_case.\n\n## Next\n\n- [ ] one\n- **two**", "First words, code and snake_case. one two"],
		["---\ntitle: x\n---\nTitle\n=====\nBody [link](https://x.example) ![p](a.png)", "Body link"],
		["> quoted\n\n| a | b |\n| --- | --- |\n| 1 | 2 |", "quoted a b 1 2"],
		["<!-- hidden -->\n<b>Bold</b> \\*star\\* __strong__ _em_", "Bold *star* strong em"],
		[`See ${A}`, "See Document"],
		["# Only a title", ""],
	])("is plain words: %j", (source, words) => {
		expect(excerptOf(source)).toBe(words);
	});
});
