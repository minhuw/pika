/// <reference types="vitest/config" />
import babel from "@rolldown/plugin-babel";
import tailwindcss from "@tailwindcss/vite";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { devPreview } from "./dev/plugin.ts";
import { docsContent } from "./docs/plugin.ts";

export default defineConfig(({ mode }) => ({
	base: "./",
	plugins: [
		docsContent(),
		devPreview(mode),
		react(),
		babel({ presets: [reactCompilerPreset()] }),
		tailwindcss(),
	],
	server: {
		// Herder worktrees live under `.git/`, which Vite's default deny list blocks for test modules.
		// Tests also read the logo's source of truth, `../../assets/pika-icon.svg`. Both modes serve `@pika/protocol`
		// (`../../packages/protocol/src`).
		fs:
			mode === "test" || mode === "mock"
				? { deny: [".env", ".env.*", "*.{crt,pem}"], allow: [".", "../../assets", "../../packages/protocol/src"] }
				: { allow: [".", "../../assets", "../../packages/protocol/src"] },
		proxy:
			mode === "mock"
				? undefined
				: {
						// `ws` for Workspace's socket, `/api/v1/node/connect`.
						"/api": { target: "http://127.0.0.1:7171", ws: true },
					},
	},
	build: {
		outDir: "dist",
		emptyOutDir: true,
		chunkSizeWarningLimit: 700,
		// Minified builds drop license comments unless asked; keep them, such as the model marks' MIT notice.
		rolldownOptions: { output: { comments: { legal: true } } },
	},
	test: {
		environment: "jsdom",
		setupFiles: ["tests/setup.ts"],
		include: ["tests/**/*.test.{ts,tsx}"],
		css: false,
		testTimeout: 15_000,
	},
}));
