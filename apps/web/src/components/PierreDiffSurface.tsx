import { type FileDiffMetadata, parsePatchFiles } from "@pierre/diffs";
import { FileDiff, MultiFileDiff } from "@pierre/diffs/react";
import { useMemo } from "react";
import { FallbackDiffView, normalizeUnifiedPatch } from "./CodeDiffViewer";

export interface PierreDiffSurfaceProps {
	path: string;
	before?: string;
	after?: string;
	patch?: string;
	isNewFile?: boolean;
	diffStyle: "unified" | "split";
	wrap: boolean;
	theme: "light" | "dark";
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

export default function PierreDiffSurface({
	path,
	before,
	after,
	patch,
	isNewFile = false,
	diffStyle,
	wrap,
	theme,
}: PierreDiffSurfaceProps) {
	const hasBeforeAfter = before !== undefined && after !== undefined && (before !== "" || after !== "");
	const fileName = path.trim() || "change.txt";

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
		if (!hasBeforeAfter) return undefined;
		if (isNewFile && before === "") return null;
		return { name: fileName, contents: before ?? "" };
	}, [before, fileName, hasBeforeAfter, isNewFile]);

	const newFile = useMemo(() => {
		if (!hasBeforeAfter) return undefined;
		return { name: fileName, contents: after ?? "" };
	}, [after, fileName, hasBeforeAfter]);

	const parsedPatchFiles = useMemo<readonly FileDiffMetadata[] | null>(() => {
		if (hasBeforeAfter || !patch) return null;
		try {
			const normalized = normalizeUnifiedPatch(patch, fileName);
			const parsed = parsePatchFiles(normalized);
			const files = parsed.flatMap((entry) => entry.files);
			return files.length > 0 ? files : null;
		} catch {
			return null;
		}
	}, [fileName, hasBeforeAfter, patch]);

	if (hasBeforeAfter && oldFile !== undefined && newFile !== undefined) {
		return <MultiFileDiff oldFile={oldFile} newFile={newFile} options={options} disableWorkerPool />;
	}

	if (parsedPatchFiles && parsedPatchFiles.length > 0) {
		return (
			<div className="divide-y divide-line">
				{parsedPatchFiles.map((fileDiff, index) => (
					<FileDiff key={`${fileDiff.name}:${index}`} fileDiff={fileDiff} options={options} disableWorkerPool />
				))}
			</div>
		);
	}

	return <FallbackDiffView path={path} before={before} after={after} patch={patch} wrap={wrap} bare />;
}
