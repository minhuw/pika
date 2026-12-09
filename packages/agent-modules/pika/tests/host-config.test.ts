import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentHostConfig, createAgentHostContext, type DaemonIpcBridge } from "../../host-context.ts";
import { loadConfig, loadMemorySettings, loadRelaySettings } from "../config.ts";
import { withEnv } from "./support/runtime.ts";

const CLEAR = { PIKA_URL: undefined, PIKA_TOKEN: undefined, PIKA_DISABLED: undefined, PIKA_EXCLUDE: undefined };
const FAKE_DAEMON: DaemonIpcBridge = { agentHttp: async () => ({ ok: false, status: 404 }) };

describe("pika AgentHostContext config (zero pkn_ tokens in workers)", () => {
	let dir: string;
	beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "pika-host-config-")); });
	afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

	it.each([
		["reads strictly from AgentHostContext and ignores ambient env & pika.json", true, { PIKA_URL: "https://env.example/pika", PIKA_TOKEN: "ambient-env-token" },
			{ serverUrl: "https://hosted.example/pika/", exclude: ["/secret/dir"] } as AgentHostConfig, true,
			{ enabled: true, config: { serverUrl: "https://hosted.example/pika", exclude: ["/secret/dir"] } }],
		["stays unconfigured without daemon IPC bridge even if PIKA_TOKEN env or pika.json exists", true, { PIKA_TOKEN: "ambient-env-token" },
			{ serverUrl: "https://hosted.example/pika" } as AgentHostConfig, false, { enabled: false, unconfigured: true }],
		["honors disabled: true in host-config", false, {},
			{ serverUrl: "https://hosted.example/pika", disabled: true } as AgentHostConfig, true,
			{ enabled: false, reason: expect.stringContaining("host-config") }],
	] as const)("%s", async (_name, withFile, ambient, config, withDaemon, expected) => {
		if (withFile) await writeFile(join(dir, "pika.json"), JSON.stringify({ url: "https://legacy.example/pika", token: "legacy-file-token" }));
		await withEnv({ ...CLEAR, ...ambient }, () => {
			const host = createAgentHostContext({ config, ...(withDaemon ? { daemon: FAKE_DAEMON } : {}) });
			expect(loadConfig(host)).toMatchObject(expected);
		});
	});

	it("reads optional memory and relay settings strictly from AgentHostContext", () => {
		expect([loadMemorySettings(undefined), loadRelaySettings(undefined)]).toEqual([
			{ autoDream: true, dreamIdleMinutes: 20 },
			{ sideAnswers: true, sideAnswerSeconds: 60 },
		]);
		const host = createAgentHostContext({
			config: {
				serverUrl: "https://hosted.example/pika",
				memory: { autoDream: false, dreamIdleMinutes: 7, dreamModel: "anthropic/claude-haiku-4-5" },
				relay: { sideAnswers: false, sideAnswerSeconds: 15 },
			},
			daemon: FAKE_DAEMON,
		});
		expect([loadMemorySettings(host), loadRelaySettings(host)]).toEqual([
			{ autoDream: false, dreamIdleMinutes: 7, dreamModel: "anthropic/claude-haiku-4-5" },
			{ sideAnswers: false, sideAnswerSeconds: 15 },
		]);
	});
});
