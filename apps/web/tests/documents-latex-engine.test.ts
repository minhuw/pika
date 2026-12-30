import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { addSourceFile, latexModule } from "@pika/docs-source";
import { DOCUMENT_LIMITS, type DocumentOutputReport, type DocumentOutputs } from "@pika/documents";
import { LATEX_LIMITS, type LatexCompileResult, type LatexDiagnostic, type LatexFile } from "@pika/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
	carryOffset,
	createLatexEngine,
	inputRevision,
	type LatexInput,
	type LatexProgress,
	type LatexStatus,
	type LatexTransport,
	lineRange,
} from "../src/documents/modes/latex/engine/latex";
import type { PdfReader, PdfResources } from "../src/documents/modes/latex/engine/pdf";
import { reportOf } from "../src/documents/modes/latex/engine/report";
import { packStored, unpackStored } from "../src/documents/modes/latex/engine/stored";

const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const utf8 = (text: string) => new TextEncoder().encode(text);

/** A machine that keeps files, asks for missing ones, and "compiles" the main file into a PDF with the same bytes. */
class Machine implements LatexTransport {
	machine = { id: "m1", name: "Studio" };
	blobs = new Map<string, Uint8Array>();
	outputs = new Map<string, Uint8Array>();
	calls: string[] = [];
	/** Says that a result after one pass is provisional. */
	provisional = false;
	diagnostics: LatexDiagnostic[] = [];
	listeners = new Set<(progress: LatexProgress) => void>();
	parts = new Map<string, Uint8Array[]>();
	synctex: Uint8Array | undefined;
	/** Holds compilations back until `release()`. */
	gate: Promise<void> | undefined;
	release = () => {};
	answer: ((files: LatexFile[], quick: boolean) => LatexCompileResult | undefined) | undefined;
	/** The same for uploads. */
	putGate: Promise<void> | undefined;
	hold() {
		this.gate = new Promise((resolve) => (this.release = resolve));
	}
	onProgress = (listener: (progress: LatexProgress) => void) => {
		this.listeners.add(listener);
		return () => void this.listeners.delete(listener);
	};
	request = (async (type: string, params: Record<string, never>) => {
		this.calls.push(type);
		if (type === "latex.status") return { state: "ready", engine: "Tectonic test" };
		if (type === "latex.put") {
			await this.putGate;
			const { hash, size, offset, data } = params as unknown as { hash: string; size: number; offset: number; data: string };
			const parts = offset === 0 ? [] : this.parts.get(hash)!;
			this.parts.set(hash, parts);
			expect(parts.reduce((sum, part) => sum + part.length, 0)).toBe(offset);
			parts.push(new Uint8Array(Buffer.from(data, "base64url")));
			const whole = new Uint8Array(Buffer.concat(parts));
			if (whole.length === size) {
				expect(sha(whole)).toBe(hash);
				this.blobs.set(hash, whole);
			}
			return { received: whole.length };
		}
		if (type === "latex.read") {
			const { hash, offset } = params as unknown as { hash: string; offset: number };
			const bytes = this.outputs.get(hash);
			if (!bytes) throw Object.assign(new Error("replaced"), { code: "not_found" });
			const end = offset + LATEX_LIMITS.chunkBytes;
			return { data: Buffer.from(bytes.subarray(offset, end)).toString("base64url"), eof: end >= bytes.length };
		}
		const { main, files, quick = false } = params as unknown as { main: string; files: LatexFile[]; quick?: boolean };
		const hashes = files.map((file) => file.hash).filter((hash) => !this.blobs.has(hash));
		if (hashes.length > 0) return { state: "missing", hashes };
		await this.gate;
		const special = this.answer?.(files, quick);
		if (special) return special;
		const source = this.blobs.get(files.find((file) => file.path === main)!.hash)!;
		const provisional = this.provisional && quick;
		const pdf = provisional ? utf8(`${new TextDecoder().decode(source)} after one pass`) : source;
		const store = (bytes: Uint8Array) => {
			this.outputs.set(sha(bytes), bytes);
			return { hash: sha(bytes), size: bytes.length };
		};
		return {
			state: "done",
			ok: true,
			milliseconds: 5,
			diagnostics: this.diagnostics,
			log: "",
			pdf: store(pdf),
			...(this.synctex && { synctex: store(this.synctex) }),
			...(provisional && { provisional }),
		};
	}) as LatexTransport["request"];
}

/** Stands in for pdf.js: a PDF is a text, with one page whose hash is that text. */
function fakeReader() {
	const seen: { closed: boolean; resources: PdfResources }[] = [];
	const reader: PdfReader = {
		async open(bytes, resources) {
			const entry = { closed: false, resources };
			seen.push(entry);
			const text = new TextDecoder().decode(bytes);
			return {
				pages: [{ width: 612, height: 792, hash: text }],
				draw: async (_page, _signal, pixelsPerPoint) => new Blob([`${text}@${pixelsPerPoint}`]),
				link: async (_page, x) => (x === 1 ? { kind: "url", url: "https://a.example" } : null),
				close: () => void (entry.closed = true),
			};
		},
		dispose: () => {},
	};
	return { reader, seen };
}

function outputsOf(stored?: Uint8Array) {
	const reports: DocumentOutputReport[] = [];
	const saves: Uint8Array[] = [];
	const outputs: DocumentOutputs = {
		report: async (report) => void reports.push(report),
		save: async (bytes) => void saves.push(bytes),
		load: async () => stored,
	};
	return { outputs, reports, saves };
}

function setup({ stored, transport = new Machine() }: { stored?: Uint8Array; transport?: Machine | null } = {}) {
	const statuses: LatexStatus[] = [];
	const previews: string[][] = [];
	const { reader, seen } = fakeReader();
	const files = outputsOf(stored);
	const connection: { now: Machine | undefined } = { now: transport ?? undefined };
	const engine = createLatexEngine(
		{
			documentId: "doc",
			transport: () => connection.now,
			outputs: files.outputs,
			onStatus: (status) => statuses.push(status),
			onPreview: (pages) => previews.push(pages.map((page) => page.hash)),
		},
		reader,
	);
	return { engine, statuses, previews, seen, connection, machine: transport ?? new Machine(), ...files };
}
const inputOf = (text: string, more: LatexInput["files"] = []): LatexInput => ({
	main: "main.tex",
	files: [{ path: "main.tex", content: { text } }, ...more],
});
const asset = (path: string, bytes: Uint8Array): LatexInput["files"][number] => ({ path, content: { id: sha(bytes), bytes } });
const storedOf = (text: string, revision: string) =>
	packStored({ revision, at: 7, engine: "Tectonic test", pdf: utf8(text), synctex: undefined })!;
const fixture = (name: string) => readFileSync(path.join(import.meta.dirname, "documents-latex-fixtures", name));
const never = new AbortController().signal;

describe("the LaTeX engine", () => {
	afterEach(() => vi.restoreAllMocks());

	it("sends only what the machine lacks, in pieces, and reads the PDF back", async () => {
		const { engine, machine, statuses, reports } = setup();
		const figure = new Uint8Array(LATEX_LIMITS.chunkBytes * 2 + 5).map((_, i) => i % 251);
		const text = `\\section{A}${"x".repeat(LATEX_LIMITS.chunkBytes * 4)}`;
		const input = inputOf(text, [asset("plot.pdf", figure), { path: "empty.sty", content: { text: "" } }]);
		const result = await engine.compile(input);
		expect(result).toMatchObject({ ok: true, milliseconds: 5, pages: [{ hash: text }] });
		expect(machine.calls.filter((call) => call === "latex.put")).toHaveLength(5 + 3 + 1);
		expect(statuses.some((status) => status.phase === "sending" && status.name === "plot.pdf")).toBe(true);
		expect(statuses.at(-1)).toMatchObject({ phase: "idle", stale: false, machine: { id: "m1" } });
		expect(new TextDecoder().decode(await (await engine.pdf()).arrayBuffer())).toBe(text);
		expect(await engine.outline("main.tex")).toMatchObject([{ title: "A", level: 1 }]);
		machine.calls.length = 0;
		await engine.compile({ ...input, files: [{ path: "main.tex", content: { text: "new" } }, ...input.files.slice(1)] });
		// The machine need not say that the changed file is missing.
		expect(machine.calls).toEqual(["latex.put", "latex.compile", "latex.read"]);
		expect(reports.map((report) => report.ok)).toEqual([true, true]);
	});

	it("names the revision as the document type does", async () => {
		const doc = new Y.Doc();
		latexModule.initialize(doc, { title: "T", source: "main" });
		addSourceFile(doc, "Zeta.tex", "z");
		addSourceFile(doc, "a.pdf", { id: "a".repeat(64), mimeType: "application/pdf", size: 1 });
		const files = [
			asset("a.pdf", utf8("")),
			{ path: "main.tex", content: { text: "main" } },
			{ path: "Zeta.tex", content: { text: "z" } },
		] as const;
		expect(
			inputRevision({ main: "main.tex", files: [{ path: "a.pdf", content: { id: "a".repeat(64), bytes: utf8("") } }, ...files.slice(1)] }),
		).toBe(latexModule.outputRevision!(doc));
	});

	it("answers null when newer input or another window took over", async () => {
		const { engine, machine, reports } = setup();
		machine.hold();
		const first = engine.compile(inputOf("one"));
		await vi.waitFor(() => expect(machine.calls.at(-1)).toBe("latex.compile"));
		const second = engine.compile(inputOf("two"));
		expect(await first).toBeNull();
		machine.release();
		expect((await second)?.pages[0]?.hash).toBe("two");
		await vi.waitFor(() => expect(reports).toHaveLength(1));
		machine.answer = () => ({ state: "superseded" });
		expect(await engine.compile(inputOf("three"))).toBeNull();
	});

	it("retries when an overlapping earlier request of the same engine arrives late and supersedes the newest one", async () => {
		const { engine, machine } = setup();
		// Warm blobs so both overlapping compile calls reach latex.compile right away.
		await engine.compile(inputOf("zero"));
		let compileIndex = 0;
		let finishFirst!: (result: LatexCompileResult) => void;
		let finishSecond!: (result: LatexCompileResult) => void;
		const baseRequest = machine.request;
		machine.request = (async (type: string, params: Record<string, never>) => {
			if (type !== "latex.compile") return baseRequest(type as never, params as never);
			compileIndex++;
			if (compileIndex === 1) {
				// First overlapping request ("old"): stays pending until after "new" arrives, then supersedes "new" out of order.
				return await new Promise<LatexCompileResult>((resolve) => {
					finishFirst = resolve;
				});
			}
			if (compileIndex === 2) {
				// Second request ("new"): arrives first, then gets superseded when "old" reaches the node late.
				return await new Promise<LatexCompileResult>((resolve) => {
					finishSecond = resolve;
				});
			}
			// Retry of "new": supersedes "old" and returns the newest PDF.
			finishFirst?.({ state: "superseded" });
			return baseRequest(type as never, params as never);
		}) as LatexTransport["request"];

		// Pre-seed blobs for "old" and "new" so neither waits on missing hashes.
		machine.blobs.set(sha("old"), utf8("old"));
		machine.blobs.set(sha("new"), utf8("new"));
		const first = engine.compile(inputOf("old"));
		await vi.waitFor(() => expect(compileIndex).toBe(1));
		const second = engine.compile(inputOf("new"));
		await vi.waitFor(() => expect(compileIndex).toBe(2));
		// Simulate "old" reaching the node after "new" and superseding "new".
		finishSecond({ state: "superseded" });
		expect(await first).toBeNull();
		const newest = await second;
		expect(newest?.ok).toBe(true);
		expect(newest?.pages[0]?.hash).toBe("new");
	});

	it("retries folder compiles when an overlapping earlier request arrives late and supersedes the newest one", async () => {
		const machine = new Machine();
		const reader = fakeReader();
		let overlays: { path: string; text: string }[] = [{ path: "main.tex", text: "zero" }];
		const engine = createLatexEngine(
			{
				documentId: "doc-folder",
				folder: {
					compileId: "doc-folder",
					root: "/repo",
					dirty: { get: () => false, subscribe: () => () => {} } as never,
					overlays: () => ({ overlays, warnings: [] }),
					hasUnsavedOverlays: () => false,
					folderWarnings: () => [],
				},
				transport: () => machine,
				onStatus: () => {},
				onPreview: () => {},
			},
			reader.reader,
		);
		let compileIndex = 0;
		let finishFirst!: (result: LatexCompileResult) => void;
		let finishSecond!: (result: LatexCompileResult) => void;
		const baseRequest = machine.request;
		machine.request = (async (type: string, params: Record<string, never>) => {
			if (type !== "latex.compileFolder") return baseRequest(type as never, params as never);
			compileIndex++;
			const sent = (params as unknown as { overlays?: { path: string; text: string }[] }).overlays?.[0]?.text ?? "disk";
			if (compileIndex === 1) {
				return await new Promise<LatexCompileResult>((resolve) => {
					finishFirst = resolve;
				});
			}
			if (compileIndex === 2) {
				return await new Promise<LatexCompileResult>((resolve) => {
					finishSecond = resolve;
				});
			}
			finishFirst?.({ state: "superseded" });
			const bytes = utf8(sent);
			const hash = sha(bytes);
			machine.outputs.set(hash, bytes);
			return { state: "done", ok: true, milliseconds: 5, diagnostics: [], log: "", pdf: { hash, size: bytes.length } };
		}) as LatexTransport["request"];

		overlays = [{ path: "main.tex", text: "old" }];
		const first = engine.compile(inputOf("old"));
		await vi.waitFor(() => expect(compileIndex).toBe(1));
		overlays = [{ path: "main.tex", text: "new" }];
		const second = engine.compile(inputOf("new"));
		await vi.waitFor(() => expect(compileIndex).toBe(2));
		finishSecond({ state: "superseded" });
		expect(await first).toBeNull();
		const newest = await second;
		expect(newest?.ok).toBe(true);
		expect(newest?.pages[0]?.hash).toBe("new");
		engine.dispose();
	});

	it("sends a file once when two compilations need it", async () => {
		const { engine, machine } = setup();
		const figure = asset("a.png", new Uint8Array(LATEX_LIMITS.chunkBytes * 3));
		let release = () => {};
		machine.putGate = new Promise((resolve) => (release = resolve));
		// The figure is asked for first.
		const inputWith = (text: string) => ({ main: "main.tex", files: [figure, ...inputOf(text).files] });
		const first = engine.compile(inputWith("one"));
		await vi.waitFor(() => expect(machine.calls).toContain("latex.put"));
		const second = engine.compile(inputWith("two"));
		await vi.waitFor(() => expect(machine.calls.filter((call) => call === "latex.compile")).toHaveLength(2));
		release();
		expect((await second)?.pages[0]?.hash).toBe("two");
		expect(await first).toBeNull();
		// Three pieces of the figure, and "two".
		expect(machine.calls.filter((call) => call === "latex.put")).toHaveLength(4);
	});

	it("keeps the last good pages after an error, and places the problem", async () => {
		const { engine, machine, statuses, reports, seen } = setup();
		await engine.compile(inputOf("good"));
		machine.answer = () => ({
			state: "done",
			ok: false,
			milliseconds: 1,
			log: "",
			diagnostics: [{ severity: "error", message: "Undefined", hints: ["h"], file: "main.tex", line: 2 }],
		});
		const result = await engine.compile(inputOf("a\n  \\nope  \nb"));
		expect(result).toMatchObject({
			ok: false,
			pages: [],
			diagnostics: [{ message: "Undefined", place: { path: "main.tex", start: 4, end: 9 } }],
		});
		expect(statuses.at(-1)).toMatchObject({ phase: "idle", stale: true });
		expect(seen.map((entry) => entry.closed)).toEqual([false]);
		expect(await (await engine.pageImage(0, never, 3))!.text()).toBe("good@3");
		await vi.waitFor(() =>
			expect(reports.at(-1)).toMatchObject({ ok: false, engine: "Tectonic test", problems: [{ address: "main.tex:2" }] }),
		);
	});

	it("sends again what the machine lost meanwhile", async () => {
		const { engine, machine } = setup();
		const figure = asset("a.png", utf8("1"));
		await engine.compile(inputOf("a", [figure]));
		machine.blobs.clear();
		machine.calls.length = 0;
		expect(await engine.compile(inputOf("b", [figure]))).toMatchObject({ ok: true, pages: [{ hash: "b" }] });
		expect(machine.calls.slice(0, 4)).toEqual(["latex.put", "latex.compile", "latex.put", "latex.compile"]);
	});

	it("takes single passes until one is final", async () => {
		const { engine, machine, previews, reports } = setup();
		await engine.compile(inputOf("a"));
		const asked: boolean[] = [];
		machine.provisional = true;
		machine.answer = (_, quick) => {
			asked.push(quick);
			machine.provisional = asked.length < 2;
			return undefined;
		};
		expect(await engine.compile(inputOf("b"))).toMatchObject({ ok: true, pages: [{ hash: "b" }] });
		expect(asked).toEqual([true, true]);
		expect(previews).toEqual([["b after one pass"]]);
		await vi.waitFor(() => expect(reports).toHaveLength(2));
	});

	it("shows the pages after single passes that never end, and stores only the complete result", async () => {
		const { engine, machine, statuses, previews, reports, saves } = setup();
		await engine.compile(inputOf("a"));
		expect(previews).toEqual([]);
		machine.provisional = true;
		machine.answer = (_, quick) => {
			if (!quick) expect([previews, statuses.at(-1)?.phase, reports.length]).toEqual([Array(3).fill(["b after one pass"]), "compiling", 1]);
			return undefined;
		};
		expect(await engine.compile(inputOf("b"))).toMatchObject({ ok: true, pages: [{ hash: "b" }] });
		expect(previews).toHaveLength(3);
		await vi.waitFor(() => expect(reports).toHaveLength(2));
		engine.dispose();
		for (const bytes of saves) expect(new TextDecoder().decode(unpackStored(bytes).pdf)).not.toContain("one pass");
		expect(saves.length).toBeGreaterThan(0);
	});

	it("drops the second step for newer input, and does not call pages after one pass current", async () => {
		const { engine, machine, statuses, previews, connection, reports } = setup();
		await engine.compile(inputOf("a"));
		machine.provisional = true;
		// The complete compilation waits at the machine.
		machine.answer = () => void machine.hold();
		const first = engine.compile(inputOf("b"));
		await vi.waitFor(() => expect(previews).toHaveLength(1));
		machine.provisional = false;
		const second = engine.compile(inputOf("c"));
		expect(await first).toBeNull();
		machine.answer = undefined;
		machine.release();
		expect(await second).toMatchObject({ pages: [{ hash: "c" }] });
		await vi.waitFor(() => expect(reports).toHaveLength(2));

		machine.provisional = true;
		machine.answer = (_, quick) => {
			if (quick) return undefined;
			connection.now = undefined;
			throw new Error("channel closed");
		};
		await expect(engine.compile(inputOf("d"))).rejects.toThrow(/connection/);
		expect(statuses.at(-1)).toMatchObject({ phase: "offline", stale: true });
	});

	it("tells what the machine does, for this document only", async () => {
		const { engine, machine, statuses } = setup();
		machine.hold();
		const result = engine.compile(inputOf("x"));
		await vi.waitFor(() => expect(machine.calls.filter((call) => call === "latex.compile")).toHaveLength(2));
		const say = (progress: LatexProgress) => {
			for (const listener of machine.listeners) listener(progress);
		};
		say({ document: "other", step: "fetch", name: "no.sty" });
		say({ document: "doc", step: "packages", done: 1, total: 9 });
		say({ document: "doc", step: "fetch", name: "tikz.sty", done: 2 });
		expect(statuses.slice(-2)).toMatchObject([
			{ phase: "installing", step: "packages", done: 1, total: 9 },
			{ phase: "fetching", name: "tikz.sty", done: 2 },
		]);
		machine.release();
		await result;
		expect(machine.listeners.size).toBe(0);
	});

	it("shows the stored output without a machine, and until the first compilation", async () => {
		const revision = inputRevision(inputOf("old"));
		const offline = setup({ stored: storedOf("old", revision), transport: null });
		expect(await offline.engine.compile(inputOf("newer"))).toMatchObject({ ok: true, pages: [{ hash: "old" }] });
		expect(offline.statuses.at(-1)).toEqual({ phase: "offline", stale: true, savedAt: 7 });
		await offline.engine.compile(inputOf("old"));
		expect(offline.statuses.at(-1)).toMatchObject({ phase: "offline", stale: false });
		offline.connection.now = offline.machine;
		expect((await offline.engine.compile(inputOf("newer")))?.pages[0]?.hash).toBe("newer");

		const online = setup({ stored: storedOf("old", revision) });
		online.machine.hold();
		const compiling = online.engine.compile(inputOf("old"));
		expect((await online.engine.loadStored())?.pages[0]?.hash).toBe("old");
		online.machine.release();
		await compiling;
		expect(await online.engine.loadStored()).toBeNull();
		// The same content was stored already.
		expect(online.saves).toHaveLength(0);

		const nothing = setup({ transport: null });
		expect(await nothing.engine.compile(inputOf("x"))).toEqual({ ok: false, pages: [], diagnostics: [], milliseconds: 0 });
		await expect(nothing.engine.pdf()).rejects.toThrow(/no PDF yet/);
	});

	it("fails with clear words", async () => {
		const lost = setup();
		lost.machine.hold();
		const waiting = lost.engine.compile(inputOf("x"));
		await vi.waitFor(() => expect(lost.machine.calls.filter((call) => call === "latex.compile")).toHaveLength(2));
		lost.connection.now = undefined;
		lost.machine.answer = () => {
			throw new Error("channel closed");
		};
		lost.machine.release();
		await expect(waiting).rejects.toThrow(/connection to Studio was lost/);
		expect(lost.statuses.at(-1)?.phase).toBe("offline");

		const forgot = setup();
		forgot.machine.answer = () => ({
			state: "done",
			ok: true,
			milliseconds: 1,
			diagnostics: [],
			log: "",
			pdf: { hash: "f".repeat(64), size: 9 },
		});
		await expect(forgot.engine.compile(inputOf("x"))).rejects.toThrow(/Studio no longer has the output/);

		const amnesia = setup();
		amnesia.machine.answer = (files) => ({ state: "missing", hashes: [files[0]!.hash] });
		await expect(amnesia.engine.compile(inputOf("x"))).rejects.toThrow(/again and again/);
	});

	it("finds places in what was compiled, and prefers links", async () => {
		const { engine, machine } = setup();
		machine.synctex = new Uint8Array(fixture("main.synctex.gz"));
		const text = fixture("main.tex").toString();
		await engine.compile(inputOf(text, [{ path: "parts/method.tex", content: { text: fixture("parts/method.tex").toString() } }]));
		const start = text.indexOf("it is broken");
		const [rect] = await engine.locate({ path: "main.tex", start, end: start + 5 }, 9);
		const hit = await engine.hit(rect!.page, rect!.x + 5, rect!.y + 3);
		expect(hit).toEqual({ kind: "source", place: { path: "main.tex", ...lineRange(text, text.slice(0, start).split("\n").length) } });
		expect(await engine.hit(0, 1, 1)).toEqual({ kind: "url", url: "https://a.example" });
	});
	it("finds places in older pages while the newest source has an error", async () => {
		const { engine, machine } = setup();
		const text = fixture("main.tex").toString("utf8");
		machine.synctex = new Uint8Array(fixture("main.synctex.gz"));
		await engine.compile(inputOf(text));
		const word = "The first paragraph";
		const start = text.indexOf(word);
		const [before] = await engine.locate({ path: "main.tex", start, end: start }, 9);
		machine.answer = () => ({ state: "done", ok: false, milliseconds: 1, diagnostics: [], log: "" });
		const edited = text.replace("\\begin{document}", "\\begin{document}\nMany\nnew\nlines\n\\wrong");
		await engine.compile(inputOf(edited));
		const moved = edited.indexOf(word);
		expect((await engine.locate({ path: "main.tex", start: moved, end: moved }, 9))[0]).toEqual(before);
		const hit = await engine.hit(before!.page, before!.x + 5, before!.y + 3);
		expect(hit).toMatchObject({ kind: "source", place: { start: moved } });
	});
	it("carries offsets over an edit", () => {
		expect([0, 3, 4, 7].map((offset) => carryOffset("abc def", "abc XYZdef", offset))).toEqual([0, 3, 4, 10]);
		expect([5, 6, 10].map((offset) => carryOffset("abc XYZdef", "abc def", offset))).toEqual([4, 4, 7]);
	});

	it("tells the reader which figures and fonts a page can show", async () => {
		const { engine, seen } = setup();
		await engine.compile(inputOf("x", [asset("a.png", utf8("1")), asset("b.otf", utf8("2"))]));
		expect(seen[0]!.resources).toEqual({ figures: `a.png:${sha("1")}`, fonts: `b.otf:${sha("2")}` });
	});

	it("ends quietly when the document closes", async () => {
		const { engine, machine, statuses } = setup();
		machine.hold();
		const result = engine.compile(inputOf("x"));
		engine.dispose();
		const count = statuses.length;
		expect(await result).toBeNull();
		machine.release();
		await expect(engine.compile(inputOf("y"))).rejects.toThrow(/closed/);
		expect(statuses).toHaveLength(count);
	});

	it("reports Updating references on provisional follow-up passes, skips provisional synctex, coalesces duplicate in-flight compiles, and supports cancel()", async () => {
		const { engine, machine, statuses, previews } = setup();
		await engine.compile(inputOf("a"));
		const readsBeforeB = machine.calls.filter((c) => c === "latex.read").length;
		machine.synctex = utf8("synctex-data");
		machine.provisional = true;
		let pass = 0;
		const seenReadCallsBeforeSettle: number[] = [];
		machine.answer = () => {
			pass++;
			if (pass === 2) {
				// While pass 2 runs, status must say step: "references" (Updating references…)
				expect(statuses.at(-1)).toMatchObject({ phase: "compiling", step: "references" });
				seenReadCallsBeforeSettle.push(machine.calls.filter((c) => c === "latex.read").length - readsBeforeB);
				machine.provisional = false;
			}
			return undefined;
		};
		const res = await engine.compile(inputOf("b"));
		expect(res?.ok).toBe(true);
		expect(previews).toEqual([["b after one pass"]]);
		// Provisional pass read ONLY pdf (1 read), settled pass read pdf + synctex (2 more reads = 3 total).
		expect(seenReadCallsBeforeSettle).toEqual([1]);
		expect(machine.calls.filter((c) => c === "latex.read").length - readsBeforeB).toBe(3);

		// Duplicate in-flight compile of identical input coalesces instead of aborting/restarting.
		machine.answer = undefined;
		const beforeCount = machine.calls.filter((c) => c === "latex.compile").length;
		machine.hold();
		const p1 = engine.compile(inputOf("same"));
		const p2 = engine.compile(inputOf("same"));
		expect(p2).toBe(p1);
		machine.release();
		expect(await p1).toMatchObject({ ok: true });
		expect(machine.calls.filter((c) => c === "latex.compile").length).toBe(beforeCount + 1);

		// cancel() resolves an in-flight compile to null immediately.
		machine.hold();
		const cancelled = engine.compile(inputOf("stale"));
		engine.cancel?.();
		expect(await cancelled).toBeNull();
		machine.release();
	});
});

describe("storing the output", () => {
	beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }));
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});
	const text = (bytes: Uint8Array | undefined) => new TextDecoder().decode(unpackStored(bytes!).pdf);

	it("saves at once, then every 20 seconds while typing goes on, then after a pause, and when closing", async () => {
		const { engine, saves } = setup();
		await engine.compile(inputOf("0"));
		expect(saves.map(text)).toEqual(["0"]);
		for (let i = 1; i <= 24; i++) {
			await vi.advanceTimersByTimeAsync(1_000);
			await engine.compile(inputOf(String(i)));
		}
		expect(saves).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(saves).toHaveLength(3);
		expect(text(saves[2])).toBe("24");
		await engine.compile(inputOf("last"));
		expect(saves).toHaveLength(3);
		engine.dispose();
		expect(text(saves[3])).toBe("last");
	});

	it("says when the PDF is too large or cannot be stored", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const failing = setup();
		failing.outputs.save = async () => {
			throw new Error("no room");
		};
		await failing.engine.compile(inputOf("x"));
		await vi.advanceTimersByTimeAsync(1);
		expect(failing.statuses.at(-1)?.saveProblem).toMatch(/no room/);
		expect(errors).toHaveBeenCalled();
		expect(
			packStored({ revision: "r", at: 1, engine: "e", pdf: new Uint8Array(DOCUMENT_LIMITS.outputBytes), synctex: undefined }),
		).toBeNull();
	});

	it("reads back what it packed, and rejects damaged bytes", () => {
		const output = { revision: "r", at: 5, engine: "e", pdf: utf8("pdf"), synctex: utf8("sync") };
		const bytes = packStored(output)!;
		expect(new DataView(bytes.buffer).getUint32(0)).toBe(bytes.length - 4 - 7);
		const back = unpackStored(bytes);
		expect([back.revision, back.at, back.engine, new TextDecoder().decode(back.pdf), new TextDecoder().decode(back.synctex)]).toEqual([
			"r",
			5,
			"e",
			"pdf",
			"sync",
		]);
		for (const damaged of [new Uint8Array(2), bytes.subarray(0, 20), new Uint8Array(40).fill(255), bytes.subarray(0, bytes.length - 6)])
			expect(() => unpackStored(damaged)).toThrow(/cannot be read/);
	});

	it("bounds the report", () => {
		const many = Array.from(
			{ length: 100 },
			(_, i): LatexDiagnostic => ({
				severity: "error",
				message: "é".repeat(1_000),
				hints: ["x".repeat(900)],
				file: "main.tex",
				line: i + 1,
			}),
		);
		const report = reportOf({ revision: "r", ok: false, at: 1, engine: "e" }, many);
		expect(utf8(JSON.stringify(report)).length).toBeLessThanOrEqual(DOCUMENT_LIMITS.outputReportBytes);
		expect(report.problems[0]!.address).toBe("main.tex:1");
		expect(report.problems.at(-1)!.message).toMatch(/more problems/);
	});
});
