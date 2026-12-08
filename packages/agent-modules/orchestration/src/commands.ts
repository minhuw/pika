/**
 * commands.ts — Concise headless `/agents [list | status | model ...]` slash command.
 */
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { OrchestrationKernel } from "./kernel.ts";
import { loadRoles, readModelOverrides, resolveRole, setRoleModelOverride } from "./roles.ts";

const AGENTS_USAGE = [
	"Usage:",
	"  /agents [list]                       list available worker roles and model settings",
	"  /agents status                       show active and recent workers in this session",
	"  /agents model [role [model|reset]]   view or set per-role model overrides",
].join("\n");

export function registerAgentsCommand(pi: ExtensionAPI, kernel: OrchestrationKernel): void {
	pi.registerCommand("agents", {
		description: "Inspect worker roles, session worker status, and per-role model overrides: /agents [list | status | model ...]",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			pi.appendEntry("pi-extensions.command", { command: "agents", kind: "extension", extension: "orchestration" });
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const sub = (tokens[0] ?? "list").toLowerCase();
			const agentDir = getAgentDir();

			if (sub === "help") {
				ctx.ui.notify(AGENTS_USAGE, "info");
				return;
			}

			if (sub === "list") {
				const roles = loadRoles({ cwd: ctx.cwd, agentDir });
				const overrides = readModelOverrides(agentDir);
				const lines = [...roles.values()]
					.filter((r) => r.modelVisible)
					.sort((a, b) => a.name.localeCompare(b.name))
					.map((r) => {
						const effectiveModel = overrides[r.name] ?? r.model;
						const access = r.write ? "read-write" : "read-only";
						return `- ${r.name} (${access}, model=${effectiveModel}): ${r.description}`;
					});
				ctx.ui.notify(lines.length ? lines.join("\n") : "No worker roles found.", "info");
				return;
			}

			if (sub === "status") {
				const workers = kernel.runtime.listWorkers(ctx.sessionManager.getSessionId());
				if (workers.length === 0) {
					ctx.ui.notify("No workers have run in this session.", "info");
					return;
				}
				const lines = workers.map((w) => {
					const wt = w.worktree ? ` · worktree=${w.worktree.status}` : "";
					const tool = w.activeTool ? ` · tool=${w.activeTool}` : "";
					return `- ${w.id} [${w.status}] ${w.role} (${w.kind})${w.description ? `: ${w.description}` : ""}${tool}${wt}`;
				});
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			if (sub === "model") {
				const roleArg = tokens[1];
				const modelArg = tokens[2];
				if (!roleArg) {
					const overrides = readModelOverrides(agentDir);
					const entries = Object.entries(overrides).sort(([a], [b]) => a.localeCompare(b));
					ctx.ui.notify(
						entries.length
							? `Per-role model overrides:\n${entries.map(([r, m]) => `- ${r}: ${m}`).join("\n")}`
							: "No per-role model overrides configured.",
						"info",
					);
					return;
				}
				const roles = loadRoles({ cwd: ctx.cwd, agentDir });
				const role = resolveRole(roles, roleArg);
				if (!role) {
					ctx.ui.notify(`Unknown role "${roleArg}". Run /agents list to see available roles.`, "warning");
					return;
				}
				if (!modelArg) {
					const overrides = readModelOverrides(agentDir);
					ctx.ui.notify(`Role ${role.name} model: ${overrides[role.name] ?? role.model}`, "info");
					return;
				}
				try {
					const updated = setRoleModelOverride(role.name, modelArg, agentDir);
					const effective = updated[role.name] ?? role.model;
					ctx.ui.notify(
						modelArg.toLowerCase() === "reset"
							? `Reset model override for ${role.name} (using ${effective}).`
							: `Set model override for ${role.name} to ${effective}.`,
						"info",
					);
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				}
				return;
			}

			ctx.ui.notify(AGENTS_USAGE, "warning");
		},
	});
}
