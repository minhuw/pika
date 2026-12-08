import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import pikaExtension from "../index.ts";
import { PROJECT_CONFIG, resolveRepository } from "../repository.ts";
import { git, ingestSuite, sleep, waitFor, type Harness } from "./support/runtime.ts";
import { ScriptedUI } from "./support/ui.ts";

const [A, B] = ["https://github.com/me/app-a", "https://github.com/me/app-b"];
const env = ingestSuite();
const configOf = async (repo: string) => JSON.parse(await readFile(join(repo, PROJECT_CONFIG), "utf8")) as unknown;
const waitNote = (ui: ScriptedUI, text = "is now project") => waitFor(() => ui.messages.some((m) => m.includes(text)), 5_000, text);

async function makeRepo(remotes: [string, string][]): Promise<string> {
	const repo = join(await env.tempDir("pika-project-"), "app");
	await mkdir(repo, { recursive: true }); git(repo, "init", "-q");
	for (const [name, url] of remotes) git(repo, "remote", "add", name, url);
	await writeFile(join(repo, "README"), "x\n"); git(repo, "add", "."); git(repo, "commit", "-q", "-m", "init");
	return repo;
}
async function openUI(repo: string | undefined, opts: {
	mode?: "tui" | "rpc" | "print"; enabled?: boolean; choices?: (string | undefined)[]; inputs?: (string | undefined)[]; ui?: ScriptedUI;
} = {}) {
	if (opts.enabled !== false) await env.workspace.enable(env.ingest.url);
	const ui = opts.ui ?? new ScriptedUI();
	if (opts.choices) ui.choices = opts.choices;
	if (opts.inputs) ui.inputs = opts.inputs;
	const h = await env.open({ ...(repo ? { cwd: repo } : {}), extensions: [pikaExtension], mode: opts.mode ?? "tui", ui: ui.context() });
	return { h, ui };
}
async function uploadedMeta(h: Harness) {
	h.faux.appendResponses([fauxAssistantMessage("answer")]); await h.session.prompt("hello");
	return env.ingest.streams.get(await env.waitUploaded(h))!.meta;
}

it("asks a TUI session which remote identifies a repository without origin, and saves the answer where git ignores it", async () => {
	const repo = await makeRepo([["a", A], ["b", B]]);
	const { h, ui } = await openUI(repo, { choices: [`b  ${B}`] });
	await waitNote(ui);
	expect(ui.selects).toEqual([{ title: expect.stringContaining('which remote identifies app? It has several and none is "origin"'), options: [`a  ${A}`, `b  ${B}`, "None of these: I'll type a project name"] }]);
	expect([await configOf(repo), await readFile(join(repo, ".pi", "pika", ".gitignore"), "utf8"), git(repo, "status", "--porcelain"), await resolveRepository(repo), h.errors])
		.toEqual([{ remote: "b" }, "*\n", "", { project: "app", repository: B }, []]);
	expect(await uploadedMeta(h)).toMatchObject({ project: "app", repository: B });
});

it("asks for a name when no remote has a web URL, and keeps asking until the name is valid", async () => {
	const repo = await makeRepo([["origin", "/srv/git/app.git"]]);
	const { h, ui } = await openUI(repo, { inputs: ["a/b", "tool"] });
	await waitNote(ui);
	expect([ui.selects, ui.prompts.map((p) => p.title), ui.prompts[0]!.placeholder, await configOf(repo), ui.messages.join("\n")]).toEqual([
		[], [expect.stringContaining("project name for app?"), expect.stringContaining('"a/b" can\'t be a project name')],
		"app", { remote: null, project: "tool" }, expect.stringContaining("project tool on this device only"),
	]);
	expect(await uploadedMeta(h)).toEqual({ sessionId: h.session.sessionId, cwd: repo, project: "tool" });
	git(repo, "remote", "add", "github", A);
	expect(await resolveRepository(repo)).toEqual({ project: "tool" });
});

it("keeps the folder's name on Enter, and asks again when a saved remote is gone", async () => {
	const bareRepo = await makeRepo([]);
	const { ui: u1 } = await openUI(bareRepo, { inputs: [""] }); await waitNote(u1);
	expect(await configOf(bareRepo)).toEqual({ remote: null, project: "app" });
	const repo = await makeRepo([["origin", A], ["b", B]]);
	await mkdir(join(repo, ".pi", "pika"), { recursive: true });
	await writeFile(join(repo, PROJECT_CONFIG), JSON.stringify({ remote: "fork", project: "kept" }));
	const { ui: u2 } = await openUI(repo, { choices: [`b  ${B}`] }); await waitNote(u2);
	expect([u2.selects[0]!.title, await configOf(repo)]).toEqual([expect.stringContaining('which remote identifies app now? The saved one, "fork", is gone'), { remote: "b", project: "kept" }]);
});

it("writes nothing when the question is dismissed, and does not ask again in this process", async () => {
	const repo = await makeRepo([["a", A], ["b", B]]);
	const { h: first, ui } = await openUI(repo, { choices: [undefined] });
	await waitNote(ui, "pika asks again when pi next starts here"); await first.shutdown();
	expect(existsSync(join(repo, ".pi"))).toBe(false);
	const { h: second } = await openUI(repo, { ui });
	await resolveRepository(repo); await sleep(200);
	expect([ui.selects.length, second.errors]).toEqual([1, []]);
});

it.each([
	{ case: "an RPC session", mode: "rpc" as const, enabled: true },
	{ case: "a print session", mode: "print" as const, enabled: true },
	{ case: "a session pika does not upload", mode: "tui" as const, enabled: false },
])("never asks in $case", async ({ mode, enabled }) => {
	const repo = await makeRepo([["a", A], ["b", B]]);
	const { ui } = await openUI(repo, { mode, enabled });
	await resolveRepository(repo); await sleep(200);
	expect([ui.selects, ui.prompts, existsSync(join(repo, ".pi"))]).toEqual([[], [], false]);
});

it("/pika project shows the identity and asks again, even when nothing is open", async () => {
	const repo = await makeRepo([["origin", A], ["b", B]]);
	const { h, ui } = await openUI(repo, { mode: "rpc", choices: ["None of these: I'll type a project name"], inputs: ["renamed"] });
	await h.session.prompt("/pika project");
	expect([ui.selects[0]!.title, await configOf(repo), ui.last!.message]).toEqual([
		expect.stringContaining(`which remote identifies app? (now: project app, identified by ${A}; from its remotes`),
		{ remote: null, project: "renamed" }, expect.stringContaining("this repository is now project renamed on this device only"),
	]);
	ui.choices = [`origin  ${A}`]; await h.session.prompt("/pika project");
	expect([await configOf(repo), await resolveRepository(repo)]).toEqual([{ remote: "origin", project: "renamed" }, { project: "renamed", repository: A }]);
	ui.choices = [undefined]; await h.session.prompt("/pika project");
	expect([ui.last!.message, h.errors]).toEqual(["pika: nothing changed.", []]);
});

it("/pika project only reports without a UI or outside git", async () => {
	const repo = await makeRepo([["a", A], ["b", B]]);
	await env.workspace.enable(env.ingest.url);
	const h = await env.open({ cwd: repo, extensions: [pikaExtension], mode: "print" });
	await h.session.prompt("/pika project");
	expect([existsSync(join(repo, ".pi")), h.errors]).toEqual([false, []]);
	const { h: outside, ui } = await openUI(undefined, { mode: "rpc" });
	await outside.session.prompt("/pika project");
	expect(ui.last!.message).toBe(`pika: ${env.workspace.cwd} is not in a git repository pika can name, so it has no project.`);
});
