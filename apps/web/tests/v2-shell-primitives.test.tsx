import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { storageKey } from "../src/lib/storage";
import { ActivityRail, type ActivityRailProps } from "../src/nodes/chrome/ActivityRail";
import {
	getPikaArchiveSectionLabel,
	isPikaArchiveSection,
	PIKA_ARCHIVE_SECTIONS,
	PikaArchiveCanvas,
	PikaArchiveSidebar,
	type PikaArchiveSection,
} from "../src/nodes/chrome/PikaArchiveView";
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
import { firstRender, renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";

const FORBIDDEN_GLYPHS = /[⚡🛡💬⚠⊕⊞◔]/u;

afterEach(() => {
	cleanup();
	for (const meta of document.querySelectorAll('meta[name="pika-base"], meta[name="pika-storage-base"]')) {
		meta.remove();
	}
});

describe("majorMode", () => {
	it("defines all five Emacs-inspired Major Modes with complete metadata and type guards", () => {
		expect(DEFAULT_MAJOR_MODE).toBe("agent");
		expect(DEFAULT_SHELL_DOMAIN).toBe("agents");
		expect(MAJOR_MODES.map((m) => m.id)).toEqual(["agent", "code", "writing", "browser", "desktop"]);

		for (const mode of MAJOR_MODES) {
			expect(mode.label.length).toBeGreaterThan(0);
			expect(mode.shortLabel.length).toBeGreaterThan(0);
			expect(mode.sidebarHeading.length).toBeGreaterThan(0);
			expect(mode.shortcutHint.length).toBeGreaterThan(0);
			expect(getMajorModeMeta(mode.id)).toEqual(mode);
			expect(isMajorMode(mode.id)).toBe(true);
		}

		expect(isMajorMode("unknown")).toBe(false);
		expect(isMajorMode(null)).toBe(false);
		expect(isMajorMode(123)).toBe(false);

		expect(isShellDomain("agents")).toBe(true);
		expect(isShellDomain("conversations")).toBe(true);
		expect(isShellDomain("chatrooms")).toBe(true);
		expect(isShellDomain("pika")).toBe(true);
		expect(isShellDomain("dashboard")).toBe(false);
	});

	it("persists and loads per-session Major Mode via base-scoped storageKey", () => {
		expect(loadSessionMajorMode(undefined)).toBe("agent");
		expect(loadSessionMajorMode("   ")).toBe("agent");
		expect(loadSessionMajorMode("node-1:agent-1")).toBe("agent");

		saveSessionMajorMode("node-1:agent-1", "writing");
		saveSessionMajorMode("node-1:agent-2", "code");

		expect(loadSessionMajorMode("node-1:agent-1")).toBe("writing");
		expect(loadSessionMajorMode("node-1:agent-2")).toBe("code");
		expect(loadSessionMajorMode("node-1:agent-3")).toBe("agent");

		// Verifies base-scoped keying through `storageKey`.
		const meta = document.createElement("meta");
		meta.name = "pika-base";
		meta.content = "/sub";
		document.head.appendChild(meta);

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
		expect(loadSessionMajorMode("s1")).toBe("agent");
		expect(loadSessionMajorMode("s2")).toBe("code");
	});

	it("bounds persisted session entries to MAX_SESSION_MAJOR_MODES keeping most recent entries", () => {
		for (let i = 0; i < MAX_SESSION_MAJOR_MODES + 5; i += 1) {
			saveSessionMajorMode(`session-${i}`, "code");
		}
		expect(loadSessionMajorMode("session-0")).toBe("agent");
		expect(loadSessionMajorMode("session-4")).toBe("agent");
		expect(loadSessionMajorMode("session-5")).toBe("code");
		expect(loadSessionMajorMode(`session-${MAX_SESSION_MAJOR_MODES + 4}`)).toBe("code");
	});
});

function railProps(overrides: Partial<ActivityRailProps> = {}): ActivityRailProps {
	return {
		domain: "agents",
		onSelectDomain: vi.fn(),
		socket: "open",
		online: 2,
		nodes: 2,
		theme: "light",
		onTheme: vi.fn(),
		onHelp: vi.fn(),
		...overrides,
	};
}

describe("ActivityRail", () => {
	it("renders 56px rail with macOS drag clearance, 20px domain icons, active indicator pill, and subtle activity dots without pill badges", () => {
		const onSelectDomain = vi.fn();
		const { container, rerender } = render(
			<ActivityRail
				{...railProps({
					domain: "agents",
					onSelectDomain,
					darwinDesktop: true,
					onlineSessions: 3,
					unreadChatrooms: true,
				})}
			/>,
		);

		const rail = container.querySelector<HTMLElement>("[data-activity-rail]");
		expect(rail).not.toBeNull();
		expect(rail!.className).toContain("w-[56px]");
		expect(rail!.querySelector("[data-electron-drag]")).not.toBeNull();

		const agentsBtn = rail!.querySelector<HTMLButtonElement>('[data-rail-domain="agents"]')!;
		const convBtn = rail!.querySelector<HTMLButtonElement>('[data-rail-domain="conversations"]')!;
		const chatBtn = rail!.querySelector<HTMLButtonElement>('[data-rail-domain="chatrooms"]')!;
		const pikaBtn = rail!.querySelector<HTMLButtonElement>('[data-rail-domain="pika"]')!;

		expect(agentsBtn.getAttribute("aria-pressed")).toBe("true");
		expect(agentsBtn.querySelector("[data-rail-active-pill]")).not.toBeNull();
		expect(agentsBtn.querySelector("svg")?.getAttribute("width")).toBe("20");
		expect(convBtn.getAttribute("aria-pressed")).toBe("false");
		expect(convBtn.querySelector("[data-rail-active-pill]")).toBeNull();
		expect(chatBtn.getAttribute("aria-pressed")).toBe("false");
		expect(pikaBtn.getAttribute("aria-pressed")).toBe("false");

		// Subtle 5px indicator dots only, zero noisy numeric badge pills on the rail itself.
		expect(chatBtn.querySelector('[data-rail-dot="chatrooms"]')).not.toBeNull();
		expect(pikaBtn.querySelector('[data-rail-dot="pika"]')).not.toBeNull();
		expect(pikaBtn.textContent?.trim()).toBe("");
		expect(chatBtn.textContent?.trim()).toBe("");

		fireEvent.click(convBtn);
		expect(onSelectDomain).toHaveBeenCalledWith("conversations");
		fireEvent.click(chatBtn);
		expect(onSelectDomain).toHaveBeenCalledWith("chatrooms");
		fireEvent.click(pikaBtn);
		expect(onSelectDomain).toHaveBeenCalledWith("pika");

		// No emoji / raw Unicode glyph hacks in chrome.
		expect(rail!.textContent ?? "").not.toMatch(FORBIDDEN_GLYPHS);

		rerender(<ActivityRail {...railProps({ darwinDesktop: false, onlineSessions: 0, unreadChatrooms: false })} />);
		expect(container.querySelector("[data-electron-drag]")).toBeNull();
		expect(container.querySelector('[data-rail-dot="chatrooms"]')).toBeNull();
		expect(container.querySelector('[data-rail-dot="pika"]')).toBeNull();
	});

	it("reflects socket, needs, and failed health tones on the status dot and opens the health popover", async () => {
		const onNotify = vi.fn();
		const { rerender } = render(
			<ActivityRail
				{...railProps({
					socket: "open",
					online: 1,
					nodes: 2,
					needs: 1,
					failed: 0,
					working: 3,
					renderer: "no-webgl",
					version: "0.4.2",
					revision: "abc1234",
					onNotify,
					nodeItems: [
						{ id: "n1", name: "mac-mini", detail: "Local", online: true },
						{ id: "n2", name: "gpu-box", detail: "Offline", online: false },
					],
				})}
			/>,
		);

		const trigger = document.querySelector<HTMLButtonElement>("[data-health-trigger]")!;
		expect(trigger.dataset.socketStatus).toBe("open");
		expect(trigger.dataset.healthTone).toBe("needs");

		fireEvent.click(trigger);
		const popover = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-health-popover]");
			if (!el) throw new Error("health popover did not open");
			return el;
		});

		expect(popover.textContent).toContain("Connected");
		expect(popover.querySelector("[data-status-nodes]")?.textContent).toBe("1 of 2 nodes online");
		expect(popover.querySelector("[data-status-needs]")?.textContent).toBe("1 needs you");
		expect(popover.querySelector("[data-status-working]")?.textContent).toBe("3 working");
		expect(popover.querySelector('[data-renderer="no-webgl"]')?.textContent).toContain("DOM renderer");
		expect(popover.querySelector("[data-server-version]")?.textContent).toBe("pika 0.4.2");
		expect(popover.textContent).toContain("mac-mini");
		expect(popover.textContent).not.toMatch(FORBIDDEN_GLYPHS);

		const notifyBtn = popover.querySelector<HTMLButtonElement>("[data-notify-enable]")!;
		fireEvent.click(notifyBtn);
		expect(onNotify).toHaveBeenCalledTimes(1);
		await waitFor(() => expect(document.querySelector("[data-health-popover]")).toBeNull());

		// Failed takes priority over needs -> red dot.
		rerender(<ActivityRail {...railProps({ socket: "open", online: 2, nodes: 2, needs: 2, failed: 1 })} />);
		expect(document.querySelector<HTMLElement>("[data-health-trigger]")?.dataset.healthTone).toBe("failed");

		// Reconnecting socket -> dashed dot.
		rerender(<ActivityRail {...railProps({ socket: "closed", online: 0, nodes: 2, needs: 1, failed: 1 })} />);
		const reconnectingTrigger = document.querySelector<HTMLElement>("[data-health-trigger]")!;
		expect(reconnectingTrigger.dataset.socketStatus).toBe("closed");
		expect(reconnectingTrigger.dataset.healthTone).toBe("reconnecting");
		expect(reconnectingTrigger.querySelector('[data-health-dot="reconnecting"]')?.className).toContain("border-dashed");
	});

	it("toggles theme and exposes Settings, Providers & Models, Keyboard shortcuts, Documentation, and Sign out in the app menu", async () => {
		const onTheme = vi.fn();
		const onSettings = vi.fn();
		const onModels = vi.fn();
		const onHelp = vi.fn();
		const onDocs = vi.fn();
		const onSignOut = vi.fn();

		const { rerender } = render(
			<ActivityRail
				{...railProps({
					theme: "light",
					onTheme,
					onSettings,
					onModels,
					onHelp,
					onDocs,
					onSignOut,
				})}
			/>,
		);

		const themeBtn = document.querySelector<HTMLButtonElement>("[data-theme-toggle]")!;
		expect(themeBtn.getAttribute("aria-label")).toBe("Switch to dark theme");
		fireEvent.click(themeBtn);
		expect(onTheme).toHaveBeenCalledTimes(1);

		rerender(
			<ActivityRail
				{...railProps({
					theme: "dark",
					onTheme,
					onSettings,
					onModels,
					onHelp,
					onDocs,
					onSignOut,
				})}
			/>,
		);
		expect(document.querySelector<HTMLButtonElement>("[data-theme-toggle]")?.getAttribute("aria-label")).toBe("Switch to light theme");

		const openAppMenu = async () => {
			fireEvent.click(document.querySelector<HTMLButtonElement>("[data-app-menu-open]")!);
			return waitFor(() => {
				const el = document.querySelector<HTMLElement>("[data-app-menu]");
				if (!el) throw new Error("app menu did not open");
				return el;
			});
		};

		let menu = await openAppMenu();
		expect(menu.textContent).not.toMatch(FORBIDDEN_GLYPHS);
		fireEvent.click(within(menu).getByRole("menuitem", { name: "Settings" }));
		expect(onSettings).toHaveBeenCalledTimes(1);

		menu = await openAppMenu();
		fireEvent.click(within(menu).getByRole("menuitem", { name: "Providers & Models" }));
		expect(onModels).toHaveBeenCalledTimes(1);

		menu = await openAppMenu();
		const keysItem = menu.querySelector<HTMLElement>("[data-keys-open]")!;
		expect(keysItem).not.toBeNull();
		fireEvent.click(keysItem);
		expect(onHelp).toHaveBeenCalledTimes(1);

		menu = await openAppMenu();
		fireEvent.click(within(menu).getByRole("menuitem", { name: "Documentation" }));
		expect(onDocs).toHaveBeenCalledTimes(1);

		menu = await openAppMenu();
		const signOutItem = menu.querySelector<HTMLElement>("[data-sign-out]")!;
		expect(signOutItem).not.toBeNull();
		fireEvent.click(signOutItem);
		expect(onSignOut).toHaveBeenCalledTimes(1);

		// Optional callbacks omitted -> Providers & Models and Sign out are omitted cleanly.
		rerender(<ActivityRail {...railProps({ onHelp })} />);
		menu = await openAppMenu();
		expect(within(menu).queryByRole("menuitem", { name: "Providers & Models" })).toBeNull();
		expect(menu.querySelector("[data-sign-out]")).toBeNull();
	});
});

describe("PikaArchiveView", () => {
	it("renders PikaArchiveSidebar with all 9 flat sections and plain tabular online count beside Active fleet", () => {
		expect(PIKA_ARCHIVE_SECTIONS.map((s) => s.id)).toEqual([
			"sessions",
			"active",
			"herder",
			"memory",
			"statistics",
			"extensions",
			"devices",
			"search",
			"publishing",
		]);
		expect(isPikaArchiveSection("sessions")).toBe(true);
		expect(isPikaArchiveSection("publishing")).toBe(true);
		expect(isPikaArchiveSection("settings")).toBe(false);
		expect(isPikaArchiveSection("unknown")).toBe(false);
		expect(getPikaArchiveSectionLabel("active")).toBe("Active fleet");
		expect(getPikaArchiveSectionLabel("publishing")).toBe("Publishing");

		const onSelectSection = vi.fn();
		const onCollapse = vi.fn();
		const { container, rerender } = render(
			<PikaArchiveSidebar section="sessions" onSelectSection={onSelectSection} onlineSessions={4} onCollapse={onCollapse} />,
		);

		const sidebar = container.querySelector<HTMLElement>("[data-pika-archive-sidebar]")!;
		expect(sidebar).not.toBeNull();
		expect(sidebar.textContent).not.toMatch(FORBIDDEN_GLYPHS);

		const sessionsBtn = sidebar.querySelector<HTMLButtonElement>('[data-pika-section="sessions"]')!;
		expect(sessionsBtn.getAttribute("aria-current")).toBe("page");
		expect(sessionsBtn.dataset.active).toBe("true");

		const activeBtn = sidebar.querySelector<HTMLButtonElement>('[data-pika-section="active"]')!;
		const countEl = activeBtn.querySelector<HTMLElement>("[data-archive-online-count]")!;
		expect(countEl.textContent).toBe("4");
		expect(countEl.className).toContain("tnum");

		fireEvent.click(activeBtn);
		expect(onSelectSection).toHaveBeenCalledWith("active");

		fireEvent.click(screen.getByRole("button", { name: "Hide sidebar" }));
		expect(onCollapse).toHaveBeenCalledTimes(1);

		rerender(<PikaArchiveSidebar section="publishing" onSelectSection={onSelectSection} onlineSessions={0} showActive={false} />);
		expect(container.querySelector('[data-pika-section="active"]')).toBeNull();
		expect(container.querySelector('[data-pika-section="settings"]')).toBeNull();
		expect(container.querySelector('[data-pika-section="publishing"]')?.getAttribute("aria-current")).toBe("page");
	});

	it("renders embedded dashboard pages cleanly inside PikaArchiveCanvas with ScrollRootContext", async () => {
		const server = createFakeServer({ features: ["relay", "nodes"] });

		const cases: readonly { section: PikaArchiveSection; heading: RegExp }[] = [
			{ section: "sessions", heading: /^Sessions$/i },
			{ section: "active", heading: /^Active sessions$/i },
			{ section: "herder", heading: /^Herder runs$/i },
			{ section: "memory", heading: /^Memory$/i },
			{ section: "statistics", heading: /^Statistics$/i },
			{ section: "extensions", heading: /^Extensions$/i },
			{ section: "devices", heading: /^Nodes$/i },
			{ section: "search", heading: /^Search$/i },
			{ section: "publishing", heading: /^Publishing$/i },
		];

		for (const item of cases) {
			const { unmount } = renderWithApi(
				<PikaArchiveCanvas section={item.section} chatroomsPath="/workspace/chatrooms" />,
				server.fetch,
				"/workspace",
			);
			const canvas = document.querySelector<HTMLElement>(`[data-pika-archive-canvas="${item.section}"]`);
			expect(canvas).not.toBeNull();
			expect(canvas?.hasAttribute("data-scroll-root")).toBe(true);
			await screen.findByRole("heading", { level: 1, name: item.heading }, firstRender);
			if (item.section === "active") {
				const chatroomsLink = await screen.findByRole("link", { name: /Chatrooms/i });
				expect(chatroomsLink.getAttribute("href")).toBe("/workspace/chatrooms");
			}
			unmount();
		}
	}, 15_000);
});

describe("FloatingHighlightsCard", () => {
	it("returns null when closed or when every section is empty", () => {
		const { container, rerender } = render(<FloatingHighlightsCard open={false} onClose={vi.fn()} modeLabel="Interactive" runState="idle" />);
		expect(container.querySelector("[data-floating-highlights]")).toBeNull();

		rerender(
			<FloatingHighlightsCard
				open
				onClose={vi.fn()}
				modeLabel=""
				runState=""
				subagentsTelemetry={{ agents: [] }}
				herderRuns={{}}
				processes={[]}
				changedFiles={[]}
			/>,
		);
		expect(container.querySelector("[data-floating-highlights]")).toBeNull();
	});

	it("renders only non-empty sections with quiet title-case headings, no emojis, and clickable changed files", () => {
		const onClose = vi.fn();
		const onSelectChangedFile = vi.fn();

		const { container, rerender } = render(
			<FloatingHighlightsCard
				open
				onClose={onClose}
				modeLabel="Selfdrive"
				runState="running"
				contextUsage={{ tokens: 64_000, contextWindow: 200_000, percent: 32 }}
				subagentsTelemetry={{ agents: [] }}
				herderRuns={{}}
				processes={[]}
				changedFiles={[]}
				onSelectChangedFile={onSelectChangedFile}
			/>,
		);

		const card = container.querySelector<HTMLElement>("[data-floating-highlights]")!;
		expect(card).not.toBeNull();
		expect(card.className).toContain("w-[224px]");
		expect(card.className).toContain("rounded-[6px]");

		// Only Overview renders when other sections are empty.
		expect(card.querySelector('[data-highlights-section="overview"]')).not.toBeNull();
		expect(card.querySelector('[data-highlights-section="subagents"]')).toBeNull();
		expect(card.querySelector('[data-highlights-section="tasks"]')).toBeNull();
		expect(card.querySelector('[data-highlights-section="changes"]')).toBeNull();

		expect(card.querySelector("[data-highlights-mode]")?.textContent).toBe("Selfdrive");
		expect(card.querySelector('[data-highlights-run-state="running"]')?.textContent).toContain("Working");
		expect(card.querySelector("[data-highlights-context]")?.textContent).toContain("32%");

		// Now populate all four sections.
		rerender(
			<FloatingHighlightsCard
				open
				onClose={onClose}
				modeLabel="Selfdrive"
				runState="waiting_approval"
				contextUsage={{ tokens: 128_000, contextWindow: 200_000, percent: 64 }}
				subagentsTelemetry={{
					agents: [
						{ id: "sub-1", name: "verifier", state: "running" },
						{ id: "sub-2", name: "parser", state: "completed" },
					],
				}}
				herderRuns={{
					"run-1": { title: "Release audit", status: "running", completedSteps: 2, totalSteps: 4 },
				}}
				processes={[{ id: "p-1", name: "vitest", status: "passed" }]}
				changedFiles={[
					{ path: "apps/web/src/lib/api.ts", insertions: 24, deletions: 6 },
					{ path: "apps/web/src/lib/auth.ts", insertions: 8 },
				]}
				onSelectChangedFile={onSelectChangedFile}
			/>,
		);

		const headings = [...card.querySelectorAll("h3")].map((h) => h.textContent);
		expect(headings).toEqual(["Overview", "Subagents", "Tasks", "Changes"]);
		for (const heading of card.querySelectorAll("h3")) {
			expect(heading.className).not.toContain("uppercase");
		}

		expect(card.querySelector('[data-highlights-subagent="sub-1"]')?.textContent).toContain("verifier");
		expect(card.querySelector('[data-highlights-herder="run-1"]')?.textContent).toContain("2/4");
		expect(card.querySelector('[data-highlights-process="p-1"]')?.textContent).toContain("vitest");

		const apiFileBtn = card.querySelector<HTMLButtonElement>('[data-highlights-file="apps/web/src/lib/api.ts"]')!;
		expect(apiFileBtn.textContent).toContain("api.ts");
		expect(apiFileBtn.textContent).toContain("+24 -6");
		fireEvent.click(apiFileBtn);
		expect(onSelectChangedFile).toHaveBeenCalledWith("apps/web/src/lib/api.ts");

		fireEvent.click(card.querySelector<HTMLButtonElement>("[data-highlights-close]")!);
		expect(onClose).toHaveBeenCalledTimes(1);

		// Anti-Slop craft check: zero emojis or raw Unicode glyph hacks.
		expect(card.textContent ?? "").not.toMatch(FORBIDDEN_GLYPHS);
	});

	it("keeps the close button accessible even when Overview is omitted and supports numeric subagent summaries and deletions-only diffs", () => {
		const onClose = vi.fn();
		const { container } = render(
			<FloatingHighlightsCard
				open
				onClose={onClose}
				subagentsTelemetry={{ active: 2 }}
				changedFiles={[{ path: "src/removed.ts", insertions: 0, deletions: 11 }]}
			/>,
		);

		expect(container.querySelector('[data-highlights-section="overview"]')).toBeNull();
		expect(container.querySelector('[data-highlights-section="subagents"]')?.textContent).toContain("2");
		expect(container.querySelector('[data-highlights-file="src/removed.ts"]')?.textContent).toContain("-11");
		expect(container.querySelector('[data-highlights-file="src/removed.ts"]')?.textContent).not.toContain("+0");
		fireEvent.click(container.querySelector<HTMLButtonElement>("[data-highlights-close]")!);
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});
