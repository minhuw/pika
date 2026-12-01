import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	closure,
	initialState,
	parseChecklist,
	pickResult,
	recommendedSet,
	registerPickerTool,
	renderChecklist,
	STRUCTURED_UI_KEY,
	toggle,
	validateFindings,
	type Finding,
	type FindingsPickerPayload,
} from "../../src/adapter/picker.ts";

const FINDINGS: Finding[] = [
	{ id: "1", title: "Delete the unused v1 parser", kind: "deletion", effort: "S", risk: "low", confidence: "HIGH", summary: "Nothing imports parseV1; deleting it removes 120 lines.", evidence: "src/v1.ts:1", recommended: true },
	{ id: "2", title: "Share retry backoff helper", kind: "duplicate", effort: "M", risk: "med", confidence: "MED", summary: "Three callers implement exponential backoff separately.", evidence: "src/a.ts:12, src/b.ts:44", dependsOn: ["1"], recommended: false },
	{ id: "3", title: "Inline one-caller adapter", kind: "abstraction", effort: "S", risk: "low", confidence: "HIGH", summary: "Only client.ts calls LegacyAdapter.", dependsOn: ["2"], recommended: true },
	{ id: "4", title: "Drop compat shim", kind: "compat", effort: "L", risk: "high", confidence: "LOW", summary: "Kept for pre-0.9 configs.", recommended: false },
];

afterEach(() => {
	delete (globalThis as Record<symbol, unknown>)[STRUCTURED_UI_KEY];
});

describe("finding validation and dependency closure", () => {
	it("rejects whitespace ids, duplicate ids, self-dependencies, and unknown dependencies", () => {
		expect(() => validateFindings(FINDINGS)).not.toThrow();
		expect(() => validateFindings([{ ...FINDINGS[0]!, id: "1 a" }])).toThrow(/single word/);
		expect(() => validateFindings([FINDINGS[0]!, FINDINGS[0]!])).toThrow(/Duplicate/);
		expect(() => validateFindings([{ ...FINDINGS[0]!, dependsOn: ["1"] }])).toThrow(/depends on itself/);
		expect(() => validateFindings([{ ...FINDINGS[0]!, dependsOn: ["99"] }])).toThrow(/unknown finding 99/);
	});

	it("computes transitive needs and neededBy closures and keeps recommendedSet closed", () => {
		expect([...closure(FINDINGS, "3", "needs")]).toEqual(["3", "2", "1"]);
		expect([...closure(FINDINGS, "1", "neededBy")]).toEqual(["1", "2", "3"]);
		expect([...recommendedSet(FINDINGS)].sort()).toEqual(["1", "2", "3"]);
		expect([...initialState("Audit", FINDINGS).selected].sort()).toEqual(["1", "2", "3"]);
	});

	it("toggles findings with transitive dependency propagation", () => {
		const cleared = toggle(FINDINGS, recommendedSet(FINDINGS), "1");
		expect([...cleared.selected]).toEqual([]);
		expect(cleared.removed).toEqual(["2", "3"]);

		const rechecked = toggle(FINDINGS, new Set(), "3");
		expect([...rechecked.selected].sort()).toEqual(["1", "2", "3"]);
		expect(rechecked.added).toEqual(["1", "2"]);
	});
});

describe("checklist rendering and parsing", () => {
	it("round-trips checked findings, expands dependencies, ignores unknown ids, and collects notes", () => {
		const rendered = renderChecklist("Simplify · src/", FINDINGS, new Set(["1"]), "Keep tests fast");
		expect(rendered).toContain("[x] 1  Delete the unused v1 parser");
		expect(rendered).toContain("[ ] 3  Inline one-caller adapter (needs 2)");
		expect(rendered).toContain("note: Keep tests fast");

		const parsed = parseChecklist("[x] 3\n[x] 99\nnote: Start with #3\n", FINDINGS);
		expect(parsed).toEqual({ selected: ["1", "2", "3"], note: "Start with #3" });
	});

	it("formats pickResult summaries cleanly", () => {
		expect(pickResult(4, { selected: ["1", "2"], cancelled: false, via: "picker", note: "Ship carefully" }).content[0]?.text)
			.toBe("Selected 2 of 4: #1, #2.\nNote: Ship carefully");
		expect(pickResult(4, { selected: [], cancelled: true, via: "picker" }).content[0]?.text)
			.toBe("The user cancelled the selection; start no run.");
	});
});

describe("herder_pick_findings tool", () => {
	function loadTool(standing?: () => { id: string } | undefined) {
		let registered: ToolDefinition | undefined;
		const pi = {
			registerTool(tool: ToolDefinition) {
				registered = tool;
			},
		} as unknown as ExtensionAPI;
		registerPickerTool(pi, standing as never);
		return registered!;
	}

	it("takes recommended findings immediately under standing authorization", async () => {
		const tool = loadTool(() => ({ id: "grant-1" }));
		const ctx = { hasUI: false, mode: "rpc", ui: {} } as unknown as ExtensionToolContext;
		const res = await tool.execute("call-1", { title: "Audit", findings: FINDINGS }, undefined, undefined, ctx);
		expect(res.details).toEqual({ selected: ["1", "2", "3"], cancelled: false, via: "standing", grant: "grant-1" });
	});

	it("routes through Symbol.for('pi-pika.structured-ui') as findings_picker and closes dependencies", async () => {
		const request = vi.fn(async (kind: string, payload: unknown) => {
			expect(kind).toBe("findings_picker");
			const p = payload as FindingsPickerPayload;
			expect(p.title).toBe("Audit");
			expect(p.recommendedIds).toEqual(["1", "2", "3"]);
			return { selected: ["3"], note: "Prioritize adapter" };
		});
		(globalThis as Record<symbol, unknown>)[STRUCTURED_UI_KEY] = { request };

		const editor = vi.fn();
		const tool = loadTool();
		const ctx = { hasUI: true, mode: "rpc", ui: { editor } } as unknown as ExtensionToolContext;
		const res = await tool.execute("call-1", { title: "Audit", findings: FINDINGS }, undefined, undefined, ctx);

		expect(request).toHaveBeenCalledTimes(1);
		expect(editor).not.toHaveBeenCalled();
		expect(res.details).toEqual({
			selected: ["1", "2", "3"],
			note: "Prioritize adapter",
			cancelled: false,
			via: "picker",
		});
	});

	it("falls back to headless ctx.ui.editor when structured-ui bridge is absent", async () => {
		const editor = vi.fn(async () => "[x] 4\nnote: Only compat shim\n");
		const tool = loadTool();
		const ctx = { hasUI: true, mode: "rpc", ui: { editor } } as unknown as ExtensionToolContext;
		const res = await tool.execute("call-1", { title: "Audit", findings: FINDINGS }, undefined, undefined, ctx);

		expect(editor).toHaveBeenCalledTimes(1);
		expect(res.details).toEqual({
			selected: ["4"],
			note: "Only compat shim",
			cancelled: false,
			via: "editor",
		});
	});

	it("errors cleanly when neither structured-ui nor interactive UI is available", async () => {
		const tool = loadTool();
		const ctx = { hasUI: false, mode: "print", ui: {} } as unknown as ExtensionToolContext;
		await expect(tool.execute("call-1", { title: "Audit", findings: FINDINGS }, undefined, undefined, ctx))
			.rejects.toThrow(/needs an interactive session/);
	});
});
