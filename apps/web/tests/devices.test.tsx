import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AccountSessionsSection } from "../src/components/settings/AccountSessionsSection";
import { NodesSettingsSection } from "../src/components/settings/NodesSettingsSection";
import { NodeUpgradeControl } from "../src/components/settings/NodeUpgradeControl";
import type { NodeSummary } from "../src/lib/types";
import { buildPinnedJoinTicket } from "../src/nodes/AddNodeModal";
import { CloneCheckoutDialog } from "../src/nodes/CloneCheckoutDialog";
import { NodesClient } from "../src/nodes/client";
import type { ClientMessage } from "../src/nodes/contract";
import { NodeClientsPanel } from "../src/nodes/NodeClientsPanel";
import { Sha256 } from "../src/nodes/sha256";
import { FakeNode, nodeCrypto, socketTo } from "./support/fakeNode";
import { browserSession, SAFARI_MAC } from "./support/fixtures";
import { firstRender, renderApp, renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";
import { jsonResponse, pinFakeNode, reply } from "./support/workspace";

const makeNode = (id: string, overrides: Partial<NodeSummary> = {}): NodeSummary => ({
	id,
	name: id,
	online: true,
	readAccess: false,
	host: `${id}.local`,
	lastSeenAt: "2026-12-01T10:00:00Z",
	...overrides,
});
const signedIn = (extra: Parameters<typeof createFakeServer>[0] = {}) =>
	createFakeServer({ password: "hunter2", authenticated: true, ...extra });
const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const clickSel = (sel: string, root: ParentNode = document) => fireEvent.click(q(sel, root)!);
const fillSel = (sel: string, value: string, root: ParentNode = document) => fireEvent.change(q(sel, root)!, { target: { value } });
const waitEl = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document, opts?: Parameters<typeof waitFor>[1]) =>
	waitFor(() => {
		const el = q<T>(sel, root);
		if (!el) throw new Error(`missing ${sel}`);
		return el;
	}, opts);
const waitCount = (sel: string, n: number, opts?: Parameters<typeof waitFor>[1]) =>
	waitFor(() => expect(document.querySelectorAll(sel)).toHaveLength(n), opts);
async function openAddNode(ui: ReactNode, fetchImpl: typeof fetch) {
	renderWithApi(ui, fetchImpl, "/settings/nodes");
	fireEvent.click(await screen.findByRole("button", { name: /Add Node/i }));
	return screen.findByRole("dialog", { name: "Add Node" });
}

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
});
afterEach(() => {
	vi.useRealTimers();
});

describe("RFC-004 v2 Nodes Management UI (/settings/nodes)", () => {
	it("links Settings from the band's More menu and opens /settings/nodes directly", async () => {
		const view = renderApp("/", createFakeServer({}).fetch);
		const nav = await screen.findByRole("navigation", { name: "Main" }, firstRender);
		await within(nav).findByRole("link", { name: "Active sessions" });
		fireEvent.click(within(nav).getByRole("button", { name: "More" }));
		expect((await screen.findAllByRole("menuitem")).map((el) => el.textContent)).toEqual([
			"Chatrooms",
			"Memory",
			"Extensions",
			"Arena",
			"Documentation",
			"Settings",
		]);
		fireEvent.click(screen.getByRole("menuitem", { name: "Settings" }));
		await waitEl("[data-client-settings='general']", document, firstRender);
		view.unmount();
		renderApp("/settings/nodes", createFakeServer({}).fetch);
		await waitEl("[data-client-settings='nodes']", document, firstRender);
	});
	it("offers the switch for documents only where the server has documents, apart from read access", async () => {
		const nodes = [makeNode("node-alpha", { name: "Alpha Mac", readAccess: true, documentAccess: false })];
		const open = async (server: ReturnType<typeof signedIn>) => {
			const view = renderApp("/settings/nodes", server.fetch);
			await waitCount("[data-node]", 1, firstRender);
			clickSel("[data-open-node='node-alpha']");
			await waitEl("[data-node-detail='node-alpha']");
			return view;
		};
		(await open(signedIn({ nodes }))).unmount();
		expect(q("[data-document-access]")).toBeNull();
		const server = signedIn({ nodes, features: ["nodes", "documents"] });
		await open(server);
		expect((await waitEl("[data-document-access]")).getAttribute("data-document-access")).toBe("off");
		fireEvent.click(screen.getByRole("switch", { name: "Agents can use documents on Alpha Mac" }));
		await waitFor(() => expect(q("[data-document-access]")!.getAttribute("data-document-access")).toBe("on"));
		expect(q("[data-read-access]")!.getAttribute("data-read-access")).toBe("on");
		expect(server.mutations).toContainEqual(
			expect.objectContaining({ method: "PATCH", path: "/api/v1/nodes/node-alpha", body: { documentAccess: true } }),
		);
	});
	it("lists v2 nodes, drills into node detail, toggles readAccess (defaulting off), renames inline, and revokes", async () => {
		const server = signedIn({
			nodes: [
				makeNode("node-alpha", { name: "Alpha Mac", readAccess: false }),
				makeNode("node-beta", { name: "Beta Linux", online: false, readAccess: true }),
			],
		});
		renderApp("/settings/nodes", server.fetch);
		await waitCount("[data-node]", 2, firstRender);
		clickSel("[data-open-node='node-alpha']");
		await waitEl("[data-node-detail='node-alpha']");
		expect(q("[data-read-access]")!.getAttribute("data-read-access")).toBe("off");
		fireEvent.click(screen.getByRole("switch", { name: "Agents can read on Alpha Mac" }));
		await waitFor(() => expect(q("[data-read-access]")!.getAttribute("data-read-access")).toBe("on"));
		expect(server.mutations).toContainEqual(
			expect.objectContaining({ method: "PATCH", path: "/api/v1/nodes/node-alpha", body: { readAccess: true } }),
		);
		clickSel("[data-rename-node-btn='node-alpha']");
		fillSel("[data-rename-node-input]", "Studio Alpha");
		clickSel("[data-rename-node-save]");
		await waitFor(() => expect(screen.getByRole("heading", { name: "Studio Alpha", level: 2 })).toBeTruthy());
		clickSel("[data-node-detail-back]");
		fireEvent.click(await waitEl("[data-open-node='node-beta']"));
		await waitEl("[data-node-detail='node-beta']");
		clickSel("[data-revoke-node-btn='node-beta']");
		clickSel("[data-confirm-revoke-node]");
		await waitFor(() => expect(q("[data-node='node-beta']")).toBeNull());
	});
	it("mints cookie-authenticated join tickets with canonical adminClient.publicKey and appends .sha256_hex(adminSpki)", async () => {
		const spkiBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
		const expectedHash = new Sha256().update(spkiBytes).hex();
		expect(buildPinnedJoinTicket("pkt_abc", spkiBytes)).toBe(`pkt_abc.${expectedHash}`);
		const server = signedIn({ nodes: [] });
		const dialog = await openAddNode(
			<NodesSettingsSection adminIdentity={{ spki: "AQIDBAUGBwg", spkiBytes, fingerprint: "ff".repeat(32) }} />,
			server.fetch,
		);
		fireEvent.change(within(dialog).getByLabelText("Optional node name"), { target: { value: "gpu-box" } });
		clickSel("[data-mint-join-ticket]", dialog);
		expect([
			(await waitEl("[data-pinned-join-ticket]", dialog)).textContent,
			q("[data-join-command]", dialog)!.textContent,
			q("[data-install-command]", dialog)!.textContent,
		]).toEqual([
			`pkt_FakeSecretTokenValueForTesting1234567890abc.${expectedHash}`,
			expect.stringContaining("pika-node join"),
			expect.stringContaining("node-stable/install.sh"),
		]);
		expect(server.mutations).toContainEqual(
			expect.objectContaining({
				method: "POST",
				path: "/api/v1/nodes/join-tickets",
				body: { name: "gpu-box", adminClient: expect.objectContaining({ publicKey: "AQIDBAUGBwg" }) },
			}),
		);
	});
	it("surfaces graceful 403 fallback when an N-1 server rejects minting join tickets", async () => {
		const dialog = await openAddNode(<NodesSettingsSection />, signedIn({ joinTicketForbidden: true }).fetch);
		clickSel("[data-mint-join-ticket]", dialog);
		expect(await within(dialog).findByText(/requires signing in on the web/i)).toBeTruthy();
	});
	it("renders read-only notice instead of error state when /api/v1/nodes and /api/v1/auth/sessions return 403 for Bearer pko_", async () => {
		const server = signedIn({ nodes: [], browserSessions: [] });
		renderWithApi(
			<>
				<NodesSettingsSection />
				<AccountSessionsSection />
			</>,
			(input, init) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				return url.includes("/api/v1/nodes") || url.includes("/api/v1/auth/sessions")
					? Promise.resolve(jsonResponse({ error: "forbidden" }, 403))
					: server.fetch(input, init);
			},
			"/settings/nodes",
		);
		await waitEl("[data-nodes-fleet-token-notice]");
		await waitEl("[data-browser-sessions-token-notice]");
		expect(screen.queryByText("Something went wrong")).toBeNull();
	});
	it("renders Linux loginctl enable-linger guidance banner when lingerStatus reports Linger=no", async () => {
		renderWithApi(<NodesSettingsSection lingerStatus="Linger=no" />, signedIn({ nodes: [] }).fetch, "/settings/nodes");
		expect((await waitEl("[data-linger-banner]")).textContent).toContain("loginctl enable-linger");
	});
	it("lists browser sessions in Settings › Account & Sessions and signs out another browser", async () => {
		renderApp(
			"/settings/sessions",
			signedIn({
				nodes: [],
				browserSessions: [browserSession("cur", { current: true }), browserSession("other", { userAgent: SAFARI_MAC, ip: "10.0.0.9" })],
			}).fetch,
		);
		await waitCount("[data-browser-session]", 2, firstRender);
		fireEvent.click(screen.getByRole("button", { name: "Sign out Safari 18 on macOS" }));
		await waitCount("[data-browser-session]", 1);
	});
});

describe("RFC-004 Admin Client Approval, Cancelable Models & Providers, and Clone Dialog", () => {
	async function connectedClient(replies: Record<string, unknown>, record: string[]) {
		const fake = await FakeNode.create("n1");
		const calls: ClientMessage[] = [];
		const baseWelcome = fake.welcome.bind(fake);
		fake.welcome = () => ({ ...baseWelcome(), clientRole: "admin" });
		const baseOnMessage = fake.onMessage;
		fake.onMessage = (msg, node) => {
			if ("id" in msg && msg.type in replies) {
				if (record.includes(msg.type)) calls.push(msg);
				reply(node, msg.id, replies[msg.type]);
			}
			baseOnMessage(msg, node);
		};
		const { store } = await pinFakeNode(fake);
		const client = new NodesClient({ socketUrl: "ws://local", store, label: "admin", socket: { create: socketTo(fake) } });
		await client.start();
		await waitFor(() => expect(client.channel("n1")).toBeDefined());
		return { fake, client, calls };
	}
	it("approves pending client with one click (defaulting wire role to admin) and removes allowed client", async () => {
		const [fpA, fpB] = ["aa".repeat(32), "bb".repeat(32)];
		const { client, calls } = await connectedClient(
			{
				"clients.list": {
					clients: [{ fingerprint: fpA, label: "Admin Laptop", role: "admin", addedAt: 1 }],
					pending: [{ fingerprint: fpB, label: "New Browser", firstSeen: 2 }],
				},
				"clients.allow": { ok: true },
				"clients.remove": { ok: true },
			},
			["clients.allow", "clients.remove"],
		);
		const view = render(<NodeClientsPanel nodeId="n1" nodeName="mac" client={client} clientRole="admin" />);
		await waitEl(`[data-pending-client='${fpB}']`);
		expect(q(`[data-pending-role='${fpB}']`)).toBeNull();
		await new Promise((r) => setTimeout(r, 550));
		clickSel(`[data-allow-client='${fpB}']`);
		await waitFor(() => expect(calls).toContainEqual(expect.objectContaining({ type: "clients.allow", fingerprint: fpB, role: "admin" })));
		const removeBtn = await waitEl<HTMLButtonElement>(`[data-remove-client='${fpA}']`);
		await waitFor(() => expect(removeBtn.disabled).toBe(false));
		await new Promise((r) => setTimeout(r, 550));
		fireEvent.click(removeBtn);
		const confirmRemoveBtn = await waitEl<HTMLButtonElement>(`[data-confirm-remove-client='${fpA}']`);
		await new Promise((r) => setTimeout(r, 550));
		fireEvent.click(confirmRemoveBtn);
		await waitFor(() => expect(calls).toContainEqual(expect.objectContaining({ type: "clients.remove", fingerprint: fpA })));
		// Degrades gracefully if connected to an N-1 daemon reporting clientRole="member".
		view.rerender(<NodeClientsPanel nodeId="n1" nodeName="mac" client={client} clientRole="member" />);
		expect((await waitEl<HTMLButtonElement>(`[data-allow-client='${fpB}']`)).disabled).toBe(true);
		expect(q(`[data-remove-client='${fpA}']`)).toBeNull();
		client.dispose();
	});
	it("checks updates, toggles idle auto-upgrade, triggers node.upgrade, and degrades cleanly on N-1 daemons", async () => {
		const statusPayload = {
			currentVersion: "0.6.0",
			currentBuildNumber: 7,
			managedRuntime: true,
			autoUpgradeEnabled: false,
			checkIntervalMinutes: 360,
			state: "available",
			availableVersion: "0.7.0",
			availableBuildNumber: 8,
		};
		const { client, calls } = await connectedClient(
			{
				"node.upgrade_status": statusPayload,
				"node.upgrade_config": { ...statusPayload, autoUpgradeEnabled: true },
				"node.upgrade": { status: "upgrading", currentVersion: "0.6.0", targetVersion: "0.7.0", buildNumber: 8 },
			},
			["node.upgrade_status", "node.upgrade_config", "node.upgrade"],
		);
		const onFeedback = vi.fn();
		const firstView = render(
			<NodeUpgradeControl nodeId="n1" nodeName="mac" currentVersion="0.6.0" client={client} onFeedback={onFeedback} />,
		);
		expect(await screen.findByText("v0.7.0 available")).toBeTruthy();

		fireEvent.click(q("[data-node-upgrade-check='n1']")!);
		await waitFor(() => expect(calls).toContainEqual(expect.objectContaining({ type: "node.upgrade_status", checkNow: true })));

		fireEvent.click(screen.getByRole("switch", { name: "Auto-upgrade when idle on mac" }));
		await waitFor(() => expect(calls).toContainEqual(expect.objectContaining({ type: "node.upgrade_config", autoUpgrade: true })));

		fireEvent.click(q("[data-node-upgrade-now='n1']")!);
		await waitFor(() => expect(calls).toContainEqual(expect.objectContaining({ type: "node.upgrade" })));
		expect(onFeedback).toHaveBeenCalledWith(expect.stringContaining("Updating mac to v0.7.0"));
		firstView.unmount();
		client.dispose();

		// N-1 daemon returning unsupported on `node.upgrade_status` still allows manual `Update now`.
		const legacyFake = await FakeNode.create("n2");
		const legacyCalls: ClientMessage[] = [];
		const baseOnMsg = legacyFake.onMessage;
		legacyFake.onMessage = (msg, node) => {
			if ("id" in msg) {
				if (msg.type === "node.upgrade_status") {
					void node.send({ type: "reply", id: msg.id, error: { code: "unsupported", message: "unknown request node.upgrade_status" } });
					return;
				}
				if (msg.type === "node.upgrade") {
					legacyCalls.push(msg);
					reply(node, msg.id, { status: "up_to_date", currentVersion: "0.6.0", targetVersion: "0.6.0", buildNumber: 7 });
					return;
				}
			}
			baseOnMsg(msg, node);
		};
		const { store: legacyStore } = await pinFakeNode(legacyFake);
		const legacyClient = new NodesClient({
			socketUrl: "ws://local",
			store: legacyStore,
			label: "admin",
			socket: { create: socketTo(legacyFake) },
		});
		await legacyClient.start();
		await waitFor(() => expect(legacyClient.channel("n2")).toBeDefined());
		render(<NodeUpgradeControl nodeId="n2" nodeName="old-linux" currentVersion="0.6.0" client={legacyClient} />);
		await waitFor(() => expect(q("[data-node-upgrade-check='n2']")).toBeNull());
		expect(q("[data-node-auto-upgrade]")).toBeNull();
		fireEvent.click(q("[data-node-upgrade-now='n2']")!);
		await waitFor(() => expect(legacyCalls).toContainEqual(expect.objectContaining({ type: "node.upgrade" })));
		legacyClient.dispose();
	});
	it("omits per-node Direct model providers override disclosure in NodesSettingsSection while keeping Cloud control", async () => {
		const server = signedIn({
			nodes: [makeNode("node-alpha", { name: "Alpha Mac", readAccess: false, cloudAgentV1: true, cloudAgentCapability: "supported" })],
		});
		renderApp("/settings/nodes", server.fetch);
		await waitCount("[data-node]", 1, firstRender);
		clickSel("[data-open-node='node-alpha']");
		await waitEl("[data-node-detail='node-alpha']");
		expect(q("[data-toggle-node-providers]")).toBeNull();
		expect(q("[data-node-providers-container]")).toBeNull();
		expect(q("[data-node-providers-sync-note]")?.textContent).toContain("Model providers sync automatically");
		expect(q("[data-toggle-node-cloud-control]")).not.toBeNull();
	});
	it("validates clone URLs in CloneCheckoutDialog and rejects unsafe protocols/flag-injection", async () => {
		const onClone = vi.fn(async () => {});
		render(<CloneCheckoutDialog nodeName="mac" home="/home/me" onClone={onClone} onCreate={vi.fn(async () => {})} onCancel={() => {}} />);
		const submit = (url: string, targetPath: string) => {
			fireEvent.change(screen.getByLabelText("Repository URL"), { target: { value: url } });
			fireEvent.change(screen.getByLabelText("Target path"), { target: { value: targetPath } });
			clickSel("[data-clone-submit]");
		};
		submit("--upload-pack=evil", "/home/me/evil");
		expect([Boolean(await screen.findByRole("alert")), onClone.mock.calls.length]).toEqual([true, 0]);
		submit("https://github.com/org/repo.git", "/home/me/repo");
		await waitFor(() => expect(onClone).toHaveBeenCalledWith({ url: "https://github.com/org/repo.git", targetPath: "/home/me/repo" }));
	});
});
