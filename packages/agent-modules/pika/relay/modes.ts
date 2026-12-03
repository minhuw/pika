import {
	getOrCreateSessionModesRegistry,
	RUNTIME_REGISTRY_KEYS,
	type SessionModesRegistry,
} from "../../runtime-registry.ts";

export const SESSION_MODES = RUNTIME_REGISTRY_KEYS.sessionModes;
export type { SessionModesRegistry };

export const sessionModes = (): SessionModesRegistry => getOrCreateSessionModesRegistry();

/** Whether the registry shows `mode` on for the session (creates the registry on first read). */
export const hasMode = (sessionId: string | undefined, mode: string): boolean => {
	const registry = sessionModes();
	return sessionId !== undefined && registry.modes.get(sessionId)?.has(mode) === true;
};
