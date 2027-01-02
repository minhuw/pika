/**
 * The transcript of one Bot conversation. Thinking and tool calls that went well fold into one closed `Worked` row; what
 * the Bot says, what the owner says and everything that failed stay in view.
 */
import { Wrench } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { uiIcon } from "../../../components/icons";
import { Markdown } from "../../../components/Markdown";
import { QuestionSlip } from "../../../components/QuestionSlip";
import { Disclosure } from "../../../components/ui/section";
import { type CloudMessageEntry, normalizeCloudMessageEntry } from "../../../lib/cloud";
import { formatDuration } from "../../../lib/format";
import { type LiveAgentRef, LiveLinksContext, LiveLinksEnabledContext } from "../../../rich/LiveLinks";
import { sanitize } from "../../contract";
import { JumpToBottomChip } from "../JumpToBottomChip";
import { WorkingRing } from "../status";
import { useLoadMoreScrollAnchor, useStickyScroll } from "../useStickyScroll";

// ---------------------------------------------------------------------------
// Entries -> rows
// ---------------------------------------------------------------------------

export type WorkStep =
	| { kind: "thinking"; key: string; text: string }
	| { kind: "tool"; key: string; name: string; input?: string; output?: string };

export interface WorkedItem {
	kind: "worked";
	key: string;
	steps: WorkStep[];
	toolCount: number;
	durationMs?: number;
}

export type TranscriptItem =
	| { kind: "user"; key: string; entryId: number; text: string }
	| { kind: "text"; key: string; entryId: number; text: string }
	| { kind: "question"; key: string; entryId: number; itemId: string; fallbackText?: string }
	| { kind: "error"; key: string; entryId: number; text: string }
	| { kind: "tool_error"; key: string; entryId: number; name: string; input?: string; text: string }
	| { kind: "compaction"; key: string }
	| WorkedItem;

type EntryBlock =
	| { kind: "text"; text: string }
	| { kind: "thinking"; text: string }
	| { kind: "tool_call"; id?: string; name: string; input?: string };

function entryRole(entry: CloudMessageEntry): string {
	if (entry.type === "compaction" || entry.kind === "pi.compaction") return "compaction";
	const nested = entry.message?.role;
	if (typeof nested === "string") return nested;
	return entry.role ?? entry.type;
}

function toolInput(value: unknown): string | undefined {
	if (typeof value === "string") return value || undefined;
	if (!value || typeof value !== "object" || Object.keys(value).length === 0) return undefined;
	return JSON.stringify(value);
}

function entryBlocks(entry: CloudMessageEntry): EntryBlock[] {
	const content = entry.message?.content ?? entry.content;
	if (typeof content === "string") return content ? [{ kind: "text", text: content }] : [];
	if (!Array.isArray(content)) return [];
	const blocks: EntryBlock[] = [];
	for (const part of content) {
		if (typeof part === "string") {
			if (part) blocks.push({ kind: "text", text: part });
			continue;
		}
		if (!part || typeof part !== "object") continue;
		const rec = part as Record<string, unknown>;
		if (rec.type === "text" && typeof rec.text === "string") {
			if (rec.text) blocks.push({ kind: "text", text: rec.text });
		} else if (rec.type === "thinking") {
			const thought = typeof rec.thinking === "string" ? rec.thinking : typeof rec.text === "string" ? rec.text : "";
			if (thought.trim()) blocks.push({ kind: "thinking", text: thought });
		} else if (rec.type === "toolCall" || rec.type === "tool_use") {
			const input = toolInput(rec.arguments ?? rec.input);
			blocks.push({
				kind: "tool_call",
				name: typeof rec.name === "string" ? rec.name : "tool",
				...(typeof rec.id === "string" ? { id: rec.id } : {}),
				...(input ? { input } : {}),
			});
		}
	}
	return blocks;
}

const textOf = (blocks: readonly EntryBlock[], glue: string): string =>
	blocks.flatMap((block) => (block.kind === "text" ? [block.text] : [])).join(glue);

function entryTime(entry: CloudMessageEntry): number | undefined {
	const raw = entry.timestamp ?? entry.message?.timestamp;
	const at = typeof raw === "number" ? raw : typeof raw === "string" ? Date.parse(raw) : Number.NaN;
	return Number.isFinite(at) ? at : undefined;
}

/** The owner's text of an entry, or undefined when the entry is not the owner's. */
export function ownerTextOf(raw: CloudMessageEntry): string | undefined {
	const entry = normalizeCloudMessageEntry(raw) ?? raw;
	return entryRole(entry) === "user" ? textOf(entryBlocks(entry), "\n") : undefined;
}

function botAskItemId(output: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(output);
		if (!parsed || typeof parsed !== "object") return undefined;
		const id = (parsed as { itemId?: unknown }).itemId;
		return typeof id === "string" && id.trim() ? id.trim() : undefined;
	} catch {
		return undefined;
	}
}

function agentQuestionItemId(text: string): string | undefined {
	const match = /^Question\s+(agentq_[A-Za-z0-9_-]+)\b/.exec(text.trimStart());
	return match?.[1];
}

interface OpenFold {
	item: WorkedItem;
	start: number | undefined;
	end: number | undefined;
}

export function buildTranscript(entries: readonly CloudMessageEntry[]): TranscriptItem[] {
	const items: TranscriptItem[] = [];
	/** Where each call stands, so that its result is added to it and not counted again. */
	const calls = new Map<string, { fold: OpenFold; step: WorkStep & { kind: "tool" } }>();
	const folds: OpenFold[] = [];
	let open: OpenFold | undefined;
	/** The time of the entry before, when the Bot started to work right after it. */
	let workSince: number | undefined;

	const foldFor = (entryId: number, at: number | undefined): OpenFold => {
		if (!open) {
			open = {
				item: { kind: "worked", key: `worked-${entryId}-${folds.length}`, steps: [], toolCount: 0 },
				start: workSince ?? at,
				end: at,
			};
			folds.push(open);
			items.push(open.item);
		}
		if (at !== undefined) open.end = Math.max(open.end ?? at, at);
		return open;
	};
	const show = (item: TranscriptItem) => {
		open = undefined;
		items.push(item);
	};

	for (const raw of entries) {
		const entry = normalizeCloudMessageEntry(raw) ?? raw;
		const role = entryRole(entry);
		const at = entryTime(entry);
		const blocks = entryBlocks(entry);
		const key = `entry-${entry.id}`;

		if (role === "compaction") {
			show({ kind: "compaction", key });
			workSince = undefined;
			continue;
		}
		if (role === "user") {
			const text = textOf(blocks, "\n");
			const agentQuestionId = text ? agentQuestionItemId(text) : undefined;
			if (agentQuestionId) {
				show({ kind: "question", key: `${key}-question`, entryId: entry.id, itemId: agentQuestionId, fallbackText: text });
			} else if (text) {
				show({ kind: "user", key, entryId: entry.id, text });
			}
			workSince = at;
			continue;
		}
		if (role === "toolResult") {
			const callId = typeof entry.message?.toolCallId === "string" ? entry.message.toolCallId : undefined;
			const call = callId ? calls.get(callId) : undefined;
			const name = typeof entry.message?.toolName === "string" ? entry.message.toolName : (call?.step.name ?? "Tool result");
			const output = textOf(blocks, "\n");
			if (entry.message?.isError) {
				if (call) call.fold.item.steps = call.fold.item.steps.filter((step) => step !== call.step);
				const input = call?.step.input;
				show({ kind: "tool_error", key, entryId: entry.id, name, text: output, ...(input ? { input } : {}) });
			} else {
				if (call) {
					if (output) call.step.output = output;
					if (at !== undefined) call.fold.end = Math.max(call.fold.end ?? at, at);
				} else {
					foldFor(entry.id, at).item.steps.push({ kind: "tool", key, name, ...(output ? { output } : {}) });
				}
				const questionId = name === "bot_ask" ? botAskItemId(output) : undefined;
				if (questionId) show({ kind: "question", key: `${key}-question`, entryId: entry.id, itemId: questionId });
			}
			workSince = at;
			continue;
		}

		let hasCall = false;
		let text: (TranscriptItem & { kind: "text" }) | undefined;
		for (const [index, block] of blocks.entries()) {
			const blockKey = `${key}-${index}`;
			if (block.kind === "text") {
				if (text) {
					text.text += `\n\n${block.text}`;
				} else {
					text = { kind: "text", key: blockKey, entryId: entry.id, text: block.text };
					show(text);
				}
				continue;
			}
			text = undefined;
			const fold = foldFor(entry.id, at);
			if (block.kind === "thinking") {
				fold.item.steps.push({ kind: "thinking", key: blockKey, text: block.text });
				continue;
			}
			hasCall = true;
			const step: WorkStep & { kind: "tool" } = {
				kind: "tool",
				key: blockKey,
				name: block.name,
				...(block.input ? { input: block.input } : {}),
			};
			fold.item.steps.push(step);
			if (block.id) calls.set(block.id, { fold, step });
		}
		const failure = entry.message?.errorMessage;
		if (typeof failure === "string" && failure) show({ kind: "error", key: `${key}-error`, entryId: entry.id, text: failure });
		// An answer without a call ended the turn: the time until the next entry is not work.
		workSince = hasCall ? at : undefined;
	}

	for (const { item, start, end } of folds) {
		item.toolCount = item.steps.filter((step) => step.kind === "tool").length;
		if (start !== undefined && end !== undefined && end > start) item.durationMs = end - start;
	}
	return items.filter((item) => item.kind !== "worked" || item.steps.length > 0);
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

function OwnerBubble({ text, ...attrs }: { text: string; "data-bot-chat-entry-id"?: number; "data-bot-chat-optimistic"?: string }) {
	return <QuestionSlip text={text} attrs={{ "data-bot-chat-message": "user", ...attrs }} />;
}

function ToolDetail({ name, input, output }: { name: string; input?: string | undefined; output?: string | undefined }) {
	return (
		<div className="min-w-0 text-meta">
			<div className="flex min-w-0 items-center gap-1.5">
				<Wrench {...uiIcon(14)} className="shrink-0 text-subtle" />
				<span className="shrink-0 font-medium">{sanitize(name)}</span>
				{input && <span className="min-w-0 truncate font-mono text-subtle">{sanitize(input)}</span>}
			</div>
			{output && <pre className="mt-1 max-h-32 overflow-auto font-mono text-meta whitespace-pre-wrap break-words">{output}</pre>}
		</div>
	);
}

function WorkedRow({ item }: { item: WorkedItem }) {
	const facts = [
		item.durationMs !== undefined ? formatDuration(Math.max(1000, item.durationMs)) : undefined,
		item.toolCount > 0 ? `${item.toolCount} ${item.toolCount === 1 ? "tool" : "tools"}` : undefined,
	].filter(Boolean);
	return (
		<Disclosure
			className="-mb-2.5"
			chevronAfter
			triggerClassName="h-7 text-ui text-muted"
			triggerAttrs={{ "data-bot-worked": "" }}
			panelClassName="mt-0 mb-2.5"
			label={
				<>
					<span className="font-medium">Worked</span>
					{facts.length > 0 && <span className="text-meta text-subtle tnum"> {facts.join(" · ")}</span>}
				</>
			}
		>
			<div className="space-y-2 border-l border-line py-1 pl-3 text-muted" data-bot-worked-steps="">
				{item.steps.map((step) =>
					step.kind === "thinking" ? (
						<p key={step.key} className="text-meta whitespace-pre-wrap break-words">
							{step.text}
						</p>
					) : (
						<ToolDetail key={step.key} name={step.name} input={step.input} output={step.output} />
					),
				)}
			</div>
		</Disclosure>
	);
}

function TranscriptRow({
	item,
	renderQuestion,
}: {
	item: TranscriptItem;
	renderQuestion?: ((itemId: string, fallbackText?: string) => ReactNode) | undefined;
}): ReactNode {
	switch (item.kind) {
		case "user":
			return <OwnerBubble text={item.text} data-bot-chat-entry-id={item.entryId} />;
		case "text":
			return (
				<div className="min-w-0 text-read text-ink" data-bot-chat-message="assistant" data-bot-chat-entry-id={item.entryId}>
					<Markdown text={item.text} />
				</div>
			);
		case "question":
			return renderQuestion ? renderQuestion(item.itemId, item.fallbackText) : null;
		case "worked":
			return <WorkedRow item={item} />;
		case "tool_error":
			return (
				<div
					className="rounded-sm bg-red-soft px-3 py-2 text-red"
					data-bot-chat-message="toolResult"
					data-bot-chat-tool-error=""
					data-bot-chat-entry-id={item.entryId}
				>
					<ToolDetail name={`${item.name} failed`} input={item.input} output={item.text} />
				</div>
			);
		case "error":
			return (
				<p className="text-meta break-words text-red" data-bot-chat-message="error" data-bot-chat-entry-id={item.entryId}>
					{item.text}
				</p>
			);
		case "compaction":
			return (
				<div className="flex items-center gap-3 text-meta text-subtle" data-bot-chat-message="compaction">
					<span className="h-px flex-1 bg-line" />
					<span>Context compacted</span>
					<span className="h-px flex-1 bg-line" />
				</div>
			);
	}
}

// ---------------------------------------------------------------------------
// Scroller
// ---------------------------------------------------------------------------

export interface BotTranscriptProps {
	/** Mount with `key={conversationId}`: the reading place belongs to one conversation. */
	conversationId: string;
	botName: string;
	entries: readonly CloudMessageEntry[];
	/** The first page has arrived. */
	loaded: boolean;
	loading: boolean;
	/** The owner's message until the server has it as an entry. */
	pendingText?: string | undefined;
	streamingText: string;
	active: boolean;
	lastError?: string | null | undefined;
	/** The Agents this client knows, by agent id, for live links in an answer. */
	liveAgents?: ReadonlyMap<string, LiveAgentRef>;
	onOpenAgent?: (nodeId: string, agentId: string) => void;
	/** Renders a question card inline in the transcript by its `AttentionItem` id (with optional plain text fallback if expired). */
	renderQuestion?: (itemId: string, fallbackText?: string) => ReactNode;
	children?: ReactNode;
}

export function BotTranscript({
	conversationId,
	botName,
	entries,
	loaded,
	loading,
	pendingText,
	streamingText,
	active,
	lastError,
	liveAgents,
	onOpenAgent,
	renderQuestion,
	children,
}: BotTranscriptProps) {
	const items = useMemo(() => buildTranscript(entries), [entries]);
	const links = useMemo(
		() => ({
			...(liveAgents ? { agent: (id: string) => liveAgents.get(id) } : {}),
			...(liveAgents && onOpenAgent
				? {
						openAgent: (id: string) => {
							const found = liveAgents.get(id);
							if (found?.node) onOpenAgent(found.node, found.agent.agentId);
						},
					}
				: {}),
		}),
		[liveAgents, onOpenAgent],
	);
	const last = items[items.length - 1];
	const scrollerRef = useRef<HTMLDivElement>(null);
	const columnRef = useRef<HTMLDivElement>(null);
	const threadKey = `bot:${conversationId}`;
	useLoadMoreScrollAnchor(scrollerRef, entries[0]?.id ?? null, entries.length, threadKey);
	const { isDetached, hasUnread, scrollToBottom, onContentMutate } = useStickyScroll({
		scrollRef: scrollerRef,
		contentRef: columnRef,
		threadKey,
		enabled: loaded,
	});

	// What the owner sends is always shown.
	useLayoutEffect(() => {
		if (pendingText) onContentMutate({ forcePin: true });
	}, [pendingText, onContentMutate]);

	const wasLoadedRef = useRef(false);
	const lastEntry = entries[entries.length - 1];
	const tailSignal = useMemo(() => (lastEntry ? JSON.stringify(lastEntry) : ""), [lastEntry]);
	// Follow new text only while the owner reads at the end.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the tail and live text are what grow.
	useEffect(() => {
		const wasLoaded = wasLoadedRef.current;
		wasLoadedRef.current = loaded;
		if (loaded && wasLoaded) onContentMutate();
	}, [tailSignal, streamingText, loaded, onContentMutate]);

	return (
		<div className="@container relative flex min-h-0 flex-1 flex-col">
			<div ref={scrollerRef} className="min-h-0 flex-1 overflow-y-auto scroll-stable px-5 pt-5 pb-10" data-bot-chat-transcript="">
				<LiveLinksEnabledContext.Provider value={true}>
				<LiveLinksContext.Provider value={links}>
				<div ref={columnRef} className="mx-auto flex w-full max-w-chat flex-col gap-5">
					{loading && entries.length === 0 && !pendingText && (
						<p className="text-talk text-subtle" role="status">
							Loading conversation…
						</p>
					)}
					{items.map((item) => (
						<TranscriptRow key={item.key} item={item} renderQuestion={renderQuestion} />
					))}
					{pendingText && <OwnerBubble text={pendingText} data-bot-chat-optimistic="" />}
					{streamingText && (
						<div className="min-w-0 text-read text-ink" data-bot-chat-streaming="">
							<Markdown text={streamingText} streaming />
						</div>
					)}
					{active && !streamingText && (
						<div className="flex items-center gap-2 text-meta text-muted" role="status">
							<WorkingRing size={14} />
							<span>{sanitize(botName)} is thinking…</span>
						</div>
					)}
					{lastError && !(last?.kind === "error" && last.text === lastError) && (
						<p role="alert" className="rounded-sm bg-red-soft px-3 py-2 text-meta break-words text-red">
							{lastError}
						</p>
					)}
					{children}
				</div>
				</LiveLinksContext.Provider>
				</LiveLinksEnabledContext.Provider>
			</div>
			<JumpToBottomChip visible={loaded && isDetached} hasUnread={hasUnread} onClick={() => scrollToBottom()} beside />
		</div>
	);
}

/** The first message of a draft while its conversation is being created. */
export function PendingOwnerMessage({ text }: { text: string }) {
	return <OwnerBubble text={text} data-bot-chat-optimistic="" />;
}
