/**
 * shadcn/ui's skeleton (`registry/bases/base/ui/skeleton.tsx`; MIT, see SHADCN-LICENSE).
 */
import type { ComponentProps } from "react";
import { cn } from "./utils";

function Skeleton({ className, ...props }: ComponentProps<"div">) {
	return <div data-slot="skeleton" aria-hidden="true" className={cn("skeleton", className)} {...props} />;
}

export { Skeleton };
