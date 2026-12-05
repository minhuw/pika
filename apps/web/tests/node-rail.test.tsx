import { act, fireEvent, render, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { useMemo, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeView } from "../src/nodes/client";
import type { AgentInfo, TerminalInfo } from "../src/nodes/contract";
import { WORKSPACE_TOKENS } from "../src/nodes/chrome/tokens";
import { AgentRail, loadRailPrefs, RAIL_KEY, railAgents, useInbox } from "../src/nodes/workspace/AgentRail";
import { placeOfTerminal, placeWords, type RailNode } from "../src/nodes/workspace/places";
import { gitCheckout, rail, worktree } from "./support/checkouts";

const REPO = gitCheckout("a", "/home/me/repo");
const RAIL = rail("mac", [REPO]);

const makeAgent = (id: string, extra: Partial<AgentInfo> = {}): AgentInfo => ({
	agentId: id,
	sessionId: `sess-${id}`,
	rootSessionId: `sess-${id}`,
	name: id,
	cwd: "/home/me/repo",
	runState: "idle",
	archived: false,
	pinned: false,
	generation: 1,
	leafId: null,
	checkoutId: REPO.id,
	worktreePath: "/home/me/repo",
	pendingRequests: [],
	createdAt: 1,
	...extra,
});

const shellTerm = (id: string): TerminalInfo => ({
	terminalId: id,
	title: id,
	cwd: "/home/me/repo",
	cols: 80,
	rows: 24,
	pid: 1,
	createdAt: 1,
	argv: ["zsh"],
	checkoutId: REPO.id,
	worktreePath: "/home/me/repo",
});

const node = (id: string, agents: AgentInfo[], ready = true, terminals: TerminalInfo[] = []): NodeView =>
	({
		info: { id, name: id, online: ready },
		pin: { node: id, fingerprint: "f", publicKey: "k", name: id, pinnedAt: 0 },
		link: ready ? { kind: "ready", welcome: { home: "/home/me" } } : { kind: "idle" },
		terminals,
		agents,
		listed: ready,
		agentsListed: ready,
		epoch: 1,
	}) as unknown as NodeView;

interface Calls {
	agent: string[];
	kill: string[];
	close: string[];
	newThread: number;
}

function Harness({
	nodes,
	calls,
	selected,
	unreadKeys,
	railNode = RAIL,
	darwinDesktop = false,
}: {
	nodes: NodeView[];
	calls: Calls;
	selected?: string;
	unreadKeys?: ReadonlySet<string>;
	railNode?: RailNode;
	darwinDesktop?: boolean;
}) {
	const [hovering, setHovering] = useState(false);
	const agents = useMemo(
		() =>
			railAgents(
				nodes,
				(_node, item) => placeOfTerminal(railNode.places, item),
				(_node, place) => placeWords(railNode.places.get(place)),
			).map((item) => (unreadKeys?.has(item.key) ? { ...item, unread: true } : item)),
		[nodes, unreadKeys, railNode],
	);
	const map = useMemo(() => new Map(agents.map((agent) => [agent.key, agent])), [agents]);
	const inbox = useInbox(agents, selected, hovering);
	return (
		<div data-workspace="">
			<AgentRail
				nodes={nodes}
				agents={map}
				inbox={inbox}
				darwinDesktop={darwinDesktop}
				{...(selected ? { selected } : {})}
				railNodeOf={() => railNode}
				homeOf={() => "/home/me"}
				onHover={setHovering}
				onAgent={(key) => calls.agent.push(key)}
				onNode={() => {}}
				onPlace={() => {}}
				canClosePane={(key) => key.endsWith("agent:busy")}
				onClosePane={(key) => calls.close.push(key)}
				onKill={(key) => calls.kill.push(key)}
				onNewThread={() => {
					calls.newThread += 1;
				}}
			/>
		</div>
	);
}

const sectionKeys = (container: HTMLElement, section: string) =>
	[...container.querySelectorAll(`[data-rail-section='${section}'] [data-agent-row]`)].map((row) => row.getAttribute("data-agent-row"));

/** Switches the rail grouping view via the header `⋯` menu. */
function switchView(container: HTMLElement, view: "workspace" | "project" | "machine" | "directory" | "recents") {
	fireEvent.click(container.querySelector<HTMLElement>("[data-rail-menu]")!);
	const menu = document.querySelector<HTMLElement>("[data-rail-options-menu]")!;
	fireEvent.click(menu.querySelector<HTMLElement>(`[data-menu-item='view-${view}']`)!);
}

describe("the agent rail", () => {
	let calls: Calls;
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
		const nodes = [node("mac", [makeAgent("a", { runState: "waiting_approval" }), makeAgent("b", { runState: "running" })])];
		const { container, unmount } = render(<Harness nodes={nodes} calls={calls} darwinDesktop />);

		// Aligned 40 px macOS drag header with left traffic-light clearance and clean New thread action row.
		const header = container.querySelector<HTMLElement>("[data-rail-header]")!;
		expect(header.className).toContain("h-10");
		expect(header.className).toContain("pl-7");
		expect(header.hasAttribute("data-electron-drag")).toBe(true);
		const newThread = container.querySelector<HTMLButtonElement>("[data-new-rpc-agent]")!;
		expect(newThread.textContent).toContain("New thread");
		fireEvent.click(newThread);
		expect(calls.newThread).toBe(1);

		// Filter hidden by default; single online node hides lonely node header.
		expect(container.querySelector("[data-agent-filter]")).toBeNull();
		expect(container.querySelector("[data-node]")).toBeNull();

		// 1-worktree project renders threads directly under [data-project] with no redundant [data-worktree-card].
		const project = container.querySelector<HTMLElement>("[data-project]")!;
		expect(project.querySelector("[data-worktree-card]")).toBeNull();
		expect([...project.querySelectorAll("[data-agent-row]")].map((row) => row.getAttribute("data-agent-row"))).toEqual(["agent:a", "agent:b"]);

		// Single-line compact 28 px thread rows with zero 2nd metadata line repeating branch · project · node.
		const rowA = project.querySelector<HTMLElement>("[data-agent-row='agent:a']")!;
		expect(rowA.className).toContain("h-[28px]");
		expect(rowA.textContent).not.toContain("main · repo");
		expect(rowA.getAttribute("data-tip")).toContain("main · repo");
		expect(rowA.getAttribute("data-tip")).toContain("mac");

		// Collapsing the project shows strongest state dot + count.
		const heading = project.querySelector<HTMLElement>("[data-project-heading]")!;
		fireEvent.click(heading);
		expect(heading.getAttribute("aria-expanded")).toBe("false");
		expect(project.querySelectorAll("[data-agent-row]")).toHaveLength(0);
		expect(heading.querySelector("[data-pane-mark='waiting']")).not.toBeNull();
		expect(heading.textContent).toContain("2");
		expect(loadRailPrefs().folded).toEqual([`mac\nrepo:${REPO.repository}`]);
		unmount();
		localStorage.clear();

		// 2-worktree project renders crisp single-line worktree sub-rows (`main`, `feat/x`).
		const multiRepo = gitCheckout("a", "/home/me/repo", { linked: [worktree("/home/me/repo-feat", "feat/x")] });
		const multiRail = rail("mac", [multiRepo]);
		const multi = render(
			<Harness
				nodes={[
					node("mac", [
						makeAgent("a", { runState: "running" }),
						makeAgent("b", { runState: "idle", cwd: "/home/me/repo-feat", worktreePath: "/home/me/repo-feat" }),
					]),
				]}
				calls={calls}
				railNode={multiRail}
			/>,
		);
		const cards = [...multi.container.querySelectorAll("[data-worktree-card]")];
		expect(cards.map((card) => card.querySelector("[data-worktree-meta]")?.textContent)).toEqual(["main", "feat/x"]);
		expect([...cards[1]!.querySelectorAll("[data-agent-row]")].map((row) => row.getAttribute("data-agent-row"))).toEqual(["agent:b"]);
	});

	it("tracks AgentSession threads exclusively, excludes auxiliary shells and archived agents, and sorts Recents view into non-empty sections", () => {
		const nodes = [
			node(
				"mac",
				[
					makeAgent("ask", {
						runState: "waiting_approval",
						pendingRequests: [{ id: "req-1", method: "confirm", title: "Import session?", message: "Allow import?", createdAt: 1 }],
					}),
					makeAgent("busy", { runState: "running" }),
					makeAgent("idle", { runState: "idle" }),
					makeAgent("arch", { runState: "idle", archived: true }),
				],
				true,
				[shellTerm("shell-1")],
			),
			node("node01", [
				makeAgent("crash", { runState: "hibernated", exited: { code: 1, signal: null } }),
				makeAgent("fin", { runState: "idle" }),
			]),
		];
		const { container } = render(<Harness nodes={nodes} calls={calls} unreadKeys={new Set(["node01\nagent:fin"])} />);
		switchView(container, "recents");
		expect(loadRailPrefs().view).toBe("recents");
		expect([...container.querySelectorAll("[data-rail-section]")].map((item) => item.getAttribute("data-rail-section"))).toEqual(["needs", "failed", "done", "working", "quiet"]);
		expect(sectionKeys(container, "needs")).toEqual(["agent:ask"]);
		expect(sectionKeys(container, "failed")).toEqual(["agent:crash"]);
		expect(sectionKeys(container, "done")).toEqual(["agent:fin"]);
		expect(sectionKeys(container, "working")).toEqual(["agent:busy"]);
		// Recents (previously "Quiet") is expanded by default and cleanly labeled "Recents".
		expect(sectionKeys(container, "quiet")).toEqual(["agent:idle"]);
		const recents = container.querySelector<HTMLElement>("[data-section-toggle='quiet']")!;
		expect(recents.getAttribute("aria-expanded")).toBe("true");
		expect(recents.textContent).toBe("Recents1");
		fireEvent.click(recents);
		expect(sectionKeys(container, "quiet")).toEqual([]);
		expect(JSON.parse(localStorage.getItem(RAIL_KEY)!).collapsed).toEqual(["quiet"]);

		// Auxiliary shell and archived agent are excluded from AgentRail.
		expect(container.querySelector("[data-agent-row='shell-1']")).toBeNull();
		expect(container.querySelector("[data-agent-row='agent:arch']")).toBeNull();

		// Full metadata lives in the tooltip, NOT a 2nd metadata line on the row.
		const ask = container.querySelector<HTMLElement>("[data-agent-row='agent:ask']")!;
		expect(ask.textContent).not.toContain("main · repo");
		expect(ask.getAttribute("data-tip")).toContain("Import session?");
		expect(ask.getAttribute("data-tip")).toContain("main · repo");
		expect(ask.getAttribute("data-tip")).toContain("mac");
		expect(container.querySelector("[data-agent-row='agent:crash']")!.getAttribute("data-tip")).toContain("Exited with code 1");
		expect(container.querySelector("[data-terminal='agent:fin'] [aria-label='Unread']")).not.toBeNull();

		// 2 nodes -> compact node strip is shown.
		expect(container.querySelectorAll("[data-node-strip] [data-node]")).toHaveLength(2);
	});

	it("hides empty Needs you completely and hides the node strip when only 1 online node is connected", () => {
		const { container } = render(<Harness nodes={[node("mac", [makeAgent("busy", { runState: "running" })])]} calls={calls} />);
		switchView(container, "recents");
		expect(container.querySelector("[data-rail-section='needs']")).toBeNull();
		expect(container.querySelector("[data-nothing-needs-you]")).toBeNull();
		expect(container.textContent).not.toContain("Nothing needs you");
		expect(container.textContent).not.toContain("Needs you");
		expect(container.textContent).not.toContain("Quiet");
		expect(container.querySelector("[data-rail-section='failed']")).toBeNull();
		expect(container.querySelector("[data-rail-section='done']")).toBeNull();
		expect(container.querySelector("[data-node-strip]")).toBeNull();
	});

	it("keeps rows in place while the pointer is over the list, and sorts them when it leaves", () => {
		const unread = new Set(["mac\nagent:b"]);
		const first = [node("mac", [makeAgent("a", { runState: "running" }), makeAgent("b", { runState: "idle" })])];
		const { container, rerender } = render(<Harness nodes={first} calls={calls} unreadKeys={unread} />);
		switchView(container, "recents");
		const list = container.querySelector<HTMLElement>("[data-rail-list]")!;
		fireEvent.pointerEnter(list);
		rerender(
			<Harness
				nodes={[node("mac", [makeAgent("a", { runState: "waiting_approval" }), makeAgent("b", { runState: "idle" })])]}
				calls={calls}
				unreadKeys={unread}
			/>,
		);
		expect(sectionKeys(container, "working")).toEqual(["agent:a"]);
		fireEvent.pointerLeave(list);
		expect(sectionKeys(container, "needs")).toEqual(["agent:a"]);
		expect(sectionKeys(container, "working")).toEqual([]);
	});

	it("keeps an agent that stopped working in Working for two seconds", () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
		const { container, rerender } = render(<Harness nodes={[node("mac", [makeAgent("a", { runState: "running" })])]} calls={calls} />);
		switchView(container, "recents");
		rerender(<Harness nodes={[node("mac", [makeAgent("a", { runState: "idle" })])]} calls={calls} unreadKeys={new Set(["mac\nagent:a"])} />);
		expect(sectionKeys(container, "working")).toEqual(["agent:a"]);
		act(() => vi.advanceTimersByTime(2_100));
		expect(sectionKeys(container, "working")).toEqual([]);
		expect(sectionKeys(container, "done")).toEqual(["agent:a"]);
	});

	it("opens an agent on click, and offers hover menu, close pane, and kill without moving the row", () => {
		const { container } = render(
			<Harness
				nodes={[
					node("mac", [
						makeAgent("busy", { runState: "running" }),
						makeAgent("run2", { runState: "running" }),
						makeAgent("gone", { runState: "hibernated", exited: { code: 0, signal: null } }),
					]),
				]}
				calls={calls}
			/>,
		);
		fireEvent.click(container.querySelector<HTMLElement>("[data-agent-row='agent:busy']")!);
		expect(calls.agent).toEqual(["mac\nagent:busy"]);

		const busy = container.querySelector<HTMLElement>("[data-terminal='agent:busy']")!;
		fireEvent.click(within(busy).getByRole("button", { name: "Close busy's pane" }));
		expect(calls.close).toEqual(["mac\nagent:busy"]);

		// Hover ⋯ menu on busy still offers Kill…
		fireEvent.click(within(busy).getByRole("button", { name: "Actions for busy" }));
		fireEvent.click(within(document.querySelector("[data-agent-menu]") as HTMLElement).getByRole("menuitem", { name: /Kill/ }));
		expect(calls.kill).toEqual(["mac\nagent:busy"]);

		// Live row without an open pane offers direct Kill hover action.
		const run2 = container.querySelector<HTMLElement>("[data-terminal='agent:run2']")!;
		fireEvent.click(within(run2).getByRole("button", { name: "Kill run2" }));
		expect(calls.kill).toEqual(["mac\nagent:busy", "mac\nagent:run2"]);

		// Hibernated/settled row shows quiet relative age rather than "Exited" jargon and no close button.
		const gone = container.querySelector<HTMLElement>("[data-terminal='agent:gone']")!;
		expect(within(gone).queryByRole("button", { name: /Close/ })).toBeNull();
		expect(gone.querySelector("[data-status-slot]")!.textContent).not.toBe("Exited");
	});

	it("dims a disconnected node's agents and shows actionable node status when the sole node is offline", () => {
		const { container } = render(<Harness nodes={[node("node01", [makeAgent("w", { runState: "running" })], false)]} calls={calls} />);
		// Projects view: sole offline node header is visible so user sees actionable offline status.
		expect(container.querySelector("[data-node='node01']")!.getAttribute("data-node-state")).toBe("offline");
		const row = container.querySelector<HTMLElement>("[data-agent-row='agent:w']")!;
		expect(row.className).toContain("opacity-60");
		expect(row.getAttribute("data-row-node-state")).toBe("offline");
		expect(row.getAttribute("data-tip")).toContain("Offline");

		// Recents view: sole offline node also shows in the compact node strip.
		switchView(container, "recents");
		expect(container.querySelector("[data-node-strip] [data-node='node01']")!.getAttribute("data-node-state")).toBe("offline");
	});

	it("moves focus between rows with the arrow keys and folds sections with left and right", () => {
		const { container } = render(
			<Harness nodes={[node("mac", [makeAgent("a", { runState: "waiting_approval" }), makeAgent("b", { runState: "running" })])]} calls={calls} />,
		);
		switchView(container, "recents");
		const a = container.querySelector<HTMLElement>("[data-agent-row='agent:a']")!;
		a.focus();
		fireEvent.keyDown(a, { key: "ArrowDown" });
		expect(document.activeElement?.getAttribute("data-section-toggle")).toBe("working");
		fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
		expect(sectionKeys(container, "working")).toEqual([]);
		fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
		expect(sectionKeys(container, "working")).toEqual(["agent:b"]);
		fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
		expect(document.activeElement?.getAttribute("data-agent-row")).toBe("agent:b");
		fireEvent.keyDown(document.activeElement!, { key: "Home" });
		expect(document.activeElement?.getAttribute("data-section-toggle")).toBe("needs");
	});

	it("surfaces adaptive project and machine property strips on grouped cards", () => {
		const onlineNode = node("mac", [makeAgent("a", { runState: "running" })], true);
		onlineNode.info.host = "mini.local";
		onlineNode.info.connectedAt = Date.now() - 2 * 3_600_000;
		if (onlineNode.link.kind === "ready") {
			onlineNode.link.welcome.capabilities = ["agent", "checkouts", "rtc"];
		}
		const offlineNode = node("gpu", [], false);
		offlineNode.info.host = "100.64.0.14";
		offlineNode.info.lastSeenAt = Date.now() - 3 * 3_600_000;

		const single = render(<Harness nodes={[onlineNode]} calls={calls} />);

		// By Project card shows branch + short path properties outside the heading button.
		const projectCard = single.container.querySelector<HTMLElement>("[data-project]")!;
		expect(projectCard.className).toContain("ws-card");
		const projectProps = projectCard.querySelector<HTMLElement>("[data-project-properties]")!;
		expect(projectProps.querySelector("[data-project-branch]")?.textContent).toBe("main");
		expect(projectProps.querySelector("[data-project-path]")?.textContent).toBe("~/repo");
		single.unmount();

		const { container } = render(<Harness nodes={[onlineNode, offlineNode]} calls={calls} />);

		// Switch to By Machine: cards show live status pill, host, repos, running count, uptime/last seen, and Desktop (RTC) capability.
		switchView(container, "machine");
		const macCard = container.querySelector<HTMLElement>("[data-machine-group='mac']")!;
		expect(macCard.className).toContain("ws-card");
		expect(macCard.querySelector("[data-machine-status-pill='online']")?.textContent).toBe("Online");
		expect(macCard.querySelector("[data-machine-host]")?.textContent).toBe("mini.local");
		expect(macCard.querySelector("[data-machine-repos]")?.textContent).toBe("1 repo");
		expect(macCard.querySelector("[data-machine-running]")?.textContent).toBe("1 running");
		expect(macCard.querySelector("[data-machine-duration]")?.textContent).toContain("up");
		expect(macCard.querySelector("[data-machine-cap='rtc']")?.textContent).toBe("Desktop");

		const gpuCard = container.querySelector<HTMLElement>("[data-machine-group='gpu']")!;
		expect(gpuCard.querySelector("[data-machine-status-pill='offline']")?.textContent).toBe("Offline");
		expect(gpuCard.querySelector("[data-machine-host]")?.textContent).toBe("100.64.0.14");
		expect(gpuCard.querySelector("[data-machine-duration]")?.textContent).toContain("seen");
	});
});

describe("the Workspace tokens", () => {
	it("gives the terminal and Monaco the values styles.css sets", () => {
		const css = readFileSync("src/styles.css", "utf8");
		const light = css.slice(css.indexOf("@theme {"), css.indexOf('[data-theme="dark"] {'));
		const dark = css.slice(css.indexOf('[data-theme="dark"] {'), css.indexOf("@layer base"));
		const value = (block: string, name: string) => block.match(new RegExp(`--color-${name}: (#[0-9a-f]{6});`))?.[1];
		const names = { ground: "page", chrome: "sidebar", line: "line", ink: "ink", ink2: "muted", accent: "accent" } as const;
		for (const [key, name] of Object.entries(names)) {
			expect(value(light, name), name).toBe(WORKSPACE_TOKENS.light[key as keyof typeof names]);
			expect(value(dark, name), name).toBe(WORKSPACE_TOKENS.dark[key as keyof typeof names]);
		}
	});
});
