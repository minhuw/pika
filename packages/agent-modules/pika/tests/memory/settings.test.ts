import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadMemorySettings, MAX_DREAM_IDLE_MINUTES } from "../../config.ts";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "pika-memory-settings-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
const write = (v: unknown) => writeFile(join(dir, "pika.json"), typeof v === "string" ? v : JSON.stringify(v));
const DEFAULT = { autoDream: true, dreamIdleMinutes: 20 };

it("defaults without a file, without a memory key, and for an unreadable file", async () => {
	expect(loadMemorySettings(dir)).toEqual(DEFAULT);
	for (const c of [{ url: "https://pika.example" }, "{ not json"]) { await write(c); expect(loadMemorySettings(dir)).toEqual(DEFAULT); }
});
it("reads autoDream, dreamIdleMinutes, and dreamModel", async () => {
	await write({ memory: { autoDream: false, dreamIdleMinutes: 5, dreamModel: " anthropic/claude-haiku-5-5 " } });
	expect(loadMemorySettings(dir)).toEqual({ autoDream: false, dreamIdleMinutes: 5, dreamModel: "anthropic/claude-haiku-5-5" });
});
it.each([{ autoDream: "no" }, { dreamIdleMinutes: 0 }, { dreamIdleMinutes: "20" }, { dreamModel: "no-slash" }, { dreamModel: "/id" }, { dreamModel: "provider/" }, { dreamModel: 3 }])(
	"falls back to the default for an invalid value: %j", async (memory) => { await write({ memory }); expect(loadMemorySettings(dir)).toEqual(DEFAULT); },
);
it("caps dreamIdleMinutes at the longest delay a timer holds", async () => {
	expect([MAX_DREAM_IDLE_MINUTES, MAX_DREAM_IDLE_MINUTES * 60_000 <= 2 ** 31 - 1, (MAX_DREAM_IDLE_MINUTES + 1) * 60_000 > 2 ** 31 - 1]).toEqual([35_791, true, true]);
	for (const [given, used] of [[35_791, 35_791], [35_792, 35_791], [1e9, 35_791], [90.5, 90.5]] as const) { await write({ memory: { dreamIdleMinutes: given } }); expect(loadMemorySettings(dir).dreamIdleMinutes).toBe(used); }
});
