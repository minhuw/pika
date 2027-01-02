/**
 * What waits for the owner in Bot Home: rows of one line, of which one at a time opens and holds the text and the
 * buttons. Each kind offers only what the server really does with it, so `bot_need` has no `Approve`: nothing would run.
 */
import {
	Bell,
	Bookmark,
	Check,
	CircleAlert,
	CircleQuestionMark,
	ExternalLink,
	FileText,
	GitBranch,
	type LucideIcon,
	Play,
	ShieldAlert,
	TriangleAlert,
	X,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { uiIcon } from "../../../components/icons";
import { Button, IconButton } from "../../../components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../../components/ui/collapsible";
import { Input } from "../../../components/ui/input";
import { StatusLabel } from "../../../components/ui/status";
import { cn } from "../../../components/ui/utils";
import type { CloudBotAutomation } from "../../../lib/api";
import type { NodeView } from "../../client";
import { type AttentionResolveAction, type AttentionResolveRequest, sanitize } from "../../contract";
import { isLostApprovalState, lostApprovalStateLabel } from "../../useAttention";
import { AttentionQuestion } from "../AttentionQuestion";
import {
	type BotNeedItem,
	type NeedResolvePayload,
	needTitle,
	runnableFailureAutomation,
	scheduledFailureAutomationId,
} from "./botActivity";
import { errorText, formatTimeAgo, isSafeHttpUrl, needKindLabel } from "./types";

type NeedMode = "approval" | "question" | "need" | "memory" | "document" | "schedule" | "failure" | "notice";

function needMode(need: BotNeedItem): NeedMode {
	switch (need.kind) {
		case "host_approval":
			return "approval";
		case "bot_question":
		case "agent_question":
			return "question";
		case "bot_memory_proposal":
			return "memory";
		case "doc_proposal":
			return "document";
		case "bot_failure":
			return scheduledFailureAutomationId(need) ? "schedule" : "failure";
		case "bot_need":
		// Kinds of Bot v1. Their records take a note, and none of them runs anything.
		case "approval":
		case "proposal":
		case "suggestion":
		case "question":
			return "need";
		default:
			return "notice";
	}
}

const NEED_ICON: Readonly<Record<NeedMode, { icon: LucideIcon; tone: string }>> = {
	approval: { icon: ShieldAlert, tone: "text-yellow-glyph" },
	question: { icon: CircleQuestionMark, tone: "text-yellow-glyph" },
	need: { icon: CircleAlert, tone: "text-yellow-glyph" },
	memory: { icon: Bookmark, tone: "text-yellow-glyph" },
	document: { icon: FileText, tone: "text-yellow-glyph" },
	schedule: { icon: TriangleAlert, tone: "text-red-glyph" },
	failure: { icon: TriangleAlert, tone: "text-red-glyph" },
	notice: { icon: Bell, tone: "text-yellow-glyph" },
};

/** Only what closes a report may stand in a closed row. A decision needs the text first. */
const hasQuickAction = (mode: NeedMode): boolean => mode === "schedule" || mode === "failure" || mode === "notice";

const metaText = (metadata: Record<string, unknown>, key: string): string | undefined => {
	const value = metadata[key];
	return typeof value === "string" ? sanitize(value).trim() || undefined : undefined;
};

/** A link that a Bot reported, with the host it really leads to. */
function safeLink(value: unknown): { href: string; host: string } | undefined {
	if (!isSafeHttpUrl(value)) return undefined;
	try {
		const url = new URL(value.trim());
		return { href: url.href, host: url.host };
	} catch {
		return undefined;
	}
}

const CHIP = "max-w-full rounded-xs bg-soft-hover px-1.5 py-0.5 font-mono text-meta text-ink [overflow-wrap:anywhere]";
const ACTION = "max-sm:h-11 max-sm:px-3";

export interface BotNeedRowProps {
	need: BotNeedItem;
	title: string;
	now: number;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	draft: string;
	onDraftChange: (text: string) => void;
	busy: boolean;
	error?: string | undefined;
	/** Missing when it cannot run by hand: it is gone or a `look_around`, the Bot is paused, or the run has already started. */
	onRunAgain?: (() => void) | undefined;
	onAct: (action: AttentionResolveAction, payload?: NeedResolvePayload) => void;
	onResolveQuestion?: ((itemId: string, req: AttentionResolveRequest) => Promise<void>) | undefined;
	onForget?: ((itemId: string) => void) | undefined;
	onOpenConversation: (convId: string) => void;
	onOpenDocument?: ((docId: string) => void) | undefined;
	onOpenAgent?: ((nodeId: string, agentId: string) => void) | undefined;
	nodes?: readonly NodeView[] | undefined;
	triggerRef: (element: HTMLElement | null) => void;
}

export function BotNeedRow({
	need,
	title,
	now,
	open,
	onOpenChange,
	draft,
	onDraftChange,
	busy,
	error,
	onRunAgain,
	onAct,
	onResolveQuestion,
	onForget,
	onOpenConversation,
	onOpenDocument,
	onOpenAgent,
	nodes,
	triggerRef,
}: BotNeedRowProps) {
	const mode = needMode(need);
	const lostApproval = mode === "approval" && Boolean(need.lost) && isLostApprovalState(need.state);
	const { icon: Icon, tone } = lostApproval ? NEED_ICON.failure : NEED_ICON[mode];
	const quick = !open && !need.lost && hasQuickAction(mode);
	const text = draft.trim();
	const firstQuestion = mode === "question" ? sanitize(need.questions?.[0]?.question).trim() : "";
	const openTitle =
		open && firstQuestion && firstQuestion.replace(/\s+/g, " ") === title.replace(/\s+/g, " ") ? firstQuestion : title;

	return (
		<Collapsible
			open={open}
			onOpenChange={onOpenChange}
			className={cn("group/need rounded-sm", open ? "my-1 bg-soft" : "hover:bg-hover")}
			data-bot-need-row={need.itemId}
			data-bot-need-kind={need.kind}
		>
			<div className="flex min-w-0 items-start">
				<CollapsibleTrigger
					ref={triggerRef}
					className={cn(
						"flex min-w-0 flex-1 items-start gap-2 rounded-sm px-2 text-left text-ui text-ink outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-blue-glyph",
						open ? "min-h-7 py-1 max-sm:min-h-11 max-sm:py-3" : "h-7 py-1 max-sm:h-11 max-sm:py-3",
					)}
					data-home-row=""
					data-bot-need-toggle={need.itemId}
				>
					<span className="flex h-5 w-6 shrink-0 items-center justify-center">
						<Icon {...uiIcon(14)} className={tone} aria-hidden="true" />
					</span>
					<span className={cn("min-w-0 flex-1", open ? "whitespace-pre-wrap font-medium [overflow-wrap:anywhere]" : "truncate")}>
						{openTitle}
					</span>
					<span className="sr-only">{needKindLabel(need.kind)}</span>
					<span
						className={cn(
							"shrink-0 text-meta leading-5 text-subtle tnum",
							quick && "group-hover/need:hidden group-has-[:focus-visible]/need:hidden pointer-coarse:hidden",
						)}
						data-bot-need-age=""
					>
						{formatTimeAgo(need.createdAt, now)}
					</span>
				</CollapsibleTrigger>
				{quick && (
					<div
						className="hidden shrink-0 items-center self-center pr-0.5 group-hover/need:flex group-has-[:focus-visible]/need:flex pointer-coarse:flex"
						data-bot-need-quick={need.itemId}
					>
						{onRunAgain && (
							<Button
								type="button"
								variant="secondary"
								size="xs"
								className="bg-soft-hover max-sm:h-11"
								disabled={busy}
								onClick={onRunAgain}
							>
								<Play {...uiIcon(14)} />
								Run again
							</Button>
						)}
						<IconButton
							type="button"
							label={`Dismiss ${title}`}
							size="icon-xs"
							className="max-sm:size-11"
							disabled={busy}
							onClick={() => onAct("dismiss")}
						>
							<X {...uiIcon(14)} />
						</IconButton>
					</div>
				)}
			</div>
			<CollapsiblePanel>
				{mode === "question" ? (
					<div className="px-2.5 pb-2.5" data-bot-need-body={need.itemId}>
						<AttentionQuestion
							item={need}
							from="bot_home"
							compact
							lost={Boolean(need.lost)}
							shownTitle={title}
							onResolve={onResolveQuestion}
							onForget={onForget}
							onOpenAgent={onOpenAgent}
							nodes={nodes}
						/>
					</div>
				) : (
					<div className="space-y-2 pr-2 pb-2.5 pl-10" data-bot-need-body={need.itemId}>
						<NeedText need={need} title={title} />
						<NeedActions
							mode={mode}
							need={need}
							title={title}
							draft={draft}
							text={text}
							busy={busy}
							onDraftChange={onDraftChange}
							onRunAgain={onRunAgain}
							onAct={onAct}
							onForget={onForget}
							onOpenConversation={onOpenConversation}
							onOpenDocument={onOpenDocument}
						/>
					</div>
				)}
			</CollapsiblePanel>
			{error && !need.lost && mode !== "question" && (
				<p role="alert" className="pr-2 pb-2 pl-10 text-meta text-red [overflow-wrap:anywhere]" data-bot-need-error={need.itemId}>
					{error}
				</p>
			)}
		</Collapsible>
	);
}

function NeedText({ need, title }: { need: BotNeedItem; title: string }) {
	const { metadata } = need;
	const target = need.targetSummary ? sanitize(need.targetSummary).trim() : "";
	const tool = need.toolName ? sanitize(need.toolName).trim() : "";
	const body = (need.body ? sanitize(need.body).trim() : "") || metaText(metadata, "body") || "";
	const reason = metaText(metadata, "reason");
	const hook = metaText(metadata, "hook");
	const branch = metaText(metadata, "workerBranch") ?? metaText(metadata, "branch");
	const link = safeLink(metadata.url);
	// Each line once: a producer often repeats the title in the body or the target.
	const lines = [...new Set([hook, body, reason])].filter((line): line is string => Boolean(line) && line !== title);
	return (
		<>
			{lines.map((line) => (
				<p key={line} className="text-meta whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">
					{line}
				</p>
			))}
			{target && target !== title && !lines.includes(target) && (
				<p className="font-mono text-meta text-muted [overflow-wrap:anywhere]" data-bot-need-target="">
					{target}
				</p>
			)}
			{(tool || branch || link) && (
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					{tool && (
						<code className={CHIP} data-bot-need-tool="">
							{tool}
						</code>
					)}
					{branch && (
						<code className={cn(CHIP, "inline-flex items-start gap-1")} data-bot-need-branch="">
							<GitBranch {...uiIcon(14)} className="mt-[3px] shrink-0 text-muted" aria-hidden="true" />
							<span className="min-w-0">{branch}</span>
						</code>
					)}
					{link && (
						<a
							href={link.href}
							target="_blank"
							rel="noopener noreferrer"
							title={link.href}
							className="inline-flex max-w-full items-center gap-1 text-meta text-ink underline decoration-line-strong"
							data-bot-need-link=""
						>
							<span className="truncate">Open {link.host}</span>
							<ExternalLink {...uiIcon(14)} className="shrink-0" aria-hidden="true" />
						</a>
					)}
				</div>
			)}
		</>
	);
}

function NeedActions({
	mode,
	need,
	title,
	draft,
	text,
	busy,
	onDraftChange,
	onRunAgain,
	onAct,
	onForget,
	onOpenConversation,
	onOpenDocument,
}: Pick<
	BotNeedRowProps,
	"need" | "title" | "draft" | "busy" | "onDraftChange" | "onRunAgain" | "onAct" | "onForget" | "onOpenConversation" | "onOpenDocument"
> & {
	mode: NeedMode;
	text: string;
}) {
	const { convId, docId } = need;
	const button = (label: string, onClick: () => void, variant: "outline" | "ghost" = "ghost", icon?: ReactNode) => (
		<Button type="button" variant={variant} size="xs" className={ACTION} disabled={busy} onClick={onClick}>
			{icon}
			{label}
		</Button>
	);
	const dismiss = button("Dismiss", () => onAct("dismiss"));
	const openRun = convId ? (
		<Button type="button" variant="ghost" size="xs" className={cn(ACTION, "ml-auto")} onClick={() => onOpenConversation(convId)}>
			Open run
		</Button>
	) : null;
	const row = (children: ReactNode) => <div className="flex flex-wrap items-center gap-1">{children}</div>;

	switch (mode) {
		case "approval":
			if (need.lost) {
				return (
					<div className="space-y-1.5" data-bot-need-lost-approval={need.itemId}>
						<StatusLabel tone="red">{lostApprovalStateLabel(need.state)}</StatusLabel>
						{need.lostMessage && (
							<p role="alert" className="text-meta text-red [overflow-wrap:anywhere]" data-bot-need-lost={need.itemId}>
								{need.lostMessage}
							</p>
						)}
						{row(
							<>
								{button("Dismiss", () => onForget?.(need.itemId))}
								{openRun}
							</>,
						)}
					</div>
				);
			}
			return row(
				<>
					<Button type="button" size="xs" className={ACTION} disabled={busy} onClick={() => onAct("approve")}>
						<Check {...uiIcon(14)} />
						Approve
					</Button>
					{button("Deny", () => onAct("deny"))}
					{openRun}
				</>,
			);
		case "question":
			return null;
		case "need":
			return (
				<div className="space-y-2">
					<Input
						value={draft}
						onChange={(event) => onDraftChange(event.target.value)}
						placeholder="Note, optional"
						aria-label={`Note for ${title}`}
						readOnly={busy}
						data-bot-need-draft={need.itemId}
					/>
					{row(
						<>
							{button("Resolve", () => onAct("resolve", text || undefined), "outline", <Check {...uiIcon(14)} />)}
							{button("Dismiss", () => onAct("dismiss", text || undefined))}
						</>,
					)}
				</div>
			);
		case "memory":
			return row(
				<>
					{button("Accept", () => onAct("approve"), "outline", <Check {...uiIcon(14)} />)}
					{dismiss}
				</>,
			);
		case "document":
			return row(
				docId && onOpenDocument ? button("Review", () => onOpenDocument(docId), "outline", <FileText {...uiIcon(14)} />) : dismiss,
			);
		case "schedule":
			return row(
				<>
					{onRunAgain && button("Run again", onRunAgain, "outline", <Play {...uiIcon(14)} />)}
					{dismiss}
					{!onRunAgain && openRun}
				</>,
			);
		case "failure":
			return row(
				<>
					{dismiss}
					{openRun}
				</>,
			);
		case "notice":
			return row(dismiss);
	}
}

/** Unsent answers and notes by `itemId`. They outlive the pane, because the narrow window unmounts it with its Sheet. */
const unsentTexts = new Map<string, string>();

function without<T>(record: Readonly<Record<string, T>>, id: string): Readonly<Record<string, T>> {
	if (!(id in record)) return record;
	const { [id]: _, ...rest } = record;
	return rest;
}

export interface BotNeedListProps {
	/** Open items, the longest wait first. */
	items: readonly BotNeedItem[];
	automations: readonly CloudBotAutomation[];
	/** A paused or disabled Bot runs nothing. */
	canRun: boolean;
	now: number;
	onResolveNeed: (itemId: string, action: AttentionResolveAction, payload?: NeedResolvePayload) => Promise<void>;
	onForgetNeed?: ((itemId: string) => void) | undefined;
	onRunAutomation?: ((automationId: string) => Promise<void>) | undefined;
	onOpenConversation: (convId: string) => void;
	onOpenDocument?: ((docId: string) => void) | undefined;
	onOpenAgent?: ((nodeId: string, agentId: string) => void) | undefined;
	nodes?: readonly NodeView[] | undefined;
	/** Takes the focus after the last decision. */
	onAllDecided?: (() => void) | undefined;
}

export function BotNeedList({
	items,
	automations,
	canRun,
	now,
	onResolveNeed,
	onForgetNeed,
	onRunAutomation,
	onOpenConversation,
	onOpenDocument,
	onOpenAgent,
	nodes,
	onAllDecided,
}: BotNeedListProps) {
	const [openId, setOpenId] = useState<string | null>(null);
	const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>(() => Object.fromEntries(unsentTexts));
	const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
	const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
	/** Runs that have started while their row could not be closed. A second press must not start another one. */
	const [startedIds, setStartedIds] = useState<ReadonlySet<string>>(() => new Set());
	const [hovered, setHovered] = useState(false);
	const [focused, setFocused] = useState(false);
	const triggers = useRef(new Map<string, HTMLElement>());
	const inFlight = useRef(new Set<string>());
	const prevLostIdsRef = useRef<ReadonlySet<string>>(new Set());

	// Rows keep their places under the pointer, the focus and an unsent text. New ones come last until then.
	const [order, setOrder] = useState<readonly string[]>(() => items.map((need) => need.itemId));
	const incoming = items.map((need) => need.itemId);
	const held = hovered || focused || Boolean(openId && drafts[openId]);
	const kept = held ? order.filter((id) => incoming.includes(id)) : [];
	const nextOrder = [...kept, ...incoming.filter((id) => !kept.includes(id))];
	if (nextOrder.length !== order.length || nextOrder.some((id, index) => id !== order[index])) setOrder(nextOrder);
	const byId = new Map(items.map((need) => [need.itemId, need]));
	const rows = nextOrder.flatMap((id) => byId.get(id) ?? []);

	// The server opens a closed incident again under the same id. It then starts without what was said about the last one.
	useEffect(() => {
		const present = new Set(items.map((need) => need.itemId));
		setErrors((prev) => (Object.keys(prev).every((id) => present.has(id)) ? prev : keepPresent(prev, present)));
		setStartedIds((prev) => ([...prev].every((id) => present.has(id)) ? prev : new Set([...prev].filter((id) => present.has(id)))));
		setOpenId((prev) => (prev && !present.has(prev) && !unsentTexts.has(prev) && !inFlight.current.has(prev) ? null : prev));

		const lostItems = items.filter((need) => need.lost);
		const newlyLost = lostItems.find((need) => !prevLostIdsRef.current.has(need.itemId));
		prevLostIdsRef.current = new Set(lostItems.map((need) => need.itemId));
		if (newlyLost) {
			setOpenId(newlyLost.itemId);
		}
	}, [items]);

	const setDraft = (id: string, text: string) => {
		if (text) unsentTexts.set(id, text);
		else unsentTexts.delete(id);
		setDrafts((prev) => (text ? { ...prev, [id]: text } : without(prev, id)));
	};

	const focusAfter = (id: string, candidates: readonly string[]) => {
		const active = document.activeElement;
		const row = triggers.current.get(id)?.closest("[data-bot-need-row]");
		// The owner may already be somewhere else, for example in the composer.
		if (active && active !== document.body && !row?.contains(active)) return;
		const next = candidates.map((candidate) => triggers.current.get(candidate)).find((element) => element?.isConnected);
		if (next) next.focus();
		else onAllDecided?.();
	};

	const decide = async (id: string, work: () => Promise<void>) => {
		if (inFlight.current.has(id)) return;
		inFlight.current.add(id);
		setBusyIds(new Set(inFlight.current));
		setErrors((prev) => without(prev, id));
		const at = nextOrder.indexOf(id);
		const candidates = [...nextOrder.slice(at + 1), ...nextOrder.slice(0, at).reverse()];
		try {
			await work();
			setDraft(id, "");
			setOpenId((prev) => (prev === id ? null : prev));
			focusAfter(id, candidates);
		} catch (failure) {
			setErrors((prev) => ({ ...prev, [id]: errorText(failure) }));
			// The error of a quick action opens its row, but never closes one in which the owner reads or writes.
			setOpenId((prev) => prev ?? id);
		} finally {
			inFlight.current.delete(id);
			setBusyIds(new Set(inFlight.current));
		}
	};

	const runAgain = (id: string, automationId: string, run: (automationId: string) => Promise<void>) =>
		decide(id, async () => {
			await run(automationId);
			setStartedIds((prev) => new Set(prev).add(id));
			try {
				await onResolveNeed(id, "resolve");
			} catch (failure) {
				throw new Error(`The run has started, but this entry is still open: ${errorText(failure)}`);
			}
		});

	const resolveQuestion = async (id: string, req: AttentionResolveRequest) => {
		if (inFlight.current.has(id)) throw new Error("Already sending");
		inFlight.current.add(id);
		setBusyIds(new Set(inFlight.current));
		const at = nextOrder.indexOf(id);
		const candidates = [...nextOrder.slice(at + 1), ...nextOrder.slice(0, at).reverse()];
		const payload: NeedResolvePayload | undefined =
			req.action === "answer" && req.answers && req.from
				? { answers: req.answers, from: req.from }
				: req.action === "dismiss" && req.from
					? { from: req.from }
					: (req.reason ?? req.resolution);
		try {
			await onResolveNeed(id, req.action, payload);
			setOpenId((prev) => (prev === id ? null : prev));
			focusAfter(id, candidates);
		} finally {
			inFlight.current.delete(id);
			setBusyIds(new Set(inFlight.current));
		}
	};

	const forget = (id: string) => {
		const at = nextOrder.indexOf(id);
		const candidates = [...nextOrder.slice(at + 1), ...nextOrder.slice(0, at).reverse()];
		setErrors((prev) => without(prev, id));
		setOpenId((prev) => (prev === id ? null : prev));
		onForgetNeed?.(id);
		focusAfter(id, candidates);
	};

	return (
		<ul
			onPointerEnter={() => setHovered(true)}
			onPointerLeave={() => setHovered(false)}
			onFocus={() => setFocused(true)}
			onBlur={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
			}}
			data-bot-need-list=""
		>
			{rows.map((need) => {
				const id = need.itemId;
				const runnable = canRun && !startedIds.has(id) ? runnableFailureAutomation(need, automations) : undefined;
				return (
					<li key={id}>
						<BotNeedRow
							need={need}
							title={sanitize(needTitle(need, automations))}
							now={now}
							open={openId === id}
							onOpenChange={(open) => setOpenId(open ? id : null)}
							draft={drafts[id] ?? ""}
							onDraftChange={(text) => setDraft(id, text)}
							busy={busyIds.has(id)}
							error={errors[id]}
							onRunAgain={runnable && onRunAutomation ? () => void runAgain(id, runnable.id, onRunAutomation) : undefined}
							onAct={(action, payload) => void decide(id, () => onResolveNeed(id, action, payload))}
							onResolveQuestion={(itemId, req) => resolveQuestion(itemId, req)}
							onForget={forget}
							onOpenConversation={onOpenConversation}
							onOpenDocument={onOpenDocument}
							onOpenAgent={onOpenAgent}
							nodes={nodes}
							triggerRef={(element) => {
								if (element) triggers.current.set(id, element);
								else triggers.current.delete(id);
							}}
						/>
					</li>
				);
			})}
		</ul>
	);
}

function keepPresent(record: Readonly<Record<string, string>>, present: ReadonlySet<string>): Readonly<Record<string, string>> {
	return Object.fromEntries(Object.entries(record).filter(([id]) => present.has(id)));
}
