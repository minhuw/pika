import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { typstAnchor, typstMain, typstModule } from "@pika/docs-source";
import type { DocumentSession } from "@pika/documents";
import { act, render } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { ModeShell } from "../src/documents/mode";
import type { SourceMark } from "../src/documents/modes/source/SourceEditor";
import { TypstCanvas } from "../src/documents/modes/typst";
import { missingProblems, TypstController, typstControllerOf } from "../src/documents/modes/typst/controller";
import { createDownloads, LoadError } from "../src/documents/modes/typst/engine/download";
import type { EngineInput, EngineResult, TypesetEngine } from "../src/documents/modes/typst/engine/engine";
import { FONTS, fontsFor, missingCharacters } from "../src/documents/modes/typst/engine/fonts";
import { createTypstEngine } from "../src/documents/modes/typst/engine/typst";
import type { WorkerRequest, WorkerResponse } from "../src/documents/modes/typst/engine/worker";
import { createPageDrawer, nearest } from "../src/documents/modes/typst/pages";

/** What the canvas told the source editor to mark last; Monaco itself does not run here. */
let shownMarks: readonly SourceMark[] = [];
vi.mock("../src/documents/modes/source/SourceEditor", () => ({
	SourceEditor: ({ marks }: { marks: readonly SourceMark[] }) => {
		shownMarks = marks;
		return null;
	},
}));
vi.mock("../src/documents/modes/typst/Preview", () => ({ Preview: () => null }));

const web = path.resolve(import.meta.dirname, "..");
const engineDirectory = path.join(web, "src/documents/modes/typst/engine");

/** Handles requests in order, like the real one, and stops at a kind of request that the test holds back. */
class FakeWorker {
	static all: FakeWorker[] = [];
	static hold = new Set<WorkerRequest["op"]>();
	seen: WorkerRequest[] = [];
	queue: WorkerRequest[] = [];
	alive = true;
	onmessage: ((event: { data: WorkerResponse }) => void) | null = null;
	onerror: ((event: { message: string }) => void) | null = null;
	constructor() {
		FakeWorker.all.push(this);
	}
	postMessage(request: WorkerRequest) {
		this.seen.push(request);
		this.queue.push(request);
		queueMicrotask(() => this.work());
	}
	work() {
		while (this.alive && this.queue[0] && !FakeWorker.hold.has(this.queue[0].op)) this.answer();
	}
	answer() {
		const request = this.queue.shift()!;
		const value =
			request.op === "compile" ? { ok: true, pages: [], diagnostics: [], milliseconds: 1 } : request.op === "svg" ? new Uint8Array() : null;
		this.onmessage?.({ data: { id: request.id, value } });
	}
	drawn = () => this.seen.flatMap((request) => (request.op === "svg" ? [request.page] : []));
	/** Compiles and images, in the order they came. */
	order = () =>
		this.seen.flatMap<number | string>((request) => (request.op === "svg" ? [request.page] : request.op === "compile" ? ["compile"] : []));
	terminate() {
		this.alive = false;
	}
}
const release = (op: WorkerRequest["op"]) => {
	FakeWorker.hold.delete(op);
	for (const worker of FakeWorker.all) worker.work();
};
const engineOf = (limit?: number) => createTypstEngine(() => new FakeWorker() as unknown as Worker, limit);
const input = (text: string): EngineInput => ({ main: "main.typ", files: [{ path: "main.typ", content: { text } }] });
/** The outcome so far: undefined while the promise is open. */
const watch = (promise: Promise<EngineResult | null>) => {
	const state: { result?: string } = {};
	promise.then(
		() => (state.result = "done"),
		(error: Error) => (state.result = error.message),
	);
	return state;
};
const never = new AbortController().signal;

describe("the Typst engine's client", () => {
	beforeEach(() => {
		FakeWorker.all = [];
		FakeWorker.hold.clear();
		vi.useFakeTimers();
	});
	afterEach(() => vi.useRealTimers());
	const settle = () => vi.advanceTimersByTimeAsync(1);

	it("limits the first compile, and the first after a timeout", async () => {
		FakeWorker.hold.add("compile");
		const engine = engineOf(1_000);
		for (const count of [1, 2]) {
			const compile = watch(engine.compile(input("endless")));
			await vi.advanceTimersByTimeAsync(990);
			expect(compile.result).toBeUndefined();
			await vi.advanceTimersByTimeAsync(20);
			expect(compile.result).toMatch(/longer than 1 seconds .* you can try again/);
			expect(FakeWorker.all.map((worker) => worker.alive)).toEqual(Array(count).fill(false));
		}
		FakeWorker.hold.clear();
		expect((await engine.compile(input("good")))?.ok).toBe(true);
	});
	it("does not count downloads against the limit", async () => {
		FakeWorker.hold = new Set(["font", "compile"]);
		const engine = engineOf(1_000);
		const compile = watch(engine.compile(input("slow connection")));
		await vi.advanceTimersByTimeAsync(60_000);
		expect(compile.result).toBeUndefined();
		release("font");
		await vi.advanceTimersByTimeAsync(990);
		expect(compile.result).toBeUndefined();
		await vi.advanceTimersByTimeAsync(20);
		expect(compile.result).toContain("longer than 1 seconds");
	});
	it("does not count the download of fonts that a later edit needs", async () => {
		const engine = engineOf(1_000);
		await engine.compile(input("a"));
		await settle();
		FakeWorker.hold.add("font");
		const compile = watch(engine.compile(input("中文")));
		await vi.advanceTimersByTimeAsync(60_000);
		expect(compile.result).toBeUndefined();
		release("font");
		await settle();
		expect(compile.result).toBe("done");
	});

	it("never sends an image that is not wanted any more", async () => {
		const engine = engineOf();
		await engine.compile(input("a"));
		await settle();
		FakeWorker.hold.add("svg");
		const unwanted = new AbortController();
		const images = [engine.pageImage(0, never), engine.pageImage(1, unwanted.signal), engine.pageImage(2, never)];
		unwanted.abort();
		expect(await images[1]).toBeNull();
		release("svg");
		expect(await images[0]).toBeInstanceOf(Blob);
		expect(await images[2]).toBeInstanceOf(Blob);
		expect(FakeWorker.all[0]!.drawn()).toEqual([0, 2]);
	});
	it("compiles new input before images that wait", async () => {
		const engine = engineOf();
		await engine.compile(input("a"));
		await settle();
		FakeWorker.hold.add("svg");
		const images = [0, 1, 2].map((page) => engine.pageImage(page, never));
		const compile = engine.compile(input("b"));
		release("svg");
		await compile;
		await settle();
		await Promise.all(images);
		expect(FakeWorker.all[0]!.order()).toEqual(["compile", 0, "compile", 1, 2]);
	});
	it("starts at once when idle, and then keeps only the newest input", async () => {
		const engine = engineOf();
		await engine.compile(input("0"));
		const worker = FakeWorker.all[0]!;
		FakeWorker.hold.add("compile");
		const [one, two, three] = [engine.compile(input("1")), engine.compile(input("2")), engine.compile(input("3"))];
		expect(worker.order()).toEqual(["compile", "compile"]);
		expect(await two).toBeNull();
		release("compile");
		await settle();
		expect((await one)?.ok).toBe(true);
		expect((await three)?.ok).toBe(true);
		expect(worker.seen.flatMap((request) => (request.op === "source" ? [request.text] : []))).toEqual(["0", "1", "3"]);
	});
	it("draws each layout even when the next input waits already", async () => {
		const engine = engineOf();
		FakeWorker.hold.add("compile");
		const image = engine.compile(input("a")).then(() => engine.pageImage(0, never));
		const next = engine.compile(input("b"));
		await settle();
		release("compile");
		await settle();
		expect(await image).toBeInstanceOf(Blob);
		await next;
		expect(FakeWorker.all[0]!.order()).toEqual(["compile", 0, "compile"]);
	});
	it("does not start a worker for an image when the layout is gone", async () => {
		FakeWorker.hold.add("compile");
		const engine = engineOf(1_000);
		const compile = watch(engine.compile(input("endless")));
		const image = engine.pageImage(0, never);
		await vi.advanceTimersByTimeAsync(1_010);
		expect(compile.result).toContain("longer than");
		expect(await image).toBeNull();
		expect(FakeWorker.all).toHaveLength(1);
	});
});

describe("the files of the compiler", () => {
	const at = (name: string) => `https://pika.test/assets/${name}`;
	const [compiler, font, old] = [at("typst-new.wasm.gz"), at("font-a.otf"), at("typst-old.wasm.gz")];
	const good = () => new Response(new Uint8Array([1, 2, 3]));
	const network = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
	const disconnected = async () => Promise.reject(new TypeError("Failed to fetch"));
	/** A Cache API that holds its entries across `createDownloads`, as across two visits. */
	const browser = (entries = new Map<string, Response>()) => {
		const cache = {
			keys: async () => [...entries.keys()].map((url) => ({ url })),
			match: async (url: string) => entries.get(url)?.clone(),
			put: async (url: string, response: Response) => void entries.set(url, response),
			delete: async ({ url }: { url: string }) => entries.delete(url),
		};
		return { entries, cache, storage: { open: async () => cache as unknown as Cache } };
	};
	beforeEach(() => {
		network.mockReset().mockImplementation(async () => good());
		vi.stubGlobal("fetch", network);
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("are there without a connection once they were loaded and proved good", async () => {
		const { storage, entries } = browser();
		const { keep } = await createDownloads(storage, [compiler]).load(compiler, "Typst");
		expect([...entries.keys()]).toEqual([]);
		await keep();
		network.mockImplementation(disconnected);
		expect([...(await createDownloads(storage, [compiler]).load(compiler, "Typst")).bytes]).toEqual([1, 2, 3]);
		expect(network).toHaveBeenCalledTimes(1);
	});
	it("of an older build are removed, and those of this build stay", async () => {
		const { storage, entries } = browser(
			new Map([
				[old, good()],
				[font, good()],
				[compiler, good()],
			]),
		);
		await createDownloads(storage, [compiler, font]).load(font, "A font");
		expect([...entries.keys()]).toEqual([font, compiler]);
	});
	it("include every font that a document can ask for", () => {
		expect(FONTS).toEqual(expect.arrayContaining(fontsFor(["二〇二六 😀"])));
		expect(FONTS).toHaveLength(11);
	});
	it("load from the network when the browser keeps nothing or its cache fails", async () => {
		const full = browser();
		full.cache.put = async () => Promise.reject(new DOMException("full", "QuotaExceededError"));
		const unreadable = browser();
		unreadable.cache.match = async () => Promise.reject(new Error("broken"));
		const closed = { open: async () => Promise.reject(new DOMException("no", "SecurityError")) };
		for (const storage of [undefined, full.storage, unreadable.storage, closed]) {
			const { bytes, keep } = await createDownloads(storage, [compiler]).load(compiler, "Typst");
			await keep();
			expect([...bytes]).toEqual([1, 2, 3]);
		}
		expect(network).toHaveBeenCalledTimes(4);
	});
	it("load past a failure of the browser's own cache", async () => {
		network.mockImplementationOnce(disconnected);
		await createDownloads(undefined, []).load(compiler, "Typst");
		expect(network.mock.calls.map(([, init]) => init?.cache)).toEqual([undefined, "no-store"]);
	});
	it("are refused when the answer is an error or was cut off", async () => {
		const { storage, entries } = browser();
		network.mockImplementation(async () => new Response("gone", { status: 404 }));
		await expect(createDownloads(storage, [compiler]).load(compiler, "Typst")).rejects.toThrow(/\(404\)/);
		network.mockImplementation(async () => new Response(new Uint8Array(3), { headers: { "content-length": "9" } }));
		await expect(createDownloads(storage, [compiler]).load(compiler, "Typst")).rejects.toThrow(LoadError);
		expect(entries.size).toBe(0);
	});
	it("say in one sentence that a connection is needed", async () => {
		network.mockImplementation(disconnected);
		const failure = createDownloads(browser().storage, [compiler]).load(compiler, "Typst");
		await expect(failure).rejects.toThrow(LoadError);
		await expect(failure).rejects.toThrow(/^Typst could not be loaded and needs a connection once\.$/);
	});

	/** A controller whose engine fails once with `error`. */
	const failingOnce = async (error: Error) => {
		const doc = new Y.Doc();
		typstModule.initialize(doc, { title: "", source: "a" });
		const compile = vi
			.fn<TypesetEngine["compile"]>(async () => ({ ok: true, pages: [], diagnostics: [], milliseconds: 1 }))
			.mockRejectedValueOnce(error);
		const controller = new TypstController(
			{ doc, localOrigin: {} } as unknown as DocumentSession,
			() => ({ compile, outline: async () => [], dispose: () => {} }) as unknown as TypesetEngine,
		);
		const release = controller.use();
		await vi.waitFor(() => expect(controller.state.get()).toMatchObject({ phase: "failed", failure: error.message }));
		return { compile, controller, release };
	};
	it("are asked for again when the browser is back online", async () => {
		const { compile, controller, release } = await failingOnce(new LoadError("no connection"));
		window.dispatchEvent(new Event("online"));
		await vi.waitFor(() => expect(controller.state.get()).toMatchObject({ phase: "ready", failure: undefined }));
		window.dispatchEvent(new Event("online"));
		expect(compile).toHaveBeenCalledTimes(2);
		release();
	});
	it("are not asked for again after another failure, or once the document is closed", async () => {
		const other = await failingOnce(new Error("Typesetting took too long"));
		window.dispatchEvent(new Event("online"));
		expect(other.compile).toHaveBeenCalledTimes(1);
		other.release();
		const closed = await failingOnce(new LoadError("no connection"));
		closed.release();
		await vi.waitFor(() => expect(closed.controller.engine).toBeUndefined());
		window.dispatchEvent(new Event("online"));
		expect(closed.compile).toHaveBeenCalledTimes(1);
	});
	it("count as not loaded when the worker says so, or does not start", async () => {
		const outcome = async (answer: (worker: FakeWorker) => void) => {
			FakeWorker.all = [];
			FakeWorker.hold = new Set(["font"]);
			const result = engineOf()
				.compile(input("a"))
				.catch((error: unknown) => error);
			answer(FakeWorker.all[0]!);
			FakeWorker.hold.clear();
			return result;
		};
		expect(
			await outcome((worker) => worker.onmessage!({ data: { id: worker.seen[0]!.id, error: "x", fatal: true, load: true } })),
		).toBeInstanceOf(LoadError);
		expect(await outcome((worker) => worker.onerror!({ message: "" }))).toBeInstanceOf(LoadError);
		expect(await outcome((worker) => worker.onerror!({ message: "SyntaxError" }))).not.toBeInstanceOf(LoadError);
	});
});

describe("a comment in the source", () => {
	it("stays marked at its words after an edit elsewhere in the text", async () => {
		vi.stubGlobal("Worker", FakeWorker);
		const doc = new Y.Doc();
		typstModule.initialize(doc, { title: "", source: "Alpha. Changed.\n\nGamma sentence here." });
		const { text } = typstMain(doc)!;
		const from = text!.toString().indexOf("Gamma");
		const shell = {
			readOnly: false,
			changes: [],
			threads: [{ id: "thread", anchor: typstAnchor(typstMain(doc)!, from, from + 14), active: false }],
			bind: () => () => {},
			setSelection: () => {},
			layoutChanged: () => {},
			notify: () => {},
			askAgent: () => {},
		} as unknown as ModeShell;
		const session = { doc, localOrigin: {} } as unknown as DocumentSession;
		const view = render(createElement(TypstCanvas, { session, shell }));
		const marked = () => shownMarks.map((mark) => text!.toString().slice(mark.from, mark.to));
		expect(marked()).toEqual(["Gamma sentence"]);
		act(() => text!.delete(6, 9));
		expect(text!.toString()).toBe("Alpha.\n\nGamma sentence here.");
		expect(marked()).toEqual(["Gamma sentence"]);
		view.unmount();
		// The controller closes a moment after the last view stops using it; wait for that before the page goes away.
		await vi.waitFor(() => expect(typstControllerOf(session)?.engine).toBeUndefined());
		vi.unstubAllGlobals();
	});
});

describe("the images of the preview", () => {
	const setUp = () => {
		const requests: { signal: AbortSignal; resolve: (image: Blob | null) => void; reject: (error: Error) => void }[] = [];
		const shown: (Blob | undefined)[] = [];
		const failures: unknown[] = [];
		const page = { hash: "a" };
		const drawer = createPageDrawer({
			load: (signal) => new Promise((resolve, reject) => void requests.push({ signal, resolve, reject })),
			isCurrent: (hash) => page.hash === hash,
			show: (image) => shown.push(image),
			fail: (error) => failures.push(error),
		});
		const update = (hash: string, near = true) => {
			page.hash = hash;
			drawer.update(hash, near);
		};
		const answer = async (image: Blob | null | Error) => {
			if (image instanceof Error) requests.at(-1)!.reject(image);
			else requests.at(-1)!.resolve(image);
			await Promise.resolve();
			await Promise.resolve();
		};
		return { requests, shown, failures, page, drawer, update, answer };
	};
	const [one, two] = [new Blob(["1"]), new Blob(["2"])];

	it("draws a page again only when its hash changed, and keeps the old image until then", async () => {
		const { requests, shown, update, answer } = setUp();
		update("a");
		update("a");
		expect(requests).toHaveLength(1);
		await answer(one);
		update("a");
		expect(requests).toHaveLength(1);
		update("b");
		expect(requests).toHaveLength(2);
		expect(shown).toEqual([one]);
		await answer(two);
		expect(shown).toEqual([one, two]);
	});
	it("asks again when the request was dropped or failed, though the hash is the same", async () => {
		const { requests, shown, failures, update, answer } = setUp();
		update("a");
		await answer(null);
		update("a");
		expect(requests).toHaveLength(2);
		await answer(new Error("crashed"));
		expect(failures).toHaveLength(1);
		update("a");
		expect(requests).toHaveLength(3);
		await answer(one);
		expect(shown).toEqual([one]);
	});
	it("takes back a request for an old layout and ignores its answer", async () => {
		const { requests, shown, page, update, answer } = setUp();
		update("a");
		update("b");
		expect(requests[0]!.signal.aborted).toBe(true);
		requests[0]!.resolve(one);
		page.hash = "c";
		await answer(two);
		expect(shown).toEqual([]);
		update("c");
		expect(requests).toHaveLength(3);
	});
	it("goes back to the shown image when an edit is undone", async () => {
		const { requests, update, answer } = setUp();
		update("a");
		await answer(one);
		update("b");
		update("a");
		expect(requests).toHaveLength(2);
		expect(requests[1]!.signal.aborted).toBe(true);
	});
	it("releases the image of a page far away and draws it when it is near again", async () => {
		const { requests, shown, update, answer } = setUp();
		update("a");
		await answer(one);
		update("a", false);
		expect(shown).toEqual([one, undefined]);
		update("a", false);
		expect(shown).toHaveLength(2);
		update("a");
		await answer(two);
		expect(requests).toHaveLength(2);
		expect(shown).toEqual([one, undefined, two]);
	});
});

describe("the place the preview scrolls to", () => {
	const at = (top: number) => ({ top, bottom: top + 10 });
	const view = { top: 1_000, bottom: 1_500 };
	it("is the nearest one", () => {
		expect(nearest([at(0), at(1_200)], view)).toBe(1);
		expect(nearest([at(0), at(1_800), at(9_000)], view)).toBe(1);
		expect(nearest([at(700), at(1_900)], view)).toBe(0);
		expect(nearest([at(0), at(1_100), at(1_200)], view)).toBe(1);
		expect(nearest([], view)).toBe(-1);
	});
});

describe("Typst fonts", () => {
	const base = fontsFor([""]).length;
	const extra = (text: string) =>
		fontsFor([text])
			.slice(base)
			.map((url) => /NotoSerif\w+-\w+/.exec(url)![0]);
	const normal = ["NotoSerifSC-Regular", "NotoSerifSC-Bold"];
	const all = [...normal, "NotoSerifSCRare-Regular"];

	it("load for the words that Typst writes itself", () => {
		expect(extra('#set text(lang: "zh")\n#outline()')).toEqual(normal);
		expect(extra('#set text(lang: "zh", region: "TW")')).toEqual(all);
		expect(extra('#set text(font: "X", lang:"ja")')).toEqual(all);
		expect(extra('#set text(lang: "de")')).toEqual([]);
	});
	it("load the rare font for everything that only it has", () => {
		expect(extra("中文")).toEqual(normal);
		expect(extra("二〇二六")).toEqual(all);
		expect(extra("ページ")).toEqual(all);
		expect(extra("😀 한")).toEqual([]);
	});
	it("have a table that matches the font files", () => {
		execFileSync(process.execPath, [path.join(engineDirectory, "write-coverage.mjs"), "--check"], { stdio: "pipe" });
	});
});

describe("characters without a font", () => {
	const missing = (text: string) => missingCharacters(text, 99).map((item) => item.text);
	it("are found, each once and whole", () => {
		expect(missing("Ünïcode “q” – ∑ ∀ α Ж 中文 〇 ページ 喆 e\u0301 \u200b\ufeff\u00a0")).toEqual([]);
		expect(missing("a 😀 b 😀 한 ก")).toEqual(["😀", "한", "ก"]);
		expect(missing("👩‍💻 🇨🇳 👍🏽 1️⃣ 𠮟")).toEqual(["👩‍💻", "🇨🇳", "👍🏽", "1️⃣", "𠮟"]);
		expect(missingCharacters("ab 😀", 1)).toEqual([{ text: "😀", start: 3, end: 5 }]);
	});
	it("do not count in comments", () => {
		expect(missingCharacters("// 😀\n/* 한\n */ ก https://x.test/한", 9)).toEqual([
			{ text: "ก", start: 15, end: 16 },
			{ text: "한", start: 32, end: 33 },
		]);
	});
	it("become one warning that names up to five", () => {
		const file = (name: string, text: string) => ({ path: name, content: { text } });
		expect(missingProblems([file("a.typ", "fine 中文"), { path: "b.png", content: { id: "b", bytes: new Uint8Array() } }])).toEqual([]);
		const [one, ...more] = missingProblems([file("a.typ", "fine"), file("b.typ", "x 😀")]);
		expect(more).toEqual([]);
		expect(one).toMatchObject({ severity: "warning", place: { path: "b.typ", start: 2, end: 4 } });
		expect(one!.message).toBe("No font in pika has this character, so an empty box is shown for it: 😀");
		expect(missingProblems([file("a.typ", "가나다"), file("b.typ", "라마")])[0]!.message).toMatch(/for them: 가 나 다 라 마$/);
		expect(missingProblems([file("a.typ", "가나다라마바사")])[0]!.message).toMatch(/for them: 가 나 다 라 마 and others$/);
	});
});

describe("the served notices", () => {
	it("contain the notice of the bundled fonts", () => {
		const served = readFileSync(path.join(web, "public/licenses/typst-fonts.txt"), "utf8");
		expect(served).toBe(readFileSync(path.join(engineDirectory, "fonts/NOTICE"), "utf8"));
		expect(served).toContain("(c) 2017-2024 Adobe (http://www.adobe.com/).");
	});
});
