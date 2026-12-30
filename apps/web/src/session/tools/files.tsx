import { useMemo } from "react";
import { CodeDiffViewer } from "../../components/CodeDiffViewer";
import { CodeBlock, OutputBlock } from "../../components/code";
import { FileTypeIcon } from "../../components/FileTypeIcon";
import { cn, Disclosure } from "../../components/ui";
import type { DiffLine } from "../../lib/diff";
import { languageForPath } from "../../lib/highlight";
import { computeEditPairsDiff, editPairs, readRange, toolPath } from "./editDiff";
import { argNumber, argString, lineCount, okResult, PendingResult, ResultImages, resultText, type ToolRenderProps } from "./shared";

export { countEditDiff, type EditPair, editPairs, readRange, toolPath } from "./editDiff";

function PathLine({ path, detail }: { path: string | undefined; detail?: string }) {
	return (
		<div className="flex flex-wrap items-center gap-x-2 text-ui">
			{path && <FileTypeIcon path={path} size={14} />}
			<span className="mono break-all">{path ?? "(no path)"}</span>
			{detail && <span className="text-ui text-muted">{detail}</span>}
		</div>
	);
}

export function ReadTool({ call, result }: ToolRenderProps) {
	const path = toolPath(call);
	const ok = okResult(result);
	return (
		<div>
			<PathLine path={path} detail={readRange(argNumber(call, "offset"), argNumber(call, "limit"))} />
			{ok ? (
				<div className="mt-2">
					{resultText(ok) && <CodeBlock code={resultText(ok)} language={languageForPath(path)} />}
					<ResultImages result={ok} />
				</div>
			) : (
				!result && <PendingResult />
			)}
		</div>
	);
}

const DIFF_STYLE: Record<DiffLine["kind"], { sign: string; row: string; gutter: string; code: string }> = {
	add: { sign: "+", row: "bg-green-soft", gutter: "border-green/20 text-green/75", code: "text-green" },
	del: { sign: "-", row: "bg-red-soft", gutter: "border-red/20 text-red/75", code: "text-red" },
	context: { sign: " ", row: "", gutter: "border-line/60 text-subtle", code: "text-ink" },
};

const SKIPPED_LINES_RE = /^⋯ (\d+) unchanged line/;

export function DiffView({ lines }: { lines: DiffLine[] }) {
	let oldLine = 1;
	let newLine = 1;
	return (
		<pre className="code-block !p-0" style={{ maxHeight: "28rem" }} data-diff="">
			{lines.map((line, index) => {
				const skipped = line.kind === "context" ? SKIPPED_LINES_RE.exec(line.text) : null;
				let oldLabel = "";
				let newLabel = "";
				if (skipped) {
					const count = Number(skipped[1]);
					oldLine += count;
					newLine += count;
					oldLabel = "⋯";
					newLabel = "⋯";
				} else if (line.kind === "context") {
					oldLabel = String(oldLine++);
					newLabel = String(newLine++);
				} else if (line.kind === "del") {
					oldLabel = String(oldLine++);
				} else {
					newLabel = String(newLine++);
				}
				const style = DIFF_STYLE[line.kind];
				return (
					<div key={index} className={cn("flex w-max min-w-full items-baseline", skipped ? "bg-sidebar/60 py-0.5" : style.row)}>
						<span aria-hidden="true" className={cn("tnum w-8 shrink-0 border-r px-1.5 text-right text-meta select-none", style.gutter)}>
							{oldLabel}
						</span>
						<span aria-hidden="true" className={cn("tnum w-8 shrink-0 border-r px-1.5 text-right text-meta select-none", style.gutter)}>
							{newLabel}
						</span>
						<span className={cn("min-w-0 flex-1 px-2.5", skipped ? "text-muted italic" : style.code)} data-diff-line={line.kind}>
							<span className="mr-2 inline-block w-3 select-none opacity-75">{style.sign}</span>
							{line.text}
						</span>
					</div>
				);
			})}
		</pre>
	);
}

export function EditTool({ call, result }: ToolRenderProps) {
	const path = toolPath(call);
	const pairs = useMemo(() => editPairs(call), [call]);
	const { items, total } = useMemo(() => computeEditPairsDiff(pairs), [pairs]);
	return (
		<div>
			<PathLine path={path} detail={`${pairs.length} edit${pairs.length === 1 ? "" : "s"} · +${total.added} −${total.removed}`} />
			<div className="mt-2 space-y-2">
				{items.map((item, index) => (
					<CodeDiffViewer
						key={index}
						path={path ?? "edit.txt"}
						before={item.before}
						after={item.after}
						stats={item.stats}
						unifiedLines={item.unified}
						compactHeader
						maxHeight="26rem"
					/>
				))}
			</div>
			{!result && <PendingResult />}
		</div>
	);
}

export function WriteTool({ call, result }: ToolRenderProps) {
	const path = toolPath(call);
	const content = argString(call, "content") ?? "";
	const lines = lineCount(content);
	const ok = okResult(result);
	return (
		<div>
			<PathLine path={path} />
			<Disclosure
				className="mt-1 text-ui"
				label={
					<span className="text-muted">
						Content · {lines} line{lines === 1 ? "" : "s"}
					</span>
				}
			>
				<CodeBlock code={content} language={languageForPath(path)} />
			</Disclosure>
			{ok && resultText(ok) && <div className="mt-1 text-ui text-muted">{resultText(ok)}</div>}
			{!result && <PendingResult />}
		</div>
	);
}

export function CodemodeTool({ call, result }: ToolRenderProps) {
	const code = argString(call, "code", "script", "source") ?? "";
	const ok = okResult(result);
	return (
		<div>
			<CodeBlock code={code} language="javascript" />
			{ok ? (
				<div className="mt-2">
					<div className="mb-1 text-ui text-muted">Output</div>
					<OutputBlock text={resultText(ok)} />
					<ResultImages result={ok} />
				</div>
			) : (
				!result && <PendingResult />
			)}
		</div>
	);
}
