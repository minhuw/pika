import type { AgentHostContext, SessionModesStore } from "../../host-context.ts";

export type { SessionModesStore };

export const sessionModes = (host: AgentHostContext): SessionModesStore => host.sessionModes;

/** Whether `mode` is on for `sessionId` on `host`. */
export const hasMode = (host: AgentHostContext, sessionId: string | undefined, mode: string): boolean =>
	host.sessionModes.has(sessionId, mode);
