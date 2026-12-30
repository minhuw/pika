// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import OpenFile from "../src/documents/OpenFile";
import { loadMode, MODE_LOADERS } from "../src/documents/registry";
import type { FileProposal, FileReview, NodeEvent, Requests, RequestType, Results } from "../src/nodes/contract";
import { EditorStore, type FileTab } from "../src/nodes/editor";
import { NodeFiles } from "../src/nodes/files";
import { Disk } from "./support/disk";
import "./support/text-document";

const PATH = "/work/repo/Picture-check.md";
const DEEP_PATH = "/work/repo/a/b/Picture-check.md";
const ROOT = "/work/repo";
const JPEG_A = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const JPEG_B = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x47]);
const PNG_A = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_B = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0b]);

let urls: { url: string; blob: Blob; revoked: boolean }[] = [];

beforeAll(async () => void (await loadMode(MODE_LOADERS, "text")), 60_000);

beforeEach(() => {
	urls = [];
	vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
		const url = `blob:test/${urls.length + 1}`;
		urls.push({ url, blob: blob as Blob, revoked: false });
		return url;
	});
	vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
		const entry = urls.find((item) => item.url === url);
		if (entry) entry.revoked = true;
	});
	Range.prototype.getBoundingClientRect ??= () => new DOMRect(0, 0, 10, 10);
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

function View({ store, root = ROOT }: { store: EditorStore; root?: string }) {
	const { tabs, offline } = useSyncExternalStore(store.subscribe, store.getSnapshot);
	return (
		<OpenFile
			store={store}
			tab={tabs[0] as FileTab}
			nodeName="Studio"
			connected={!offline}
			root={root}
			branch="main"
			comparison={null}
			onOpenCode={() => {}}
		/>
	);
}

async function openMarkdown(
	md: string,
	files: Record<string, Buffer> = {},
	extra?: { path?: string; root?: string; review?: FileReview; disk?: Disk },
) {
	const path = extra?.path ?? PATH;
	const root = extra?.root ?? ROOT;
	const disk = extra?.disk ?? new Disk();
	disk.put(md, path);
	for (const [p, bytes] of Object.entries(files)) disk.put(bytes, p);
	const baseFiles = disk.connect();
	const events = new Set<(event: NodeEvent) => void>();
	const nodeFiles = new NodeFiles(
		{
			onEvent(listener) {
				events.add(listener);
				const stop = baseFiles.channel.onEvent(listener);
				return () => {
					events.delete(listener);
					stop();
				};
			},
			async request<K extends RequestType>(type: K, params: Requests[K]): Promise<Results[K]> {
				if (extra?.review && type === "review.list") {
					return structuredClone("path" in (params as object) ? extra.review : { documents: [extra.review] }) as Results[K];
				}
				return baseFiles.channel.request(type, params);
			},
		},
		{ fileReview: Boolean(extra?.review), canReadBytes: true },
	);
	const store = new EditorStore();
	await store.setFiles(nodeFiles);
	await store.open(path);
	render(<View store={store} root={root} />);
	await waitFor(() => expect(document.querySelector(".doc-prose")).toBeTruthy());
	return { disk, store, nodeFiles };
}

it("shows relative JPEG and PNG images via fs.readBytes and redraws when the file changes on disk", async () => {
	const { disk } = await openMarkdown(
		"# Image check\n\n![Original](timetable.jpg)\n\n![Dot](./timetable.jpg)\n\n![Map](sub/walk-control.png)\n",
		{
			"/work/repo/timetable.jpg": JPEG_A,
			"/work/repo/sub/walk-control.png": PNG_A,
		},
	);
	await waitFor(() => {
		const imgs = [...document.querySelectorAll<HTMLImageElement>(".doc-prose .doc-image img")];
		expect(imgs).toHaveLength(3);
		expect(imgs.every((img) => img.src.startsWith("blob:test/") && !img.hidden)).toBe(true);
	});
	expect(disk.readBytesCalls.some((c) => c.path === "/work/repo/timetable.jpg" && c.root === ROOT)).toBe(true);
	expect(disk.readBytesCalls.some((c) => c.path === "/work/repo/sub/walk-control.png" && c.root === ROOT)).toBe(true);
	const firstSrc = document.querySelector<HTMLImageElement>('.doc-prose img[alt="Original"]')!.src;
	act(() => disk.put(JPEG_B, "/work/repo/timetable.jpg"));
	await waitFor(() => {
		const nextSrc = document.querySelector<HTMLImageElement>('.doc-prose img[alt="Original"]')!.src;
		expect(nextSrc).not.toBe(firstSrc);
		expect(nextSrc.startsWith("blob:test/")).toBe(true);
	});
	expect(urls.find((u) => u.url === firstSrc)?.revoked).toBe(true);
});

it("resolves .. and repo-root / paths inside the repository and refuses paths or symlinks outside it", async () => {
	const disk = new Disk();
	disk.outsideRoots.add("/work/repo/a/b/escape.png");
	disk.tooLarge.add("/work/repo/a/b/huge.png");
	await openMarkdown(
		[
			"![Deep](../../assets/a.png)",
			"![OutAndBack](../../../repo/assets/a.png)",
			"![FromRoot](/assets/a.png)",
			"![OutForGood](../../../outside/secret.png)",
			"![EncodedOut](%2e%2e/%2e%2e/%2e%2e/outside/secret.png)",
			"![RootEscape](/../outside/secret.png)",
			"![SiblingPrefix](../../../repo-secret/a.png)",
			"![LinkOut](escape.png)",
			"![Huge](huge.png)",
			"![Web](https://example.com/pic.png)",
		].join("\n\n") + "\n",
		{
			"/work/repo/assets/a.png": PNG_A,
			"/work/outside/secret.png": PNG_A,
			"/work/repo-secret/a.png": PNG_A,
			"/work/repo/a/b/escape.png": PNG_A,
			"/work/repo/a/b/huge.png": PNG_A,
		},
		{ path: DEEP_PATH, disk },
	);
	await waitFor(() => {
		for (const alt of ["Deep", "OutAndBack", "FromRoot"]) {
			const img = document.querySelector<HTMLImageElement>(`.doc-prose img[alt="${alt}"]`);
			expect(img).toBeTruthy();
			expect(img!.src.startsWith("blob:test/")).toBe(true);
			expect(img!.hidden).toBe(false);
		}
		const notes = [...document.querySelectorAll(".doc-prose .doc-image-note")].map((n) => n.textContent ?? "");
		expect(notes.filter(Boolean)).toHaveLength(7);
	});
	const noteFor = (alt: string) =>
		document.querySelector(`.doc-prose img[alt="${alt}"]`)?.closest(".doc-image")?.querySelector(".doc-image-note")?.textContent ?? "";
	expect(noteFor("OutForGood")).toBe("OutForGood (This picture is outside the repository.)");
	expect(noteFor("EncodedOut")).toBe("EncodedOut (This picture is outside the repository.)");
	expect(noteFor("RootEscape")).toBe("RootEscape (This picture is outside the repository.)");
	expect(noteFor("SiblingPrefix")).toBe("SiblingPrefix (This picture is outside the repository.)");
	expect(noteFor("LinkOut")).toBe("LinkOut (This picture is outside the repository.)");
	expect(noteFor("Huge")).toContain("20 MB");
	expect(noteFor("Web")).toBe("Web (Image on another site: https://example.com/pic.png)");
	expect(disk.readBytesCalls.some((c) => c.path.includes("outside") || c.path.includes("repo-secret"))).toBe(false);

	// Updating ../../assets/a.png on disk redraws the resolved image.
	const deepBefore = document.querySelector<HTMLImageElement>('.doc-prose img[alt="Deep"]')!.src;
	act(() => disk.put(PNG_B, "/work/repo/assets/a.png"));
	await waitFor(() => {
		const deepAfter = document.querySelector<HTMLImageElement>('.doc-prose img[alt="Deep"]')!.src;
		expect(deepAfter).not.toBe(deepBefore);
		expect(deepAfter.startsWith("blob:test/")).toBe(true);
	});
});

it("loads proposal pictures (including .. and / paths) from the Review copy and refuses escapes", async () => {
	const base = "# Walk\n\nMeet at nine.\n";
	const proposed = [
		"# Walk",
		"",
		"Meet at nine.",
		"",
		"![Deep](../../assets/a.png)",
		"",
		"![FromRoot](/assets/b.png)",
		"",
		"![Out](../../../outside/secret.png)",
		"",
		"![LinkOut](escape.png)",
		"",
	].join("\n");
	const item: FileProposal = {
		id: "p1",
		agentId: "writer",
		name: "Atlas",
		sessionId: "s1",
		createdAt: 1,
		updatedAt: 1,
		state: "open",
		tree: "/copy",
		copyPath: "/copy/a/b/Picture-check.md",
		basePath: "/base/a/b/Picture-check.md",
		pictures: [{ path: "assets/a.png" }, { path: "assets/b.png" }],
	};
	const review: FileReview = { path: DEEP_PATH, mode: "review", proposals: [item] };
	const disk = new Disk();
	disk.outsideRoots.add("/copy/a/b/escape.png");
	await openMarkdown(
		base,
		{
			"/base/a/b/Picture-check.md": Buffer.from(base),
			"/copy/a/b/Picture-check.md": Buffer.from(proposed),
			"/copy/assets/a.png": PNG_A,
			"/copy/assets/b.png": JPEG_A,
			"/copy/a/b/escape.png": PNG_A,
			"/work/repo/a/b/escape.png": PNG_A,
		},
		{ path: DEEP_PATH, review, disk },
	);
	await screen.findByRole("button", { name: "Next change, 1 waiting" });
	fireEvent.click(screen.getByText("Proposed"));
	await waitFor(() => {
		for (const alt of ["Deep", "FromRoot"]) {
			const img = document.querySelector<HTMLImageElement>(`.doc-prose img[alt="${alt}"]`);
			expect(img).toBeTruthy();
			expect(img!.src.startsWith("blob:test/")).toBe(true);
			expect(img!.hidden).toBe(false);
		}
		const notes = [...document.querySelectorAll(".doc-prose .doc-image-note")].map((n) => n.textContent ?? "");
		expect(notes.filter(Boolean)).toHaveLength(2);
	});
	const noteFor = (alt: string) =>
		document.querySelector(`.doc-prose img[alt="${alt}"]`)?.closest(".doc-image")?.querySelector(".doc-image-note")?.textContent ?? "";
	expect(noteFor("Out")).toBe("Out (This picture is outside the repository.)");
	expect(noteFor("LinkOut")).toBe("LinkOut (This picture is outside the repository.)");
	expect(disk.readBytesCalls.some((c) => c.path === "/copy/assets/a.png" && c.root === "/copy")).toBe(true);
	expect(disk.readBytesCalls.some((c) => c.path === "/copy/assets/b.png" && c.root === "/copy")).toBe(true);
	expect(disk.readBytesCalls.some((c) => c.path === "/work/repo/a/b/escape.png")).toBe(false);
});
