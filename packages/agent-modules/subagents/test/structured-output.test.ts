import { describe, expect, it } from "vitest";
import {
	createStructuredCapture,
	createStructuredOutputTool,
	STRUCTURED_OUTPUT_TOOL_NAME,
	structuredRetryPrompt,
} from "../src/structured-output.js";
import { compileJsonSchema } from "../src/workflow/json-schema.js";

const SCHEMA = { type: "object", properties: { file: { type: "string" }, line: { type: "integer", minimum: 1 } }, required: ["file"] };

function build() {
	const compilation = compileJsonSchema(SCHEMA);
	if (!compilation.ok) throw new Error(compilation.message);
	const capture = createStructuredCapture();
	return { tool: createStructuredOutputTool(compilation.compiled, capture), capture };
}

const call = (tool: ReturnType<typeof build>["tool"], params: unknown) =>
	(tool as unknown as { execute(id: string, params: unknown): Promise<{ isError?: boolean; content: { text: string }[] }> }).execute(
		"tc-1",
		params,
	);

describe("the StructuredOutput tool", () => {
	it("exposes Claude Code's name, verbatim schema parameters, and prefer constrainedSampling", () => {
		const { tool } = build();
		expect(STRUCTURED_OUTPUT_TOOL_NAME).toBe("StructuredOutput");
		expect(tool.name).toBe("StructuredOutput");
		expect(tool.parameters).toBe(SCHEMA);
		expect(tool.constrainedSampling).toEqual({ type: "json_schema", strict: "prefer" });
	});

	it("captures valid payloads, answers bad payloads in-band, lets later valid calls win, and parses JSON strings", async () => {
		const { tool, capture } = build();
		const ok = await call(tool, { file: "a.ts", line: 3 });
		expect(ok.isError).toBeFalsy();
		expect(capture.called).toBe(true);
		expect(JSON.parse(capture.json as string)).toEqual({ file: "a.ts", line: 3 });
		expect(capture.lastError).toBeUndefined();

		const { tool: t2, capture: c2 } = build();
		const bad = await call(t2, { line: 0 });
		expect(bad.isError).toBe(true);
		expect(bad.content[0].text).toMatch(/did not match the required schema/);
		expect(bad.content[0].text).toContain("file");
		expect(c2.json).toBeUndefined();
		expect(c2.called).toBe(true);
		expect(c2.lastError).toContain("file");

		await call(t2, { file: "a.ts" });
		expect(JSON.parse(c2.json as string)).toEqual({ file: "a.ts" });
		expect(c2.lastError).toBeUndefined();

		await call(t2, { file: "second.ts" });
		expect(JSON.parse(c2.json as string)).toEqual({ file: "second.ts" });

		const { tool: t3, capture: c3 } = build();
		await call(t3, t3.prepareArguments?.(JSON.stringify({ file: "a.ts" })));
		expect(JSON.parse(c3.json as string)).toEqual({ file: "a.ts" });
		expect(t3.prepareArguments?.("not json at all")).toBe("not json at all");
	});
});

describe("the retry prompt", () => {
	it("distinguishes never answering from answering wrongly and always asks for the call", () => {
		const silentPrompt = structuredRetryPrompt(createStructuredCapture());
		expect(silentPrompt).toMatch(/did not call/i);
		expect(silentPrompt).toMatch(/Call StructuredOutput now/);

		const wrongPrompt = structuredRetryPrompt({ called: true, lastError: "$: must have required properties file" });
		expect(wrongPrompt).toMatch(/did not match the required schema/);
		expect(wrongPrompt).not.toMatch(/did not call/i);
		expect(wrongPrompt).toContain("must have required properties file");
		expect(wrongPrompt).toMatch(/Call StructuredOutput now/);
	});
});
