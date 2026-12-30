/** A copy may outlive the file, a branch, or the document tab. Keep recovery reachable from Files too. */
import { useEffect, useState } from "react";
import { ConfirmDialog } from "../components/ui";
import { Button } from "../components/ui/button";
import { copyText } from "../lib/clipboard";
import { type FileProposal, type FileReview, sanitize } from "./contract";
import type { NodeFiles } from "./files";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export type CopyPicture = NonNullable<FileProposal["pictures"]>[number];

export function pictureNoticeLine({ path, issue }: CopyPicture): string {
	return `${issue ? "Picture not copied" : "Includes picture"} · ${sanitize(path)}${issue ? " · " + sanitize(issue) : ""}`;
}

export function CopyDetails({ copy }: { copy: FileProposal }) {
	const count = copy.otherFileCount ?? copy.otherFiles?.length ?? 0;
	return (
		<>
			{copy.pictures?.map((picture) => (
				<p key={picture.path} className="mt-1 break-all text-meta text-subtle">
					{pictureNoticeLine(picture)}
				</p>
			))}
			{count > 0 && (
				<p className="mt-1 text-meta">
					The agent also changed {count} other {count === 1 ? "file" : "files"} in its copy.
				</p>
			)}
			{copy.headChanged && <p className="text-meta">The agent changed the checkout in its copy.</p>}
		</>
	);
}

export function ReviewCopies({ files, open, current }: { files: NodeFiles | undefined; open?: (path: string) => void; current?: string }) {
	const [list, setList] = useState<FileReview[]>([]);
	const [error, setError] = useState("");
	const [message, setMessage] = useState("");
	const [discard, setDiscard] = useState<{ path: string; item: FileProposal }>();
	const [reset, setReset] = useState(false);
	const [refresh, setRefresh] = useState(0);
	const reload = () => setRefresh((n) => n + 1);
	// biome-ignore lint/correctness/useExhaustiveDependencies: explicit retry must fetch even on the same connection.
	useEffect(() => {
		setList([]);
		setDiscard(undefined);
		setReset(false);
		setError("");
		if (!files?.fileReview) return;
		let live = true;
		let pending = false;
		let again = false;
		const load = async () => {
			if (pending) {
				again = true;
				return;
			}
			pending = true;
			try {
				const result = await files.request("review.list", {});
				if (live && "documents" in result) {
					setList(result.documents);
					setError("");
				}
			} catch (e) {
				if (live) setError(errorText(e));
			} finally {
				pending = false;
				if (live && again) {
					again = false;
					void load();
				}
			}
		};
		void load();
		const stop = files.channel.onEvent((event) => {
			if (event.type === "review.changed") void load();
		});
		return () => {
			live = false;
			stop();
		};
	}, [files, refresh]);
	if (!files?.fileReview) return null;
	const proposals = list.flatMap(({ path, proposals }) =>
		proposals.filter((c) => c.state === "open" || c.issue).map((item) => ({ path, item })),
	);
	const remove = async () => {
		if (!discard) return;
		const { path, item } = discard;
		setDiscard(undefined);
		try {
			const latest = await files.request("review.list", { path });
			const copy = !("documents" in latest) && latest.proposals.find((p) => p.id === item.id);
			if (!copy || JSON.stringify(copy) !== JSON.stringify(item))
				throw new Error("The copy changed. Check its contents again before discarding.");
			const result = await files.request("review.set", { path, change: { kind: "discard", proposalId: item.id, remove: true } });
			setMessage(
				result.retainedTree ? "The folder could not be removed. The files remain in " + result.retainedTree : "Discarded the copy.",
			);
			reload();
		} catch (e) {
			setError(errorText(e));
		}
	};
	const startAgain = async () => {
		setReset(false);
		try {
			const result = await files.request("review.set", { path: current ?? "/", change: { kind: "reset" } });
			setMessage("The previous records are in " + result.backup);
			reload();
		} catch (e) {
			setError(errorText(e));
		}
	};
	if (!proposals.length && !error && !message) return null;
	return (
		<div className={current ? "px-4 py-2 text-meta" : "max-h-[40%] shrink-0 overflow-auto px-2 text-meta"} data-review-copies="">
			{message && (
				<p role="status" className="break-all text-muted">
					{sanitize(message)}
				</p>
			)}
			{error && (
				<div role="alert" className="break-words text-red">
					{sanitize(error)}
					<Button type="button" size="sm" variant="ghost" onClick={reload}>
						Try again
					</Button>
					{error.includes("Reset Review") && (
						<Button type="button" size="sm" variant="ghost" onClick={() => setReset(true)}>
							Reset Review
						</Button>
					)}
				</div>
			)}
			{proposals.length > 0 && (
				<details open={current ? true : undefined}>
					<summary className="cursor-pointer py-1 text-yellow">Review copies · {proposals.length}</summary>
					{proposals.map(({ path, item }) => (
						<div key={item.id} className="py-1">
							<p className="break-all font-medium">{sanitize(path)}</p>
							<p className="text-subtle">{sanitize(item.name || item.agentId)}</p>
							{item.issue && <p className="break-words text-yellow">{sanitize(item.issue)}</p>}
							<CopyDetails copy={item} />
							<p className="break-all text-subtle" dir="ltr">
								{sanitize(item.tree)}
							</p>
							<div className="flex flex-wrap">
								{open && (
									<Button size="sm" variant="ghost" onClick={() => open(path)}>
										Open file
									</Button>
								)}
								{open && (
									<Button size="sm" variant="ghost" onClick={() => open(item.copyPath)}>
										Open copy
									</Button>
								)}
								<Button size="sm" variant="ghost" onClick={() => void copyText(item.copyPath)}>
									Copy path
								</Button>
								<Button size="sm" variant="ghost" onClick={() => setDiscard({ path, item })}>
									Discard
								</Button>
							</div>
						</div>
					))}
				</details>
			)}
			{discard && (
				<ConfirmDialog
					title="Discard this Review copy?"
					confirmLabel="Discard"
					onConfirm={() => void remove()}
					onCancel={() => setDiscard(undefined)}
				>
					This removes the proposals for {sanitize(discard.path)} and all work in {sanitize(discard.item.tree)}. It cannot be undone.
					<div className="max-h-48 overflow-auto">
						<CopyDetails copy={discard.item} />
						{discard.item.otherFiles?.map((path) => (
							<span key={path} className="block break-all">
								{sanitize(path)}
							</span>
						))}
					</div>
				</ConfirmDialog>
			)}
			{reset && (
				<ConfirmDialog
					title="Reset Review on this node?"
					confirmLabel="Reset Review"
					onConfirm={() => void startAgain()}
					onCancel={() => setReset(false)}
				>
					The previous records will be backed up and the copies left on disk. Agents will edit the originals directly until you turn Review
					on again.
				</ConfirmDialog>
			)}
		</div>
	);
}
