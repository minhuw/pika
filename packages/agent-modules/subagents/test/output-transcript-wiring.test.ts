import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
	const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
	return { ...actual, runAgent: vi.fn() };
});
vi.mock("../src/output-file.js", async () => {
	const actual = await vi.importActual<typeof import("../src/output-file.js")>("../src/output-file.js");
	return {
		...actual,
		createOutputFilePath: vi.fn(() => "/tmp/fake-subagent.output"),
		writeInitialEntry: vi.fn(),
		streamToOutputFile: vi.fn(() => vi.fn()),
	};
});

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { createOutputFilePath, setOutputTranscriptDefault, streamToOutputFile, writeInitialEntry } from "../src/output-file.js";
import { ctx, fakeSession, type Hermetic, hermeticDir, makePi, writeFiles } from "./helpers/suite-b-fixtures.js";

describe("output_transcript agent wiring", () => {
	let env: Hermetic | undefined;

	beforeEach(() => {
		vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
			await Promise.resolve();
			const session = fakeSession();
			options.onSessionCreated?.(session);
			return { responseText: "done", session, aborted: false, steered: false };
		});
	});
	afterEach(() => {
		env?.restore();
		env = undefined;
		setOutputTranscriptDefault(true);
		vi.clearAllMocks();
	});

	const agentMd = (extra: string) => `---\ndescription: Test\n${extra}\n---\n\nBody.`;

	it.each([
		["custom agent output_transcript: false", {}, "agents/sensitive.md", agentMd("output_transcript: false"), "sensitive", false],
		[
			"background agent output_transcript: false",
			{},
			"agents/sensitive.md",
			agentMd("output_transcript: false\nrun_in_background: true"),
			"sensitive",
			false,
		],
		["default creates transcript", {}, undefined, undefined, "worker", true],
		["project outputTranscript: false suppresses", { outputTranscript: false }, undefined, undefined, "worker", false],
		[
			"frontmatter true overrides project false",
			{ outputTranscript: false },
			"agents/audited.md",
			agentMd("output_transcript: true"),
			"audited",
			true,
		],
	] as const)("%s", async (_label, extra, filePath, content, subagent_type, expected) => {
		env = hermeticDir({ settings: { schedulingEnabled: false, ...extra } });
		if (filePath && content) writeFiles(process.env.PI_CODING_AGENT_DIR!, { [filePath]: content });
		const { pi, tools, lifecycle } = makePi();
		subagentsExtension(pi);
		const c = ctx({ cwd: env.dir });
		await tools.get("Agent").execute("tool-call", { prompt: "work", description: "Work", subagent_type }, undefined, undefined, c);
		for (const fn of [createOutputFilePath, writeInitialEntry, streamToOutputFile]) {
			if (expected) expect(fn).toHaveBeenCalledOnce();
			else expect(fn).not.toHaveBeenCalled();
		}
		await lifecycle.get("session_shutdown")?.({}, c);
	});
});
