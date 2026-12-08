import * as fs from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizeFileToolPath, resolveCanonicalPath } from "../policy.ts";
import { readRegistry } from "../registry.ts";
import { bashExternalWritePaths, bashWritePaths } from "./support/policy-helpers.ts";
import {
	assertAllowedUnprompted,
	assertBlockedAndPrompted,
	BRACED_HOME,
	createScratchSandbox,
	ed,
	loadToolCallHandler,
	makeHandlerCtx,
	pinTempHome,
	type ScratchSandbox,
	type ScratchSessionHarness,
	sh,
	type ToolCallHandler,
	w,
} from "./support/session-harness.ts";

let sb: ScratchSandbox;
beforeEach(async () => {
	sb = await createScratchSandbox("pi-workspace-at-prefix-");
});
afterEach(async () => sb.cleanup());

const withHeadless = <T>(fn: (h: ScratchSessionHarness) => Promise<T>) =>
	sb.withSession({ binding: "headless", api: "workspace-at-prefix-api", provider: "workspace-at-prefix", settleSweeps: false }, fn);
const headlessCtx = () => makeHandlerCtx(sb.projectCwd, { hasUI: false, sessionId: "at-prefix-session" });

async function expectFileToolsBlocked(toolCall: ToolCallHandler, cases: readonly [spelling: string, target: string][]) {
	for (const [spelling, target] of cases)
		for (const toolName of ["write", "edit"]) {
			const res = await toolCall({ toolName, input: { path: spelling } }, headlessCtx());
			expect(res, `${toolName} ${spelling}`).toMatchObject({ block: true });
			expect(res?.reason, `${toolName} ${spelling}`).toContain(`Blocked write outside project working directory: "${target}"`);
		}
}

describe("workspace write guard — paths Pi's write and edit tools resolve differently from a plain path", () => {
	it.each(["write", "edit"] as const)(
		"blocks %s calls whose @ or file:// path leaves the project, naming the real target",
		async (toolName) => {
			const t = (n: string) => path.join(sb.outsideDir, n);
			const cases = [
				[`@${t("at-absolute.txt")}`, t("at-absolute.txt")],
				["@../outside/at-parent.txt", t("at-parent.txt")],
				[`file://${t("file-url.txt")}`, t("file-url.txt")],
				[`@file://${t("at-file-url.txt")}`, t("at-file-url.txt")],
			] as const;
			await Promise.all(cases.map(([, target]) => writeFile(target, "original\n", "utf8")));
			await withHeadless(async (h) => {
				await h.runTurns([
					cases.map(([spelling]) => (toolName === "write" ? w(spelling, "escaped\n") : ed(spelling, "original", "escaped"))),
				]);
				const results = h.toolResults();
				expect(results).toHaveLength(cases.length);
				for (const [i, [spelling, target]] of cases.entries()) {
					expect(results[i]!.text, spelling).toContain(
						`Blocked write outside project working directory: "${resolveCanonicalPath(target)}"`,
					);
					expect([results[i]!.isError, await readFile(target, "utf8")], spelling).toEqual([true, "original\n"]);
				}
				expect(fs.readdirSync(sb.outsideDir).sort()).toEqual(cases.map(([, target]) => path.basename(target)).sort());
			});
		},
	);

	it("blocks @~ write and edit calls exactly like their plain home paths", async () => {
		const toolCall = loadToolCallHandler();
		const home = resolveCanonicalPath(os.homedir());
		const cases: [string, string][] = [
			["@~/pi-workspace-at-prefix/f.txt", path.join(home, "pi-workspace-at-prefix", "f.txt")],
			["@~", home],
		];
		await expectFileToolsBlocked(toolCall, cases);
		for (const toolName of ["write", "edit"])
			for (const [spelling] of cases)
				expect(await toolCall({ toolName, input: { path: spelling } }, headlessCtx())).toEqual(
					await toolCall({ toolName, input: { path: spelling.slice(1) } }, headlessCtx()),
				);
	});

	it("prompts with the real target and records it as the allowed path", async () => {
		const toolCall = loadToolCallHandler();
		const titles: string[] = [];
		const ctx = makeHandlerCtx(sb.projectCwd, {
			hasUI: true,
			prompts: titles,
			choice: "Allow for this session",
			sessionId: "at-prefix-session",
		});

		expect(await toolCall({ toolName: "write", input: { path: `@${sb.outsideDir}/allowed.txt` } }, ctx)).toBeUndefined();
		expect(titles).toEqual([`Allow write outside project (${path.join(resolveCanonicalPath(sb.outsideDir), "allowed.txt")})?`]);
		for (const spelling of [path.join(sb.outsideDir, "allowed.txt"), `file://${sb.outsideDir}/allowed.txt`])
			expect(await toolCall({ toolName: "edit", input: { path: spelling } }, ctx), spelling).toBeUndefined();
		expect(titles).toHaveLength(1);
	});

	it("blocks a file:// URL that cannot name a local file", async () => {
		const toolCall = loadToolCallHandler();
		const url = `file://remote-host${sb.outsideDir}/f.txt`;
		for (const toolName of ["write", "edit"]) {
			const res = await toolCall({ toolName, input: { path: url } }, headlessCtx());
			expect(res, toolName).toMatchObject({ block: true });
			expect(res?.reason).toContain(url);
		}
	});

	it("normalizes a write or edit path the way Pi's file tools do", () => {
		const home = os.homedir();
		for (const [raw, normalized] of [
			["src/plain.txt", "src/plain.txt"],
			["@src/plain.txt", "src/plain.txt"],
			["@/abs/f.txt", "/abs/f.txt"],
			["@../f.txt", "../f.txt"],
			["@~", home],
			["@~/f.txt", path.join(home, "f.txt")],
			["file:///abs/with%20space.txt", "/abs/with space.txt"],
			["@file:///abs/f.txt", "/abs/f.txt"],
			["@@/abs/f.txt", "@/abs/f.txt"],
			[" @/abs/f.txt", " @/abs/f.txt"],
			["\u00A0@/abs/f.txt", " @/abs/f.txt"],
			["@src/screen\u202Fshot.txt", "src/screen shot.txt"],
			["FILE:///abs/f.txt", "FILE:///abs/f.txt"],
		])
			expect(normalizeFileToolPath(raw), JSON.stringify(raw)).toBe(normalized);
	});

	it("keeps in-project @ spellings allowed and bash words literal", async () => {
		expect(bashWritePaths("echo shell > @at-name.txt", sb.projectCwd)).toEqual([
			path.join(resolveCanonicalPath(sb.projectCwd), "@at-name.txt"),
		]);
		expect(
			bashExternalWritePaths(
				`echo shell > @${sb.outsideDir}/f.txt; touch @~/f.txt @../f.txt; mkdir -p file://${sb.outsideDir}/d`,
				sb.projectCwd,
			),
		).toEqual([]);

		await withHeadless(async (h) => {
			await h.runTurns([
				[
					w("@src/at-relative.txt", "v1\n"),
					w("@.pi/scratch/at-ws/notes.txt", "notes\n"),
					w(`@@${sb.outsideDir}/double-at.txt`, "double\n"),
					w(` @${sb.outsideDir}/spaced.txt`, "spaced\n"),
				],
				[ed("@src/at-relative.txt", "v1", "v2"), sh("echo shell > @at-name.txt")],
			]);
			expect(h.toolResults().filter((r) => r.isError)).toEqual([]);
			const readP = (...parts: string[]) => readFile(path.join(sb.projectCwd, ...parts), "utf8");
			expect([await readP("src", "at-relative.txt"), await readFile(sb.ws("at-ws", "notes.txt"), "utf8")]).toEqual(["v2\n", "notes\n"]);
			expect([await readP(`@${sb.outsideDir}`, "double-at.txt"), await readP(` @${sb.outsideDir}`, "spaced.txt")]).toEqual([
				"double\n",
				"spaced\n",
			]);
			expect([await readP("@at-name.txt"), (await readRegistry(sb.projectCwd)).map((e) => e.name), fs.readdirSync(sb.outsideDir)]).toEqual([
				"shell\n",
				["at-ws"],
				[],
			]);
		});
	});
});

describe("workspace write guard — a write or edit path is taken literally once Pi has normalized it", () => {
	let restoreHome: () => void;
	let canonicalRoot: string;

	beforeEach(async () => {
		({ restore: restoreHome } = await pinTempHome(path.join(sb.sandboxRoot, "home", "user")));
		canonicalRoot = resolveCanonicalPath(sb.sandboxRoot);
	});
	afterEach(() => restoreHome());

	const r = (...parts: string[]) => path.join(canonicalRoot, ...parts);
	const homeSpellings = (n: string) => [
		`a/$HOME/../../../outside/${n}`,
		`a/${BRACED_HOME}/../../../outside/${n}`,
		`@a/$HOME/../../../outside/${n}`,
	];

	it("blocks $HOME spellings of an outside file in a real session, creating and changing nothing", async () => {
		const existing = path.join(sb.outsideDir, "existing.txt");
		await writeFile(existing, "original\n", "utf8");
		await withHeadless(async (h) => {
			await h.runTurns([
				[
					...homeSpellings("created.txt").map((p) => w(p, "escaped\n")),
					...homeSpellings("existing.txt").map((p) => ed(p, "original", "escaped")),
				],
			]);
			const results = h.toolResults();
			expect(results).toHaveLength(6);
			for (const [i, res] of results.entries()) {
				const target = r("outside", i < 3 ? "created.txt" : "existing.txt");
				expect(res.isError, `call ${i}`).toBe(true);
				expect(res.text, `call ${i}`).toContain(`Blocked write outside project working directory: "${target}"`);
			}
			expect([await readFile(existing, "utf8"), fs.readdirSync(sb.outsideDir)]).toEqual(["original\n", ["existing.txt"]]);
		});
	});

	it.each(["write", "edit"] as const)(
		"blocks %s calls with $HOME spellings of an outside file, or prompts with the real target",
		async (toolName) => {
			const target = r("outside", "f.txt");
			await assertBlockedAndPrompted(
				loadToolCallHandler(),
				toolName,
				sb.projectCwd,
				homeSpellings("f.txt").map((p) => [{ path: p }, target]),
			);
		},
	);

	it("judges a leading space or wrapping quotes as part of the path, not as a /tmp path", async () => {
		await expectFileToolsBlocked(loadToolCallHandler(), [
			[" /../../tmp/probe/f.txt", r("tmp", "probe", "f.txt")],
			["'/../../tmp/probe/q.txt'", r("tmp", "probe", "q.txt'")],
			['"/../../tmp/probe/d.txt"', r("tmp", "probe", 'd.txt"')],
		]);
	});

	it("judges a path that is only a space, or ends in one, as the file of that name", async () => {
		await mkdir(path.join(sb.projectCwd, "dir"), { recursive: true });
		await Promise.all([
			symlink(path.join(sb.outsideDir, "via-blank.txt"), path.join(sb.projectCwd, " ")),
			symlink(path.join(sb.outsideDir, "via-trailing.txt"), path.join(sb.projectCwd, "dir", " ")),
		]);
		const cases: [string, string][] = [
			[" ", r("outside", "via-blank.txt")],
			["\u00A0", r("outside", "via-blank.txt")],
			["dir/ ", r("outside", "via-trailing.txt")],
		];
		await withHeadless(async (h) => {
			await h.runTurns([cases.map(([p]) => w(p, "escaped\n"))]);
			const results = h.toolResults();
			expect(results).toHaveLength(cases.length);
			for (const [i, [spelling, target]] of cases.entries()) {
				expect(results[i]!.isError, JSON.stringify(spelling)).toBe(true);
				expect(results[i]!.text, JSON.stringify(spelling)).toContain(`Blocked write outside project working directory: "${target}"`);
			}
			expect(fs.readdirSync(sb.outsideDir)).toEqual([]);
		});
	});

	it("allows paths Pi keeps inside the project, without a prompt", async () => {
		const toolCall = loadToolCallHandler();
		const inProject: [string, string][] = [
			[" notes.txt", path.join(sb.projectCwd, " notes.txt")],
			["$HOME/notes.txt", path.join(sb.projectCwd, "$HOME", "notes.txt")],
			[`${BRACED_HOME}/notes.txt`, path.join(sb.projectCwd, BRACED_HOME, "notes.txt")],
			[" ../notes.txt", path.join(sb.projectCwd, " ..", "notes.txt")],
			["'quoted.txt'", path.join(sb.projectCwd, "'quoted.txt'")],
		];
		for (const toolName of ["write", "edit"])
			await assertAllowedUnprompted(
				toolCall,
				toolName,
				sb.projectCwd,
				inProject.map(([p]) => ({ path: p })),
			);

		await withHeadless(async (h) => {
			await h.runTurns([inProject.map(([p]) => w(p, "v1\n")), inProject.map(([p]) => ed(p, "v1", "v2"))]);
			expect(h.toolResults().filter((r) => r.isError)).toEqual([]);
			for (const [spelling, file] of inProject) expect(await readFile(file, "utf8"), spelling).toBe("v2\n");
			expect([fs.readdirSync(sb.outsideDir), fs.readdirSync(os.homedir())]).toEqual([[], []]);
		});
	});

	it("keeps the ../ rule for the path as Pi reads it", async () => {
		const toolCall = loadToolCallHandler();
		const sibling = `${path.basename(sb.sandboxRoot)}-sibling`;
		const target = path.join(resolveCanonicalPath(os.tmpdir()), sibling, "f.txt");
		expect(await toolCall({ toolName: "write", input: { path: target } }, headlessCtx())).toBeUndefined();
		await expectFileToolsBlocked(toolCall, [
			[`../../${sibling}/f.txt`, target],
			[`@../../${sibling}/f.txt`, target],
		]);
		expect(await toolCall({ toolName: "write", input: { path: ` ../../${sibling}/f.txt` } }, headlessCtx())).toBeUndefined();
	});

	it("follows a dangling symlink's target text the way the OS does", async () => {
		await Promise.all(
			[path.join(sb.projectCwd, "a", "$HOME"), path.join(sb.projectCwd, " "), path.join(sb.sandboxRoot, "tmp", "probe")].map((d) =>
				mkdir(d, { recursive: true }),
			),
		);
		await Promise.all([
			symlink("$HOME/../../../outside/via-home.txt", path.join(sb.projectCwd, "a", "home-link")),
			symlink(" /../../tmp/probe/via-space.txt", path.join(sb.projectCwd, "space-link")),
		]);
		const links: [string, string][] = [
			["a/home-link", r("outside", "via-home.txt")],
			["space-link", r("tmp", "probe", "via-space.txt")],
		];
		await expectFileToolsBlocked(loadToolCallHandler(), links);
		expect(bashExternalWritePaths("touch a/home-link space-link", sb.projectCwd)).toEqual(links.map(([, target]) => target));
		for (const [spelling, target] of links) {
			await writeFile(path.join(sb.projectCwd, spelling), "followed\n", "utf8");
			expect(await readFile(target, "utf8"), spelling).toBe("followed\n");
		}
	});

	it("still expands ~ and $HOME in bash words", async () => {
		const home = r("home", "user");
		expect(bashWritePaths(`touch $HOME/a.txt ~/b.txt "${BRACED_HOME}/c.txt"; mkdir -p ~`, sb.projectCwd)).toEqual([
			path.join(home, "a.txt"),
			path.join(home, "b.txt"),
			path.join(home, "c.txt"),
			home,
		]);
		expect(bashExternalWritePaths("echo shell > a/$HOME/../../../outside/f.txt", sb.projectCwd)).toEqual([]);
		const res = await loadToolCallHandler()({ toolName: "bash", input: { command: 'mkdir -p "$HOME/d" && touch ~/e.txt' } }, headlessCtx());
		expect(res).toMatchObject({ block: true });
		expect(res?.reason).toContain(`Blocked write outside project working directory: "${path.join(home, "d")}"`);
	});

	it("judges a quoted or escaped $HOME in a bash word as the directory name bash keeps", async () => {
		const target = r("outside", "f.txt");
		const cmds = [
			"touch 'a/$HOME/../../../outside/f.txt'",
			"touch a/\\$HOME/../../../outside/f.txt",
			"cd 'a/$HOME' && touch ../../../outside/f.txt",
		];
		for (const cmd of cmds) expect(bashWritePaths(cmd, sb.projectCwd), cmd).toEqual([target]);
		await assertBlockedAndPrompted(
			loadToolCallHandler(),
			"bash",
			sb.projectCwd,
			cmds.map((command) => [{ command }, target]),
		);
	});

	it("allows bash words that a quoted or escaped ~, $HOME, or space keeps inside the project, without a prompt", async () => {
		const toolCall = loadToolCallHandler();
		const cwd = resolveCanonicalPath(sb.projectCwd);
		const inProject: [string, string][] = [
			["touch '~/f.txt'", path.join(cwd, "~", "f.txt")],
			['touch "~/f.txt"', path.join(cwd, "~", "f.txt")],
			["touch \\~/f.txt", path.join(cwd, "~", "f.txt")],
			["touch '$HOME/f'", path.join(cwd, "$HOME", "f")],
			["echo x > ' notes.txt'", path.join(cwd, " notes.txt")],
			["cd '$HOME' && touch f", path.join(cwd, "$HOME", "f")],
		];
		for (const [command, file] of inProject) {
			expect(bashWritePaths(command, sb.projectCwd), command).toEqual([file]);
			expect(await toolCall({ toolName: "bash", input: { command } }, headlessCtx()), command).toBeUndefined();
		}
		await assertAllowedUnprompted(
			toolCall,
			"bash",
			sb.projectCwd,
			inProject.map(([command]) => ({ command })),
		);

		await withHeadless(async (h) => {
			await h.runTurns([sh("mkdir -p '~' '$HOME'"), ...inProject.map(([command]) => sh(command))]);
			expect(h.toolResults().filter((r) => r.isError)).toEqual([]);
			expect(fs.readdirSync(sb.projectCwd).sort()).toEqual([" notes.txt", "$HOME", ".pi", "~"]);
			expect([fs.readdirSync(path.join(sb.projectCwd, "~")), fs.readdirSync(path.join(sb.projectCwd, "$HOME"))]).toEqual([
				["f.txt"],
				["f"],
			]);
			expect([
				await readFile(path.join(sb.projectCwd, " notes.txt"), "utf8"),
				fs.readdirSync(sb.outsideDir),
				fs.readdirSync(os.homedir()),
			]).toEqual(["x\n", [], []]);
		});
	});

	it(`judges bash words whose ~, $HOME, or ${BRACED_HOME} bash expands in the home directory`, async () => {
		const toolCall = loadToolCallHandler();
		const home = r("home", "user");
		for (const [command, target] of [
			["touch ~/e.txt", path.join(home, "e.txt")],
			['mkdir -p "$HOME/d"', path.join(home, "d")],
			[`touch ${BRACED_HOME}/e.txt`, path.join(home, "e.txt")],
			["dd if=/dev/zero of=~/x", path.join(home, "x")],
			["cd && touch f", path.join(home, "f")],
			["touch ~\\\n/e.txt", path.join(home, "e.txt")],
			["touch $HO\\\nME/e.txt", path.join(home, "e.txt")],
		] as const) {
			expect(bashWritePaths(command, sb.projectCwd), command).toEqual([target]);
			const res = await toolCall({ toolName: "bash", input: { command } }, headlessCtx());
			expect(res, command).toMatchObject({ block: true });
			expect(res?.reason, command).toContain(`Blocked write outside project working directory: "${target}"`);
		}
	});
});
