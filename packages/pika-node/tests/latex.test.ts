import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { LATEX_CAPABILITY, type LatexCompileResult, type NodeMessage, parseClientMessage } from "@pika/protocol/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { Peer } from "../src/daemon.ts";
import { buildConfineLaunch, confine, type Launch, probeDocument, SEATBELT_PROFILE } from "../src/latex/confine.ts";
import { METADATA_MARK, readDiagnostics } from "../src/latex/diagnostics.ts";
import { collectProcessTree, parseProcStatLine, parseProcStatusRssBytes, parsePsTreeOutput, runLimited } from "../src/latex/run.ts";
import { LatexService } from "../src/latex/service.ts";
import { parseIndex, type Pins, relatedFiles, renderFontsConf } from "../src/latex/toolchain.ts";

const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function temporary(): string {
	const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "pika-latex-test-")));
	cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

/** Stands in for Tectonic: reads commands from the main file. It is not a TeX. */
const ENGINE = `#!/bin/sh
for last; do :; done
stem="\${last%.tex}"
if [ "$last" = format.tex ]; then mkdir -p formats; echo f > formats/x.fmt; exit 0; fi
echo "note: Running TeX ..."
if grep -q AUX "$last"; then
	echo "$*" >> runs.log
	if grep -q FRESH "$last" && [ -f "$stem.aux" ]; then echo "error: $last:1: Bad intermediate file"; exit 1; fi
	sed -n 's/^AUX //p' "$last" > "$stem.aux"
else echo run >> runs.aux; fi
if grep -q NEEDPKG "$last" && [ ! -f "$TECTONIC_CACHE_DIR/bundles/data/DIGEST/extra.sty" ]; then echo "note: downloading extra.sty"; sleep 5; exit 1; fi
if grep -q SLOW "$last"; then sleep 20; fi
if grep -q LINK "$last"; then ln -s "$(sed -n 's/^LINK //p' "$last")" "$stem.pdf"; exit 0; fi
if grep -q BROKEN "$last"; then echo "error: $last:1: Undefined control sequence"; exit 1; fi
if grep -q PANIC "$last"; then
	printf 'This is XeTeX, Version 3.141592653\npartial log before abort\n' > "$stem.log"
	printf "Fontconfig error: Cannot load default config file: No such file: (null)\n" >&2
	printf "thread 'main' panicked at crates/xetex_layout/src/fontconfig.rs:123:5:\nfailed to initialize fontconfig\nnote: run with \`RUST_BACKTRACE=1\` environment variable to display a backtrace\n" >&2
	exit 134
fi
if grep -q OOM_ABORT "$last"; then
	printf 'partial tex log\n' > "$stem.log"
	printf "memory allocation of 134217728 bytes failed\n" >&2
	exit 134
fi
cp "$last" "$stem.pdf"; echo log > "$stem.log"
`;

function setup(options: { probe?: () => Promise<string | undefined>; corrupt?: boolean } = {}) {
	const root = temporary();
	const digest = "d".repeat(64);
	const build = join(root, "build");
	mkdirSync(build);
	writeFileSync(join(build, "tectonic"), ENGINE.replace("DIGEST", digest), { mode: 0o755 });
	const archive = execFileSync("tar", ["-czf", "-", "-C", build, "tectonic"]);
	const [base, extra] = ["base file", "extra file"];
	const bundle = Buffer.from(base + extra);
	const index = `base.sty 0 ${base.length}\nextra.sty ${base.length} ${extra.length}\n`;
	const pins: Pins = {
		version: "test",
		archives: { [`${process.platform}-${process.arch}`]: { url: "https://engine.test/t.tar.gz", sha256: options.corrupt ? "0".repeat(64) : sha(archive) } },
		bundle: { url: "https://bundle.test/b.tar", digest, indexSha256: sha(index) },
		starterFiles: () => `base.sty ${sha(base)}\n`,
	};
	const requested: string[] = [];
	const fetchFn = (async (url: string, init?: RequestInit) => {
		const range = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get("range") ?? "");
		requested.push(url + (range ? `#${range[1]}` : ""));
		if (range) return new Response(bundle.subarray(Number(range[1]), Number(range[2]) + 1), { status: 206 });
		return new Response(new Uint8Array(url.endsWith(".index.gz") ? gzipSync(index) : archive));
	}) as typeof fetch;
	const launch: typeof confine = ({ program, workDir }, args, _limits, env): Launch => ({ file: program, args: [...args], env: { PATH: "/usr/bin:/bin", ...env }, cwd: workDir });
	const service = new LatexService({ directory: join(root, "docs"), toolsDirectory: join(root, "tools"), pins, fetchFn, launch, probe: options.probe ?? (async () => undefined), log: () => {} });
	cleanups.push(() => service.dispose());
	const messages: NodeMessage[] = [];
	const peer: Peer = { name: "t", closed: false, send: (message) => void messages.push(message), buffered: () => 0 };
	const compile = async (files: Record<string, string>, main = "main.tex", document = "doc1", quick = false): Promise<LatexCompileResult> => {
		const list = Object.entries(files).map(([path, text]) => ({ path, hash: sha(text), size: Buffer.byteLength(text) }));
		for (;;) {
			const result = (await service.request(peer, { type: "latex.compile", id: "1", document, main, files: list, ...(quick && { quick }) })) as LatexCompileResult;
			if (result.state !== "missing") return result;
			for (const hash of result.hashes) {
				const text = Object.values(files).find((item) => sha(item) === hash)!;
				await service.request(peer, { type: "latex.put", id: "1", document, hash, size: Buffer.byteLength(text), offset: 0, data: Buffer.from(text).toString("base64url") });
			}
		}
	};
	const work = (document = "doc1") => join(root, "docs", sha(document).slice(0, 32), "work");
	const quick = (text: string) => compile({ "main.tex": text }, "main.tex", "doc1", true);
	/** For documents with AUX: whether each run so far was a single pass. */
	const passes = () => readFileSync(join(work(), "runs.log"), "utf8").trimEnd().split("\n").map((args) => args.includes("-r 0"));
	return { root, service, peer, messages, requested, compile, work, quick, passes };
}
const done = (result: LatexCompileResult) => {
	if (result.state !== "done") throw new Error(`state is ${result.state}`);
	return result;
};

describe("LaTeX protocol", () => {
	it("refuses paths that leave the document", () => {
		const parse = (path: string) => parseClientMessage({ type: "latex.compile", id: "1", document: "d", main: path, files: [{ path, hash: "a".repeat(64), size: 1 }] }).ok;
		expect(parse("parts/a.tex")).toBe(true);
		for (const path of ["/etc/a.tex", "../a.tex", "a/../b.tex", "a//b.tex", "./a.tex", "a\\b.tex", "a\n.tex", ""]) expect(parse(path), path).toBe(false);
		expect(LATEX_CAPABILITY).toBe("latex");
	});
});

describe("LaTeX confinement rules", () => {
	it("passes paths as parameters, hands on no environment, and keeps the places apart", () => {
		const root = temporary();
		for (const name of ["cache", "work"]) mkdirSync(join(root, name));
		writeFileSync(join(root, "engine"), "");
		const places = { program: join(root, "engine"), cacheDir: join(root, "cache"), workDir: join(root, "work") };
		const limits = { cpuSeconds: 1, fileBytes: 1024, memoryBytes: 1024 };
		if (process.platform === "darwin") {
			const launch = confine(places, ["x.tex"], limits);
			expect(launch.args).toContain(`WORK=${places.workDir}`);
			expect(launch.env).toEqual({ PATH: "/usr/bin:/bin", HOME: "/var/empty", LANG: "C.UTF-8", TMPDIR: places.workDir });
			expect(SEATBELT_PROFILE).toContain("(deny default)");
			expect(SEATBELT_PROFILE).not.toContain(root);
		}
		expect(() => confine({ ...places, workDir: root }, [], limits)).toThrow(/apart/);
		symlinkSync(places.workDir, join(root, "link"));
		expect(() => confine({ ...places, workDir: join(root, "link") }, [], limits)).toThrow(/canonical/);
		expect(() => confine(places, [], limits, {}, "win32")).toThrow(/no confinement/);
	});

	it("passes FONTCONFIG_FILE and writable XDG_CACHE_HOME on Linux without mounting host paths or capping virtual address space with ulimit -v", () => {
		const root = temporary();
		for (const name of ["cache", "work"]) mkdirSync(join(root, name));
		writeFileSync(join(root, "engine"), "");
		const places = { program: join(root, "engine"), cacheDir: join(root, "cache"), workDir: join(root, "work") };
		const limits = { cpuSeconds: 120, fileBytes: 100 * 1024 * 1024, memoryBytes: 2048 * 1024 * 1024 };
		const launch = buildConfineLaunch(places, ["-X", "compile", "main.tex"], limits, { TECTONIC_CACHE_DIR: places.cacheDir }, "linux");
		expect(launch.env).toEqual({
			PATH: "/usr/bin:/bin",
			HOME: "/var/empty",
			LANG: "C.UTF-8",
			TMPDIR: places.workDir,
			FONTCONFIG_FILE: join(places.cacheDir, "fonts.conf"),
			XDG_CACHE_HOME: join(places.workDir, ".cache"),
			TECTONIC_CACHE_DIR: places.cacheDir,
		});
		const shellScript = launch.args[1]!;
		expect(shellScript).toContain("ulimit -c 0");
		expect(shellScript).toContain("ulimit -t 120");
		expect(shellScript).toContain(`ulimit -f ${Math.ceil(limits.fileBytes / 512)}`);
		expect(shellScript).not.toContain("ulimit -v");
		// Bubblewrap mounts only program (ro), cacheDir (ro), workDir (rw), and /proc, /dev, /var/empty.
		expect(launch.args).toContain("/usr/bin/bwrap");
		const roIdx = launch.args.indexOf("--ro-bind");
		expect(roIdx).toBeGreaterThan(-1);
		expect(launch.args).not.toContain("/etc");
		expect(launch.args).not.toContain("/usr/share/fonts");
		const cacheBindIdx = launch.args.indexOf(places.cacheDir);
		expect(launch.args[cacheBindIdx - 1]).toBe("--ro-bind");
		const workBindIdx = launch.args.indexOf(places.workDir);
		expect(launch.args[workBindIdx - 1]).toBe("--bind");
	});
});

describe("LaTeX service", () => {
	it("installs on first use, compiles, and serves the output", async () => {
		const { service, peer, messages, compile } = setup();
		expect(await service.status()).toMatchObject({ state: "absent" });
		const result = done(await compile({ "main.tex": "hello" }));
		expect(result.ok).toBe(true);
		const read = (await service.request(peer, { type: "latex.read", id: "1", document: "doc1", hash: result.pdf!.hash, offset: 0 })) as { data: string; eof: boolean };
		expect(Buffer.from(read.data, "base64url").toString()).toBe("hello");
		expect(read.eof).toBe(true);
		expect(await service.status()).toMatchObject({ state: "ready" });
		const steps = messages.map((message) => (message.type === "latex.progress" ? message.step : ""));
		expect([...new Set(steps)]).toEqual(["engine", "packages", "format", "compile"]);
	});

	it("refuses without confinement, before it downloads anything", async () => {
		const { service, requested, compile } = setup({ probe: async () => "no sandbox" });
		expect(await service.status()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("no sandbox") });
		await expect(compile({ "main.tex": "x" })).rejects.toThrow(/no sandbox/);
		expect(requested).toEqual([]);
	});

	it("installs nothing when the download is not the pinned one", async () => {
		const { root, compile } = setup({ corrupt: true });
		await expect(compile({ "main.tex": "x" })).rejects.toThrow(/SHA-256/);
		expect(readdirSync(join(root, "tools"))).toEqual([]);
	});

	it("sends an unchanged file once, and fetches a package the engine asks for", async () => {
		const { service, peer, messages, requested, compile } = setup();
		await compile({ "main.tex": "one", "figure.png": "pixels" });
		const next = await service.request(peer, { type: "latex.compile", id: "1", document: "doc1", main: "main.tex", files: [{ path: "main.tex", hash: sha("two"), size: 3 }, { path: "figure.png", hash: sha("pixels"), size: 6 }] });
		expect(next).toEqual({ state: "missing", hashes: [sha("two")] });
		expect(done(await compile({ "main.tex": "NEEDPKG" })).ok).toBe(true);
		expect(messages).toContainEqual(expect.objectContaining({ step: "fetch", name: "extra.sty" }));
		expect(requested.filter((url) => url.endsWith("#9"))).toHaveLength(1);
	});

	it("lets a newer request take over, and keeps an installation that typing overtakes", async () => {
		const { requested, compile } = setup();
		const first = compile({ "main.tex": "SLOW" });
		await expect.poll(() => requested.length).toBeGreaterThan(0);
		const second = compile({ "main.tex": "quick" });
		expect(await first).toEqual({ state: "superseded" });
		expect(done(await second).ok).toBe(true);
		expect(requested.filter((url) => url.startsWith("https://engine.test"))).toHaveLength(1);
		const slow = compile({ "main.tex": "SLOW" });
		await new Promise((resolve) => setTimeout(resolve, 300));
		const started = Date.now();
		expect(done(await compile({ "main.tex": "quick again" })).ok).toBe(true);
		expect(await slow).toEqual({ state: "superseded" });
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	it("stops when the only client that waits goes away", async () => {
		const { service, peer, compile } = setup();
		await compile({ "main.tex": "x" });
		const slow = compile({ "main.tex": "SLOW" });
		await new Promise((resolve) => setTimeout(resolve, 300));
		service.detachPeer(peer);
		expect(await slow).toEqual({ state: "superseded" });
		expect(service.active).toBe(false);
	});

	it("keeps intermediate files, restores sources, and drops removed ones", async () => {
		const { compile, work } = setup();
		await compile({ "main.tex": "x", "old/part.tex": "y" });
		writeFileSync(join(work(), "main.tex"), "changed by the engine");
		expect(done(await compile({ "main.tex": "x" })).ok).toBe(true);
		expect(readFileSync(join(work(), "main.tex"), "utf8")).toBe("x");
		expect(existsSync(join(work(), "old/part.tex"))).toBe(false);
		expect(readFileSync(join(work(), "runs.aux"), "utf8")).toBe("run\nrun\n");
		const broken = done(await compile({ "main.tex": "BROKEN" }));
		expect(broken).toMatchObject({ ok: false, diagnostics: [{ severity: "error", file: "main.tex", line: 1 }] });
		// They come back after the second try without them.
		expect(readFileSync(join(work(), "runs.aux"), "utf8")).toBe("run\nrun\nrun\n");
	});

	it("does one pass when that changes no intermediate file", async () => {
		const { quick, passes } = setup();
		const first = done(await quick("AUX a\none"));
		expect(first).toMatchObject({ ok: true });
		expect(first).not.toHaveProperty("provisional");
		const second = done(await quick("AUX a\ntwo"));
		expect(second).toMatchObject({ ok: true });
		expect(second).not.toHaveProperty("provisional");
		// Without a .aux file, the first one went the complete way.
		expect(passes()).toEqual([false, true]);
	});

	it("says that a result after one pass is provisional when intermediate files changed", async () => {
		const { compile, quick, passes } = setup();
		await quick("AUX a");
		expect(done(await quick("AUX b"))).toMatchObject({ ok: true, provisional: true });
		const complete = done(await compile({ "main.tex": "AUX b" }));
		expect(complete).toMatchObject({ ok: true });
		expect(complete).not.toHaveProperty("provisional");
		expect(passes()).toEqual([false, true, false]);
	});

	it("goes the complete way in the same request when the one pass fails", async () => {
		const { quick, passes, work } = setup();
		await quick("AUX a");
		const broken = done(await quick("AUX a\nBROKEN"));
		expect(broken).toMatchObject({ ok: false, diagnostics: [{ severity: "error", file: "main.tex", line: 1 }] });
		expect(broken).not.toHaveProperty("provisional");
		expect(passes()).toEqual([false, true, false, false]);
		expect(existsSync(join(work(), "main.aux"))).toBe(true);
		// An error that only the intermediate files caused.
		const cured = done(await quick("AUX a\nFRESH"));
		expect(cured).toMatchObject({ ok: true });
		expect(cured).not.toHaveProperty("provisional");
	});

	it("cancels a quick and a complete run for a newer request, but no complete one for a quick one of the same files", async () => {
		const { compile, quick } = setup();
		await quick("AUX a");
		const pause = () => new Promise((resolve) => setTimeout(resolve, 300));
		const slowQuick = quick("AUX a\nSLOW");
		await pause();
		const slowComplete = compile({ "main.tex": "AUX a\nSLOW 2" });
		expect(await slowQuick).toEqual({ state: "superseded" });
		await pause();
		const joined = quick("AUX a\nSLOW 2");
		await pause();
		expect(done(await quick("AUX a\nnew")).ok).toBe(true);
		expect(await Promise.all([slowComplete, joined])).toEqual([{ state: "superseded" }, { state: "superseded" }]);
	});

	it("never lets an older compile request whose confinement check finishes late supersede a newer one", async () => {
		const resolvers: (() => void)[] = [];
		let calls = 0;
		const { service, peer, compile } = setup({
			probe: () => {
				if (calls++ >= 2) return Promise.resolve(undefined);
				return new Promise<string | undefined>((resolve) => {
					resolvers.push(() => resolve(undefined));
				});
			},
		});
		// Pre-upload both blobs before racing two concurrent latex.compile calls while probe() is still unresolved.
		for (const text of ["OLD_DOC", "NEW_DOC"]) {
			await service.request(peer, {
				type: "latex.put",
				id: "put",
				document: "doc1",
				hash: sha(text),
				size: Buffer.byteLength(text),
				offset: 0,
				data: Buffer.from(text).toString("base64url"),
			});
		}
		const older = compile({ "main.tex": "OLD_DOC" });
		const newer = compile({ "main.tex": "NEW_DOC" });
		await expect.poll(() => resolvers.length).toBe(2);
		// Let the newer request's probe finish first, then the older request's probe.
		resolvers[1]!();
		await new Promise((resolve) => setTimeout(resolve, 10));
		resolvers[0]!();
		const [olderResult, newerResult] = await Promise.all([older, newer]);
		expect(olderResult).toEqual({ state: "superseded" });
		const newestDone = done(newerResult);
		expect(newestDone.ok).toBe(true);
		const read = (await service.request(peer, { type: "latex.read", id: "r", document: "doc1", hash: newestDone.pdf!.hash, offset: 0 })) as { data: string };
		expect(Buffer.from(read.data, "base64url").toString("utf8")).toBe("NEW_DOC");
	});

	it("shares same-tick cloud compiles across two windows, preserves queued blobs and outputs, and releases on detach", async () => {
		const { service } = setup();
		const peerA: Peer = { name: "winA", closed: false, send: () => {}, buffered: () => 0 };
		const peerB: Peer = { name: "winB", closed: false, send: () => {}, buffered: () => 0 };
		const upload = async (peer: Peer, text: string) => {
			await service.request(peer, {
				type: "latex.put",
				id: "p",
				document: "doc-tw",
				hash: sha(text),
				size: Buffer.byteLength(text),
				offset: 0,
				data: Buffer.from(text).toString("base64url"),
			});
		};
		const compileAs = (peer: Peer, text: string, quick = true) =>
			service.request(peer, {
				type: "latex.compile",
				id: "c",
				document: "doc-tw",
				main: "main.tex",
				files: [{ path: "main.tex", hash: sha(text), size: Buffer.byteLength(text) }],
				quick,
			}) as Promise<LatexCompileResult>;
		const readOut = async (peer: Peer, hash: string) => {
			const res = (await service.request(peer, { type: "latex.read", id: "r", document: "doc-tw", hash, offset: 0 })) as { data: string };
			return Buffer.from(res.data, "base64url").toString("utf8");
		};

		// Warm install + same-tick sharing between two windows.
		await upload(peerA, "SAME_TICK_TEXT");
		const [sameA, sameB] = await Promise.all([compileAs(peerA, "SAME_TICK_TEXT"), compileAs(peerB, "SAME_TICK_TEXT")]);
		const doneSameA = done(sameA);
		const doneSameB = done(sameB);
		expect(doneSameA.pdf!.hash).toBe(doneSameB.pdf!.hash);
		expect(await readOut(peerA, doneSameA.pdf!.hash)).toBe("SAME_TICK_TEXT");
		expect(await readOut(peerB, doneSameB.pdf!.hash)).toBe("SAME_TICK_TEXT");

		// Different texts queued concurrently: blobs for queued B are not pruned by A, and both outputs stay readable.
		await upload(peerA, "SLOW\nWIN_A_1");
		await upload(peerB, "WIN_B_1");
		await upload(peerA, "WIN_A_2");
		const slowA = compileAs(peerA, "SLOW\nWIN_A_1");
		await new Promise((resolve) => setTimeout(resolve, 150));
		const queuedB = compileAs(peerB, "WIN_B_1");
		await new Promise((resolve) => setTimeout(resolve, 30));
		const nextA = compileAs(peerA, "WIN_A_2");
		const [resSlowA, resB, resNextA] = await Promise.all([slowA, queuedB, nextA]);
		expect(resSlowA).toEqual({ state: "superseded" });
		const doneB = done(resB);
		const doneA = done(resNextA);
		expect(await readOut(peerB, doneB.pdf!.hash)).toBe("WIN_B_1");
		expect(await readOut(peerA, doneA.pdf!.hash)).toBe("WIN_A_2");

		// Detaching a solo peer immediately aborts its slow job and unblocks the queued window.
		await upload(peerA, "SLOW\nDETACH_A");
		await upload(peerB, "AFTER_DETACH_B");
		const detachSlow = compileAs(peerA, "SLOW\nDETACH_A");
		await new Promise((resolve) => setTimeout(resolve, 150));
		const afterDetach = compileAs(peerB, "AFTER_DETACH_B");
		await new Promise((resolve) => setTimeout(resolve, 30));
		const t0 = Date.now();
		service.detachPeer(peerA);
		expect(await detachSlow).toEqual({ state: "superseded" });
		const doneAfter = done(await afterDetach);
		expect(Date.now() - t0).toBeLessThan(5_000);
		expect(await readOut(peerB, doneAfter.pdf!.hash)).toBe("AFTER_DETACH_B");
	});

	it("follows no link that a run left behind", async () => {
		const { root, compile, work } = setup();
		const secret = join(root, "secret");
		writeFileSync(secret, "secret");
		await expect(compile({ "main.tex": `LINK ${secret}` })).rejects.toThrow();
		symlinkSync(root, join(work(), "parts"));
		expect(done(await compile({ "main.tex": "x", "parts/secret": "mine" })).ok).toBe(true);
		expect(readFileSync(secret, "utf8")).toBe("secret");
	});

	it("puts the replacement for \\DocumentMetadata only into the working copy", async () => {
		const { compile, work } = setup();
		await compile({ "main.tex": "\\DocumentMetadata{}\nrest" });
		const copy = readFileSync(join(work(), "main.tex"), "utf8");
		expect(copy).toMatch(/^\\ifdefined\\DocumentMetadata\\else.*\\fi \\DocumentMetadata\{\}\nrest$/);
	});

	it("refuses names that differ only in case, and a main file that is an option", async () => {
		const { compile } = setup();
		await expect(compile({ "main.tex": "x", "Main.tex": "y" })).rejects.toThrow(/same name/);
		await expect(compile({ "-Zshell-escape.tex": "x" }, "-Zshell-escape.tex")).rejects.toThrow(/main file/);
	});

	it("generates cacheDir/fonts.conf indexing the canonical bundle data dir during install and lazily if missing", async () => {
		const { root, compile } = setup();
		expect(done(await compile({ "main.tex": "hello" })).ok).toBe(true);
		const installRoot = join(root, "tools", `test-${"d".repeat(12)}`);
		const cacheDir = join(installRoot, "cache");
		const fontsConfPath = join(cacheDir, "fonts.conf");
		const expectedDataDir = join(cacheDir, "bundles", "data", "d".repeat(64));
		expect(existsSync(fontsConfPath)).toBe(true);
		const xml = readFileSync(fontsConfPath, "utf8");
		expect(xml).toBe(renderFontsConf(expectedDataDir));
		expect(xml).toContain(`<dir>${expectedDataDir}</dir>`);
		expect(xml).toContain('<cachedir prefix="xdg">fontconfig</cachedir>');
		expect(xml).not.toContain(".stage-");

		// Simulate an existing node install created before fonts.conf existed: next compile lazily restores it.
		rmSync(fontsConfPath);
		expect(existsSync(fontsConfPath)).toBe(false);
		expect(done(await compile({ "main.tex": "again" })).ok).toBe(true);
		expect(readFileSync(fontsConfPath, "utf8")).toBe(renderFontsConf(expectedDataDir));
	});

	it("preserves full Rust panic context and engine stderr alongside a partial .log on non-zero exit (code 134)", async () => {
		const { compile } = setup();
		const panicked = done(await compile({ "main.tex": "PANIC" }));
		expect(panicked.ok).toBe(false);
		expect(panicked.diagnostics).toHaveLength(1);
		const msg = panicked.diagnostics[0]!.message;
		expect(msg).toContain("code 134");
		expect(msg).toContain("thread 'main' panicked at crates/xetex_layout/src/fontconfig.rs:123:5:");
		expect(msg).toContain("failed to initialize fontconfig");
		// Both the partial .log and engine stderr output must be preserved in done.log.
		expect(panicked.log).toContain("partial log before abort");
		expect(panicked.log).toContain("Fontconfig error: Cannot load default config file");
		expect(panicked.log).toContain("failed to initialize fontconfig");

		// Non-panic SIGABRT (e.g., OOM allocation abort) preserves trailing output lines and partial .log too.
		const oom = done(await compile({ "main.tex": "OOM_ABORT" }));
		expect(oom.ok).toBe(false);
		expect(oom.diagnostics[0]!.message).toContain("memory allocation of 134217728 bytes failed");
		expect(oom.log).toContain("partial tex log");
		expect(oom.log).toContain("memory allocation of 134217728 bytes failed");
	});
});

describe("LaTeX diagnostics", () => {
	const read = (output: string, log = "", files: Record<string, string> = { "main.tex": "a\n\\ref{gone}\n" }, more: { bibLog?: string; base?: string } = {}) =>
		readDiagnostics({ output, log, bibLog: more.bibLog ?? "", sources: new Map(Object.entries(files)), base: more.base ?? "" });

	it("names the unknown command", () => {
		expect(read("note: Running TeX ...\nerror: main.tex:7: Undefined control sequence\nerror: halted on potentially-recoverable error as specified", "! Undefined control sequence.\nl.7 text \\nosuch\n               more")).toEqual([
			{ severity: "error", message: "Undefined control sequence \\nosuch", hints: [expect.any(String)], file: "main.tex", line: 7 },
		]);
	});
	it("resolves included files relative to the main file, and gives package errors no place", () => {
		const files = { "paper/main.tex": "", "paper/parts/a.tex": "" };
		expect(read("error: parts/a:3: Missing $ inserted", "", files, { base: "paper/" })[0]).toMatchObject({ file: "paper/parts/a.tex", line: 3 });
		expect(read("error: siunitx.sty:3: Bad", "", files)[0]).not.toHaveProperty("file");
	});
	it("explains a missing file and biber", () => {
		expect(read("error: main.tex:1: ! LaTeX Error: File `x.sty' not found.")[0]!.message).toBe("The file x.sty was not found.");
		expect(read("note: Running TeX ...\nnote: Running external tool biber ...\nerror: No such file or directory (os error 2)").map((item) => item.message)).toEqual([expect.stringContaining("biber")]);
	});
	it("reports missing labels and citations at their use, but not after an error", () => {
		const log = "LaTeX Warning: Reference `gone' on page 1 undefined on input line 2.\n";
		expect(read("", log)).toEqual([{ severity: "warning", message: "There is no label “gone”.", hints: [], file: "main.tex", line: 2 }]);
		expect(read("error: main.tex:1: Bad", log)).toHaveLength(1);
	});
	it("counts only the last pass, and only lines that stick out visibly", () => {
		const over = (pt: number) => `warning: main.tex:1: Overfull \\hbox (${pt}pt too wide) in paragraph at lines 1--1\n`;
		expect(read(`note: Running TeX ...\n${over(17)}note: Rerunning TeX because x ...\n${over(14)}${over(2)}`).map((item) => item.message)).toEqual(["This line sticks out of its column by 14 pt."]);
	});
	it("reports BibTeX errors and the ignored metadata", () => {
		expect(read("", `${METADATA_MARK}\n`, { "refs.bib": "" }, { bibLog: "I was expecting a `,' or a `}'---line 4 of file refs.bib\n" })).toMatchObject([
			{ severity: "error", file: "refs.bib", line: 4 },
			{ severity: "warning", message: expect.stringContaining("not tagged") },
		]);
	});
});

describe("LaTeX packages", () => {
	it("reads the index, without names that are paths", () => {
		expect([...parseIndex("a.sty 0 5\n../b 5 5\n").keys()]).toEqual(["a.sty"]);
		expect(() => parseIndex("a.sty x 5\n")).toThrow(/malformed/);
	});
	it("guesses which files a package will ask for", () => {
		const source = "\\RequirePackage[x]{one, two}\n% \\RequirePackage{no}\n\\input pgfa.code.tex\n\\LoadClass{base}";
		expect(relatedFiles("x.sty", Buffer.from(source)).sort()).toEqual(["base.cls", "one.sty", "pgfa.code.tex", "two.sty"]);
		expect(relatedFiles("x.otf", Buffer.from(source))).toEqual([]);
	});
	it("escapes XML special characters when rendering fonts.conf", () => {
		const xml = renderFontsConf(`/tmp/a&b/<dir>/"quote"/'apos'`);
		expect(xml).toContain("<dir>/tmp/a&amp;b/&lt;dir&gt;/&quot;quote&quot;/&apos;apos&apos;</dir>");
		expect(xml).toContain('<cachedir prefix="xdg">fontconfig</cachedir>');
	});
});

describe("the test document of the Linux confinement", () => {
	it("does not read from a file that did not open, because TeX would stop there", () => {
		const source = probeDocument("/in", "/out");
		expect(source.match(/\\openin\\f=\/(?:in|out) \\ifeof\\f\\else\\read\\f to\\x /g)).toHaveLength(2);
	});
});

describe("LaTeX process-tree memory limit across sessions/PGIDs", () => {
	it("parses ps and Linux /proc formats and sums RSS across bwrap --new-session descendant PGIDs", () => {
		const MiB = 1024 * 1024;
		// Simulate bwrap (pid 100, pgid 100) launching Tectonic in a new session (pid 101, ppid 100, pgid 101),
		// plus a Tectonic child (pid 102), a reparented member of pgid 101 (pid 103), and an unrelated host process (pid 200).
		const psOutput = [
			"  100    50   100    2048",
			"  101   100   101 1536000",
			"  102   101   101  614400",
			"  103     1   101   51200",
			"  104   101   999   10240",
			"  200     1   200 4096000",
			"  999     1   999 8192000",
		].join("\n");
		const samples = parsePsTreeOutput(psOutput);
		const tree = collectProcessTree(samples, 100);
		expect(tree).toBeDefined();
		expect(tree!.pids.sort((a, b) => a - b)).toEqual([100, 101, 102, 103, 104]);
		// Only rootPid (100) and descendant-owned PGID leaders (101) are included; foreign PGID 999 is NEVER pulled in.
		expect(tree!.pgids.sort((a, b) => a - b)).toEqual([100, 101]);
		expect(tree!.rssBytes).toBe((2048 + 1536000 + 614400 + 51200 + 10240) * 1024);
		expect(tree!.rssBytes).toBeGreaterThan(2048 * MiB);

		// Missing root/descendants returns undefined.
		expect(collectProcessTree(samples, 555)).toBeUndefined();

		// Linux /proc/<pid>/stat & /proc/<pid>/status parsers handle spaces/parens in comm and page-size-independent VmRSS.
		expect(parseProcStatLine("101 (bwrap (inner)) S 100 101 101 0 -1 4194304 0 0 0 0")).toEqual({
			pid: 101,
			ppid: 100,
			pgid: 101,
		});
		expect(parseProcStatusRssBytes("Name:\ttectonic\nVmSize:\t3145728 kB\nVmRSS:\t2097152 kB\nThreads:\t1\n")).toBe(2048 * MiB);
	});

	it("stops a live run on memory limit when a detached setsid grandchild exceeds the cap and kills the grandchild cleanly", async () => {
		const root = temporary();
		const MiB = 1024 * 1024;
		// Parent stays tiny (~40 MiB Node), spawns a detached grandchild in a NEW session/PGID that touches 96 MiB of RAM.
		// Limit is 96 MiB: strictly above the outer launcher PGID alone, strictly below parent + setsid grandchild.
		const grandchildScript = [
			"const buf = Buffer.alloc(96 * 1024 * 1024, 1);",
			"let acc = 0;",
			"const id = setInterval(() => { acc = (acc + buf[0]) & 255; }, 500);",
			"setTimeout(() => clearInterval(id), 15000);",
		].join(" ");
		const parentScript = [
			'const { spawn } = require("node:child_process");',
			`const child = spawn(process.execPath, ["-e", ${JSON.stringify(grandchildScript)}], { detached: true, stdio: "ignore" });`,
			'process.stdout.write("GRANDCHILD_PID=" + child.pid + "\\n");',
			"setTimeout(() => {}, 15000);",
		].join(" ");

		let grandchildPid: number | undefined;
		const isAlive = (pid: number): boolean => {
			try {
				process.kill(pid, 0);
				return true;
			} catch (error) {
				return (error as NodeJS.ErrnoException).code !== "ESRCH";
			}
		};
		try {
			const result = await runLimited(
				{ file: process.execPath, args: ["-e", parentScript], env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, cwd: root },
				{ timeoutMs: 10_000, memoryBytes: 96 * MiB, maxOutputBytes: MiB },
			);
			const match = /^GRANDCHILD_PID=(\d+)$/m.exec(result.output);
			expect(match).not.toBeNull();
			grandchildPid = Number.parseInt(match![1]!, 10);
			expect(result.stopped).toBe("memory");
			await expect.poll(() => isAlive(grandchildPid!), { timeout: 2_000 }).toBe(false);
		} finally {
			if (grandchildPid) {
				try {
					process.kill(-grandchildPid, "SIGKILL");
				} catch {
					// Already dead.
				}
				try {
					process.kill(grandchildPid, "SIGKILL");
				} catch {
					// Already dead.
				}
			}
		}
	});
});
