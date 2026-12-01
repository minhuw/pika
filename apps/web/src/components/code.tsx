import { useEffect, useState } from "react";
import { copyText } from "../lib/clipboard";
import { loadHighlighter, normalizeLanguage } from "../lib/highlight";
import { cx } from "./ui";

const HIGHLIGHT_LIMIT = 200_000;
const DISPLAY_LIMIT = 50_000;

/** Monospace code with lazily loaded syntax highlighting. */
export function CodeBlock({
	code,
	language,
	wrap = false,
	className,
	maxHeight = "28rem",
}: {
	code: string;
	language?: string;
	wrap?: boolean;
	className?: string;
	maxHeight?: string;
}) {
	const lang = normalizeLanguage(language);
	const [html, setHtml] = useState<{ code: string; lang: string; value: string } | null>(null);
	const [copied, setCopied] = useState(false);

	useEffect(() => {
		if (!lang || code.length > HIGHLIGHT_LIMIT) return;
		let cancelled = false;
		loadHighlighter()
			.then((highlight) => {
				const value = highlight(code, lang);
				if (!cancelled && value !== null) setHtml({ code, lang, value });
			})
			.catch(() => undefined);
		return () => {
			cancelled = true;
		};
	}, [code, lang]);

	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(timer);
	}, [copied]);

	const onCopy = async () => {
		setCopied(await copyText(code));
	};

	const highlighted = html && html.code === code && html.lang === lang ? html.value : null;
	return (
		<div className={cx("overflow-hidden rounded-sm border border-line bg-code", className)} data-code-block="">
			<div className="flex h-[26px] items-center justify-between border-b border-line/80 bg-sidebar/70 px-2.5 text-[11px] text-muted">
				<span className="mono">{lang || "text"}</span>
				<button
					type="button"
					onClick={() => void onCopy()}
					aria-label="Copy code"
					className="rounded-sm px-1.5 py-0.5 text-[11px] text-muted transition-colors hover:bg-hover hover:text-ink"
				>
					{copied ? "Copied" : "Copy"}
				</button>
			</div>
			<pre
				className={cx("code-block !rounded-none !border-0", wrap && "wrap")}
				style={{ maxHeight }}
				data-language={lang}
			>
				{highlighted !== null ? (
					// biome-ignore lint/security/noDangerouslySetInnerHtml: highlight.js escapes raw code HTML before highlighting
					<code className="hljs" dangerouslySetInnerHTML={{ __html: highlighted }} />
				) : (
					<code>{code}</code>
				)}
			</pre>
		</div>
	);
}

/** Tool output text: wrapped monospace, capped for very large outputs. */
export function OutputBlock({ text, className, empty = "(no output)" }: { text: string; className?: string; empty?: string }) {
	const [showAll, setShowAll] = useState(false);
	const tooLong = text.length > DISPLAY_LIMIT;
	const shown = tooLong && !showAll ? text.slice(0, DISPLAY_LIMIT) : text;
	return (
		<div className={className}>
			<pre className="code-block wrap" style={{ maxHeight: "24rem" }} data-output="">
				{shown === "" ? <span className="text-muted italic">{empty}</span> : <code>{shown}</code>}
			</pre>
			{tooLong && (
				<button
					type="button"
					className="mt-1 rounded-sm px-1 text-[13px] text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink"
					onClick={() => setShowAll(!showAll)}
				>
					{showAll ? "Show less" : `Show all ${text.length.toLocaleString("en-US")} characters`}
				</button>
			)}
		</div>
	);
}
