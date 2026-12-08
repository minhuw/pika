import { getOrCreateSessionModesRegistry, RUNTIME_REGISTRY_KEYS, type SessionModesRegistry } from "../../runtime-registry.ts";

export const SESSION_MODES = RUNTIME_REGISTRY_KEYS.sessionModes;
export type { SessionModesRegistry };

export const sessionModes = (): SessionModesRegistry => getOrCreateSessionModesRegistry();

/** Whether `mode` is on for `sessionId` (creates the registry on first read). */
export const hasMode = (sessionId: string | undefined, mode: string): boolean => {
	const { modes } = sessionModes();
	return sessionId !== undefined && modes.get(sessionId)?.has(mode) === true;
};
