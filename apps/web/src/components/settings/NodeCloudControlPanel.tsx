/**
 * Per-node Cloud Bot control panel (`RFC-015` Phase 4).
 *
 * Strictly wired to owner E2E `node.cloud_control_status` and `node.cloud_control_set`
 * (mode ceiling ONLY: `"off" | "propose-only" | "full"`, zero Node IAM policy UI).
 * Write failures ALWAYS surface loudly and never fake local state or success feedback.
 */
import { useEffect, useRef, useState } from "react";
import type { NodesClient } from "../../nodes/client";
import {
	isNodeCloudControlMode,
	type ClientRole,
	type NodeCloudControlMode,
	type NodeCloudControlStatusResult,
} from "../../nodes/contract";
import { errorMessage } from "../../nodes/workspace/threadCanvasHooks";
import { Row } from "../ui/section";
import { SegmentedControl } from "../ui/segmented-control";

export interface NodeCloudControlPanelProps {
	nodeId: string;
	nodeName: string;
	client: NodesClient;
	clientRole?: ClientRole;
	onFeedback?: (message: string) => void;
	cloudCapable: boolean;
}

const MODE_LABELS: Readonly<Record<NodeCloudControlMode, string>> = {
	off: "Off",
	"propose-only": "Propose only",
	full: "Full",
};

export function NodeCloudControlPanel({
	nodeId,
	nodeName,
	client,
	clientRole,
	onFeedback,
	cloudCapable,
}: NodeCloudControlPanelProps) {
	const [status, setStatus] = useState<NodeCloudControlStatusResult | undefined>(undefined);
	const [loaded, setLoaded] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const activeNodeRef = useRef(nodeId);
	activeNodeRef.current = nodeId;
	const mountedRef = useRef(true);

	const isAdmin = clientRole === "admin";

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		let cancelled = false;
		setStatus(undefined);
		setLoaded(false);
		setError(null);
		setBusy(false);
		void client
			.nodeCloudControlStatus(nodeId)
			.then((next) => {
				if (!cancelled) setStatus(next);
			})
			.catch((cause) => {
				if (!cancelled) setError(errorMessage(cause));
			})
			.finally(() => {
				if (!cancelled) setLoaded(true);
			});
		return () => {
			cancelled = true;
		};
	}, [client, nodeId]);

	const changeMode = (mode: NodeCloudControlMode) => {
		if (!isAdmin || busy) return;
		const targetNodeId = nodeId;
		setBusy(true);
		setError(null);
		void client
			.nodeCloudControlSet(targetNodeId, { mode })
			.then((next) => {
				if (!mountedRef.current || activeNodeRef.current !== targetNodeId) return;
				if (!next || !isNodeCloudControlMode(next.mode)) {
					throw new Error("Node returned an invalid Cloud control response.");
				}
				setStatus(next);
				onFeedback?.(`Updated Cloud control on ${nodeName} to ${MODE_LABELS[next.mode]}.`);
			})
			.catch((cause) => {
				if (!mountedRef.current || activeNodeRef.current !== targetNodeId) return;
				setError(errorMessage(cause));
			})
			.finally(() => {
				if (mountedRef.current && activeNodeRef.current === targetNodeId) {
					setBusy(false);
				}
			});
	};

	return (
		<div className="space-y-3 py-1" data-node-cloud-control={nodeId}>
			{error && (
				<p role="alert" className="rounded-xs bg-red-soft px-2.5 py-1.5 text-meta text-red">
					{error}
				</p>
			)}

			{!loaded ? (
				<p className="text-meta text-muted">Loading Cloud control status…</p>
			) : status ? (
				<>
					<Row
						title="Cloud Bot control"
						description="Cloud Bots may assign agents on this node at this ceiling. Propose only keeps writes in isolated worktrees and scratch."
						right={
							<SegmentedControl
								label="Cloud Bot control mode"
								value={status.mode}
								options={[
									["off", "Off"],
									["propose-only", "Propose only"],
									["full", "Full"],
								]}
								onChange={(value) => changeMode(value)}
							/>
						}
					/>
					{!isAdmin && <p className="text-meta text-subtle">Admin access is required to change Cloud control.</p>}
					{busy && <p className="text-meta text-muted">Saving…</p>}
				</>
			) : (
				<p className="text-meta text-muted" data-cloud-control-unavailable="">
					This node does not report Cloud control yet. Cloud Bot control (Assign, Take over) needs pika-node 0.11.0 with the cloud_agent_v1 capability.
					{cloudCapable ? "" : " Human sessions keep working."}
				</p>
			)}
		</div>
	);
}
