import { createHash } from "node:crypto";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFolderSession } from "../src/documents/files/folder";
import type { ModeShell } from "../src/documents/mode";
import { WebCanvas } from "../src/documents/modes/web/Canvas";
import type { Requests, RequestType, Results } from "../src/nodes/contract";
import { EditorStore, type FileTab } from "../src/nodes/editor";
import { clearDocumentProblems, getDocumentProblems } from "../src/nodes/editor-status";
import { NodeFiles } from "../src/nodes/files";

function stubShell(): ModeShell {
	return {
		readOnly: false,
		threads: [],
		changes: [],
		pending: [],
		activeChange: null,
		bind: () => () => {},
		setSelection: () => {},
		activateThread: () => {},
		activateChange: () => {},
		layoutChanged: () => {},
		setPresenting: () => {},
		showHistory: () => {},
		notify: () => () => {},
		askAgent: () => {},
	};
}

function makeFiles(entries: Record<string, string>) {
	const req = async <T extends RequestType>(type: T, params: Requests[T]): Promise<Results[T]> => {
		if (type === "fs.read") {
			const p = (params as Requests["fs.read"]).path;
			const data = entries[p];
			if (data === undefined) throw new Error(`ENOENT: ${p}`);
			const hash = createHash("sha256").update(data).digest("hex");
			return { kind: "text", path: p, data, hash, mtimeMs: 1, size: Buffer.byteLength(data), truncated: false } as unknown as Results[T];
		}
		if (type === "fs.list") {
			const dir = (params as Requests["fs.list"]).root;
			const prefix = dir.endsWith("/") ? dir : `${dir}/`;
			const paths = Object.keys(entries)
				.filter((k) => k.startsWith(prefix))
				.map((k) => k.slice(prefix.length));
			return { root: dir, realRoot: dir, paths, truncated: false } as unknown as Results[T];
		}
		if (type === "fs.watch") return { watched: false } as unknown as Results[T];
		if (type === "fs.unwatch") return {} as unknown as Results[T];
		return {} as unknown as Results[T];
	};
	return new NodeFiles({ request: req, onEvent: () => () => {} } as never);
}

beforeEach(() => {
	clearDocumentProblems();
});

afterEach(() => {
	cleanup();
	clearDocumentProblems();
});

describe("HTML folder refused-file warnings and status footer count", () => {
	it("shows one specific warning per refused file (not a second generic network warning) and reports the same count to the status footer", async () => {
		const ROOT = "/repo/walk";
		const files = makeFiles({
			[`${ROOT}/index.html`]: "<!doctype html><html><body><h1>Walk</h1></body></html>",
			[`${ROOT}/trail.json`]: '{"km":6}',
		});
		const store = new EditorStore();
		store.setFiles(files);

		await store.open(`${ROOT}/index.html`);
		const session = createFolderSession(store, store.tab(`file:${ROOT}/index.html`) as FileTab, {
			modeType: "web",
			root: ROOT,
			realRoot: ROOT,
			mainPath: "index.html",
			openedRelPath: "index.html",
			initialPaths: ["index.html", "trail.json"],
		});

		try {
			render(<WebCanvas session={session} shell={stubShell()} />);
			const iframe = await waitFor(() => {
				const el = document.querySelector<HTMLIFrameElement>("[data-web-preview] iframe");
				if (!el) throw new Error("missing iframe");
				return el;
			});

			const sendFromFrame = (data: unknown) => {
				window.dispatchEvent(new MessageEvent("message", { data, origin: "null", source: iframe.contentWindow }));
			};

			// Also simulate a base-path deployment (/u/alice/doc-frame.html) where relative fetches resolve under /u/alice/.
			iframe.src = "http://localhost:5417/u/alice/doc-frame.html";

			// Simulate three refused folder fetches (.env, omitted.json, ../beside.json),
			// each emitting folder-blocked followed by the browser's connect-src CSP violation.
			act(() => {
				sendFromFrame({ pika: "doc-page", type: "folder-blocked", ref: ".env" });
				sendFromFrame({ pika: "doc-page", type: "blocked", directive: "connect-src", address: "http://localhost:5417/u/alice/.env" });

				sendFromFrame({ pika: "doc-page", type: "folder-blocked", ref: "omitted.json" });
				sendFromFrame({
					pika: "doc-page",
					type: "blocked",
					directive: "connect-src",
					address: "http://localhost:5417/u/alice/omitted.json",
				});

				sendFromFrame({ pika: "doc-page", type: "folder-blocked", ref: "../beside.json" });
				sendFromFrame({ pika: "doc-page", type: "blocked", directive: "connect-src", address: "http://localhost:5417/u/beside.json" });
			});

			const rows = await waitFor(() => {
				const items = [...document.querySelectorAll("[data-problems] li")];
				if (items.length === 0) throw new Error("no problems rendered");
				return items;
			});

			// Exactly 3 warnings (one per file, each with its specific reason, zero duplicate generic CSP warnings)
			expect(rows).toHaveLength(3);
			const text = rows.map((el) => el.textContent ?? "").join("\n");
			expect(text).toContain(".env is not allowed in a page preview.");
			expect(text).toContain("omitted.json is not allowed or not found in this folder.");
			expect(text).toContain("../beside.json is outside this folder and cannot be loaded.");
			expect(text).not.toContain("Pages have no network access.");

			// Status footer reports the exact same warning count (3)
			expect(getDocumentProblems()?.warnings).toBe(3);
			expect(getDocumentProblems()?.errors).toBe(0);

			// An unrelated CSP violation (not reported via folder-blocked) is still shown and counted
			act(() => {
				sendFromFrame({ pika: "doc-page", type: "blocked", directive: "img-src", address: "https://other.example/pixel.png" });
			});
			await waitFor(() => expect(document.querySelectorAll("[data-problems] li")).toHaveLength(4));
			expect(getDocumentProblems()?.warnings).toBe(4);
		} finally {
			session.close();
		}
	});
});
