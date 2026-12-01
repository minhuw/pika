import { useQuery, useQueryClient, type Query, type QueryClient } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon } from "../components/icons";
import { JsonTree } from "../components/JsonTree";
import { BUTTON, Callout, cx, ErrorState, Pill, SkeletonLines, Toggle } from "../components/ui";
import { useApi, type PikaApi } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { formatCount, formatDateTime, plural } from "../lib/format";
import type { Entry, ModelRequest } from "../lib/types";
import { useScrollMargin } from "../lib/virtual";
import {
	newMessageStart,
	normalizeRequest,
	reconstructContextFromAncestry,
	SHAPE_LABELS,
	systemSections,
	type Block,
	type NormalMessage,
	type NormalRequest,
	type ToolDeclaration,
} from "./payload";

const LONG_TEXT = 1500;
const LONG_LINES = 24;
const PREVIEW_CHARS = 600;
const RAW_LIMIT = 200_000;
const PREVIOUS_WINDOWS = 10;
const MAX_ANCESTRY_WINDOWS = 50;
const WINDOW = 200;

export interface ContextTarget {
	requestId?: string;
	sessionId: string;
	seq: number;
}

const ContextDrawerContext = createContext<((target: ContextTarget) => void) | null>(null);

/** Hosts the drawer for a session page; nested inline sessions open the same drawer. */
export function ContextDrawerProvider({ children }: { children: ReactNode }) {
	const [target, setTarget] = useState<ContextTarget | null>(null);
	return (
		<ContextDrawerContext.Provider value={setTarget}>
			{children}
			{target && <ContextDrawer key={target.requestId ?? `${target.sessionId}:${target.seq}`} target={target} onClose={() => setTarget(null)} />}
		</ContextDrawerContext.Provider>
	);
}

/** The `ModelCallExtra` slot: a "Context" button on model calls with a captured request or reconstructible entry id. */
export function ContextButton({ sessionId, entry }: { sessionId: string; entry: Entry }) {
	const open = useContext(ContextDrawerContext);
	if (!open || (!entry.requestId && !entry.id)) return null;
	const buttonId = entry.requestId ?? String(entry.seq);
	return (
		<button
			type="button"
			onClick={() => open({ ...(entry.requestId ? { requestId: entry.requestId } : {}), sessionId, seq: entry.seq })}
			className="flex shrink-0 items-center gap-1 rounded-sm px-1 text-[12px] text-muted hover:bg-hover hover:text-ink"
			aria-label="Show what the model saw"
			title="What the model saw"
			data-context-button={buttonId}
		>
			<Icon name="eye" size={13} />
			Context
		</button>
	);
}

function isAssistantEntry(entry: Entry): boolean {
	if (entry.type !== "message") return false;
	const msg = (entry.raw as { message?: unknown }).message;
	return typeof msg === "object" && msg !== null && (msg as { role?: unknown }).role === "assistant";
}

interface EntryCache {
	bySeq: Map<number, Entry | null>;
	byId: Map<string, Entry>;
	windowsUsed: number;
}

function seedEntryCache(queryClient: QueryClient, sessionId: string): EntryCache {
	const bySeq = new Map<number, Entry | null>();
	const byId = new Map<string, Entry>();
	const record = (item: Entry) => {
		bySeq.set(item.seq, item);
		if (item.id) byId.set(item.id, item);
	};
	for (const [, data] of queryClient.getQueriesData<{ items: Entry[] }>({ queryKey: ["entries", sessionId] })) {
		for (const item of data?.items ?? []) record(item);
	}
	for (const [, data] of queryClient.getQueriesData<Entry | null>({ queryKey: ["entry", sessionId] })) {
		if (data) record(data);
	}
	return { bySeq, byId, windowsUsed: 0 };
}

async function pageBackward(api: PikaApi, sessionId: string, cache: EntryCache, ceilingSeq: number, maxWindows: number): Promise<number> {
	let s = ceilingSeq;
	while (s >= 0 && cache.bySeq.has(s)) s--;
	if (s < 0 || cache.windowsUsed >= maxWindows) return -1;
	cache.windowsUsed++;
	const from = Math.max(0, s - WINDOW + 1);
	const page = await api.entries(sessionId, { from, to: s, limit: WINDOW });
	for (let k = from; k <= s; k++) {
		if (!cache.bySeq.has(k)) cache.bySeq.set(k, null);
	}
	for (const item of page.items) {
		cache.bySeq.set(item.seq, item);
		if (item.id) cache.byId.set(item.id, item);
	}
	return from - 1;
}

async function walkAncestry(
	api: PikaApi,
	sessionId: string,
	cache: EntryCache,
	targetEntry: Entry,
): Promise<{ orderedAncestors: Entry[]; sawCompaction: boolean }> {
	const visited = new Set<string>();
	if (targetEntry.id) visited.add(targetEntry.id);
	const reversed: Entry[] = [];
	let curId = targetEntry.parentId;
	let searchCeiling = targetEntry.seq - 1;
	let sawCompaction = false;
	let stopAfterId: string | null = null;

	while (curId !== null) {
		if (visited.has(curId)) break;
		visited.add(curId);
		while (!cache.byId.has(curId) && searchCeiling >= 0) {
			searchCeiling = await pageBackward(api, sessionId, cache, searchCeiling, MAX_ANCESTRY_WINDOWS);
		}
		const parent = cache.byId.get(curId);
		if (!parent) break;
		reversed.push(parent);
		if (sawCompaction) {
			if (parent.id === stopAfterId) break;
		} else if (parent.type === "compaction") {
			sawCompaction = true;
			const firstKept = (parent.raw as { firstKeptEntryId?: unknown }).firstKeptEntryId;
			const firstKeptId = typeof firstKept === "string" && firstKept.length > 0 ? firstKept : null;
			if (!firstKeptId || firstKeptId === parent.id) break;
			stopAfterId = firstKeptId;
		}
		curId = parent.parentId;
	}
	return { orderedAncestors: reversed.reverse(), sawCompaction };
}

export interface ContextAncestryResult {
	request: ModelRequest | null;
	previousRequestId: string | null;
	previousReconstructed: ModelRequest | null;
}

/**
 * Loads `targetSeq` and its `parentId` ancestry (bounded at nearest `compaction.firstKeptEntryId`),
 * reconstructing the `fidelity: "context"` `ModelRequest` and resolving any earlier call for diffing.
 */
export async function loadContextAncestry(
	api: PikaApi,
	queryClient: QueryClient,
	sessionId: string,
	targetSeq: number,
): Promise<ContextAncestryResult> {
	const cache = seedEntryCache(queryClient, sessionId);
	if (!cache.bySeq.has(targetSeq)) {
		await pageBackward(api, sessionId, cache, targetSeq, MAX_ANCESTRY_WINDOWS);
	}
	const targetEntry = cache.bySeq.get(targetSeq) ?? null;
	if (!targetEntry) {
		return { request: null, previousRequestId: null, previousReconstructed: null };
	}

	const { orderedAncestors, sawCompaction } = await walkAncestry(api, sessionId, cache, targetEntry);
	const request = reconstructContextFromAncestry(targetEntry, orderedAncestors, sessionId);

	// Locate the previous model call for `newMessageStart` comparison.
	let prevIndex = -1;
	for (let i = orderedAncestors.length - 1; i >= 0; i--) {
		const item = orderedAncestors[i];
		if (item.requestId || isAssistantEntry(item)) {
			prevIndex = i;
			break;
		}
	}
	if (prevIndex >= 0) {
		const prev = orderedAncestors[prevIndex];
		if (prev.requestId) {
			return { request, previousRequestId: prev.requestId, previousReconstructed: null };
		}
		const prevAncestors = orderedAncestors.slice(prevIndex + 1).some((item) => item.type === "compaction")
			? (await walkAncestry(api, sessionId, cache, prev)).orderedAncestors
			: orderedAncestors.slice(0, prevIndex);
		return {
			request,
			previousRequestId: null,
			previousReconstructed: reconstructContextFromAncestry(prev, prevAncestors, sessionId),
		};
	}

	// If no compaction blocked the walk, we already reached the root and know there was no prior call.
	if (!sawCompaction) {
		return { request, previousRequestId: null, previousReconstructed: null };
	}

	// Compaction happened with no post-compaction prior call: continue walking parentId backward
	// along targetEntry's own lineage so unrelated branches are never pulled in.
	const visited = new Set<string>();
	if (targetEntry.id) visited.add(targetEntry.id);
	for (const ancestor of orderedAncestors) {
		if (ancestor.id) visited.add(ancestor.id);
	}
	let cursorId: string | null = orderedAncestors[0]?.parentId ?? targetEntry.parentId ?? null;
	let hintSeq = (orderedAncestors[0]?.seq ?? targetEntry.seq) - 1;
	const scanBudget = cache.windowsUsed + PREVIOUS_WINDOWS;
	while (cursorId !== null) {
		if (visited.has(cursorId)) break;
		visited.add(cursorId);
		while (!cache.byId.has(cursorId) && hintSeq >= 0) {
			const next = await pageBackward(api, sessionId, cache, hintSeq, scanBudget);
			hintSeq = next;
		}
		const item = cache.byId.get(cursorId);
		if (!item) break;
		hintSeq = item.seq - 1;
		if (item.requestId || isAssistantEntry(item)) {
			if (item.requestId) {
				return { request, previousRequestId: item.requestId, previousReconstructed: null };
			}
			const prevWalk = await walkAncestry(api, sessionId, cache, item);
			return {
				request,
				previousRequestId: null,
				previousReconstructed: reconstructContextFromAncestry(item, prevWalk.orderedAncestors, sessionId),
			};
		}
		cursorId = item.parentId ?? null;
	}
	return { request, previousRequestId: null, previousReconstructed: null };
}

/** The nearest earlier entry in the session with a captured request, from the cache or by paging back. */
async function previousRequestId(api: PikaApi, queryClient: QueryClient, sessionId: string, seq: number): Promise<string | null> {
	const known = new Map<number, Entry | null>();
	for (const [, data] of queryClient.getQueriesData<{ items: Entry[] }>({ queryKey: ["entries", sessionId] })) {
		for (const item of data?.items ?? []) known.set(item.seq, item);
	}
	let windows = 0;
	for (let s = seq - 1; s >= 0; ) {
		if (!known.has(s)) {
			if (windows++ >= PREVIOUS_WINDOWS) return null;
			const from = Math.max(0, s - WINDOW + 1);
			const page = await api.entries(sessionId, { from, to: s, limit: WINDOW });
			for (let k = from; k <= s; k++) known.set(k, null);
			for (const item of page.items) known.set(item.seq, item);
			continue;
		}
		const item = known.get(s);
		if (item?.requestId) return item.requestId;
		s--;
	}
	return null;
}

/** The provider payload is the plain case; pi's own context is a caveat. */
function fidelityTone(fidelity: string) {
	return fidelity === "payload" ? "neutral" : "yellow";
}

/** Roles are not states: the model's turns are the inverted sign, instructions are outlined, the rest neutral. */
function roleTone(role: string): "neutral" | "accent" | "yellow" | "red" {
	if (role === "assistant" || role === "model") return "accent";
	if (role === "system" || role === "developer") return "yellow";
	if (role === "missing") return "red";
	return "neutral";
}

function json(value: unknown): string {
	try {
		return typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "");
	} catch {
		return String(value);
	}
}

/** Text that renders a preview until asked for the rest. */
function LongText({ text, mono = false }: { text: string; mono?: boolean }) {
	const [full, setFull] = useState(false);
	const long = text.length > LONG_TEXT || text.split("\n", LONG_LINES + 1).length > LONG_LINES;
	const shown = long && !full ? `${text.slice(0, PREVIEW_CHARS).split("\n").slice(0, 10).join("\n")}…` : text;
	return (
		<div>
			<div
				className={cx(
					"whitespace-pre-wrap [overflow-wrap:anywhere]",
					mono ? "mono max-h-[32rem] overflow-auto rounded-sm border border-line bg-soft px-3 py-2" : "text-[14px]",
				)}
			>
				{shown || <span className="text-muted italic">(empty)</span>}
			</div>
			{long && (
				<button type="button" onClick={() => setFull(!full)} className="mt-0.5 rounded-sm px-1 text-[12px] text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink">
					{full ? "Show less" : `Show all ${text.length.toLocaleString("en-US")} characters`}
				</button>
			)}
		</div>
	);
}

function BlockView({ block }: { block: Block }) {
	switch (block.kind) {
		case "text":
			return <LongText text={block.text} />;
		case "thinking":
			return (
				<Toggle className="text-[13px] text-muted" label={<span className="italic">{block.redacted ? "Thinking (redacted)" : "Thinking"}</span>}>
					{block.text ? <LongText text={block.text} /> : <span className="italic">No visible text</span>}
				</Toggle>
			);
		case "tool-call":
			return (
				<div data-block="tool-call">
					<div className="flex items-center gap-1.5 text-[13px]">
						<Icon name="tool" size={13} className="text-muted" />
						<span className="mono font-medium">{block.name}</span>
						{block.id && <span className="mono truncate text-[12px] text-muted">{block.id}</span>}
					</div>
					<div className="mt-1">
						<LongText text={json(block.args)} mono />
					</div>
				</div>
			);
		case "tool-result":
			return (
				<div data-block="tool-result">
					<div className="flex items-center gap-1.5 text-[13px] text-muted">
						<Icon name="terminal" size={13} />
						<span>Result{block.name ? ` of ${block.name}` : ""}</span>
						{block.id && <span className="mono truncate text-[12px]">{block.id}</span>}
						{block.isError && <Pill tone="red">error</Pill>}
					</div>
					<div className="mt-1">
						<LongText text={block.text} mono />
					</div>
				</div>
			);
		case "image":
			return (
				<div className="inline-flex items-center gap-1.5 rounded-sm border border-line px-2 py-0.5 text-[13px] text-muted">
					<Icon name="file" size={13} />
					{block.label}
				</div>
			);
		case "missing":
			return (
				<div className="text-[13px] text-muted italic" data-block="missing">
					Block not uploaded yet · <span className="mono">{block.hash.slice(0, 12)}</span>
				</div>
			);
		case "json":
			return (
				<Toggle className="text-[13px]" label={<span className="text-muted">{block.label}</span>}>
					<JsonTree value={block.value} />
				</Toggle>
			);
	}
}

const MessageRow = memo(function MessageRow({ message, index, isNew }: { message: NormalMessage; index: number; isNew: boolean }) {
	return (
		<div
			className={cx("border-b border-line px-3 py-2.5", isNew && "bg-accent-soft shadow-[inset_2px_0_0_var(--color-accent)]")}
			data-context-message={index}
			data-new={isNew || undefined}
		>
			<div className="mb-1 flex items-center gap-2 text-[12px] text-muted">
				<Pill tone={roleTone(message.role)}>{message.role}</Pill>
				<span className="tnum">#{index + 1}</span>
				{isNew && <span className="ml-auto font-medium text-accent">new</span>}
			</div>
			<div className="space-y-2">
				{message.blocks.length === 0 ? (
					<div className="text-[13px] text-muted italic">(no content)</div>
				) : (
					message.blocks.map((block, i) => <BlockView key={i} block={block} />)
				)}
			</div>
		</div>
	);
});

function MessageList({
	messages,
	newFrom,
	scrollPane,
}: {
	messages: NormalMessage[];
	newFrom: number | undefined;
	scrollPane: HTMLElement | null;
}) {
	"use no memo";
	const listRef = useRef<HTMLDivElement>(null);
	const scrollMargin = useScrollMargin(listRef, scrollPane);
	const virtualizer = useVirtualizer({
		count: messages.length,
		getScrollElement: () => scrollPane,
		estimateSize: () => 110,
		overscan: 6,
		scrollMargin,
	});
	return (
		<div ref={listRef} className="relative" style={{ height: virtualizer.getTotalSize() }} data-context-list="" data-virtual-list="">
			{virtualizer.getVirtualItems().map((virtual) => (
				<div
					key={virtual.key}
					ref={virtualizer.measureElement}
					data-index={virtual.index}
					className="absolute top-0 left-0 w-full"
					style={{ transform: `translateY(${virtual.start - scrollMargin}px)` }}
				>
					<MessageRow message={messages[virtual.index]} index={virtual.index} isNew={newFrom !== undefined && virtual.index >= newFrom} />
				</div>
			))}
		</div>
	);
}

function SystemPrompt({ text }: { text: string }) {
	const sections = useMemo(() => systemSections(text), [text]);
	if (sections.length <= 1) return <LongText text={text} />;
	return (
		<div className="space-y-1" data-system-sections={sections.length}>
			{sections.map((section, index) =>
				section.title ? (
					<Toggle
						key={index}
						className="text-[14px]"
						label={
							<span>
								{section.title} <span className="text-[12px] text-muted">· {formatCount(section.text.length)} chars</span>
							</span>
						}
					>
						<LongText text={section.text} />
					</Toggle>
				) : (
					<LongText key={index} text={section.text} />
				),
			)}
		</div>
	);
}

function ToolList({ tools }: { tools: ToolDeclaration[] }) {
	return (
		<div className="space-y-1">
			{tools.map((tool, index) =>
				tool.missing ? (
					<BlockView key={`missing:${index}`} block={{ kind: "missing", hash: tool.missing }} />
				) : (
					<div key={`${tool.name}:${index}`} data-tool-decl={tool.name}>
						<Toggle
							className="text-[14px]"
							label={
								<span className="flex min-w-0 items-center gap-2">
									<span className="mono shrink-0">{tool.name}</span>
									{tool.description && <span className="truncate text-[13px] text-muted">{tool.description.split("\n")[0]}</span>}
								</span>
							}
						>
							{tool.description && <LongText text={tool.description} />}
							{tool.parameters !== undefined && <JsonTree value={tool.parameters} className="mt-2" />}
						</Toggle>
					</div>
				),
			)}
		</div>
	);
}

function RawJson({ payload }: { payload: unknown }) {
	const text = useMemo(() => JSON.stringify(payload, null, 2) ?? "", [payload]);
	const [all, setAll] = useState(false);
	const [copied, setCopied] = useState(false);
	const copy = async () => {
		setCopied(await copyText(text));
	};
	const shown = text.length > RAW_LIMIT && !all ? text.slice(0, RAW_LIMIT) : text;
	return (
		<div data-raw-json="">
			<div className="mb-1 flex items-center gap-2 text-[12px] text-muted">
				<span>{formatCount(text.length)} characters</span>
				<button type="button" onClick={() => void copy()} className={cx(BUTTON.secondary, "ml-auto h-7")}>
					{copied ? "Copied" : "Copy JSON"}
				</button>
			</div>
			<pre className="code-block" style={{ maxHeight: "32rem" }}>
				<code>{shown}</code>
			</pre>
			{shown.length < text.length && (
				<button type="button" onClick={() => setAll(true)} className="mt-1 rounded-sm px-1 text-[12px] text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink">
					Show all {text.length.toLocaleString("en-US")} characters
				</button>
			)}
		</div>
	);
}

function Section({ title, children, meta }: { title: string; children: ReactNode; meta?: ReactNode }) {
	return (
		<section className="mt-6">
			<h3 className="mb-2 flex items-center gap-2 border-b border-line pb-1.5 text-[14px] font-semibold text-ink">
				{title}
				{meta}
			</h3>
			{children}
		</section>
	);
}

function RequestBody({
	request,
	normal,
	newFrom,
	previousKnown,
	scrollPane,
}: {
	request: ModelRequest;
	normal: NormalRequest;
	newFrom: number | undefined;
	previousKnown: boolean;
	scrollPane: HTMLElement | null;
}) {
	const newCount = newFrom === undefined ? 0 : normal.messages.length - newFrom;
	return (
		<>
			<div className="flex flex-wrap items-center gap-2">
				<Pill tone={fidelityTone(request.fidelity)} title="Capture fidelity">
					{request.fidelity}
				</Pill>
				<Pill>{SHAPE_LABELS[normal.shape]}</Pill>
				{!request.complete && <Pill tone="red">incomplete</Pill>}
			</div>
			<dl className="mt-3 grid grid-cols-[96px_1fr] gap-y-1 text-[13.5px]">
				{(
					[
						["API", request.api],
						["Model", request.model],
						["Captured", formatDateTime(request.at)],
					] as const
				).map(([label, value]) => (
					<div key={label} className="contents">
						<dt className="text-muted">{label}</dt>
						<dd className="min-w-0 truncate">{value || <span className="text-muted">—</span>}</dd>
					</div>
				))}
			</dl>
			{!request.complete && (
				<div className="mt-4">
					<Callout tone="yellow" title="Incomplete request">
						<div className="text-[14px]">Some blocks of this request have not been uploaded yet, so parts are missing below.</div>
					</Callout>
				</div>
			)}
			{request.fidelity === "context" && (
				<div className="mt-4">
					<Callout title="pi context, not the provider payload">
						<div className="text-[14px]">The provider payload was not exposed for this call; this is the context pi built for it.</div>
					</Callout>
				</div>
			)}
			{normal.shape === "generic" ? (
				<Section title="Payload">
					<JsonTree value={request.payload} />
				</Section>
			) : (
				<>
					<Section title="System prompt" meta={normal.system ? <span className="font-normal">· {formatCount(normal.system.length)} chars</span> : undefined}>
						{normal.systemMissing.map((hash, index) => (
							<BlockView key={`missing:${index}`} block={{ kind: "missing", hash }} />
						))}
						{normal.system ? (
							<SystemPrompt text={normal.system} />
						) : (
							normal.systemMissing.length === 0 && <div className="text-[14px] text-muted italic">None</div>
						)}
					</Section>
					<Section title="Tools">
						{normal.tools.length ? (
							<Toggle label={<span className="text-[14px]">{plural(normal.tools.length, "tool declaration")}</span>}>
								<ToolList tools={normal.tools} />
							</Toggle>
						) : (
							<div className="text-[14px] text-muted italic">None</div>
						)}
					</Section>
					{Object.keys(normal.settings).length > 0 && (
						<Section title="Parameters">
							<JsonTree value={normal.settings} />
						</Section>
					)}
					<Section
						title={`Messages · ${formatCount(normal.messages.length)}`}
						meta={
							<span className="font-normal" data-new-count={newCount}>
								{newFrom !== undefined ? `· ${plural(newCount, "new message")} since the previous request` : previousKnown ? "· first request in this session" : ""}
							</span>
						}
					>
						<MessageList messages={normal.messages} newFrom={newFrom} scrollPane={scrollPane} />
					</Section>
				</>
			)}
			<Section title="Raw JSON">
				<Toggle label={<span className="text-[14px] text-muted">Show the reconstructed request</span>}>
					<RawJson payload={request.payload} />
				</Toggle>
			</Section>
		</>
	);
}

/** Complete requests never change; incomplete ones are refetched whenever the drawer opens again. */
function requestStaleTime(query: Query<ModelRequest>): number {
	return query.state.data?.complete ? Infinity : 0;
}

/** "What the model saw" for one captured request: the drawer's body, also shown in the trajectory inspector. */
export function ContextView({ target, scrollPane }: { target: ContextTarget; scrollPane: HTMLElement | null }) {
	const api = useApi();
	const queryClient = useQueryClient();
	const requestId = target.requestId;
	const legacyRequest = useQuery({
		queryKey: ["request", requestId],
		queryFn: () => api.modelRequest(requestId!),
		enabled: Boolean(requestId),
		staleTime: requestStaleTime,
	});
	const legacyPreviousId = useQuery({
		queryKey: ["previous-request", target.sessionId, target.seq],
		queryFn: () => previousRequestId(api, queryClient, target.sessionId, target.seq),
		enabled: Boolean(requestId),
		staleTime: Infinity,
	});
	const reconstructed = useQuery({
		queryKey: ["reconstructed-context", target.sessionId, target.seq],
		queryFn: () => loadContextAncestry(api, queryClient, target.sessionId, target.seq),
		enabled: !requestId,
		staleTime: Infinity,
	});
	const prevRequestIdToFetch = requestId ? legacyPreviousId.data : reconstructed.data?.previousRequestId;
	const previousFetched = useQuery({
		queryKey: ["request", prevRequestIdToFetch],
		queryFn: () => api.modelRequest(prevRequestIdToFetch!),
		enabled: Boolean(prevRequestIdToFetch),
		staleTime: requestStaleTime,
	});

	const activeRequest = requestId ? legacyRequest.data : (reconstructed.data?.request ?? undefined);
	const previousRequest = prevRequestIdToFetch
		? previousFetched.data
		: (!requestId ? (reconstructed.data?.previousReconstructed ?? undefined) : undefined);

	const normal = useMemo(
		() => (activeRequest ? normalizeRequest(activeRequest.payload, { fidelity: activeRequest.fidelity, api: activeRequest.api }) : undefined),
		[activeRequest],
	);
	const previousNormal = useMemo(
		() => (previousRequest ? normalizeRequest(previousRequest.payload, { fidelity: previousRequest.fidelity, api: previousRequest.api }) : undefined),
		[previousRequest],
	);
	const newFrom = useMemo(
		() => (normal && previousNormal ? newMessageStart(normal.messages, previousNormal.messages) : undefined),
		[normal, previousNormal],
	);

	if (requestId) {
		if (legacyRequest.isPending) return <SkeletonLines lines={6} />;
		if (legacyRequest.isError) return <ErrorState error={legacyRequest.error} onRetry={() => void legacyRequest.refetch()} />;
	} else {
		if (reconstructed.isPending) return <SkeletonLines lines={6} />;
		if (reconstructed.isError) return <ErrorState error={reconstructed.error} onRetry={() => void reconstructed.refetch()} />;
		if (reconstructed.isSuccess && reconstructed.data.request === null) {
			return <p className="text-[14px] text-muted">No request or context snapshot was captured for this call.</p>;
		}
	}
	if (!normal || !activeRequest) return null;
	const previousKnown = requestId
		? legacyPreviousId.isSuccess && legacyPreviousId.data === null
		: reconstructed.isSuccess && reconstructed.data.previousRequestId === null && reconstructed.data.previousReconstructed === null;
	return (
		<RequestBody
			request={activeRequest}
			normal={normal}
			newFrom={newFrom}
			previousKnown={previousKnown}
			scrollPane={scrollPane}
		/>
	);
}

export function ContextDrawer({ target, onClose }: { target: ContextTarget; onClose: () => void }) {
	const [scrollPane, setScrollPane] = useState<HTMLElement | null>(null);

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			// A dialog above the drawer, like the message composer, takes its own Escape.
			if (event.key === "Escape" && !event.defaultPrevented) onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);

	return (
		<aside
			className="fixed inset-y-0 right-0 z-30 flex w-[min(680px,100vw)] flex-col border-l border-line-strong bg-page shadow-float"
			aria-label="What the model saw"
			role="dialog"
			data-context-drawer={target.requestId ?? String(target.seq)}
		>
			<div className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-5">
				<Icon name="eye" className="text-muted" />
				<h2 className="text-[16px] font-semibold">What the model saw</h2>
				<button type="button" onClick={onClose} className={cx(BUTTON.quiet, "ml-auto")} aria-label="Close">
					Close
				</button>
			</div>
			<div ref={setScrollPane} className="min-h-0 flex-1 overflow-y-auto px-5 pt-4 pb-16" data-scroll-pane="">
				<ContextView target={target} scrollPane={scrollPane} />
			</div>
		</aside>
	);
}
