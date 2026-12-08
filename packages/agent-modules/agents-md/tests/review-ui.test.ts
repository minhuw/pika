// Headless diff review UI for agents-md: diff statistics, Symbol.for("pi-pika.structured-ui") diff_review bridge,
// and headless ctx.ui.select / ctx.ui.confirm fallback in reviewToolCall.
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CHOICES, PROPOSE_ONLY_KEY, reasons, reviewToolCall } from "../gate.ts";
import {
	diffStats,
	promptReviewDialog,
	STRUCTURED_UI_KEY,
	type DiffReviewPayload,
	type ReviewInput,
} from "../review-ui.ts";
import { initGitRepo, makeTempDir } from "./support/git.ts";

function makeInput(overrides: Partial<ReviewInput> = {}): ReviewInput {
	return {
		path: "AGENTS.md",
		tool: "edit",
		before: "# Rules\n\n- Run the tests.\n- Keep `src/a.ts` small.\n",
		after: "# Rules\n\n- Run the tests with `npm test`.\n- Keep `src/a.ts` small.\n",
		existed: true,
		added: { findings: [] },
		...overrides,
	};
}

describe("diffStats", () => {
	it("counts added lines and a single hunk for new-file creation", () => {
		expect(diffStats("", "# Rules\n\n- First rule.\n- Second rule.\n")).toEqual({
			added: 4,
			removed: 0,
			hunks: 1,
		});
	});

	it("counts added, removed, and hunks accurately across multi-hunk edits and respects context size", () => {
		const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
		const after = before
			.replace("line 2\n", "LINE 2\n")
			.replace("line 18\n", "line 18\ninserted A\ninserted B\n")
			.replace("line 20\n", "");

		expect(diffStats(before, after)).toEqual({
			added: 3,
			removed: 2,
			hunks: 2,
		});

		const closeBefore = ["1", "2", "3", "4", "5", "6", "7", "8"].join("\n") + "\n";
		const closeAfter = ["1", "TWO", "3", "4", "5", "6", "SEVEN", "8"].join("\n") + "\n";
		expect(diffStats(closeBefore, closeAfter, 1)).toEqual({ added: 2, removed: 2, hunks: 2 });
		expect(diffStats(closeBefore, closeAfter, 3)).toEqual({ added: 2, removed: 2, hunks: 1 });
	});

	it("returns zero stats when only CRLF line endings or the final newline differ", () => {
		expect(diffStats("", "")).toEqual({ added: 0, removed: 0, hunks: 0 });
		expect(diffStats("alpha\nbeta", "alpha\nbeta\n")).toEqual({ added: 0, removed: 0, hunks: 0 });
		expect(diffStats("alpha\r\nbeta\r\n", "alpha\nbeta\n")).toEqual({ added: 0, removed: 0, hunks: 0 });
		expect(diffStats("alpha\r\nbeta", "alpha\nbeta\r\n")).toEqual({ added: 0, removed: 0, hunks: 0 });
	});
});

describe("promptReviewDialog and reviewToolCall structured-ui bridge", () => {
	const RULES = "# Rules\n\n- Run the tests.\n- Keep `src/a.ts` small.\n";
	let root: string;
	let repo: string;

	beforeAll(() => {
		root = makeTempDir("pi-agents-md-review-ui-");
		repo = initGitRepo(join(root, "repo"), {
			"src/a.ts": "export const a = 1;\n",
			"package.json": JSON.stringify({ name: "fixture", scripts: { test: "true" } }),
			"AGENTS.md": RULES,
		});
	});

	afterAll(() => {
		rmSync(root, { recursive: true, force: true });
	});

	beforeEach(() => {
		writeFileSync(join(repo, "AGENTS.md"), RULES);
	});

	afterEach(() => {
		delete (globalThis as Record<symbol, unknown>)[PROPOSE_ONLY_KEY];
		delete (globalThis as Record<symbol, unknown>)[STRUCTURED_UI_KEY];
	});

	it("returns undefined immediately when aborted or when no structured-ui bridge is registered", async () => {
		const ctx = { ui: {} } as unknown as Pick<ExtensionContext, "ui">;
		await expect(promptReviewDialog(ctx, makeInput())).resolves.toBeUndefined();

		const request = vi.fn();
		(globalThis as Record<symbol, unknown>)[STRUCTURED_UI_KEY] = { request };
		const preAborted = new AbortController();
		preAborted.abort();
		await expect(promptReviewDialog(ctx, makeInput(), preAborted.signal)).resolves.toBeUndefined();
		expect(request).not.toHaveBeenCalled();
	});

	it("routes diff_review through Symbol.for('pi-pika.structured-ui') for Apply, Reject, and Reject with a note", async () => {
		const editArgs = {
			path: "AGENTS.md",
			edits: [{ oldText: "- Run the tests.", newText: "- Read `docs/missing.md` before running tests." }],
		};

		const makeCtx = () => {
			const select = vi.fn();
			const input = vi.fn();
			const confirm = vi.fn();
			const ctx = {
				cwd: repo,
				hasUI: true,
				mode: "rpc",
				signal: undefined,
				sessionManager: { getEntries: () => [] },
				ui: { select, input, confirm },
			} as unknown as ExtensionContext;
			return { ctx, select, input, confirm };
		};

		// 1. Apply via object bridge
		const request = vi.fn(async (_kind: string, _payload: unknown) => ({ choice: CHOICES.apply }));
		(globalThis as Record<symbol, unknown>)[STRUCTURED_UI_KEY] = { request };
		const applyCase = makeCtx();
		await expect(reviewToolCall("edit", editArgs, applyCase.ctx)).resolves.toBeUndefined();
		expect(request).toHaveBeenCalledTimes(1);
		expect(request.mock.calls[0]?.[0]).toBe("diff_review");
		const payload = request.mock.calls[0]?.[1] as DiffReviewPayload;
		expect(payload.path).toBe("AGENTS.md");
		expect(payload.action).toBe("edits");
		expect(payload.stats).toEqual({ added: 1, removed: 1, hunks: 1 });
		expect(applyCase.select).not.toHaveBeenCalled();

		// 2. Reject with inline note via object bridge
		const noteRequest = vi.fn(async () => ({ action: "note", note: "Keep tests rule" }));
		(globalThis as Record<symbol, unknown>)[STRUCTURED_UI_KEY] = { request: noteRequest };
		const noteCase = makeCtx();
		await expect(reviewToolCall("edit", editArgs, noteCase.ctx)).resolves.toEqual({
			block: true,
			reason: reasons.rejected("AGENTS.md", "Keep tests rule"),
		});
		expect(noteCase.input).not.toHaveBeenCalled();

		// 3. Reject via bridge
		(globalThis as Record<symbol, unknown>)[STRUCTURED_UI_KEY] = {
			request: vi.fn(async () => ({ action: "reject" })),
		};
		const rejectCase = makeCtx();
		await expect(reviewToolCall("edit", editArgs, rejectCase.ctx)).resolves.toEqual({
			block: true,
			reason: reasons.rejected("AGENTS.md"),
		});
	});

	it("falls back cleanly to headless ctx.ui.confirm when structured-ui bridge and ctx.ui.select are absent", async () => {
		const confirm = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true);
		const ctx = {
			cwd: repo,
			hasUI: true,
			mode: "rpc",
			signal: undefined,
			sessionManager: { getEntries: () => [] },
			ui: { confirm },
		} as unknown as ExtensionContext;
		const editArgs = {
			path: "AGENTS.md",
			edits: [{ oldText: "- Run the tests.", newText: "- Run `pnpm test`." }],
		};

		await expect(reviewToolCall("edit", editArgs, ctx)).resolves.toBeUndefined();
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(confirm.mock.calls[0]?.[0]).toBe("Review AGENTS.md");
	});
});
