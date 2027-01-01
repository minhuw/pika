import { ArrowUp, Bell, CircleAlert, Reply, Users, X } from "lucide-react";
import { Fragment, type ReactNode, useId, useState } from "react";
import { formatBytes, MAX_TEXT_BYTES, relayName, relayTitle } from "../../lib/relay";
import type { RelayRoom } from "../../lib/types";
import { DocumentChip, DocumentPicker } from "../DocumentEmbed";
import { uiIcon } from "../icons";
import { type DocumentBesideParts, RoomDocumentAccess } from "../RoomDocumentPane";
import { cn } from "../ui";
import { Button, IconButton } from "../ui/button";
import { ComposerFrame, ComposerSubmitButton } from "../ui/composer-frame";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Pressable } from "../ui/pressable";
import { Textarea } from "../ui/textarea";
import { memberDevice } from "./helpers";
import { agentFace, botFace, type LiveAgents } from "./memberFace";
import { FaceMark, RepBadge } from "./primitives";
import type { DmThread, MentionCandidate, ReplyDraft, ThreadSelection } from "./types";
import type { ComposerController } from "./useComposer";
import type { WakeForecast } from "./wakeForecast";

/** Up to two names, or the first one and how many more. */
function Names({ list }: { list: readonly string[] }) {
	const shown = list.length > 2 ? list.slice(0, 1) : list;
	return (
		<>
			{shown.map((name, index) => (
				<Fragment key={name}>
					{index > 0 && " and "}
					<span className="font-medium text-ink">{name}</span>
				</Fragment>
			))}
			{list.length > 2 && ` and ${list.length - 1} others`}
		</>
	);
}

/** Who the draft will reach, in the order of what it costs: Bots start working, agents get a message. */
function forecastParts({ wakes, notifies, resting }: WakeForecast): { key: string; words: ReactNode }[] {
	const parts = [
		...(wakes.length > 0 ? [{ key: "wakes", words: <>Wakes {<Names list={wakes.map((bot) => bot.name)} />}</> }] : []),
		...(notifies.length > 0 ? [{ key: "notifies", words: <>Notifies {<Names list={notifies.map(relayName)} />}</> }] : []),
		...resting.map(({ name, why }) => ({
			key: name,
			words: (
				<>
					<span className="font-medium text-ink">{name}</span> is {why}
				</>
			),
		})),
	];
	return parts.length > 0 ? parts : [{ key: "nobody", words: "Wakes no one" }];
}

function MentionOption({
	candidate,
	active,
	room,
	live,
	onPick,
}: {
	candidate: MentionCandidate;
	active: boolean;
	room?: RelayRoom;
	live?: LiveAgents;
	onPick: () => void;
}) {
	const { kind, sessionId, botId, label, slot } = candidate;
	const member = sessionId ? room?.members.find((item) => item.sessionId === sessionId) : undefined;
	const face = botId ? botFace({ botId, name: label, slot }) : member ? agentFace(member, live) : null;
	const end =
		kind === "broadcast" ? "@all" : kind === "bot" ? (candidate.paused ? "Paused" : "Bot") : candidate.representative ? "Your rep" : null;
	return (
		<Pressable
			variant="row"
			onMouseDown={(e) => e.preventDefault()}
			onClick={onPick}
			data-imessage-mention-option={candidate.token}
			data-imessage-mention-kind={kind ?? "agent"}
			className={cn("flex h-7 gap-2 rounded-sm px-1.5 text-ui max-sm:h-11", active ? "bg-menu-hi" : "hover:bg-hover")}
		>
			<span className="flex size-6 shrink-0 items-center justify-center text-muted">
				{face ? <FaceMark face={face} dim={24} ring="off" /> : <Users {...uiIcon()} />}
			</span>
			<span className="max-w-[60%] shrink-0 truncate font-medium text-ink">{candidate.label}</span>
			<span className="min-w-0 flex-1 truncate text-meta text-subtle">{candidate.detail}</span>
			{end && (
				<span className="shrink-0 text-meta text-subtle" {...(candidate.paused ? { "data-imessage-mention-paused": "" } : {})}>
					{end}
				</span>
			)}
		</Pressable>
	);
}

export function Composer({
	selection,
	activeRoom,
	activeDm,
	replyTo,
	onClearReply,
	composer,
	live,
	beside,
}: {
	selection: ThreadSelection;
	activeRoom?: RelayRoom;
	activeDm?: DmThread;
	replyTo: ReplyDraft | null;
	onClearReply: () => void;
	composer: ComposerController;
	live?: LiveAgents;
	/** What the line about agents that may not use documents needs. */
	beside?: DocumentBesideParts;
}) {
	const composerId = useId();
	const notifyId = useId();
	const [notifyOpen, setNotifyOpen] = useState(false);
	/** The menu belongs to the field: left open, it lies under the popovers of the buttons. */
	const [fieldLeft, setFieldLeft] = useState(false);
	const notWoken = composer.botRoutingFeedback?.notWoken ?? [];
	const documents = composer.documents ?? [];
	const readers = composer.documentReaders ?? [];

	// 0 B / 32 KB stays hidden until the draft is near the limit; amber only in the last stretch.
	const byteRatio = composer.bytes / MAX_TEXT_BYTES;
	const showBytes = byteRatio >= 0.5 || composer.tooLong;
	const bytesNearLimit = byteRatio >= 0.9 || composer.tooLong;

	const notifyActiveCount = composer.selectedMentions.has("all") ? 1 : composer.selectedMentions.size;

	const mentionMenu = !fieldLeft && composer.activeMentionMatch && composer.mentionCandidates.length > 0 && (
		<ul
			role="listbox"
			aria-label="Mention a room member"
			data-imessage-mention-menu=""
			data-face-ground="page"
			className="surface-popover menu-in absolute right-0 bottom-full left-0 z-20 mb-1.5 max-h-60 overflow-y-auto p-1"
		>
			{composer.mentionCandidates.map((candidate, index) => (
				<li key={`${candidate.kind}-${candidate.token}`} role="option" aria-selected={index === composer.activeMentionIndex}>
					<MentionOption
						candidate={candidate}
						active={index === composer.activeMentionIndex}
						room={activeRoom}
						live={live}
						onPick={() => composer.onInsertMention(candidate)}
					/>
				</li>
			))}
		</ul>
	);

	const notifyChipClass = (active: boolean) =>
		cn(
			"inline-flex h-6 max-w-[22ch] items-center gap-1 rounded-sm px-2 text-meta font-medium transition-colors duration-[120ms] max-sm:h-11 max-sm:shrink-0 max-sm:whitespace-nowrap",
			active ? "bg-accent text-on-accent" : "text-muted hover:bg-hover hover:text-ink",
		);

	const notifyControls = selection.kind === "room" && activeRoom && (
		<Popover open={notifyOpen} onOpenChange={setNotifyOpen} modal={false}>
			<PopoverTrigger
				render={
					<Button
						type="button"
						variant="ghost"
						size="sm"
						aria-haspopup="dialog"
						aria-expanded={notifyOpen}
						aria-label={notifyActiveCount > 0 ? `Notify ${notifyActiveCount} selected` : "Notify"}
						data-imessage-notify-trigger=""
						className={cn(
							"px-2 max-sm:h-11",
							notifyActiveCount > 0 ? "font-medium text-ink" : "text-muted",
							notifyOpen && "bg-hover text-ink",
						)}
					>
						<Bell {...uiIcon(14)} className="shrink-0" />
						<span className="max-sm:sr-only">Notify</span>
						{notifyActiveCount > 0 && (
							<span
								data-imessage-notify-count=""
								className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-accent px-1 text-meta leading-none font-semibold text-on-accent tnum"
							>
								{notifyActiveCount}
							</span>
						)}
					</Button>
				}
			/>
			<PopoverContent
				side="top"
				align="start"
				sideOffset={6}
				className="surface-popover w-[min(320px,calc(100vw-24px))] p-2 text-meta"
				data-imessage-notify-popover=""
			>
				<div className="flex flex-wrap items-center gap-1 max-sm:flex-nowrap max-sm:overflow-x-auto" data-imessage-mention-bar="">
					<span id={notifyId} className="mr-1 text-meta font-medium text-subtle max-sm:shrink-0">
						Notify
					</span>
					<div role="group" aria-labelledby={notifyId} className="flex flex-wrap items-center gap-1 max-sm:shrink-0 max-sm:flex-nowrap">
						<Pressable
							variant="chip"
							onClick={() => composer.onToggleMention("all")}
							data-imessage-mention="all"
							data-imessage-notify-chip="all"
							aria-pressed={composer.selectedMentions.has("all")}
							title="Every agent in the room. Never wakes Bots"
							className={notifyChipClass(composer.selectedMentions.has("all"))}
						>
							<span>All</span>
							<span className="mono text-meta opacity-75">@all</span>
						</Pressable>

						{activeRoom.representative && activeRoom.members.some((m) => m.sessionId === activeRoom.representative) && (
							<Pressable
								variant="chip"
								onClick={() => composer.onToggleMention(activeRoom.representative!)}
								data-imessage-notify-rep={activeRoom.representative}
								aria-pressed={composer.selectedMentions.has("all") || composer.selectedMentions.has(activeRoom.representative)}
								title="Notify the room's representative"
								className={cn(
									notifyChipClass(composer.selectedMentions.has("all") || composer.selectedMentions.has(activeRoom.representative)),
									"max-w-none",
								)}
							>
								Rep
							</Pressable>
						)}

						{activeRoom.members.map((m) => {
							const active = composer.selectedMentions.has("all") || composer.selectedMentions.has(m.sessionId);
							const isRep = m.sessionId === activeRoom.representative;
							return (
								<Pressable
									variant="chip"
									key={m.sessionId}
									onClick={() => composer.onToggleMention(m.sessionId)}
									data-imessage-mention={m.sessionId}
									data-imessage-notify-chip={m.sessionId}
									aria-pressed={active}
									title={[relayTitle(m), m.project, memberDevice(m)].filter(Boolean).join(" · ") || m.sessionId}
									className={notifyChipClass(active)}
								>
									<span className="truncate">{relayName(m)}</span>
									{isRep && <RepBadge inverted={active} />}
								</Pressable>
							);
						})}
					</div>
				</div>
			</PopoverContent>
		</Popover>
	);

	return (
		<div className="flex shrink-0 bg-page pt-2 pb-4">
			<div className="mx-auto w-full max-w-[760px] min-w-0 px-5 max-sm:px-4">
				{replyTo && (
					<div data-imessage-reply-banner={replyTo.id} className="mb-1 flex h-6 items-center gap-1.5 px-1 text-meta text-muted max-sm:h-11">
						<Reply {...uiIcon(14)} className="shrink-0" />
						<span className="shrink-0">Replying to</span>
						<span className="shrink-0 font-medium text-ink">{replyTo.sender}</span>
						<span className="min-w-0 flex-1 truncate text-subtle">{replyTo.preview}</span>
						<IconButton label="Cancel reply" size="icon-xs" onClick={onClearReply} data-imessage-cancel-reply="" className="max-sm:size-11">
							<X {...uiIcon(14)} />
						</IconButton>
					</div>
				)}

				<ComposerFrame
					overlay={mentionMenu || undefined}
					topStrip={
						documents.length > 0
							? documents.map((id) => <DocumentChip key={id} id={id} onRemove={() => composer.detachDocument?.(id)} />)
							: undefined
					}
					controlsLeft={
						<>
							{composer.attachDocument && <DocumentPicker onPick={composer.attachDocument} disabled={composer.sending} />}
							{notifyControls}
							<Button
								type="button"
								variant="ghost"
								size="sm"
								onClick={composer.onToggleUrgent}
								aria-pressed={composer.urgent}
								data-imessage-urgent=""
								title="Steer into a busy session's current turn instead of waiting for it to finish"
								className={cn("px-2 max-sm:h-11", composer.urgent && "bg-active text-ink")}
							>
								<CircleAlert {...uiIcon(14)} />
								<span className="max-sm:sr-only">Urgent</span>
							</Button>
						</>
					}
					controlsRight={
						<>
							{showBytes && (
								<span
									data-imessage-bytes=""
									data-bytes-state={composer.tooLong ? "over" : bytesNearLimit ? "near" : "half"}
									className={cn(
										"tnum text-meta tabular-nums",
										composer.tooLong ? "font-medium text-red" : bytesNearLimit ? "font-medium text-yellow" : "text-subtle",
									)}
								>
									{formatBytes(composer.bytes)} / 32 KB
								</span>
							)}
							{composer.forecast && (
								<Pressable
									onClick={() => setNotifyOpen(true)}
									data-imessage-wake-forecast=""
									title="Choose who to notify"
									className="h-7 max-w-[320px] min-w-0 shrink rounded-sm px-2 text-meta text-muted hover:bg-hover max-sm:h-11 max-sm:max-w-[36vw] max-sm:px-1"
								>
									<span className="truncate">
										{forecastParts(composer.forecast).map(({ key, words }, index) => (
											<Fragment key={key}>
												{index > 0 && " · "}
												{words}
											</Fragment>
										))}
									</span>
								</Pressable>
							)}
							<ComposerSubmitButton
								type="button"
								label={composer.sending ? "Sending" : "Send message"}
								disabled={!composer.canSend}
								onClick={() => void composer.onSend()}
								data-imessage-send=""
								data-sending={composer.sending ? "true" : undefined}
								className="shrink-0 max-sm:size-11"
							>
								<ArrowUp {...uiIcon()} className="shrink-0" />
							</ComposerSubmitButton>
						</>
					}
					after={
						<>
							{beside && readers.length > 0 && <RoomDocumentAccess beside={beside} sessionIds={readers} />}
							{notWoken.length > 0 && (
								<div role="status" data-imessage-bot-routing="" className="mt-1.5 flex items-start gap-1.5 px-1 text-meta text-muted">
									<div className="min-w-0 flex-1 py-0.5">
										{notWoken.map(({ name, why }) => (
											<p key={name}>
												{name} was not woken: {why}.
											</p>
										))}
									</div>
									<IconButton
										label="Dismiss"
										size="icon-xs"
										onClick={() => composer.dismissBotRoutingFeedback?.()}
										data-imessage-dismiss-routing=""
										className="max-sm:size-11"
									>
										<X {...uiIcon(14)} />
									</IconButton>
								</div>
							)}
							{composer.tooLong && (
								<p className="mt-1.5 px-1 text-meta text-red">The message is over the 32 KB limit. Shorten it to send.</p>
							)}
							{composer.sendFeedback && (
								<p
									data-imessage-feedback={composer.sendFeedback.tone}
									role={composer.sendFeedback.tone === "error" ? "alert" : "status"}
									className={cn("mt-1.5 px-1 text-meta", composer.sendFeedback.tone === "error" ? "text-red" : "text-muted")}
								>
									{composer.sendFeedback.message}
								</p>
							)}
						</>
					}
				>
					<label htmlFor={composerId} className="sr-only">
						Message
					</label>
					<Textarea
						{...composer.fieldProps}
						onFocus={() => {
							setFieldLeft(false);
							composer.fieldProps.onFocus?.();
						}}
						onBlur={() => {
							setFieldLeft(true);
							composer.fieldProps.onBlur?.();
						}}
						ref={composer.inputRef}
						id={composerId}
						rows={1}
						value={composer.text}
						onChange={(e) => {
							const val = e.target.value;
							composer.onTextChange(val, e.target.selectionStart ?? val.length);
						}}
						onSelect={(e) => composer.onCursorChange(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
						onKeyDown={composer.onKeyDown}
						onPaste={composer.onPaste}
						placeholder={selection.kind === "room" ? `Message #${selection.room}` : `Message ${activeDm?.label ?? "this session"}`}
						data-imessage-input=""
						className="block max-h-60 min-h-6 resize-none overflow-y-auto border-0 bg-transparent px-1 py-0 font-reading text-talk text-ink shadow-none [field-sizing:content] focus:border-transparent focus:shadow-none"
					/>
				</ComposerFrame>
			</div>
			{/* As wide as the scrollbar of the stream, so that both columns have the same edges. */}
			<div aria-hidden="true" className="h-0 shrink-0 overflow-y-auto scroll-stable" />
		</div>
	);
}
