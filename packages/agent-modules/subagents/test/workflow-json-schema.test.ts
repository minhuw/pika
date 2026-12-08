import { describe, expect, it } from "vitest";
import { compileJsonSchema } from "../src/workflow/json-schema.js";

const FINDINGS = {
	type: "object",
	properties: {
		findings: {
			type: "array",
			items: {
				type: "object",
				properties: { file: { type: "string" }, line: { type: "integer", minimum: 1 } },
				required: ["file"],
			},
		},
	},
	required: ["findings"],
} as const;

const compile = (schema: unknown) => {
	const result = compileJsonSchema(schema);
	if (!result.ok) throw new Error(`expected compiled schema, got: ${result.message}`);
	return result.compiled;
};

describe("compileJsonSchema", () => {
	it("accepts plain JSON Schema, preserves reference, and rejects invalid/oversized/unwalkable schemas", () => {
		expect(compileJsonSchema(FINDINGS).ok).toBe(true);
		expect(compile(FINDINGS).schema).toBe(FINDINGS);

		for (const bad of [5, "x", null, undefined, [], { type: "array" }, { type: "string" }]) {
			expect(compileJsonSchema(bad).ok, `${JSON.stringify(bad)} should fail`).toBe(false);
		}
		const nonObj = compileJsonSchema({ type: "array" });
		expect(nonObj.ok).toBe(false);
		if (!nonObj.ok) expect(nonObj.message).toMatch(/type: "object"/);

		const huge = compileJsonSchema({ type: "object", properties: { a: { type: "string", description: "x".repeat(70_000) } } });
		expect(huge.ok).toBe(false);
		if (!huge.ok) expect(huge.message).toMatch(/too large/);

		const nonsense = compileJsonSchema({ type: "object", properties: { a: { type: "nonsense" } } });
		if (nonsense.ok) expect(() => nonsense.compiled.check({ a: 1 })).not.toThrow();
		else expect(nonsense.message).toMatch(/agent\(\) opts\.schema/);
	});

	it("validates payloads, formats JS paths, reports distinct/missing fields, and never throws", () => {
		const compiled = compile(FINDINGS);
		expect(compiled.check({ findings: [{ file: "a.ts", line: 3 }] })).toBe(true);
		expect(compiled.check({ findings: [{ file: "a.ts" }] })).toBe(true);
		expect(compiled.check("not an object")).not.toBe(true);
		expect(compiled.check(null)).not.toBe(true);

		const missingRoot = compiled.check({});
		expect(missingRoot).not.toBe(true);
		expect(missingRoot).toMatch(/findings/);
		expect(missingRoot).toContain("$:");

		const nestedErr = compiled.check({ findings: [{ file: "a.ts", line: 0 }] });
		expect(nestedErr).not.toBe(true);
		expect(nestedErr).toContain("$.findings.0.line");
		expect(nestedErr).not.toContain("/findings/");

		const multiMissing = String(
			compile({
				type: "object",
				properties: { a: { type: "string" }, b: { type: "string" }, c: { type: "string" } },
				required: ["a", "b", "c"],
			}).check({}),
		);
		for (const k of ["a", "b", "c"]) expect(multiMissing).toContain(k);

		const distinct = String(
			compile({
				type: "object",
				properties: { n: { type: "integer", minimum: 1 }, s: { type: "string" } },
				required: ["s"],
			}).check({ n: 0 }),
		);
		expect(distinct).toContain("$: ");
		expect(distinct).toContain("$.n: ");
		expect(distinct.split("; ")).toHaveLength(2);

		const cyclic: Record<string, unknown> = { findings: [] };
		cyclic.self = cyclic;
		for (const value of [undefined, Number.NaN, cyclic, new Map(), Symbol("s")]) {
			expect(() => compiled.check(value)).not.toThrow();
		}
	});
});
