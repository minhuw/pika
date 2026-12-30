import { readFileSync } from "node:fs";
import { act, fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WORKSPACE_TOKENS } from "../src/nodes/chrome/tokens";
import type { NodeView } from "../src/nodes/client";
import type { AgentInfo, TerminalInfo } from "../src/nodes/contract";
import { loadRailPrefs, RAIL_KEY } from "../src/nodes/workspace/AgentRail";
import type { RailNode } from "../src/nodes/workspace/places";
import { gitCheckout, rail, worktree } from "./support/checkouts";
import { makeAgent as baseAgent, DEFAULT_HOME, DEFAULT_REPO, makeNodeView, makeTerminal } from "./support/workspace";
import { RailHarness } from "./support/workspaceMount";

const REPO = gitCheckout("a", DEFAULT_REPO);
const RAIL = rail("mac", [REPO]);
const agent = (id: string, extra: Partial<AgentInfo> = {}) =>
	baseAgent(id, { checkoutId: REPO.id, worktreePath: DEFAULT_REPO, createdAt: 1, ...extra });
const shellTerm = (id: string) =>
	makeTerminal(id, { pid: 1, createdAt: 1, argv: ["zsh"], checkoutId: REPO.id, worktreePath: DEFAULT_REPO });
const node = (id: string, agents: AgentInfo[], ready = true, terminals: TerminalInfo[] = [], host?: string, capabilities?: string[]) =>
	makeNodeView(id, agents, { ready, terminals, ...(host ? { host } : {}), ...(capabilities ? { capabilities } : {}) });
const rowAttrs = (root: ParentNode, sel = "[data-agent-row]") =>
	[...root.querySelectorAll(sel)].map((r) => r.getAttribute("data-agent-row"));
const sectionKeys = (root: ParentNode, section: string) => rowAttrs(root, `[data-rail-section='${section}'] [data-agent-row]`);
const switchView = (root: ParentNode, view: "workspace" | "project" | "machine" | "directory" | "recents") => {
	fireEvent.click(root.querySelector<HTMLElement>("[data-group-by-trigger]")!);
	fireEvent.click(document.querySelector<HTMLElement>(`[data-group-by-menu] [data-group-by-option='${view}']`)!);
};

describe("the agent rail", () => {
	let calls: { agent: string[]; kill: string[]; close: string[]; newThread: number };
	const el = (nodes: NodeView[], opts: { unreadKeys?: ReadonlySet<string>; railNode?: RailNode } = {}) => (
		<RailHarness
			nodes={nodes}
			railNodeOf={() => opts.railNode ?? RAIL}
			home={DEFAULT_HOME}
			{...(opts.unreadKeys ? { unreadKeys: opts.unreadKeys } : {})}
			onAgent={(k) => calls.agent.push(k)}
			canClosePane={(k) => k.endsWith("agent:busy")}
			onClosePane={(k) => calls.close.push(k)}
			onKill={(k) => calls.kill.push(k)}
			onNewThread={() => {
				calls.newThread += 1;
			}}
		/>
	);
	const mount = (nodes: NodeView[], opts: { unreadKeys?: ReadonlySet<string>; railNode?: RailNode } = {}) => {
		const r = render(el(nodes, opts));
		return { ...r, q: <T extends Element = HTMLElement>(sel: string, root: ParentNode = r.container) => root.querySelector<T>(sel) };
	};
	beforeEach(() => {
		localStorage.clear();
		Element.prototype.scrollIntoView = () => {};
		calls = { agent: [], kill: [], close: [], newThread: 0 };
	});
	afterEach(() => {
		localStorage.clear();
		vi.useRealTimers();
	});

	it("defaults to Project view, flattens single-worktree projects cleanly, and shows 2+ worktree sub-rows", () => {
		expect(loadRailPrefs().view).toBe("project");
		const { q, unmount } = mount([node("mac", [agent("a", { runState: "waiting_approval" }), agent("b", { runState: "running" })])]);
		expect([q("[data-rail-header] [data-sidebar-heading]")?.textContent, q("[data-toggle-rail]")]).toEqual(["Agents", null]);
		const newThread = q<HTMLButtonElement>("[data-new-rpc-agent]")!;
		expect(newThread.textContent).toContain("New Agent");
		fireEvent.click(newThread);
		expect([calls.newThread, q("[data-agent-filter]"), q("[data-node]")]).toEqual([1, null, null]);

		const project = q("[data-project]")!;
		expect([q("[data-worktree-card]", project), rowAttrs(project)]).toEqual([null, ["agent:a", "agent:b"]]);
		const rowA = q("[data-agent-row='agent:a']", project)!;
		expect([rowA.className.split(" ").includes("h-7"), rowA.textContent?.includes("main · repo")]).toEqual([true, false]);
		for (const part of ["main · repo", "mac"]) expect(rowA.getAttribute("data-tip")).toContain(part);

		const heading = q("[data-project-heading]", project)!;
		fireEvent.click(heading);
		expect([
			heading.getAttribute("aria-expanded"),
			rowAttrs(project).length,
			q("[data-pane-mark='waiting']", heading) !== null,
			heading.textContent?.includes("2"),
			loadRailPrefs().folded,
		]).toEqual(["false", 0, true, true, [`mac\nrepo:${REPO.repository}`]]);
		unmount();
		localStorage.clear();

		const multiRail = rail("mac", [gitCheckout("a", DEFAULT_REPO, { linked: [worktree("/home/me/repo-feat", "feat/x")] })]);
		const multi = mount(
			[
				node("mac", [
					agent("a", { runState: "running" }),
					agent("b", { runState: "idle", cwd: "/home/me/repo-feat", worktreePath: "/home/me/repo-feat" }),
				]),
			],
			{ railNode: multiRail },
		);
		const cards = [...multi.container.querySelectorAll("[data-worktree-card]")];
		expect([cards.map((c) => c.querySelector("[data-worktree-meta]")?.textContent), rowAttrs(cards[1]!)]).toEqual([
			["main", "feat/x"],
			["agent:b"],
		]);
	});
	it("tracks AgentSession threads exclusively, excludes auxiliary shells and archived agents, and sorts Recents view into non-empty sections", () => {
		const nodes = [
			node(
				"mac",
				[
					agent("ask", {
						runState: "waiting_approval",
						pendingRequests: [{ id: "req-1", method: "confirm", title: "Import session?", message: "Allow import?", createdAt: 1 }],
					}),
					agent("busy", { runState: "running" }),
					agent("idle", { runState: "idle" }),
					agent("arch", { runState: "idle", archived: true }),
				],
				true,
				[shellTerm("shell-1")],
			),
			node("node01", [agent("crash", { runState: "hibernated", exited: { code: 1, signal: null } }), agent("fin", { runState: "idle" })]),
		];
		const { container, q } = mount(nodes, { unreadKeys: new Set(["node01\nagent:fin"]) });
		switchView(container, "recents");
		expect([
			loadRailPrefs().view,
			[...container.querySelectorAll("[data-rail-section]")].map((s) => s.getAttribute("data-rail-section")),
		]).toEqual(["recents", ["needs", "failed", "done", "working", "quiet"]]);
		for (const [sec, key] of [
			["needs", "agent:ask"],
			["failed", "agent:crash"],
			["done", "agent:fin"],
			["working", "agent:busy"],
			["quiet", "agent:idle"],
		] as const) {
			expect(sectionKeys(container, sec)).toEqual([key]);
		}
		const recents = q("[data-section-toggle='quiet']")!;
		expect([recents.getAttribute("aria-expanded"), recents.textContent]).toEqual(["true", "Recents1"]);
		fireEvent.click(recents);
		expect([sectionKeys(container, "quiet"), JSON.parse(localStorage.getItem(RAIL_KEY)!).collapsed]).toEqual([[], ["quiet"]]);
		expect([
			q("[data-agent-row='shell-1']"),
			q("[data-agent-row='agent:arch']"),
			q("[data-terminal='agent:fin'] [aria-label='Unread']") !== null,
			q("[data-node-strip]"),
			q("[data-agent-row='agent:ask'] [data-agent-node-badge='mac']") !== null,
		]).toEqual([null, null, true, null, true]);
		const ask = q("[data-agent-row='agent:ask']")!;
		expect(ask.textContent).not.toContain("main · repo");
		for (const part of ["Import session?", "main · repo", "mac"]) expect(ask.getAttribute("data-tip")).toContain(part);
		expect(q("[data-agent-row='agent:crash']")!.getAttribute("data-tip")).toContain("Exited with code 1");
	});
	it("hides empty Needs you completely and hides the node strip when only 1 online node is connected", () => {
		const { container, q } = mount([node("mac", [agent("busy", { runState: "running" })])]);
		switchView(container, "recents");
		for (const sel of [
			"[data-rail-section='needs']",
			"[data-nothing-needs-you]",
			"[data-rail-section='failed']",
			"[data-rail-section='done']",
			"[data-node-strip]",
		])
			expect(q(sel)).toBeNull();
		for (const txt of ["Nothing needs you", "Needs you", "Quiet"]) expect(container.textContent).not.toContain(txt);
	});
	it("keeps rows in place while the pointer is over the list, and sorts them when it leaves", () => {
		const unread = new Set(["mac\nagent:b"]);
		const { container, rerender, q } = mount([node("mac", [agent("a", { runState: "running" }), agent("b", { runState: "idle" })])], {
			unreadKeys: unread,
		});
		switchView(container, "recents");
		const list = q("[data-rail-list]")!;
		fireEvent.pointerEnter(list);
		rerender(el([node("mac", [agent("a", { runState: "waiting_approval" }), agent("b", { runState: "idle" })])], { unreadKeys: unread }));
		expect(sectionKeys(container, "working")).toEqual(["agent:a"]);
		fireEvent.pointerLeave(list);
		expect([sectionKeys(container, "needs"), sectionKeys(container, "working")]).toEqual([["agent:a"], []]);
	});
	it("keeps an agent that stopped working in Working for two seconds", () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
		const { container, rerender } = mount([node("mac", [agent("a", { runState: "running" })])]);
		switchView(container, "recents");
		rerender(el([node("mac", [agent("a", { runState: "idle" })])], { unreadKeys: new Set(["mac\nagent:a"]) }));
		expect(sectionKeys(container, "working")).toEqual(["agent:a"]);
		act(() => vi.advanceTimersByTime(2_100));
		expect([sectionKeys(container, "working"), sectionKeys(container, "done")]).toEqual([[], ["agent:a"]]);
	});
	it("opens an agent on click, and offers hover menu, close pane, and kill without moving the row", () => {
		const { q } = mount([
			node("mac", [
				agent("busy", { runState: "running" }),
				agent("run2", { runState: "running" }),
				agent("gone", { runState: "hibernated", exited: { code: 0, signal: null } }),
			]),
		]);
		fireEvent.click(q("[data-agent-row='agent:busy']")!);
		const busy = q("[data-terminal='agent:busy']")!;
		fireEvent.click(within(busy).getByRole("button", { name: "Close busy's pane" }));
		fireEvent.click(within(busy).getByRole("button", { name: "Actions for busy" }));
		fireEvent.click(within(document.querySelector("[data-agent-menu]") as HTMLElement).getByRole("menuitem", { name: /Kill/ }));
		fireEvent.click(within(q("[data-terminal='agent:run2']")!).getByRole("button", { name: "Kill run2" }));
		expect([calls.agent, calls.close, calls.kill]).toEqual([
			["mac\nagent:busy"],
			["mac\nagent:busy"],
			["mac\nagent:busy", "mac\nagent:run2"],
		]);
		const gone = q("[data-terminal='agent:gone']")!;
		expect([within(gone).queryByRole("button", { name: /Close/ }), q("[data-status-slot]", gone)!.textContent === "Exited"]).toEqual([
			null,
			false,
		]);
	});
	it("dims a disconnected node's agents and shows actionable node status when the sole node is offline", () => {
		const { container, q } = mount([node("node01", [agent("w", { runState: "running" })], false)]);
		const row = q("[data-agent-row='agent:w']")!;
		expect([
			q("[data-node='node01']")!.getAttribute("data-node-state"),
			row.className.includes("opacity-60"),
			row.getAttribute("data-row-node-state"),
			row.getAttribute("data-tip")?.includes("Offline"),
		]).toEqual(["offline", true, "offline", true]);
		switchView(container, "recents");
		expect(q("[data-node-strip] [data-node='node01']")!.getAttribute("data-node-state")).toBe("offline");
	});
	it("moves focus between rows with the arrow keys and folds sections with left and right", () => {
		const { container, q } = mount([node("mac", [agent("a", { runState: "waiting_approval" }), agent("b", { runState: "running" })])]);
		switchView(container, "recents");
		q("[data-agent-row='agent:a']")!.focus();
		const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
		press("ArrowDown");
		expect(document.activeElement?.getAttribute("data-section-toggle")).toBe("working");
		press("ArrowLeft");
		expect(sectionKeys(container, "working")).toEqual([]);
		press("ArrowRight");
		expect(sectionKeys(container, "working")).toEqual(["agent:b"]);
		press("ArrowRight");
		expect(document.activeElement?.getAttribute("data-agent-row")).toBe("agent:b");
		press("Home");
		expect(document.activeElement?.getAttribute("data-section-toggle")).toBe("needs");
	});
	it("surfaces adaptive project and machine property strips on grouped cards", () => {
		const onlineNode = node("mac", [agent("a", { runState: "running" })], true, [], "mini.local", ["agent", "checkouts", "rtc"]);
		onlineNode.info.connectedAt = Date.now() - 2 * 3_600_000;
		const offlineNode = node("gpu", [], false, [], "100.64.0.14");
		offlineNode.info.lastSeenAt = Date.now() - 3 * 3_600_000;

		const single = mount([onlineNode]);
		const projectCard = single.q("[data-project]")!;
		const projectHeading = single.q("[data-project-heading]", projectCard)!;
		expect([
			projectCard.className.includes("ws-card"),
			single.q("[data-project-properties]", projectCard),
			projectHeading.getAttribute("data-tip")?.includes("~/repo"),
			projectHeading.getAttribute("data-tip")?.includes("main"),
		]).toEqual([true, null, true, true]);
		single.unmount();

		const featRail = rail("mac", [gitCheckout("a", DEFAULT_REPO, { worktrees: [worktree(DEFAULT_REPO, "feat/tree", { isMain: true })] })]);
		const feat = mount([node("mac", [agent("a", { runState: "idle" })])], { railNode: featRail });
		expect(feat.q("[data-project] [data-project-branch]")?.textContent).toBe("feat/tree");
		expect(feat.q("[data-agent-row='agent:a'] [data-pane-mark]")).toBeNull();
		feat.unmount();

		const { container, q } = mount([onlineNode, offlineNode]);
		switchView(container, "machine");
		const macCard = q("[data-machine-group='mac']")!;
		const macHeading = q("[data-node='mac']", macCard)!;
		expect([
			macCard.className.includes("ws-tree-group"),
			q("[data-machine-status-pill='online']", macCard),
			q("[data-machine-properties]", macCard),
			q("[data-running-count='1']", macCard)?.textContent,
			macHeading.getAttribute("data-tip")?.includes("mini.local"),
			macHeading.getAttribute("data-tip")?.includes("1 repo"),
			macHeading.getAttribute("data-tip")?.includes("up "),
		]).toEqual([true, null, null, "1", true, true, true]);
		expect(q("[data-machine-cap='rtc']", macCard)).toBeNull();

		const gpuCard = q("[data-machine-group='gpu']")!;
		const gpuHeading = q("[data-node='gpu']", gpuCard)!;
		expect(gpuCard.textContent?.includes("No active agents")).toBe(false);
		expect(gpuHeading.getAttribute("data-tip")?.includes("100.64.0.14")).toBe(true);
		expect(gpuHeading.getAttribute("data-tip")?.includes("seen ")).toBe(true);
	});

	it("Projects attention filter bell hides idle sessions, shows an empty state when nothing needs attention, and keeps items needing attention visible", () => {
		// 1. Zero attention items -> clicking the bell hides ALL idle/running sessions & project cards and renders empty state.
		const idleOnly = mount([node("mac", [agent("idle-1", { runState: "idle" }), agent("run-1", { runState: "running" })])]);
		expect(rowAttrs(idleOnly.container)).toEqual(["agent:run-1", "agent:idle-1"]);
		const bell1 = idleOnly.q<HTMLButtonElement>("[data-rail-needs-filter]")!;
		expect(bell1.getAttribute("aria-pressed")).toBe("false");
		fireEvent.click(bell1);

		expect(bell1.getAttribute("aria-pressed")).toBe("true");
		expect(bell1.getAttribute("aria-label")).toBe("Show all agents");
		expect(rowAttrs(idleOnly.container)).toEqual([]);
		expect(idleOnly.container.querySelectorAll("[data-project]")).toHaveLength(0);
		expect(idleOnly.q("[data-no-needs-matches]")?.textContent).toContain("No agents need attention");

		// Toggling bell off restores all sessions.
		fireEvent.click(bell1);
		expect(bell1.getAttribute("aria-pressed")).toBe("false");
		expect(rowAttrs(idleOnly.container)).toEqual(["agent:run-1", "agent:idle-1"]);
		expect(idleOnly.q("[data-no-needs-matches]")).toBeNull();
		idleOnly.unmount();

		// 2. Mixed projects (single-worktree, idle-only project, multi-worktree, and cross-node canonical project):
		//    bell hides idle sessions and idle-only projects while keeping waiting & failed sessions visible.
		const repoA = gitCheckout("a", `${DEFAULT_HOME}/alpha`, { repository: "https://github.com/me/alpha" });
		const repoB = gitCheckout("b", `${DEFAULT_HOME}/beta`, { repository: "https://github.com/me/beta" });
		const repoMulti = gitCheckout("c", `${DEFAULT_HOME}/gamma`, {
			repository: "https://github.com/me/gamma",
			linked: [worktree(`${DEFAULT_HOME}/gamma-feat`, "feat/y")],
		});
		const repoShared = gitCheckout("d", `${DEFAULT_HOME}/shared`, { repository: "https://github.com/me/shared" });
		const macRail = rail("mac", [repoA, repoB, repoMulti, repoShared]);
		const linuxRail = rail("linux", [repoShared]);

		const mixedNodes = [
			node("mac", [
				baseAgent("a-wait", {
					checkoutId: repoA.id,
					worktreePath: repoA.path,
					cwd: repoA.path,
					runState: "waiting_approval",
					createdAt: 1,
				}),
				baseAgent("a-idle", { checkoutId: repoA.id, worktreePath: repoA.path, cwd: repoA.path, runState: "idle", createdAt: 2 }),
				baseAgent("b-idle", { checkoutId: repoB.id, worktreePath: repoB.path, cwd: repoB.path, runState: "idle", createdAt: 3 }),
				baseAgent("g-idle", {
					checkoutId: repoMulti.id,
					worktreePath: repoMulti.path,
					cwd: repoMulti.path,
					runState: "idle",
					createdAt: 4,
				}),
				baseAgent("g-fail", {
					checkoutId: repoMulti.id,
					worktreePath: `${DEFAULT_HOME}/gamma-feat`,
					cwd: `${DEFAULT_HOME}/gamma-feat`,
					runState: "hibernated",
					exited: { code: 1, signal: null },
					createdAt: 5,
				}),
				baseAgent("s-mac-idle", {
					checkoutId: repoShared.id,
					worktreePath: repoShared.path,
					cwd: repoShared.path,
					runState: "idle",
					createdAt: 6,
				}),
			]),
			node("linux", [
				baseAgent("s-linux-wait", {
					checkoutId: repoShared.id,
					worktreePath: repoShared.path,
					cwd: repoShared.path,
					runState: "waiting_approval",
					createdAt: 7,
				}),
			]),
		];

		const mixed = render(<RailHarness nodes={mixedNodes} railNodeOf={(id) => (id === "mac" ? macRail : linuxRail)} home={DEFAULT_HOME} />);
		const bell2 = mixed.container.querySelector<HTMLButtonElement>("[data-rail-needs-filter]")!;
		fireEvent.click(bell2);

		expect(mixed.container.querySelector("[data-no-needs-matches]")).toBeNull();
		const visibleRows = rowAttrs(mixed.container);
		expect(visibleRows).toEqual(expect.arrayContaining(["agent:a-wait", "agent:g-fail", "agent:s-linux-wait"]));
		for (const hidden of ["agent:a-idle", "agent:b-idle", "agent:g-idle", "agent:s-mac-idle"]) {
			expect(visibleRows).not.toContain(hidden);
		}
		// Idle-only project beta and idle worktree main of gamma are hidden.
		const projectNames = [...mixed.container.querySelectorAll("[data-project-name]")].map((el) => el.textContent);
		expect(projectNames).not.toContain("beta");
		expect(mixed.container.querySelector(`[data-worktree-card='${repoMulti.path}']`)).toBeNull();
		expect(mixed.container.querySelector(`[data-worktree-card='${DEFAULT_HOME}/gamma-feat']`)).not.toBeNull();
	});
});

describe("the Workspace tokens", () => {
	it("gives the terminal and Monaco the values styles.css sets", () => {
		const css = readFileSync("src/styles.css", "utf8");
		const [light, dark] = [
			css.slice(css.indexOf("@theme {"), css.indexOf('[data-theme="dark"] {')),
			css.slice(css.indexOf('[data-theme="dark"] {'), css.indexOf("@layer base")),
		];
		const val = (block: string, name: string) => block.match(new RegExp(`--color-${name}: (#[0-9a-f]{6});`))?.[1];
		const names = {
			ground: "page",
			chrome: "sidebar",
			line: "line",
			ink: "ink",
			subtle: "subtle",
			accent: "accent",
			focus: "blue-glyph",
		} as const;
		for (const [k, name] of Object.entries(names)) {
			expect([val(light, name), val(dark, name)], name).toEqual([
				WORKSPACE_TOKENS.light[k as keyof typeof names],
				WORKSPACE_TOKENS.dark[k as keyof typeof names],
			]);
		}
	});
});
