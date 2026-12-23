import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { omitUndefined, unrefTimer } from "../util.ts";
import { RequestError } from "./connection.ts";
import {
	BASE_REJECTIONS, expiredContent, headerField, MESSAGE_TYPE, type MessageFrame, messageContent, NOTICE_TYPE, RECEIVED_TYPE, sendResult, type SentFrame, type StatusFrame, type Target, targetLabel, timing,
} from "./protocol.ts";
import { answerText, askSide, automatic, busyText, SIDE_TYPE, type SideDetails, type SideJob, sideNote, type SideOutcome, sideRequest, SideScheduler } from "./side.ts";
import {
	errorText, guard, learnHandle, offlineReason, peerOf, type RelayMessageDetails, type RelayNoticeDetails, type RelayState, reportsIn, resolveRoom, resolveSession, roomKey, SENT_KEPT, type SendOptions, type SentRecord, type SentStatus, sideSettings, talking, unreadText, waiting,
} from "./state.ts";
import { peerLabel, type RelaySentData, SENT_TYPE } from "./viewer.ts";

export interface MessagingDeps { refreshRooms(): void; evaluate(restart?: boolean): void }
export type RelayMessaging = ReturnType<typeof createMessaging>;

export function createMessaging(pi: ExtensionAPI, state: RelayState, deps: MessagingDeps) {
	const scheduler = new SideScheduler({
		waiting: (id) => state.unread.has(id) && state.started && !state.leaving && state.ctx?.isIdle() === false && sideSettings(state).on,
		run: (job, signal) => answerSide(job, signal),
	});

	const isSummarizing = (): boolean => {
		if (state.summarizing && state.ctx?.isIdle()) state.summarizing = false;
		return state.summarizing;
	};

	function settle(): void {
		if (state.settleTimer) return;
		state.settleTimer = unrefTimer(setTimeout(() => guard(() => {
			state.settleTimer = undefined;
			if (!state.missed && !state.heldNotices.length) return;
			// A session being replaced must not start a run; its notices wait in case the replacement does not happen.
			if (state.leaving || isSummarizing()) { settle(); return; }
			for (const frame of state.heldNotices.splice(0)) guard(() => notifyExpired(frame));
			if (!state.missed) return;
			state.missed = false;
			deps.evaluate(true);
		}), timing.settlePollMs));
	}

	/** Delivers to pi before recording receipt and acking, so synchronous delivery throws stay unacked for redelivery. */
	function receive(frame: MessageFrame): void {
		const current = state.connection;
		if (!current || !state.ctx) return;
		if (state.seen.has(frame.id)) { current.send({ type: "ack", id: frame.id }); return; }
		if (state.missed || isSummarizing()) { state.missed = true; settle(); return; }
		const hops = Number.isInteger(frame.hops) && frame.hops >= 0 ? frame.hops : 0;
		const urgent = frame.urgent === true;
		const peer = peerOf(frame);
		const idle = state.ctx.isIdle();
		const steer = !idle && (urgent || (peer !== undefined && talking(state, peer) && !waiting(state, peer)));
		const details: RelayMessageDetails = omitUndefined({
			id: frame.id, from: frame.from, text: frame.text, urgent, hops, sentAt: frame.sentAt,
			room: frame.room || undefined, mentions: frame.mentions?.length ? frame.mentions : undefined, replyTo: frame.replyTo || undefined,
		});
		if (frame.from.kind === "session") learnHandle(state, frame.from.sessionId, frame.from.handle);
		if (frame.toHandle && state.sessionId) learnHandle(state, state.sessionId, frame.toHandle);
		const label = frame.room ? `room #${headerField(frame.room)}` : targetLabel(frame.from as Target);
		if (frame.room && state.rooms && !state.rooms.has(roomKey(frame.room))) guard(deps.refreshRooms);
		const unanswered = !steer && !(frame.room && reportsIn(state, frame.room));
		if (peer !== undefined) state.unread.set(frame.id, { peer, label, soon: idle || steer, told: false });
		try {
			const options = idle ? { triggerTurn: true } : { deliverAs: steer ? ("steer" as const) : ("followUp" as const), triggerTurn: true };
			pi.sendMessage<RelayMessageDetails>({ customType: MESSAGE_TYPE, content: messageContent({ ...frame, urgent, hops }, unanswered), display: true, details }, options);
		} catch { state.unread.delete(frame.id); return; }
		state.seen.add(frame.id);
		state.runHops = Math.max(state.runHops, hops);
		guard(() => pi.appendEntry(RECEIVED_TYPE, omitUndefined({
			id: frame.id, room: frame.room || undefined, from: frame.from, text: frame.text, replyTo: frame.replyTo, hops, urgent, at: new Date().toISOString(),
		})));
		current.send({ type: "ack", id: frame.id });
		if (idle || frame.from.kind !== "session" || automatic(frame.text)) return;
		const side = sideSettings(state);
		if (side.on) scheduler.schedule({ frame: { ...frame, urgent, hops }, label, soon: steer, at: Date.now() }, side.afterMs);
	}

	async function answerSide(job: SideJob, signal: AbortSignal): Promise<void> {
		const context = state.ctx;
		const generation = state.sideGeneration;
		const { frame } = job;
		if (!context || !state.started || state.leaving || frame.from.kind !== "session") return;
		const isStale = () => signal.aborted || !state.started || state.leaving || state.ctx !== context || generation !== state.sideGeneration;
		const messages = state.transcript.snapshot(state.running);
		let outcome: SideOutcome | undefined;
		if (messages) {
			messages.push({ role: "user", content: sideRequest(job, state.sideAnswers), timestamp: Date.now() });
			outcome = await askSide(context, pi.getThinkingLevel(), messages, AbortSignal.any([signal, AbortSignal.timeout(timing.sideTimeoutMs)])).catch(() => undefined);
		}
		if (isStale() || !state.unread.has(frame.id)) return;
		outcome ??= { kind: "defer", reason: "" };
		if (outcome.kind === "none") return;
		const text = outcome.kind === "answer" ? answerText(outcome.text) : busyText(job, state.turnStartedAt, state.running.values().next().value, outcome.reason);
		const options = { replyTo: frame.id, hops: frame.hops + 1, ...(frame.room ? { room: frame.room, mentions: [frame.from.sessionId] } : {}) };
		const { answer } = await send(frame.room ? "" : frame.from.sessionId, text, options);
		if (outcome.kind !== "answer" || answer.status === "rejected" || isStale()) return;
		state.sideAnswers.push({ id: frame.id, label: job.label, text: outcome.text });
		const entry = state.unread.get(frame.id);
		if (entry) entry.told = true;
		const details: SideDetails = { id: frame.id, replyId: answer.id, label: job.label, question: frame.text, text: outcome.text };
		pi.sendMessage<SideDetails>({ customType: SIDE_TYPE, content: sideNote(details), display: true, details }, context.isIdle() ? {} : { deliverAs: "steer", triggerTurn: true });
	}

	function notifyExpired(frame: StatusFrame): void {
		const label = state.sent.find((item) => item.id === frame.id)?.label ?? targetLabel(frame.to);
		pi.sendMessage<RelayNoticeDetails>(
			{ customType: NOTICE_TYPE, content: expiredContent(frame.id, label, state.ttlSeconds, state.ctx?.isIdle() === true), display: true, details: { id: frame.id, to: frame.to, status: "expired", at: frame.at } },
			{ deliverAs: "steer", triggerTurn: true },
		);
	}

	function status(frame: StatusFrame): void {
		if (frame.status === "expired" && state.notified.has(frame.id)) return;
		const record = state.sent.find((item) => item.id === frame.id);
		if (record && frame.to) record.label = targetLabel(frame.to, record.to);
		if (frame.status === "delivered") { if (record) record.status = "delivered"; return; }
		if (frame.status !== "expired") return;
		state.notified.add(frame.id);
		if (record) record.status = "expired";
		// As in `receive`, pi would start a run for it. A later notice also waits for the ones still held.
		if (state.heldNotices.length || isSummarizing()) { state.heldNotices.push(frame); settle(); return; }
		notifyExpired(frame);
	}

	async function send(to: string, text: string, options: SendOptions, signal?: AbortSignal): Promise<{ text: string; answer: SentFrame }> {
		const current = state.connection;
		const reason = offlineReason(state);
		if (reason || !current) throw new Error(`This session is not connected to pika relay: ${reason ?? "it is not connected"}.`);
		const cleanTo = to.trim();
		const room = resolveRoom(cleanTo, options.room);
		// What this session keeps of a peer goes by its session id, whichever way the model names it.
		const targetTo = room ? "" : resolveSession(state, cleanTo);
		const targetKey = room ? `#${room}` : targetTo;
		const mentions = options.mentions?.map((item) => item.trim()).filter(Boolean);
		const replyTo = options.replyTo?.trim() || undefined;
		const missed = options.checkUnread ? [...state.unread].filter(([, entry]) => entry.peer === targetKey && !entry.told) : [];
		if (missed.length) {
			for (const [, entry] of missed) entry.told = true;
			state.exchanged.set(targetKey, Date.now());
			throw new Error(unreadText(missed.map(([id]) => id), missed[0]![1].label, missed.every(([, entry]) => entry.soon)));
		}
		const record: SentRecord = { to: targetKey, label: targetLabel({ sessionId: targetKey, handle: state.handles.get(targetKey) }), status: "queued", at: Date.now(), text };
		const remember = () => { state.sent.push(record); if (state.sent.length > SENT_KEPT) state.sent.splice(0, state.sent.length - SENT_KEPT); };
		function fail(failStatus: SentStatus, failReason: string, message: string): never {
			record.status = failStatus; record.reason = failReason; remember(); throw new Error(message);
		}
		const byteLen = Buffer.byteLength(text, "utf8");
		if (byteLen > state.maxTextBytes) fail("rejected", "too_large", `relay rejected the message (too_large): the text is ${byteLen} bytes, and the limit is ${state.maxTextBytes}.`);
		let answer: SentFrame;
		try {
			answer = await current.request(omitUndefined({
				room, to: room ? undefined : targetTo, mentions: mentions?.length ? mentions : undefined,
				text, hops: options.hops, urgent: options.urgent ? true : undefined, replyTo,
			}), signal);
		} catch (error) {
			fail(error instanceof RequestError && error.outcome === "unsent" ? "failed" : "unknown", error instanceof RequestError ? error.code : errorText(error), `relay_send failed: ${errorText(error)}.`);
		}
		if (answer.status === "rejected") fail("rejected", answer.reason, `relay rejected the message (${answer.reason}): ${BASE_REJECTIONS[answer.reason] ?? "see the reason"}.`);
		const now = Date.now();
		state.exchanged.set(targetKey, now);
		if (answer.room && state.rooms && !state.rooms.has(answer.room)) guard(deps.refreshRooms);
		if (answer.room) state.exchanged.set(`#${answer.room}`, now);
		else if (answer.to?.sessionId) {
			// The server resolved a handle this session did not know.
			record.to = answer.to.sessionId;
			state.exchanged.set(record.to, now);
			learnHandle(state, record.to, answer.to.handle);
		}
		record.id = answer.id;
		record.label = answer.room ? `room #${headerField(answer.room)}` : targetLabel(answer.to, targetTo);
		record.status = answer.status;
		remember();
		guard(() => pi.appendEntry<RelaySentData>(SENT_TYPE, omitUndefined({
			id: answer.id,
			...(answer.room ? { room: answer.room } : { to: answer.to?.sessionId ?? targetTo, label: peerLabel(answer.to ?? { sessionId: targetTo }) }),
			mentions: mentions?.length ? mentions : undefined, text, replyTo,
			urgent: options.urgent === true, status: answer.status, at: new Date(record.at).toISOString(),
		})));
		return { text: sendResult(answer, record.label, state.ttlSeconds), answer };
	}

	return { scheduler, receive, status, send };
}
