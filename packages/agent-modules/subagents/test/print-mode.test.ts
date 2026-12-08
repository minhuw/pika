import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => ({
	...(await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js")),
	runAgent: vi.fn(),
}));

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { ctx, makePi } from "./helpers/suite-b-fixtures.js";

describe("print mode background notifications", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("ignores stale-context errors from delayed completion nudges", async () => {
		vi.mocked(runAgent).mockResolvedValue({ responseText: "done", session: { dispose: vi.fn() } as any, aborted: false, steered: false });

		const { pi, tools, lifecycle } = makePi();
		pi.sendMessage = vi.fn(() => {
			throw new Error("stale extension context");
		});
		subagentsExtension(pi);
		vi.useFakeTimers();

		const headlessCtx = ctx({ cwd: "/tmp", sessionManager: { getSessionId: vi.fn(() => "session-1"), getBranch: vi.fn(() => []) } });
		const args = { prompt: "reply done", description: "tiny child", subagent_type: "worker", run_in_background: true };
		await tools.get("Agent").execute("tool-call-1", args, undefined, undefined, headlessCtx);

		await vi.advanceTimersByTimeAsync(100); // smart-join batch debounce
		await vi.advanceTimersByTimeAsync(200); // notification hold window
		expect(pi.sendMessage).toHaveBeenCalled();

		await lifecycle.get("session_shutdown")?.({}, headlessCtx);
	});
});
