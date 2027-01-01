import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildMentionCandidates, roomBotsOf } from "../src/components/messenger/helpers";
import { agentFace, botFace, liveAgentsOf } from "../src/components/messenger/memberFace";
import { FaceMark, RepBadge } from "../src/components/messenger/primitives";
import type { ChatMessage } from "../src/components/messenger/types";
import type { CloudBotRecord } from "../src/lib/api";
import { hashAgentId, resetAvatarPackStoreForTests, selectAvatarPack } from "../src/lib/avatarPacks";
import type { RelayRoom } from "../src/lib/types";
import type { NodesSnapshot, NodeView } from "../src/nodes/client/types";
import type { AgentInfo } from "../src/nodes/contract";
import { BotFace } from "../src/nodes/workspace/bots/BotFace";
import { botFaceSlots } from "../src/nodes/workspace/bots/botActivity";
import { makeAgent } from "./support/workspace";

class FakeImage {
	src = "";
	decode = async () => {};
}

beforeEach(() => {
	localStorage.clear();
	vi.stubGlobal("Image", FakeImage);
	resetAvatarPackStoreForTests();
});
afterEach(() => {
	cleanup();
	localStorage.clear();
	resetAvatarPackStoreForTests();
	vi.unstubAllGlobals();
});

const node = (id: string, kind: "ready" | "opening", agents: AgentInfo[], runState?: AgentInfo["runState"]) =>
	({
		info: { id, name: id },
		link: { kind },
		terminals: [],
		listed: true,
		agents,
		...(runState ? { agentThreads: new Map(agents.map((agent) => [agent.agentId, { runState }])) } : {}),
	}) as unknown as NodeView;
const snapshot = (...nodes: NodeView[]): NodesSnapshot => ({ status: "loading", nodes });

const face = (element: HTMLElement) => element.querySelector<HTMLElement>("[data-agent-face]")!;
const art = (element: HTMLElement) => element.querySelector<HTMLElement>(".agent-face-art")!;

describe("memberFace", () => {
	it("maps what relay knows of an agent to a ring", () => {
		const states = (["busy", "idle", "offline", undefined] as const).map((state) => agentFace({ sessionId: "s-1", state }));
		expect(states.map((item) => [item.agent.runState, item.offline])).toEqual([
			["running", false],
			["idle", false],
			["idle", true],
			["idle", false],
		]);
	});

	it("prefers the live agent of a connected node, with the state of its thread", () => {
		const agent = makeAgent("ag-1", { sessionId: "s-1", runState: "idle" });
		const live = liveAgentsOf(snapshot(node("n-1", "ready", [agent], "waiting_approval"), node("n-2", "opening", [makeAgent("ag-2")])));
		expect([...live.keys()]).toEqual(["s-1"]);
		const known = agentFace({ sessionId: "s-1", state: "offline" }, live);
		expect([known.agent.agentId, known.agent.runState, known.node, known.offline]).toEqual(["ag-1", "waiting_approval", "n-1", false]);
		expect(liveAgentsOf(snapshot(node("n-1", "ready", [agent]))).get("s-1")?.agent).toBe(agent);
	});
});

describe("FaceMark", () => {
	it("gives a Bot the same picture as the Bots workspace, in every place of a room and under every pack", async () => {
		// Ids whose hash is another tile than their place in the order of creation.
		const bots = ["bot_pika_dev", "bot_ci_watcher"].map((id, i) => ({ id, slug: `slug-${i}`, name: `Bot ${i}`, createdAt: i, enabled: true }));
		const records = [...bots].reverse() as unknown as CloudBotRecord[];
		const slots = botFaceSlots(records);
		const bot = bots[1]!;
		expect(slots.get(bot.id)).not.toBe(hashAgentId(bot.id));
		const message = { from: { kind: "bot", botId: bot.id, name: bot.name } } as unknown as ChatMessage;
		const inRoom = roomBotsOf([message], records)[0]!;
		const inPicker = buildMentionCandidates({ members: [] } as unknown as RelayRoom, "", records).find((item) => item.botId === bot.id)!;
		const { container } = render(
			<>
				<BotFace botId={bot.id} name={bot.name} slotIndex={slots.get(bot.id)!} state="idle" dim={32} />
				<FaceMark face={botFace(inRoom)} dim={28} ring="off" />
				<FaceMark face={botFace({ botId: bot.id, slot: inPicker.slot })} dim={24} ring="off" />
			</>,
		);
		const pictures = () =>
			[...container.querySelectorAll<HTMLElement>(".agent-face-art")].map((item) => [item.dataset.avatarPack, item.dataset.avatarSlot]);
		expect(pictures()).toEqual(Array(3).fill(["desk-bots", "1"]));
		await act(() => selectAvatarPack("animals"));
		expect(pictures()).toEqual(Array(3).fill(["animals", "1"]));
	});

	it("shows a Bot in a message without ring, cut or outline, and a deleted one with a tile of its id", () => {
		const { container } = render(<FaceMark face={botFace({ botId: "bot-gone" })} dim={28} ring="off" />);
		const disc = container.querySelector<HTMLElement>("[data-bot-face]")!;
		expect([disc.dataset.ring, disc.dataset.size]).toEqual(["off", "28"]);
		expect(disc.querySelector(".agent-face-ring, .agent-face-cut")).toBeNull();
		expect(art(container).dataset.avatarSlot).toBe(String(hashAgentId("bot-gone")));
	});

	it("keeps an agent on its model logo, and follows the chosen pack for both", async () => {
		const { container } = render(
			<>
				<FaceMark face={agentFace({ sessionId: "s-1", model: "claude-sonnet-4-5" })} dim={24} ring="live" />
				<FaceMark face={botFace({ botId: "bot-dev" })} dim={24} ring="off" />
			</>,
		);
		const packs = () => [...container.querySelectorAll<HTMLElement>(".agent-face-art")].map((item) => item.dataset.avatarPack);
		expect(packs()).toEqual(["model", "desk-bots"]);
		await act(() => selectAvatarPack("animals"));
		expect(packs()).toEqual(["animals", "animals"]);
	});

	it("says with ring off who it is and not how it is", () => {
		const busy = agentFace({ sessionId: "s-1", state: "busy" });
		const live = render(<FaceMark face={busy} dim={24} ring="live" />).container;
		expect(face(live).dataset.ring).toBe("think");
		expect(live.querySelector(".agent-face-ring")).not.toBeNull();
		for (const state of ["busy", "idle", "offline"] as const) {
			const off = render(<FaceMark face={agentFace({ sessionId: "s-1", state })} dim={28} ring="off" />).container;
			expect([face(off).dataset.ring, face(off).dataset.size, face(off).hasAttribute("data-offline")]).toEqual(["off", "28", false]);
			expect(off.querySelector(".agent-face-ring, .agent-face-cut")).toBeNull();
		}
		const offline = render(<FaceMark face={agentFace({ sessionId: "s-1", state: "offline" })} dim={24} ring="live" />).container;
		expect(face(offline).hasAttribute("data-offline")).toBe(true);
	});

	it("draws the owner as the person circle in the asked size", () => {
		const { container } = render(<FaceMark face={null} dim={28} ring="off" />);
		const owner = container.querySelector<HTMLElement>('[data-avatar="owner"]')!;
		expect(owner.className).toContain("size-7");
		expect(container.querySelector("[data-agent-face]")).toBeNull();
	});
});

it("names the representative with a capital", () => {
	expect(render(<RepBadge />).container.textContent).toBe("Rep");
});
