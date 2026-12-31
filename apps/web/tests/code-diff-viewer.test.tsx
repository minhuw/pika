import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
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
		const approval = container.querySelector<HTMLElement>("[data-agent-approval='ui-diff-1']")!;
		const card = container.querySelector<HTMLElement>("[data-card-diff-review]")!;
		expect(approval.getAttribute("data-request-id")).toBe("ui-diff-1");
		expect(approval.textContent).not.toContain("ui-diff-1");
		expect(approval.textContent).not.toContain("Diff Review");
		expect(card.querySelector("[data-diff]")).not.toBeNull();
		expect(card.querySelector("[data-file-icon='markdown']")).not.toBeNull();
		expect(card.querySelector("[data-diff-toggle='unified']")).not.toBeNull();
		expect(card.querySelector("[data-diff-toggle='split']")).not.toBeNull();
		expect(card.querySelector("[data-diff-approve]")).toBeNull();
		expect(card.querySelector("[data-diff-apply-keys] [data-keycap='cmd']")).not.toBeNull();
		expect(card.querySelector("[data-diff-apply-keys] [data-keycap='enter']")).not.toBeNull();
		expect(card.textContent).not.toContain("Before");
		expect(card.textContent).not.toContain("After");

		const actions = card.querySelector("[data-diff-actions]")!;
		expect(actions.children).toHaveLength(2);
		expect(actions.querySelector("[data-diff-reject]")).not.toBeNull();
		expect(actions.querySelector("[data-diff-apply]")).not.toBeNull();
		const cancel = approval.querySelector<HTMLButtonElement>("[data-approval-cancel]")!;
		expect(cancel.getAttribute("aria-label")).toBe("Cancel request");

		const noteInput = card.querySelector<HTMLInputElement>("[data-diff-review-note]")!;
		fireEvent.change(noteInput, { target: { value: "Looks crisp" } });
		fireEvent.keyDown(noteInput, { key: "Enter", metaKey: true });
		expect(onRespond).toHaveBeenCalledWith("ui-diff-1", { choice: "apply", note: "Looks crisp" });
	});

	it("dispatches Apply, Reject, and header Cancel cleanly from the diff review card", async () => {
		const onRespond = vi.fn(async () => {});
		const request = {
			id: "req-clean-1",
			method: "diff_review" as const,
			title: "Apply edit to src/status.tsx",
			createdAt: 1,
			payload: {
				path: "src/status.tsx",
				tool: "edit" as const,
				before: "const old = 1;\n",
				after: "const next = 2;\n",
			},
		};
		const renderCard = () => render(<ApprovalCard agentId="ag-1" request={request} onRespond={onRespond} />);

		const applyView = renderCard();
		fireEvent.change(applyView.container.querySelector<HTMLInputElement>("[data-diff-review-note]")!, { target: { value: "ship it" } });
		fireEvent.click(applyView.container.querySelector("[data-diff-apply]")!);
		await waitFor(() => expect(onRespond).toHaveBeenCalledWith("req-clean-1", { choice: "apply", note: "ship it" }));
		applyView.unmount();
		onRespond.mockClear();

		const rejectView = renderCard();
		fireEvent.click(rejectView.container.querySelector("[data-diff-reject]")!);
		await waitFor(() => expect(onRespond).toHaveBeenCalledWith("req-clean-1", { choice: "reject" }));
		rejectView.unmount();
		onRespond.mockClear();

		const cancelView = renderCard();
		fireEvent.click(cancelView.container.querySelector("[data-approval-cancel]")!);
		await waitFor(() => expect(onRespond).toHaveBeenCalledWith("req-clean-1", { cancelled: true }));
	});

	it("defaults narrow diffs to wrapped unified lines with a concise filename and parent directory", () => {
		const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
			width: 320,
			height: 400,
			top: 0,
			left: 0,
			right: 320,
			bottom: 400,
			x: 0,
			y: 0,
			toJSON: () => ({}),
		} as DOMRect);
		try {
			const { container } = render(
				<CodeDiffViewer
					path="crates/pika-core/src/ingest.rs"
					before="fn commit_batch(&mut self, batch: &Batch) -> Result<()> {\n    self.write_objects(batch)?;\n    self.append_manifest(batch)\n}"
					after="fn commit_batch(&mut self, batch: &Batch) -> Result<()> {\n    self.write_objects(batch)?;\n    self.append_manifest(batch)?;\n    self.advance_head(batch.seq)\n}"
				/>,
			);
			const root = container.querySelector<HTMLElement>("[data-diff]")!;
			expect(root.dataset.diffNarrow).toBe("true");
			expect(root.dataset.diffStyle).toBe("unified");
			expect(root.dataset.diffWrap).toBe("true");
			expect(root.querySelector("[data-diff-toggle='split']")).toBeNull();
			expect(root.querySelector("[data-diff-toggle='unified']")).toBeNull();
			expect(root.querySelector("[data-diff-toggle='wrap']")).not.toBeNull();
			expect(root.querySelector("[data-diff-file-name]")?.textContent).toBe("ingest.rs");
			expect(root.querySelector("[data-diff-file-dir]")?.textContent).toBe("…/pika-core/src");
			expect(root.querySelector("[data-diff-path]")?.getAttribute("title")).toBe("crates/pika-core/src/ingest.rs");
			fireEvent.click(root.querySelector("[data-diff-toggle='wrap']")!);
			expect(root.dataset.diffWrap).toBe("false");
		} finally {
			rectSpy.mockRestore();
		}
	});
});
