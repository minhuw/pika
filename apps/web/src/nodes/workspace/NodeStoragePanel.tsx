/**
 * Fleet → Node → Storage panel (RFC-017 §4.6).
 *
 * Read-only preview first: `node.gc_scan` only lists candidates; deletion happens through
 * `node.gc_run` with opaque candidate ids. Clean stale items may be bulk-cleaned; dirty
 * stale items require a single-item destructive confirmation; protected items never
 * carry a delete action. Switching nodes resets all state through a generation guard.
 */
import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GC_LIMITS } from "@pika/protocol";
import { uiIcon } from "../../components/icons";
import {
	Button,
	Callout,
	Checkbox,
	ConfirmDialog,
	Disclosure,
	MetaLine,
	RowList,
	Section,
	SegmentedControl,
	StatusLabel,
	useToast,
} from "../../components/ui";
import { homePath, type NodesClient } from "../client";
import {
	type GcCandidate,
	type NodeGcRunResult,
	type NodeGcScanResult,
	sanitize,
} from "../contract";
import { formatBytes } from "./MachineCanvas";
import { shortAgo } from "./inbox";

type StorageFilter = "clean" | "review" | "protected";

function kindLabel(item: GcCandidate): string {
	switch (item.kind) {
		case "worktree":
			return item.purpose === "cloud" ? "Worktree · Cloud" : item.purpose === "user" ? "Worktree · User" : "Worktree";
		case "agent_scratch":
			return "Scratch";
		case "agent_tmp":
			return "Temp";
		case "upload":
			return "Uploads";
		case "tectonic_cache":
			return "Tectonic";
		case "lsp_cache":
			return "LSP cache";
		case "runtime_release":
			return "Runtime release";
		case "orphan_log":
			return "Log";
	}
}

function sizeLabel(bytes: number | null): string {
	return bytes === null ? "—" : formatBytes(bytes);
}

function gitRiskLabels(item: GcCandidate): string[] {
	const git = item.git;
	if (!git) return [];
	const risks: string[] = [];
	if (git.dirty) risks.push("Dirty");
	if (git.untracked) risks.push("Untracked");
	if (git.ignored) risks.push("Ignored files");
	if (git.unpushed) risks.push("Unpushed");
	return risks;
}

function protectedReasonLabel(item: GcCandidate): string {
	switch (item.reason) {
		case "session":
			return "Active session";
		case "controller":
			return item.owner?.botId ? "Bot in control" : "Agent controller";
		case "process":
			return "Process running";
		case "recent":
			return "Recent";
		case "unverified":
			return "Unverified";
		case "git_unknown":
			return "Git state unknown";
		case "locked":
			return "Removal in progress";
		case "recovery":
			return "Needs recovery";
		default:
			return "Protected";
	}
}

function ownerLabel(item: GcCandidate): string | undefined {
	if (item.owner?.botId) return "Bot";
	if (item.owner?.agentId) return "Agent";
	return undefined;
}

function skippedSummary(result: NodeGcRunResult): string | undefined {
	const skipped = result.results.filter((entry) => entry.status !== "removed" && entry.status !== "already_gone");
	if (skipped.length === 0) return undefined;
	if (skipped.some((entry) => entry.status === "protected")) return "Some items are now in use and were kept.";
	if (skipped.some((entry) => entry.status === "needs_force")) return "Some items need review before they can be removed.";
	return "Some items could not be removed.";
}

export interface NodeStoragePanelProps {
	nodeId: string;
	nodeName: string;
	capability: boolean;
	online: boolean;
	client: NodesClient | null;
	home: string;
}

export function NodeStoragePanel({ nodeId, nodeName, capability, online, client, home }: NodeStoragePanelProps) {
	const toast = useToast();
	const [scan, setScan] = useState<NodeGcScanResult | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [filter, setFilter] = useState<StorageFilter>("clean");
	const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
	const [confirmBulk, setConfirmBulk] = useState(false);
	const [discardTarget, setDiscardTarget] = useState<GcCandidate | null>(null);
	const [running, setRunning] = useState(false);
	const [pageCursors, setPageCursors] = useState<Array<string | undefined>>([undefined]);
	const scanGenRef = useRef(0);
	const runGenRef = useRef(0);

	const eligible = Boolean(client && online && capability);

	// Reset every piece of scan state when the targeted machine changes. In-flight
	// scan replies and run cleanups from the previous node are dropped by their own
	// generation guards below.
	useEffect(() => {
		scanGenRef.current += 1;
		runGenRef.current += 1;
		setScan(null);
		setPageCursors([undefined]);
		setError(null);
		setLoading(false);
		setSelected(new Set());
		setConfirmBulk(false);
		setDiscardTarget(null);
		setRunning(false);
		setFilter("clean");
		return () => {
			scanGenRef.current += 1;
			runGenRef.current += 1;
		};
	}, [nodeId]);

	// Fetch exactly one page; `cursor` is omitted for a fresh page-one scan.
	const fetchPage = useCallback(
		async (cursor: string | undefined) => {
			if (!client || !online || !capability) return null;
			const generation = ++scanGenRef.current;
			setLoading(true);
			setError(null);
			try {
				const page = await client.gcScan(
					nodeId,
					cursor ? { cursor, limit: GC_LIMITS.maxScanLimit } : { limit: GC_LIMITS.maxScanLimit },
				);
				if (scanGenRef.current !== generation) return null;
				setScan(page);
				setSelected(new Set());
				setConfirmBulk(false);
				setDiscardTarget(null);
				return page;
			} catch (cause) {
				if (scanGenRef.current !== generation) return null;
				setError(cause instanceof Error ? cause.message : String(cause));
				return null;
			} finally {
				if (scanGenRef.current === generation) setLoading(false);
			}
		},
		[capability, client, nodeId, online],
	);

	const runScan = useCallback(async () => {
		const page = await fetchPage(undefined);
		if (page) setPageCursors([undefined]);
	}, [fetchPage]);

	const goNextPage = useCallback(async () => {
		const cursor = scan?.nextCursor;
		if (!cursor || loading || running) return;
		const page = await fetchPage(cursor);
		if (page) setPageCursors((current) => [...current, cursor]);
	}, [fetchPage, loading, running, scan]);

	const goPreviousPage = useCallback(async () => {
		if (pageCursors.length <= 1 || loading || running) return;
		const cursor = pageCursors[pageCursors.length - 2];
		const page = await fetchPage(cursor);
		if (page) setPageCursors((current) => (current.length > 1 ? current.slice(0, -1) : current));
	}, [fetchPage, loading, pageCursors, running]);

	const cleanItems = useMemo(() => (scan?.items ?? []).filter((item) => item.state === "clean_stale"), [scan]);
	const reviewItems = useMemo(() => (scan?.items ?? []).filter((item) => item.state === "dirty_stale"), [scan]);
	const protectedItems = useMemo(() => (scan?.items ?? []).filter((item) => item.state === "active_protected"), [scan]);
	const visibleItems = filter === "clean" ? cleanItems : filter === "review" ? reviewItems : protectedItems;

	const selectedItems = useMemo(() => cleanItems.filter((item) => selected.has(item.candidateId)), [cleanItems, selected]);
	const selectedIds = useMemo(() => selectedItems.map((item) => item.candidateId), [selectedItems]);
	const selectedBytes = useMemo(() => selectedItems.reduce((sum, item) => sum + (item.bytes ?? 0), 0), [selectedItems]);
	const allSafeSelected = cleanItems.length > 0 && selectedItems.length === cleanItems.length;

	const finishRun = useCallback(
		(result: NodeGcRunResult) => {
			const removed = result.results.filter((entry) => entry.status === "removed" || entry.status === "already_gone");
			const reclaimed = result.results.reduce((sum, entry) => sum + (entry.reclaimedBytes ?? 0), 0);
			toast.show(
				removed.length > 0
					? `Removed ${removed.length} ${removed.length === 1 ? "item" : "items"} · ${formatBytes(reclaimed)} reclaimed`
					: "Nothing was removed.",
			);
			const skipped = skippedSummary(result);
			if (skipped) toast.show(skipped);
			setSelected(new Set());
			setConfirmBulk(false);
			setDiscardTarget(null);
		},
		[toast],
	);

	const runBulk = useCallback(async () => {
		if (!client || !online || !capability || selectedIds.length === 0 || running) return;
		const generation = ++runGenRef.current;
		setRunning(true);
		const collected: NodeGcRunResult["results"] = [];
		try {
			for (let offset = 0; offset < selectedIds.length; offset += GC_LIMITS.maxRunCandidates) {
				if (runGenRef.current !== generation) return;
				const batch = selectedIds.slice(offset, offset + GC_LIMITS.maxRunCandidates);
				const result = await client.gcRun(nodeId, { candidateIds: batch, forceDirty: false });
				if (runGenRef.current !== generation) return;
				collected.push(...result.results);
			}
			finishRun({ results: collected });
			await runScan();
		} catch (cause) {
			if (runGenRef.current !== generation) return;
			if (collected.length > 0) {
				finishRun({ results: collected });
				await runScan();
				if (runGenRef.current !== generation) return;
			}
			setConfirmBulk(false);
			toast.show(cause instanceof Error ? cause.message : String(cause));
		} finally {
			if (runGenRef.current === generation) setRunning(false);
		}
	}, [capability, client, finishRun, nodeId, online, runScan, running, selectedIds, toast]);

	const runDiscard = useCallback(async () => {
		if (!client || !online || !capability || !discardTarget || running) return;
		const generation = ++runGenRef.current;
		const targetId = discardTarget.candidateId;
		setRunning(true);
		try {
			const result = await client.gcRun(nodeId, { candidateIds: [targetId], forceDirty: true });
			if (runGenRef.current !== generation) return;
			finishRun(result);
			await runScan();
		} catch (cause) {
			if (runGenRef.current !== generation) return;
			setDiscardTarget(null);
			toast.show(cause instanceof Error ? cause.message : String(cause));
		} finally {
			if (runGenRef.current === generation) setRunning(false);
		}
	}, [capability, client, discardTarget, finishRun, nodeId, online, runScan, running, toast]);

	const toggleSelected = (candidateId: string, checked: boolean) => {
		setSelected((current) => {
			const next = new Set(current);
			if (checked) next.add(candidateId);
			else next.delete(candidateId);
			return next;
		});
	};

	const summary = scan?.summary;
	const pageNumber = pageCursors.length;
	const now = Date.now();

	return (
		<Section title="Storage" data-node-storage="" divider>
			{!online ? (
				<Callout tone="neutral" title="Node offline">
					Storage cleanup needs {nodeName} online. Reconnect the node, then scan again.
				</Callout>
			) : !capability ? (
				<Callout tone="neutral" title="Storage cleanup unavailable">
					This node does not offer storage cleanup. Update pika-node on {nodeName} to review reclaimable space here.
				</Callout>
			) : (
				<div className="space-y-3">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<MetaLine
							items={[
								<span key="clean" className="font-mono tabular-nums">
									Clean · {sizeLabel(summary?.cleanBytes ?? null)}
								</span>,
								<span key="review" className="tabular-nums">
									Needs review · {reviewItems.length}
								</span>,
								<span key="protected" className="tabular-nums">
									Protected · {protectedItems.length}
								</span>,
								scan?.asOfMs ? (
									<span key="asof" className="tabular-nums">
										Scanned {shortAgo(scan.asOfMs, now) === "now" ? "just now" : `${shortAgo(scan.asOfMs, now)} ago`}
									</span>
								) : null,
							]}
						/>
						<div className="flex shrink-0 items-center gap-1.5">
							<Button
								type="button"
								variant="outline"
								size="sm"
								disabled={loading || running}
								aria-busy={loading}
								onClick={() => void runScan()}
								data-node-storage-scan=""
							>
								<RefreshCw {...uiIcon(14)} />
								<span>{loading ? "Scanning…" : "Rescan"}</span>
							</Button>
							<Button
								type="button"
								variant="default"
								size="sm"
								disabled={selectedIds.length === 0 || running || loading}
								onClick={() => setConfirmBulk(true)}
								data-node-storage-clean=""
							>
								Clean selected
							</Button>
						</div>
					</div>

					{error && (
						<Callout tone="red" title="Scan failed">
							{error}
						</Callout>
					)}

					{!scan && !loading && !error && (
						<p className="text-ui text-muted">Scan this node to see reclaimable space. Scanning changes nothing.</p>
					)}

					{scan && (
						<>
							<div className="flex flex-wrap items-center justify-between gap-2">
								<SegmentedControl
									label="Storage filter"
									size="sm"
									value={filter}
									onChange={setFilter}
									options={[
										{ value: "clean", label: `Clean (${cleanItems.length})` },
										{ value: "review", label: `Needs review (${reviewItems.length})` },
										{ value: "protected", label: `Protected (${protectedItems.length})` },
									]}
								/>
								<div className="flex flex-wrap items-center gap-1.5">
									{filter === "clean" && cleanItems.length > 0 && (
										<Button
											type="button"
											variant="ghost"
											size="sm"
											disabled={running}
											onClick={() => setSelected(allSafeSelected ? new Set() : new Set(cleanItems.map((item) => item.candidateId)))}
											data-node-storage-select-all=""
										>
											{allSafeSelected ? "Clear selection" : "Select all safe"}
										</Button>
									)}
									{(pageNumber > 1 || scan.nextCursor) && (
										<div className="flex items-center gap-1.5">
											{pageNumber > 1 && (
												<Button
													type="button"
													variant="ghost"
													size="sm"
													disabled={loading || running}
													onClick={() => void goPreviousPage()}
													data-node-storage-prev=""
												>
													Previous
												</Button>
											)}
											<span className="text-meta text-subtle tabular-nums" data-node-storage-page={pageNumber}>
												Page {pageNumber}
											</span>
											{scan.nextCursor && (
												<Button
													type="button"
													variant="outline"
													size="sm"
													disabled={loading || running}
													onClick={() => void goNextPage()}
													data-node-storage-next=""
												>
													Next
												</Button>
											)}
										</div>
									)}
								</div>
							</div>

							{visibleItems.length === 0 ? (
								<div className="rounded-sm border border-line bg-raised px-4 py-3 text-meta text-muted" data-node-storage-empty="">
									{filter === "clean"
										? "Nothing clean to reclaim."
										: filter === "review"
											? "Nothing needs review."
											: "Nothing is protected right now."}
								</div>
							) : (
								<RowList as="ul" topBorder className="overflow-hidden rounded-sm border border-line bg-raised">
									{visibleItems.map((item) => {
										const risks = gitRiskLabels(item);
										const owner = ownerLabel(item);
										const isClean = item.state === "clean_stale";
										const isProtected = item.state === "active_protected";
										return (
											<li
												key={item.candidateId}
												className="flex items-center gap-3 px-3.5 py-2.5"
												data-node-storage-row={item.candidateId}
											>
												{isClean && (
													<Checkbox
														checked={selected.has(item.candidateId)}
														onCheckedChange={(checked) => toggleSelected(item.candidateId, checked === true)}
														aria-label={`Select ${kindLabel(item)} at ${sanitize(item.path)}`}
														data-node-storage-checkbox={item.candidateId}
													/>
												)}
												<span className="min-w-0 flex-1">
													<span className="flex flex-wrap items-center gap-2">
														<span className="text-ui font-medium text-ink">{kindLabel(item)}</span>
														{item.git?.branch && (
															<span className="max-w-[160px] truncate font-mono text-meta text-subtle">{sanitize(item.git.branch)}</span>
														)}
														{isProtected ? (
															<StatusLabel tone="neutral">{protectedReasonLabel(item)}</StatusLabel>
														) : risks.length > 0 ? (
															<StatusLabel tone="yellow">{risks.join(" · ")}</StatusLabel>
														) : isClean ? (
															<StatusLabel tone="green">Clean</StatusLabel>
														) : null}
													</span>
													<span className="mt-0.5 block truncate font-mono text-meta text-subtle tabular-nums">
														{homePath(sanitize(item.path), home)}
													</span>
													<span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-meta text-subtle">
														<span className="font-mono tabular-nums">{sizeLabel(item.bytes)}</span>
														{item.lastActivityMs && (
															<>
																<span aria-hidden="true">·</span>
																<span className="tabular-nums">
																	last active {shortAgo(item.lastActivityMs, now) === "now" ? "just now" : `${shortAgo(item.lastActivityMs, now)} ago`}
																</span>
															</>
														)}
														{owner && (
															<>
																<span aria-hidden="true">·</span>
																<span>{owner}</span>
															</>
														)}
													</span>
												</span>
												{item.state === "dirty_stale" && (
													<Button
														type="button"
														variant="destructive"
														size="sm"
														disabled={running || loading}
														onClick={() => setDiscardTarget(item)}
														data-node-storage-discard={item.candidateId}
													>
														Discard &amp; delete…
													</Button>
												)}
											</li>
										);
									})}
								</RowList>
							)}

							{protectedItems.length > 0 && filter !== "protected" && (
								<Disclosure label={`Protected / In use (${protectedItems.length})`} badge={<StatusLabel tone="neutral">Kept</StatusLabel>}>
									<p className="text-meta text-muted">
										These items stay on disk while an agent, a Bot, or a recent activity window still uses them.
									</p>
								</Disclosure>
							)}
						</>
					)}
				</div>
			)}

			{confirmBulk && eligible && (
				<ConfirmDialog
					title="Clean selected items?"
					label="node-storage-clean-selected"
					confirmLabel="Clean"
					busy={running}
					locked={running}
					onCancel={() => setConfirmBulk(false)}
					onConfirm={() => void runBulk()}
				>
					<p>
						Remove {selectedIds.length} {selectedIds.length === 1 ? "item" : "items"} and reclaim about{" "}
						<span className="font-mono tabular-nums">{formatBytes(selectedBytes)}</span>.
					</p>
					<p className="mt-2">Git branches, main checkouts, and active agents are not touched.</p>
				</ConfirmDialog>
			)}

			{discardTarget && eligible && (
				<ConfirmDialog
					title="Discard this item?"
					label="node-storage-discard"
					confirmLabel="Discard & delete"
					busy={running}
					locked={running}
					onCancel={() => setDiscardTarget(null)}
					onConfirm={() => void runDiscard()}
				>
					<p className="font-mono break-all tabular-nums">{homePath(sanitize(discardTarget.path), home)}</p>
					<p className="mt-2">
						{kindLabel(discardTarget)} · <span className="font-mono tabular-nums">{sizeLabel(discardTarget.bytes)}</span>
						{discardTarget.git?.branch && (
							<>
								{" "}
								· branch <span className="font-mono">{sanitize(discardTarget.git.branch)}</span>
							</>
						)}
					</p>
					<p className="mt-2">
						This permanently removes the local directory and its{" "}
						{gitRiskLabels(discardTarget).length > 0
							? `${gitRiskLabels(discardTarget).join(", ").toLowerCase()} work`
							: "uncommitted work"}
						. This cannot be undone.
					</p>
				</ConfirmDialog>
			)}
		</Section>
	);
}
