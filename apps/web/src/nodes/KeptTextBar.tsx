/** Tells the owner of unsaved text that no open tab shows: it is on this device only, and the file does not have it. */
import { useEffect, useState } from "react";
import { Button } from "../components/ui/button";
import { copyText } from "../lib/clipboard";
import { tip } from "./chrome/Tooltips";
import { sanitize } from "./contract";
import { baseName } from "./files";
import type { KeptSnapshot, KeptText } from "./kept-text";

const WHEN = new Intl.DateTimeFormat("en", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
export const whenOf = (at: number): string => WHEN.format(at);
/** A tab that opens with the page takes its text over in this time; only what is left then is worth a word. */
const SETTLE_MS = 1_500;

export function KeptTextBar({
	kept,
	nodes,
	shown,
	returning,
	onOpen,
	onDiscard,
}: {
	kept: KeptSnapshot;
	/** The nodes that are listed now. */
	nodes: readonly { id: string; name: string; connected: boolean; canSave: boolean }[];
	/** The node whose tabs are on the screen, also while it is away. */
	shown?: string;
	/** The files whose tabs are in front on the node with this id: they open by themselves when it is back. */
	returning?: { node: string; paths: readonly string[] };
	onOpen: (text: KeptText) => void;
	onDiscard: (id: string) => void;
}) {
	const [settled, setSettled] = useState(false);
	const [sure, setSure] = useState<string>();
	useEffect(() => {
		if (!kept.ready) return;
		const timer = setTimeout(() => setSettled(true), SETTLE_MS);
		return () => clearTimeout(timer);
	}, [kept.ready]);
	const nodeOf = (id: string) => nodes.find((node) => node.id === id);
	// The tabs of a node that was removed, or that was away when the page was opened, show nowhere either.
	const hidden = nodes.length > 0 ? kept.open.filter(({ node }) => node !== shown && !nodeOf(node)?.connected) : [];
	const texts = [...kept.left, ...hidden];
	const [text] = texts;
	if (!settled || !text) return null;
	const node = nodeOf(text.node);
	const open = kept.open.includes(text);
	const asks = "or you are asked if the file or its branch was changed";
	const opens = returning?.node === text.node && returning.paths.some((path) => path === text.path || path === text.realPath);
	const next = !node
		? "It cannot be saved without the machine."
		: node.connected
			? node.canSave
				? `Open the file, and it is saved, ${asks}.`
				: "Pika on that machine is too old to put it back into the file: copy it."
			: open
				? `It is saved when the machine is back, ${asks}.`
				: opens
					? `When the machine is back and the tab of the file opens again, it is saved, ${asks}.`
					: "It is not saved by itself: open the file when the machine is back.";
	return (
		<div
			className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-line bg-yellow-soft px-4 py-2 text-ui text-ink"
			role="status"
			data-kept-text={text.path}
		>
			<p className="min-w-0 flex-1 basis-[280px]" {...tip(sanitize(text.path))}>
				{`Unsaved text of ${sanitize(baseName(text.path))} on ${sanitize(node?.name ?? text.nodeName ?? "a machine that was removed")}, ${whenOf(text.at)}, is only on this device. ${next}`}
				{texts.length > 1 && <span className="text-muted">{` ${texts.length - 1} more after this.`}</span>}
			</p>
			<span className="flex shrink-0 items-center gap-1.5">
				{node?.connected && (
					<Button type="button" variant="outline" onClick={() => onOpen(text)} data-kept-open="">
						Open
					</Button>
				)}
				<Button type="button" variant="outline" onClick={() => void copyText(text.text)} data-kept-copy="">
					Copy text
				</Button>
				{!open && (
					<Button
						type="button"
						variant="ghost"
						onClick={() => (sure === text.id ? onDiscard(text.id) : setSure(text.id))}
						onBlur={() => setSure(undefined)}
						data-kept-discard=""
					>
						{sure === text.id ? "Discard for good" : "Discard"}
					</Button>
				)}
			</span>
		</div>
	);
}
