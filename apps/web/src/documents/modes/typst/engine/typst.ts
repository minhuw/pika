/** The Typst engine: keeps a worker's files equal to the input and typesets only the newest input. */

import { LoadError } from "./download";
import type { EngineHeading, EngineHit, EngineInput, EngineRect, EngineResult, TypesetEngine } from "./engine";
import { fontsFor } from "./fonts";
import type { WorkerRequest, WorkerResponse } from "./worker";

/** Longer than this is most likely a document that never ends, such as one with a runaway loop; or a very busy computer. */
export const COMPILE_LIMIT_MS = 30_000;

type Request = WorkerRequest extends infer R ? (R extends { id: number } ? Omit<R, "id"> : never) : never;
interface Waiting {
	resolve(value: unknown): void;
	reject(error: Error): void;
}
interface Job {
	input: EngineInput;
	resolve(result: EngineResult | null): void;
	reject(error: Error): void;
}
interface ImageJob {
	page: number;
	signal: AbortSignal;
	resolve(image: Blob | null): void;
	reject(error: Error): void;
}

export function createTypstEngine(startWorker: () => Worker, limitMs = COMPILE_LIMIT_MS): TypesetEngine {
	let worker: Worker | undefined;
	let disposed = false;
	let counter = 0;
	const waiting = new Map<number, Waiting>();
	/** What the present worker has: fonts by address, and files as text or asset id. */
	let fonts = new Set<string>();
	let files = new Map<string, string>();
	let running = false;
	let next: Job | undefined;
	/** Images wait here, not in the worker, so that a compile overtakes them and unwanted ones are never drawn. */
	const images: ImageJob[] = [];
	let drawing = false;
	/** While the source changes faster than it compiles, each layout is drawn before the next compile. */
	let imagesFirst = false;
	/** Set for a moment after a compile, while the caller replaces images of the old layout with those of the new one. */
	let settling: ReturnType<typeof setTimeout> | undefined;

	const stop = (reason: string, Kind: new (message: string) => Error = Error) => {
		worker?.terminate();
		worker = undefined;
		fonts = new Set();
		files = new Map();
		for (const { reject } of waiting.values()) reject(new Kind(reason));
		waiting.clear();
	};
	const start = (): Worker => {
		const created = startWorker();
		created.onmessage = ({ data }: MessageEvent<WorkerResponse>) => {
			const entry = waiting.get(data.id);
			waiting.delete(data.id);
			if ("value" in data) entry?.resolve(data.value);
			else {
				entry?.reject(new (data.load ? LoadError : Error)(data.error));
				if (data.fatal && worker === created) stop(data.error);
			}
		};
		created.onerror = (event) => {
			if (worker !== created) return;
			// Without a message, the worker's own script did not load.
			if (event.message) stop(event.message);
			else stop("Typst could not be loaded and needs a connection once.", LoadError);
		};
		return created;
	};
	const ask = <T>(request: Request, transfer: Transferable[] = []): Promise<T> => {
		if (disposed) return Promise.reject(new Error("The document was closed"));
		worker ??= start();
		const id = ++counter;
		return new Promise<unknown>((resolve, reject) => {
			waiting.set(id, { resolve, reject });
			worker!.postMessage({ ...request, id }, transfer);
		}) as Promise<T>;
	};

	async function typeset({ main, files: wanted }: EngineInput): Promise<EngineResult> {
		const loads: Promise<unknown>[] = [];
		const downloads: Promise<unknown>[] = [];
		for (const url of fontsFor(wanted.flatMap(({ content }) => ("text" in content ? [content.text] : [])))) {
			if (fonts.has(url)) continue;
			fonts.add(url);
			downloads.push(ask({ op: "font", url }));
		}
		const paths = new Set(wanted.map((file) => file.path));
		for (const path of files.keys()) {
			if (paths.has(path)) continue;
			files.delete(path);
			loads.push(ask({ op: "remove", path }));
		}
		for (const { path, content } of wanted) {
			const key = "text" in content ? `text:${content.text}` : `asset:${content.id}`;
			if (files.get(path) === key) continue;
			files.set(path, key);
			loads.push(ask("text" in content ? { op: "source", path, text: content.text } : { op: "file", path, bytes: content.bytes }));
		}
		const compiled = ask<EngineResult>({ op: "compile", path: main });
		const done = Promise.all([...downloads, ...loads, compiled]);
		done.catch(() => {});
		// A new worker always loads fonts, and it answers that only once it has the compiler too.
		await Promise.all(downloads);
		const timer = setTimeout(
			() =>
				stop(
					`Typesetting took longer than ${limitMs / 1000} seconds and was stopped. A busy computer can cause this too, so you can try again.`,
				),
			limitMs,
		);
		try {
			await done;
		} finally {
			clearTimeout(timer);
		}
		return compiled;
	}

	async function run(job: Job): Promise<void> {
		running = true;
		try {
			job.resolve(await typeset(job.input));
		} catch (error) {
			// What the worker holds is unknown after a failure, so the next run starts afresh.
			stop("Typesetting was restarted");
			job.reject(error instanceof Error ? error : new Error(String(error)));
		} finally {
			running = false;
			imagesFirst = next !== undefined;
			clearTimeout(settling);
			settling = setTimeout(() => {
				settling = undefined;
				advance();
			});
		}
	}

	async function draw({ page, signal, resolve, reject }: ImageJob): Promise<void> {
		// The layout went with its worker; the next compile makes a new one.
		if (!worker) return resolve(null);
		drawing = true;
		try {
			const svg = await ask<Uint8Array<ArrayBuffer>>({ op: "svg", page });
			resolve(signal.aborted ? null : new Blob([svg], { type: "image/svg+xml" }));
		} catch (error) {
			if (signal.aborted) resolve(null);
			else reject(error instanceof Error ? error : new Error(String(error)));
		} finally {
			drawing = false;
		}
	}

	/** Starts what is next: the newest input, or one image. */
	function advance(): void {
		if (running) return;
		if (next && !(imagesFirst && (settling !== undefined || images.length > 0))) {
			const job = next;
			next = undefined;
			return void run(job);
		}
		if (drawing || settling !== undefined) return;
		const image = images.shift();
		if (image) void draw(image).then(advance);
	}

	return {
		compile: (input) =>
			new Promise((resolve, reject) => {
				next?.resolve(null);
				next = { input, resolve, reject };
				if (input.follows) imagesFirst = true;
				advance();
			}),
		pageImage: (page, signal) =>
			new Promise((resolve, reject) => {
				if (signal.aborted) return resolve(null);
				const job = { page, signal, resolve, reject };
				images.push(job);
				signal.addEventListener("abort", () => {
					const at = images.indexOf(job);
					if (at < 0) return;
					images.splice(at, 1);
					resolve(null);
				});
				advance();
			}),
		hit: (page, x, y) => ask<EngineHit | null>({ op: "hit", page, x, y }),
		locate: ({ path, start: from, end }, limit) => ask<EngineRect[]>({ op: "locate", path, start: from, end, limit }),
		outline: (path) => ask<EngineHeading[]>({ op: "outline", path }),
		pdf: async () => new Blob([await ask<Uint8Array<ArrayBuffer>>({ op: "pdf" })], { type: "application/pdf" }),
		dispose() {
			next?.resolve(null);
			next = undefined;
			for (const { resolve } of images.splice(0)) resolve(null);
			stop("The document was closed");
			disposed = true;
		},
	};
}

export const startTypstWorker = (): Worker => new Worker(new URL("./worker.ts", import.meta.url), { type: "module", name: "typst" });
