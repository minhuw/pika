import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
	closure, initialState, parseChecklist, pickResult, recommendedSet, registerPickerTool, renderChecklist,
	STRUCTURED_UI_KEY, toggle, validateFindings, type Finding, type FindingsPickerPayload,
} from "../../src/adapter/picker.ts";
import { withGlobalKey } from "../support/helpers.ts";

const FINDINGS: Finding[] = [
	{ id: "1", title: "Delete the unused v1 parser", kind: "deletion", effort: "S", risk: "low", confidence: "HIGH", summary: "Nothing imports parseV1; deleting it removes 120 lines.", evidence: "src/v1.ts:1", recommended: true },
	{ id: "2", title: "Share retry backoff helper", kind: "duplicate", effort: "M", risk: "med", confidence: "MED", summary: "Three callers implement exponential backoff separately.", evidence: "src/a.ts:12, src/b.ts:44", dependsOn: ["1"], recommended: false },
	{ id: "3", title: "Inline one-caller adapter", kind: "abstraction", effort: "S", risk: "low", confidence: "HIGH", summary: "Only client.ts calls LegacyAdapter.", dependsOn: ["2"], recommended: true },
	{ id: "4", title: "Drop compat shim", kind: "compat", effort: "L", risk: "high", confidence: "LOW", summary: "Kept for pre-0.9 configs.", recommended: false },
];

describe("finding validation, dependency closure, and checklists", () => {
	it("validates findings, computes closures and toggles, and round-trips checklists and pickResult", () => {
		expect(() => validateFindings(FINDINGS)).not.toThrow();
		for (const [list, pattern] of [
			[[{ ...FINDINGS[0]!, id: "1 a" }], /single word/], [[FINDINGS[0]!, FINDINGS[0]!], /Duplicate/],
			[[{ ...FINDINGS[0]!, dependsOn: ["1"] }], /depends on itself/], [[{ ...FINDINGS[0]!, dependsOn: ["99"] }], /unknown finding 99/],
		] as [Finding[], RegExp][]) expect(() => validateFindings(list)).toThrow(pattern);
		const cleared = toggle(FINDINGS, recommendedSet(FINDINGS), "1"), rechecked = toggle(FINDINGS, new Set(), "3");
		expect([
			[...closure(FINDINGS, "3", "needs")], [...closure(FINDINGS, "1", "neededBy")],
			[...recommendedSet(FINDINGS)].sort(), [...initialState("Audit", FINDINGS).selected].sort(),
			[...cleared.selected], cleared.removed, [...rechecked.selected].sort(), rechecked.added,
		]).toEqual([["3", "2", "1"], ["1", "2", "3"], ["1", "2", "3"], ["1", "2", "3"], [], ["2", "3"], ["1", "2", "3"], ["1", "2"]]);

		const rendered = renderChecklist("Simplify · src/", FINDINGS, new Set(["1"]), "Keep tests fast");
		for (const part of ["[x] 1  Delete the unused v1 parser", "[ ] 3  Inline one-caller adapter (needs 2)", "note: Keep tests fast"]) expect(rendered).toContain(part);
		expect([
			parseChecklist("[x] 3\n[x] 99\nnote: Start with #3\n", FINDINGS),
			pickResult(4, { selected: ["1", "2"], cancelled: false, via: "picker", note: "Ship carefully" }).content[0]?.text,
			pickResult(4, { selected: [], cancelled: true, via: "picker" }).content[0]?.text,
		]).toEqual([{ selected: ["1", "2", "3"], note: "Start with #3" }, "Selected 2 of 4: #1, #2.\nNote: Ship carefully", "The user cancelled the selection; start no run."]);
	});
});

describe("herder_pick_findings tool", () => {
	const run = (ctx: object, standing?: () => { id: string } | undefined) => {
		let registered!: ToolDefinition;
		registerPickerTool({ registerTool(tool: ToolDefinition) { registered = tool; } } as unknown as ExtensionAPI, standing as never);
		return registered.execute("call-1", { title: "Audit", findings: FINDINGS }, undefined, undefined, ctx as unknown as ExtensionToolContext);
	};

	it("handles standing grants, structured-ui findings_picker, editor fallback, and non-interactive error", async () => {
		expect((await run({ hasUI: false, mode: "rpc", ui: {} }, () => ({ id: "grant-1" }))).details).toEqual({ selected: ["1", "2", "3"], cancelled: false, via: "standing", grant: "grant-1" });
		const request = vi.fn(async (kind: string, payload: unknown) => {
			expect(kind).toBe("findings_picker");
			expect(payload as FindingsPickerPayload).toMatchObject({ title: "Audit", recommendedIds: ["1", "2", "3"] });
			return { selected: ["3"], note: "Prioritize adapter" };
		});
		const editor = vi.fn(async () => "[x] 4\nnote: Only compat shim\n");
		const picked = await withGlobalKey(STRUCTURED_UI_KEY, { request }, () => run({ hasUI: true, mode: "rpc", ui: { editor } }));
		expect([request.mock.calls.length, editor.mock.calls.length, picked.details]).toEqual([1, 0, { selected: ["1", "2", "3"], note: "Prioritize adapter", cancelled: false, via: "picker" }]);
		const edited = await run({ hasUI: true, mode: "rpc", ui: { editor } });
		expect([editor.mock.calls.length, edited.details]).toEqual([1, { selected: ["4"], note: "Only compat shim", cancelled: false, via: "editor" }]);
		await expect(run({ hasUI: false, mode: "print", ui: {} })).rejects.toThrow(/needs an interactive session/);
	});
});
