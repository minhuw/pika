import { type ComponentType, createContext, memo, type ReactNode, useContext } from "react";
import ReactMarkdown, { type Components, defaultUrlTransform, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { ApiContext } from "../lib/api";
import { useCopyFeedback } from "../lib/clipboard";
import { addressedDocument } from "../lib/documentRefs";
import { findMentions } from "../lib/mentions";
import { classifyImageSrc } from "../lib/safe-image";
import { LiveLinksEnabledContext, LiveReferenceLink, LiveStreamingContext } from "../rich/LiveLinks";
import { referenceOf, remarkHideHalfReference } from "../rich/links";
import { CodeBlock } from "./code";
import { FileTypeIcon, formatFileLinkTitle, type ParsedFileLink, parseFileLinkHref, parseInlineFileRef } from "./FileTypeIcon";
import { InteractiveMarkdownTable } from "./InteractiveMarkdownTable";
import { cn, Pressable } from "./ui";

export interface MarkdownFileTarget {
	path: string;
	isDir: boolean;
	line?: number;
	endLine?: number;
}

/** Optional workspace callback to open clicked `file://` links or resolved file chips in the Code Editor. */
export const MarkdownFileOpenerContext = createContext<((target: MarkdownFileTarget) => void) | undefined>(undefined);

/** Optional workspace resolver turning relative/basename inline file references (e.g. `global.css`) into absolute paths. */
export const MarkdownFileResolverContext = createContext<((rawPath: string) => string | undefined) | undefined>(undefined);

/** Draws a link to a document of the server (`DocumentEmbed`). Without it, the words of the link stand alone. */
export const MarkdownDocumentLinkContext = createContext<ComponentType<{ id: string; children: ReactNode }> | undefined>(undefined);

function DocumentReference({ id, children }: { id: string; children: ReactNode }) {
	const Link = useContext(MarkdownDocumentLinkContext);
	return Link ? <Link id={id}>{children}</Link> : children;
}

const LinkAncestryContext = createContext<"none" | "file" | "external">("none");

function extractPlainCodeText(children: ReactNode): string | undefined {
	if (typeof children === "string") return children;
	if (Array.isArray(children) && children.every((child) => typeof child === "string")) {
		return children.join("");
	}
	return undefined;
}

function InlineCodeChip({ children }: { children: ReactNode }) {
	const ancestry = useContext(LinkAncestryContext);
	const openFile = useContext(MarkdownFileOpenerContext);
	const resolveFile = useContext(MarkdownFileResolverContext);

	if (ancestry === "file") return <code className="code-chip">{children}</code>;

	const text = extractPlainCodeText(children);
	const parsed = text ? parseInlineFileRef(text) : null;
	if (!parsed) return <code className="code-chip">{children}</code>;

	const resolvedPath = ancestry === "none" && openFile ? resolveFile?.(parsed.path) : undefined;
	if (openFile && resolvedPath) {
		const fullTitle = formatFileLinkTitle({
			path: resolvedPath,
			...(parsed.line !== undefined ? { line: parsed.line } : {}),
			...(parsed.endLine !== undefined ? { endLine: parsed.endLine } : {}),
		});
		return (
			<Pressable
				title={`Open ${fullTitle}`}
				data-file-chip={parsed.path}
				data-file-chip-target={resolvedPath}
				{...(parsed.line !== undefined ? { "data-file-line": String(parsed.line) } : {})}
				{...(parsed.endLine !== undefined ? { "data-file-end-line": String(parsed.endLine) } : {})}
				className="code-chip code-chip-file code-chip-file-openable"
				onClick={() => {
					openFile({
						path: resolvedPath,
						isDir: false,
						...(parsed.line !== undefined ? { line: parsed.line } : {}),
						...(parsed.endLine !== undefined ? { endLine: parsed.endLine } : {}),
					});
				}}
			>
				<FileTypeIcon path={parsed.path} size={14} />
				<span>{children}</span>
			</Pressable>
		);
	}

	return (
		<code
			className="code-chip code-chip-file"
			data-file-chip={parsed.path}
			{...(parsed.line !== undefined ? { "data-file-line": String(parsed.line) } : {})}
			{...(parsed.endLine !== undefined ? { "data-file-end-line": String(parsed.endLine) } : {})}
		>
			<FileTypeIcon path={parsed.path} size={14} />
			<span>{children}</span>
		</code>
	);
}

function MarkdownFileLink({ parsed, children }: { parsed: ParsedFileLink; children: ReactNode }) {
	const openFile = useContext(MarkdownFileOpenerContext);
	const { copied, copy } = useCopyFeedback();
	const canOpen = Boolean(openFile && !parsed.isDir);
	const fullTitle = formatFileLinkTitle(parsed);
	const title = copied ? `Copied ${fullTitle}` : canOpen ? `Open ${fullTitle}` : `Copy ${fullTitle}`;

	return (
		<a
			href={parsed.href}
			title={title}
			data-file-link={parsed.path}
			{...(parsed.line !== undefined ? { "data-file-line": String(parsed.line) } : {})}
			{...(parsed.endLine !== undefined ? { "data-file-end-line": String(parsed.endLine) } : {})}
			className="file-ref-link"
			onClick={(event) => {
				event.preventDefault();
				if (canOpen) {
					openFile!({
						path: parsed.path,
						isDir: parsed.isDir,
						...(parsed.line !== undefined ? { line: parsed.line } : {}),
						...(parsed.endLine !== undefined ? { endLine: parsed.endLine } : {}),
					});
				} else {
					void copy(fullTitle);
				}
			}}
		>
			<FileTypeIcon path={parsed.path} isDir={parsed.isDir} size={14} />
			<LinkAncestryContext.Provider value="file">
				<span className="file-ref-label">{children || parsed.basename}</span>
			</LinkAncestryContext.Provider>
		</a>
	);
}

/** Whether a link leads into this Pika: the same server, below its base path. */
function isAppLink(href: string | undefined, server: { origin: string; base: string } | null): boolean {
	if (!href || !server) return false;
	try {
		const url = new URL(href, window.location.href);
		const base = server.base === "/" ? "/" : `${server.base}/`;
		return url.origin === new URL(server.origin || window.location.origin).origin && url.pathname.startsWith(base);
	} catch {
		return false;
	}
}

/** A link of the web is ink, one into the app is blue. */
function MarkdownWebLink({ href, children }: { href: string | undefined; children: ReactNode }) {
	const api = useContext(ApiContext);
	return (
		<a href={href} target="_blank" rel="noreferrer noopener" {...(isAppLink(href, api) ? { "data-app-link": "" } : {})}>
			<LinkAncestryContext.Provider value="external">{children}</LinkAncestryContext.Provider>
		</a>
	);
}

const MENTION_CHIP_CLASS = "rounded-xs bg-soft px-1 py-px font-medium text-ink";

const SKIP_TAGS = new Set(["a", "code", "pre", "script", "style"]);

interface HastNode {
	type: string;
	tagName?: string;
	value?: string;
	properties?: Record<string, unknown>;
	children?: HastNode[];
	position?: { start: { offset?: number } };
}

function splitMentions(value: string, before: string): HastNode[] | null {
	const mentions = findMentions(value, before);
	if (mentions.length === 0) return null;

	const out: HastNode[] = [];
	let cursor = 0;
	for (const { index, token } of mentions) {
		if (index > cursor) out.push({ type: "text", value: value.slice(cursor, index) });
		out.push({
			type: "element",
			tagName: "span",
			properties: { className: MENTION_CHIP_CLASS, "data-mention": "" },
			children: [{ type: "text", value: `@${token}` }],
		});
		cursor = index + 1 + token.length;
	}
	if (cursor < value.length) {
		out.push({ type: "text", value: value.slice(cursor) });
	}
	return out;
}

function walkMentions(node: HastNode, source: string): void {
	if (node.type === "element" && node.tagName && SKIP_TAGS.has(node.tagName)) return;
	if (!node.children) return;

	const next: HastNode[] = [];
	let changed = false;
	for (const child of node.children) {
		if (child.type === "text" && typeof child.value === "string") {
			// Markdown cuts text at its marks, so the character before a piece comes from the source: `*` in `**@Milo**`.
			const parts = splitMentions(child.value, source.charAt((child.position?.start.offset ?? 0) - 1));
			if (parts) {
				next.push(...parts);
				changed = true;
				continue;
			}
		} else {
			walkMentions(child, source);
		}
		next.push(child);
	}
	if (changed) node.children = next;
}

function rehypeHighlightMentions() {
	return (tree: HastNode, file: { value: unknown }) => {
		walkMentions(tree, String(file.value));
	};
}

export const REMARK_PLUGINS = [remarkGfm];
export const LINK_REMARK_PLUGINS = [remarkGfm, remarkHideHalfReference];
export const REHYPE_MENTIONS = [rehypeHighlightMentions];

const STREAMING_FILE_SCHEME = "pika-streaming-file://";
const STREAMING_LINK_SCHEME = "pika-streaming-link://";

function StreamingPendingFileLink({ href, children }: { href: string; children: ReactNode }) {
	const rawLabel = (() => {
		try {
			return decodeURIComponent(href.slice(STREAMING_FILE_SCHEME.length));
		} catch {
			return href.slice(STREAMING_FILE_SCHEME.length);
		}
	})();
	const isDir = rawLabel.endsWith("/");
	const iconPath = rawLabel.replace(/:\d+(?:-\d+)?$/, "").replace(/\/+$/, "") || rawLabel;
	return (
		<span className="file-ref-link opacity-90" data-streaming-file-link={iconPath}>
			<FileTypeIcon path={iconPath} isDir={isDir} size={14} />
			<LinkAncestryContext.Provider value="file">
				<span className="file-ref-label">{children || rawLabel}</span>
			</LinkAncestryContext.Provider>
		</span>
	);
}

export const markdownUrlTransform: UrlTransform = (url, key, node) => {
	if (key === "src" && node.tagName === "img") {
		const classified = classifyImageSrc(url);
		if (classified.kind === "allowed") return classified.src;
		if (classified.kind === "external") return classified.href;
		return "";
	}
	if (key === "href" && node.tagName === "a") {
		if (url.startsWith(STREAMING_FILE_SCHEME) || url.startsWith(STREAMING_LINK_SCHEME)) {
			return url;
		}
		if (addressedDocument(url) || referenceOf(url)) return url;
		const fileLink = parseFileLinkHref(url);
		if (fileLink) return fileLink.href;
	}
	return defaultUrlTransform(url);
};

function createMarkdownComponents(streaming: boolean): Components {
	return {
		pre: ({ children }) => <>{children}</>,
		code: ({ className, children }) => {
			const text = String(children ?? "");
			const match = /language-([\w+-]+)/.exec(className ?? "");
			if (match || text.includes("\n")) {
				return <CodeBlock code={text.replace(/\n$/, "")} language={match?.[1]} streaming={streaming} />;
			}
			return <InlineCodeChip>{children}</InlineCodeChip>;
		},
		a: ({ href, children }) => {
			if (href?.startsWith(STREAMING_FILE_SCHEME)) {
				return <StreamingPendingFileLink href={href}>{children}</StreamingPendingFileLink>;
			}
			if (href?.startsWith(STREAMING_LINK_SCHEME)) {
				return (
					<span className="underline decoration-muted underline-offset-[3px]" data-streaming-link="">
						{children}
					</span>
				);
			}
			// A refused address: an empty `href` would open this page again.
			if (!href) return children;
			const reference = referenceOf(href);
			if (reference) return <LiveReferenceLink reference={reference}>{children}</LiveReferenceLink>;
			const documentId = addressedDocument(href);
			if (documentId) return <DocumentReference id={documentId}>{children}</DocumentReference>;
			const fileLink = parseFileLinkHref(href);
			if (fileLink) return <MarkdownFileLink parsed={fileLink}>{children}</MarkdownFileLink>;
			return <MarkdownWebLink href={href}>{children}</MarkdownWebLink>;
		},
		table: ({ children }) =>
			streaming ? (
				<div className="min-w-0 max-w-full" data-markdown-table="">
					<div className="max-w-full overflow-x-auto" data-markdown-table-scroll="">
						<table className="!my-0 !w-full">{children}</table>
					</div>
				</div>
			) : (
				<InteractiveMarkdownTable>{children}</InteractiveMarkdownTable>
			),
		img: ({ src, alt, title }) => {
			const classified = classifyImageSrc(typeof src === "string" ? src : undefined);
			if (classified.kind === "allowed") {
				return (
					<img
						src={classified.src}
						alt={alt ?? ""}
						title={title}
						referrerPolicy="no-referrer"
						loading="lazy"
						className="max-w-full rounded-sm"
					/>
				);
			}
			if (classified.kind === "external") {
				const label = alt?.trim() || classified.href;
				return (
					<a
						href={classified.href}
						title={title ?? classified.href}
						target="_blank"
						rel="noopener noreferrer"
						data-blocked-external-image=""
						className="inline-flex max-w-full items-center rounded-sm border border-line bg-soft px-1.5 py-0.5 text-meta text-muted underline decoration-ink/30 underline-offset-[3px] hover:text-ink hover:decoration-ink"
					>
						[External image: {label}]
					</a>
				);
			}
			const label = alt?.trim();
			return (
				<span
					title={title}
					data-blocked-image=""
					className="inline-flex max-w-full items-center rounded-sm border border-line bg-soft px-1.5 py-0.5 text-meta text-muted"
				>
					{label ? `[Blocked image: ${label}]` : "[Blocked image]"}
				</span>
			);
		},
	};
}

export const markdownComponents: Components = createMarkdownComponents(false);
export const streamingMarkdownComponents: Components = createMarkdownComponents(true);

export const Markdown = memo(function Markdown({
	text,
	className,
	highlightMentions = false,
	streaming = false,
	streamingState,
}: {
	text: string;
	className?: string;
	highlightMentions?: boolean;
	/** True while the text still grows: a half-written link is hidden and no link can be clicked. */
	streaming?: boolean;
	/** Optional `data-streaming-markdown` marker when `StreamingMarkdown` short-circuits directly to `Markdown`. */
	streamingState?: "settled";
}) {
	const links = useContext(LiveLinksEnabledContext);
	return (
		<div className={cn("prose-pika", className)} data-streaming-markdown={streamingState}>
			<LiveStreamingContext.Provider value={streaming}>
			<ReactMarkdown
				remarkPlugins={links ? LINK_REMARK_PLUGINS : REMARK_PLUGINS}
				rehypePlugins={highlightMentions ? REHYPE_MENTIONS : undefined}
				urlTransform={markdownUrlTransform}
				components={streaming ? streamingMarkdownComponents : markdownComponents}
			>
				{text}
			</ReactMarkdown>
			</LiveStreamingContext.Provider>
		</div>
	);
});
