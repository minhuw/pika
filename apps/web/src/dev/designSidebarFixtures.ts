/** A long agent list for `/__design?rail=many`: 60 sessions, three nodes, several projects, long names in two scripts. */
import type { NodeView } from "../nodes/client";
import type { AgentInfo, Checkout } from "../nodes/contract";
import type { RailAgent } from "../nodes/workspace/AgentRail";
import { placeKey, type RailNode, railNode } from "../nodes/workspace/places";

const NODES = [
	{ id: "many-mac", name: "minhu-macbook-pro", projects: ["pika", "carrel-vscode-fork-with-a-long-name"] },
	{ id: "many-gpu", name: "gpu-dev-01.cn-east", projects: ["pika", "训练数据清洗与评测流水线"] },
	{ id: "many-pi", name: "studio", projects: ["pi-extensions"] },
] as const;

const NAMES = [
	"Unify the rail of icons and the sidebar into one column with words",
	"修复长文档合并时光标跳动的问题并补上回归测试",
	"visual-regression-audit",
	"把 agent 的修改逐条显示在原文旁边",
	"Rebase upstream 1.149",
	"日志压缩",
	"Investigate why the relay reconnects every 30 seconds on flaky hotel Wi-Fi",
	"文档 design tokens 与 Tailwind v4 的对照表",
] as const;

const STATES: readonly AgentInfo["runState"][] = ["idle", "running", "hibernated", "idle", "waiting_approval", "hibernated"];

export interface ManyAgents {
	nodes: readonly NodeView[];
	agents: readonly RailAgent[];
	railNodes: ReadonlyMap<string, RailNode>;
}

export function buildManyAgents(like: NodeView, agentLike: AgentInfo, count = 60): ManyAgents {
	const railNodes = new Map<string, RailNode>();
	const agents: RailAgent[] = [];
	const nodes = NODES.map((spec, nodeIndex): NodeView => {
		const checkouts = spec.projects.map((project): Checkout => {
			const path = `/Users/minhuw/Code/${project}`;
			return {
				id: `${spec.id}-${project}`,
				project,
				name: project,
				path,
				kind: "git",
				repository: project,
				source: "configured",
				settings: {},
				worktrees: [
					{ path, branch: "main", head: "8fe08da", isMain: true, prunable: false, locked: false, detached: false },
					{
						path: `${path}.sidebar`,
						branch: "minhuw/docs-sidebar",
						head: "3bf4a7f",
						isMain: false,
						prunable: false,
						locked: false,
						detached: false,
					},
				],
			};
		});
		railNodes.set(spec.id, railNode(spec.id, checkouts, { keyOf: (item) => `repo:${item.repository}`, rows: new Map() }));
		const own = Array.from({ length: count }, (_, index) => index)
			.filter((index) => index % NODES.length === nodeIndex)
			.map((index): AgentInfo => {
				const checkout = checkouts[Math.floor(index / NODES.length) % checkouts.length]!;
				const worktree = checkout.worktrees![index % 2]!;
				const runState = STATES[index % STATES.length]!;
				return {
					...agentLike,
					agentId: `many-${index}`,
					sessionId: `sess-many-${index}`,
					rootSessionId: `sess-many-${index}`,
					name: `${NAMES[index % NAMES.length]}${index < NAMES.length ? "" : ` ${index}`}`,
					cwd: worktree.path,
					checkoutId: checkout.id,
					worktreePath: worktree.path,
					runState,
					pinned: false,
					pendingRequests:
						runState === "waiting_approval"
							? agentLike.pendingRequests.map((request) => ({ ...request, createdAt: request.createdAt - index * 3 * 3_600_000 }))
							: [],
					updatedAt: (agentLike.updatedAt ?? 0) - index * 420_000,
				};
			});
		const node: NodeView = { ...like, info: { ...like.info, id: spec.id, name: spec.name }, agents: own, checkouts };
		for (const agent of own) {
			agents.push({
				key: `${spec.id}\nagent:${agent.agentId}`,
				node,
				agent,
				place: placeKey(agent.checkoutId!, agent.worktreePath!),
				where: `main · ${agent.cwd}`,
			});
		}
		return node;
	});
	return { nodes, agents, railNodes };
}
