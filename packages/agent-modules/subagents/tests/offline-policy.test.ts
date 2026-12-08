import { afterEach, expect, it, vi } from "vitest";
import { runPrintMode } from "../test/helpers/print-mode-runner.js";

afterEach(() => void vi.unstubAllEnvs());

it("rejects an explicit live backend and uses faux provider even with ambient live mode", async () => {
	vi.stubEnv("PI_E2E_LIVE", "1");
	const req = { prompt: "never sent", live: { provider: "openai", model: "gpt-5" } };
	await expect(runPrintMode(req)).rejects.toThrow("Live providers are disabled");

	const run = await runPrintMode({ prompt: "offline check", respond: () => "OFFLINE_OK" });
	try {
		expect(run.parentSession.model?.provider).toBe("faux");
		expect(run.parentSession.messages.some((m) => JSON.stringify(m).includes("OFFLINE_OK"))).toBe(true);
	} finally {
		await run.dispose();
	}
}, 30_000);
