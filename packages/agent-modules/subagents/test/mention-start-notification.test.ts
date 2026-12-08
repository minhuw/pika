import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
	const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
	return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});
vi.mock("../src/mention-clone.js", () => ({ runMentionClone: vi.fn() }));

import { resumeAgent, runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { runMentionClone } from "../src/mention-clone.js";
import { clearSubagentGlobals, ctx, fakeSession, type Hermetic, hermeticDir, makePi, sleep } from "./helpers/suite-b-fixtures.js";

let hermetic: Hermetic | undefined;
let booted: Map<string, any> | undefined;

beforeEach(() => {
	vi.mocked(runAgent).mockReset();
	vi.mocked(resumeAgent).mockReset();
	vi.mocked(runMentionClone).mockReset();
});

afterEach(async () => {
	await booted?.get("session_shutdown")?.();
	clearSubagentGlobals();
	booted = undefined;
	hermetic?.restore();
	hermetic = undefined;
});

describe("an agent started by a mention", () => {
	it.each([
		["direct mode", { agentMentions: "direct" }, false, "@recon find the planted bugs in src/", "found four planted bugs"],
		["model mode clone fallback", {}, true, "@recon whats your favorite color", "cyan, obviously"],
	] as const)("relays its answer through the ordinary completion notification (%s)", async (_mode, settings, mockFallback, text, reply) => {
		hermetic = hermeticDir({ settings: { outputTranscript: false, ...settings } });
		const { pi, lifecycle } = makePi();
		subagentsExtension(pi);
		booted = lifecycle;
		if (mockFallback) {
			vi.mocked(runMentionClone).mockResolvedValue({ spawned: false, error: "the conversation clone did not start it" });
		}
		vi.mocked(runAgent).mockResolvedValue({
			responseText: reply,
			session: fakeSession(),
			aborted: false,
			steered: false,
			failure: undefined,
		} as any);

		await lifecycle.get("input")({ type: "input", text, source: "interactive" }, ctx());
		await sleep(500);

		expect(pi.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({ customType: "subagent-notification", content: expect.stringContaining(reply) }),
			expect.objectContaining({ triggerTurn: true }),
		);
	});
});
