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

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function asArray(value: unknown): Record<string, unknown>[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is Record<string, unknown> => asRecord(item) !== undefined);
}

function strOf(obj: Record<string, unknown>, ...keys: string[]): string {
	for (const key of keys) {
		const value = obj[key];
		if (typeof value === "string" && value.trim()) return sanitize(value.trim());
	}
	return "";
}

function numOf(obj: Record<string, unknown>, ...keys: string[]): number | undefined {
	for (const key of keys) {
		const value = obj[key];
		if (typeof value === "number" && Number.isFinite(value)) return value;
	}
	return undefined;
}

export function isRunningStatus(status: string): boolean {
	const lower = status.toLowerCase();
	return (
		lower === "running" ||
		lower === "working" ||
		lower === "active" ||
		lower === "queued" ||
		lower === "waiting" ||
		lower === "waiting_input" ||
		lower === "waiting_approval" ||
		lower === "launching" ||
		lower === "deliberating" ||
		lower === "in_progress"
	);
}

/**
 * Normalizes subagent telemetry into a depth-first ordered list supporting arbitrary nesting depth
 * (via either `parentSubagentId`/`parentAgentId` links or nested `children` arrays).
 */
export function parseSubagentTree(telemetry: Record<string, unknown> | undefined): {
	nodes: SubagentTreeNode[];
	summaryCount?: number;
} {
	if (!telemetry) return { nodes: [] };
	const listCandidate = telemetry.agents ?? telemetry.nodes ?? telemetry.children ?? telemetry.items;
	if (!Array.isArray(listCandidate)) {
		const count = numOf(telemetry, "active", "running", "count", "total");
		return count !== undefined && count > 0 ? { nodes: [], summaryCount: count } : { nodes: [] };
	}

	const rawRecords: Array<{ rec: Record<string, unknown>; implicitParent?: string; implicitDepth?: number }> = [];
	const collect = (items: unknown[], implicitParent?: string, implicitDepth = 0) => {
		for (const item of items) {
			const rec = asRecord(item);
			if (!rec) continue;
			const id = strOf(rec, "subagentId", "agentId", "id", "sessionId");
			rawRecords.push({
				rec,
				...(implicitParent ? { implicitParent } : {}),
				implicitDepth,
			});
			const nested = rec.children ?? rec.subagents;
			if (Array.isArray(nested) && nested.length > 0) {
				collect(nested, id || implicitParent, implicitDepth + 1);
			}
		}
	};
	collect(listCandidate);

	const byId = new Map<string, SubagentTreeNode>();
	const orderedIds: string[] = [];
	for (let index = 0; index < rawRecords.length; index += 1) {
		const { rec, implicitParent, implicitDepth } = rawRecords[index]!;
		const subagentId = strOf(rec, "subagentId", "agentId", "id", "sessionId") || `sub-${index}`;
		const explicitParent = strOf(rec, "parentSubagentId", "parentAgentId", "parentId");
		const parentSubagentId = explicitParent || implicitParent || undefined;
		const agentType = strOf(rec, "agentType", "role", "type") || undefined;
		const description = strOf(rec, "description", "task", "summary") || undefined;
		const label = strOf(rec, "name", "description", "agentType", "role") || subagentId;
		const status = strOf(rec, "status", "state", "runState") || "running";
		const model = strOf(rec, "model") || undefined;
		const sessionId = strOf(rec, "sessionId", "childSessionId") || undefined;
		const activeTool = strOf(rec, "activeTool", "currentTool", "tool") || undefined;
		const output = strOf(rec, "output", "lastOutput", "result", "error") || undefined;
		const councilId = strOf(rec, "councilId") || undefined;
		const explicitDepth = numOf(rec, "depth");

		if (!byId.has(subagentId)) orderedIds.push(subagentId);
		byId.set(subagentId, {
			subagentId,
			...(parentSubagentId && parentSubagentId !== subagentId ? { parentSubagentId } : {}),
			depth: explicitDepth ?? implicitDepth ?? 0,
			label,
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
	}

	// Build parent -> child adjacency for depth-first traversal at arbitrary depth.
	const childrenOf = new Map<string, string[]>();
	const roots: string[] = [];
	for (const id of orderedIds) {
		const node = byId.get(id)!;
		if (node.parentSubagentId && byId.has(node.parentSubagentId)) {
			const bucket = childrenOf.get(node.parentSubagentId);
			if (bucket) bucket.push(id);
			else childrenOf.set(node.parentSubagentId, [id]);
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
		for (const childId of childrenOf.get(id) ?? []) {
			walk(childId, depth + 1);
		}
	};
	for (const rootId of roots) walk(rootId, 0);
	for (const id of orderedIds) {
		if (!visited.has(id)) walk(id, 0);
	}

	return { nodes: result };
}

/** Normalizes Herder runs and their read-only steps from `AgentThreadState.herderRuns`. */
export function parseHerderRuns(
	herderRuns: Readonly<Record<string, Record<string, unknown>>> | undefined,
): HerderRunDescendant[] {
	if (!herderRuns) return [];
	return Object.entries(herderRuns).map(([rawRunId, payload]) => {
		const runId = sanitize(rawRunId);
		const title = strOf(payload, "title", "goal", "phase") || runId;
		const status = strOf(payload, "status", "state") || "running";
		const completedSteps = numOf(payload, "completedSteps", "completed");
		const totalSteps = numOf(payload, "totalSteps", "total");
		const launchActive =
			payload.launchActive === true ||
			payload.launching === true ||
			status.toLowerCase() === "launching" ||
			strOf(payload, "phase").toLowerCase() === "launch";
		const rawSteps = asArray(payload.steps ?? payload.nodes ?? payload.tasks);
		const steps: HerderStepDescendant[] = rawSteps.map((step, index) => {
			const stepId = strOf(step, "stepId", "id", "name") || `${runId}:step-${index + 1}`;
			const stepLabel = strOf(step, "title", "label", "name", "role") || stepId;
			const stepRole = strOf(step, "role", "kind") || undefined;
			const stepStatus = strOf(step, "status", "state") || "pending";
			const attempt = numOf(step, "attempt", "attempts");
			const sessionId = strOf(step, "sessionId", "childSessionId") || undefined;
			const summary = strOf(step, "summary", "output", "error") || undefined;
			return {
				runId,
				stepId,
				label: stepLabel,
				...(stepRole ? { role: stepRole } : {}),
				status: stepStatus,
				running: isRunningStatus(stepStatus),
				...(attempt !== undefined ? { attempt } : {}),
				...(sessionId ? { sessionId } : {}),
				...(summary ? { summary } : {}),
			};
		});
		return {
			runId,
			title,
			status,
			running: isRunningStatus(status) || steps.some((step) => step.running),
			launchActive,
			...(completedSteps !== undefined ? { completedSteps } : {}),
			...(totalSteps !== undefined ? { totalSteps } : {}),
			steps,
		};
	});
}

/** Normalizes Council deliberations and their read-only advisors from `AgentThreadState.councils`. */
export function parseCouncils(
	councils: Readonly<Record<string, Record<string, unknown>>> | undefined,
): CouncilDeliberationDescendant[] {
	if (!councils) return [];
	return Object.entries(councils).map(([rawCouncilId, payload]) => {
		const councilId = sanitize(rawCouncilId);
		const title = strOf(payload, "title", "topic", "question", "name") || `Council ${councilId}`;
		const status = strOf(payload, "status", "state") || "running";
		const phase = strOf(payload, "phase", "stage") || undefined;
		const rawAdvisors = asArray(payload.advisors ?? payload.members ?? payload.agents ?? payload.participants);
		const advisors: CouncilAdvisorDescendant[] = rawAdvisors.map((advisor, index) => {
			const advisorId = strOf(advisor, "advisorId", "agentId", "id", "name") || `${councilId}:advisor-${index + 1}`;
			const label = strOf(advisor, "name", "label", "role", "model") || advisorId;
			const role = strOf(advisor, "role", "persona", "agentType") || undefined;
			const model = strOf(advisor, "model") || undefined;
			const advisorStatus = strOf(advisor, "status", "state") || status;
			const sessionId = strOf(advisor, "sessionId", "childSessionId") || undefined;
			const summary = strOf(advisor, "summary", "position", "output") || undefined;
			return {
				councilId,
				advisorId,
				label,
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
			title,
			status,
			running: isRunningStatus(status) || advisors.some((advisor) => advisor.running),
			...(phase ? { phase } : {}),
			advisors,
		};
	});
}
