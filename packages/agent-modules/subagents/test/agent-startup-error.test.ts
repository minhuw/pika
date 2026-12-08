import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/worktree.js", async () => ({
	...(await vi.importActual<typeof import("../src/worktree.js")>("../src/worktree.js")),
	createWorktree: vi.fn(() => undefined),
}));

import subagentsExtension from "../src/index.js";
import { type BootedExtension, bootExtension, ctx, execAgent } from "./helpers/suite-a-fixtures.js";

describe("Agent startup failures fail the tool call (#179)", () => {
	let booted: BootedExtension;

	beforeEach(() => {
		booted = bootExtension(subagentsExtension);
	});

	afterEach(async () => {
		await booted.shutdown();
	});

	it.each([false, true])("rejects instead of returning the diagnostic (run_in_background: %s)", async (background) => {
		await expect(
			execAgent(
				booted.tools,
				{ prompt: "do it", description: "worktree probe", subagent_type: "worker", isolation: "worktree", run_in_background: background },
				{ context: ctx({ cwd: booted.hermetic!.dir }) },
			),
		).rejects.toThrow('Cannot run with isolation: "worktree"');
	});
});
