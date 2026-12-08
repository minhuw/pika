import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAgentConfig, getAllTypes } from "../src/agent-types.js";
import subagentsExtension from "../src/index.js";
import { packageNameForPath, resetPackageState } from "../src/package-resources.js";
import { listSavedWorkflows, readSavedWorkflow } from "../src/workflow/saved.js";
import { type BootedPi, ctx, type Hermetic, hermeticDir, makePi, writeFiles } from "./helpers/suite-b-fixtures.js";

const AGENT = "---\nname: pkg-researcher\ndescription: From a package\ntools: read, grep\n---\nYou research.\n";
const ALL_ON = { packageAgents: true, packageWorkflows: true };
const wfMeta = (n: string, desc = "d") => `export const meta = { name: '${n}', description: '${desc}' }\n`;

describe("package-provided agents, wired through the extension", () => {
	let env: Hermetic;
	let booted: BootedPi;

	beforeEach(() => resetPackageState());
	afterEach(() => {
		env?.restore();
		resetPackageState();
		vi.restoreAllMocks();
	});

	function makePackage(name = "demo-subagents", excl = false): string {
		const root = join(env.dir, "packages", name);
		const subagents = {
			agents: excl ? ["./agents", "!./agents/wip.md"] : ["./agents"],
			workflows: excl ? ["./workflows", "!./workflows/wip-flow.js"] : ["./workflows"],
		};
		writeFiles(root, {
			"package.json": JSON.stringify({ name, version: "1.0.0", pi: { subagents } }),
			"agents/pkg-researcher.md": AGENT,
			"workflows/pkg-flow.js": `${wfMeta("pkg-flow", "shipped in a package")}return 'ok'\n`,
			...(excl
				? { "agents/wip.md": "---\nname: pkg-wip\ndescription: unfinished\n---\nWIP.\n", "workflows/wip-flow.js": wfMeta("wip-flow") }
				: {}),
		});
		return root;
	}

	const writePiSettings = (scope: "user" | "project", packages: string[]) =>
		writeFiles(scope === "user" ? (process.env.PI_CODING_AGENT_DIR as string) : join(env.dir, ".pi"), {
			"settings.json": JSON.stringify({ packages }),
		});

	const activate = () => {
		booted = makePi();
		subagentsExtension(booted.pi);
	};

	const boot = async (trusted: boolean) => {
		activate();
		await booted.lifecycle.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx({ isProjectTrusted: () => trusted }));
	};

	it.each([
		["no opt-in discovers neither agent nor workflow", undefined, "user", false, false, false],
		["user settings with opt-in discovers both", ALL_ON, "user", false, true, true],
		["untrusted project hides package agent", ALL_ON, "project", false, false, false],
		["trusted project registers after session_start", ALL_ON, "project", true, true, true],
		["packageAgents: false blocks agents", { packageAgents: false, packageWorkflows: true }, "user", false, false, true],
		["packageWorkflows: false blocks workflows only", { packageAgents: true, packageWorkflows: false }, "user", false, true, false],
		["allowlist naming another package blocks", { packageAgents: ["something-else"] }, "user", false, false, false],
		["allowlist naming short name admits", { packageAgents: ["demo-subagents"] }, "user", false, true, false],
	] as const)("%s", async (_label, settings, scope, trusted, hasAgent, hasFlow) => {
		env = hermeticDir(settings ? { settings } : {});
		writePiSettings(scope, [makePackage()]);
		await boot(trusted);
		expect(getAllTypes().includes("pkg-researcher")).toBe(hasAgent);
		expect(listSavedWorkflows(env.dir).includes("pkg-flow")).toBe(hasFlow);
		expect(readSavedWorkflow("pkg-flow", env.dir).ok).toBe(hasFlow);
	});

	it("traces loaded agent back to package, offers it in Agent tool spec, and lets project override it", async () => {
		env = hermeticDir({ settings: ALL_ON });
		writePiSettings("user", [makePackage()]);
		await boot(false);
		const cfg = getAgentConfig("pkg-researcher");
		expect(cfg?.source).toBe("package");
		expect(cfg?.sourcePath).toBeDefined();
		expect(packageNameForPath(cfg?.sourcePath ?? "", process.cwd())).toBe("demo-subagents");
		const tool = booted.tools.get("Agent");
		expect(JSON.stringify(tool?.description ?? "") + JSON.stringify(tool?.parameters ?? {})).toContain("pkg-researcher");

		env.restore();
		resetPackageState();
		env = hermeticDir({
			settings: ALL_ON,
			agentFiles: { "pkg-researcher": "---\nname: pkg-researcher\ndescription: Mine\n---\nLocal.\n" },
		});
		writePiSettings("user", [makePackage()]);
		await boot(false);
		expect(getAgentConfig("pkg-researcher")).toMatchObject({ source: "project", description: "Mine" });
	});

	it("applies gate at activation before session_start and skips broken files under strictAgentFiles", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			env = hermeticDir({ settings: { strictAgentFiles: true, packageAgents: false, packageWorkflows: true } });
			const root = makePackage();
			writeFileSync(join(root, "agents", "broken.md"), "---\nname: [unclosed\n---\nBody.");
			writePiSettings("user", [root]);
			expect(() => activate()).not.toThrow();
			expect(getAllTypes()).not.toContain("pkg-researcher");
		} finally {
			warn.mockRestore();
		}
	});

	it("! manifest exclusions hide excluded items while keeping siblings and other packages intact", async () => {
		env = hermeticDir({ settings: ALL_ON });
		writePiSettings("user", [makePackage("excluding-subagents", true)]);
		await boot(false);
		expect(getAllTypes()).toContain("pkg-researcher");
		expect(getAllTypes()).not.toContain("pkg-wip");
		expect(listSavedWorkflows(env.dir)).toContain("pkg-flow");
		expect(listSavedWorkflows(env.dir)).not.toContain("wip-flow");
		expect(readSavedWorkflow("wip-flow", env.dir).ok).toBe(false);

		writePiSettings("user", [makePackage("excluding-subagents", true), makePackage("other-subagents")]);
		resetPackageState();
		await boot(false);
		expect(listSavedWorkflows(env.dir)).toContain("pkg-flow");
		expect(getAllTypes()).toContain("pkg-researcher");
	});

	describe("a workflow declared as a single file", () => {
		function makeFilePkg(): string {
			const root = join(env.dir, "packages", "file-decl");
			writeFiles(root, {
				"package.json": JSON.stringify({ name: "file-decl", version: "1.0.0", pi: { subagents: { workflows: ["./declared.js"] } } }),
				"declared.js": wfMeta("declared"),
				"internal.js": wfMeta("internal"),
			});
			return root;
		}

		it("resolves declared file, hides undeclared sibling, and loses to local script", async () => {
			env = hermeticDir({ settings: ALL_ON });
			writePiSettings("user", [makeFilePkg()]);
			await boot(false);
			expect(readSavedWorkflow("declared", env.dir).ok).toBe(true);
			expect(listSavedWorkflows(env.dir)).toEqual(["declared"]);
			expect(readSavedWorkflow("internal", env.dir).ok).toBe(false);

			writeFiles(env.dir, { ".pi/workflows/declared.js": wfMeta("declared", "mine") });
			const found = readSavedWorkflow("declared", env.dir);
			expect(found.ok && found.path).toBe(join(env.dir, ".pi", "workflows", "declared.js"));
		});

		it("refuses declared file with no meta declaration and respects packageWorkflows gate", async () => {
			env = hermeticDir({ settings: ALL_ON });
			const root = makeFilePkg();
			writeFileSync(join(root, "declared.js"), "return 'not a workflow'\n");
			writePiSettings("user", [root]);
			await boot(false);
			const found = readSavedWorkflow("declared", env.dir);
			expect(found.ok).toBe(false);
			expect(found.ok ? "" : found.message).toContain("is not a workflow script");

			env.restore();
			resetPackageState();
			env = hermeticDir({ settings: { packageAgents: true, packageWorkflows: false } });
			writePiSettings("user", [makeFilePkg()]);
			await boot(false);
			expect(readSavedWorkflow("declared", env.dir).ok).toBe(false);
		});
	});

	describe("trusted project package reaches the model", () => {
		const typeList = () => String(booted.tools.get("Agent")?.description ?? "");

		it.each([
			["saved trust advertises", true, undefined, true, true, true],
			["defaultProjectTrust: always advertises", undefined, "always", true, true, true],
			["saved distrust blocks", false, undefined, false, false, false],
			["explicit distrust beats permissive default", false, "always", false, false, false],
			["first session registers but does not yet advertise", undefined, undefined, true, true, false],
		] as const)("%s", async (_label, savedTrust, defaultTrust, bootTrusted, inTypes, advertised) => {
			env = hermeticDir({ settings: ALL_ON });
			writePiSettings("project", [makePackage("project-scoped")]);
			const agentDir = process.env.PI_CODING_AGENT_DIR as string;
			if (savedTrust !== undefined) writeFileSync(join(agentDir, "trust.json"), JSON.stringify({ [realpathSync(env.dir)]: savedTrust }));
			if (defaultTrust) writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: defaultTrust }));

			await boot(bootTrusted);
			expect(getAllTypes().includes("pkg-researcher")).toBe(inTypes);
			expect(typeList().includes("- pkg-researcher:")).toBe(advertised);
		});
	});
});
