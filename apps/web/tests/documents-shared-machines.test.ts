import type { NodeEvent } from "@pika/protocol";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { NodeChannel } from "../src/nodes/channel";
import type { NodesSnapshot } from "../src/nodes/client";
import { useDocumentMachines } from "../src/pages/workspace/useDocumentAgents";

function fakeChannel() {
	const listeners = new Set<(event: NodeEvent) => void>();
	const channel = {
		state: { kind: "ready" as string },
		request: vi.fn(async () => ({ state: "ready", engine: "tectonic" })),
		onEvent: (listener: (event: NodeEvent) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
	return { channel, say: (event: unknown) => listeners.forEach((listener) => listener(event as NodeEvent)) };
}

describe("the machines of a document", () => {
	const snapshotOf = (...ids: string[]) => ({ nodes: ids.map((id) => ({ info: { id, name: `Node ${id}` } })) }) as unknown as NodesSnapshot;
	const channels = new Map<string, ReturnType<typeof fakeChannel>>();
	const client = {
		channel: (id: string) => channels.get(id)?.channel as unknown as NodeChannel | undefined,
		capabilities: (id: string) => new Set(id === "a" ? ["latex"] : []),
	};
	const mount = (from: typeof client | null, ...ids: string[]) =>
		renderHook(
			({ snapshot, preferred }: { snapshot: NodesSnapshot; preferred?: string }) => useDocumentMachines(from, snapshot, preferred),
			{ initialProps: { snapshot: snapshotOf(...ids) } as { snapshot: NodesSnapshot; preferred?: string } },
		);

	it("are none before the nodes are known", () => {
		const { result } = mount(null, "a");
		expect(result.current.list).toEqual([]);
		expect(result.current.connect("a")).toBeUndefined();
	});
	it("are the connected nodes, and the same object until one of them changes", async () => {
		channels.set("a", fakeChannel()).set("b", fakeChannel());
		const { result, rerender } = mount(client, "a", "b", "offline");
		const first = result.current;
		expect(first.list).toEqual([
			{ id: "a", name: "Node a", canCompileLatex: true },
			{ id: "b", name: "Node b", canCompileLatex: false },
		]);
		rerender({ snapshot: snapshotOf("a", "b", "offline") });
		expect(result.current).toBe(first);
		rerender({ snapshot: snapshotOf("a", "b"), preferred: "b" });
		expect(result.current).not.toBe(first);
		expect(result.current.preferredId).toBe("b");
		// A node that connected again has a new channel, and what used the old one has to connect again.
		const before = result.current;
		channels.set("a", fakeChannel());
		rerender({ snapshot: snapshotOf("a", "b"), preferred: "b" });
		expect(result.current).not.toBe(before);
	});
	it("pass requests on, and of the events only the progress of LaTeX", async () => {
		const node = fakeChannel();
		channels.clear();
		channels.set("a", node);
		const { result } = mount(client, "a");
		const machine = result.current.connect("a")!;
		expect(await machine.request("latex.status", {})).toMatchObject({ state: "ready" });
		expect(node.channel.request).toHaveBeenCalledWith("latex.status", {});
		const seen = vi.fn();
		const stop = machine.onProgress(seen);
		const progress = { type: "latex.progress", document: "d", step: "fetch" };
		act(() => {
			node.say({ type: "term.removed", terminalId: "t" });
			node.say(progress);
		});
		stop();
		node.say(progress);
		expect(seen.mock.calls).toEqual([[progress]]);
		node.channel.state.kind = "closed";
		expect(result.current.connect("a")).toBeUndefined();
		expect(result.current.connect("offline")).toBeUndefined();
	});
});
