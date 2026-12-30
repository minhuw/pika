/// <reference lib="webworker" />
/** Runs the Typst compiler. Requests are handled one after another; see `typst.ts` for the other side. */
import { createDownloads, LoadError } from "./download";
import { FONTS } from "./fonts";
import wasmUrl from "./typst.wasm.gz?url";

export type WorkerRequest =
	| { id: number; op: "font"; url: string }
	| { id: number; op: "source"; path: string; text: string }
	| { id: number; op: "file"; path: string; bytes: Uint8Array }
	| { id: number; op: "remove"; path: string }
	| { id: number; op: "compile"; path: string }
	| { id: number; op: "svg"; page: number }
	| { id: number; op: "pdf" }
	| { id: number; op: "hit"; page: number; x: number; y: number }
	| { id: number; op: "locate"; path: string; start: number; end: number; limit: number }
	| { id: number; op: "outline"; path: string };
/** `fatal`: the compiler is unusable now and needs a new worker. `load`: a file of the compiler could not be loaded. */
export type WorkerResponse = { id: number; value: unknown } | { id: number; error: string; fatal: boolean; load?: boolean };

interface Compiler {
	memory: WebAssembly.Memory;
	init(): void;
	alloc(length: number): number;
	answer_ptr(): number;
	answer_len(): number;
	call(op: number, path: number, pathLength: number, data: number, dataLength: number): number;
}

// Only a build has addresses that change with the content. Electron has the files on disk, and its app:// cannot be cached.
const downloads = createDownloads(import.meta.env.PROD && location.protocol.startsWith("http") ? self.caches : undefined, [
	wasmUrl,
	...FONTS,
]);

const encoder = new TextEncoder();
const decoder = new TextDecoder();
class Failure extends Error {}

const started = (async () => {
	const { bytes, keep } = await downloads.load(wasmUrl, "Typst");
	const { instance } = await WebAssembly.instantiate(bytes, {});
	void keep();
	const compiler = instance.exports as unknown as Compiler;
	compiler.init();
	return compiler;
})();
// Every request reports it.
started.catch(() => {});

function answerOf(compiler: Compiler): Uint8Array<ArrayBuffer> {
	const at = compiler.answer_ptr();
	return new Uint8Array(compiler.memory.buffer.slice(at, at + compiler.answer_len()) as ArrayBuffer);
}

function call(compiler: Compiler, op: number, path: string, data: Uint8Array): Uint8Array<ArrayBuffer> {
	const put = (bytes: Uint8Array): [number, number] => {
		const at = compiler.alloc(bytes.length);
		new Uint8Array(compiler.memory.buffer).set(bytes, at);
		return [at, bytes.length];
	};
	const first = put(encoder.encode(path));
	const second = put(data);
	const failed = compiler.call(op, ...first, ...second);
	const answer = answerOf(compiler);
	if (failed) throw new Failure(decoder.decode(answer));
	return answer;
}

const json = (value: unknown) => encoder.encode(JSON.stringify(value));
const today = () => {
	const now = new Date();
	return json({ year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() });
};

async function handle(request: WorkerRequest): Promise<unknown> {
	const loading = request.op === "font" ? downloads.load(request.url, "A font of this document") : undefined;
	// Without the compiler, that is the failure to report.
	loading?.catch(() => {});
	const compiler = await started;
	const font = await loading;
	const run = (op: number, path: string, data: Uint8Array) => call(compiler, op, path, data);
	const read = (op: number, path: string, data: Uint8Array): unknown => JSON.parse(decoder.decode(run(op, path, data)));
	switch (request.op) {
		case "font": {
			const families = read(1, "", font!.bytes);
			void font!.keep();
			return families;
		}
		case "source":
			return read(2, request.path, encoder.encode(request.text));
		case "file":
			return read(3, request.path, request.bytes);
		case "remove":
			return read(4, request.path, new Uint8Array());
		case "compile": {
			const start = performance.now();
			const result = read(5, request.path, today()) as object;
			return { ...result, milliseconds: performance.now() - start };
		}
		case "svg":
			return run(6, "", json(request.page));
		case "pdf":
			return run(7, "", today());
		case "hit":
			return read(8, "", json({ page: request.page, x: request.x, y: request.y }));
		case "locate":
			return read(9, request.path, json({ start: request.start, end: request.end, limit: request.limit }));
		case "outline":
			return read(10, request.path, new Uint8Array());
	}
}

let queue: Promise<void> = Promise.resolve();
self.onmessage = ({ data: request }: MessageEvent<WorkerRequest>) => {
	queue = queue.then(async () => {
		try {
			self.postMessage({ id: request.id, value: await handle(request) } satisfies WorkerResponse);
		} catch (error) {
			const fatal = !(error instanceof Failure);
			let message = error instanceof Error ? error.message : String(error);
			// After a trap, the compiler's own panic message is still there.
			if (error instanceof WebAssembly.RuntimeError)
				message = `The Typst compiler crashed: ${decoder.decode(answerOf(await started)) || message}`;
			self.postMessage({ id: request.id, error: message, fatal, load: error instanceof LoadError } satisfies WorkerResponse);
		}
	});
};
