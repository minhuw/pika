import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentAttachEntry } from "../src/nodes/contract";
import type { NodeFiles } from "../src/nodes/files";
import { DraftThreadView } from "../src/nodes/workspace/DraftThreadView";
import { type HarnessModelProvider, loadModelPreferences, saveLastSelection } from "../src/nodes/workspace/modelPreferences";
import { groupTranscriptEntries, summarizeToolCall, type WorklogBlock, WorklogGroupView } from "../src/nodes/workspace/WorklogGroup";
import { folderCheckout, gitCheckout, worktree } from "./support/checkouts";
import { DEFAULT_HOME } from "./support/workspace";

beforeAll(() => {
	Element.prototype.scrollIntoView = () => {};
});

const HOME = DEFAULT_HOME;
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

const userEntry = (id: string, text: string): AgentAttachEntry => ({
	type: "message",
	id,
	message: { role: "user", content: [{ type: "text", text }] },
});
const assistantEntry = (id: string, content: unknown[]): AgentAttachEntry => ({
	type: "message",
	id,
	message: { role: "assistant", content },
});
const toolResultEntry = (id: string, toolCallId: string, toolName: string, text: string, isError = false): AgentAttachEntry => ({
	type: "message",
	id,
	message: { role: "toolResult", toolCallId, toolName, isError, content: [{ type: "text", text }] },
});

describe("WorklogGroup: groupTranscriptEntries & summarizeToolCall", () => {
	it("summarizes common coding tool calls concisely", () => {
		const cases: Array<[string, Record<string, unknown>, { verb: string; summary: string }]> = [
			["read", { path: "src/app.ts", offset: 10, limit: 25 }, { verb: "Read", summary: "src/app.ts:10-34" }],
			["edit", { path: "src/auth.ts" }, { verb: "Edited", summary: "src/auth.ts" }],
			["bash", { command: "pnpm test\necho done" }, { verb: "Ran", summary: "pnpm test" }],
			["grep", { pattern: "ComposerDock", path: "apps/web" }, { verb: "Searched", summary: "ComposerDock in apps/web" }],
		];
		for (const [name, args, expected] of cases) expect(summarizeToolCall(name, args)).toEqual(expected);
	});

	it("collapses thinking + toolCall + matching toolResult into a WorklogBlock while preserving user, prose, oversized, compaction, and entry IDs", () => {
		const entries: AgentAttachEntry[] = [
			userEntry("u-1", "Fix the failing test"),
			assistantEntry("a-1", [
				{ type: "thinking", thinking: "Let me read the test file first." },
				{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "src/foo.test.ts" } },
			]),
			toolResultEntry("tr-1", "tc-1", "read", "expect(1).toBe(2)"),
			{ type: "model_change", id: "meta-1" },
			assistantEntry("a-2", [{ type: "toolCall", id: "tc-2", name: "bash", arguments: { command: "pnpm test" } }]),
			toolResultEntry("tr-2", "tc-2", "bash", "FAIL src/foo.test.ts", true),
			assistantEntry("a-3", [
				{ type: "thinking", thinking: "Found the root cause, writing final answer." },
				{ type: "text", text: "Fixed the assertion in `src/foo.test.ts`." },
			]),
			{ type: "compaction", id: "cmp-1" },
			{ type: "message", id: "big-1", parentId: "cmp-1", oversized: true, byteLength: 320_000, preview: "Huge build log..." },
		];

		const grouped = groupTranscriptEntries(entries);
		expect(grouped.map((g) => g.kind)).toEqual(["entry", "worklog", "assistant", "entry", "entry"]);
		expect(grouped[0]!.id).toBe("u-1");

		const worklog = grouped[1] as WorklogBlock;
		expect(worklog.steps.map((s) => `${s.verb}:${s.status}`)).toEqual(["Thought:done", "Read:done", "Ran:error", "Thought:done"]);
		expect(worklog).toMatchObject({
			errorCount: 1,
			hasPending: false,
			entryIds: ["a-1", "tr-1", "a-2", "tr-2", "a-3"],
			firstEntryId: "a-1",
			lastEntryId: "a-3",
		});
		expect(grouped[2]).toMatchObject({ kind: "assistant", id: "a-3", text: "Fixed the assertion in `src/foo.test.ts`." });
		expect(grouped[3]!.id).toBe("cmp-1");
		expect(grouped[4]!.id).toBe("big-1");
	});

	it("matches parallel tool results out of order by toolCallId and handles orphan tool results", () => {
		const grouped = groupTranscriptEntries([
			assistantEntry("a-1", [
				{ type: "toolCall", id: "tc-a", name: "read", arguments: { path: "a.ts" } },
				{ type: "toolCall", id: "tc-b", name: "read", arguments: { path: "b.ts" } },
			]),
			toolResultEntry("tr-b", "tc-b", "read", "content B"),
			toolResultEntry("tr-a", "tc-a", "read", "content A", true),
			toolResultEntry("tr-orphan", "tc-missing", "bash", "orphan output"),
		]);
		expect(grouped).toHaveLength(1);
		const wl = grouped[0] as WorklogBlock;
		expect(wl.steps).toHaveLength(3);
		expect(wl.steps[0]).toMatchObject({ resultText: "content A", status: "error" });
		expect(wl.steps[1]).toMatchObject({ resultText: "content B", status: "done" });
		expect(wl.steps[2]).toMatchObject({ verb: "Ran", resultText: "orphan output" });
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
		expect(group.dataset).toMatchObject({ worklogLive: "true", worklogExpanded: "false" });
		const summary = group.querySelector("[data-worklog-summary]")!;
		for (const s of ["Thought", "2 tools", "Expand"]) expect(summary.textContent).toContain(s);
		expect(summary.textContent).not.toContain("·");
		expect(summary.querySelector("[data-pane-mark='working']")).not.toBeNull();

		rerender(<WorklogGroupView block={sampleBlock} isLive={false} onFork={onFork} />);
		expect(group.dataset).toMatchObject({ worklogLive: "false", worklogExpanded: "false" });
		for (const s of ["Thought", "2 tools", "1 error"]) expect(summary.textContent).toContain(s);
		expect(summary.textContent).not.toContain("·");
		expect(summary.querySelector("[data-pane-mark='error']")).not.toBeNull();
		expect(group.querySelector("[data-slot='badge']")).toBeNull();

		fireEvent.click(summary);
		expect(group.dataset.worklogExpanded).toBe("true");
		expect(summary.textContent).toContain("Collapse");
		expect(group.querySelector("[data-worklog-step='a-1:tool:tc-1']")?.textContent).toContain("src/app.ts");

		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-worklog-step-trigger='a-2:tool:tc-2']")!);
		expect(screen.getByText("AssertionError: expected 1 to be 2")).toBeTruthy();

		fireEvent.click(document.querySelector("[data-worklog-fork='tr-2']")!);
		expect(onFork).toHaveBeenCalledWith("tr-2");
	});

	it("renders a quiet settled summary with zero error glyphs when all steps succeeded", () => {
		render(<WorklogGroupView block={{ ...sampleBlock, errorCount: 0, steps: sampleBlock.steps.slice(0, 2) }} isLive={false} />);
		const summary = document.querySelector("[data-worklog-summary]")!;
		expect(summary.textContent).toContain("Thought");
		expect(summary.textContent).toContain("1 tool");
		expect(summary.textContent).not.toContain("·");
		expect(summary.querySelector("[data-worklog-errors]")).toBeNull();
		expect(summary.querySelector("[data-pane-mark='error']")).toBeNull();
	});
});

describe("DraftThreadView", () => {
	it("pre-fills sticky model preferences, renders quiet bottom target rail without New Agent heading, supports isolated worktree toggle + branch preview, and submits draft payload", async () => {
		saveLastSelection({ provider: "anthropic", modelId: "claude-sonnet-4-5", thinking: "high" });
		const repo = gitCheckout("a", `${HOME}/pika`, { linked: [worktree(`${HOME}/pika-fix`, "fix/ui")] });
		const onSubmitDraft = vi.fn(async () => {});
		render(
			<DraftThreadView
				nodeName="macbook"
				home={HOME}
				checkouts={[repo, folderCheckout("b", `${HOME}/notes`)]}
				activeWorktreePath={`${HOME}/pika-fix`}
				providers={PROVIDERS}
				onSubmitDraft={onSubmitDraft}
			/>,
		);

		expect(screen.queryByRole("heading", { name: "New Agent" })).toBeNull();
		expect(document.querySelector("[data-draft-node='macbook']")?.textContent).toContain("macbook");
		expect(document.querySelector("[data-draft-worktree-picker]")!.textContent).toContain("pika · fix/ui");
		expect(document.querySelector("[data-draft-custom-path-row]")).toBeNull();
		expect(document.querySelector("[data-model-picker-trigger]")!.textContent).toContain("Claude Sonnet 4.5");
		expect(document.querySelector("[data-thinking-picker]")!.textContent).toContain("High");
		const textarea = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		expect(document.activeElement).toBe(textarea);

		fireEvent.click(document.querySelector("[data-draft-target-trigger]")!);
		fireEvent.click(
			await waitFor(() => {
				const el = document.querySelector("[data-draft-worktree-toggle]");
				if (!el) throw new Error("missing worktree toggle");
				return el;
			}),
		);
		fireEvent.change(document.querySelector<HTMLInputElement>("[data-draft-branch-input]")!, { target: { value: "feat/harness-ui" } });
		expect(document.querySelector("[data-draft-worktree-preview]")?.textContent).toContain(
			"~/pika/.git/pika/worktrees/user/feat-harness-ui",
		);
		fireEvent.keyDown(document.querySelector<HTMLInputElement>("[data-draft-branch-input]")!, { key: "Enter" });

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

	it("supports Machine switching and optional Workspace selection in DraftTargetRail popover", async () => {
		const onSubmitDraft = vi.fn(async () => {});
		const onSelectNode = vi.fn();
		const wsList = [
			{
				id: "ws-launch",
				slug: "launch",
				name: "v0.4 Launch",
				roomName: "ws-launch",
				createdAt: "2026-01-01T00:00:00Z",
				updatedAt: "2026-01-01T00:00:00Z",
				memberCount: 1,
				unreadCount: 0,
			},
			{
				id: "ws-docs",
				slug: "docs",
				name: "Docs Sprint",
				roomName: "ws-docs",
				createdAt: "2026-01-01T00:00:00Z",
				updatedAt: "2026-01-01T00:00:00Z",
				memberCount: 0,
				unreadCount: 0,
			},
		];
		render(
			<DraftThreadView
				nodeId="mac"
				nodeName="MacBook"
				availableNodes={[
					{ id: "mac", name: "MacBook" },
					{ id: "linux", name: "Linux Box" },
				]}
				onSelectNode={onSelectNode}
				workspaces={wsList}
				initialWorkspaceId="ws-launch"
				home={HOME}
				checkouts={[gitCheckout("a", `${HOME}/pika`)]}
				providers={PROVIDERS}
				onSubmitDraft={onSubmitDraft}
			/>,
		);

		expect(document.querySelector("[data-draft-workspace-trigger]")?.textContent).toContain("#ws-launch");
		fireEvent.click(document.querySelector("[data-draft-machine-trigger]")!);
		fireEvent.click(
			await waitFor(() => {
				const el = document.querySelector("[data-draft-node-option='linux']");
				if (!el) throw new Error("missing linux node option");
				return el;
			}),
		);
		expect(onSelectNode).toHaveBeenCalledWith("linux", { workspaceId: "ws-launch" });

		fireEvent.click(document.querySelector("[data-draft-workspace-trigger]")!);
		fireEvent.click(
			await waitFor(() => {
				const el = document.querySelector("[data-draft-workspace-option='ws-docs']");
				if (!el) throw new Error("missing ws-docs option");
				return el;
			}),
		);
		expect(document.querySelector("[data-draft-workspace-trigger]")?.textContent).toContain("#ws-docs");

		const textarea = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(textarea, { target: { value: "Kick off launch checklist" } });
		fireEvent.click(document.querySelector("[data-composer-send]")!);
		await waitFor(() =>
			expect(onSubmitDraft).toHaveBeenCalledWith(
				expect.objectContaining({
					cwd: `${HOME}/pika`,
					workspaceId: "ws-docs",
					message: "Kick off launch checklist",
				}),
			),
		);
	});

	it("hides isolated worktree toggle on plain folders, supports Custom path inside popover, and shows inline errors on spawn failure", async () => {
		const onSubmitDraft = vi.fn(async () => {
			throw new Error("Node rejected spawn");
		});
		render(
			<DraftThreadView
				nodeName="linux-box"
				home={HOME}
				checkouts={[folderCheckout("b", `${HOME}/notes`)]}
				providers={PROVIDERS}
				onSubmitDraft={onSubmitDraft}
			/>,
		);
		fireEvent.click(document.querySelector("[data-draft-target-trigger]")!);
		await waitFor(() => expect(document.querySelector("[data-draft-target-popover]")).not.toBeNull());
		expect(document.querySelector("[data-draft-worktree-toggle]")).toBeNull();

		fireEvent.click(
			await waitFor(() => {
				const el = document.querySelector("[data-draft-custom-path-toggle]");
				if (!el) throw new Error("missing custom path toggle");
				return el;
			}),
		);
		const pathInput = await waitFor(() => {
			const el = document.querySelector<HTMLInputElement>("[data-draft-custom-path-input]");
			if (!el) throw new Error("missing custom path input");
			return el;
		});
		fireEvent.change(pathInput, { target: { value: "~/scratch/demo" } });
		fireEvent.keyDown(pathInput, { key: "Enter" });
		await waitFor(() => expect(document.querySelector("[data-draft-target-popover]")).toBeNull());
		expect(document.querySelector("[data-draft-worktree-picker]")?.textContent).toContain("~/scratch/demo");

		const textarea = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(textarea, { target: { value: "Hello from custom dir" } });
		fireEvent.click(document.querySelector("[data-composer-send]")!);

		await waitFor(() =>
			expect(onSubmitDraft).toHaveBeenCalledWith(
				expect.objectContaining({ cwd: `${HOME}/scratch/demo`, message: "Hello from custom dir" }),
			),
		);
		expect(await screen.findByText("Node rejected spawn")).toBeTruthy();
		expect(textarea.value).toBe("Hello from custom dir");
	});

	it("validates non-empty branch name when isolated worktree toggle is enabled", async () => {
		const onSubmitDraft = vi.fn(async () => {});
		render(
			<DraftThreadView
				nodeName="macbook"
				home={HOME}
				checkouts={[gitCheckout("a", `${HOME}/pika`)]}
				providers={PROVIDERS}
				onSubmitDraft={onSubmitDraft}
			/>,
		);
		fireEvent.click(document.querySelector("[data-draft-target-trigger]")!);
		fireEvent.click(
			await waitFor(() => {
				const el = document.querySelector("[data-draft-worktree-toggle]");
				if (!el) throw new Error("missing worktree toggle");
				return el;
			}),
		);
		fireEvent.keyDown(document.querySelector("[data-draft-target-popover]")!, { key: "Escape" });
		const textarea = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(textarea, { target: { value: "Start work" } });
		fireEvent.click(document.querySelector("[data-composer-send]")!);
		expect(await screen.findByText("Enter a branch name for the new isolated worktree.")).toBeTruthy();
		expect(onSubmitDraft).not.toHaveBeenCalled();
		expect(textarea.value).toBe("Start work");
	});

	it("avoids unprompted fs.list on home/custom paths and loads custom path files lazily on @ mention", async () => {
		const request = vi.fn(async (_method: string, params: { root: string }) => ({
			paths: params.root === `${HOME}/scratch/demo` ? ["src/app.ts", "README.md"] : ["src/index.ts"],
			truncated: false,
			source: "git" as const,
		}));
		render(
			<DraftThreadView
				nodeName="macbook"
				home={HOME}
				checkouts={[gitCheckout("a", `${HOME}/pika`)]}
				files={{ request } as unknown as NodeFiles}
				providers={PROVIDERS}
				onSubmitDraft={vi.fn(async () => {})}
			/>,
		);

		await waitFor(() => expect(request).toHaveBeenCalledWith("fs.list", { root: `${HOME}/pika` }));
		fireEvent.click(document.querySelector("[data-draft-target-trigger]")!);
		fireEvent.click(
			await waitFor(() => {
				const el = document.querySelector("[data-draft-custom-path-toggle]");
				if (!el) throw new Error("missing custom path toggle");
				return el;
			}),
		);
		const pathInput = await waitFor(() => {
			const el = document.querySelector<HTMLInputElement>("[data-draft-custom-path-input]");
			if (!el) throw new Error("missing custom path input");
			return el;
		});
		fireEvent.change(pathInput, { target: { value: "~/scratch/demo" } });
		fireEvent.keyDown(pathInput, { key: "Enter" });
		await waitFor(() => expect(document.querySelector("[data-draft-target-popover]")).toBeNull());
		await new Promise((r) => setTimeout(r, 20));
		expect(request).not.toHaveBeenCalledWith("fs.list", { root: HOME });
		expect(request).not.toHaveBeenCalledWith("fs.list", { root: `${HOME}/scratch/demo` });

		fireEvent.change(document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!, {
			target: { value: "Inspect @app", selectionStart: 12 },
		});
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
		render(
			<DraftThreadView
				nodeName="macbook"
				home={HOME}
				checkouts={[]}
				files={{ request } as unknown as NodeFiles}
				providers={PROVIDERS}
				onSubmitDraft={vi.fn(async () => {})}
			/>,
		);
		fireEvent.change(document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!, {
			target: { value: "@foo", selectionStart: 4 },
		});
		await new Promise((r) => setTimeout(r, 20));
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
			<DraftThreadView nodeName="macbook" home={HOME} checkouts={[repo]} providers={tierProviders} onSubmitDraft={onSubmitDraft} />,
		);
		fireEvent.click(document.querySelector("[data-model-picker-trigger]")!);
		fireEvent.click(document.querySelector("[data-switch-tier='fast']")!);
		expect(document.querySelector("[data-hud-tier-pill]")?.textContent).toContain("Fast");
		expect(loadModelPreferences().lastServiceTier).toBe("fast");

		fireEvent.change(document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!, { target: { value: "Ship fast tier" } });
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

		const onSecondSubmit = vi.fn(async () => {});
		render(<DraftThreadView nodeName="macbook" home={HOME} checkouts={[repo]} providers={tierProviders} onSubmitDraft={onSecondSubmit} />);
		expect(document.querySelector("[data-hud-tier-pill]")?.textContent).toContain("Fast");
		fireEvent.change(document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!, { target: { value: "Second fast thread" } });
		fireEvent.click(document.querySelector("[data-composer-send]")!);
		await waitFor(() =>
			expect(onSecondSubmit).toHaveBeenCalledWith(expect.objectContaining({ serviceTier: "fast", message: "Second fast thread" })),
		);
		localStorage.clear();
	});
});
