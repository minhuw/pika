/**
 * shadcn/ui's input (Base UI flavour, `registry/bases/base/ui/input.tsx`; MIT, see SHADCN-LICENSE), styled with
 * Pika's unified tokens: 28 px, monospace for paths and branch names, and the accent ring on focus.
 */
import { Input as InputPrimitive } from "@base-ui/react/input";
import { cn } from "./utils";

export const INPUT =
	"h-7 w-full min-w-0 rounded-[6px] border border-line bg-raised px-2.5 font-mono text-[12px] text-ink shadow-[0_1px_2px_rgb(28_27_25/0.04)] outline-none placeholder:text-subtle focus:border-line-strong focus:shadow-[0_0_0_2px_var(--color-accent-soft)] aria-invalid:border-red-glyph";

function Input({ className, ...props }: InputPrimitive.Props) {
	return <InputPrimitive data-slot="input" className={cn(INPUT, className)} {...props} />;
}

export { Input };
