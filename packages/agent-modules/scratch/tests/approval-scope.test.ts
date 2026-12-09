import * as fs from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evaluatePathAccess, policyFilePath, readProjectPolicy, resolveCanonicalPath } from "../policy.ts";
import {
	createScratchSandbox,
	ed,
	loadToolCallHandler,
	makeHandlerCtx,
	pinTempHome,
	promptTitle,
	type ScratchSandbox,
	type ScratchSessionHarness,
	sh,
	type ToolCall,
	w,
} from "./support/session-harness.ts";

let sb: ScratchSandbox;
beforeEach(async () => {
	sb = await createScratchSandbox("pi-workspace-approval-scope-");
});
afterEach(async () => sb.cleanup());

const withUi = <T>(choices: string[], fn: (h: ScratchSessionHarness) => Promise<T>) =>
	sb.withSession({ choices, api: "workspace-approval-scope-api", provider: "workspace-approval-scope" }, fn);
const readText = (p: string) => readFile(p, "utf8");
const readPolicyJson = async () => JSON.parse(await readText(policyFilePath(sb.projectCwd)));
const allowedPaths = async () => (await readProjectPolicy(sb.projectCwd)).allowedPaths;

const TOOLS = ["write", "edit", "bash"] as const;
const LASTING = ["Allow for this session", "Allow for this project"] as const;
const rewrite = (tool: (typeof TOOLS)[number], file: string, from: string, to: string) =>
	tool === "write" ? w(file, `${to}\n`) : tool === "edit" ? ed(file, from, to) : sh(`echo ${to} > "${file}"`);

async function seedSiblings() {
	const [a, b] = [path.join(sb.outsideDir, "a.txt"), path.join(sb.outsideDir, "b.txt")];
	await Promise.all([writeFile(a, "seed\n", "utf8"), writeFile(b, "seed\n", "utf8")]);
	return { a, b };
}

describe("workspace write guard — an approval covers exactly the path the prompt shows", () => {
	it.each(TOOLS)('"Allow for this session" on a file covers that file and not its directory (%s)', async (tool) => {
		const { a, b } = await seedSiblings();
		await withUi(["Allow for this session"], async (h) => {
			await h.runTurns([rewrite(tool, a, "seed", "one"), rewrite(tool, a, "one", "two"), rewrite(tool, b, "seed", "one")]);
			expect(h.prompts).toEqual([promptTitle(a), promptTitle(b)]);
			expect([await readText(a), await readText(b)]).toEqual(["two\n", "seed\n"]);
			expect(h.toolResults().map((r) => r.isError)).toEqual([false, false, true]);
			expect(h.toolResults()[2]!.text).toContain(`Blocked write outside project working directory: "${resolveCanonicalPath(b)}"`);
			expect([await allowedPaths(), h.errors]).toEqual([[], []]);
		});
	});

	it.each(TOOLS)(
		'"Allow for this project" records the file and not its directory, and a new session prompts for a sibling (%s)',
		async (tool) => {
			const { a, b } = await seedSiblings();
			await withUi(["Allow for this project"], async (first) => {
				await first.runTurns([rewrite(tool, a, "seed", "one"), rewrite(tool, b, "seed", "one")]);
				const allowed = await allowedPaths();
				expect([allowed.includes(resolveCanonicalPath(a)), allowed.includes(resolveCanonicalPath(sb.outsideDir))]).toEqual([true, false]);
				expect(await readPolicyJson()).toEqual({ allowedPaths: [resolveCanonicalPath(a)] });
				expect(first.prompts).toEqual([promptTitle(a), promptTitle(b)]);
				expect([await readText(a), await readText(b), first.errors]).toEqual(["one\n", "seed\n", []]);
			});

			sb.resetHost();
			await withUi([], async (later) => {
				await later.runTurns([rewrite(tool, a, "one", "two"), rewrite(tool, b, "seed", "one")]);
				expect(later.prompts).toEqual([promptTitle(b)]);
				expect([await readText(a), await readText(b), later.errors]).toEqual(["two\n", "seed\n", []]);
			});
		},
	);

	it.each(LASTING)(
		'"%s" on a bash target that is an existing outside directory allows files in it, and nothing next to it',
		async (choice) => {
			const [dir, sibling] = [path.join(sb.outsideDir, "existing-dir"), path.join(sb.outsideDir, "b.txt")];
			await mkdir(dir);
			await writeFile(path.join(sb.projectCwd, "seed.txt"), "seed\n", "utf8");

			await withUi([choice], async (h) => {
				await h.runTurns([
					sh(`cp seed.txt "${dir}"`),
					sh(`echo bash > "${dir}/bash.txt"`),
					w(path.join(dir, "nested", "write.txt"), "write\n"),
					w(sibling, "sibling\n"),
				]);
				expect(h.prompts).toEqual([promptTitle(dir), promptTitle(sibling)]);
				expect(await readText(path.join(dir, "seed.txt"))).toBe("seed\n");
				expect(await readText(path.join(dir, "bash.txt"))).toBe("bash\n");
				expect(await readText(path.join(dir, "nested", "write.txt"))).toBe("write\n");
				expect([fs.existsSync(sibling), h.errors]).toEqual([false, []]);
				expect(await allowedPaths()).toEqual(choice === "Allow for this project" ? [resolveCanonicalPath(dir)] : []);
			});
		},
	);

	it("matches the approved file by its real path: a symlinked spelling of it passes, of its sibling prompts", async () => {
		const { a, b } = await seedSiblings();
		const link = path.join(sb.projectCwd, "link");
		await symlink(sb.outsideDir, link);
		await withUi(["Allow for this session"], async (h) => {
			await h.runTurns([
				w(a, "one\n"),
				ed(path.join(link, "a.txt"), "one", "two"),
				sh('echo three > "link/a.txt"'),
				w(path.join(link, "b.txt"), "one\n"),
			]);
			expect(h.prompts).toEqual([promptTitle(a), promptTitle(b)]);
			expect([await readText(a), await readText(b), h.errors]).toEqual(["three\n", "seed\n", []]);
		});
	});

	it("leaves /scratch allow <dir> as the way to allow a directory", async () => {
		const [a, b] = [path.join(sb.outsideDir, "a.txt"), path.join(sb.outsideDir, "b.txt")];
		await withUi(["Allow for this session"], async (h) => {
			await h.runTurns([w(a, "a\n"), w(b, "denied\n")]);
			expect(h.prompts).toEqual([promptTitle(a), promptTitle(b)]);
			expect([await readText(a), fs.existsSync(b)]).toEqual(["a\n", false]);

			await h.session.prompt(`/scratch allow ${sb.outsideDir}`);
			expect(h.notes.at(-1)).toBe(`Allowed external path: ${resolveCanonicalPath(sb.outsideDir)}`);
			expect(await allowedPaths()).toEqual([resolveCanonicalPath(sb.outsideDir)]);

			await h.runTurns([w(b, "b\n"), sh(`echo c > "${sb.outsideDir}/c.txt"`)]);
			expect(h.prompts).toHaveLength(2);
			expect([await readText(b), await readText(path.join(sb.outsideDir, "c.txt")), h.errors]).toEqual(["b\n", "c\n", []]);
		});
	});
});

describe("workspace write guard — lasting approvals store and match the exact path shown", () => {
	let restoreHome: () => void;
	let homeDir: string;
	let out: string;

	beforeEach(async () => {
		({ homeDir, restore: restoreHome } = await pinTempHome(path.join(sb.sandboxRoot, "home", "user")));
		out = resolveCanonicalPath(sb.outsideDir);
	});
	afterEach(() => restoreHome());

	async function runLasting(spec: {
		choice: (typeof LASTING)[number];
		exact: string;
		denied: string;
		firstCalls: ToolCall[];
		firstPrompts: string[];
		firstErrors: boolean[];
		firstContent: string;
		laterCalls: ToolCall[];
		laterContent?: string;
	}) {
		await withUi([spec.choice], async (h) => {
			await h.runTurns(spec.firstCalls);
			expect(h.prompts).toEqual(spec.firstPrompts);
			expect([await readText(spec.exact), fs.existsSync(spec.denied), h.errors]).toEqual([spec.firstContent, false, []]);
			expect(h.toolResults().map((r) => r.isError)).toEqual(spec.firstErrors);
		});

		if (spec.choice !== "Allow for this project") {
			expect(await allowedPaths()).toEqual([]);
			return;
		}
		expect(await readPolicyJson()).toEqual({ allowedPaths: [spec.exact] });
		expect(await allowedPaths()).toEqual([spec.exact]);

		sb.resetHost();
		await withUi([], async (later) => {
			await later.runTurns(spec.laterCalls);
			expect(later.prompts).toEqual([`Allow write outside project (${spec.denied})?`]);
			if (spec.laterContent !== undefined) expect(await readText(spec.exact)).toBe(spec.laterContent);
			expect([fs.existsSync(spec.denied), later.errors]).toEqual([false, []]);
		});
	}

	it.each(LASTING)('"%s" on write to <outside>/$HOME/a.txt allows that path and prompts for the expanded reading', async (choice) => {
		const [raw, exact, expanded] = [
			path.join(sb.outsideDir, "$HOME", "a.txt"),
			path.join(out, "$HOME", "a.txt"),
			path.join(out, homeDir, "a.txt"),
		];
		await runLasting({
			choice,
			exact,
			denied: expanded,
			firstCalls: [w(raw, "v1\n"), w(raw, "v2\n"), ed(raw, "v2", "v3"), sh(`touch '${raw}'`), w(expanded, "expanded\n")],
			firstPrompts: [`Allow write outside project (${exact})?`, `Allow write outside project (${expanded})?`],
			firstErrors: [false, false, false, false, true],
			firstContent: "v3\n",
			laterCalls: [ed(raw, "v3", "v4"), sh(`touch '${raw}'`), w(expanded, "expanded\n")],
			laterContent: "v4\n",
		});
	});

	it.each(LASTING)(
		'"%s" on write to /$HOME allows /$HOME only and still prompts for ~/zzz-probe.txt and absolute home paths',
		async (choice) => {
			const toolCall = loadToolCallHandler();
			const prompts: string[] = [];
			const ctx = makeHandlerCtx(sb.projectCwd, { hasUI: true, prompts, choice: [choice], sessionId: "approval-scope-handler" });
			const [tildeProbe, resolvedTilde, absHomeProbe] = [
				"~/zzz-probe.txt",
				path.join(homeDir, "zzz-probe.txt"),
				path.join(homeDir, ".ssh", "zzz-probe"),
			];
			const probePrompts = [`Allow write outside project (${resolvedTilde})?`, `Allow write outside project (${absHomeProbe})?`];

			for (const t of ["write", "write", "edit"]) expect(await toolCall({ toolName: t, input: { path: "/$HOME" } }, ctx)).toBeUndefined();
			for (const p of [tildeProbe, absHomeProbe])
				expect(await toolCall({ toolName: "write", input: { path: p } }, ctx)).toMatchObject({ block: true });
			expect(prompts).toEqual(["Allow write outside project (/$HOME)?", ...probePrompts]);

			if (choice !== "Allow for this project") {
				expect(await allowedPaths()).toEqual([]);
				return;
			}
			expect(await readPolicyJson()).toEqual({ allowedPaths: ["/$HOME"] });
			expect(await allowedPaths()).toEqual(["/$HOME"]);

			sb.resetHost();
			const laterToolCall = loadToolCallHandler(sb.host);
			const laterPrompts: string[] = [];
			const laterCtx = makeHandlerCtx(sb.projectCwd, { hasUI: true, prompts: laterPrompts, choice: [], sessionId: "later-session" });
			expect(await laterToolCall({ toolName: "write", input: { path: "/$HOME" } }, laterCtx)).toBeUndefined();
			for (const p of [tildeProbe, absHomeProbe])
				expect(await laterToolCall({ toolName: "write", input: { path: p } }, laterCtx)).toMatchObject({ block: true });
			expect(laterPrompts).toEqual(probePrompts);
		},
	);

	it.each(LASTING)(
		'"%s" on write to <outside>/a.txt with a trailing space allows that path and prompts for <outside>/a.txt',
		async (choice) => {
			const [rawSpaced, exactSpaced, rawTrimmed, canonicalTrimmed] = [
				`${path.join(sb.outsideDir, "a.txt")} `,
				`${path.join(out, "a.txt")} `,
				path.join(sb.outsideDir, "a.txt"),
				path.join(out, "a.txt"),
			];
			await runLasting({
				choice,
				exact: exactSpaced,
				denied: canonicalTrimmed,
				firstCalls: [w(rawSpaced, "v1\n"), w(rawSpaced, "v2\n"), w(rawTrimmed, "trimmed\n")],
				firstPrompts: [`Allow write outside project (${exactSpaced})?`, `Allow write outside project (${canonicalTrimmed})?`],
				firstErrors: [false, false, true],
				firstContent: "v2\n",
				laterCalls: [w(rawSpaced, "v3\n"), w(rawTrimmed, "trimmed\n")],
				laterContent: "v3\n",
			});
		},
	);

	it.each(LASTING)("\"%s\" on bash target touch '<outside>/$HOME/b.txt' stores and matches that exact path", async (choice) => {
		const literalDir = path.join(sb.outsideDir, "$HOME");
		await mkdir(literalDir, { recursive: true });
		const [raw, exact, expanded] = [path.join(literalDir, "b.txt"), path.join(out, "$HOME", "b.txt"), path.join(out, homeDir, "b.txt")];
		await runLasting({
			choice,
			exact,
			denied: expanded,
			firstCalls: [
				sh(`touch '${raw}'`),
				sh(`touch '${raw}'`),
				w(raw, "v1\n"),
				ed(raw, "v1", "v2"),
				sh(`touch "${raw}"`),
				w(expanded, "expanded\n"),
			],
			firstPrompts: [
				`Allow write outside project (${exact})?`,
				`Allow write outside project (${expanded})?`,
				`Allow write outside project (${expanded})?`,
			],
			firstErrors: [false, false, false, false, true, true],
			firstContent: "v2\n",
			laterCalls: [sh(`touch '${raw}'`), w(expanded, "expanded\n")],
		});
	});

	it("expands ~/x and $HOME/y once in /scratch allow and /scratch deny without expanding stored session entries", async () => {
		const [rawSpaced, exactSpaced] = [`${path.join(sb.outsideDir, "keep")} `, `${path.join(out, "keep")} `];
		const [hx, hy] = [path.join(homeDir, "x"), path.join(homeDir, "y")];
		await withUi(["Allow for this session"], async (h) => {
			await h.session.prompt("/scratch allow ~/x");
			expect(h.notes.at(-1)).toBe(`Allowed external path: ${hx}`);
			await h.session.prompt("/scratch allow $HOME/y");
			expect(h.notes.at(-1)).toBe(`Allowed external path: ${hy}`);
			expect(await readPolicyJson()).toEqual({ allowedPaths: [hx, hy] });

			await h.runTurns([[w("~/x/f.txt", "x\n"), w(path.join(hy, "f.txt"), "y\n"), w(rawSpaced, "v1\n")]]);
			expect(h.prompts).toEqual([`Allow write outside project (${exactSpaced})?`]);

			await h.session.prompt("/scratch deny ~/x");
			expect(h.notes.at(-1)).toBe(`Denied external path: ${hx}`);
			expect(await readPolicyJson()).toEqual({ allowedPaths: [hy] });
			await h.session.prompt(`/scratch deny ${path.join(sb.outsideDir, "keep")}`);

			await h.runTurns([[w("~/x/f2.txt", "blocked\n"), w(path.join(hy, "f2.txt"), "y2\n"), w(rawSpaced, "v2\n")]]);
			expect(h.prompts).toEqual([
				`Allow write outside project (${exactSpaced})?`,
				`Allow write outside project (${path.join(hx, "f2.txt")})?`,
			]);
			expect(fs.existsSync(path.join(hx, "f2.txt"))).toBe(false);
			expect([await readText(path.join(hy, "f2.txt")), await readText(exactSpaced), h.errors]).toEqual(["y2\n", "v2\n", []]);
		});
	});

	it("does not expand a hand-written ~/x or $HOME/y entry in policy.json", async () => {
		await mkdir(path.dirname(policyFilePath(sb.projectCwd)), { recursive: true });
		await writeFile(policyFilePath(sb.projectCwd), `${JSON.stringify({ allowedPaths: ["~/x", "$HOME/y"] }, null, 2)}\n`, "utf8");
		await withUi([], async (h) => {
			const [xFile, yFile] = [path.join(homeDir, "x", "f.txt"), path.join(homeDir, "y", "f.txt")];
			await h.runTurns([[w(xFile, "x\n"), w(yFile, "y\n")]]);
			expect(h.prompts).toEqual([`Allow write outside project (${xFile})?`, `Allow write outside project (${yFile})?`]);
			expect([fs.existsSync(xFile), fs.existsSync(yFile), h.errors]).toEqual([false, false, []]);
			expect(h.toolResults().map((r) => r.isError)).toEqual([true, true]);
		});
	});

	it("reads sessionAllowed and projectAllowed entries literally with or without literal", async () => {
		await symlink(sb.outsideDir, path.join(sb.projectCwd, "outside-link"));
		const matrix: [string, string, string, boolean | undefined, boolean][] = [
			["exact $HOME", path.join(out, "$HOME", "a.txt"), path.join(out, "$HOME", "a.txt"), true, true],
			["expanded $HOME", path.join(out, homeDir, "a.txt"), path.join(out, "$HOME", "a.txt"), undefined, false],
			["trimmed vs trailing space", path.join(out, "spaced.txt"), `${path.join(out, "spaced.txt")} `, undefined, false],
			["relative symlinked entry", path.join(out, "rel-ok.txt"), "outside-link/rel-ok.txt", undefined, true],
			["~/x entry", path.join(homeDir, "x", "f.txt"), "~/x", undefined, false],
		];
		for (const literal of [false, true])
			for (const listName of ["sessionAllowed", "projectAllowed"] as const)
				for (const [label, targetPath, entry, forceLiteral, expected] of matrix)
					expect(
						evaluatePathAccess({ targetPath, cwd: sb.projectCwd, literal: forceLiteral ?? literal, [listName]: [entry] }).allowed,
						`${listName} ${label} (literal=${literal})`,
					).toBe(expected);
	});
});
