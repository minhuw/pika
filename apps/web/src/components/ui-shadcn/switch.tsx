/**
 * shadcn/ui's switch (Base UI flavour, `registry/bases/base/ui/switch.tsx`; MIT, see SHADCN-LICENSE), styled to
 * pika's cool-slate controls: a crisp 16x28 px track in `bg-line-strong`, turning `bg-accent` when checked, with a
 * 12 px white thumb and keyboard focus ring.
 */
import { Switch as SwitchPrimitive } from "@base-ui/react/switch";
import { cn } from "./utils";

function Switch({ className, ...props }: SwitchPrimitive.Root.Props) {
	return (
		<SwitchPrimitive.Root
			data-slot="switch"
			className={cn(
				"peer inline-flex h-4 w-7 shrink-0 cursor-pointer items-center rounded-full border border-transparent bg-line-strong p-0.5 transition-colors duration-150 outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent data-checked:bg-accent data-disabled:cursor-default data-disabled:opacity-50",
				className,
			)}
			{...props}
		>
			<SwitchPrimitive.Thumb
				data-slot="switch-thumb"
				className="pointer-events-none block size-3 rounded-full bg-white shadow-xs transition-transform duration-150 data-checked:translate-x-3 data-checked:bg-on-accent"
			/>
		</SwitchPrimitive.Root>
	);
}

export { Switch };
