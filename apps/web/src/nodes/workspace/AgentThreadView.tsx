import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type KeyboardEvent } from "react";
import { Icon } from "../../components/icons";
import { Markdown } from "../../components/Markdown";
import { BUTTON, Callout, cx, Pill } from "../../components/ui";
import { classifyImageContent } from "../../lib/safe-image";
import { agentLabel, homePath, type AgentThreadState } from "../client";
import {
	LIMITS,
	sanitize,
	type AgentAttachEntry,
	type AgentCommand,
	type AgentImage,
	type AgentInfo,
	type AgentSignal,
	type AgentThinkingLevel,
	type AgentUIResponse,
	type OversizedSessionEntryStub,
	type PendingAgentUIRequest,
	type SessionEntryRecord,
} from "../contract";
import { AgentLivePanels } from "./AgentLivePanels";
import { agentMark, StatusGlyph } from "./status";

export interface AgentThreadViewProps {
	node: string;
	nodeName: string;
	home: string;
	agent?: AgentInfo;
	thread?: AgentThreadState;
	connected: boolean;
	onAttach: (agentId: string) => void;
	onDetach: (agentId: string) => void;
	onLoadMore?: (agentId: string, beforeEntryId: string) => Promise<void>;
	onReadEntry?: (agentId: string, entryId: string) => Promise<string>;
	onCommand: (agentId: string, command: AgentCommand) => Promise<void>;
	onRespond: (agentId: string, requestId: string, response: AgentUIResponse) => Promise<void>;
	onStop: (agentId: string, signal?: AgentSignal) => Promise<void>;
	onArchive?: (agentId: string, archived: boolean) => Promise<void>;
	onDelete?: (agent: AgentInfo) => void;
	onOpenBrowser?: (agentId: string) => void;
	onOpenShell?: () => void;
}

const THINKING_LEVELS: readonly AgentThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function isOversizedStub(entry: AgentAttachEntry): entry is OversizedSessionEntryStub {
	return "oversized" in entry && entry.oversized === true;
}

function formatBytes(size: number): string {
	if (size < 1024) return `${size} B`;
	if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
	return `${(size / (1024 * 1024)).toFixed(2)} MiB`;
}

function extractTextFromContent(content: unknown): {
	text: string;
	thinking: string;
	images: AgentImage[];
	toolCalls: Array<{ id: string; name: string; args?: unknown }>;
} {
	if (typeof content === "string") return { text: content, thinking: "", images: [], toolCalls: [] };
	if (!Array.isArray(content)) return { text: "", thinking: "", images: [], toolCalls: [] };
	const textParts: string[] = [];
	const thinkingParts: string[] = [];
	const images: AgentImage[] = [];
	const toolCalls: Array<{ id: string; name: string; args?: unknown }> = [];
	for (const block of content) {
		const item = asRecord(block);
		if (!item) continue;
		if (item.type === "text" && typeof item.text === "string") textParts.push(item.text);
		else if (item.type === "thinking" && typeof item.thinking === "string") thinkingParts.push(item.thinking);
		else if (item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string") {
			images.push({ type: "image", data: item.data, mimeType: item.mimeType });
		} else if (item.type === "toolCall" && typeof item.name === "string") {
			toolCalls.push({
				id: typeof item.id === "string" ? item.id : `tc-${toolCalls.length}`,
				name: sanitize(item.name),
				args: item.arguments ?? item.args,
			});
		}
	}
	return { text: textParts.join(""), thinking: thinkingParts.join("\n"), images, toolCalls };
}

function readFileAsAgentImage(file: File): Promise<AgentImage> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => {
			const result = typeof reader.result === "string" ? reader.result : "";
			const comma = result.indexOf(",");
			if (comma < 0) return reject(new Error("Invalid image data"));
			resolve({
				type: "image",
				data: result.slice(comma + 1),
				mimeType: file.type || "image/png",
			});
		};
		reader.onerror = () => reject(reader.error ?? new Error("Failed to read image"));
		reader.readAsDataURL(file);
	});
}

// =========================================================================
// Native Structured React Approval Cards (`(agentId, requestId)` keyed)
// =========================================================================

export function ApprovalCard({
	agentId,
	request,
	onRespond,
}: {
	agentId: string;
	request: PendingAgentUIRequest;
	onRespond: (requestId: string, response: AgentUIResponse) => Promise<void>;
}) {
	const [inputValue, setInputValue] = useState(request.method === "editor" ? (request.prefill ?? "") : "");
	const [note, setNote] = useState("");
	const [selectedFindings, setSelectedFindings] = useState<string[]>(() =>
		request.method === "findings_picker"
			? request.payload.findings.filter((f) => f.recommended !== false).map((f) => f.id)
			: [],
	);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const dirtyRef = useRef(false);
	const prefill = request.method === "editor" ? (request.prefill ?? "") : undefined;

	useEffect(() => {
		if (request.method === "editor" && !dirtyRef.current) {
			setInputValue(prefill ?? "");
		}
	}, [prefill, request.method]);

	const submit = async (response: AgentUIResponse) => {
		setBusy(true);
		setError(undefined);
		try {
			await onRespond(request.id, response);
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : String(failure));
			setBusy(false);
		}
	};

	const toggleFinding = (id: string) => {
		setSelectedFindings((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
	};

	return (
		<div
			className="rounded-md border border-yellow-glyph/45 bg-sidebar p-3.5 shadow-sm"
			data-agent-approval={request.id}
			data-agent-id={agentId}
			data-approval-method={request.method}
		>
			<div className="flex items-start justify-between gap-2">
				<div>
					<div className="text-[11px] font-semibold uppercase tracking-wide text-yellow">
						{request.method === "diff_review"
							? "Diff Review"
							: request.method === "findings_picker"
								? "Findings Picker"
								: request.method === "herder_review"
									? `Herder Review${request.payload.kind ? ` · ${request.payload.kind}` : ""}`
									: `Approval required (${request.method})`}
					</div>
					<h3 className="mt-0.5 text-[13.5px] font-semibold text-ink">{request.title || "Agent request"}</h3>
				</div>
				<span className="font-mono text-[10.5px] text-subtle">{request.id}</span>
			</div>

			{request.method === "diff_review" && (
				<div className="mt-2.5 space-y-2.5" data-card-diff-review="">
					<div className="flex flex-wrap items-center gap-2 text-[12px]">
						<code className="code-chip font-mono">{request.payload.path}</code>
						{request.payload.tool && <Pill>{request.payload.tool}</Pill>}
						{request.payload.existed === false && <Pill tone="green">new file</Pill>}
					</div>
					{request.payload.lintError && (
						<div className="rounded-sm border border-red/30 bg-red/10 px-2.5 py-1.5 text-[12px] text-red">
							{request.payload.lintError}
						</div>
					)}
					{request.payload.diff ? (
						<pre className="max-h-72 overflow-auto rounded-sm border border-line bg-page p-2.5 font-mono text-[11.5px] leading-relaxed">
							{request.payload.diff}
						</pre>
					) : (
						<div className="grid gap-2 md:grid-cols-2">
							<div>
								<div className="mb-1 text-[11px] font-medium text-subtle">Before</div>
								<pre className="max-h-60 overflow-auto rounded-sm border border-line bg-page p-2 font-mono text-[11px]">
									{request.payload.before || "(empty)"}
								</pre>
							</div>
							<div>
								<div className="mb-1 text-[11px] font-medium text-subtle">After</div>
								<pre className="max-h-60 overflow-auto rounded-sm border border-line bg-page p-2 font-mono text-[11px]">
									{request.payload.after || "(empty)"}
								</pre>
							</div>
						</div>
					)}
					<input
						type="text"
						value={note}
						onChange={(e) => setNote(e.target.value)}
						placeholder="Optional review note…"
						disabled={busy}
						aria-label="Diff review note"
						className="h-8 w-full rounded-[4px] border border-line-strong bg-page px-2.5 text-[12.5px] text-ink outline-none focus:border-accent"
						data-diff-review-note=""
					/>
					<div className="flex flex-wrap gap-2">
						<button
							type="button"
							disabled={busy}
							onClick={() => void submit({ choice: "apply", ...(note.trim() ? { note: note.trim() } : {}) })}
							className={cx(BUTTON.primary, "h-7 text-[12.5px]")}
							data-diff-apply=""
						>
							Apply
						</button>
						<button
							type="button"
							disabled={busy}
							onClick={() => void submit({ choice: "approve", ...(note.trim() ? { note: note.trim() } : {}) })}
							className={cx(BUTTON.secondary, "h-7 text-[12.5px]")}
							data-diff-approve=""
						>
							Approve
						</button>
						<button
							type="button"
							disabled={busy}
							onClick={() => void submit({ choice: "reject", ...(note.trim() ? { note: note.trim() } : {}) })}
							className={cx(BUTTON.secondary, "h-7 text-[12.5px] text-red")}
							data-diff-reject=""
						>
							Reject
						</button>
						<button
							type="button"
							disabled={busy}
							onClick={() => void submit({ cancelled: true })}
							className={cx(BUTTON.quiet, "h-7 text-[12.5px]")}
							data-approval-cancel=""
						>
							Cancel
						</button>
					</div>
				</div>
			)}

			{request.method === "findings_picker" && (
				<div className="mt-2.5 space-y-2.5" data-card-findings-picker="">
					{request.payload.title && <p className="text-[12.5px] text-muted">{request.payload.title}</p>}
					<ul className="max-h-64 space-y-1.5 overflow-y-auto">
						{request.payload.findings.map((finding) => {
							const checked = selectedFindings.includes(finding.id);
							return (
								<li key={finding.id} className="rounded-sm border border-line bg-page px-2.5 py-2">
									<label className="flex cursor-pointer items-start gap-2">
										<input
											type="checkbox"
											checked={checked}
											disabled={busy}
											onChange={() => toggleFinding(finding.id)}
											className="mt-0.5 size-3.5 accent-accent"
											data-finding-checkbox={finding.id}
										/>
										<span className="min-w-0 flex-1">
											<span className="flex flex-wrap items-center gap-1.5 text-[12.5px] font-medium text-ink">
												<span>{finding.title}</span>
												{finding.kind && <Pill>{finding.kind}</Pill>}
												{finding.effort && <Pill>effort: {finding.effort}</Pill>}
												{finding.risk && <Pill tone={finding.risk === "high" ? "red" : "neutral"}>risk: {finding.risk}</Pill>}
												{finding.recommended && <Pill tone="green">recommended</Pill>}
											</span>
											<p className="mt-0.5 text-[12px] text-muted">{finding.summary}</p>
											{finding.evidence && (
												<p className="mt-0.5 font-mono text-[11px] text-subtle">{finding.evidence}</p>
											)}
										</span>
									</label>
								</li>
							);
						})}
					</ul>
					<input
						type="text"
						value={note}
						onChange={(e) => setNote(e.target.value)}
						placeholder="Optional instructions for selected findings…"
						disabled={busy}
						aria-label="Findings picker note"
						className="h-8 w-full rounded-[4px] border border-line-strong bg-page px-2.5 text-[12.5px] text-ink outline-none focus:border-accent"
						data-findings-note=""
					/>
					<div className="flex flex-wrap gap-2">
						<button
							type="button"
							disabled={busy}
							onClick={() =>
								void submit({ selected: selectedFindings, ...(note.trim() ? { note: note.trim() } : {}) })
							}
							className={cx(BUTTON.primary, "h-7 text-[12.5px]")}
							data-findings-submit=""
						>
							Apply Selected ({selectedFindings.length})
						</button>
						<button
							type="button"
							disabled={busy}
							onClick={() => void submit({ cancelled: true })}
							className={cx(BUTTON.quiet, "h-7 text-[12.5px]")}
							data-approval-cancel=""
						>
							Cancel
						</button>
					</div>
				</div>
			)}

			{request.method === "herder_review" && (
				<div className="mt-2.5 space-y-2.5" data-card-herder-review="">
					{(request.payload.markdown || request.payload.body || request.payload.summary) && (
						<div className="max-h-72 overflow-y-auto rounded-sm border border-line bg-page p-3 text-[13px]">
							<Markdown text={request.payload.markdown ?? request.payload.body ?? request.payload.summary ?? ""} />
						</div>
					)}
					{request.payload.footerNote && <p className="text-[11.5px] text-subtle">{request.payload.footerNote}</p>}
					{request.payload.allowNote !== false && (
						<input
							type="text"
							value={note}
							onChange={(e) => setNote(e.target.value)}
							placeholder="Optional feedback or revision note…"
							disabled={busy}
							aria-label="Herder review note"
							className="h-8 w-full rounded-[4px] border border-line-strong bg-page px-2.5 text-[12.5px] text-ink outline-none focus:border-accent"
							data-herder-review-note=""
						/>
					)}
					<div className="flex flex-wrap gap-2">
						<button
							type="button"
							disabled={busy}
							onClick={() => void submit({ choice: "approve", ...(note.trim() ? { note: note.trim() } : {}) })}
							className={cx(BUTTON.primary, "h-7 text-[12.5px]")}
							data-herder-approve=""
						>
							Approve
						</button>
						<button
							type="button"
							disabled={busy}
							onClick={() => void submit({ choice: "reject", ...(note.trim() ? { note: note.trim() } : {}) })}
							className={cx(BUTTON.secondary, "h-7 text-[12.5px] text-red")}
							data-herder-reject=""
						>
							Reject
						</button>
						<button
							type="button"
							disabled={busy}
							onClick={() => void submit({ cancelled: true })}
							className={cx(BUTTON.quiet, "h-7 text-[12.5px]")}
							data-approval-cancel=""
						>
							Cancel
						</button>
					</div>
				</div>
			)}

			{request.method === "confirm" && request.message && (
				<p className="mt-1.5 whitespace-pre-wrap text-[12.5px] text-muted">{request.message}</p>
			)}
			{request.method === "select" && (
				<div className="mt-2.5 flex flex-wrap gap-1.5">
					{request.options.map((opt) => (
						<button
							key={opt}
							type="button"
							disabled={busy}
							onClick={() => void submit({ value: opt })}
							className={cx(BUTTON.secondary, "h-7 text-[12.5px]")}
							data-approval-option={opt}
						>
							{opt}
						</button>
					))}
					<button
						type="button"
						disabled={busy}
						onClick={() => void submit({ cancelled: true })}
						className={cx(BUTTON.quiet, "h-7 text-[12.5px]")}
						data-approval-cancel=""
					>
						Cancel
					</button>
				</div>
			)}
			{request.method === "confirm" && (
				<div className="mt-3 flex flex-wrap gap-2">
					<button
						type="button"
						disabled={busy}
						onClick={() => void submit({ confirmed: true })}
						className={cx(BUTTON.primary, "h-7 text-[12.5px]")}
						data-approval-approve=""
					>
						Approve
					</button>
					<button
						type="button"
						disabled={busy}
						onClick={() => void submit({ confirmed: false })}
						className={cx(BUTTON.secondary, "h-7 text-[12.5px]")}
						data-approval-deny=""
					>
						Deny
					</button>
					<button
						type="button"
						disabled={busy}
						onClick={() => void submit({ cancelled: true })}
						className={cx(BUTTON.quiet, "h-7 text-[12.5px]")}
						data-approval-cancel=""
					>
						Cancel
					</button>
				</div>
			)}
			{request.method === "input" && (
				<form
					className="mt-2.5 flex items-center gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						void submit({ value: inputValue });
					}}
				>
					<input
						type="text"
						value={inputValue}
						placeholder={request.placeholder ?? "Enter response…"}
						disabled={busy}
						onChange={(event) => {
							dirtyRef.current = true;
							setInputValue(event.target.value);
						}}
						className="h-8 min-w-0 flex-1 rounded-[4px] border border-line-strong bg-page px-2.5 text-[13px] text-ink outline-none focus:border-accent"
						data-approval-input=""
					/>
					<button type="submit" disabled={busy} className={cx(BUTTON.primary, "h-8 text-[12.5px]")} data-approval-submit="">
						Submit
					</button>
					<button
						type="button"
						disabled={busy}
						onClick={() => void submit({ cancelled: true })}
						className={cx(BUTTON.quiet, "h-8 text-[12.5px]")}
						data-approval-cancel=""
					>
						Cancel
					</button>
				</form>
			)}
			{request.method === "editor" && (
				<form
					className="mt-2.5 space-y-2"
					onSubmit={(event) => {
						event.preventDefault();
						void submit({ value: inputValue });
					}}
				>
					<textarea
						value={inputValue}
						disabled={busy}
						rows={4}
						onChange={(event) => {
							dirtyRef.current = true;
							setInputValue(event.target.value);
						}}
						className="w-full rounded-[4px] border border-line-strong bg-page p-2 font-mono text-[12.5px] text-ink outline-none focus:border-accent"
						data-approval-editor=""
					/>
					<div className="flex gap-2">
						<button type="submit" disabled={busy} className={cx(BUTTON.primary, "h-7 text-[12.5px]")} data-approval-submit="">
							Submit
						</button>
						<button
							type="button"
							disabled={busy}
							onClick={() => void submit({ cancelled: true })}
							className={cx(BUTTON.quiet, "h-7 text-[12.5px]")}
							data-approval-cancel=""
						>
							Cancel
						</button>
					</div>
				</form>
			)}
			{error && (
				<p role="alert" className="mt-2 text-[12px] text-red" data-approval-error="">
					{error}
				</p>
			)}
		</div>
	);
}

// =========================================================================
// DAG Session Entry Renderer
// =========================================================================

function SessionEntryView({
	entry,
	loadedContent,
	loadingEntry,
	connected,
	onReadEntry,
	onFork,
	onNavigateTree,
}: {
	entry: AgentAttachEntry;
	loadedContent?: string;
	loadingEntry: boolean;
	connected: boolean;
	onReadEntry?: (entryId: string) => void;
	onFork: (entryId: string) => void;
	onNavigateTree: (targetId: string) => void;
}) {
	if (isOversizedStub(entry)) {
		return (
			<div className="rounded-md border border-line bg-sidebar/70 p-3 text-[12.5px]" data-oversized-entry={entry.id}>
				<div className="flex flex-wrap items-center gap-2">
					<Pill tone="yellow">Oversized entry</Pill>
					<span className="font-mono text-[11px] text-subtle">{entry.type}</span>
					<span className="tnum text-[11.5px] text-muted">{formatBytes(entry.byteLength)}</span>
					{!loadedContent && onReadEntry && (
						<button
							type="button"
							disabled={!connected || loadingEntry}
							onClick={() => onReadEntry(entry.id)}
							className={cx(BUTTON.secondary, "ml-auto h-6 px-2 text-[11.5px]")}
							data-load-oversized={entry.id}
						>
							{loadingEntry ? "Streaming chunks…" : "Load full entry"}
						</button>
					)}
				</div>
				{loadedContent ? (
					<pre className="mt-2 max-h-96 overflow-auto rounded-sm border border-line bg-page p-2 font-mono text-[11.5px] whitespace-pre-wrap" data-oversized-loaded={entry.id}>
						{loadedContent}
					</pre>
				) : (
					<pre className="mt-2 overflow-x-auto font-mono text-[11.5px] whitespace-pre-wrap text-muted">
						{sanitize(entry.preview)}
					</pre>
				)}
			</div>
		);
	}

	const rec = entry as SessionEntryRecord;
	const msg = asRecord(rec.message);
	const role = typeof msg?.role === "string" ? msg.role : rec.type;

	const treeActions = (
		<div className="mt-1.5 flex items-center gap-2 opacity-0 transition-opacity group-hover/entry:opacity-100 focus-within:opacity-100">
			<button
				type="button"
				disabled={!connected}
				onClick={() => onFork(rec.id)}
				className="text-[11px] text-subtle hover:text-ink"
				data-entry-fork={rec.id}
			>
				Fork here
			</button>
			<button
				type="button"
				disabled={!connected}
				onClick={() => onNavigateTree(rec.id)}
				className="text-[11px] text-subtle hover:text-ink"
				data-entry-navigate={rec.id}
			>
				Navigate branch
			</button>
		</div>
	);

	if (role === "user") {
		const { text, images } = extractTextFromContent(msg?.content);
		return (
			<div className="group/entry ml-auto max-w-[85%] rounded-md border border-line bg-accent-soft px-3 py-2 text-[13px]" data-agent-user-prompt="" data-entry-id={rec.id}>
				{text && <p className="whitespace-pre-wrap">{text}</p>}
				{images.length > 0 && <p className="mt-1 text-[11.5px] text-muted">{images.length} attached image(s)</p>}
				{treeActions}
			</div>
		);
	}

	if (role === "assistant") {
		const { text, thinking, toolCalls } = extractTextFromContent(msg?.content);
		return (
			<div className="group/entry space-y-2 rounded-md border border-line bg-raised px-3.5 py-2.5 text-[13.5px]" data-agent-assistant="" data-entry-id={rec.id}>
				{thinking && (
					<details className="rounded-sm border border-line bg-sidebar/60 px-2.5 py-1.5 text-[12px] text-muted" data-thinking-block="">
						<summary className="cursor-pointer font-medium">Thinking</summary>
						<pre className="mt-1.5 whitespace-pre-wrap font-mono text-[11.5px]">{thinking}</pre>
					</details>
				)}
				{text && <Markdown text={text} />}
				{toolCalls.length > 0 && (
					<div className="space-y-1">
						{toolCalls.map((tc) => (
							<div key={tc.id} className="rounded-sm border border-line bg-sidebar/50 px-2.5 py-1 text-[12px]">
								<span className="font-mono font-medium text-ink">{tc.name}</span>
							</div>
						))}
					</div>
				)}
				{treeActions}
			</div>
		);
	}

	if (role === "toolResult") {
		const toolName = sanitize(typeof msg?.toolName === "string" ? msg.toolName : "tool");
		const isError = msg?.isError === true;
		const { text } = extractTextFromContent(msg?.content);
		return (
			<details className="rounded-md border border-line bg-sidebar/50 px-3 py-2 text-[12px]" data-agent-tool-result={rec.id}>
				<summary className="flex cursor-pointer items-center gap-2">
					<span className="font-mono font-medium text-ink">{toolName}</span>
					<Pill tone={isError ? "red" : "green"}>{isError ? "error" : "ok"}</Pill>
				</summary>
				{text && <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap font-mono text-[11.5px] text-muted">{text}</pre>}
			</details>
		);
	}

	if (rec.type === "compaction") {
		return (
			<div className="rounded-sm border border-line bg-soft px-3 py-1.5 text-[12px] text-muted" data-entry-compaction={rec.id}>
				Context compacted
			</div>
		);
	}

	return null;
}

// =========================================================================
// Main `AgentThreadView`
// =========================================================================

export function AgentThreadView({
	node,
	nodeName,
	home,
	agent,
	thread,
	connected,
	onAttach,
	onDetach,
	onLoadMore,
	onReadEntry,
	onCommand,
	onRespond,
	onStop,
	onArchive,
	onDelete,
	onOpenBrowser,
	onOpenShell,
}: AgentThreadViewProps) {
	const agentId = agent?.agentId;
	const onAttachRef = useRef(onAttach);
	onAttachRef.current = onAttach;
	const onDetachRef = useRef(onDetach);
	onDetachRef.current = onDetach;
	useEffect(() => {
		if (!connected || !agentId) return;
		onAttachRef.current(agentId);
		return () => onDetachRef.current(agentId);
	}, [agentId, connected, node]);

	const [draft, setDraft] = useState("");
	const [images, setImages] = useState<AgentImage[]>([]);
	const [delivery, setDelivery] = useState<"steer" | "follow_up">("steer");
	const [sending, setSending] = useState(false);
	const [loadingMore, setLoadingMore] = useState(false);
	const [loadingEntries, setLoadingEntries] = useState<ReadonlySet<string>>(() => new Set());
	const [commandError, setCommandError] = useState<string>();
	const [showModelPicker, setShowModelPicker] = useState(false);
	const [providerInput, setProviderInput] = useState(agent?.provider ?? "");
	const [modelInput, setModelInput] = useState(agent?.model ?? "");
	const composingRef = useRef(false);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const prevAgentIdRef = useRef(agentId);

	useEffect(() => {
		if (prevAgentIdRef.current !== agentId) {
			prevAgentIdRef.current = agentId;
			setDraft("");
			setImages([]);
			setDelivery("steer");
			setSending(false);
			setCommandError(undefined);
			setShowModelPicker(false);
			setProviderInput(agent?.provider ?? "");
			setModelInput(agent?.model ?? "");
		}
	}, [agent?.model, agent?.provider, agentId]);

	const entries = thread?.entries ?? [];
	const streamingMessages = thread?.streamingMessages ?? [];
	const bashExecutions = thread?.bashExecutions ?? [];
	const notices = thread?.notices ?? [];
	const pendingRequests = useMemo(() => agent?.pendingRequests ?? [], [agent?.pendingRequests]);

	useEffect(() => {
		const el = scrollRef.current;
		if (el) el.scrollTop = el.scrollHeight;
	}, [entries.length, streamingMessages.length, bashExecutions.length, pendingRequests.length]);

	if (!agent) {
		return (
			<div className="flex flex-1 items-center justify-center p-8 text-[13px] text-subtle" data-agent-missing="">
				Agent session is not available on {nodeName}.
			</div>
		);
	}

	const runState = thread?.runState ?? agent.runState;
	const running = runState === "running" || runState === "waiting_approval" || runState === "queued";
	const interrupted = runState === "interrupted" || Boolean(thread?.hostExit);
	const canSend = connected && !sending && (draft.trim().length > 0 || images.length > 0);

	const runCmd = async (command: AgentCommand) => {
		setCommandError(undefined);
		try {
			await onCommand(agent.agentId, command);
		} catch (failure) {
			setCommandError(failure instanceof Error ? failure.message : String(failure));
		}
	};

	const appendFiles = async (files: FileList | File[]) => {
		const next: AgentImage[] = [];
		for (const file of Array.from(files)) {
			if (!file.type.startsWith("image/")) continue;
			if (images.length + next.length >= LIMITS.maxAgentImages) break;
			try {
				next.push(await readFileAsAgentImage(file));
			} catch {
				// Ignore unreadable file.
			}
		}
		if (next.length) setImages((current) => [...current, ...next].slice(0, LIMITS.maxAgentImages));
	};

	const onFileChange = (event: ChangeEvent<HTMLInputElement>) => {
		if (event.target.files) void appendFiles(event.target.files);
		event.target.value = "";
	};

	const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
		const pastedFiles = [...event.clipboardData.files].filter((f) => f.type.startsWith("image/"));
		if (pastedFiles.length > 0) void appendFiles(pastedFiles);
	};

	const sendCommand = async () => {
		if (!canSend) return;
		const rawDraft = draft;
		const prevImages = [...images];
		const message = draft.trim() || "(image)";
		const attachedImages = images.length > 0 ? [...images] : undefined;
		const command: AgentCommand = running
			? { type: delivery, message, ...(attachedImages ? { images: attachedImages } : {}) }
			: { type: "prompt", message, ...(attachedImages ? { images: attachedImages } : {}) };
		setSending(true);
		setCommandError(undefined);
		setDraft("");
		setImages([]);
		try {
			await onCommand(agent.agentId, command);
		} catch (failure) {
			setDraft((current) => (current === "" ? rawDraft : current));
			if (prevImages.length > 0) setImages((current) => (current.length === 0 ? prevImages : current));
			setCommandError(failure instanceof Error ? failure.message : String(failure));
		} finally {
			setSending(false);
		}
	};

	const onComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key === "Enter" && !event.shiftKey) {
			if (composingRef.current || event.nativeEvent.isComposing) return;
			event.preventDefault();
			void sendCommand();
		}
	};

	const handleLoadMore = async () => {
		if (!onLoadMore || !entries[0] || loadingMore) return;
		setLoadingMore(true);
		setCommandError(undefined);
		try {
			await onLoadMore(agent.agentId, entries[0].id);
		} catch (failure) {
			setCommandError(failure instanceof Error ? failure.message : String(failure));
		} finally {
			setLoadingMore(false);
		}
	};

	const handleReadEntry = async (entryId: string) => {
		if (!onReadEntry || loadingEntries.has(entryId)) return;
		setLoadingEntries((prev) => new Set(prev).add(entryId));
		try {
			await onReadEntry(agent.agentId, entryId);
		} catch (failure) {
			setCommandError(failure instanceof Error ? failure.message : String(failure));
		} finally {
			setLoadingEntries((prev) => {
				const next = new Set(prev);
				next.delete(entryId);
				return next;
			});
		}
	};

	const mark = agentMark({ ...agent, runState });
	const statusLabel: Record<typeof runState, string> = {
		idle: "Idle",
		running: "Running",
		waiting_input: "Ready",
		waiting_approval: "Waiting for approval",
		interrupted: "Interrupted",
		hibernated: "Hibernated",
		queued: "Queued",
	};

	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col bg-page text-ink" data-agent-thread={agent.agentId}>
			<header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-sidebar/60 px-4 py-2 text-[12.5px]">
				<StatusGlyph mark={mark} size={12} />
				<span className="font-semibold text-ink" data-agent-title="">
					{agentLabel(agent)}
				</span>
				<span className="rounded-sm border border-line bg-page px-1.5 py-0.5 text-[11px] font-medium text-muted" data-agent-status={runState}>
					{statusLabel[runState]}
				</span>
				<span className="truncate font-mono text-[11.5px] text-subtle" title={agent.cwd}>
					{homePath(agent.cwd, home)}
				</span>
				<button
					type="button"
					disabled={!connected}
					onClick={() => {
						setProviderInput(agent.provider ?? "");
						setModelInput(agent.model ?? "");
						setShowModelPicker((v) => !v);
					}}
					className="mono rounded-sm border border-line bg-code px-1.5 py-0.5 text-[11px] text-muted hover:text-ink"
					title="Switch model (set_model)"
					data-agent-model-btn=""
				>
					{agent.model ? (agent.provider ? `${agent.provider}/${agent.model}` : agent.model) : "Set model"}
				</button>
				<select
					aria-label="Thinking level"
					value={(agent.thinking as AgentThinkingLevel) || "medium"}
					disabled={!connected}
					onChange={(e) => void runCmd({ type: "set_thinking_level", level: e.target.value as AgentThinkingLevel })}
					className="h-6 rounded-sm border border-line bg-page px-1.5 text-[11px] text-muted outline-none focus:border-accent"
					data-agent-thinking-select=""
				>
					{THINKING_LEVELS.map((lvl) => (
						<option key={lvl} value={lvl}>
							thinking: {lvl}
						</option>
					))}
				</select>
				{agent.pid !== undefined && <span className="text-[11px] text-subtle tabular-nums">pid {agent.pid}</span>}
				<div className="ml-auto flex flex-wrap items-center gap-1.5">
					{onOpenBrowser && (
						<button
							type="button"
							disabled={!connected}
							onClick={() => onOpenBrowser(agent.agentId)}
							className={cx(BUTTON.quiet, "h-7 px-2 text-[12px]")}
							title="Open BrowserTab for this agent"
							data-open-browser-tab=""
						>
							<Icon name="globe" size={13} />
							Browser
						</button>
					)}
					{onOpenShell && (
						<button
							type="button"
							disabled={!connected}
							onClick={onOpenShell}
							className={cx(BUTTON.quiet, "h-7 px-2 text-[12px]")}
							title="Open auxiliary ShellTab"
							data-open-shell-tab=""
						>
							<Icon name="terminal" size={13} />
							Shell
						</button>
					)}
					<button
						type="button"
						disabled={!connected}
						onClick={() => void runCmd({ type: "compact" })}
						className={cx(BUTTON.quiet, "h-7 px-2 text-[12px]")}
						data-agent-compact=""
					>
						Compact
					</button>
					<button
						type="button"
						disabled={!connected}
						onClick={() => void runCmd({ type: "new_session", parentSession: agent.sessionId })}
						className={cx(BUTTON.quiet, "h-7 px-2 text-[12px]")}
						data-agent-new-session=""
					>
						New Session
					</button>
					{onArchive && (
						<button
							type="button"
							disabled={!connected}
							onClick={() => void onArchive(agent.agentId, !agent.archived).catch((err) => setCommandError(String(err)))}
							className={cx(BUTTON.quiet, "h-7 px-2 text-[12px]")}
							data-agent-archive=""
						>
							{agent.archived ? "Unarchive" : "Archive"}
						</button>
					)}
					{onDelete && (
						<button
							type="button"
							onClick={() => onDelete(agent)}
							className={cx(BUTTON.quiet, "h-7 px-2 text-[12px] text-red")}
							data-agent-delete=""
						>
							Delete
						</button>
					)}
					{running && (
						<button
							type="button"
							disabled={!connected}
							onClick={() => void runCmd({ type: "abort" })}
							className={cx(BUTTON.secondary, "h-7 px-2 text-[12px]")}
							data-agent-abort=""
						>
							Abort
						</button>
					)}
					{running && (
						<button
							type="button"
							disabled={!connected}
							onClick={() => void onStop(agent.agentId, "SIGTERM").catch((err) => setCommandError(String(err)))}
							className={cx(BUTTON.secondary, "h-7 px-2 text-[12px] text-red")}
							data-agent-stop=""
						>
							Stop
						</button>
					)}
				</div>
			</header>

			{showModelPicker && (
				<form
					className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-soft px-4 py-2 text-[12px]"
					onSubmit={(e) => {
						e.preventDefault();
						if (!providerInput.trim() || !modelInput.trim()) return;
						void runCmd({ type: "set_model", provider: providerInput.trim(), modelId: modelInput.trim() }).then(() =>
							setShowModelPicker(false),
						);
					}}
					data-agent-model-form=""
				>
					<input
						type="text"
						value={providerInput}
						onChange={(e) => setProviderInput(e.target.value)}
						placeholder="provider (e.g. anthropic)"
						aria-label="Model provider"
						className="h-7 rounded-[4px] border border-line-strong bg-page px-2 text-[12px]"
						data-model-provider-input=""
					/>
					<input
						type="text"
						value={modelInput}
						onChange={(e) => setModelInput(e.target.value)}
						placeholder="model id (e.g. claude-sonnet-4)"
						aria-label="Model ID"
						className="h-7 rounded-[4px] border border-line-strong bg-page px-2 text-[12px]"
						data-model-id-input=""
					/>
					<button type="submit" className={cx(BUTTON.primary, "h-7 px-2.5 text-[12px]")} data-model-apply="">
						Apply Model
					</button>
					<button type="button" onClick={() => setShowModelPicker(false)} className={cx(BUTTON.quiet, "h-7 px-2 text-[12px]")}>
						Cancel
					</button>
				</form>
			)}

			{interrupted && (
				<div className="shrink-0 border-b border-line bg-red/5 px-4 py-2.5" data-agent-interrupted="">
					<Callout tone="red" title="Agent worker exited unexpectedly (interrupted)">
						<div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
							<span>
								{thread?.hostExit
									? `Worker exited${thread.hostExit.code !== null ? ` with code ${thread.hostExit.code}` : ""}${thread.hostExit.signal ? ` (${thread.hostExit.signal})` : ""}. `
									: ""}
								Pending tool calls were not auto-replayed to protect against duplicate side effects.
							</span>
							<button
								type="button"
								disabled={!connected || sending}
								onClick={() => void runCmd({ type: "prompt", message: "Continue" })}
								className={cx(BUTTON.primary, "h-7 px-3 text-[12px]")}
								data-agent-continue=""
							>
								Continue
							</button>
						</div>
					</Callout>
				</div>
			)}

			<div ref={scrollRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4 select-text" data-agent-stream="">
				{thread?.hasMoreBefore && entries.length > 0 && onLoadMore && (
					<div className="flex justify-center">
						<button
							type="button"
							disabled={!connected || loadingMore}
							onClick={() => void handleLoadMore()}
							className={cx(BUTTON.secondary, "h-7 px-3 text-[12px]")}
							data-agent-load-more=""
						>
							{loadingMore ? "Loading earlier entries…" : "Load earlier entries"}
						</button>
					</div>
				)}

				{entries.length === 0 && streamingMessages.length === 0 && bashExecutions.length === 0 && (
					<p className="text-[13px] text-subtle" data-agent-empty="">
						{runState === "hibernated"
							? "This session is hibernated at 0 MB RAM. Send a prompt below to wake it."
							: "Send a prompt below to start working with this agent."}
					</p>
				)}

				{entries.map((entry) => (
					<SessionEntryView
						key={entry.id}
						entry={entry}
						loadedContent={thread?.loadedEntries[entry.id]}
						loadingEntry={loadingEntries.has(entry.id)}
						connected={connected}
						{...(onReadEntry ? { onReadEntry: (id) => void handleReadEntry(id) } : {})}
						onFork={(entryId) => void runCmd({ type: "fork", entryId })}
						onNavigateTree={(targetId) => void runCmd({ type: "navigate_tree", targetId })}
					/>
				))}

				{streamingMessages.map((msg) => (
					<div key={msg.messageId} className="space-y-2 rounded-md border border-line bg-raised px-3.5 py-2.5 text-[13.5px]" data-agent-streaming={msg.messageId}>
						{msg.thinking && (
							<details open className="rounded-sm border border-line bg-sidebar/60 px-2.5 py-1.5 text-[12px] text-muted" data-thinking-block="">
								<summary className="cursor-pointer font-medium">Thinking…</summary>
								<pre className="mt-1.5 whitespace-pre-wrap font-mono text-[11.5px]">{msg.thinking}</pre>
							</details>
						)}
						{msg.text && <Markdown text={msg.text} />}
						<span className="inline-block text-[11.5px] text-subtle">Streaming…</span>
					</div>
				))}

				{bashExecutions.map((bash) => (
					<div key={bash.id} className="rounded-md border border-line bg-sidebar/60 p-3 text-[12px]" data-bash-stream={bash.id}>
						<div className="font-mono font-medium text-ink">$ {bash.command ?? "bash"}</div>
						{bash.stdout && <pre className="mt-1.5 max-h-60 overflow-auto whitespace-pre-wrap font-mono text-[11.5px] text-ink">{bash.stdout}</pre>}
						{bash.stderr && <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap font-mono text-[11.5px] text-red">{bash.stderr}</pre>}
					</div>
				))}

				{notices.map((n) => (
					<Callout key={n.id} tone={n.tone === "error" ? "red" : undefined} title={n.title}>
						{n.message}
					</Callout>
				))}

				{pendingRequests.length > 0 && (
					<div className="space-y-2" data-agent-approvals="">
						{pendingRequests.map((request) => (
							<ApprovalCard
								key={`${agent.agentId}:${request.id}`}
								agentId={agent.agentId}
								request={request}
								onRespond={(requestId, response) => onRespond(agent.agentId, requestId, response)}
							/>
						))}
					</div>
				)}
			</div>

			<AgentLivePanels
				subagentsTelemetry={thread?.subagentsTelemetry}
				herderRuns={thread?.herderRuns}
				processes={thread?.processes}
			/>

			<div className="shrink-0 border-t border-line bg-sidebar/40 px-4 py-3">
				{commandError && (
					<p role="alert" className="mb-2 text-[12px] text-red" data-agent-command-error="">
						{commandError}
					</p>
				)}
				{images.length > 0 && (
					<div className="mb-2 flex flex-wrap gap-2" data-agent-image-previews="">
						{images.map((img, index) => {
							const check = classifyImageContent(img);
							const safeUrl = check.kind === "allowed" ? check.src : undefined;
							return (
								<div key={`${img.mimeType}-${index}`} className="relative flex items-center gap-1.5 rounded-sm border border-line bg-page p-1 text-[11.5px]">
									{safeUrl && <img src={safeUrl} alt="" className="size-8 rounded-xs object-cover" />}
									<button
										type="button"
										onClick={() => setImages((current) => current.filter((_, i) => i !== index))}
										className="text-muted hover:text-ink"
										aria-label="Remove attached image"
									>
										×
									</button>
								</div>
							);
						})}
					</div>
				)}
				<div className="flex items-end gap-2">
					<input ref={fileInputRef} type="file" accept="image/*" multiple hidden onChange={onFileChange} data-agent-image-input="" />
					<button
						type="button"
						disabled={!connected}
						onClick={() => fileInputRef.current?.click()}
						className={cx(BUTTON.quiet, "h-9 px-2 text-[12px]")}
						aria-label="Attach image"
						title="Attach image"
					>
						<Icon name="upload" size={14} />
					</button>
					<textarea
						value={draft}
						onChange={(e) => setDraft(e.target.value)}
						onKeyDown={onComposerKeyDown}
						onPaste={onPaste}
						onCompositionStart={() => {
							composingRef.current = true;
						}}
						onCompositionEnd={() => {
							composingRef.current = false;
						}}
						rows={2}
						disabled={!connected}
						placeholder={running ? `Send ${delivery === "steer" ? "steer" : "follow-up"} message…` : "Send a prompt…"}
						aria-label="Agent prompt"
						className="min-h-[38px] max-h-40 min-w-0 flex-1 resize-y rounded-[5px] border border-line-strong bg-page px-2.5 py-2 text-[13px] text-ink outline-none focus:border-accent"
						data-agent-composer=""
					/>
					{running && (
						<select
							aria-label="Delivery mode"
							value={delivery}
							onChange={(e) => setDelivery(e.target.value as "steer" | "follow_up")}
							className="h-9 rounded-[5px] border border-line-strong bg-page px-2 text-[12px] text-ink outline-none focus:border-accent"
							data-agent-delivery=""
						>
							<option value="steer">Steer</option>
							<option value="follow_up">Follow up</option>
						</select>
					)}
					<button
						type="button"
						disabled={!canSend}
						onClick={() => void sendCommand()}
						className={cx(BUTTON.primary, "h-9 px-3.5 text-[12.5px]")}
						data-agent-send=""
					>
						{sending ? "Sending…" : running ? (delivery === "steer" ? "Steer" : "Queue") : "Send"}
					</button>
				</div>
			</div>
		</div>
	);
}
