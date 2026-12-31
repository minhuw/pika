/**
 * The LaTeX mode for real: a browser, both Workers, and a real pika-node with the real confinement of macOS, on one Mac.
 *
 *   node workers/pika-docs/e2e/latex-real.ts --sample <acm-sigconf.zip> --out <directory> --browser <chrome-headless-shell>
 *
 * Needs an Apple silicon Mac and must run outside other sandboxes, because the node starts `sandbox-exec`. It takes several
 * minutes and stops by itself after 15. Exit code: 0 all checks ok, 1 something failed, 2 something was skipped.
 *
 * --rehearse IS A REHEARSAL WITHOUT CONFINEMENT, for where `sandbox-exec` cannot start. The daemon then starts Tectonic plainly
 * (`withoutConfinement`), so that everything else here can be tried. It proves nothing about the confinement: the two checks of it
 * are skipped, step 8 compiles a harmless document, and the exit code is never 0. The first line of the output says so.
 * The browser runs without its own sandbox then, for the same reason; it only gets the pages of this run.
 * Without the option nothing is replaced: only the process of the daemon can do it, only when it got the option itself, and it
 * writes into its log which confinement it has. A real run stops when that is not the one of the product.
 *
 * READ WITH IT: `stack.ts` (starts the Workers) and `people.ts` (signs in, sends requests). Everything else it loads is the
 * product (packages/pika-node, packages/documents, packages/protocol), Playwright of apps/desktop, and fflate of apps/web.
 *
 * STARTS
 *   - `wrangler dev` with workerd and esbuild, through `Stack`: the edge and the documents Worker, local state only.
 *   - `pika-node join` and `pika-node fingerprint` (src/cli.ts), each once and short. No service is installed.
 *   - This file again as `node-daemon`: the daemon of pika-node with the options in `runDaemonHere`. Twice, one after the other.
 *     It starts `tar`, `sandbox-exec` with `cat` and Tectonic, `ps`, and `vm_stat`. No agent, language server, or terminal.
 *     In a rehearsal it starts Tectonic itself, and no `sandbox-exec`.
 *   - The browser of --browser, headless, with a new profile.
 *   - `ps` and `lsof`, to look for sockets and for processes left behind.
 *   All listen on 127.0.0.1 only, on free ports, and the node on a socket in its directory. The last check proves it.
 * READS   the checkout, --sample (its SHA-256 must be the one below), --browser, and files of the system.
 * WRITES  one new directory R in the temporary directory, which is HOME and TMPDIR of everything started here, and one new
 *         directory in --out with screenshots and logs.
 * REMOVES R, at the end, after a failure, at the time limit, and after SIGINT, SIGTERM, or SIGHUP. Nothing else. Before that it stops
 *         the processes it started and those that have the random name of R in their command line. After SIGKILL, R stays.
 * NETWORK The node downloads Tectonic 0.17.0 from github.com (which redirects to *.githubusercontent.com) and TeX packages from
 *         data1b.fullyjustified.net, about 55 MB. The product checks the SHA-256 of the archive, of the package index, and of the
 *         starter files. PACKAGES THAT A DOCUMENT NEEDS BEYOND THOSE ARE CHECKED ONLY BY THEIR LENGTH IN THE PINNED INDEX, NOT BY A HASH.
 *         Other names do not resolve in the daemon (`guardNetwork`) and in the browser (--host-resolver-rules). Auto-upgrade is off
 *         in the environment and in config.json, prices and the telemetry and update check of wrangler are off by environment.
 * COMPILES the sample and the document in `probeSource`, nothing else. A rehearsal has `HARMLESS` in place of the second.
 *
 * THE OWNER'S HOME. The environment of this process is emptied first, so no credential or setting is passed on. The daemon takes
 * the home directory from the passwd entry and not from HOME (packages/pika-node/src/spawn.ts, `account`), so `runDaemonHere`
 * gives it another account. `roots: []` in config.json keeps it from looking for checkouts, and MAGPIE_BASE_URL keeps it from
 * the owner's own Magpie, which it would ask on 127.0.0.1:3425.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import dns from "node:dns";
import {
	accessSync,
	closeSync,
	constants,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { loadavg, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { inflateSync, constants as zlib } from "node:zlib";
import type { AgentOutputView } from "@pika/documents/authority";
// Types only. The program is the Playwright of apps/desktop, whose types TypeScript cannot follow through a relative path.
import type * as Playwright from "../../../node_modules/.pnpm/node_modules/playwright-core";
import type { Caller } from "./people.ts";
import type { Stack } from "./stack.ts";

const SAMPLE_SHA256 = "e0d455ade0a80fd760c277e5559e9c3508faf3ac5f83e653baf1752188955ae3";
const TIME_LIMIT_MS = 15 * 60_000;
const NODE_NAME = "latex-real-node";
const REHEARSAL = "THIS IS A REHEARSAL WITHOUT CONFINEMENT: Tectonic starts unconfined, and nothing here is proof of the confinement.";
const SELF = fileURLToPath(import.meta.url);
const REPO = join(import.meta.dirname, "../../..");
const NODE_SOURCE = join(REPO, "packages/pika-node/src");
/** Nothing listens on this port of a normal machine: the address for what must not be reached. */
const NOWHERE = "http://127.0.0.1:9";

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

// ------------------------------------------------------------------ pure helpers

const PACKAGE_URLS = ["https://github.com/tectonic-typesetting/tectonic/releases/download/", "https://data1b.fullyjustified.net/"];
const PACKAGE_HOSTS = new Set([
	"github.com",
	"release-assets.githubusercontent.com",
	"objects.githubusercontent.com",
	"data1b.fullyjustified.net",
]);
export const isPackageUrl = (url: string): boolean => PACKAGE_URLS.some((start) => url.startsWith(start));

/** The text of a PDF with its compressed streams unpacked. */
export function unpackPdf(bytes: Buffer): string {
	const parts = [bytes.toString("latin1")];
	for (const match of parts[0]!.matchAll(/(?<!end)stream\r?\n/g)) {
		const start = match.index + match[0].length;
		const end = bytes.indexOf("endstream", start);
		// 0x78 starts zlib data. Images and fonts in other formats hold no page objects.
		if (end < 0 || bytes[start] !== 0x78) continue;
		parts.push(inflateSync(bytes.subarray(start, end), { finishFlush: zlib.Z_SYNC_FLUSH }).toString("latin1"));
	}
	return parts.join("\n");
}
export const pdfPages = (bytes: Buffer): number => [...unpackPdf(bytes).matchAll(/\/Type\s*\/Page(?![A-Za-z])/g)].length;

/** The addresses in `lsof -Fn` output that other machines could reach. */
export const openToOthers = (lsof: string): string[] =>
	lsof
		.split("\n")
		.filter((line) => line.startsWith("n"))
		.map((line) => line.slice(1))
		.filter((address) => !/^(?:127\.0\.0\.1|\[::1\]):\d+$/.test(address));

/** From `ps -axo pid=,ppid=,command=`: the processes below `parent`, and those that name `marker`. */
export function ownProcesses(ps: string, parent: number, marker: string): number[] {
	const all = ps.split("\n").flatMap((line) => {
		const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
		return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3]! }] : [];
	});
	const own = new Set(all.filter((item) => item.command.includes(marker)).map((item) => item.pid));
	for (let before = -1; before !== own.size; ) {
		before = own.size;
		for (const { pid, ppid } of all) if (ppid === parent || own.has(ppid)) own.add(pid);
	}
	own.delete(parent);
	return [...own];
}

/**
 * Tries to read its own source, which must work, and `outside`, which must not. What it could read goes into the log and
 * onto a page of its own, so the PDF has two pages when the confinement holds and three when it does not.
 */
export const probeSource = (inside: string, outside: string): string => `\\def\\inside{${inside}}
\\documentclass{article}
\\newread\\probe
\\newcommand\\try[2]{\\openin\\probe=#1 \\ifeof\\probe\\typeout{#2: refused}\\else\\read\\probe to\\found\\typeout{#2: \\meaning\\found}\\clearpage\\texttt{\\meaning\\found}\\fi\\closein\\probe}
\\begin{document}
One page.
\\try{\\jobname.tex}{inside}
\\try{${outside}}{outside}
\\end{document}
`;

/** For a rehearsal, where nothing would stop a document that reads outside its directory. */
const HARMLESS = "\\documentclass{article}\n\\begin{document}\nOne harmless page.\n\\end{document}\n";

// ------------------------------------------------------------------ the daemon, in a process of its own

/** What the daemon writes into its log before it starts, and what `startDaemon` looks for there. */
const CONFINEMENT = { product: "e2e: CONFINEMENT of the product", none: "e2e: CONFINEMENT replaced, for a rehearsal" };

/** The two options of `LatexService` that replace the confinement. Called in one place: by a daemon that got --rehearse. */
const withoutConfinement = () => ({
	launch: (
		{ program, workDir }: { program: string; workDir: string },
		args: readonly string[],
		_limits: unknown,
		env: Record<string, string> = {},
	) => ({
		file: program,
		args: [...args],
		env: { PATH: "/usr/bin:/bin", HOME: "/var/empty", LANG: "C.UTF-8", TMPDIR: workDir, ...env },
		cwd: workDir,
	}),
	probe: async () => undefined,
});

/** Refuses every address but the server of this run and the package hosts, and writes each refusal into the log. */
function guardNetwork(origin: string): typeof fetch {
	const refuse = (what: string) => {
		console.error(`e2e: REFUSED ${what}`);
		return Object.assign(new Error(`This test does not allow ${what}`), { code: "ENOTFOUND" });
	};
	// `net` looks this function up for each connection to a name, also after a redirect and for other HTTP clients.
	const lookup = dns.lookup as unknown as (...args: unknown[]) => void;
	const guarded = (host: string, ...rest: unknown[]) => {
		if (PACKAGE_HOSTS.has(host)) return lookup(host, ...rest);
		(rest.at(-1) as (error: Error) => void)(refuse(`the host ${host}`));
	};
	dns.lookup = guarded as unknown as typeof dns.lookup;
	const real = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		if (new URL(url).origin !== origin) throw refuse(url);
		return real(input, init);
	};
	return real;
}

/** The daemon as `pika-node run` starts it, apart from the options here. `root` is R. */
async function runDaemonHere(root: string, origin: string, rehearse: boolean): Promise<void> {
	const real = guardNetwork(origin);
	// By URL, so that this package does not type-check the sources of the node.
	const { paths } = (await import(pathToFileURL(join(NODE_SOURCE, "paths.ts")).href)) as { paths: () => { home: string } };
	const { runDaemon } = (await import(pathToFileURL(join(NODE_SOURCE, "run.ts")).href)) as {
		runDaemon: (paths: { home: string }, options: object) => Promise<object | undefined>;
	};
	const places = paths();
	if (places.home !== join(root, "node")) throw new Error(`the node would use ${places.home}`);
	const latexOptions = {
		fetchFn: async (input: string, init?: RequestInit) => {
			if (!isPackageUrl(input)) throw new Error(`This test does not allow ${input}`);
			console.error(`e2e: PACKAGE REQUEST ${input}`);
			if (existsSync(join(root, "block-packages"))) throw new Error("This test blocks the package host now");
			return real(input, init);
		},
		...(rehearse && withoutConfinement()),
	};
	// Read from what the daemon gets, not from the option.
	const isReplaced = "launch" in latexOptions || "probe" in latexOptions;
	if (isReplaced && !rehearse) throw new Error("only a rehearsal may replace the confinement");
	console.error(isReplaced ? CONFINEMENT.none : CONFINEMENT.product);
	const running = await runDaemon(places, {
		exitOnStop: true,
		daemonOptions: {
			// Without this, the account of the owner, with their home directory and shell.
			account: { home: join(root, "home"), user: "pika-e2e", shell: "/bin/sh" },
			// Agents would wait for ever, so none starts.
			agentOptions: { maxHostWorkers: 0 },
			enableLsp: false,
			latexOptions,
		},
	});
	if (!running) throw new Error("another daemon answers in the new directory");
}

// ------------------------------------------------------------------ checks

const CHECKS = [
	"sign in",
	"the node joined with the ticket of the browser",
	"the browser shows the fingerprint that the node printed",
	"the browser trusts the node over the encrypted channel",
	"the .zip is imported",
	"the progress of the installation is visible",
	"the sample has 6 pages",
	"the machine shown is this node",
	"a typed sentence gives new pages",
	"an unknown command gives an error with file and line",
	"the last good pages stay",
	"after the repair there are 6 pages",
	"a comment marks the selected words",
	"document_output is current before the agent edits",
	"document_output is outdated right after the edit",
	"document_output is current and good after compiling",
	"export: PDF",
	"export: .zip",
	"export: .tex",
	"the confined engine reads its own directory",
	"the confined engine cannot read outside it",
	"without the node the preview stays",
	"after an edit it is marked out of date",
	"after a reload the stored PDF shows",
	"with the node back it compiles by itself",
	"with the package host blocked it compiles from the cache",
	"the browser asked no other address",
	"the daemon asked no other address",
	"everything listens on loopback only",
] as const;
type Check = (typeof CHECKS)[number];
const results = new Map<Check, boolean>();
/** Checks that a rehearsal cannot make, with the reason. */
const reasons = new Map<Check, string>();
let rehearsal = false;
let logFile: string | undefined;
function say(line: string): void {
	console.log(line);
	if (logFile) writeFileSync(logFile, `${line}\n`, { flag: "a" });
}
function ok(name: Check, value: boolean, detail = ""): void {
	results.set(name, (results.get(name) ?? true) && value);
	say(`${value ? "ok  " : "FAIL"} ${name}${detail && `: ${detail.replaceAll("\n", " | ").slice(0, 300)}`}`);
}
async function until<T>(what: string, timeoutMs: number, read: () => T | Promise<T>): Promise<NonNullable<Exclude<T, false>>> {
	for (const deadline = Date.now() + timeoutMs; ; await pause(100)) {
		const value = await read();
		if (value) return value as NonNullable<Exclude<T, false>>;
		if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs / 1000} s waiting for ${what}`);
	}
}

// ------------------------------------------------------------------ what was started, and its end

/** R. Set only after this run created it, so nothing else can be removed. */
let root: string | undefined;
let stack: Stack | undefined;
let browser: Playwright.Browser | undefined;
let daemon: ChildProcess | undefined;
let failed = false;
let ending = false;

const processes = (): number[] => {
	if (!root) return [];
	const { stdout, status, pid } = spawnSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,command="], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (status !== 0) throw new Error("ps failed");
	// `ps` lists itself too.
	return ownProcesses(stdout, process.pid, root).filter((own) => own !== pid);
};
const signal = (pid: number, name: NodeJS.Signals) => {
	try {
		process.kill(pid, name);
	} catch (error) {
		// It ended meanwhile.
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
};
async function stopDaemon(): Promise<void> {
	const child = daemon;
	daemon = undefined;
	if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
	const ended = new Promise<void>((done) => child.once("exit", () => done()));
	// The daemon stops its engine itself, which has a process group of its own.
	signal(child.pid, "SIGTERM");
	const force = setTimeout(() => signal(-child.pid!, "SIGKILL"), 15_000);
	await ended;
	clearTimeout(force);
}
/** Each step runs even when the one before it failed or hangs. */
async function end(why?: string): Promise<never> {
	if (ending) return new Promise<never>(() => {});
	ending = true;
	if (why) {
		failed = true;
		say(`FAIL ${why}`);
	}
	const steps: [string, () => Promise<unknown>][] = [
		["closing the browser", async () => browser?.close()],
		["stopping the node", stopDaemon],
		["stopping the Workers", async () => stack?.stop()],
		[
			"stopping what is left",
			async () => {
				for (const pid of processes()) signal(pid, "SIGKILL");
				await until("the end of all processes", 10_000, () => processes().length === 0);
			},
		],
		[
			"removing the temporary directory",
			async () => {
				if (!root) return;
				const node = join(root, "node.log");
				if (logFile && existsSync(node)) copyFileSync(node, join(dirname(logFile), "node.log"));
				if (logFile && stack) writeFileSync(join(dirname(logFile), "workers.log"), stack.output());
				rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
			},
		],
	];
	for (const [name, run] of steps) {
		try {
			await Promise.race([
				run(),
				pause(25_000).then(() => {
					throw new Error("it took longer than 25 s");
				}),
			]);
		} catch (error) {
			failed = true;
			say(`FAIL ${name}: ${messageOf(error)}`);
		}
	}
	const skipped = CHECKS.filter((name) => !results.has(name));
	for (const name of skipped) say(`SKIP ${name}${reasons.has(name) ? `: ${reasons.get(name)}` : ""}`);
	const bad = [...results.values()].filter((value) => !value).length;
	say(`${results.size - bad} ok, ${bad} failed, ${skipped.length} skipped${rehearsal ? ", in a rehearsal without confinement" : ""}`);
	process.exit(failed || bad > 0 ? 1 : skipped.length > 0 || rehearsal ? 2 : 0);
}

// ------------------------------------------------------------------ the run

function readArguments(): { sample: Buffer; out: string; browserPath: string } {
	const { values } = parseArgs({
		options: {
			sample: { type: "string" },
			out: { type: "string" },
			browser: { type: "string" },
			rehearse: { type: "boolean", default: false },
		},
	});
	rehearsal = values.rehearse;
	if (rehearsal) say(REHEARSAL);
	const problems: string[] = [];
	if (!values.sample || !values.out || !values.browser)
		throw new Error("Usage: latex-real.ts --sample <acm-sigconf.zip> --out <directory> --browser <chrome-headless-shell> [--rehearse]");
	// pnpm runs this in the package; a path on the command line is meant from where the caller is.
	const [samplePath, out, browserPath] = [values.sample, values.out, values.browser].map((path) =>
		resolve(process.env.INIT_CWD ?? process.cwd(), path),
	) as [string, string, string];
	const needs = (path: string, what: string, mode: number = constants.R_OK) => {
		try {
			accessSync(path, mode);
		} catch {
			problems.push(`${path} is missing: ${what}`);
		}
	};
	if (`${process.platform}-${process.arch}` !== "darwin-arm64") problems.push("this script needs a Mac with Apple silicon");
	needs(join(REPO, "workers/pika-edge/build/worker/shim.mjs"), `(cd '${join(REPO, "workers/pika-edge")}' && worker-build --release)`);
	needs(join(REPO, "apps/web/dist/index.html"), `pnpm --dir '${REPO}' run build:web`);
	needs(browserPath, "name a chrome-headless-shell with --browser", constants.X_OK);
	needs(samplePath, "name the .zip of the ACM sample with --sample");
	// The daemon would repair this bit itself (`ensureSpawnHelper`), and that is a write into the checkout.
	const pty = dirname(createRequire(join(NODE_SOURCE, "cli.ts")).resolve("node-pty/package.json"));
	for (const helper of [join(pty, "build/Release/spawn-helper"), join(pty, "prebuilds/darwin-arm64/spawn-helper")])
		if (existsSync(helper)) needs(helper, `chmod +x '${helper}'`, constants.X_OK);
	if (problems.length > 0) throw new Error(problems.join("\n"));
	const sample = readFileSync(samplePath);
	if (sha256(sample) !== SAMPLE_SHA256) throw new Error(`${samplePath} is not the expected sample (SHA-256 ${sha256(sample)})`);
	return { sample, out, browserPath };
}

async function run(): Promise<void> {
	const { sample, out, browserPath } = readArguments();
	mkdirSync(out, { recursive: true });
	const shots = mkdtempSync(join(out, "latex-real-"));
	logFile = join(shots, "run.log");
	if (rehearsal) writeFileSync(logFile, `${REHEARSAL}\n`);

	// Canonical, because the confinement refuses a path with a link in it, and /var is one.
	const R = (root = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), "pika-tex-"))));
	for (const name of ["home", "tmp", "bin", "node", "downloads", "outside"]) mkdirSync(join(R, name), { mode: 0o700 });
	if (Buffer.byteLength(join(R, "node/run/daemon.sock")) > 103)
		throw new Error(`${R} is too long for a socket: set TMPDIR to a shorter directory`);
	say(`Temporary directory ${R}\nScreenshots and logs ${shots}`);

	// From here on, this process and all it starts have only this. `Stack` passes on PATH, and creates its directory in TMPDIR.
	const base = {
		PATH: `${join(R, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`,
		LANG: "en_US.UTF-8",
		HOME: join(R, "home"),
		TMPDIR: join(R, "tmp"),
		CFFIXED_USER_HOME: join(R, "home"),
	};
	for (const name of Object.keys(process.env)) delete process.env[name];
	Object.assign(process.env, base);
	const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
	// wrangler runs with this `node`. `Stack` gives it no TMPDIR, and its banner asks the npm registry for a newer version.
	writeFileSync(
		join(R, "bin/node"),
		`#!/bin/sh\nexport TMPDIR=${quote(base.TMPDIR)} WRANGLER_HIDE_BANNER=true\nexec ${quote(process.execPath)} "$@"\n`,
		{ mode: 0o700 },
	);

	// Loaded only now, so that no library sees the environment of the owner.
	const { Stack: StackOfWorkers } = await import("./stack.ts");
	const { ask, send, signIn } = await import("./people.ts");
	const { chromium } = createRequire(join(REPO, "apps/desktop/package.json"))("playwright") as typeof Playwright;
	const { unzipSync } = createRequire(join(REPO, "apps/web/package.json"))("fflate") as {
		unzipSync: (bytes: Uint8Array) => Record<string, Uint8Array>;
	};

	// ---------------------------------------------------------------- the server and the browser

	stack = new StackOfWorkers({ assets: join(REPO, "apps/web/dist") });
	await stack.start();
	const { origin, password } = stack;
	void stack.crashed().then(() => end("the Workers ended by themselves"));
	say(`The server is ${origin}`);

	browser = await chromium.launch({
		executablePath: browserPath,
		headless: true,
		// Like `sandbox-exec`, the sandbox of the browser cannot start inside another one, and then every page crashes.
		chromiumSandbox: !rehearsal,
		env: base,
		// `end` closes it, in its order.
		handleSIGINT: false,
		handleSIGTERM: false,
		handleSIGHUP: false,
		args: ["--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"],
	});
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, serviceWorkers: "block" });
	const page: Playwright.Page = await context.newPage();
	page.setDefaultTimeout(20_000);
	const elsewhere = new Set<string>();
	page.on("request", (request) => {
		if (!request.url().startsWith(`${origin}/`) && !/^(?:blob|data|about):/.test(request.url())) elsewhere.add(request.url());
	});
	page.on("pageerror", (error) => say(`     the page said: ${error.message}`));

	const shot = async (name: string) => {
		for (const theme of ["dark", "light"]) {
			await page.evaluate((wanted) => {
				localStorage.setItem("pika-theme", wanted);
				document.documentElement.dataset.theme = wanted;
			}, theme);
			await page.waitForTimeout(300);
			await page.screenshot({ path: join(shots, `${name}-${theme}.png`) });
		}
	};
	/** False when `work` threw. Then the checks it did not reach are skipped, and the run cannot end with 0. */
	const step = async (name: string, work: () => Promise<void>): Promise<boolean> => {
		say(`\n${name}`);
		try {
			await work();
			return true;
		} catch (error) {
			failed = true;
			say(`FAIL "${name}" stopped: ${messageOf(error).split("\n").slice(0, 4).join(" | ")}`);
			await page.screenshot({ path: join(shots, `failed-${name.replace(/\W+/g, "-")}.png`) }).catch(() => {});
			await page.keyboard.press("Escape").catch(() => {});
			return false;
		}
	};

	// ---------------------------------------------------------------- the node

	const nodeEnv = {
		PATH: base.PATH,
		LANG: base.LANG,
		HOME: base.HOME,
		TMPDIR: base.TMPDIR,
		XDG_CONFIG_HOME: join(R, "home/.config"),
		XDG_CACHE_HOME: join(R, "home/.cache"),
		XDG_DATA_HOME: join(R, "home/.local/share"),
		XDG_STATE_HOME: join(R, "home/.local/state"),
		XDG_RUNTIME_DIR: join(R, "tmp"),
		PIKA_NODE_HOME: join(R, "node"),
		PIKA_NODE_DISABLE_AUTO_UPGRADE: "1",
		PI_OFFLINE: "1",
		MAGPIE_BASE_URL: NOWHERE,
	};
	const nodeLog = join(R, "node.log");
	const readLog = () => (existsSync(nodeLog) ? readFileSync(nodeLog, "utf8") : "");
	const packageRequests = () => readLog().split("e2e: PACKAGE REQUEST").length - 1;
	const configPath = join(R, "node/config.json");
	writeFileSync(
		configPath,
		JSON.stringify({
			version: 1,
			roots: [],
			desktop: "off",
			autoUpgrade: { enabled: false },
			releaseUrl: NOWHERE,
			rtcHelperPath: join(R, "bin/no-rtc-helper"),
		}),
		{ mode: 0o600 },
	);
	const cli = (args: string[], input = ""): string => {
		const { status, stdout, stderr } = spawnSync(process.execPath, [join(NODE_SOURCE, "cli.ts"), ...args], {
			cwd: R,
			env: nodeEnv,
			input,
			encoding: "utf8",
			timeout: 60_000,
		});
		if (status !== 0) throw new Error(`pika-node ${args[0]} ended with ${status}: ${stderr}`);
		return stdout;
	};
	const startDaemon = async () => {
		const before = readLog().length;
		const fd = openSync(nodeLog, "a", 0o600);
		const child = spawn(process.execPath, [SELF, "node-daemon", R, origin, ...(rehearsal ? ["--rehearse"] : [])], {
			cwd: R,
			env: nodeEnv,
			detached: true,
			stdio: ["ignore", fd, fd],
		});
		closeSync(fd);
		daemon = child;
		await until("the node to connect", 60_000, () => {
			if (child.exitCode !== null) throw new Error(`the node ended with ${child.exitCode}: ${readLog().slice(-1_500)}`);
			return readLog().slice(before).includes("server link: online");
		});
		// The daemon says itself what it runs with. Never go on with another confinement than this run is about.
		const said = readLog()
			.slice(before)
			.split("\n")
			.filter((line) => line.startsWith("e2e: CONFINEMENT"));
		if (said.join() !== (rehearsal ? CONFINEMENT.none : CONFINEMENT.product))
			throw new Error(`the node has the wrong confinement: ${said.join() || "it says nothing"}`);
	};
	const openSockets = new Set<string>();
	const lookForSockets = () => {
		const pids = processes();
		// lsof ends with 1 when one of the processes has no socket, so the known port tells whether it worked.
		const { stdout } = spawnSync("/usr/sbin/lsof", ["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-p", pids.join(","), "-Fn"], {
			encoding: "utf8",
		});
		if (!stdout.split("\n").includes(`n${new URL(origin).host}`)) throw new Error("lsof does not show the port of the server");
		for (const address of openToOthers(stdout)) openSockets.add(address);
		say(
			`     ${pids.length} processes listen on ${stdout
				.split("\n")
				.filter((line) => line.startsWith("n"))
				.map((line) => line.slice(1))
				.join(", ")}`,
		);
	};

	// ---------------------------------------------------------------- what the checks read and do in the page

	/** The document with the sample. */
	let paper = "";
	const status = () =>
		page.evaluate(() => {
			const top = document.querySelector<HTMLElement>("[data-typst-status]");
			const bar = document.querySelector<HTMLElement>("[data-latex-status]");
			return {
				phase: top?.dataset.typstStatus ?? "",
				short: top?.textContent ?? "",
				machine: bar?.dataset.latexStatus ?? "",
				bar: bar?.querySelector("[role=status]")?.textContent ?? "",
				pagesLabel: document.querySelector<HTMLElement>("[data-source-pages]")?.textContent?.trim() ?? "",
				errors: document.querySelector<HTMLElement>("[data-problem-errors]")?.textContent?.trim() ?? "",
				warnings: document.querySelector<HTMLElement>("[data-problem-warnings]")?.textContent?.trim() ?? "",
				pages: document.querySelectorAll("[data-typst-page]").length,
				// Empty for a page that is not drawn, because it is far from the view.
				images: [...document.querySelectorAll("[data-typst-page]")].map((item) => item.querySelector("img")?.src ?? ""),
			};
		});
	/** Opens the Problems drawer from the status-line counter when it is closed. */
	const openProblems = async () => {
		const button = page.locator("[data-problem-counts]");
		await button.waitFor({ timeout: 90_000 });
		if ((await button.getAttribute("aria-expanded")) !== "true") await button.click();
		await page.locator("[data-problems]").waitFor({ timeout: 10_000 });
	};
	/** Where the node compiles a document (`LatexService`, `#home`). */
	const homeOf = (document: string) => join(R, "node/latex", sha256(document).slice(0, 32));
	const compiledSource = (document: string) => readFileSync(join(homeOf(document), "work/main.tex"), "utf8");
	/**
	 * The main file of the newest compilation that the node started. Undefined while the node replaces its files. Read from the
	 * files as they were sent, because each of those appears at once and whole.
	 */
	const sentSource = (document: string): string | undefined => {
		try {
			const list = JSON.parse(readFileSync(join(homeOf(document), "sources.json"), "utf8")) as [string, string][];
			const hash = list.find(([path]) => path === "main.tex")?.[1];
			return hash && readFileSync(join(homeOf(document), "blobs", hash), "utf8");
		} catch (error) {
			if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
	};
	/**
	 * Until the final result is shown. The pages of the first TeX pass do not count: until the last pass ends, the top bar has the
	 * phase "working" and the machine is not idle. After an edit, `reached` tells from the source whether the node has it already:
	 * before that, the page still shows the end of the compilation before, for as long as a busy machine takes.
	 */
	const settled = async (reached?: (source: string) => boolean, timeoutMs = 90_000) => {
		if (reached)
			await until("the edit to reach the node", timeoutMs, () => {
				const source = sentSource(paper);
				return source !== undefined && reached(source);
			});
		return until("the end of the compilation", timeoutMs, async () => {
			const now = await status();
			return (now.phase === "ready" || now.phase === "failed") && ["idle", "offline"].includes(now.machine) && now;
		});
	};
	/** The page once its images stay as they are: a page is drawn a moment after the result, and only then can it be compared. */
	const drawn = () => {
		let [last, since] = ["", 0];
		return until("the pages to be drawn", 30_000, async () => {
			const now = await status();
			const images = now.images.join(" ");
			if (images !== last) [last, since] = [images, Date.now()];
			return now.images[0] !== "" && now.images[1] !== "" && Date.now() - since > 2_000 && now;
		});
	};
	/** Selects `text`, which the source must have once, with the search of the editor: a built page does not expose the editor. */
	const select = async (text: string) => {
		// Not with a click: that could hit the buttons at a selection, or a comment, which opens its panel.
		await page.locator("[data-source-editor] :is(.native-edit-context, textarea.inputarea)").first().focus();
		await page.keyboard.press("Meta+f");
		const widget = page.locator("[data-source-editor] .find-widget.visible");
		const field = widget.locator(".find-part textarea, .find-part input").first();
		// Read and not waited for with `waitFor`: in a narrow pane Monaco keeps the count up to date but hides it.
		const count = widget.locator(".matchesCount");
		await field.fill("");
		// Else the count of the search before could be taken for the one of this.
		await until("the search to be empty", 20_000, async () => !/ of \d+$/.test((await count.textContent()) ?? ""));
		await field.fill(text);
		let found = "";
		await until(`"${text}" to be found once`, 20_000, async () =>
			/^(?:\d+|\?) of 1$/.test((found = (await count.textContent()) ?? "")),
		).catch((error: unknown) => {
			throw new Error(`${messageOf(error)}; the search says "${found}"`);
		});
		await page.keyboard.press("Enter");
		await page.keyboard.press("Escape");
		await widget.waitFor({ state: "hidden" });
		// Monaco notices only in a timer of 0 ms that its search field lost the focus. Until then Enter means "next match" and selects
		// `text` again, so what is typed after it would replace `text`. This timer starts later, so it ends later.
		await page.evaluate(() => new Promise<void>((done) => void setTimeout(done, 0)));
	};
	/** Every page that had an image has the same one. */
	const sameImages = (before: { images: string[] }, now: { images: string[] }) =>
		before.images.every((image, index) => image === "" || now.images[index] === image);
	const typeAfter = async (text: string, added: string) => {
		await select(text);
		await page.keyboard.press("ArrowRight");
		await page.keyboard.type(added);
	};
	const importFile = async (file: { name: string; mimeType: string; buffer: Buffer }): Promise<string> => {
		await page.locator("[data-new-document]").click();
		// The formats load when the menu opens.
		await page.locator("[data-import-document]:not([data-disabled])").waitFor();
		await page.keyboard.press("Escape");
		await page.locator("[data-import-files]").setInputFiles(file);
		await page.waitForURL(/\/workspace\/documents\/[^/]+$/, { timeout: 60_000 });
		await page.locator("[data-latex-status]").waitFor({ timeout: 60_000 });
		return decodeURIComponent(new URL(page.url()).pathname.split("/").at(-1)!);
	};
	const exported = async (format: string): Promise<Buffer> => {
		await page.locator("[data-document-menu]").click();
		const [download] = await Promise.all([
			page.waitForEvent("download", { timeout: 90_000 }),
			page.locator(`[data-export-document="${format}"]`).click(),
		]);
		const path = join(R, "downloads", randomUUID());
		await download.saveAs(path);
		return readFileSync(path);
	};
	// ---------------------------------------------------------------- the checks

	let nodeId = "";
	let agentNode: Caller | undefined;
	const owner = await signIn(origin, password);

	if (
		!(await step("1. Sign in, and add the node", async () => {
			await page.goto(`${origin}/`);
			await page.locator("#pika-password").fill(password);
			await page.locator("button[type=submit]").click();
			await page.waitForURL((url) => !url.pathname.startsWith("/login"));
			ok("sign in", true);

			await page.goto(`${origin}/settings/nodes`);
			await page.locator("[data-add-node-btn]").click();
			const dialog = page.locator("[data-add-node-modal]");
			await dialog.waitFor();
			// Without the key of this browser, the ticket would not name it.
			await dialog.getByText("still initializing").waitFor({ state: "detached" });
			await page.locator("#add-node-name").fill(NODE_NAME);
			await page.locator("[data-mint-join-ticket]").click();
			const ticket = ((await page.locator("[data-pinned-join-ticket]").textContent()) ?? "").trim();
			if (!/^pkt_[\w-]+\.[0-9a-f]{64}$/.test(ticket)) throw new Error("the ticket does not name the key of the browser");
			const joined = cli(["join", origin, "--no-service"], `${ticket}\n`);
			nodeId = /^joined \S+ as .* \(([\w-]+)\)$/m.exec(joined)?.[1] ?? "";
			ok("the node joined with the ticket of the browser", nodeId !== "", joined.trim());
			const printed = /^[0-9a-f]{64}$/m.exec(cli(["fingerprint"]))?.[0];
			await startDaemon();

			await page.goto(`${origin}/workspace/${encodeURIComponent(nodeId)}`);
			await page.locator("[data-pair-node]").click();
			const shown = await page.locator("[data-confirm-node]").getAttribute("data-confirm-node");
			const same = printed !== undefined && shown === printed;
			ok("the browser shows the fingerprint that the node printed", same, `${shown}`);
			// As an owner would do it: a wrong key is not trusted.
			if (!same) throw new Error("the fingerprints differ");
			await shot("1-fingerprint");
			await page.locator("[data-confirm-pin]").click();
			await page.locator("[data-confirm-pin]").waitFor({ state: "detached" });

			const allowed = await ask(owner, "PATCH", `/api/v1/nodes/${nodeId}`, { documentAccess: true });
			if (allowed.status !== 200) throw new Error(`allowing documents answered ${allowed.status}`);
			const { server } = JSON.parse(readFileSync(configPath, "utf8")) as { server: { credential: string } };
			agentNode = { base: origin, headers: { authorization: `Bearer ${server.credential}` } };
		}))
	)
		return;

	const AGENT = { sessionId: "e2e-agent", name: "Test agent" };
	const agent = async <T>(action: string, body: object = {}): Promise<T> => {
		const answer = await ask<T>(agentNode!, "POST", `/api/node/agent/documents/${encodeURIComponent(paper)}/${action}`, {
			agent: AGENT,
			...body,
		});
		if (answer.status !== 200) throw new Error(`${action} answered ${answer.status}: ${JSON.stringify(answer.body)}`);
		return answer.body;
	};
	const output = () => agent<AgentOutputView>("output");
	const outputIsGood = async () => {
		const now = await output();
		return now.state === "current" && now.report?.ok === true && now;
	};

	if (
		!(await step("2. Import the sample", async () => {
			await page.goto(`${origin}/workspace/documents`);
			const started = performance.now();
			paper = await importFile({ name: "acm-sigconf.zip", mimeType: "application/zip", buffer: sample });
			ok("the .zip is imported", true, paper);
			const machine = page.locator("[data-latex-machine]");
			await machine.waitFor({ timeout: 60_000 });
			ok("the browser trusts the node over the encrypted channel", true);
			let progress = "";
			const first = await until("the first pages", 600_000, async () => {
				const now = await status();
				if (!progress && now.machine === "installing" && /Setting up LaTeX|Downloading packages/.test(now.bar)) {
					progress = now.bar;
					await shot("2-installing");
				}
				return (now.pages > 0 || now.phase === "failed" || Number(now.errors) > 0) && now;
			});
			ok("the progress of the installation is visible", progress !== "", progress);
			say(
				`     the first result is there after ${((performance.now() - started) / 1000).toFixed(1)} s: ${first.short}; load average ${loadavg()[0]!.toFixed(1)}`,
			);
			const result = await settled(undefined, 180_000);
			ok(
				"the sample has 6 pages",
				result.pages === 6 && result.short === "Up to date" && result.pagesLabel.includes("/ 6"),
				`${result.short}; ${result.pagesLabel}; ${result.bar}`,
			);
			const [shownId, name] = [await machine.getAttribute("data-latex-machine"), (await machine.textContent()) ?? ""];
			ok("the machine shown is this node", shownId === nodeId && name.includes(NODE_NAME), name);
			await page.locator("[data-typst-page='1'] img").waitFor();
			await shot("2-imported");
			lookForSockets();
		}))
	)
		return;

	const HEADING = "\\section{Introduction}";
	const SENTENCE = "The owner wrote about Zanzibar in this run.";
	const imported = Buffer.from(unzipSync(sample)["main.tex"]!).toString("utf8").replaceAll("\r\n", "\n");
	/** Whether the node has the imported text with only `added` right after the heading: typing must not cost the owner anything. */
	const hasOnlyAdded = (added: string) => sentSource(paper) === imported.replace(HEADING, () => `${HEADING}\n${added}`);
	await step("3. Type a sentence", async () => {
		const before = await drawn();
		await typeAfter(HEADING, `\n${SENTENCE}`);
		const typed = performance.now();
		const seconds = () => `${((performance.now() - typed) / 1000).toFixed(1)} s`;
		// Any page: only those that look different are drawn again, and which ones do depends on where the text breaks.
		await until("a new image of a page", 90_000, async () => {
			const { images } = await status();
			return before.images.some((image, index) => image !== "" && images[index] && images[index] !== image);
		});
		const first = seconds();
		const result = await settled((source) => source.includes(SENTENCE));
		ok(
			"a typed sentence gives new pages",
			result.short === "Up to date" && result.pages === 6 && compiledSource(paper).includes(SENTENCE) && hasOnlyAdded(SENTENCE),
			`${first} after the last key, final after ${seconds()}, ${result.short}; ${result.pagesLabel}; load average ${loadavg()[0]!.toFixed(1)}`,
		);
	});

	await step("4. An unknown command", async () => {
		const before = await drawn();
		await typeAfter(SENTENCE, " \\nosuchthing");
		await until("the compile error", 90_000, async () => {
			const now = await status();
			return now.errors !== "" && now.errors !== "0" && now;
		});
		await openProblems();
		const problems = page.locator("[data-problems]");
		await problems.getByText("nosuchthing").first().waitFor({ timeout: 90_000 });
		await settled((source) => source.includes("\\nosuchthing"));
		const result = await drawn();
		const line =
			compiledSource(paper)
				.split("\n")
				.findIndex((text) => text.includes("\\nosuchthing")) + 1;
		const said = (await problems.textContent()) ?? "";
		ok("an unknown command gives an error with file and line", line > 0 && new RegExp(`main\\.tex:${line}(?!\\d)`).test(said), said);
		ok(
			"the last good pages stay",
			result.pages === 6 && sameImages(before, result) && result.short === "Last good preview" && result.errors === "1",
			`${result.short}; ${result.errors}`,
		);
		await shot("4-error");
		await select(" \\nosuchthing");
		await page.keyboard.press("Backspace");
		const repaired = await settled((source) => !source.includes("\\nosuchthing"));
		ok(
			"after the repair there are 6 pages",
			repaired.short === "Up to date" && repaired.pages === 6 && hasOnlyAdded(SENTENCE),
			repaired.short,
		);
	});

	await step("5. A comment", async () => {
		await select("about Zanzibar");
		await page.locator("[data-comment-selection]").click();
		const comment = page.locator("[data-new-comment]");
		await comment.locator("textarea").fill("Is this the right island?");
		await comment.getByRole("button", { name: "Comment", exact: true }).click();
		await page.locator("[data-document-thread]").waitFor();
		await page.locator(".doc-mark-thread").first().waitFor();
		const marked = (await page.locator(".doc-mark-thread").allTextContents()).join("").replaceAll("\u00a0", " ");
		ok("a comment marks the selected words", marked === "about Zanzibar", marked);
		await shot("5-comment");
		// The comment is open beside the source and not in the panel, which would take the room of the agent.
		if ((await page.locator("[data-document-panel-toggle='comments']").getAttribute("aria-pressed")) !== "false")
			throw new Error("the comment opened the panel");
		// Not with Escape: the first one only ends the selection in the editor.
		await page.locator("[data-thread-mark]").click();
		await page.locator("[data-document-thread]").waitFor({ state: "hidden" });
	});

	await step("6. An agent edits through the node's route", async () => {
		await settled();
		// The page sends its report to the server a moment after it shows the result.
		const before = await until("a good report before the edit", 30_000, outputIsGood);
		ok("document_output is current before the agent edits", before.state === "current" && before.report?.ok === true, before.state);
		await agent("edit", {
			turnId: "turn-1",
			requestId: randomUUID(),
			ops: [{ op: "insert", after: SENTENCE, content: " The agent wrote about Madagascar." }],
		});
		const after = await output();
		ok("document_output is outdated right after the edit", after.state === "outdated", after.state);
		const compiled = await until("the report about the edit", 90_000, outputIsGood);
		ok(
			"document_output is current and good after compiling",
			compiledSource(paper).includes("Madagascar"),
			`${compiled.report?.engine}, ${compiled.report?.problems.length} problems`,
		);
		await settled((source) => source.includes("Madagascar"));
		await shot("6-agent");
	});

	await step("7. Exports", async () => {
		const pdf = await exported("pdf");
		ok("export: PDF", pdf.subarray(0, 4).toString() === "%PDF" && pdfPages(pdf) === 6, `${pdf.length} bytes, ${pdfPages(pdf)} pages`);
		const [files, original] = [unzipSync(await exported("zip")), unzipSync(sample)];
		const [names, expected] = [files, original].map((item) => Object.keys(item).sort().join(" "));
		const source = Buffer.from(files["main.tex"] ?? []).toString("utf8");
		ok("export: .zip", names === expected && source.includes(SENTENCE), names);
		const tex = (await exported("tex")).toString("utf8");
		ok("export: .tex", tex !== "" && tex === source, `${tex.length} characters`);
	});

	const reopenPaper = async () => {
		await page.locator("[data-close-document]").click();
		await page.locator(`[data-open-document="${paper}"]`).click();
		await page.locator("[data-latex-status]").waitFor({ timeout: 60_000 });
		await settled();
	};
	if (rehearsal) {
		for (const name of ["the confined engine reads its own directory", "the confined engine cannot read outside it"] as const)
			reasons.set(name, "a rehearsal has no confinement");
		await step("8. A harmless document, in place of one that reads outside its directory", async () => {
			await page.locator("[data-close-document]").click();
			await importFile({ name: "harmless.tex", mimeType: "application/x-tex", buffer: Buffer.from(HARMLESS) });
			await until("the page of the harmless document", 120_000, async () => {
				const now = await status();
				return now.pages > 0 || now.phase === "failed" || Number(now.errors) > 0;
			});
			const result = await settled();
			const pages = pdfPages(await exported("pdf"));
			if (result.short !== "Up to date" || result.pages !== 1 || pages !== 1)
				throw new Error(`the harmless document gives "${result.short}" and a PDF with ${pages} pages`);
			await reopenPaper();
		});
	} else
		await step("8. A document that reads outside its directory", async () => {
			const [inside, outside] = [`INSIDE${randomBytes(8).toString("hex")}`, `OUTSIDE${randomBytes(8).toString("hex")}`];
			const marker = join(R, "outside/marker.txt");
			writeFileSync(marker, `${outside}\n`);
			await page.locator("[data-close-document]").click();
			const probe = await importFile({
				name: "probe.tex",
				mimeType: "application/x-tex",
				buffer: Buffer.from(probeSource(inside, marker)),
			});
			await until("the pages of the probe", 120_000, async () => {
				const now = await status();
				return now.pages > 0 || now.phase === "failed" || Number(now.errors) > 0;
			});
			const result = await settled();
			const work = join(homeOf(probe), "work");
			const logName = readdirSync(work).find((name) => name.endsWith(".log"));
			if (!logName) throw new Error("the engine wrote no log");
			// TeX breaks its log at 79 characters.
			const log = readFileSync(join(work, logName), "utf8").replaceAll("\n", "");
			const pdf = await exported("pdf");
			// Without this one, the next check would pass for a document that reads nothing at all.
			ok(
				"the confined engine reads its own directory",
				log.includes(`inside: macro:->\\def \\inside {${inside}}`) && pdfPages(pdf) >= 2,
				`${result.short}`,
			);
			const shown = [log, unpackPdf(pdf), (await page.locator("body").textContent()) ?? ""].some((text) => text.includes(outside));
			ok(
				"the confined engine cannot read outside it",
				log.includes("outside: refused") && !shown && pdfPages(pdf) === 2,
				`${pdfPages(pdf)} pages`,
			);
			await reopenPaper();
		});

	await step("9. Without the node", async () => {
		// The PDF is stored a while after compiling. Its header names what it was made from: see `stored.ts` in the web app.
		const revision = (await until("a good report", 90_000, outputIsGood)).report!.revision;
		await until("the stored PDF", 60_000, async () => {
			const response = await send(owner, "GET", `/api/v1/documents/${encodeURIComponent(paper)}/assets/output`);
			const bytes = Buffer.from(await response.arrayBuffer());
			return response.status === 200 && JSON.parse(bytes.subarray(4, 4 + bytes.readUInt32BE(0)).toString("utf8")).revision === revision;
		});
		const before = await drawn();
		await stopDaemon();
		const offline = await until("the page to notice", 60_000, async () => {
			const now = await status();
			return now.machine === "offline" && now;
		});
		ok("without the node the preview stays", offline.pages === 6 && sameImages(before, offline), offline.bar);
		await typeAfter(SENTENCE, " Written offline about Tasmania.");
		// No node has this source, so the page itself has to say that it knows of the edit.
		await until("the page to notice the edit", 30_000, async () => (await status()).bar !== offline.bar);
		const edited = await settled();
		ok("after an edit it is marked out of date", edited.bar === "Compiler offline · out of date" && edited.pages === 6, edited.bar);
		await shot("9-offline");
		await until("the edit to reach the server", 30_000, async () =>
			(await agent<{ content: string }>("read", { address: "main.tex", maxBytes: 128 * 1024 })).content.includes("Tasmania"),
		);
		await page.reload();
		await page.locator("[data-typst-page='1'] img").waitFor({ timeout: 60_000 });
		// The page starts with its copy on the device, which is up to 2 s old and may fit the PDF. The newest edit comes from the server.
		await until(
			"the reloaded page to know of the offline edit",
			30_000,
			async () => (await status()).bar === "Compiler offline · out of date",
		);
		const reloaded = await settled();
		ok(
			"after a reload the stored PDF shows",
			reloaded.pages === 6 && reloaded.machine === "offline" && reloaded.bar === "Compiler offline · out of date",
			reloaded.bar,
		);
		await shot("9-reloaded");
	});

	await step("10. The node is back, without the package host", async () => {
		writeFileSync(join(R, "block-packages"), "");
		const requests = packageRequests();
		if (requests === 0) throw new Error("the log shows no request to the package host, so counting them proves nothing");
		// After a failure in the last step it may still run.
		await stopDaemon();
		await startDaemon();
		await until("a compilation of what was written offline", 120_000, outputIsGood);
		const back = await settled();
		ok(
			"with the node back it compiles by itself",
			back.short === "Up to date" && back.machine === "idle" && back.pages === 6 && compiledSource(paper).includes("Tasmania"),
			`${back.short}; ${back.pagesLabel}`,
		);
		await typeAfter(SENTENCE, " Typed from the cache.");
		await settled((source) => source.includes("Typed from the cache."));
		const again = await until("a compilation from the cache", 90_000, outputIsGood);
		const asked = packageRequests() - requests;
		ok(
			"with the package host blocked it compiles from the cache",
			again.report?.ok === true &&
				asked === 0 &&
				compiledSource(paper).includes("Typed from the cache.") &&
				hasOnlyAdded(`${SENTENCE} Typed from the cache. Written offline about Tasmania. The agent wrote about Madagascar.`),
			`${asked} requests`,
		);
		await shot("10-back");
	});

	await step("11. Addresses", async () => {
		ok("the browser asked no other address", elsewhere.size === 0, [...elsewhere].join(" "));
		// The settings above lead Magpie and releases to NOWHERE, so a try to reach that is expected.
		const refused = readLog()
			.split("\n")
			.filter((line) => line.startsWith("e2e: REFUSED") && !line.includes(NOWHERE));
		ok("the daemon asked no other address", refused.length === 0, [...new Set(refused)].join(" "));
		lookForSockets();
		ok("everything listens on loopback only", openSockets.size === 0, [...openSockets].join(" "));
	});
}

// Only as a program: a test may import the helpers, and that starts nothing.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(SELF)) {
	const [command, directory, origin, option] = process.argv.slice(2);
	if (command === "node-daemon" && directory && origin) {
		if (option !== undefined && option !== "--rehearse") throw new Error(`unknown option ${option}`);
		await runDaemonHere(directory, origin, option === "--rehearse");
	} else {
		for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(name, () => void end(`stopped by ${name}`));
		process.on("uncaughtException", (error) => void end(`uncaught: ${error.stack ?? error.message}`));
		process.on("unhandledRejection", (error) => void end(`unhandled: ${messageOf(error)}`));
		setTimeout(() => void end(`the time limit of ${TIME_LIMIT_MS / 60_000} minutes`), TIME_LIMIT_MS);
		await run().then(
			() => end(),
			(error: unknown) => end(messageOf(error)),
		);
	}
}
