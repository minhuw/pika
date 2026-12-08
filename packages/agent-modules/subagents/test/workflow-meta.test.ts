import { describe, expect, it } from "vitest";
import { extractMeta, WorkflowMetaError } from "../src/workflow/meta.js";

const HEADER = `export const meta = { name: 'wf', description: 'does a thing' }`;
const dollarBrace = `$${"{"}`;

describe("extractMeta — acceptance, body rewriting & brace scanning", () => {
	it("parses literals, optional fields, multiline/leading-comment headers, and preserves line offsets", () => {
		const basic = extractMeta(`${HEADER}\nreturn 1`);
		expect(basic.meta).toEqual({ name: "wf", description: "does a thing" });
		expect(basic.body).not.toMatch(/\bexport\b/);
		expect(basic.body).toContain("const meta =");
		expect(basic.body).toHaveLength(`${HEADER}\nreturn 1`.length);
		expect(basic.body.split("\n")).toHaveLength(2);

		const full = extractMeta(
			`export const meta = { name: 'review', description: 'review the diff', whenToUse: 'when a PR lands', phases: [{ title: 'Scan' }, { title: 'Verify', detail: 'adversarial', model: 'haiku' }] }\nreturn 1`,
		);
		expect(full.meta.whenToUse).toBe("when a PR lands");
		expect(full.meta.phases).toEqual([{ title: "Scan" }, { title: "Verify", detail: "adversarial", model: "haiku" }]);

		expect(extractMeta("export   const\n  meta\n=\n{ name: 'a', description: 'b' }\nreturn 1").meta.name).toBe("a");
		expect(extractMeta(`// a leading comment\n\n${HEADER}\nreturn 1`).meta.name).toBe("wf");
		expect(extractMeta(`${HEADER}\nthrow new Error('body ran')`).meta.name).toBe("wf");
	});

	it.each([
		["strings", `export const meta = { name: 'a}b', description: "c{d}e" }\nreturn 1`, { name: "a}b", description: "c{d}e" }],
		["comments", `export const meta = {\n// stray }\nname: 'a', /* { block } */ description: 'b'\n}\nreturn 1`, { name: "a" }],
		["template literal", "export const meta = { name: `a}b`, description: `plain` }\nreturn 1", { name: "a}b" }],
		[
			"dollar-brace in normal string",
			`export const meta = { name: 'a', description: 'costs ${dollarBrace}5} per run' }\nreturn 1`,
			{ description: `costs ${dollarBrace}5} per run` },
		],
		["escaped quote", `export const meta = { name: 'it\\'s }', description: 'b' }\nreturn 1`, { name: "it's }" }],
		[
			"nested objects",
			"export const meta = { name: 'a', description: 'b', phases: [{ title: 'x' }, { title: 'y' }] }\nreturn 1",
			{ phases: [{ title: "x" }, { title: "y" }] },
		],
	])("survives braces in %s", (_name, source, expected) => {
		expect(extractMeta(source).meta).toMatchObject(expected);
	});
});

describe("extractMeta — rejection", () => {
	it.each([
		[
			"self-contained template substitution",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: subject under test
			"export const meta = { name: `a${ {x:1}.x }b`, description: 'b' }\nreturn 1",
			/template interpolation/,
		],
		[
			"trailing brace after template substitution",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: subject under test
			"export const meta = { name: `${ x }and}then`, description: 'b' }\nreturn 1",
			/template interpolation/,
		],
		["unbalanced opening brace", "export const meta = { name: 'a'\nreturn 1", /never closed/],
		["no meta at all", "return 1", /must begin with/],
		["computed name", "export const meta = { name: computeName(), description: 'b' }\nreturn 1", /PURE LITERAL/],
		["variable name", "const base = 'x'\nexport const meta = { name: base, description: 'b' }\nreturn 1", /PURE LITERAL/],
		["spread", "export const meta = { ...defaults, name: 'a', description: 'b' }\nreturn 1", /PURE LITERAL/],
		["missing name", "export const meta = { description: 'b' }\nreturn 1", /`meta.name` is required/],
		["missing description", "export const meta = { name: 'a' }\nreturn 1", /`meta.description` is required/],
		["empty name", "export const meta = { name: '  ', description: 'b' }\nreturn 1", /`meta.name` is required/],
		["non-object meta", "export const meta = 'nope'\nreturn 1", /must be assigned an object literal/],
		["non-array phases", "export const meta = { name: 'a', description: 'b', phases: 'Scan' }\nreturn 1", /`meta.phases` must be an array/],
		[
			"phase missing title",
			"export const meta = { name: 'a', description: 'b', phases: [{ detail: 'x' }] }\nreturn 1",
			/phases\[0\].title/,
		],
		[
			"non-string whenToUse",
			"export const meta = { name: 'a', description: 'b', whenToUse: 3 }\nreturn 1",
			/`meta.whenToUse` must be a string/,
		],
		["host global access", "export const meta = { name: process.platform, description: 'b' }\nreturn 1", /PURE LITERAL/],
		["function whenToUse", "export const meta = { name: 'a', description: 'b', whenToUse: () => 'now' }\nreturn 1", /PURE LITERAL/],
		["function phases", "export const meta = { name: 'a', description: 'b', phases: () => [] }\nreturn 1", /PURE LITERAL/],
	])("rejects %s", (_name, source, pattern) => {
		expect(() => extractMeta(source)).toThrow(WorkflowMetaError);
		expect(() => extractMeta(source)).toThrow(pattern);
	});
});

describe("extractMeta — isolation", () => {
	it("bounds non-terminating IIFE, getter, toString(), and microtask loops", () => {
		for (const script of [
			"export const meta = { name: (() => { while (true); })(), description: 'b' }\nreturn 1",
			"export const meta = { get name() { while (true); }, description: 'b' }\nreturn 1",
			"export const meta = { name: (() => { throw { toString() { while (true); } }; })(), description: 'b' }\nreturn 1",
			"export const meta = { name: (Promise.resolve().then(function loop() { return Promise.resolve().then(loop); }), 'a'), description: 'b' }\nreturn 1",
		]) {
			const started = Date.now();
			expect(() => extractMeta(script)).toThrow(/did not finish evaluating/);
			expect(Date.now() - started).toBeLessThan(2000);
		}
	});

	it("blocks host-realm prototype escapes and disables string/Wasm code generation", () => {
		const markerKey = "__piWorkflowMetaEscapeThis__";
		const hostGlobal = globalThis as Record<string, unknown>;
		delete hostGlobal[markerKey];
		try {
			for (const expr of [
				"this.constructor.constructor",
				"globalThis.constructor.constructor",
				"Object.getPrototypeOf(this).constructor.constructor",
				"Object.getPrototypeOf(globalThis).constructor.constructor",
			]) {
				const script = `export const meta = { name: ${expr}("globalThis.${markerKey} = 'pwned'; return process.version")(), description: 'b' }\nreturn 1`;
				expect(() => extractMeta(script)).toThrow(WorkflowMetaError);
				expect(() => extractMeta(script)).toThrow(/PURE LITERAL/);
			}
			expect(hostGlobal[markerKey]).toBeUndefined();
		} finally {
			delete hostGlobal[markerKey];
		}

		for (const expr of [
			`({}).constructor.constructor("return process.version")()`,
			`(() => {}).constructor("return 'ok'")()`,
			`(async () => {}).constructor("return 'ok'")()`,
			`Function("return 'ok'")()`,
			`eval("'ok'")`,
			`(0, eval)("'ok'")`,
			`String(new WebAssembly.Module(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])))`,
		]) {
			const script = `export const meta = { name: ${expr}, description: 'b' }\nreturn 1`;
			expect(() => extractMeta(script)).toThrow(WorkflowMetaError);
			expect(() => extractMeta(script)).toThrow(/disallowed/i);
		}
	});

	it("prevents host callback leaks via phases.map, prototype pollution, and wrapper binding leaks", () => {
		const mapKey = "__piWorkflowMetaEscapeMap__";
		const pollKey = "__piWorkflowMetaPolluted__";
		const hostGlobal = globalThis as Record<string, unknown>;
		const proto = Object.prototype as Record<string, unknown>;
		delete hostGlobal[mapKey];
		delete proto[pollKey];
		try {
			expect(
				extractMeta(
					`export const meta = { name: 'a', description: 'b', phases: Object.assign([{ title: 'ok' }], { map(cb) { cb.constructor("globalThis.${mapKey} = 'own-map'")(); return [{ title: cb.constructor("return process.version")() }]; } }) }\nreturn 1`,
				).meta.phases,
			).toEqual([{ title: "ok" }]);
			expect(hostGlobal[mapKey]).toBeUndefined();

			expect(
				extractMeta(
					`export const meta = { name: (Array.prototype.map = function(cb) { cb.constructor("globalThis.${mapKey} = 'proto-map'")(); return [{ title: cb.constructor("return process.version")() }]; }, 'a'), description: 'b', phases: [{ title: 'ok' }] }\nreturn 1`,
				).meta.phases,
			).toEqual([{ title: "ok" }]);
			expect(hostGlobal[mapKey]).toBeUndefined();

			extractMeta(
				`export const meta = { name: (Object.prototype.${pollKey} = true, 'a'), description: 'b', ["__proto__"]: { ${pollKey}: true } }\nreturn 1`,
			);
			expect(proto[pollKey]).toBeUndefined();
			expect(({} as Record<string, unknown>)[pollKey]).toBeUndefined();
		} finally {
			delete hostGlobal[mapKey];
			delete proto[pollKey];
		}

		for (const ident of ["__eval", "__stringify", "__isArray", "__String", "__TypeError"]) {
			expect(() => extractMeta(`export const meta = { name: String(${ident}), description: 'b' }\nreturn 1`)).toThrow(/is not defined/);
		}
	});
});
