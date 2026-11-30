import { useState } from "react";
import { cx } from "./ui";

const CHILD_PAGE = 100;
const STRING_PREVIEW = 300;

function preview(value: unknown): string {
	if (Array.isArray(value)) return `[${value.length}]`;
	if (value && typeof value === "object") return `{${Object.keys(value).length}}`;
	return "";
}

function Chevron({ open }: { open: boolean }) {
	return (
		<svg
			width={13}
			height={13}
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.4"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className={cx("shrink-0 text-muted transition-transform duration-150", open && "rotate-90")}
		>
			<path d="M6 4.25 9.75 8 6 11.75" />
		</svg>
	);
}

function Scalar({ value }: { value: unknown }) {
	const [full, setFull] = useState(false);
	if (typeof value === "string") {
		const long = value.length > STRING_PREVIEW;
		return (
			<span className="hljs-string [overflow-wrap:anywhere] whitespace-pre-wrap">
				"{long && !full ? `${value.slice(0, STRING_PREVIEW)}…` : value}"
				{long && (
					<button type="button" onClick={() => setFull(!full)} className="ml-1 rounded-sm px-1 font-sans text-[12px] text-muted hover:bg-hover hover:text-ink">
						{full ? "less" : `${value.length.toLocaleString("en-US")} chars`}
					</button>
				)}
			</span>
		);
	}
	if (value === null || value === undefined) return <span className="text-subtle italic">{String(value)}</span>;
	if (typeof value === "number") return <span className="hljs-number">{String(value)}</span>;
	if (typeof value === "boolean") return <span className="hljs-literal">{String(value)}</span>;
	return <span className="text-ink">{String(value)}</span>;
}

function Node({ name, value, depth, defaultOpen }: { name?: string; value: unknown; depth: number; defaultOpen: boolean }) {
	const [open, setOpen] = useState(defaultOpen);
	const [shown, setShown] = useState(CHILD_PAGE);
	const isContainer = value !== null && typeof value === "object";
	const label = name !== undefined && (
		<>
			<span className="hljs-attr">{name}</span>
			<span className="text-muted">: </span>
		</>
	);
	if (!isContainer) {
		return (
			<div className="py-px pl-4" data-json-node="">
				{label}
				<Scalar value={value} />
			</div>
		);
	}
	const entries: [string, unknown][] = Array.isArray(value) ? value.map((item, index) => [String(index), item]) : Object.entries(value);
	return (
		<div data-json-node="">
			<button
				type="button"
				aria-expanded={open}
				onClick={() => setOpen(!open)}
				className="flex items-center gap-1 rounded-sm py-px pr-1.5 text-left hover:bg-hover"
			>
				<Chevron open={open} />
				{label}
				<span className="text-subtle">{preview(value)}</span>
			</button>
			{open && (
				<div className={cx("ml-1.5 border-l border-line pl-1", depth > 12 && "pl-1")}>
					{entries.slice(0, shown).map(([key, child]) => (
						<Node key={key} name={key} value={child} depth={depth + 1} defaultOpen={false} />
					))}
					{entries.length > shown && (
						<button
							type="button"
							onClick={() => setShown(shown + CHILD_PAGE)}
							className="ml-4 rounded-sm px-1 font-sans text-[12px] text-muted hover:bg-hover hover:text-ink"
						>
							Show {Math.min(CHILD_PAGE, entries.length - shown)} more of {entries.length - shown}
						</button>
					)}
				</div>
			)}
		</div>
	);
}

/** Collapsible JSON viewer; children render only when their parent is open. */
export function JsonTree({ value, className }: { value: unknown; className?: string }) {
	return (
		<div className={cx("mono overflow-x-auto rounded-sm border border-line bg-code px-2.5 py-2 text-[12.5px] leading-[1.5]", className)} data-json-tree="">
			<Node value={value} depth={0} defaultOpen />
		</div>
	);
}
