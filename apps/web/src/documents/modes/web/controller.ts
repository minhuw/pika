/** One open web document: its element tree, the page in the frame, and the view state its parts share. */

import {
	annotate,
	bundleWebFolderHtml,
	inlineAssets,
	type PageTree,
	parsePage,
	type SourceFile,
	sourceFiles,
	webAssets,
	webSource,
	withoutConnections,
} from "@pika/docs-source";
import { anchorsOf, createStore, type DocumentSession, toBase64 } from "@pika/documents";
import { useEffect, useState } from "react";
import * as Y from "yjs";
import { type FolderSession, isFolderSession } from "../../files/folder";
import { type Device, readLayout, rememberLayout } from "../source/layout";
import type { Problem } from "../source/Problems";
import type { SplitView } from "../source/Split";
import { frameHead, type PageFrame } from "./frame";

/** The widths of the page in CSS pixels. */
export const DEVICES: Readonly<Record<Device, number>> = { desktop: 1280, tablet: 768, phone: 390 };

export interface WebState {
	tree: PageTree;
	/** Sibling text and binary files for local web folders; empty for cloud web documents. */
	files: readonly SourceFile[];
	/** Active file in the source editor: `"main"` for the HTML page, or a sibling `SourceFile.id` in a local web folder. */
	activeFileId: string;
	/** In a local web folder, relative path currently shown in the preview (undefined means the opened main page). */
	previewPath?: string | undefined;
	/** Optional `#fragment` for the navigated preview page. */
	previewFragment?: string | undefined;
	/** Back stack of relative page paths visited via sibling links in "Use the page" mode. */
	previewHistory: readonly string[];
	view: SplitView;
	device: Device;
	/** "select" picks elements and text; "interact" gives the page the pointer and the keys. */
	pointer: "select" | "interact";
	/** The selected range of the source; `element` when it is a whole element. */
	selected: { from: number; to: number; element: boolean } | null;
	/** What the running page reported: script errors and addresses it may not load. */
	reports: readonly Problem[];
	/** Images that the page names and the document does not have, or that did not load. */
	missing: readonly string[];
	/** A place for the source editor to show; it takes it and clears it. */
	target?: { from: number; to: number; fileId?: string; focus?: boolean };
	/** In a local web folder, when the active file disappears on disk (e.g. branch switch), the view stays on it instead of switching files. */
	absent?: { id: string; path: string } | undefined;
	/** Whether the page may run its scripts; undefined until the frame has found out. */
	enclosed?: boolean;
	/** Counts up when the owner restarts a page that hangs. */
	restarts: number;
}

const utf8Encoder = new TextEncoder();

/** From the first to the last change, in the text as it is after them. */
function changedRange(delta: Y.YTextEvent["delta"]): { start: number; end: number } {
	let [at, start, end] = [0, -1, 0];
	for (const { retain, insert, delete: removed } of delta) {
		if (retain === undefined && start < 0) start = at;
		at += retain ?? (typeof insert === "string" ? insert.length : 0);
		if (insert !== undefined || removed !== undefined) end = at;
	}
	return { start: Math.max(0, start), end };
}

function isNotFoundError(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "not_found";
}

export const webMainPath = (folder: FolderSession): string => folder.openedRelPath;

export class WebController {
	readonly session: DocumentSession;
	readonly state;
	readonly undo: Y.UndoManager;
	#assets = new Map<string, Promise<string>>();
	#binaryAssets = new Map<string, Promise<{ bytes: Uint8Array; mimeType: string }>>();
	#activePath: string | undefined;
	#carets = new Map<string, { from: number; to: number }>();

	constructor(session: DocumentSession) {
		this.session = session;
		const folder = isFolderSession(session) ? session : undefined;
		const mainPath = folder ? webMainPath(folder) : undefined;
		this.#activePath = mainPath;
		const initialMainAbsent = folder?.mainAbsent.get() === true;
		this.state = createStore<WebState>({
			tree: parsePage(webSource(session.doc).toString()),
			files: folder ? sourceFiles(session.doc) : [],
			activeFileId: "main",
			previewHistory: [],
			...(initialMainAbsent && mainPath ? { absent: { id: "main", path: mainPath } } : {}),
			view: "split",
			device: "desktop",
			pointer: "select",
			selected: null,
			reports: [],
			missing: [],
			restarts: 0,
			...readLayout(session.id),
		});
		// An edit of a text moves the anchors on it, so an undo has to bring them back too.
		this.undo = folder
			? folder.undo
			: new Y.UndoManager([webSource(session.doc), webAssets(session.doc), anchorsOf(session.doc)] as Y.AbstractType<unknown>[], {
					trackedOrigins: new Set([session.localOrigin]),
				});
		if (folder) {
			if (initialMainAbsent && mainPath) folder.setActiveFileId("main", mainPath);
			else folder.setActiveFileId("main");
		}
		// The session owns the document and both go away together, so nothing has to be unsubscribed.
		webSource(session.doc).observe((event, transaction) => {
			const nextTree = parsePage(webSource(session.doc).toString());
			if (folder && transaction.origin === this.undo && this.state.get().activeFileId !== "main" && !folder.mainAbsent.get()) {
				const range = changedRange(event.delta);
				this.#activePath = mainPath;
				folder.setActiveFileId("main");
				this.patch({
					tree: nextTree,
					activeFileId: "main",
					absent: undefined,
					target: { fileId: "main", from: range.start, to: range.end, focus: true },
				});
				return;
			}
			this.patch({ tree: nextTree });
		});
		if (folder) {
			const syncFolderActive = (
				nextFiles: readonly SourceFile[],
				mainAbsent: boolean,
				undoChange?: { fileId: string; target: WebState["target"] },
			) => {
				const { activeFileId, absent } = this.state.get();
				if (absent) {
					if (absent.id === "main") {
						if (!mainAbsent && mainPath) {
							this.#activePath = mainPath;
							const saved = this.#carets.get(mainPath);
							const max = webSource(session.doc).length;
							const target = saved
								? { fileId: "main", from: Math.min(saved.from, max), to: Math.min(saved.to, max), focus: true }
								: undefined;
							folder.setActiveFileId("main");
							this.patch({
								files: nextFiles,
								activeFileId: "main",
								absent: undefined,
								tree: parsePage(webSource(session.doc).toString()),
								...(target ? { target } : {}),
							});
							return;
						}
					} else {
						const returned = nextFiles.find((file) => (file.id === absent.id || file.path === absent.path) && Boolean(file.text));
						if (returned) {
							this.#activePath = returned.path;
							const saved = this.#carets.get(returned.path);
							const max = returned.text!.length;
							const target = saved
								? { fileId: returned.id, from: Math.min(saved.from, max), to: Math.min(saved.to, max), focus: true }
								: undefined;
							folder.setActiveFileId(returned.id);
							this.patch({
								files: nextFiles,
								activeFileId: returned.id,
								absent: undefined,
								tree: { ...this.state.get().tree },
								...(target ? { target } : {}),
							});
							return;
						}
					}
					folder.setActiveFileId(absent.id, absent.path);
					this.patch({
						files: nextFiles,
						activeFileId: absent.id,
						absent,
						selected: null,
						tree: { ...this.state.get().tree },
					});
					return;
				}

				const activePresent =
					activeFileId === "main" ? !mainAbsent : nextFiles.some((file) => file.id === activeFileId && Boolean(file.text));
				if (!activePresent) {
					const gonePath = this.#activePath ?? mainPath ?? activeFileId;
					const nextAbsent = { id: activeFileId, path: gonePath };
					folder.setActiveFileId(activeFileId, gonePath);
					this.patch({
						files: nextFiles,
						activeFileId,
						absent: nextAbsent,
						selected: null,
						tree: { ...this.state.get().tree },
					});
					return;
				}

				const nextActiveId = undoChange?.fileId ?? activeFileId;
				const nextPath =
					nextActiveId === "main" ? mainPath : (nextFiles.find((file) => file.id === nextActiveId)?.path ?? this.#activePath);
				this.#activePath = nextPath;
				if (nextActiveId !== activeFileId) folder.setActiveFileId(nextActiveId);
				this.patch({
					files: nextFiles,
					activeFileId: nextActiveId,
					absent: undefined,
					tree: { ...this.state.get().tree },
					...(undoChange?.target ? { target: undoChange.target, ...(nextActiveId !== "main" && { selected: null }) } : {}),
				});
			};

			const filesMap = session.doc.getMap("files");
			filesMap.observeDeep((events, transaction) => {
				const nextFiles = sourceFiles(session.doc);
				const mainAbsent = folder.mainAbsent.get();
				let undoChange: { fileId: string; target: WebState["target"] } | undefined;
				if (transaction.origin === this.undo && !this.state.get().absent) {
					const { activeFileId } = this.state.get();
					const mainChanged = transaction.changed.has(webSource(session.doc) as never);
					const changed = nextFiles.flatMap((file) => {
						const event = events.find(({ target }) => target === file.text);
						if (event) return [{ file, ...changedRange(event.delta) }];
						const isBack = events.some(({ target, keys }) => target === filesMap && keys.get(file.id)?.action === "add");
						return isBack && file.text ? [{ file, start: 0, end: 0 }] : [];
					});
					const activeChanged = (activeFileId === "main" && mainChanged) || changed.some(({ file }) => file.id === activeFileId);
					if (!activeChanged && changed[0]) {
						undoChange = {
							fileId: changed[0].file.id,
							target: { fileId: changed[0].file.id, from: changed[0].start, to: changed[0].end, focus: true },
						};
					}
				}
				syncFolderActive(nextFiles, mainAbsent, undoChange);
			});
			folder.mainAbsent.subscribe(() => {
				syncFolderActive(sourceFiles(session.doc), folder.mainAbsent.get());
			});
		} else {
			webAssets(session.doc).observe(() => this.patch({ tree: { ...this.state.get().tree } }));
		}
	}

	patch(change: Partial<WebState>): void {
		this.state.set({ ...this.state.get(), ...change });
		rememberLayout(this.session.id, change);
	}

	/** Remembers the latest owner caret/selection for a file path so it can be restored if the file leaves and returns. */
	rememberSelection(path: string, from: number, to: number): void {
		this.#carets.set(path, { from, to });
	}

	/** Switches the active file in the source editor for a local web folder. */
	open(fileId: string): void {
		const { activeFileId, absent, files } = this.state.get();
		if (activeFileId === fileId && !absent) return;
		this.undo.stopCapturing();
		const folder = isFolderSession(this.session) ? this.session : undefined;
		if (folder && fileId === "main" && folder.mainAbsent.get()) {
			const path = webMainPath(folder);
			this.#activePath = path;
			this.patch({ activeFileId: "main", absent: { id: "main", path }, selected: null });
			folder.setActiveFileId("main", path);
			return;
		}
		this.#activePath = fileId === "main" && folder ? webMainPath(folder) : files.find((file) => file.id === fileId)?.path;
		this.patch({ activeFileId: fileId, absent: undefined, ...(fileId !== "main" && { selected: null }) });
		folder?.setActiveFileId(fileId);
	}

	/** Opens a sibling HTML page of the same local web folder in the preview (used by "Use the page" links). */
	navigatePreview(relPath: string, fragment?: string): boolean {
		if (!isFolderSession(this.session)) return false;
		const folder = this.session;
		const mainPath = webMainPath(folder);
		const normalized = relPath.trim();
		if (!normalized || !/\.html?$/i.test(normalized)) return false;
		const isMainTarget = normalized === mainPath && !folder.mainAbsent.get();
		const isSiblingTarget =
			!isMainTarget &&
			sourceFiles(folder.doc).some((file) => file.path === normalized && Boolean(file.text) && /\.html?$/i.test(file.path));
		if (!isMainTarget && !isSiblingTarget) return false;
		const { previewPath, previewHistory } = this.state.get();
		const currentPath = previewPath ?? mainPath;
		const nextHistory = currentPath === normalized ? previewHistory : [...previewHistory.slice(-49), currentPath];
		this.patch({
			previewPath: normalized === mainPath ? undefined : normalized,
			previewFragment: fragment || undefined,
			previewHistory: nextHistory,
			reports: [],
			missing: [],
		});
		return true;
	}

	/** Navigates back to the previous previewed page in a local web folder. */
	backPreview(): void {
		if (!isFolderSession(this.session)) return;
		const mainPath = webMainPath(this.session);
		const { previewHistory } = this.state.get();
		const previous = previewHistory.at(-1);
		const nextHistory = previewHistory.slice(0, -1);
		const nextPath = previous ?? mainPath;
		this.patch({
			previewPath: nextPath === mainPath ? undefined : nextPath,
			previewFragment: undefined,
			previewHistory: nextHistory,
			reports: [],
			missing: [],
		});
	}

	/** It may have changed while a version of the document was shown. */
	readLayout(): void {
		this.state.set({ ...this.state.get(), ...readLayout(this.session.id) });
	}

	#dataUrl(id: string): Promise<string> {
		let url = this.#assets.get(id);
		if (!url) {
			url = this.session.assets.get(id).then(({ bytes, mimeType }) => `data:${mimeType};base64,${toBase64(bytes)}`);
			this.#assets.set(id, url);
			url.catch(() => this.#assets.delete(id));
		}
		return url;
	}

	/** Puts the present page into the frame. */
	async render(frame: PageFrame, version: number, scroll: { x: number; y: number }, isCurrent: () => boolean): Promise<PageTree | null> {
		const { tree } = this.state.get();
		if (isFolderSession(this.session)) {
			const folder = this.session;
			const currentFiles = sourceFiles(folder.doc);
			const entryPath = webMainPath(folder);
			const texts = new Map<string, string>();
			const assetIdByPath = new Map<string, string>();
			const liveAssetIds = new Set<string>();
			for (const file of currentFiles) {
				if (file.text) texts.set(file.path, file.text.toString());
				if (file.asset) {
					assetIdByPath.set(file.path, file.asset.id);
					liveAssetIds.add(file.asset.id);
				}
			}
			texts.set(entryPath, tree.source);
			for (const id of this.#binaryAssets.keys()) {
				if (!liveAssetIds.has(id)) this.#binaryAssets.delete(id);
			}

			const hasReady = "ready" in frame && frame.ready instanceof Promise;
			const enclosed = hasReady ? (await frame.ready, frame.enclosedState) : await frame.enclosed;
			if (!isCurrent()) return null;
			const allowScripts = enclosed === true;
			const still = !allowScripts;

			const { previewPath, previewFragment } = this.state.get();
			let activePreviewPath = previewPath ?? entryPath;
			let previewTree = tree;
			if (activePreviewPath !== entryPath) {
				const siblingHtml = texts.get(activePreviewPath);
				if (siblingHtml !== undefined) {
					previewTree = parsePage(siblingHtml);
				} else {
					activePreviewPath = entryPath;
					this.patch({ previewPath: undefined, previewFragment: undefined, previewHistory: [] });
				}
			}

			const pages = new Set<string>();
			if (!folder.mainAbsent.get()) pages.add(entryPath);
			for (const file of currentFiles) {
				if (file.text && /\.html?$/i.test(file.path)) pages.add(file.path);
			}

			const annotated = annotate(previewTree, "", false);
			const rejected = folder.compile.unreadableResources?.();
			const readBinary = async (relPath: string): Promise<{ bytes: Uint8Array; mimeType: string } | undefined> => {
				if (rejected?.has(relPath)) return undefined;
				const liveText = texts.get(relPath);
				if (liveText !== undefined && /\.svg$/i.test(relPath)) {
					return { bytes: utf8Encoder.encode(liveText), mimeType: "image/svg+xml" };
				}
				const assetId = assetIdByPath.get(relPath);
				if (assetId) {
					let cached = this.#binaryAssets.get(assetId);
					if (!cached) {
						cached = folder.assets.get(assetId);
						this.#binaryAssets.set(assetId, cached);
						cached.catch(() => this.#binaryAssets.delete(assetId));
					}
					try {
						return await cached;
					} catch (error) {
						if (isNotFoundError(error)) return undefined;
						throw error;
					}
				}
				try {
					return await folder.assets.get(relPath);
				} catch (error) {
					if (isNotFoundError(error)) return undefined;
					throw error;
				}
			};

			const bundled = await bundleWebFolderHtml({
				html: annotated,
				entryPath: activePreviewPath,
				still,
				texts,
				...(rejected ? { rejected } : {}),
				pages,
				...(previewFragment ? { initialFragment: previewFragment } : {}),
				readBinary,
			});
			if (!isCurrent()) return null;

			let bodyHtml = bundled.html;
			if (still) bodyHtml = withoutConnections(bodyHtml);
			const doctype = /^\s*(?:<!--[\s\S]*?-->\s*)*<!doctype[^>]*>/i.exec(bodyHtml)?.[0] ?? "";
			const finalHtml = doctype + frameHead(still) + bodyHtml.slice(doctype.length);

			const reports: Problem[] = [];
			const seen = new Set<string>();
			const pushWarning = (message: string, hints: string[] = [], path?: string) => {
				const key = `${path ?? ""}\0${message}`;
				if (seen.has(key)) return;
				seen.add(key);
				reports.push({
					severity: "warning",
					message,
					hints,
					...(path ? { place: { path, start: 0, end: 0 } } : {}),
				});
			};
			for (const warning of bundled.warnings) {
				pushWarning(warning.message, warning.hints ?? [], warning.path);
			}
			for (const warning of folder.compile.folderWarnings()) {
				pushWarning(warning.message, [], warning.path);
			}

			this.patch({
				...(enclosed !== undefined ? { enclosed } : {}),
				...(!allowScripts && { pointer: "select" as const }),
				reports,
				missing: [],
			});
			frame.render({ html: finalHtml, still, version, ...scroll });
			return tree;
		}

		const failed: string[] = [];
		const urls = new Map<string, string>();
		await Promise.all(
			[...webAssets(this.session.doc).entries()]
				.filter(([name]) => tree.source.includes(name))
				.map(([name, ref]) =>
					this.#dataUrl(ref.id).then(
						(url) => urls.set(name, url),
						() => failed.push(name),
					),
				),
		);
		const hasReady = "ready" in frame && frame.ready instanceof Promise;
		const enclosed = hasReady ? (await frame.ready, frame.enclosedState) : await frame.enclosed;
		if (!isCurrent()) return null;
		const allowScripts = enclosed === true;
		const { html, missing } = inlineAssets(annotate(tree, frameHead(!allowScripts), !allowScripts), urls);
		this.patch({
			...(enclosed !== undefined ? { enclosed } : {}),
			...(!allowScripts && { pointer: "select" as const }),
			reports: [],
			missing: missing.map((name) =>
				failed.includes(name) ? `The image assets/${name} could not be loaded.` : `The image assets/${name} does not exist.`,
			),
		});
		frame.render({ html, still: !allowScripts, version, ...scroll });
		return tree;
	}

	report(problem: Problem): void {
		const { reports } = this.state.get();
		if (reports.length < 50 && !reports.some((known) => known.message === problem.message)) this.patch({ reports: [...reports, problem] });
	}
}

const controllers = new WeakMap<DocumentSession, WebController>();

/** Switches the active file in a mounted web controller (including empty files without a non-zero text anchor). */
export function openWebFile(session: DocumentSession, id: string): boolean {
	const controller = controllers.get(session);
	if (!controller) return false;
	controller.open(id);
	return true;
}

/** The one controller of a session. The toolbar and the sidebar stay mounted when a version takes the place of the document. */
export function useWeb(session: DocumentSession): WebController {
	let found = controllers.get(session);
	if (!found) controllers.set(session, (found = new WebController(session)));
	const [controller] = useState(found);
	const current = controller.session === session ? controller : found;
	useEffect(() => current.readLayout(), [current]);
	return current;
}
