import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { cleanLine } from "./core/text.ts";
import { exitDescription, isLive, processTable } from "./format.ts";
import { sharedState, withUserStop, type SharedState } from "./state.ts";
import type { LaunchGate, ProcessInfo, ProcessManager } from "./types.ts";

export const LOG_LINES = 100;
export const CLEAR = "Clear finished";
export const ACTIONS = { logs: "Logs", restart: "Restart", stop: "Stop" } as const;

export function processLabel(p: ProcessInfo): string {
	const exit = exitDescription(p);
	return [p.name, p.id, `${p.status}${exit ? ` (${exit})` : ""}`, p.pid === undefined ? "" : `pid ${p.pid}`, ...p.urls].filter(Boolean).join("  ");
}

export function registerPsCommand(
	pi: ExtensionAPI,
	manager: () => ProcessManager,
	state: SharedState = sharedState(),
	gateForSession?: (sessionObject: object) => Promise<LaunchGate | undefined>,
): void {
	pi.registerCommand("ps", {
		description: "Managed processes: logs, restart, stop, clear finished",
		handler: async (_args, ctx) => {
			pi.appendEntry("pi-extensions.command", { command: "ps", kind: "extension", extension: "processes" });
			const processes = manager().list().filter((process) => !process.attached);
			if (!ctx.hasUI) return ctx.ui.notify(processTable(processes), "info");
			if (processes.length === 0) return ctx.ui.notify("No managed processes.", "info");
			const labels = processes.map(processLabel);
			const picked = await ctx.ui.select("Processes", processes.some((p) => !isLive(p)) ? [...labels, CLEAR] : labels);
			if (picked === undefined) return;
			if (picked === CLEAR) {
				const count = manager().clear();
				return ctx.ui.notify(`Cleared ${count} finished process${count === 1 ? "" : "es"}.`, "info");
			}
			const proc = processes[labels.indexOf(picked)]!;
			const action = await ctx.ui.select(processLabel(proc), isLive(proc) ? [ACTIONS.logs, ACTIONS.restart, ACTIONS.stop] : [ACTIONS.logs, ACTIONS.restart]);
			if (action === ACTIONS.logs) {
				const lines = (await manager().logs(proc.id, { tail: LOG_LINES })).lines.map(cleanLine);
				ctx.ui.notify(`${proc.name} · ${proc.logPath}\n${lines.join("\n") || "(no output)"}`, "info");
			} else if (action === ACTIONS.restart) {
				const gate = gateForSession ? ((await gateForSession((ctx as unknown as { sessionManager?: object }).sessionManager ?? ctx)) ?? null) : undefined;
				const restarted = await withUserStop(proc.id, () => manager().restart(proc.id, undefined, gate), state);
				ctx.ui.notify(`Restarted ${restarted.name} (pid ${restarted.pid ?? "-"}).`, "info");
			} else if (action === ACTIONS.stop && (await ctx.ui.confirm("Stop process", `Stop ${proc.name} (${proc.command})?`))) {
				const result = await withUserStop(proc.id, () => manager().stop(proc.id), state);
				ctx.ui.notify(`${proc.name}: ${result.outcome}.`, result.outcome === "stuck" ? "error" : "info");
			}
		},
	});
}
