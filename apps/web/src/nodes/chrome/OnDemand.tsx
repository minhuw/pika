/**
 * Workspace's overlays (`overlays.ts`) as components that load their chunk the first time one opens. Deck preloads it once
 * the browser is idle after the first paint (`preloadOverlays`), so a dialog opened later shows at once. Each is a
 * portal over the page, so nothing waits for space while it loads.
 */
import type { ComponentType } from "react";
import { LateAction, lateDetail, lateTitle } from "../../components/LateFailure";
import { Button } from "../../components/ui/button";
import { late } from "../../lib/late";
import { onDemand } from "../../lib/onDemand";

const overlays = late(() => import("./overlays"));

/** An overlay that does not load says so where it would be, over the page, and can be closed as the overlay itself. */
function overlay<P extends object>(name: string, load: () => Promise<ComponentType<P>>, close: (props: P) => void) {
	return onDemand(load, null, {
		failure: (props, { reason, loading, retry }) => (
			<div
				role="alert"
				className="fixed bottom-4 left-1/2 z-50 flex max-w-[min(480px,calc(100%-32px))] -translate-x-1/2 items-center gap-3 rounded-md border border-menu-line bg-float px-4 py-3 text-ui text-ink shadow-float"
				data-late-failure={reason}
			>
				<div className="min-w-0">
					<p className="font-medium">{lateTitle(name, reason)}</p>
					<p className="text-muted">{lateDetail(reason)}</p>
				</div>
				<LateAction reason={reason} loading={loading} onRetry={retry} />
				<Button type="button" size="sm" variant="ghost" onClick={() => close(props)}>
					Close
				</Button>
			</div>
		),
	});
}

export const AddCheckoutDialog = overlay(
	"The dialog",
	() => overlays().then((module) => module.AddCheckoutDialog),
	(props) => props.onCancel(),
);
export const CheckoutSettingsDialog = overlay(
	"The dialog",
	() => overlays().then((module) => module.CheckoutSettingsDialog),
	(props) => props.onCancel(),
);
export const ConfirmDialog = overlay(
	"The question",
	() => overlays().then((module) => module.ConfirmDialog),
	(props) => props.onCancel(),
);
export const NewWorktreeDialog = overlay(
	"The dialog",
	() => overlays().then((module) => module.NewWorktreeDialog),
	(props) => props.onCancel(),
);
export const RemoveWorktreeDialog = overlay(
	"The dialog",
	() => overlays().then((module) => module.RemoveWorktreeDialog),
	(props) => props.onCancel(),
);
export const UndoToast = overlay(
	"The offer to undo",
	() => overlays().then((module) => module.UndoToast),
	(props) => props.onDone(),
);
export const QuickOpen = overlay(
	"Quick search",
	() => overlays().then((module) => module.QuickOpen),
	(props) => props.onClose(),
);

const ALL = [AddCheckoutDialog, CheckoutSettingsDialog, ConfirmDialog, NewWorktreeDialog, RemoveWorktreeDialog, UndoToast, QuickOpen];

/** Loads the overlays' chunk, so each renders at once when it opens. */
export const preloadOverlays = (): Promise<unknown> => Promise.all(ALL.map((component) => component.preload()));
