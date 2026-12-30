/** The running page in its locked frame, and the layer above it for selecting, commenting, and editing text. */

import { type PageElement, type PageTree, resolveInsideWebFolder, textOffsetToSource } from "@pika/docs-source";
import type { DocumentSession } from "@pika/documents";
import { ArrowLeft } from "lucide-react";
import { type PointerEvent, type Ref, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { uiIcon } from "../../../components/icons";
import { cn } from "../../../components/ui";
import { Button } from "../../../components/ui/button";
import { readBasePath, withBase } from "../../../lib/base";
import { usePhoneViewport } from "../../../lib/phone";
import { sanitize } from "../../../nodes/contract";
import { isFolderSession } from "../../files/folder";
import { errorText, useStore } from "../../hooks";
import type { ModeShell } from "../../mode";
import { DEVICES, type WebController, webMainPath } from "./controller";
import { type FrameEvent, type FrameHit, type FrameRect, PAGE_HEAD_LINES, PageFrame, readHit, readRect } from "./frame";
import { FRAME_PATH, FRAME_SANDBOX } from "./policy";
import { fieldStyle, TextField } from "./TextField";
import { useElementField } from "./useElementField";

const TYPING_PAUSE_MS = 250;
const PING_MS = 4_000;
/** One late answer can also mean a busy computer. */
const MISSED_PINGS = 2;
const DRAG_PX = 4;
/** Chrome ends a hung process 10 seconds after its frame is gone; a new frame that comes earlier joins it and hangs too. */
const RESTART_MS = 12_000;
/** After it loaded, the frame speaks at once, or within 5 seconds on a very busy computer. An error page never does. */
const SILENT_MS = 8_000;
const SILENT_OFFLINE_MS = 500;
const RELOAD_MS = 5_000;

export interface PreviewMark {
	kind: "thread" | "change";
	id: string;
	element: number;
	active: boolean;
}
export interface PreviewHandle {
	/** Viewport coordinates of an element, as last reported by the page. */
	rectOf(element: number): DOMRect | null;
	reveal(element: number): void;
}

interface Props {
	ref?: Ref<PreviewHandle>;
	controller: WebController;
	session: DocumentSession;
	shell: ModeShell;
	marks: readonly PreviewMark[];
	/** The element to outline: the one that holds the selection. */
	selected: number | null;
	onPickElement(element: PageElement): void;
	onPickRange(from: number, to: number): void;
	/** Whether the field for the text of an element is open. */
	onWriting(writing: boolean): void;
	/** The field was closed with its text taken, not with Escape. */
	onWritten(): void;
}

const sourceOffset = (tree: PageTree, caret: FrameHit["caret"]): number | null => {
	const text = caret && tree.elements[caret.id]?.texts[caret.text];
	return text ? textOffsetToSource(tree.source, text, Math.min(caret.offset, text.value.length)) : null;
};

/** The direct children of an element with `plainText`: its texts, and null for a `<br>`. */
const partsOf = (tree: PageTree, element: PageElement): (string | null)[] =>
	[
		...element.texts.map(({ start, value }) => ({ start, part: value })),
		...element.children.map((id) => ({ start: tree.elements[id]!.start, part: null })),
	]
		.sort((a, b) => a.start - b.start)
		.map(({ part }) => part);
/** Whether the page shows exactly the source's text. The answer may be written by the page itself. */
const showsParts = (answer: unknown, parts: readonly (string | null)[]): boolean => {
	const shown = (answer as { parts?: unknown } | undefined)?.parts;
	return Array.isArray(shown) && shown.length === parts.length && parts.every((part, i) => shown[i] === part);
};

/** Keys matching a `folder-blocked` ref against the URL the browser later reports in `connect-src` CSP violations. */
function folderBlockedKeys(raw: string, frameHref?: string): string[] {
	const trimmed = raw.trim();
	if (!trimmed) return [];
	const keys = [trimmed];
	const isAbsolute = /^(?:https?:)?\/\//i.test(trimmed);
	const bases = [frameHref, "http://pika.local/"].filter((b): b is string => Boolean(b));
	for (const base of bases) {
		try {
			const url = new URL(trimmed, base);
			if (isAbsolute) {
				keys.push(url.href, `${url.origin}${url.pathname}`);
			} else {
				keys.push(url.href, url.pathname);
			}
		} catch {}
	}
	return keys;
}

function matchesFolderBlocked(address: string, blocked: ReadonlySet<string>): boolean {
	const trimmed = address.trim();
	if (!trimmed || blocked.size === 0) return false;
	if (blocked.has(trimmed)) return true;
	try {
		const url = new URL(trimmed, "http://pika.local/");
		return blocked.has(url.href) || blocked.has(`${url.origin}${url.pathname}`) || blocked.has(url.pathname);
	} catch {
		return false;
	}
}

export function Preview({ ref, controller, session, shell, marks, selected, onPickElement, onPickRange, onWriting, onWritten }: Props) {
	const { tree, view, device, pointer, restarts, enclosed, previewPath, previewFragment, previewHistory } = useStore(controller.state);
	const phone = usePhoneViewport();
	const folderSession = isFolderSession(session) ? session : undefined;
	const mainPath = folderSession ? webMainPath(folderSession) : undefined;
	const shownPreviewPath = previewPath ?? mainPath;
	const showingSecondary = Boolean(folderSession && ((previewPath && previewPath !== mainPath) || previewHistory.length > 0));
	const pane = useRef<HTMLDivElement>(null);
	const holder = useRef<HTMLDivElement>(null);
	const iframe = useRef<HTMLIFrameElement>(null);
	const frame = useRef<PageFrame>(null);
	const version = useRef(0);
	const scroll = useRef({ x: 0, y: 0 });
	const lastPreviewPath = useRef(previewPath);
	const linkNoticeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
	const folderBlocked = useRef<Set<string>>(new Set());
	/** The tree whose element ids the page on screen has. */
	const shownTree = useRef<PageTree>(null);
	const sentTrees = useRef(new Map<number, PageTree>());
	const [size, setSize] = useState({ width: 0, height: 0 });
	const [rects, setRects] = useState<ReadonlyMap<number, FrameRect>>(new Map());
	const [hovered, setHovered] = useState<number | null>(null);
	const { field, element: edited, start, moveTo, finish } = useElementField(controller, session, tree, onWritten);
	const [hung, setHung] = useState(false);
	/** The frame is gone for a moment, so that the browser ends a process that hangs before the next frame joins it. */
	const [stopped, setStopped] = useState(false);
	/** The frame itself did not load. Its address is not kept for offline use, because its headers are what locks the page in. */
	const [unreachable, setUnreachable] = useState(false);
	const [liveUpgrade, setLiveUpgrade] = useState(0);
	const renderedStill = useRef(false);
	const waiting = useRef<ReturnType<typeof setTimeout>>(undefined);
	const hungNow = useRef(false);
	hungNow.current = hung;
	const unreachableNow = useRef(false);
	unreachableNow.current = unreachable;
	const restart = useCallback(() => {
		setHung(false);
		setStopped(true);
	}, []);
	const down = useRef<{ x: number; y: number; hit: Promise<FrameHit> } | null>(null);
	const { layoutChanged, notify } = shell;

	const wanted = useRef<readonly number[]>([]);
	wanted.current = [...new Set([...marks.map((mark) => mark.element), ...[selected, hovered, edited].filter((id) => id !== null)])];
	const editedNow = useRef(edited);
	editedNow.current = edited;
	const measure = useCallback(async () => {
		const ids = wanted.current;
		const inField = editedNow.current;
		if (ids.length === 0 || shownTree.current !== controller.state.get().tree) return;
		const answer = (await frame.current?.ask("rects", { ids })) as { rects?: unknown[] } | undefined;
		if (!Array.isArray(answer?.rects)) return;
		const next = new Map<number, FrameRect>();
		ids.forEach((id, i) => {
			const rect = readRect(answer.rects![i]);
			if (rect) next.set(id, rect);
		});
		setRects(next);
		// Without a box, as when a script hides the element, the field stays where it was.
		const place = inField === null ? undefined : next.get(inField);
		if (place) moveTo(place);
	}, [controller, moveTo]);
	const wantedKey = wanted.current.join();
	useEffect(() => {
		void wantedKey;
		void measure();
	}, [measure, wantedKey]);
	useEffect(() => {
		void rects;
		layoutChanged();
	}, [layoutChanged, rects]);

	const onEvent = useRef<(event: FrameEvent) => void>(() => {});
	onEvent.current = (event) => {
		switch (event.type) {
			case "shown": {
				const now = sentTrees.current.get(event.version);
				if (!now) return;
				shownTree.current = now;
				for (const key of sentTrees.current.keys()) if (key <= event.version) sentTrees.current.delete(key);
				setHung(false);
				void measure();
				return;
			}
			case "layout":
				scroll.current = { x: event.x, y: event.y };
				void measure();
				return;
			case "link":
				if (controller.state.get().pointer === "interact") {
					if (isFolderSession(session)) {
						clearTimeout(linkNoticeTimer.current);
						linkNoticeTimer.current = setTimeout(() => {
							linkNoticeTimer.current = undefined;
							notify("Links to other addresses do not open in a document.", "info");
						}, 30);
					} else {
						notify("Links to other addresses do not open in a document.", "info");
					}
				}
				return;
			case "error": {
				const line = event.line - PAGE_HEAD_LINES;
				const { source } = controller.state.get().tree;
				const start =
					line >= 1
						? source
								.split("\n")
								.slice(0, line - 1)
								.join("\n").length + (line > 1 ? 1 : 0)
						: -1;
				const place = start >= 0 && start <= source.length ? { path: "", start, end: start } : undefined;
				controller.report({ severity: "error", message: event.message, hints: [], ...(place && { place }) });
				return;
			}
			case "blocked":
				if (
					isFolderSession(session) &&
					event.directive.startsWith("connect-src") &&
					matchesFolderBlocked(event.address, folderBlocked.current)
				) {
					return;
				}
				controller.report({
					severity: "warning",
					message: `The page tried to use ${event.address || "something outside"} (${event.directive}). Pages have no network access.`,
					hints: ["Put scripts and styles into the page, and add images to the document."],
				});
		}
	};

	useEffect(() => {
		if (!stopped) return;
		const timer = setTimeout(() => {
			setStopped(false);
			controller.patch({ restarts: controller.state.get().restarts + 1 });
		}, RESTART_MS);
		return () => clearTimeout(timer);
	}, [controller, stopped]);

	useEffect(() => {
		void restarts;
		if (stopped) return;
		const iframeEl = iframe.current!;
		const created = new PageFrame(iframeEl, (event) => onEvent.current(event));
		frame.current = created;
		shownTree.current = null;
		renderedStill.current = false;
		folderBlocked.current.clear();
		if (restarts > 0) controller.patch({ enclosed: undefined, pointer: "select" });
		if ("ready" in created && created.ready instanceof Promise) {
			void created.ready.then(() => frame.current === created && setUnreachable(false));
		}
		void created.enclosed.then((yes) => {
			if (frame.current !== created) return;
			setUnreachable(false);
			controller.patch({ enclosed: yes, ...(!yes && { pointer: "select" as const }) });
			if (yes && renderedStill.current) setLiveUpgrade((n) => n + 1);
		});
		const folder = isFolderSession(session) ? session : undefined;
		const onFolderMessage = (event: MessageEvent) => {
			if (!folder || event.source !== iframeEl.contentWindow || event.origin !== "null") return;
			const msg = event.data as Record<string, unknown> | null;
			if (!msg || msg.pika !== "doc-page") return;
			if (msg.type === "folder-link") {
				if (controller.state.get().pointer !== "interact") return;
				clearTimeout(linkNoticeTimer.current);
				linkNoticeTimer.current = undefined;
				const targetPath = typeof msg.path === "string" ? msg.path.slice(0, 500) : "";
				const targetHash = typeof msg.hash === "string" ? msg.hash.slice(0, 200) : undefined;
				if (!controller.navigatePreview(targetPath, targetHash)) {
					notify("Links to other addresses do not open in a document.", "info");
				}
				return;
			}
			if (msg.type !== "folder-blocked") return;
			const rawRef =
				typeof msg.ref === "string"
					? msg.ref
							.slice(0, 200)
							.replace(/[\p{Cc}\p{Cf}]+/gu, " ")
							.trim()
					: "";
			if (!rawRef) return;
			for (const key of folderBlockedKeys(rawRef, iframeEl.src)) folderBlocked.current.add(key);
			const fromPath = controller.state.get().previewPath ?? webMainPath(folder);
			const resolved = resolveInsideWebFolder(fromPath, rawRef);
			let message: string;
			if (!resolved.ok) {
				if (resolved.kind === "external") {
					message = `External request ${resolved.ref} cannot be loaded. Pages in a repository folder have no network access.`;
				} else if (resolved.kind === "outside") {
					message = `${resolved.ref} is outside this folder and cannot be loaded.`;
				} else if (resolved.kind === "forbidden") {
					message = `${resolved.ref} is not allowed in a page preview.`;
				} else {
					return;
				}
			} else {
				const reason = folder.compile.unreadableResources?.().get(resolved.path);
				if (reason !== undefined) {
					const trimmed = reason.trim();
					message = `${resolved.path} ${/[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`}`;
				} else {
					message = `${resolved.path} is not allowed or not found in this folder.`;
				}
			}
			controller.report({
				severity: "warning",
				message,
				hints: [],
				place: { path: fromPath, start: 0, end: 0 },
			});
		};
		window.addEventListener("message", onFolderMessage);
		return () => {
			window.removeEventListener("message", onFolderMessage);
			clearTimeout(linkNoticeTimer.current);
			clearTimeout(waiting.current);
			created.dispose();
			frame.current = null;
		};
	}, [controller, notify, restarts, session, stopped]);

	const upgradedFrom = useRef(0);
	useEffect(() => {
		void restarts;
		void tree;
		void previewFragment;
		const upgraded = liveUpgrade !== upgradedFrom.current;
		upgradedFrom.current = liveUpgrade;
		const navigated = lastPreviewPath.current !== previewPath;
		lastPreviewPath.current = previewPath;
		if (navigated) scroll.current = { x: 0, y: 0 };
		const number = ++version.current;
		const timer = setTimeout(
			async () => {
				const target = frame.current;
				if (!target) return;
				if (hungNow.current) return restart();
				const sent = controller.state.get().tree;
				sentTrees.current.set(number, sent);
				try {
					const hasReady = "ready" in target && target.ready instanceof Promise;
					if (hasReady) await target.ready;
					if (version.current !== number || frame.current !== target) return;
					renderedStill.current = hasReady ? target.enclosedState !== true : false;
					folderBlocked.current.clear();
					await controller.render(target, number, scroll.current, () => version.current === number);
				} catch (error) {
					notify(errorText(error), "error");
				}
			},
			number === 1 || upgraded || navigated ? 0 : TYPING_PAUSE_MS,
		);
		return () => clearTimeout(timer);
	}, [controller, liveUpgrade, notify, previewFragment, previewPath, restart, tree, restarts]);

	const reload = useCallback(() => controller.patch({ restarts: controller.state.get().restarts + 1 }), [controller]);
	const onFrameLoad = () => {
		const loaded = frame.current;
		clearTimeout(waiting.current);
		waiting.current = setTimeout(
			() => {
				if (!loaded || frame.current !== loaded || loaded.started) return;
				setHung(false);
				setUnreachable(true);
				waiting.current = setTimeout(reload, RELOAD_MS);
			},
			navigator.onLine ? SILENT_MS : SILENT_OFFLINE_MS,
		);
	};
	useEffect(() => {
		if (!unreachable) return;
		window.addEventListener("online", reload);
		return () => window.removeEventListener("online", reload);
	}, [reload, unreachable]);

	// A page can run a loop that never ends. Where the browser gives it a process of its own, the app notices.
	useEffect(() => {
		let current = true;
		let missed = 0;
		let last: PageFrame | null = null;
		const timer = setInterval(async () => {
			if (document.hidden || unreachableNow.current) return;
			const asked = frame.current;
			if (asked !== last) missed = 0;
			last = asked;
			const answer = await asked?.ask("ping");
			// A frame that went away does not answer either.
			if (!current || !asked || frame.current !== asked || unreachableNow.current) return;
			missed = answer === undefined ? missed + 1 : 0;
			setHung(missed >= MISSED_PINGS);
		}, PING_MS);
		return () => {
			current = false;
			clearInterval(timer);
		};
	}, []);

	useEffect(() => {
		const observer = new ResizeObserver(([entry]) => setSize({ width: entry!.contentRect.width, height: entry!.contentRect.height }));
		observer.observe(pane.current!);
		return () => observer.disconnect();
	}, []);
	const fillPhone = phone && view === "preview";
	const width = fillPhone
		? Math.max(1, size.width || (typeof window !== "undefined" ? window.innerWidth : DEVICES.phone))
		: DEVICES[device];
	const gap = fillPhone || device === "desktop" ? 0 : 16;
	const scale = fillPhone ? 1 : Math.min(1, Math.max(0.1, (size.width - 2 * gap) / width));
	const height = fillPhone ? Math.max(100, size.height) : Math.max(100, (size.height - 2 * gap) / scale);

	useImperativeHandle(
		ref,
		() => ({
			rectOf(element) {
				const rect = rects.get(element);
				const box = holder.current?.getBoundingClientRect();
				if (!rect || !box || box.width === 0) return null;
				const top = Math.max(0, rect.y);
				const bottom = Math.min(height, rect.y + rect.height);
				return bottom <= top
					? null
					: new DOMRect(box.left + rect.x * scale, box.top + top * scale, rect.width * scale, (bottom - top) * scale);
			},
			reveal(element) {
				void frame.current?.ask("reveal", { id: element });
			},
		}),
		[height, rects, scale],
	);

	const pointOf = (event: { clientX: number; clientY: number }) => {
		const box = holder.current!.getBoundingClientRect();
		return { x: (event.clientX - box.left) / scale, y: (event.clientY - box.top) / scale };
	};
	const hitAt = async (point: { x: number; y: number }): Promise<FrameHit> => readHit(await frame.current?.ask("hit", point));
	/** Element ids and offsets mean something only while the page shows the present source. */
	const upToDate = () => shownTree.current === controller.state.get().tree && !controller.state.get().previewPath;

	const hovering = useRef(false);
	const onMove = async (event: PointerEvent) => {
		if (hovering.current || event.buttons !== 0) return;
		hovering.current = true;
		const { id } = await hitAt(pointOf(event));
		hovering.current = false;
		if (upToDate()) setHovered(id);
	};
	const onDown = (event: PointerEvent) => {
		if (event.button !== 0) return;
		event.currentTarget.setPointerCapture(event.pointerId);
		const point = pointOf(event);
		down.current = { x: event.clientX, y: event.clientY, hit: hitAt(point) };
	};
	const onUp = async (event: PointerEvent) => {
		const start = down.current;
		down.current = null;
		if (!start) return;
		const moved = Math.hypot(event.clientX - start.x, event.clientY - start.y) > DRAG_PX;
		const [from, to] = [await start.hit, moved ? await hitAt(pointOf(event)) : null];
		if (!upToDate()) return;
		if (to) {
			const [a, b] = [sourceOffset(tree, from.caret), sourceOffset(tree, to.caret)];
			if (a !== null && b !== null && a !== b) return onPickRange(Math.min(a, b), Math.max(a, b));
		}
		const element = from.id === null ? undefined : tree.elements[from.id];
		if (!element) return;
		onPickElement(element);
		const mark = marks.find((item) => item.element === element.id);
		if (mark) mark.kind === "thread" ? shell.activateThread(mark.id) : shell.activateChange(mark.id);
	};
	const onDoubleClick = async (event: React.MouseEvent) => {
		const { id, caret } = await hitAt(pointOf(event));
		/** The page as it was pressed: its places mean nothing once somebody has changed the source, whatever is drawn since. */
		const isPresent = () => upToDate() && controller.state.get().tree === tree;
		const element = id === null || !isPresent() ? undefined : tree.elements[id];
		if (!element) return;
		const [answer, places] = await Promise.all([
			frame.current?.ask("text", { id: element.id }),
			frame.current?.ask("rects", { ids: [element.id] }),
		]);
		// Editable here only when the page shows exactly this text and a script did not change it.
		if (!shell.readOnly && element.plainText && showsParts(answer, partsOf(tree, element)) && isPresent())
			start(
				tree,
				element,
				readRect((places as { rects?: unknown[] } | undefined)?.rects?.[0]) ?? { ...pointOf(event), width: 0, height: 0 },
			);
		else {
			// Only a caret: the next key would delete a selection.
			const clicked = sourceOffset(tree, caret);
			const at = clicked !== null && element.contentStart <= clicked && clicked <= element.contentEnd ? clicked : element.contentStart;
			controller.patch({ target: { from: at, to: at }, ...(controller.state.get().view === "preview" && { view: "split" as const }) });
		}
	};
	const box = (element: number | null) => {
		const rect = element === null ? undefined : rects.get(element);
		return rect && { left: rect.x * scale, top: rect.y * scale, width: rect.width * scale, height: rect.height * scale };
	};
	const writing = field !== null;
	useEffect(() => onWriting(writing), [onWriting, writing]);
	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
			{showingSecondary && shownPreviewPath && (
				<div
					className="flex min-h-7 shrink-0 items-center gap-2 border-b border-line bg-page px-3 text-meta text-muted"
					data-web-preview-bar=""
				>
					<Button
						type="button"
						variant="ghost"
						size="xs"
						onClick={() => controller.backPreview()}
						className="shrink-0 text-ink"
						data-web-preview-back=""
					>
						<ArrowLeft {...uiIcon(14)} className="shrink-0" />
						<span>Back</span>
					</Button>
					<span className="min-w-0 truncate font-mono text-meta text-ink" data-web-preview-path={shownPreviewPath}>
						{sanitize(shownPreviewPath)}
					</span>
				</div>
			)}
			<div
				ref={pane}
				className="relative flex min-h-0 flex-1 justify-center overflow-hidden bg-sidebar"
				style={{ padding: `${gap}px 0` }}
				data-web-preview={pointer}
			>
				<div
					ref={holder}
					className={cn("relative shrink-0 overflow-hidden bg-white", gap > 0 && "shadow-composer")}
					style={{ width: width * scale, height: height * scale }}
				>
					{!stopped && (
						<iframe
							key={restarts}
							ref={iframe}
							title="Page preview"
							onLoad={onFrameLoad}
							src={withBase(readBasePath(), FRAME_PATH)}
							sandbox={FRAME_SANDBOX}
							referrerPolicy="no-referrer"
							className="origin-top-left border-0"
							style={{ width, height, transform: `scale(${scale})` }}
						/>
					)}
					{pointer === "select" && (
						// With the keyboard, the element tree in the sidebar is the way.
						<div
							className="absolute inset-0 cursor-default overflow-hidden"
							onPointerMove={onMove}
							onPointerLeave={() => setHovered(null)}
							onPointerDown={onDown}
							onPointerUp={onUp}
							onDoubleClick={onDoubleClick}
							onWheel={(event) => {
								const unit = event.deltaMode === 1 ? 16 : 1;
								frame.current?.tell("wheel", { ...pointOf(event), dx: (event.deltaX * unit) / scale, dy: (event.deltaY * unit) / scale });
							}}
							data-web-layer=""
						>
							{marks.map((mark) => {
								const at = box(mark.element);
								// A change can cover the whole page, so it has no fill that would falsify the colours.
								const color = mark.kind === "thread" ? "border-yellow-glyph bg-yellow-glyph/10" : "border-green-glyph";
								return (
									at && (
										<div
											key={`${mark.kind}:${mark.id}:${mark.element}`}
											className={cn("absolute rounded-xs border", color, mark.active && "border-2")}
											style={at}
											data-web-mark={mark.kind}
											data-doc-change={mark.kind === "change" ? mark.id : undefined}
											data-doc-thread={mark.kind === "thread" ? mark.id : undefined}
										/>
									)
								);
							})}
							{hovered !== null && hovered !== selected && box(hovered) && (
								<div className="absolute rounded-xs border border-dashed border-blue-glyph" style={box(hovered)} data-web-hover="" />
							)}
							{box(selected) && (
								<div className="absolute rounded-xs border-2 border-blue-glyph" style={box(selected)} data-web-selected="" />
							)}
						</div>
					)}
					{field && (
						<TextField
							key={field.held.content.start}
							kept={field.kept}
							refused={field.refused}
							style={fieldStyle(field.place, scale, { width: width * scale, height: height * scale }, field.refused !== undefined)}
							onDone={finish}
						/>
					)}
				</div>
				{enclosed === false && (
					<p role="status" className="surface-popover absolute bottom-4 px-3 py-1.5 text-meta text-muted" data-web-still="">
						Scripts are off: this browser cannot block the network.
					</p>
				)}
				{stopped && (
					<p role="status" className="surface-popover absolute top-4 px-3 py-1.5 text-ui text-ink" data-web-restarting="">
						Restarting the page. This takes about 12 seconds.
					</p>
				)}
				{unreachable && (
					<p
						role="status"
						className="absolute inset-0 flex items-center justify-center bg-sidebar px-6 text-center text-talk text-muted"
						data-web-unreachable=""
					>
						The preview needs a connection. It loads by itself when the connection is back.
					</p>
				)}
				{hung && (
					<div
						role="alert"
						className="surface-popover absolute top-4 flex items-center gap-3 py-1.5 pr-1.5 pl-3 text-ui text-ink"
						data-web-hung=""
					>
						The page does not respond.
						<Button size="sm" variant="outline" onClick={restart}>
							Restart it
						</Button>
					</div>
				)}
			</div>
		</div>
	);
}
