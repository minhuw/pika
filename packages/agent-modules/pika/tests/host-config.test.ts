import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setHostConfig } from "../../runtime-registry.ts";
import { loadConfig, loadMemorySettings, loadRelaySettings } from "../config.ts";
import { withEnv } from "./support/runtime.ts";

const CLEAR = { PIKA_URL: undefined, PIKA_TOKEN: undefined, PIKA_DISABLED: undefined, PIKA_EXCLUDE: undefined };

describe('pika host-config (Symbol.for("pi-pika.host-config"))', () => {
	let dir: string;
	beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "pika-host-config-")); setHostConfig(undefined); });
	afterEach(async () => { setHostConfig(undefined); await rm(dir, { recursive: true, force: true }); });

	it.each([
		["reads strictly from host-config and ignores ambient env & pika.json", true, { PIKA_URL: "https://env.example/pika", PIKA_TOKEN: "ambient-env-token" },
			(d: string) => ({ url: "https://hosted.example/pika/", token: "host-injected-token", exclude: ["/secret/dir"], spoolDir: join(d, "custom-spool") }),
			(d: string) => ({ enabled: true, config: { url: "https://hosted.example/pika", token: "host-injected-token", exclude: ["/secret/dir"], spoolDir: join(d, "custom-spool") } })],
		["derives spoolDir from nodeHome when spoolDir is omitted", false, {},
			(d: string) => ({ url: "https://hosted.example/pika", token: "host-injected-token", nodeHome: join(d, "node-home") }),
			(d: string) => ({ enabled: true, config: { spoolDir: join(d, "node-home", "pika") } })],
		["stays disabled without token even if PIKA_TOKEN env or pika.json exists", true, { PIKA_TOKEN: "ambient-env-token" },
			() => ({ url: "https://hosted.example/pika" }), () => ({ enabled: false, unconfigured: true })],
		["honors disabled: true in host-config", false, {},
			() => ({ url: "https://hosted.example/pika", token: "host-token", disabled: true }),
			() => ({ enabled: false, reason: expect.stringContaining("host-config") })],
	] as const)("%s", async (_name, withFile, ambient, host, expected) => {
		if (withFile) await writeFile(join(dir, "pika.json"), JSON.stringify({ url: "https://legacy.example/pika", token: "legacy-file-token" }));
		await withEnv({ ...CLEAR, ...ambient }, () => {
			setHostConfig(host(dir));
			expect(loadConfig()).toMatchObject(expected(dir));
		});
	});

	it("reads optional memory and relay settings strictly from host-config", () => {
		expect([loadMemorySettings(), loadRelaySettings()]).toEqual([
			{ autoDream: true, dreamIdleMinutes: 20 },
			{ sideAnswers: true, sideAnswerSeconds: 60 },
		]);
		setHostConfig({
			url: "https://hosted.example/pika",
			token: "host-token",
			memory: { autoDream: false, dreamIdleMinutes: 7, dreamModel: "anthropic/claude-haiku-4-5" },
			relay: { sideAnswers: false, sideAnswerSeconds: 15 },
		});
		expect([loadMemorySettings(), loadRelaySettings()]).toEqual([
			{ autoDream: false, dreamIdleMinutes: 7, dreamModel: "anthropic/claude-haiku-4-5" },
			{ sideAnswers: false, sideAnswerSeconds: 15 },
		]);
	});
});
