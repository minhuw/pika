import { readFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { explain } from "../src/documents/modes/typst/controller";
import type { EngineInput } from "../src/documents/modes/typst/engine/engine";
import { fontsFor } from "../src/documents/modes/typst/engine/fonts";
import { createTypstEngine } from "../src/documents/modes/typst/engine/typst";
import type { WorkerRequest, WorkerResponse } from "../src/documents/modes/typst/engine/worker";
import { frameHead, PageFrame, readEvent, readHit, readRect } from "../src/documents/modes/web/frame";
import { FRAME_CSP, FRAME_HEADERS, FRAME_SANDBOX, PAGE_POLICY, pageHead } from "../src/documents/modes/web/policy";

const web = path.resolve(import.meta.dirname, "..");
const read = (file: string) => readFileSync(path.join(web, file), "utf8");

/** Answers when the test says so. */
class FakeWorker {
	static all: FakeWorker[] = [];
	seen: WorkerRequest[] = [];
	alive = true;
	onmessage: ((event: { data: WorkerResponse }) => void) | null = null;
	onerror: ((event: { message: string }) => void) | null = null;
	hold = false;
	constructor() {
		FakeWorker.all.push(this);
	}
	postMessage(request: WorkerRequest) {
		this.seen.push(request);
		if (request.op !== "compile" || !this.hold) queueMicrotask(() => this.answer(request));
	}
	answer(request: WorkerRequest) {
		if (!this.alive) return;
		const value = request.op === "compile" ? { ok: true, pages: [], diagnostics: [], milliseconds: 1 } : null;
		this.onmessage?.({ data: { id: request.id, value } });
	}
	fail(error: string) {
		this.onmessage?.({ data: { id: this.compiles().at(-1)!.id, error, fatal: true } });
	}
	compiles = () => this.seen.filter((request) => request.op === "compile");
	terminate() {
		this.alive = false;
	}
}
const engineOf = (limit?: number) => {
	FakeWorker.all = [];
	return createTypstEngine(() => new FakeWorker() as unknown as Worker, limit);
};
const input = (text: string, ...more: string[]): EngineInput => ({
	main: "main.typ",
	files: [{ path: "main.typ", content: { text } }, ...more.map((name) => ({ path: name, content: { text: name } }))],
});

describe("the Typst engine's client", () => {
	it("sends only what changed", async () => {
		const engine = engineOf();
		await engine.compile(input("a", "b.typ"));
		const [worker] = FakeWorker.all;
		worker!.seen = [];
		await engine.compile(input("a2"));
		expect(worker!.seen.map((request) => request.op)).toEqual(["remove", "source", "compile"]);
	});
	it("drops input that newer input replaced", async () => {
		const engine = engineOf();
		await engine.compile(input("0"));
		const worker = FakeWorker.all[0]!;
		worker.hold = true;
		const [one, two, three] = [engine.compile(input("1")), engine.compile(input("2")), engine.compile(input("3"))];
		expect(await two).toBeNull();
		worker.hold = false;
		worker.answer(worker.compiles().at(-1)!);
		expect((await one)?.ok).toBe(true);
		expect((await three)?.ok).toBe(true);
		expect(worker.seen.flatMap((request) => (request.op === "source" ? [request.text] : []))).toEqual(["0", "1", "3"]);
	});
	it("starts a new worker with everything after a crash", async () => {
		const engine = engineOf();
		await engine.compile(input("0"));
		FakeWorker.all[0]!.hold = true;
		const lost = engine.compile(input("1"));
		FakeWorker.all[0]!.fail("panicked");
		await expect(lost).rejects.toThrow("panicked");
		expect(FakeWorker.all[0]!.alive).toBe(false);
		expect((await engine.compile(input("1")))?.ok).toBe(true);
		expect(FakeWorker.all[1]!.seen.some((request) => request.op === "font")).toBe(true);
		expect(FakeWorker.all[1]!.seen.some((request) => request.op === "source")).toBe(true);
	});
	it("stops a document that never ends", async () => {
		vi.useFakeTimers();
		try {
			const engine = engineOf(1_000);
			const first = engine.compile(input("0"));
			await vi.advanceTimersByTimeAsync(0);
			await first;
			FakeWorker.all[0]!.hold = true;
			const endless = expect(engine.compile(input("1"))).rejects.toThrow("longer than 1 seconds");
			await vi.advanceTimersByTimeAsync(1_001);
			await endless;
			expect(FakeWorker.all[0]!.alive).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("Typst fonts and messages", () => {
	it("loads Chinese fonts only when needed, and the rare ones only for rare characters", () => {
		const base = fontsFor(["Plain text, “quotes” – and ∑"]).length;
		expect(fontsFor(["中文，段落"]).length).toBe(base + 2);
		expect(fontsFor(["Latin", "人名喆"]).length).toBe(base + 3);
	});
	it("says that packages are not available", () => {
		const problem = { severity: "error" as const, message: "package not found (searched for @preview/cetz:0.3.0)", hints: [] };
		expect(explain(problem).message).toContain("@preview/cetz:0.3.0. Packages are not available");
		expect(explain({ ...problem, message: "unknown variable: x" }).message).toBe("unknown variable: x");
	});
	it("typesets with the committed compiler and fonts", async () => {
		const engine = path.join(web, "src/documents/modes/typst/engine");
		const { instance } = await WebAssembly.instantiate(gunzipSync(readFileSync(path.join(engine, "typst.wasm.gz"))), {});
		const x = instance.exports as unknown as Record<string, (...args: number[]) => number> & { memory: WebAssembly.Memory };
		x.init!();
		const put = (bytes: Uint8Array): [number, number] => {
			const at = x.alloc!(bytes.length);
			new Uint8Array(x.memory.buffer).set(bytes, at);
			return [at, bytes.length];
		};
		const call = (op: number, name: string, data: Uint8Array) => {
			const failed = x.call!(op, ...put(new TextEncoder().encode(name)), ...put(data));
			const answer = new TextDecoder().decode(new Uint8Array(x.memory.buffer, x.answer_ptr!(), x.answer_len!()));
			if (failed) throw new Error(answer);
			return answer;
		};
		for (const name of ["LibertinusSerif-Regular.otf", "NewCMMath-Regular.otf"])
			call(1, "", readFileSync(path.join(engine, "fonts", name)));
		expect(JSON.parse(call(1, "", gunzipSync(readFileSync(path.join(engine, "fonts/NotoSerifSC-Regular.ttf.gz")))))).toEqual([
			"Noto Serif SC",
		]);
		call(2, "main.typ", new TextEncoder().encode("中文 text $x^2$"));
		const result = JSON.parse(call(5, "main.typ", new TextEncoder().encode('{"year":2026,"month":1,"day":2}')));
		expect(result).toMatchObject({ ok: true, diagnostics: [] });
		expect(result.pages).toHaveLength(1);
	});
});

describe("the locked frame", () => {
	it("allows nothing from outside", () => {
		expect(FRAME_SANDBOX).toBe("allow-scripts allow-forms");
		expect(FRAME_HEADERS["connection-allowlist"]).toBe("()");
		for (const part of [
			"default-src 'none'",
			"connect-src 'none'",
			"frame-src 'none'",
			"form-action 'none'",
			"base-uri 'none'",
			"frame-ancestors 'self'",
		])
			expect(FRAME_CSP).toContain(part);
		expect(FRAME_CSP).not.toMatch(/https?:|\*|'self'(?!$)|allow-same-origin|allow-top-navigation|allow-popups/);
		const file = read("public/doc-frame.html");
		const meta = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(file)![1]!;
		// A meta tag cannot carry `sandbox` or `frame-ancestors`.
		expect(meta.split("; ")).toEqual(FRAME_CSP.split("; ").filter((part) => !/^(sandbox|frame-ancestors)/.test(part)));
		expect(file).toContain(`setAttribute("sandbox", message.still ? "allow-scripts" : "${FRAME_SANDBOX}")`);
		expect(PAGE_POLICY).toBe("require-trusted-types-for 'script'; trusted-types default");
	});
	it("has a bridge that cannot end its own script tag", () => {
		expect(read("src/documents/modes/web/bridge.js")).not.toMatch(/<\/script|<!--/i);
	});
	it("runs only the bridge in a page that is just shown", () => {
		const head = pageHead("BRIDGE", true);
		const nonce = /<script nonce="([\w-]{36})">BRIDGE<\/script>$/.exec(head)![1]!;
		expect(head).toContain(`content="script-src 'nonce-${nonce}'; ${PAGE_POLICY}"`);
		expect(head).not.toContain("unsafe-inline");
		expect(pageHead("BRIDGE", true)).not.toBe(head);
		expect(pageHead("BRIDGE", false)).toBe(`<meta http-equiv="Content-Security-Policy" content="${PAGE_POLICY}"><script>BRIDGE</script>`);
		// Line numbers of script errors count from here in both cases.
		expect(frameHead(true).split("\n")).toHaveLength(frameHead(false).split("\n").length);
	});
	it("believes only the frame's first word about the network", async () => {
		const first = async (...messages: unknown[]) => {
			const element = document.body.appendChild(document.createElement("iframe"));
			const frame = new PageFrame(element, () => {});
			const say = (data: unknown, source: Window | null, origin = "null") =>
				window.dispatchEvent(new MessageEvent("message", { data, source, origin }));
			// Neither another window nor another origin counts.
			say({ pika: "doc-frame", type: "shell", enclosed: true }, window);
			say({ pika: "doc-frame", type: "shell", enclosed: true }, element.contentWindow, "https://example.org");
			for (const message of messages) say(message, element.contentWindow);
			const answer = await Promise.race([frame.enclosed, Promise.resolve().then(() => "nothing")]);
			frame.dispose();
			element.remove();
			return answer;
		};
		const shell = (enclosed?: unknown) => ({ pika: "doc-frame", type: "shell", enclosed });
		expect(await first()).toBe("nothing");
		expect(await first(shell(true))).toBe(true);
		for (const other of [false, undefined, "true", 1]) expect(await first(shell(other))).toBe(false);
		expect(await first(shell(false), shell(true))).toBe(false);
		expect(await first(shell(true), shell(false))).toBe(true);
	});
	it("believes only well-formed messages", () => {
		expect(readRect({ x: 1, y: 2, width: 3, height: 4 })).toEqual({ x: 1, y: 2, width: 3, height: 4 });
		for (const bad of [
			null,
			"x",
			{ x: 1 },
			{ x: Number.NaN, y: 0, width: 1, height: 1 },
			{ x: 0, y: 0, width: -1, height: 1 },
			{ x: 0, y: 0, width: 1e12, height: 1 },
		])
			expect(readRect(bad)).toBeNull();
		expect(readHit({ id: -1, caret: { id: 1, text: 0, offset: "2" } })).toEqual({ id: null, caret: null });
		expect(readHit({ id: 3, caret: { id: 3, text: 0, offset: 2, extra: 1 } })).toEqual({ id: 3, caret: { id: 3, text: 0, offset: 2 } });
		for (const bad of [
			undefined,
			{},
			{ pika: "doc-page", type: "shell" },
			{ pika: "doc-frame", type: "shown", version: "1" },
			{ pika: "other", type: "link" },
		])
			expect(readEvent(bad)).toBeNull();
		expect(readEvent({ pika: "doc-page", type: "error", message: `a\n\u202eb${"x".repeat(999)}`, line: {} })).toMatchObject({
			line: 0,
			message: expect.stringMatching(/^a bx{290,}$/),
		});
	});
});
