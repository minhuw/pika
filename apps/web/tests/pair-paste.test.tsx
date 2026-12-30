import { act, fireEvent, waitFor } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NodesClient } from "../src/nodes/client";
import { fingerprintHexToBase64Url, formatPairLink, parsePairLink, toBase64Url } from "../src/nodes/contract";
import { MemoryKeyStore } from "../src/nodes/identity";
import { WorkspaceRuntimeProvider } from "../src/nodes/runtime";
import { NodesClientFactory, WorkspacePage } from "../src/pages/Workspace";
import { FakeNode, nodeCrypto, settle, socketTo } from "./support/fakeNode";
import { renderWithApi } from "./support/render";
import { wireFakeNodeRpc } from "./support/workspace";
import { defaultWorkspaceFetch } from "./support/workspaceMount";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
});

afterEach(() => {
	sessionStorage.clear();
});

type Mode = "direct" | "confirm_on_approver";

const random = (bytes: number) => toBase64Url(nodeCrypto.getRandomValues(new Uint8Array(bytes)));
const find = <T extends Element = HTMLButtonElement>(selector: string) => document.querySelector<T>(selector);
const appears = (selector: string) => waitFor(() => expect(find(selector)).toBeTruthy(), { timeout: 20_000 });

/** The Workspace of a machine that is not paired, with a link for it pasted and "Connect" pressed. */
async function connectPasted(mode: Mode) {
	const fake = await FakeNode.create("n1");
	wireFakeNodeRpc(fake, { capabilities: ["terminal", "files", "agent"] } as never);
	const store = new MemoryKeyStore();
	const link = formatPairLink({
		origin: "https://pika.example",
		nodeId: "n1",
		pid: random(6),
		secret: random(16),
		nodeFingerprintB64: fingerprintHexToBase64Url(fake.identity.fingerprint)!,
		mode,
	});
	let client!: NodesClient;
	const view = renderWithApi(
		<NodesClientFactory.Provider
			value={(options) => {
				client = new NodesClient({ ...options, store, socket: { create: socketTo(fake, "mac") } });
				return client;
			}}
		>
			<WorkspaceRuntimeProvider>
				<Routes>
					<Route path="/workspace/:node?/:terminal?" element={<WorkspacePage />} />
					<Route path="*" element={null} />
				</Routes>
			</WorkspaceRuntimeProvider>
		</NodesClientFactory.Provider>,
		defaultWorkspaceFetch(),
		"/workspace/n1",
	);
	await appears("[data-paste-pair-link-toggle]");
	fireEvent.click(find("[data-paste-pair-link-toggle]")!);
	fireEvent.change(find("[data-paste-pair-link-input]")!, { target: { value: link } });
	fireEvent.submit(find("[data-paste-pair-link-form]")!);
	await appears("[data-pair-connect]");
	await act(async () => void (await settle()));

	fake.allowed.add(client.identityFingerprint()!);
	const welcome = fake.welcome;
	if (mode === "confirm_on_approver") {
		fake.welcome = () => ({ type: "hs_wait", pid: parsePairLink(link)!.pid, checkCode: "4829", remainingMs: 200_000 }) as never;
	}
	fireEvent.click(find("[data-pair-connect]")!);
	await act(async () => void (await settle()));
	return { fake, store, view, client, welcome };
}

const handshakes = (fake: FakeNode) => fake.wire.filter((item) => "body" in item && item.body.t === "hs1").length;
const closes = (fake: FakeNode) => fake.wire.flatMap((item) => ("close" in item ? [`${item.from}:${item.close}`] : []));

describe("a pair link pasted in the Workspace", () => {
	it.each<Mode>(["direct", "confirm_on_approver"])(
		"%s: the connection that has just succeeded is not cut",
		async (mode) => {
			const { fake, store, client, welcome } = await connectPasted(mode);
			if (mode === "confirm_on_approver") {
				expect(find("[data-pair-check-code='4829']")).toBeTruthy();
				fake.welcome = welcome;
				await act(async () => {
					await fake.send(welcome());
					await settle();
				});
			}
			await appears("[data-pair-connected-banner]");
			await act(async () => void (await settle(60)));

			expect(client.getSnapshot().nodes[0]!.link.kind).toBe("ready");
			expect(await store.pins()).toHaveLength(1);
			expect({ handshakes: handshakes(fake), closes: closes(fake) }).toEqual({ handshakes: 1, closes: [] });
		},
		45_000,
	);

	it("leaving before the machine is ready still cancels", async () => {
		const { fake, store, view, client } = await connectPasted("confirm_on_approver");
		expect(client.getSnapshot().nodes[0]!.link.kind).toBe("awaiting_approval");
		const cancel = vi.spyOn(client, "cancelPairConnect");

		view.unmount();
		await settle();

		expect(cancel).toHaveBeenCalledWith("n1");
		expect(closes(fake)).toEqual(["client:closed"]);
		expect(await store.pins()).toEqual([]);
	}, 45_000);
});
