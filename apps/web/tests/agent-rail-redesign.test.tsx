import { fireEvent, render, waitFor, within } from "@testing-library/react";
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

	it("lays a compact C1 row out as one Pressable with a 24px face, title, and a single ⋯ menu carrying Open Changes", () => {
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
		expect(row.className).not.toContain("flex-col");
		const rowButton = row.querySelector<HTMLElement>("[data-sidebar-row]")!;
		expect(rowButton.className.split(" ")).toEqual(expect.arrayContaining(["ws-nav-row", "items-center", "gap-2", "px-2", "py-1"]));
		const face = row.querySelector<HTMLElement>("[data-agent-face]")!;
		expect([face.getAttribute("data-size"), face.className.includes("agent-face")]).toEqual(["24", true]);
		const title = row.querySelector<HTMLElement>("[data-agent-label]")!;
		expect(title.className.split(" ")).toEqual(expect.arrayContaining(["text-ui", "line-clamp-2", "leading-[18px]", "[overflow-wrap:anywhere]"]));
		expect(row.querySelector("[data-agent-row-meta]")).toBeNull();
		expect(row.querySelector("[data-agent-model]")).toBeNull();
		expect(row.querySelector("[data-agent-diff-stat]")).toBeNull();
		expect(row.querySelector("[data-agent-project-tag]")).toBeNull();
		expect(row.querySelector("button button")).toBeNull();
		expect(document.querySelector("button button")).toBeNull();
		expect(row.querySelectorAll("[data-row-actions] button").length).toBe(1);
		const menuButton = row.querySelector<HTMLButtonElement>("[data-row-actions] button")!;
		expect(menuButton.className).toContain("size-6");
		fireEvent.click(menuButton);
		const menu = document.querySelector("[data-agent-menu]") as HTMLElement;
		expect(menu).not.toBeNull();
		fireEvent.click(within(menu).getByRole("menuitem", { name: "Open Changes" }));
		expect(onOpenChanges).toHaveBeenCalledWith("mac", PLACE);
		expect(onAgent).not.toHaveBeenCalled();
		fireEvent.click(row);
		expect(onAgent).toHaveBeenCalledWith("mac\nagent:code");
	});

	it("offers Open Changes for a worktree with only a git.status file count", () => {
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
		const row = container.querySelector<HTMLElement>("[data-agent-row='agent:files']")!;
		expect(row.querySelector("[data-agent-diff-stat]")).toBeNull();
		fireEvent.click(row.querySelector("[data-row-actions] button")!);
		const menu = document.querySelector("[data-agent-menu]") as HTMLElement;
		fireEvent.click(within(menu).getByRole("menuitem", { name: "Open Changes" }));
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
		expect(container.querySelector("[data-agent-diff-stat]")).toBeNull();
		fireEvent.click(container.querySelector("[data-agent-row='agent:files'] [data-row-actions] button")!);
		expect(document.querySelector("[data-menu-item='open-changes']")).not.toBeNull();
	});

	it("leaves the model off the compact row and opens Changes from the ⋯ menu", () => {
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
		expect(row.textContent).not.toContain("Claude Sonnet 5.5");
		expect(row.textContent).not.toContain("High");
		fireEvent.click(row.querySelector("[data-row-actions] button")!);
		fireEvent.click(within(document.querySelector("[data-agent-menu]") as HTMLElement).getByRole("menuitem", { name: "Open Changes" }));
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

const openRowMenu = (rowId: string) => {
	const button = document.querySelector<HTMLButtonElement>(`[data-agent-row='${rowId}'] [data-row-actions] button`);
	if (!button) return false;
	fireEvent.click(button);
	return document.querySelector("[data-agent-menu]") !== null;
};

const expectOpenChanges = async (rowId: string, present: boolean) => {
	await waitFor(() => {
		const row = document.querySelector(`[data-agent-row='${rowId}']`);
		if (!row) throw new Error(`no row ${rowId}`);
		expect(row.hasAttribute("data-agent-has-changes")).toBe(present);
	});
};

const openChangesMenuFor = async (rowId: string) => {
	await waitFor(() => expect(document.querySelector(`[data-agent-row='${rowId}'][data-agent-has-changes]`)).not.toBeNull());
	if (!openRowMenu(rowId)) throw new Error(`no menu for ${rowId}`);
	const item = document.querySelector("[data-menu-item='open-changes']");
	if (!item) throw new Error(`open-changes not ready for ${rowId}`);
	fireEvent.click(item);
};

describe("workspace wired Changes chip", () => {
	it("derives the active worktree's git.status file count and jumps to Changes from the ⋯ menu", async () => {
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
			await waitFor(() => expect(document.querySelector("[data-agent-row='agent:here']")).not.toBeNull());
			await openChangesMenuFor("agent:here");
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
			await waitFor(() => expect(document.querySelector("[data-agent-row='agent:main']")).not.toBeNull());
			await expectOpenChanges("agent:main", true);
			await expectOpenChanges("agent:feat", false);

			// Open Changes from main's ⋯ menu, then point the file root at the other worktree while agent main stays active.
			await openChangesMenuFor("agent:main");
			await waitFor(() => expect(document.querySelector("[data-file-panel]")).not.toBeNull());
			fireEvent.click(document.querySelector("[data-activity='files']")!);
			fireEvent.click(document.querySelector("[data-file-root]")!);
			fireEvent.click(document.querySelector(`[data-root-menu] [data-menu-item='root:${featPath}']`)!);
			await waitFor(() => expect(statusRoots.some((root) => root === featPath)).toBe(true));

			// Back in Agents: only the feature worktree's agent offers its stats, never main.
			fireEvent.click(document.querySelector("[data-mode-switcher-trigger]")!);
			fireEvent.click(document.querySelector("[data-major-mode='agent']")!);
			await waitFor(() => expect(document.querySelector("[data-agent-row='agent:feat']")).not.toBeNull());
			await expectOpenChanges("agent:feat", true);
			await expectOpenChanges("agent:main", false);

			// Open Changes selects that agent and opens Changes at its exact worktree.
			await openChangesMenuFor("agent:feat");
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
