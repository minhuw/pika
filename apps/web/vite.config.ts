/// <reference types="vitest/config" />
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { devPreview } from "./dev/plugin";
import { docsContent } from "./docs/plugin";

export default defineConfig(({ mode }) => ({
	base: "./",
	plugins: [docsContent(), devPreview(mode), react(), tailwindcss()],
	server: {
		// Herder worktrees live under `.git/`, which Vite's default deny list blocks for test modules.
		// Tests also read the logo's source of truth, `../../assets/pika-icon.svg`. Both modes serve the pika-node
		// contract (`../../packages/pika-node/src`), which Deck imports by relative path.
		fs:
			mode === "test" || mode === "mock"
				? { deny: [".env", ".env.*", "*.{crt,pem}"], allow: [".", "../../assets", "../../packages/pika-node/src"] }
				: { allow: [".", "../../assets", "../../packages/pika-node/src"] },
		proxy:
			mode === "mock"
				? undefined
				: {
						// `ws` for Deck's socket, `/api/v1/node/connect`.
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
	},
}));
