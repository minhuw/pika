import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type FauxResponseStep, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, getAgentDir, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { streamToOutputFile, writeInitialEntry } from "../src/output-file.js";
import { fauxModelBackend } from "./helpers/faux-model-backend.js";
import { registerFauxProvider } from "./helpers/pi-ai.js";
import { createTempDirs, saveEnv } from "./helpers/suite-b-fixtures.js";

const TURNS_BEFORE_COMPACT = 6;
const readEntries = <T = Record<string, unknown>>(path: string): T[] =>
	readFileSync(path, "utf-8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as T);

describe("output-file streaming across a real compaction (#145)", () => {
	const tmp = createTempDirs("issue-145-");
	let cwd: string;
	let restoreEnv: () => void;
	let faux: ReturnType<typeof registerFauxProvider> | undefined;
	let activeSession: { dispose: () => void } | undefined;

	beforeEach(() => {
		cwd = tmp.dir();
		restoreEnv = saveEnv(["PI_CODING_AGENT_DIR"]);
		process.env.PI_CODING_AGENT_DIR = cwd;
	});

	afterEach(() => {
		activeSession?.dispose();
		activeSession = undefined;
		faux?.unregister();
		faux = undefined;
		restoreEnv();
		tmp.cleanup();
	});

	async function startStreamedSession(id: string, initialPrompt: string, responses: FauxResponseStep[], keepRecentTokens?: number) {
		faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
		const model = faux.getModel();
		const backend = fauxModelBackend(model);
		faux.setResponses(responses);
		const agentDir = getAgentDir();
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			systemPromptOverride: () => "You are a test agent.",
			appendSystemPromptOverride: () => [],
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loader.reload();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model,
			modelRegistry: backend.modelRegistry as never,
			modelRuntime: backend.modelRuntime as never,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory({
				compaction: keepRecentTokens ? { enabled: false, keepRecentTokens } : { enabled: false },
				retry: { enabled: false },
			}),
		} as Parameters<typeof createAgentSession>[0]);
		activeSession = session;
		const outPath = join(cwd, "agent.output");
		writeInitialEntry(outPath, id, initialPrompt, cwd);
		const cleanup = streamToOutputFile(session as never, outPath, id, cwd);
		return { session, outPath, cleanup };
	}

	it("keeps writing post-compaction messages to the output file", async () => {
		const respond: FauxResponseStep = (context) => {
			const last = context.messages[context.messages.length - 1];
			const text = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
			if (text.includes("conversation to summarize") || text.includes("PREFIX of a turn")) {
				return fauxAssistantMessage([fauxText("summary of everything so far")]);
			}
			if (text.includes("final question")) return fauxAssistantMessage([fauxText("POST-COMPACTION-ANSWER")]);
			const q = text.match(/question (\d+)/);
			if (last?.role === "user" && q) return fauxAssistantMessage([fauxText(`answer-${q[1]} ${"filler ".repeat(200)}`)]);
			throw new Error(`unexpected faux request: ${text.slice(0, 120)}`);
		};

		const { session, outPath, cleanup } = await startStreamedSession(
			"agent-145",
			"repro",
			Array.from({ length: 16 }, () => respond),
			500,
		);
		for (let i = 0; i < TURNS_BEFORE_COMPACT; i++) await session.prompt(`question ${i}`);
		const writtenBeforeCompact = readEntries(outPath).length;
		expect(writtenBeforeCompact).toBeGreaterThan(TURNS_BEFORE_COMPACT);

		const lenBefore = session.messages.length;
		const result = await session.compact();
		expect(result?.summary).toContain("summary");
		expect(session.messages.length).toBeLessThan(lenBefore);

		await session.prompt("final question");
		cleanup();

		const entries = readEntries(outPath);
		const all = JSON.stringify(entries);
		expect(all).toContain("final question");
		expect(all).toContain("POST-COMPACTION-ANSWER");
		for (let i = 0; i < TURNS_BEFORE_COMPACT; i++) expect(all.split(`answer-${i} `).length - 1).toBe(1);
		expect(entries.length).toBe(writtenBeforeCompact + 2);
	}, 30_000);

	it("writes the spawn prompt once and keeps pi's system messages out", async () => {
		const { session, outPath, cleanup } = await startStreamedSession("agent-sys", "the spawn prompt", [
			fauxAssistantMessage("first answer"),
			fauxAssistantMessage("second answer"),
		]);

		await session.prompt("the spawn prompt");
		session.setActiveToolsByName(["read"]); // loadout change appends a pi system message
		await session.prompt("a follow-up");
		cleanup();

		expect(session.messages.filter((m) => m.role === "system").length).toBeGreaterThanOrEqual(2);
		const entries = readEntries<{ type: string; message: { role: string; content: unknown } }>(outPath);
		expect(entries.map((e) => e.message.role)).toEqual(["user", "assistant", "user", "assistant"]);
		expect(entries.map((e) => e.type)).toEqual(["user", "assistant", "user", "assistant"]);
	}, 30_000);
});
