/** The same card can show a place in the cloud or in a file. A decision
 * always names what was on screen when the owner started the click. */
import type { Proposal, ProposalEdit, ProposalPart, ProposalRef } from "@pika/documents";
import { Check, ChevronDown, ChevronRight, MessageCircle, RotateCw, X } from "lucide-react";
import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react";
import { uiIcon } from "../components/icons";
import { cn } from "../components/ui";
import { Button } from "../components/ui/button";
import { useCopyFeedback } from "../lib/clipboard";
import { tip } from "../nodes/chrome/Tooltips";
import { sanitize } from "../nodes/contract";
import { type CopyPicture, pictureNoticeLine } from "../nodes/ReviewCopies";
import { changeDescription, readChange } from "./changeDescription";
import { compareTexts } from "./compareTexts";
import { AuthorMark, cardClass, Time, useAuthorName, useFocusLost, Waiting } from "./parts";

export interface ProposalActions {
	details?: (proposal: Proposal, edit: ProposalEdit) => ReactNode;
	picturesFor?: (items: readonly ProposalEdit[]) => readonly CopyPicture[];
	busy: boolean;
	highlight?: (key?: string) => void;
	highlighted?: string | undefined;
	navigation?: { id: string; key?: string } | undefined;
	decide(action: "accept" | "reject", items: readonly ProposalRef[], keyboard?: boolean): void | Promise<boolean>;
	ask(proposal: Proposal, edit: ProposalEdit, update: boolean): void;
}

export function DecisionButton({
	items,
	action,
	actions,
	primary = false,
	children,
	label,
	disabled = false,
	compact = false,
	tight = false,
}: {
	items: readonly ProposalRef[];
	action: "accept" | "reject";
	actions: ProposalActions;
	children: ReactNode;
	primary?: boolean;
	disabled?: boolean;
	compact?: boolean;
	tight?: boolean;
	label?: string;
}) {
	const captured = useRef<ProposalRef[] | null>(null);
	const snapshot = () => items.map(({ id, revision, places }) => ({ id, revision, ...(places && { places }) }));
	const start = () => {
		captured.current = snapshot();
	};
	return (
		<Button
			type="button"
			size="sm"
			title={compact ? label : undefined}
			variant={compact ? "ghost" : primary ? "default" : action === "accept" ? "outline" : "ghost"}
			className={
				compact
					? "size-6 shrink-0 rounded-xs p-0 focus-visible:-outline-offset-2"
					: cn("h-6 rounded-xs text-meta", tight ? "gap-0.5 px-1" : "px-2", primary && "border border-transparent")
			}
			aria-label={label}
			data-proposal-action={action}
			disabled={disabled || actions.busy || items.length === 0}
			onPointerDown={start}
			onPointerCancel={() => {
				captured.current = null;
			}}
			onKeyDown={(e) => {
				if (!e.repeat && (e.key === " " || e.key === "Enter")) start();
			}}
			onClick={(event) => {
				const refs = captured.current ?? snapshot();
				captured.current = null;
				actions.decide(action, refs, event.detail === 0);
			}}
		>
			{children}
		</Button>
	);
}

function Difference({ before, after }: { before: string; after: string }) {
	const from = sanitize(before),
		to = sanitize(after);
	const out: ReactNode[] = [];
	let at = 0;
	for (const piece of compareTexts(from, to)) {
		out.push(to.slice(at, piece.from));
		if (piece.old)
			out.push(
				<del key={"before-" + piece.from} className="rounded-xs bg-del px-0.5 text-on-del">
					{piece.old}
				</del>,
			);
		if (piece.to > piece.from)
			out.push(
				<ins key={"after-" + piece.from} className="rounded-xs bg-add px-0.5 text-on-add">
					{to.slice(piece.from, piece.to)}
				</ins>,
			);
		at = piece.to;
	}
	out.push(to.slice(at));
	return <>{out}</>;
}

function canExpand(pair: Comparison, stale: boolean) {
	const before = stale ? pair.current : pair.before;
	const after = pair.after;
	return (
		!!before?.fullText ||
		!!after?.fullText ||
		(before?.text.length ?? 0) + (after?.text.length ?? 0) > 100 ||
		(before?.text.match(/\n/g)?.length ?? 0) + (after?.text.match(/\n/g)?.length ?? 0) >= 4
	);
}

function SuggestedWords({ edit, field, expanded }: { edit: ProposalEdit; field?: boolean; expanded: boolean }) {
	const { copy, copied, failed } = useCopyFeedback();

	const stale = edit.state === "outdated";
	const shown = (value: ProposalEdit["before"]) => (expanded && value?.fullText ? { text: value.fullText, cut: undefined } : value);
	const before = shown(stale ? edit.current : edit.before);
	const after = shown(edit.after);
	const compare = !stale && before && after && !before.cut && !after.cut && before.text !== after.text;
	const more = canExpand(edit, stale);
	const brief = more && !expanded && before && after && before.text !== after.text ? shortValues(before.text, after.text) : undefined;
	return (
		<div className="my-1.5 text-ui leading-[22px] text-ink">
			{stale && !field && <p className="mb-1 text-meta text-yellow">{edit.why ?? "This place changed."}</p>}
			<div className={cn("whitespace-pre-wrap break-words", !expanded && more && !brief && "line-clamp-6")}>
				{brief ? (
					<>
						<div className="line-clamp-2">
							{stale ? (
								<>
									<span className="text-meta text-subtle">Now </span>
									{sanitize(brief[0])}
								</>
							) : (
								<del className="text-red">{sanitize(brief[0])}</del>
							)}
						</div>
						<div className="line-clamp-2">
							{stale && <span className="text-meta text-subtle">Proposed </span>}
							<ins className="rounded-xs bg-add px-0.5 text-on-add">{sanitize(brief[1])}</ins>
						</div>
					</>
				) : compare && (field || edit.anchor?.kind === "table.cell") ? (
					<>
						<del className="text-red">{sanitize(before.text) || "Empty"}</del>
						<span className="text-subtle"> → </span>
						<ins className="rounded-xs bg-add px-0.5 text-on-add">{sanitize(after.text) || "Empty"}</ins>
					</>
				) : compare ? (
					<Difference before={before.text} after={after.text} />
				) : stale ? (
					<p>
						<span className="text-meta text-subtle">Now </span>
						{before
							? (sanitize(before.text) || "Empty") + (before.cut ? "…" : "")
							: edit.missing || !edit.parts
								? "This place is gone."
								: "Changed"}
					</p>
				) : before?.text === after?.text ? (
					<span>{edit.formatting || !edit.parts ? "Formatting changed" : edit.parts[0]?.detail}</span>
				) : (
					before && (
						<del className="text-red line-through">
							{sanitize(before.text)}
							{before.cut && "…"}
						</del>
					)
				)}
				{!brief && !compare && after && (stale || before?.text !== after.text) && (
					<p>
						{stale && <span className="text-meta text-subtle">Proposed </span>}
						<ins className="rounded-xs bg-add px-0.5 text-on-add">
							{sanitize(after.text) || "Empty"}
							{after.cut && "…"}
						</ins>
					</p>
				)}
				{stale && before && after && (
					<p className="text-meta text-subtle">
						This proposal would replace the current {edit.anchor?.kind === "table.cell" ? "value" : "words"}. It cannot be accepted.
					</p>
				)}
				{stale && !after && edit.kind === "deleted" && <p className="text-subtle">Proposed deletion</p>}
				{!field && edit.formatting && (before || after) && <p className="text-meta text-subtle">Formatting changed</p>}
			</div>
			{stale && after && (
				<button
					type="button"
					className="mt-1 rounded-xs text-meta text-muted hover:text-ink"
					data-copy-proposed=""
					onClick={() => void copy(after.text)}
				>
					{copied ? "Copied" : failed ? "Copy failed. Try again" : after.cut ? "Copy excerpt" : "Copy proposed text"}
				</button>
			)}
			{(before?.cut || after?.cut) && <p className="text-meta text-subtle">Excerpt only. Compare the full document above.</p>}
		</div>
	);
}

const VISIBLE = 6;

/** Spend the limited second line on the difference, not the shared prefix. */
function shortValues(a: string, b: string) {
	let start = 0,
		end = 0;
	while (start < a.length && a[start] === b[start]) start++;
	if (start && /[\uD800-\uDBFF]/.test(a[start - 1]!)) start--;
	while (end < Math.min(a.length, b.length) - start && a.at(-1 - end) === b.at(-1 - end)) end++;
	if (end && /[\uDC00-\uDFFF]/.test(a.at(-end)!)) end--;
	// Leave whole short words and numbers on each side of the arrow,
	// including shared endings such as “day” in Friday and Sunday.
	const word = /[\p{Script=Latin}\p{N}]/u;
	if (word.test(a[start] ?? "") || word.test(b[start] ?? "")) {
		const stop = Math.max(0, start - 12);
		while (start > stop && word.test(a[start - 1]!)) start--;
	}
	if (word.test(a.at(-1 - end) ?? "") || word.test(b.at(-1 - end) ?? "")) {
		const stop = Math.max(0, end - 12);
		while (end > stop && word.test(a.at(-end)!)) end--;
	}
	const compact = (s: string) => {
		if (s.length < 13) return s || "Empty";
		const from = start > 4 ? start : 0;
		const to = end > 4 ? s.length - end : s.length;
		return (from ? "…" : "") + (s.slice(from, to) || "∅") + (end > 4 ? "…" : "");
	};
	return [compact(a), compact(b)] as const;
}
type Comparison = NonNullable<ProposalPart["comparisons"]>[number];

function pairName(pair: Comparison, stale: boolean) {
	const source = stale ? pair.current : pair.before;
	const from = source ? source.text || "Empty" : stale && pair.missing ? "Deleted" : "Empty";
	return sanitize(pair.label + " · " + (stale ? "Now " : "") + from + " → " + (pair.after ? pair.after.text || "Empty" : "Deleted"));
}

/** One scroll area for the place, all its comparisons and the disclosure.
 * Scrolling over the last value must also bring Show less into view. */
function PlaceWords({ edit, children, detail }: { edit: ProposalEdit; children?: ReactNode; detail?: boolean }) {
	const [expanded, setExpanded] = useState(false);
	const part = edit.parts?.[0];
	const stale = edit.state === "outdated";
	const pairs = part?.comparisons;
	const more = pairs?.length ? pairs.some((pair) => canExpand(pair, stale)) : canExpand(edit, stale);
	return (
		<div
			data-place-detail={detail ? "" : undefined}
			data-place-comparison={detail && edit.anchor?.kind === "table.cell" ? "" : undefined}
			className="mt-1 max-h-52 overflow-y-auto overscroll-contain break-words"
		>
			{children}
			{part && pairs?.length ? (
				<>
					{stale && <p className="text-meta text-yellow">{edit.why ?? "This place changed."}</p>}
					{pairs.map((pair, i) => {
						const fieldLabel = sanitize(pair.label);
						return (
							<div key={i} data-place-comparison="" role="group" aria-label={pairName(pair, stale)}>
								<div className="truncate text-meta text-subtle" title={fieldLabel}>
									{fieldLabel}
								</div>
								<SuggestedWords
									field
									expanded={expanded}
									edit={{
										...pair,
										id: edit.id,
										revision: edit.revision,
										kind: !pair.after ? "deleted" : !pair.before ? "inserted" : "replaced",
										state: edit.state,
										parts: [part],
									}}
								/>
							</div>
						);
					})}
					{edit.formatting && <p className="text-meta text-subtle">Formatting changed</p>}
				</>
			) : (
				<SuggestedWords edit={edit} expanded={expanded} />
			)}
			{more && (
				<button
					type="button"
					className="mt-1 rounded-xs text-meta text-subtle hover:text-ink"
					aria-expanded={expanded}
					onClick={() => setExpanded(!expanded)}
				>
					{expanded ? "Show less" : "Show more"}
				</button>
			)}
		</div>
	);
}

function CompactPair({ pair, stale, named }: { pair: Comparison; stale: boolean; named: boolean }) {
	const source = stale ? pair.current : pair.before;
	const [from, to] = shortValues(source?.text ?? "", pair.after?.text ?? "");
	return (
		<span data-place-values="" className="flex items-center gap-1" aria-label={pairName(pair, stale)}>
			{named && <span className="truncate text-subtle">{sanitize(pair.label)}</span>}
			{stale && !named && <span className="shrink-0 text-yellow">Outdated</span>}
			<del className="min-w-0 truncate text-red">{stale && pair.missing ? "Deleted" : sanitize(from)}</del>
			<span className="shrink-0 text-subtle">→</span>
			<ins className="min-w-0 truncate rounded-xs bg-add px-0.5 text-on-add">
				{pair.after ? sanitize(to) : "Deleted"}
			</ins>
		</span>
	);
}

const placeVerb = (kind: ProposalEdit["kind"]) => (kind === "deleted" ? "Deletes" : kind === "inserted" ? "Adds" : "Edits");

function shortAction(part: ProposalPart) {
	if (part.anchor?.kind.startsWith("table.")) return placeVerb(part.kind);
	if (part.kind === "inserted") return "New";
	if (part.kind === "deleted") return "Deleted";
	const count = part.targets?.length || part.elements?.length || 0;
	if (count > 1) return count + " edits";
	return part.detail?.split(" · ")[0] === "position" ? "Moved" : "Edit";
}
type ChoicePart = ProposalPart & { keys?: string[] };
function groupedParts(all: ProposalPart[], expanded: Set<string>): ChoicePart[] {
	if (all.length <= VISIBLE) return all;
	const columns = new Map<string, ProposalPart[]>(),
		out: ChoicePart[] = [];
	for (const part of all) {
		if (part.anchor?.kind !== "table.cell") {
			out.push(part);
			continue;
		}
		const id = (part.anchor.data as { columnId: string }).columnId;
		const group = columns.get(id) ?? [];
		group.push(part);
		columns.set(id, group);
	}
	for (const [id, group] of columns) {
		if (group.length < 2) {
			out.push(...group);
			continue;
		}
		const first = group.find((p) => !p.why) ?? group[0]!;
		const outdated = group.filter((p) => p.why).length;
		const sameBefore = group.every((part) => part.before?.text === first.before?.text);
		const sameAfter = group.every((part) => part.after?.text === first.after?.text);
		const column = first.columnName ?? first.label.split(" · ")[0]!;
		const values = sameAfter ? (sameBefore ? (first.before?.text || "Empty") + " " : "") + "→ " + (first.after?.text || "Empty") : "";
		out.push({
			...first,
			key: "group:" + id,
			keys: group.map((p) => p.key),
			label: column + " · " + group.length + " rows" + (outdated ? " · " + outdated + " outdated" : values ? " · " + values : ""),
		});
		if (expanded.has(id)) out.push(...group);
	}
	return out;
}

interface FocusAfterDecision {
	revision: number;
	removed: string[];
	target?: string;
}

/** Keep the same few rows mounted while scrolling through a large script.
 * The next row inherits focus after a decision, including at the end. */
function PlaceList({
	edit,
	actions,
	onReveal,
	next,
}: {
	edit: ProposalEdit;
	actions: ProposalActions;
	onReveal(edit: ProposalEdit & ProposalPart): void;
	next: { current: FocusAfterDecision | undefined };
}) {
	const lines = useMemo(
		() => edit.parts!.reduce((n, p) => Math.max(n, p.kind === "replaced" ? (p.comparisons?.length ?? 0) : 0), 0),
		[edit.parts],
	);
	const ROW = lines
		? 24 + 20 * Math.min(3, lines)
		: edit.parts!.some((p) => p.anchor?.kind.startsWith("table.") || p.targets?.length)
			? 44
			: 28;
	const [expanded, expand] = useState(new Set<string>());
	const parts = useMemo(() => groupedParts(edit.parts!, expanded), [edit.parts, expanded]);
	const list = useRef<HTMLDivElement>(null);
	const [offset, setOffset] = useState(0);
	const first = Math.max(0, Math.min(parts.length - VISIBLE, offset) - 2);
	const navigation = actions.navigation;
	const revealed = useRef<typeof navigation>(undefined);
	useLayoutEffect(() => {
		if (navigation?.id !== edit.id || !navigation.key || navigation === revealed.current) return;
		const key = navigation.key;
		const parent = list.current;
		if (!parent) return;
		const index = parts.findIndex((part) => part.key === key);
		if (index < 0) {
			const group = parts.find((part) => part.keys?.includes(key));
			if (group) expand(new Set([...expanded, group.key.slice(6)]));
			return;
		}
		const row = parent.querySelector<HTMLElement>('[data-place-index="' + index + '"]');
		if (index * ROW < parent.scrollTop) parent.scrollTop = index * ROW;
		else if ((index + 1) * ROW > parent.scrollTop + parent.clientHeight) parent.scrollTop = (index + 1) * ROW - parent.clientHeight;
		setOffset(Math.floor(parent.scrollTop / ROW));
		if (row) revealed.current = navigation;
	}, [navigation, edit.id, parts, expanded, ROW, first]);
	// A column header can disappear, an entire group can be decided,
	// and the following row can be outside the virtual window. Follow
	// the next surviving place by identity, never by its old offset.
	useLayoutEffect(() => {
		const wanted = next.current;
		const parent = list.current;
		if (!wanted || !parent || edit.revision === wanted.revision || actions.busy) return;
		if (edit.parts!.some((p) => p.key === wanted.removed[0])) {
			next.current = undefined;
			return;
		}
		const index = parts.findIndex(
			(p) => p.key === wanted.target || (wanted.target && p.keys?.includes(wanted.target) && !expanded.has(p.key.slice(6))),
		);
		const target = index < 0 ? parts.length - 1 : index;
		const row = parent.querySelector<HTMLElement>('[data-place-index="' + target + '"]');
		if (!row) {
			parent.scrollTop = target * ROW;
			setOffset(Math.floor(parent.scrollTop / ROW));
			return;
		}
		next.current = undefined;
		if (document.activeElement !== document.body && !parent.closest("article")?.contains(document.activeElement)) return;
		row.querySelector("button")?.focus({ preventScroll: true });
		row.scrollIntoView({ block: "nearest" });
	}, [parts, edit, actions.busy, next, first, expanded, ROW]);
	return (
		<div
			ref={list}
			data-proposal-places=""
			onKeyDown={(event) => {
				const from = (event.target as Element).closest<HTMLElement>("[data-place-index]");
				if (!from || event.altKey || event.metaKey || event.ctrlKey) return;
				const i = Number(from.dataset.placeIndex);
				const index =
					event.key === "Home"
						? 0
						: event.key === "End"
							? parts.length - 1
							: event.key === "ArrowDown"
								? i + 1
								: event.key === "ArrowUp"
									? i - 1
									: event.key === "PageDown"
										? i + VISIBLE
										: event.key === "PageUp"
											? i - VISIBLE
											: undefined;
				if (index === undefined) return;
				event.preventDefault();
				const target = Math.min(parts.length - 1, Math.max(0, index));
				const parent = event.currentTarget;
				const button = (event.target as HTMLElement).closest("button")?.dataset.proposalAction;
				if (target * ROW < parent.scrollTop) parent.scrollTop = target * ROW;
				else if ((target + 1) * ROW > parent.scrollTop + parent.clientHeight) parent.scrollTop = (target + 1) * ROW - parent.clientHeight;
				setOffset(Math.floor(parent.scrollTop / ROW));
				requestAnimationFrame(() => {
					const row = parent.querySelector<HTMLElement>('[data-place-index="' + target + '"]');
					(row?.querySelector<HTMLButtonElement>('[data-proposal-action="' + button + '"]:enabled') ?? row?.querySelector("button"))?.focus(
						{ preventScroll: true },
					);
				});
			}}
			className="overflow-y-auto overscroll-contain"
			style={{ maxHeight: parts.length > 6 ? ROW * 5.5 : ROW * 6 }}
			onScroll={(e) => setOffset(Math.floor(e.currentTarget.scrollTop / ROW))}
			onPointerLeave={() => actions.highlight?.()}
			onBlur={(e) => {
				if (!e.currentTarget.contains(e.relatedTarget)) actions.highlight?.();
			}}
		>
			<div style={{ height: parts.length * ROW, paddingTop: first * ROW }}>
				{parts.slice(first, first + VISIBLE + 4).map((part, i) => {
					const index = first + i;
					const choice = [{ id: edit.id, revision: edit.revision, places: part.keys ?? [part.key] }];
					const label = sanitize(part.label);
					const pairs = part.kind === "replaced" ? part.comparisons : undefined;
					const where = !pairs?.length && part.targets?.length ? label.split(" · ")[0] + " · " + part.targets.join(", ") : label;
					const operation =
						part.why && !part.keys ? "Outdated" : part.keys ? (expanded.has(part.key.slice(6)) ? "Collapse" : "Expand") : shortAction(part);
					const cell = part.anchor?.kind === "table.cell" && !part.keys;
					const Chevron = operation === "Collapse" ? ChevronDown : ChevronRight;
					const detail = part.detail;
					const caption = cell
						? [pairName(part, !!part.why), part.why].filter(Boolean).join(" · ")
						: pairs?.length
							? [label, operation, ...pairs.map((p) => pairName(p, !!part.why)), part.why].filter(Boolean).join(" · ")
							: part.keys
								? operation + " " + label
								: [where, where !== label && label, !detail?.startsWith(operation) && operation, sanitize(detail), part.why]
										.filter(Boolean)
										.join(" · ");
					const name = part.anchor?.kind === "element" ? sanitize(part.anchor.label) : where;
					const values = cell ? [part] : pairs;
					return (
						<div
							key={part.key}
							role="group"
							aria-label={caption}
							title={caption}
							data-place-index={index}
							data-place-key={part.key}
							data-review-stop={(navigation?.id === edit.id && navigation.key === part.key) || undefined}
							style={{ height: ROW }}
							className={cn("flex items-center", actions.highlighted === part.key && "rounded-xs bg-yellow-soft")}
							onPointerEnter={() => actions.highlight?.(part.key)}
							onFocus={() => actions.highlight?.(part.key)}
							onClickCapture={(e) => {
								const button = (e.target as Element).closest("button")?.dataset.proposalAction;
								if (!button) return;
								const removed = part.keys ?? [part.key];
								const decided = new Set(removed);
								const after = parts.slice(index + 1).find((p) => !decided.has(p.key));
								const target = after?.keys?.[0] ?? after?.key;
								next.current = { revision: edit.revision, removed, ...(target && { target }) };
							}}
						>
							<button
								type="button"
								className="flex h-full min-w-0 flex-1 items-center gap-1 rounded-xs text-left text-meta hover:bg-hover focus-visible:-outline-offset-2"
								aria-label={caption}
								title={caption}
								aria-expanded={part.keys ? operation === "Collapse" : undefined}
								onClick={() => {
									if (!part.keys) return onReveal({ ...edit, ...part });
									const id = part.key.slice(6);
									const copy = new Set(expanded);
									if (copy.has(id)) copy.delete(id);
									else copy.add(id);
									expand(copy);
								}}
							>
								{values ? (
									<span className="min-w-0 flex-1 leading-5">
										<span data-place-name="" className="block truncate text-ink">
											{!cell && <span className={cn("mr-1", part.why ? "text-yellow" : "text-subtle")}>{operation}</span>}
											{name}
										</span>
										{values.slice(0, values.length > 3 ? 2 : 3).map((pair, i) => (
											<CompactPair key={i} pair={pair} stale={!!part.why} named={!cell} />
										))}
										{values.length > 3 && <span className="text-subtle">Show {values.length - 2} more</span>}
									</span>
								) : part.keys ? (
									<Chevron {...uiIcon(14)} className="shrink-0 text-subtle" />
								) : (
									<span
										className={cn(
											"shrink-0 whitespace-nowrap text-subtle",
											part.anchor?.kind.startsWith("table.") ? "min-w-14" : "min-w-11",
										)}
									>
										{operation}
									</span>
								)}
								{!values && <span className="min-w-0 flex-1 truncate text-ink">{name}</span>}
							</button>
							<DecisionButton action="reject" items={choice} actions={actions} label={"Reject " + label} compact>
								<X {...uiIcon(14)} />
							</DecisionButton>
							<DecisionButton action="accept" items={choice} actions={actions} disabled={!!part.why} label={"Accept " + label} compact>
								<Check {...uiIcon(14)} />
							</DecisionButton>
						</div>
					);
				})}
			</div>
		</div>
	);
}

export function ProposalCard({
	proposal,
	edit,
	actions,
	onReveal,
	onFocusLost,
	inline,
	look,
	summary,
	active = false,
	primary,
	primaryAll = false,
}: {
	proposal: Proposal;
	edit: ProposalEdit;
	actions: ProposalActions;
	onReveal: (edit: ProposalEdit) => void;
	onFocusLost?: (() => void) | undefined;
	inline?: boolean;
	look?: string | undefined;
	summary?: string | undefined;
	active?: boolean;
	primary: boolean;
	/** Bulk "Accept all N" fills only on explicit selection. */
	primaryAll?: boolean;
}) {
	const many = (edit.parts?.length ?? 0) > 1;
	const [opened, setOpened] = useState<string>();
	const cursor = actions.navigation?.id === edit.id ? actions.navigation.key : opened;
	// Hover highlights the row and its place on the canvas. Only explicit
	// navigation may change the preview while the pointer crosses the card.
	const example = many
		? (edit.parts?.find((p) => p.key === cursor) ??
			edit.parts?.find((p) => p.why) ??
			edit.parts?.find((p) => p.kind === "replaced" && p.before && p.after))
		: undefined;
	const stale = edit.state === "outdated";
	const card = useRef<HTMLElement>(null);
	const next = useRef<FocusAfterDecision | undefined>(undefined);
	useLayoutEffect(() => {
		const wanted = next.current;
		if (many || !wanted || edit.revision === wanted.revision || actions.busy) return;
		next.current = undefined;
		if (document.activeElement === document.body || card.current?.contains(document.activeElement)) {
			card.current?.querySelector<HTMLElement>("[data-single-place]")?.focus({ preventScroll: true });
		}
	}, [many, edit.revision, actions.busy]);
	useFocusLost(card, () => onFocusLost?.());
	const nameOf = useAuthorName();
	const name = nameOf(proposal.author);
	const target = edit.parts?.[0]?.comparisons?.length ? undefined : edit.parts?.[0]?.targets?.join(", ");
	const placeName = sanitize(edit.label) + (target ? " · " + target : "");
	const exampleName = example
		? sanitize(example.label) + (!example.comparisons?.length && example.targets?.length ? " · " + example.targets.join(", ") : "")
		: undefined;
	const updated = edit.revision > 1;
	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents: the author and place buttons have the same action.
		<article
			ref={card}
			onClick={(event) => {
				if ((event.target as Element).closest("button, textarea, a") || !window.getSelection()?.isCollapsed) return;
				onReveal(edit);
			}}
			className={cn("min-w-0 [border-left-style:dashed]", cardClass({ active }))}
			aria-description={inline ? readChange([edit]) : undefined}
			data-proposal={edit.id}
			data-revision={edit.revision}
			data-outdated={stale || undefined}
			aria-label={name + " · " + edit.label + " · revision " + edit.revision}
		>
			<div className="flex h-6 items-center gap-2" data-note-heading="">
				<button
					type="button"
					className="flex h-5 min-w-0 flex-1 items-center gap-2 rounded-xs text-left"
					onClick={() => onReveal(edit)}
					aria-label={`Show proposal by ${name} in document`}
				>
					<AuthorMark author={proposal.author} />
					<span className="min-w-0 truncate text-meta font-medium text-ink" data-author-name="" {...tip(name)}>
						{name}
					</span>
				</button>

				{many && <span className="text-meta text-subtle">{edit.parts!.length} places</span>}
				<Time at={proposal.updatedAt} />
			</div>
			<div className="mt-0.5">
				{many ? (
					<PlaceList
						edit={edit}
						actions={actions}
						next={next}
						onReveal={(piece) => {
							setOpened(piece.key);
							onReveal(piece);
						}}
					/>
				) : inline ? (
					<p className="line-clamp-2 text-ui leading-[22px] text-ink">
						{changeDescription([edit], summary, look)} <span className="text-meta text-subtle">· Proposed</span>
					</p>
				) : (
					<>
						<Waiting>{stale ? "out of date" : edit.parts ? placeVerb(edit.kind) + " · Proposed" : "proposed"}</Waiting>
						<PlaceWords key={edit.revision} edit={edit}>
							<button
								type="button"
								className="block w-full truncate rounded-xs text-left text-meta text-subtle hover:text-ink"
								data-single-place=""
								aria-label={
									edit.anchor?.kind === "table.cell"
										? pairName(edit, stale)
										: [sanitize(edit.label), target, ...(edit.parts?.[0]?.comparisons?.map((pair) => pairName(pair, stale)) ?? [])]
												.filter(Boolean)
												.join(" · ")
								}
								title={placeName}
								onClick={() => onReveal(edit)}
							>
								{placeName}
							</button>
						</PlaceWords>
					</>
				)}
				{updated && (
					<span aria-live="polite" className="text-meta font-medium text-subtle">
						Updated · revision {edit.revision}
					</span>
				)}
				{example &&
					(example.why || example.key === cursor || (!example.anchor?.kind.startsWith("table.") && (example.before || example.after))) && (
						<PlaceWords
							detail
							key={example.key}
							edit={{ ...example, id: edit.id, revision: edit.revision, state: example.why ? "outdated" : "open", parts: [example] }}
						>
							<div className="truncate text-meta font-medium" title={exampleName} data-detail-place="">
								{exampleName}
							</div>
						</PlaceWords>
					)}
				{actions.details?.(proposal, edit)}
				<div className="mt-1.5 -ml-1 flex flex-wrap items-center gap-1">
					<button
						type="button"
						className="mr-auto inline-flex h-6 items-center gap-1 rounded-xs px-1 text-meta ws-ghost"
						onClick={() => actions.ask(proposal, edit, stale)}
						aria-label={stale ? `Ask ${name} to update this proposal` : `Ask ${name} about this proposal`}
						data-ask-proposal=""
					>
						{stale ? <RotateCw {...uiIcon(14)} /> : <MessageCircle {...uiIcon(14)} />}
						{stale ? "Ask to update" : "Ask"}
					</button>
					<DecisionButton action="reject" items={[edit]} actions={actions} tight={many}>
						{many ? "Reject all " + edit.parts!.length : "Reject"}
					</DecisionButton>
					{!stale && (
						<DecisionButton action="accept" items={[edit]} actions={actions} primary={many ? primaryAll : primary} tight={many}>
							<Check {...uiIcon(14)} />
							{many ? "Accept all " + edit.parts!.length : "Accept"}
						</DecisionButton>
					)}
				</div>
			</div>
		</article>
	);
}

function GroupActions({ items, actions, who }: { items: ProposalEdit[]; actions: ProposalActions; who: string }) {
	const hasOpen = items.some((e) => e.state === "open");
	const pics = hasOpen ? (actions.picturesFor?.(items) ?? []) : [];
	return (
		<div className="flex flex-col items-end gap-0.5">
			<div className="flex flex-wrap items-center justify-end gap-1">
				<DecisionButton action="reject" items={items} actions={actions} label={"Reject all " + who}>
					Reject all
				</DecisionButton>
				<DecisionButton
					action="accept"
					items={items}
					actions={actions}
					disabled={!hasOpen}
					label={"Accept all " + who}
				>
					Accept all
				</DecisionButton>
			</div>
			{pics.length > 0 && (
				<div className="text-right text-meta text-subtle" data-accept-all-pictures="">
					{pics.map((pic) => (
						<p key={pic.path} className="break-all">
							{pictureNoticeLine(pic)}
						</p>
					))}
				</div>
			)}
		</div>
	);
}

export function ProposalList({
	groups,
	actions,
	onReveal,
	primary,
}: {
	groups: readonly Proposal[];
	actions: ProposalActions;
	onReveal: (edit: ProposalEdit) => void;
	primary: boolean;
}) {
	const nameOf = useAuthorName();
	const edits = groups.flatMap((group) => group.edits);
	const first = edits.find((edit) => edit.state === "open");
	if (!edits.length) return null;
	return (
		<div data-proposal-list="" className="flex flex-col gap-2 px-2 pt-2">
			{groups.length > 1 && (
				<div className="flex flex-wrap items-center justify-between gap-1 border-b border-line py-2">
					<span className="text-meta font-medium text-subtle">{edits.length} proposals</span>
					<GroupActions items={edits} actions={actions} who="proposals" />
				</div>
			)}
			{groups.map((group) => {
				const groupAuthor = nameOf(group.author);
				return (
					<section key={group.id} aria-label={"Proposals by " + groupAuthor} className="flex flex-col gap-1">
						{group.edits.length > 1 && (
							<div className="flex flex-wrap items-center justify-between">
								<span className="truncate text-meta font-medium text-subtle" data-author-name="" {...tip(groupAuthor)}>
									{groupAuthor} · {group.edits.length}
								</span>
								<GroupActions items={group.edits} actions={actions} who={"by " + groupAuthor} />
							</div>
						)}
						<div className="flex flex-col gap-2">
							{group.edits.map((edit) => (
								<ProposalCard
									key={edit.id}
									proposal={group}
									edit={edit}
									actions={actions}
									primary={primary && edit === first}
									onReveal={onReveal}
								/>
							))}
						</div>
					</section>
				);
			})}
		</div>
	);
}
