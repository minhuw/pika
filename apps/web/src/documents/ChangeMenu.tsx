/** The count goes to the next waiting place. The arrow acts on the
 * changes and proposal revisions that were visible when the menu opened. */
import type { AgentChange, Author, DocAnchor, DocumentSession, Proposal, ProposalEdit } from "@pika/documents";
import { Check, ChevronDown, PenLine, Undo2, X } from "lucide-react";
import { type Ref, useMemo, useState } from "react";
import { uiIcon } from "../components/icons";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { Pressable } from "../components/ui/pressable";
import { tip } from "../nodes/chrome/Tooltips";
import { type CopyPicture, pictureNoticeLine } from "../nodes/ReviewCopies";
import { pendingDecision } from "./changeDescription";
import { errorText, type Placed, usePlaced } from "./hooks";
import type { DocumentMode, ModeHandle } from "./mode";
import { useAuthorName } from "./parts";
import { CHANGED_STAYS, keptNothing } from "./revertedText";
import type { ReviewState } from "./useReview";

export type WaitingChange = { id: string } & (
	| { change: AgentChange; group?: readonly AgentChange[] }
	| { proposal: Proposal; edit: ProposalEdit }
);
export type ChangePlace = WaitingChange & { order: number; inline: boolean; look?: string; awaitingLayout: boolean; anchor?: DocAnchor };

/** Groups pending Direct changes that share `groupId` (from one multi-place edit/script) into one card with per-place actions. */
function groupDirectChanges(changes: readonly AgentChange[]): WaitingChange[] {
	const out: WaitingChange[] = [];
	const byGroup = new Map<string, AgentChange[]>();
	for (const change of changes) {
		if (!change.groupId) continue;
		const list = byGroup.get(change.groupId) ?? [];
		list.push(change);
		byGroup.set(change.groupId, list);
	}
	const emitted = new Set<string>();
	for (const change of changes) {
		const gid = change.groupId;
		if (gid && (byGroup.get(gid)?.length ?? 0) > 1) {
			if (emitted.has(gid)) continue;
			emitted.add(gid);
			const group = byGroup.get(gid)!;
			out.push({ id: gid, change: group[0]!, group });
		} else {
			out.push({ id: change.id, change });
		}
	}
	return out;
}

/** One stop per decision, even if it affected several passages. Use the first
 * surviving place. A missing place still gets a stop and a card. */
export function useWaiting(
	session: DocumentSession,
	mode: DocumentMode,
	changes: readonly AgentChange[],
	groups: readonly Proposal[],
	view: ModeHandle | undefined,
	revision: number,
) {
	const waiting = useMemo<WaitingChange[]>(
		() => [
			...groupDirectChanges(changes),
			...groups.flatMap((proposal) => proposal.edits.map((edit) => ({ id: edit.id, proposal, edit }))),
		],
		[changes, groups],
	);
	const anchors = useMemo(
		() =>
			waiting.flatMap((entry) => {
				const list =
					"change" in entry
						? entry.group
							? entry.group.flatMap((c) => c.anchors)
							: entry.change.anchors
						: entry.edit.anchor
							? [entry.edit.anchor]
							: [];
				return list.map((anchor, i) => ({ id: entry.id + ":" + i, entry, anchor }));
			}),
		[waiting],
	);
	const placed = usePlaced(session, mode, anchors);
	return useMemo(() => orderChanges(waiting, placed, view, revision), [waiting, placed, view, revision]);
}
function orderChanges(
	waiting: readonly WaitingChange[],
	placed: readonly Placed<{ entry: WaitingChange; anchor: DocAnchor }>[],
	view: ModeHandle | undefined,
	_revision: number,
): ChangePlace[] {
	const byId = new Map<string, { order: number; anchor: DocAnchor }>();
	for (const { item, place, order } of placed) {
		if (place?.state === "detached" || byId.has(item.entry.id)) continue;
		// The same element may now be on another slide. Keep its original
		// quotation but name the place the owner will actually jump to.
		const anchor = place && place.label !== item.anchor.label ? { ...item.anchor, label: place.label } : item.anchor;
		byId.set(item.entry.id, { anchor, order });
	}
	const locations = view?.changePlaces?.();
	return waiting
		.map((entry) => {
			const first = byId.get(entry.id);
			const drawnList =
				"change" in entry && entry.group
					? entry.group.map((c) => locations?.get(c.id)).filter((d): d is NonNullable<typeof d> => d !== undefined)
					: locations?.get(entry.id)
						? [locations.get(entry.id)!]
						: [];
			const drawn = drawnList.reduce<(typeof drawnList)[number] | undefined>(
				(best, cur) => (!best || cur.order < best.order ? cur : best),
				undefined,
			);
			const stale = "edit" in entry && entry.edit.state !== "open";
			// Do not mount hundreds of temporary fallback cards before the editor
			// finishes its first layout, or while a composition defers it.
			const awaitingLayout = !view || (!!locations && !drawn && !stale);
			const inline = drawnList.some((d) => d.inline) && !stale;
			return {
				...entry,
				inline,
				...(drawn?.look && { look: drawn.look }),
				awaitingLayout,
				order: drawn && drawn.order !== Number.MAX_VALUE ? drawn.order : (first?.order ?? Number.MAX_VALUE),
				...(first && { anchor: first.anchor }),
			};
		})
		.sort((a, b) => a.order - b.order);
}

type Props = {
	nextRef: Ref<HTMLButtonElement>;
	session: DocumentSession;
	items: readonly WaitingChange[];
	/** Currently active change/proposal id, shown as "3 of 9" on the Next change button. */
	activeId?: string | null;
	disabled: boolean;
	/** The bar is very narrow: the number alone, and the words in the label and the tip. */
	brief: boolean;
	review: Pick<ReviewState, "busy" | "decide">;
	picturesFor?: (items: readonly ProposalEdit[]) => readonly CopyPicture[];
	onlyChanged?: boolean;
	setOnlyChanged?: (next: boolean) => void;
	onNext: () => void;
	notify: (message: string, tone: "info" | "error") => void;
};

function byAgent(items: readonly WaitingChange[]) {
	const groups = new Map<string, { author: Author; items: WaitingChange[] }>();
	for (const item of items) {
		const author = "change" in item ? item.change.author : item.proposal.author;
		const agent = author.kind === "agent" ? author.agent : undefined;
		const key = agent?.conversationId
			? "conversation:" + agent.conversationId
			: JSON.stringify([agent?.nodeId, agent?.agentId ?? agent?.sessionId]);
		const group = groups.get(key) ?? { author, items: [] };
		group.items.push(item);
		groups.set(key, group);
	}
	return groups;
}

type Command = "accept" | "reject" | "keep" | "revert";
function countOf(list: readonly WaitingChange[]) {
	return list.reduce((n, item) => {
		if ("edit" in item) return n + (item.edit.parts?.length ?? 1);
		if (item.group) return n + item.group.length;
		const pendingPlaces = item.change.places?.filter((p) => p.status === "pending").length ?? 0;
		return n + (pendingPlaces > 1 ? pendingPlaces : 1);
	}, 0);
}
function Choices({
	items,
	run,
	picturesFor,
}: {
	items: readonly WaitingChange[];
	run: (action: Command, items: readonly WaitingChange[]) => void;
	picturesFor?: (items: readonly ProposalEdit[]) => readonly CopyPicture[];
}) {
	const proposed = items.filter((i) => "edit" in i);
	const applied = items.filter((i) => "change" in i);
	const revertible = applied.flatMap((i) => {
		const list = (i.group ?? [i.change]).filter((c) => c.revertible);
		return list.length ? [{ id: i.id, change: list[0]!, ...(list.length > 1 ? { group: list } : {}) }] : [];
	});
	const acceptPictures = picturesFor?.(proposed.map((i) => i.edit)) ?? [];
	const choice = (action: Command, label: string, Icon: typeof Check, list: readonly WaitingChange[]) =>
		list.length > 0 && (
			<DropdownMenuItem data-change-action={action} onClick={() => run(action, list)}>
				<DropdownMenuIcon>
					<Icon {...uiIcon()} />
				</DropdownMenuIcon>
				{label}
				<span className="ml-auto pl-4 text-meta text-subtle tnum">{countOf(list)}</span>
			</DropdownMenuItem>
		);
	return (
		<>
			{proposed.some((i) => i.edit.state === "open") &&
				(acceptPictures.length > 0 ? (
					<DropdownMenuItem
						data-change-action="accept"
						className="h-auto flex-col items-stretch gap-0.5 py-1.5 whitespace-normal"
						onClick={() => run("accept", proposed)}
					>
						<span className="flex w-full items-center gap-2 whitespace-nowrap">
							<DropdownMenuIcon>
								<Check {...uiIcon()} />
							</DropdownMenuIcon>
							Accept all
							<span className="ml-auto pl-4 text-meta text-subtle tnum">{countOf(proposed)}</span>
						</span>
						<span className="flex flex-col gap-0.5 pl-6 text-meta text-subtle" data-accept-all-pictures="">
							{acceptPictures.map((pic) => (
								<span key={pic.path} className="break-all">
									{pictureNoticeLine(pic)}
								</span>
							))}
						</span>
					</DropdownMenuItem>
				) : (
					choice("accept", "Accept all", Check, proposed)
				))}
			{choice("reject", "Reject all", X, proposed)}
			{choice("keep", "Keep all", Check, applied)}
			{choice("revert", "Revert all", Undo2, revertible)}
		</>
	);
}

export function ChangeMenu({
	brief,
	onlyChanged,
	setOnlyChanged,
	session,
	items,
	activeId,
	disabled,
	review,
	picturesFor,
	onNext,
	notify,
	nextRef,
}: Props) {
	const nameOf = useAuthorName();
	const [snapshot, setSnapshot] = useState<readonly WaitingChange[]>();
	const [reverting, setReverting] = useState(false);
	if (!items.length) return null;
	const count = countOf(items);
	const activeIndex = activeId ? items.findIndex((item) => item.id === activeId) : -1;
	const position = activeIndex >= 0 ? `${countOf(items.slice(0, activeIndex)) + 1} of ${count}` : undefined;
	const proposing = items.every((i) => "edit" in i);
	const words = count + (proposing ? (count === 1 ? " proposal" : " proposals") : count === 1 ? " change" : " changes");
	// Keep the original choice of revisions, but drop decisions which
	// stopped waiting while the menu was open. Do not add late arrivals.
	const pendingIds = new Set(items.map((item) => item.id));
	const offered = snapshot?.filter((item) => "edit" in item || pendingIds.has(item.id));
	const agents = offered && byAgent(offered);
	const run = async (action: Command, selection: readonly WaitingChange[]) => {
		if (disabled || reverting || review.busy) return;
		if (action === "accept" || action === "reject") {
			await review.decide(
				action,
				selection.flatMap((i) => ("edit" in i ? [i.edit] : [])),
			);
			return;
		}
		// A note another window has already kept must not be reverted.
		const pending = new Set(
			session.changes
				.get()
				.filter(pendingDecision)
				.map((c) => c.id),
		);
		const changes = selection.flatMap((i) => ("change" in i ? (i.group ?? [i.change]).filter((c) => pending.has(c.id)) : []));
		if (action === "keep") {
			for (const c of changes) session.keepChange(c.id);
			return;
		}
		setReverting(true);
		try {
			let count = 0;
			// Not how much: a cell that two changes left would count twice.
			let left = false;
			const failures = new Set<string>();
			for (const c of changes.reverse().sort((a, b) => b.createdAt - a.createdAt)) {
				if (!session.changes.get().some((current) => current.id === c.id && pendingDecision(current))) continue;
				const result = await session.revertChange(c.id);
				if (result.ok) {
					count++;
					left ||= !result.kept || !keptNothing(result.kept);
				} else failures.add(result.detail);
			}
			notify(
				"Reverted " + count + "." + (failures.size ? " " + [...failures][0] : session.table && left ? " " + CHANGED_STAYS : ""),
				failures.size ? "error" : "info",
			);
		} catch (error) {
			notify(errorText(error), "error");
		} finally {
			setReverting(false);
		}
	};
	return (
		<div
			className="inline-flex h-7 shrink-0 items-center rounded-sm bg-yellow-soft text-meta font-medium text-yellow tnum"
			data-document-change-count={count}
		>
			<Pressable
				type="button"
				className="h-7 rounded-sm pr-1 pl-2 whitespace-nowrap hover:bg-hover"
				onClick={onNext}
				{...tip((position ? position + " · " : brief ? words + " waiting. " : "") + "Next change · Alt+↓ or Alt+↑ from a change")}
				aria-label={"Next change, " + (position ?? (brief ? words : count)) + " waiting"}
				data-next-change=""
				ref={nextRef}
			>
				{brief && <PenLine {...uiIcon(14)} />}
				{position ?? (brief ? count : words)}
			</Pressable>
			{!disabled && (
				<DropdownMenu onOpenChange={(open) => setSnapshot(open ? items : undefined)}>
					<DropdownMenuTrigger
						type="button"
						aria-label="Decide changes"
						data-change-menu=""
						{...tip("Decide changes")}
						disabled={reverting || review.busy}
						className="inline-flex size-7 items-center justify-center rounded-sm hover:bg-hover"
					>
						<ChevronDown {...uiIcon(14)} />
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end">
						{setOnlyChanged && (
							<>
								<DropdownMenuItem data-review-filter="" onClick={() => setOnlyChanged(!onlyChanged)}>
									<DropdownMenuIcon>{onlyChanged && <Check {...uiIcon()} />}</DropdownMenuIcon>Show only changed rows
								</DropdownMenuItem>
								<DropdownMenuSeparator />
							</>
						)}
						{offered && <Choices items={offered} run={run} picturesFor={picturesFor} />}
						{agents && agents.size > 1 && (
							<>
								<DropdownMenuSeparator />
								{[...agents].map(([id, who]) => {
									const whoName = nameOf(who.author);
									return (
										<DropdownMenuSub key={id}>
											<DropdownMenuSubTrigger data-change-author="">
												<span className="truncate" {...tip(whoName)}>
													{whoName}
												</span>
												<span className="text-meta text-subtle tnum">{countOf(who.items)}</span>
											</DropdownMenuSubTrigger>
											<DropdownMenuSubContent>
												<Choices items={who.items} run={run} picturesFor={picturesFor} />
											</DropdownMenuSubContent>
										</DropdownMenuSub>
									);
								})}
							</>
						)}
					</DropdownMenuContent>
				</DropdownMenu>
			)}
		</div>
	);
}
