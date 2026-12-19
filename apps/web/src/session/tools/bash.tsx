import { useContext, useMemo, useState } from "react";
import { OutputBlock } from "../../components/code";
import { Icon } from "../../components/icons";
import { MarkdownFileOpenerContext, MarkdownFileResolverContext } from "../../components/Markdown";
import { Callout, cx, Pill } from "../../components/ui";
import { useCopyFeedback } from "../../lib/clipboard";
import { formatCount } from "../../lib/format";
import {
	type BashStepArg,
	type BashStepGroup,
	type BashStepStage,
	parseBashPlan,
} from "../../lib/shell-commands";
import { ToolCardOutputSection, ToolCardSegmentedToggle, ToolCardStatusBadge, ToolCopyIconButton } from "./card";
import { argNumber, argString, PendingResult, ResultImages, resultText, type ToolRenderProps } from "./shared";

const EXIT_STATUS = /(?:^|\n\n)Command exited with code (-?\d+)\s*$/;
const HOME_DIR_RE = /^\/(?:Users|home)\/[^/]+(?=\/|$)/;

interface Truncation {
	truncated?: boolean;
	totalLines?: number;
	outputLines?: number;
	totalBytes?: number;
	outputBytes?: number;
}

interface TruncationInfo {
	prefix?: string;
	fullOutputPath?: string;
}

export function parseBashOutput(text: string, isError: boolean): { output: string; exitCode: number | null } {
	const match = EXIT_STATUS.exec(text);
	if (match) return { output: text.slice(0, match.index), exitCode: Number(match[1]) };
	return { output: text, exitCode: isError ? null : 0 };
}

function parseTruncationInfo(details: unknown): TruncationInfo | null {
	if (!details || typeof details !== "object") return null;
	const { truncation, fullOutputPath } = details as { truncation?: Truncation; fullOutputPath?: string };
	if (!truncation?.truncated && !fullOutputPath) return null;
	const prefix = truncation?.truncated
		? truncation.totalLines !== undefined && truncation.outputLines !== undefined
			? `Output truncated: showing ${formatCount(truncation.outputLines)} of ${formatCount(truncation.totalLines)} lines`
			: "Output truncated"
		: undefined;
	return {
		...(prefix ? { prefix } : {}),
		...(typeof fullOutputPath === "string" && fullOutputPath.trim() ? { fullOutputPath: fullOutputPath.trim() } : {}),
	};
}

function BashTruncationFooter({
	info,
	isError,
	onOpenFile,
}: {
	info: TruncationInfo;
	isError: boolean;
	onOpenFile?: (target: { path: string; isDir: boolean }) => void;
}) {
	const pathValue = info.fullOutputPath;
	const canOpenPath = Boolean(onOpenFile && pathValue?.startsWith("/"));
	if (!canOpenPath) {
		const parts = [info.prefix, pathValue ? `full output in ${pathValue}` : undefined].filter(Boolean);
		return (
			<div className={cx("mt-1.5 font-sans text-[11px] italic", isError ? "text-muted" : "text-subtle")} data-bash-truncation="">
				{parts.join("; ")}
			</div>
		);
	}
	return (
		<div className={cx("mt-1.5 font-sans text-[11px] italic", isError ? "text-muted" : "text-subtle")} data-bash-truncation="">
			{info.prefix}
			{info.prefix ? "; " : null}
			{"full output in "}
			<button
				type="button"
				data-bash-open-log={pathValue}
				title={`Open ${pathValue}`}
				onClick={() => onOpenFile!({ path: pathValue!, isDir: false })}
				className="cursor-pointer font-mono not-italic text-ink underline decoration-line-strong underline-offset-2 transition-colors hover:text-blue hover:decoration-blue"
			>
				{pathValue}
			</button>
		</div>
	);
}

function BashExitBadge({ exitCode }: { exitCode: number }) {
	return (
		<ToolCardStatusBadge
			tone={exitCode === 0 ? "green" : "red"}
			label={`exit ${exitCode}`}
			dataAttr={{ "data-bash-exit-badge": "" }}
		/>
	);
}

function shortenHomePath(dir: string): string {
	return dir.replace(HOME_DIR_RE, "~");
}

function resolveStepFilePath(pathValue: string, baseCwd?: string): string | undefined {
	const cleaned = pathValue.replace(/\\/g, "/").trim();
	if (!cleaned) return undefined;
	const normBase = baseCwd?.replace(/\\/g, "/").replace(/\/+$/, "");
	const combined = cleaned.startsWith("/")
		? cleaned
		: normBase?.startsWith("/")
			? `${normBase}/${cleaned}`
			: "";
	if (!combined.startsWith("/")) return undefined;
	const parts: string[] = [];
	for (const seg of combined.split("/")) {
		if (!seg || seg === ".") continue;
		if (seg === "..") parts.pop();
		else parts.push(seg);
	}
	return `/${parts.join("/")}`;
}

export function BashOutput({
	output,
	exitCode,
	isError,
	note,
}: {
	output: string;
	exitCode: number | null;
	isError: boolean;
	note?: string | null;
}) {
	const status = (
		<div className="mb-1 flex items-center gap-2 text-[13px] text-muted">
			<span>Output</span>
			{exitCode !== null ? (
				<Pill tone={exitCode === 0 ? "neutral" : "red"}>exit {exitCode}</Pill>
			) : isError ? (
				<Pill tone="red">failed</Pill>
			) : null}
		</div>
	);
	const body = (
		<>
			<OutputBlock text={output} />
			{note && <div className="mt-1 text-[13px] text-muted italic">{note}</div>}
		</>
	);
	if (isError) {
		return (
			<div className="mt-2">
				<Callout tone="red" title={exitCode !== null ? `Exited with code ${exitCode}` : "Command failed"}>
					{body}
				</Callout>
			</div>
		);
	}
	return (
		<div className="mt-2">
			{status}
			{body}
		</div>
	);
}

function BashArgToken({
	arg,
	baseCwd,
	onOpenFile,
	resolveFile,
}: {
	arg: BashStepArg;
	baseCwd?: string;
	onOpenFile?: (target: { path: string; isDir: boolean }) => void;
	resolveFile?: (rawPath: string) => string | undefined;
}) {
	if (arg.kind === "flag") {
		return <span className="font-mono text-[12px] text-subtle">{arg.text}</span>;
	}
	if (arg.kind === "url") {
		return <span className="break-all font-mono text-[12px] text-blue/90">{arg.text}</span>;
	}
	if (arg.kind === "quote") {
		return <span className="break-words font-mono text-[12px] text-green">{arg.text}</span>;
	}
	if (arg.kind === "path" && arg.pathValue) {
		const absPath = onOpenFile ? (resolveStepFilePath(arg.pathValue, baseCwd) ?? resolveFile?.(arg.pathValue)) : undefined;
		if (onOpenFile && absPath) {
			return (
				<button
					type="button"
					data-bash-open-file={absPath}
					title={`Open ${absPath}`}
					onClick={() => onOpenFile({ path: absPath, isDir: false })}
					className="cursor-pointer break-all rounded-[3px] font-mono text-[12px] text-ink underline decoration-line-strong underline-offset-2 outline-none transition-colors hover:text-blue hover:decoration-blue focus-visible:outline-2 focus-visible:outline-accent"
				>
					{arg.text}
				</button>
			);
		}
		return <span className="break-all font-mono text-[12px] text-ink">{arg.text}</span>;
	}
	return <span className="break-words font-mono text-[12px] text-ink/85">{arg.text}</span>;
}

function BashStageLine({
	stage,
	baseCwd,
	onOpenFile,
	resolveFile,
}: {
	stage: BashStepStage;
	baseCwd?: string;
	onOpenFile?: (target: { path: string; isDir: boolean }) => void;
	resolveFile?: (rawPath: string) => string | undefined;
}) {
	const isPiped = Boolean(stage.pipeFrom);
	return (
		<div
			className={cx("flex flex-wrap items-baseline gap-x-1.5 gap-y-1 leading-[1.5]", isPiped && "pl-3.5")}
			data-bash-stage={stage.binary}
			data-bash-piped={isPiped ? "true" : "false"}
		>
			{isPiped && (
				<span className="shrink-0 font-mono text-[11px] text-subtle/75 select-none" aria-label={`piped via ${stage.pipeFrom}`}>
					↳
				</span>
			)}
			{stage.envs.map((env, idx) => (
				<span key={`${env}-${idx}`} className="rounded-[4px] bg-soft px-1.5 py-px font-mono text-[11px] text-muted">
					{env}
				</span>
			))}
			{stage.wrappers.map((wrap, idx) => (
				<span key={`${wrap}-${idx}`} className="font-mono text-[12px] text-subtle">
					{wrap}
				</span>
			))}
			<span className="font-mono text-[12px] font-semibold text-ink" data-bash-step-command={stage.commandText}>
				{stage.commandText}
			</span>
			{stage.args.map((arg, idx) => (
				<BashArgToken
					key={`${arg.text}-${idx}`}
					arg={arg}
					baseCwd={baseCwd}
					onOpenFile={onOpenFile}
					resolveFile={resolveFile}
				/>
			))}
			{stage.redirects.map((redir, idx) => (
				<span key={`${redir}-${idx}`} className="rounded-[4px] bg-sidebar px-1.5 py-px font-mono text-[11px] text-subtle">
					{redir}
				</span>
			))}
		</div>
	);
}

function BashStepRow({
	step,
	index,
	showIndex,
	baseCwd,
	onOpenFile,
	resolveFile,
}: {
	step: BashStepGroup;
	index: number;
	showIndex: boolean;
	baseCwd?: string;
	onOpenFile?: (target: { path: string; isDir: boolean }) => void;
	resolveFile?: (rawPath: string) => string | undefined;
}) {
	const { copied, copy } = useCopyFeedback();
	return (
		<div className="group/bstep flex items-start gap-2.5 py-1.5" data-bash-step-index={String(index + 1)}>
			{showIndex && (
				<span
					className={cx(
						"mt-[2px] w-4 shrink-0 text-right font-mono text-[11px] select-none tnum",
						step.operator === "||" ? "font-medium text-yellow" : "text-subtle/65",
					)}
					title={step.operator === "||" ? "Runs if previous step fails" : undefined}
				>
					{step.operator === "||" ? "||" : index + 1}
				</span>
			)}
			<div className="min-w-0 flex-1 space-y-1">
				{step.stages.map((stage, stageIdx) => (
					<BashStageLine
						key={`${stage.binary}-${stageIdx}`}
						stage={stage}
						baseCwd={baseCwd}
						onOpenFile={onOpenFile}
						resolveFile={resolveFile}
					/>
				))}
			</div>
			{showIndex && step.rawCommand && (
				<button
					type="button"
					onClick={() => copy(step.rawCommand)}
					data-bash-copy-step={String(index + 1)}
					title={copied ? "Copied step" : "Copy step command"}
					aria-label={copied ? "Copied step" : `Copy step ${index + 1}`}
					className={cx(
						"mt-[2px] inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[4px] px-1 py-0.5 font-sans text-[11px] text-subtle transition-opacity duration-100 hover:bg-hover hover:text-ink focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-accent",
						copied ? "opacity-100 text-green" : "opacity-0 group-hover/bstep:opacity-100",
					)}
				>
					<Icon name={copied ? "check" : "copy"} size={11} />
				</button>
			)}
		</div>
	);
}

function BashStepsView({
	steps,
	baseCwd,
	onOpenFile,
	resolveFile,
}: {
	steps: readonly BashStepGroup[];
	baseCwd?: string;
	onOpenFile?: (target: { path: string; isDir: boolean }) => void;
	resolveFile?: (rawPath: string) => string | undefined;
}) {
	const showIndex = steps.length > 1;
	return (
		<div className="divide-y divide-line/60 px-3 py-1" data-bash-steps="">
			{steps.map((step, idx) => (
				<BashStepRow
					key={idx}
					step={step}
					index={idx}
					showIndex={showIndex}
					baseCwd={baseCwd}
					onOpenFile={onOpenFile}
					resolveFile={resolveFile}
				/>
			))}
		</div>
	);
}

export function BashTool({ call, result }: ToolRenderProps) {
	const command = argString(call, "command", "cmd") ?? "";
	const timeout = argNumber(call, "timeout");
	const parsed = result ? parseBashOutput(resultText(result), result.isError) : null;
	const truncation = result ? parseTruncationInfo(result.details) : null;
	const openFile = useContext(MarkdownFileOpenerContext);
	const resolveFile = useContext(MarkdownFileResolverContext);
	const { copied, copy } = useCopyFeedback();

	const plan = useMemo(() => parseBashPlan(command), [command]);
	const canShowSteps =
		plan.structured &&
		plan.steps.length > 0 &&
		(plan.cwd !== undefined ||
			plan.steps.length > 1 ||
			plan.steps[0]!.stages.length > 1 ||
			plan.steps[0]!.stages[0]!.envs.length > 0 ||
			plan.steps[0]!.stages[0]!.redirects.length > 0);
	const [mode, setMode] = useState<"steps" | "raw">("steps");
	const activeMode = canShowSteps ? mode : "raw";
	const hasOutputSection = Boolean(result && parsed && (result.isError || parsed.output.trim().length > 0 || truncation || parsed.exitCode !== null));

	return (
		<div className="space-y-2">
			<div className="overflow-hidden rounded-[6px] border border-line bg-page" data-bash-card="">
				<div className="flex min-h-[28px] items-center justify-between gap-2 border-b border-line/80 bg-sidebar/70 px-2.5 py-1">
					<div className="flex min-w-0 items-center gap-1.5">
						{plan.cwd ? (
							<>
								<Icon name="folder" size={11} className="shrink-0 text-subtle" />
								<span className="min-w-0 truncate font-mono text-[11px] text-muted" title={plan.cwd} data-bash-cwd="">
									{shortenHomePath(plan.cwd)}
								</span>
							</>
						) : (
							<>
								<Icon name="terminal" size={11} className="shrink-0 text-subtle" />
								<span className="font-mono text-[11px] text-subtle">bash</span>
							</>
						)}
						{timeout !== undefined && (
							<span className="shrink-0 font-mono text-[11px] text-subtle/85 tnum">timeout {timeout}s</span>
						)}
					</div>
					<div className="flex shrink-0 items-center gap-2">
						{canShowSteps && (
							<ToolCardSegmentedToggle
								value={activeMode}
								onChange={setMode}
								options={[
									{ value: "steps", label: "Steps" },
									{ value: "raw", label: "Raw" },
								]}
								ariaLabel="Bash command view"
								dataAttr={{ "data-bash-view-toggle": "" }}
							/>
						)}
						<ToolCopyIconButton
							copied={copied}
							label="Copy command"
							onClick={() => copy(command)}
							dataAttr={{ "data-bash-copy-command": "" }}
						/>
					</div>
				</div>

				{activeMode === "steps" ? (
					<BashStepsView
						steps={plan.steps}
						baseCwd={plan.cwd}
						onOpenFile={openFile}
						resolveFile={resolveFile}
					/>
				) : (
					<div className="px-3 py-2" data-bash-raw="">
						<pre className="m-0 overflow-x-auto font-mono text-[12px] leading-[1.55] whitespace-pre-wrap break-words text-ink">
							<code>{command}</code>
						</pre>
					</div>
				)}

				{!result ? (
					<div className="border-t border-line/80 bg-sidebar/35 px-3 py-2">
						<PendingResult />
					</div>
				) : hasOutputSection && parsed ? (
					<ToolCardOutputSection
						output={parsed.output}
						isError={result.isError}
						errorTitle={parsed.exitCode !== null ? `Exited with code ${parsed.exitCode}` : "Command failed"}
						statusBadge={parsed.exitCode !== null ? <BashExitBadge exitCode={parsed.exitCode} /> : undefined}
						footer={truncation ? <BashTruncationFooter info={truncation} isError={result.isError} onOpenFile={openFile} /> : undefined}
						attrPrefix="bash"
					/>
				) : null}
			</div>
			{result && <ResultImages result={result} />}
		</div>
	);
}
