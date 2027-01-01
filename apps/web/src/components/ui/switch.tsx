/**
 * Canonical Pika switch primitive built on Base UI (`@base-ui/react/switch`, MIT, see SHADCN-LICENSE).
 * Calibrated for both themes: calm muted thumb when OFF in dark mode (never blinding `#ffffff`), crisp inverse thumb
 * on the solid accent track when ON.
 */
import { Switch as SwitchPrimitive } from "@base-ui/react/switch";
import { cn } from "./utils";

function Switch({ className, ...props }: SwitchPrimitive.Root.Props) {
	return (
		<SwitchPrimitive.Root
			data-slot="switch"
			className={cn(
				"peer inline-flex h-4 w-7 shrink-0 cursor-pointer items-center rounded-full border border-transparent bg-line-strong p-0.5 transition-colors duration-150 outline-none select-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph data-checked:bg-accent data-disabled:cursor-default data-disabled:border-line-strong data-disabled:bg-soft data-checked:data-disabled:border-faint data-checked:data-disabled:bg-faint dark:bg-[#3a3a36]",
				className,
			)}
			{...props}
		>
			<SwitchPrimitive.Thumb
				data-slot="switch-thumb"
				className="pointer-events-none block size-3 rounded-full bg-white shadow-xs transition-transform duration-150 data-checked:translate-x-3 data-checked:bg-on-accent dark:bg-[#a8a69f] dark:shadow-none dark:data-checked:bg-on-accent"
			/>
		</SwitchPrimitive.Root>
	);
}

export { Switch };
