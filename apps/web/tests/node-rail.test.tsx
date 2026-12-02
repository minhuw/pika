import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { useMemo, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeView } from "../src/nodes/client";
import type { AgentInfo, TerminalInfo } from "../src/nodes/contract";
import { WORKSPACE_TOKENS } from "../src/nodes/chrome/tokens";
import { AgentRail, loadRailPrefs, RAIL_KEY, railAgents, useInbox } from "../src/nodes/workspace/AgentRail";
import { placeOfTerminal, placeWords } from "../src/nodes/workspace/places";
import { gitCheckout, rail } from "./support/checkouts";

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
}

function Harness({ nodes, calls, selected, unreadKeys }: { nodes: NodeView[]; calls: Calls; selected?: string; unreadKeys?: ReadonlySet<string> }) {
	const [hovering, setHovering] = useState(false);
	const agents = useMemo(
		() =>
			railAgents(
				nodes,
				(_node, item) => placeOfTerminal(RAIL.places, item),
				(_node, place) => placeWords(RAIL.places.get(place)),
			).map((item) => (unreadKeys?.has(item.key) ? { ...item, unread: true } : item)),
		[nodes, unreadKeys],
	);
	const map = useMemo(() => new Map(agents.map((agent) => [agent.key, agent])), [agents]);
	const inbox = useInbox(agents, selected, hovering);
	return (
		<div data-workspace="">
			<AgentRail
				nodes={nodes}
				agents={map}
				inbox={inbox}
				{...(selected ? { selected } : {})}
				railNodeOf={() => RAIL}
				homeOf={() => "/home/me"}
				onHover={setHovering}
				onAgent={(key) => calls.agent.push(key)}
				onNode={() => {}}
				onPlace={() => {}}
				canClosePane={(key) => key.endsWith("agent:busy")}
				onClosePane={(key) => calls.close.push(key)}
				onKill={(key) => calls.kill.push(key)}
				header={<h1>Agents</h1>}
			/>
		</div>
	);
}

const sectionKeys = (container: HTMLElement, section: string) =>
	[...container.querySelectorAll(`[data-rail-section='${section}'] [data-agent-row]`)].map((row) => row.getAttribute("data-agent-row"));

describe("the agent rail", () => {
	let calls: Calls;
	beforeEach(() => {
		Element.prototype.scrollIntoView = () => {};
		calls = { agent: [], kill: [], close: [] };
	});
	afterEach(() => vi.useRealTimers());

	it("tracks AgentSession threads exclusively, excludes auxiliary shells and archived agents, and sorts into sections", () => {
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
		expect([...container.querySelectorAll("[data-rail-section]")].map((item) => item.getAttribute("data-rail-section"))).toEqual(["needs", "failed", "done", "working", "quiet"]);
		expect(sectionKeys(container, "needs")).toEqual(["agent:ask"]);
		expect(sectionKeys(container, "failed")).toEqual(["agent:crash"]);
		expect(sectionKeys(container, "done")).toEqual(["agent:fin"]);
		expect(sectionKeys(container, "working")).toEqual(["agent:busy"]);
		// Auxiliary shell and archived agent are excluded from AgentRail.
		expect(container.querySelector("[data-agent-row='shell-1']")).toBeNull();
		expect(container.querySelector("[data-agent-row='agent:arch']")).toBeNull();
		// Quiet starts folded: its header and count only.
		expect(sectionKeys(container, "quiet")).toEqual([]);
		const quiet = container.querySelector<HTMLElement>("[data-section-toggle='quiet']")!;
		expect(quiet.getAttribute("aria-expanded")).toBe("false");
		expect(quiet.textContent).toBe("Quiet1");
		fireEvent.click(quiet);
		expect(sectionKeys(container, "quiet")).toEqual(["agent:idle"]);
		expect(JSON.parse(localStorage.getItem(RAIL_KEY)!).collapsed).toEqual([]);

		const ask = container.querySelector<HTMLElement>("[data-terminal='agent:ask']")!;
		expect(ask.textContent).toContain("main · repo · mac");
		expect(container.querySelector("[data-terminal='agent:crash'] [data-attention]")!.textContent).toBe("Exited with code 1");
		expect(container.querySelector("[data-terminal='agent:fin'] [aria-label='Unread']")).not.toBeNull();
	});

	it("says calmly that nothing needs the user, and hides other empty sections", () => {
		const { container } = render(<Harness nodes={[node("mac", [makeAgent("busy", { runState: "running" })])]} calls={calls} />);
		expect(container.querySelector("[data-nothing-needs-you]")!.textContent).toBe("Nothing needs you");
		expect(container.querySelector("[data-rail-section='failed']")).toBeNull();
		expect(container.querySelector("[data-rail-section='done']")).toBeNull();
	});

	it("keeps rows in place while the pointer is over the list, and sorts them when it leaves", () => {
		const unread = new Set(["mac\nagent:b"]);
		const first = [node("mac", [makeAgent("a", { runState: "running" }), makeAgent("b", { runState: "idle" })])];
		const { container, rerender } = render(<Harness nodes={first} calls={calls} unreadKeys={unread} />);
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
		rerender(<Harness nodes={[node("mac", [makeAgent("a", { runState: "idle" })])]} calls={calls} unreadKeys={new Set(["mac\nagent:a"])} />);
		expect(sectionKeys(container, "working")).toEqual(["agent:a"]);
		act(() => vi.advanceTimersByTime(2_100));
		expect(sectionKeys(container, "working")).toEqual([]);
		expect(sectionKeys(container, "done")).toEqual(["agent:a"]);
	});

	it("opens an agent on click, and offers closing its pane and killing it without moving the row", () => {
		const { container } = render(
			<Harness
				nodes={[
					node("mac", [
						makeAgent("busy", { runState: "running" }),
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
		fireEvent.click(within(busy).getByRole("button", { name: "Kill busy" }));
		expect(calls.close).toEqual(["mac\nagent:busy"]);
		expect(calls.kill).toEqual(["mac\nagent:busy"]);
		fireEvent.click(container.querySelector<HTMLElement>("[data-section-toggle='quiet']")!);
		const gone = container.querySelector<HTMLElement>("[data-terminal='agent:gone']")!;
		expect(within(gone).queryByRole("button", { name: /Close/ })).toBeNull();
		expect(gone.querySelector("[data-status-slot]")!.textContent).toBe("Exited");
	});

	it("dims a disconnected node's agents and marks the node on the row", () => {
		const { container } = render(<Harness nodes={[node("node01", [makeAgent("w", { runState: "running" })], false)]} calls={calls} />);
		const row = container.querySelector<HTMLElement>("[data-terminal='agent:w']")!;
		expect(row.querySelector("[data-agent-row]")!.className).toContain("opacity-60");
		expect(row.querySelector("[data-row-node-state='offline']")).not.toBeNull();
		expect(container.querySelector("[data-node-strip] [data-node='node01']")!.getAttribute("data-node-state")).toBe("offline");
	});

	it("moves focus between rows with the arrow keys and folds sections with left and right", () => {
		const { container } = render(
			<Harness nodes={[node("mac", [makeAgent("a", { runState: "waiting_approval" }), makeAgent("b", { runState: "running" })])]} calls={calls} />,
		);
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

	it("groups by node, project, and worktree in the Projects view, a folded project showing its strongest state and count", () => {
		const nodes = [node("mac", [makeAgent("a", { runState: "waiting_approval" }), makeAgent("b", { runState: "running" })])];
		const { container } = render(<Harness nodes={nodes} calls={calls} />);
		fireEvent.click(screen.getByRole("button", { name: "Projects" }));
		expect(loadRailPrefs().view).toBe("projects");
		const card = container.querySelector<HTMLElement>("[data-worktree-card='/home/me/repo']")!;
		expect([...card.querySelectorAll("[data-agent-row]")].map((row) => row.getAttribute("data-agent-row"))).toEqual(["agent:a", "agent:b"]);
		const project = container.querySelector<HTMLElement>("[data-project]")!;
		const heading = project.querySelector<HTMLElement>("[data-project-heading]")!;
		fireEvent.click(heading);
		expect(heading.getAttribute("aria-expanded")).toBe("false");
		expect(project.querySelectorAll("[data-agent-row]")).toHaveLength(0);
		expect(heading.querySelector("[data-pane-mark='waiting']")).not.toBeNull();
		expect(heading.textContent).toContain("2");
		expect(loadRailPrefs().folded).toEqual([`mac\nrepo:${REPO.repository}`]);
		expect(within(project).queryByText("main")).toBeNull();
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
