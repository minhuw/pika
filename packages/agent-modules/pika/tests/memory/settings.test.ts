import { expect, it } from "vitest";
import { type AgentHostConfig, createAgentHostContext } from "../../../host-context.ts";
import { loadMemorySettings, MAX_DREAM_IDLE_MINUTES } from "../../config.ts";

const DEFAULT = { autoDream: true, dreamIdleMinutes: 20 };

it("defaults without host-config or without a memory key", () => {
	expect(loadMemorySettings()).toEqual(DEFAULT);
	expect(loadMemorySettings(createAgentHostContext({ config: { serverUrl: "https://pika.example" } }))).toEqual(DEFAULT);
});

it("reads autoDream, dreamIdleMinutes, and dreamModel from AgentHostContext", () => {
	const host = createAgentHostContext({
		config: { memory: { autoDream: false, dreamIdleMinutes: 5, dreamModel: " anthropic/claude-haiku-5-5 " } },
	});
	expect(loadMemorySettings(host)).toEqual({ autoDream: false, dreamIdleMinutes: 5, dreamModel: "anthropic/claude-haiku-5-5" });
});

it.each([{ autoDream: "no" }, { dreamIdleMinutes: 0 }, { dreamIdleMinutes: "20" }, { dreamModel: "no-slash" }, { dreamModel: "/id" }, { dreamModel: "provider/" }, { dreamModel: 3 }])(
	"falls back to the default for an invalid value: %j", (memory) => {
		const host = createAgentHostContext({ config: { memory: memory as unknown as AgentHostConfig["memory"] } });
		expect(loadMemorySettings(host)).toEqual(DEFAULT);
	},
);

it("caps dreamIdleMinutes at the longest delay a timer holds", () => {
	expect([MAX_DREAM_IDLE_MINUTES, MAX_DREAM_IDLE_MINUTES * 60_000 <= 2 ** 31 - 1, (MAX_DREAM_IDLE_MINUTES + 1) * 60_000 > 2 ** 31 - 1]).toEqual([35_791, true, true]);
	for (const [given, used] of [[35_791, 35_791], [35_792, 35_791], [1e9, 35_791], [90.5, 90.5]] as const) {
		const host = createAgentHostContext({ config: { memory: { dreamIdleMinutes: given } } });
		expect(loadMemorySettings(host).dreamIdleMinutes).toBe(used);
	}
});
