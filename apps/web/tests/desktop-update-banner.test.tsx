import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppProviders } from "../src/App";
import { DesktopUpdateBanner, resetDismissedDesktopUpdateBanner } from "../src/components/DesktopUpdateBanner";
import { PikaApi } from "../src/lib/api";
import type { DesktopState, DesktopUpdateRestartResult, DesktopUpdateState, PikaDesktopBridge } from "../src/lib/desktop";
import { ClientSettingsView } from "../src/nodes/chrome/ClientSettingsView";
import { createFakeServer } from "./support/server";

const noop = () => {};

function createUpdaterDesktop(initial: DesktopUpdateState, restartImpl?: () => Promise<DesktopUpdateRestartResult>) {
	let state = initial;
	const listeners = new Set<(next: DesktopUpdateState) => void>();
	const emit = (next: DesktopUpdateState) => {
		state = next;
		for (const fn of [...listeners]) fn(next);
	};
	const updater = {
		getState: vi.fn<() => Promise<DesktopUpdateState>>(async () => state),
		check: vi.fn<() => Promise<DesktopUpdateState>>(async () => state),
		restart: vi.fn<() => Promise<DesktopUpdateRestartResult>>(restartImpl ?? (async () => ({ ok: true }))),
		onStatus: vi.fn((fn: (next: DesktopUpdateState) => void) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		}),
	};
	const config = { origin: "https://pika.example", basePath: "/", paired: true, clientName: "Test Mac" };
	const bridge: PikaDesktopBridge = {
		platform: "darwin",
		getConfig: vi.fn(async () => config),
		onConfigChange: vi.fn(() => noop),
		setServerUrl: vi.fn(async () => ({ ok: true })),
		startPairing: vi.fn(async () => ({ ok: true })),
		cancelPairing: vi.fn(async () => {}),
		signOut: vi.fn(async () => ({ ...config, paired: false })),
		createWebSocket: vi.fn() as unknown as PikaDesktopBridge["createWebSocket"],
		setBadgeCount: vi.fn(),
		notify: vi.fn(),
		closeNotification: vi.fn(),
		openExternal: vi.fn(async () => {}),
		onNavigate: vi.fn(() => noop),
		onToggleWorkspace: vi.fn(() => noop),
		updater,
	};
	const desktop: DesktopState = { bridge, config, loading: false, setConfig: vi.fn(), markUnpaired: vi.fn() };
	return { desktop, updater, emit };
}

function renderWithDesktop(ui: ReactNode, desktop?: DesktopState) {
	const api = new PikaApi("/", createFakeServer({ features: ["nodes"] }).fetch);
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
	return render(
		<AppProviders api={api} queryClient={queryClient} {...(desktop ? { desktop } : {})}>
			<MemoryRouter initialEntries={["/workspace"]}>{ui}</MemoryRouter>
		</AppProviders>,
	);
}

afterEach(() => {
	cleanup();
	resetDismissedDesktopUpdateBanner();
});

describe("DesktopUpdateBanner & About update controls", () => {
	it("renders DesktopUpdateBanner ONLY when status === 'downloaded', triggers restart, surfaces deferred warning, and dismisses on Later", async () => {
		const { desktop, updater, emit } = createUpdaterDesktop(
			{ status: "idle", currentVersion: "0.10.0", currentBuildNumber: 12 },
			async () => ({ ok: false, deferred: true, activeRuns: 1, error: "Cannot restart while 1 local agent run is active." }),
		);

		renderWithDesktop(<DesktopUpdateBanner />, desktop);
		await waitFor(() => expect(updater.getState).toHaveBeenCalledTimes(1));
		expect(document.querySelector("[data-desktop-update-banner]")).toBeNull();

		for (const status of ["unsupported", "checking", "up-to-date", "downloading", "error"] as const) {
			act(() => emit({ status, currentVersion: "0.10.0", currentBuildNumber: 12, availableVersion: "0.11.0", availableBuildNumber: 13 }));
			expect(document.querySelector("[data-desktop-update-banner]"), status).toBeNull();
		}

		// Transitions to downloaded -> calm banner appears
		act(() =>
			emit({
				status: "downloaded",
				currentVersion: "0.10.0",
				currentBuildNumber: 12,
				availableVersion: "0.11.0",
				availableBuildNumber: 13,
			}),
		);
		const banner = await waitFor(() => {
			const el = document.querySelector("[data-desktop-update-banner]");
			if (!el) throw new Error("banner not shown");
			return el;
		});
		expect(banner.textContent).toContain("Update v0.11.0 ready");
		expect(banner.textContent).toContain("Restart to update");

		// Clicking Restart invokes updater.restart() and surfaces deferred warning inline (amber)
		fireEvent.click(document.querySelector("[data-desktop-update-banner-restart]")!);
		await waitFor(() => expect(updater.restart).toHaveBeenCalledTimes(1));
		const deferredErr = document.querySelector("[data-desktop-update-banner-error]");
		expect(deferredErr?.getAttribute("data-desktop-update-banner-error")).toBe("deferred");
		expect(deferredErr?.className).toContain("text-yellow");
		expect(deferredErr?.textContent).toContain("1 local agent run is active");

		// Hard restart failure renders in red
		updater.restart.mockResolvedValueOnce({ ok: false, error: "Squirrel failed to launch ShipIt." });
		fireEvent.click(document.querySelector("[data-desktop-update-banner-restart]")!);
		await waitFor(() => expect(updater.restart).toHaveBeenCalledTimes(2));
		const hardErr = document.querySelector("[data-desktop-update-banner-error]");
		expect(hardErr?.getAttribute("data-desktop-update-banner-error")).toBe("error");
		expect(hardErr?.className).toContain("text-red");
		expect(hardErr?.textContent).toContain("Squirrel failed to launch ShipIt.");

		// Clicking Later dismisses the banner for v0.11.0
		fireEvent.click(document.querySelector("[data-desktop-update-banner-later]")!);
		expect(document.querySelector("[data-desktop-update-banner]")).toBeNull();

		// A subsequent newer release v0.12.0 re-shows the banner
		act(() =>
			emit({
				status: "downloaded",
				currentVersion: "0.10.0",
				currentBuildNumber: 12,
				availableVersion: "0.12.0",
				availableBuildNumber: 14,
			}),
		);
		await waitFor(() => expect(document.querySelector("[data-desktop-update-banner]")?.textContent).toContain("v0.12.0"));
	});

	it("prevents stale getState() resolution from overwriting a newer onStatus event and renders red vs amber restart Callouts in About", async () => {
		let resolveInitial!: (state: DesktopUpdateState) => void;
		const initialPromise = new Promise<DesktopUpdateState>((resolve) => {
			resolveInitial = resolve;
		});
		const { desktop, updater, emit } = createUpdaterDesktop({ status: "idle", currentVersion: "0.10.0", currentBuildNumber: 12 });
		updater.getState.mockImplementationOnce(() => initialPromise);

		renderWithDesktop(<DesktopUpdateBanner />, desktop);
		// Live downloaded event arrives BEFORE initial getState() settles
		act(() =>
			emit({
				status: "downloaded",
				currentVersion: "0.10.0",
				currentBuildNumber: 12,
				availableVersion: "0.11.0",
				availableBuildNumber: 13,
			}),
		);
		await waitFor(() => expect(document.querySelector("[data-desktop-update-banner]")).not.toBeNull());

		// Stale getState() resolves with older idle state -> MUST NOT clobber downloaded banner!
		await act(async () => {
			resolveInitial({ status: "idle", currentVersion: "0.10.0", currentBuildNumber: 12 });
			await initialPromise;
		});
		expect(document.querySelector("[data-desktop-update-banner]")?.textContent).toContain("v0.11.0");
		cleanup();

		// About section distinguishes deferred (yellow) vs hard restart error (red)
		const aboutFixture = createUpdaterDesktop({
			status: "downloaded",
			currentVersion: "0.10.0",
			currentBuildNumber: 12,
			availableVersion: "0.11.0",
			availableBuildNumber: 13,
		});
		aboutFixture.updater.restart
			.mockResolvedValueOnce({ ok: false, deferred: true, activeRuns: 2, error: "2 active runs." })
			.mockResolvedValueOnce({ ok: false, error: "quitAndInstall threw." });

		renderWithDesktop(<ClientSettingsView section="about" onSelectSection={noop} onClose={noop} version="0.10.0" />, aboutFixture.desktop);
		const restartBtn = await waitFor(() => {
			const el = document.querySelector("[data-desktop-update-restart]");
			if (!el) throw new Error("restart btn not shown");
			return el;
		});

		fireEvent.click(restartBtn);
		const deferredCallout = await waitFor(() => {
			const el = document.querySelector("[data-desktop-update-error='deferred'] [data-callout]");
			if (!el) throw new Error("deferred callout not shown");
			return el;
		});
		expect(deferredCallout.getAttribute("data-callout")).toBe("yellow");
		expect(deferredCallout.textContent).toContain("Restart deferred");

		fireEvent.click(restartBtn);
		const failedCallout = await waitFor(() => {
			const el = document.querySelector("[data-desktop-update-error='error'] [data-callout]");
			if (!el) throw new Error("error callout not shown");
			return el;
		});
		expect(failedCallout.getAttribute("data-callout")).toBe("red");
		expect(failedCallout.textContent).toContain("Restart failed");
	});

	it("renders Desktop version, status, Check for updates, and Restart to update controls in Settings -> About", async () => {
		const { desktop, updater, emit } = createUpdaterDesktop({ status: "up-to-date", currentVersion: "0.10.0", currentBuildNumber: 12 });
		renderWithDesktop(<ClientSettingsView section="about" onSelectSection={noop} onClose={noop} version="0.10.0" />, desktop);

		await waitFor(() => expect(document.querySelector("[data-desktop-updates-section]")).not.toBeNull());
		expect(screen.getByText(/v0\.10\.0 \(build 12\)/)).toBeTruthy();
		expect(document.querySelector("[data-desktop-update-pill]")?.textContent).toBe("Up to date");

		fireEvent.click(document.querySelector("[data-desktop-update-check]")!);
		await waitFor(() => expect(updater.check).toHaveBeenCalledTimes(1));

		act(() =>
			emit({
				status: "downloaded",
				currentVersion: "0.10.0",
				currentBuildNumber: 12,
				availableVersion: "0.11.0",
				availableBuildNumber: 13,
			}),
		);
		const restartBtn = await waitFor(() => {
			const el = document.querySelector("[data-desktop-update-restart]");
			if (!el) throw new Error("restart btn not shown");
			return el;
		});
		fireEvent.click(restartBtn);
		await waitFor(() => expect(updater.restart).toHaveBeenCalledTimes(1));
	});
});
