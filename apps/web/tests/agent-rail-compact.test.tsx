import { fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentInfo } from "../src/nodes/contract";
import { loadRailPrefs } from "../src/nodes/workspace/AgentRail";
import { gitCheckout, rail, worktree } from "./support/checkouts";
import { makeAgent, makeNodeView, DEFAULT_HOME, DEFAULT_REPO } from "./support/workspace";
import { RailHarness } from "./support/workspaceMount";

const REPO = gitCheckout("a", DEFAULT_REPO, { linked: [worktree(`${DEFAULT_REPO}-feat`, "feat/sidebar")] });
const RAIL = rail("mac", [REPO]);
const agent = (id: string, extra: Partial<AgentInfo> = {}) =>
	makeAgent(id, { checkoutId: REPO.id, worktreePath: DEFAULT_REPO, createdAt: Date.now(), updatedAt: Date.now(), ...extra });

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe("project-header overlapping faces", () => {
	it("renders up to 4 faces in inbox priority order with responsive width caps and no branch clutter", () => {
		const agents = [
			agent("wait", { runState: "waiting_approval", pendingRequests: [{ id: "r", method: "confirm", title: "Run?", message: "", createdAt: 1 }] }),
			agent("crash", { runState: "hibernated", exited: { code: 1, signal: null } }),
			agent("done", { runState: "idle" }),
			agent("run1", { runState: "running" }),
			agent("run2", { runState: "running" }),
		];
		const { container } = render(
			<RailHarness nodes={[makeNodeView("mac", agents)]} railNodeOf={() => RAIL} home={DEFAULT_HOME} unreadKeys={new Set(["mac\nagent:done"])} />,
		);
		const project = container.querySelector("[data-project]")!;
		const faces = [...project.querySelectorAll<HTMLElement>("[data-project-face]")];
		expect(faces.map((face) => face.dataset.agentCard)).toEqual([
			"mac\nagent:wait",
			"mac\nagent:crash",
			"mac\nagent:done",
			"mac\nagent:run1",
		]);
		expect(faces[0].className).not.toContain("hidden");
		expect(faces[1].className).toContain("hidden @min-[208px]/sidebar:block");
		expect(faces[2].className).toContain("hidden @min-[240px]/sidebar:block");
		expect(faces[3].className).toContain("hidden @min-[280px]/sidebar:block");
		expect(faces.map((face) => face.style.getPropertyValue("--face-z"))).toEqual(["4", "3", "2", "1"]);
		expect(project.querySelector("[data-project-branch]")).toBeNull();
		expect(project.querySelector("[data-project-worktrees]")).toBeNull();
		expect(project.querySelector("[data-project-heading]")!.textContent).not.toContain("feat/sidebar");
		expect(project.querySelector("[data-project-heading]")?.getAttribute("data-tip")).toContain("main");
		expect(project.querySelector("[data-project-faces]")?.getAttribute("data-faces")).toBe("still");
	});

	it("selects an agent when a header face is clicked without toggling the project fold", () => {
		const onAgent = vi.fn();
		const { container } = render(
			<RailHarness
				nodes={[makeNodeView("mac", [agent("a", { runState: "running" }), agent("b", { runState: "running" })])]}
				railNodeOf={() => RAIL}
				home={DEFAULT_HOME}
				onAgent={onAgent}
			/>,
		);
		const heading = container.querySelector<HTMLElement>("[data-project-heading]")!;
		const face = container.querySelector<HTMLElement>("[data-project-face='1']")!;
		expect(heading.getAttribute("aria-expanded")).toBe("true");
		fireEvent.click(face);
		expect(onAgent).toHaveBeenCalledWith("mac\nagent:b");
		expect(heading.getAttribute("aria-expanded")).toBe("true");
		expect(loadRailPrefs().folded).toEqual([]);
		expect(container.querySelector("[data-project-face='1'] button button")).toBeNull();
	});

	it("keeps +/⋯ visible and clickable while hovered, and hides them only while the pointer is over the header faces", () => {
		const newRpcAgent = vi.fn();
		const { container } = render(
			<RailHarness
				nodes={[makeNodeView("mac", [agent("a", { runState: "running" }), agent("b", { runState: "running" })])]}
				railNodeOf={() => RAIL}
				home={DEFAULT_HOME}
				ops={{
					can: () => true,
					connected: () => true,
					fingerprint: () => undefined,
					newTerminal: () => {},
					newRpcAgent,
					addCheckout: () => {},
					newWorktree: () => {},
					revealPlace: () => {},
					renameProject: () => {},
					setCollapsed: () => {},
					renameCheckout: () => {},
					checkoutSettings: () => {},
					keepCheckout: () => {},
					hideCheckout: () => {},
					removeWorktree: () => {},
					repair: () => {},
				}}
			/>,
		);
		const faces = container.querySelector<HTMLElement>("[data-header-faces]")!;
		const actions = container.querySelector<HTMLElement>("[data-project-hover-actions]")!;
		expect(faces.querySelectorAll("[data-project-face]")).toHaveLength(2);
		expect(actions.className).toContain("right-full");
		expect(actions.className).not.toContain("hidden");

		// Hovering the + and ⋯ buttons themselves keeps them visible and clickable.
		fireEvent.pointerEnter(actions);
		expect(actions.className).not.toContain("hidden");
		const addButton = actions.querySelector<HTMLButtonElement>("[data-project-new-thread]")!;
		expect(addButton).not.toBeNull();
		fireEvent.click(addButton);
		expect(newRpcAgent).toHaveBeenCalledTimes(1);

		// Hovering directly on the overlapping faces hides +/⋯ until the pointer leaves them.
		fireEvent.pointerEnter(faces);
		expect(actions.className).toContain("hidden");
		fireEvent.pointerLeave(faces);
		expect(actions.className).not.toContain("hidden");
	});

	it("animates collapsed project-header faces and holds expanded ones still", () => {
		const { container } = render(
			<RailHarness nodes={[makeNodeView("mac", [agent("a", { runState: "running" })])]} railNodeOf={() => RAIL} home={DEFAULT_HOME} />,
		);
		expect(container.querySelector("[data-project-faces]")?.getAttribute("data-faces")).toBe("still");
		fireEvent.click(container.querySelector("[data-project-heading]")!);
		expect(container.querySelector("[data-project-faces]")?.getAttribute("data-faces")).toBeNull();
	});
});

describe("C1 and C2 compact rows", () => {
	it("renders quiet rows as one-line C2 rows and bot-controlled agents with a quiet inline bot icon", () => {
		const bot = agent("bot", {
			name: "Bot work",
			runState: "running",
			controller: { actor: "actor:bot:bot-1", actorKind: "bot", controllerGeneration: 1, botId: "bot-1" },
		});
		const idle = agent("idle", { name: "Old quiet thread", runState: "idle" });
		const { container } = render(
			<RailHarness nodes={[makeNodeView("mac", [bot, idle])]} railNodeOf={() => RAIL} home={DEFAULT_HOME} />,
		);
		const botRow = container.querySelector<HTMLElement>("[data-agent-row='agent:bot']")!;
		expect(botRow.querySelector("[data-agent-bot-icon]")).not.toBeNull();
		expect(botRow.querySelector("[data-agent-label]")?.className).toContain("line-clamp-2");
		expect(botRow.querySelector("[data-sidebar-row]")?.className).toContain("py-1");

		const quiet = container.querySelector<HTMLElement>("[data-quiet-section]")!;
		fireEvent.click(quiet.querySelector("[data-quiet-toggle]")!);
		const quietRow = quiet.querySelector<HTMLElement>("[data-agent-row='agent:idle']")!;
		const quietButton = quietRow.querySelector<HTMLElement>("[data-sidebar-row]")!;
		expect(quietButton.className.split(" ")).toEqual(expect.arrayContaining(["px-2", "py-0.5", "gap-2", "items-center"]));
		const title = quietRow.querySelector<HTMLElement>("[data-agent-label]")!;
		expect(title.className.split(" ")).toEqual(expect.arrayContaining(["truncate", "text-muted"]));
		expect(quietRow.querySelector("[data-status-slot]")?.className).toContain("self-center");
		expect(quietRow.querySelector("[data-agent-face]")).not.toBeNull();
		expect(quietRow.querySelector("[data-agent-row-meta]")).toBeNull();
	});
});
