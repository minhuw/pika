import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { extractMeta, hasMetaDeclaration, WorkflowMetaError } from "../src/workflow/meta.js";
import { runWorkflow, type WorkflowHost, type WorkflowSpawnRequest } from "../src/workflow/runtime.js";

const EXAMPLES_DIR = fileURLToPath(new URL("../examples/workflows", import.meta.url));
const LIB_DIR = join(EXAMPLES_DIR, "lib");
const exampleFiles = readdirSync(EXAMPLES_DIR)
	.filter((n) => n.endsWith(".js"))
	.sort();
const childFiles = readdirSync(LIB_DIR)
	.filter((n) => n.endsWith(".js"))
	.sort();
const readExample = (dir: string, name: string) => readFileSync(join(dir, name), "utf-8");

const SAMPLE_ARGS: Record<string, unknown> = {
	"fan-out-audit.js": { root: "src/routes/" },
	"compose.js": { root: "src/" },
};

function stubHost(options: { gateFailsFor?: string[] } = {}): { host: WorkflowHost; spawns: WorkflowSpawnRequest[] } {
	const spawns: WorkflowSpawnRequest[] = [];
	const labels = new Map<string, string>();
	const host: WorkflowHost = {
		async spawnAgent(req) {
			spawns.push(req);
			labels.set(req.agentId, req.label);
			const { label } = req;
			if (req.schema !== undefined) {
				if (label.startsWith("review:"))
					return {
						ok: true,
						text: JSON.stringify({ findings: [{ title: `${label} finding`, file: "a.ts", severity: "low" }] }),
						outputTokens: 10,
					};
				if (label.startsWith("verify:")) return { ok: true, text: JSON.stringify({ isReal: true, why: "reproduced" }), outputTokens: 10 };
				if (label === "scan") return { ok: true, text: JSON.stringify({ files: ["a.ts", "b.ts"] }), outputTokens: 10 };
				return { ok: true, text: "{}", outputTokens: 10 };
			}
			if (label === "discover") return { ok: true, text: "src/routes/a.ts\nsrc/routes/b.ts", outputTokens: 10 };
			return { ok: true, text: `ok:${label}`, outputTokens: 10 };
		},
		abortAgent() {},
		async resumeAgent(_id, prompt) {
			return { ok: true, text: `resumed:${prompt.slice(0, 20)}`, outputTokens: 10 };
		},
		async runGate(command, gate) {
			const label = labels.get(gate.agentId) ?? "";
			return options.gateFailsFor?.includes(label)
				? { ok: false, output: `${command}: 1 failing` }
				: { ok: true, output: `${command}: ok` };
		},
		loadWorkflow(ref) {
			if (ref.name === undefined) return { ok: false, message: "only `name` refs are stubbed" };
			const file = childFiles.find((c) => c === `${ref.name}.js`);
			return file ? { ok: true, script: readExample(LIB_DIR, file) } : { ok: false, message: `no child workflow "${ref.name}"` };
		},
	};
	return { host, spawns };
}

const runExample = (name: string, host: WorkflowHost) =>
	runWorkflow({ script: readExample(EXAMPLES_DIR, name), host, args: SAMPLE_ARGS[name] });

describe("shipped example workflows", () => {
	it("ships the documented examples and rejects files without export const meta", () => {
		expect(exampleFiles).toEqual(["compose.js", "fan-out-audit.js", "gated-fix.js", "review-panel.js", "structured-findings.js"]);
		expect(childFiles).toEqual(["count-child.js"]);
		const notAWorkflow = "const meta = { name: 'x' };\nreturn 1;\n";
		expect(hasMetaDeclaration(notAWorkflow)).toBe(false);
		expect(() => extractMeta(notAWorkflow)).toThrow(WorkflowMetaError);
	});

	it.each([...exampleFiles.map((n) => [EXAMPLES_DIR, n] as const), ...childFiles.map((n) => [LIB_DIR, n] as const)])(
		"%s/%s declares valid meta",
		(dir, name) => {
			const source = readExample(dir, name);
			expect(hasMetaDeclaration(source)).toBe(true);
			const { meta } = extractMeta(source);
			expect(meta.name).toBeTruthy();
			expect(meta.description).toBeTruthy();
		},
	);

	it.each(exampleFiles)("%s completes with sample args and with no args", async (name) => {
		for (const result of [
			await runExample(name, stubHost().host),
			await runWorkflow({ script: readExample(EXAMPLES_DIR, name), host: stubHost().host }),
		]) {
			expect(result.error).toBeUndefined();
			expect(result.status).toBe("completed");
		}
	});

	it("returns expected values and fan-out shapes for every shipped example", async () => {
		expect(await runExample("fan-out-audit.js", stubHost().host)).toMatchObject({
			agentCount: 5,
			value: ["ok:verify:src/routes/a.ts", "ok:verify:src/routes/b.ts"],
		});
		expect(await runExample("structured-findings.js", stubHost().host)).toMatchObject({
			agentCount: 4,
			value: { confirmed: 2 },
		});

		const panel = stubHost();
		expect(await runExample("review-panel.js", panel.host)).toMatchObject({ agentCount: 4, value: { reviewed: 3 } });
		expect(panel.spawns.filter((s) => s.effort === "low")).toHaveLength(3);
		expect(panel.spawns.find((s) => s.label === "synthesize")?.effort).toBe("high");

		expect(await runExample("compose.js", stubHost().host)).toMatchObject({ agentCount: 2, value: { ok: true, count: 2 } });

		const passFix = stubHost();
		expect(await runExample("gated-fix.js", passFix.host)).toMatchObject({ agentCount: 1, value: { passed: true } });
		expect(passFix.spawns[0]?.gate).toBe("npm test");

		const retryFix = stubHost({ gateFailsFor: ["fix"] });
		const retryRes = await runExample("gated-fix.js", retryFix.host);
		expect(retryRes.error).toBeUndefined();
		expect(retryRes).toMatchObject({ agentCount: 3, value: { passed: true } });
		expect(retryFix.spawns.map((s) => s.label)).toEqual(["fix", "verify"]);
	});
});
