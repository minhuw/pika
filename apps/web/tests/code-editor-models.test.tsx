/**
 * RFC-011 Prerequisite D acceptance tests — running against UNMOCKED `monaco-editor@0.57.0`
 * (NEVER mocking `../src/nodes/monaco/setup`):
 * - Ref-counted `ModelRegistry` (`modelIncarnation`, `pendingDispose = true` while `attached > 0`
 *   preventing `ModelService` duplicate-URI throws on deterministic `pika-node://` URIs)
 * - Lexical path normalization (`/repo/./a.ts` -> `/repo/a.ts`, preserving distinct symlink aliases)
 * - `/fs`-prefixed `Uri.from` preserving `#`/`?` filenames AND POSIX `/A:/x.ts` vs `/a:/x.ts`
 * - Explicit marker cleanup on disposal
 * - Pinned `defaultEOL = LF`, pre-comparison normalization (zero bogus reloads on mixed-EOL / CR-only
 *   re-renders), and `detectIndentation(true, 4)` preserving tab and 2-space indentation
 * - Byte-exact single-BOM & double-BOM (`\uFEFF\uFEFFx`) & empty BOM-only (`\uFEFF`) round-trips
 *   across all 4 BOM transitions, edit/undo/redo, and `CompareView`'s `original` model
 * - Suppressed intermediate reload feedback and exact undo/redo text equality in BOTH LF->CRLF
 *   and CRLF->LF directions (`"a\r\nb"` -> `"x\ny"` -> Undo -> Redo === `"x\ny"`)
 */

import { afterEach, describe, expect, it } from "vitest";
import { buildNodeFileUri, createNormalizedModel, ModelRegistry, normalizeTextForModel, parseNodeFileUri } from "../src/nodes/CodeEditor";
import { splitLeadingBom, synthesizeDiskText } from "../src/nodes/editor";
import { monaco } from "../src/nodes/monaco/setup";
import { restoreWorkspace, fileTab as workspaceFileTab } from "../src/nodes/workspace/model";

const SCOPE = "550e8400-e29b-41d4-a716-446655440000";

function disposeAllMonacoModels(): void {
	for (const model of monaco.editor.getModels()) {
		const markers = monaco.editor.getModelMarkers({ resource: model.uri });
		for (const owner of new Set(markers.map((m) => m.owner))) {
			monaco.editor.setModelMarkers(model, owner, []);
		}
		if (!model.isDisposed()) model.dispose();
	}
}

afterEach(() => {
	disposeAllMonacoModels();
});

type UndoableModel = monaco.editor.ITextModel & {
	undo(): void;
	redo(): void;
};

describe("RFC-011 Prerequisite D — unmocked Monaco 0.57.0 ModelRegistry, URIs, BOM, and EOL", () => {
	it("ref-counts models with pendingDispose so close-and-reopen before detach never crashes Monaco ModelService", () => {
		const registry = new ModelRegistry();
		const tab = { key: "file:/repo/a.ts", path: "/repo/a.ts" };

		const entry1 = registry.modelFor(SCOPE, tab, "const a = 1;\n");
		expect(entry1.modelIncarnation).toBe(1);
		expect(entry1.pendingDispose).toBe(false);
		expect(monaco.editor.getModel(entry1.model.uri)).toBe(entry1.model);

		// Attach editor (attached = 1), then prune tab while still attached!
		registry.attach(entry1);
		registry.pruneModels(SCOPE, new Set());
		expect(entry1.pendingDispose).toBe(true);
		expect(entry1.model.isDisposed()).toBe(false);
		expect(registry.peek(SCOPE, tab.key)).toBe(entry1);

		// Re-acquiring the tab BEFORE detach MUST reuse the attached model without ModelService duplicate-URI crash!
		const reacquired = registry.modelFor(SCOPE, tab, "const a = 1;\n");
		expect(reacquired).toBe(entry1);
		expect(reacquired.pendingDispose).toBe(false);
		expect(reacquired.modelIncarnation).toBe(1);

		// Prune again while attached, then detach -> disposes immediately when attached drops to 0!
		registry.pruneModels(SCOPE, new Set());
		expect(entry1.pendingDispose).toBe(true);
		registry.detach(entry1);
		expect(entry1.attached).toBe(0);
		expect(entry1.model.isDisposed()).toBe(true);
		expect(monaco.editor.getModel(entry1.model.uri)).toBeNull();
		expect(registry.size).toBe(0);

		// Re-opening after full disposal creates a fresh model with incremented modelIncarnation.
		const entry2 = registry.modelFor(SCOPE, tab, "const a = 2;\n");
		expect(entry2).not.toBe(entry1);
		expect(entry2.modelIncarnation).toBe(2);
		expect(entry2.model.getValue()).toBe("const a = 2;\n");
	});

	it("normalizes lexical paths, preserves symlink aliases, handles #/? filenames, and keeps /A:/x.ts distinct from /a:/x.ts", () => {
		const registry = new ModelRegistry();

		// 1. Lexical path normalization in ModelRegistry + workspace model creation & restoration
		const e1 = registry.modelFor(SCOPE, { key: "file:/repo/./sub/../a.ts", path: "/repo/./sub/../a.ts" }, "one\n");
		const e2 = registry.modelFor(SCOPE, { key: "file:/repo/a.ts", path: "/repo/a.ts" }, "one\n");
		expect(e2).toBe(e1);
		expect(e1.path).toBe("/repo/a.ts");
		expect(e1.key).toBe("file:/repo/a.ts");

		const wsTab = workspaceFileTab("/repo/./a.ts");
		expect(wsTab.path).toBe("/repo/a.ts");
		expect(wsTab.id).toBe("file:/repo/a.ts");
		const restored = restoreWorkspace({
			root: { type: "leaf", groupId: "g1" },
			groups: [{ id: "g1", tabOrder: ["file:/repo/./a.ts"], mru: ["file:/repo/./a.ts"], activeTabId: "file:/repo/./a.ts" }],
			tabs: [{ kind: "file", id: "file:/repo/./a.ts", path: "/repo/./a.ts", preview: false, pinned: false }],
			activeGroupId: "g1",
		});
		expect(restored?.groups.g1?.tabOrder).toEqual(["file:/repo/a.ts"]);
		expect(restored?.tabs["file:/repo/a.ts"]?.kind).toBe("file");

		// 2. Distinct symlink aliases stay distinct models (no realpath collapsing)
		const realEntry = registry.modelFor(SCOPE, { key: "file:/repo/real.ts", path: "/repo/real.ts" }, "same\n");
		const linkEntry = registry.modelFor(SCOPE, { key: "file:/repo/link.ts", path: "/repo/link.ts" }, "same\n");
		expect(realEntry.model).not.toBe(linkEntry.model);

		// 3. Filenames with `#` and `?` survive Uri.from without query/fragment corruption
		const specialPath = "/repo/file#1?q=2&x=3.ts";
		const specialUri = buildNodeFileUri(SCOPE, specialPath);
		expect(specialUri.scheme).toBe("pika-node");
		expect(specialUri.path).toBe(`/fs${specialPath}`);
		expect(specialUri.query).toBe("");
		expect(specialUri.fragment).toBe("");
		expect(parseNodeFileUri(specialUri)).toEqual({ nodeId: SCOPE, path: specialPath });

		const specialEntry = registry.modelFor(SCOPE, { key: `file:${specialPath}`, path: specialPath }, "special\n");
		expect(specialEntry.model.uri.path).toBe(`/fs${specialPath}`);

		// 4. POSIX case-sensitive `/A:/x.ts` vs `/a:/x.ts` MUST NOT collide in Monaco's Uri normalizer or ModelService!
		const upper = registry.modelFor(SCOPE, { key: "file:/A:/x.ts", path: "/A:/x.ts" }, "UPPER\n");
		const lower = registry.modelFor(SCOPE, { key: "file:/a:/x.ts", path: "/a:/x.ts" }, "lower\n");
		expect(upper.model).not.toBe(lower.model);
		expect(upper.model.uri.toString()).not.toBe(lower.model.uri.toString());
		expect(parseNodeFileUri(upper.model.uri)).toEqual({ nodeId: SCOPE, path: "/A:/x.ts" });
		expect(parseNodeFileUri(lower.model.uri)).toEqual({ nodeId: SCOPE, path: "/a:/x.ts" });
	});

	it("clears all marker owners explicitly when disposing a model", () => {
		const registry = new ModelRegistry();
		const entry = registry.modelFor(SCOPE, { key: "file:/repo/diag.ts", path: "/repo/diag.ts" }, "const x: number = 'bad';\n");
		const uri = entry.model.uri;

		monaco.editor.setModelMarkers(entry.model, "lsp-vtsls", [
			{
				startLineNumber: 1,
				startColumn: 7,
				endLineNumber: 1,
				endColumn: 8,
				message: "Type 'string' is not assignable to type 'number'.",
				severity: monaco.MarkerSeverity.Error,
			},
		]);
		monaco.editor.setModelMarkers(entry.model, "other-owner", [
			{
				startLineNumber: 1,
				startColumn: 1,
				endLineNumber: 1,
				endColumn: 6,
				message: "Warning",
				severity: monaco.MarkerSeverity.Warning,
			},
		]);
		expect(monaco.editor.getModelMarkers({ resource: uri })).toHaveLength(2);

		registry.pruneModels(SCOPE, new Set());
		expect(entry.model.isDisposed()).toBe(true);
		expect(monaco.editor.getModelMarkers({ resource: uri })).toEqual([]);
	});

	it("pins defaultEOL=LF, avoids bogus reloads on mixed-EOL/CR-only re-renders, and preserves tab & 2-space indentation", () => {
		const registry = new ModelRegistry();
		const reloads: number[] = [];
		registry.subscribeReload((entry) => reloads.push(entry.reloadGeneration));

		// 1. Single-line file pins defaultEOL = LF
		const single = registry.modelFor(SCOPE, { key: "file:/repo/one.ts", path: "/repo/one.ts" }, "const x = 1;");
		expect(single.model.getEOL()).toBe("\n");

		// 2. Mixed-EOL (LF majority/tie) and CR-only files trigger ZERO bogus reloads on repeated re-renders!
		const mixedRaw = "line1\r\nline2\nline3\n";
		const mixed = registry.modelFor(SCOPE, { key: "file:/repo/mixed.ts", path: "/repo/mixed.ts" }, mixedRaw);
		expect(mixed.model.getEOL()).toBe("\n");
		expect(mixed.model.getValue()).toBe("line1\nline2\nline3\n");
		expect(mixed.reloadGeneration).toBe(0);

		// Re-render with the exact same unnormalized store text -> ZERO reload!
		registry.modelFor(SCOPE, { key: "file:/repo/mixed.ts", path: "/repo/mixed.ts" }, mixedRaw);
		registry.modelFor(SCOPE, { key: "file:/repo/mixed.ts", path: "/repo/mixed.ts" }, mixedRaw);
		expect(mixed.reloadGeneration).toBe(0);
		expect(reloads).toEqual([]);

		const crOnlyRaw = "a\rb\rc";
		const crOnly = registry.modelFor(SCOPE, { key: "file:/repo/cr.ts", path: "/repo/cr.ts" }, crOnlyRaw);
		expect(crOnly.model.getEOL()).toBe("\r\n");
		expect(crOnly.model.getValue()).toBe("a\r\nb\r\nc");
		registry.modelFor(SCOPE, { key: "file:/repo/cr.ts", path: "/repo/cr.ts" }, crOnlyRaw);
		expect(crOnly.reloadGeneration).toBe(0);
		expect(reloads).toEqual([]);

		// 3. detectIndentation(true, 4) preserves tab-indented and 2-space-indented files!
		const tabEntry = registry.modelFor(
			SCOPE,
			{ key: "file:/repo/tabs.ts", path: "/repo/tabs.ts" },
			"function f() {\n\tconst a = 1;\n\tconst b = 2;\n\treturn a + b;\n}\n",
		);
		expect(tabEntry.model.getOptions().insertSpaces).toBe(false);

		const twoSpaceEntry = registry.modelFor(
			SCOPE,
			{ key: "file:/repo/two.ts", path: "/repo/two.ts" },
			"function f() {\n  const a = 1;\n  const b = 2;\n  return a + b;\n}\n",
		);
		expect(twoSpaceEntry.model.getOptions().insertSpaces).toBe(true);
		expect(twoSpaceEntry.model.getOptions().tabSize).toBe(2);
	});

	it("preserves byte-exact BOM semantics across all 4 transitions, double-BOM \\uFEFF\\uFEFFx, BOM-only empty body, and CompareView original", () => {
		// 1. All 4 BOM transitions through splitLeadingBom -> createNormalizedModel -> synthesizeDiskText
		const transitions = [
			{ name: "No BOM -> No BOM", diskIn: "alpha\n", nextBom: false, expectedOut: "alpha!\n" },
			{ name: "BOM -> BOM", diskIn: "\uFEFFalpha\n", nextBom: true, expectedOut: "\uFEFFalpha!\n" },
			{ name: "BOM -> No BOM", diskIn: "\uFEFFalpha\n", nextBom: false, expectedOut: "alpha!\n" },
			{ name: "No BOM -> BOM", diskIn: "alpha\n", nextBom: true, expectedOut: "\uFEFFalpha!\n" },
		];
		for (const tc of transitions) {
			const parsed = splitLeadingBom(tc.diskIn);
			const { model } = createNormalizedModel(parsed.bodyText, "plaintext");
			expect(model.getValue(), tc.name).toBe("alpha\n");
			model.pushEditOperations([], [{ range: model.getFullModelRange(), text: "alpha!\n" }], () => null);
			expect(synthesizeDiskText(model.getValue(), tc.nextBom), tc.name).toBe(tc.expectedOut);
			model.dispose();
		}

		// 2. Repeated leading BOM `\uFEFF\uFEFFx\n`: EditorStore strips 1 BOM, createNormalizedModel MUST NOT strip the 2nd literal `\uFEFF`!
		const doubleParsed = splitLeadingBom("\uFEFF\uFEFFx\n");
		expect(doubleParsed).toEqual({ hasLeadingBom: true, bodyText: "\uFEFFx\n" });
		const { model: dblModel } = createNormalizedModel(doubleParsed.bodyText, "plaintext");
		expect(dblModel.getValue()).toBe("\uFEFFx\n");
		expect(synthesizeDiskText(dblModel.getValue(), doubleParsed.hasLeadingBom)).toBe("\uFEFF\uFEFFx\n");

		// Edit -> Undo -> Redo preserves literal leading `\uFEFF` losslessly!
		dblModel.pushStackElement();
		dblModel.pushEditOperations([], [{ range: dblModel.getFullModelRange(), text: "\uFEFFxy\n" }], () => null);
		dblModel.pushStackElement();
		expect(dblModel.getValue()).toBe("\uFEFFxy\n");
		(dblModel as UndoableModel).undo();
		expect(dblModel.getValue()).toBe("\uFEFFx\n");
		(dblModel as UndoableModel).redo();
		expect(dblModel.getValue()).toBe("\uFEFFxy\n");
		expect(synthesizeDiskText(dblModel.getValue(), true)).toBe("\uFEFF\uFEFFxy\n");

		// CompareView `original` model uses createNormalizedModel with NO `pika-node://` URI (excluded from LSP!)
		const { model: compareOriginal } = createNormalizedModel(doubleParsed.bodyText, "plaintext");
		expect(compareOriginal.getValue()).toBe("\uFEFFx\n");
		expect(parseNodeFileUri(compareOriginal.uri)).toBeUndefined();

		// 3. Empty BOM-only body `"\uFEFF"` round-trips losslessly!
		const bomOnly = splitLeadingBom("\uFEFF");
		expect(bomOnly).toEqual({ hasLeadingBom: true, bodyText: "" });
		const { model: emptyBomModel } = createNormalizedModel(bomOnly.bodyText, "plaintext");
		expect(emptyBomModel.getValue()).toBe("");
		expect(synthesizeDiskText(emptyBomModel.getValue(), bomOnly.hasLeadingBom)).toBe("\uFEFF");
	});

	it("suppresses intermediate reload feedback and preserves exact undo/redo text equality in BOTH CRLF->LF and LF->CRLF directions", () => {
		const registry = new ModelRegistry();
		const reloadEvents: number[] = [];
		registry.subscribeReload((entry) => reloadEvents.push(entry.reloadGeneration));

		// Direction 1: CRLF -> LF ("a\r\nb" -> "x\ny" -> Undo -> Undo -> Redo -> Redo === "x\ny")
		const entry1 = registry.modelFor(SCOPE, { key: "file:/repo/dir1.ts", path: "/repo/dir1.ts" }, "a\r\nb");
		const m1 = entry1.model as UndoableModel;
		expect(m1.getEOL()).toBe("\r\n");
		expect(m1.getValue()).toBe("a\r\nb");

		const observedUserOnChange: string[] = [];
		const sub1 = m1.onDidChangeContent(() => {
			if (entry1.reloading) return;
			observedUserOnChange.push(m1.getValue());
		});

		registry.modelFor(SCOPE, { key: "file:/repo/dir1.ts", path: "/repo/dir1.ts" }, "x\ny");
		expect(observedUserOnChange).toEqual([]); // intermediate pushEOL + pushEditOperations feedback suppressed!
		expect(reloadEvents).toEqual([1]);
		expect(entry1.reloadGeneration).toBe(1);
		expect(m1.getEOL()).toBe("\n");
		expect(m1.getValue()).toBe("x\ny");

		// 2-step undo: text first ("a\nb"), then EOL ("a\r\nb")
		m1.undo();
		expect(m1.getValue()).toBe("a\nb");
		expect(m1.getEOL()).toBe("\n");
		m1.undo();
		expect(m1.getValue()).toBe("a\r\nb");
		expect(m1.getEOL()).toBe("\r\n");

		// 2-step redo: EOL first ("a\nb"), then text ("x\ny")
		m1.redo();
		expect(m1.getValue()).toBe("a\nb");
		expect(m1.getEOL()).toBe("\n");
		m1.redo();
		expect(m1.getValue()).toBe("x\ny");
		expect(m1.getEOL()).toBe("\n");
		sub1.dispose();

		// Direction 2: LF -> CRLF ("a\nb" -> "x\r\ny" -> Undo -> Undo -> Redo -> Redo === "x\r\ny")
		const entry2 = registry.modelFor(SCOPE, { key: "file:/repo/dir2.ts", path: "/repo/dir2.ts" }, "a\nb");
		const m2 = entry2.model as UndoableModel;
		expect(m2.getEOL()).toBe("\n");
		expect(m2.getValue()).toBe("a\nb");

		const observedUserOnChange2: string[] = [];
		const sub2 = m2.onDidChangeContent(() => {
			if (entry2.reloading) return;
			observedUserOnChange2.push(m2.getValue());
		});

		registry.modelFor(SCOPE, { key: "file:/repo/dir2.ts", path: "/repo/dir2.ts" }, "x\r\ny");
		expect(observedUserOnChange2).toEqual([]);
		expect(reloadEvents).toEqual([1, 1]);
		expect(m2.getEOL()).toBe("\r\n");
		expect(m2.getValue()).toBe("x\r\ny");

		// 2-step undo: text ("a\r\nb"), then EOL ("a\nb")
		m2.undo();
		expect(m2.getValue()).toBe("a\r\nb");
		expect(m2.getEOL()).toBe("\r\n");
		m2.undo();
		expect(m2.getValue()).toBe("a\nb");
		expect(m2.getEOL()).toBe("\n");

		// 2-step redo: EOL ("a\r\nb"), then text ("x\r\ny")
		m2.redo();
		expect(m2.getValue()).toBe("a\r\nb");
		expect(m2.getEOL()).toBe("\r\n");
		m2.redo();
		expect(m2.getValue()).toBe("x\r\ny");
		expect(m2.getEOL()).toBe("\r\n");
		sub2.dispose();

		// Verify normalizeTextForModel ties (1 CRLF, 1 LF) choose LF per Monaco's _getEOL rule
		expect(normalizeTextForModel("a\r\nb\nc")).toEqual({ eol: "\n", eolSequence: 0, normalizedText: "a\nb\nc" });
	});
});
