import { typstModule } from "@pika/docs-source";
import type { DocumentSession } from "@pika/documents";
import { beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { TypesetEngine } from "../src/documents/modes/typst/engine/engine";

const KEY = "pika-document-layouts";
/** The modules as after a reload of the page: only what is stored is left. */
const reload = async () => {
	vi.resetModules();
	return import("../src/documents/modes/source/layout");
};
beforeEach(() => localStorage.clear());

it("remembers the layout of each document on this device", async () => {
	const first = await reload();
	first.rememberLayout("a", { view: "preview" });
	first.rememberLayout("a", { device: "phone", target: {} });
	first.rememberLayout("b", { view: "source" });
	first.rememberLayout("c", { zoom: 2 });
	const { readLayout } = await reload();
	expect([readLayout("a"), readLayout("b"), readLayout("c")]).toEqual([{ view: "preview", device: "phone" }, { view: "source" }, {}]);
});

it("is not disturbed by what it does not know", async () => {
	for (const value of [
		"",
		"{",
		"null",
		"7",
		'{"a":{"view":"preview"}}',
		'[null,3,["a"],["a",null]]',
		'[["a",{"view":"grid","device":["phone"]}]]',
		'[["a","preview"]]',
	]) {
		localStorage.setItem(KEY, value);
		const { readLayout, rememberLayout } = await reload();
		expect(readLayout("a"), value).toEqual({});
		rememberLayout("a", { view: "source" });
		expect((await reload()).readLayout("a"), value).toEqual({ view: "source" });
	}
	localStorage.setItem(KEY, '[["a",{"view":"preview","device":"watch"}]]');
	expect((await reload()).readLayout("a")).toEqual({ view: "preview" });
});

it("forgets the documents not laid out for the longest time", async () => {
	const { rememberLayout } = await reload();
	for (let i = 0; i < 201; i++) rememberLayout(`d${i}`, { view: "source" });
	rememberLayout("d1", { view: "preview" });
	const { readLayout } = await reload();
	expect([readLayout("d0"), readLayout("d1"), readLayout("d200")]).toEqual([{}, { view: "preview" }, { view: "source" }]);
	expect(JSON.parse(localStorage.getItem(KEY)!)).toHaveLength(200);
});

it("works while the browser stores nothing", async () => {
	vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
		throw new DOMException("full", "QuotaExceededError");
	});
	const { readLayout, rememberLayout } = await reload();
	rememberLayout("a", { view: "preview" });
	expect(readLayout("a")).toEqual({ view: "preview" });
	vi.restoreAllMocks();
});

it("of Typst is the same in a version, and after it, and when the document is opened again", async () => {
	await reload();
	const { TypstController } = await import("../src/documents/modes/typst/controller");
	const open = () => {
		const doc = new Y.Doc();
		typstModule.initialize(doc, { title: "", source: "a" });
		const engine = { compile: async () => null, outline: async () => [], dispose() {} } as unknown as TypesetEngine;
		return new TypstController({ id: "doc", doc, localOrigin: {} } as unknown as DocumentSession, () => engine);
	};
	const live = open();
	expect(live.state.get().view).toBe("split");
	live.patch({ view: "preview" });
	const version = open();
	expect(version.state.get().view).toBe("preview");
	version.patch({ view: "source" });
	live.use()();
	expect(live.state.get().view).toBe("source");
	expect(open().state.get().view).toBe("source");
	await vi.waitFor(() => expect(live.engine).toBeUndefined());
});
