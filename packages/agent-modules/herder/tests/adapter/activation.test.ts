import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getCurrentSystemPrompt, getCurrentTools, InMemoryCredentialStore, type AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { createAgentSession, DefaultResourceLoader, formatSkillsForPrompt, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import herderExtension from "../../index.ts";
import { HERDER_MENTION_RE, HERDER_TOOL_NAMES, SKILL_LOCATIONS_MESSAGE } from "../../src/adapter/activation.ts";
import { SKILL_PATH, SKILLS_DIR } from "../../src/adapter/prompts.ts";
import { standingRegistry } from "../../src/adapter/standing.ts";
import { useGitFixtures, useTempDirs } from "../support/git-fixture.ts";

const skillsRoot = join(fileURLToPath(new URL("../../", import.meta.url)), "skills");
const fixtures = useGitFixtures({ beforeCleanup: () => { standingRegistry().grants.clear(); } });
const tempDirs = useTempDirs("herder-act-");
const loaderBase = { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, additionalSkillPaths: [skillsRoot], additionalPromptTemplatePaths: [] };

async function sessionAt(directory: string, manager = SessionManager.inMemory(directory)) {
	let api!: ExtensionAPI;
	const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
	const faux = fauxProvider({ api: "herder-activation-api", provider: "herder-activation", models: [{ id: "test" }] });
	const resources = new DefaultResourceLoader({ cwd: directory, agentDir: directory, ...loaderBase, extensionFactories: [(pi) => { api = pi; pi.registerProvider(faux.provider); herderExtension(pi); }] });
	await resources.reload();
	expect(resources.getExtensions().errors).toEqual([]);
	const { session } = await createAgentSession({
		cwd: directory, agentDir: directory, modelRuntime: runtime, model: faux.getModel("test")!, resourceLoader: resources, sessionManager: manager,
		settingsManager: SettingsManager.inMemory({ defaultTools: ["read", "bash", "edit", "write"], retry: { enabled: false } }),
	});
	const errors: unknown[] = [], notes: { message: string; type?: string }[] = [], requests: { tools: string[]; systemPrompt: string; raw: string }[] = [];
	await session.bindExtensions({ mode: "rpc", uiContext: { notify: (m: string, type?: string) => notes.push({ message: m, type }), setStatus: () => {} } as unknown as ExtensionUIContext, onError: (e) => errors.push(e) });
	const inspect = (msg: AssistantMessage): FauxResponseFactory => (ctx) => {
		requests.push({ tools: getCurrentTools(ctx.messages).map((t) => t.name), systemPrompt: getCurrentSystemPrompt(ctx.messages), raw: JSON.stringify(ctx.messages) });
		return msg;
	};
	const settled = () => new Promise<void>((resolve) => { const unsub = session.subscribe((e) => { if (e.type === "agent_settled") { unsub(); resolve(); } }); });
	const run = async (text: string) => { const done = settled(); await session.prompt(text); await done; };
	const locations = () => session.sessionManager.getBranch().filter((e) => e.type === "custom_message" && e.customType === SKILL_LOCATIONS_MESSAGE);
	let disposed = false;
	const dispose = async () => { if (disposed) return; disposed = true; await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); };
	fixtures.cleanup(dispose);
	return { session, api, faux, errors, notes, requests, inspect, settled, run, locations, dispose };
}
const expectTools = (tools: readonly string[], active: boolean) => { for (const name of HERDER_TOOL_NAMES) active ? expect(tools).toContain(name) : expect(tools).not.toContain(name); };

describe("Herder explicit-mention activation", () => {
	it("hides all three skills from <available_skills> and matches only herder mentions", async () => {
		const directory = tempDirs(), agentDir = join(directory, "agent");
		mkdirSync(agentDir);
		const loader = new DefaultResourceLoader({ cwd: directory, agentDir, settingsManager: SettingsManager.inMemory(), ...loaderBase });
		await loader.reload();
		const { skills, diagnostics } = loader.getSkills(), herderSkills = skills.filter((s) => s.name.startsWith("herder"));
		expect([diagnostics, herderSkills.map((s) => s.name).sort(), herderSkills.every((s) => s.disableModelInvocation), formatSkillsForPrompt(herderSkills)])
			.toEqual([[], ["herder", "herder-improve", "herder-simplify"], true, ""]);
		for (const [text, expected] of [
			["Use herder to add a greeting", true], ["/herder-improve quick", true], ["/skill:herder-simplify", true],
			['herder_run { action: "start" }', true], ["Inspect @extensions/herder/", true], ["Improve error messages and simplify the config parser", false],
		] as const) expect(HERDER_MENTION_RE.test(text)).toBe(expected);
	});

	it("omits herder_* tools and <available_skills> on startup and ordinary prompts, without starting a run", async () => {
		const h = await sessionAt(tempDirs());
		expectTools(h.session.getActiveToolNames(), false);
		h.faux.setResponses([h.inspect(fauxAssistantMessage("Improved the parser."))]);
		await h.run("Improve error messages and simplify the config parser");
		expectTools(h.requests[0]!.tools, false); expectTools(h.session.getActiveToolNames(), false);
		expect([h.requests.length, h.requests[0]!.systemPrompt.includes("<name>herder"), h.requests[0]!.systemPrompt.includes(SKILLS_DIR), h.locations(), h.notes, h.errors]).toEqual([1, false, false, [], [], []]);
	});

	it.each([
		{ label: "explicit herder mention", input: "Use herder to add a greeting", expectLocations: 1 },
		{ label: "/skill:herder", input: "/skill:herder add a greeting", expectLocations: 0 },
	])("activates herder_* on Turn 1 for $label", async ({ input, expectLocations }) => {
		const h = await sessionAt(tempDirs());
		expectTools(h.session.getActiveToolNames(), false);
		h.faux.setResponses([h.inspect(fauxAssistantMessage("Herder is ready.")), fauxAssistantMessage("Still ready.")]);
		await h.run(input);
		expectTools(h.requests[0]!.tools, true); expectTools(h.session.getActiveToolNames(), true);
		expect([h.requests[0]!.raw.includes(SKILLS_DIR.replaceAll("\\", "\\\\")), h.locations().length, h.errors]).toEqual([true, expectLocations, []]);
		if (expectLocations) {
			expect(h.locations()[0]).toMatchObject({ display: false, content: expect.stringContaining(SKILL_PATH) });
			expect(h.requests[0]!.raw).toContain("Herder skills (read SKILL.md only when running that workflow):");
			await h.run("Plan the herder workflow next");
			expect(h.locations()).toHaveLength(1);
			h.session.sessionManager.appendCompaction("Earlier context compacted", h.session.sessionManager.getBranch()[0]!.id, 100);
			await h.run("Continue the herder plan");
			expect(h.locations()).toHaveLength(2);
		}
	});

	it.each([
		{ cmd: "/herder add a greeting", reply: "Draft the goal.", parts: ["Herder instructions:", "# Herder"], startedNote: true },
		{ cmd: "/herder-improve quick", reply: "Audit started.", parts: ["herder-improve instructions:"], startedNote: false },
	])("activates herder_* on $cmd without duplicating skill-locations", async ({ cmd, reply, parts, startedNote }) => {
		const h = await sessionAt(fixtures.create().dir);
		expectTools(h.session.getActiveToolNames(), false);
		h.faux.setResponses([h.inspect(fauxAssistantMessage(reply))]);
		await h.run(cmd);
		expectTools(h.requests[0]!.tools, true);
		for (const part of parts) expect(h.requests[0]!.raw).toContain(part);
		expect([h.requests.length, h.locations(), h.errors]).toEqual([1, [], []]);
		if (startedNote) expect(h.notes.some((n) => n.message.startsWith("Started Herder run "))).toBe(true);
	});

	it("activates herder_* on selfdrive custom message and restores across session_tree/reload/reopen", async () => {
		const sd = await sessionAt(tempDirs()), done = sd.settled(), content = "Self-driving mode is on. Run herder-improve and herder-simplify audits, then use Herder runs.";
		expectTools(sd.session.getActiveToolNames(), false);
		sd.faux.setResponses([sd.inspect(fauxAssistantMessage("Selfdrive continuing."))]);
		await sd.session.extensionRunner.emitBeforeAgentStart({ messageType: "custom", message: { role: "custom", customType: "selfdrive", content, display: false } } as never, { selectedTools: sd.api.getActiveTools() } as never);
		sd.api.sendMessage({ customType: "selfdrive", content, display: false, details: { kind: "start" } }, { triggerTurn: true });
		await done;
		expectTools(sd.requests[0]!.tools, true);
		expect([sd.requests.length, sd.locations().length, sd.errors]).toEqual([1, 1, []]);

		const directory = tempDirs(), manager = SessionManager.create(directory, directory), h = await sessionAt(directory, manager);
		h.faux.setResponses([fauxAssistantMessage("Before Herder.")]);
		await h.run("Improve error messages and simplify the config parser");
		const beforeLeaf = manager.getLeafId()!; expectTools(h.session.getActiveToolNames(), false);
		h.faux.setResponses([fauxAssistantMessage("Herder mentioned.")]);
		await h.run("Use herder to add a greeting");
		const herderLeaf = manager.getLeafId()!; expectTools(h.session.getActiveToolNames(), true);
		await h.session.navigateTree(beforeLeaf); expectTools(h.session.getActiveToolNames(), false);
		await h.session.navigateTree(herderLeaf); expectTools(h.session.getActiveToolNames(), true);
		h.session.setActiveToolsByName(["read", "bash", "edit", "write"]);
		await h.session.reload();
		expectTools(h.session.getActiveToolNames(), true); expect(h.errors).toEqual([]);
		await h.dispose();
		const reopened = await sessionAt(directory, SessionManager.open(manager.getSessionFile()!, directory));
		expectTools(reopened.session.getActiveToolNames(), true); expect(reopened.errors).toEqual([]);
	});
});
