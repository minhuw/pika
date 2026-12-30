/**
 * Compact `.surface-inspector` read-only References / Peek Drawer (`RFC-011` §4.3.1 #2, `docs/specs/DESIGN_SYSTEM.md`).
 * Closed by default, never shifts editor layout, fetches target files lazily ONLY on row click.
 */
import { FileCode2, Lock, X } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";
import { uiIcon } from "../../components/icons";
import { IconButton, Pressable } from "../../components/ui";
import { homePath } from "../client";
import { sanitize } from "../contract";
import { baseName } from "../files";
import { EMPTY_LSP_DRAWER, getLspBridge, type LspDrawerKind, subscribeLspBridge } from "../lsp-bridge-handle";
import { WorkingRing } from "./status";

const NOOP_UNSUB = () => () => {};
const GET_EMPTY_DRAWER = () => EMPTY_LSP_DRAWER;

function drawerHeading(kind: LspDrawerKind): string {
	if (kind === "definition") return "Definitions";
	if (kind === "typeDefinition") return "Type Definitions";
	return "References";
}

export interface LspReferenceDrawerProps {
	home?: string;
}

export function LspReferenceDrawer({ home }: LspReferenceDrawerProps) {
	const bridge = useSyncExternalStore(subscribeLspBridge, getLspBridge);
	const state = useSyncExternalStore(bridge?.subscribeDrawer ?? NOOP_UNSUB, bridge?.getDrawerSnapshot ?? GET_EMPTY_DRAWER);

	useEffect(() => {
		if (!state.open || !bridge) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				bridge.closeDrawer();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [bridge, state.open]);

	if (!bridge || !state.open) return null;

	return (
		<aside
			aria-label={drawerHeading(state.kind)}
			data-lsp-reference-drawer=""
			className="surface-inspector pointer-events-auto absolute top-2.5 right-2.5 z-30 flex max-h-[min(420px,calc(100%-20px))] w-[340px] max-w-[calc(100%-20px)] flex-col overflow-hidden"
		>
			<div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-line px-3">
				<div className="flex min-w-0 items-center gap-1.5">
					<span className="text-meta font-semibold text-ink">{drawerHeading(state.kind)}</span>
					{state.symbolName && <span className="truncate font-mono text-meta text-muted">{sanitize(state.symbolName)}</span>}
					{!state.loading && (
						<span className="tnum shrink-0 rounded-xs bg-soft px-1.5 py-0.5 text-meta text-subtle">{state.locations.length}</span>
					)}
				</div>
				<IconButton
					type="button"
					onClick={() => bridge.closeDrawer()}
					data-lsp-drawer-close=""
					className="inline-flex size-6 shrink-0 items-center justify-center rounded-xs text-muted transition-colors hover:bg-hover hover:text-ink"
					label="Close references drawer"
				>
					<X {...uiIcon(14)} />
				</IconButton>
			</div>

			<div className="min-h-0 flex-1 overflow-y-auto p-1.5">
				{state.loading ? (
					<div className="flex items-center gap-2 px-2 py-4 text-meta text-muted">
						<WorkingRing size={14} />
						<span>Searching symbols…</span>
					</div>
				) : state.error ? (
					<p className="px-2 py-3 text-talk text-red" role="alert">
						{sanitize(state.error)}
					</p>
				) : state.locations.length === 0 ? (
					<p className="px-2 py-4 text-talk text-muted">No matching locations found.</p>
				) : (
					<ul className="flex flex-col gap-0.5">
						{state.locations.map((loc, idx) => {
							const line = Math.max(1, loc.targetSelectionRange.start.line + 1);
							const col = Math.max(1, loc.targetSelectionRange.start.character + 1);
							const cleanPath = sanitize(loc.filePath);
							const displayPath = homePath(cleanPath, home);
							return (
								<li key={`${loc.filePath}:${line}:${col}:${idx}`}>
									<Pressable
										type="button"
										onClick={() => bridge.openLocation(state.nodeId, loc)}
										data-lsp-drawer-item=""
										className="flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph"
										variant="row"
									>
										{loc.readOnlyTarget ? (
											<Lock {...uiIcon(14)} className="shrink-0 text-subtle" />
										) : (
											<FileCode2 {...uiIcon(14)} className="shrink-0 text-muted" />
										)}
										<span className="min-w-0 flex-1">
											<span className="flex items-center gap-1.5">
												<span className="truncate text-ui font-medium text-ink">{sanitize(baseName(loc.filePath))}</span>
												<span className="tnum shrink-0 font-mono text-meta text-subtle">
													:{line}:{col}
												</span>
												{loc.readOnlyTarget && <span className="shrink-0 rounded-xs bg-soft px-1 text-meta text-subtle">Read-only</span>}
											</span>
											<span className="block truncate font-mono text-meta text-muted">{displayPath}</span>
										</span>
									</Pressable>
								</li>
							);
						})}
					</ul>
				)}
				{state.truncated && (
					<p className="border-t border-line px-2 pt-2 pb-1 text-meta text-subtle">Results capped to keep the workspace responsive.</p>
				)}
			</div>
		</aside>
	);
}
