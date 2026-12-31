/** Ways out of the workspace while the settings of a Bot hold something that exists only there. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ReactNode, useRef, useState } from "react";
import { BrowserRouter, MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceModeBridge } from "../src/App";
import type { CloudBotRecord, CloudBotWebhook } from "../src/lib/api";
import { DesktopContext, type PikaDesktopBridge } from "../src/lib/desktop";
import { isWorkspacePath } from "../src/lib/workspaceMode";
import type { PageCommands } from "../src/nodes/keys";
import type { BotAutomationsTabProps } from "../src/nodes/workspace/bots/BotAutomationsTab";
import { BotSettingsDrawer } from "../src/nodes/workspace/bots/BotSettingsDrawer";
import type { BotSettingsTarget } from "../src/nodes/workspace/bots/botActivity";
import { useKeyDispatch } from "../src/pages/workspace/useNodeWorkspaceHooks";

const NOW = 1_780_000_000_000;
const bot: CloudBotRecord = {
	id: "bot_1",
	botId: "bot_1",
	slug: "pika-dev",
	name: "Pika Dev",
	description: "",
	soulMd: "",
	preset: "proposer",
	enabled: true,
	paused: false,
	botEpoch: 1,
	defaultModel: null,
	defaultThinking: null,
	budgetCapUsdMicros: null,
	budgetCapTokens: null,
	budgetPeriod: "monthly",
	blockUnpricedModels: false,
	projectIds: [],
	createdAt: NOW,
	updatedAt: NOW,
	openNeedsCount: 0,
};
const webhook = {
	id: "hook1",
	botId: "bot_1",
	name: "GitHub push",
	provider: "github",
	enabled: true,
	createdAt: NOW,
	updatedAt: NOW,
} as unknown as CloudBotWebhook;
const issued = "shown-once";
const automations: BotAutomationsTabProps = {
	bot,
	automations: [],
	webhooks: [webhook],
	deliveriesByWebhook: new Map(),
	onCreateAutomation: async () => {},
	onUpdateAutomation: async () => {},
	onDeleteAutomation: async () => {},
	onCreateWebhook: async () => ({ webhook, secret: issued }),
	onUpdateWebhook: async () => {},
	onDeleteWebhook: async () => {},
	onRotateWebhook: async () => ({ webhook, secret: issued }),
	onLoadDeliveries: async () => [],
};

const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const loc = () => q("[data-loc]")?.textContent;
const question = () => q("[data-dialog=confirm-close-bot-settings]");
const questions = () => document.querySelectorAll("[data-dialog=confirm-close-bot-settings]").length;
const nameField = () => q<HTMLInputElement>("[data-automation-name]");
const press = (element: HTMLElement) => act(async () => void fireEvent.click(element));
const settled = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
const answer = (name: string) => press(within(question()!).getByRole("button", { name }));
const shortcut = (key: "metaKey" | "ctrlKey" = "metaKey") =>
	fireEvent.keyDown(document.activeElement ?? document.body, { key: "D", code: "KeyD", shiftKey: true, [key]: true });

const settingsCommand = vi.fn();

/** What stands at `/workspace`: the drawer over the shortcuts of the page. It goes with the route, as the Bots canvas does. */
function Workspace({ first }: { first: BotSettingsTarget }) {
	const [target, setTarget] = useState<BotSettingsTarget | null>(first);
	const commands = useRef<PageCommands>({ settings: settingsCommand });
	useKeyDispatch(commands);
	return (
		<BotSettingsDrawer
			target={target}
			onClose={() => setTarget(null)}
			botName="Pika Dev"
			identity={{ bot, onUpdateBot: async () => {}, onDeleteBot: async () => {} }}
			automations={automations}
		/>
	);
}

function Place({ first }: { first: BotSettingsTarget }) {
	const { pathname } = useLocation();
	return (
		<>
			<output data-loc="">{pathname}</output>
			{isWorkspacePath(pathname) && <Workspace first={first} />}
		</>
	);
}

const desktop = () => {
	const on: { navigate?: (route: string) => void; toggle?: () => void } = {};
	const bridge = {
		onNavigate: (fn: (route: string) => void) => ((on.navigate = fn), () => {}),
		onToggleWorkspace: (fn: () => void) => ((on.toggle = fn), () => {}),
	} as unknown as PikaDesktopBridge;
	return { bridge, on };
};

const mount = (first: BotSettingsTarget, bridge?: PikaDesktopBridge, router?: (children: ReactNode) => ReactNode) => {
	const app = (
		<WorkspaceModeBridge>
			<Place first={first} />
		</WorkspaceModeBridge>
	);
	return render(
		<DesktopContext.Provider value={{ ...(bridge ? { bridge } : {}), loading: false, setConfig: () => {}, markUnpaired: () => {} }}>
			{router ? router(app) : <MemoryRouter initialEntries={["/workspace"]}>{app}</MemoryRouter>}
		</DesktopContext.Provider>,
	);
};

const withEdits = async (bridge?: PikaDesktopBridge, router?: (children: ReactNode) => ReactNode) => {
	mount({ panel: "automations", create: true }, bridge, router);
	fireEvent.change(nameField()!, { target: { value: "Nightly" } });
	await settled();
};
const withSecret = async (bridge?: PikaDesktopBridge) => {
	mount({ panel: "automations", webhookId: "hook1" }, bridge);
	await press(q("[data-webhook-form] [aria-label='Close webhook form']")!);
	await press(screen.getByRole("button", { name: "Actions for GitHub push" }));
	await press(await screen.findByRole("menuitem", { name: "Rotate secret" }));
	await press(await screen.findByRole("button", { name: "Rotate secret" }));
	expect(q("[data-webhook-secret-value]")?.textContent).toBe(issued);
	await settled();
};
const unloadIsAsked = () => {
	const event = new Event("beforeunload", { cancelable: true });
	window.dispatchEvent(event);
	return event.defaultPrevented;
};

beforeEach(() => {
	Element.prototype.scrollIntoView = () => {};
	settingsCommand.mockReset();
});
afterEach(() => {
	cleanup();
	localStorage.clear();
	window.history.replaceState(null, "", "/");
});

describe("leaving the workspace from the settings of a Bot", () => {
	it.each(["metaKey", "ctrlKey"] as const)(
		"asks before the shortcut (%s) drops unsaved edits, stays on cancel, leaves on confirm",
		async (key) => {
			await withEdits();
			shortcut(key);
			await settled();
			expect(loc()).toBe("/workspace");
			expect(question()?.textContent).toContain("will be lost");
			await answer("Cancel");
			await waitFor(() => expect(question()).toBeNull());
			expect([loc(), nameField()?.value]).toEqual(["/workspace", "Nightly"]);

			shortcut(key);
			await settled();
			await answer("Discard changes");
			await waitFor(() => expect(loc()).toBe("/"));
			expect(question()).toBeNull();
			// Nothing is left behind that would ask again.
			expect(unloadIsAsked()).toBe(false);
		},
	);

	it.each(["metaKey", "ctrlKey"] as const)("asks before the shortcut (%s) drops a visible secret", async (key) => {
		await withSecret();
		shortcut(key);
		await settled();
		expect(loc()).toBe("/workspace");
		expect(question()?.textContent).toContain("shown only once");
		await answer("Cancel");
		expect(q("[data-webhook-secret-value]")?.textContent).toBe(issued);
		shortcut(key);
		await settled();
		await answer("Close anyway");
		await waitFor(() => expect(loc()).toBe("/"));
	});

	it("asks once when the shortcut is pressed twice or comes with the menu of the desktop app", async () => {
		const { bridge, on } = desktop();
		await withEdits(bridge);
		act(() => {
			shortcut();
			shortcut();
			on.toggle!();
		});
		await settled();
		shortcut();
		act(() => on.toggle!());
		await settled();
		expect(questions()).toBe(1);
		await answer("Cancel");
		await waitFor(() => expect(questions()).toBe(0));
		expect(loc()).toBe("/workspace");
	});

	it("asks before the menu of the desktop app or a notification leads away", async () => {
		const { bridge, on } = desktop();
		await withEdits(bridge);
		act(() => on.toggle!());
		await settled();
		expect([loc(), questions()]).toEqual(["/workspace", 1]);
		await answer("Cancel");

		act(() => on.navigate!("/statistics"));
		await settled();
		expect([loc(), questions(), nameField()?.value]).toEqual(["/workspace", 1, "Nightly"]);
		await answer("Discard changes");
		await waitFor(() => expect(loc()).toBe("/statistics"));
	});

	it("leaves by the menu of the desktop app once the owner agrees", async () => {
		const { bridge, on } = desktop();
		await withSecret(bridge);
		act(() => on.toggle!());
		await settled();
		expect(loc()).toBe("/workspace");
		await answer("Close anyway");
		await waitFor(() => expect(loc()).toBe("/sessions"));
	});

	it("does not hold the shortcut, the menu or a reload while nothing can be lost", async () => {
		const { bridge, on } = desktop();
		mount({ panel: "automations", create: true }, bridge);
		await settled();
		expect(q("[data-bot-settings-drawer]")).not.toBeNull();
		expect(unloadIsAsked()).toBe(false);
		shortcut();
		await waitFor(() => expect(loc()).toBe("/sessions"));
		shortcut();
		await waitFor(() => expect(loc()).toBe("/workspace"));
		act(() => on.toggle!());
		await waitFor(() => expect(loc()).toBe("/sessions"));
		expect(question()).toBeNull();
	});

	it("has the browser ask before a reload, as long as something can be lost", async () => {
		await withEdits();
		expect(unloadIsAsked()).toBe(true);
		fireEvent.change(nameField()!, { target: { value: "" } });
		await settled();
		expect(unloadIsAsked()).toBe(false);
	});

	it("asks before Back of the browser leaves, and goes back when the owner agrees", async () => {
		window.history.replaceState({ idx: 0 }, "", "/statistics");
		window.history.pushState({ idx: 1 }, "", "/workspace");
		await withEdits(undefined, (children) => <BrowserRouter>{children}</BrowserRouter>);
		act(() => window.history.back());
		await waitFor(() => expect(question()).not.toBeNull());
		await settled();
		expect([loc(), window.location.pathname, nameField()?.value]).toEqual(["/workspace", "/workspace", "Nightly"]);
		await answer("Cancel");
		await settled();
		expect([loc(), questions()]).toEqual(["/workspace", 0]);

		act(() => window.history.back());
		await waitFor(() => expect(question()).not.toBeNull());
		await answer("Discard changes");
		await waitFor(() => expect(loc()).toBe("/statistics"));
		expect(window.location.pathname).toBe("/statistics");
	});

	it("keeps the other shortcuts of the workspace still behind the drawer", async () => {
		mount({ panel: "automations", create: true });
		await settled();
		const open = () => {
			fireEvent.keyDown(document.activeElement ?? document.body, { key: ",", code: "Comma", metaKey: true });
			fireEvent.keyDown(document.activeElement ?? document.body, { key: "<", code: "Comma", ctrlKey: true, shiftKey: true });
		};
		open();
		expect(settingsCommand).not.toHaveBeenCalled();
		await press(q("[data-bot-settings-close]")!);
		await waitFor(() => expect(q("[data-bot-settings-drawer]")).toBeNull());
		open();
		expect(settingsCommand).toHaveBeenCalled();
	});
});
