/** What happened to a file on the disk that its owner has to decide on. The document view and the code view both show it. */

import { cn } from "../components/ui";
import { Button } from "../components/ui/button";
import { copyText } from "../lib/clipboard";
import { sanitize } from "./contract";
import { type EditorStore, type FileTab, isDirty } from "./editor";
import { whenOf } from "./KeptTextBar";

/** Bars above the text: their buttons go below the words where a group of tabs is narrow. */
const BAR = "flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-4 py-2 text-ui text-ink";
const WORDS = "min-w-0 flex-1 basis-[280px]";

/** What is not saved by itself, and why, for as long as it lasts. Both views show it. */
export function DocumentDiskBar(props: { tab: FileTab; store: EditorStore; nodeName: string; connected: boolean }) {
	const { tab, store, connected } = props;
	const { restored, unkept } = tab.document ?? {};
	const stuck =
		isDirty(tab) && (!connected || tab.saveError !== undefined || tab.disk !== undefined || tab.document?.unreadable !== undefined);
	return (
		<>
			<DiskBar {...props} />
			{stuck && unkept !== undefined && (
				<p className="shrink-0 border-b border-line bg-yellow-soft px-4 py-2 text-ui text-ink" role="alert" data-text-unkept="">
					This browser cannot keep your unsaved text: {sanitize(unkept)}. Leave this page open until it is saved.
				</p>
			)}
			{restored !== undefined && !tab.disk && tab.document?.unreadable === undefined && (
				<div className={cn(BAR, "bg-soft")} role="status" data-text-restored="">
					<p className={WORDS}>{`What you typed on ${whenOf(restored)} was not saved then. It is back here.`}</p>
					<span className="flex shrink-0 items-center gap-1.5">
						<Button type="button" variant="ghost" onClick={() => store.takeOutRestored(tab.key)} data-text-restored-out="">
							Take it out
						</Button>
						<Button type="button" variant="ghost" onClick={() => store.seenRestored(tab.key)} data-text-restored-seen="">
							OK
						</Button>
					</span>
				</div>
			)}
		</>
	);
}

function DiskBar({ tab, store, nodeName, connected }: { tab: FileTab; store: EditorStore; nodeName: string; connected: boolean }) {
	const { disk, document } = tab;
	const unreadable = document?.unreadable;
	if (!disk && !unreadable) return null;
	const name = sanitize(tab.name);
	const { why, branch } = disk?.kind === "changed" ? disk : {};
	const typedOn = document?.branch;
	const same = disk?.kind === "changed" && tab.body.kind === "text" && disk.text === tab.body.saved;
	const nameOf = (at: string) => (at.startsWith("HEAD ") ? `commit ${sanitize(at.slice(5, 12))}` : sanitize(at));
	const kind = unreadable ? "unreadable" : why !== undefined ? why : disk!.kind === "deleted" ? "deleted" : "conflict";
	/** One bar says all of it: text that came back with a question is not told of again below. */
	const typed = document?.restored === undefined ? "" : `, typed on ${whenOf(document.restored)}`;
	/** The owner has taken the words back since the question. */
	const nothing = kind === "conflict" && !isDirty(tab);
	const words = {
		unreadable: `${name} ${unreadable} on ${nodeName}. Nothing is saved until it can be read again. Your text${typed && `${typed},`} is still here.`,
		branch: `${branch === undefined || !typedOn ? "The branch may have changed" : branch === null ? "The file is no longer in a repository" : branch.startsWith("HEAD ") ? `Now ${nameOf(branch)} is checked out` : `The branch is now ${nameOf(branch)}`}. Your unsaved words in ${name} were typed ${[document?.restored !== undefined && `on ${whenOf(document.restored)}`, typedOn && `on ${nameOf(typedOn)}`].filter(Boolean).join(" ") || "before"}${same ? "" : ", and the file is different now"}. Nothing is saved until you choose.`,
		sent: `Your last words in ${name}${typed && `${typed},`} may have been saved on ${nodeName} already, and the file was changed since. Nothing is saved until you choose.`,
		deleted: `${name} was deleted or renamed on ${nodeName}. Nothing is saved.${typed && ` Your words${typed}, are still here.`}`,
		conflict: nothing
			? `${name} was changed on ${nodeName}. You have no unsaved words in it.`
			: `${name} was changed on ${nodeName} in the same place as your unsaved words${typed}. Nothing is saved until you choose.`,
	}[kind];
	return (
		<div className={cn(BAR, "bg-yellow-soft")} role="alert" data-disk-change={kind}>
			<p className={WORDS}>{words}</p>
			<span className="flex shrink-0 items-center gap-1.5">
				{(kind === "conflict" || kind === "branch" || kind === "sent") && (
					<>
						<Button
							type="button"
							variant="ghost"
							aria-pressed={tab.compare}
							onClick={() => void store.compare(tab.key, !tab.compare)}
							data-disk-compare=""
						>
							{tab.compare ? "Hide comparison" : "Compare"}
						</Button>
						<Button type="button" variant="outline" onClick={() => void store.reload(tab.key)} data-disk-reload="">
							Use the file's
						</Button>
						{!nothing && (
							<Button
								type="button"
								variant="outline"
								disabled={!connected || tab.saving}
								onClick={() => void store.overwrite(tab.key)}
								data-disk-overwrite=""
							>
								Use mine
							</Button>
						)}
					</>
				)}
				{kind === "deleted" && (
					<Button
						type="button"
						variant="outline"
						disabled={!connected || tab.saving}
						onClick={() => void store.overwrite(tab.key)}
						data-disk-overwrite=""
					>
						Write it again
					</Button>
				)}
				{kind === "unreadable" && (
					<Button
						type="button"
						variant="outline"
						onClick={() => tab.body.kind === "text" && void copyText(tab.body.text)}
						data-disk-copy=""
					>
						Copy my text
					</Button>
				)}
			</span>
		</div>
	);
}
