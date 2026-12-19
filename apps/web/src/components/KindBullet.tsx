import { FAMILY_CLASSES, FAMILY_GLYPHS, FAMILY_LABELS, type Family } from "../lib/turnKinds";
import { Glyph, type GlyphName } from "./glyphs";
import { ModelMark, modelMaker } from "./ModelName";
import { cx } from "./ui";

/**
 * A family's round bullet with its glyph, used on landmarks (turn headers, inspector header, subagent spawns, legends).
 * Red when the record failed. When an explicit `model` is passed, shows its maker's mark.
 */
export function KindBullet({
	family,
	glyph,
	model,
	error = false,
	size = 16,
	className,
}: {
	family: Family;
	glyph?: GlyphName;
	model?: string;
	error?: boolean;
	size?: number;
	className?: string;
}) {
	const mark = model !== undefined && modelMaker(model) !== undefined;
	if (mark && !error) {
		return (
			<span
				aria-hidden="true"
				className={cx("inline-flex shrink-0 items-center justify-center text-ink", className)}
				style={{ width: size, height: size }}
				data-bullet={family}
				title={FAMILY_LABELS[family]}
			>
				<ModelMark model={model} size={Math.round(size * 0.88)} />
			</span>
		);
	}
	// Lucide's glyphs keep a margin inside their square and the makers' marks fill theirs, so the marks are set smaller.
	return (
		<span
			aria-hidden="true"
			className={cx(
				"inline-flex shrink-0 items-center justify-center rounded-full",
				error ? "bg-k-error text-k-error-ink" : FAMILY_CLASSES[family].badge,
				className,
			)}
			style={{ width: size, height: size }}
			data-bullet={family}
			title={FAMILY_LABELS[family]}
		>
			{mark ? (
				<ModelMark model={model} mono size={Math.round(size * 0.56)} />
			) : (
				<Glyph name={glyph ?? FAMILY_GLYPHS[family]} size={Math.round(size * 0.66)} />
			)}
		</span>
	);
}
