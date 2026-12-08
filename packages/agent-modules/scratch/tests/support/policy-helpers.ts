import {
	evaluatePathAccess,
	extractAgentBrowserWriteTargets,
	extractAgentDesktopWriteTargets,
	inspectBashCommand,
	normalizeAgentDesktopCwd,
	resolveLiteralPath,
} from "../../policy.ts";

export function filterExternalPaths(targetPaths: readonly string[], cwd: string): string[] {
	const external: string[] = [];
	for (const targetPath of targetPaths) {
		const check = evaluatePathAccess({ targetPath, cwd, literal: true });
		if (!check.allowed) external.push(check.resolvedPath);
	}
	return [...new Set(external)];
}

export const bashWritePaths = (command: string, cwd: string, projectCwd?: string): string[] =>
	inspectBashCommand(command, cwd, projectCwd).writeTargets.map((t) => t.path);

export const bashExternalWritePaths = (command: string, cwd: string, baseCwd?: string): string[] =>
	filterExternalPaths(bashWritePaths(command, baseCwd ?? cwd, cwd), cwd);

export function agentBrowserExternalPaths(argv: readonly string[], projectCwd: string, rawCwd?: string): string[] {
	const hasCwd = typeof rawCwd === "string" && rawCwd.length > 0;
	const targetCwd = hasCwd ? resolveLiteralPath(rawCwd, projectCwd) : projectCwd;
	return filterExternalPaths([...(hasCwd ? [rawCwd] : []), ...extractAgentBrowserWriteTargets(argv, targetCwd)], projectCwd);
}

export function agentDesktopExternalPaths(argv: readonly string[], projectCwd: string, rawCwd?: string): string[] {
	const normalizedCwd = normalizeAgentDesktopCwd(rawCwd);
	const targetCwd = normalizedCwd ? resolveLiteralPath(normalizedCwd, projectCwd) : projectCwd;
	return filterExternalPaths(extractAgentDesktopWriteTargets(argv, targetCwd), projectCwd);
}
