/**
 * Canonical Pika textarea primitive, sans-serif regular weight default,
 * explicit `mono` opt-in for code/JSON/templates, and optional `autoGrow` (`field-sizing: content`).
 */
import type { ComponentPropsWithoutRef, Ref } from "react";
import { cn } from "./utils";

export const TEXTAREA =
	"min-h-[72px] w-full min-w-0 rounded-sm border border-line-strong bg-raised px-2.5 py-1.5 font-sans font-normal text-ui text-ink outline-none placeholder:text-subtle focus:border-blue-glyph focus:shadow-[0_0_0_2px_var(--color-blue-soft)] disabled:cursor-default disabled:bg-soft disabled:text-faint disabled:placeholder:text-faint aria-invalid:border-red-glyph";

export interface TextareaProps extends ComponentPropsWithoutRef<"textarea"> {
	ref?: Ref<HTMLTextAreaElement>;
	/** Use monospace font for code, templates, or structured text. */
	mono?: boolean;
	/** Automatically grow with content via CSS `field-sizing: content`. */
	autoGrow?: boolean;
}

function Textarea({ className, mono = false, autoGrow = false, ...props }: TextareaProps) {
	return (
		<textarea
			data-slot="textarea"
			className={cn(TEXTAREA, mono && "font-mono", autoGrow && "[field-sizing:content] resize-none", className)}
			{...props}
		/>
	);
}

export { Textarea };
