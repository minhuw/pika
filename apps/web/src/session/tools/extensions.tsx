import type { ReactNode } from "react";
import { CodeBlock, OutputBlock } from "../../components/code";
import { Markdown } from "../../components/Markdown";
import { cx, Toggle } from "../../components/ui";
import { formatCount } from "../../lib/format";
import type { ToolCall, ToolResultMessage } from "../../lib/types";
import { args, argNumber, argString, okResult, PendingResult, ResultImages, resultText, type ToolRenderProps } from "./shared";

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function argStringList(call: ToolCall, ...names: string[]): string[] {
	const values = args(call);
	for (const name of names) {
		const value = values[name];
		if (Array.isArray(value)) {
			const list = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
			if (list.length > 0) return list;
		} else if (typeof value === "string" && value.trim()) {
			return [value.trim()];
		}
	}
	return [];
}

function argBoolean(call: ToolCall, ...names: string[]): boolean | undefined {
	const values = args(call);
	for (const name of names) {
		const value = values[name];
		if (typeof value === "boolean") return value;
	}
	return undefined;
}

function firstNonEmptyLine(text: string | undefined, max = 96): string | undefined {
	if (!text) return undefined;
	const line =
		text
			.split(/\r?\n/)
			.map((l) => l.trim())
			.find(Boolean) ?? "";
	if (!line) return undefined;
	const collapsed = line.replace(/\s+/g, " ");
	return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1)}…`;
}

function MetaRow({ children, className }: { children: ReactNode; className?: string }) {
	return <div className={cx("flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[12px] text-muted", className)}>{children}</div>;
}

function MetaField({
	label,
	value,
	mono = false,
	tone = "default",
}: {
	label?: string;
	value: ReactNode;
	mono?: boolean;
	tone?: "default" | "muted" | "blue" | "green" | "yellow" | "red";
}) {
	const toneClass =
		tone === "blue"
			? "text-blue"
			: tone === "green"
				? "text-green"
				: tone === "yellow"
					? "text-yellow"
					: tone === "red"
						? "text-red"
						: tone === "muted"
							? "text-muted"
							: "text-ink";
	return (
		<span className="inline-flex min-w-0 items-baseline gap-1.5">
			{label && <span className="shrink-0 text-[11px] text-subtle">{label}</span>}
			<span className={cx("min-w-0 break-all", mono && "font-mono", toneClass)}>{value}</span>
		</span>
	);
}

function statusTone(status: string | undefined): "green" | "red" | "yellow" | "blue" | "muted" {
	const s = (status ?? "").toLowerCase();
	if (s === "delivered" || s === "ready" || s === "completed" || s === "done" || s === "approved" || s === "passed" || s === "online") {
		return "green";
	}
	if (s === "error" || s === "failed" || s === "rejected" || s === "expired" || s === "aborted" || s === "blocked" || s === "stuck") {
		return "red";
	}
	if (s === "waiting" || s === "queued" || s === "declined" || s === "pending") return "yellow";
	if (s === "running" || s === "starting" || s === "busy" || s === "active" || s === "doing") return "blue";
	return "muted";
}

// =========================================================================
// 1. FFF Search (`ffgrep`, `fffind`, `multi_grep`, `fff-multi-grep`, `find_files`)
// =========================================================================

function isFffFindName(name: string): boolean {
	const lower = name.toLowerCase();
	return lower === "fffind" || lower === "fff_find" || lower === "find_files";
}

export function fffSummary(call: ToolCall): string | undefined {
	const patterns = argStringList(call, "patterns");
	const pattern = argString(call, "pattern", "query");
	const scope = argStringList(call, "path", "constraints").join(", ");
	if (patterns.length > 0) {
		const joined = patterns.map((p) => `"${p}"`).join(" | ");
		return scope ? `${joined} in ${scope}` : joined;
	}
	if (pattern) {
		const formatted = isFffFindName(call.name) ? pattern : `"${pattern}"`;
		return scope ? `${formatted} in ${scope}` : formatted;
	}
	return scope || undefined;
}

interface ParsedGrepHit {
	path: string;
	line?: string;
	content: string;
}

function parseGrepHits(text: string): ParsedGrepHit[] {
	const hits: ParsedGrepHit[] = [];
	const lines = text.split(/\r?\n/);
	let currentFile = "";
	for (const raw of lines) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		// Standard `path:line: content` format
		const inlineMatch = /^([^\s:][^:]*?):(\d+)(?::\d+)?:\s?(.*)$/.exec(raw);
		if (inlineMatch) {
			hits.push({ path: inlineMatch[1]!, line: inlineMatch[2], content: inlineMatch[3] ?? "" });
			continue;
		}
		// FFF grouped format: `path/to/file.ts` followed by `  12: code`
		const numberedMatch = /^\s+(\d+)[:|-]\s?(.*)$/.exec(raw);
		if (numberedMatch && currentFile) {
			hits.push({ path: currentFile, line: numberedMatch[1], content: numberedMatch[2] ?? "" });
			continue;
		}
		if (!raw.startsWith(" ") && !raw.startsWith("\t") && /[/.]/.test(trimmed) && !trimmed.includes(" ")) {
			currentFile = trimmed.replace(/:$/, "");
		}
	}
	return hits;
}

function parseFindPaths(text: string): string[] {
	const paths: string[] = [];
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line) continue;
		if (/^(showing|next cursor|cursor:|truncated|\d+ file|\d+ match)/i.test(line)) continue;
		if (line.length > 260 || line.includes("\t\t")) continue;
		// Strip trailing annotations like ` (git modified)` or frecency hints only when path-like
		const candidate = line.split(/\s+\(/)[0] ?? line;
		if (/[/.]/.test(candidate) && !candidate.includes(" ")) {
			paths.push(line);
		}
	}
	return paths;
}

function countFffResults(call: ToolCall, result: ToolResultMessage | undefined): { count: number; unit: "hit" | "file" } | undefined {
	if (!result || result.isError) return undefined;
	const details = asRecord(result.details);
	const find = isFffFindName(call.name);
	if (details) {
		const explicit =
			typeof details.totalMatches === "number"
				? details.totalMatches
				: typeof details.matchCount === "number"
					? details.matchCount
					: typeof details.totalFiles === "number"
						? details.totalFiles
						: typeof details.count === "number"
							? details.count
							: Array.isArray(details.matches)
								? details.matches.length
								: Array.isArray(details.files)
									? details.files.length
									: undefined;
		if (explicit !== undefined) return { count: explicit, unit: find ? "file" : "hit" };
	}
	const text = resultText(result).trim();
	if (!text) return undefined;
	if (/no (matches|files|results) found/i.test(text)) return { count: 0, unit: find ? "file" : "hit" };
	const summaryMatch = /\b(\d+)\s+(match(?:es)?|hit(?:s)?|file(?:s)?)\b/i.exec(text);
	if (summaryMatch) {
		const n = Number(summaryMatch[1]);
		if (Number.isFinite(n)) {
			return { count: n, unit: summaryMatch[2]!.toLowerCase().startsWith("file") ? "file" : "hit" };
		}
	}
	if (find) {
		const paths = parseFindPaths(text);
		if (paths.length > 0) return { count: paths.length, unit: "file" };
	} else {
		const hits = parseGrepHits(text);
		if (hits.length > 0) return { count: hits.length, unit: "hit" };
	}
	return undefined;
}

export function fffMetric(call: ToolCall, result?: ToolResultMessage): ReactNode {
	const counted = countFffResults(call, result);
	if (!counted) return null;
	const word = counted.count === 1 ? counted.unit : `${counted.unit}s`;
	return (
		<span className="text-subtle tnum">
			{formatCount(counted.count)} {word}
		</span>
	);
}

export function FffSearchTool({ call, result }: ToolRenderProps) {
	const patterns = argStringList(call, "patterns");
	const pattern = argString(call, "pattern", "query");
	const scope = argStringList(call, "path", "constraints").join(", ");
	const exclude = argStringList(call, "exclude").join(", ");
	const caseSensitive = argBoolean(call, "caseSensitive");
	const limit = argNumber(call, "limit");
	const context = argNumber(call, "context");
	const ok = okResult(result);
	const text = resultText(ok).trim();
	const find = isFffFindName(call.name);
	const counted = countFffResults(call, ok);
	const grepHits = ok && !find ? parseGrepHits(text) : [];
	const findPaths = ok && find ? parseFindPaths(text) : [];
	const maxRows = 30;

	return (
		<div className="space-y-2" data-extension-tool="fff">
			<MetaRow>
				{patterns.length > 0 ? (
					<MetaField label="Patterns" value={patterns.join(" | ")} mono />
				) : pattern ? (
					<MetaField label={find ? "Query" : "Pattern"} value={pattern} mono />
				) : null}
				{scope && <MetaField label="In" value={scope} mono tone="muted" />}
				{exclude && <MetaField label="Exclude" value={exclude} mono tone="muted" />}
				{caseSensitive && <MetaField value="case-sensitive" tone="muted" />}
				{context !== undefined && <MetaField label="Context" value={context} mono tone="muted" />}
				{limit !== undefined && <MetaField label="Limit" value={limit} mono tone="muted" />}
				{counted && (
					<span className="ml-auto font-mono text-[11px] text-subtle tnum">
						{formatCount(counted.count)} {counted.count === 1 ? counted.unit : `${counted.unit}s`}
					</span>
				)}
			</MetaRow>

			{ok ? (
				grepHits.length > 0 ? (
					<div className="border-t border-line/70">
						{grepHits.slice(0, maxRows).map((hit, idx) => (
							<div
								key={`${hit.path}:${hit.line ?? idx}:${idx}`}
								className="flex min-w-0 items-baseline gap-2 border-b border-line/50 py-1 font-mono text-[12px]"
								data-fff-hit=""
							>
								<span className="shrink-0 text-muted">{hit.path}</span>
								{hit.line && <span className="shrink-0 text-[11px] text-subtle tnum">:{hit.line}</span>}
								<span className="min-w-0 flex-1 truncate text-ink">{hit.content}</span>
							</div>
						))}
						{grepHits.length > maxRows && (
							<Toggle
								className="mt-1.5 text-[12px]"
								label={<span className="text-muted tnum">Full output ({formatCount(grepHits.length)} matches)</span>}
							>
								<OutputBlock text={text} />
							</Toggle>
						)}
					</div>
				) : findPaths.length > 0 ? (
					<div className="border-t border-line/70">
						{findPaths.slice(0, maxRows).map((item, idx) => (
							<div key={`${item}:${idx}`} className="truncate border-b border-line/50 py-1 font-mono text-[12px] text-ink" data-fff-path="">
								{item}
							</div>
						))}
						{findPaths.length > maxRows && (
							<Toggle
								className="mt-1.5 text-[12px]"
								label={<span className="text-muted tnum">Full output ({formatCount(findPaths.length)} files)</span>}
							>
								<OutputBlock text={text} />
							</Toggle>
						)}
					</div>
				) : (
					<OutputBlock text={text} />
				)
			) : (
				!result && <PendingResult />
			)}
		</div>
	);
}

// =========================================================================
// 2. Relay (`relay_send`, `relay_room`, `relay_list`, `relay_status`, `relay_*`)
// =========================================================================

function relayChannel(call: ToolCall): { room?: string; peer?: string } {
	const rawRoom = argString(call, "room", "channel")?.trim();
	const rawTo = argString(call, "to", "target")?.trim();
	if (rawRoom) return { room: rawRoom.replace(/^#/, "") };
	if (rawTo?.startsWith("#")) return { room: rawTo.slice(1) };
	if (rawTo) return { peer: rawTo };
	return {};
}

export function relaySummary(call: ToolCall): string | undefined {
	const base = call.name.toLowerCase();
	const action = argString(call, "action")?.toLowerCase();
	const { room, peer } = relayChannel(call);
	if (room) {
		if (base === "relay_room" && action && action !== "send") return `${action} #${room}`;
		return `#${room}`;
	}
	if (peer) return `→ ${peer}`;
	if (base === "relay_list" || action === "list") {
		const filter = argString(call, "project", "device", "query");
		return filter ? `filter ${filter}` : "online sessions";
	}
	if (base === "relay_status") {
		return argString(call, "id") ?? "delivery status";
	}
	return action ?? firstNonEmptyLine(argString(call, "text", "message"), 64);
}

function relayDeliveryState(result: ToolResultMessage | undefined): string | undefined {
	if (!result) return undefined;
	if (result.isError) return "failed";
	const details = asRecord(result.details);
	const sent = asRecord(details?.sent) ?? details;
	if (typeof sent?.status === "string" && sent.status.trim()) return sent.status.trim().toLowerCase();
	const text = resultText(result).toLowerCase();
	if (/\bdelivered\b/.test(text)) return "delivered";
	if (/\bqueued\b/.test(text)) return "queued";
	if (/\brejected\b/.test(text)) return "rejected";
	if (/\bexpired\b/.test(text)) return "expired";
	return undefined;
}

export function relayMetric(call: ToolCall, result?: ToolResultMessage): ReactNode {
	if (!result) return null;
	if (result.isError) return <span className="text-red">error</span>;
	const details = asRecord(result.details);
	if (Array.isArray(details?.sessions)) {
		return <span className="text-subtle tnum">{formatCount(details.sessions.length)} online</span>;
	}
	if (Array.isArray(details?.rooms)) {
		const n = details.rooms.length;
		return (
			<span className="text-subtle tnum">
				{formatCount(n)} {n === 1 ? "room" : "rooms"}
			</span>
		);
	}
	const detailObj = asRecord(details?.detail);
	if (Array.isArray(detailObj?.messages)) {
		const n = detailObj.messages.length;
		return (
			<span className="text-subtle tnum">
				{formatCount(n)} {n === 1 ? "msg" : "msgs"}
			</span>
		);
	}
	const status = relayDeliveryState(result);
	if (status) {
		const tone = statusTone(status);
		const cls = tone === "green" ? "text-green" : tone === "red" ? "text-red" : tone === "yellow" ? "text-yellow" : "text-subtle";
		return <span className={cls}>{status}</span>;
	}
	const base = call.name.toLowerCase();
	if (base === "relay_join") return <span className="text-green">joined</span>;
	if (base === "relay_leave") return <span className="text-subtle">left</span>;
	return null;
}

export function RelayTool({ call, result }: ToolRenderProps) {
	const base = call.name.toLowerCase();
	const action = argString(call, "action") ?? base.replace(/^relay_/, "");
	const { room, peer } = relayChannel(call);
	const mentions = argStringList(call, "mentions");
	const urgent = argBoolean(call, "urgent");
	const replyTo = argString(call, "replyTo");
	const bodyText = argString(call, "text", "message");
	const filterProject = argString(call, "project");
	const filterDevice = argString(call, "device");
	const filterQuery = argString(call, "query");
	const ok = okResult(result);
	const details = asRecord(ok?.details);
	const delivery = relayDeliveryState(ok);
	const sessions = Array.isArray(details?.sessions) ? details.sessions.map(asRecord).filter((v): v is Record<string, unknown> => Boolean(v)) : [];
	const rooms = Array.isArray(details?.rooms) ? details.rooms.map(asRecord).filter((v): v is Record<string, unknown> => Boolean(v)) : [];
	const detailObj = asRecord(details?.detail);
	const detailMessages = Array.isArray(detailObj?.messages)
		? detailObj.messages.map(asRecord).filter((v): v is Record<string, unknown> => Boolean(v))
		: [];
	const output = resultText(ok).trim();

	return (
		<div className="space-y-2" data-extension-tool="relay">
			<MetaRow>
				<MetaField label="Action" value={action} />
				{room && <MetaField value={`#${room}`} mono tone="blue" />}
				{peer && <MetaField label="To" value={peer} mono />}
				{mentions.length > 0 && <MetaField label="Mentions" value={mentions.map((m) => (m.startsWith("@") ? m : `@${m}`)).join(" ")} mono tone="muted" />}
				{urgent && <MetaField value="urgent" tone="yellow" />}
				{replyTo && <MetaField label="Reply to" value={replyTo} mono tone="muted" />}
				{filterProject && <MetaField label="Project" value={filterProject} mono tone="muted" />}
				{filterDevice && <MetaField label="Device" value={filterDevice} mono tone="muted" />}
				{filterQuery && <MetaField label="Query" value={filterQuery} mono tone="muted" />}
				{delivery && (
					<span className="ml-auto font-mono text-[11px]">
						<MetaField value={delivery} tone={statusTone(delivery)} />
					</span>
				)}
			</MetaRow>

			{bodyText && (
				<div className="border-l border-line pl-3 text-[13px] whitespace-pre-wrap text-ink" data-relay-body="">
					{bodyText}
				</div>
			)}

			{ok ? (
				sessions.length > 0 ? (
					<div className="border-t border-line/70">
						{sessions.map((s, idx) => (
							<div key={String(s.id ?? idx)} className="flex items-baseline gap-3 border-b border-line/50 py-1 text-[12px]">
								<span className="font-mono text-ink">{String(s.name ?? s.title ?? s.id ?? "session")}</span>
								{typeof s.project === "string" && <span className="truncate font-mono text-[11px] text-muted">{s.project}</span>}
								{typeof s.state === "string" && (
									<span className={cx("ml-auto font-mono text-[11px]", s.state === "busy" ? "text-blue" : "text-subtle")}>{s.state}</span>
								)}
							</div>
						))}
					</div>
				) : rooms.length > 0 ? (
					<div className="border-t border-line/70">
						{rooms.map((r, idx) => {
							const memberCount = Array.isArray(r.members) ? r.members.length : undefined;
							return (
								<div key={String(r.name ?? idx)} className="flex items-baseline gap-3 border-b border-line/50 py-1 text-[12px]">
									<span className="font-mono text-blue">#{String(r.name ?? "")}</span>
									{typeof r.topic === "string" && r.topic && <span className="min-w-0 flex-1 truncate text-muted">{r.topic}</span>}
									{memberCount !== undefined && <span className="ml-auto font-mono text-[11px] text-subtle tnum">{memberCount} members</span>}
								</div>
							);
						})}
					</div>
				) : detailMessages.length > 0 ? (
					<div className="border-t border-line/70">
						{detailMessages.slice(-20).map((m, idx) => {
							const from = asRecord(m.from);
							const sender =
								typeof from?.name === "string"
									? from.name
									: typeof from?.sessionId === "string"
										? from.sessionId
										: from?.kind === "web"
											? "user"
											: "peer";
							return (
								<div key={String(m.id ?? idx)} className="flex items-baseline gap-2.5 border-b border-line/50 py-1 text-[12px]">
									<span className="shrink-0 font-mono text-[11px] text-muted">{sender}</span>
									<span className="min-w-0 flex-1 whitespace-pre-wrap text-ink">{String(m.text ?? "")}</span>
								</div>
							);
						})}
					</div>
				) : output ? (
					<OutputBlock text={output} />
				) : null
			) : (
				!result && <PendingResult />
			)}
		</div>
	);
}

// =========================================================================
// 3. Memory (`memory_read`, `memory_save`, `memory_forget`, `memory_search`, `memory_*`)
// =========================================================================

export function memorySummary(call: ToolCall): string | undefined {
	const base = call.name.toLowerCase();
	if (base === "memory_save") return argString(call, "title", "id");
	if (base === "memory_forget") return argString(call, "id", "reason");
	const query = argString(call, "query", "q");
	if (query) return `"${query}"`;
	const ids = argStringList(call, "ids");
	if (ids.length > 0) return ids.join(", ");
	const parts = [argString(call, "scope"), argString(call, "category"), argString(call, "tier")].filter(Boolean);
	return parts.length > 0 ? parts.join(" ") : undefined;
}

export function memoryMetric(call: ToolCall, result?: ToolResultMessage): ReactNode {
	if (!result) return null;
	if (result.isError) return <span className="text-red">error</span>;
	const details = asRecord(result.details);
	const note = asRecord(details?.note);
	if (typeof note?.revision === "number") {
		return <span className="text-subtle tnum">rev {note.revision}</span>;
	}
	if (Array.isArray(details?.noteIds)) {
		const n = details.noteIds.length;
		return (
			<span className="text-subtle tnum">
				{formatCount(n)} {n === 1 ? "note" : "notes"}
			</span>
		);
	}
	if (call.name.toLowerCase() === "memory_save") return <span className="text-green">saved</span>;
	if (call.name.toLowerCase() === "memory_forget") return <span className="text-subtle">forgot</span>;
	return null;
}

export function MemoryTool({ call, result }: ToolRenderProps) {
	const base = call.name.toLowerCase();
	const id = argString(call, "id");
	const ids = argStringList(call, "ids");
	const query = argString(call, "query", "q");
	const scope = argString(call, "scope");
	const category = argString(call, "category");
	const tier = argString(call, "tier");
	const title = argString(call, "title");
	const hook = argString(call, "hook");
	const body = argString(call, "body");
	const reason = argString(call, "reason");
	const expectedRevision = argNumber(call, "expectedRevision");
	const ok = okResult(result);
	const details = asRecord(ok?.details);
	const note = asRecord(details?.note);
	const revision = typeof note?.revision === "number" ? note.revision : undefined;
	const output = resultText(ok).trim();
	const opLabel =
		base === "memory_save"
			? id
				? "Update"
				: "Save"
			: base === "memory_forget"
				? "Forget"
				: base === "memory_search"
					? "Search"
					: "Read";

	return (
		<div className="space-y-2" data-extension-tool="memory">
			<MetaRow>
				<MetaField label="Action" value={opLabel} />
				{scope && <MetaField label="Scope" value={scope} mono tone="muted" />}
				{category && <MetaField label="Category" value={category} mono tone="muted" />}
				{tier && <MetaField label="Tier" value={tier} mono tone="muted" />}
				{id && <MetaField label="ID" value={id} mono tone="muted" />}
				{ids.length > 0 && <MetaField label="IDs" value={ids.join(", ")} mono tone="muted" />}
				{query && <MetaField label="Query" value={query} mono />}
				{revision !== undefined ? (
					<span className="ml-auto font-mono text-[11px] text-green tnum">rev {revision}</span>
				) : expectedRevision !== undefined ? (
					<span className="ml-auto font-mono text-[11px] text-subtle tnum">rev {expectedRevision}</span>
				) : null}
			</MetaRow>

			{(title || hook || body) && (
				<div className="space-y-1 border-l border-line pl-3">
					{title && <div className="text-[13px] font-medium text-ink">{title}</div>}
					{hook && <div className="text-[12px] text-muted">{hook}</div>}
					{body && <Markdown text={body} className="pt-0.5 text-[13px] text-ink" />}
					{reason && <div className="text-[11px] text-subtle">Reason: {reason}</div>}
				</div>
			)}

			{!title && !body && reason && <div className="text-[12px] text-muted">Reason: {reason}</div>}

			{ok ? (
				output && !(title && body && output.length < 180) ? (
					<OutputBlock text={output} />
				) : output ? (
					<div className="text-[12px] text-muted">{firstNonEmptyLine(output, 160)}</div>
				) : null
			) : (
				!result && <PendingResult />
			)}
		</div>
	);
}

// =========================================================================
// 4. Recall (`recall_search`, `recall_read`, `recall_herder`, `recall_*`)
// =========================================================================

export function recallSummary(call: ToolCall): string | undefined {
	const base = call.name.toLowerCase();
	if (base === "recall_search") {
		const query = argString(call, "query");
		const project = argString(call, "project");
		const scope = argString(call, "scope");
		if (!query) return project ?? scope;
		return project ? `"${query}" in ${project}` : scope === "project" ? `"${query}" in project` : `"${query}"`;
	}
	if (base === "recall_read") {
		const sessionId = argString(call, "sessionId");
		const seq = argNumber(call, "seq");
		const fromTurn = argNumber(call, "fromTurn");
		const suffix = seq !== undefined ? ` seq ${seq}` : fromTurn !== undefined ? ` turn ${fromTurn}` : "";
		return sessionId ? `${sessionId}${suffix}` : undefined;
	}
	if (base === "recall_herder") {
		return argString(call, "runId", "project") ?? "past runs";
	}
	return argString(call, "query", "sessionId", "runId");
}

export function recallMetric(_call: ToolCall, result?: ToolResultMessage): ReactNode {
	if (!result) return null;
	if (result.isError) return <span className="text-red">error</span>;
	const details = asRecord(result.details);
	if (Array.isArray(details?.sessionIds)) {
		const n = details.sessionIds.length;
		return (
			<span className="text-subtle tnum">
				{formatCount(n)} {n === 1 ? "session" : "sessions"}
			</span>
		);
	}
	if (Array.isArray(details?.runIds)) {
		const n = details.runIds.length;
		return (
			<span className="text-subtle tnum">
				{formatCount(n)} {n === 1 ? "run" : "runs"}
			</span>
		);
	}
	if (Array.isArray(details?.turns)) {
		const n = details.turns.length;
		return (
			<span className="text-subtle tnum">
				{formatCount(n)} {n === 1 ? "turn" : "turns"}
			</span>
		);
	}
	return null;
}

export function RecallTool({ call, result }: ToolRenderProps) {
	const query = argString(call, "query");
	const sessionId = argString(call, "sessionId");
	const runId = argString(call, "runId");
	const project = argString(call, "project");
	const scope = argString(call, "scope");
	const sort = argString(call, "sort");
	const seq = argNumber(call, "seq");
	const fromTurn = argNumber(call, "fromTurn");
	const fromEvent = argNumber(call, "fromEvent");
	const ok = okResult(result);
	const output = resultText(ok).trim();

	return (
		<div className="space-y-2" data-extension-tool="recall">
			<MetaRow>
				{query && <MetaField label="Query" value={query} mono />}
				{sessionId && <MetaField label="Session" value={sessionId} mono />}
				{runId && <MetaField label="Run" value={runId} mono />}
				{project && <MetaField label="Project" value={project} mono tone="muted" />}
				{!project && scope && <MetaField label="Scope" value={scope} mono tone="muted" />}
				{sort && <MetaField label="Sort" value={sort} tone="muted" />}
				{seq !== undefined && <MetaField label="Seq" value={seq} mono tone="muted" />}
				{fromTurn !== undefined && <MetaField label="From turn" value={fromTurn} mono tone="muted" />}
				{fromEvent !== undefined && <MetaField label="From event" value={fromEvent} mono tone="muted" />}
			</MetaRow>
			{ok ? <OutputBlock text={output} /> : !result && <PendingResult />}
		</div>
	);
}

// =========================================================================
// 5. Herder (`herder_run`, `herder_step`, `herder_workflow`, `herder_*`)
// =========================================================================

export function herderSummary(call: ToolCall): string | undefined {
	const base = call.name.toLowerCase();
	if (base === "herder_run") {
		const action = argString(call, "action") ?? "run";
		const target = firstNonEmptyLine(argString(call, "goal"), 64) ?? argString(call, "runId");
		return target ? `${action} ${target}` : action;
	}
	if (base === "herder_step") {
		const role = argString(call, "role");
		const title = argString(call, "label", "task", "id") ?? firstNonEmptyLine(argString(call, "prompt"), 64);
		return role && title ? `${role} ${title}` : (title ?? role);
	}
	if (base === "herder_workflow") {
		const mode = argString(call, "mode") ?? "workflow";
		const scriptPath = argString(call, "scriptPath");
		return scriptPath ? `${mode} ${scriptPath}` : mode;
	}
	if (base === "herder_integrate") {
		const source = argString(call, "source");
		const message = firstNonEmptyLine(argString(call, "message"), 56);
		return source && message ? `${source} ${message}` : (source ?? message);
	}
	if (base === "herder_check") {
		const checks = argStringList(call, "checks");
		return checks.length > 0 ? checks.join(", ") : "all checks";
	}
	if (base === "herder_deliver") {
		const mode = argString(call, "mode") ?? "series";
		const runId = argString(call, "runId");
		return runId ? `${mode} ${runId}` : mode;
	}
	if (base === "herder_verify") return "verify";
	if (base === "herder_pick_findings") return argString(call, "title") ?? "pick findings";
	return argString(call, "action", "runId", "task", "label");
}

export function herderMetric(_call: ToolCall, result?: ToolResultMessage): ReactNode {
	if (!result) return null;
	if (result.isError) return <span className="text-red">error</span>;
	const details = asRecord(result.details);
	if (details?.approved === true) return <span className="text-green">approved</span>;
	if (details?.approved === false) return <span className="text-yellow">pending</span>;
	if (details?.aborted === true) return <span className="text-red">aborted</span>;
	if (typeof details?.status === "string" && details.status) {
		const tone = statusTone(details.status);
		const cls = tone === "green" ? "text-green" : tone === "red" ? "text-red" : tone === "yellow" ? "text-yellow" : tone === "blue" ? "text-blue" : "text-subtle";
		return <span className={cls}>{details.status}</span>;
	}
	return null;
}

export function HerderTool({ call, result }: ToolRenderProps) {
	const op = call.name.toLowerCase().replace(/^herder_/, "");
	const action = argString(call, "action", "mode");
	const runId = argString(call, "runId");
	const role = argString(call, "role");
	const task = argString(call, "task", "id", "label");
	const phase = argString(call, "phase");
	const source = argString(call, "source");
	const effort = argString(call, "effort");
	const checks = argStringList(call, "checks", "gate");
	const scriptPath = argString(call, "scriptPath");
	const script = argString(call, "script");
	const prompt = argString(call, "prompt", "goal", "message");
	const ok = okResult(result);
	const output = resultText(ok).trim();

	return (
		<div className="space-y-2" data-extension-tool="herder">
			<MetaRow>
				<MetaField label="Op" value={action ? `${op} ${action}` : op} mono />
				{runId && <MetaField label="Run" value={runId} mono tone="muted" />}
				{role && <MetaField label="Role" value={role} mono />}
				{task && <MetaField label="Task" value={task} mono />}
				{phase && <MetaField label="Phase" value={phase} tone="muted" />}
				{source && <MetaField label="Source" value={source} mono />}
				{scriptPath && <MetaField label="Script" value={scriptPath} mono />}
				{checks.length > 0 && <MetaField label="Checks" value={checks.join(", ")} mono tone="muted" />}
				{effort && <MetaField label="Effort" value={effort} tone="muted" />}
			</MetaRow>

			{prompt && (
				<div className="border-l border-line pl-3 text-[13px] whitespace-pre-wrap text-ink">{prompt}</div>
			)}
			{script && <CodeBlock code={script} language="typescript" />}
			{ok ? output ? <OutputBlock text={output} /> : null : !result && <PendingResult />}
		</div>
	);
}

// =========================================================================
// 6. Council (`council`)
// =========================================================================

const DEFAULT_COUNCIL_MEMBERS = ["caspar", "melchior", "balthasar"] as const;

export function councilSummary(call: ToolCall): string | undefined {
	return firstNonEmptyLine(argString(call, "topic"), 88);
}

export function councilMetric(call: ToolCall, result?: ToolResultMessage): ReactNode {
	if (result?.isError) return <span className="text-red">error</span>;
	const members = argStringList(call, "members");
	const count = members.length > 0 ? members.length : DEFAULT_COUNCIL_MEMBERS.length;
	const rounds = argNumber(call, "rounds") ?? 2;
	return (
		<span className="text-subtle tnum">
			{count} advisors {rounds}r
		</span>
	);
}

export function CouncilTool({ call, result }: ToolRenderProps) {
	const topic = argString(call, "topic");
	const members = argStringList(call, "members");
	const advisors = members.length > 0 ? members : [...DEFAULT_COUNCIL_MEMBERS];
	const rounds = argNumber(call, "rounds") ?? 2;
	const paths = argStringList(call, "paths");
	const ok = okResult(result);
	const output = resultText(ok).trim();

	return (
		<div className="space-y-2 border-l border-line pl-3" data-extension-tool="council">
			{topic && <div className="text-[13px] font-medium text-ink">{topic}</div>}
			<MetaRow>
				<MetaField
					label="Advisors"
					value={advisors.map((name) => name.charAt(0).toUpperCase() + name.slice(1)).join(", ")}
				/>
				<MetaField label="Depth" value={`${rounds} ${rounds === 1 ? "round" : "rounds"}`} tone="muted" />
				{paths.length > 0 && <MetaField label="Paths" value={paths.join(", ")} mono tone="muted" />}
			</MetaRow>
			{ok ? output ? <OutputBlock text={output} /> : null : !result && <PendingResult />}
		</div>
	);
}

// =========================================================================
// 7. Processes (`process_start`, `process_list`, `process_logs`, `process_stop`, `process_restart`, `process_wait`)
// =========================================================================

export function processSummary(call: ToolCall): string | undefined {
	const base = call.name.toLowerCase();
	const name = argString(call, "name");
	const command = firstNonEmptyLine(argString(call, "command"), 64);
	if (base === "process_start") {
		if (name && command) return `${name} ${command}`;
		return command ?? name;
	}
	if (base === "process_wait") {
		const until = argString(call, "until");
		const pattern = argString(call, "pattern");
		return [name, until ? `until ${until}` : undefined, pattern ? `/${pattern}/` : undefined].filter(Boolean).join(" ") || undefined;
	}
	if (base === "process_logs") {
		const filter = argString(call, "filter");
		return filter && name ? `${name} /${filter}/` : (name ?? filter);
	}
	if (base === "process_list") return "managed processes";
	return name ?? command;
}

export function processMetric(_call: ToolCall, result?: ToolResultMessage): ReactNode {
	if (!result) return null;
	if (result.isError) return <span className="text-red">error</span>;
	const details = asRecord(result.details);
	const proc = asRecord(details?.process);
	if (typeof proc?.status === "string" && proc.status) {
		const tone = statusTone(proc.status);
		const cls = tone === "green" ? "text-green" : tone === "red" ? "text-red" : tone === "yellow" ? "text-yellow" : tone === "blue" ? "text-blue" : "text-subtle";
		return <span className={cls}>{proc.status}</span>;
	}
	if (Array.isArray(details?.processes)) {
		const n = details.processes.length;
		return (
			<span className="text-subtle tnum">
				{formatCount(n)} {n === 1 ? "proc" : "procs"}
			</span>
		);
	}
	if (typeof details?.outcome === "string") {
		return <span className="text-subtle">{details.outcome}</span>;
	}
	return null;
}

export function ProcessTool({ call, result }: ToolRenderProps) {
	const op = call.name.toLowerCase().replace(/^process_/, "");
	const name = argString(call, "name");
	const command = argString(call, "command");
	const cwd = argString(call, "cwd");
	const kind = argString(call, "kind");
	const until = argString(call, "until");
	const pattern = argString(call, "pattern", "filter");
	const ok = okResult(result);
	const details = asRecord(ok?.details);
	const proc = asRecord(details?.process);
	const procStatus = typeof proc?.status === "string" ? proc.status : undefined;
	const procPid = typeof proc?.pid === "number" ? proc.pid : undefined;
	const procUrls = Array.isArray(proc?.urls) ? proc.urls.filter((u): u is string => typeof u === "string") : [];
	const processList = Array.isArray(details?.processes)
		? details.processes.map(asRecord).filter((v): v is Record<string, unknown> => Boolean(v))
		: [];
	const output = resultText(ok).trim();

	return (
		<div className="space-y-2" data-extension-tool="process">
			<MetaRow>
				<MetaField label="Process" value={name ?? op} mono />
				{name && <MetaField label="Op" value={op} tone="muted" />}
				{kind && <MetaField label="Kind" value={kind} tone="muted" />}
				{until && <MetaField label="Until" value={until} mono tone="muted" />}
				{pattern && <MetaField label="Pattern" value={pattern} mono tone="muted" />}
				{cwd && <MetaField label="Cwd" value={cwd} mono tone="muted" />}
				{procPid !== undefined && <MetaField label="PID" value={procPid} mono tone="muted" />}
				{procStatus && (
					<span className="ml-auto font-mono text-[11px]">
						<MetaField value={procStatus} tone={statusTone(procStatus)} />
					</span>
				)}
			</MetaRow>

			{command && <CodeBlock code={command} language="bash" wrap />}

			{procUrls.length > 0 && (
				<MetaRow>
					<MetaField label="URLs" value={procUrls.join(" ")} mono tone="blue" />
				</MetaRow>
			)}

			{ok ? (
				processList.length > 0 ? (
					<div className="border-t border-line/70">
						{processList.map((item, idx) => (
							<div key={String(item.id ?? item.name ?? idx)} className="flex items-baseline gap-3 border-b border-line/50 py-1 text-[12px]">
								<span className="font-mono font-medium text-ink">{String(item.name ?? item.id ?? "process")}</span>
								{typeof item.command === "string" && <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted">{item.command}</span>}
								{typeof item.pid === "number" && <span className="font-mono text-[11px] text-subtle tnum">pid {item.pid}</span>}
								{typeof item.status === "string" && (
									<span className="font-mono text-[11px]">
										<MetaField value={item.status} tone={statusTone(item.status)} />
									</span>
								)}
							</div>
						))}
					</div>
				) : output ? (
					<OutputBlock text={output} />
				) : null
			) : (
				!result && <PendingResult />
			)}
		</div>
	);
}

// =========================================================================
// 8. Browser & Desktop (`agent_browser`, `agent_desktop`)
// =========================================================================

export function automationSummary(call: ToolCall): string | undefined {
	const argv = argStringList(call, "argv");
	if (argv.length > 0) return argv.join(" ");
	return argString(call, "action", "command", "url", "selector");
}

export function automationMetric(call: ToolCall, result?: ToolResultMessage): ReactNode {
	if (result?.isError) return <span className="text-red">error</span>;
	const headed = argBoolean(call, "headed");
	const hasImage = result?.content.some((c) => c.type === "image");
	if (hasImage) return <span className="text-subtle">screenshot</span>;
	if (headed) return <span className="text-subtle">headed</span>;
	return null;
}

export function AutomationTool({ call, result }: ToolRenderProps) {
	const isDesktop = call.name.toLowerCase().includes("desktop");
	const argv = argStringList(call, "argv");
	const fallbackCmd = argString(call, "action", "command", "url");
	const session = argString(call, "session");
	const headed = argBoolean(call, "headed");
	const timeoutMs = argNumber(call, "timeoutMs");
	const ok = okResult(result);
	const output = resultText(ok).trim();
	const hasImage = Boolean(ok?.content.some((c) => c.type === "image"));

	return (
		<div className="space-y-2" data-extension-tool={isDesktop ? "desktop" : "browser"}>
			<MetaRow>
				<MetaField value={argv.length > 0 ? argv.join(" ") : (fallbackCmd ?? call.name)} mono />
				{session && <MetaField label="Session" value={session} mono tone="muted" />}
				{headed && <MetaField value="headed" tone="yellow" />}
				{timeoutMs !== undefined && <MetaField label="Timeout" value={`${Math.round(timeoutMs / 1000)}s`} mono tone="muted" />}
			</MetaRow>

			{ok ? (
				<>
					<ResultImages result={ok} />
					{output && (
						hasImage && output.length > 400 ? (
							<Toggle className="text-[12px]" label={<span className="text-muted">Snapshot / output</span>}>
								<OutputBlock text={output} />
							</Toggle>
						) : (
							<OutputBlock text={output} />
						)
					)}
				</>
			) : (
				!result && <PendingResult />
			)}
		</div>
	);
}

// =========================================================================
// 9. Goal, Scratch, Selfdrive, Swarm Board, Agents-MD
// =========================================================================

export function goalSummary(call: ToolCall): string | undefined {
	const state = argString(call, "state");
	const reason = firstNonEmptyLine(argString(call, "reason"), 72);
	return state && reason ? `${state} ${reason}` : (reason ?? state);
}

export function goalMetric(call: ToolCall, result?: ToolResultMessage): ReactNode {
	if (result?.isError) return <span className="text-red">error</span>;
	const state = argString(call, "state");
	if (!state) return null;
	const tone = statusTone(state);
	const cls = tone === "green" ? "text-green" : tone === "red" ? "text-red" : tone === "yellow" ? "text-yellow" : "text-subtle";
	return <span className={cls}>{state}</span>;
}

export function GoalTool({ call, result }: ToolRenderProps) {
	const state = argString(call, "state");
	const reason = argString(call, "reason");
	const ok = okResult(result);
	const output = resultText(ok).trim();

	return (
		<div className="space-y-2" data-extension-tool="goal">
			<MetaRow>
				{state && <MetaField label="State" value={state} mono tone={statusTone(state)} />}
			</MetaRow>
			{reason && <div className="border-l border-line pl-3 text-[13px] whitespace-pre-wrap text-ink">{reason}</div>}
			{ok ? output ? <div className="text-[12px] text-muted">{output}</div> : null : !result && <PendingResult />}
		</div>
	);
}

export function scratchSummary(call: ToolCall): string | undefined {
	const action = argString(call, "action");
	const name = argString(call, "name");
	const purpose = firstNonEmptyLine(argString(call, "purpose"), 56);
	return [action, name, purpose].filter(Boolean).join(" ") || undefined;
}

export function ScratchTool({ call, result }: ToolRenderProps) {
	const action = argString(call, "action") ?? (call.name.replace(/^scratch_?/, "") || "scratch");
	const name = argString(call, "name");
	const purpose = argString(call, "purpose");
	const ttlHours = argNumber(call, "ttlHours");
	const ok = okResult(result);
	const output = resultText(ok).trim();

	return (
		<div className="space-y-2" data-extension-tool="scratch">
			<MetaRow>
				<MetaField label="Action" value={action} mono />
				{name && <MetaField label="Name" value={name} mono />}
				{ttlHours !== undefined && <MetaField label="TTL" value={`${ttlHours}h`} mono tone="muted" />}
			</MetaRow>
			{purpose && <div className="text-[12px] text-muted">{purpose}</div>}
			{ok ? output ? <OutputBlock text={output} /> : null : !result && <PendingResult />}
		</div>
	);
}

export function selfdriveSummary(call: ToolCall): string | undefined {
	const base = call.name.toLowerCase();
	if (base === "selfdrive_next") {
		const action = argString(call, "action");
		const reason = firstNonEmptyLine(argString(call, "reason"), 64);
		return [action, reason].filter(Boolean).join(" ") || undefined;
	}
	const id = argString(call, "id");
	const status = argString(call, "status");
	const title = firstNonEmptyLine(argString(call, "title"), 64);
	return [id, status, title].filter(Boolean).join(" ") || undefined;
}

export function SelfdriveTool({ call, result }: ToolRenderProps) {
	const id = argString(call, "id");
	const action = argString(call, "action");
	const status = argString(call, "status");
	const title = argString(call, "title");
	const reason = argString(call, "reason", "why", "result");
	const seconds = argNumber(call, "seconds");
	const ok = okResult(result);
	const output = resultText(ok).trim();

	return (
		<div className="space-y-2" data-extension-tool="selfdrive">
			<MetaRow>
				{id && <MetaField label="Task" value={id} mono />}
				{action && <MetaField label="Next" value={action} mono />}
				{status && <MetaField label="Status" value={status} mono tone={statusTone(status)} />}
				{seconds !== undefined && <MetaField label="Wait" value={`${seconds}s`} mono tone="muted" />}
			</MetaRow>
			{title && <div className="text-[13px] font-medium text-ink">{title}</div>}
			{reason && <div className="border-l border-line pl-3 text-[12px] whitespace-pre-wrap text-muted">{reason}</div>}
			{ok ? output ? <div className="text-[12px] text-muted">{output}</div> : null : !result && <PendingResult />}
		</div>
	);
}

export function swarmBoardSummary(call: ToolCall): string | undefined {
	const action = argString(call, "action");
	const id = argString(call, "id", "cardId");
	const title = firstNonEmptyLine(argString(call, "title"), 64);
	return [action, id, title].filter(Boolean).join(" ") || undefined;
}

export function SwarmBoardTool({ call, result }: ToolRenderProps) {
	const action = argString(call, "action");
	const id = argString(call, "id", "cardId");
	const status = argString(call, "status");
	const title = argString(call, "title");
	const note = argString(call, "note");
	const ok = okResult(result);
	const output = resultText(ok).trim();

	return (
		<div className="space-y-2" data-extension-tool="swarm-board">
			<MetaRow>
				{action && <MetaField label="Action" value={action} mono />}
				{id && <MetaField label="Card" value={id} mono />}
				{status && <MetaField label="Status" value={status} mono tone={statusTone(status)} />}
			</MetaRow>
			{title && <div className="text-[13px] font-medium text-ink">{title}</div>}
			{note && <div className="text-[12px] text-muted">{note}</div>}
			{ok ? output ? <OutputBlock text={output} /> : null : !result && <PendingResult />}
		</div>
	);
}
