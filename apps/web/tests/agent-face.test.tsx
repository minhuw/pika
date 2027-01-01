import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentFace } from "../src/components/AgentFace";
import {
	AVATAR_PACK_CHANGE_EVENT,
	AVATAR_PACK_STORAGE_KEY,
	avatarSlot,
	avatarSpriteStyle,
	getAvatarPackState,
	hashAgentId,
	resetAvatarPackStoreForTests,
	selectAvatarPack,
} from "../src/lib/avatarPacks";
import { deleteCustomPack, saveCustomPack, setActiveAvatarPackId } from "../src/nodes/avatar-packs/customPackStore";
import { ringOf } from "../src/nodes/workspace/agentRing";
import { agentRawSection, InboxTracker, needKind, type Placement, type Section } from "../src/nodes/workspace/inbox";
import type { AgentInfo } from "../src/nodes/contract";
import { makeAgent } from "./support/workspace";

const NOW = 1_700_000_000_000;
const placement = (section: Section, extra: Partial<Placement> = {}): Placement => ({
	section,
	since: NOW,
	changedAt: NOW,
	held: false,
	stale: false,
	...extra,
});
const agent = (overrides: Partial<AgentInfo> = {}): AgentInfo =>
	makeAgent("ag-1", { createdAt: NOW, updatedAt: NOW, ...overrides });

let decodeImpl: (src: string) => Promise<void> = async () => {};

class FakeImage {
	onload: (() => void) | null = null;
	onerror: (() => void) | null = null;
	private currentSrc = "";
	get src(): string {
		return this.currentSrc;
	}
	set src(value: string) {
		this.currentSrc = value;
	}
	decode(): Promise<void> {
		return decodeImpl(this.currentSrc);
	}
}

beforeEach(() => {
	localStorage.clear();
	decodeImpl = async () => {};
	vi.stubGlobal("Image", FakeImage);
	resetAvatarPackStoreForTests();
});
afterEach(() => {
	cleanup();
	localStorage.clear();
	resetAvatarPackStoreForTests();
	vi.unstubAllGlobals();
});

describe("ringOf: the 14 GPU state rings in priority order", () => {
	it("chooses every ring from its exact section/state rule", () => {
		expect(
			ringOf(
				agent({
					runState: "waiting_approval",
					pendingRequests: [{ id: "r1", method: "confirm", title: "Run?", message: "", createdAt: NOW }],
				}),
				placement("needs"),
			),
		).toBe("approve");
		expect(
			ringOf(
				agent({
					runState: "waiting_input",
					pendingRequests: [{ id: "r2", method: "input", title: "Name?", createdAt: NOW }],
				}),
				placement("needs"),
			),
		).toBe("ask");
		expect(
			ringOf(
				agent({
					runState: "interrupted",
					interruptedByRestart: { at: NOW, doing: "Refactoring sidebar" },
				}),
				placement("needs"),
			),
		).toBe("cutoff");
		expect(ringOf(agent({ runState: "idle", failedTurn: { turn: 1, reason: "boom" } }), placement("failed"))).toBe("failed");
		expect(ringOf(agent({ failedTurn: { turn: 1, reason: "limit", kind: "quota" } }), placement("failed"))).toBe("quota");
		expect(ringOf(agent({ failedTurn: { turn: 1, reason: "net", kind: "network" } }), placement("failed"))).toBe("network");
		expect(ringOf(agent(), placement("done"))).toBe("done");
		expect(ringOf(agent(), placement("quiet"))).toBeUndefined();
		expect(ringOf(agent({ runState: "queued" }), placement("working"))).toBe("queued");
		expect(
			ringOf(
				agent({ runState: "running", telemetry: { recent: [{ kind: "retry", at: NOW, live: true }] } }),
				placement("working"),
			),
		).toBe("retry");
		expect(ringOf(agent({ runState: "idle", subagents: 2 }), placement("working"))).toBe("delegate");
		expect(ringOf(agent({ runState: "running", subagents: 2 }), placement("working"))).toBe("delegate");
		expect(ringOf(agent({ runState: "running" }), placement("working", { stale: true }))).toBe("stalled");
		expect(
			ringOf(
				agent({ runState: "running", telemetry: { recent: [{ kind: "edit", what: "AgentRail.tsx", at: NOW, live: true }] } }),
				placement("working"),
			),
		).toBe("edit");
		for (const kind of ["run", "read", "web", "tool"]) {
			expect(
				ringOf(
					agent({ runState: "running", telemetry: { recent: [{ kind, at: NOW, live: true }] } }),
					placement("working"),
				),
			).toBe("run");
		}
		expect(ringOf(agent({ runState: "running" }), placement("working"))).toBe("think");
	});

	it("lets an active own edit/run step win over delegate while waiting subagents show delegate", () => {
		expect(
			ringOf(
				agent({
					runState: "running",
					subagents: 2,
					telemetry: { recent: [{ kind: "edit", what: "a.ts", at: NOW, live: true }] },
				}),
				placement("working"),
			),
		).toBe("edit");
		expect(
			ringOf(
				agent({
					runState: "running",
					subagents: 2,
					telemetry: { recent: [{ kind: "run", what: "pnpm test", at: NOW, live: true }] },
				}),
				placement("working"),
			),
		).toBe("run");
		expect(
			ringOf(
				agent({
					runState: "running",
					subagents: 2,
					telemetry: { recent: [{ kind: "reply", at: NOW, live: false }] },
				}),
				placement("working"),
			),
		).toBe("delegate");
	});

	it("does not use quota/network kinds for an exited or interrupted agent", () => {
		expect(
			ringOf(
				agent({ exited: { code: 1, signal: null }, failedTurn: { turn: 1, reason: "x", kind: "quota" } }),
				placement("failed"),
			),
		).toBe("failed");
		expect(
			ringOf(agent({ runState: "interrupted", failedTurn: { turn: 1, reason: "x", kind: "network" } }), placement("failed")),
		).toBe("failed");
	});
});

describe("inbox subagent rule and needKind permission fix", () => {
	it("returns permission for waiting_approval with no pending request after compaction", () => {
		expect(needKind(agent({ runState: "waiting_approval", pendingRequests: [] }))).toBe("permission");
		expect(
			needKind(
				agent({
					runState: "waiting_approval",
					pendingRequests: [{ id: "r", method: "diff_review", title: "Apply", createdAt: NOW, payload: { path: "a.ts", before: "", after: "" } }],
				}),
			),
		).toBe("permission");
		expect(
			needKind(
				agent({
					runState: "waiting_input",
					pendingRequests: [{ id: "r", method: "input", title: "Name?", createdAt: NOW }],
				}),
			),
		).toBe("question");
	});

	it("counts an idle agent with active subagents as working and exempts it from stale flagging", () => {
		const idleWithSubagents = agent({ agentId: "coord", runState: "idle", subagents: 2 });
		expect(agentRawSection(idleWithSubagents)).toBe("working");
		expect(agentRawSection(agent({ agentId: "plain", runState: "idle" }))).toBe("quiet");
		const tracker = new InboxTracker();
		const started = tracker.observe([{ key: "n\nagent:coord", agent: idleWithSubagents }], NOW);
		expect(started.placements.get("n\nagent:coord")?.section).toBe("working");
		const later = tracker.observe([{ key: "n\nagent:coord", agent: idleWithSubagents }], NOW + 31 * 60_000);
		expect(later.placements.get("n\nagent:coord")).toMatchObject({ section: "working", stale: false });

		const plain = agent({ agentId: "plain", runState: "running" });
		const plainStart = tracker.observe([{ key: "n\nagent:plain", agent: plain }], NOW);
		expect(plainStart.placements.get("n\nagent:plain")?.stale).toBe(false);
		const plainLater = tracker.observe([{ key: "n\nagent:plain", agent: plain }], NOW + 31 * 60_000);
		expect(plainLater.placements.get("n\nagent:plain")?.stale).toBe(true);
	});
});

describe("AgentFace rendering", () => {
	it("renders all 14 rings with exact shapes, finite attention delays, offline dim and fresh one-shot flags", () => {
		const cases: Array<[string, AgentInfo, Placement]> = [
			["approve", agent({ runState: "waiting_approval", pendingRequests: [{ id: "r", method: "confirm", title: "x", message: "", createdAt: NOW }] }), placement("needs")],
			["ask", agent({ runState: "waiting_input", pendingRequests: [{ id: "r", method: "input", title: "x", createdAt: NOW }] }), placement("needs")],
			["cutoff", agent({ runState: "interrupted", interruptedByRestart: { at: NOW, doing: "x" } }), placement("needs")],
			["failed", agent({ failedTurn: { turn: 1, reason: "boom" } }), placement("failed")],
			["quota", agent({ failedTurn: { turn: 1, reason: "limit", kind: "quota" } }), placement("failed")],
			["network", agent({ failedTurn: { turn: 1, reason: "net", kind: "network" } }), placement("failed")],
			["done", agent(), placement("done")],
			["retry", agent({ runState: "running", telemetry: { recent: [{ kind: "retry", at: NOW, live: true }] } }), placement("working")],
			["delegate", agent({ runState: "idle", subagents: 2 }), placement("working")],
			["stalled", agent({ runState: "running" }), placement("working", { stale: true })],
			["edit", agent({ runState: "running", telemetry: { recent: [{ kind: "edit", what: "a.ts", at: NOW, live: true }] } }), placement("working")],
			["run", agent({ runState: "running", telemetry: { recent: [{ kind: "run", what: "pnpm test", at: NOW, live: true }] } }), placement("working")],
			["think", agent({ runState: "running" }), placement("working")],
			["queued", agent({ runState: "queued" }), placement("working")],
		];
		for (const [ring, target, place] of cases) {
			const { container, unmount } = render(<AgentFace agent={target} placement={place} dim={24} />);
			const face = container.querySelector("[data-agent-face]")!;
			expect(face.getAttribute("data-ring"), ring).toBe(ring);
			expect(face.querySelector(".agent-face-cut")).not.toBeNull();
			expect(face.querySelector(".agent-face-art")).not.toBeNull();
			if (ring === "cutoff") expect(face.querySelectorAll("svg.m")).toHaveLength(2);
			if (ring === "delegate") expect(face.querySelectorAll(".agent-face-ring circle")).toHaveLength(3); // track + 2 duckling dots
			if (ring === "approve" || ring === "ask" || ring === "cutoff" || ring === "quota" || ring === "network") {
				expect(face.querySelector(".m")).not.toBeNull();
			}
			unmount();
		}

		const finite = render(<AgentFace agent={agent()} placement={placement("done")} dim={24} />);
		expect(finite.container.querySelector("[data-agent-face]")?.getAttribute("data-ring")).toBe("done");
		finite.unmount();

		const oldSince = render(
			<AgentFace
				agent={agent({ runState: "waiting_approval", pendingRequests: [{ id: "r", method: "confirm", title: "x", message: "", createdAt: NOW }] })}
				placement={placement("needs", { since: NOW - 200_000 })}
				dim={24}
			/>,
		);
		expect(oldSince.container.querySelector<HTMLElement>("[data-agent-face]")?.style.getPropertyValue("--ring-delay")).toBe("-120000ms");
		oldSince.unmount();

		const offline = render(<AgentFace agent={agent()} placement={placement("done")} dim={24} offline />);
		expect(offline.container.querySelector("[data-agent-face]")?.hasAttribute("data-offline")).toBe(true);
		offline.unmount();

		const fresh = render(<AgentFace agent={agent({ runState: "running" })} placement={placement("working")} dim={24} />);
		expect(fresh.container.querySelector("[data-agent-face]")?.hasAttribute("data-fresh")).toBe(false);
		fresh.rerender(<AgentFace agent={agent({ failedTurn: { turn: 1, reason: "boom" } })} placement={placement("failed")} dim={24} />);
		expect(fresh.container.querySelector("[data-agent-face]")?.hasAttribute("data-fresh")).toBe(true);
		fresh.rerender(<AgentFace agent={agent()} placement={placement("done")} dim={24} />);
		expect(fresh.container.querySelector("[data-agent-face]")?.hasAttribute("data-fresh")).toBe(true);
		fresh.rerender(<AgentFace agent={agent({ runState: "running" })} placement={placement("working")} dim={24} />);
		expect(fresh.container.querySelector("[data-agent-face]")?.hasAttribute("data-fresh")).toBe(false);
		fresh.unmount();
	});

	it("resets ring dwell state immediately when the agent identity changes", () => {
		const view = render(
			<AgentFace
				agent={agent({ agentId: "a", runState: "running", telemetry: { recent: [{ kind: "edit", what: "a.ts", at: NOW, live: true }] } })}
				placement={placement("working")}
				dim={24}
			/>,
		);
		expect(view.container.querySelector("[data-agent-face]")?.getAttribute("data-ring")).toBe("edit");
		// Switching to a thinking agent must not wait for the previous agent's 1.8 s edit dwell.
		view.rerender(
			<AgentFace agent={agent({ agentId: "b", runState: "running" })} placement={placement("working")} dim={24} />,
		);
		expect(view.container.querySelector("[data-agent-face]")?.getAttribute("data-ring")).toBe("think");
		view.rerender(
			<AgentFace
				agent={agent({ agentId: "c", failedTurn: { turn: 1, reason: "limit", kind: "quota" } })}
				placement={placement("failed")}
				dim={24}
			/>,
		);
		expect(view.container.querySelector("[data-agent-face]")?.getAttribute("data-ring")).toBe("quota");
		view.unmount();

		const done = render(<AgentFace agent={agent({ agentId: "d" })} placement={placement("done")} dim={24} />);
		expect(done.container.querySelector("[data-agent-face]")?.getAttribute("data-ring")).toBe("done");
		done.rerender(<AgentFace agent={agent({ agentId: "e", runState: "running" })} placement={placement("working")} dim={24} />);
		expect(done.container.querySelector("[data-agent-face]")?.getAttribute("data-ring")).toBe("think");
		done.unmount();
	});

	it("uses an external throttled telemetry snapshot without opening its own subscription", () => {
		const subscribe = vi.fn(() => () => {});
		const get = vi.fn(() => ({ recent: [{ kind: "edit", what: "a.ts", at: NOW, live: true }] }));
		const view = render(
			<AgentFace
				agent={agent({ runState: "running" })}
				placement={placement("working")}
				dim={24}
				node="mac"
				telemetrySource={{ get, subscribe }}
				telemetrySnapshot={{ recent: [{ kind: "run", what: "pnpm test", at: NOW, live: true }] }}
				disableTelemetrySubscription
			/>,
		);
		expect(subscribe).not.toHaveBeenCalled();
		expect(view.container.querySelector("[data-agent-face]")?.getAttribute("data-ring")).toBe("run");
		view.unmount();
	});

	it("renders official model logos, unknown-model initials, the spark fallback, and packOverride=model", async () => {
		const known = render(<AgentFace agent={agent({ model: "claude-opus-5" })} placement={placement("done")} dim={24} />);
		expect(known.container.querySelector("[data-model-logo='claude']")).not.toBeNull();
		known.unmount();

		const unknown = render(<AgentFace agent={agent({ model: "muse-ember-1.1" })} placement={placement("done")} dim={24} />);
		expect(unknown.container.querySelector(".agent-face-letter")?.textContent).toBe("M");
		expect(unknown.container.querySelector("[data-model-logo]")).toBeNull();
		unknown.unmount();

		const spark = render(<AgentFace agent={agent({ model: undefined })} placement={placement("done")} dim={24} />);
		expect(spark.container.querySelector(".agent-face-letter")).toBeNull();
		expect(spark.container.querySelector(".agent-face-art svg")).not.toBeNull();
		spark.unmount();

		await selectAvatarPack("animals");
		const sprite = render(<AgentFace agent={agent({ model: "claude-opus-5", face: 7 })} placement={placement("done")} dim={24} />);
		const art = sprite.container.querySelector<HTMLElement>(".agent-face-art")!;
		expect(art.dataset.avatarPack).toBe("animals");
		expect(art.dataset.avatarSlot).toBe("7");
		expect(art.style.backgroundSize).toBe("500% 500%");
		expect(art.style.backgroundPosition).toBe("50% 25%");
		sprite.rerender(<AgentFace agent={agent({ model: "claude-opus-5" })} placement={placement("done")} dim={24} packOverride="model" />);
		expect(sprite.container.querySelector("[data-model-logo='claude']")).not.toBeNull();
		expect(sprite.container.querySelector<HTMLElement>(".agent-face-art")?.dataset.avatarPack).toBe("model");
		sprite.unmount();
	});


	it("draws only the art with ring off, at 28 px, whatever the agent does", () => {
		const busy = agent({ runState: "running", telemetry: { recent: [{ kind: "edit", what: "a.ts", at: NOW, live: true }] } });
		const subscribe = vi.fn(() => () => {});
		const { container } = render(
			<AgentFace agent={busy} node="n-1" dim={28} ring="off" offline telemetrySource={{ get: () => undefined, subscribe }} />,
		);
		const face = container.querySelector<HTMLElement>("[data-agent-face]")!;
		expect([face.dataset.ring, face.dataset.size, face.hasAttribute("data-offline")]).toEqual(["off", "28", false]);
		expect(face.querySelector(".agent-face-ring, .agent-face-cut")).toBeNull();
		expect(face.querySelector(".agent-face-art")).not.toBeNull();
		expect(subscribe).not.toHaveBeenCalled();
	});

	it("refreshes an active custom pack sheet when it is redrawn or deleted", async () => {
		const view = render(<AgentFace agent={agent({ face: 0 })} placement={placement("done")} dim={24} />);
		const pack = await saveCustomPack({
			name: "Custom",
			prompt: "draw",
			model: "grok/grok-imagine-image",
			sheetDataUrl: "data:image/jpeg;base64,AAA",
		});
		await waitFor(() =>
			expect(view.container.querySelector<HTMLElement>(".agent-face-art")?.dataset.avatarPack).toBe(`custom:${pack.id}`),
		);
		await saveCustomPack({
			id: pack.id,
			name: "Custom",
			prompt: "draw",
			model: "grok/grok-imagine-image",
			sheetDataUrl: "data:image/jpeg;base64,BBB",
		});
		await waitFor(() =>
			expect(view.container.querySelector<HTMLElement>(".agent-face-art")?.style.backgroundImage).toContain("BBB"),
		);
		await deleteCustomPack(pack.id);
		await waitFor(() => expect(view.container.querySelector<HTMLElement>(".agent-face-art")?.dataset.avatarPack).toBe("model"));
		view.unmount();
	});

	it("computes deterministic slots and follows the shared localStorage/event avatar-pack contract", async () => {
		expect(avatarSlot(27, "a")).toBe(2);
		expect(avatarSlot(-1, "a")).toBe(24);
		expect(avatarSlot(undefined, "a")).toBe(hashAgentId("a"));
		expect(avatarSlot(undefined, "a")).toBeGreaterThanOrEqual(0);
		expect(avatarSlot(undefined, "a")).toBeLessThan(25);
		expect(avatarSpriteStyle("sheet.png", 6)).toMatchObject({
			backgroundImage: "url(sheet.png)",
			backgroundSize: "500% 500%",
			backgroundPosition: "25% 25%",
		});

		const view = render(<AgentFace agent={agent({ face: 3 })} placement={placement("done")} dim={24} />);
		expect(view.container.querySelector<HTMLElement>(".agent-face-art")?.dataset.avatarPack).toBe("model");
		localStorage.setItem(AVATAR_PACK_STORAGE_KEY, "desk-bots");
		act(() => {
			window.dispatchEvent(new CustomEvent(AVATAR_PACK_CHANGE_EVENT, { detail: { packId: "desk-bots" } }));
		});
		await waitFor(() =>
			expect(view.container.querySelector<HTMLElement>(".agent-face-art")?.dataset.avatarPack).toBe("desk-bots"),
		);
		expect(view.container.querySelector<HTMLElement>(".agent-face-art")?.style.backgroundPosition).toBe("75% 0%");

		// Missing custom pack (IndexedDB unavailable in jsdom) falls back cleanly to the model pack.
		act(() => {
			window.dispatchEvent(new CustomEvent(AVATAR_PACK_CHANGE_EVENT, { detail: { packId: "custom:missing" } }));
		});
		await waitFor(() =>
			expect(view.container.querySelector<HTMLElement>(".agent-face-art")?.dataset.avatarPack).toBe("model"),
		);
		expect(AVATAR_PACK_STORAGE_KEY).toBe("pika.avatarPackId");
		view.unmount();
	});
});

describe("avatar pack preload sequencing", () => {
	it("never publishes a broken sheet and falls back cleanly to the model pack", async () => {
		decodeImpl = async (src) => {
			if (src.includes("pack-bots")) throw new Error("broken image");
		};
		await selectAvatarPack("desk-bots");
		expect(getAvatarPackState()).toMatchObject({ activeId: "model", sheet: undefined });
	});

	it("keeps displayed A when switching A -> B (pending decode) -> A through the production change event", async () => {
		const pending = new Map<string, Array<{ resolve: () => void; reject: (error: Error) => void }>>();
		const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
		// A is already displayed before the race begins.
		await selectAvatarPack("animals");
		expect(getAvatarPackState().activeId).toBe("animals");
		const view = render(<AgentFace agent={agent({ face: 0 })} placement={placement("done")} dim={24} />);
		expect(view.container.querySelector<HTMLElement>(".agent-face-art")?.dataset.avatarPack).toBe("animals");

		// B starts decoding and stays pending; switching back to A while B decodes must invalidate B.
		decodeImpl = (src) => {
			if (!src.includes("pack-bots")) return Promise.resolve();
			return new Promise<void>((resolve, reject) => {
				const list = pending.get(src) ?? [];
				list.push({ resolve, reject });
				pending.set(src, list);
			});
		};
		setActiveAvatarPackId("desk-bots");
		await flush();
		setActiveAvatarPackId("animals");
		await flush();
		expect(getAvatarPackState().activeId).toBe("animals");
		expect(getAvatarPackState().sheet).toContain("pack-animals");

		// Let every pending B decode finish: it must not overwrite the displayed A pack.
		const botsKey = [...pending.keys()].find((key) => key.includes("pack-bots"))!;
		for (const item of pending.get(botsKey) ?? []) item.resolve();
		await flush();
		expect(getAvatarPackState().activeId).toBe("animals");
		expect(getAvatarPackState().sheet).toContain("pack-animals");
		expect(view.container.querySelector<HTMLElement>(".agent-face-art")?.dataset.avatarPack).toBe("animals");
		view.unmount();
	});

	it("keeps the latest A -> B -> A switch while preloads are still pending", async () => {
		const pending = new Map<string, Array<{ resolve: () => void; reject: (error: Error) => void }>>();
		decodeImpl = (src) =>
			new Promise<void>((resolve, reject) => {
				const list = pending.get(src) ?? [];
				list.push({ resolve, reject });
				pending.set(src, list);
			});
		const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
		const firstA = selectAvatarPack("animals");
		const b = selectAvatarPack("desk-bots");
		const secondA = selectAvatarPack("animals");
		await flush();
		const animalsKey = [...pending.keys()].find((key) => key.includes("pack-animals"))!;
		const botsKey = [...pending.keys()].find((key) => key.includes("pack-bots"))!;
		// The superseded B decode completes first; it must not replace the latest A request.
		for (const item of pending.get(botsKey) ?? []) item.resolve();
		await flush();
		expect(getAvatarPackState().activeId).toBe("model");
		for (const item of pending.get(animalsKey) ?? []) item.resolve();
		await Promise.all([firstA, b, secondA]);
		expect(getAvatarPackState().activeId).toBe("animals");
		expect(getAvatarPackState().sheet).toContain("pack-animals");
	});
});
