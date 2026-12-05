import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentAttachEntry } from "../src/nodes/contract";
import type { NodeFiles } from "../src/nodes/files";
import { DraftThreadView } from "../src/nodes/workspace/DraftThreadView";
import { loadModelPreferences, saveLastSelection, type HarnessModelProvider } from "../src/nodes/workspace/modelPreferences";
import { groupTranscriptEntries, summarizeToolCall, WorklogGroupView, type WorklogBlock } from "../src/nodes/workspace/WorklogGroup";
import { folderCheckout, gitCheckout, worktree } from "./support/checkouts";

beforeAll(() => {
	Element.prototype.scrollIntoView = () => {};
});

const HOME = "/home/me";

const PROVIDERS: HarnessModelProvider[] = [
	{
		providerId: "anthropic",
		name: "Anthropic",
		configured: true,
		models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, contextWindow: 200_000 }],
	},
	{
		providerId: "openai",
		name: "OpenAI",
		configured: true,
		models: [{ id: "gpt-4o-mini", name: "GPT-4o Mini", reasoning: false, contextWindow: 128_000 }],
	},
];

function userEntry(id: string, text: string): AgentAttachEntry {
	return {
		type: "message",
		id,
		message: { role: "user", content: [{ type: "text", text }] },
	};
}

function assistantEntry(id: string, content: unknown[]): AgentAttachEntry {
	return {
		type: "message",
		id,
		message: { role: "assistant", content },
	};
}

function toolResultEntry(id: string, toolCallId: string, toolName: string, text: string, isError = false): AgentAttachEntry {
	return {
		type: "message",
		id,
		message: {
			role: "toolResult",
			toolCallId,
			toolName,
			isError,
			content: [{ type: "text", text }],
		},
	};
}

describe("WorklogGroup: groupTranscriptEntries & summarizeToolCall", () => {
	it("summarizes common coding tool calls concisely", () => {
		expect(summarizeToolCall("read", { path: "src/app.ts", offset: 10, limit: 25 })).toEqual({
			verb: "Read",
			summary: "src/app.ts:10-34",
		});
		expect(summarizeToolCall("edit", { path: "src/auth.ts" })).toEqual({
			verb: "Edited",
			summary: "src/auth.ts",
		});
		expect(summarizeToolCall("bash", { command: "pnpm test\necho done" })).toEqual({
			verb: "Ran",
			summary: "pnpm test",
		});
		expect(summarizeToolCall("grep", { pattern: "ComposerDock", path: "apps/web" })).toEqual({
			verb: "Searched",
			summary: "ComposerDock in apps/web",
		});
	});

	it("collapses thinking + toolCall + matching toolResult into a WorklogBlock while preserving user, prose, oversized, compaction, and entry IDs", () => {
		const entries: AgentAttachEntry[] = [
			userEntry("u-1", "Fix the failing test"),
			assistantEntry("a-1", [
				{ type: "thinking", thinking: "Let me read the test file first." },
				{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "src/foo.test.ts" } },
			]),
			toolResultEntry("tr-1", "tc-1", "read", "expect(1).toBe(2)"),
			// Non-visual metadata entry mid-turn must NOT split the worklog.
			{ type: "model_change", id: "meta-1" },
			assistantEntry("a-2", [{ type: "toolCall", id: "tc-2", name: "bash", arguments: { command: "pnpm test" } }]),
			toolResultEntry("tr-2", "tc-2", "bash", "FAIL src/foo.test.ts", true),
			assistantEntry("a-3", [
				{ type: "thinking", thinking: "Found the root cause, writing final answer." },
				{ type: "text", text: "Fixed the assertion in `src/foo.test.ts`." },
			]),
			{ type: "compaction", id: "cmp-1" },
			{
				type: "message",
				id: "big-1",
				parentId: "cmp-1",
				oversized: true,
				byteLength: 320_000,
				preview: "Huge build log...",
			},
		];

		const grouped = groupTranscriptEntries(entries);
		expect(grouped.map((g) => g.kind)).toEqual(["entry", "worklog", "assistant", "entry", "entry"]);

		// User message preserved.
		expect(grouped[0]!.id).toBe("u-1");

		// Single worklog folds thinking + read + bash(error) + final thinking.
		const worklog = grouped[1] as WorklogBlock;
		expect(worklog.steps).toHaveLength(4);
		expect(worklog.steps.map((s) => `${s.verb}:${s.status}`)).toEqual(["Thought:done", "Read:done", "Ran:error", "Thought:done"]);
		expect(worklog.errorCount).toBe(1);
		expect(worklog.hasPending).toBe(false);
		expect(worklog.entryIds).toEqual(["a-1", "tr-1", "a-2", "tr-2", "a-3"]);
		expect(worklog.firstEntryId).toBe("a-1");
		expect(worklog.lastEntryId).toBe("a-3");

		// Final assistant prose preserved with its exact entry id.
		const finalAssistant = grouped[2]!;
		expect(finalAssistant.kind).toBe("assistant");
		if (finalAssistant.kind === "assistant") {
			expect(finalAssistant.id).toBe("a-3");
			expect(finalAssistant.text).toBe("Fixed the assertion in `src/foo.test.ts`.");
		}

		// Compaction and oversized stub preserved intact.
		expect(grouped[3]!.id).toBe("cmp-1");
		expect(grouped[4]!.id).toBe("big-1");
	});

	it("matches parallel tool results out of order by toolCallId and handles orphan tool results", () => {
		const entries: AgentAttachEntry[] = [
			assistantEntry("a-1", [
				{ type: "toolCall", id: "tc-a", name: "read", arguments: { path: "a.ts" } },
				{ type: "toolCall", id: "tc-b", name: "read", arguments: { path: "b.ts" } },
			]),
			toolResultEntry("tr-b", "tc-b", "read", "content B"),
			toolResultEntry("tr-a", "tc-a", "read", "content A", true),
			toolResultEntry("tr-orphan", "tc-missing", "bash", "orphan output"),
		];
		const grouped = groupTranscriptEntries(entries);
		expect(grouped).toHaveLength(1);
		const wl = grouped[0] as WorklogBlock;
		expect(wl.steps).toHaveLength(3);
		expect(wl.steps[0]?.resultText).toBe("content A");
		expect(wl.steps[0]?.status).toBe("error");
		expect(wl.steps[1]?.resultText).toBe("content B");
		expect(wl.steps[1]?.status).toBe("done");
		expect(wl.steps[2]?.verb).toBe("Ran");
		expect(wl.steps[2]?.resultText).toBe("orphan output");
		expect(wl.errorCount).toBe(1);
	});
});

describe("WorklogGroupView", () => {
	const sampleBlock: WorklogBlock = {
		kind: "worklog",
		id: "worklog:a-1",
		firstEntryId: "a-1",
		lastEntryId: "tr-2",
		entryIds: ["a-1", "tr-1", "a-2", "tr-2"],
		errorCount: 1,
		hasPending: false,
		steps: [
			{
				id: "a-1:thinking:0",
				kind: "thinking",
				entryId: "a-1",
				verb: "Thought",
				summary: "Checking files before editing",
				thinkingText: "Checking files before editing\nSecond line of thought",
				status: "done",
			},
			{
				id: "a-1:tool:tc-1",
				kind: "tool",
				entryId: "a-1",
				resultEntryId: "tr-1",
				toolCallId: "tc-1",
				toolName: "read",
				verb: "Read",
				summary: "src/app.ts",
				argsText: '{\n  "path": "src/app.ts"\n}',
				resultText: "export const app = 1;",
				status: "done",
			},
			{
				id: "a-2:tool:tc-2",
				kind: "tool",
				entryId: "a-2",
				resultEntryId: "tr-2",
				toolCallId: "tc-2",
				toolName: "bash",
				verb: "Ran",
				summary: "pnpm test",
				resultText: "AssertionError: expected 1 to be 2",
				status: "error",
			},
		],
	};

	it("defaults folded when live and when settled, shows failed glyph without middle-dot or pill clutter, and expands shared tool renderers in 1 click", () => {
		const onFork = vi.fn();
		const { rerender } = render(<WorklogGroupView block={sampleBlock} isLive onFork={onFork} />);

		const group = document.querySelector<HTMLElement>("[data-worklog-group]")!;
		expect(group.dataset.worklogLive).toBe("true");
		expect(group.dataset.worklogExpanded).toBe("false");
		const liveSummary = group.querySelector("[data-worklog-summary]")!;
		expect(liveSummary.textContent).toContain("Thought");
		expect(liveSummary.textContent).toContain("2 tools");
		expect(liveSummary.textContent).toContain("Expand");
		expect(liveSummary.textContent).not.toContain("·");
		expect(liveSummary.querySelector("[data-pane-mark='working']")).not.toBeNull();

		// Transition to settled -> stays cleanly folded with error glyph and zero Pill badges.
		rerender(<WorklogGroupView block={sampleBlock} isLive={false} onFork={onFork} />);
		expect(group.dataset.worklogLive).toBe("false");
		expect(group.dataset.worklogExpanded).toBe("false");
		const summary = group.querySelector("[data-worklog-summary]")!;
		expect(summary.textContent).toContain("Thought");
		expect(summary.textContent).toContain("2 tools");
		expect(summary.textContent).toContain("1 error");
		expect(summary.textContent).not.toContain("·");
		expect(summary.querySelector("[data-pane-mark='error']")).not.toBeNull();
		expect(group.querySelector("[data-slot='badge']")).toBeNull();

		// Click summary to expand step list, then click error step to inspect output via shared BashTool renderer.
		fireEvent.click(summary);
		expect(group.dataset.worklogExpanded).toBe("true");
		expect(summary.textContent).toContain("Collapse");
		expect(screen.getByText("src/app.ts")).toBeTruthy();

		const bashTrigger = document.querySelector<HTMLButtonElement>("[data-worklog-step-trigger='a-2:tool:tc-2']")!;
		fireEvent.click(bashTrigger);
		expect(screen.getByText("AssertionError: expected 1 to be 2")).toBeTruthy();

		// Fork action uses preserved lastEntryId.
		fireEvent.click(document.querySelector("[data-worklog-fork='tr-2']")!);
		expect(onFork).toHaveBeenCalledWith("tr-2");
	});

	it("renders a quiet settled summary with zero error glyphs when all steps succeeded", () => {
		const cleanBlock: WorklogBlock = {
			...sampleBlock,
			errorCount: 0,
			steps: sampleBlock.steps.slice(0, 2),
		};
		render(<WorklogGroupView block={cleanBlock} isLive={false} />);
		const summary = document.querySelector("[data-worklog-summary]")!;
		expect(summary.textContent).toContain("Thought");
		expect(summary.textContent).toContain("1 tool");
		expect(summary.textContent).not.toContain("·");
		expect(summary.querySelector("[data-worklog-errors]")).toBeNull();
		expect(summary.querySelector("[data-pane-mark='error']")).toBeNull();
	});
});

describe("DraftThreadView", () => {
	it("pre-fills sticky model preferences, supports isolated worktree toggle + branch preview, and submits draft payload", async () => {
		saveLastSelection({ provider: "anthropic", modelId: "claude-sonnet-4-5", thinking: "high" });

		const repo = gitCheckout("a", `${HOME}/pika`, {
			linked: [worktree(`${HOME}/pika-fix`, "fix/ui")],
		});
		const notes = folderCheckout("b", `${HOME}/notes`);
		const onSubmitDraft = vi.fn(async () => {});

		render(
			<DraftThreadView
				nodeName="macbook"
				home={HOME}
				checkouts={[repo, notes]}
				activeWorktreePath={`${HOME}/pika-fix`}
				providers={PROVIDERS}
				onSubmitDraft={onSubmitDraft}
			/>,
		);

		expect(screen.getByRole("heading", { name: "New thread" })).toBeTruthy();
		expect(document.querySelector("[data-draft-node='macbook']")).not.toBeNull();

		// Defaults to activeWorktreePath.
		const picker = document.querySelector<HTMLButtonElement>("[data-draft-worktree-picker]")!;
		expect(picker.textContent).toContain("pika · fix/ui");

		// Pre-filled sticky model and thinking effort; composer immediately focused.
		expect(document.querySelector("[data-model-picker-trigger]")!.textContent).toContain("Claude Sonnet 4.5");
		expect(document.querySelector("[data-thinking-picker]")!.textContent).toContain("High");
		const textarea = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		expect(document.activeElement).toBe(textarea);

		// Toggle "New isolated worktree" ON and enter a branch name.
		const toggle = document.querySelector<HTMLElement>("[data-draft-worktree-toggle]")!;
		fireEvent.click(toggle);
		const branchInput = document.querySelector<HTMLInputElement>("[data-draft-branch-input]")!;
		expect(branchInput).not.toBeNull();
		fireEvent.change(branchInput, { target: { value: "feat/harness-ui" } });
		expect(document.querySelector("[data-draft-worktree-preview]")?.textContent).toContain("~/pika-feat-harness-ui");

		// Type first prompt and submit.
		fireEvent.change(textarea, { target: { value: "Implement composer dock" } });
		fireEvent.click(document.querySelector("[data-composer-send]")!);

		await waitFor(() =>
			expect(onSubmitDraft).toHaveBeenCalledWith({
				cwd: `${HOME}/pika-fix`,
				checkoutId: repo.id,
				createWorktreeBranch: "feat/harness-ui",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				thinking: "high",
				message: "Implement composer dock",
				images: [],
			}),
		);
	});

	it("hides isolated worktree toggle on plain folders, supports Custom path escape hatch, and shows inline errors on spawn failure", async () => {
		const notes = folderCheckout("b", `${HOME}/notes`);
		const onSubmitDraft = vi.fn(async () => {
			throw new Error("Node rejected spawn");
		});

		render(<DraftThreadView nodeName="linux-box" home={HOME} checkouts={[notes]} providers={PROVIDERS} onSubmitDraft={onSubmitDraft} />);

		// Folder checkout cannot create git worktrees.
		expect(document.querySelector("[data-draft-worktree-toggle]")).toBeNull();

		// Switch to Custom path…
		fireEvent.click(document.querySelector("[data-draft-worktree-picker]")!);
		fireEvent.click(await screen.findByText("Custom path…"));

		const pathInput = document.querySelector<HTMLInputElement>("[data-draft-custom-path-input]")!;
		fireEvent.change(pathInput, { target: { value: "~/scratch/demo" } });

		const textarea = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(textarea, { target: { value: "Hello from custom dir" } });
		fireEvent.click(document.querySelector("[data-composer-send]")!);

		await waitFor(() =>
			expect(onSubmitDraft).toHaveBeenCalledWith(
				expect.objectContaining({
					cwd: `${HOME}/scratch/demo`,
					message: "Hello from custom dir",
				}),
			),
		);

		// Spawn error renders inline and preserves the user's draft message.
		expect(await screen.findByText("Node rejected spawn")).toBeTruthy();
		expect(textarea.value).toBe("Hello from custom dir");
	});

	it("validates non-empty branch name when isolated worktree toggle is enabled", async () => {
		const repo = gitCheckout("a", `${HOME}/pika`);
		const onSubmitDraft = vi.fn(async () => {});

		render(<DraftThreadView nodeName="macbook" home={HOME} checkouts={[repo]} providers={PROVIDERS} onSubmitDraft={onSubmitDraft} />);

		fireEvent.click(document.querySelector("[data-draft-worktree-toggle]")!);
		const textarea = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(textarea, { target: { value: "Start work" } });
		fireEvent.click(document.querySelector("[data-composer-send]")!);

		expect(await screen.findByText("Enter a branch name for the new isolated worktree.")).toBeTruthy();
		expect(onSubmitDraft).not.toHaveBeenCalled();
		expect(textarea.value).toBe("Start work");
	});

	it("avoids unprompted fs.list on home/custom paths and loads custom path files lazily on @ mention", async () => {
		const repo = gitCheckout("a", `${HOME}/pika`);
		const request = vi.fn(async (_method: string, params: { root: string }) => ({
			paths: params.root === `${HOME}/scratch/demo` ? ["src/app.ts", "README.md"] : ["src/index.ts"],
			truncated: false,
			source: "git" as const,
		}));
		const fakeFiles = { request } as unknown as NodeFiles;

		render(
			<DraftThreadView
				nodeName="macbook"
				home={HOME}
				checkouts={[repo]}
				files={fakeFiles}
				providers={PROVIDERS}
				onSubmitDraft={vi.fn(async () => {})}
			/>,
		);

		// Explicit non-home checkout preloads fs.list.
		await waitFor(() => expect(request).toHaveBeenCalledWith("fs.list", { root: `${HOME}/pika` }));

		// Switching to Custom path… defaults to HOME and must NOT trigger fs.list(HOME).
		fireEvent.click(document.querySelector("[data-draft-worktree-picker]")!);
		fireEvent.click(await screen.findByText("Custom path…"));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(request).not.toHaveBeenCalledWith("fs.list", { root: HOME });

		// Typing a custom directory must NOT eagerly fire fs.list before @ mention.
		const pathInput = document.querySelector<HTMLInputElement>("[data-draft-custom-path-input]")!;
		fireEvent.change(pathInput, { target: { value: "~/scratch/demo" } });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(request).not.toHaveBeenCalledWith("fs.list", { root: `${HOME}/scratch/demo` });

		// Typing @ in the composer lazily loads fs.list for the non-home custom directory.
		const textarea = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(textarea, { target: { value: "Inspect @app", selectionStart: 12 } });
		await waitFor(() => expect(request).toHaveBeenCalledWith("fs.list", { root: `${HOME}/scratch/demo` }));
		const popup = await waitFor(() => {
			const el = document.querySelector("[data-composer-autocomplete='file']");
			if (!el) throw new Error("autocomplete not open");
			return el;
		});
		expect(popup.textContent).toContain("app.ts");
		expect(popup.textContent).toContain("src");
	});

	it("never fires fs.list on home when mounting with zero checkouts", async () => {
		const request = vi.fn(async () => ({ paths: [], truncated: false, source: "walk" as const }));
		const fakeFiles = { request } as unknown as NodeFiles;

		render(
			<DraftThreadView
				nodeName="macbook"
				home={HOME}
				checkouts={[]}
				files={fakeFiles}
				providers={PROVIDERS}
				onSubmitDraft={vi.fn(async () => {})}
			/>,
		);

		const textarea = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(textarea, { target: { value: "@foo", selectionStart: 4 } });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(request).not.toHaveBeenCalled();
	});

	it("forwards selected serviceTier in DraftThreadSubmitParams and restores sticky lastServiceTier", async () => {
		localStorage.clear();
		saveLastSelection({ provider: "openai", modelId: "gpt-6.2-astra", thinking: "high" });
		const tierProviders: HarnessModelProvider[] = [
			{
				providerId: "openai",
				name: "OpenAI",
				configured: true,
				models: [{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra", reasoning: true, contextWindow: 1_050_000 }],
			},
		];
		const repo = gitCheckout("a", `${HOME}/pika`);
		const onSubmitDraft = vi.fn(async () => {});

		const first = render(
			<DraftThreadView
				nodeName="macbook"
				home={HOME}
				checkouts={[repo]}
				providers={tierProviders}
				onSubmitDraft={onSubmitDraft}
			/>,
		);

		fireEvent.click(document.querySelector("[data-model-picker-trigger]")!);
		fireEvent.click(document.querySelector("[data-switch-tier='fast']")!);
		expect(document.querySelector("[data-hud-tier-pill]")?.textContent).toContain("Fast");
		expect(loadModelPreferences().lastServiceTier).toBe("fast");

		const textarea = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(textarea, { target: { value: "Ship fast tier" } });
		fireEvent.click(document.querySelector("[data-composer-send]")!);

		await waitFor(() =>
			expect(onSubmitDraft).toHaveBeenCalledWith(
				expect.objectContaining({
					cwd: `${HOME}/pika`,
					provider: "openai",
					model: "gpt-6.2-astra",
					serviceTier: "fast",
					message: "Ship fast tier",
				}),
			),
		);
		first.unmount();

		// A fresh DraftThreadView restores sticky `lastServiceTier` and submits it too.
		const onSecondSubmit = vi.fn(async () => {});
		render(
			<DraftThreadView
				nodeName="macbook"
				home={HOME}
				checkouts={[repo]}
				providers={tierProviders}
				onSubmitDraft={onSecondSubmit}
			/>,
		);
		expect(document.querySelector("[data-hud-tier-pill]")?.textContent).toContain("Fast");
		const textarea2 = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(textarea2, { target: { value: "Second fast thread" } });
		fireEvent.click(document.querySelector("[data-composer-send]")!);
		await waitFor(() =>
			expect(onSecondSubmit).toHaveBeenCalledWith(
				expect.objectContaining({
					serviceTier: "fast",
					message: "Second fast thread",
				}),
			),
		);
		localStorage.clear();
	});
});
