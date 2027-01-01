/**
 * How the turns of a conversation docked beside something else look (`compact` in the thread view): both speakers on one
 * left edge, and every tool call as a line of its own. The big conversation has `WorklogGroupView` instead.
 */
import { Check, FileText, GitBranch, GitFork, Minus, X } from "lucide-react";
import { memo, type ReactNode, useContext, useMemo, useState, useSyncExternalStore } from "react";
import { formatFileLinkTitle } from "../../components/FileTypeIcon";
import { uiIcon } from "../../components/icons";
import { MarkdownFileOpenerContext, MarkdownFileResolverContext } from "../../components/Markdown";
import { cn, IconButton, Pressable } from "../../components/ui";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../components/ui/collapsible";
import { useNow } from "../../lib/hooks";
import { findToolRenderer } from "../../session/tools/registry";
import { argString, Chevron, parseToolName } from "../../session/tools/shared";
import { TranscriptToolBody } from "../../session/transcript";
import { formatSpan, splitSpanParts } from "../../trace/format";
import { tip } from "../chrome/Tooltips";
import { sanitize } from "../contract";
import { DocumentLinksContext, type TranscriptEdit } from "./documentLinks";
import { WorkingRing } from "./status";
import {
	extractReadLineRange,
	parseMcpCall,
	resolveWorklogFilePath,
	splitDisplayPath,
	stepToToolRenderProps,
	stripCwdFromBashCommand,
	stripCwdPrefix,
	summarizeToolCall,
	truncateLine,
	type WorklogGroupViewProps,
	type WorklogStep,
	WorklogThinkingRow,
} from "./WorklogGroup";

/** What an agent says and does, under its name: from the edge where its sign stands, so that tables and code have the whole width. */
export const DOCKED_BODY = "px-2.5";

/** A block with more calls than this starts with the last ones; the line above them opens the others. */
const SHOWN_STEPS = 4;

/** While it runs, and when it failed: the word says it, not only the colour of the sign. */
const VERBS: Readonly<Record<string, readonly [running: string, failed: string]>> = {
	Read: ["Reading", "Could not read"],
	Edited: ["Editing", "Could not edit"],
	Wrote: ["Writing", "Could not write"],
	Ran: ["Running", "Failed to run"],
	Searched: ["Searching", "Could not search"],
	Found: ["Finding", "Could not find"],
	"Searched web": ["Searching the web", "Could not search the web"],
	Fetched: ["Fetching", "Could not fetch"],
	Delegated: ["Delegating", "Could not delegate"],
	Created: ["Creating", "Could not create"],
	Viewed: ["Viewing", "Could not view"],
	Updated: ["Updating", "Could not update"],
	"Read links of": ["Reading links of", "Could not read links of"],
	"Checked output of": ["Checking output of", "Could not check output of"],
	"Listed documents": ["Listing documents", "Could not list documents"],
	"Read comments in": ["Reading comments in", "Could not read comments in"],
	"Replied in": ["Replying in", "Could not reply in"],
	"Added a file to": ["Adding a file to", "Could not add a file to"],
};
const DOCUMENT_VERBS: Readonly<Record<string, string>> = {
	document_list: "Listed documents",
	document_create: "Created",
	document_read: "Read",
	document_links: "Read links of",
	document_picture: "Viewed",
	document_script: "Updated",
	document_edit: "Edited",
	document_output: "Checked output of",
	document_comments: "Read comments in",
	document_reply: "Replied in",
	document_upload: "Added a file to",
};

const state = (step: WorklogStep, isLive: boolean) => (step.status === "running" && !isLive ? "stopped" : step.status);

function StepSign({ of }: { of: ReturnType<typeof state> }) {
	if (of === "running") return <WorkingRing size={14} />;
	if (of === "error") return <X {...uiIcon(14)} className="text-red" />;
	if (of === "stopped") return <Minus {...uiIcon(14)} className="text-subtle" />;
	return <Check {...uiIcon(14)} className="text-green" />;
}

function RunningFor({ since }: { since: number }) {
	const now = useNow(true);
	const seconds = Math.max(0, Math.floor((now - since) / 1000));
	return <>{seconds < 60 ? `${seconds} s` : formatSpan(seconds * 1000)}</>;
}

const span = (ms: number): string => {
	const { value, unit } = splitSpanParts(ms);
	return `${value} ${unit}`;
};

/** The words of `document_create` and `document_read` that name the document: `doc_… · text · "Title" · changed …`. */
function titleFrom(step: WorklogStep, documentId: string | undefined): string | undefined {
	const quoted = /(?:^|\n)(?:Created )?(\S+) · \w+ · ("(?:[^"\\]|\\.)*") · changed /.exec(step.resultText ?? "");
	if (!quoted || (documentId && quoted[1] !== documentId)) return undefined;
	try {
		return JSON.parse(quoted[2]!) as string;
	} catch {
		return undefined;
	}
}

const never = () => () => {};

/** The document of a call, and the place it changed when that document is open beside the conversation. */
function useCalledDocument(step: WorklogStep, documentId: string | undefined) {
	const links = useContext(DocumentLinksContext);
	const beside = links && links.id === documentId ? links : undefined;
	const summary =
		step.toolName === "document_edit" && step.status === "done" ? /^Applied: (.+)/.exec(step.resultText ?? "")?.[1] : undefined;
	const edit: TranscriptEdit | undefined = summary && step.finishedAt !== undefined ? { summary, at: step.finishedAt } : undefined;
	const place = useSyncExternalStore(beside?.subscribe ?? never, () => (beside && edit ? beside.placeOf(edit) : undefined));
	const title =
		beside?.title ?? titleFrom(step, documentId) ?? (typeof step.argsObject?.title === "string" ? step.argsObject.title : undefined);
	if (!title) return undefined;
	const name = sanitize(title);
	return { name, place, full: place ? `${name} · ${place}` : name, open: beside && edit && place ? () => beside.open(edit) : undefined };
}

/**
 * One line, whatever its names: the document's is cut first, since the document is open beside it, and the section only
 * where it does not fit alone. The kind of the block ("Paragraph") is left to the tip and the label, which have it all.
 */
function DocumentChip({ called, documentId }: { called: ReturnType<typeof useCalledDocument>; documentId: string | undefined }) {
	if (!called) return <span className="truncate">a document</span>;
	const { name, place, full, open } = called;
	const kindAt = place?.lastIndexOf(" · ") ?? -1;
	const section = kindAt > 0 ? place!.slice(0, kindAt) : place;
	const inside = open ? (
		<>
			<FileText {...uiIcon(14)} className="mr-1 shrink-0" />
			<span className="min-w-0 truncate">{section ?? name}</span>
		</>
	) : (
		<>
			<FileText {...uiIcon(14)} className="mr-1 shrink-0" />
			<span className="min-w-0 shrink-[99999] truncate">{name}</span>
			{section && <span className="min-w-0 truncate whitespace-pre">{` · ${section}`}</span>}
		</>
	);
	// The live link reads as plain blue text; a mention that cannot be jumped to stays muted ink, with no fill either way.
	const look = cn("inline-flex h-6 min-w-0 shrink items-center text-left font-medium", open ? "text-blue" : "text-muted");
	return open ? (
		<Pressable
			type="button"
			onClick={open}
			aria-label={`Show in document: ${full}`}
			{...tip(full)}
			className={cn(
				look,
				"pointer-events-auto cursor-pointer hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-blue-glyph",
			)}
			data-document-link={documentId}
		>
			{inside}
		</Pressable>
	) : (
		<span className={look} data-document-chip={documentId}>
			{inside}
		</span>
	);
}

// A running call keeps its pill; a finished one's target is quiet muted mono text with no fill.
const CODE_RUNNING = "min-w-0 truncate rounded-xs bg-soft px-1 font-mono text-ink";
const CODE_DONE = "min-w-0 truncate font-mono text-muted";

function DockedToolRow({ step, isLive, cwd }: { step: WorklogStep; isLive: boolean; cwd?: string }) {
	const [open, setOpen] = useState(false);
	const openFile = useContext(MarkdownFileOpenerContext);
	const resolveFile = useContext(MarkdownFileResolverContext);
	const { call, result } = useMemo(() => stepToToolRenderProps(step), [step]);
	const renderer = findToolRenderer(call.name);
	const mcp = parseMcpCall(call);
	const now = state(step, isLive);
	const isDocument = Object.hasOwn(DOCUMENT_VERBS, call.name);
	const documentId = isDocument ? argString(call, "documentId") : undefined;
	const called = useCalledDocument(step, documentId);
	const { verb: known } = summarizeToolCall(call.name, call.arguments);
	const done =
		DOCUMENT_VERBS[call.name] ?? (mcp ? "Used" : known === call.name && renderer.label ? renderer.label(parseToolName(call.name)) : known);
	const [running, failed] = VERBS[done] ?? (mcp ? ["Using", "Failed to use"] : [done, `${done} failed:`]);
	const verb = now === "running" ? running : now === "error" ? failed : done;
	const CODE = now === "running" ? CODE_RUNNING : CODE_DONE;

	let target: ReactNode;
	let plain = "";
	let path: string | undefined;
	const summary = renderer.summary?.(call) ?? step.summary;
	if (isDocument) {
		target = call.name === "document_list" ? undefined : <DocumentChip called={called} documentId={documentId} />;
	} else if (mcp) {
		plain = `${mcp.server} / ${mcp.tool}`;
		target = <span className={CODE}>{plain}</span>;
	} else if (known === "Searched" || known === "Found") {
		const patterns = Array.isArray(call.arguments.patterns)
			? call.arguments.patterns.filter((item) => typeof item === "string").join(" | ")
			: undefined;
		const pattern = argString(call, "pattern", "query", "regex", "search", "text") ?? patterns;
		const scope = argString(call, "path", "constraints", "dir", "directory");
		plain = truncateLine(pattern ?? scope ?? "");
		target = plain && <span className={CODE}>{plain}</span>;
		path = pattern && scope ? stripCwdPrefix(scope, cwd) : undefined;
	} else if (renderer.id === "read" || renderer.id === "edit" || renderer.id === "write") {
		plain = stripCwdPrefix(summary, cwd);
		const { dir, base } = splitDisplayPath(plain);
		const range = renderer.id === "read" ? extractReadLineRange(call, summary) : {};
		const file = resolveWorklogFilePath(summary, cwd) ?? resolveFile?.(plain);
		target = (
			<>
				{openFile && file ? (
					<Pressable
						type="button"
						onClick={() => openFile({ path: file, isDir: false, ...range })}
						title={`Open ${formatFileLinkTitle({ path: file, ...range })}`}
						className={cn(
							CODE,
							"pointer-events-auto shrink cursor-pointer hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-blue-glyph",
						)}
						data-worklog-open-file={file}
					>
						{base}
					</Pressable>
				) : (
					<span className={CODE}>{base}</span>
				)}
				{dir && <span className="min-w-0 shrink-[100] truncate font-mono text-subtle">{dir}</span>}
			</>
		);
	} else if (summary) {
		plain = renderer.id === "bash" ? stripCwdFromBashCommand(summary, cwd) : summary;
		target = <span className={renderer.id === "bash" ? CODE : "min-w-0 truncate"}>{plain}</span>;
	}

	const metric = now === "done" ? renderer.metric?.(call, result) : undefined;
	const took = now === "done" && !isDocument && step.durationMs ? span(step.durationMs) : undefined;
	const meta =
		now === "running" && step.startedAt !== undefined ? (
			<RunningFor since={step.startedAt} />
		) : now === "stopped" ? (
			"Not finished"
		) : metric || took ? (
			<>
				{metric}
				{metric && took && " · "}
				{took}
			</>
		) : null;

	return (
		<Collapsible
			open={open}
			onOpenChange={setOpen}
			className="text-meta text-muted"
			data-tool={renderer.id}
			data-tool-name={call.name}
			data-worklog-step={step.id}
			data-step-kind="tool"
			data-step-category={mcp ? "mcp" : "tool"}
			data-step-status={step.status}
			{...(mcp ? { "data-mcp-server": mcp.server } : {})}
		>
			<div className="relative flex gap-2">
				{/* Behind the line, since the line can hold a link of its own. */}
				<CollapsibleTrigger
					type="button"
					aria-label={`${verb}${plain ? ` ${plain}` : isDocument && target ? " a document" : ""}: details`}
					{...tip(isDocument && target ? called?.full : undefined)}
					className="absolute -inset-x-1 inset-y-0 cursor-pointer rounded-xs hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-blue-glyph"
					data-worklog-step-trigger={step.id}
				/>
				<span
					className={cn("pointer-events-none relative flex w-5 shrink-0 items-center justify-center", isDocument && target ? "h-6" : "h-5")}
					aria-hidden="true"
				>
					<StepSign of={now} />
				</span>
				<div className="pointer-events-none relative min-w-0 flex-1">
					<div className="flex min-w-0 items-center gap-x-1.5">
						<span className={cn("shrink-0", now === "error" && "text-red")}>{verb}</span>
						{target}
						{meta && (
							<span className="shrink-0 text-subtle tnum [&_*]:font-sans" data-step-meta="">
								{meta}
							</span>
						)}
					</div>
					{path && (
						<p className="truncate font-mono text-subtle" title={path}>
							{path}
						</p>
					)}
				</div>
			</div>
			<CollapsiblePanel className="my-0 py-0" data-worklog-step-detail={step.id}>
				{open && (
					<div className="mt-1 mb-2 ml-7">
						<TranscriptToolBody call={call} result={result} renderer={renderer} />
					</div>
				)}
			</CollapsiblePanel>
		</Collapsible>
	);
}

export const DockedWorklog = memo(function DockedWorklog({
	block,
	isLive = false,
	liveActivity,
	cwd,
	expanded = false,
	turnKey,
	onToggleExpanded,
	defaultThinkingExpanded = false,
	onFork,
	onNavigateTree,
}: Omit<WorklogGroupViewProps, "layout" | "className" | "defaultExpanded" | "onExpandedChange">) {
	const tools = block.steps.filter((step) => step.kind === "tool");
	const hidden = tools.length > SHOWN_STEPS ? tools.slice(0, -SHOWN_STEPS) : [];
	const thinkingNow = Boolean(isLive && liveActivity?.thinkingActive);
	const thoughts = (block.thinkingCount ?? 0) + (liveActivity?.thinking ? 1 : 0);
	const failed = hidden.filter((step) => step.status === "error").length;
	const shown = expanded ? block.steps : tools.slice(hidden.length);
	const liveThought: WorklogStep | undefined =
		expanded && liveActivity?.thinking
			? {
					id: `${liveActivity.messageId}:live-thinking`,
					kind: "thinking",
					entryId: liveActivity.messageId,
					verb: thinkingNow ? "Thinking" : "Thought",
					summary: truncateLine(liveActivity.thinking) || "Reasoning",
					thinkingText: liveActivity.thinking,
					status: thinkingNow ? "running" : "done",
				}
			: undefined;
	const words = [
		thoughts > 0 && (thinkingNow ? "Thinking" : block.thinkingDurationMs ? `Thought ${span(block.thinkingDurationMs)}` : "Thought"),
		hidden.length > 0 && (expanded ? `${tools.length} steps` : `${hidden.length} earlier ${hidden.length === 1 ? "step" : "steps"}`),
	].filter(Boolean);

	return (
		<div
			className="group/entry relative flex flex-col gap-1"
			data-worklog-group=""
			data-worklog-id={block.id}
			data-worklog-live={isLive ? "true" : "false"}
			data-worklog-expanded={expanded ? "true" : "false"}
		>
			{words.length > 0 && (
				<Pressable
					type="button"
					aria-expanded={expanded}
					onClick={() => onToggleExpanded?.(turnKey ?? block.id, !expanded)}
					className="inline-flex h-6 max-w-full items-center gap-2 self-start rounded-xs pr-1 text-meta text-subtle outline-none hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-blue-glyph"
					data-worklog-summary=""
				>
					<span className="flex w-5 shrink-0 items-center justify-center">
						{thinkingNow ? <WorkingRing size={14} /> : <Chevron open={expanded} size={14} />}
					</span>
					<span className="shrink-0 tnum">{words.join(" · ")}</span>
					{failed > 0 && !expanded && <span className="shrink-0 text-red tnum">{failed} failed</span>}
					{thinkingNow && !expanded && <span className="min-w-0 truncate">{truncateLine(liveActivity?.thinking ?? "", 76)}</span>}
				</Pressable>
			)}
			<div className="flex flex-col gap-1" data-worklog-steps="">
				{shown.map((step) =>
					step.kind === "thinking" ? (
						<WorklogThinkingRow key={step.id} step={step} isLive={false} defaultExpanded={defaultThinkingExpanded} />
					) : (
						<DockedToolRow key={step.id} step={step} isLive={isLive} {...(cwd ? { cwd } : {})} />
					),
				)}
				{liveThought && (
					<WorklogThinkingRow key={liveThought.id} step={liveThought} isLive={thinkingNow} defaultExpanded={defaultThinkingExpanded} />
				)}
				{liveActivity?.pendingToolsLabel && <DockedPending id={liveActivity.messageId} label={liveActivity.pendingToolsLabel} />}
			</div>
			{(onFork || onNavigateTree) && (
				<div className={DOCKED_ACTIONS}>
					{onFork && (
						<IconButton
							type="button"
							onClick={() => onFork(block.lastEntryId)}
							{...tip("Fork from checkpoint")}
							data-worklog-fork={block.lastEntryId}
							className={DOCKED_ACTION}
							label="Fork from checkpoint"
						>
							<GitFork {...uiIcon(14)} />
						</IconButton>
					)}
					{onNavigateTree && (
						<IconButton
							type="button"
							onClick={() => onNavigateTree(block.lastEntryId)}
							{...tip("Navigate branch tree")}
							data-worklog-navigate={block.lastEntryId}
							className={DOCKED_ACTION}
							label="Navigate branch tree"
						>
							<GitBranch {...uiIcon(14)} />
						</IconButton>
					)}
				</div>
			)}
		</div>
	);
});

/** Over the top corner of what they act on, while it is pointed at or has the focus: the lines keep their places. */
export const DOCKED_ACTIONS =
	"pointer-events-none absolute -top-4 right-0 z-10 flex h-6 items-center gap-1 rounded-xs bg-page pl-2 opacity-0 group-hover/entry:pointer-events-auto group-hover/entry:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100";
const DOCKED_ACTION =
	"inline-flex size-6 items-center justify-center rounded-xs text-muted outline-none hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-blue-glyph";

/** A call whose arguments are still being written. */
export function DockedPending({ id, label }: { id: string; label: string }) {
	return (
		<div className="flex h-5 items-center gap-2 text-meta text-muted" data-streaming-toolcall={id}>
			<span className="flex w-5 shrink-0 items-center justify-center">
				<WorkingRing size={14} />
			</span>
			<span className="truncate">{label}</span>
		</div>
	);
}
