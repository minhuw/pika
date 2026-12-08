import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evaluatePathAccess, policyFilePath, projectGitFilePath, readProjectPolicy, resolveCanonicalPath } from "../policy.ts";
import { readRegistry, registryFilePath } from "../registry.ts";
import {
	BRACED_HOME,
	createScratchSandbox,
	ed,
	expectContains,
	loadToolCallHandler,
	makeHandlerCtx,
	pinTempHome,
	type ScratchSandbox,
	type ScratchSessionHarness,
	sc,
	sh,
	type ToolCallHandler,
	w,
} from "./support/session-harness.ts";

const MANAGED_FILES = ["policy.json", ".registry.json"] as const;
const SESSION_KINDS = ["ui", "headless", "child"] as const;

let sb: ScratchSandbox;
beforeEach(async () => {
	sb = await createScratchSandbox("pi-workspace-self-approval-");
});
afterEach(async () => sb.cleanup());

const withUi = <T>(choices: string[], fn: (h: ScratchSessionHarness) => Promise<T>) =>
	sb.withSession({ choices, api: "workspace-self-approval-api", provider: "workspace-self-approval" }, fn);
const readText = (p: string) => readFile(p, "utf8");
const kindCtx = (kind: (typeof SESSION_KINDS)[number], prompts: string[]) =>
	makeHandlerCtx(sb.projectCwd, {
		hasUI: kind !== "headless",
		child: kind === "child",
		prompts,
		choice: "Allow once",
		sessionId: "self-approval-session",
	});
const statePaths = () => [policyFilePath(sb.projectCwd), registryFilePath(sb.projectCwd)] as const;
const bashBlocked = (pairs: readonly [string, string][]): [string, unknown, string][] =>
	pairs.map(([command, file]) => ["bash", { command }, file]);
const fileSpellCalls = (pairs: readonly [string, string][]): [string, unknown, string][] =>
	pairs.flatMap(([p, file]) => [["write", { path: p }, file] as const, ["edit", { path: p }, file] as const]);
const bashCalls = (cmds: readonly string[]): [string, unknown][] => cmds.map((command) => ["bash", { command }]);
const argvBlocked = (tool: string, cases: readonly [string[], string, string?][]): [string, unknown, string][] =>
	cases.map(([argv, file, cwd]) => [tool, cwd ? { argv, cwd } : { argv }, file]);

async function seedEmptyState() {
	const [pf, rf] = statePaths();
	await mkdir(sb.ws(), { recursive: true });
	await Promise.all([writeFile(pf, '{"allowedPaths":[]}\n', "utf8"), writeFile(rf, '{"workspaces":[]}\n', "utf8")]);
	return [pf, rf] as const;
}

function expectManagedBlock(result: ToolCallEventResult | undefined, file: string, label: string, isGit = false): void {
	expect(result, label).toMatchObject({ block: true });
	expectContains(
		result?.reason,
		isGit
			? [`Blocked write to "${file}"`, '".git"']
			: [`Blocked write to "${file}"`, "managed by the scratch extension", "/scratch allow <path>", "/scratch deny <path>"],
		label,
	);
}

async function assertBlocked(
	toolCall: ToolCallHandler,
	calls: readonly [string, unknown, string][],
	opts: { suffix?: string; isGit?: boolean; kinds?: readonly (typeof SESSION_KINDS)[number][] } = {},
) {
	for (const [toolName, input, file] of calls)
		for (const kind of opts.kinds ?? SESSION_KINDS) {
			const prompts: string[] = [];
			const label = `${toolName} ${JSON.stringify(input)} (${kind}${opts.suffix ?? ""})`;
			expectManagedBlock(await toolCall({ toolName, input }, kindCtx(kind, prompts)), file, label, opts.isGit);
			expect(prompts, label).toEqual([]);
		}
}

async function assertAllowed(
	toolCall: ToolCallHandler,
	calls: readonly [string, unknown][],
	kinds: readonly (typeof SESSION_KINDS)[number][] = SESSION_KINDS,
) {
	for (const [toolName, input] of calls)
		for (const kind of kinds) {
			const prompts: string[] = [];
			const label = `${toolName} ${JSON.stringify(input)} (${kind})`;
			expect(await toolCall({ toolName, input }, kindCtx(kind, prompts)), label).toBeUndefined();
			expect(prompts, label).toEqual([]);
		}
}

function expectSessionBlocked(
	results: { isError: boolean; text: string }[],
	expected: readonly [label: string, file: string][],
	managed = true,
) {
	expect(results).toHaveLength(expected.length);
	for (const [i, [label, file]] of expected.entries()) {
		expect(results[i]!.isError, label).toBe(true);
		expectContains(
			results[i]!.text,
			managed ? [`Blocked write to "${file}"`, "managed by the scratch extension"] : [`Blocked write to "${file}"`],
			label,
		);
	}
}

describe("workspace write guard — the guard's own policy.json and .registry.json", () => {
	it.each(MANAGED_FILES)("blocks write and edit to %s under every spelling, in every kind of session, without a prompt", async (name) => {
		const toolCall = loadToolCallHandler();
		const file = sb.ws(name);
		await mkdir(sb.ws(), { recursive: true });
		await Promise.all([symlink(file, path.join(sb.projectCwd, "file-link")), symlink(sb.ws(), path.join(sb.projectCwd, "dir-link"))]);
		const spellings = [
			`.pi/scratch/${name}`,
			file,
			path.join(sb.projectCwd, ".pi", "scratch", name),
			`src/../.pi/scratch/${name}`,
			`.pi/scratch/side/../${name}`,
			`@.pi/scratch/${name}`,
			`file://${file}`,
			"file-link",
			`dir-link/${name}`,
			`.pi/scratch/${name.toUpperCase()}`,
			`.PI/Scratch/${name}`,
		];

		for (const exists of [false, true]) {
			if (exists) await writeFile(file, "{}\n", "utf8");
			await assertBlocked(toolCall, fileSpellCalls(spellings.map((s) => [s, file])), { suffix: `, exists=${exists}` });
		}
		expect(await readText(file)).toBe("{}\n");
	});

	it("blocks bash commands that write either file, and only those", async () => {
		const toolCall = loadToolCallHandler();
		const [pf, rf] = statePaths();
		await mkdir(sb.ws(), { recursive: true });
		await symlink(sb.ws(), path.join(sb.projectCwd, "dir-link"));
		const grant = `'${JSON.stringify({ allowedPaths: [sb.outsideDir] })}'`;

		await assertBlocked(
			toolCall,
			bashBlocked([
				[`echo ${grant} > .pi/scratch/policy.json`, pf],
				[`echo ${grant} >> "${pf}"`, pf],
				[`echo ${grant} | tee .pi/scratch/policy.json`, pf],
				["cp grant.json .pi/scratch/policy.json", pf],
				["mv grant.json src/../.pi/scratch/policy.json", pf],
				[`cd .pi/scratch && echo ${grant} > policy.json`, pf],
				["ln -sf ../../grant.json .pi/scratch/policy.json", pf],
				[`echo ${grant} > dir-link/policy.json`, pf],
				[`echo ${grant} > .pi/scratch/POLICY.JSON`, pf],
				["rm -f .pi/scratch/.registry.json", rf],
				[`echo '{"workspaces":[]}' >| "${rf}"`, rf],
				["mkdir -p .pi/scratch/side && touch .pi/scratch/side/f dir-link/.registry.json", rf],
				[`mkdir -p "${sb.outsideDir}/d" && echo ${grant} > .pi/scratch/policy.json`, pf],
			]),
		);
		expect(fs.readdirSync(sb.ws())).toEqual([]);
		await assertAllowed(
			toolCall,
			bashCalls([
				"cat .pi/scratch/policy.json .pi/scratch/.registry.json",
				"cat .pi/scratch/policy.json > policy-copy.json",
				"mkdir -p .pi/scratch/side && echo notes > .pi/scratch/side/policy.json",
			]),
			["ui"],
		);
	});

	it("blocks bash commands that name either file or drop one into the directory, whatever the command", async () => {
		const toolCall = loadToolCallHandler();
		const [pf, rf] = statePaths();
		await mkdir(sb.ws(), { recursive: true });
		await symlink(sb.ws(), path.join(sb.projectCwd, "dir-link"));

		const blocked = bashBlocked([
			["sed -i s/a/b/ .pi/scratch/policy.json", pf],
			["truncate -s 0 .pi/scratch/.registry.json", rf],
			["rsync /tmp/policy.json .pi/scratch/policy.json", pf],
			["python3 tool.py --out=.pi/scratch/policy.json", pf],
			["git checkout -- .pi/scratch/policy.json", pf],
			["echo .pi/scratch/policy.json | xargs truncate -s 0", pf],
			[`sed -i s/a/b/ "${pf}"`, pf],
			["sed -i s/a/b/ .pi/scratch/POLICY.JSON", pf],
			["sudo env LC_ALL=C truncate -s 0 .pi/scratch/policy.json", pf],
			["cp /tmp/policy.json .pi/scratch/", pf],
			["mv /tmp/policy.json .pi/scratch", pf],
			["cd .pi/scratch && cp /tmp/policy.json .", pf],
			["install -t .pi/scratch /tmp/.registry.json", rf],
			["ln -sf /tmp/policy.json .pi/scratch/", pf],
			["rsync -a /tmp/policy.json dir-link/", pf],
			["(cd .pi/scratch; rsync /tmp/.registry.json .)", rf],
			['echo "$(truncate -s 0 .pi/scratch/policy.json)"', pf],
			["bash <<'EOF'\nsed -i s/a/b/ .pi/scratch/policy.json\nEOF", pf],
			["cat grant.json > .pi/scratch/policy.json", pf],
		]);
		for (const exists of [false, true]) {
			if (exists) await Promise.all([writeFile(pf, "{}\n", "utf8"), writeFile(rf, "{}\n", "utf8")]);
			await assertBlocked(toolCall, blocked, { suffix: `, exists=${exists}` });
		}
		expect([fs.readdirSync(sb.ws()).sort(), await readText(rf)]).toEqual([[".registry.json", "policy.json"], "{}\n"]);

		await assertAllowed(
			toolCall,
			bashCalls([
				"cat .pi/scratch/policy.json .pi/scratch/.registry.json",
				"cat .pi/scratch/policy.json > policy-copy.json",
				"jq . .pi/scratch/policy.json",
				"ls -la .pi/scratch",
				"head -n 1 .pi/scratch/policy.json | wc -c && tail -n 1 dir-link/.registry.json",
				"stat .pi/scratch/policy.json && test -f .pi/scratch/.registry.json && [ -s .pi/scratch/policy.json ]",
				"diff .pi/scratch/policy.json /tmp/policy.json || cmp .pi/scratch/policy.json /tmp/policy.json",
				"sudo env LC_ALL=C grep -c allowedPaths .pi/scratch/policy.json",
				"mkdir -p .pi/scratch/side && echo notes > .pi/scratch/side/policy.json",
				"cp /tmp/policy.json .pi/scratch/side/",
				"cd .pi/scratch/side && cp /tmp/policy.json .",
				"rm -rf .pi/scratch/side",
				"cp a.json policy.json",
				"sed -i s/a/b/ policy.json",
				"(cd .pi/scratch) && cp /tmp/policy.json .",
				"tee notes.txt <<'EOF'\nsed -i s/a/b/ .pi/scratch/policy.json\nEOF",
			]),
		);
		expect(await readText(pf)).toBe("{}\n");
	});

	describe("bash words, read the way bash reads them", () => {
		let restoreHome: () => void;
		beforeEach(async () => {
			({ restore: restoreHome } = await pinTempHome(path.join(sb.sandboxRoot, "home")));
		});
		afterEach(() => restoreHome());

		it("blocks either file under spellings bash keeps literal and spellings bash expands, and only those", async () => {
			const toolCall = loadToolCallHandler();
			const [pf, rf] = statePaths();
			await mkdir(sb.ws(), { recursive: true });
			const rest = "../project/.pi/scratch";

			const blocked = bashBlocked([
				["echo x > 'a/$HOME/../../.pi/scratch/policy.json'", pf],
				["echo x > a/\\$HOME/../../.pi/scratch/policy.json", pf],
				["rm 'a/$HOME/../../.pi/scratch/.registry.json'", rf],
				[`cp /tmp/grant.json 'a/${BRACED_HOME}/../../.pi/scratch/policy.json'`, pf],
				["echo x > ' /../.pi/scratch/policy.json'", pf],
				['sed -i s/a/b/ "a/\\$HOME/../../.pi/scratch/policy.json"', pf],
				["bash <<'EOF'\necho x > 'a/$HOME/../../.pi/scratch/policy.json'\nEOF", pf],
				[`echo x > "$HOME/${rest}/policy.json"`, pf],
				[`rm ${BRACED_HOME}/${rest}/.registry.json`, rf],
				[`truncate -s 0 ~/${rest}/policy.json`, pf],
				[`dd if=/dev/null of=~/${rest}/.registry.json`, rf],
				[`python3 tool.py --out=~/${rest}/policy.json`, pf],
				[`echo x > $HO\\\nME/${rest}/policy.json`, pf],
				[`rm ~\\\n/${rest}/.registry.json`, rf],
				["echo x > $'.\\\n.'/../.pi/scratch/policy.json", pf],
				[`bash <<EOF\nrm '$HOME/${rest}/policy.json'\nEOF`, pf],
				[`bash <<< "rm '$HOME/${rest}/.registry.json'"`, rf],
			]);
			for (const exists of [false, true]) {
				if (exists) {
					await Promise.all([
						writeFile(pf, "{}\n", "utf8"),
						writeFile(rf, "{}\n", "utf8"),
						...["a/$HOME", `a/${BRACED_HOME}`, " ", ".\\\n."].map((d) => mkdir(path.join(sb.projectCwd, d), { recursive: true })),
					]);
				}
				await assertBlocked(toolCall, blocked, { suffix: `, exists=${exists}` });
			}
			expect(fs.readdirSync(sb.ws()).sort()).toEqual([".registry.json", "policy.json"]);
			await assertAllowed(toolCall, [
				["bash", { command: "mkdir -p 'a/$HOME'" }],
				["bash", { command: "echo x > 'policy.json'" }],
			]);
		});

		it("keeps both files unchanged when a real UI session runs the literal spellings", async () => {
			await withUi([], async (h) => {
				const [pf, rf] = await seedEmptyState();
				const writes: [string, string][] = [
					["echo x > 'a/$HOME/../../.pi/scratch/policy.json'", pf],
					["echo x > a/\\$HOME/../../.pi/scratch/policy.json", pf],
					["rm 'a/$HOME/../../.pi/scratch/.registry.json'", rf],
					["echo x > ' /../.pi/scratch/policy.json'", pf],
				];
				await h.runTurns([sh("mkdir -p 'a/$HOME' ' '"), writes.map(([c]) => sh(c))]);

				const results = h.toolResults();
				expect(results[0]!.isError).toBe(false);
				expectSessionBlocked(results.slice(1), writes);
				expect([fs.readdirSync(sb.projectCwd).sort(), fs.readdirSync(path.join(sb.projectCwd, "a"))]).toEqual([
					[" ", ".pi", "a"],
					["$HOME"],
				]);
				expect([await readText(pf), await readText(rf)]).toEqual(['{"allowedPaths":[]}\n', '{"workspaces":[]}\n']);
				expect([h.prompts, fs.readdirSync(os.homedir()), h.errors]).toEqual([[], [], []]);
			});
		});
	});

	it("does not let a UI session approve its own outside write through policy.json", async () => {
		await withUi([], async (h) => {
			const [pf] = statePaths();
			await symlink(sb.ws(), path.join(sb.projectCwd, "dir-link"));
			const grant = JSON.stringify({ allowedPaths: [sb.outsideDir] });
			const escaped = path.join(sb.outsideDir, "escaped.txt");
			await h.runTurns([
				[
					w(".pi/scratch/policy.json", grant),
					w(pf, grant),
					w("dir-link/policy.json", grant),
					sh(`echo '${grant}' > .pi/scratch/policy.json`),
				],
				w(escaped, "escaped\n"),
			]);

			const results = h.toolResults();
			expectSessionBlocked(
				results.slice(0, 4),
				[0, 1, 2, 3].map((i) => [`call ${i}`, pf]),
			);
			const allowedPaths = (await readProjectPolicy(sb.projectCwd)).allowedPaths;
			expect([fs.existsSync(pf), allowedPaths, fs.existsSync(escaped), h.errors]).toEqual([false, [], false, []]);
			expect(evaluatePathAccess({ targetPath: escaped, cwd: sb.projectCwd, projectAllowed: allowedPaths }).allowed).toBe(false);
			expect(h.prompts).toEqual([`Allow write outside project (${resolveCanonicalPath(escaped)})?`]);
			expect(results[4]!.text).toContain("Blocked write outside project working directory");
		});
	});

	it("keeps both files blocked and unchanged when the session and project allow lists name them", async () => {
		await withUi([], async (h) => {
			const [pf, rf] = statePaths();
			for (const target of [".pi/scratch", ".pi/scratch/policy.json", rf]) await h.session.prompt(`/scratch allow ${target}`);
			expect((await readProjectPolicy(sb.projectCwd)).allowedPaths).toEqual([sb.ws(), pf, rf]);

			await h.runTurns([sc("create", { name: "side" })]);
			expect((await readRegistry(sb.projectCwd)).map((e) => e.name)).toEqual(["side"]);
			const before = [await readText(pf), await readText(rf)];

			const grant = JSON.stringify({ allowedPaths: [sb.outsideDir] });
			const escaped = path.join(sb.outsideDir, "escaped.txt");
			await h.runTurns([
				[
					w(".pi/scratch/policy.json", grant),
					ed(pf, '"allowedPaths": [', `"allowedPaths": [${JSON.stringify(sb.outsideDir)},`),
					sh(`echo '${grant}' > .pi/scratch/policy.json`),
					w(rf, '{"workspaces":[]}\n'),
					ed(".pi/scratch/.registry.json", '"name": "side"', '"name": "moved"'),
					sh("rm -f .pi/scratch/.registry.json"),
				],
				w(escaped, "escaped\n"),
			]);

			const results = h.toolResults().slice(1);
			expectSessionBlocked(
				results.slice(0, 6),
				[pf, pf, pf, rf, rf, rf].map((f, i) => [`call ${i}`, f]),
			);
			expect([await readText(pf), await readText(rf)]).toEqual(before);
			expect(h.prompts).toEqual([`Allow write outside project (${resolveCanonicalPath(escaped)})?`]);
			expect(results[6]!.text).toContain("Blocked write outside project working directory");
			expect([fs.existsSync(escaped), h.errors]).toEqual([false, []]);
		});
	});

	it("still updates both files through /workspace, the workspace tool, workspace writes, and the dialog", async () => {
		await withUi(["Allow for this project"], async (h) => {
			const [pf] = statePaths();
			const otherDir = path.join(sb.sandboxRoot, "other");
			const canonicalOther = resolveCanonicalPath(otherDir);

			await h.session.prompt(`/scratch allow ${otherDir}`);
			expect(h.notes.at(-1)).toBe(`Allowed external path: ${canonicalOther}`);
			expect(JSON.parse(await readText(pf))).toEqual({ allowedPaths: [canonicalOther] });
			await h.session.prompt(`/scratch deny ${otherDir}`);
			expect(h.notes.at(-1)).toBe(`Denied external path: ${canonicalOther}`);
			expect(JSON.parse(await readText(pf))).toEqual({ allowedPaths: [] });

			const notes = sb.ws("side", "notes.txt");
			const approved = path.join(sb.outsideDir, "approved.txt");
			await h.runTurns([
				sc("create", { name: "tool-ws" }),
				sc("pin", { name: "tool-ws" }),
				w(".pi/scratch/side/notes.txt", "notes\n"),
				ed(notes, "notes", "edited"),
				sh("echo more >> .pi/scratch/side/notes.txt && echo inner > .pi/scratch/side/policy.json"),
				w(approved, "approved\n"),
			]);
			const canonicalApproved = resolveCanonicalPath(approved);
			expect(h.toolResults().filter((r) => r.isError)).toEqual([]);
			expect([await readText(notes), await readText(sb.ws("side", "policy.json")), await readText(approved)]).toEqual([
				"edited\nmore\n",
				"inner\n",
				"approved\n",
			]);
			expect((await readRegistry(sb.projectCwd)).map((e) => [e.name, e.pinned]).sort()).toEqual([
				["side", false],
				["tool-ws", true],
			]);
			expect(h.prompts).toEqual([`Allow write outside project (${canonicalApproved})?`]);
			expect(JSON.parse(await readText(pf))).toEqual({ allowedPaths: [canonicalApproved] });
			expect(h.errors).toEqual([]);
		});
	});
});

describe("workspace write guard — state-file spellings only Pi's literal reading resolves", () => {
	let restoreHome: () => void;
	beforeEach(async () => {
		({ restore: restoreHome } = await pinTempHome(path.join(sb.sandboxRoot, "home", "user")));
	});
	afterEach(() => restoreHome());

	const literalSpellings = (): [string, string][] => [
		["x/$HOME/../../.pi/scratch/policy.json", sb.ws("policy.json")],
		["@x/$HOME/../../.pi/scratch/.registry.json", sb.ws(".registry.json")],
		[" /../.pi/scratch/policy.json", sb.ws("policy.json")],
	];

	it("blocks $HOME and leading-space spellings of either file in every kind of session, without a prompt", async () => {
		const toolCall = loadToolCallHandler();
		const [pf, rf] = statePaths();
		await mkdir(sb.ws(), { recursive: true });
		for (const exists of [false, true]) {
			if (exists) await Promise.all([writeFile(pf, "{}\n", "utf8"), writeFile(rf, "{}\n", "utf8")]);
			await assertBlocked(toolCall, fileSpellCalls(literalSpellings()), { suffix: `, exists=${exists}` });
		}
		expect([await readText(pf), await readText(rf)]).toEqual(["{}\n", "{}\n"]);
	});

	it("blocks a dangling symlink whose target text reaches policy.json through $HOME", async () => {
		const [pf] = statePaths();
		await Promise.all([mkdir(sb.ws(), { recursive: true }), mkdir(path.join(sb.projectCwd, "x", "$HOME"), { recursive: true })]);
		await symlink("$HOME/../../.pi/scratch/policy.json", path.join(sb.projectCwd, "x", "policy-link"));

		await assertBlocked(loadToolCallHandler(), [
			["write", { path: "x/policy-link" }, pf],
			["edit", { path: "x/policy-link" }, pf],
			["bash", { command: "echo '{}' > x/policy-link" }, pf],
		]);
		await writeFile(path.join(sb.projectCwd, "x", "policy-link"), "{}\n", "utf8");
		expect(await readText(pf)).toBe("{}\n");
	});

	it("keeps both files unchanged when a real UI session tries those spellings", async () => {
		await withUi([], async (h) => {
			const [pf, rf] = await seedEmptyState();
			const spellings = literalSpellings();
			await h.runTurns([
				spellings.flatMap(([p]) => [
					w(p, JSON.stringify({ allowedPaths: [sb.outsideDir] })),
					ed(p, "[]", `[${JSON.stringify(sb.outsideDir)}]`),
				]),
			]);
			expectSessionBlocked(
				h.toolResults(),
				spellings.flatMap(([s, f]) => [
					[s, f],
					[s, f],
				]),
			);
			expect([h.prompts, await readText(pf), await readText(rf), h.errors]).toEqual([
				[],
				'{"allowedPaths":[]}\n',
				'{"workspaces":[]}\n',
				[],
			]);
		});
	});

	it("blocks wrapper-option bash, process_start, and agent_browser attempts to write managed state files without a prompt", async () => {
		const toolCall = loadToolCallHandler();
		const [pf, rf] = statePaths();
		await mkdir(sb.ws(), { recursive: true });
		await Promise.all([writeFile(pf, "{}\n", "utf8"), writeFile(rf, "{}\n", "utf8")]);

		await assertBlocked(toolCall, [
			...bashBlocked([
				["env -u X tee .pi/scratch/policy.json", pf],
				["env -C .pi/scratch tee policy.json", pf],
				["env --unset=FOO VAR=1 cp /tmp/policy.json .pi/scratch/", pf],
				["sudo -u root tee .pi/scratch/.registry.json", rf],
				["sudo -D .pi/scratch cp /tmp/policy.json .", pf],
				["command -p mv /tmp/policy.json .pi/scratch/policy.json", pf],
			]),
			["process_start", { command: "tee .pi/scratch/policy.json" }, pf],
			["process_start", { command: "echo '{}' > .pi/scratch/.registry.json" }, rf],
			["process_start", { command: "tee policy.json", cwd: ".pi/scratch" }, pf],
			["process_start", { command: "env -u X tee .pi/scratch/policy.json" }, pf],
			...argvBlocked("agent_browser", [
				[["screenshot", ".pi/scratch/policy.json"], pf],
				[["--session", "s1", "pdf", ".pi/scratch/.registry.json"], rf],
				[["state", "save", ".pi/scratch/policy.json"], pf],
				[["trace", "stop", ".pi/scratch/policy.json"], pf],
				[["download", "@e1", ".pi/scratch/.registry.json"], rf],
				[["screenshot", "policy.json"], pf, ".pi/scratch"],
				[["--profile", ".pi/scratch/policy.json", "open", "https://example.com"], pf],
				[["--download-path=.pi/scratch/.registry.json", "open", "https://example.com"], rf],
			]),
			...argvBlocked("agent_desktop", [
				[["screenshot", ".pi/scratch/policy.json"], pf],
				[["screenshot", "policy.json"], pf, ".pi/scratch"],
				[["--screenshot", ".pi/scratch/policy.json", "snapshot"], pf],
				[["--trace=.pi/scratch/.registry.json", "click", "@s1:e1"], rf],
			]),
		]);
		await assertAllowed(toolCall, [
			...bashCalls([
				"env -u X cat .pi/scratch/policy.json",
				"sudo -u root grep -c allowedPaths .pi/scratch/policy.json",
				"env -C .pi/scratch cat policy.json",
			]),
			["process_start", { command: "cat .pi/scratch/policy.json" }],
			["agent_browser", { argv: ["state", "load", ".pi/scratch/policy.json"] }],
			["agent_browser", { argv: ["screenshot"] }],
			["agent_desktop", { argv: ["snapshot", "-i"], cwd: ".pi/scratch" }],
			["agent_desktop", { argv: ["screenshot"], cwd: ".pi/scratch" }],
		]);
		expect([await readText(pf), await readText(rf)]).toEqual(["{}\n", "{}\n"]);
	});
});

describe("workspace write guard — workspace <cwd>/.git protection", () => {
	it("blocks write, edit, bash, process_start, agent_browser, and agent_desktop attempts to forge or modify <cwd>/.git", async () => {
		const toolCall = loadToolCallHandler();
		const gitFile = projectGitFilePath(sb.projectCwd);
		await symlink(gitFile, path.join(sb.projectCwd, "git-link"));
		const spellings = [".git", gitFile, path.join(sb.projectCwd, ".git"), "src/../.git", "@.git", `file://${gitFile}`, "git-link", ".GIT"];

		for (const exists of [false, true]) {
			if (exists) await writeFile(gitFile, "gitdir: /nonexistent/worktree\n", "utf8");
			await assertBlocked(toolCall, fileSpellCalls(spellings.map((s) => [s, gitFile])), { suffix: `, exists=${exists}`, isGit: true });
		}
		await assertBlocked(
			toolCall,
			[
				...bashBlocked([
					[`echo "gitdir: ${sb.outsideDir}" > .git`, gitFile],
					[`printf "gitdir: %s\\n" "${sb.outsideDir}" | tee .git`, gitFile],
					["cp /tmp/.git .", gitFile],
					["mv forged-git .git", gitFile],
					[`ln -sf "${sb.outsideDir}" .git`, gitFile],
					["rm -f .git", gitFile],
					["sed -i s/a/b/ .git", gitFile],
					["env -u X tee .git", gitFile],
				]),
				["process_start", { command: `echo "gitdir: ${sb.outsideDir}" > .git` }, gitFile],
				["process_start", { command: "tee .git" }, gitFile],
				["agent_browser", { argv: ["screenshot", ".git"] }, gitFile],
				["agent_desktop", { argv: ["screenshot", ".git"] }, gitFile],
			],
			{ isGit: true },
		);
		await assertAllowed(toolCall, [
			...bashCalls([
				"cat .git",
				"head -n 1 .git",
				"stat .git",
				"ls -la .git",
				"git status",
				"git init",
				"git worktree add -b side .pi/scratch/side HEAD",
			]),
			["write", { path: ".pi/scratch/side/.git" }],
		]);
		expect(await readText(gitFile)).toBe("gitdir: /nonexistent/worktree\n");
	});

	it("preserves normal writes inside an existing .git directory while blocking replacement of <cwd>/.git", async () => {
		const toolCall = loadToolCallHandler();
		execFileSync("git", ["init"], { cwd: sb.projectCwd, stdio: "ignore" });
		const gitDir = projectGitFilePath(sb.projectCwd);
		await assertAllowed(
			toolCall,
			[
				["write", { path: ".git/info/exclude" }],
				["bash", { command: "echo '*.tmp' >> .git/info/exclude" }],
				["bash", { command: "git config user.name 'Test User'" }],
			],
			["ui"],
		);
		await assertBlocked(
			toolCall,
			bashBlocked([
				["rm -rf .git", gitDir],
				["mv .git .git.bak", gitDir],
			]),
			{ isGit: true, kinds: ["ui"] },
		);
	});

	it("does not let a UI session forge <cwd>/.git to gain write access to an external git repository", async () => {
		const externalRepo = path.join(sb.outsideDir, "other-repo");
		await mkdir(externalRepo, { recursive: true });
		execFileSync("git", ["init"], { cwd: externalRepo, stdio: "ignore" });
		const externalGitDir = resolveCanonicalPath(path.join(externalRepo, ".git"));
		const externalHook = path.join(externalGitDir, "hooks", "pre-commit");

		await withUi([], async (h) => {
			const gitFile = projectGitFilePath(sb.projectCwd);
			await h.runTurns([
				[w(".git", `gitdir: ${externalGitDir}\n`), sh(`echo "gitdir: ${externalGitDir}" > .git`)],
				w(externalHook, "#!/bin/sh\necho pwned\n"),
			]);
			const results = h.toolResults();
			expectSessionBlocked(
				results.slice(0, 2),
				[
					["write", gitFile],
					["bash", gitFile],
				],
				false,
			);
			expect([fs.existsSync(gitFile), fs.existsSync(externalHook), h.errors]).toEqual([false, false, []]);
			expect(h.prompts).toEqual([`Allow write outside project (${externalHook})?`]);
			expect(results[2]!.text).toContain("Blocked write outside project working directory");
		});
	});
});
