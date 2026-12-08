import { expect, it } from "vitest";
import type { ExtensionAPI, InputEvent, SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import { COMMAND_ENTRY_TYPE, extensionDir, usageExtension } from "../usage.ts";

const info = (name: string, source: SlashCommandInfo["source"], path?: string): SlashCommandInfo =>
	({ name, source, ...(path ? { sourceInfo: { path, source: "local", scope: "user", origin: "package" } } : {}) }) as SlashCommandInfo;
const COMMANDS = [
	info("review", "prompt", "/home/u/pi-extensions/extensions/quality/prompts/review.md"),
	info("loose", "prompt", "/home/u/.pi/agent/prompts/loose.md"), info("bare", "prompt"),
	info("skill:herder", "skill", "/home/u/pi-extensions/extensions/herder/skills/herder/SKILL.md"),
	info("pika", "extension", "/home/u/pi-extensions/extensions/pika/index.ts"),
];
function hook(commands: SlashCommandInfo[] = COMMANDS) {
	const entries: { type: string; data: unknown }[] = [];
	let handler: ((event: InputEvent) => unknown) | undefined;
	usageExtension({
		on: (event: string, fn: (event: InputEvent) => unknown) => { if (event === "input") handler = fn; },
		getCommands: () => commands, appendEntry: (type: string, data: unknown) => { entries.push({ type, data }); },
	} as unknown as ExtensionAPI);
	return { entries, input: (text: string, source: InputEvent["source"] = "interactive") => handler!({ type: "input", text, source }) };
}

it("records prompt templates and skills with their extension, stripping skill: prefix", () => {
	const { entries, input } = hook();
	expect([input("/review the parser"), input("/loose", "rpc"), input("/bare"), input("/skill:herder start a run")]).toEqual([undefined, undefined, undefined, undefined]);
	expect(entries).toEqual([
		{ type: COMMAND_ENTRY_TYPE, data: { command: "review", kind: "template", extension: "quality" } },
		{ type: COMMAND_ENTRY_TYPE, data: { command: "loose", kind: "template" } },
		{ type: COMMAND_ENTRY_TYPE, data: { command: "bare", kind: "template" } },
		{ type: COMMAND_ENTRY_TYPE, data: { command: "herder", kind: "skill", extension: "herder" } },
	]);
});

it("ignores unknown slash text, plain text, extension commands, extension input, and unreadable command lists", () => {
	const { entries, input } = hook();
	for (const text of ["/nope", "/skill:missing", "/", " /review", "please /review this", "", "/pika status"]) expect(input(text)).toBeUndefined();
	for (const text of ["/review", "/skill:herder"]) expect(input(text, "extension")).toBeUndefined();
	const broken = hook(null as never);
	expect([entries, broken.input("/review"), broken.entries]).toEqual([[], undefined, []]);
});

it("takes the directory after the last extensions segment", () => {
	for (const [path, expected] of [
		["/a/extensions/writer/prompts/x.md", "writer"], ["C:\\a\\extensions\\quality\\prompts\\x.md", "quality"],
		["/a/node_modules/pkg/extensions/goal/index.ts", "goal"], ["/home/u/.pi/agent/extensions/file.ts", undefined],
		["/a/pi-extensions/prompts/x.md", undefined], [undefined, undefined],
	] as const) expect(extensionDir(path)).toBe(expected);
});
