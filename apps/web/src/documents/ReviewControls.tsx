import { type AgentChange, type AgentWrites, type DocumentSession, decisionExcerpt, type ProposalEdit } from "@pika/documents";
import { Check, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { uiIcon } from "../components/icons";
import { Button, IconButton } from "../components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../components/ui/dropdown-menu";
import { Popover, PopoverContent } from "../components/ui/popover";
import { SegmentedControl, SegmentedControlItem } from "../components/ui/segmented-control";
import { useCopyFeedback } from "../lib/clipboard";
import { tip } from "../nodes/chrome/Tooltips";
import { sanitize } from "../nodes/contract";
import { replacedByOwner } from "./changeDescription";
import { DraftCommentField, postQuestion } from "./DraftNote";
import type { DraftBook } from "./drafts";
import { useAuthorName } from "./parts";
import { CLOSED } from "./SelectionActions";
import type { CloudQuestion } from "./useProposalQuestion";
import type { ReviewState } from "./useReview";

const views = ["Current", "Proposed"] as const;

export function AgentWritesMenu({
	mode,
	review,
	disabled,
	unavailable,
	localFile,
	onShow,
}: {
	mode: AgentWrites;
	review: Pick<ReviewState, "count" | "busy" | "setMode"> & { preview: unknown };
	unavailable?: string | undefined;
	localFile?: boolean;
	disabled: boolean;
	onShow?: ((show: boolean) => void) | undefined;
}) {
	const shown = review.preview ? "Proposed" : "Current";
	const label = (mode === "review" ? "Review" : "Direct") + (onShow && review.preview ? " · Proposed" : "");
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				aria-label={"Agent edits: " + label}
				data-proposed-preview={onShow && review.preview ? "" : undefined}
				{...tip(mode === "review" ? "Agents propose edits for your approval" : "Agents edit the document directly")}
				data-agent-writes={mode}
				disabled={!unavailable && !onShow && (disabled || review.busy)}
				render={<Button type="button" variant="ghost" size="sm" className="shrink-0 whitespace-nowrap" />}
			>
				{label}
				<ChevronDown {...uiIcon(14)} />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-64">
				<div className="px-2 pt-1 pb-1.5 text-meta font-medium text-subtle">Agent edits</div>
				{unavailable && <p className="px-2 pb-1 text-meta text-muted">{sanitize(unavailable)}</p>}
				{(["direct", "review"] as const).map((choice) => (
					<DropdownMenuItem
						key={choice}
						data-set-writes={choice}
						className="h-auto min-h-7 py-1.5"
						disabled={disabled || review.busy || !!unavailable}
						onClick={() => {
							if (choice !== mode) review.setMode(choice);
						}}
					>
						<span className="flex-1 whitespace-normal">
							<span className="block font-medium">{choice === "direct" ? "Direct" : "Review"}</span>
							<span className="text-meta text-subtle">
								{choice === "direct"
									? "Agents edit the document right away."
									: localFile
										? "You decide before an edit goes in. Shell commands can still change the file."
										: "You decide before an edit goes in."}
							</span>
						</span>
						{mode === choice && <Check {...uiIcon(14)} />}
					</DropdownMenuItem>
				))}
				{onShow && (
					<>
						<div className="px-2 pt-2 pb-1 text-meta font-medium text-subtle">Show</div>
						{views.map((name) => (
							<DropdownMenuItem
								key={name}
								role="menuitemradio"
								aria-checked={shown === name}
								disabled={!review.count && name === "Proposed"}
								data-compare-view={name}
								onClick={() => onShow(name === "Proposed")}
							>
								<span className="flex-1">{name}</span>
								{shown === name && <Check {...uiIcon(14)} />}
							</DropdownMenuItem>
						))}
					</>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export function CompareViews({ review, onShow }: { review: { count: number; preview: unknown }; onShow: (show: boolean) => void }) {
	return (
		<SegmentedControl
			label="Show document"
			data-proposed-preview={review.preview ? "" : undefined}
			value={review.preview ? "Proposed" : "Current"}
			onChange={(next) => onShow(next === "Proposed")}
			size="sm"
			variant="quiet"
		>
			{views.map((name) => (
				<SegmentedControlItem key={name} value={name} disabled={!review.count && name === "Proposed"} data-compare-view={name}>
					{name}
				</SegmentedControlItem>
			))}
		</SegmentedControl>
	);
}

export function RecentDecisions({
	review,
	changes,
	disabled,
}: {
	review: ReviewState;
	changes: readonly AgentChange[];
	disabled: boolean;
}) {
	const nameOf = useAuthorName();
	const items = [
		...review.entries
			.filter(({ edit }) => edit.status === "rejected")
			.map(({ edit }) => ({
				id: edit.id,
				at: edit.updatedAt,
				label: edit.decisionSummary ?? "Rejected · " + edit.place.label,
				undo: () => review.reopen(edit),
			})),
		...changes
			.filter(replacedByOwner)
			.map((c) => ({ id: c.id, at: c.createdAt, label: "Replaced by you · " + c.summary, undo: undefined })),
		...changes
			.filter((c) => c.accepted && c.status === "kept" && c.revertible)
			.map((c) => ({
				id: c.id,
				at: c.createdAt,
				label: c.summary.startsWith("Accepted ") ? c.summary : "Accepted · " + c.summary,
				undo: () => review.undo(c.id),
			})),
		...changes
			.filter((c) => !c.accepted && c.status !== "reverted" && !replacedByOwner(c) && c.revertible)
			.map((c) => ({
				id: c.id,
				at: c.createdAt,
				label: `${nameOf(c.author)} · ${c.summary}`,
				undo: () => review.undo(c.id, true),
			})),
	].sort((a, b) => b.at - a.at);
	return <DecisionList items={items} disabled={disabled || review.busy} />;
}

function RejectedText({ side, text }: { side: "Before" | "Proposed"; text: string }) {
	const { copy, copied, failed } = useCopyFeedback();
	return (
		<div className="min-w-0 py-1">
			<div className="flex items-center gap-1 text-subtle">
				{side}
				{text && (
					<Button type="button" variant="ghost" size="sm" aria-label={"Copy " + side.toLowerCase()} onClick={() => void copy(text)}>
						{failed ? "Copy failed" : copied ? "Copied" : "Copy"}
					</Button>
				)}
			</div>
			<p className="whitespace-pre-wrap break-words">{text || "Empty"}</p>
		</div>
	);
}

interface DecisionItem {
	id: string;
	label: string;
	undo: (() => void) | undefined;
	rejected?: { before: string; after: string }[];
}
export function VersionStepper({
	olderDisabled,
	newerDisabled,
	onOlder,
	onNewer,
	children,
}: {
	olderDisabled: boolean;
	newerDisabled: boolean;
	onOlder: () => void;
	onNewer: () => void;
	children: ReactNode;
}) {
	return (
		<span className="flex min-w-0 flex-1 items-center gap-0.5" data-version-stepper="">
			<IconButton
				type="button"
				size="icon-sm"
				variant="ghost"
				label="Older version"
				{...tip("Older version")}
				disabled={olderDisabled}
				onClick={onOlder}
				data-version-older=""
			>
				<ChevronLeft {...uiIcon()} />
			</IconButton>
			{children}
			<IconButton
				type="button"
				size="icon-sm"
				variant="ghost"
				label="Newer version"
				{...tip("Newer version")}
				disabled={newerDisabled}
				onClick={onNewer}
				data-version-newer=""
			>
				<ChevronRight {...uiIcon()} />
			</IconButton>
		</span>
	);
}

export function DecisionList({ items, disabled }: { items: readonly DecisionItem[]; disabled: boolean }) {
	const [limit, setLimit] = useState(3);
	if (!items.length) return null;
	const remaining = items.length - limit;
	return (
		<section className="px-3 pt-2 pb-2" data-recent-decisions="">
			<h3 className="mb-1 text-meta font-medium text-subtle">Recent decisions</h3>
			{items.slice(0, limit).map((item) => (
				<div key={item.id} className="flex flex-wrap items-center gap-2 py-1 text-meta">
					<span className="min-w-0 flex-1 break-words" role="group" title={sanitize(item.label)} aria-label={sanitize(item.label)}>
						{decisionExcerpt(sanitize(item.label), 150)}
					</span>
					{item.undo && (
						<Button
							type="button"
							variant="ghost"
							size="sm"
							disabled={disabled}
							className="h-6 text-meta"
							aria-label={"Undo " + sanitize(item.label)}
							onClick={item.undo}
						>
							Undo
						</Button>
					)}
					{item.rejected && (
						<details className="min-w-0 basis-full">
							<summary className="cursor-pointer text-subtle">Rejected text</summary>
							{item.rejected.map((pair, index) => (
								<div key={index} className="border-t border-menu-line">
									<RejectedText side="Before" text={pair.before} />
									<RejectedText side="Proposed" text={pair.after} />
								</div>
							))}
						</details>
					)}
				</div>
			))}
			{remaining > 0 && (
				<Button type="button" size="sm" variant="ghost" className="px-1.5 text-meta" onClick={() => setLimit(items.length)} data-show-more-decisions="">
					Show {remaining} more
				</Button>
			)}
		</section>
	);
}

export function CloudAsk({
	drafts,
	session,
	question,
	readOnly,
	onClose,
	notify,
}: {
	drafts: DraftBook;
	session: DocumentSession;
	question: CloudQuestion;
	/** The document was closed by the server meanwhile: what was written stays to be copied. */
	readOnly: boolean;
	onClose: () => void;
	notify: (msg: string, tone: "info" | "error") => void;
}) {
	const nameOf = useAuthorName();
	const { agent, edit, prompt } = question;
	const name = nameOf({ kind: "agent", agent });
	const anchor: ProposalEdit["anchor"] = edit.anchor ?? {
		kind: "proposal",
		label: edit.label,
		quote: edit.after?.text.slice(0, 200) ?? "",
		data: { id: edit.id },
	};
	const anchorRef = useRef<HTMLSpanElement>(null);
	return (
		<>
			<span ref={anchorRef} aria-hidden="true" className="pointer-events-none absolute top-3 right-3 z-30 size-0" />
			<Popover open modal={false} onOpenChange={(next) => !next && onClose()}>
				<PopoverContent
					anchor={anchorRef}
					side="bottom"
					align="end"
					sideOffset={0}
					finalFocus={false}
					className="surface-popover w-[min(288px,calc(100vw-24px))] p-3"
					data-cloud-ask=""
				>
					<p className="mb-1 truncate text-meta text-subtle">
						Comment for {name} · {sanitize(edit.label)}
					</p>
					<DraftCommentField
						drafts={drafts}
						target={{ kind: "ask", proposalId: edit.id, agent, anchor, prefilled: prompt }}
						label={"Ask " + name}
						placeholder="Ask about this proposal…"
						autoFocus
						submitLabel="Send comment"
						{...(readOnly ? CLOSED : {})}
						onPost={(draft, write) => {
							postQuestion(session, draft, notify, write);
							onClose();
						}}
						onCancel={onClose}
					/>
				</PopoverContent>
			</Popover>
		</>
	);
}
