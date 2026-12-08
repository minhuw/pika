/**
 * Workspace's overlays, which no first paint draws: the rail's dialogs, undo notice, and quick open.
 * One chunk, loaded on demand through `OnDemand.tsx`.
 */
export { AddCheckoutDialog, CheckoutSettingsDialog, ConfirmDialog, NewWorktreeDialog, RemoveWorktreeDialog, UndoToast } from "./RailDialogs";
export { QuickOpen } from "../QuickOpen";
