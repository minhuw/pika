import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: {
				configPath: "./wrangler.toml",
			},
			miniflare: {
				bindings: {
					PIKA_BASE_PATH: "",
					PIKA_CONV_MAX_DB_BYTES: "805306368",
					PIKA_CLOUD_CONV_SECRET: "test-primary-secret-0123456789abcdef",
					PIKA_CLOUD_CONV_SEND_KEY: "primary",
				},
				workers: [
					{
						name: "pika-edge",
						modules: true,
						compatibilityDate: "2026-10-01",
						scriptPath: "./tests/mock-edge-worker.mjs",
					},
				],
			},
		}),
	],
	test: {
		include: ["tests/**/*.test.ts"],
		testTimeout: 30_000,
	},
});
