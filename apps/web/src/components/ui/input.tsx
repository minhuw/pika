/**
 * Canonical Pika text input primitive built on Base UI (`@base-ui/react/input`, MIT, see SHADCN-LICENSE).
 * Defaults to calm sans-serif regular weight (`font-sans font-normal`) so wrapping labels never bold typed values;
 * pass `mono` for code, API keys, URLs, slugs, paths, branches, or identifiers.
 */
import { Input as InputPrimitive } from "@base-ui/react/input";
import { useTextField } from "../../lib/composition";
import { cn } from "./utils";

export const INPUT =
	"h-7 w-full min-w-0 rounded-sm border border-line-strong bg-raised px-2.5 font-sans font-normal text-ui text-ink outline-none placeholder:text-subtle focus:border-blue-glyph focus:shadow-[0_0_0_2px_var(--color-blue-soft)] disabled:cursor-default disabled:opacity-45 aria-invalid:border-red-glyph";

export interface InputProps extends InputPrimitive.Props {
	/** Use monospace font for code, keys, URLs, slugs, paths, commands, or identifiers. */
	mono?: boolean;
}

function Input({ className, mono = false, ...props }: InputProps) {
	return (
		<InputPrimitive
			data-slot="input"
			className={cn(INPUT, mono && "font-mono", className)}
			{...useTextField(props)}
			{...props}
		/>
	);
}

export { Input };
