/**
 * The terminal layer: every terminal any workspace shows is drawn here once, keyed by its node and id, and placed
 * over the slot its pane registered (`SlotRegistry`). Moving a tab between groups, splitting, switching tabs or
 * places only moves (or hides) the drawn terminal; its emulator is never built again. A terminal without a slot on
 * screen is hidden, which gives back its WebGL context (`TerminalView`'s `visible`). Each drawn terminal registers its
 * commands (find, upload, kill) and, while shown, its renderer with the registry, for the tab strip and the status bar.
 *
 * The idea is Orca's `TerminalPaneOverlayLayer` (`src/renderer/src/components/terminal-pane/mounting/`, MIT, Copyright
 * (c) 2026 Lovecast Inc.; see ORCA-LICENSE); the code is pika's own, and places terminals with measured boxes rather
 * than CSS anchor positioning.
 *
 * `TerminalView` (`@gkoreli/ghostty-vt-js` and its WASM engine) is its own chunk: Workspace's frame, rail and tabs
 * paint without it, and Workspace starts loading it and its WASM as it mounts (`preloadTerminalView`), while the node's
 * channel opens.
 */

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { late } from "../../lib/late";
import { onDemand } from "../../lib/onDemand";
import type { Theme } from "../../lib/theme";
import type { NodeChannel } from "../channel";
import type { TerminalInfo } from "../contract";
import { keepsPaneOnExit } from "../panes/actions";
import type { TerminalHandle } from "../panes/slot-contract";
import type { Renderer } from "../renderer";
import { type SetupAction, SetupFooter } from "./SetupFooter";
import type { SlotRegistry } from "./slots";

// Until it loads, an empty view's space, so an exited setup terminal's footer stays at the bottom.
const TerminalView = onDemand(
	() => import("../TerminalView").then((module) => module.TerminalView),
	<div className="min-h-0 flex-1" data-terminal-loading="" />,
	{ name: "The terminal" },
);
const ghostty = late(() => import("../ghostty"));

/** Starts loading the terminal view's chunk and Ghostty WASM, so a terminal shows as soon as its node's channel is open. */
export const preloadTerminalView = (): Promise<unknown> =>
	Promise.all([TerminalView.preload(), ghostty().then((module) => module.ensureGhostty())]);

export interface LayerTerminal {
	node: string;
	/** The node's channel number: a new channel draws its terminals afresh, as they attach again. */
	epoch: number;
	channel: NodeChannel;
	terminal: TerminalInfo;
	home: string;
}

export interface TerminalLayerProps {
	registry: SlotRegistry;
	terminals: readonly LayerTerminal[];
	theme: Theme;
	onFocus: (node: string, terminalId: string) => void;
	onKill: (node: string, terminal: TerminalInfo) => void;
	onOpenFile: (node: string, terminalId: string, path: string, at?: { line: number; column?: number }) => void;
	/** The footer of an exited setup terminal (`SetupFooter`) chose an action for its pane. */
	onSetupAction: (node: string, terminalId: string, action: SetupAction) => Promise<void>;
}

/** The `data-layer-terminal` value of a terminal's box, for finding it. */
export const layerKey = (node: string, terminalId: string): string => `${node}\n${terminalId}`;

/** Maximum number of hidden off-place terminals kept warm in the terminal layer LRU. */
export const MAX_BACKGROUND_LAYER_TERMINALS = 6;

/**
 * Selects which placed terminals remain mounted in `TerminalLayer`:
 * every terminal in `activePlaceKeys` (always mounted) plus up to `maxBackground`
 * most-recently-visited off-place terminals from `recentVisitedKeys` (oldest -> newest).
 * Older off-place terminals unmount cleanly and re-attach via daemon headless snapshots on return.
 */
export function selectLayerTerminals(
	candidates: readonly LayerTerminal[],
	activePlaceKeys: ReadonlySet<string>,
	recentVisitedKeys: readonly string[],
	maxBackground = MAX_BACKGROUND_LAYER_TERMINALS,
): LayerTerminal[] {
	if (candidates.length === 0) return [];
	const candidateKeys = new Set<string>();
	for (const entry of candidates) candidateKeys.add(layerKey(entry.node, entry.terminal.terminalId));

	const keptBackground = new Set<string>();
	if (maxBackground > 0) {
		for (let i = recentVisitedKeys.length - 1; i >= 0 && keptBackground.size < maxBackground; i--) {
			const key = recentVisitedKeys[i]!;
			if (activePlaceKeys.has(key) || !candidateKeys.has(key)) continue;
			keptBackground.add(key);
		}
	}

	const out: LayerTerminal[] = [];
	for (const entry of candidates) {
		const key = layerKey(entry.node, entry.terminal.terminalId);
		if (activePlaceKeys.has(key) || keptBackground.has(key)) out.push(entry);
	}
	return out;
}

export function TerminalLayer(props: TerminalLayerProps) {
	return (
		// Under the workspace's drop previews (z-20); the boxes cover only the slots, never the dividers or tab strips.
		<div className="pointer-events-none absolute inset-0 z-10 overflow-hidden" data-terminal-layer="">
			{props.terminals.map((entry) => (
				<LayerItem key={`${entry.node}\n${entry.epoch}\n${entry.terminal.terminalId}`} {...props} entry={entry} />
			))}
		</div>
	);
}

interface Box {
	left: number;
	top: number;
	width: number;
	height: number;
}

const sameBox = (a: Box, b: Box) => a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;

const LayerItem = memo(function LayerItem({
	entry,
	registry,
	theme,
	onFocus,
	onKill,
	onOpenFile,
	onSetupAction,
}: TerminalLayerProps & { entry: LayerTerminal }) {
	const { node, terminal } = entry;
	const id = terminal.terminalId;
	const [box, setBox] = useState<Box | null>(null);
	const self = useRef<HTMLDivElement>(null);

	useLayoutEffect(() => {
		let observed: HTMLElement | undefined;
		const observer = new ResizeObserver(() => measure());
		const measure = () => {
			const slot = registry.get(node, id);
			if (slot !== observed) {
				if (observed) observer.unobserve(observed);
				if (slot) observer.observe(slot);
				observed = slot;
			}
			// The layer: this box's parent, attached before this effect runs (the layer's own ref is not, yet).
			const container = self.current?.parentElement;
			if (!slot || !slot.isConnected || !container) return setBox(null);
			const r = slot.getBoundingClientRect();
			const c = container.getBoundingClientRect();
			const next = { left: r.left - c.left, top: r.top - c.top, width: r.width, height: r.height };
			setBox((current) => (current && sameBox(current, next) ? current : next));
		};
		measure();
		const container = self.current?.parentElement;
		if (container) observer.observe(container);
		const offSlot = registry.subscribe(node, id, measure);
		const offLayout = registry.onLayout(measure);
		window.addEventListener("resize", measure);
		return () => {
			observer.disconnect();
			offSlot();
			offLayout();
			window.removeEventListener("resize", measure);
		};
	}, [registry, node, id]);

	const visible = box !== null && box.width >= 1 && box.height >= 1;

	const handle = useCallback(
		(commands: TerminalHandle | null) => {
			if (!commands) return;
			registry.setHandle(node, id, commands);
			return () => registry.dropHandle(node, id, commands);
		},
		[registry, node, id],
	);
	const [renderer, setRenderer] = useState<Renderer>();
	useEffect(() => {
		registry.setRenderer(node, id, visible ? renderer : undefined);
		return () => registry.setRenderer(node, id, undefined);
	}, [registry, node, id, visible, renderer]);

	return (
		<div
			ref={self}
			className="pointer-events-auto absolute flex flex-col bg-page"
			style={visible ? { left: box.left, top: box.top, width: box.width, height: box.height } : { display: "none" }}
			data-layer-terminal={layerKey(node, id)}
			data-visible={visible ? "" : undefined}
		>
			<TerminalView
				channel={entry.channel}
				terminal={terminal}
				theme={theme}
				home={entry.home}
				visible={visible}
				ref={handle}
				onRenderer={setRenderer}
				onFocus={() => onFocus(node, id)}
				onKill={() => onKill(node, terminal)}
				onOpenFile={(path, at) => onOpenFile(node, id, path, at)}
			/>
			{terminal.exited && keepsPaneOnExit(terminal) && (
				<SetupFooter exited={terminal.exited} onAction={(action) => onSetupAction(node, id, action)} />
			)}
		</div>
	);
});
