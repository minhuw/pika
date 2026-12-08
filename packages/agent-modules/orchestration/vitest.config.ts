import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["orchestration/tests/**/*.test.ts"],
		testTimeout: 30_000,
	},
});
