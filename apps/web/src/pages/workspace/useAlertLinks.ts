import { type MutableRefObject, useEffect, useState } from "react";
import type { NavigateFunction } from "react-router";
import type { NodesClient, NodesSnapshot } from "../../nodes/client";
import { sanitize } from "../../nodes/contract";
import { saveSessionMajorMode } from "../../nodes/workspace/majorMode";
import { agentWorkspaceUrl, type WorkspaceShellStore, workspaceUrl } from "./store";

/** What an alert or a link speaks of: an agent's thread, or the page of a machine. */
interface Target {
	node: string;
	agentId?: string;
}

/**
 * Follows an alert to its thread, machine or Needs you row. The mark is taken out of the address, so the next
 * alert counts, too. A Needs you link stays pending until the sidebar and its item have both loaded.
 */
export function useAlertLinks({
	params,
	routeNodeId,
	routeTerminal,
	client,
	snapshot,
	shell,
	navigate,
	revealed,
	showAgent,
	keepArchived,
}: {
	params: URLSearchParams;
	routeNodeId: string | undefined;
	routeTerminal: string | undefined;
	client: NodesClient | null;
	snapshot: NodesSnapshot;
	shell: WorkspaceShellStore;
	navigate: NavigateFunction;
	revealed: MutableRefObject<string | undefined>;
	showAgent: (node: string, agentId: string) => void;
	/** Lets an archived chat stay open, which has no tab else. */
	keepArchived: (node: string, agentId: string) => void;
}) {
	const [target, setTarget] = useState<Target>();
	const [attentionLink, setAttentionLink] = useState<{ itemId: string; onReveal: () => void }>();
	const attentionId = params.get("attention");
	useEffect(() => {
		if (!attentionId) return;
		shell.closeClientSettings();
		shell.clearActionError();
		shell.setDomain("agents");
		shell.setLayout({ domain: "agents", majorMode: "agent", railOpen: true });
		setAttentionLink({ itemId: attentionId, onReveal: () => setAttentionLink(undefined) });
		const next = new URLSearchParams(params);
		next.delete("attention");
		navigate({ search: next.toString() }, { replace: true });
	}, [attentionId, navigate, params, shell]);

	const agentId = params.has("alert") && routeTerminal?.startsWith("agent:") ? routeTerminal.slice("agent:".length) : undefined;
	const machine = params.has("machine");
	useEffect(() => {
		if (!routeNodeId || (!machine && agentId === undefined)) return;
		shell.closeClientSettings();
		shell.clearActionError();
		shell.setDomain("agents");
		shell.setLayout({ domain: "agents", majorMode: "agent" });
		if (agentId === undefined) {
			shell.setMachineOverviewNodeId(routeNodeId);
			revealed.current = undefined;
		} else {
			shell.setMachineOverviewNodeId(null);
			// Else the mode that this chat was last used in comes back and hides its thread.
			saveSessionMajorMode(`${routeNodeId}:${agentId}`, "agent");
		}
		setTarget({ node: routeNodeId, ...(agentId !== undefined ? { agentId } : {}) });
		navigate(agentId === undefined ? workspaceUrl(routeNodeId) : agentWorkspaceUrl(routeNodeId, agentId), { replace: true });
	}, [agentId, machine, navigate, revealed, routeNodeId, shell]);

	const view = target && snapshot.nodes.find((item) => item.info.id === target.node);
	const removed = target !== undefined && !view && snapshot.nodesListed === true;
	const listed = view?.link.kind === "ready" && view.agentsListed === true;
	useEffect(() => {
		if (!target) return;
		if (removed) {
			setTarget(undefined);
			shell.setMachineOverviewNodeId(null);
			shell.setActionError("This machine is no longer there.");
			navigate("/workspace", { replace: true });
			return;
		}
		// A machine that is offline is not gone. The app says so itself, and the chat opens when it is back.
		if (!client || !listed) return;
		const { node, agentId } = target;
		if (agentId === undefined) {
			setTarget(undefined);
			return;
		}
		let left = false;
		client.findAgent(node, agentId).then(
			(found) => {
				if (left) return;
				setTarget(undefined);
				if (found) {
					if (found.archived) keepArchived(node, agentId);
					showAgent(node, agentId);
					return;
				}
				revealed.current = undefined;
				shell.setMachineOverviewNodeId(node);
				const name = client.getSnapshot().nodes.find((item) => item.info.id === node)?.info.name ?? "its machine";
				shell.setActionError(`This chat is no longer on ${sanitize(name)}.`);
				navigate(workspaceUrl(node), { replace: true });
			},
			(error: unknown) => {
				if (left) return;
				// The connection went meanwhile: the target stays and is looked for again once the machine is back.
				console.warn("pika: the chat of an alert could not be looked up", error);
			},
		);
		return () => {
			left = true;
		};
	}, [target, removed, listed, client, keepArchived, navigate, revealed, shell, showAgent]);

	// The owner went elsewhere before the machine was back.
	const elsewhere =
		target && (routeNodeId !== target.node || (target.agentId !== undefined && routeTerminal !== `agent:${target.agentId}`));
	const marked = machine || agentId !== undefined;
	useEffect(() => {
		if (elsewhere && !marked && !removed) setTarget(undefined);
	}, [elsewhere, marked, removed]);

	return attentionLink;
}
