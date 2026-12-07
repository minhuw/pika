import { sanitize } from "../contract";

export interface SubagentTreeNode {
	subagentId: string;
	parentSubagentId?: string;
	depth: number;
	label: string;
	agentType?: string;
	description?: string;
	status: string;
	running: boolean;
	model?: string;
	sessionId?: string;
	activeTool?: string;
	output?: string;
	councilId?: string;
}

export interface HerderStepDescendant {
	runId: string;
	stepId: string;
	label: string;
	role?: string;
	status: string;
	running: boolean;
	attempt?: number;
	sessionId?: string;
	summary?: string;
}

export interface HerderRunDescendant {
	runId: string;
	title: string;
	status: string;
	running: boolean;
	launchActive: boolean;
	completedSteps?: number;
	totalSteps?: number;
	steps: HerderStepDescendant[];
}

export interface CouncilAdvisorDescendant {
	councilId: string;
	advisorId: string;
	label: string;
	role?: string;
	model?: string;
	status: string;
	running: boolean;
	sessionId?: string;
	summary?: string;
}

export interface CouncilDeliberationDescendant {
	councilId: string;
	title: string;
	status: string;
	running: boolean;
	phase?: string;
	advisors: CouncilAdvisorDescendant[];
}

export type DescendantSelection =
	| { kind: "subagent"; node: SubagentTreeNode }
	| { kind: "herder_run"; run: HerderRunDescendant }
	| { kind: "herder_step"; run: HerderRunDescendant; step: HerderStepDescendant }
	| { kind: "council"; council: CouncilDeliberationDescendant }
	| { kind: "council_advisor"; council: CouncilDeliberationDescendant; advisor: CouncilAdvisorDescendant };

const RUNNING_STATUSES = new Set([
	"running",
	"working",
	"active",
	"queued",
	"waiting",
	"waiting_input",
	"waiting_approval",
	"launching",
	"deliberating",
	"in_progress",
]);

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
	v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const asArray = (v: unknown): Record<string, unknown>[] =>
	Array.isArray(v) ? v.filter((i): i is Record<string, unknown> => asRecord(i) !== undefined) : [];

function strOf(obj: Record<string, unknown>, ...keys: string[]): string {
	for (const k of keys) {
		const v = obj[k];
		if (typeof v === "string" && v.trim()) return sanitize(v.trim());
	}
	return "";
}

function numOf(obj: Record<string, unknown>, ...keys: string[]): number | undefined {
	for (const k of keys) {
		const v = obj[k];
		if (typeof v === "number" && Number.isFinite(v)) return v;
	}
	return undefined;
}

export const isRunningStatus = (status: string): boolean => RUNNING_STATUSES.has(status.toLowerCase());

/** Normalizes subagent telemetry into a depth-first ordered list supporting arbitrary nesting depth. */
export function parseSubagentTree(telemetry: Record<string, unknown> | undefined): { nodes: SubagentTreeNode[]; summaryCount?: number } {
	if (!telemetry) return { nodes: [] };
	const listCandidate = telemetry.agents ?? telemetry.nodes ?? telemetry.children ?? telemetry.items;
	if (!Array.isArray(listCandidate)) {
		const count = numOf(telemetry, "active", "running", "count", "total");
		return count !== undefined && count > 0 ? { nodes: [], summaryCount: count } : { nodes: [] };
	}

	const rawRecords: Array<{ rec: Record<string, unknown>; implicitParent?: string; implicitDepth: number }> = [];
	const collect = (items: unknown[], implicitParent?: string, implicitDepth = 0) => {
		for (const item of items) {
			const rec = asRecord(item);
			if (!rec) continue;
			const id = strOf(rec, "subagentId", "agentId", "id", "sessionId");
			rawRecords.push({ rec, ...(implicitParent ? { implicitParent } : {}), implicitDepth });
			const nested = rec.children ?? rec.subagents;
			if (Array.isArray(nested) && nested.length > 0) collect(nested, id || implicitParent, implicitDepth + 1);
		}
	};
	collect(listCandidate);

	const byId = new Map<string, SubagentTreeNode>();
	const orderedIds: string[] = [];
	rawRecords.forEach(({ rec, implicitParent, implicitDepth }, index) => {
		const subagentId = strOf(rec, "subagentId", "agentId", "id", "sessionId") || `sub-${index}`;
		const parentSubagentId = strOf(rec, "parentSubagentId", "parentAgentId", "parentId") || implicitParent || undefined;
		const agentType = strOf(rec, "agentType", "role", "type") || undefined;
		const description = strOf(rec, "description", "task", "summary") || undefined;
		const status = strOf(rec, "status", "state", "runState") || "running";
		const model = strOf(rec, "model") || undefined;
		const sessionId = strOf(rec, "sessionId", "childSessionId") || undefined;
		const activeTool = strOf(rec, "activeTool", "currentTool", "tool") || undefined;
		const output = strOf(rec, "output", "lastOutput", "result", "error") || undefined;
		const councilId = strOf(rec, "councilId") || undefined;

		if (!byId.has(subagentId)) orderedIds.push(subagentId);
		byId.set(subagentId, {
			subagentId,
			...(parentSubagentId && parentSubagentId !== subagentId ? { parentSubagentId } : {}),
			depth: numOf(rec, "depth") ?? implicitDepth,
			label: strOf(rec, "name", "description", "agentType", "role") || subagentId,
			...(agentType ? { agentType } : {}),
			...(description ? { description } : {}),
			status,
			running: isRunningStatus(status),
			...(model ? { model } : {}),
			...(sessionId ? { sessionId } : {}),
			...(activeTool ? { activeTool } : {}),
			...(output ? { output } : {}),
			...(councilId ? { councilId } : {}),
		});
	});

	const childrenOf = new Map<string, string[]>();
	const roots: string[] = [];
	for (const id of orderedIds) {
		const pid = byId.get(id)!.parentSubagentId;
		if (pid && byId.has(pid)) {
			const bucket = childrenOf.get(pid);
			if (bucket) bucket.push(id);
			else childrenOf.set(pid, [id]);
		} else {
			roots.push(id);
		}
	}

	const result: SubagentTreeNode[] = [];
	const visited = new Set<string>();
	const walk = (id: string, depth: number) => {
		if (visited.has(id)) return;
		visited.add(id);
		const node = byId.get(id);
		if (!node) return;
		result.push({ ...node, depth: Math.max(depth, node.depth) });
		for (const childId of childrenOf.get(id) ?? []) walk(childId, depth + 1);
	};
	for (const rootId of roots) walk(rootId, 0);
	for (const id of orderedIds) if (!visited.has(id)) walk(id, 0);
	return { nodes: result };
}

export function parseHerderRuns(herderRuns: Readonly<Record<string, Record<string, unknown>>> | undefined): HerderRunDescendant[] {
	if (!herderRuns) return [];
	return Object.entries(herderRuns).map(([rawRunId, payload]) => {
		const runId = sanitize(rawRunId);
		const status = strOf(payload, "status", "state") || "running";
		const completedSteps = numOf(payload, "completedSteps", "completed");
		const totalSteps = numOf(payload, "totalSteps", "total");
		const steps: HerderStepDescendant[] = asArray(payload.steps ?? payload.nodes ?? payload.tasks).map((step, i) => {
			const stepId = strOf(step, "stepId", "id", "name") || `${runId}:step-${i + 1}`;
			const role = strOf(step, "role", "kind") || undefined;
			const stepStatus = strOf(step, "status", "state") || "pending";
			const attempt = numOf(step, "attempt", "attempts");
			const sessionId = strOf(step, "sessionId", "childSessionId") || undefined;
			const summary = strOf(step, "summary", "output", "error") || undefined;
			return {
				runId,
				stepId,
				label: strOf(step, "title", "label", "name", "role") || stepId,
				...(role ? { role } : {}),
				status: stepStatus,
				running: isRunningStatus(stepStatus),
				...(attempt !== undefined ? { attempt } : {}),
				...(sessionId ? { sessionId } : {}),
				...(summary ? { summary } : {}),
			};
		});
		return {
			runId,
			title: strOf(payload, "title", "goal", "phase") || runId,
			status,
			running: isRunningStatus(status) || steps.some((s) => s.running),
			launchActive: payload.launchActive === true || payload.launching === true || status.toLowerCase() === "launching" || strOf(payload, "phase").toLowerCase() === "launch",
			...(completedSteps !== undefined ? { completedSteps } : {}),
			...(totalSteps !== undefined ? { totalSteps } : {}),
			steps,
		};
	});
}

export function parseCouncils(councils: Readonly<Record<string, Record<string, unknown>>> | undefined): CouncilDeliberationDescendant[] {
	if (!councils) return [];
	return Object.entries(councils).map(([rawCouncilId, payload]) => {
		const councilId = sanitize(rawCouncilId);
		const status = strOf(payload, "status", "state") || "running";
		const phase = strOf(payload, "phase", "stage") || undefined;
		const advisors: CouncilAdvisorDescendant[] = asArray(payload.advisors ?? payload.members ?? payload.agents ?? payload.participants).map((advisor, i) => {
			const advisorId = strOf(advisor, "advisorId", "agentId", "id", "name") || `${councilId}:advisor-${i + 1}`;
			const role = strOf(advisor, "role", "persona", "agentType") || undefined;
			const model = strOf(advisor, "model") || undefined;
			const advisorStatus = strOf(advisor, "status", "state") || status;
			const sessionId = strOf(advisor, "sessionId", "childSessionId") || undefined;
			const summary = strOf(advisor, "summary", "position", "output") || undefined;
			return {
				councilId,
				advisorId,
				label: strOf(advisor, "name", "label", "role", "model") || advisorId,
				...(role ? { role } : {}),
				...(model ? { model } : {}),
				status: advisorStatus,
				running: isRunningStatus(advisorStatus),
				...(sessionId ? { sessionId } : {}),
				...(summary ? { summary } : {}),
			};
		});
		return {
			councilId,
			title: strOf(payload, "title", "topic", "question", "name") || `Council ${councilId}`,
			status,
			running: isRunningStatus(status) || advisors.some((a) => a.running),
			...(phase ? { phase } : {}),
			advisors,
		};
	});
}
