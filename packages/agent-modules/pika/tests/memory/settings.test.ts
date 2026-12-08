import { afterEach, beforeEach, expect, it } from "vitest";
import { type RuntimeHostConfig, setHostConfig } from "../../../runtime-registry.ts";
import { loadMemorySettings, MAX_DREAM_IDLE_MINUTES } from "../../config.ts";

beforeEach(() => { setHostConfig(undefined); });
afterEach(() => { setHostConfig(undefined); });

const DEFAULT = { autoDream: true, dreamIdleMinutes: 20 };

it("defaults without host-config or without a memory key", () => {
	expect(loadMemorySettings()).toEqual(DEFAULT);
	setHostConfig({ url: "https://pika.example" });
	expect(loadMemorySettings()).toEqual(DEFAULT);
});

it("reads autoDream, dreamIdleMinutes, and dreamModel from host-config", () => {
	setHostConfig({ memory: { autoDream: false, dreamIdleMinutes: 5, dreamModel: " anthropic/claude-haiku-5-5 " } });
	expect(loadMemorySettings()).toEqual({ autoDream: false, dreamIdleMinutes: 5, dreamModel: "anthropic/claude-haiku-5-5" });
});

it.each([{ autoDream: "no" }, { dreamIdleMinutes: 0 }, { dreamIdleMinutes: "20" }, { dreamModel: "no-slash" }, { dreamModel: "/id" }, { dreamModel: "provider/" }, { dreamModel: 3 }])(
	"falls back to the default for an invalid value: %j", (memory) => {
		setHostConfig({ memory: memory as unknown as RuntimeHostConfig["memory"] });
		expect(loadMemorySettings()).toEqual(DEFAULT);
	},
);

it("caps dreamIdleMinutes at the longest delay a timer holds", () => {
	expect([MAX_DREAM_IDLE_MINUTES, MAX_DREAM_IDLE_MINUTES * 60_000 <= 2 ** 31 - 1, (MAX_DREAM_IDLE_MINUTES + 1) * 60_000 > 2 ** 31 - 1]).toEqual([35_791, true, true]);
	for (const [given, used] of [[35_791, 35_791], [35_792, 35_791], [1e9, 35_791], [90.5, 90.5]] as const) {
		setHostConfig({ memory: { dreamIdleMinutes: given } });
		expect(loadMemorySettings().dreamIdleMinutes).toBe(used);
	}
});
