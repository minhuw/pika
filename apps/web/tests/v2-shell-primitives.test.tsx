import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { storageKey } from "../src/lib/storage";
import { ActivityRail, type ActivityRailProps } from "../src/nodes/chrome/ActivityRail";
import { WorkspaceTopStrip } from "../src/nodes/chrome/Chrome";
import { FleetCanvas } from "../src/nodes/chrome/FleetView";
import {
	getPikaArchiveSectionLabel,
	isPikaArchiveSection,
	PIKA_ARCHIVE_SECTIONS,
	PikaArchiveCanvas,
	type PikaArchiveSection,
	PikaArchiveSidebar,
} from "../src/nodes/chrome/PikaArchiveView";
import type { AgentRunState, TerminalInfo } from "../src/nodes/contract";
import { FloatingHighlightsCard } from "../src/nodes/workspace/FloatingHighlightsCard";
import {
	DEFAULT_MAJOR_MODE,
	DEFAULT_SHELL_DOMAIN,
	getMajorModeMeta,
	isMajorMode,
	isShellDomain,
	loadSessionMajorMode,
	MAJOR_MODES,
	MAX_SESSION_MAJOR_MODES,
	SESSION_MAJOR_MODES_KEY,
	saveSessionMajorMode,
} from "../src/nodes/workspace/majorMode";
import { placeKey, projectTerminalsFor, railNode } from "../src/nodes/workspace/places";
import { AgentStatusBadge } from "../src/nodes/workspace/status";
import { gitCheckout, worktree } from "./support/checkouts";
import { firstRender, renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";
import { makeAgent } from "./support/workspace";

const FORBIDDEN_GLYPHS = /[⚡🛡💬⚠⊕⊞◔]/u;
const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);

afterEach(() => {
	cleanup();
	for (const meta of document.querySelectorAll('meta[name="pika-base"], meta[name="pika-storage-base"]')) meta.remove();
});

describe("majorMode", () => {
	it("defines all five Emacs-inspired Major Modes with complete metadata and type guards", () => {
		expect(DEFAULT_MAJOR_MODE).toBe("agent");
		expect(DEFAULT_SHELL_DOMAIN).toBe("agents");
		expect(MAJOR_MODES.map((m) => m.id)).toEqual(["agent", "code", "writing", "browser", "desktop"]);

		for (const mode of MAJOR_MODES) {
			for (const field of [mode.label, mode.shortLabel, mode.sidebarHeading, mode.shortcutHint]) expect(field.length).toBeGreaterThan(0);
			expect(getMajorModeMeta(mode.id)).toEqual(mode);
			expect(isMajorMode(mode.id)).toBe(true);
		}
		for (const bad of ["unknown", null, 123]) expect(isMajorMode(bad)).toBe(false);
		for (const domain of ["agents", "conversations", "bots", "chatrooms", "pika", "fleet"]) expect(isShellDomain(domain)).toBe(true);
		expect(isShellDomain("dashboard")).toBe(false);
	});

	it("persists and loads per-session Major Mode via base-scoped storageKey", () => {
		for (const key of [undefined, "   ", "node-1:agent-1"]) expect(loadSessionMajorMode(key)).toBe("agent");

		saveSessionMajorMode("node-1:agent-1", "writing");
		saveSessionMajorMode("node-1:agent-2", "code");
		expect([
			loadSessionMajorMode("node-1:agent-1"),
			loadSessionMajorMode("node-1:agent-2"),
			loadSessionMajorMode("node-1:agent-3"),
		]).toEqual(["writing", "code", "agent"]);

		document.head.appendChild(Object.assign(document.createElement("meta"), { name: "pika-base", content: "/sub" }));
		expect(loadSessionMajorMode("node-1:agent-1")).toBe("agent");
		saveSessionMajorMode("node-1:agent-1", "browser");
		expect(loadSessionMajorMode("node-1:agent-1")).toBe("browser");
		expect(localStorage.getItem(storageKey(SESSION_MAJOR_MODES_KEY, "/sub"))).toContain('"browser"');
	});

	it("handles missing, private, throwing, and corrupt storage safely", () => {
		expect(loadSessionMajorMode("s1", null)).toBe("agent");
		expect(() => saveSessionMajorMode("s1", "code", null)).not.toThrow();

		const throwingStorage = {
			getItem: () => {
				throw new Error("SecurityError");
			},
			setItem: () => {
				throw new Error("QuotaExceededError");
			},
		};
		expect(loadSessionMajorMode("s1", throwingStorage)).toBe("agent");
		expect(() => saveSessionMajorMode("s1", "desktop", throwingStorage)).not.toThrow();

		localStorage.setItem(storageKey(SESSION_MAJOR_MODES_KEY), "{not valid json");
		expect(loadSessionMajorMode("s1")).toBe("agent");
		localStorage.setItem(storageKey(SESSION_MAJOR_MODES_KEY), JSON.stringify({ s1: "bogus", s2: "code" }));
		expect([loadSessionMajorMode("s1"), loadSessionMajorMode("s2")]).toEqual(["agent", "code"]);
	});

	it("bounds persisted session entries to MAX_SESSION_MAJOR_MODES keeping most recent entries", () => {
		for (let i = 0; i < MAX_SESSION_MAJOR_MODES + 5; i += 1) saveSessionMajorMode(`session-${i}`, "code");
		expect([
			loadSessionMajorMode("session-0"),
			loadSessionMajorMode("session-4"),
			loadSessionMajorMode("session-5"),
			loadSessionMajorMode(`session-${MAX_SESSION_MAJOR_MODES + 4}`),
		]).toEqual(["agent", "agent", "code", "code"]);
	});
});

const railEl = (overrides: Partial<ActivityRailProps> = {}) => (
	<ActivityRail domain="agents" onSelectDomain={vi.fn()} socket="open" online={2} nodes={2} {...overrides} />
);

describe("ActivityRail", () => {
	it("lists the places in words with 16px icons, marks the current one softly, and has no Chatrooms, theme toggle, or Archive dot", () => {
		const onSelectDomain = vi.fn();
		const { container, rerender } = render(railEl({ onSelectDomain, botNeeds: 2 }));

		const rail = container;
		expect(q("[data-theme-toggle]", rail)).toBeNull();
		expect(q('[data-rail-domain="chatrooms"]', rail)).toBeNull();

		const [agentsBtn, convBtn, botsBtn, pikaBtn, fleetBtn] = (["agents", "conversations", "bots", "pika", "fleet"] as const).map(
			(d) => q<HTMLButtonElement>(`[data-rail-domain="${d}"]`, rail)!,
		);
		expect(agentsBtn.getAttribute("aria-pressed")).toBe("true");
		expect([agentsBtn.dataset.active, convBtn.dataset.active]).toEqual(["true", undefined]);
		expect(agentsBtn.className).toContain("ws-nav-row");
		expect(agentsBtn.className).not.toContain("bg-ink");
		expect(q("svg", agentsBtn)?.getAttribute("width")).toBe("16");
		for (const btn of [convBtn, botsBtn, pikaBtn, fleetBtn]) expect(btn.getAttribute("aria-pressed")).toBe("false");

		// Verify 4 core top domains + bottom Fleet, with Bots carrying an amber dot and the count when botNeeds > 0
		const railOrder = [...rail.querySelectorAll<HTMLElement>("[data-rail-domain]")].map((el) => el.dataset.railDomain);
		expect(railOrder).toEqual(["agents", "conversations", "bots", "pika", "fleet"]);
		expect(q('[data-rail-dot="bots"]', botsBtn)).not.toBeNull();

		expect(q('[data-rail-dot="pika"]', pikaBtn)).toBeNull();
		expect([botsBtn.textContent, pikaBtn.textContent, fleetBtn.textContent]).toEqual(["Bots2", "Pika Archive", "Fleet"]);

		for (const [btn, domain] of [
			[convBtn, "conversations"],
			[botsBtn, "bots"],
			[pikaBtn, "pika"],
			[fleetBtn, "fleet"],
		] as const) {
			fireEvent.click(btn);
			expect(onSelectDomain).toHaveBeenCalledWith(domain);
		}
		expect(rail.textContent ?? "").not.toMatch(FORBIDDEN_GLYPHS);

		rerender(railEl({ domain: "fleet", botNeeds: 0 }));
		expect(q('[data-rail-domain="fleet"]', container)?.dataset.active).toBe("true");
		for (const sel of ['[data-rail-dot="bots"]', '[data-rail-dot="pika"]']) expect(q(sel, container)).toBeNull();
	});

	it("stays quiet when the fleet is healthy and speaks only of offline machines, never agent attention", () => {
		const { rerender } = render(railEl({ online: 4, nodes: 4, attentionCount: 3, botNeeds: 2 }));

		const trigger = q<HTMLButtonElement>("[data-fleet-trigger]")!;
		expect([trigger.dataset.socketStatus, trigger.dataset.healthTone]).toEqual(["open", "connected"]);
		expect(trigger.textContent).toBe("Fleet");
		expect(q("[data-fleet-state]", trigger)).toBeNull();
		expect(q("[data-health-dot]", trigger)).toBeNull();
		expect(trigger.getAttribute("aria-label")).toBe("Active fleet: Connected · 4 nodes online");
		expect(trigger.dataset.tip).toBe("Active fleet · Connected · 4 nodes online");
		expect([trigger.getAttribute("aria-label"), trigger.dataset.tip, trigger.textContent].join(" ")).not.toMatch(/needs? you/i);

		rerender(railEl({ online: 3, nodes: 4 }));
		expect(trigger.dataset.healthTone).toBe("connected");
		expect(trigger.textContent).toBe("Fleet1 offline");
		const partialState = q("[data-fleet-state]", trigger)!;
		expect(partialState.textContent).toBe("1 offline");
		expect(partialState.parentElement?.className).toContain("text-meta");
		expect(partialState.parentElement?.className).toContain("text-muted");
		const partialDot = q("[data-health-dot='offline']", trigger)!;
		expect(partialDot.dataset.slot).toBe("status-dot");
		expect(partialDot.className).toContain("bg-subtle");
		expect(partialDot.className).toContain("size-1.5");
		expect(trigger.innerHTML).not.toMatch(/yellow|amber/);
		expect(trigger.getAttribute("aria-label")).toBe("Active fleet: Connected · 3 of 4 nodes online");

		rerender(railEl({ online: 0, nodes: 4 }));
		expect(trigger.textContent).toBe("FleetAll offline");
		expect(q("[data-fleet-state]", trigger)?.textContent).toBe("All offline");
		expect(q("[data-health-dot='offline']", trigger)?.className).toContain("bg-subtle");

		rerender(railEl({ online: 0, nodes: 1 }));
		expect(trigger.textContent).toBe("FleetOffline");
		expect(q("[data-fleet-state]", trigger)?.textContent).toBe("Offline");
		expect(q("[data-health-dot='offline']", trigger)?.className).toContain("bg-subtle");

		rerender(railEl({ online: 0, nodes: 0 }));
		expect(trigger.textContent).toBe("Fleet");
		expect(q("[data-fleet-state]", trigger)).toBeNull();
		expect(q("[data-health-dot]", trigger)).toBeNull();
		expect(trigger.getAttribute("aria-label")).toBe("Active fleet: Connected · 0 nodes online");
	});

	it("keeps the transport status when the relay is reconnecting or disconnected", () => {
		const { rerender } = render(railEl({ socket: "closed", online: 0, nodes: 4 }));

		const trigger = q<HTMLButtonElement>("[data-fleet-trigger]")!;
		expect([trigger.dataset.socketStatus, trigger.dataset.healthTone]).toEqual(["closed", "reconnecting"]);
		expect(trigger.textContent).toBe("FleetReconnecting…");
		expect(q("[data-fleet-state]", trigger)?.textContent).toBe("Reconnecting…");
		expect(q('[data-health-dot="reconnecting"]', trigger)?.className).toContain("border-dashed");
		expect(trigger.getAttribute("aria-label")).toBe("Active fleet: Reconnecting…");

		for (const [socket, words] of [
			["loading", "Connecting…"],
			["insecure", "Disconnected"],
			["failed", "Disconnected"],
		] as const) {
			rerender(railEl({ socket, online: 4, nodes: 4 }));
			expect([trigger.dataset.socketStatus, trigger.dataset.healthTone]).toEqual([socket, "reconnecting"]);
			expect(trigger.textContent).toBe(`Fleet${words}`);
			expect(q('[data-health-dot="reconnecting"]', trigger)?.className).toContain("border-dashed");
		}
	});

	it("opens Settings directly from the bottom rail button", () => {
		const onSettings = vi.fn();
		const { rerender } = render(railEl({ onSettings, settingsOpen: false }));

		const settingsBtn = q<HTMLButtonElement>("[data-app-menu-open]")!;
		expect([settingsBtn.getAttribute("aria-pressed"), settingsBtn.dataset.settingsOpen]).toEqual(["false", undefined]);
		fireEvent.click(settingsBtn);
		expect(onSettings).toHaveBeenCalledTimes(1);

		rerender(railEl({ onSettings, settingsOpen: true }));
		const openBtn = q<HTMLButtonElement>("[data-app-menu-open]")!;
		expect([openBtn.getAttribute("aria-pressed"), openBtn.dataset.settingsOpen]).toEqual(["true", "true"]);
	});
});

describe("FleetCanvas", () => {
	it("renders unified live fleet health, paired nodes, renderer notice, and live relay sessions", async () => {
		const server = createFakeServer({ features: ["relay", "nodes"] });
		const [onNotify, onManageNodes] = [vi.fn(), vi.fn()];
		renderWithApi(
			<FleetCanvas
				socket="open"
				online={1}
				nodes={2}
				renderer="no-webgl"
				version="0.4.2"
				revision="abc1234"
				onNotify={onNotify}
				onManageNodes={onManageNodes}
				nodeItems={[
					{ id: "n1", name: "mac-mini", detail: "local", online: true },
					{ id: "n2", name: "gpu-box", detail: "gpu.local", online: false },
				]}
				chatroomsPath="/workspace/chatrooms"
			/>,
			server.fetch,
			"/workspace",
		);

		const canvas = q("[data-fleet-canvas]")!;
		expect(canvas).not.toBeNull();
		expect(canvas.hasAttribute("data-scroll-root")).toBe(true);
		expect(canvas.textContent).toContain("Connected");
		expect(canvas.textContent).toContain("mac-mini");
		expect(canvas.textContent).toContain("gpu-box");
		expect(canvas.textContent).not.toMatch(FORBIDDEN_GLYPHS);
		expect(q("[data-status-nodes]", canvas)?.textContent).toBe("1 of 2 nodes online");
		expect(canvas.textContent).not.toMatch(/needs? you/i);
		expect(q("[data-status-needs]", canvas)).toBeNull();
		expect(q("[data-status-working]", canvas)).toBeNull();
		expect(q("[data-status-failed]", canvas)).toBeNull();
		expect(q('[data-renderer="no-webgl"]', canvas)?.textContent).toContain("DOM renderer");
		expect(q("[data-server-version]", canvas)?.textContent).toBe("pika 0.4.2");

		fireEvent.click(q<HTMLButtonElement>("[data-notify-enable]", canvas)!);
		expect(onNotify).toHaveBeenCalledTimes(1);
		fireEvent.click(q<HTMLButtonElement>("[data-fleet-manage-nodes]", canvas)!);
		expect(onManageNodes).toHaveBeenCalledTimes(1);

		await screen.findByRole("heading", { level: 2, name: /^Active sessions$/i }, firstRender);
		expect((await screen.findByRole("link", { name: /Chatrooms/i })).getAttribute("href")).toBe("/workspace/chatrooms");
	});
});

describe("PikaArchiveView", () => {
	it("renders PikaArchiveSidebar with all 7 pure archive sections and excludes live Active fleet", () => {
		expect(PIKA_ARCHIVE_SECTIONS.map((s) => s.id)).toEqual(["sessions", "herder", "memory", "statistics", "extensions", "arena", "search"]);
		for (const ok of ["sessions", "arena", "search"]) expect(isPikaArchiveSection(ok)).toBe(true);
		for (const bad of ["active", "devices", "publishing", "settings", "unknown"]) expect(isPikaArchiveSection(bad)).toBe(false);
		expect([getPikaArchiveSectionLabel("sessions"), getPikaArchiveSectionLabel("arena"), getPikaArchiveSectionLabel("search")]).toEqual([
			"Sessions",
			"Arena",
			"Search",
		]);

		const onSelectSection = vi.fn();
		const { container, rerender } = render(<PikaArchiveSidebar section="sessions" onSelectSection={onSelectSection} />);

		const sidebar = q("[data-pika-archive-sidebar]", container)!;
		expect(sidebar).not.toBeNull();
		expect(sidebar.textContent).not.toMatch(FORBIDDEN_GLYPHS);

		const sessionsBtn = q<HTMLButtonElement>('[data-pika-section="sessions"]', sidebar)!;
		expect([sessionsBtn.getAttribute("aria-current"), sessionsBtn.dataset.active]).toEqual(["page", "true"]);
		for (const hidden of ["active", "settings", "devices", "publishing"])
			expect(q(`[data-pika-section="${hidden}"]`, container)).toBeNull();

		fireEvent.click(q<HTMLButtonElement>('[data-pika-section="memory"]', sidebar)!);
		expect(onSelectSection).toHaveBeenCalledWith("memory");

		rerender(<PikaArchiveSidebar section="search" onSelectSection={onSelectSection} />);
		expect(q('[data-pika-section="search"]', container)?.getAttribute("aria-current")).toBe("page");
	});

	it("renders embedded archive pages cleanly inside PikaArchiveCanvas with ScrollRootContext", async () => {
		const server = createFakeServer({ features: ["relay", "nodes"] });
		const cases: readonly [PikaArchiveSection, RegExp][] = [
			["sessions", /^Sessions$/i],
			["herder", /^Herder runs$/i],
			["memory", /^Memory$/i],
			["statistics", /^Statistics$/i],
			["extensions", /^Extensions$/i],
			["arena", /^Arena$/i],
			["search", /^Search$/i],
		];

		for (const [section, heading] of cases) {
			const { unmount } = renderWithApi(<PikaArchiveCanvas section={section} />, server.fetch, "/workspace");
			const canvas = q(`[data-pika-archive-canvas="${section}"]`);
			expect(canvas).not.toBeNull();
			expect(canvas?.hasAttribute("data-scroll-root")).toBe(true);
			await screen.findByRole("heading", { level: 1, name: heading }, firstRender);
			unmount();
		}
	}, 15_000);
});

function assertCardShell(card: HTMLElement) {
	expect(card).not.toBeNull();
	const classes = card.className.split(/\s+/);
	for (const cls of [
		"w-[288px]",
		"surface-popover",
		"pointer-events-auto",
		"absolute",
		"top-3",
		"right-3",
		"z-20",
		"max-h-[calc(100%-24px)]",
		"flex",
		"flex-col",
		"overflow-hidden",
		"text-ui",
		"text-ink",
		"select-none",
	])
		expect(classes).toContain(cls);
	for (const cls of [
		"rounded-md",
		"border",
		"border-line",
		"bg-float",
		"h-full",
		"shrink-0",
		"border-l",
		"bg-page",
		"surface-inspector",
		"shadow-inspector",
		"inset-y-0",
		"right-0",
	])
		expect(classes).not.toContain(cls);
	expect(q('[data-highlights-section="overview"]', card)).toBeNull();
	const heading = card.querySelector("h2");
	expect(heading?.textContent).toBe("Inspector");
	expect(heading?.className).toContain("sr-only");
	expect(heading?.parentElement?.className).not.toContain("h-11");
	expect(heading?.parentElement?.className).not.toContain("border-line");
	expect(q("[data-highlights-close]", card)).toBeNull();
	expect(q(".divide-y", card)).toBeNull();
	expect(q(".h-11.border-b", card)).toBeNull();
}

describe("FloatingHighlightsCard", () => {
	it("returns null when closed and renders only a quiet + Terminal row when explicitly opened with nothing active", () => {
		const onClose = vi.fn();
		const onNewTerminal = vi.fn();
		const { container, rerender } = render(<FloatingHighlightsCard open={false} onClose={onClose} />);
		expect(q("[data-floating-highlights]", container)).toBeNull();

		rerender(
			<FloatingHighlightsCard
				open
				onClose={onClose}
				onNewTerminal={onNewTerminal}
				orchestrationState={{
					version: 1,
					sessionId: "s-1",
					updatedAt: 1,
					swarmActive: false,
					board: { version: 1, sessionId: "s-1", updatedAt: 1, cards: [] },
					workers: [],
					herderRuns: [],
					councils: [],
				}}
				processes={[]}
				changedFiles={[]}
			/>,
		);
		const card = q("[data-floating-highlights]", container)!;
		assertCardShell(card);
		expect(q("[data-highlights-empty]", card)).toBeNull();
		expect(card.textContent).not.toContain("Nothing active");
		fireEvent.click(q<HTMLButtonElement>("[data-highlights-terminal-add]", card)!);
		expect(onNewTerminal).toHaveBeenCalledTimes(1);
		fireEvent.keyDown(card, { key: "Escape" });
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("renders Subagents, Processes, and collapsed Changes inside the compact floating window with quiet headings, no Overview duplication, and a Changes drilldown", () => {
		const [onClose, onSelectChangedFile] = [vi.fn(), vi.fn()];
		const { container } = render(
			<FloatingHighlightsCard
				open
				onClose={onClose}
				orchestrationState={{
					version: 1,
					sessionId: "s-1",
					updatedAt: 1,
					swarmActive: false,
					board: { version: 1, sessionId: "s-1", updatedAt: 1, cards: [] },
					workers: [
						{ id: "sub-1", kind: "agent", role: "verifier", status: "running", model: "claude-sonnet-5-5", updatedAt: Date.now() - 60_000 },
						{ id: "sub-2", kind: "agent", role: "parser", status: "done", updatedAt: Date.now() - 120_000 },
					],
					herderRuns: [
						{
							runId: "run-1",
							title: "Release audit",
							status: "running",
							running: true,
							launchActive: false,
							completedSteps: 2,
							totalSteps: 4,
							steps: [],
						},
					],
					councils: [],
				}}
				processes={[
					{
						id: "p-1",
						name: "vitest",
						status: "running",
						urls: ["http://localhost:5173"],
						startedAt: Date.now() - 120_000,
					},
				]}
				changedFiles={[
					{ path: "apps/web/src/lib/api.ts", insertions: 24, deletions: 6 },
					{ path: "apps/web/src/lib/auth.ts", insertions: 8 },
				]}
				worktreeDiffStat={{ added: 32, removed: 6, files: 2 }}
				onSelectChangedFile={onSelectChangedFile}
			/>,
		);

		const card = q("[data-floating-highlights]", container)!;
		assertCardShell(card);
		expect(q("[data-highlights-empty]", card)).toBeNull();

		const headings = [...card.querySelectorAll("h3")];
		expect(headings.map((h) => h.textContent)).toEqual(["Subagents", "Processes"]);
		for (const h of headings) expect(h.className).not.toContain("uppercase");
		const changesRow = q<HTMLButtonElement>('[data-highlights-summary="changes"]', card)!;
		expect(changesRow.textContent).toContain("Changes");
		expect(changesRow.textContent).toContain("2");
		expect(changesRow.textContent).toContain("+32 −6");
		expect(changesRow.querySelector(".tnum")?.className).not.toContain("rounded-full");
		// Collapsed overview never expands filenames inline.
		expect(card.querySelectorAll("[data-highlights-file]")).toHaveLength(0);

		expect(q('[data-highlights-subagent="sub-1"]', card)?.textContent).toContain("verifier");
		expect(q('[data-highlights-herder="run-1"]', card)?.textContent).toContain("Release audit");
		expect(q('[data-highlights-herder="run-1"]', card)?.textContent).not.toContain("2/4");
		expect(q('[data-highlights-subagents-done]', card)?.textContent).toContain("1 done");
		expect(q('[data-highlights-process="p-1"]', card)?.textContent).toContain("vitest");
		expect(q('[data-highlights-process-port=":5173"]', card)?.textContent).toBe(":5173");

		// Clicking Changes opens the in-card file list drilldown.
		fireEvent.click(changesRow);
		expect(card.getAttribute("data-inspector-mode")).toBe("changes");
		const apiFileBtn = q<HTMLButtonElement>('[data-highlights-file="apps/web/src/lib/api.ts"]', card)!;
		expect(apiFileBtn.textContent).toContain("api.ts");
		expect(apiFileBtn.textContent).toContain("+24 −6");
		expect(apiFileBtn.querySelector('[data-file-icon="typescript"]')).not.toBeNull();
		fireEvent.click(apiFileBtn);
		expect(onSelectChangedFile).toHaveBeenCalledWith("apps/web/src/lib/api.ts");

		// Escape backs out to overview first, then closes on the next Escape.
		fireEvent.keyDown(card, { key: "Escape" });
		expect(card.getAttribute("data-inspector-mode")).toBe("overview");
		expect(onClose).not.toHaveBeenCalled();
		fireEvent.keyDown(card, { key: "Escape" });
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(card.textContent ?? "").not.toMatch(FORBIDDEN_GLYPHS);
	});

	it("closes the floating overview on Escape, folds settled workers, and shows deletions-only diff totals", () => {
		const onClose = vi.fn();
		const { container } = render(
			<FloatingHighlightsCard
				open
				onClose={onClose}
				orchestrationState={{
					version: 1,
					sessionId: "s-1",
					updatedAt: 1,
					swarmActive: false,
					board: { version: 1, sessionId: "s-1", updatedAt: 1, cards: [] },
					workers: [
						{ id: "w-1", kind: "agent", role: "worker-1", description: "One", status: "done", updatedAt: Date.now() - 60_000 },
						{ id: "w-2", kind: "agent", role: "worker-2", description: "Two", status: "done", updatedAt: Date.now() - 120_000 },
					],
					herderRuns: [],
					councils: [],
				}}
				changedFiles={[{ path: "src/removed.ts", insertions: 0, deletions: 11 }]}
				worktreeDiffStat={{ added: 0, removed: 11, files: 1 }}
			/>,
		);
		expect(q('[data-highlights-section="overview"]', container)).toBeNull();
		expect(q('[data-highlights-section="subagents"]', container)?.textContent).toContain("2 done");
		expect(q('[data-highlights-summary="changes"]', container)?.textContent).toContain("−11");
		expect(q('[data-highlights-summary="changes"]', container)?.textContent).not.toContain("+0");
		const card = q("[data-floating-highlights]", container)!;
		fireEvent.keyDown(card, { key: "Escape" });
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("renders current-worktree Terminals with blue running dots, folds other worktrees, and keeps select/new/restart/kill actions", () => {
		const onSelectTerminal = vi.fn();
		const onNewTerminal = vi.fn();
		const onKillTerminal = vi.fn();
		const onRestartTerminal = vi.fn();
		const runningTerm: TerminalInfo = {
			terminalId: "t-live",
			title: "vite",
			label: "Dev Server",
			cwd: "/Users/dev/Code/pika",
			cols: 80,
			rows: 24,
			pid: 1234,
			createdAt: Date.now() - 60_000,
			argv: ["zsh"],
		};
		const exitedTerm: TerminalInfo = {
			terminalId: "t-exited",
			title: "cargo test",
			cwd: "/Users/dev/Code/pika-feat",
			cols: 80,
			rows: 24,
			pid: 5678,
			createdAt: Date.now() - 300_000,
			argv: ["zsh"],
			exited: { code: 1, signal: null },
		};

		const { container } = render(
			<FloatingHighlightsCard
				open
				onClose={vi.fn()}
				home="/Users/dev"
				terminals={[
					{ terminal: runningTerm, inCurrentWorktree: true, active: true },
					{ terminal: exitedTerm, worktreeLabel: "feat/terms", inCurrentWorktree: false },
				]}
				onSelectTerminal={onSelectTerminal}
				onNewTerminal={onNewTerminal}
				onKillTerminal={onKillTerminal}
				onRestartTerminal={onRestartTerminal}
			/>,
		);

		const section = q('[data-highlights-section="terminals"]', container)!;
		expect(section).not.toBeNull();
		expect(q('[data-highlights-toggle="terminals"] .tnum', section)?.textContent).toBe("1");
		expect(q('[data-highlights-terminal="t-live"]', section)?.getAttribute("aria-current")).toBe("true");
		const liveRow = q('[data-highlights-terminal="t-live"]', section)!;
		expect(liveRow.textContent).toContain("Dev Server");
		expect(liveRow.textContent).toContain("1m");
		expect(liveRow.textContent).not.toContain("ago");
		expect(liveRow.getAttribute("data-tip")).toContain("~/Code/pika");
		expect(q(".bg-blue-glyph", liveRow)).not.toBeNull();
		expect(q(".bg-green-glyph", liveRow)).toBeNull();
		// Other-worktree terminals fold behind one quiet disclosure row.
		expect(q('[data-highlights-terminal="t-exited"]', section)).toBeNull();
		const otherRow = q<HTMLButtonElement>("[data-highlights-other-worktrees]", section)!;
		expect(otherRow.textContent).toContain("1 in other worktrees");

		fireEvent.click(q<HTMLButtonElement>('[data-highlights-terminal="t-live"]', section)!);
		expect(onSelectTerminal).toHaveBeenCalledWith("t-live");
		fireEvent.click(q<HTMLButtonElement>("[data-highlights-new-terminal]", section)!);
		expect(onNewTerminal).toHaveBeenCalledTimes(1);
		expect(q('[data-highlights-restart-terminal="t-live"]', section)).toBeNull();
		fireEvent.click(q<HTMLButtonElement>('[data-highlights-kill-terminal="t-live"]', section)!);
		expect(onKillTerminal).toHaveBeenCalledWith(runningTerm);

		// Opening other worktrees shows the exited terminal with its worktree label and actions.
		fireEvent.click(otherRow);
		const card = q("[data-floating-highlights]", container)!;
		expect(card.getAttribute("data-inspector-mode")).toBe("other-terminals");
		const otherView = q("[data-inspector-other-terminals-view]", card)!;
		const exitedRow = q('[data-highlights-terminal="t-exited"]', otherView)!;
		expect(q("[data-terminal-worktree]", otherView)?.textContent).toContain("feat/terms");
		expect(exitedRow.textContent).toContain("exit 1");
		const exitBadge = exitedRow.querySelector("span.tnum");
		expect(exitBadge?.textContent).toBe("exit 1");
		expect(exitBadge?.className).toContain("text-red");
		expect(q('[data-highlights-restart-terminal="t-exited"]', otherView)).not.toBeNull();
		fireEvent.click(q<HTMLButtonElement>('[data-highlights-restart-terminal="t-exited"]', otherView)!);
		expect(onRestartTerminal).toHaveBeenCalledWith(exitedTerm);
	});

	it("keeps terminal exit status visible alongside touch action buttons with hover:none right padding", () => {
		const exitedTerm: TerminalInfo = {
			terminalId: "t-touch-exit",
			title: "cargo test",
			label: "Tests",
			cwd: "/Users/dev/Code/pika",
			cols: 80,
			rows: 24,
			pid: 4321,
			createdAt: Date.now() - 120_000,
			argv: ["zsh"],
			exited: { code: 1, signal: null },
		};
		const runningTerm: TerminalInfo = {
			terminalId: "t-touch-run",
			title: "vite",
			label: "Dev",
			cwd: "/Users/dev/Code/pika",
			cols: 80,
			rows: 24,
			pid: 4322,
			createdAt: Date.now() - 120_000,
			argv: ["zsh"],
		};
		const { container } = render(
			<FloatingHighlightsCard
				open
				onClose={vi.fn()}
				terminals={[{ terminal: exitedTerm }, { terminal: runningTerm }]}
				onKillTerminal={vi.fn()}
				onRestartTerminal={vi.fn()}
			/>,
		);

		const exitedRow = q<HTMLButtonElement>('[data-highlights-terminal="t-touch-exit"]', container)!;
		const exitBadge = exitedRow.querySelector("span.tnum")!;
		expect(exitBadge.textContent).toBe("exit 1");
		expect(exitBadge.className).toContain("text-red");
		expect(exitBadge.className).not.toContain("[@media(hover:none)]:hidden");
		expect(exitedRow.closest("li")?.className).toContain("[@media(hover:none)]:pr-14");
		expect(q('[data-highlights-restart-terminal="t-touch-exit"]', container)).not.toBeNull();

		const runningRow = q<HTMLButtonElement>('[data-highlights-terminal="t-touch-run"]', container)!;
		const runningStatus = runningRow.querySelector("span.tnum")!;
		expect(runningStatus.textContent).toBe("2m");
		expect(runningStatus.className).not.toContain("[@media(hover:none)]:hidden");
		expect(runningRow.closest("li")?.className).toContain("[@media(hover:none)]:pr-8");
	});
});

describe("projectTerminalsFor", () => {
	it("includes only terminals belonging to the active project across its worktrees, sorted live-first and current-worktree-first", () => {
		const mainPath = "/home/dev/pika";
		const wtPath = "/home/dev/pika-feat";
		const otherPath = "/home/dev/other-repo";
		const pikaCheckout = gitCheckout("a", mainPath, {
			name: "pika",
			worktrees: [worktree(mainPath, "main", { isMain: true }), worktree(wtPath, "feat/ui")],
		});
		const otherCheckout = gitCheckout("b", otherPath, {
			name: "other-repo",
			worktrees: [worktree(otherPath, "main", { isMain: true })],
		});
		const rail = railNode("n1", [pikaCheckout, otherCheckout], {
			keyOf: () => null,
			rows: new Map(),
		});
		const activePlace = placeKey(pikaCheckout.id, mainPath);

		const makeTerm = (id: string, overrides: Partial<TerminalInfo>): TerminalInfo => ({
			terminalId: id,
			title: "zsh",
			cwd: mainPath,
			cols: 80,
			rows: 24,
			pid: 100,
			createdAt: 1000,
			argv: ["zsh"],
			...overrides,
		});

		const result = projectTerminalsFor({
			place: activePlace,
			rail,
			home: "/home/dev",
			terminals: [
				makeTerm("t-other-repo", { cwd: otherPath, checkoutId: otherCheckout.id, worktreePath: otherPath, createdAt: 5000 }),
				makeTerm("t-exited-main", {
					cwd: mainPath,
					checkoutId: pikaCheckout.id,
					worktreePath: mainPath,
					createdAt: 4000,
					exited: { code: 0, signal: null },
				}),
				makeTerm("t-live-wt", { cwd: `${wtPath}/apps/web`, checkoutId: pikaCheckout.id, worktreePath: wtPath, createdAt: 3000 }),
				makeTerm("t-live-main-sub", { cwd: `${mainPath}/crates`, createdAt: 2000 }),
				makeTerm("t-live-main-new", { cwd: mainPath, checkoutId: pikaCheckout.id, worktreePath: mainPath, createdAt: 4500 }),
			],
		});

		expect(result.map((r) => r.terminal.terminalId)).toEqual(["t-live-main-new", "t-live-main-sub", "t-live-wt", "t-exited-main"]);
		expect(result[0]?.inCurrentWorktree).toBe(true);
		expect(result[0]?.worktreeLabel).toBe("main");
		expect(result[2]?.inCurrentWorktree).toBe(false);
		expect(result[2]?.worktreeLabel).toBe("feat/ui");
	});
});

describe("WorkspaceTopStrip", () => {
	it("renders a calm 44px hairline top strip with borderless status and a quiet activity dot on the closed Inspector toggle", () => {
		const onToggle = vi.fn();
		const { container, rerender } = render(
			<WorkspaceTopStrip
				domain="agents"
				majorMode="agent"
				title="Refactor tokens"
				statusBadge={<span data-pane-badge="working">Working</span>}
				place={{ label: "pika · main", onOpen: vi.fn() }}
				highlights={{ open: false, onToggle, hasActivity: true }}
			/>,
		);

		const bar = q("[data-workspace-bar]", container)!;
		for (const cls of ["h-11", "border-b", "border-line"]) expect(bar.className).toContain(cls);
		expect(q("[data-highlights-activity-dot]", bar)).not.toBeNull();
		fireEvent.click(q<HTMLButtonElement>("[data-toggle-highlights]", bar)!);
		expect(onToggle).toHaveBeenCalledTimes(1);

		rerender(
			<WorkspaceTopStrip
				domain="agents"
				majorMode="agent"
				title="Refactor tokens"
				highlights={{ open: true, onToggle, hasActivity: true }}
			/>,
		);
		expect(q("[data-highlights-activity-dot]", container)).toBeNull();
	});

	it("keeps title and branch identity on the left, places runtime status in the right cluster, hides Idle, and renders a quiet sleep icon for Hibernated", () => {
		const baseAgent = makeAgent({
			agentId: "ag-top-1",
			sessionId: "sess-top-1",
			rootSessionId: "sess-top-1",
			kind: "agent",
			name: "carrel",
			cwd: "/Users/dev/Code/carrel",
			createdAt: Date.now() - 60_000,
			updatedAt: Date.now(),
		});
		const strip = (runState: AgentRunState) => (
			<WorkspaceTopStrip
				domain="agents"
				majorMode="agent"
				title="carrel"
				place={{ label: "79c8869 carrel", onOpen: vi.fn() }}
				statusBadge={<AgentStatusBadge agent={{ ...baseAgent, runState }} runState={runState} />}
			/>
		);

		const { container, rerender } = render(strip("idle"));
		const [identity, right] = [q("[data-workspace-identity]", container)!, q("[data-workspace-right]", container)!];
		expect(q("[data-workspace-title]", identity)?.textContent).toBe("carrel");
		expect(q("[data-workspace-place]", identity)?.textContent).toContain("79c8869 carrel");
		expect(q("[data-pane-badge]", identity)).toBeNull();
		expect(q("[data-agent-header-status]", right)).toBeNull();

		rerender(strip("hibernated"));
		expect(q("[data-agent-header-status]", identity)).toBeNull();
		const hibBadge = q("[data-agent-header-status='hibernated']", right)!;
		expect(hibBadge).not.toBeNull();
		expect(hibBadge.textContent?.trim()).toBe("Hibernated");
		expect(hibBadge.getAttribute("data-tip")).toContain("Hibernated");
		expect(hibBadge.getAttribute("data-tip")).toContain("0 MB RAM");

		for (const [state, label] of [
			["running", "Working"],
			["waiting_approval", "Needs approval"],
		] as const) {
			rerender(strip(state));
			expect(q(`[data-agent-header-status='${state}']`, right)?.textContent).toContain(label);
		}
	});
});
