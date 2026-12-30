/**
 * The LaTeX engine: one of the owner's machines compiles, this side sends the files, shows the PDF, and finds places in
 * it. The last good PDF is also stored with the document, for when no machine is there.
 */
import { latexOutline, revisionOf } from "@pika/docs-source";
import type { DocumentOutputs } from "@pika/documents";
import {
	LATEX_LIMITS,
	type LatexCompiledFile,
	type LatexCompileResult,
	type LatexDiagnostic,
	type Requests,
	type Results,
} from "@pika/protocol";
import type { FolderCompileContext } from "../../../files/folder";
import type { EngineInput, EnginePage, EnginePlace, EngineProblem, EngineResult, TypesetEngine } from "../../typst/engine/engine";
import { createPdfReader, type PdfPages, type PdfReader } from "./pdf";
import { reportOf } from "./report";
import { OutputSaver } from "./saver";
import { type StoredOutput, unpackStored } from "./stored";
import { readSyncTex, type SyncTex } from "./synctex";
import { hexOf, readOutput, type SentFile, sendFile } from "./transfer";

type LatexRequest = "latex.status" | "latex.put" | "latex.compile" | "latex.compileFolder" | "latex.read";
/** The body of the node's `latex.progress` message. */
export interface LatexProgress {
	document: string;
	step: string;
	name?: string;
	done?: number;
	total?: number;
}
export interface LatexTransport {
	machine: { id: string; name: string };
	/** Must wait long enough: the first compilation on a machine installs the engine, which takes minutes. */
	request<K extends LatexRequest>(type: K, params: Requests[K]): Promise<Results[K]>;
	onProgress(listener: (progress: LatexProgress) => void): () => void;
}

export interface LatexStatus {
	phase: "idle" | "offline" | "installing" | "fetching" | "sending" | "compiling";
	/** The step of an installation, as the node names it. */
	step?: string;
	/** The package or file. */
	name?: string;
	done?: number;
	total?: number;
	machine?: { id: string; name: string };
	/** The pages shown were not made from the newest input, or not with all passes. */
	stale: boolean;
	/** The pages shown include edits that have stayed unsaved for more than a moment. */
	unsavedPreview?: boolean;
	/** When the output stored with the document was made, in milliseconds since the epoch. */
	savedAt?: number;
	/** Why the newest output is not stored with the document. */
	saveProblem?: string;
}

export interface LatexInput extends EngineInput {
	/** `latexModule.outputRevision(doc)` of the document the files were read from. Left out, it is made from them. */
	revision?: string;
}

type RevisedInput = LatexInput & { revision: string };

export interface LatexEngineOptions {
	documentId: string;
	/** Local folder compilation context: compiles directly from disk on the node with dirty text overlays. */
	folder?: FolderCompileContext;
	/** Undefined while no machine can compile. The same object as long as the connection is the same. */
	transport(): LatexTransport | undefined;
	outputs?: DocumentOutputs;
	onStatus(status: LatexStatus): void;
	/** Pages of the newest input after a single pass, while the compilation goes on: numbers of references may still be old. */
	onPreview(pages: readonly EnginePage[]): void;
}

export interface LatexEngine extends TypesetEngine {
	/**
	 * `ok` without diagnostics and `status.stale` is the stored output, shown because no machine can compile. Not `ok`
	 * with the phase "offline" means that there is none.
	 */
	compile(input: LatexInput): Promise<EngineResult | null>;
	/** The stored output, to show until the first compilation ends. Null when there is none, or pages are there already. */
	loadStored(): Promise<EngineResult | null>;
	/** `pixelsPerPoint`: pixels of the screen, not of CSS. Large pages get fewer. */
	pageImage(page: number, signal: AbortSignal, pixelsPerPoint?: number): Promise<Blob | null>;
	/** Re-checks whether the preview still reflects unsaved folder overlays. */
	syncUnsaved?(): void;
}

/** Another window can make the node drop files between two requests, but not again and again. */
const MAX_ROUNDS = 5;
/** Single passes before the machine shall do the rest at once: numbers of pages can go back and forth for ever. */
const MAX_SINGLE_PASSES = 3;
/** Delay before labeling a folder preview as showing unsaved edits, so normal 1s autosave never flashes. */
const UNSAVED_PREVIEW_MS = 1_500;
const DEFAULT_PIXELS_PER_POINT = 2;
const HASH = /^[0-9a-f]{64}$/;
let nextEngineClient = 0;

interface Layout {
	pdf: Uint8Array;
	synctex: Uint8Array | undefined;
	pages: PdfPages;
	revision: string;
	/** Made with one pass, so not the result yet. */
	provisional?: boolean;
	/** What was compiled; undefined for a stored output, which is read with the newest input. */
	texts: ReadonlyMap<string, string> | undefined;
	places: Promise<SyncTex | null> | undefined;
}

/** The same as `latexModule.outputRevision` when the input has every file of the document. */
export function inputRevision({ main, files }: EngineInput): string {
	const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return revisionOf(JSON.stringify([main, sorted.map(({ path, content }) => [path, "text" in content ? content.text : content.id])]));
}
const textsOf = (input: EngineInput): Map<string, string> =>
	new Map(input.files.flatMap(({ path, content }) => ("text" in content ? [[path, content.text] as const] : [])));
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Line `number`, from 1, without the spaces around it. A line after the end is the last one. */
export function lineRange(text: string, number: number): { start: number; end: number } {
	let start = 0;
	for (let line = 1; line < number; line++) {
		const next = text.indexOf("\n", start);
		if (next < 0) break;
		start = next + 1;
	}
	const end = text.indexOf("\n", start);
	const line = text.slice(start, end < 0 ? text.length : end);
	const trimmed = line.trim();
	const from = start + (trimmed ? line.indexOf(trimmed) : 0);
	return { start: from, end: from + trimmed.length };
}
/** Where an offset in one text is in another, when all that differs is one stretch, as between a compilation and the next. */
export function carryOffset(from: string, to: string, offset: number): number {
	if (from === to) return offset;
	const shorter = Math.min(from.length, to.length);
	let [before, after] = [0, 0];
	while (before < shorter && from[before] === to[before]) before++;
	while (after < shorter - before && from[from.length - 1 - after] === to[to.length - 1 - after]) after++;
	if (offset <= before) return offset;
	const fromEnd = from.length - offset;
	return fromEnd <= after ? to.length - fromEnd : Math.min(offset, to.length - after);
}
function lineAt(text: string, offset: number): number {
	let line = 1;
	for (let at = text.indexOf("\n"); at >= 0 && at < offset; at = text.indexOf("\n", at + 1)) line++;
	return line;
}

export function problemOf({ severity, message, hints, file, line }: LatexDiagnostic, texts: ReadonlyMap<string, string>): EngineProblem {
	const text = file === undefined ? undefined : texts.get(file);
	const place: EnginePlace | undefined =
		text === undefined ? undefined : { path: file!, ...(line === undefined ? { start: 0, end: 0 } : lineRange(text, line)) };
	return { severity, message, hints, ...(place && { place }) };
}

export function createLatexEngine(options: LatexEngineOptions, reader: PdfReader = createPdfReader()): LatexEngine {
	const { documentId, outputs } = options;
	const clientId = `e${++nextEngineClient}_${Math.random().toString(36).slice(2, 10)}`;
	let disposed = false;
	let layout: Layout | undefined;
	let input: RevisedInput | undefined;
	/** Ends the wait of the compilation that newer input replaces. */
	let replace: (() => void) | undefined;
	/** In-flight compile for coalescing duplicate requests of the exact same revision on the same transport. */
	let inFlight:
		| { revision: string; transport: LatexTransport | undefined; promise: Promise<EngineResult | null>; updatingReferences: boolean }
		| undefined;
	/** True when newer edits arrived while a first pass is still running, so its page is shown as "Updating…" and follow-up reference passes are skipped. */
	let pendingOutdated = false;
	let turn = 0;
	let status: LatexStatus = { phase: "idle", stale: false };
	let unsavedPreview = false;
	let unsavedTimer: ReturnType<typeof setTimeout> | undefined;
	const encoder = new TextEncoder();
	/** By path, so that typing in one file does not hash the others again. */
	let hashed = new Map<string, { text: string; file: SentFile }>();
	/** Uploads that are on their way: a newer compilation waits for one instead of sending the file twice. */
	const uploads = new WeakMap<LatexTransport, Map<string, Promise<void>>>();
	/** The files a machine had at the last result. It keeps those of the newest compilation only. */
	const kept = new WeakMap<LatexTransport, ReadonlySet<string>>();
	let reports: Promise<void> = Promise.resolve();
	const engines = new WeakMap<LatexTransport, string>();
	/** Compile RPCs of this engine still in flight on each transport, so a newer request superseded by an older one of ours retries instead of dropping the newest text. */
	const activeRpcs = new WeakMap<LatexTransport, number>();
	const trackRpc = async <T>(transport: LatexTransport, run: () => Promise<T>): Promise<T> => {
		activeRpcs.set(transport, (activeRpcs.get(transport) ?? 0) + 1);
		try {
			return await run();
		} finally {
			const left = (activeRpcs.get(transport) ?? 1) - 1;
			if (left > 0) activeRpcs.set(transport, left);
			else activeRpcs.delete(transport);
		}
	};

	const clearUnsavedTimer = () => {
		clearTimeout(unsavedTimer);
		unsavedTimer = undefined;
	};
	const isStale = () => layout !== undefined && (layout.provisional === true || layout.revision !== input?.revision || pendingOutdated);
	const say = (change: Omit<LatexStatus, "stale" | "savedAt" | "saveProblem" | "unsavedPreview">) => {
		if (disposed) return;
		const { savedAt, saveProblem } = status;
		status = {
			...change,
			stale: isStale(),
			...(unsavedPreview && { unsavedPreview: true }),
			...(savedAt !== undefined && { savedAt }),
			...(saveProblem !== undefined && { saveProblem }),
		};
		options.onStatus(status);
	};
	const setUnsavedPreview = (next: boolean) => {
		if (unsavedPreview === next) return;
		unsavedPreview = next;
		if (disposed) return;
		const { unsavedPreview: _prev, ...rest } = status;
		status = { ...rest, ...(unsavedPreview && { unsavedPreview: true }) };
		options.onStatus(status);
	};
	const stopDirty = options.folder?.dirty.subscribe(() => {
		if (!options.folder?.hasUnsavedOverlays()) {
			clearUnsavedTimer();
			setUnsavedPreview(false);
		}
	});
	const stopWaitingPaths = options.folder?.waitingPaths?.subscribe(() => {
		if (!options.folder?.hasUnsavedOverlays()) {
			clearUnsavedTimer();
			setUnsavedPreview(false);
		}
	});
	const saver =
		outputs &&
		new OutputSaver(outputs, (saved) => {
			status = { ...status, ...("at" in saved ? { savedAt: saved.at, saveProblem: undefined } : { saveProblem: saved.problem }) };
			if (!disposed) options.onStatus(status);
		});

	function adopt(next: Layout): void {
		layout?.pages.close();
		layout = next;
	}

	// ------------------------------------------------------------------ the stored output

	let stored: Promise<StoredOutput | null> | undefined;
	function readStored(): Promise<StoredOutput | null> {
		if (!outputs) return Promise.resolve(null);
		stored ??= outputs.load().then((bytes) => (bytes ? unpackStored(bytes) : null));
		// Offline now does not mean offline later.
		stored.catch(() => (stored = undefined));
		return stored;
	}
	let showing: Promise<boolean> | undefined;
	/** Makes the stored output the layout when there is no other. */
	function showStored(): Promise<boolean> {
		const show = async (): Promise<boolean> => {
			const output = await readStored();
			if (!output || layout || disposed) return false;
			// Which figures and fonts it was made with is not known.
			const unknown = `stored ${output.at}`;
			const pages = await reader.open(output.pdf, { figures: unknown, fonts: "" });
			if (layout || disposed) {
				pages.close();
				return false;
			}
			adopt({ ...output, pages, texts: undefined, places: undefined });
			saver?.isStored(output);
			status = { ...status, savedAt: output.at };
			return true;
		};
		showing ??= show().finally(() => (showing = undefined));
		return showing;
	}
	const shown = (): EngineResult => ({ ok: true, pages: layout!.pages.pages, diagnostics: [], milliseconds: 0 });

	// ------------------------------------------------------------------ compiling

	async function filesOf({ files }: EngineInput): Promise<SentFile[]> {
		const next = new Map<string, { text: string; file: SentFile }>();
		const sent: SentFile[] = [];
		for (const { path, content } of files) {
			if ("text" in content) {
				let known = hashed.get(path);
				if (known?.text !== content.text) {
					const bytes = encoder.encode(content.text);
					known = { text: content.text, file: { path, hash: await hexOf(bytes), bytes } };
				}
				next.set(path, known);
				sent.push(known.file);
			} else {
				// The address of an asset is the SHA-256 of its bytes. The node checks it.
				if (!HASH.test(content.id)) throw new Error(`${path} has the unusable asset id "${content.id}"`);
				sent.push({ path, hash: content.id, bytes: content.bytes });
			}
		}
		hashed = next;
		const large = sent.find((file) => file.bytes.length > LATEX_LIMITS.fileBytes);
		if (large) throw new Error(`${large.path} is larger than ${LATEX_LIMITS.fileBytes / 1024 / 1024} MB, so it cannot be compiled.`);
		if (sent.length > LATEX_LIMITS.files)
			throw new Error(`The document has more than ${LATEX_LIMITS.files} files, so it cannot be compiled.`);
		return sent;
	}

	async function ensureEngine(transport: LatexTransport): Promise<void> {
		if (engines.has(transport)) return;
		const { state, reason, engine } = await transport.request("latex.status", {});
		if (state === "unavailable") throw new Error(`${transport.machine.name} cannot compile LaTeX: ${reason ?? "no reason was given"}`);
		engines.set(transport, engine);
	}

	/** Null when `isCurrent` turned false. */
	async function compileOn(
		transport: LatexTransport,
		main: string,
		files: SentFile[],
		quick: boolean,
		isCurrent: () => boolean,
		step?: string,
	): Promise<Extract<LatexCompileResult, { state: "done" }> | null> {
		const { machine } = transport;
		await ensureEngine(transport);
		let running = uploads.get(transport);
		if (!running) uploads.set(transport, (running = new Map()));
		const byHash = new Map(files.map((file) => [file.hash, file]));
		const list = files.map(({ path, hash, bytes }) => ({ path, hash, size: bytes.length }));
		// A file that is new since then is missing there: sending it at once saves the round trip that says so.
		const known = kept.get(transport);
		let hashes = known ? [...byHash.keys()].filter((hash) => !known.has(hash)) : [];
		const maxSupersededRetries = Math.min(activeRpcs.get(transport) ?? 0, MAX_ROUNDS);
		let supersededRetries = 0;
		for (let round = 0; round <= MAX_ROUNDS; ) {
			for (const [done, hash] of hashes.entries()) {
				if (!isCurrent()) return null;
				const file = byHash.get(hash);
				if (!file) throw new Error(`${machine.name} asked for a file that this document does not have`);
				say({ phase: "sending", name: file.path, done, total: hashes.length, machine });
				let upload = running.get(hash);
				if (!upload) {
					upload = sendFile(transport, documentId, file).finally(() => running.delete(hash));
					running.set(hash, upload);
				}
				await upload;
			}
			if (!isCurrent()) return null;
			say({ phase: "compiling", ...(step !== undefined && { step }), machine });
			const result = await trackRpc(transport, () =>
				transport.request("latex.compile", { document: documentId, main, files: list, ...(quick && { quick }), client: clientId }),
			);
			if (result.state === "superseded") {
				if (!isCurrent()) return null;
				if (supersededRetries < maxSupersededRetries) {
					supersededRetries++;
					hashes = [];
					continue;
				}
				return null;
			}
			if (result.state === "done") {
				kept.set(transport, new Set(byHash.keys()));
				return result;
			}
			hashes = result.hashes;
			round++;
		}
		throw new Error(
			`${machine.name} lost the files of this document again and again. Another window may be compiling an older state of it.`,
		);
	}

	/** Null when `isCurrent` turned false. */
	async function compileFolderOn(
		transport: LatexTransport,
		folder: FolderCompileContext,
		main: string,
		overlays: readonly { path: string; text: string }[],
		quick: boolean,
		isCurrent: () => boolean,
		step?: string,
	): Promise<Extract<LatexCompileResult, { state: "done" }> | null> {
		const { machine } = transport;
		await ensureEngine(transport);
		if (!isCurrent()) return null;
		const maxSupersededRetries = Math.min(activeRpcs.get(transport) ?? 0, MAX_ROUNDS);
		for (let attempt = 0; ; attempt++) {
			say({ phase: "compiling", ...(step !== undefined && { step }), machine });
			const result = await trackRpc(transport, () =>
				transport.request("latex.compileFolder", {
					document: documentId,
					root: folder.root,
					main,
					...(quick && { quick }),
					...(overlays.length > 0 && { overlays: [...overlays] }),
					client: clientId,
				}),
			);
			if (result.state === "superseded") {
				if (!isCurrent()) return null;
				if (attempt < maxSupersededRetries) continue;
				return null;
			}
			if (result.state === "missing") throw new Error(`${machine.name} asked for missing files during a folder compilation`);
			return result;
		}
	}

	async function compile(wanted: RevisedInput, isCurrent: () => boolean): Promise<EngineResult | null> {
		const transport = options.transport();
		if (!transport) {
			say({ phase: "offline" });
			if (!layout) await showStored();
			if (!isCurrent()) return null;
			say({ phase: "offline" });
			return layout ? shown() : { ok: false, pages: [], diagnostics: [], milliseconds: 0 };
		}
		const { machine } = transport;
		let updatingReferences = false;
		say({ phase: "compiling", machine });
		const texts = textsOf(wanted);
		const stopProgress = transport.onProgress(({ document, step, name, done, total }) => {
			if (document !== documentId || !isCurrent()) return;
			const phase = step === "compile" ? "compiling" : step === "fetch" ? "fetching" : "installing";
			const effectiveStep = phase === "compiling" && updatingReferences ? "references" : step;
			say({
				phase,
				step: effectiveStep,
				...(name !== undefined && { name }),
				...(done !== undefined && { done }),
				...(total !== undefined && { total }),
				machine,
			});
		});
		try {
			const folder = options.folder;
			const overlayBundle = folder?.overlays();
			const overlays = overlayBundle?.overlays ?? [];
			const files = folder ? undefined : await filesOf(wanted);
			const runPass = (quick: boolean, step?: string) =>
				folder
					? compileFolderOn(transport, folder, wanted.main, overlays, quick, isCurrent, step)
					: compileOn(transport, wanted.main, files!, quick, isCurrent, step);
			/** Shows the PDF of a good result. False when newer input came meanwhile. */
			const take = async (result: Extract<LatexCompileResult, { state: "done" }>): Promise<boolean> => {
				if (!result.pdf) throw new Error(`${machine.name} compiled the document but has no PDF of it`);
				say({ phase: "compiling", step: updatingReferences ? "references" : "read", machine });
				// Provisional passes skip synctex transfer so the visible page appears faster; settled pass fetches synctex.
				const [pdf, synctex] = await Promise.all([
					readOutput(transport, documentId, result.pdf),
					!result.provisional && result.synctex ? readOutput(transport, documentId, result.synctex) : Promise.resolve(undefined),
				]);
				if (!isCurrent()) return false;
				const pages = await reader.open(pdf, resourcesOf(wanted, result.files));
				if (!isCurrent()) {
					pages.close();
					return false;
				}
				adopt({
					pdf,
					synctex,
					pages,
					revision: wanted.revision,
					texts,
					places: undefined,
					...(result.provisional && { provisional: true }),
				});
				return true;
			};
			// One pass after another, until one changes nothing for the next. All passes at once would do two or more where one is
			// left: with a bibliography, Tectonic always runs TeX again.
			let result = await runPass(true);
			for (let passes = 1; result?.ok && result.provisional && isCurrent(); passes++) {
				if (!(await take(result))) return null;
				options.onPreview(layout!.pages.pages);
				// Newer words arrived during pass 1: show pass 1's page now and let the controller start compiling the newest text immediately instead of spending a reference pass on outdated text.
				if (pendingOutdated) break;
				updatingReferences = true;
				if (inFlight && inFlight.revision === wanted.revision) inFlight.updatingReferences = true;
				result = await runPass(passes < MAX_SINGLE_PASSES, "references");
			}
			if (!result || !isCurrent()) return null;
			const engine = engines.get(transport)!;
			const at = Date.now();
			const settled = result.ok && !result.provisional;
			if (settled) {
				if (!(await take(result))) return null;
				const { pdf, synctex } = layout!;
				saver?.offer({ revision: wanted.revision, at, engine, pdf, synctex });
				if (folder) {
					clearUnsavedTimer();
					if (overlays.length > 0 && folder.hasUnsavedOverlays()) {
						if (!unsavedPreview) {
							unsavedTimer = setTimeout(() => {
								unsavedTimer = undefined;
								if (!disposed && folder.hasUnsavedOverlays()) setUnsavedPreview(true);
							}, UNSAVED_PREVIEW_MS);
						}
					} else {
						unsavedPreview = false;
					}
				}
			}
			if (outputs && !result.provisional) {
				const report = reportOf({ revision: wanted.revision, ok: result.ok, at, engine }, result.diagnostics);
				// One after another, so that an older report never replaces a newer one.
				reports = reports
					.then(() => outputs.report(report))
					.catch((error: unknown) => console.error("pika: storing the report of a compilation failed", error));
			}
			const diagnostics: EngineProblem[] = result.diagnostics.map((item) => problemOf(item, texts));
			if (folder) {
				const seen = new Set(diagnostics.map((item) => `${item.severity}\0${item.message}`));
				const addWarning = (message: string) => {
					const key = `warning\0${message}`;
					if (seen.has(key)) return;
					seen.add(key);
					diagnostics.push({ severity: "warning", message, hints: [] });
				};
				for (const { path, reason } of result.skipped ?? []) {
					const alreadyReported = result.diagnostics.some(
						(item) => item.severity === "warning" && (item.file === path || item.message.includes(path)),
					);
					if (!alreadyReported) addWarning(`${path} was left out: ${reason}`);
				}
				for (const warning of overlayBundle?.warnings ?? []) addWarning(warning);
				for (const warning of folder.folderWarnings()) addWarning(warning.message);
			}
			return { ok: result.ok, pages: result.ok ? layout!.pages.pages : [], diagnostics, milliseconds: result.milliseconds };
		} catch (error) {
			if (!isCurrent()) return null;
			if (options.transport() === transport) throw error;
			throw new Error(`The connection to ${machine.name} was lost while it compiled the document (${messageOf(error)}).`, { cause: error });
		} finally {
			stopProgress();
			if (isCurrent()) {
				const activeTransport = options.transport();
				say(
					pendingOutdated && activeTransport
						? { phase: "compiling", machine }
						: activeTransport
							? { phase: "idle", machine }
							: { phase: "offline" },
				);
			}
		}
	}

	// ------------------------------------------------------------------ places

	/** Null when the engine wrote no places, or none that can be read. */
	function placesOf(of: Layout): Promise<SyncTex | null> {
		if (!of.synctex) return Promise.resolve(null);
		of.places ??= readSyncTex(of.synctex, currentTexts(of).keys()).catch((error: unknown) => {
			console.error("pika: the places in the PDF could not be read", error);
			return null;
		});
		return of.places;
	}
	/** What the editor has, as of the last compilation that was asked for. The pages can be older. */
	function newestText(path: string): string | undefined {
		const file = input?.files.find((item) => item.path === path);
		return file && "text" in file.content ? file.content.text : undefined;
	}
	const currentTexts = (of: Layout): ReadonlyMap<string, string> => of.texts ?? (input ? textsOf(input) : new Map());

	return {
		compile(next) {
			if (disposed) return Promise.reject(new Error("The document was closed"));
			const wanted = { ...next, revision: next.revision ?? inputRevision(next) };
			const currentTransport = options.transport();
			// Coalesce duplicate in-flight requests for the exact same input on the same machine instead of killing Tectonic mid-pass.
			if (inFlight && inFlight.revision === wanted.revision && inFlight.transport === currentTransport) {
				return inFlight.promise;
			}
			replace?.();
			pendingOutdated = false;
			// Places in a stored output depend on the files of the input.
			if (layout && !layout.texts) layout.places = undefined;
			input = wanted;
			const mine = ++turn;
			const isCurrent = () => mine === turn && !disposed;
			saver?.typed();
			const promise = new Promise<EngineResult | null>((resolve, reject) => {
				replace = () => resolve(null);
				compile(wanted, isCurrent).then(resolve, reject);
			});
			const entry = { revision: wanted.revision, transport: currentTransport, promise, updatingReferences: false };
			inFlight = entry;
			promise.then(
				() => {
					if (inFlight === entry) inFlight = undefined;
				},
				() => {
					if (inFlight === entry) inFlight = undefined;
				},
			);
			return promise;
		},
		cancel(reason = "abort") {
			if (disposed || !inFlight) return false;
			if (reason === "references" && !inFlight.updatingReferences) {
				pendingOutdated = true;
				if (layout && !status.stale) {
					const { stale: _stale, savedAt: _savedAt, saveProblem: _saveProblem, unsavedPreview: _unsaved, ...rest } = status;
					say(rest);
				}
				return false;
			}
			inFlight = undefined;
			pendingOutdated = false;
			turn++;
			const stop = replace;
			replace = undefined;
			stop?.();
			const activeTransport = options.transport();
			say(activeTransport ? { phase: "idle", machine: activeTransport.machine } : { phase: "offline" });
			return true;
		},
		async loadStored() {
			if (layout || !(await showStored())) return null;
			options.onStatus((status = { ...status, stale: isStale() }));
			return shown();
		},
		pageImage: (page, signal, pixelsPerPoint = DEFAULT_PIXELS_PER_POINT) =>
			layout?.pages.draw(page, signal, pixelsPerPoint) ?? Promise.resolve(null),
		syncUnsaved() {
			if (!options.folder?.hasUnsavedOverlays()) {
				clearUnsavedTimer();
				setUnsavedPreview(false);
			}
		},
		async hit(page, x, y) {
			const of = layout;
			if (!of) return null;
			const link = await of.pages.link(page, x, y);
			if (link) return link;
			const line = (await placesOf(of))?.hit(page, x, y);
			const text = line ? currentTexts(of).get(line.path) : undefined;
			if (!line || text === undefined) return null;
			const { start, end } = lineRange(text, line.line);
			const newest = newestText(line.path) ?? text;
			return { kind: "source", place: { path: line.path, start: carryOffset(text, newest, start), end: carryOffset(text, newest, end) } };
		},
		async locate({ path, start, end }, limit) {
			const of = layout;
			const text = of && currentTexts(of).get(path);
			if (text === undefined) return [];
			const newest = newestText(path) ?? text;
			const [first, last] = [start, Math.max(start, end)].map((offset) => lineAt(text, carryOffset(newest, text, offset))) as [
				number,
				number,
			];
			return (await placesOf(of!))?.locate(path, first, last, limit) ?? [];
		},
		async outline(path) {
			const file = input?.files.find((item) => item.path === path);
			return file && "text" in file.content ? latexOutline(file.content.text) : [];
		},
		async pdf() {
			if (!layout) throw new Error("There is no PDF yet: the document was not compiled without errors.");
			return new Blob([layout.pdf as Uint8Array<ArrayBuffer>], { type: "application/pdf" });
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			stopDirty?.();
			stopWaitingPaths?.();
			clearUnsavedTimer();
			replace?.();
			saver?.finish();
			layout?.pages.close(true);
			layout = undefined;
			reader.dispose();
		},
	};
}

const FONT = /\.(?:ttf|otf|woff2?|pfb)$/i;
const TEXT_SOURCE = /\.(?:tex|bib|sty|cls|bst|ltx|def|cfg|txt|csv|dat)$/i;
/** What the PDF shows but does not tell; see `fingerprint.ts`. */
function resourcesOf({ files }: EngineInput, compiledFiles?: readonly LatexCompiledFile[]): { figures: string; fonts: string } {
	if (compiledFiles) {
		const assets = compiledFiles
			.filter(({ path }) => !TEXT_SOURCE.test(path))
			.map(({ path, hash }) => `${path}:${hash}`)
			.sort();
		return {
			figures: assets.filter((item) => !FONT.test(item.slice(0, item.lastIndexOf(":")))).join("\n"),
			fonts: assets.filter((item) => FONT.test(item.slice(0, item.lastIndexOf(":")))).join("\n"),
		};
	}
	const assets = files.flatMap(({ path, content }) => ("id" in content ? [`${path}:${content.id}`] : [])).sort();
	return {
		figures: assets.filter((item) => !FONT.test(item.slice(0, -65))).join("\n"),
		fonts: assets.filter((item) => FONT.test(item.slice(0, -65))).join("\n"),
	};
}
