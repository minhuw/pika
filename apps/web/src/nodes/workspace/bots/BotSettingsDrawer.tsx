/**
 * Identity and automations of a Bot, in a drawer beside its chat. A one-time secret and unsaved edits exist only in the
 * open form, so every way out asks first while there is one: the button, Escape, a press outside, a swipe, a link that
 * leads to a conversation, and whatever leaves the page (`leaveGuard.ts`).
 */
import { ArrowLeft, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { uiIcon } from "../../../components/icons";
import { Button, IconButton } from "../../../components/ui/button";
import { ConfirmDialog } from "../../../components/ui/confirm-dialog";
import { Drawer, DrawerContent, DrawerTitle } from "../../../components/ui/drawer";
import { guardLeaving } from "../../../lib/leaveGuard";
import { usePhoneViewport } from "../../../lib/phone";
import { sanitize } from "../../contract";
import { BotAutomationsTab, type BotAutomationsTabProps, type BotSettingsGuard } from "./BotAutomationsTab";
import { BotIdentityTab, type BotIdentityTabProps } from "./BotIdentityTab";
import type { BotSettingsTarget } from "./botActivity";

export interface BotSettingsDrawerProps {
	target: BotSettingsTarget | null;
	onClose: () => void;
	botName: string;
	identity: BotIdentityTabProps;
	automations: BotAutomationsTabProps;
}

const SAFE: BotSettingsGuard = { dirty: false, secret: false };

export function BotSettingsDrawer({ target, onClose, botName, identity, automations }: BotSettingsDrawerProps) {
	const phone = usePhoneViewport();
	// The content stays while the drawer slides out.
	const [shown, setShown] = useState(target);
	if (target && target !== shown) setShown(target);
	const [guard, setGuard] = useState<BotSettingsGuard>(SAFE);
	// A run answers later than it was pressed, and by then there may be something to lose.
	const latestGuard = useRef(SAFE);
	const onGuardChange = useCallback((next: BotSettingsGuard) => {
		latestGuard.current = next;
		setGuard(next);
	}, []);
	/** What happens once the owner agrees to lose something. */
	const [leaving, setLeaving] = useState<{ go: () => void } | null>(null);

	const atRisk = target !== null && (guard.dirty || guard.secret);
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;
	useEffect(() => {
		if (!atRisk) return;
		return guardLeaving((go) =>
			setLeaving({
				go: () => {
					// The jump may end in the workspace, behind this drawer.
					onCloseRef.current();
					go();
				},
			}),
		);
	}, [atRisk]);

	const leave = (go: () => void) => {
		if (guard.dirty || guard.secret) setLeaving({ go });
		else go();
	};
	const close = () => leave(onClose);

	const openConversation = automations.onOpenConversation;
	const triggerRun = automations.onTriggerRun;
	const name = sanitize(botName);

	return (
		<Drawer
			open={target !== null}
			onOpenChange={(open, details) => {
				if (open) return;
				if (guard.dirty || guard.secret) details.cancel();
				close();
			}}
		>
			{/* `aria-modal` keeps the shortcuts of the workspace still, which would change what stands behind the drawer. */}
			<DrawerContent aria-modal="true" className={phone ? "w-full border-l-0" : undefined} data-bot-settings-drawer={shown?.panel}>
				<div className="flex h-11 shrink-0 items-center gap-2 border-b border-line pr-2 pl-6 max-sm:pl-2">
					{phone && (
						<Button type="button" variant="ghost" className="h-11 px-2" onClick={close} data-bot-settings-back="">
							<ArrowLeft {...uiIcon()} />
							Back to chat
						</Button>
					)}
					<DrawerTitle className="min-w-0 flex-1 truncate">
						{shown?.panel === "automations" ? `Automations of ${name}` : `Settings of ${name}`}
					</DrawerTitle>
					{!phone && (
						<IconButton type="button" label="Close settings" onClick={close} data-bot-settings-close="">
							<X {...uiIcon()} />
						</IconButton>
					)}
				</div>
				{shown?.panel === "identity" && (
					<BotIdentityTab {...identity} onGuardChange={onGuardChange} {...(shown.section ? { openSection: shown.section } : {})} />
				)}
				{shown?.panel === "automations" && (
					<BotAutomationsTab
						{...automations}
						onGuardChange={onGuardChange}
						openEntry={shown}
						{...(openConversation
							? {
									onOpenConversation: (convId: string) =>
										leave(() => {
											onClose();
											openConversation(convId);
										}),
								}
							: {})}
						{...(triggerRun
							? {
									// The run opens its conversation behind the drawer. Unsaved work keeps the drawer open instead.
									onTriggerRun: async (input: Parameters<typeof triggerRun>[0]) => {
										await triggerRun(input);
										if (!latestGuard.current.dirty && !latestGuard.current.secret) onClose();
									},
								}
							: {})}
					/>
				)}
				{leaving && target && (
					<ConfirmDialog
						title={guard.secret ? "Close without the signing secret?" : "Discard unsaved changes?"}
						confirmLabel={guard.secret ? "Close anyway" : "Discard changes"}
						label="confirm-close-bot-settings"
						onCancel={() => setLeaving(null)}
						onConfirm={() => {
							setLeaving(null);
							leaving.go();
						}}
					>
						{guard.secret && <p>The signing secret is shown only once. If you have not saved it, you must rotate it to get a new one.</p>}
						{guard.dirty && shown?.panel === "automations" && <p>Your edits to this schedule or webhook are not saved and will be lost.</p>}
						{guard.dirty && shown?.panel === "identity" && (
							<p>Your edits to the settings are not saved and will be lost. Unsaved text of SOUL.md is kept.</p>
						)}
					</ConfirmDialog>
				)}
			</DrawerContent>
		</Drawer>
	);
}
