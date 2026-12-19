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
}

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
		};
	} catch {
		return null;
	}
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
	const [jsonOutputMode, setJsonOutputMode] = useState<"pretty" | "raw">("pretty");

	const rawOutput = result ? resultText(result) : "";
	const images = useMemo(() => (result ? contentImages(result.content) : []), [result]);
	const links = useMemo(
		() => (enableWebLinks && result && !result.isError ? extractLinks(argRecord, rawOutput) : []),
		[argRecord, enableWebLinks, rawOutput, result],
	);
	const jsonOutput = useMemo(() => tryParseStructuredJson(rawOutput), [rawOutput]);

	const hasLinks = links.length > 0;
	const activeWebMode = hasLinks ? webOutputMode : "raw";
	const showPrettyToggle = !hasLinks && Boolean(jsonOutput?.differsFromRaw);
	const activeJsonMode = jsonOutput ? (showPrettyToggle ? jsonOutputMode : "pretty") : "raw";

	const renderedOutputText =
		jsonOutput && activeJsonMode === "pretty" ? jsonOutput.pretty : rawOutput;

	const outputMetaLabel = (() => {
		if (hasLinks && activeWebMode === "links") {
			return `${formatCount(links.length)} ${links.length === 1 ? "link" : "links"}`;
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
	) : showPrettyToggle ? (
		<ToolCardSegmentedToggle
			value={activeJsonMode}
			onChange={setJsonOutputMode}
			options={[
				{ value: "pretty", label: "Pretty" },
				{ value: "raw", label: "Raw" },
			]}
			ariaLabel="MCP JSON output view"
			surface="code"
			dataAttr={{ "data-mcp-output-toggle": "" }}
		/>
	) : undefined;

	const imagesOnlyInWell = Boolean(result && !result.isError && !rawOutput.trim() && !hasLinks && images.length > 0);
	const customOutputBody =
		hasLinks && activeWebMode === "links" ? (
			<McpLinksBody links={links} />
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
