import { AlertCircle, ArrowUp, Bot, Reply, X } from "lucide-react";
import { useId, useLayoutEffect } from "react";
import { formatBytes, relayName, relayTitle, shortId } from "../../lib/relay";
import type { RelayRoom } from "../../lib/types";
import { uiIcon } from "../icons";
import { KeycapGroup } from "../Keycap";
import { PlainTextarea } from "../PlainField";
import { cn } from "../ui";
import { formatBotRoutingSummary, memberDevice } from "./helpers";
import { RepBadge } from "./primitives";
import type { DmThread, ReplyDraft, ThreadSelection } from "./types";
import type { ComposerController } from "./useComposer";

export function Composer({
	selection,
	activeRoom,
	activeDm,
	replyTo,
	onClearReply,
	composer,
}: {
	selection: ThreadSelection;
	activeRoom?: RelayRoom;
	activeDm?: DmThread;
	replyTo: ReplyDraft | null;
	onClearReply: () => void;
	composer: ComposerController;
}) {
	const composerId = useId();
	const notifyId = useId();
	const botRouting = composer.botRoutingFeedback ?? null;
	const routingSummary = botRouting
		? formatBotRoutingSummary(botRouting.wokenBots, botRouting.suppressedBots)
		: null;

	useLayoutEffect(() => {
		const node = composer.inputRef.current;
		if (!node) return;
		node.style.height = "auto";
		node.style.height = `${Math.min(node.scrollHeight, 240)}px`;
	}, [composer.text, composer.inputRef]);

	return (
		<div className="shrink-0 bg-page px-5 pt-2 pb-4 max-sm:px-4">
			<div className="mx-auto w-full max-w-[780px]">
				{replyTo && (
					<div
						data-imessage-reply-banner={replyTo.id}
						className="mb-2 flex items-center gap-2 rounded-sm border-l-2 border-l-accent bg-soft px-3 py-1.5 text-meta"
					>
						<Reply {...uiIcon(14)} className="shrink-0 text-muted" />
						<span className="shrink-0 text-muted">Replying to</span>
						<span className="shrink-0 font-semibold text-ink">{replyTo.sender}</span>
						<span className="mono shrink-0 text-meta text-subtle">{shortId(replyTo.id)}</span>
						<span className="min-w-0 flex-1 truncate text-muted">{replyTo.preview}</span>
						<button
							type="button"
							onClick={onClearReply}
							aria-label="Cancel reply"
							data-imessage-cancel-reply=""
							className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink max-sm:size-11"
						>
							<X {...uiIcon(14)} />
						</button>
					</div>
				)}

				{botRouting && routingSummary && (routingSummary.wokenText || routingSummary.suppressedText) && (
					<div
						role="status"
						data-imessage-bot-routing=""
						className={cn(
							"mb-2 flex items-start gap-2 rounded-sm px-3 py-1.5 text-meta",
							botRouting.suppressedBots.length > 0 ? "bg-yellow-soft text-ink" : "bg-soft text-ink",
						)}
					>
						<Bot
							{...uiIcon(14)}
							className={cn(
								"mt-0.5 shrink-0",
								botRouting.suppressedBots.length > 0 ? "text-yellow" : "text-blue",
							)}
						/>
						<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-0.5">
							{routingSummary.wokenText && (
								<span data-imessage-routing-woken="" className="font-medium text-ink">
									{routingSummary.wokenText}
								</span>
							)}
							{routingSummary.suppressedText && (
								<span data-imessage-routing-suppressed="" className="font-medium text-yellow">
									{routingSummary.suppressedText}
								</span>
							)}
						</div>
						<button
							type="button"
							onClick={() => composer.dismissBotRoutingFeedback?.()}
							aria-label="Dismiss routing feedback"
							data-imessage-dismiss-routing=""
							className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink max-sm:size-11"
						>
							<X {...uiIcon(14)} />
						</button>
					</div>
				)}

				<div className="relative">
					{composer.activeMentionMatch && composer.mentionCandidates.length > 0 && (
						<ul
							role="listbox"
							aria-label="Mention a room member"
							data-imessage-mention-menu=""
							className="surface-popover menu-in absolute right-0 bottom-full left-0 z-20 mb-1.5 max-h-52 overflow-y-auto p-1"
						>
							{composer.mentionCandidates.map((candidate, index) => {
								const active = index === composer.activeMentionIndex;
								const kind = candidate.kind ?? "agent";
								return (
									<li key={`${kind}-${candidate.token}-${index}`} role="option" aria-selected={active}>
										<button
											type="button"
											onMouseDown={(e) => e.preventDefault()}
											onClick={() => composer.onInsertMention(candidate)}
											data-imessage-mention-option={candidate.token}
											data-imessage-mention-kind={kind}
											className={cn(
												"flex h-7 w-full items-center gap-2 rounded-sm px-2.5 text-left text-meta transition-colors duration-[100ms] max-sm:h-11",
												active ? "bg-menu-hi text-ink" : "text-ink hover:bg-hover",
											)}
										>
											{candidate.kind === "bot" && <Bot {...uiIcon(14)} className="shrink-0 text-muted" />}
											<span className="mono shrink-0 text-meta font-medium text-ink">@{candidate.token}</span>
											<span className="truncate text-muted">{candidate.label}</span>
											{candidate.representative && <RepBadge />}
											{candidate.kind === "bot" && candidate.paused && (
												<span
													data-imessage-mention-paused=""
													className="inline-flex h-4 shrink-0 items-center rounded-xs bg-yellow-soft px-1.5 text-meta leading-none font-medium text-yellow"
												>
													Paused
												</span>
											)}
											{candidate.detail &&
												(candidate.kind === "bot" ? (
													<span
														data-imessage-mention-preset=""
														className="ml-auto inline-flex h-4 shrink-0 items-center rounded-xs bg-soft px-1.5 text-meta leading-none text-muted"
													>
														{candidate.detail}
													</span>
												) : (
													<span className="ml-auto shrink-0 truncate text-meta text-subtle">
														{candidate.detail}
													</span>
												))}
										</button>
									</li>
								);
							})}
						</ul>
					)}

					<div className="surface-composer overflow-hidden">
						{selection.kind === "room" && activeRoom && (
							<div
								className="flex flex-wrap items-center gap-1 border-b border-line bg-soft/50 px-3 py-1.5 text-meta max-sm:flex-nowrap max-sm:overflow-x-auto max-sm:py-0.5"
								data-imessage-mention-bar=""
							>
								<span id={notifyId} className="mr-1 text-meta font-medium text-subtle max-sm:shrink-0">
									Notify
								</span>
								<div role="group" aria-labelledby={notifyId} className="flex flex-wrap items-center gap-1 max-sm:shrink-0 max-sm:flex-nowrap">
									<button
										type="button"
										onClick={() => composer.onToggleMention("all")}
										data-imessage-mention="all"
										data-imessage-notify-chip="all"
										aria-pressed={composer.selectedMentions.has("all")}
										title="Humans & agents only — never wakes Bots"
										className={cn(
											"inline-flex h-6 items-center gap-1 rounded-sm px-2 text-meta font-medium transition-colors duration-[120ms] max-sm:h-11 max-sm:shrink-0 max-sm:whitespace-nowrap",
											composer.selectedMentions.has("all")
												? "bg-accent text-on-accent"
												: "text-muted hover:bg-hover hover:text-ink",
										)}
									>
										<span>All</span>
										<span className="mono text-meta opacity-75">@all</span>
									</button>

									{activeRoom.representative && activeRoom.members.some((m) => m.sessionId === activeRoom.representative) && (
										<button
											type="button"
											onClick={() => composer.onToggleMention(activeRoom.representative!)}
											data-imessage-notify-rep={activeRoom.representative}
											aria-pressed={
												composer.selectedMentions.has("all") || composer.selectedMentions.has(activeRoom.representative)
											}
											title="Notify the room's representative"
											className={cn(
												"inline-flex h-6 items-center gap-1 rounded-sm px-2 text-meta font-medium transition-colors duration-[120ms] max-sm:h-11 max-sm:shrink-0 max-sm:whitespace-nowrap",
												composer.selectedMentions.has("all") || composer.selectedMentions.has(activeRoom.representative)
													? "bg-accent text-on-accent"
													: "text-muted hover:bg-hover hover:text-ink",
											)}
										>
											Rep
										</button>
									)}

									{activeRoom.members.map((m) => {
										const active = composer.selectedMentions.has("all") || composer.selectedMentions.has(m.sessionId);
										const isRep = m.sessionId === activeRoom.representative;
										return (
											<button
												key={m.sessionId}
												type="button"
												onClick={() => composer.onToggleMention(m.sessionId)}
												data-imessage-mention={m.sessionId}
												data-imessage-notify-chip={m.sessionId}
												aria-pressed={active}
												title={[relayTitle(m), m.project, memberDevice(m)].filter(Boolean).join(" · ") || m.sessionId}
												className={cn(
													"inline-flex h-6 max-w-[22ch] items-center gap-1 rounded-sm px-2 text-meta font-medium transition-colors duration-[120ms] max-sm:h-11 max-sm:shrink-0 max-sm:whitespace-nowrap",
													active
														? "bg-accent text-on-accent"
														: "text-muted hover:bg-hover hover:text-ink",
												)}
											>
												<span className="truncate">{relayName(m)}</span>
												{isRep && <RepBadge inverted={active} />}
											</button>
										);
									})}
								</div>
								<span data-imessage-mention-hint="" className="ml-auto text-meta text-subtle max-sm:hidden">
									{composer.mentionHint}
								</span>
							</div>
						)}

						<label htmlFor={composerId} className="sr-only">
							Message
						</label>
						<PlainTextarea
							{...composer.fieldProps}
							ref={composer.inputRef}
							id={composerId}
							rows={2}
							value={composer.text}
							onChange={(e) => {
								const val = e.target.value;
								composer.onTextChange(val, e.target.selectionStart ?? val.length);
							}}
							onSelect={(e) => composer.onCursorChange(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
							onKeyDown={composer.onKeyDown}
							placeholder={
								selection.kind === "room"
									? `Message #${selection.room} (type @ to mention)`
									: `Message ${activeDm?.label ?? "this session"}`
							}
							data-imessage-input=""
							className="font-reading block max-h-60 w-full resize-none bg-transparent px-3.5 pt-3 pb-2 text-talk leading-[1.55] text-ink outline-none placeholder:text-subtle"
						/>
						<div className="flex flex-wrap items-center gap-2 px-2.5 pt-1 pb-2.5">
							<button
								type="button"
								onClick={composer.onToggleUrgent}
								aria-pressed={composer.urgent}
								data-imessage-urgent=""
								title="Steer into a busy session's current turn instead of waiting for it to finish"
								className={cn(
									"inline-flex h-7 items-center gap-1.5 rounded-sm px-2 text-meta font-medium whitespace-nowrap transition-colors duration-[120ms] max-sm:h-11",
									composer.urgent
										? "bg-red-soft text-red"
										: "text-muted hover:bg-hover hover:text-ink",
								)}
							>
								<AlertCircle {...uiIcon(14)} />
								Urgent
							</button>
							<span className="inline-flex items-center gap-1.5 text-meta text-subtle max-sm:hidden">
								<KeycapGroup keys={["cmd", "enter"]} tone="subtle" />
								<span>to send</span>
							</span>
							<span
								data-imessage-bytes=""
								className={cn("tnum ml-auto text-meta", composer.tooLong ? "font-medium text-red" : "text-subtle")}
							>
								{formatBytes(composer.bytes)} / 32 KB
							</span>
							<button
								type="button"
								onClick={() => void composer.onSend()}
								disabled={!composer.canSend}
								data-imessage-send=""
								className="inline-flex h-7 items-center gap-1 rounded-full bg-accent px-3 text-meta font-medium text-on-accent transition-opacity duration-[120ms] hover:opacity-90 disabled:cursor-default disabled:opacity-40 max-sm:h-11"
							>
								{composer.sending ? (
									"Sending…"
								) : (
									<>
										<span>Send</span>
										<ArrowUp {...uiIcon(14)} />
									</>
								)}
							</button>
						</div>
					</div>
				</div>

				{composer.tooLong && (
					<p className="mt-1.5 text-meta text-red">The message is over the 32 KB limit. Shorten it to send.</p>
				)}
				{composer.sendFeedback && (
					<p
						data-imessage-feedback={composer.sendFeedback.tone}
						role={composer.sendFeedback.tone === "error" ? "alert" : "status"}
						className={cn("mt-1.5 text-meta", composer.sendFeedback.tone === "error" ? "text-red" : "text-muted")}
					>
						{composer.sendFeedback.message}
					</p>
				)}
			</div>
		</div>
	);
}
