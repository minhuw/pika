import { isDocumentPath } from "../document-text";
import type { NodeFiles } from "../files";
import {
	buildCodeSelectionChip,
	type CodeContextSelection,
	type CodeSelectionChip,
	prependSurfaceContext,
	type SurfaceContextChip,
} from "./surfaceContext";

type Agent = { agentId: string; sessionId?: string | undefined };

/** Resolve the switch on the node at the time of asking. A new thread does not have
 * its own agent id until Send, so keep the selection with its removable chip until then. */
export async function fileChip(files: NodeFiles | undefined, selection: CodeContextSelection, agent?: Agent): Promise<CodeSelectionChip> {
	const chip = buildCodeSelectionChip(selection);
	if (!files?.fileReview || !isDocumentPath(selection.path)) return chip;
	const path = selection.path;
	const mode = await files.request("review.list", { path });
	if ("documents" in mode || mode.mode !== "review") return chip;
	if (!agent) return { ...chip, label: chip.label + " · Review copy", prepareReview: selection };
	const list = await files.request("review.set", { path, change: { kind: "prepare", ...agent } });
	const copy = list.proposals.find(
		(c) => c.agentId === agent.agentId && (!agent.sessionId || !c.sessionId || c.sessionId === agent.sessionId),
	);
	if (!copy || copy.issue) throw new Error(copy?.issue || "The Review copy is not available.");
	const prepared = buildCodeSelectionChip({ ...selection, path: copy.copyPath });
	return { ...prepared, reviewOf: selection.path, reviewTree: copy.tree, label: prepared.label + " · Review copy" };
}

/** Resolve a live Markdown selection at Send, on the same node and for the agent shown at that press. */
export function liveFileChip(
	files: NodeFiles | undefined,
	selection: CodeContextSelection,
	agent: Agent | undefined,
	report: (error: unknown) => void,
): CodeSelectionChip {
	const chip: CodeSelectionChip = { ...buildCodeSelectionChip(selection), id: "code-selection" };
	if (!files?.fileReview || !isDocumentPath(selection.path)) return chip;
	chip.resolveForSend = async () => {
		try {
			return await fileChip(files, selection, agent);
		} catch (error) {
			report(error);
			throw error;
		}
	};
	return chip;
}

export interface DraftReview {
	chips: readonly SurfaceContextChip[];
	text: string;
}
export async function reviewMessage(files: NodeFiles | undefined, draft: DraftReview, agentId: string) {
	if (!files?.fileReview) throw new Error("Reconnect to the node before starting this Review.");
	const chips = await Promise.all(
		draft.chips.map((chip) =>
			chip.kind === "code-selection" && chip.prepareReview ? fileChip(files, chip.prepareReview, { agentId }) : chip,
		),
	);
	const copy = chips.find((c): c is CodeSelectionChip => c.kind === "code-selection" && !!c.reviewTree);
	return { message: prependSurfaceContext(draft.text, chips), cwd: copy?.reviewTree };
}
