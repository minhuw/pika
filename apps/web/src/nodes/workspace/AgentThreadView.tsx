import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type KeyboardEvent } from "react";
import { Icon } from "../../components/icons";
import { Markdown } from "../../components/Markdown";
import { BUTTON, Callout, cx } from "../../components/ui";
import { classifyImageContent } from "../../lib/safe-image";
import { agentLabel, homePath, type AgentEventRecord, type AgentThreadState } from "../client";
import {
	LIMITS,
	sanitize,
	type AgentCommand,
	type AgentImage,
	type AgentInfo,
	type AgentSignal,
	type AgentUIResponse,
	type PendingAgentUIRequest,
} from "../contract";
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
	onCommand: (agentId: string, command: AgentCommand) => Promise<void>;
	onRespond: (agentId: string, requestId: string, response: AgentUIResponse) => Promise<void>;
	onStop: (agentId: string, signal?: AgentSignal) => Promise<void>;
}

type StreamItem =
	| { id: string; kind: "user"; text: string; images?: AgentImage[] }
	| { id: string; kind: "assistant"; text: string; thinking: string; streaming: boolean; model?: string; truncated?: boolean }
	| { id: string; kind: "tool"; toolCallId: string; toolName: string; args?: unknown; output?: string; isError?: boolean; done: boolean; truncated?: boolean }
	| { id: string; kind: "notice"; tone: "info" | "error"; title?: string; message: string }
	| { id: string; kind: "exit"; code: number | null; signal: string | null };

interface UserEventMatch {
	seq: number;
	text: string;
	hasImages: boolean;
}

interface LocalPrompt {
	id: string;
	text: string;
	images: AgentImage[];
	afterSeq: number;
	matchedSeq?: number;
}

interface ParsedThread {
	items: StreamItem[];
	pendingFromEvents: Map<string, PendingAgentUIRequest>;
	resolvedIds: Set<string>;
	userEvents: UserEventMatch[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function extractTextFromContent(content: unknown): { text: string; thinking: string; images: AgentImage[] } {
	if (typeof content === "string") return { text: content, thinking: "", images: [] };
	if (!Array.isArray(content)) return { text: "", thinking: "", images: [] };
	const textParts: string[] = [];
	const thinkingParts: string[] = [];
	const images: AgentImage[] = [];
	for (const block of content) {
		const item = asRecord(block);
		if (!item) continue;
		if (item.type === "text" && typeof item.text === "string") textParts.push(item.text);
		else if (item.type === "thinking" && typeof item.thinking === "string") thinkingParts.push(item.thinking);
		else if (item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string") {
			images.push({ type: "image", data: item.data, mimeType: item.mimeType });
		}
	}
	return { text: textParts.join(""), thinking: thinkingParts.join("\n"), images };
}

function parseUiRequestFromEvent(event: Record<string, unknown>, seq: number): PendingAgentUIRequest | undefined {
	const id = typeof event.id === "string" ? event.id : undefined;
	const method = typeof event.method === "string" ? event.method : undefined;
	if (!id || !method) return undefined;
	const title = sanitize(typeof event.title === "string" ? event.title : "");
	const timeout = typeof event.timeout === "number" ? event.timeout : undefined;
	switch (method) {
		case "confirm":
			return {
				id,
				method: "confirm",
				title,
				message: sanitize(typeof event.message === "string" ? event.message : ""),
				...(timeout !== undefined ? { timeout } : {}),
				createdAt: seq,
			};
		case "select":
			return {
				id,
				method: "select",
				title,
				options: Array.isArray(event.options) ? event.options.filter((opt): opt is string => typeof opt === "string").map((opt) => sanitize(opt)) : [],
				...(timeout !== undefined ? { timeout } : {}),
				createdAt: seq,
			};
		case "input":
			return {
				id,
				method: "input",
				title,
				...(typeof event.placeholder === "string" ? { placeholder: sanitize(event.placeholder) } : {}),
				...(timeout !== undefined ? { timeout } : {}),
				createdAt: seq,
			};
		case "editor":
			return {
				id,
				method: "editor",
				title,
				...(typeof event.prefill === "string" ? { prefill: sanitize(event.prefill) } : {}),
				createdAt: seq,
			};
		default:
			return undefined;
	}
}

export function parseAgentEvents(events: readonly AgentEventRecord[]): ParsedThread {
	const items: StreamItem[] = [];
	const pendingFromEvents = new Map<string, PendingAgentUIRequest>();
	const resolvedIds = new Set<string>();
	const userEvents: UserEventMatch[] = [];
	const toolsById = new Map<string, number>();
	let currentAssistantIndex: number | undefined;
	let currentUserIndex: number | undefined;
	let currentUserEventIndex: number | undefined;

	const ensureAssistant = (seq: number): number => {
		if (currentAssistantIndex !== undefined) return currentAssistantIndex;
		const idx = items.length;
		items.push({ id: `assistant-${seq}`, kind: "assistant", text: "", thinking: "", streaming: true });
		currentAssistantIndex = idx;
		return idx;
	};

	const closeAssistant = () => {
		if (currentAssistantIndex === undefined) return;
		const cur = items[currentAssistantIndex];
		if (cur?.kind === "assistant" && cur.streaming) {
			items[currentAssistantIndex] = { ...cur, streaming: false };
		}
		currentAssistantIndex = undefined;
	};

	const closeUser = () => {
		currentUserIndex = undefined;
		currentUserEventIndex = undefined;
	};

	for (const { seq, event } of events) {
		const type = typeof event.type === "string" ? event.type : "";
		if (type === "agent_start") {
			closeAssistant();
			closeUser();
			continue;
		}
		if (type === "message_start") {
			const msg = asRecord(event.message);
			if (msg?.role === "user") {
				closeAssistant();
				closeUser();
				const { text, images } = extractTextFromContent(msg.content);
				if (text || images.length) {
					currentUserIndex = items.length;
					items.push({ id: `user-${seq}`, kind: "user", text, ...(images.length ? { images } : {}) });
					currentUserEventIndex = userEvents.length;
					userEvents.push({ seq, text, hasImages: images.length > 0 });
				}
			} else {
				closeAssistant();
				closeUser();
				ensureAssistant(seq);
			}
			continue;
		}
		if (type === "message_update") {
			const delta = asRecord(event.assistantMessageEvent);
			const idx = ensureAssistant(seq);
			const cur = items[idx];
			if (cur?.kind !== "assistant") continue;
			if (delta?.type === "text_delta" && typeof delta.delta === "string") {
				items[idx] = { ...cur, text: cur.text + delta.delta };
			} else if (delta?.type === "thinking_delta" && typeof delta.delta === "string") {
				items[idx] = { ...cur, thinking: cur.thinking + delta.delta };
			} else if (typeof event.delta === "string") {
				items[idx] = { ...cur, text: cur.text + event.delta };
			}
			continue;
		}
		if (type === "message_end") {
			const msg = asRecord(event.message);
			if (msg?.role === "user") {
				const { text, images } = extractTextFromContent(msg.content);
				if (currentUserIndex !== undefined) {
					const cur = items[currentUserIndex];
					if (cur?.kind === "user") {
						const mergedText = text || cur.text;
						const mergedImages = images.length ? images : cur.images;
						items[currentUserIndex] = {
							...cur,
							text: mergedText,
							...(mergedImages?.length ? { images: mergedImages } : {}),
						};
						if (currentUserEventIndex !== undefined && userEvents[currentUserEventIndex]) {
							userEvents[currentUserEventIndex] = {
								...userEvents[currentUserEventIndex]!,
								text: mergedText,
								hasImages: Boolean(mergedImages?.length),
							};
						}
					}
					closeUser();
				} else if (text || images.length) {
					items.push({ id: `user-${seq}`, kind: "user", text, ...(images.length ? { images } : {}) });
					userEvents.push({ seq, text, hasImages: images.length > 0 });
				}
				continue;
			}
			const { text, thinking } = extractTextFromContent(msg?.content);
			const model = typeof msg?.model === "string" ? sanitize(msg.model) : undefined;
			if (currentAssistantIndex !== undefined) {
				const cur = items[currentAssistantIndex];
				if (cur?.kind === "assistant") {
					items[currentAssistantIndex] = {
						...cur,
						text: text || cur.text,
						thinking: thinking || cur.thinking,
						streaming: false,
						...(model ? { model } : {}),
						...(event.truncated === true ? { truncated: true } : {}),
					};
				}
				currentAssistantIndex = undefined;
			} else if (text || thinking) {
				items.push({
					id: `assistant-${seq}`,
					kind: "assistant",
					text,
					thinking,
					streaming: false,
					...(model ? { model } : {}),
					...(event.truncated === true ? { truncated: true } : {}),
				});
			}
			continue;
		}
		if (type === "tool_execution_start") {
			closeAssistant();
			closeUser();
			const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : `tool-${seq}`;
			const toolName = sanitize(typeof event.toolName === "string" ? event.toolName : "tool");
			const idx = items.length;
			toolsById.set(toolCallId, idx);
			items.push({
				id: `tool-${seq}-${toolCallId}`,
				kind: "tool",
				toolCallId,
				toolName,
				args: event.args,
				done: false,
				...(event.truncated === true ? { truncated: true } : {}),
			});
			continue;
		}
		if (type === "tool_execution_update") {
			const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : "";
			const idx = toolsById.get(toolCallId);
			if (idx !== undefined) {
				const cur = items[idx];
				const partial = asRecord(event.partialResult);
				const { text } = extractTextFromContent(partial?.content ?? event.delta);
				if (cur?.kind === "tool" && text) {
					items[idx] = { ...cur, output: (cur.output ?? "") + text };
				}
			}
			continue;
		}
		if (type === "tool_execution_end") {
			const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : `tool-${seq}`;
			const result = asRecord(event.result);
			const { text } = extractTextFromContent(result?.content);
			const idx = toolsById.get(toolCallId);
			if (idx !== undefined) {
				const cur = items[idx];
				if (cur?.kind === "tool") {
					items[idx] = {
						...cur,
						output: text || cur.output || "",
						isError: event.isError === true,
						done: true,
						truncated: cur.truncated || event.truncated === true,
					};
				}
			} else {
				items.push({
					id: `tool-${seq}-${toolCallId}`,
					kind: "tool",
					toolCallId,
					toolName: sanitize(typeof event.toolName === "string" ? event.toolName : "tool"),
					output: text,
					isError: event.isError === true,
					done: true,
					...(event.truncated === true ? { truncated: true } : {}),
				});
			}
			continue;
		}
		if (type === "extension_ui_request") {
			const parsed = parseUiRequestFromEvent(event, seq);
			if (parsed) {
				pendingFromEvents.set(parsed.id, parsed);
			} else if (event.method === "notify" && typeof event.message === "string") {
				items.push({
					id: `notify-${seq}`,
					kind: "notice",
					tone: event.notifyType === "error" ? "error" : "info",
					message: sanitize(event.message),
				});
			}
			continue;
		}
		if (type === "extension_ui_resolved") {
			if (typeof event.requestId === "string") {
				resolvedIds.add(event.requestId);
				pendingFromEvents.delete(event.requestId);
			}
			continue;
		}
		if (type === "extension_error" || type === "error") {
			const message = sanitize(typeof event.error === "string" ? event.error : typeof event.message === "string" ? event.message : "Agent error");
			items.push({ id: `err-${seq}`, kind: "notice", tone: "error", title: "Extension error", message });
			continue;
		}
		if (type === "agent_settled" || type === "agent_end") {
			closeAssistant();
			closeUser();
			if (event.aborted === true) {
				items.push({ id: `aborted-${seq}`, kind: "notice", tone: "info", message: "Turn aborted" });
			}
			continue;
		}
		if (type === "process_exit") {
			closeAssistant();
			closeUser();
			const code = typeof event.code === "number" ? event.code : null;
			const signal = typeof event.signal === "string" ? sanitize(event.signal) : null;
			items.push({ id: `exit-${seq}`, kind: "exit", code, signal });
		}
	}

	return { items, pendingFromEvents, resolvedIds, userEvents };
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

function ApprovalCard({
	agentId,
	request,
	onRespond,
}: {
	agentId: string;
	request: PendingAgentUIRequest;
	onRespond: (requestId: string, response: AgentUIResponse) => Promise<void>;
}) {
	const [inputValue, setInputValue] = useState(request.method === "editor" ? (request.prefill ?? "") : "");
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

	return (
		<div
			className="rounded-md border border-dk-needs/40 bg-dk-chrome p-3.5 shadow-sm"
			data-agent-approval={request.id}
			data-agent-id={agentId}
			data-approval-method={request.method}
		>
			<div className="flex items-start justify-between gap-2">
				<div>
					<div className="text-[11px] font-semibold uppercase tracking-wide text-dk-needs-ink">Approval required ({request.method})</div>
					<h3 className="mt-0.5 text-[13.5px] font-semibold text-dk-ink">{request.title || "Agent request"}</h3>
				</div>
			</div>
			{request.method === "confirm" && request.message && (
				<p className="mt-1.5 whitespace-pre-wrap text-[12.5px] text-dk-ink-2">{request.message}</p>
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
						className="h-8 min-w-0 flex-1 rounded-[4px] border border-dk-line-strong bg-dk-ground px-2.5 text-[13px] text-dk-ink outline-none focus:border-dk-accent"
						data-approval-input=""
					/>
					<button type="submit" disabled={busy} className={cx(BUTTON.primary, "h-8 text-[12.5px]")} data-approval-submit="">
						Submit
					</button>
					<button type="button" disabled={busy} onClick={() => void submit({ cancelled: true })} className={cx(BUTTON.quiet, "h-8 text-[12.5px]")} data-approval-cancel="">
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
						className="w-full rounded-[4px] border border-dk-line-strong bg-dk-ground p-2 font-mono text-[12.5px] text-dk-ink outline-none focus:border-dk-accent"
						data-approval-editor=""
					/>
					<div className="flex gap-2">
						<button type="submit" disabled={busy} className={cx(BUTTON.primary, "h-7 text-[12.5px]")} data-approval-submit="">
							Submit
						</button>
						<button type="button" disabled={busy} onClick={() => void submit({ cancelled: true })} className={cx(BUTTON.quiet, "h-7 text-[12.5px]")} data-approval-cancel="">
							Cancel
						</button>
					</div>
				</form>
			)}
			{error && (
				<p role="alert" className="mt-2 text-[12px] text-dk-failed-ink" data-approval-error="">
					{error}
				</p>
			)}
		</div>
	);
}

export function AgentThreadView({
	node,
	nodeName,
	home,
	agent,
	thread,
	connected,
	onAttach,
	onDetach,
	onCommand,
	onRespond,
	onStop,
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
	const [commandError, setCommandError] = useState<string>();
	const [localPrompts, setLocalPrompts] = useState<LocalPrompt[]>([]);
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
			setLocalPrompts([]);
		}
	}, [agentId]);

	const parsed = useMemo(() => parseAgentEvents(thread?.events ?? []), [thread?.events]);

	const { visibleLocalPrompts, newlyMatchedSeqs } = useMemo(() => {
		if (localPrompts.length === 0) {
			return { visibleLocalPrompts: localPrompts, newlyMatchedSeqs: new Map<string, number>() };
		}
		const usedSeqs = new Set<number>();
		for (const prompt of localPrompts) {
			if (prompt.matchedSeq !== undefined) {
				usedSeqs.add(prompt.matchedSeq);
			}
		}
		const newlyMatched = new Map<string, number>();
		const visible: LocalPrompt[] = [];
		for (const prompt of localPrompts) {
			if (prompt.matchedSeq !== undefined) continue;
			const promptText = prompt.text.trim();
			let matchedSeq: number | undefined;
			for (const ue of parsed.userEvents) {
				if (usedSeqs.has(ue.seq)) continue;
				if (ue.seq <= prompt.afterSeq) continue;
				const sameText = ue.text.trim() === promptText;
				const imageOnlyMatch = prompt.text === "(image)" && prompt.images.length > 0 && ue.hasImages;
				if (sameText || imageOnlyMatch) {
					matchedSeq = ue.seq;
					break;
				}
			}
			if (matchedSeq !== undefined) {
				usedSeqs.add(matchedSeq);
				newlyMatched.set(prompt.id, matchedSeq);
			} else {
				visible.push(prompt);
			}
		}
		return { visibleLocalPrompts: visible, newlyMatchedSeqs: newlyMatched };
	}, [localPrompts, parsed.userEvents]);

	useEffect(() => {
		if (newlyMatchedSeqs.size === 0) return;
		const latestSeq = thread?.latestSeq ?? 0;
		setLocalPrompts((prev) => {
			let changed = false;
			const updated = prev.map((item) => {
				if (item.matchedSeq !== undefined) return item;
				const seq = newlyMatchedSeqs.get(item.id);
				if (seq === undefined) return item;
				changed = true;
				return { ...item, matchedSeq: seq };
			});
			if (!changed) return prev;
			const minUnmatchedAfterSeq = updated.reduce(
				(min, item) => (item.matchedSeq === undefined ? Math.min(min, item.afterSeq) : min),
				Number.POSITIVE_INFINITY,
			);
			return updated.filter(
				(item) => item.matchedSeq === undefined || item.matchedSeq > latestSeq || item.matchedSeq > minUnmatchedAfterSeq,
			);
		});
	}, [newlyMatchedSeqs, thread?.latestSeq]);

	const pendingRequests = useMemo(() => {
		if (!agent || agent.status === "exited") return [];
		const byId = new Map<string, PendingAgentUIRequest>();
		for (const req of agent.pendingRequests) {
			if (!parsed.resolvedIds.has(req.id)) byId.set(req.id, req);
		}
		for (const [id, req] of parsed.pendingFromEvents) {
			if (!parsed.resolvedIds.has(id)) byId.set(id, req);
		}
		return [...byId.values()];
	}, [agent, parsed.pendingFromEvents, parsed.resolvedIds]);

	useEffect(() => {
		const el = scrollRef.current;
		if (el) el.scrollTop = el.scrollHeight;
	}, [parsed.items.length, pendingRequests.length, visibleLocalPrompts.length]);

	if (!agent) {
		return (
			<div className="flex flex-1 items-center justify-center p-8 text-[13px] text-dk-ink-3" data-agent-missing="">
				Agent session is not available on {nodeName}.
			</div>
		);
	}

	const running = agent.status === "running" || agent.status === "waiting_approval";
	const exited = agent.status === "exited";
	const canSend = connected && !exited && !sending && (draft.trim().length > 0 || images.length > 0);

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
		if (pastedFiles.length > 0) {
			void appendFiles(pastedFiles);
		}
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
		const promptId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
		const afterSeq = Math.max(thread?.latestSeq ?? 0, agent.latestSeq);
		setSending(true);
		setCommandError(undefined);
		setLocalPrompts((prev) => [...prev, { id: promptId, text: message, images: attachedImages ?? [], afterSeq }]);
		setDraft("");
		setImages([]);
		try {
			await onCommand(agent.agentId, command);
		} catch (failure) {
			setLocalPrompts((prev) => prev.filter((item) => item.id !== promptId));
			setDraft((current) => (current === "" ? rawDraft : current));
			if (prevImages.length > 0) {
				setImages((current) => (current.length === 0 ? prevImages : current));
			}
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

	const mark = agentMark(agent);
	const statusLabel =
		agent.status === "waiting_approval"
			? "Waiting for approval"
			: agent.status === "running"
				? "Running"
				: agent.status === "exited"
					? "Exited"
					: "Ready";

	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col bg-dk-ground text-dk-ink" data-agent-thread={agent.agentId}>
			<header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-dk-line bg-dk-chrome/60 px-4 py-2 text-[12.5px]">
				<StatusGlyph mark={mark} size={12} />
				<span className="font-semibold text-dk-ink" data-agent-title="">
					{agentLabel(agent)}
				</span>
				<span className="rounded-sm border border-dk-line bg-dk-ground px-1.5 py-0.5 text-[11px] font-medium text-dk-ink-2" data-agent-status={agent.status}>
					{statusLabel}
				</span>
				<span className="truncate font-mono text-[11.5px] text-dk-ink-3" title={agent.cwd}>
					{homePath(agent.cwd, home)}
				</span>
				{agent.model && (
					<span className="mono rounded-sm bg-dk-code px-1.5 py-0.5 text-[11px] text-dk-ink-2">
						{agent.provider ? `${agent.provider}/${agent.model}` : agent.model}
					</span>
				)}
				<span className="text-[11px] text-dk-ink-3 tabular-nums">pid {agent.pid}</span>
				<div className="ml-auto flex items-center gap-1.5">
					{running && (
						<button
							type="button"
							disabled={!connected}
							onClick={() => void onCommand(agent.agentId, { type: "abort" }).catch((err) => setCommandError(String(err)))}
							className={cx(BUTTON.secondary, "h-7 px-2 text-[12px]")}
							data-agent-abort=""
						>
							Abort
						</button>
					)}
					{!exited && (
						<button
							type="button"
							disabled={!connected}
							onClick={() => void onStop(agent.agentId, "SIGTERM").catch((err) => setCommandError(String(err)))}
							className={cx(BUTTON.secondary, "h-7 px-2 text-[12px] text-dk-failed-ink")}
							data-agent-stop=""
						>
							Stop
						</button>
					)}
				</div>
			</header>

			{thread?.truncated && (
				<div className="shrink-0 border-b border-dk-line bg-dk-chrome px-4 py-1.5 text-[12px] text-dk-ink-2" data-agent-truncated="">
					Earlier events were evicted from the node ring buffer.
				</div>
			)}

			<div ref={scrollRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4 select-text" data-agent-stream="">
				{parsed.items.length === 0 && visibleLocalPrompts.length === 0 && (
					<p className="text-[13px] text-dk-ink-3" data-agent-empty="">
						{exited ? "Agent exited without output." : "Send a prompt below to start working with this agent."}
					</p>
				)}
				{parsed.items.map((item) => {
					if (item.kind === "user") {
						return (
							<div key={item.id} className="ml-auto max-w-[85%] rounded-md border border-dk-line bg-dk-accent-soft px-3 py-2 text-[13px]" data-agent-user-prompt="">
								<p className="whitespace-pre-wrap">{item.text}</p>
							</div>
						);
					}
					if (item.kind === "assistant") {
						return (
							<div key={item.id} className="space-y-2 rounded-md border border-dk-line bg-dk-raised px-3.5 py-2.5 text-[13.5px]" data-agent-assistant="">
								{item.thinking && (
									<details className="rounded-sm border border-dk-line bg-dk-chrome/60 px-2.5 py-1.5 text-[12px] text-dk-ink-2" data-thinking-block="">
										<summary className="cursor-pointer font-medium">Thinking</summary>
										<pre className="mt-1.5 whitespace-pre-wrap font-mono text-[11.5px]">{item.thinking}</pre>
									</details>
								)}
								{item.text && <Markdown text={item.text} />}
								{item.streaming && <span className="inline-block text-[11.5px] text-dk-ink-3">Streaming…</span>}
								{item.truncated && <div className="text-[11px] text-dk-ink-3">[Message output truncated]</div>}
							</div>
						);
					}
					if (item.kind === "tool") {
						return (
							<div
								key={item.id}
								className={cx("rounded-md border px-3 py-2 text-[12.5px]", item.isError ? "border-dk-failed/40 bg-red-soft/30" : "border-dk-line bg-dk-chrome/50")}
								data-agent-tool={item.toolCallId}
							>
								<div className="flex items-center gap-2 font-mono text-[12px]">
									<Icon name="tool" size={12} className="shrink-0 text-dk-ink-2" />
									<span className="font-semibold">{item.toolName}</span>
									<span className="ml-auto text-[11px] text-dk-ink-3">{item.done ? (item.isError ? "Error" : "Done") : "Running…"}</span>
								</div>
								{item.output && (
									<pre className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap rounded-sm bg-dk-ground p-2 font-mono text-[11.5px] text-dk-ink-2">
										{item.output}
									</pre>
								)}
								{item.truncated && <div className="mt-1 text-[11px] text-dk-ink-3">[Tool output truncated]</div>}
							</div>
						);
					}
					if (item.kind === "notice") {
						return item.tone === "error" ? (
							<Callout key={item.id} tone="red" title={item.title ?? "Error"}>
								{item.message}
							</Callout>
						) : (
							<div key={item.id} className="rounded-sm border border-dk-line bg-dk-chrome px-3 py-1.5 text-[12px] text-dk-ink-2">
								{item.message}
							</div>
						);
					}
					return (
						<div key={item.id} className="rounded-sm border border-dk-line bg-dk-chrome px-3 py-1.5 text-[12px] text-dk-ink-2" data-agent-exit="">
							Process exited{item.code !== null ? ` with code ${item.code}` : item.signal ? ` (${item.signal})` : ""}.
						</div>
					);
				})}
				{visibleLocalPrompts.map((prompt) => (
					<div key={prompt.id} className="ml-auto max-w-[85%] rounded-md border border-dk-line bg-dk-accent-soft px-3 py-2 text-[13px]" data-agent-user-prompt="">
						<p className="whitespace-pre-wrap">{prompt.text}</p>
					</div>
				))}
			</div>

			{pendingRequests.length > 0 && (
				<div className="shrink-0 space-y-2 border-t border-dk-line bg-dk-chrome/40 px-4 py-3" data-agent-approvals="">
					{pendingRequests.map((req) => (
						<ApprovalCard key={`${agent.agentId}:${req.id}`} agentId={agent.agentId} request={req} onRespond={(requestId, resp) => onRespond(agent.agentId, requestId, resp)} />
					))}
				</div>
			)}

			<div className="shrink-0 border-t border-dk-line bg-dk-chrome/60 px-4 py-2.5">
				{commandError && (
					<p role="alert" className="mb-2 text-[12px] text-dk-failed-ink" data-agent-command-error="">
						{commandError}
					</p>
				)}
				{images.length > 0 && (
					<div className="mb-2 flex flex-wrap gap-2" data-agent-images="">
						{images.map((img, index) => {
							const classified = classifyImageContent(img);
							return (
								<div key={index} className="relative flex items-center gap-1 rounded-sm border border-dk-line bg-dk-ground p-1">
									{classified.kind === "allowed" && <img src={classified.src} alt={`Attachment ${index + 1}`} className="h-10 w-10 rounded-xs object-cover" />}
									<button
										type="button"
										aria-label={`Remove image ${index + 1}`}
										onClick={() => setImages((prev) => prev.filter((_, i) => i !== index))}
										className="flex size-5 items-center justify-center rounded-xs text-dk-ink-3 hover:bg-dk-hover hover:text-dk-ink"
									>
										<Icon name="close" size={11} />
									</button>
								</div>
							);
						})}
					</div>
				)}
				<div className="flex items-end gap-2">
					<input ref={fileInputRef} type="file" accept="image/*" multiple className="hidden" onChange={onFileChange} data-agent-image-input="" />
					<button
						type="button"
						disabled={!connected || exited || images.length >= LIMITS.maxAgentImages}
						onClick={() => fileInputRef.current?.click()}
						className={cx(BUTTON.secondary, "h-9 px-2.5 text-[12px]")}
						title={`Attach images (max ${LIMITS.maxAgentImages})`}
						data-agent-attach-image=""
					>
						Image
					</button>
					<textarea
						value={draft}
						rows={2}
						disabled={!connected || exited}
						placeholder={exited ? "Agent has exited" : running ? "Send steering or follow-up message…" : "Send a prompt to the agent…"}
						onChange={(event) => setDraft(event.target.value)}
						onCompositionStart={() => {
							composingRef.current = true;
						}}
						onCompositionEnd={() => {
							composingRef.current = false;
						}}
						onPaste={onPaste}
						onKeyDown={onComposerKeyDown}
						className="min-h-[38px] max-h-36 flex-1 resize-y rounded-[5px] border border-dk-line-strong bg-dk-ground px-3 py-2 text-[13px] text-dk-ink outline-none focus:border-dk-accent disabled:opacity-60"
						data-agent-composer=""
					/>
					{running && (
						<select
							aria-label="Message delivery mode"
							value={delivery}
							onChange={(event) => setDelivery(event.target.value as "steer" | "follow_up")}
							className="h-9 rounded-[4px] border border-dk-line-strong bg-dk-ground px-2 text-[12px] text-dk-ink outline-none"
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
						{running ? (delivery === "steer" ? "Steer" : "Queue") : "Send"}
					</button>
				</div>
			</div>
		</div>
	);
}
