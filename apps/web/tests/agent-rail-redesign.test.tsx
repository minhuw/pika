import { fireEvent, render, waitFor } from "@testing-library/react";
import { useMemo } from "react";
import { describe, expect, it, vi } from "vitest";
import type { AttentionItem, AgentInfo } from "../src/nodes/contract";
import type { ChangesSnapshot } from "../src/nodes/changes";
import { deriveDiffStats } from "../src/pages/workspace/useNodeWorkspaceHooks";
import { AgentRail, RAIL_KEY, type RailAgent, agentModelLabel, railAgents, useInbox } from "../src/nodes/workspace/AgentRail";
import { placeKey } from "../src/nodes/workspace/places";
import { gitCheckout, rail, worktree } from "./support/checkouts";
import { DEFAULT_HOME, DEFAULT_REPO, makeAgent, makeNodeView, reply } from "./support/workspace";
import { mountWorkspacePage } from "./support/workspaceMount";

const REPO = gitCheckout("a", DEFAULT_REPO);
const RAIL = rail("mac", [REPO]);
const PLACE = placeKey(REPO.id, DEFAULT_REPO);

function TestRail({
	agents,
	attentionItems,
	onOpenChanges,
	onOpenProjectManager,
	onNewThread,
	onAgent,
	diffStatOf,
	needsOpenSignal,
	needsOpenHandledSignal,
	onNeedsOpenSignalHandled,
	selected,
	railNode = RAIL,
}: {
	agents: AgentInfo[];
	attentionItems?: readonly AttentionItem[];
	onOpenChanges?: (node: string, place: string) => void;
	onOpenProjectManager?: () => void;
	onNewThread?: () => void;
	onAgent?: (key: string) => void;
	diffStatOf?: (agent: RailAgent) => { added?: number; removed?: number; files?: number } | undefined;
	needsOpenSignal?: number;
	needsOpenHandledSignal?: number;
	onNeedsOpenSignalHandled?: (signal: number) => void;
	selected?: string;
	railNode?: typeof RAIL;
}) {
	const nodes = useMemo(() => [makeNodeView("mac", agents)], [agents]);
	const list = useMemo(
		() =>
			railAgents(
				nodes,
				() => PLACE,
				() => "main · repo",
			).map((item): RailAgent => (item.agent.agentId === "code" ? { ...item, diffStat: { added: 48, removed: 17 } } : item)),
		[nodes],
	);
	const map = useMemo(() => new Map(list.map((item) => [item.key, item])), [list]);
	const inbox = useInbox(list, selected, false);
	return (
		<AgentRail
			nodes={nodes}
			agents={map}
			inbox={inbox}
			railNodeOf={() => railNode}
			homeOf={() => DEFAULT_HOME}
			onHover={() => {}}
			onAgent={(key) => onAgent?.(key)}
			onNode={() => {}}
			onPlace={() => {}}
			canClosePane={() => false}
			onClosePane={() => {}}
			onKill={() => {}}
			{...(attentionItems ? { attentionItems } : {})}
			{...(onOpenChanges ? { onOpenChanges } : {})}
			{...(onOpenProjectManager ? { onOpenProjectManager } : {})}
			{...(onNewThread ? { onNewThread } : {})}
			{...(diffStatOf ? { diffStatOf } : {})}
			{...(needsOpenSignal !== undefined ? { needsOpenSignal } : {})}
			{...(needsOpenHandledSignal !== undefined ? { needsOpenHandledSignal } : {})}
			{...(onNeedsOpenSignalHandled ? { onNeedsOpenSignalHandled } : {})}
			{...(selected ? { selected } : {})}
		/>
	);
}

const cloudAttention = (itemId: string, title: string): AttentionItem =>
	({
		id: itemId,
		itemId,
		kind: "bot_question",
		source: "pika",
		state: "open",
		priority: "normal",
		attentionSeq: 1,
		projRev: 1,
		title,
		createdAt: 1_000,
		updatedAt: 1_000,
	}) as AttentionItem;

describe("the redesigned agent rail", () => {
	it("merges the group-by switcher and all header controls into one compact line", () => {
		const onOpenProjectManager = vi.fn();
		const onNewThread = vi.fn();
		const { container } = render(
			<TestRail
				agents={[makeAgent("run", { runState: "running", checkoutId: REPO.id, worktreePath: DEFAULT_REPO })]}
				onOpenProjectManager={onOpenProjectManager}
				onNewThread={onNewThread}
			/>,
		);
		const bar = container.querySelector<HTMLElement>("[data-group-by-bar]")!;
		expect(bar).not.toBeNull();
		for (const sel of [
			"[data-group-by-trigger]",
			"[data-rail-needs-filter]",
			"[data-open-project-manager]",
			"[data-new-rpc-agent]",
			"[data-rail-menu]",
			"[data-rail-add]",
		]) {
			expect(bar.querySelector(sel), sel).not.toBeNull();
		}
		expect([...container.querySelectorAll("button")].some((button) => button.textContent?.includes("Manage projects"))).toBe(false);
		expect(container.textContent).not.toContain("Manage projects");
		fireEvent.click(bar.querySelector("[data-open-project-manager]")!);
		expect(onOpenProjectManager).toHaveBeenCalledTimes(1);
		fireEvent.click(bar.querySelector("[data-new-rpc-agent]")!);
		expect(onNewThread).toHaveBeenCalledTimes(1);
	});

	it("lays a row out left-aligned in two lines with a non-overlapping, non-nested Changes chip", () => {
		const onAgent = vi.fn();
		const onOpenChanges = vi.fn();
		const { container } = render(
			<TestRail
				agents={[
					makeAgent("code", {
						name: "Polish sidebar",
						model: "claude-sonnet-5-5",
						thinking: "high",
						runState: "running",
						checkoutId: REPO.id,
						worktreePath: DEFAULT_REPO,
					}),
				]}
				onAgent={onAgent}
				onOpenChanges={onOpenChanges}
				diffStatOf={() => ({ added: 12345, removed: 6789 })}
			/>,
		);
		const row = container.querySelector<HTMLElement>("[data-agent-row='agent:code']")!;
		expect(row).not.toBeNull();
		expect(row.className.split(" ")).toEqual(expect.arrayContaining(["flex", "flex-col"]));
		const rowButton = row.querySelector<HTMLElement>("[data-sidebar-row]")!;
		expect(rowButton.className.split(" ")).toEqual(expect.arrayContaining(["w-full", "min-w-0", "items-center"]));
		expect(rowButton.className.split(" ")).not.toContain("flex-col");
		const meta = row.querySelector<HTMLElement>("[data-agent-row-meta]")!;
		expect(meta.className.split(" ")).toEqual(expect.arrayContaining(["flex", "min-w-0", "items-center", "justify-between", "gap-2"]));
		expect(meta.className).not.toContain("pr-[68px]");
		expect(row.querySelector("[data-agent-model]")?.textContent).toBe("Claude Sonnet 5.5");
		expect(row.textContent).not.toContain("High");
		const stat = row.querySelector<HTMLElement>("[data-agent-diff-stat]")!;
		expect(stat.textContent).toBe("+12345-6789");
		expect([stat.querySelector(".text-green")?.textContent, stat.querySelector(".text-red")?.textContent]).toEqual(["+12345", "-6789"]);
		expect(stat.className.split(" ")).toContain("shrink-0");
		expect(stat.className).not.toContain("absolute");
		expect(stat.closest("[data-agent-row-meta]")).toBe(meta);
		expect(stat.closest("[data-sidebar-row]")).toBeNull();
		expect(row.querySelector("button button")).toBeNull();
		expect(document.querySelector("button button")).toBeNull();
		fireEvent.click(stat);
		expect(onOpenChanges).toHaveBeenCalledWith("mac", PLACE);
		expect(onAgent).not.toHaveBeenCalled();
		fireEvent.click(row);
		expect(onAgent).toHaveBeenCalledWith("mac\nagent:code");
	});

	it("falls back to a clickable N files Changes chip when only git.status file count is known", () => {
		const onOpenChanges = vi.fn();
		const { container, rerender } = render(
			<TestRail
				agents={[
					makeAgent("files", {
						name: "Check files",
						runState: "running",
						checkoutId: REPO.id,
						worktreePath: DEFAULT_REPO,
					}),
				]}
				diffStatOf={() => ({ files: 3 })}
				onOpenChanges={onOpenChanges}
			/>,
		);
		const stat = container.querySelector<HTMLElement>("[data-agent-row='agent:files'] [data-agent-diff-stat]")!;
		expect([stat.textContent, stat.getAttribute("data-diff-kind")]).toEqual(["3 files", "files"]);
		fireEvent.click(stat);
		expect(onOpenChanges).toHaveBeenCalledWith("mac", PLACE);

		rerender(
			<TestRail
				agents={[
					makeAgent("files", {
						name: "Check files",
						runState: "running",
						checkoutId: REPO.id,
						worktreePath: DEFAULT_REPO,
					}),
				]}
				diffStatOf={() => ({ files: 1 })}
				onOpenChanges={onOpenChanges}
			/>,
		);
		expect(container.querySelector("[data-agent-diff-stat]")?.textContent).toBe("1 file");
	});

	it("shows the model name without reasoning effort and a clickable diff summary that opens Changes", () => {
		const onAgent = vi.fn();
		const onOpenChanges = vi.fn();
		const { container } = render(
			<TestRail
				agents={[
					makeAgent("code", {
						name: "Polish sidebar",
						model: "claude-sonnet-5-5",
						thinking: "high",
						runState: "running",
						checkoutId: REPO.id,
						worktreePath: DEFAULT_REPO,
					}),
				]}
				onAgent={onAgent}
				onOpenChanges={onOpenChanges}
			/>,
		);
		const row = container.querySelector<HTMLElement>("[data-agent-row='agent:code']")!;
		expect(row.querySelector("[data-agent-model]")?.textContent).toBe("Claude Sonnet 5.5");
		const stat = row.querySelector<HTMLElement>("[data-agent-diff-stat]")!;
		expect(stat.textContent).toBe("+48-17");
		fireEvent.click(stat);
		expect(onOpenChanges).toHaveBeenCalledWith("mac", PLACE);
		expect(onAgent).not.toHaveBeenCalled();
		fireEvent.click(row);
		expect(onAgent).toHaveBeenCalledWith("mac\nagent:code");
	});

	it("keeps offline rows readable without opacity stacking", () => {
		const node = makeNodeView(
			"mac",
			[
				makeAgent("gone", {
					name: "Offline work",
					model: "claude-sonnet-5-5",
					runState: "running",
					checkoutId: REPO.id,
					worktreePath: DEFAULT_REPO,
				}),
			],
			{ ready: false },
		);
		const agents = railAgents(
			[node],
			() => PLACE,
			() => "main · repo",
		);
		const map = new Map(agents.map((item) => [item.key, item]));
		const { container } = render(
			<AgentRail
				nodes={[node]}
				agents={map}
				inbox={{
					placements: new Map([[agents[0]!.key, { section: "working", since: 1, changedAt: 1, stale: false, held: false }]]),
					layout: { needs: [], failed: [], done: [], working: [agents[0]!.key], quiet: [] },
					now: 1,
				}}
				railNodeOf={() => RAIL}
				homeOf={() => DEFAULT_HOME}
				onHover={() => {}}
				onAgent={() => {}}
				onNode={() => {}}
				onPlace={() => {}}
				canClosePane={() => false}
				onClosePane={() => {}}
				onKill={() => {}}
			/>,
		);
		const row = container.querySelector<HTMLElement>("[data-agent-row='agent:gone']")!;
		expect(row.getAttribute("data-row-node-state")).toBe("offline");
		expect(row.className).not.toContain("opacity-60");
		expect(row.querySelector("[data-agent-label]")?.className).not.toContain("opacity-");
	});

	it("renders a borderless single-letter project tile next to the project name and metadata", () => {
		const featRail = rail("mac", [gitCheckout("a", DEFAULT_REPO, { linked: [worktree(`${DEFAULT_REPO}-feat`, "feat/tree")] })]);
		const { container } = render(
			<TestRail
				agents={[makeAgent("run", { runState: "running", checkoutId: REPO.id, worktreePath: DEFAULT_REPO })]}
				railNode={featRail}
			/>,
		);
		const tile = container.querySelector<HTMLElement>("[data-project-tile]")!;
		expect(tile.textContent).toBe("R");
		expect(tile.className).toContain("bg-page");
		expect(tile.className).not.toMatch(/\bborder/);
		expect(container.querySelector("[data-project-name]")?.textContent).toBe("repo");
	});

	it("shows a calm empty panel when the bell opens with nothing waiting", () => {
		const { container } = render(
			<TestRail agents={[makeAgent("run", { runState: "running", checkoutId: REPO.id, worktreePath: DEFAULT_REPO })]} />,
		);
		const bell = container.querySelector<HTMLButtonElement>("[data-rail-needs-filter]")!;
		expect(bell.getAttribute("aria-pressed")).toBe("false");
		fireEvent.click(bell);
		expect(bell.getAttribute("aria-pressed")).toBe("true");
		const empty = container.querySelector("[data-needs-empty]")!;
		expect(empty.textContent).toBe("Nothing needs you");
		expect(container.querySelector("[data-pinned-needs-you]")).toBeNull();
		fireEvent.click(bell);
		expect(container.querySelector("[data-needs-empty]")).toBeNull();
	});

	it("reveals Needs you from an explicit signal even when re-closed or cloud-only", () => {
		const waiting = () =>
			makeAgent("wait", {
				name: "Waiter",
				runState: "waiting_approval",
				checkoutId: REPO.id,
				worktreePath: DEFAULT_REPO,
			});
		const selected = "mac\nagent:wait";
		const { container, rerender } = render(<TestRail agents={[waiting()]} selected={selected} needsOpenSignal={0} />);
		const bell = container.querySelector<HTMLButtonElement>("[data-rail-needs-filter]")!;
		expect(container.querySelector("[data-pinned-needs-you]")).toBeNull();
		fireEvent.click(bell);
		expect(container.querySelector("[data-pinned-needs-you]")).not.toBeNull();
		fireEvent.click(bell);
		expect(container.querySelector("[data-pinned-needs-you]")).toBeNull();
		rerender(<TestRail agents={[waiting()]} selected={selected} needsOpenSignal={1} />);
		expect(container.querySelector("[data-pinned-needs-you]")).not.toBeNull();
		expect(container.querySelector("[data-pinned-needs-row='agent:wait']")).not.toBeNull();

		rerender(<TestRail agents={[]} attentionItems={[cloudAttention("att_cloud", "Cloud question")]} needsOpenSignal={2} />);
		expect(container.querySelector("[data-pinned-needs-you]")).not.toBeNull();
		expect(container.querySelector("[data-pinned-attention-row='att_cloud']")).not.toBeNull();
	});

	it("keeps Quiet collapsed by default even when a quiet agent is selected", () => {
		const idle = makeAgent("idle", {
			name: "Old thread",
			runState: "idle",
			checkoutId: REPO.id,
			worktreePath: DEFAULT_REPO,
		});
		const { container } = render(<TestRail agents={[idle]} selected="mac\nagent:idle" />);
		const trigger = container.querySelector<HTMLElement>("[data-quiet-toggle]")!;
		expect(trigger.textContent).toContain("Quiet (1)");
		expect(trigger.getAttribute("aria-expanded")).toBe("false");
		expect(container.querySelector("[data-agent-row='agent:idle']")?.closest("[hidden]")).not.toBeNull();
	});

	it("scrolls the rail to the top when the bell or an explicit signal opens Needs you", () => {
		const agents = Array.from({ length: 10 }, (_, i) =>
			makeAgent(`wait-${i}`, {
				runState: "waiting_approval",
				checkoutId: REPO.id,
				worktreePath: DEFAULT_REPO,
			}),
		);
		const { container, rerender } = render(<TestRail agents={agents} />);
		const list = container.querySelector<HTMLElement>("[data-rail-list]")!;
		const bell = container.querySelector<HTMLButtonElement>("[data-rail-needs-filter]")!;
		list.scrollTop = 1120;
		fireEvent.click(bell);
		expect(list.scrollTop).toBe(0);
		expect(container.querySelector("[data-pinned-needs-you]")).not.toBeNull();
		fireEvent.click(bell);
		list.scrollTop = 1120;
		rerender(<TestRail agents={agents} needsOpenSignal={1} />);
		expect(list.scrollTop).toBe(0);
		expect(container.querySelector("[data-pinned-needs-you]")).not.toBeNull();
	});

	it("does not replay a handled Needs you signal after the rail remounts", () => {
		const onHandled = vi.fn();
		const waiting = makeAgent("wait", {
			name: "Waiter",
			runState: "waiting_approval",
			checkoutId: REPO.id,
			worktreePath: DEFAULT_REPO,
		});
		const first = render(
			<TestRail agents={[waiting]} needsOpenSignal={1} needsOpenHandledSignal={0} onNeedsOpenSignalHandled={onHandled} />,
		);
		expect(first.container.querySelector("[data-pinned-needs-you]")).not.toBeNull();
		expect(onHandled).toHaveBeenCalledWith(1);
		first.unmount();

		const remounted = render(<TestRail agents={[waiting]} needsOpenSignal={1} needsOpenHandledSignal={1} />);
		expect(remounted.container.querySelector("[data-pinned-needs-you]")).toBeNull();
	});

	it("shows Nothing needs you when the bell opens empty in Recents", () => {
		localStorage.setItem(RAIL_KEY, JSON.stringify({ view: "recents" }));
		try {
			const { container } = render(
				<TestRail agents={[makeAgent("run", { runState: "running", checkoutId: REPO.id, worktreePath: DEFAULT_REPO })]} />,
			);
			const bell = container.querySelector<HTMLButtonElement>("[data-rail-needs-filter]")!;
			expect(bell.getAttribute("aria-pressed")).toBe("false");
			fireEvent.click(bell);
			expect(bell.getAttribute("aria-pressed")).toBe("true");
			expect(container.querySelector("[data-needs-empty]")?.textContent).toBe("Nothing needs you");
		} finally {
			localStorage.removeItem(RAIL_KEY);
		}
	});

	it("formats model ids into calm display names and hides effort suffixes", () => {
		expect(agentModelLabel("claude-sonnet-5-5")).toBe("Claude Sonnet 5.5");
		expect(agentModelLabel("claude-sonnet-5-5:high")).toBe("Claude Sonnet 5.5");
		expect(agentModelLabel("claude-sonnet-5-5-high")).toBe("Claude Sonnet 5.5");
		expect(agentModelLabel("claude-sonnet-5-5 (xhigh)")).toBe("Claude Sonnet 5.5");
		expect(agentModelLabel("openai/gpt-6.2-astra")).toBe("GPT 6.2 Astra");
		expect(agentModelLabel("")).toBeUndefined();
	});
});

describe("deriveDiffStats", () => {
	const diffTab = (path: string, mode: "worktree" | "staged" | "untracked", original: string, modified: string) =>
		({
			kind: "diff",
			key: `diff:${mode}:${path}`,
			path,
			name: path.split("/").at(-1) ?? path,
			mode,
			status: "ready",
			original,
			modified,
			labels: ["before", "after"],
			tabIncarnation: 1,
		}) as const;
	const ready = (
		groups: Partial<
			Record<
				"conflicts" | "unstaged" | "staged" | "untracked",
				Array<{
					path: string;
					group: "conflicts" | "unstaged" | "staged" | "untracked";
					code: string;
					relative: string;
					submodule: boolean;
				}>
			>
		>,
		count: number,
	): ChangesSnapshot => ({
		status: "ready",
		top: "/repo",
		branch: "main",
		groups: { conflicts: [], unstaged: [], staged: [], untracked: [], ...groups },
		count,
		truncated: false,
	});

	it("sums line additions and deletions when every changed file has a ready diff", () => {
		const view = ready({ unstaged: [{ path: "/repo/a.ts", group: "unstaged", code: "M", relative: "a.ts", submodule: false }] }, 1);
		const derived = deriveDiffStats(view, [
			diffTab("/repo/a.ts", "worktree", "one\ntwo\nthree", "one\nchanged\nthree"),
		] as unknown as Parameters<typeof deriveDiffStats>[1]);
		expect(derived.worktree).toEqual({ added: 1, removed: 1, files: 1 });
		expect(derived.byPath.get("/repo/a.ts")).toEqual({ insertions: 1, deletions: 1 });
	});

	it("falls back to the git.status file count when diffs are closed, partial, or conflicted", () => {
		const view = ready(
			{
				unstaged: [{ path: "/repo/a.ts", group: "unstaged", code: "M", relative: "a.ts", submodule: false }],
				staged: [{ path: "/repo/a.ts", group: "staged", code: "M", relative: "a.ts", submodule: false }],
			},
			2,
		);
		expect(deriveDiffStats(view, []).worktree).toEqual({ files: 2 });
		expect(
			deriveDiffStats(view, [diffTab("/repo/a.ts", "worktree", "a", "b")] as unknown as Parameters<typeof deriveDiffStats>[1]).worktree,
		).toEqual({ files: 2 });
		const conflicted = ready({ conflicts: [{ path: "/repo/a.ts", group: "conflicts", code: "U", relative: "a.ts", submodule: false }] }, 1);
		expect(
			deriveDiffStats(conflicted, [diffTab("/repo/a.ts", "worktree", "a", "b")] as unknown as Parameters<typeof deriveDiffStats>[1])
				.worktree,
		).toEqual({ files: 1 });
	});
});

describe("workspace wired Changes chip", () => {
	it("derives the active worktree's git.status file count and jumps to Changes on click", async () => {
		const repo = gitCheckout("a", `${DEFAULT_HOME}/repo`);
		const here = makeAgent("here", {
			name: "Worktree agent",
			runState: "running",
			cwd: repo.path,
			checkoutId: repo.id,
			worktreePath: repo.path,
		});
		const page = await mountWorkspacePage({
			nodeId: "n1",
			nodeName: "mac",
			agents: [here],
			initialPath: "/workspace/n1/agent:here",
			onMessage: (msg, node) => {
				if (msg.type !== "git.status" || !("id" in msg)) return undefined;
				return (
					reply(node, msg.id, {
						top: repo.path,
						branch: "main",
						entries: [
							{ path: "src/a.ts", x: ".", y: "M" },
							{ path: "src/b.ts", x: ".", y: "M" },
						],
						truncated: false,
					}),
					true
				);
			},
		});
		try {
			await waitFor(() => expect(document.querySelector("[data-agent-row='agent:here'] [data-agent-diff-stat]")).not.toBeNull());
			const stat = document.querySelector<HTMLElement>("[data-agent-row='agent:here'] [data-agent-diff-stat]")!;
			expect([stat.textContent, stat.getAttribute("data-diff-kind")]).toEqual(["2 files", "files"]);
			fireEvent.click(stat);
			await waitFor(() => expect(document.querySelector("[data-file-panel]")).not.toBeNull());
			await waitFor(() => expect(document.querySelector("[data-changes]")).not.toBeNull());
			expect(document.querySelector("[data-activity='changes']")?.getAttribute("data-active")).toBe("true");
		} finally {
			page.view.unmount();
			page.client.dispose();
		}
	});

	it("binds fetched git stats and Changes navigation strictly to each agent worktree", async () => {
		const repo = gitCheckout("a", `${DEFAULT_HOME}/repo`);
		const featPath = `${DEFAULT_HOME}/repo-feat`;
		const deed = gitCheckout("a", repo.path, { linked: [worktree(featPath, "feat/tree")] });
		const mainAgent = makeAgent("main", {
			name: "Main work",
			runState: "running",
			cwd: repo.path,
			checkoutId: deed.id,
			worktreePath: repo.path,
		});
		const featAgent = makeAgent("feat", {
			name: "Feature work",
			runState: "running",
			cwd: featPath,
			checkoutId: deed.id,
			worktreePath: featPath,
		});
		const statusRoots: string[] = [];
		const page = await mountWorkspacePage({
			nodeId: "n1",
			nodeName: "mac",
			checkouts: [deed],
			agents: [mainAgent, featAgent],
			initialPath: "/workspace/n1/agent:main",
			onMessage: (msg, node) => {
				if (msg.type !== "git.status" || !("id" in msg)) return undefined;
				const root = (msg as { root: string }).root;
				statusRoots.push(root);
				const top = root.startsWith(featPath) ? featPath : repo.path;
				const entries =
					top === featPath
						? [{ path: "src/feat.ts", x: ".", y: "M" }]
						: [
								{ path: "src/a.ts", x: ".", y: "M" },
								{ path: "src/b.ts", x: ".", y: "M" },
							];
				return (reply(node, msg.id, { top, branch: "main", entries, truncated: false }), true);
			},
		});
		try {
			await waitFor(() => expect(document.querySelector("[data-agent-row='agent:main'] [data-agent-diff-stat]")).not.toBeNull());
			expect(document.querySelector("[data-agent-row='agent:main'] [data-agent-diff-stat]")?.textContent).toBe("2 files");
			expect(document.querySelector("[data-agent-row='agent:feat'] [data-agent-diff-stat]")).toBeNull();

			// Open Changes then point the file root at the other worktree while agent main stays active.
			fireEvent.click(document.querySelector("[data-agent-row='agent:main'] [data-agent-diff-stat]")!);
			await waitFor(() => expect(document.querySelector("[data-file-panel]")).not.toBeNull());
			fireEvent.click(document.querySelector("[data-activity='files']")!);
			fireEvent.click(document.querySelector("[data-file-root]")!);
			fireEvent.click(document.querySelector(`[data-root-menu] [data-menu-item='root:${featPath}']`)!);
			await waitFor(() => expect(statusRoots.some((root) => root === featPath)).toBe(true));

			// Back in Agents: only the feature worktree's agent wears its stats, never main.
			fireEvent.click(document.querySelector("[data-mode-switcher-trigger]")!);
			fireEvent.click(document.querySelector("[data-major-mode='agent']")!);
			await waitFor(() => expect(document.querySelector("[data-agent-row='agent:feat'] [data-agent-diff-stat]")).not.toBeNull());
			expect(document.querySelector("[data-agent-row='agent:feat'] [data-agent-diff-stat]")?.textContent).toBe("1 file");
			expect(document.querySelector("[data-agent-row='agent:main'] [data-agent-diff-stat]")).toBeNull();

			// Its chip selects that agent and opens Changes at its exact worktree.
			fireEvent.click(document.querySelector("[data-agent-row='agent:feat'] [data-agent-diff-stat]")!);
			await waitFor(() => expect(document.querySelector("[data-file-panel]")).not.toBeNull());
			await waitFor(() =>
				expect(document.querySelector("[data-location-path]")?.getAttribute("data-location-path")).toBe("/workspace/n1/agent:feat"),
			);
			await waitFor(() => expect(document.querySelector("[data-changes]")).not.toBeNull());
			fireEvent.click(document.querySelector("[data-activity='files']")!);
			await waitFor(() => expect(document.querySelector("[data-file-root]")?.getAttribute("data-file-root")).toBe(featPath));
		} finally {
			page.view.unmount();
			page.client.dispose();
		}
	});
});
