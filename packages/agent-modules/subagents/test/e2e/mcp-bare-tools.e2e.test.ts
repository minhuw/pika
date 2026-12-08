import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Context, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentCall, agentToolResults, type PrintModeRun, routeBySession, runPrintMode } from "../helpers/print-mode-runner.js";
import { createTempDirs, toolResultTexts, writeAgentFile } from "../helpers/suite-b-fixtures.js";

vi.setConfig({ testTimeout: 30_000 });

const SERVER = resolve(fileURLToPath(new URL("../fixtures/e2e-mcp-stdio-server.mjs", import.meta.url)));

describe("bare mcp__ entries in tools: (real pi MCP, stdio server, faux model)", () => {
	const tmp = createTempDirs("subagents-mcp-e2e-");
	let run: PrintModeRun | undefined;

	afterEach(async () => {
		await run?.dispose();
		run = undefined;
		tmp.cleanup();
	});

	async function reportFor(tools: string): Promise<string> {
		const cwd = tmp.dir();
		writeAgentFile(cwd, "mcp-test", `---\ndescription: Calls an MCP tool.\ntools: ${tools}\n---\nCall the MCP tool.\n`);
		run = await runPrintMode({
			prompt: "Delegate to mcp-test.",
			cwd,
			live: false,
			beforeRun: () =>
				writeFileSync(
					join(process.env.PI_CODING_AGENT_DIR as string, "mcp.json"),
					JSON.stringify({ mcpServers: { fixture: { command: process.execPath, args: [SERVER], exposure: "direct" } } }),
				),
			respond: routeBySession({
				parentInitial: agentCall({ subagent_type: "mcp-test", description: "mcp", prompt: "Call the MCP tool.", run_in_background: false }),
				parentFinal: "Reported.",
				subagent: (ctx: Context) => {
					const results = toolResultTexts(ctx);
					const secret = results.find((r) => r.name === "mcp__fixture__secret")?.text;
					if (secret === undefined) return fauxToolCall("mcp__fixture__secret", {});
					const echo = results.find((r) => r.name === "mcp__fixture__echo")?.text;
					return echo === undefined ? fauxToolCall("mcp__fixture__echo", { text: "hello" }) : `SECRET=[${secret}] ECHO=[${echo}]`;
				},
			}),
		});
		return agentToolResults(run.parentSession)[0] ?? "";
	}

	it("calls the named MCP tool and is refused the server's other tool", async () => {
		const report = await reportFor("mcp__fixture__echo");
		expect(report).toContain("ECHO=[echo: hello]");
		expect(report).not.toContain("secret: called");
	});

	it("a server-level mcp__<server> entry reaches every tool of that server, as in Claude Code", async () => {
		const report = await reportFor("mcp__fixture");
		expect(report).toContain("ECHO=[echo: hello]");
		expect(report).toContain("SECRET=[secret: called]");
	});
});
