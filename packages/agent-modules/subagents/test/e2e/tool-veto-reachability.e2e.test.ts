import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../../src/agent-runner.js";
import { registerAgents } from "../../src/agent-types.js";
import type { AgentConfig } from "../../src/types.js";
import { fauxModelBackend } from "../helpers/faux-model-backend.js";
import { registerFauxProvider } from "../helpers/pi-ai.js";
import { createTempDirs } from "../helpers/suite-b-fixtures.js";

vi.setConfig({ testTimeout: 30_000 });

const fixture = (name: string) => resolve(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url)));

describe("tool veto reachability against real pi-mono", () => {
	const tmp = createTempDirs("subagents-veto-");
	let cwd: string;
	let faux: ReturnType<typeof registerFauxProvider>;

	beforeEach(() => {
		cwd = tmp.dir();
		faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
	});
	afterEach(() => {
		faux.unregister();
		tmp.cleanup();
	});

	it("pi installs a chainable beforeToolCall, and runAgent's veto blocks out-of-scope tools", async () => {
		const vetoConfig = {
			name: "veto",
			description: "veto guard",
			builtinToolNames: ["read"],
			extensions: [fixture("ext-alpha.mjs"), fixture("ext-beta.mjs")],
			extSelectors: ["ext:ext-alpha.mjs"],
			skills: false,
			systemPrompt: "You are veto.",
			promptMode: "replace",
			inheritContext: false,
			runInBackground: false,
			isolated: false,
		} as AgentConfig;
		registerAgents(new Map([["veto", vetoConfig]]));

		const model = faux.getModel();
		const { modelRegistry } = fauxModelBackend(model);
		const ctx: any = { cwd, getSystemPrompt: () => "PARENT", isProjectTrusted: () => true, model, modelRegistry };

		let priorIsFunction: boolean | undefined;
		let session: any;
		try {
			await runAgent(ctx, "veto", "go", {
				pi: { exec: async () => ({ code: 1, stdout: "", stderr: "" }) } as any,
				model,
				onSessionCreated: (s: any) => {
					session = s;
					priorIsFunction = typeof s.agent?.beforeToolCall === "function";
				},
			});
		} catch {
			// Faux turn may not complete; the veto is fixed at construction.
		}

		const blocked = { block: true, reason: expect.any(String) };
		const allowed = (r: any) => !r?.block;
		expect(priorIsFunction).toBe(true);
		await expect(session.agent.beforeToolCall({ toolCall: { name: "beta_tool" }, args: {} })).resolves.toMatchObject(blocked);
		await expect(session.agent.beforeToolCall({ toolCall: { name: "alpha_read" }, args: {} })).resolves.toSatisfy(allowed);
		await expect(session._beforeToolCall({ toolCall: { name: "beta_tool", id: "n1" }, args: {} }, "parent-call")).resolves.toMatchObject(
			blocked,
		);
		await expect(session._beforeToolCall({ toolCall: { name: "alpha_read", id: "n2" }, args: {} }, "parent-call")).resolves.toSatisfy(
			allowed,
		);
	});
});
