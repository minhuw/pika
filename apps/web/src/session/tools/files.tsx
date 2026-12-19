import { useMemo } from "react";
import { CodeBlock, OutputBlock } from "../../components/code";
import { CodeDiffViewer } from "../../components/CodeDiffViewer";
import { FileTypeIcon } from "../../components/FileTypeIcon";
import { cx, Toggle } from "../../components/ui";
import { unifiedDiff, type DiffLine } from "../../lib/diff";
import { languageForPath } from "../../lib/highlight";
import { args, argNumber, argString, lineCount, okResult, PendingResult, ResultImages, resultText, type ToolRenderProps } from "./shared";

export function toolPath(call: ToolRenderProps["call"]): string | undefined {
	const direct = argString(call, "path", "file_path", "filePath", "target_file", "file");
	if (direct) return direct;
	const values = args(call);
	if (Array.isArray(values.edits)) {
		for (const item of values.edits) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			for (const key of ["path", "file_path", "filePath", "file"]) {
				if (typeof rec[key] === "string" && rec[key].trim()) return rec[key].trim();
			}
		}
	}
	return undefined;
}

function PathLine({ path, detail }: { path: string | undefined; detail?: string }) {
	return (
		<div className="flex flex-wrap items-center gap-x-2 text-[14px]">
			{path && <FileTypeIcon path={path} size={14} />}
			<span className="mono break-all">{path ?? "(no path)"}</span>
			{detail && <span className="text-[13px] text-muted">{detail}</span>}
		</div>
	);
}

export function readRange(offset: number | undefined, limit: number | undefined): string | undefined {
	if (offset === undefined && limit === undefined) return undefined;
	const start = offset ?? 1;
	return limit !== undefined ? `lines ${start}–${start + limit - 1}` : `from line ${start}`;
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

interface EditPair {
	oldText: string;
	newText: string;
}

export function editPairs(call: ToolRenderProps["call"]): EditPair[] {
	const values = args(call);
	if (Array.isArray(values.edits)) {
		return values.edits
			.filter((edit): edit is Record<string, unknown> => !!edit && typeof edit === "object")
			.map((edit) => ({
				oldText: typeof edit.oldText === "string" ? edit.oldText : String(edit.old_string ?? ""),
				newText: typeof edit.newText === "string" ? edit.newText : String(edit.new_string ?? ""),
			}));
	}
	const oldText = argString(call, "oldText", "old_string");
	const newText = argString(call, "newText", "new_string");
	return oldText !== undefined || newText !== undefined ? [{ oldText: oldText ?? "", newText: newText ?? "" }] : [];
}

export function countEditDiff(pairs: readonly EditPair[]): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const pair of pairs) {
		for (const line of unifiedDiff(pair.oldText, pair.newText)) {
			if (line.kind === "add") added += 1;
			else if (line.kind === "del") removed += 1;
		}
	}
	return { added, removed };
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
					<div key={index} className={cx("flex w-max min-w-full items-baseline", skipped ? "bg-sidebar/60 py-0.5" : style.row)}>
						<span aria-hidden="true" className={cx("tnum w-8 shrink-0 border-r px-1.5 text-right text-[11px] select-none", style.gutter)}>
							{oldLabel}
						</span>
						<span aria-hidden="true" className={cx("tnum w-8 shrink-0 border-r px-1.5 text-right text-[11px] select-none", style.gutter)}>
							{newLabel}
						</span>
						<span className={cx("min-w-0 flex-1 px-2.5", skipped ? "text-muted italic" : style.code)} data-diff-line={line.kind}>
							<span className="mr-2 inline-block w-3 select-none opacity-75">{style.sign}</span>
							{line.text}
						</span>
					</div>
				);
			})}
		</pre>
	);
}

const normalizeEditSnippet = (text: string): string => (text === "" || text.endsWith("\n") ? text : `${text}\n`);

export function EditTool({ call, result }: ToolRenderProps) {
	const path = toolPath(call);
	const pairs = useMemo(() => editPairs(call), [call]);
	const { added, removed } = useMemo(() => countEditDiff(pairs), [pairs]);
	return (
		<div>
			<PathLine
				path={path}
				detail={`${pairs.length} edit${pairs.length === 1 ? "" : "s"} · +${added} −${removed}`}
			/>
			<div className="mt-2 space-y-2">
				{pairs.map((pair, index) => (
					<CodeDiffViewer
						key={index}
						path={path ?? "edit.txt"}
						before={normalizeEditSnippet(pair.oldText)}
						after={normalizeEditSnippet(pair.newText)}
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
			<Toggle className="mt-1 text-[14px]" label={<span className="text-muted">Content · {lines} line{lines === 1 ? "" : "s"}</span>}>
				<CodeBlock code={content} language={languageForPath(path)} />
			</Toggle>
			{ok && resultText(ok) && <div className="mt-1 text-[13px] text-muted">{resultText(ok)}</div>}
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
					<div className="mb-1 text-[13px] text-muted">Output</div>
					<OutputBlock text={resultText(ok)} />
					<ResultImages result={ok} />
				</div>
			) : (
				!result && <PendingResult />
			)}
		</div>
	);
}
