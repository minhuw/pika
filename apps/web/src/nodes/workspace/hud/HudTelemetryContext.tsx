import { createContext, useContext } from "react";
import type { AgentChatroomSummary, AgentTelemetrySnapshot, ServiceTier } from "./types";

export interface HudTelemetryContextValue {
	telemetry?: AgentTelemetrySnapshot;
	serviceTier?: ServiceTier;
	onChangeServiceTier?: (tier: ServiceTier) => void | Promise<void>;
	chatrooms?: readonly AgentChatroomSummary[];
	onSelectChatroom?: (room: string) => void;
	onOpenMemory?: (scopeKey?: string) => void;
}

export const HudTelemetryContext = createContext<HudTelemetryContextValue | null>(null);

export function useHudTelemetry(): HudTelemetryContextValue | null {
	return useContext(HudTelemetryContext);
}
