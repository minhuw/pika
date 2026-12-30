import { type FileDiffMetadata, getFiletypeFromFileName, parsePatchFiles, type SupportedLanguages } from "@pierre/diffs";
import {
	FileDiff,
	MultiFileDiff,
	Virtualizer,
	type WorkerInitializationRenderOptions,
	WorkerPoolContextProvider,
	type WorkerPoolOptions,
} from "@pierre/diffs/react";
import PierreDiffWorker from "@pierre/diffs/worker/worker.js?worker";
import { type ReactNode, useMemo } from "react";
import type { DiffLine } from "../lib/diff";
import { isBundledShikiLanguage } from "../lib/shiki-langs";
import { FallbackDiffView, normalizeUnifiedPatch } from "./CodeDiffViewer";

/** Above these cutoffs, render the virtualized plain diff fallback instead of Shiki + Shadow DOM. */
export const PIERRE_MAX_LINES = 3_000;
export const PIERRE_MAX_BYTES = 500_000;

export interface PierreDiffSurfaceProps {
	path: string;
	before?: string;
	after?: string;
	patch?: string;
	isNewFile?: boolean;
	diffStyle: "unified" | "split";
	wrap: boolean;
	theme: "light" | "dark";
	maxHeight?: string;
	fallbackLines?: readonly DiffLine[];
}

/**
 * Graphite Flat Compact theme overrides injected into `@pierre/diffs`'s Shadow DOM so the diff
 * surface blends seamlessly with Pika's `--color-page`, `--color-sidebar`, and monospace font.
 */
const GRAPHITE_PIERRE_CSS = `
:host {
	--diffs-font-family: var(--font-mono, "SF Mono", ui-monospace, Menlo, Consolas, monospace);
	--diffs-header-font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, sans-serif);
	--diffs-font-size: 12px;
	--diffs-line-height: 19px;
	--diffs-light-bg: var(--pika-diff-bg, #ffffff);
	--diffs-dark-bg: var(--pika-diff-bg, #171715);
	--diffs-bg: var(--pika-diff-bg, light-dark(#ffffff, #171715));
	--diffs-bg-buffer-override: var(--pika-diff-buffer, #f7f7f6);
	--diffs-bg-separator-override: var(--pika-diff-sep, #f5f5f4);
	--diffs-light-addition-color: #15803d;
	--diffs-dark-addition-color: #4ade80;
	--diffs-light-deletion-color: #b91c1c;
	--diffs-dark-deletion-color: #f87171;
	display: block;
	width: 100%;
}
[data-diffs] {
	border-radius: 0;
}
`;

function supportsWorkerPool(): boolean {
	if (typeof window === "undefined" || typeof Worker !== "function") return false;
	if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) return false;
	return true;
}

const WORKER_POOL_OPTIONS: WorkerPoolOptions = {
	workerFactory: () => new PierreDiffWorker(),
	poolSize: 2,
	// Tiny diffs highlight synchronously without worker round-trip flash; larger diffs offload to workers.
	mainThreadMaxCharacters: 4_000,
	totalASTLRUCacheSize: 48,
	onWorkerError: (event) => {
		event.preventDefault?.();
	},
};

const WORKER_HIGHLIGHTER_OPTIONS: WorkerInitializationRenderOptions = {
	theme: { dark: "pierre-dark", light: "pierre-light" },
	preferredHighlighter: "shiki-js",
	lineDiffType: "word-alt",
	preferredDiffLib: "jsdiff",
};

function countLinesFast(text: string | undefined): number {
	if (!text) return 0;
	let count = 1;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) count++;
	}
	return count;
}

export function exceedsPierreCutoff(opts: { before?: string; after?: string; patch?: string }): boolean {
	const beforeBytes = opts.before?.length ?? 0;
	const afterBytes = opts.after?.length ?? 0;
	const patchBytes = opts.patch?.length ?? 0;
	if (beforeBytes + afterBytes > PIERRE_MAX_BYTES || patchBytes > PIERRE_MAX_BYTES) return true;
	if (Math.max(countLinesFast(opts.before), countLinesFast(opts.after)) > PIERRE_MAX_LINES) return true;
	if (countLinesFast(opts.patch) > PIERRE_MAX_LINES) return true;
	return false;
}

function safeLangForFile(fileName: string): SupportedLanguages | undefined {
	const detected = getFiletypeFromFileName(fileName);
	return isBundledShikiLanguage(detected) ? undefined : "text";
}

function PoolWrapper({ enabled, children }: { enabled: boolean; children: ReactNode }) {
	if (!enabled) return <>{children}</>;
	return (
		<WorkerPoolContextProvider poolOptions={WORKER_POOL_OPTIONS} highlighterOptions={WORKER_HIGHLIGHTER_OPTIONS}>
			{children}
		</WorkerPoolContextProvider>
	);
}

export default function PierreDiffSurface({
	path,
	before,
	after,
	patch,
	isNewFile = false,
	diffStyle,
	wrap,
	theme,
	maxHeight = "26rem",
	fallbackLines,
}: PierreDiffSurfaceProps) {
	const hasBeforeAfter = before !== undefined && after !== undefined && (before !== "" || after !== "");
	const fileName = path.trim() || "change.txt";
	const tooLarge = exceedsPierreCutoff({ before, after, patch });
	const useWorkers = supportsWorkerPool();
	const langOverride = useMemo(() => safeLangForFile(fileName), [fileName]);

	const options = useMemo(
		() => ({
			theme: { dark: "pierre-dark" as const, light: "pierre-light" as const },
			themeType: theme,
			diffStyle,
			diffIndicators: "classic" as const,
			overflow: wrap ? ("wrap" as const) : ("scroll" as const),
			disableFileHeader: true,
			hunkSeparators: "line-info" as const,
			lineDiffType: "word-alt" as const,
			preferredHighlighter: "shiki-js" as const,
			parseDiffOptions: { preferredDiffLib: "jsdiff" as const },
			unsafeCSS: GRAPHITE_PIERRE_CSS,
		}),
		[diffStyle, theme, wrap],
	);

	const oldFile = useMemo(() => {
		if (!hasBeforeAfter || tooLarge) return undefined;
		if (isNewFile && before === "") return null;
		return { name: fileName, contents: before ?? "", ...(langOverride ? { lang: langOverride } : {}) };
	}, [before, fileName, hasBeforeAfter, isNewFile, langOverride, tooLarge]);

	const newFile = useMemo(() => {
		if (!hasBeforeAfter || tooLarge) return undefined;
		return { name: fileName, contents: after ?? "", ...(langOverride ? { lang: langOverride } : {}) };
	}, [after, fileName, hasBeforeAfter, langOverride, tooLarge]);

	const parsedPatchFiles = useMemo<readonly FileDiffMetadata[] | null>(() => {
		if (hasBeforeAfter || !patch || tooLarge) return null;
		try {
			const normalized = normalizeUnifiedPatch(patch, fileName);
			const parsed = parsePatchFiles(normalized);
			const files = parsed
				.flatMap((entry) => entry.files)
				.map((fileDiff) => {
					const detected = fileDiff.lang ?? getFiletypeFromFileName(fileDiff.name || fileName);
					return isBundledShikiLanguage(detected) ? fileDiff : { ...fileDiff, lang: "text" as const };
				});
			return files.length > 0 ? files : null;
		} catch {
			return null;
		}
	}, [fileName, hasBeforeAfter, patch, tooLarge]);

	if (tooLarge) {
		return (
			<FallbackDiffView
				path={path}
				before={before}
				after={after}
				patch={patch}
				lines={fallbackLines}
				wrap={wrap}
				maxHeight={maxHeight}
				bare
			/>
		);
	}

	const scrollStyle = maxHeight && maxHeight !== "none" ? { maxHeight } : undefined;

	if (hasBeforeAfter && oldFile !== undefined && newFile !== undefined) {
		return (
			<PoolWrapper enabled={useWorkers}>
				<Virtualizer className="overflow-auto bg-page" style={scrollStyle}>
					<MultiFileDiff oldFile={oldFile} newFile={newFile} options={options} disableWorkerPool={!useWorkers} />
				</Virtualizer>
			</PoolWrapper>
		);
	}

	if (parsedPatchFiles && parsedPatchFiles.length > 0) {
		return (
			<PoolWrapper enabled={useWorkers}>
				<Virtualizer className="overflow-auto bg-page" style={scrollStyle}>
					<div className="divide-y divide-line">
						{parsedPatchFiles.map((fileDiff, index) => (
							<FileDiff key={`${fileDiff.name}:${index}`} fileDiff={fileDiff} options={options} disableWorkerPool={!useWorkers} />
						))}
					</div>
				</Virtualizer>
			</PoolWrapper>
		);
	}

	return (
		<FallbackDiffView
			path={path}
			before={before}
			after={after}
			patch={patch}
			lines={fallbackLines}
			wrap={wrap}
			maxHeight={maxHeight}
			bare
		/>
	);
}
