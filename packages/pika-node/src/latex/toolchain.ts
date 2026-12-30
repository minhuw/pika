/**
 * The pinned Tectonic and its pinned package bundle below `$PIKA_NODE_HOME/tools/tectonic`. Never the owner's own TeX.
 *
 * The daemon downloads everything; the engine has no network. The engine runs as if it were online, with the bundle at
 * an address that does not exist: for a package that is not in the cache it first prints "downloading <name>", and the
 * daemon stops it there, fetches the file, and starts it again. Its offline mode would not do: that treats such a
 * package as absent, and `\IfFileExists` would quietly typeset something else.
 */
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { chmod, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { NodeError } from "../errors.ts";
import { confine, type Launch, SEALED_BUNDLE_URL } from "./confine.ts";
import { runLimited } from "./run.ts";

const execFileAsync = promisify(execFile);
const MiB = 1024 * 1024;

export interface Pins {
	version: string;
	/** By `${platform}-${arch}`. */
	archives: Readonly<Record<string, { url: string; sha256: string }>>;
	bundle: { url: string; digest: string; indexSha256: string };
	/** "name sha256" per line: the LaTeX format, and what `acmart` papers use. Fetched together at installation. */
	starterFiles: () => string;
}

const release = (target: string) => `https://github.com/tectonic-typesetting/tectonic/releases/download/tectonic%400.17.0/tectonic-0.17.0-${target}.tar.gz`;

export const PINS: Pins = {
	version: "0.17.0",
	archives: {
		"darwin-arm64": { url: release("aarch64-apple-darwin"), sha256: "a3f1cac7c5678f01661a92212f58480ae3b0634115d880dbc59e2953ded45667" },
		// The static builds, so that the confinement needs no system libraries.
		"linux-x64": { url: release("x86_64-unknown-linux-musl"), sha256: "8533d07f9ccbd7a65824b9e0459041bca34af1eb33daba48f59215593753a3b7" },
		"linux-arm64": { url: release("aarch64-unknown-linux-musl"), sha256: "b10954a95404f3ab2328d2fa59a5ebab8e657f893fab096f98be8db7c0c979b8" },
	},
	bundle: {
		url: "https://data1b.fullyjustified.net/tlextras-2022.0r0.tar",
		digest: "6ffe055852f8faf66c0acbe1a7fb27f87b869a90bad1204f3bf4d9683f597c7c",
		indexSha256: "0fb434b0fa5fdebea7f767ed9c31939c99a780d6f95cd3f540aae55910bb5697",
	},
	starterFiles: () => readFileSync(new URL("./starter-files.txt", import.meta.url), "utf8"),
};

/** How Tectonic turns the address of the sealed bundle into a file name. */
const SEALED_BUNDLE_KEY = "https,58,,47,,47,bundle.invalid,47,tlextras-2022.0r0";
/** Tectonic asks the bundle for its hash again a week after this time; so never. */
const LAST_CHECKED = "4102444800";

const MAX_ARCHIVE_BYTES = 64 * MiB;
/** The largest file of the bundle that a paper can need is a font of a few MiB. */
const MAX_PACKAGE_FILE_BYTES = 64 * MiB;
/** Files this near to each other in the bundle come in one request. */
const JOIN_WITHIN_BYTES = 256 * 1024;
const PARALLEL = 16;
/** One fetch also brings what the fetched packages ask for, up to this many files. */
const MAX_RELATED_FILES = 150;

export interface Progress {
	step: "engine" | "packages" | "format";
	done: number;
	total: number;
}

export interface ToolchainOptions {
	/** `$PIKA_NODE_HOME/tools/tectonic`. */
	directory: string;
	pins?: Pins;
	fetchFn?: typeof fetch;
	platform?: string;
	/** Tests replace the confinement where the system has none. */
	launch?: typeof confine;
	log: (line: string) => void;
}

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

/** Deterministic minimal Fontconfig XML indexing only the pinned bundle's font data directory. */
export function renderFontsConf(dataDir: string): string {
	const escaped = dataDir
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
	return [
		'<?xml version="1.0"?>',
		'<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">',
		"<fontconfig>",
		`<dir>${escaped}</dir>`,
		'<cachedir prefix="xdg">fontconfig</cachedir>',
		"</fontconfig>",
		"",
	].join("\n");
}

/** Resolves `target` through symlinks using `realpathSync.native` on its deepest existing ancestor. */
export function canonicalPath(target: string): string {
	const abs = resolve(target);
	const suffix: string[] = [];
	let cursor = abs;
	for (;;) {
		try {
			const real = realpathSync.native(cursor);
			return suffix.length > 0 ? join(real, ...suffix.reverse()) : real;
		} catch {
			const parent = dirname(cursor);
			if (parent === cursor) return abs;
			suffix.push(basename(cursor));
			cursor = parent;
		}
	}
}

export class Toolchain {
	readonly #options: ToolchainOptions;
	readonly #pins: Pins;
	readonly #root: string;
	#index: Map<string, { offset: number; length: number }> | undefined;
	#installing: Promise<void> | undefined;

	constructor(options: ToolchainOptions) {
		const directory = canonicalPath(options.directory);
		this.#options = { ...options, directory };
		this.#pins = options.pins ?? PINS;
		// Both the program and the bundle decide about the format file, so a new one of either is a new directory.
		this.#root = join(directory, `${this.#pins.version}-${this.#pins.bundle.digest.slice(0, 12)}`);
	}

	get supported(): boolean {
		return this.#archive !== undefined;
	}
	get installed(): boolean {
		return existsSync(this.#root);
	}
	get isInstalling(): boolean {
		return this.#installing !== undefined;
	}
	get rootDir(): string {
		return this.#root;
	}
	/** Clears cached package bundle index state after GC removes the Tectonic cache directory. */
	resetCacheState(): void {
		this.#index = undefined;
	}
	/** Canonical, as the confinement needs them. Only after the installation. */
	get program(): string {
		return realpathSync.native(join(this.#root, "tectonic"));
	}
	get cacheDir(): string {
		return realpathSync.native(join(this.#root, "cache"));
	}
	get fontsConf(): string {
		return join(this.cacheDir, "fonts.conf");
	}
	get #archive() {
		return this.#pins.archives[this.#options.platform ?? `${process.platform}-${process.arch}`];
	}
	#dataDir(root = this.#root): string {
		return join(root, "cache", "bundles", "data", this.#pins.bundle.digest);
	}

	/** Ensures `cacheDir/fonts.conf` exists and indexes the canonical bundle data directory (also for pre-existing installs). */
	async ensureFontsConf(): Promise<string> {
		const cacheDir = this.cacheDir;
		const target = join(cacheDir, "fonts.conf");
		const dataDir = join(cacheDir, "bundles", "data", this.#pins.bundle.digest);
		const expected = renderFontsConf(dataDir);
		try {
			if (readFileSync(target, "utf8") === expected) return target;
		} catch {
			// Missing or unreadable; write atomically below.
		}
		const temporary = join(cacheDir, `.fonts.${randomBytes(6).toString("hex")}.tmp`);
		await writeFile(temporary, expected, { mode: 0o600 });
		await rename(temporary, target);
		return target;
	}

	/** Installs once; calls during an installation wait for the same one. Nothing half finished is ever used. */
	install(onProgress: (progress: Progress) => void, signal: AbortSignal): Promise<void> {
		if (this.installed) return Promise.resolve();
		this.#installing ??= this.#install(onProgress, signal).finally(() => {
			this.#installing = undefined;
		});
		return this.#installing;
	}

	async #install(onProgress: (progress: Progress) => void, signal: AbortSignal): Promise<void> {
		const archive = this.#archive;
		if (!archive) throw new NodeError("unsupported", `LaTeX is not available for ${process.platform} ${process.arch}`);
		await mkdir(this.#options.directory, { recursive: true, mode: 0o700 });
		for (const name of await readdir(this.#options.directory)) {
			if (name.startsWith(".stage-")) await rm(join(this.#options.directory, name), { recursive: true, force: true });
		}
		const stage = join(this.#options.directory, `.stage-${randomBytes(6).toString("hex")}`);
		await mkdir(this.#dataDir(stage), { recursive: true, mode: 0o700 });
		try {
			onProgress({ step: "engine", done: 0, total: 1 });
			const packed = await this.#download(archive.url, { maxBytes: MAX_ARCHIVE_BYTES, signal });
			if (sha256(packed) !== archive.sha256) throw new NodeError("invalid", "the downloaded Tectonic is not the pinned one (SHA-256 differs)");
			const archivePath = join(stage, "tectonic.tar.gz");
			await writeFile(archivePath, packed);
			await execFileAsync("tar", ["-xzf", archivePath, "-C", stage, "tectonic"], { signal });
			await rm(archivePath);
			await chmod(join(stage, "tectonic"), 0o755);
			onProgress({ step: "engine", done: 1, total: 1 });

			const bundles = join(stage, "cache", "bundles");
			const { url, digest, indexSha256 } = this.#pins.bundle;
			const index = gunzipSync(await this.#download(`${url}.index.gz`, { maxBytes: MAX_ARCHIVE_BYTES, signal }), { maxOutputLength: MAX_ARCHIVE_BYTES });
			if (sha256(index) !== indexSha256) throw new NodeError("invalid", "the package index is not the pinned one (SHA-256 differs)");
			await writeFile(join(bundles, "data", `${digest}.index`), index);
			await mkdir(join(bundles, "hashes"));
			await writeFile(join(bundles, "hashes", `${SEALED_BUNDLE_KEY}.tar`), `${digest}\n`);
			await writeFile(join(bundles, "hashes", `${SEALED_BUNDLE_KEY}.lock`), LAST_CHECKED);

			const hashes = new Map(this.#pins.starterFiles().split("\n").filter(Boolean).map((line) => line.split(" ") as [string, string]));
			const total = hashes.size;
			onProgress({ step: "packages", done: 0, total });
			let done = 0;
			await this.#fetchFiles([...hashes.keys()], this.#dataDir(stage), signal, parseIndex(index.toString("utf8")), (name, bytes) => {
				if (sha256(bytes) !== hashes.get(name)) throw new NodeError("invalid", `the package file ${name} is not the pinned one (SHA-256 differs)`);
				onProgress({ step: "packages", done: ++done, total });
			});

			onProgress({ step: "format", done: 0, total: 1 });
			await this.#buildFormat(stage, signal);
			onProgress({ step: "format", done: 1, total: 1 });
			await writeFile(join(stage, "cache", "fonts.conf"), renderFontsConf(this.#dataDir(this.#root)), { mode: 0o600 });
			await rename(stage, this.#root);
			this.#options.log(`latex: installed Tectonic ${this.#pins.version} with ${total} package files`);
		} catch (error) {
			await rm(stage, { recursive: true, force: true });
			throw error;
		}
	}

	/** The first run compiles LaTeX itself into a format file. Here the cache is the working directory, so it can be written. */
	async #buildFormat(stage: string, signal: AbortSignal): Promise<void> {
		const root = realpathSync.native(stage);
		const program = join(root, "tectonic");
		const workDir = join(root, "cache");
		const cacheDir = join(root, "empty");
		await mkdir(cacheDir);
		await mkdir(join(workDir, ".cache", "fontconfig"), { recursive: true, mode: 0o700 });
		await writeFile(join(cacheDir, "fonts.conf"), renderFontsConf(join(workDir, "bundles", "data", this.#pins.bundle.digest)), { mode: 0o600 });
		await writeFile(join(workDir, "format.tex"), "\\documentclass{article}\\begin{document}x\\end{document}");
		const limits = { cpuSeconds: 180, fileBytes: 256 * MiB, memoryBytes: 2048 * MiB };
		const launch: Launch = (this.#options.launch ?? confine)(
			{ program, cacheDir, workDir },
			["--color", "never", "-X", "compile", "--untrusted", "--pass", "tex", "-r", "0", "-b", SEALED_BUNDLE_URL, "format.tex"],
			limits,
			{ TECTONIC_CACHE_DIR: workDir },
		);
		const result = await runLimited(launch, { timeoutMs: 300_000, memoryBytes: limits.memoryBytes, maxOutputBytes: MiB, signal });
		for (const name of await readdir(workDir)) if (name !== "bundles" && name !== "formats") await rm(join(workDir, name), { recursive: true });
		await rm(cacheDir, { recursive: true });
		if (result.code !== 0 || !existsSync(join(workDir, "formats")) || (await readdir(join(workDir, "formats"))).length === 0) {
			throw new NodeError("io", `LaTeX could not be prepared (${result.stopped ?? result.code ?? result.signal}): ${result.output.trim().slice(-600)}`);
		}
	}

	// ------------------------------------------------------------------ packages

	#files(): Map<string, { offset: number; length: number }> {
		return (this.#index ??= parseIndex(readFileSync(join(this.#root, "cache", "bundles", "data", `${this.#pins.bundle.digest}.index`), "utf8")));
	}

	/** Whether the bundle has the file and the cache does not. Documents can print any text, also one that looks like a request. */
	canFetch(name: string): boolean {
		return this.#files().has(name) && !existsSync(join(this.#dataDir(), name));
	}

	/** Fetches a file the engine asked for, and what that file will ask for next. Returns the names it added. */
	async fetchPackage(name: string, signal: AbortSignal): Promise<string[]> {
		const index = this.#files();
		if (!index.has(name)) throw new NodeError("not_found", `the package bundle has no file ${name}`);
		const directory = this.#dataDir();
		const added: string[] = [];
		let wanted = [name];
		while (wanted.length > 0 && added.length < MAX_RELATED_FILES) {
			const next = new Set<string>();
			await this.#fetchFiles(wanted, directory, signal, index, (file, bytes) => {
				added.push(file);
				for (const related of relatedFiles(file, bytes)) if (index.has(related) && !existsSync(join(directory, related))) next.add(related);
			});
			wanted = [...next].filter((file) => !added.includes(file)).slice(0, MAX_RELATED_FILES - added.length);
		}
		return added;
	}

	async #fetchFiles(
		names: readonly string[],
		directory: string,
		signal: AbortSignal,
		index: ReadonlyMap<string, { offset: number; length: number }>,
		onFile: (name: string, bytes: Buffer) => void,
	): Promise<void> {
		const files = names.map((name) => {
			const place = index.get(name);
			if (!place) throw new NodeError("not_found", `the package bundle has no file ${name}`);
			if (place.length > MAX_PACKAGE_FILE_BYTES) throw new NodeError("too_large", `the package file ${name} is too large`);
			return { name, ...place };
		});
		const groups: { start: number; end: number; files: typeof files }[] = [];
		for (const file of files.sort((a, b) => a.offset - b.offset)) {
			const last = groups.at(-1);
			const end = file.offset + file.length;
			if (last && file.offset - last.end <= JOIN_WITHIN_BYTES && end - last.start <= MAX_PACKAGE_FILE_BYTES) {
				last.files.push(file);
				last.end = Math.max(last.end, end);
			} else groups.push({ start: file.offset, end, files: [file] });
		}
		const failed = new AbortController();
		const either = AbortSignal.any([signal, failed.signal]);
		const worker = async () => {
			for (let group = groups.shift(); group; group = groups.shift()) {
				const { start, end } = group;
				const bytes = end > start ? await this.#download(this.#pins.bundle.url, { maxBytes: end - start, signal: either, range: { start, end } }) : Buffer.alloc(0);
				for (const { name, offset, length } of group.files) {
					const content = bytes.subarray(offset - start, offset - start + length);
					onFile(name, content);
					const temporary = join(directory, `.${randomBytes(6).toString("hex")}.tmp`);
					await writeFile(temporary, content, { mode: 0o600 });
					await rename(temporary, join(directory, name));
				}
			}
		};
		try {
			await Promise.all(Array.from({ length: Math.min(PARALLEL, groups.length) }, worker));
		} catch (error) {
			failed.abort();
			throw error;
		}
	}

	async #download(url: string, options: { maxBytes: number; signal: AbortSignal; range?: { start: number; end: number } }): Promise<Buffer> {
		const { maxBytes, signal, range } = options;
		const host = new URL(url).host;
		let response: Response;
		try {
			response = await (this.#options.fetchFn ?? fetch)(url, { signal, ...(range && { headers: { range: `bytes=${range.start}-${range.end - 1}` } }) });
		} catch (error) {
			signal.throwIfAborted();
			const cause = (error as Error).cause;
			throw new NodeError("origin_unavailable", `${host} could not be reached: ${cause instanceof Error ? cause.message : (error as Error).message}`);
		}
		if (response.status !== (range ? 206 : 200) || !response.body) {
			await response.body?.cancel();
			throw new NodeError("origin_unavailable", `${host} answered with HTTP ${response.status}`);
		}
		const chunks: Uint8Array[] = [];
		let size = 0;
		for await (const chunk of Readable.fromWeb(response.body as ReadableStream<Uint8Array>) as AsyncIterable<Uint8Array>) {
			size += chunk.length;
			if (size > maxBytes) throw new NodeError("too_large", `${host} sent more than ${maxBytes} bytes`);
			chunks.push(chunk);
		}
		if (range && size !== range.end - range.start) throw new NodeError("origin_unavailable", `${host} sent only a part of a package file`);
		return Buffer.concat(chunks);
	}
}

export function parseIndex(text: string): Map<string, { offset: number; length: number }> {
	const index = new Map<string, { offset: number; length: number }>();
	for (const line of text.split("\n")) {
		if (!line) continue;
		const [name, offset, length] = line.split(" ");
		const place = { offset: Number(offset), length: Number(length) };
		if (!name || !Number.isSafeInteger(place.offset) || !Number.isSafeInteger(place.length) || place.length < 0) throw new Error(`malformed package index line: ${line.slice(0, 200)}`);
		// The name becomes a file name here.
		if (name.includes("/") || name === "." || name === "..") continue;
		index.set(name, place);
	}
	return index;
}

/** The files a package names in its own text. Only a guess that saves restarts: what it misses, the engine asks for. */
export function relatedFiles(name: string, bytes: Uint8Array): string[] {
	if (!/\.(sty|cls|tex|def|cfg|clo|ltx|fd|code)$/.test(name)) return [];
	const text = Buffer.from(bytes).toString("latin1").replace(/(?<!\\)%.*$/gm, "");
	const found = new Set<string>();
	for (const [, command, list] of text.matchAll(/\\(RequirePackage|RequirePackageWithOptions|usepackage|LoadClass|LoadClassWithOptions|input|InputIfFileExists)\s*(?:\[[^\]]*\])?\s*\{([^{}\\#]{1,300})\}/g)) {
		for (const item of list!.split(",").map((part) => part.trim())) {
			if (!/^[\w.+-]+$/.test(item)) continue;
			if (command!.startsWith("LoadClass")) found.add(`${item}.cls`);
			else if (command === "input" || command === "InputIfFileExists") found.add(/\.\w+$/.test(item) ? item : `${item}.tex`);
			else found.add(`${item}.sty`);
		}
	}
	// `\input name.tex` without braces, as pgf writes it, and names passed through a package's own commands.
	for (const [file] of text.matchAll(/(?<![\w.+\\-])[\w+-][\w.+-]*\.(?:sty|cls|tex|def|cfg|clo|ltx|fd)\b/g)) if (file !== name) found.add(file);
	return [...found];
}
