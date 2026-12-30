import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NodesClient } from "../src/nodes/client";
import type { AgentInfo, Checkout, ClientMessage, NodeMessage, TerminalInfo } from "../src/nodes/contract";
import { placeKey } from "../src/nodes/workspace/places";
import { WORKSPACE_KEY_PREFIX } from "../src/nodes/workspace/store";
import { NodesClientFactory, WorkspacePage } from "../src/pages/Workspace";
import { fakeKey, gitCheckout, placed, worktree } from "./support/checkouts";
import { FakeNode, nodeCrypto, settle, socketTo } from "./support/fakeNode";
import { renderWithApi } from "./support/render";
import { DEFAULT_HOME, jsonResponse, makeAgent, makeTerminal, pinFakeNode, reply, replyError, wireFakeNodeRpc } from "./support/workspace";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});

function deckServer() {
	const sent: Array<{ method: string; path: string; body?: unknown }> = [];
	const rows = new Map<string, { key: string; name: string | null; collapsed: boolean; updatedAt: string }>();
	const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input), "http://pika.test");
		const [method, body] = [init?.method ?? "GET", init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined];
		sent.push({ method, path: url.pathname, ...(body ? { body } : {}) });
		if (url.pathname === "/api/health") return jsonResponse({ ok: true, version: "0.9.0", basePath: "/", features: ["nodes"] });
		if (url.pathname === "/api/v1/workspace/project-keys")
			return jsonResponse({ keys: (body as { items: Parameters<typeof fakeKey>[0][] }).items.map(fakeKey) });
		if (url.pathname === "/api/v1/workspace/projects") return jsonResponse({ projects: [...rows.values()] });
		const m = /^\/api\/v1\/workspace\/projects\/(.+)$/.exec(url.pathname);
		if (!m) return jsonResponse({ error: "not_found" }, 404);
		const key = decodeURIComponent(m[1]!);
		if (method === "DELETE") return jsonResponse({ deleted: rows.delete(key) });
		const row = { key, name: null, collapsed: false, ...rows.get(key), ...(body as object), updatedAt: "2026-11-12T00:00:00Z" };
		return (rows.set(key, row), jsonResponse(row));
	}) as typeof fetch;
	return { sent, rows, fetchImpl };
}

const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const shell = (id: string, extra: Partial<TerminalInfo> = {}) =>
	makeTerminal(id, { cwd: DEFAULT_HOME, pid: 1, createdAt: 1, argv: ["/bin/zsh", "-l"], ...extra });

describe("Deck on checkouts", () => {
	let client: NodesClient | undefined;
	let node: FakeNode;
	const baseRepo = () => gitCheckout("a", `${DEFAULT_HOME}/repo`);

	afterEach(() => {
		client?.dispose();
		client = undefined;
	});

	async function open(
		opts: {
			repo?: Checkout;
			checkouts?: Checkout[];
			agents?: AgentInfo[];
			terminals?: TerminalInfo[];
			capabilities?: string[];
			onMessage?: (msg: ClientMessage, fake: FakeNode) => boolean | undefined;
		} = {},
	) {
		const [repo, server] = [opts.repo ?? baseRepo(), deckServer()];
		const checkouts = opts.checkouts ?? [repo];
		node = await FakeNode.create("node-1");
		wireFakeNodeRpc(node, {
			home: DEFAULT_HOME,
			capabilities: ["terminal", "files", ...(opts.capabilities ?? [])],
			checkouts,
			...(opts.agents ? { agents: opts.agents } : {}),
			terminals: opts.terminals ?? [shell("t1", placed(repo, repo.path)), shell("t2", { cwd: "/srv" })],
			onMessage: (msg, fake) => opts.onMessage?.(msg, fake) === true || msg.type === "fs.list" || msg.type === "git.status",
		});
		const { store } = await pinFakeNode(node, "node01");
		renderWithApi(
			<NodesClientFactory.Provider value={(o) => (client = new NodesClient({ ...o, store, socket: { create: socketTo(node, "node01") } }))}>
				<Routes>
					<Route path="/workspace/:node?/:terminal?" element={<WorkspacePage />} />
				</Routes>
			</NodesClientFactory.Provider>,
			server.fetchImpl,
			"/workspace/node-1",
		);
		await waitFor(() => expect(q("[data-agent-list]")).not.toBeNull());
		await act(() => settle(40));
		await waitFor(() => expect(q("[data-project-heading]")).not.toBeNull());
		return { repo, server };
	}

	const openMenu = (row: Element, menu: string, item: string) => {
		fireEvent.pointerDown(row, { button: 2 });
		fireEvent.contextMenu(row, { clientX: 10, clientY: 10 });
		fireEvent.click(q(`[${menu}] [data-menu-item='${item}']`)!);
	};
	const agentsUnder = (path: string) =>
		[...document.querySelectorAll(`[data-worktree-card='${path}'] [data-agent-row]`)].map((r) => r.getAttribute("data-agent-row"));
	const received = (type: string) => node.received.filter((m) => m.type === type);
	const waitRec = (type: string, len: number) => waitFor(() => expect(received(type)).toHaveLength(len));
	const drawn = () =>
		[...document.querySelectorAll("[data-layer-terminal]")].map((b) => b.getAttribute("data-layer-terminal")!.split("\n")[1]).sort();
	const expectDrawn = (ids: string[]) => waitFor(() => expect(drawn()).toEqual(ids));
	const footer = (id: string) => q(`[data-layer-terminal='node-1\\a ${id}']`)!.querySelector("[data-setup-footer]");
	const clickFooter = (id: string, action: string) => fireEvent.click(footer(id)!.querySelector(`[data-setup-action='${action}']`)!);
	const send = (event: NodeMessage) =>
		act(async () => {
			await node.send(event);
			await settle();
		});
	const exitTerm = (terminalId: string, code: number) => send({ type: "term.exit", terminalId, code, signal: null });
	const replaceTerm = async (oldId: string, terminal: TerminalInfo, replacedBy?: string) => {
		await send({ type: "term.created", terminal });
		await send({ type: "term.removed", terminalId: oldId, ...(replacedBy ? { replacedBy } : {}) });
	};
	const setupTerm = (id: string, repo: Checkout, path: string) =>
		shell(id, { ...placed(repo, path), argv: ["sh", "-c", "npm ci"], role: "setup" });

	it("groups by the server's key, places terminals by checkoutId and worktreePath, and keeps a layout per worktree", async () => {
		const { repo, server } = await open();
		expect(server.sent.filter((i) => i.path === "/api/v1/workspace/project-keys")).toEqual([
			{
				method: "POST",
				path: "/api/v1/workspace/project-keys",
				body: { items: [{ repository: repo.repository, project: "repo", node: "node-1" }] },
			},
		]);
		expect([q("[data-project-name]")!.textContent, agentsUnder(repo.path), agentsUnder("other:")]).toEqual(["repo", [], []]);
		await waitFor(() => expect(q("[data-workspace-place]")!.textContent).toBe("main · repo"));
		const stored = JSON.parse(localStorage.getItem(`${WORKSPACE_KEY_PREFIX}node-1`)!) as {
			version: number;
			layouts: Record<string, unknown>;
		};
		expect([stored.version, Object.keys(stored.layouts).sort()]).toEqual([2, [placeKey(repo.id, repo.path), "other:"].sort()]);

		await send({ type: "term.placed", terminalId: "t1", checkoutId: null, worktreePath: null });
		expect(agentsUnder("other:")).toEqual([]);

		fireEvent.click(q("[data-project-heading]")!);
		await waitFor(() => expect(server.sent.some((i) => i.method === "PATCH")).toBe(true));
		expect(server.sent.find((i) => i.method === "PATCH")).toEqual({
			method: "PATCH",
			path: `/api/v1/workspace/projects/${encodeURIComponent(`repo:${repo.repository}`)}`,
			body: { collapsed: true },
		});
		expect(q("[data-project-heading]")!.getAttribute("aria-expanded")).toBe("false");
	});

	it("creates a worktree from the heading's menu, opens it, and shows its setup terminal under its card", async () => {
		const repo: Checkout = { ...baseRepo(), settings: { setupScript: "npm ci" } };
		const fix = worktree(`${DEFAULT_HOME}/repo/.git/pika/worktrees/user/fix`, "fix");
		const setup = shell("t9", { argv: ["sh", "-c", "npm ci"], ...placed(repo, fix.path) });
		await open({
			repo,
			onMessage: (msg, fake) => {
				if (msg.type === "worktree.create")
					return (
						reply(fake, msg.id, { checkout: { ...repo, worktrees: [...repo.worktrees, fix] }, worktree: fix, setupTerminal: setup }), true
					);
			},
		});
		openMenu(q("[data-project-heading]")!, "data-project-menu", "new-worktree");
		const dialog = await screen.findByRole("dialog", { name: "New worktree of repo" });
		fireEvent.change(dialog.querySelector("[data-worktree-name]")!, { target: { value: "fix" } });
		expect([
			dialog.querySelector("[data-worktree-path-preview]")!.textContent,
			Boolean(dialog.querySelector("[data-worktree-setup]")),
		]).toEqual(["~/repo/.git/pika/worktrees/user/fix", true]);
		fireEvent.click(within(dialog).getByRole("checkbox", { name: "Start pi in it" }));
		fireEvent.click(dialog.querySelector("[data-worktree-submit]")!);
		await waitRec("worktree.create", 1);
		expect(received("worktree.create")[0]).toMatchObject({ checkoutId: repo.id, name: "fix", base: "HEAD", cols: 80, rows: 24 });
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		await act(() => settle());
		expect([
			q("[data-workspace-place]")!.textContent,
			Boolean(q("[data-layer-terminal='node-1\\a t9']")),
			agentsUnder(fix.path),
			received("term.create").length,
		]).toEqual(["fix · repo", true, [], 0]);
	});

	it("keeps an exited setup terminal's pane with a footer: Rerun, Open shell here, Close; other panes still go", async () => {
		const fix = worktree(`${DEFAULT_HOME}/repo-fix`, "fix");
		const repo: Checkout = { ...baseRepo(), worktrees: [...baseRepo().worktrees, fix] };
		const inFix = placed(repo, fix.path);
		await open({
			repo,
			capabilities: ["terminal"],
			terminals: [setupTerm("s1", repo, fix.path), setupTerm("s2", repo, fix.path), shell("t3", inFix)],
			onMessage: (msg, fake) => {
				if (msg.type === "term.restart") return (reply(fake, msg.id, { terminal: setupTerm("s9", repo, fix.path) }), true);
				if (msg.type === "term.create")
					return (reply(fake, msg.id, { terminal: shell("t11", { ...inFix, cols: msg.cols, rows: msg.rows }) }), true);
				if (msg.type === "term.kill") return (reply(fake, msg.id, {}), true);
			},
		});
		await expectDrawn(["s1", "s2", "t3"]);
		expect(footer("s1")).toBeNull();

		await exitTerm("s1", 1);
		await exitTerm("s2", 0);
		await exitTerm("t3", 0);
		expect([
			drawn(),
			footer("s1")!.getAttribute("data-setup-footer"),
			footer("s1")!.querySelector("[data-setup-outcome]")!.textContent,
			footer("s2")!.querySelector("[data-setup-outcome]")!.textContent,
			[...footer("s1")!.querySelectorAll("button")].map((b) => b.textContent),
			agentsUnder(fix.path),
		]).toEqual([["s1", "s2"], "error", "Setup failed (exit 1)", "Setup finished", ["Rerun", "Open shell here", "Close"], []]);

		clickFooter("s1", "rerun");
		await waitRec("term.restart", 1);
		expect(received("term.restart")[0]).toMatchObject({ terminalId: "s1" });
		await replaceTerm("s1", setupTerm("s9", repo, fix.path), "s9");
		await expectDrawn(["s2", "s9"]);
		expect(footer("s9")).toBeNull();
		expect(agentsUnder(fix.path)).not.toContain("s1");

		await exitTerm("s9", 0);
		clickFooter("s9", "shell");
		await waitRec("term.kill", 1);
		expect(received("term.create").at(-1)).toMatchObject({ cwd: fix.path, cols: 80, rows: 24 });
		expect(received("term.create").at(-1)).not.toHaveProperty("argv");
		expect(received("term.kill")[0]).toMatchObject({ terminalId: "s9" });
		await replaceTerm("s9", shell("t11", inFix));
		await expectDrawn(["s2", "t11"]);

		await exitTerm("t11", 2);
		clickFooter("s2", "rerun");
		await waitRec("term.restart", 2);
		expect(received("term.restart")[1]).toMatchObject({ terminalId: "s2" });
		expect([received("term.create").length, received("term.kill").length, received("term.rename").length]).toEqual([1, 1, 0]);
		await replaceTerm("s2", setupTerm("s9", repo, fix.path), "s9");
		await expectDrawn(["s9"]);
	});

	it("closes an exited setup terminal's pane from its footer", async () => {
		const repo = baseRepo();
		await open({
			repo,
			terminals: [setupTerm("s2", repo, repo.path), shell("t1", placed(repo, repo.path))],
			onMessage: (msg, fake) => {
				if (msg.type === "term.kill") return (reply(fake, msg.id, {}), true);
			},
		});
		await expectDrawn(["s2", "t1"]);
		await exitTerm("s2", 0);
		expect(footer("s2")!.getAttribute("data-setup-footer")).toBe("done");
		clickFooter("s2", "close");
		await waitRec("term.kill", 1);
		expect(received("term.kill")[0]).toMatchObject({ terminalId: "s2" });
		await send({ type: "term.removed", terminalId: "s2" });
		await expectDrawn(["t1"]);
	});

	async function runBusyRemoval(
		onRetry: (msg: Extract<ClientMessage, { type: "worktree.remove" }>, fake: FakeNode, repo: Checkout) => void,
		deleteBranch = false,
	) {
		const fix = worktree(`${DEFAULT_HOME}/repo-fix`, "fix");
		const repo: Checkout = { ...baseRepo(), worktrees: [...baseRepo().worktrees, fix] };
		const removals: ClientMessage[] = [];
		await open({
			repo,
			terminals: [shell("t3", placed(repo, fix.path))],
			onMessage: (msg, fake) => {
				if (msg.type !== "worktree.remove") return;
				removals.push(msg);
				if (removals.length === 1) replyError(fake, msg.id, "busy", `1 live terminal uses ${fix.path}`);
				else onRetry(msg, fake, repo);
				return true;
			},
		});
		openMenu(q(`[data-worktree-card='${fix.path}'] [data-worktree-open]`)!, "data-worktree-menu", "remove-worktree");
		const dialog = await screen.findByRole("alertdialog", { name: "Remove the worktree fix?" });
		if (deleteBranch) fireEvent.click(within(dialog).getByRole("checkbox", { name: "Also delete branch fix" }));
		fireEvent.click(within(dialog).getByRole("button", { name: "Remove Worktree" }));
		fireEvent.click(await within(dialog).findByRole("button", { name: "Stop 1 terminal and Remove" }));
		return { fix, repo, removals, dialog };
	}

	it("removes a worktree: busy offers to stop its terminals, the branch kept unless asked", async () => {
		const { fix, repo, removals } = await runBusyRemoval(
			(msg, fake, r) =>
				reply(fake, msg.id, {
					checkout: { ...r, worktrees: [r.worktrees[0]!] },
					branch: { name: "fix", deleted: false, message: "error: the branch 'fix' is not fully merged" },
				}),
			true,
		);
		await waitFor(() => expect(removals).toHaveLength(2));
		expect(removals.map((m) => ({ ...m, id: undefined }))).toEqual([
			{ type: "worktree.remove", id: undefined, checkoutId: repo.id, path: fix.path, deleteBranch: true },
			{ type: "worktree.remove", id: undefined, checkoutId: repo.id, path: fix.path, deleteBranch: true, force: true },
		]);
		await waitFor(() =>
			expect(q("[data-undo-notice]")!.textContent).toContain("kept the branch fix: error: the branch 'fix' is not fully merged"),
		);
		expect(q(`[data-worktree-card='${fix.path}']`)).toBeNull();
	});

	it("drops the offer to stop terminals once git refuses a forced removal of a worktree with changes", async () => {
		const refusal = `fatal: '${DEFAULT_HOME}/repo-fix' contains modified or untracked files, use --force to delete it`;
		const { removals, dialog } = await runBusyRemoval((msg, fake) => replyError(fake, msg.id, "conflict", refusal));
		await waitFor(() => expect(within(dialog).getByRole("alert").textContent).toBe(refusal));
		fireEvent.click(within(dialog).getByRole("button", { name: "Remove Worktree" }));
		await waitFor(() => expect(removals).toHaveLength(3));
		expect(removals[1]).toMatchObject({ force: true });
		expect(removals[2]).not.toHaveProperty("force");
	});

	it("removes a checkout from Workspace with an undo that unhides it", async () => {
		const [hidden, repo] = [[] as string[], baseRepo()];
		await open({
			repo,
			onMessage: (msg, fake) => {
				if (msg.type === "checkout.hide") return (hidden.push(msg.checkoutId), reply(fake, msg.id, {}), true);
				if (msg.type === "checkout.unhide") return (reply(fake, msg.id, { checkout: repo }), true);
			},
		});
		openMenu(q("[data-project-heading]")!, "data-project-menu", "hide");
		await waitFor(() => expect(hidden).toEqual([repo.id]));
		await waitFor(() => expect(q("[data-project-heading]")).toBeNull());
		expect(q("[data-undo-notice]")!.textContent).toContain("Removed repo from Workspace");
		fireEvent.click(q("[data-undo]")!);
		await waitRec("checkout.unhide", 1);
		await waitFor(() => expect(q("[data-project-heading]")).not.toBeNull());
	});

	it("archives idle threads with the checkout so a removed project does not reappear, and Undo restores both", async () => {
		const repo = baseRepo();
		const idleThread = makeAgent("ag-idle", {
			name: "Check assistant availability",
			cwd: repo.path,
			runState: "idle",
			checkoutId: repo.id,
			worktreePath: repo.path,
			projectKey: `repo:${repo.repository}`,
			projectName: "repo",
			projectRoot: repo.path,
		});
		const hidden: string[] = [];
		const archivedCalls: Array<{ agentId: string; archived: boolean }> = [];
		await open({
			repo,
			capabilities: ["agent"],
			agents: [idleThread],
			onMessage: (msg, fake) => {
				if (msg.type === "checkout.hide") return (hidden.push(msg.checkoutId), reply(fake, msg.id, {}), true);
				if (msg.type === "checkout.unhide") return (reply(fake, msg.id, { checkout: repo }), true);
				if (msg.type === "agent.archive") {
					archivedCalls.push({ agentId: msg.agentId, archived: msg.archived });
					return (reply(fake, msg.id, { agent: { ...idleThread, archived: msg.archived } }), true);
				}
			},
		});
		expect(q("[data-agent-row='agent:ag-idle']")).not.toBeNull();

		openMenu(q("[data-project-heading]")!, "data-project-menu", "hide");
		await waitFor(() => expect(hidden).toEqual([repo.id]));
		await waitFor(() => expect(archivedCalls).toEqual([{ agentId: "ag-idle", archived: true }]));
		await waitFor(() => expect(q("[data-project-heading]")).toBeNull());
		expect(q("[data-agent-row='agent:ag-idle']")).toBeNull();
		expect(q("[data-undo-notice]")!.textContent).toContain("Removed repo from Workspace and archived 1 thread");

		fireEvent.click(q("[data-undo]")!);
		await waitRec("checkout.unhide", 1);
		await waitFor(() =>
			expect(archivedCalls).toEqual([
				{ agentId: "ag-idle", archived: true },
				{ agentId: "ag-idle", archived: false },
			]),
		);
		await waitFor(() => expect(q("[data-project-heading]")).not.toBeNull());
		await waitFor(() => expect(q("[data-agent-row='agent:ag-idle']")).not.toBeNull());
	});

	it("confirms before removing a project with an active thread, then archives on confirm with Undo", async () => {
		const repo = baseRepo();
		const runningThread = makeAgent("ag-run", {
			name: "Refactor router",
			cwd: repo.path,
			runState: "running",
			checkoutId: repo.id,
			worktreePath: repo.path,
			projectKey: `repo:${repo.repository}`,
			projectName: "repo",
			projectRoot: repo.path,
		});
		const hidden: string[] = [];
		const archivedCalls: Array<{ agentId: string; archived: boolean }> = [];
		await open({
			repo,
			capabilities: ["agent"],
			agents: [runningThread],
			onMessage: (msg, fake) => {
				if (msg.type === "checkout.hide") return (hidden.push(msg.checkoutId), reply(fake, msg.id, {}), true);
				if (msg.type === "checkout.unhide") return (reply(fake, msg.id, { checkout: repo }), true);
				if (msg.type === "agent.archive") {
					archivedCalls.push({ agentId: msg.agentId, archived: msg.archived });
					return (reply(fake, msg.id, { agent: { ...runningThread, archived: msg.archived } }), true);
				}
			},
		});

		openMenu(q("[data-project-heading]")!, "data-project-menu", "hide");
		const dialog = await waitFor(() => {
			const el = q("[data-dialog='remove-project']");
			expect(el).not.toBeNull();
			return el!;
		});
		expect(hidden).toEqual([]);
		expect(archivedCalls).toEqual([]);
		expect(dialog.textContent).toContain("1 thread is currently running or waiting for approval");

		fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(q("[data-dialog='remove-project']")).toBeNull());
		expect(q("[data-project-heading]")).not.toBeNull();

		openMenu(q("[data-project-heading]")!, "data-project-menu", "hide");
		const confirmDialog = await waitFor(() => {
			const el = q("[data-dialog='remove-project']");
			expect(el).not.toBeNull();
			return el!;
		});
		fireEvent.click(confirmDialog.querySelector("[data-confirm]")!);
		await waitFor(() => expect(hidden).toEqual([repo.id]));
		await waitFor(() => expect(archivedCalls).toEqual([{ agentId: "ag-run", archived: true }]));
		await waitFor(() => expect(q("[data-project-heading]")).toBeNull());
		expect(q("[data-undo-notice]")!.textContent).toContain("Removed repo from Workspace and archived 1 thread");
	});

	it("lets a checkout-less canonical project be removed from Workspace by archiving its threads, with Undo", async () => {
		const repo = baseRepo();
		const orphanThread = makeAgent("ag-orphan", {
			name: "Check assistant availability",
			cwd: `${DEFAULT_HOME}/tokenzhang.com`,
			runState: "idle",
			projectKey: "repo:https://github.com/me/tokenzhang.com",
			projectName: "tokenzhang.com",
			projectRoot: `${DEFAULT_HOME}/tokenzhang.com`,
		});
		const archivedCalls: Array<{ agentId: string; archived: boolean }> = [];
		await open({
			repo,
			checkouts: [],
			capabilities: ["agent"],
			agents: [orphanThread],
			terminals: [],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.archive") {
					archivedCalls.push({ agentId: msg.agentId, archived: msg.archived });
					return (reply(fake, msg.id, { agent: { ...orphanThread, archived: msg.archived } }), true);
				}
			},
		});
		expect(q("[data-project-name]")!.textContent).toBe("tokenzhang.com");

		openMenu(q("[data-project-heading]")!, "data-canonical-project-menu", "remove");
		await waitFor(() => expect(archivedCalls).toEqual([{ agentId: "ag-orphan", archived: true }]));
		await waitFor(() => expect(q("[data-project-heading]")).toBeNull());
		expect(q("[data-undo-notice]")!.textContent).toContain("Removed tokenzhang.com from Workspace and archived 1 thread");

		fireEvent.click(q("[data-undo]")!);
		await waitFor(() =>
			expect(archivedCalls).toEqual([
				{ agentId: "ag-orphan", archived: true },
				{ agentId: "ag-orphan", archived: false },
			]),
		);
		await waitFor(() => expect(q("[data-project-name]")?.textContent).toBe("tokenzhang.com"));
	});
});
