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

function CollapsiblePanel({ className, ...props }: CollapsiblePrimitive.Panel.Props) {
	return <CollapsiblePrimitive.Panel data-slot="collapsible-panel" className={cn(className)} {...props} />;
}

export { Collapsible, CollapsiblePanel, CollapsibleTrigger };
