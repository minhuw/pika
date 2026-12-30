import type { AgentAttachEntry, AgentInfo, OversizedSessionEntryStub, SessionEntryRecord } from "@pika/protocol/protocol";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentThreadState } from "../src/nodes/client";
import { reconcileOptimisticPromptsWithEntries } from "../src/nodes/client/normalize";
import { AgentThreadTranscriptBody } from "../src/nodes/workspace/AgentThreadView";

const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFElEQVR42mNk+M9QzwAEjDAGNzYAAIoaB/5t9uQAAAAASUVORK5CYII=";

const AGENT: AgentInfo = {
	agentId: "a1",
	sessionId: "sess-1",
	rootSessionId: "sess-1",
	name: "Atlas",
	kind: "agent",
	cwd: "/tmp/work",
	runState: "idle",
	archived: false,
	pinned: false,
	generation: 1,
	leafId: null,
	pendingRequests: [],
	createdAt: 1,
	updatedAt: 1,
};

function makeThread(entries: AgentAttachEntry[], loadedEntries: Record<string, string> = {}): AgentThreadState {
	return {
		agentId: "a1",
		attached: true,
		hydrationState: "hydrated",
		generation: 1,
		sessionId: "sess-1",
		leafId: null,
		entries,
		hasMoreBefore: false,
		resync: false,
		runState: "idle",
		streamingMessages: [],
		bashExecutions: [],
		processes: [],
		loadedEntries,
		optimisticPrompts: [],
		notices: [],
	};
}

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

function renderTranscript(opts: {
	entries: AgentAttachEntry[];
	loadedEntries?: Record<string, string>;
	connected?: boolean;
	compact?: boolean;
	onReadEntry?: (agentId: string, entryId: string) => Promise<string>;
	onCommandError?: (message: string | undefined) => void;
}) {
	const thread = makeThread(opts.entries, opts.loadedEntries);
	const props = {
		node: "n1",
		nodeName: "mac",
		home: "/tmp",
		agent: AGENT,
		thread,
		connected: opts.connected ?? true,
		compact: opts.compact ?? false,
		hideHeader: true,
		renderInspector: false,
		visibleOptimisticPrompts: [],
		onAttach: () => {},
		onDetach: () => {},
		...(opts.onReadEntry ? { onReadEntry: opts.onReadEntry } : {}),
		...(opts.onCommandError ? { onCommandError: opts.onCommandError } : {}),
		onCommand: async () => {},
		onRespond: async () => {},
		onStop: async () => {},
		onArchive: async () => {},
		onDelete: () => {},
	};
	return {
		...render(<AgentThreadTranscriptBody {...props} />),
		props,
	};
}

describe("sent user messages with pictures > 256 KiB", () => {
	it("renders words immediately and loads a small picture preview for compacted user messages", async () => {
		const fullEntry = {
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "2026-12-27T04:00:00.000Z",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "Check the spacing in this screenshot" },
					{ type: "image", data: TINY_PNG_B64, mimeType: "image/png", name: "spacing.png" },
				],
			},
		};
		const compactedEntry: SessionEntryRecord = {
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "2026-12-27T04:00:00.000Z",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "Check the spacing in this screenshot" },
					{ type: "image", mimeType: "image/png", name: "spacing.png", omitted: true, byteLength: 358_400 },
				],
			},
		};
		const onReadEntry = vi.fn(async () => JSON.stringify(fullEntry));

		const { rerender, props } = renderTranscript({ entries: [compactedEntry], connected: true, onReadEntry });

		// Words are visible immediately, never "Oversized entry"
		expect(screen.getByText("Check the spacing in this screenshot")).toBeTruthy();
		expect(screen.queryByText("Oversized entry")).toBeNull();
		// While preview is not loaded yet, shows one line with name and size
		expect(screen.getByText(/spacing\.png/)).toBeTruthy();
		expect(screen.getByText(/350\.0 KiB/)).toBeTruthy();

		await waitFor(() => expect(onReadEntry).toHaveBeenCalledWith("a1", "u1"));

		// Once loadedEntries receives the entry, renders the small image preview
		rerender(<AgentThreadTranscriptBody {...props} thread={makeThread([compactedEntry], { u1: JSON.stringify(fullEntry) })} />);
		const img = document.querySelector<HTMLImageElement>("[data-user-image-preview]");
		expect(img).not.toBeNull();
		expect(img!.src).toContain(`data:image/png;base64,${TINY_PNG_B64}`);
	});

	it("shows words and a single-line name + size fallback when offline or the picture cannot be loaded", () => {
		const compactedEntry: SessionEntryRecord = {
			type: "message",
			id: "u_offline",
			parentId: null,
			message: {
				role: "user",
				content: [
					{ type: "text", text: "Offline message with large screenshot" },
					{ type: "image", mimeType: "image/jpeg", omitted: true, byteLength: 420_000 },
				],
			},
		};
		renderTranscript({ entries: [compactedEntry], connected: false });

		expect(screen.getByText("Offline message with large screenshot")).toBeTruthy();
		expect(screen.queryByText("Oversized entry")).toBeNull();
		const fallback = document.querySelector("[data-user-image-fallback]");
		expect(fallback).not.toBeNull();
		expect(fallback!.textContent).toContain("JPEG image");
		expect(fallback!.textContent).toContain("410.2 KiB");
	});

	it("renders legacy OversizedSessionEntryStub user picture entries as normal user bubbles (not raw JSON) and reconciles optimistic prompts", async () => {
		const rawOldEntry = {
			type: "message",
			id: "u_legacy",
			parentId: null,
			timestamp: "2026-12-26T10:00:00.000Z",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "Legacy large screenshot message" },
					{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
				],
			},
		};
		const legacyStub: OversizedSessionEntryStub = {
			id: "u_legacy",
			type: "message",
			parentId: null,
			oversized: true,
			byteLength: 450_000,
			preview: `${JSON.stringify(rawOldEntry).slice(0, 220)}…`,
		};

		// Reconciles optimistic prompt cleanly even against an old pika-node stub
		const reconciled = reconcileOptimisticPromptsWithEntries(
			[
				{
					id: "opt-1",
					agentId: "a1",
					text: "Legacy large screenshot message",
					imageCount: 1,
					baselineLastEntryId: null,
					waking: false,
					settled: false,
				},
			],
			"a1",
			[legacyStub],
		);
		expect(reconciled.remaining).toHaveLength(0);

		const onReadEntry = vi.fn(async () => JSON.stringify(rawOldEntry));
		renderTranscript({ entries: [legacyStub], connected: true, onReadEntry });

		expect(screen.getByText("Legacy large screenshot message")).toBeTruthy();
		expect(screen.queryByText("Oversized entry")).toBeNull();
		expect(document.querySelector("[data-oversized-entry]")).toBeNull();
		expect(document.querySelector("[data-user-image-fallback]")).not.toBeNull();
		await waitFor(() => expect(onReadEntry).toHaveBeenCalledWith("a1", "u_legacy"));
	});

	it("keeps non-user oversized entries (such as toolResult) rendered as Oversized entry", () => {
		const toolStub: OversizedSessionEntryStub = {
			id: "t_big",
			type: "message",
			parentId: null,
			oversized: true,
			byteLength: 400_000,
			preview: '{"type":"message","id":"t_big","message":{"role":"toolResult","content":[{"type":"text","text":"huge stdout..."}]}}',
		};
		renderTranscript({ entries: [toolStub], connected: true });
		expect(screen.getByText("Oversized entry")).toBeTruthy();
	});

	it("silently falls back to the one-line name + size row when onReadEntry fails and blocks unsafe SVG data URIs", async () => {
		const failedEntry: SessionEntryRecord = {
			type: "message",
			id: "u_fail",
			parentId: null,
			message: {
				role: "user",
				content: [
					{ type: "text", text: "Cannot fetch this picture right now" },
					{ type: "image", mimeType: "image/webp", name: "board.webp", omitted: true, byteLength: 512_000 },
				],
			},
		};
		const svgEntry: SessionEntryRecord = {
			type: "message",
			id: "u_svg",
			parentId: "u_fail",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "SVG payload stays safe" },
					{ type: "image", mimeType: "image/svg+xml", name: "vector.svg", data: btoa("<svg/>") },
				],
			},
		};
		const onReadEntry = vi.fn(async () => {
			throw new Error("entry evicted");
		});
		const onCommandError = vi.fn();

		renderTranscript({
			entries: [failedEntry, svgEntry],
			connected: true,
			compact: true,
			onReadEntry,
			onCommandError,
		});

		await waitFor(() => expect(onReadEntry).toHaveBeenCalledWith("a1", "u_fail"));
		expect(onCommandError).not.toHaveBeenCalled();
		expect(screen.getByText("Cannot fetch this picture right now")).toBeTruthy();
		expect(screen.getByText("SVG payload stays safe")).toBeTruthy();
		expect(document.querySelector("[data-user-image-preview]")).toBeNull();
		const fallbacks = Array.from(document.querySelectorAll("[data-user-image-fallback]")).map((el) => el.textContent ?? "");
		expect(fallbacks.some((t) => t.includes("board.webp") && t.includes("500.0 KiB"))).toBe(true);
		expect(fallbacks.some((t) => t.includes("vector.svg"))).toBe(true);
	});

	it("recovers full words and preview when a legacy stub starts with the image before text", () => {
		const rawImageFirst = {
			type: "message",
			id: "u_img_first",
			parentId: null,
			message: {
				role: "user",
				content: [
					{ type: "image", data: TINY_PNG_B64, mimeType: "image/png", name: "first.png" },
					{ type: "text", text: "Words placed after the screenshot" },
				],
			},
		};
		const stub: OversizedSessionEntryStub = {
			id: "u_img_first",
			type: "message",
			parentId: null,
			oversized: true,
			byteLength: 420_000,
			preview:
				'{"type":"message","id":"u_img_first","parentId":null,"message":{"role":"user","content":[{"type":"image","data":"iVBORw0KGgoAAAANSUhEUg…',
		};
		const { rerender, props } = renderTranscript({ entries: [stub], connected: false });
		expect(screen.queryByText("Oversized entry")).toBeNull();
		expect(document.querySelector("[data-user-image-fallback]")?.textContent).toContain("Image");

		rerender(<AgentThreadTranscriptBody {...props} thread={makeThread([stub], { u_img_first: JSON.stringify(rawImageFirst) })} />);
		expect(screen.getByText("Words placed after the screenshot")).toBeTruthy();
		expect(document.querySelector<HTMLImageElement>("[data-user-image-preview]")?.alt).toBe("first.png");
	});
});
