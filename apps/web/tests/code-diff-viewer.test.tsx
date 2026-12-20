import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodeDiffViewer, computeDiffSummary, normalizeUnifiedPatch } from "../src/components/CodeDiffViewer";
import { ApprovalCard } from "../src/nodes/workspace/AgentThreadView";

afterEach(() => cleanup());

describe("CodeDiffViewer & Diff Review card", () => {
	it("normalizes bare unified diff hunks and computes accurate added/removed line stats", () => {
		const bare = "@@ -1,2 +1,2 @@\n-old\n+new\n";
		expect(normalizeUnifiedPatch(bare, "src/auth.ts")).toBe("--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n");

		const full = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-x\n+y\n";
		expect(normalizeUnifiedPatch(full, "a.ts")).toBe(full);

		expect(computeDiffSummary({ before: "a\nb\nc\n", after: "a\nb2\nc\nd\n" })).toEqual({ added: 2, removed: 1 });
		expect(computeDiffSummary({ before: "same", after: "same" })).toEqual({ added: 0, removed: 0 });
		expect(computeDiffSummary({ patch: full })).toEqual({ added: 1, removed: 1 });
	});

	it("collapses unchanged lines for full-file before/after diffs, defaults wrap by file type, and toggles Unified/Split/Wrap", () => {
		const unchanged = Array.from({ length: 12 }, (_, i) => `- Rule ${i + 1}`).join("\n");
		const before = `# AGENTS\n\n${unchanged}\n- Old footer\n`;
		const after = `# AGENTS\n\n${unchanged}\n- New footer\n- Extra note\n`;

		const { container } = render(<CodeDiffViewer path="AGENTS.md" before={before} after={after} />);
		const root = container.querySelector<HTMLElement>("[data-diff]")!;
		expect(root.dataset.diffStyle).toBe("unified");
		expect(root.dataset.diffWrap).toBe("true");
		expect(root.querySelector("[data-file-icon='markdown']")).not.toBeNull();
		expect(root.querySelector("[data-diff-stats]")?.textContent).toContain("+2");
		expect(root.querySelector("[data-diff-stats]")?.textContent).toContain("−1");
		expect(root.textContent).toContain("unchanged lines");
		expect(root.querySelector("[data-diff-line='del']")?.textContent).toBe("-- Old footer");

		fireEvent.click(root.querySelector("[data-diff-toggle='split']")!);
		expect(root.dataset.diffStyle).toBe("split");

		fireEvent.click(root.querySelector("[data-diff-toggle='wrap']")!);
		expect(root.dataset.diffWrap).toBe("false");

		const codeView = render(<CodeDiffViewer path="src/app.ts" before="const a = 1;\n" after="const a = 2;\n" />);
		expect(codeView.container.querySelector<HTMLElement>("[data-diff]")!.dataset.diffWrap).toBe("false");
	});

	it("renders raw unified patches and empty unchanged diffs cleanly", () => {
		const patchView = render(
			<CodeDiffViewer
				path="src/auth.ts"
				patch={"--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -10,2 +10,2 @@\n const keep = true;\n-const ok = false;\n+const ok = verify();\n"}
			/>,
		);
		expect(patchView.container.querySelector("[data-diff-line='del']")?.textContent).toBe("-const ok = false;");
		expect(patchView.container.querySelector("[data-diff-line='add']")?.textContent).toBe("+const ok = verify();");

		const emptyView = render(<CodeDiffViewer path="README.md" before="same\n" after="same\n" />);
		expect(emptyView.container.querySelector("[data-diff-unchanged]")?.textContent).toContain("No textual changes");
		expect(emptyView.container.querySelector("[data-diff-toggle='split']")).toBeNull();
	});

	it("upgrades ApprovalCard diff_review to a seamless Graphite CodeDiffViewer with Apply Cmd+Enter shortcut", () => {
		const onRespond = vi.fn(async () => {});
		const { container } = render(
			<ApprovalCard
				agentId="ag-1"
				request={{
					id: "ui-diff-1",
					method: "diff_review",
					title: "Review AGENTS.md",
					createdAt: 1,
					payload: {
						path: "AGENTS.md",
						tool: "edit",
						before: "## Favicon\n\n- Old bullet\n",
						after: "## Favicon\n\n- Updated bullet\n",
					},
				}}
				onRespond={onRespond}
			/>,
		);
		const card = container.querySelector<HTMLElement>("[data-card-diff-review]")!;
		expect(card.querySelector("[data-diff]")).not.toBeNull();
		expect(card.querySelector("[data-file-icon='markdown']")).not.toBeNull();
		expect(card.querySelector("[data-diff-toggle='unified']")).not.toBeNull();
		expect(card.querySelector("[data-diff-toggle='split']")).not.toBeNull();
		expect(card.querySelector("[data-diff-apply-keys] [data-keycap='cmd']")).not.toBeNull();
		expect(card.querySelector("[data-diff-apply-keys] [data-keycap='enter']")).not.toBeNull();
		expect(card.textContent).not.toContain("Before");
		expect(card.textContent).not.toContain("After");

		const noteInput = card.querySelector<HTMLInputElement>("[data-diff-review-note]")!;
		fireEvent.change(noteInput, { target: { value: "Looks crisp" } });
		fireEvent.keyDown(noteInput, { key: "Enter", metaKey: true });
		expect(onRespond).toHaveBeenCalledWith("ui-diff-1", { choice: "apply", note: "Looks crisp" });
	});
});
