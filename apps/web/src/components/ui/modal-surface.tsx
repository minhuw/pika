/**
 * Full-window modal container for surfaces that are not Base UI dialogs (for example a native fullscreen branch).
 * It names itself as a modal dialog so assistive technology and shortcuts treat it like one.
 */
import type { ComponentProps, Ref } from "react";
import { cn } from "./utils";

export interface ModalSurfaceProps extends ComponentProps<"div"> {
	ref?: Ref<HTMLDivElement>;
}

function ModalSurface({ className, ...props }: ModalSurfaceProps) {
	return <div role="dialog" aria-modal="true" data-slot="modal-surface" className={cn("outline-none", className)} {...props} />;
}

export { ModalSurface };
