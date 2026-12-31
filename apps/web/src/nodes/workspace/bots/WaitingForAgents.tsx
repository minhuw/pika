/** Why a Bot chat is silent: the agents that it started and that still work. One quiet line above the composer. */
import { ChevronUp } from "lucide-react";
import { useState } from "react";
import { AgentFace } from "../../../components/AgentFace";
import { uiIcon } from "../../../components/icons";
import { cn } from "../../../components/ui";
import { Button } from "../../../components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "../../../components/ui/popover";
import { Pressable } from "../../../components/ui/pressable";
import { agentLabel } from "../../client";
import { sanitize } from "../../contract";
import type { ControlledAgent } from "./botActivity";

const MAX_FACES = 3;

export interface WaitingForAgentsProps {
	/** Only the working agents of this conversation (`agentsOfConversation`). */
	agents: readonly ControlledAgent[];
	onOpenAgent?: ((nodeId: string, agentId: string) => void) | undefined;
}

export function WaitingForAgents({ agents, onOpenAgent }: WaitingForAgentsProps) {
	const [open, setOpen] = useState(false);
	if (agents.length === 0) return null;
	return (
		<div className="mb-2 flex h-7 items-center pl-2" data-bot-waiting-agents={agents.length} data-face-ground="page">
			<Popover open={open} onOpenChange={setOpen}>
				<PopoverTrigger render={<Button type="button" variant="ghost" size="sm" className="gap-2 px-2 font-normal" />}>
					<span className="inline-flex" aria-hidden="true">
						{agents.slice(0, MAX_FACES).map((entry, index) => (
							<AgentFace
								key={entry.key}
								agent={entry.agent}
								node={entry.nodeId}
								dim={24}
								offline={!entry.online}
								className={cn(index > 0 && "-ml-1.5")}
							/>
						))}
					</span>
					<span className="tnum">
						Waiting for {agents.length} {agents.length === 1 ? "agent" : "agents"}
					</span>
					<ChevronUp {...uiIcon(14)} className={cn("transition-transform motion-reduce:transition-none", open && "rotate-180")} />
				</PopoverTrigger>
				<PopoverContent side="top" align="start" className="surface-popover w-[320px] max-w-[calc(100vw-24px)] p-1">
					<ul aria-label="Agents this chat waits for">
						{agents.map((entry) => (
							<li key={entry.key}>
								<Pressable
									variant="row"
									className="h-7 gap-2 rounded-sm px-1.5 text-ui text-ink hover:bg-hover"
									disabled={!onOpenAgent}
									onClick={() => {
										setOpen(false);
										onOpenAgent?.(entry.nodeId, entry.agent.agentId);
									}}
									data-bot-waiting-agent={entry.agent.agentId}
								>
									<AgentFace agent={entry.agent} node={entry.nodeId} dim={24} offline={!entry.online} />
									<span className="min-w-0 flex-1 truncate">{sanitize(agentLabel(entry.agent))}</span>
									<span className="max-w-[40%] shrink-0 truncate text-meta text-subtle">{sanitize(entry.nodeName)}</span>
								</Pressable>
							</li>
						))}
					</ul>
				</PopoverContent>
			</Popover>
		</div>
	);
}
