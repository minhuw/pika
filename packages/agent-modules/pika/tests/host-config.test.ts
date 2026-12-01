import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOST_CONFIG_KEY, loadConfig } from "../config.ts";

describe("pika host-config (Symbol.for(\"pi-pika.host-config\"))", () => {
	let dir: string;
	const savedEnv: Record<string, string | undefined> = {};

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "pika-host-config-"));
		for (const key of ["PIKA_URL", "PIKA_TOKEN", "PIKA_DISABLED", "PIKA_EXCLUDE"]) {
			savedEnv[key] = process.env[key];
			delete process.env[key];
		}
		delete (globalThis as Record<PropertyKey, unknown>)[HOST_CONFIG_KEY];
	});

	afterEach(async () => {
		delete (globalThis as Record<PropertyKey, unknown>)[HOST_CONFIG_KEY];
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await rm(dir, { recursive: true, force: true });
	});

	it("reads url, token, exclude, and spoolDir strictly from host-config and ignores ambient PIKA_TOKEN & pika.json", async () => {
		await writeFile(join(dir, "pika.json"), JSON.stringify({
			url: "https://legacy.example/pika",
			token: "legacy-file-token",
		}));
		process.env.PIKA_URL = "https://env.example/pika";
		process.env.PIKA_TOKEN = "ambient-env-token";

		(globalThis as Record<PropertyKey, unknown>)[HOST_CONFIG_KEY] = {
			url: "https://hosted.example/pika/",
			token: "host-injected-token",
			exclude: ["/secret/dir"],
			spoolDir: join(dir, "custom-spool"),
		};

		const result = loadConfig(dir);
		expect(result.enabled).toBe(true);
		if (result.enabled) {
			expect(result.config.url).toBe("https://hosted.example/pika");
			expect(result.config.token).toBe("host-injected-token");
			expect(result.config.exclude).toEqual(["/secret/dir"]);
			expect(result.config.spoolDir).toBe(join(dir, "custom-spool"));
		}
	});

	it("derives spoolDir from nodeHome when spoolDir is omitted", () => {
		(globalThis as Record<PropertyKey, unknown>)[HOST_CONFIG_KEY] = {
			url: "https://hosted.example/pika",
			token: "host-injected-token",
			nodeHome: join(dir, "node-home"),
		};
		const result = loadConfig(dir);
		expect(result.enabled).toBe(true);
		if (result.enabled) {
			expect(result.config.spoolDir).toBe(join(dir, "node-home", "pika"));
		}
	});

	it("stays disabled when host-config is present without token even if PIKA_TOKEN env or pika.json exists", async () => {
		await writeFile(join(dir, "pika.json"), JSON.stringify({
			url: "https://legacy.example/pika",
			token: "legacy-file-token",
		}));
		process.env.PIKA_TOKEN = "ambient-env-token";

		(globalThis as Record<PropertyKey, unknown>)[HOST_CONFIG_KEY] = {
			url: "https://hosted.example/pika",
		};

		const result = loadConfig(dir);
		expect(result.enabled).toBe(false);
		if (!result.enabled) {
			expect(result.unconfigured).toBe(true);
		}
	});

	it("honors disabled: true in host-config", () => {
		(globalThis as Record<PropertyKey, unknown>)[HOST_CONFIG_KEY] = {
			url: "https://hosted.example/pika",
			token: "host-token",
			disabled: true,
		};

		const result = loadConfig(dir);
		expect(result.enabled).toBe(false);
		if (!result.enabled) {
			expect(result.reason).toContain("host-config");
		}
	});
});
