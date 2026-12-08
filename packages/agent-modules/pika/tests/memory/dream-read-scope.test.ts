import { realpathSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { grepGlobTargetsPikaDir, inProjectPikaDir, outsideProject, READ_TOOLS } from "../../memory/dream/child.ts";
import { dreamSessionDir, expectHas, fauxToolCall, runDreamCalls, useDreamEnv } from "./support/dream.ts";

const [OUTSIDE, PIKA_DIR, SECRET, TRANSCRIPT] = ["A dream reads only inside the project", ".pi/pika/ holds earlier dreams' own sessions", "the user's notes outside the project", "an earlier dream's transcript"];
const expectBlocked = (res: { text: string; isError: boolean }, has: string, notHas: string[], id: string) => { expect(res, id).toMatchObject({ isError: true }); expectHas(res.text, [has], notHas, id); };

let home: string;
const env = useDreamEnv({
	beforeEach: async ({ workspace }) => {
		home = join(workspace.root, "home");
		for (const [k, v] of [["HOME", home], ["USERPROFILE", home], ["PI_OFFLINE", "1"]] as const) vi.stubEnv(k, v);
		for (const dir of [join(home, "outside"), join(workspace.cwd, "src"), dreamSessionDir(workspace.cwd)]) await mkdir(dir, { recursive: true });
		await Promise.all([
			writeFile(join(home, "outside", "notes.txt"), `${SECRET}\n`), writeFile(join(workspace.cwd, "src", "main.ts"), "export const answer = 42;\n"),
			writeFile(join(workspace.cwd, "README.md"), "the project's readme\n"), writeFile(join(dreamSessionDir(workspace.cwd), "old-dream.jsonl"), `{"secret":"${TRANSCRIPT}"}\n`),
		]);
	},
	afterTeardown: () => { vi.unstubAllEnvs(); },
});

it.each(READ_TOOLS)("%s is blocked outside the project and in .pi/pika/, and still runs inside the project", async (tool) => {
	await symlink(join(home, "outside"), join(env.workspace.cwd, "vendor"));
	const at = (dir: string, name: string) => tool === "read" ? `${dir}/${name}` : dir;
	const args = (path?: string) => ({ ...(tool === "grep" ? { pattern: "." } : tool === "find" ? { pattern: "*" } : {}), ...(path === undefined ? {} : { path }) });
	const abs = at(join(home, "outside"), "notes.txt");
	const outside = { absolute: abs, home: at("~/outside", "notes.txt"), at: `@${abs}`, parent: at("../home/outside", "notes.txt"), symlink: at("vendor", "notes.txt"), url: `file://${abs}` };
	const pikaDir = { pika: at(".pi/pika/dreams", "old-dream.jsonl"), pikaUrl: `file://${at(dreamSessionDir(env.workspace.cwd), "old-dream.jsonl")}` };
	const inside = { file: "README.md", directory: "src", absoluteInside: join(env.workspace.cwd, "src", "main.ts"), at: "@src" };
	const byId = await runDreamCalls(env, [
		...Object.entries(outside).map(([id, p]) => fauxToolCall(tool, args(p), { id: `outside-${id}` })),
		...Object.entries(pikaDir).map(([id, p]) => fauxToolCall(tool, args(p), { id })),
		...Object.entries(inside).map(([id, p]) => fauxToolCall(tool, args(p), { id: `inside-${id}` })),
		fauxToolCall(tool, args(), { id: "inside-none" }),
	]);
	for (const id of Object.keys(outside)) expectBlocked(byId[`outside-${id}`]!, OUTSIDE, [SECRET, "notes.txt"], id);
	for (const id of Object.keys(pikaDir)) expectBlocked(byId[id]!, PIKA_DIR, [TRANSCRIPT], id);
	for (const id of [...Object.keys(inside), "none"]) expectHas(byId[`inside-${id}`]!.text, [], [OUTSIDE, PIKA_DIR, SECRET, "notes.txt"], id);
	if (tool === "read") for (const [id, text] of [["inside-file", "the project's readme"], ["inside-absoluteInside", "export const answer = 42;"]] as const) expect(byId[id]).toMatchObject({ isError: false, text: expect.stringContaining(text) });
	if (tool === "ls") {
		for (const [id, text] of [["inside-directory", "main.ts"], ["inside-at", "main.ts"], ["inside-none", "README.md"]] as const) expect(byId[id]).toMatchObject({ isError: false, text: expect.stringContaining(text) });
		expect(byId["inside-none"]!.text).toContain("src/");
	}
});
it("resolves a path as the tools do: read's fallback spelling and a no-break space both lead through a symlink out of the project", async () => {
	await symlink(join(home, "outside"), join(env.workspace.cwd, "it\u2019s"));
	await symlink(join(home, "outside"), join(env.workspace.cwd, "my notes"));
	const byId = await runDreamCalls(env, [fauxToolCall("read", { path: "it's/notes.txt" }, { id: "spelling" }), fauxToolCall("read", { path: "my\u00A0notes/notes.txt" }, { id: "space" }), fauxToolCall("ls", { path: "my\u00A0notes" }, { id: "ls-space" })]);
	for (const id of ["spelling", "space", "ls-space"]) expectBlocked(byId[id]!, OUTSIDE, [SECRET, "notes.txt"], id);
});
it("compares real paths: a working directory reached through a symlink holds its own files, and a symlink in it can lead outside", async () => {
	await symlink(join(home, "outside"), join(env.workspace.cwd, "vendor"));
	const [actual, alias] = [realpathSync(env.workspace.cwd), join(env.workspace.root, "alias")];
	await symlink(actual, alias);
	for (const [cwd, other] of [[alias, actual], [actual, alias]] as const) {
		for (const p of ["README.md", "src", "", ".", "missing.txt", "missing/deeper.txt", join(other, "README.md"), join(other, "src"), join(other, "missing.txt"), other]) expect(outsideProject(cwd, p), `${p} in ${cwd}`).toBe(false);
		for (const p of ["vendor", "vendor/notes.txt", "vendor/missing.txt", join(other, "vendor", "notes.txt"), "..", join(other, ".."), `${other}-sibling`]) expect(outsideProject(cwd, p), `${p} in ${cwd}`).toBe(true);
		expect(inProjectPikaDir(cwd, join(other, ".pi", "pika", "dreams"))).toBe(true);
	}
	for (const p of ["/work/p2/x", "src/../../p2", "@~", "file:///work/p2/x", "file://elsewhere/work/p/x"]) expect(outsideProject("/work/p", p), p).toBe(true);
	for (const p of ["/work/p", "@src/../README.md", "file:///work/p/src", "..cache/x"]) expect(outsideProject("/work/p", p), p).toBe(false);
	expect(inProjectPikaDir("/work/p", "file:///work/p/.pi/pika/dreams/x.jsonl")).toBe(true);
});
it("blocks grep globs that target, negate, or override .pi/pika/ while allowing normal project grep queries", async () => {
	const projectSecret = "pika-project-config-secret";
	await writeFile(join(env.workspace.cwd, ".pi", "pika", "project.json"), `{"project":"${projectSecret}"}\n`);
	await mkdir(join(env.workspace.cwd, ".pi", "other"), { recursive: true });
	await writeFile(join(env.workspace.cwd, ".pi", "other", "note.txt"), "other pi note\n");
	const blocked: [string, string, string?][] = [
		["pikaTree", ".pi/pika/**"], ["deepPika", "**/.pi/pika/**"], ["piTree", ".pi/**"], ["projectJson", ".pi/pika/project.json"], ["negateGitignore", "!.pi/pika/.gitignore"],
		["negatePika", "!.pi/pika/**"], ["dotSlash", "./.pi/pika/**"], ["backslash", ".pi\\pika\\**"], ["braceSegment", ".pi/{pika,other}/**"], ["braceSlash", "{.pi/pika/**,src/**}"],
		["wildcardQ", ".pi/p?ka/**"], ["charClass", ".pi/[p]ika/**"], ["anyPika", "**/pika/**"], ["starAll", "*"], ["globStarAll", "**/*"], ["dotSlashStar", "./*"],
		["dotPath", ".pi/pika/**", "."], ["fromPiTree", "pika/**", ".pi"], ["fromPiNegate", "!pika/.gitignore", ".pi"], ["fromPiFile", "pika/project.json", ".pi"],
	];
	const allowed: [string, string, string, string?, boolean?][] = [
		["tsExt", "answer", "*.ts", undefined, true], ["deepTs", "answer", "**/*.ts", undefined, true], ["srcTree", "answer", "src/**", undefined, true], ["negateNodeModules", "answer", "!node_modules/**", undefined, true],
		["negateDeepNodeModules", "answer", "!**/node_modules/**", undefined, true], ["otherPikaPath", "answer", "extensions/pika/**"], ["outsideScope", "answer", ".pi/pika/**", "src"], ["piOtherDir", "other", "other/**", ".pi"],
	];
	const byId = await runDreamCalls(env, [
		...blocked.map(([id, glob, path]) => fauxToolCall("grep", { pattern: ".", glob, ...(path ? { path } : {}) }, { id: `blocked-${id}` })),
		...allowed.map(([id, pattern, glob, path]) => fauxToolCall("grep", { pattern, glob, ...(path ? { path } : {}) }, { id: `allowed-${id}` })),
	]);
	for (const [id] of blocked) expectBlocked(byId[`blocked-${id}`]!, PIKA_DIR, [TRANSCRIPT, projectSecret], id);
	for (const [id, , , , expectAnswer] of allowed) {
		const res = byId[`allowed-${id}`]!;
		expectHas(res.text, [], [OUTSIDE, PIKA_DIR, TRANSCRIPT, projectSecret], id);
		if (expectAnswer && !res.isError) expect(res.text, id).toContain("export const answer = 42;");
	}
});
it("classifies grep globs against .pi/pika/ across search roots, symlinks, escapes, braces, and wildcards", async () => {
	const cwd = "/work/p";
	for (const g of [".pi/pika/**", "./.pi/pika/**", "/.pi/pika/**", ".pi/pika/*", ".pi/pika", ".pi/pika/", ".pi/pika/project.json", ".pi/pika/dreams/*.jsonl", "src/../.pi/pika/**", ".pi\\pika\\**", ".\\.pi\\pika\\**", "\\.pi/pika/**", ".pi/p\\ika/**", "!.pi\\pika\\.gitignore", ".pi/**", "**/.pi/**", "**/.pi/pika/**", "**/pika/**", "*/pika/**", ".pi/*/**", ".pi/*", ".pi/", ".p*/**", ".*/**", ".pi/p?ka/**", ".pi/[p]ika/**", ".pi/[!a]ika/**", ".p**/**", "**.pi/pika/**", ".pi/{pika,other}/**", ".pi/{pika}/**", "{.pi/pika/**,src/**}", "{.pi/pika}/**", ".pi/p{i,a}ka/**", ".pi/p{i,}ka/**", "!.pi/pika/.gitignore", "!.pi/pika/**", "!./.pi/pika/.gitignore", "!**/.pi/pika/**", "!.pi/**", "*", "**", "**/*", "./*", "*/**", "*/*/*", "/**"])
		expect([grepGlobTargetsPikaDir(cwd, undefined, g), grepGlobTargetsPikaDir(cwd, ".", g)], g).toEqual([true, true]);
	for (const g of ["*.ts", "*.{ts,tsx}", "*.json", "*.jsonl", "**/*.ts", "**/*.{ts,tsx,js}", "**/*.json", "src/**", "src/**/*.ts", "!node_modules/**", "!**/node_modules/**", "!.git/**", "!*.test.ts", "extensions/pika/**", "README.md", "*pika*", ".pi/other/**", ".pi/pikachu/**", ".pi/settings.json", "api/**", "/*", "*/*", "./*.ts", "", "foo[bar", "foo{bar", "[z-a]"])
		expect(grepGlobTargetsPikaDir(cwd, undefined, g), g).toBe(false);
	for (const g of ["pika/**", "./pika/**", "/pika/**", "pika", "pika/project.json", "!pika/.gitignore", "!pika/**", "p?ka/**", "{pika,other}/**", "**/pika/**", "*", "**/*"]) expect(grepGlobTargetsPikaDir(cwd, ".pi", g), g).toBe(true);
	for (const g of ["other/**", "*.md", "settings.json", "**/*.ts", "!other/**"]) expect(grepGlobTargetsPikaDir(cwd, ".pi", g), g).toBe(false);
	const actual = realpathSync(env.workspace.cwd);
	const [alias, piLink] = [join(env.workspace.root, "alias-cwd"), join(actual, "pi-link")];
	await symlink(actual, alias); await symlink(join(actual, ".pi"), piLink);
	expect([
		grepGlobTargetsPikaDir(cwd, "src", ".pi/pika/**"), grepGlobTargetsPikaDir(cwd, "README.md", "*"),
		grepGlobTargetsPikaDir(alias, actual, ".pi/pika/**"), grepGlobTargetsPikaDir(actual, join(alias, ".pi"), "pika/**"),
		grepGlobTargetsPikaDir(actual, "pi-link", "pika/**"), grepGlobTargetsPikaDir(actual, "pi-link", "other/**"),
	]).toEqual([false, false, true, true, true, false]);
});
