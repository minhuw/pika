import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Icon } from "../components/icons";
import { Callout, cx } from "../components/ui";
import { Button } from "../components/ui-shadcn/button";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "../components/ui-shadcn/dialog";
import { Input } from "../components/ui-shadcn/input";
import { storageKey } from "../lib/storage";
import {
	ACTIONS,
	BUILT_IN,
	type ActionId,
	type ActionSpec,
	type Keymap,
	KEYS_EXAMPLE,
	KEYS_KEY,
	chordFromEvent,
	formatChord,
	keySettings,
	keymapFrom,
	saveKeySettings,
	subscribeKeys,
	terminalSafe,
} from "./keys";

const GROUPS: readonly ActionSpec["group"][] = ["General", "Agents", "Panes", "Tabs", "Terminal", "Files", "Diff"];

function useKeySettings() {
	return useSyncExternalStore(subscribeKeys, keySettings);
}

/** Where an action's chord works, when not everywhere. */
function where(spec: ActionSpec, keymap: Keymap, chordIndex: number): string | undefined {
	if (spec.only === "terminal") return "in terminal";
	if (spec.only === "diff") return "in diff";
	const chord = keymap.bindings.get(spec.id)?.[chordIndex];
	if (!spec.terminal || (chord && !terminalSafe(chord, keymap.mac))) return "outside terminal";
	return undefined;
}

/** Reads the current bindings object from persisted JSON text, tolerating empty/invalid drafts. */
function readBindingsMap(text: string | null): Record<string, unknown> {
	if (!text?.trim()) return {};
	try {
		const parsed = JSON.parse(text) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const bindings = (parsed as Record<string, unknown>).bindings;
			if (bindings && typeof bindings === "object" && !Array.isArray(bindings)) {
				return { ...(bindings as Record<string, unknown>) };
			}
		}
	} catch {
		// Fall through to clean bindings map.
	}
	return {};
}

function serializeBindings(bindings: Record<string, unknown>): string | null {
	const entries = Object.entries(bindings);
	if (entries.length === 0) return null;
	return `${JSON.stringify({ bindings: Object.fromEntries(entries) }, null, 2)}\n`;
}

export interface KeysHelpContentProps {
	className?: string;
	/** Optional toast feedback callback when a keybinding is updated or reset. */
	onFeedback?: (message: string) => void;
}

/**
 * Searchable keyboard shortcuts editor with inline click-to-record key capture, per-row reset,
 * and an expandable raw JSON editor kept two-way synced in `localStorage`.
 */
export function KeysHelpContent({ className, onFeedback }: KeysHelpContentProps = {}) {
	const { text, keymap } = useKeySettings();
	const [filter, setFilter] = useState("");
	const [recording, setRecording] = useState<ActionId | null>(null);
	const [draft, setDraft] = useState<string | null>(null);
	const onFeedbackRef = useRef(onFeedback);
	onFeedbackRef.current = onFeedback;
	const editing = draft !== null;
	const preview = editing ? keymapFrom(draft, keymap.mac) : keymap;

	// Capture real chords while an action row is in recording mode.
	useEffect(() => {
		if (!recording) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.isComposing) return;
			event.preventDefault();
			event.stopPropagation();
			if (event.key === "Escape") {
				setRecording(null);
				return;
			}
			const chord = chordFromEvent(event);
			if (!chord) return;
			const nextBindings = readBindingsMap(text);
			nextBindings[recording] = chord;
			const serialized = serializeBindings(nextBindings);
			const nextKeymap = saveKeySettings(serialized);
			if (editing) setDraft(serialized ?? KEYS_EXAMPLE);
			const spec = ACTIONS.find((item) => item.id === recording);
			const problem = nextKeymap.problems.find((p) => p.action === recording);
			if (problem) {
				onFeedbackRef.current?.(problem.message);
			} else {
				const formatted = nextKeymap.bindings.get(recording)?.[0];
				onFeedbackRef.current?.(
					spec
						? `Bound “${spec.label}” to ${formatted ? formatChord(formatted, nextKeymap.mac) : chord}`
						: `Bound ${chord}`,
				);
			}
			setRecording(null);
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [editing, recording, text]);

	const resetAction = (spec: ActionSpec) => {
		const nextBindings = readBindingsMap(text);
		delete nextBindings[spec.id];
		const serialized = serializeBindings(nextBindings);
		saveKeySettings(serialized);
		if (editing) setDraft(serialized ?? KEYS_EXAMPLE);
		onFeedbackRef.current?.(`Reset “${spec.label}” to default`);
	};

	const resetAll = () => {
		saveKeySettings(null);
		setRecording(null);
		if (editing) setDraft(null);
		onFeedbackRef.current?.("Restored default keyboard shortcuts");
	};

	const query = filter.trim().toLowerCase();
	const filteredGroups = useMemo(() => {
		return GROUPS.map((group) => {
			const specs = ACTIONS.filter((spec) => {
				if (spec.group !== group) return false;
				if (!query) return true;
				const chords = (preview.bindings.get(spec.id) ?? []).map((c) => formatChord(c, preview.mac)).join(" ");
				return `${spec.label} ${spec.id} ${spec.group} ${chords}`.toLowerCase().includes(query);
			});
			return { group, specs };
		}).filter((entry) => entry.specs.length > 0);
	}, [preview, query]);

	const filteredBuiltIn = useMemo(() => {
		if (!query) return BUILT_IN;
		return BUILT_IN.filter((item) => `${item.label} ${item.mac} ${item.other}`.toLowerCase().includes(query));
	}, [query]);

	const customCount = preview.custom.size;

	return (
		<div className={cx("text-[13px]", className)} data-keys-recording={recording ?? undefined}>
			{/* Toolbar: Filter + Reset custom + JSON toggle */}
			<div className="flex flex-wrap items-center gap-2">
				<div className="relative min-w-[180px] flex-1">
					<Icon
						name="search"
						size={13}
						className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-subtle"
					/>
					<Input
						type="search"
						value={filter}
						onChange={(event) => setFilter(event.target.value)}
						placeholder="Filter shortcuts…"
						aria-label="Filter shortcuts"
						data-keys-filter=""
						className="pl-7 font-sans text-[12px]"
					/>
				</div>
				{customCount > 0 && (
					<Button
						type="button"
						variant="outline"
						onClick={resetAll}
						data-keys-reset-all=""
						title="Restore all default shortcuts"
					>
						<Icon name="rotateCcw" size={13} />
						<span>Reset ({customCount})</span>
					</Button>
				)}
				<Button
					type="button"
					variant="outline"
					onClick={() => {
						setRecording(null);
						setDraft(editing ? null : (text ?? KEYS_EXAMPLE));
					}}
					data-keys-edit=""
					title="Edit raw JSON keybindings"
				>
					<Icon name="code" size={13} />
					<span>{editing ? "Hide JSON" : "Edit JSON…"}</span>
				</Button>
			</div>

			{preview.problems.length > 0 && (
				<div className="mt-3" data-keys-problems={preview.problems.length}>
					<Callout tone="red" title={editing ? "These settings have problems" : "Some key settings were not applied"}>
						<ul className="list-disc pl-4 text-[12px]">
							{preview.problems.map((problem, index) => (
								<li key={index}>{problem.message}</li>
							))}
						</ul>
					</Callout>
				</div>
			)}

			{editing && (
				<section className="mt-4 border-y border-line py-3.5" data-keys-json-section="">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<span className="text-[13px] font-medium text-ink">JSON keybindings</span>
						<span className="font-mono text-[11px] text-subtle">localStorage[&quot;{storageKey(KEYS_KEY)}&quot;]</span>
					</div>
					<p className="mt-1 text-[12px] text-muted">
						Map action IDs to a chord such as <code className="code-chip">{keymap.mac ? "Cmd+Alt+N" : "Ctrl+Shift+Alt+N"}</code>, a list of chords, or <code className="code-chip">[]</code>.
					</p>
					<textarea
						className="mt-2 h-36 w-full rounded-[4px] border border-line-strong bg-raised p-2 font-mono text-[12px] text-ink outline-none focus:border-accent"
						spellCheck={false}
						aria-label="Key bindings JSON"
						value={draft}
						onChange={(event) => setDraft(event.target.value)}
						data-keys-editor=""
					/>
					<div className="mt-2 flex flex-wrap items-center gap-2">
						<Button
							type="button"
							onClick={() => {
								saveKeySettings(draft);
								setDraft(null);
								onFeedbackRef.current?.("Saved keybindings JSON");
							}}
							data-keys-save=""
						>
							Save
						</Button>
						<Button type="button" variant="outline" onClick={() => setDraft(null)}>
							Cancel
						</Button>
						{text !== null && (
							<Button type="button" variant="ghost" className="ml-auto" onClick={resetAll} data-keys-reset="">
								<Icon name="rotateCcw" size={13} />
								<span>Back to defaults</span>
							</Button>
						)}
					</div>
				</section>
			)}

			{/* Flat hairline grouped shortcut rows */}
			<div className="mt-5 space-y-6">
				{filteredGroups.length === 0 && filteredBuiltIn.length === 0 ? (
					<p className="py-4 text-[12px] text-muted">No shortcuts match “{filter}”.</p>
				) : (
					<>
						{filteredGroups.map(({ group, specs }) => (
							<section key={group}>
								<h3 className="text-[14px] font-semibold text-ink">{group}</h3>
								<div className="mt-2 border-t border-line">
									{specs.map((spec) => {
										const chords = preview.bindings.get(spec.id) ?? [];
										const isRecording = recording === spec.id;
										const isCustom = preview.custom.has(spec.id);
										const firstNote = chords.length > 0 ? where(spec, preview, 0) : undefined;
										return (
											<div
												key={spec.id}
												data-key-action={spec.id}
												className="flex flex-wrap items-center justify-between gap-2 border-b border-line py-2"
											>
												<div className="flex min-w-0 flex-1 items-center gap-2">
													<span className="truncate text-[13px] text-ink">{spec.label}</span>
													{isCustom && (
														<span
															className="size-1.5 shrink-0 rounded-full bg-accent"
															title="Custom binding"
															data-key-custom={spec.id}
														/>
													)}
													{firstNote && (
														<span className="shrink-0 text-[11px] text-subtle">{firstNote}</span>
													)}
												</div>
												<div className="flex shrink-0 items-center gap-1.5">
													{isCustom && (
														<button
															type="button"
															onClick={() => resetAction(spec)}
															title={`Reset “${spec.label}” to default`}
															aria-label={`Reset ${spec.label} to default`}
															data-reset-key={spec.id}
															className="inline-flex size-6 items-center justify-center rounded-[4px] text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink"
														>
															<Icon name="rotateCcw" size={13} />
														</button>
													)}
													<button
														type="button"
														onClick={() => setRecording((current) => (current === spec.id ? null : spec.id))}
														aria-label={isRecording ? `Recording shortcut for ${spec.label}` : `Rebind ${spec.label}`}
														title={isRecording ? "Press a key combination (Esc to cancel)" : "Click to record a new shortcut"}
														data-record-key={spec.id}
														className={cx(
															"inline-flex h-7 min-w-[72px] items-center justify-center gap-1 rounded-[4px] border px-2 font-mono text-[12px] transition-colors duration-[120ms]",
															isRecording
																? "border-accent bg-page font-medium text-ink outline-2 outline-offset-[-1px] outline-accent"
																: "border-line bg-code text-ink hover:border-line-strong",
														)}
													>
														{isRecording ? (
															<span>Press keys…</span>
														) : chords.length === 0 ? (
															<span className="font-sans text-muted">None</span>
														) : (
															chords.map((chord, index) => (
																<span key={index} className="inline-flex items-center">
																	{index > 0 && <span className="mx-1 text-subtle">/</span>}
																	<kbd>{formatChord(chord, preview.mac)}</kbd>
																</span>
															))
														)}
													</button>
												</div>
											</div>
										);
									})}
								</div>
							</section>
						))}

						{filteredBuiltIn.length > 0 && (
							<section>
								<h3 className="text-[14px] font-semibold text-ink">Built in</h3>
								<div className="mt-2 border-t border-line">
									{filteredBuiltIn.map((item) => (
										<div key={item.label} className="flex items-center justify-between gap-3 border-b border-line py-2">
											<span className="text-[13px] text-ink">{item.label}</span>
											<kbd className="inline-flex h-6 items-center rounded-[3px] border border-line bg-code px-1.5 font-mono text-[12px] text-muted">
												{keymap.mac ? item.mac : item.other}
											</kbd>
										</div>
									))}
								</div>
							</section>
						)}
					</>
				)}
			</div>

			<p className="mt-4 text-[12px] text-muted">
				In the terminal, only {keymap.mac ? "⌘ chords" : "Ctrl+Shift chords"} reach these shortcuts; every other key goes to the shell or pi.
				Browser-reserved keys ({keymap.mac ? "⌘W, ⌘T, ⌘N, ⌘L" : "Ctrl+W, Ctrl+T, Ctrl+N, Ctrl+L"}) cannot be bound.
			</p>
		</div>
	);
}

/**
 * Legacy modal wrapper for Workspace keyboard shortcuts (kept exported for tests/callers;
 * Workspace now navigates straight into Settings › Keyboard Shortcuts).
 */
export function KeysHelp({ onClose }: { onClose: () => void }) {
	const closeRef = useRef<HTMLButtonElement>(null);

	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent initialFocus={closeRef} className="flex max-h-[min(720px,calc(100vh-48px))] max-w-[640px] flex-col p-0" data-keys-help="">
				<div className="flex shrink-0 items-center gap-3 border-b border-line px-5 py-3">
					<DialogTitle>Keyboard shortcuts</DialogTitle>
					<DialogClose ref={closeRef} render={<Button variant="ghost" className="ml-auto" />}>
						Close
					</DialogClose>
				</div>
				<div className="min-h-0 overflow-y-auto px-5 pt-3 pb-4 text-[13px]">
					<KeysHelpContent />
				</div>
			</DialogContent>
		</Dialog>
	);
}
