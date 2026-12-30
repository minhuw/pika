/**
 * shadcn/ui's collapsible (Base UI flavour, `registry/bases/base/ui/collapsible.tsx`; MIT, see SHADCN-LICENSE).
 */
import { Collapsible as CollapsiblePrimitive } from "@base-ui/react/collapsible";
import { cn } from "./utils";

function Collapsible(props: CollapsiblePrimitive.Root.Props) {
	return <CollapsiblePrimitive.Root data-slot="collapsible" {...props} />;
}

function CollapsibleTrigger({ className, ...props }: CollapsiblePrimitive.Trigger.Props) {
	return <CollapsiblePrimitive.Trigger data-slot="collapsible-trigger" className={cn(className)} {...props} />;
}

const COLLAPSIBLE_PANEL =
	"h-(--collapsible-panel-height) overflow-hidden transition-[height,opacity] duration-(--dur-panel) ease-(--ease-out-quint) data-starting-style:h-0 data-starting-style:opacity-0 data-closed:duration-(--dur-collapse) data-closed:ease-(--ease-out-cubic) data-ending-style:h-0 data-ending-style:opacity-0 motion-reduce:transition-none";

function CollapsiblePanel({ className, ...props }: CollapsiblePrimitive.Panel.Props) {
	return <CollapsiblePrimitive.Panel data-slot="collapsible-panel" className={cn(COLLAPSIBLE_PANEL, className)} {...props} />;
}

export { Collapsible, CollapsiblePanel, CollapsibleTrigger };
