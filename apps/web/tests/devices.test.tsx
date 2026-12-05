import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { NodeSummary } from "../src/lib/types";
import { buildPinnedJoinTicket } from "../src/nodes/AddNodeModal";
import { CloneCheckoutDialog } from "../src/nodes/CloneCheckoutDialog";
import { ModelsPanel } from "../src/nodes/ModelsPanel";
import { NodeClientsPanel } from "../src/nodes/NodeClientsPanel";
import { NodesClient } from "../src/nodes/client";
import type { ClientMessage, NodeMessage } from "../src/nodes/contract";
import { clientIdentity, MemoryKeyStore } from "../src/nodes/identity";
import { Sha256 } from "../src/nodes/sha256";
import { NodesPage } from "../src/pages/Devices";
import { browserSession, SAFARI_MAC } from "./support/fixtures";
import { FakeNode, nodeCrypto, settle, socketTo } from "./support/fakeNode";
import { renderApp, renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";

function makeNode(id: string, overrides: Partial<NodeSummary> = {}): NodeSummary {
	return {
		id,
		name: id,
		online: true,
		readAccess: false,
		legacyDeviceIds: [],
		host: `${id}.local`,
		lastSeenAt: "2026-12-01T10:00:00Z",
		...overrides,
	};
}

function signedIn(extra: Parameters<typeof createFakeServer>[0] = {}) {
	return createFakeServer({ password: "hunter2", authenticated: true, ...extra });
}

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
});

afterEach(() => {
	vi.useRealTimers();
});

describe("RFC-004 v2 Nodes Management UI (/nodes & /devices)", () => {
	it("is linked from the band's More menu as Nodes and keeps /devices compatible", async () => {
		renderApp("/", createFakeServer({}).fetch);
		const nav = await screen.findByRole("navigation", { name: "Main" });
		await within(nav).findByRole("link", { name: "Active sessions" });
		const more = within(nav).getByRole("button", { name: "More" });
		fireEvent.click(more);
		const items = (await screen.findAllByRole("menuitem")).map((el) => el.textContent);
		expect(items).toEqual(["Chatrooms", "Memory", "Extensions", "Nodes", "Documentation", "Settings"]);
		fireEvent.click(screen.getByRole("menuitem", { name: "Nodes" }));
		expect(await screen.findByRole("heading", { name: "Nodes", level: 1 })).toBeTruthy();
		expect(within(nav).getByRole("button", { name: "More" }).getAttribute("aria-current")).toBe("true");
	});

	it("lists v2 nodes, toggles readAccess (defaulting off), renames, revokes, and adopts legacy v26 devices", async () => {
		const server = signedIn({
			nodes: [
				makeNode("node-alpha", { name: "Alpha Mac", readAccess: false }),
				makeNode("node-beta", { name: "Beta Linux", online: false, readAccess: true }),
			],
		});
		renderApp("/nodes", server.fetch);
		await waitFor(() => expect(document.querySelectorAll("[data-node]")).toHaveLength(2));

		const alphaRow = document.querySelector<HTMLElement>("[data-node='node-alpha']")!;
		expect(alphaRow.querySelector("[data-read-access]")!.getAttribute("data-read-access")).toBe("off");

		// Toggle readAccess ON -> PATCH /api/v1/nodes/node-alpha
		fireEvent.click(within(alphaRow).getByRole("switch", { name: "Agents can read on Alpha Mac" }));
		await waitFor(() => expect(alphaRow.querySelector("[data-read-access]")!.getAttribute("data-read-access")).toBe("on"));
		expect(server.mutations).toContainEqual(
			expect.objectContaining({ method: "PATCH", path: "/api/v1/nodes/node-alpha", body: { readAccess: true } }),
		);

		// Rename Alpha Mac -> Studio Alpha
		fireEvent.click(within(alphaRow).getByRole("button", { name: "Rename Alpha Mac" }));
		const renameDialog = await screen.findByRole("dialog");
		fireEvent.change(within(renameDialog).getByLabelText("Node name"), { target: { value: "Studio Alpha" } });
		fireEvent.click(within(renameDialog).getByRole("button", { name: "Rename" }));
		await waitFor(() => expect(screen.getByText("Studio Alpha")).toBeTruthy());

		// Adopt legacy v26 device -> POST /api/v1/nodes/node-alpha/adopt-device
		fireEvent.click(document.querySelector("[data-adopt-device-btn='node-alpha']")!);
		const adoptDialog = await screen.findByRole("dialog");
		fireEvent.change(adoptDialog.querySelector("[data-adopt-device-input]")!, { target: { value: "dev-v26-old" } });
		fireEvent.click(adoptDialog.querySelector("[data-adopt-device-submit]")!);
		await waitFor(() => expect(screen.getByText(/4 sessions, 2 memory scopes rebound/i)).toBeTruthy());
		expect(document.querySelector("[data-adopted-devices='dev-v26-old']")).not.toBeNull();

		// Revoke Beta Linux -> DELETE /api/v1/nodes/node-beta
		fireEvent.click(screen.getByRole("button", { name: "Revoke Beta Linux" }));
		const revokeDialog = await screen.findByRole("dialog");
		fireEvent.click(within(revokeDialog).getByRole("button", { name: "Revoke" }));
		await waitFor(() => expect(document.querySelector("[data-node='node-beta']")).toBeNull());
	});

	it("mints cookie-authenticated join tickets and locally appends .sha256_hex(adminSpki)", async () => {
		const spkiBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
		const expectedHash = new Sha256().update(spkiBytes).hex();
		expect(buildPinnedJoinTicket("pkt_abc", spkiBytes)).toBe(`pkt_abc.${expectedHash}`);

		const server = signedIn({ nodes: [] });
		renderWithApi(
			<NodesPage adminIdentity={{ spki: "AQIDBAUGBwg", spkiBytes, fingerprint: "ff".repeat(32) }} />,
			server.fetch,
			"/nodes",
		);
		fireEvent.click(await screen.findByRole("button", { name: /Add Node/i }));
		const dialog = await screen.findByRole("dialog", { name: "Add Node" });
		fireEvent.change(within(dialog).getByLabelText("Optional node name"), { target: { value: "gpu-box" } });
		fireEvent.click(dialog.querySelector("[data-mint-join-ticket]")!);

		const ticketEl = await waitFor(() => {
			const el = dialog.querySelector("[data-pinned-join-ticket]");
			if (!el) throw new Error("waiting");
			return el;
		});
		expect(ticketEl.textContent).toBe(`pkt_FakeSecretTokenValueForTesting1234567890abc.${expectedHash}`);
		expect(dialog.querySelector("[data-join-command]")!.textContent).toContain("pika-node join");
	});

	it("surfaces 403 cookie-only rejection when minting join ticket with Bearer pko_", async () => {
		const server = signedIn({ joinTicketForbidden: true });
		renderWithApi(<NodesPage />, server.fetch, "/nodes");
		fireEvent.click(await screen.findByRole("button", { name: /Add Node/i }));
		const dialog = await screen.findByRole("dialog", { name: "Add Node" });
		fireEvent.click(dialog.querySelector("[data-mint-join-ticket]")!);
		expect(await within(dialog).findByText(/requires interactive browser sign-in/i)).toBeTruthy();
	});

	it("renders read-only notice instead of error state when /api/v1/nodes and /api/v1/auth/sessions return 403 for Bearer pko_", async () => {
		const server = signedIn({ nodes: [], browserSessions: [] });
		const forbiddenFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/v1/nodes") || url.includes("/api/v1/auth/sessions")) {
				return new Response(JSON.stringify({ error: "forbidden" }), {
					status: 403,
					headers: { "content-type": "application/json" },
				});
			}
			return server.fetch(input, init);
		};
		renderWithApi(<NodesPage />, forbiddenFetch, "/nodes");
		await waitFor(() => expect(document.querySelector("[data-nodes-token-notice]")).not.toBeNull());
		await waitFor(() => expect(document.querySelector("[data-browser-sessions-token-notice]")).not.toBeNull());
		expect(screen.queryByText("Something went wrong")).toBeNull();
	});

	it("renders Linux loginctl enable-linger guidance banner when lingerStatus reports Linger=no", async () => {
		const server = signedIn({ nodes: [] });
		renderWithApi(<NodesPage lingerStatus="Linger=no" />, server.fetch, "/nodes");
		const banner = await waitFor(() => {
			const el = document.querySelector("[data-linger-banner]");
			if (!el) throw new Error("missing");
			return el;
		});
		expect(banner.textContent).toContain("loginctl enable-linger");
	});

	it("lists browser sessions and signs out another browser", async () => {
		const server = signedIn({
			nodes: [],
			browserSessions: [
				browserSession("cur", { current: true }),
				browserSession("other", { userAgent: SAFARI_MAC, ip: "10.0.0.9" }),
			],
		});
		renderApp("/nodes", server.fetch);
		await waitFor(() => expect(document.querySelectorAll("[data-browser-session]")).toHaveLength(2));
		fireEvent.click(screen.getByRole("button", { name: "Sign out Safari 18 on macOS" }));
		await waitFor(() => expect(document.querySelectorAll("[data-browser-session]")).toHaveLength(1));
	});
});

describe("RFC-004 Admin Client Approval, Cancelable Models & Providers, and Clone Dialog", () => {
	async function connectedClient(handler: (msg: ClientMessage, node: FakeNode) => void) {
		const fake = await FakeNode.create("n1");
		const baseWelcome = fake.welcome.bind(fake);
		fake.welcome = () => ({ ...baseWelcome(), clientRole: "admin" });
		const baseOnMessage = fake.onMessage;
		fake.onMessage = (msg, node) => {
			handler(msg, node);
			baseOnMessage(msg, node);
		};
		const store = new MemoryKeyStore();
		const id = await clientIdentity(store);
		fake.allowed.add(id.fingerprint);
		await store.pin({ node: fake.id, fingerprint: fake.identity.fingerprint, publicKey: "k", name: "mac", pinnedAt: 1 });
		const client = new NodesClient({ socketUrl: "ws://local", store, label: "admin", socket: { create: socketTo(fake) } });
		await client.start();
		await waitFor(() => expect(client.channel("n1")).toBeDefined());
		return { fake, client };
	}

	it("approves pending client with selected admin/member role and removes allowed client", async () => {
		const calls: ClientMessage[] = [];
		const { client } = await connectedClient((msg, node) => {
			if (!("id" in msg)) return;
			if (msg.type === "clients.list") {
				void node.send({
					type: "reply",
					id: msg.id,
					result: {
						clients: [{ fingerprint: "aa".repeat(32), label: "Admin Laptop", role: "admin", addedAt: 1 }],
						pending: [{ fingerprint: "bb".repeat(32), label: "New Browser", firstSeen: 2 }],
					},
				} as NodeMessage);
			} else if (msg.type === "clients.allow" || msg.type === "clients.remove") {
				calls.push(msg);
				void node.send({ type: "reply", id: msg.id, result: { ok: true } } as NodeMessage);
			}
		});

		render(<NodeClientsPanel nodeId="n1" nodeName="mac" client={client} clientRole="admin" />);
		await waitFor(() => expect(document.querySelector(`[data-pending-client='${"bb".repeat(32)}']`)).not.toBeNull());
		fireEvent.change(document.querySelector(`[data-pending-role='${"bb".repeat(32)}']`)!, { target: { value: "admin" } });
		fireEvent.click(document.querySelector(`[data-allow-client='${"bb".repeat(32)}']`)!);
		await waitFor(() =>
			expect(calls).toContainEqual(expect.objectContaining({ type: "clients.allow", fingerprint: "bb".repeat(32), role: "admin" })),
		);

		await waitFor(() => {
			const btn = document.querySelector<HTMLButtonElement>(`[data-remove-client='${"aa".repeat(32)}']`);
			expect(btn).not.toBeNull();
			expect(btn!.disabled).toBe(false);
		});
		fireEvent.click(document.querySelector(`[data-remove-client='${"aa".repeat(32)}']`)!);
		await waitFor(() =>
			expect(calls).toContainEqual(expect.objectContaining({ type: "clients.remove", fingerprint: "aa".repeat(32) })),
		);
		client.dispose();
	});

	it("runs cancelable Models & Providers login flow (events + prompt + cancel) and Sync Magpie to Nodes", async () => {
		const calls: ClientMessage[] = [];
		const { fake, client } = await connectedClient((msg, node) => {
			if (!("id" in msg)) return;
			if (msg.type === "models.status") {
				void node.send({
					type: "reply",
					id: msg.id,
					result: {
						providers: [{ providerId: "anthropic", name: "Anthropic", authTypes: ["oauth", "api_key"], configured: false }],
					},
				} as NodeMessage);
			} else if (msg.type === "models.login_start") {
				calls.push(msg);
				void node.send({ type: "reply", id: msg.id, result: { loginId: "login-9" } } as NodeMessage);
			} else if (msg.type === "models.login_respond" || msg.type === "models.login_cancel") {
				calls.push(msg);
				void node.send({ type: "reply", id: msg.id, result: {} } as NodeMessage);
			} else if (msg.type === "models.sync_magpie") {
				calls.push(msg);
				void node.send({ type: "reply", id: msg.id, result: { synced: true, providerId: "anthropic" } } as NodeMessage);
			}
		});

		render(<ModelsPanel nodeId="n1" nodeName="mac" client={client} />);
		await waitFor(() => expect(document.querySelector("[data-model-provider='anthropic']")).not.toBeNull());

		fireEvent.click(document.querySelector("[data-provider-login='anthropic']")!);
		await waitFor(() => expect(document.querySelector("[data-models-login-flow='login-9']")).not.toBeNull());

		await act(async () => {
			await fake.send({ type: "models.login_event", loginId: "login-9", event: { type: "device_code", userCode: "ABCD-1234", verificationUri: "https://auth.example.com" } });
			await fake.send({ type: "models.login_prompt", loginId: "login-9", promptId: "p-1", prompt: { type: "secret", message: "Paste API key" } });
			await settle(20);
		});
		expect(screen.getByText("ABCD-1234")).toBeTruthy();
		expect(document.querySelector("[data-models-login-prompt='p-1']")).not.toBeNull();

		fireEvent.click(document.querySelector("[data-models-login-cancel]")!);
		await waitFor(() => expect(calls).toContainEqual(expect.objectContaining({ type: "models.login_cancel", loginId: "login-9" })));

		// Sync Magpie to Nodes (freshly entered credentials only)
		fireEvent.click(document.querySelector("[data-toggle-magpie]")!);
		fireEvent.change(screen.getByLabelText("Magpie API key"), { target: { value: "sk-ant-fresh-123" } });
		fireEvent.click(document.querySelector("[data-magpie-sync-submit]")!);
		await waitFor(() =>
			expect(calls).toContainEqual(expect.objectContaining({ type: "models.sync_magpie", apiKey: "sk-ant-fresh-123" })),
		);
		client.dispose();
	});

	it("validates clone URLs in CloneCheckoutDialog and rejects unsafe protocols/flag-injection", async () => {
		const onClone = vi.fn(async () => {});
		const onCreate = vi.fn(async () => {});
		render(<CloneCheckoutDialog nodeName="mac" home="/home/me" onClone={onClone} onCreate={onCreate} onCancel={() => {}} />);

		fireEvent.change(screen.getByLabelText("Repository URL"), { target: { value: "--upload-pack=evil" } });
		fireEvent.change(screen.getByLabelText("Target path"), { target: { value: "/home/me/evil" } });
		fireEvent.click(document.querySelector("[data-clone-submit]")!);
		expect(await screen.findByRole("alert")).toBeTruthy();
		expect(onClone).not.toHaveBeenCalled();

		fireEvent.change(screen.getByLabelText("Repository URL"), { target: { value: "https://github.com/org/repo.git" } });
		fireEvent.change(screen.getByLabelText("Target path"), { target: { value: "/home/me/repo" } });
		fireEvent.click(document.querySelector("[data-clone-submit]")!);
		await waitFor(() => expect(onClone).toHaveBeenCalledWith({ url: "https://github.com/org/repo.git", targetPath: "/home/me/repo" }));
	});
});
