import { useContext, useMemo, useState } from "react";
import { CliToolLogo, classifyCliToolLogo, formatMcpServerName } from "../../components/CliToolLogo";
import { Icon } from "../../components/icons";
import { MarkdownFileOpenerContext, MarkdownFileResolverContext } from "../../components/Markdown";
import { cx } from "../../components/ui";
import { useCopyFeedback } from "../../lib/clipboard";
import { formatCount } from "../../lib/format";
import { contentImages } from "../timeline";
import { ToolCardOutputSection, ToolCardSegmentedToggle, ToolCardStatusBadge, ToolCopyIconButton } from "./card";
import { args, PendingResult, parseToolName, ResultImages, resultText, type ToolRenderProps } from "./shared";
import { extractLinks, LinkCard, type WebLink } from "./web";

const URL_EXACT_RE = /^https?:\/\/[^\s]+$/;
const LIKELY_PATH_RE = /^(?:\/[\w.@+-][\w./@+-]*|(?:\.\.?\/)?(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]{1,10})$/;

export interface ParsedStructuredJson {
	pretty: string;
	isArray: boolean;
	count: number;
	differsFromRaw: boolean;
	value: unknown;
}

export interface TabularJsonData {
	readonly columns: readonly string[];
	readonly rows: readonly Record<string, unknown>[];
	readonly totalRows: number;
}

const MAX_TABLE_COLUMNS = 8;
const MAX_TABLE_ROWS = 500;
const WRAPPER_ARRAY_KEYS = ["items", "rows", "data", "results", "issues", "pulls", "records", "entries", "events"] as const;

/** Parses a JSON object or array payload for structured pretty-printing (ignores bare primitives). */
export function tryParseStructuredJson(raw: string): ParsedStructuredJson | null {
	const trimmed = raw.trim();
	if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return null;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (!parsed || typeof parsed !== "object") return null;
		const pretty = JSON.stringify(parsed, null, 2);
		const isArray = Array.isArray(parsed);
		const count = isArray ? parsed.length : Object.keys(parsed as Record<string, unknown>).length;
		return {
			pretty,
			isArray,
			count,
			differsFromRaw: pretty !== trimmed,
			value: parsed,
		};
	} catch {
		return null;
	}
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Extracts a compact tabular view from homogeneous JSON object arrays (either top-level `[...]`
 * or wrapped under standard collection keys like `items`, `rows`, `data`, `results`).
 */
export function extractTabularJson(parsed: unknown): TabularJsonData | null {
	let candidate: unknown[] | null = null;
	if (Array.isArray(parsed)) {
		candidate = parsed;
	} else if (isPlainRecord(parsed)) {
		for (const key of WRAPPER_ARRAY_KEYS) {
			const val = parsed[key];
			if (Array.isArray(val) && val.length >= 2) {
				candidate = val;
				break;
			}
		}
	}
	if (!candidate || candidate.length < 2) return null;

	const recordRows = candidate.filter(isPlainRecord);
	if (recordRows.length !== candidate.length) return null;

	const keyCounts = new Map<string, number>();
	const scalarCounts = new Map<string, number>();
	for (const row of recordRows.slice(0, 100)) {
		for (const [k, v] of Object.entries(row)) {
			keyCounts.set(k, (keyCounts.get(k) ?? 0) + 1);
			if (v === null || v === undefined || typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
				scalarCounts.set(k, (scalarCounts.get(k) ?? 0) + 1);
			}
		}
	}
	if (keyCounts.size < 2) return null;

	// Prefer columns that hold scalar values in at least half of sampled rows.
	const sampleSize = Math.min(recordRows.length, 100);
	const columns: string[] = [];
	for (const [key, count] of keyCounts) {
		const scalar = scalarCounts.get(key) ?? 0;
		if (count >= Math.ceil(sampleSize * 0.4) && scalar >= Math.ceil(count * 0.5)) {
			columns.push(key);
			if (columns.length >= MAX_TABLE_COLUMNS) break;
		}
	}
	if (columns.length < 2) return null;

	return {
		columns,
		rows: recordRows.slice(0, MAX_TABLE_ROWS),
		totalRows: recordRows.length,
	};
}

function cellPlainText(value: unknown): string {
	if (value === null || value === undefined) return "";
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}

function compareCellValues(a: unknown, b: unknown): number {
	const aNull = a === null || a === undefined || a === "";
	const bNull = b === null || b === undefined || b === "";
	if (aNull && bNull) return 0;
	if (aNull) return 1;
	if (bNull) return -1;
	if (typeof a === "number" && typeof b === "number") return a - b;
	if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
	const sa = cellPlainText(a);
	const sb = cellPlainText(b);
	const na = Number(sa);
	const nb = Number(sb);
	if (Number.isFinite(na) && Number.isFinite(nb) && sa.trim() !== "" && sb.trim() !== "") {
		return na - nb;
	}
	return sa.localeCompare(sb, undefined, { numeric: true, sensitivity: "base" });
}

function escapeCsvCell(value: string): string {
	if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
	return value;
}

function toCsv(columns: readonly string[], rows: readonly Record<string, unknown>[]): string {
	const header = columns.map(escapeCsvCell).join(",");
	const body = rows.map((row) => columns.map((col) => escapeCsvCell(cellPlainText(row[col]))).join(","));
	return [header, ...body].join("\n");
}

function formatShortUrlLabel(rawUrl: string): string {
	try {
		const parsed = new URL(rawUrl);
		const segs = parsed.pathname.split("/").filter(Boolean);
		const tail = segs.length >= 2 ? segs.slice(-2).join("/") : segs[0] || parsed.host.replace(/^www\./, "");
		return tail;
	} catch {
		return rawUrl;
	}
}

function renderTableCell(value: unknown) {
	if (value === null || value === undefined || value === "") {
		return <span className="text-subtle/70">—</span>;
	}
	if (typeof value === "number") {
		return <span className="font-mono text-[12px] text-blue tnum">{String(value)}</span>;
	}
	if (typeof value === "boolean") {
		return (
			<span className="inline-flex rounded-[4px] bg-code px-1.5 py-px font-mono text-[11px] text-muted">
				{String(value)}
			</span>
		);
	}
	if (typeof value === "string") {
		if (!value.includes("\n") && URL_EXACT_RE.test(value)) {
			return (
				<a
					href={value}
					target="_blank"
					rel="noopener noreferrer"
					title={value}
					className="font-mono text-[11px] text-blue underline decoration-blue/40 underline-offset-2 transition-colors hover:decoration-blue"
				>
					{formatShortUrlLabel(value)}
				</a>
			);
		}
		const lower = value.toLowerCase();
		if (lower === "open" || lower === "merged" || lower === "done" || lower === "passed" || lower === "ok") {
			return (
				<span className="inline-flex rounded-[4px] bg-green-soft px-1.5 py-px font-mono text-[11px] text-green">
					{value}
				</span>
			);
		}
		if (lower === "failed" || lower === "error" || lower === "blocked" || lower === "critical") {
			return (
				<span className="inline-flex rounded-[4px] bg-red-soft px-1.5 py-px font-mono text-[11px] text-red">
					{value}
				</span>
			);
		}
		return (
			<span className="block max-w-[260px] truncate text-[12px] text-ink" title={value.length > 36 ? value : undefined}>
				{value}
			</span>
		);
	}
	const compact = cellPlainText(value);
	return (
		<span className="block max-w-[220px] truncate font-mono text-[11px] text-muted" title={compact}>
			{compact}
		</span>
	);
}

function McpJsonTable({ data }: { data: TabularJsonData }) {
	const [query, setQuery] = useState("");
	const [sort, setSort] = useState<{ column: string; dir: "asc" | "desc" } | null>(null);
	const { copied: copiedCsv, copy: copyCsv } = useCopyFeedback();

	const filteredRows = useMemo(() => {
		const trimmed = query.trim().toLowerCase();
		if (!trimmed) return data.rows;
		return data.rows.filter((row) =>
			data.columns.some((col) => cellPlainText(row[col]).toLowerCase().includes(trimmed)),
		);
	}, [data.columns, data.rows, query]);

	const visibleRows = useMemo(() => {
		if (!sort) return filteredRows;
		const { column, dir } = sort;
		return [...filteredRows].sort((a, b) => {
			const cmp = compareCellValues(a[column], b[column]);
			return dir === "asc" ? cmp : -cmp;
		});
	}, [filteredRows, sort]);

	const toggleSort = (column: string) => {
		setSort((prev) => {
			if (!prev || prev.column !== column) return { column, dir: "asc" };
			if (prev.dir === "asc") return { column, dir: "desc" };
			return null;
		});
	};

	const showFilter = data.rows.length >= 3;

	return (
		<div className="space-y-1.5" data-mcp-table="">
			<div className="flex items-center justify-between gap-2">
				{showFilter ? (
					<div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-[4px] border border-line bg-page/90 px-2 py-0.5">
						<Icon name="search" size={11} className="shrink-0 text-subtle" />
						<input
							type="text"
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							placeholder="Filter rows…"
							aria-label="Filter table rows"
							data-mcp-table-filter=""
							className="min-w-0 flex-1 bg-transparent font-sans text-[11px] text-ink outline-none placeholder:text-subtle"
						/>
						{query && (
							<>
								<span className="shrink-0 font-mono text-[11px] text-subtle tnum">
									{formatCount(visibleRows.length)}/{formatCount(data.rows.length)}
								</span>
								<button
									type="button"
									onClick={() => setQuery("")}
									aria-label="Clear table filter"
									className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-[3px] text-subtle hover:bg-hover hover:text-ink"
								>
									<Icon name="close" size={10} />
								</button>
							</>
						)}
					</div>
				) : (
					<span />
				)}
				<button
					type="button"
					onClick={() => copyCsv(toCsv(data.columns, visibleRows))}
					data-mcp-table-copy-csv=""
					className={cx(
						"inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[4px] px-1.5 font-mono text-[11px] transition-colors hover:bg-page",
						copiedCsv ? "text-green" : "text-subtle hover:text-ink",
					)}
				>
					<Icon name={copiedCsv ? "check" : "copy"} size={11} />
					<span>{copiedCsv ? "CSV copied" : "CSV"}</span>
				</button>
			</div>

			<div className="max-h-[340px] overflow-auto rounded-[4px] border border-line/80 bg-page">
				<table className="w-full border-collapse text-left">
					<thead className="sticky top-0 z-10 border-b border-line bg-sidebar/95">
						<tr>
							{data.columns.map((col) => {
								const activeSort = sort?.column === col ? sort.dir : null;
								return (
									<th key={col} className="p-0 font-normal">
										<button
											type="button"
											onClick={() => toggleSort(col)}
											data-mcp-table-sort={col}
											aria-sort={activeSort === "asc" ? "ascending" : activeSort === "desc" ? "descending" : "none"}
											className="flex w-full cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-1.5 font-mono text-[11px] font-medium text-muted transition-colors hover:text-ink"
										>
											<span>{col}</span>
											{activeSort && (
												<span className="text-[11px] text-ink" aria-hidden="true">
													{activeSort === "asc" ? "↑" : "↓"}
												</span>
											)}
										</button>
									</th>
								);
							})}
						</tr>
					</thead>
					<tbody className="divide-y divide-line/60">
						{visibleRows.length === 0 ? (
							<tr>
								<td colSpan={data.columns.length} className="px-2.5 py-2 font-sans text-[11px] italic text-subtle">
									No rows match “{query.trim()}”.
								</td>
							</tr>
						) : (
							visibleRows.map((row, rIdx) => (
								<tr key={rIdx} className="transition-colors hover:bg-sidebar/40">
									{data.columns.map((col) => (
										<td key={col} className="px-2.5 py-1.5 align-middle">
											{renderTableCell(row[col])}
										</td>
									))}
								</tr>
							))
						)}
					</tbody>
				</table>
			</div>
			{data.totalRows > data.rows.length && (
				<div className="font-sans text-[11px] italic text-subtle">
					Showing first {formatCount(data.rows.length)} of {formatCount(data.totalRows)} rows.
				</div>
			)}
		</div>
	);
}

function isShortPrimitiveArray(value: unknown): value is readonly (string | number | boolean)[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > 10) return false;
	return value.every((item) => {
		if (typeof item === "number" || typeof item === "boolean") return true;
		return typeof item === "string" && item.length > 0 && item.length <= 36 && !item.includes("\n");
	});
}

function serializeParamCopyValue(value: unknown): string {
	if (typeof value === "string") return value;
	if (value === undefined) return "undefined";
	try {
		return JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
}

function resolveClickableFilePath(
	value: string,
	resolveFile?: (rawPath: string) => string | undefined,
): string | undefined {
	if (!LIKELY_PATH_RE.test(value)) return undefined;
	if (value.startsWith("/")) return value;
	return resolveFile?.(value);
}

function McpParamRow({
	name,
	value,
	keyWidthCh,
	onOpenFile,
	resolveFile,
}: {
	name: string;
	value: unknown;
	keyWidthCh: number;
	onOpenFile?: (target: { path: string; isDir: boolean }) => void;
	resolveFile?: (rawPath: string) => string | undefined;
}) {
	const { copied, copy } = useCopyFeedback();

	const renderValue = () => {
		if (typeof value === "string") {
			if (value.length === 0) {
				return <span className="font-mono text-[12px] leading-[1.5] italic text-subtle/80">""</span>;
			}
			if (!value.includes("\n") && URL_EXACT_RE.test(value)) {
				return (
					<a
						href={value}
						target="_blank"
						rel="noopener noreferrer"
						className="font-mono text-[12px] leading-[1.5] break-all text-blue underline decoration-blue/40 underline-offset-2 transition-colors hover:decoration-blue"
					>
						{value}
					</a>
				);
			}
			if (!value.includes("\n") && onOpenFile) {
				const absPath = resolveClickableFilePath(value, resolveFile);
				if (absPath) {
					return (
						<button
							type="button"
							data-mcp-open-file={absPath}
							title={`Open ${absPath}`}
							onClick={() => onOpenFile({ path: absPath, isDir: false })}
							className="cursor-pointer text-left font-mono text-[12px] leading-[1.5] break-all text-ink underline decoration-line-strong underline-offset-2 transition-colors hover:text-blue hover:decoration-blue"
						>
							{value}
						</button>
					);
				}
			}
			if (value.includes("\n")) {
				return (
					<pre className="m-0 max-h-[180px] overflow-auto font-mono text-[12px] leading-[1.5] whitespace-pre-wrap break-words text-ink">
						{value}
					</pre>
				);
			}
			return <span className="font-mono text-[12px] leading-[1.5] break-words text-ink">{value}</span>;
		}

		if (typeof value === "number") {
			return <span className="font-mono text-[12px] leading-[1.5] text-blue tnum">{String(value)}</span>;
		}
		if (typeof value === "boolean") {
			return (
				<span className="inline-flex rounded-[4px] bg-code/80 px-1.5 py-px font-mono text-[11px] font-medium text-muted">
					{String(value)}
				</span>
			);
		}
		if (value === null || value === undefined) {
			return <span className="font-mono text-[12px] leading-[1.5] italic text-subtle">null</span>;
		}
		if (Array.isArray(value)) {
			if (value.length === 0) {
				return <span className="font-mono text-[12px] leading-[1.5] text-subtle">[]</span>;
			}
			if (isShortPrimitiveArray(value)) {
				return (
					<div className="flex flex-wrap items-center gap-1 pt-[1px]" data-mcp-param-chips="">
						{value.map((item, idx) => (
							<span
								key={idx}
								className="inline-flex rounded-[4px] bg-code/80 px-1.5 py-px font-mono text-[11px] text-ink"
							>
								{String(item)}
							</span>
						))}
					</div>
				);
			}
		}
		return (
			<pre className="m-0 max-h-[180px] overflow-auto font-mono text-[11px] leading-[1.5] whitespace-pre-wrap break-words text-ink/90">
				{serializeParamCopyValue(value)}
			</pre>
		);
	};

	return (
		<div className="group/mparam flex items-start gap-3 py-1.5" data-mcp-param={name}>
			<span
				className="shrink-0 truncate pt-[1px] font-mono text-[11px] leading-[1.5] text-subtle"
				style={{ width: `${keyWidthCh}ch` }}
				title={name}
			>
				{name}
			</span>
			<div className="min-w-0 flex-1">{renderValue()}</div>
			<button
				type="button"
				onClick={() => copy(serializeParamCopyValue(value))}
				data-mcp-copy-param={name}
				title={copied ? "Copied value" : `Copy ${name}`}
				aria-label={copied ? "Copied value" : `Copy ${name}`}
				className={cx(
					"mt-[1px] inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-[4px] transition-opacity duration-100 hover:bg-hover focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-accent",
					copied ? "opacity-100 text-green" : "opacity-0 text-subtle hover:text-ink group-hover/mparam:opacity-100",
				)}
			>
				<Icon name={copied ? "check" : "copy"} size={11} />
			</button>
		</div>
	);
}

function McpLinksBody({ links }: { links: readonly WebLink[] }) {
	return (
		<div className="grid gap-1 sm:grid-cols-2" data-mcp-links="">
			{links.map((link) => (
				<LinkCard key={link.url} link={link} compact />
			))}
		</div>
	);
}

export interface McpToolProps extends ToolRenderProps {
	/** When true (MCP web search/fetch servers), extracts URLs into compact LinkCards with a `Links | Raw` toggle. */
	enableWebLinks?: boolean;
}

export function McpTool({ call, result, enableWebLinks = false }: McpToolProps) {
	const parsed = useMemo(() => parseToolName(call.name), [call.name]);
	const server = parsed.server ?? "mcp";
	const logoKind = useMemo(() => classifyCliToolLogo(server), [server]);
	const serverLabel = useMemo(() => formatMcpServerName(server), [server]);

	const argRecord = useMemo(() => args(call), [call]);
	const argEntries = useMemo(() => Object.entries(argRecord), [argRecord]);
	const hasArgs = argEntries.length > 0;
	const prettyArgs = useMemo(() => (hasArgs ? JSON.stringify(argRecord, null, 2) : "{}"), [argRecord, hasArgs]);
	const keyWidthCh = useMemo(
		() => Math.min(18, Math.max(6, ...argEntries.map(([key]) => key.length))),
		[argEntries],
	);

	const openFile = useContext(MarkdownFileOpenerContext);
	const resolveFile = useContext(MarkdownFileResolverContext);
	const { copied: copiedArgs, copy: copyArgs } = useCopyFeedback();

	const [argsMode, setArgsMode] = useState<"params" | "json">("params");
	const [webOutputMode, setWebOutputMode] = useState<"links" | "raw">("links");
	const [jsonOutputMode, setJsonOutputMode] = useState<"table" | "pretty" | "raw">("table");

	const rawOutput = result ? resultText(result) : "";
	const images = useMemo(() => (result ? contentImages(result.content) : []), [result]);
	const links = useMemo(
		() => (enableWebLinks && result && !result.isError ? extractLinks(argRecord, rawOutput) : []),
		[argRecord, enableWebLinks, rawOutput, result],
	);
	const jsonOutput = useMemo(() => tryParseStructuredJson(rawOutput), [rawOutput]);
	const tabularOutput = useMemo(
		() => (jsonOutput && !result?.isError ? extractTabularJson(jsonOutput.value) : null),
		[jsonOutput, result?.isError],
	);

	const hasLinks = links.length > 0;
	const hasTable = !hasLinks && tabularOutput !== null;
	const activeWebMode = hasLinks ? webOutputMode : "raw";
	const showPrettyToggle = !hasLinks && Boolean(jsonOutput?.differsFromRaw);
	const activeJsonMode: "table" | "pretty" | "raw" = hasTable
		? jsonOutputMode === "raw" && !showPrettyToggle
			? "pretty"
			: jsonOutputMode
		: jsonOutput
			? jsonOutputMode === "raw" && showPrettyToggle
				? "raw"
				: "pretty"
			: "raw";

	const renderedOutputText =
		jsonOutput && activeJsonMode !== "raw" ? jsonOutput.pretty : rawOutput;

	const outputMetaLabel = (() => {
		if (hasLinks && activeWebMode === "links") {
			return `${formatCount(links.length)} ${links.length === 1 ? "link" : "links"}`;
		}
		if (hasTable && activeJsonMode === "table" && tabularOutput) {
			return `Table · ${formatCount(tabularOutput.totalRows)} rows`;
		}
		if (jsonOutput && activeJsonMode === "pretty") {
			return jsonOutput.isArray
				? `JSON · ${formatCount(jsonOutput.count)} ${jsonOutput.count === 1 ? "item" : "items"}`
				: "JSON";
		}
		if (showPrettyToggle && activeJsonMode === "raw") {
			return "Raw";
		}
		if (!rawOutput.trim() && images.length > 0) {
			return `${formatCount(images.length)} ${images.length === 1 ? "image" : "images"}`;
		}
		return undefined;
	})();

	const jsonToggleOptions = hasTable
		? showPrettyToggle
			? ([
					{ value: "table", label: "Table" },
					{ value: "pretty", label: "JSON" },
					{ value: "raw", label: "Raw" },
				] as const)
			: ([
					{ value: "table", label: "Table" },
					{ value: "pretty", label: "JSON" },
				] as const)
		: ([
				{ value: "pretty", label: "Pretty" },
				{ value: "raw", label: "Raw" },
			] as const);

	const outputHeaderExtra = hasLinks ? (
		<ToolCardSegmentedToggle
			value={activeWebMode}
			onChange={setWebOutputMode}
			options={[
				{ value: "links", label: "Links" },
				{ value: "raw", label: "Raw" },
			]}
			ariaLabel="MCP output view"
			surface="code"
			dataAttr={{ "data-mcp-output-toggle": "" }}
		/>
	) : hasTable || showPrettyToggle ? (
		<ToolCardSegmentedToggle
			value={activeJsonMode}
			onChange={setJsonOutputMode}
			options={jsonToggleOptions}
			ariaLabel="MCP JSON output view"
			surface="code"
			dataAttr={{ "data-mcp-output-toggle": "" }}
		/>
	) : undefined;

	const imagesOnlyInWell = Boolean(result && !result.isError && !rawOutput.trim() && !hasLinks && images.length > 0);
	const customOutputBody =
		hasLinks && activeWebMode === "links" ? (
			<McpLinksBody links={links} />
		) : hasTable && activeJsonMode === "table" && tabularOutput ? (
			<McpJsonTable data={tabularOutput} />
		) : imagesOnlyInWell ? (
			<ResultImages result={result} />
		) : undefined;

	return (
		<div className="space-y-2">
			<div className="overflow-hidden rounded-[6px] border border-line bg-page" data-mcp-card="" data-mcp-server={server}>
				<div className="flex min-h-[28px] items-center justify-between gap-2 border-b border-line/80 bg-sidebar/70 px-2.5 py-1">
					<div className="flex min-w-0 items-center gap-1.5">
						{logoKind ? (
							<CliToolLogo kind={logoKind} size={12} />
						) : (
							<Icon name="plug" size={11} className="shrink-0 text-blue/80" />
						)}
						<span className="shrink-0 font-sans text-[11px] font-medium text-muted" data-mcp-server-label={server}>
							{serverLabel}
						</span>
						<span className="shrink-0 text-[11px] text-subtle/60" aria-hidden="true">/</span>
						<span
							className="min-w-0 truncate font-mono text-[11px] font-medium text-ink"
							title={call.name}
							data-mcp-method={parsed.base}
						>
							{parsed.base}
						</span>
					</div>
					{hasArgs && (
						<div className="flex shrink-0 items-center gap-2">
							<ToolCardSegmentedToggle
								value={argsMode}
								onChange={setArgsMode}
								options={[
									{ value: "params", label: "Params" },
									{ value: "json", label: "JSON" },
								]}
								ariaLabel="MCP arguments view"
								dataAttr={{ "data-mcp-args-toggle": "" }}
							/>
							<ToolCopyIconButton
								copied={copiedArgs}
								label="Copy arguments"
								onClick={() => copyArgs(prettyArgs)}
								dataAttr={{ "data-mcp-copy-args": "" }}
							/>
						</div>
					)}
				</div>

				{!hasArgs ? (
					<div className="px-3 py-1.5 font-sans text-[11px] italic text-subtle" data-mcp-no-args="">
						No arguments
					</div>
				) : argsMode === "params" ? (
					<div className="divide-y divide-line/60 px-3 py-1" data-mcp-params="">
						{argEntries.map(([key, value]) => (
							<McpParamRow
								key={key}
								name={key}
								value={value}
								keyWidthCh={keyWidthCh}
								onOpenFile={openFile}
								resolveFile={resolveFile}
							/>
						))}
					</div>
				) : (
					<div className="px-3 py-2" data-mcp-raw-args="">
						<pre
							data-language="json"
							className="m-0 overflow-x-auto font-mono text-[12px] leading-[1.55] whitespace-pre-wrap break-words text-ink"
						>
							<code>{prettyArgs}</code>
						</pre>
					</div>
				)}

				{!result ? (
					<div className="border-t border-line/80 bg-sidebar/35 px-3 py-2">
						<PendingResult />
					</div>
				) : (
					<ToolCardOutputSection
						output={renderedOutputText}
						copyText={hasLinks && activeWebMode === "links" ? rawOutput : renderedOutputText}
						isError={result.isError}
						errorTitle="MCP error"
						metaLabel={outputMetaLabel}
						headerExtra={outputHeaderExtra}
						statusBadge={
							!result.isError ? (
								<ToolCardStatusBadge tone="green" label="ok" dataAttr={{ "data-mcp-status-badge": "" }} />
							) : undefined
						}
						customBody={customOutputBody}
						attrPrefix="mcp"
					/>
				)}
			</div>
			{result && !imagesOnlyInWell && <ResultImages result={result} />}
		</div>
	);
}
