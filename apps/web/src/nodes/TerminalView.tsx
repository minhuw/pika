import { Terminal, type Ghostty, type ILink, type ITerminalOptions, type ITheme, type SearchResults } from "@gkoreli/ghostty-vt-js";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useEffect, useImperativeHandle, useRef, useState, type DragEvent, type ReactNode, type Ref } from "react";
import { BUTTON, Callout, cx } from "../components/ui";
import type { Theme } from "../lib/theme";
import { AttachStream, type ScreenOp } from "./attach";
import { NodeRequestError, type NodeChannel } from "./channel";
import { blend, WORKSPACE_TOKENS } from "./chrome/tokens";
import { tip } from "./chrome/Tooltips";
import { homePath, paneCwd } from "./client";
import { LIMITS, type TerminalInfo } from "./contract";
import { documentFonts, followFonts, MONO_FONT_FAMILY } from "./fonts";
import { applyTerminalTheme, ensureGhostty, getLoadedGhostty, rebuildFontAtlas } from "./ghostty";
import { claimsSize, splitInput } from "./input";
import { IS_MAC, isFindKey, LINK_MODIFIER } from "./keys";
import { cellRange, findPaths, PathChecker, resolvePath, type CellText, type PathMatch } from "./links";
import { RtcTransportBadge } from "./panes/DesktopTab";
import type { TerminalHandle } from "./panes/slot-contract";
import { clipboardImage, pasteText } from "./paste";
import { DEFERRED_QUERY_OPTIONS } from "./queries";
import { RendererTracker, type Renderer } from "./renderer";
import { onSettled, whenSettled } from "./resize-gate";
import { TermInputWriter, type RtcTransportKind } from "./rtc";
import { SizeOwner } from "./size";
import { UploadCancelled, uploadFiles, uploadName, type UploadItem, type UploadProgress } from "./upload";
import { GRAPHEME_WIDTH_METHOD } from "./widths";

/** Workspace's ground and ink (`styles.css`), so the terminal reads as part of the page in either theme. */
const THEMES: Record<Theme, ITheme> = {
	light: {
		background: WORKSPACE_TOKENS.light.ground,
		foreground: WORKSPACE_TOKENS.light.ink,
		cursor: WORKSPACE_TOKENS.light.ink,
		cursorAccent: WORKSPACE_TOKENS.light.ground,
		selectionBackground: blend(WORKSPACE_TOKENS.light.accent, WORKSPACE_TOKENS.light.ground, 0.2),
		selectionForeground: WORKSPACE_TOKENS.light.ink,
	},
	dark: {
		background: WORKSPACE_TOKENS.dark.ground,
		foreground: WORKSPACE_TOKENS.dark.ink,
		cursor: WORKSPACE_TOKENS.dark.ink,
		cursorAccent: WORKSPACE_TOKENS.dark.ground,
		selectionBackground: blend(WORKSPACE_TOKENS.dark.accent, WORKSPACE_TOKENS.dark.ground, 0.3),
		selectionForeground: WORKSPACE_TOKENS.dark.ink,
	},
};

export const TERMINAL_OPTIONS = {
	// The same scrollback as the daemon's headless screen; window reports stay off, as there.
	scrollback: 1000,
	// The system monospace fonts, then the bundled Nerd Font symbols for the icons pi's footer prints (`fonts.ts`).
	fontFamily: MONO_FONT_FAMILY,
	fontSize: 13,
	cursorBlink: true,
	graphemeWidthMethod: GRAPHEME_WIDTH_METHOD,
	padding: 0,
	renderer: "auto",
	...DEFERRED_QUERY_OPTIONS,
} as const satisfies ITerminalOptions;

let webgl2AvailableCache: boolean | undefined;

export function resetWebgl2AvailableCacheForTest(): void {
	webgl2AvailableCache = undefined;
}

export function webgl2Available(): boolean {
	if (webgl2AvailableCache !== undefined) return webgl2AvailableCache;
	let available = false;
	let canvas: HTMLCanvasElement | undefined;
	let gl: WebGL2RenderingContext | null = null;
	try {
		canvas = document.createElement("canvas");
		gl = canvas.getContext("webgl2");
		available = gl != null;
	} catch {
		available = false;
	} finally {
		if (gl) {
			try {
				const lose = typeof gl.getExtension === "function" ? gl.getExtension("WEBGL_lose_context") : null;
				if (lose && typeof lose.loseContext === "function") lose.loseContext();
			} catch {
				// Ignore cleanup errors when releasing the probe context.
			}
		}
		if (canvas) {
			canvas.width = 0;
			canvas.height = 0;
		}
	}
	webgl2AvailableCache = available;
	return available;
}

const clamp = (value: number, max: number): number => Math.max(1, Math.min(max, Math.floor(value)));

/** A host smaller than this is not measured: a box on its way in or out would fit to a sliver of a grid. */
const MIN_FIT_PX = { width: 48, height: 32 };

const messageOf = (error: unknown): string =>
	error instanceof NodeRequestError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);

/** One buffer line's text with the cell each character sits in, so a link's range covers wide characters right. */
function readLine(term: Terminal, index: number): CellText | undefined {
	const line = term.buffer.active.getLine(index);
	if (!line) return undefined;
	let text = "";
	const cells: number[] = [];
	const widths: number[] = [];
	for (let x = 0; x < line.length; x++) {
		const cell = line.getCell(x);
		if (!cell) continue;
		const width = cell.getWidth();
		// The second half of a wide character.
		if (width === 0) continue;
		const chars = cell.getChars() || " ";
		for (let i = 0; i < chars.length; i++) {
			cells.push(x);
			widths.push(width);
		}
		text += chars;
	}
	return { text, cells, widths };
}

/** The path in an OSC 7 (`file://host/path`) or OSC 9;9 (`/path`) working-directory report. */
function osc7Path(data: string): string | undefined {
	if (!data) return undefined;
	if (data.startsWith("/")) return data.includes("\0") ? undefined : data;
	const match = /^file:\/\/[^/]*(\/.*)$/.exec(data);
	if (!match) return undefined;
	try {
		const path = decodeURIComponent(match[1]!);
		return path.includes("\0") ? undefined : path;
	} catch {
		return undefined;
	}
}

/** How long the grid's new size shows after it changes, as a desktop terminal shows it while its window resizes. */
export const SIZE_HINT_MS = 1_000;

const SIZE_FORMAT = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });
const bytes = (size: number) => (size < 1024 * 1024 ? `${SIZE_FORMAT.format(size / 1024)} KiB` : `${SIZE_FORMAT.format(size / 1024 / 1024)} MiB`);

interface SizeView {
	cols: number;
	rows: number;
	owned: boolean;
	canFitHere: boolean;
	/** A `term.resized` has said who owns the size. */
	told: boolean;
}

/**
 * One node terminal powered by `@gkoreli/ghostty-vt-js` (`libghostty-vt`, NODE.md "Terminals"). It attaches on mount
 * and again on a sequence gap, defers every terminal query (`deferQueries: true`, so only the daemon answers them),
 * and renders at the PTY's size: this window claims the size on typing or "Fit here", and otherwise shows the size
 * another window set.
 *
 * The workspace's terminal layer mounts it once and only moves it, so `visible` says whether it shows: a hidden view
 * suspends its WebGL2 context (`watchHostSurface`) and measures nothing; showing again remounts it and fits its box.
 * A new fit goes to the node only once no pointer is down (`resize-gate.ts`), so a divider drag sends one size, on
 * release.
 *
 * It has no toolbar: the whole box is the terminal (DESIGN.workspace.md, "Terminal chrome"). Its actions live in the
 * tab strip and the tab's menu, which reach it through `ref` (`TerminalHandle`); what is only sometimes true floats
 * over the grid while it is: the find widget (top right), the grid's size for a moment after it changes, "Sized by
 * another window · Fit here" for a non-owner, an upload's progress or failure, the link under the pointer, and
 * "Attaching…". None of them takes layout, so opening or closing one never changes the size the terminal fits.
 */
export function TerminalView({
	channel,
	terminal,
	theme,
	home,
	onKill,
	onOpenFile,
	visible = true,
	onFocus,
	onRenderer,
	rtcChannel,
	rtcTransport,
	ref,
}: {
	channel: NodeChannel;
	terminal: TerminalInfo;
	theme: Theme;
	/** The node's home directory, for `~` in paths. */
	home: string;
	onKill: () => void;
	/** Opens a file in the node's editor, at a line when the output named one. */
	onOpenFile: (path: string, at?: { line: number; column?: number }) => void;
	/** Whether the view is on screen. */
	visible?: boolean;
	/** The terminal took keyboard focus. */
	onFocus?: () => void;
	/** What draws the terminal now (the status bar says when it is on the fallback renderer). */
	onRenderer?: (renderer: Renderer) => void;
	/** Optional RFC-005 Plane 2 `pika-term/1` DataChannel for low-RTT ShellTab transport with Plane 1 failover. */
	rtcChannel?: RTCDataChannel;
	/** Live WebRTC candidate transport type (`p2p` | `relay` | `unknown`). */
	rtcTransport?: RtcTransportKind;
	/** The commands the tab strip and the tab menu run. */
	ref?: Ref<TerminalHandle>;
}) {
	const { terminalId } = terminal;
	const host = useRef<HTMLDivElement>(null);
	const termRef = useRef<Terminal | null>(null);
	const openedRef = useRef(false);
	const ownerRef = useRef<SizeOwner | null>(null);
	const [renderer, setRenderer] = useState<Renderer>();
	const [phase, setPhase] = useState<{ kind: "attaching" | "live" } | { kind: "failed"; message: string }>({ kind: "attaching" });
	const [size, setSize] = useState<SizeView>({ cols: terminal.cols, rows: terminal.rows, owned: false, canFitHere: false, told: false });
	const exited = terminal.exited !== undefined;
	const initialSize = useRef({ cols: terminal.cols, rows: terminal.rows });
	const searchInput = useRef<HTMLInputElement>(null);
	const [search, setSearch] = useState<{ query: string; results?: SearchResults } | null>(null);
	const openSearch = useRef(() => {});
	openSearch.current = () => {
		setSearch((current) => current ?? { query: "" });
		requestAnimationFrame(() => searchInput.current?.select());
	};
	/** Input as if typed: it claims the size like typing does (NODE.md, "Resize"). */
	const sendInput = useRef<(data: string) => void>(() => {});
	const [upload, setUpload] = useState<{ progress: UploadProgress; abort: AbortController } | null>(null);
	const [uploadError, setUploadError] = useState<string | null>(null);
	const uploading = useRef<AbortController | null>(null);
	const [dragging, setDragging] = useState(false);
	const [hoverLink, setHoverLink] = useState<string>();
	const fileInput = useRef<HTMLInputElement>(null);
	const offersFitRef = useRef(false);
	// Read by the link provider, paste, and async mount callbacks, which outlive renders.
	const latest = useRef({ terminal, home, onOpenFile, theme, onFocus, onKill });
	latest.current = { terminal, home, onOpenFile, theme, onFocus, onKill };
	const visibleRef = useRef(visible);
	visibleRef.current = visible;
	const rendererRef = useRef<RendererTracker | null>(null);
	/** Fits the grid to the host now, when it shows; set while the terminal is mounted. */
	const measureRef = useRef<() => void>(() => {});
	/** The shell's directory from OSC 7 / 9;9 / 1337, when it reports one; else the pane's session or starting cwd. */
	const reportedCwd = useRef<string | undefined>(undefined);

	useEffect(() => {
		const element = host.current!;
		let disposed = false;
		let opened = false;
		let term: Terminal | null = null;
		let ghostty: Ghostty | null = getLoadedGhostty();
		let fontsReady = false;
		let pendingOps: ScreenOp[] = [];
		let pendingResize: { cols: number; rows: number } | null = null;
		let cleanupTerm = () => {};
		let dropOpenMeasure = () => {};
		let attachToken = 0;

		const stream = new AttachStream();
		const inputWriter = new TermInputWriter(1);
		let plane2Active = false;
		const owner = new SizeOwner(initialSize.current, (notice) => {
			channel.notify({ type: "term.resize", terminalId, ...notice }).catch(() => {});
		});
		ownerRef.current = owner;
		let told = false;
		const publish = () => setSize({ ...owner.size, owned: owner.owned, canFitHere: owner.canFitHere, told });

		const checker = new PathChecker((dir) => channel.request("fs.readDir", { path: dir }).then((result) => result.entries));
		let asked: { at: number; cwd: Promise<string> } | undefined;
		/** Where relative paths start: the shell's OSC 7 when it sends one, else `paneCwd`, asked at most every 2 s. */
		const cwdNow = (): Promise<string> => {
			const info = latest.current.terminal;
			if (reportedCwd.current) return Promise.resolve(reportedCwd.current);
			const now = Date.now();
			if (!asked || now - asked.at > 2_000) asked = { at: now, cwd: paneCwd((type, params) => channel.request(type, params), info) };
			return asked.cwd;
		};
		/** A link for a path the line names, if it is a file on the node. */
		const linkFor = async (line: CellText, y: number, match: PathMatch, cwd: string): Promise<ILink | undefined> => {
			const nodeHome = latest.current.home;
			const path = resolvePath(match.path, cwd, nodeHome);
			if (!path) return undefined;
			const kind = await checker.kind(path);
			if (kind !== "file" && kind !== "symlink") return undefined;
			const { first, last } = cellRange(line, match.start, match.end);
			const at = match.line ? { line: match.line, ...(match.column ? { column: match.column } : {}) } : undefined;
			const label = `${homePath(path, nodeHome)}${match.line ? `:${match.line}${match.column ? `:${match.column}` : ""}` : ""}`;
			return {
				// `@gkoreli/ghostty-vt-js` link ranges are 0-based inclusive buffer coordinates.
				range: { start: { x: first - 1, y }, end: { x: last - 1, y } },
				text: line.text.slice(match.start, match.end),
				activate: (event) => {
					if (!event.metaKey && !event.ctrlKey) return;
					event.preventDefault();
					latest.current.onOpenFile(path, at);
				},
				hover: (isHovered) => {
					if (!disposed) setHoverLink(isHovered ? label : undefined);
				},
			};
		};

		const measure = () => {
			if (!term || !opened || !visibleRef.current || element.clientWidth < MIN_FIT_PX.width || element.clientHeight < MIN_FIT_PX.height) return;
			const proposed = term.proposal;
			if (!proposed || !Number.isFinite(proposed.cols) || !Number.isFinite(proposed.rows)) return;
			owner.fitChanged({ cols: clamp(proposed.cols, LIMITS.maxCols), rows: clamp(proposed.rows, LIMITS.maxRows) });
			publish();
		};
		measureRef.current = measure;

		let measureTimer: ReturnType<typeof setTimeout> | undefined;
		let pendingMeasure = () => {};
		const scheduleMeasure = () => {
			clearTimeout(measureTimer);
			pendingMeasure();
			measureTimer = setTimeout(() => {
				pendingMeasure = whenSettled(measure);
			}, 80);
		};

		const applyToTerm = (activeTerm: Terminal, ops: ScreenOp[]) => {
			for (const op of ops) {
				if (op.op === "reset") {
					activeTerm.reset();
					activeTerm.applyGeometry({ cols: op.cols, rows: op.rows });
				} else if (op.op === "write") activeTerm.write(op.data);
				else attach();
			}
		};

		const apply = (ops: ScreenOp[]) => {
			if (!term || !opened) {
				for (const op of ops) {
					if (op.op === "reattach") {
						pendingOps = [];
						attach();
						return;
					}
					if (op.op === "reset") pendingOps = [op];
					else pendingOps.push(op);
				}
				return;
			}
			applyToTerm(term, ops);
		};

		const writeEnvelope = (chunk: { writerEpoch: number; inSeq: number; data: string }) => {
			if (plane2Active && rtcChannel && rtcChannel.readyState === "open") {
				try {
					rtcChannel.send(
						JSON.stringify({
							type: "term.input",
							terminalId,
							data: chunk.data,
							writerEpoch: chunk.writerEpoch,
							inSeq: chunk.inSeq,
						}),
					);
					return;
				} catch {
					plane2Active = false;
					attach();
				}
			}
			channel
				.notify({
					type: "term.input",
					terminalId,
					data: chunk.data,
					writerEpoch: chunk.writerEpoch,
					inSeq: chunk.inSeq,
				})
				.catch(() => {});
		};

		const send = (data: string) => {
			if (claimsSize(data)) owner.input();
			for (const chunk of splitInput(data)) {
				const envelope = inputWriter.enqueue(chunk);
				writeEnvelope(envelope);
			}
			publish();
		};
		sendInput.current = send;

		const attach = () => {
			const token = ++attachToken;
			stream.begin();
			setPhase({ kind: "attaching" });
			channel.request("term.attach", { terminalId }).then(
				(result) => {
					if (disposed || token !== attachToken) return;
					owner.attached(result.terminal);
					told = false;
					apply(stream.snapshot(result.snapshot));
					if (typeof result.writerEpoch === "number") {
						const replay = inputWriter.switchEpoch(result.writerEpoch);
						for (const item of replay) writeEnvelope(item);
					}
					setPhase({ kind: "live" });
					measure();
					publish();
				},
				(error: unknown) => {
					if (disposed || token !== attachToken) return;
					setPhase({ kind: "failed", message: error instanceof Error ? error.message : String(error) });
				},
			);
		};

		const openIfReady = () => {
			if (disposed || opened || !ghostty || !fontsReady) return;
			const available = webgl2Available();
			const startCols = pendingResize?.cols ?? owner.size.cols;
			const startRows = pendingResize?.rows ?? owner.size.rows;
			const t = new Terminal({
				...TERMINAL_OPTIONS,
				ghostty,
				cols: startCols,
				rows: startRows,
				theme: { ...THEMES[latest.current.theme] },
				renderer: available ? "auto" : "canvas",
				disableStdin: latest.current.terminal.exited !== undefined,
				// Allow multi-line pastes even without bracketed paste (matching terminal expectations),
				// while refusing payloads that could break out of a bracketed paste (`ESC[201~`).
				allowUnsafePaste: (text) => !text.includes("\x1b[201~"),
			});
			const onResults = t.onSearchResults((results) => setSearch((current) => (current ? { ...current, results } : current)));
			// Find in the terminal only: elsewhere on the page the browser's own find, or Monaco's, keeps the key.
			// `@gkoreli/ghostty-vt-js` takes `true` to consume and `false` to pass through (inverted from xterm.js).
			t.attachCustomKeyEventHandler((event) => {
				if (!isFindKey(event)) return false;
				event.preventDefault();
				openSearch.current();
				return true;
			});
			const onPwd = t.onPwdChange((uri) => {
				const path = osc7Path(uri);
				if (path) reportedCwd.current = path;
			});
			const onData = t.onData(send);
			const onProposal = t.onProposal(scheduleMeasure);
			const tracker = new RendererTracker(setRenderer, available);
			rendererRef.current = tracker;
			const onRender = t.onRender(() => tracker.sync(visibleRef.current, t.renderer?.backend));
			const onRendererFailure = t.onRendererFailure(() => tracker.failContext());

			t.open(element);
			t.registerLinkProvider({
				provideLinks(y, callback) {
					const line = readLine(t, y);
					const matches = line ? findPaths(line.text) : [];
					if (!line || matches.length === 0) return callback(undefined);
					const relative = matches.some((match) => !match.path.startsWith("/") && !match.path.startsWith("~"));
					void (relative ? cwdNow() : Promise.resolve("/"))
						.then((cwd) => Promise.all(matches.map((match) => linkFor(line, y, match, cwd))))
						.then(
							(found) => {
								if (disposed) return callback(undefined);
								const present = found.filter((link): link is ILink => link !== undefined);
								callback(present.length ? present : undefined);
							},
							() => callback(undefined),
						);
				},
			});

			const onFocusIn = (event: FocusEvent) => {
				if (event.relatedTarget instanceof Node && element.contains(event.relatedTarget)) return;
				latest.current.onFocus?.();
			};
			element.addEventListener("focusin", onFocusIn);

			term = t;
			termRef.current = t;
			opened = true;
			openedRef.current = true;
			tracker.sync(visibleRef.current, t.renderer?.backend);

			const queued = pendingOps;
			pendingOps = [];
			const queuedResize = pendingResize;
			pendingResize = null;
			if (queued.length) applyToTerm(t, queued);
			if (queuedResize) t.applyGeometry(queuedResize);

			if (visibleRef.current) dropOpenMeasure = whenSettled(measure);

			cleanupTerm = () => {
				element.removeEventListener("focusin", onFocusIn);
				onData.dispose();
				onResults.dispose();
				onPwd.dispose();
				onProposal.dispose();
				onRender.dispose();
				onRendererFailure.dispose();
				rendererRef.current = null;
				t.dispose();
				termRef.current = null;
				openedRef.current = false;
			};
		};

		// Opportunistic Plane 2 `pika-term/1` attachment + clean Plane 1 failover.
		const attachPlane2 = () => {
			if (!rtcChannel || rtcChannel.readyState !== "open" || disposed) return;
			plane2Active = true;
			stream.begin();
			try {
				rtcChannel.send(JSON.stringify({ type: "term.attach", terminalId }));
			} catch {
				plane2Active = false;
				attach();
			}
		};
		const onRtcOpen = () => attachPlane2();
		const onRtcMessage = (msg: MessageEvent) => {
			if (disposed || typeof msg.data !== "string") return;
			try {
				const parsed = JSON.parse(msg.data) as Record<string, unknown>;
				if (parsed.terminalId !== terminalId) return;
				if (parsed.type === "term.snapshot" && parsed.snapshot && typeof parsed.snapshot === "object") {
					apply(stream.snapshot(parsed.snapshot as Parameters<AttachStream["snapshot"]>[0]));
					if (typeof parsed.writerEpoch === "number") {
						const replay = inputWriter.switchEpoch(parsed.writerEpoch);
						for (const item of replay) writeEnvelope(item);
					}
					setPhase({ kind: "live" });
					measure();
					publish();
				} else if (parsed.type === "term.output" && typeof parsed.seq === "number" && typeof parsed.data === "string") {
					apply(stream.output(parsed.seq, parsed.data));
				} else if (
					parsed.type === "term.input_ack" &&
					typeof parsed.writerEpoch === "number" &&
					typeof parsed.upToInSeq === "number"
				) {
					inputWriter.ack(parsed.writerEpoch, parsed.upToInSeq);
				}
			} catch {
				// Ignore malformed DataChannel frame.
			}
		};
		const onRtcDrop = () => {
			if (!plane2Active || disposed) return;
			plane2Active = false;
			// Clean Plane 1 failover: bounded term.attach resync + unacked input replay.
			attach();
		};
		if (rtcChannel) {
			rtcChannel.addEventListener("open", onRtcOpen);
			rtcChannel.addEventListener("message", onRtcMessage);
			rtcChannel.addEventListener("close", onRtcDrop);
			rtcChannel.addEventListener("error", onRtcDrop);
		}

		const offEvents = channel.onEvent((event) => {
			if (!("terminalId" in event) || event.terminalId !== terminalId) return;
			if (event.type === "term.output") {
				if (!plane2Active) apply(stream.output(event.seq, event.data));
			} else if (event.type === "term.snapshot") {
				if (!plane2Active) apply(stream.snapshot(event.snapshot));
			} else if (event.type === "term.input_ack") {
				inputWriter.ack(event.writerEpoch, event.upToInSeq);
			} else if (event.type === "term.resized") {
				owner.resized(event);
				told = true;
				if (term && opened) term.applyGeometry({ cols: event.cols, rows: event.rows });
				else pendingResize = { cols: event.cols, rows: event.rows };
				publish();
			}
		});

		// Opened once its fonts and Ghostty WASM load (at once when preloaded): rasterizes glyphs cleanly from frame 1.
		const stopFonts = followFonts(documentFonts(), TERMINAL_OPTIONS.fontSize, {
			ready: () => {
				fontsReady = true;
				openIfReady();
			},
			// A face that arrived after the terminal opened: icons drawn without it stay blank in the WebGL2 atlas.
			changed: () => {
				if (!term || !opened) return;
				rebuildFontAtlas(term, TERMINAL_OPTIONS.fontFamily);
				measure();
			},
		});
		if (!ghostty) {
			void ensureGhostty().then(
				(loaded) => {
					if (disposed) return;
					ghostty = loaded;
					openIfReady();
				},
				(error: unknown) => {
					if (disposed) return;
					setPhase({ kind: "failed", message: messageOf(error) });
				},
			);
		}

		const observer = new ResizeObserver(scheduleMeasure);
		observer.observe(element);
		const offSettled = onSettled(measure);

		// Subscribed first, so output from the attach on is buffered.
		if (rtcChannel && rtcChannel.readyState === "open") attachPlane2();
		else attach();

		return () => {
			disposed = true;
			if (rtcChannel) {
				rtcChannel.removeEventListener("open", onRtcOpen);
				rtcChannel.removeEventListener("message", onRtcMessage);
				rtcChannel.removeEventListener("close", onRtcDrop);
				rtcChannel.removeEventListener("error", onRtcDrop);
			}
			stopFonts();
			dropOpenMeasure();
			clearTimeout(measureTimer);
			pendingMeasure();
			offSettled();
			observer.disconnect();
			measureRef.current = () => {};
			offEvents();
			sendInput.current = () => {};
			// An upload in flight is deleted on the node: there is no pane left to paste its paths into.
			uploading.current?.abort();
			channel.request("term.detach", { terminalId }).catch(() => {});
			cleanupTerm();
			ownerRef.current = null;
		};
	}, [channel, rtcChannel, terminalId]);

	useEffect(() => {
		const term = termRef.current;
		if (!term || !openedRef.current) return;
		applyTerminalTheme(term, THEMES[theme]);
	}, [theme]);

	// Shown: sync renderer status, repaint, and fit once the box has its size. Hidden: watchHostSurface suspends WebGL.
	useEffect(() => {
		const tracker = rendererRef.current;
		const term = termRef.current;
		if (!tracker || !term || !openedRef.current) return;
		if (!visible) {
			tracker.sync(false, term.renderer?.backend);
			return;
		}
		tracker.sync(true, term.renderer?.backend);
		let drop = () => {};
		const frame = requestAnimationFrame(() => {
			if (term.renderer && term.wasmTerm) {
				term.renderer.render(term.wasmTerm, true, term.viewportY, term);
			}
			tracker.sync(true, term.renderer?.backend);
			drop = whenSettled(() => measureRef.current());
		});
		return () => {
			cancelAnimationFrame(frame);
			drop();
		};
	}, [visible]);

	useEffect(() => {
		if (termRef.current) termRef.current.options.disableStdin = exited;
	}, [exited]);

	useImperativeHandle(
		ref,
		() => ({
			find: () => openSearch.current(),
			// Synchronous, inside the click or menu choice that asked, so the browser lets the file picker open.
			upload: () => {
				if (!latest.current.terminal.exited && !uploading.current) fileInput.current?.click();
			},
			kill: () => latest.current.onKill(),
			fit: () => fitHereRef.current(),
			offersFit: () => offersFitRef.current,
		}),
		[],
	);

	useEffect(() => {
		if (renderer) onRenderer?.(renderer);
	}, [renderer, onRenderer]);

	// The new size, for a moment, when this window resized the grid after it went live (not for the attach's own size;
	// a non-owner's banner says the size another window set).
	const [sizeHint, setSizeHint] = useState(false);
	const lastSize = useRef<{ key: string; live: boolean } | null>(null);
	const live = phase.kind === "live";
	const owned = size.owned;
	useEffect(() => {
		const key = `${size.cols}x${size.rows}`;
		const before = lastSize.current;
		lastSize.current = { key, live };
		if (!before?.live || before.key === key || !owned || !visibleRef.current) return;
		setSizeHint(true);
		const timer = setTimeout(() => setSizeHint(false), SIZE_HINT_MS);
		// A newer size restarts the moment; anything else that runs this again (a reattach) ends it.
		return () => {
			clearTimeout(timer);
			setSizeHint(false);
		};
	}, [size.cols, size.rows, live, owned]);

	const fitHere = () => {
		ownerRef.current?.fitHere();
		termRef.current?.focus();
	};
	const fitHereRef = useRef(fitHere);
	fitHereRef.current = fitHere;

	/** Typing runs a fresh search from the newest match; Enter and the buttons step to the next or previous match. */
	const find = (query: string, backwards = false) => {
		const term = termRef.current;
		if (!term || !openedRef.current) return;
		if (!query) {
			term.clearSearch();
			setSearch((current) => (current ? { query, results: undefined } : current));
			return;
		}
		if (backwards) term.findPrevious(query);
		else term.findNext(query);
	};

	const closeSearch = () => {
		if (openedRef.current) termRef.current?.clearSearch();
		setSearch(null);
		termRef.current?.focus();
	};

	/** Uploads to the node's uploads directory, then puts the paths on the pane's input line (NODE.md, "Upload"). */
	const send = async (items: UploadItem[]) => {
		if (uploading.current || items.length === 0) return;
		const abort = new AbortController();
		uploading.current = abort;
		setUploadError(null);
		const total = items.reduce((sum, item) => sum + item.blob.size, 0);
		setUpload({ abort, progress: { index: 0, count: items.length, name: items[0]!.name, sent: 0, total } });
		try {
			const done = await uploadFiles((type, params) => channel.request(type, params), items, {
				signal: abort.signal,
				onProgress: (progress) => setUpload({ abort, progress }),
			});
			const term = termRef.current;
			if (abort.signal.aborted || !term || !openedRef.current || latest.current.terminal.exited) return;
			sendInput.current(pasteText(done.map((item) => item.path), { bracketed: term.hasBracketedPaste(), pi: false }));
			term.focus();
		} catch (error) {
			if (!(error instanceof UploadCancelled)) setUploadError(messageOf(error));
		} finally {
			uploading.current = null;
			setUpload(null);
		}
	};

	const dropped = (event: DragEvent) => {
		event.preventDefault();
		setDragging(false);
		if (exited) return;
		const folder = Array.from(event.dataTransfer.items).find((item) => item.kind === "file" && item.webkitGetAsEntry?.()?.isDirectory);
		if (folder) {
			setUploadError("Folders cannot be uploaded; drop the files in them instead.");
			return;
		}
		void send(Array.from(event.dataTransfer.files, (file) => ({ blob: file, name: uploadName(file.name) })));
	};

	const percent = upload && upload.progress.total > 0 ? Math.floor((upload.progress.sent / upload.progress.total) * 100) : 0;

	const results =
		search?.query && search.results
			? search.results.total === 0
				? "No matches"
				: search.results.index !== null
					? `${search.results.index + 1} of ${search.results.total}`
					: `${search.results.total} matches`
			: "";
	const fitBanner = size.told && size.canFitHere;
	// The tab menu offers Fit Here exactly while the chip does, and never for an exited terminal.
	offersFitRef.current = fitBanner && !exited;

	return (
		<div
			className="flex min-h-0 flex-1 flex-col"
			data-terminal-view={terminalId}
			onDragOver={(event) => {
				if (exited || !event.dataTransfer.types.includes("Files")) return;
				event.preventDefault();
				event.dataTransfer.dropEffect = "copy";
				setDragging(true);
			}}
			onDragLeave={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
			}}
			onDrop={dropped}
			onPasteCapture={(event) => {
				// An image with no text, as a screenshot is: pi takes the uploaded file's path, as its own Ctrl+V does.
				if (exited || event.clipboardData.getData("text/plain")) return;
				const image = clipboardImage(event.clipboardData);
				if (!image) return;
				event.preventDefault();
				event.stopPropagation();
				void send([image]);
			}}
		>
			{exited && (
				<div className="flex shrink-0 items-center gap-2 border-b border-line bg-soft px-3 py-1 text-[12px]" data-terminal-exited="">
					<span className="min-w-0 flex-1">
						Exited
						{terminal.exited!.code !== null ? ` with code ${terminal.exited!.code}` : ""}
						{terminal.exited!.signal ? ` by ${terminal.exited!.signal}` : ""}. Its last screen stays until you remove it.
					</span>
					<button type="button" className={cx(BUTTON.quiet, "h-6 shrink-0 px-2")} onClick={onKill} data-kill-terminal="">
						Remove
					</button>
				</div>
			)}
			{phase.kind === "failed" && (
				<div className="shrink-0 p-3">
					<Callout tone="red" title="Could not attach">
						{phase.message}
					</Callout>
				</div>
			)}
			{!exited && (
				<input
					ref={fileInput}
					type="file"
					multiple
					hidden
					onChange={(event) => {
						const picked = Array.from(event.target.files ?? [], (file) => ({ blob: file, name: uploadName(file.name) }));
						event.target.value = "";
						void send(picked);
					}}
					data-upload-input=""
				/>
			)}
			<div className="relative flex min-h-0 flex-1 flex-col">
				{/* No padding here: Ghostty measures this element (`padding: 0`). A non-owner's grid is centered or clipped inside it. */}
				<div ref={host} className="min-h-0 flex-1 overflow-hidden bg-page outline-none" data-terminal-host="" />
				{/* Everything below floats over the grid and takes no layout, so none of it changes the fit. */}
				{search && (
					<div
						className="absolute top-2 right-4 z-10 flex h-8 max-w-[calc(100%-24px)] items-center gap-0.5 rounded-[6px] border border-menu-line bg-raised py-1 pr-1 pl-1 text-[12px] shadow-float"
						role="search"
						data-terminal-search=""
					>
						<input
							ref={searchInput}
							className="h-6 w-[200px] min-w-0 shrink rounded-[4px] border border-line-strong bg-page px-1.5 text-[12px] outline-none focus:border-accent"
							aria-label="Find in the terminal"
							placeholder="Find"
							value={search.query}
							autoFocus
							onChange={(event) => {
								const query = event.target.value;
								setSearch((current) => (current ? { ...current, query } : current));
								find(query, false);
							}}
							onKeyDown={(event) => {
								if (event.key === "Escape") {
									event.preventDefault();
									closeSearch();
								} else if (event.key === "Enter") {
									event.preventDefault();
									find(search.query, event.shiftKey);
								} else if (isFindKey(event.nativeEvent)) {
									event.preventDefault();
									event.currentTarget.select();
								}
							}}
							data-find-input=""
						/>
						<span className={cx("min-w-[64px] shrink-0 px-1.5 text-right tabular-nums", search.results?.total === 0 ? "text-ink" : "text-subtle")} role="status" data-find-results="">
							{results}
						</span>
						<FindButton label="Previous match" keys={IS_MAC ? "⇧↩" : "Shift+Enter"} onClick={() => find(search.query, true)} disabled={!search.query} data="data-find-previous">
							<ChevronUp className="size-3.5" aria-hidden="true" />
						</FindButton>
						<FindButton label="Next match" keys={IS_MAC ? "↩" : "Enter"} onClick={() => find(search.query)} disabled={!search.query} data="data-find-next">
							<ChevronDown className="size-3.5" aria-hidden="true" />
						</FindButton>
						<FindButton label="Close" keys="Esc" onClick={closeSearch} data="data-find-close">
							<X className="size-3.5" aria-hidden="true" />
						</FindButton>
					</div>
				)}
				{phase.kind === "attaching" && (
					<div className="pointer-events-none absolute inset-0 flex items-center justify-center">
						<span className={CHIP} role="status" data-terminal-attaching="">
							Attaching…
						</span>
					</div>
				)}
				{sizeHint && phase.kind === "live" && (
					<div className="pointer-events-none absolute inset-0 flex items-center justify-center" aria-hidden="true">
						<span className={cx(CHIP, "text-[13px] tabular-nums")} data-terminal-size="">
							{size.cols}×{size.rows}
						</span>
					</div>
				)}
				<div className="pointer-events-none absolute inset-x-3 bottom-2 flex items-end justify-between gap-2">
					<span className="flex min-w-0 items-center gap-1.5">
						{rtcTransport && rtcTransport !== "unknown" && (
							<span className="pointer-events-auto" data-shell-rtc-badge="">
								<RtcTransportBadge transport={rtcTransport} />
							</span>
						)}
						{hoverLink && (
							<span className={cx(CHIP, "block truncate")} data-link-hint="">
								{LINK_MODIFIER}-click opens {hoverLink}
							</span>
						)}
					</span>
					<span className="flex min-w-0 shrink-0 flex-col items-end gap-1.5">
						{uploadError && (
							<span className={cx(CHIP, "pointer-events-auto max-w-[420px] gap-2")} role="alert" data-upload-error="">
								<span className="min-w-0 truncate text-red" {...tip(uploadError)}>
									Upload failed: {uploadError}
								</span>
								<button type="button" className={cx(BUTTON.quiet, "h-6 shrink-0 px-1.5")} onClick={() => setUploadError(null)}>
									Dismiss
								</button>
							</span>
						)}
						{upload && (
							<span className={cx(CHIP, "pointer-events-auto max-w-[420px] gap-2")} role="status" data-upload-progress={percent}>
								<span className="min-w-0 truncate">
									Uploading {upload.progress.name}
									{upload.progress.count > 1 ? ` (${upload.progress.index + 1} of ${upload.progress.count})` : ""}
								</span>
								<span className="h-1.5 w-[80px] shrink-0 overflow-hidden rounded-full bg-hover" aria-hidden="true">
									<span className="block h-full bg-accent" style={{ width: `${percent}%` }} />
								</span>
								<span className="shrink-0 tabular-nums text-subtle">
									{bytes(upload.progress.sent)} of {bytes(upload.progress.total)}
								</span>
								<button type="button" className={cx(BUTTON.quiet, "h-6 shrink-0 px-1.5")} onClick={() => upload.abort.abort()} data-upload-cancel="">
									Cancel
								</button>
							</span>
						)}
						{fitBanner && (
							<span className={cx(CHIP, "pointer-events-auto gap-2")} data-size-owner="elsewhere">
								<span className="tabular-nums">
									Sized by another window · {size.cols}×{size.rows}
								</span>
								<button type="button" className={cx(BUTTON.quiet, "h-6 shrink-0 px-1.5")} onClick={fitHere} {...tip("Resize the terminal to this window")} data-fit-here="">
									Fit here
								</button>
							</span>
						)}
					</span>
				</div>
				{dragging && (
					<div
						className="pointer-events-none absolute inset-2 flex items-center justify-center rounded-sm border-2 border-dashed border-accent bg-page/85 text-[14px] font-medium"
						data-drop-target=""
					>
						Drop to upload, then paste the paths here
					</div>
				)}
			</div>
		</div>
	);
}

/** A floating note over the grid: a raised sheet like the menus, in meta type. */
const CHIP = "flex h-8 items-center rounded-[6px] border border-menu-line bg-raised px-2.5 text-[12px] text-ink shadow-float";

function FindButton({ label, keys, onClick, disabled, data, children }: { label: string; keys: string; onClick: () => void; disabled?: boolean; data: string; children: ReactNode }) {
	return (
		<button
			type="button"
			className="flex size-6 shrink-0 items-center justify-center rounded-[4px] text-muted hover:bg-hover hover:text-ink disabled:opacity-40 disabled:hover:bg-transparent"
			onClick={onClick}
			disabled={disabled}
			aria-label={label}
			data-tip={label}
			data-tip-keys={keys}
			{...{ [data]: "" }}
		>
			{children}
		</button>
	);
}
