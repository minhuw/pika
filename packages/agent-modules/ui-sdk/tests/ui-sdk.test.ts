// The vendored UI SDK skill: byte-identical to upstream.json and exposed as an explicit-only /skill:ui-sdk wrapper.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_RUNTIME_MODULES, AGENT_SKILLS } from "../../manifest.ts";

const extensionDir = fileURLToPath(new URL("..", import.meta.url));
const entryRoot = join(extensionDir, "entry");
const entrySkillDir = join(entryRoot, "ui-sdk");
const skillsRoot = join(extensionDir, "skills");
const skillDir = join(skillsRoot, "ui-sdk");

interface Upstream {
	commit: string;
	version: string;
	license: string;
	files: Record<string, string>;
	licenseFile: Record<string, string>;
}
const upstream = JSON.parse(readFileSync(join(extensionDir, "upstream.json"), "utf8")) as Upstream;

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const listFiles = (dir: string): string[] =>
	readdirSync(dir, { withFileTypes: true, recursive: true })
		.filter((entry) => entry.isFile())
		.map((entry) => relative(dir, join(entry.parentPath, entry.name)).split("\\").join("/"))
		.sort();

const temps: string[] = [];
afterEach(() => {
	for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function loadSkills(cwd: string, agentDir: string, options: { additionalSkillPaths?: string[] } = {}) {
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: true }),
		noExtensions: true,
		noThemes: true,
		noContextFiles: true,
		noPromptTemplates: true,
		...options,
	});
	await loader.reload();
	return loader.getSkills();
}

describe("vendored files", () => {
	it("pins a commit and a version", () => {
		expect(upstream.commit).toMatch(/^[0-9a-f]{40}$/);
		expect(upstream.version).toMatch(/^\d+\.\d+\.\d+/);
		expect(upstream.license).toBe("Apache-2.0");
	});

	it("ships exactly the files upstream.json lists, unmodified", () => {
		expect(listFiles(skillDir)).toEqual(Object.keys(upstream.files).sort());
		for (const [path, hash] of Object.entries(upstream.files)) expect(sha256(join(skillDir, path)), path).toBe(hash);
		for (const [path, hash] of Object.entries(upstream.licenseFile)) expect(sha256(join(extensionDir, path)), path).toBe(hash);
	});
});

describe("collection manifest", () => {
	it("publishes the wrapper entry in AGENT_SKILLS without loading any ui-sdk runtime or raw upstream skills", () => {
		expect(AGENT_SKILLS).toContain("./ui-sdk/entry");
		expect(AGENT_SKILLS).not.toContain("./ui-sdk/skills");
		expect(AGENT_RUNTIME_MODULES).not.toContain("./ui-sdk/index.ts");
		expect(AGENT_RUNTIME_MODULES.at(-1)).toBe("./pika/index.ts");
	});
});

describe("Pi skill loading", () => {
	it("loads the explicit-only /skill:ui-sdk wrapper from entry/ and resolves its vendored fallback", async () => {
		const root = mkdtempSync(join(tmpdir(), "ui-sdk-entry-skill-"));
		temps.push(root);
		const { skills, diagnostics } = await loadSkills(join(root, "project"), join(root, "agent"), { additionalSkillPaths: [entryRoot] });
		expect(diagnostics).toEqual([]);
		const matches = skills.filter((skill) => skill.name === "ui-sdk");
		expect(matches).toHaveLength(1);
		const [skill] = matches;
		expect(skill!.filePath).toBe(join(entrySkillDir, "SKILL.md"));
		expect(skill!.description.trim().length).toBeGreaterThan(0);
		expect(skill!.disableModelInvocation).toBe(true);

		const wrapperBody = readFileSync(skill!.filePath, "utf8");
		expect(wrapperBody).toContain("../../skills/ui-sdk/SKILL.md");
		const resolvedFallback = resolve(dirname(skill!.filePath), "../../skills/ui-sdk/SKILL.md");
		expect(resolvedFallback).toBe(join(skillDir, "SKILL.md"));
		expect(existsSync(resolvedFallback)).toBe(true);
	});

	it("loads the vendored ui-sdk SKILL.md directly with a description, model-invocable, without diagnostics", async () => {
		const root = mkdtempSync(join(tmpdir(), "ui-sdk-skill-"));
		temps.push(root);
		const { skills, diagnostics } = await loadSkills(join(root, "project"), join(root, "agent"), { additionalSkillPaths: [skillsRoot] });
		expect(diagnostics).toEqual([]);
		const matches = skills.filter((skill) => skill.name === "ui-sdk");
		expect(matches).toHaveLength(1);
		const [skill] = matches;
		expect(skill!.filePath).toBe(join(skillDir, "SKILL.md"));
		expect(skill!.description.trim().length).toBeGreaterThan(0);
		expect(skill!.description).toContain("ui-sdk");
		expect(skill!.disableModelInvocation).toBe(false);
	});
});
