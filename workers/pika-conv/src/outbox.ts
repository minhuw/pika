import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { buildEdgeInternalUrl, sha256Hex, signCloudConvHeaders, utf8ByteLength } from "./auth.ts";
import type { ServiceBindingBudget } from "./limits.ts";
import { makeOversizedLineStub } from "./projector.ts";
import { chunkArray } from "./rescue.ts";
import {
	DEFAULT_MAX_BATCH_LINES,
	type Env,
	type HostMetaRow,
	MAX_INLINE_BATCH_JSON_BYTES,
	MAX_INLINE_BATCH_WIRE_BYTES,
	MAX_OUTBOX_RECOMPUTE_BYTES,
	MAX_SQLITE_BIND_PARAMS,
	type OutboxMetaRow,
	type OutboxRow,
	type StagedRefRow,
	type WatermarkRow,
} from "./types.ts";

export interface OutboxFlushCallbacks {
	env: Env;
	db: SqliteDatabase;
	budget: ServiceBindingBudget;
	now: () => number;
	isPurged: () => boolean;
	fetchConfig: () => Promise<{ status: number; body: Record<string, unknown> | null }>;
	/**
	 * Optional legacy hook for direct unit tests; `ConversationDO` leaves this unset and
	 * executes `#executePurge()` AFTER `#flushInFlight` settles using `result.purgeConfirmed`
	 * so purge cleanup never self-waits on `#flushInFlight` (Astra P2-03).
	 */
	onPurgeConfirmed?: () => Promise<void>;
	onConfigConverge: (cfg: Record<string, unknown>) => Promise<void>;
}

export interface PurgeConfirmedIdentity {
	conversationId: string;
	initNonce: string;
}

export interface OutboxFlushResult {
	progressed: boolean;
	purged?: boolean;
	purgeConfirmed?: PurgeConfirmedIdentity;
	sealed?: boolean;
	exhaustedBudget?: boolean;
}

const BACKOFF_MIN_MS = 5_000;
const BACKOFF_MAX_MS = 300_000;

export function computeBackoffMs(attempt: number, retryAfterHeader?: string | null): number {
	if (retryAfterHeader) {
		const trimmed = retryAfterHeader.trim();
		if (/^\d+$/.test(trimmed)) {
			const secs = Number(trimmed);
			if (Number.isFinite(secs) && secs >= 0) {
				return Math.min(BACKOFF_MAX_MS, Math.max(1_000, secs * 1_000));
			}
		} else {
			const dateMs = Date.parse(trimmed);
			if (Number.isFinite(dateMs)) {
				const delta = dateMs - Date.now();
				if (delta > 0) return Math.min(BACKOFF_MAX_MS, Math.max(1_000, delta));
			}
		}
	}
	const exp = BACKOFF_MIN_MS * 2 ** Math.min(6, Math.max(0, attempt));
	return Math.min(BACKOFF_MAX_MS, exp);
}

function parseJsonSafe(text: string): Record<string, unknown> | null {
	if (!text) return null;
	try {
		const parsed = JSON.parse(text) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
		return null;
	} catch {
		return null;
	}
}

function extractErrorCode(body: Record<string, unknown> | null): string {
	if (!body) return "";
	if (typeof body.error === "string") return body.error;
	if (body.error && typeof body.error === "object" && !Array.isArray(body.error)) {
		const nested = (body.error as { code?: unknown }).code;
		if (typeof nested === "string") return nested;
	}
	if (typeof body.code === "string") return body.code;
	return "";
}

const TRANSPORT_400_CODES = new Set(["invalid_json", "invalid_gzip", "empty_body", "batch_too_many_streams"]);

/**
 * Strictly explicit line-attributed pre-commit 400 error codes (RFC-010 P1-03).
 * Generic `"bad_request"` is explicitly EXCLUDED so request-level or ambiguous 400s
 * can NEVER bisect and overwrite original archive lines with stubs!
 */
const LINE_ATTRIBUTED_400_CODES = new Set(["invalid_staged_line", "invalid_staged_utf8", "invalid_jsonl_line"]);

/**
 * Checks whether a line-attributed `400` response carries any indication that the server's
 * stream length disagrees with `expectedOffset` or that the offset may already be committed.
 */
function hasAuthoritativeUncommittedProof(
	body: Record<string, unknown> | null,
	expectedOffset: number,
	hadPriorUncertain: boolean,
): { ok: true } | { ok: false; reason: string } {
	if (hadPriorUncertain) {
		return { ok: false, reason: "prior_uncertain_inflight_request" };
	}
	if (!body) {
		return { ok: false, reason: "missing_structured_error_body" };
	}
	const details =
		body.details && typeof body.details === "object" && !Array.isArray(body.details) ? (body.details as Record<string, unknown>) : body;
	if (body.committed === true || details.committed === true) {
		return { ok: false, reason: "server_reported_committed" };
	}
	const reportedOffset =
		details.committedLength ??
		details.serverLength ??
		details.length ??
		details.offset ??
		body.committedLength ??
		body.serverLength ??
		body.length ??
		body.offset;
	if (reportedOffset !== undefined && reportedOffset !== null) {
		if (typeof reportedOffset !== "number" || !Number.isSafeInteger(reportedOffset) || reportedOffset !== expectedOffset) {
			return { ok: false, reason: `server_offset_mismatch:${String(reportedOffset)}!=${expectedOffset}` };
		}
	}
	return { ok: true };
}

/**
 * Verifies exact `(session_id, archive_epoch, acked_offset, flush_gen)` 4-tuple inside a tx
 * before committing any outbox ACK or error transition (RFC-010 §4.2.4 item 4).
 */
async function verifyFourTuple(
	tx: Pick<SqliteDatabase, "get">,
	captured: { sessionId: string; epoch: number; ackedOffset: number; flushGen: number },
): Promise<{ meta: HostMetaRow; wm: WatermarkRow } | null> {
	const meta = await tx.get<HostMetaRow>(`SELECT * FROM host_meta WHERE singleton = 1`);
	const wm = await tx.get<WatermarkRow>(`SELECT * FROM host_archive_watermarks WHERE singleton = 1`);
	if (!meta || !wm) return null;
	if (
		meta.session_id !== captured.sessionId ||
		meta.archive_epoch !== captured.epoch ||
		wm.acked_offset !== captured.ackedOffset ||
		meta.flush_gen !== captured.flushGen
	) {
		return null;
	}
	return { meta, wm };
}

/**
 * Runs up to `MAX_SB_CALLS_FLUSH` bounded outbox flush iterations obeying every algebraic
 * invariant and every row of the RFC-010 §4.2.4 HTTP status & error handling matrix.
 */
export async function flushArchiveOutbox(cb: OutboxFlushCallbacks): Promise<OutboxFlushResult> {
	let progressed = false;

	for (;;) {
		if (cb.isPurged()) return { progressed };

		const meta = await cb.db.get<HostMetaRow>(`SELECT * FROM host_meta WHERE singleton = 1`);
		const wm = await cb.db.get<WatermarkRow>(`SELECT * FROM host_archive_watermarks WHERE singleton = 1`);
		if (!meta || !wm) return { progressed };
		if (meta.sealed === 1 || meta.archive_state === "desynced") return { progressed };

		const nowMs = cb.now();
		if (meta.next_archive_retry_at !== null && meta.next_archive_retry_at > nowMs) {
			return { progressed };
		}

		// Metadata-first prefix selection (`LIMIT maxLines + 1` to validate immediate neighbor offset
		// contiguity even when `maxLines === 1`, while capping the batch to `maxLines`; Astra P2-05).
		const maxLines = Math.max(1, Math.min(DEFAULT_MAX_BATCH_LINES, meta.current_max_batch_lines || DEFAULT_MAX_BATCH_LINES));
		const probeMetaRows = await cb.db.all<OutboxMetaRow>(
			`SELECT outbox_seq, byte_offset, wire_bytes FROM host_archive_outbox ORDER BY outbox_seq ASC LIMIT ?`,
			maxLines + 1,
		);
		if (probeMetaRows.length === 0) {
			return { progressed };
		}

		// Verify strict algebraic offset contiguity across EVERY probed row before sending (Astra P2-05):
		// `row[0].byte_offset === wm.acked_offset`, `wire_bytes > 0`, and `row[i].byte_offset + row[i].wire_bytes === row[i+1].byte_offset`!
		let expectedOffset = wm.acked_offset;
		for (const row of probeMetaRows) {
			if (
				!Number.isSafeInteger(row.byte_offset) ||
				!Number.isSafeInteger(row.wire_bytes) ||
				row.wire_bytes <= 0 ||
				row.byte_offset !== expectedOffset
			) {
				await cb.db.transaction(async (tx) => {
					await tx.run(
						`UPDATE host_meta
						 SET archive_state = 'desynced',
						     meta_dirty = 1,
						     meta_dirty_gen = meta_dirty_gen + 1,
						     last_error = ?
						 WHERE singleton = 1`,
						`outbox_offset_mismatch:seq_${row.outbox_seq}:${row.byte_offset}!=${expectedOffset}`,
					);
				});
				return { progressed };
			}
			expectedOffset += row.wire_bytes;
		}
		const metaRows = probeMetaRows.slice(0, maxLines);

		// Select prefix fitting `sum(wire_bytes) <= 1 MiB` (always at least 1 row)
		const chosenMeta: OutboxMetaRow[] = [];
		let sumWire = 0;
		for (const row of metaRows) {
			if (chosenMeta.length > 0 && sumWire + row.wire_bytes > MAX_INLINE_BATCH_WIRE_BYTES) {
				break;
			}
			chosenMeta.push(row);
			sumWire += row.wire_bytes;
		}

		const chosenSeqs = chosenMeta.map((r) => r.outbox_seq);
		const loadedRows: OutboxRow[] = [];
		for (const seqChunk of chunkArray(chosenSeqs, MAX_SQLITE_BIND_PARAMS)) {
			const placeholders = seqChunk.map(() => "?").join(", ");
			const part = await cb.db.all<OutboxRow>(
				`SELECT outbox_seq, byte_offset, wire_bytes, line_utf8 FROM host_archive_outbox WHERE outbox_seq IN (${placeholders}) ORDER BY outbox_seq ASC`,
				...seqChunk,
			);
			loadedRows.push(...part);
		}
		if (loadedRows.length === 0) return { progressed };

		const streamKey = `session:${meta.session_id}`;
		const captured = {
			sessionId: meta.session_id,
			epoch: meta.archive_epoch,
			ackedOffset: wm.acked_offset,
			flushGen: meta.flush_gen,
		};
		const hadPriorUncertain =
			meta.uncertain_ingest_offset !== null &&
			meta.uncertain_ingest_offset !== undefined &&
			meta.uncertain_ingest_offset === captured.ackedOffset;

		// Decide inline batch vs single-line staging respecting actual JSON <= 2 MiB
		let batchRows: OutboxRow[] = [];
		let useStaged = false;

		const buildInlinePayload = (rows: OutboxRow[]) =>
			JSON.stringify({
				streams: [
					{
						key: streamKey,
						kind: "session",
						offset: captured.ackedOffset,
						lines: rows.map((r) => r.line_utf8),
						meta: { kind: "conversation" },
					},
				],
			});

		let payloadStr = "";
		for (const row of loadedRows) {
			const candidate = [...batchRows, row];
			const candidatePayload = buildInlinePayload(candidate);
			if (
				utf8ByteLength(candidatePayload) <= MAX_INLINE_BATCH_JSON_BYTES &&
				candidate.reduce((s, r) => s + r.wire_bytes, 0) <= MAX_INLINE_BATCH_WIRE_BYTES
			) {
				batchRows = candidate;
				payloadStr = candidatePayload;
			} else {
				if (batchRows.length === 0) {
					// Single line exceeds inline cap -> stage it!
					batchRows = [row];
					useStaged = true;
				}
				break;
			}
		}

		const batchEndOff = batchRows.at(-1)!.byte_offset + batchRows.at(-1)!.wire_bytes;

		if (useStaged) {
			const solo = batchRows[0]!;
			const canonicalBytes = new TextEncoder().encode(`${solo.line_utf8}\n`);
			const expectedSha = await sha256Hex(canonicalBytes);

			let staged = await cb.db.get<StagedRefRow>(
				`SELECT outbox_seq, sha256, staged_key, raw_bytes FROM host_staged_refs WHERE outbox_seq = ?`,
				solo.outbox_seq,
			);
			if (!staged || staged.sha256 !== expectedSha || staged.raw_bytes !== canonicalBytes.byteLength) {
				if (!cb.budget.tryConsume("flush")) {
					return { progressed, exhaustedBudget: true };
				}
				const stageRelPath = "/__internal/cloud-conv/ingest/stage-line";
				const stageUrl = buildEdgeInternalUrl(cb.env.PIKA_BASE_PATH, meta.uid, stageRelPath);
				let stageHeaders: Record<string, string>;
				try {
					stageHeaders = await signCloudConvHeaders(cb.env, {
						dir: "c2e",
						uid: meta.uid,
						convId: meta.conversation_id,
						method: "PUT",
						relPath: stageRelPath,
						nowMs: cb.now(),
					});
				} catch {
					await scheduleArchivePause(cb, captured, null, "missing_hmac_secret");
					return { progressed };
				}

				let stageResp: Response;
				try {
					stageResp = await cb.env.PIKA_EDGE.fetch(stageUrl, {
						method: "PUT",
						headers: {
							...stageHeaders,
							"content-type": "text/plain; charset=utf-8",
						},
						body: canonicalBytes,
					});
				} catch {
					await scheduleArchivePause(cb, captured, null, "stage_line_network_error");
					return { progressed };
				}

				const stageText = await stageResp.text().catch(() => "");
				const stageBody = parseJsonSafe(stageText);
				if (stageResp.status === 410) {
					const handled = await handle410(cb, meta, stageBody);
					return {
						progressed,
						purged: handled.status === "purged",
						...(handled.purgeConfirmed ? { purgeConfirmed: handled.purgeConfirmed } : {}),
					};
				}
				if (!stageResp.ok) {
					const outcome = await handleFlushFailure(
						cb,
						meta,
						captured,
						batchRows,
						stageResp.status,
						stageBody,
						stageResp.headers.get("retry-after"),
						true,
						hadPriorUncertain,
					);
					if (outcome.retryImmediately) continue;
					return {
						progressed,
						purged: outcome.purged,
						...(outcome.purgeConfirmed ? { purgeConfirmed: outcome.purgeConfirmed } : {}),
						sealed: outcome.sealed,
					};
				}

				const stagedKey = typeof stageBody?.stagedKey === "string" ? stageBody.stagedKey : "";
				const rawBytes = Number(stageBody?.rawBytes ?? stageBody?.wireBytes ?? canonicalBytes.byteLength);
				const sha256 = typeof stageBody?.sha256 === "string" ? stageBody.sha256 : expectedSha;
				if (!stagedKey || sha256 !== expectedSha || rawBytes !== canonicalBytes.byteLength) {
					await scheduleArchivePause(cb, captured, null, "stage_line_malformed_response");
					return { progressed };
				}
				staged = { outbox_seq: solo.outbox_seq, sha256, staged_key: stagedKey, raw_bytes: rawBytes };
				await cb.db.transaction(async (tx) => {
					const ok = await verifyFourTuple(tx, captured);
					if (!ok) return;
					await tx.run(
						`INSERT OR REPLACE INTO host_staged_refs (outbox_seq, sha256, staged_key, raw_bytes) VALUES (?, ?, ?, ?)`,
						staged!.outbox_seq,
						staged!.sha256,
						staged!.staged_key,
						staged!.raw_bytes,
					);
				});
			}

			payloadStr = JSON.stringify({
				streams: [
					{
						key: streamKey,
						kind: "session",
						offset: captured.ackedOffset,
						lines: [],
						stagedLines: [
							{
								stagedKey: staged.staged_key,
								rawBytes: staged.raw_bytes,
								sha256: staged.sha256,
							},
						],
						meta: { kind: "conversation" },
					},
				],
			});
		}

		if (!cb.budget.tryConsume("flush")) {
			return { progressed, exhaustedBudget: true };
		}

		// Record in-flight offset BEFORE sending POST /ingest/batch so even a crash mid-fetch
		// leaves `uncertain_ingest_offset` set and prevents unsafe single-line stubbing (P1-03).
		const marked = await cb.db.transaction(async (tx): Promise<boolean> => {
			const checked = await verifyFourTuple(tx, captured);
			if (!checked) return false;
			await tx.run(`UPDATE host_meta SET uncertain_ingest_offset = ? WHERE singleton = 1`, captured.ackedOffset);
			return true;
		});
		if (!marked) return { progressed };

		const batchRelPath = "/__internal/cloud-conv/ingest/batch";
		const batchUrl = buildEdgeInternalUrl(cb.env.PIKA_BASE_PATH, meta.uid, batchRelPath);
		let batchHeaders: Record<string, string>;
		try {
			batchHeaders = await signCloudConvHeaders(cb.env, {
				dir: "c2e",
				uid: meta.uid,
				convId: meta.conversation_id,
				method: "POST",
				relPath: batchRelPath,
				scopeExtra: String(captured.epoch),
				nowMs: cb.now(),
			});
		} catch {
			await scheduleArchivePause(cb, captured, null, "missing_hmac_secret");
			return { progressed };
		}

		let resp: Response;
		try {
			resp = await cb.env.PIKA_EDGE.fetch(batchUrl, {
				method: "POST",
				headers: {
					...batchHeaders,
					"content-type": "application/json; charset=utf-8",
				},
				body: payloadStr,
			});
		} catch {
			await scheduleArchivePause(cb, captured, null, "ingest_batch_network_error");
			return { progressed };
		}

		const respText = await resp.text().catch(() => "");
		const respBody = parseJsonSafe(respText);

		// Row 1: `410 conversation_deleted` checked FIRST!
		if (resp.status === 410) {
			const handled = await handle410(cb, meta, respBody);
			return {
				progressed,
				purged: handled.status === "purged",
				...(handled.purgeConfirmed ? { purgeConfirmed: handled.purgeConfirmed } : {}),
			};
		}

		// Row 2 & 3: `200 OK`
		if (resp.status === 200) {
			// Check `deletedStreams` BEFORE `resp.streams[key]`!
			const deletedStreams = Array.isArray(respBody?.deletedStreams)
				? (respBody!.deletedStreams as unknown[]).filter((s): s is string => typeof s === "string")
				: [];
			if (deletedStreams.includes(streamKey)) {
				// Keep outbox intact! Query GET /config: matching 410 -> purge; else desynced!
				if (cb.budget.canConsume("general")) {
					const cfgRes = await cb.fetchConfig();
					if (cfgRes.status === 410) {
						const handled = await handle410(cb, meta, cfgRes.body);
						return {
							progressed,
							purged: handled.status === "purged",
							...(handled.purgeConfirmed ? { purgeConfirmed: handled.purgeConfirmed } : {}),
						};
					}
				}
				await cb.db.transaction(async (tx) => {
					const checked = await verifyFourTuple(tx, captured);
					if (!checked) return;
					await tx.run(
						`UPDATE host_meta
						 SET archive_state = 'desynced',
						     meta_dirty = 1,
						     meta_dirty_gen = meta_dirty_gen + 1,
						     last_error = 'stream_deleted_on_server'
						 WHERE singleton = 1`,
					);
				});
				return { progressed };
			}

			// Parse `serverLen = resp.streams?.["session:" + capturedSessionId]?.length`
			const streamsMap =
				respBody?.streams && typeof respBody.streams === "object" && !Array.isArray(respBody.streams)
					? (respBody.streams as Record<string, { length?: unknown }>)
					: null;
			const serverLen = streamsMap?.[streamKey]?.length;

			const ackOutcome = await cb.db.transaction(async (tx): Promise<"advanced" | "zero_progress" | "desynced" | "discarded"> => {
				const checked = await verifyFourTuple(tx, captured);
				if (!checked) return "discarded";
				const { meta: curMeta, wm: curWm } = checked;

				if (typeof serverLen !== "number" || !Number.isSafeInteger(serverLen) || serverLen < 0) {
					await tx.run(
						`UPDATE host_meta
						 SET archive_state = 'desynced',
						     meta_dirty = 1,
						     meta_dirty_gen = meta_dirty_gen + 1,
						     last_error = 'malformed_server_length'
						 WHERE singleton = 1`,
					);
					return "desynced";
				}
				if (serverLen < curWm.acked_offset || serverLen > curWm.next_byte_offset) {
					await tx.run(
						`UPDATE host_meta
						 SET archive_state = 'desynced',
						     meta_dirty = 1,
						     meta_dirty_gen = meta_dirty_gen + 1,
						     last_error = ?
						 WHERE singleton = 1`,
						`server_len_out_of_range:${serverLen}`,
					);
					return "desynced";
				}
				if (serverLen === curWm.acked_offset) {
					const nextZero = curMeta.zero_progress_count + 1;
					const nextState = nextZero >= 8 ? "desynced" : "paused";
					const retryAt = nextState === "desynced" ? null : cb.now() + computeBackoffMs(nextZero - 1);
					await tx.run(
						`UPDATE host_meta
						 SET zero_progress_count = ?,
						     archive_state = ?,
						     meta_dirty = 1,
						     meta_dirty_gen = meta_dirty_gen + 1,
						     next_archive_retry_at = ?,
						     last_error = 'zero_progress'
						 WHERE singleton = 1`,
						nextZero,
						nextState,
						retryAt,
					);
					return nextState === "desynced" ? "desynced" : "zero_progress";
				}

				// Verify `serverLen` matches an EXACT known local outbox row end boundary EVEN WHEN `serverLen > batchEndOff`!
				const matchesRowEnd =
					serverLen === curWm.next_byte_offset ||
					(await tx.get<{ outbox_seq: number }>(
						`SELECT outbox_seq FROM host_archive_outbox WHERE byte_offset + wire_bytes = ? LIMIT 1`,
						serverLen,
					)) !== undefined;

				if (!matchesRowEnd) {
					await tx.run(
						`UPDATE host_meta
						 SET archive_state = 'desynced',
						     meta_dirty = 1,
						     meta_dirty_gen = meta_dirty_gen + 1,
						     last_error = ?
						 WHERE singleton = 1`,
						`mid_line_server_len:${serverLen}`,
					);
					return "desynced";
				}

				const newAcked = Math.min(serverLen, batchEndOff);
				// Re-verify contiguous offset chain inside the ACK tx and collect ONLY exact verified
				// `outbox_seq` rows up to `newAcked` — NEVER delete by `byte_offset + wire_bytes <= ?`
				// so corrupted duplicate offsets (e.g. `[0, 0, 16]`) cannot delete extra rows (Astra P2-05)!
				const lastBatchSeq = batchRows.at(-1)!.outbox_seq;
				const txHeadRows = await tx.all<OutboxMetaRow>(
					`SELECT outbox_seq, byte_offset, wire_bytes
					 FROM host_archive_outbox
					 WHERE outbox_seq <= ?
					 ORDER BY outbox_seq ASC`,
					lastBatchSeq,
				);
				const verifiedAckSeqs: number[] = [];
				let chainCursor = curWm.acked_offset;
				let chainCorruptReason: string | null = null;
				for (const row of txHeadRows) {
					if (
						!Number.isSafeInteger(row.byte_offset) ||
						!Number.isSafeInteger(row.wire_bytes) ||
						row.wire_bytes <= 0 ||
						row.byte_offset !== chainCursor
					) {
						chainCorruptReason = `outbox_ack_chain_corrupt:seq_${row.outbox_seq}:${row.byte_offset}!=${chainCursor}`;
						break;
					}
					const rowEnd = row.byte_offset + row.wire_bytes;
					chainCursor = rowEnd;
					if (rowEnd <= newAcked) {
						verifiedAckSeqs.push(row.outbox_seq);
					}
					if (rowEnd >= newAcked) {
						break;
					}
				}
				if (!chainCorruptReason && (verifiedAckSeqs.length === 0 || chainCursor !== newAcked)) {
					chainCorruptReason = `outbox_ack_boundary_mismatch:${chainCursor}!=${newAcked}`;
				}
				if (!chainCorruptReason) {
					const lastVerifiedSeq = verifiedAckSeqs.at(-1)!;
					const nextAfterAck = await tx.get<OutboxMetaRow>(
						`SELECT outbox_seq, byte_offset, wire_bytes
						 FROM host_archive_outbox
						 WHERE outbox_seq > ?
						 ORDER BY outbox_seq ASC
						 LIMIT 1`,
						lastVerifiedSeq,
					);
					if (
						nextAfterAck &&
						(!Number.isSafeInteger(nextAfterAck.byte_offset) ||
							!Number.isSafeInteger(nextAfterAck.wire_bytes) ||
							nextAfterAck.wire_bytes <= 0 ||
							nextAfterAck.byte_offset !== newAcked)
					) {
						chainCorruptReason = `outbox_next_offset_corrupt:seq_${nextAfterAck.outbox_seq}:${nextAfterAck.byte_offset}!=${newAcked}`;
					}
				}
				if (chainCorruptReason) {
					await tx.run(
						`UPDATE host_meta
						 SET archive_state = 'desynced',
						     meta_dirty = 1,
						     meta_dirty_gen = meta_dirty_gen + 1,
						     last_error = ?
						 WHERE singleton = 1`,
						chainCorruptReason.slice(0, 256),
					);
					return "desynced";
				}

				for (const seqChunk of chunkArray(verifiedAckSeqs, MAX_SQLITE_BIND_PARAMS)) {
					const placeholders = seqChunk.map(() => "?").join(", ");
					await tx.run(`DELETE FROM host_staged_refs WHERE outbox_seq IN (${placeholders})`, ...seqChunk);
					await tx.run(`DELETE FROM host_archive_outbox WHERE outbox_seq IN (${placeholders})`, ...seqChunk);
				}
				const newOutboxBytes = Math.max(0, curWm.next_byte_offset - newAcked);
				await tx.run(`UPDATE host_archive_watermarks SET acked_offset = ?, outbox_bytes = ? WHERE singleton = 1`, newAcked, newOutboxBytes);

				let nextMaxLines = curMeta.current_max_batch_lines || DEFAULT_MAX_BATCH_LINES;
				let nextOkBatches = curMeta.ok_batches_since_halve + 1;
				if (nextMaxLines < DEFAULT_MAX_BATCH_LINES && nextOkBatches >= 8) {
					nextMaxLines = Math.min(DEFAULT_MAX_BATCH_LINES, nextMaxLines * 2);
					nextOkBatches = 0;
				}
				const nextArchiveState = newOutboxBytes === 0 ? "ok" : "pending";
				await tx.run(
					`UPDATE host_meta
					 SET zero_progress_count = 0,
					     reprepare_attempts = 0,
					     stage_retry_count = 0,
					     transport_400_count = 0,
					     same_500_count = 0,
					     last_500_offset = NULL,
					     archive_retry_attempts = 0,
					     uncertain_ingest_offset = NULL,
					     projection_blocked_until_ack = 0,
					     ok_batches_since_halve = ?,
					     current_max_batch_lines = ?,
					     next_archive_retry_at = NULL,
					     archive_state = ?,
					     meta_dirty = 1,
					     meta_dirty_gen = meta_dirty_gen + 1,
					     last_error = NULL
					 WHERE singleton = 1`,
					nextOkBatches,
					nextMaxLines,
					nextArchiveState,
				);
				return "advanced";
			});

			if (ackOutcome === "advanced") {
				progressed = true;
				continue;
			}
			return { progressed };
		}

		// Non-200 error matrix handling
		const outcome = await handleFlushFailure(
			cb,
			meta,
			captured,
			batchRows,
			resp.status,
			respBody,
			resp.headers.get("retry-after"),
			useStaged,
			hadPriorUncertain,
		);
		if (outcome.progressed) progressed = true;
		if (outcome.retryImmediately) continue;
		return {
			progressed,
			purged: outcome.purged,
			...(outcome.purgeConfirmed ? { purgeConfirmed: outcome.purgeConfirmed } : {}),
			sealed: outcome.sealed,
		};
	}
}

async function handle410(
	cb: OutboxFlushCallbacks,
	meta: HostMetaRow,
	body: Record<string, unknown> | null,
): Promise<{ status: "purged"; purgeConfirmed: PurgeConfirmedIdentity } | { status: "mismatch"; purgeConfirmed?: undefined }> {
	const respConvId = typeof body?.conversationId === "string" ? body.conversationId : "";
	const respNonce = typeof body?.initNonce === "string" ? body.initNonce : "";
	if (respConvId === meta.conversation_id && respNonce === meta.init_nonce) {
		if (cb.onPurgeConfirmed) {
			await cb.onPurgeConfirmed();
		}
		return {
			status: "purged",
			purgeConfirmed: { conversationId: respConvId, initNonce: respNonce },
		};
	}
	await cb.db.transaction(async (tx) => {
		await tx.run(
			`UPDATE host_meta
			 SET archive_state = 'paused',
			     meta_dirty = 1,
			     meta_dirty_gen = meta_dirty_gen + 1,
			     next_archive_retry_at = ?,
			     archive_retry_attempts = archive_retry_attempts + 1,
			     last_error = '410_identity_mismatch'
			 WHERE singleton = 1`,
			cb.now() + BACKOFF_MAX_MS,
		);
	});
	return { status: "mismatch" };
}

async function scheduleArchivePause(
	cb: OutboxFlushCallbacks,
	captured: { sessionId: string; epoch: number; ackedOffset: number; flushGen: number },
	retryAfter: string | null,
	reason: string,
): Promise<void> {
	await cb.db.transaction(async (tx) => {
		const checked = await verifyFourTuple(tx, captured);
		if (!checked) return;
		const curAttempts = checked.meta.archive_retry_attempts ?? 0;
		const delay = computeBackoffMs(curAttempts, retryAfter);
		await tx.run(
			`UPDATE host_meta
			 SET archive_state = 'paused',
			     meta_dirty = 1,
			     meta_dirty_gen = meta_dirty_gen + 1,
			     archive_retry_attempts = ?,
			     next_archive_retry_at = ?,
			     last_error = ?
			 WHERE singleton = 1`,
			curAttempts + 1,
			cb.now() + delay,
			reason.slice(0, 256),
		);
	});
}

async function handleFlushFailure(
	cb: OutboxFlushCallbacks,
	meta: HostMetaRow,
	captured: { sessionId: string; epoch: number; ackedOffset: number; flushGen: number },
	batchRows: OutboxRow[],
	status: number,
	body: Record<string, unknown> | null,
	retryAfter: string | null,
	wasStaged: boolean,
	hadPriorUncertain: boolean,
): Promise<{
	retryImmediately: boolean;
	progressed?: boolean;
	purged?: boolean;
	purgeConfirmed?: PurgeConfirmedIdentity;
	sealed?: boolean;
}> {
	const code = extractErrorCode(body);

	// 400 handling (strict line-attributed proof vs never stubbing transport/generic/ambiguous 400s; P1-03)
	if (status === 400) {
		if (code === "unsupported_protocol_version") {
			await cb.db.transaction(async (tx) => {
				const checked = await verifyFourTuple(tx, captured);
				if (!checked) return;
				await tx.run(
					`UPDATE host_meta
					 SET archive_state = 'desynced',
					     meta_dirty = 1,
					     meta_dirty_gen = meta_dirty_gen + 1,
					     last_error = 'unsupported_protocol_version'
					 WHERE singleton = 1`,
				);
			});
			return { retryImmediately: false };
		}

		if (TRANSPORT_400_CODES.has(code)) {
			await cb.db.transaction(async (tx) => {
				const checked = await verifyFourTuple(tx, captured);
				if (!checked) return;
				const nextCount = checked.meta.transport_400_count + 1;
				const nextState = nextCount >= 8 ? "desynced" : "paused";
				const retryAt = nextState === "desynced" ? null : cb.now() + computeBackoffMs(nextCount - 1);
				await tx.run(
					`UPDATE host_meta
					 SET transport_400_count = ?,
					     archive_retry_attempts = archive_retry_attempts + 1,
					     archive_state = ?,
					     meta_dirty = 1,
					     meta_dirty_gen = meta_dirty_gen + 1,
					     next_archive_retry_at = ?,
					     last_error = ?
					 WHERE singleton = 1`,
					nextCount,
					nextState,
					retryAt,
					`transport_400:${code}`,
				);
			});
			return { retryImmediately: false };
		}

		if (LINE_ATTRIBUTED_400_CODES.has(code)) {
			const proof = hasAuthoritativeUncommittedProof(body, captured.ackedOffset, hadPriorUncertain);
			if (!proof.ok) {
				await cb.db.transaction(async (tx) => {
					const checked = await verifyFourTuple(tx, captured);
					if (!checked) return;
					await tx.run(
						`UPDATE host_meta
						 SET archive_state = 'desynced',
						     meta_dirty = 1,
						     meta_dirty_gen = meta_dirty_gen + 1,
						     last_error = ?
						 WHERE singleton = 1`,
						`line_400_unproven:${code}:${proof.reason}`.slice(0, 256),
					);
				});
				return { retryImmediately: false };
			}

			if (batchRows.length > 1) {
				const half = Math.max(1, Math.floor(batchRows.length / 2));
				await cb.db.transaction(async (tx) => {
					const checked = await verifyFourTuple(tx, captured);
					if (!checked) return;
					await tx.run(
						`UPDATE host_meta
						 SET current_max_batch_lines = ?,
						     ok_batches_since_halve = 0,
						     uncertain_ingest_offset = NULL
						 WHERE singleton = 1`,
						half,
					);
				});
				return { retryImmediately: true };
			}

			// Single line: ONLY stub + recompute suffix offsets + bump flush_gen if remaining outbox <= 4 MiB!
			const solo = batchRows[0]!;
			const stubResult = await cb.db.transaction(async (tx): Promise<"stubbed" | "desynced" | "discarded"> => {
				const checked = await verifyFourTuple(tx, captured);
				if (!checked) return "discarded";
				if (checked.wm.outbox_bytes > MAX_OUTBOX_RECOMPUTE_BYTES) {
					await tx.run(
						`UPDATE host_meta
						 SET archive_state = 'desynced',
						     meta_dirty = 1,
						     meta_dirty_gen = meta_dirty_gen + 1,
						     last_error = ?
						 WHERE singleton = 1`,
						`line_400_outbox_too_large:${code}`,
					);
					return "desynced";
				}
				const stub = makeOversizedLineStub(
					`stub_${solo.outbox_seq}`,
					null,
					new Date(cb.now()).toISOString(),
					"stubbed_invalid_line",
					solo.wire_bytes,
					solo.line_utf8.slice(0, 256),
				);
				await tx.run(`DELETE FROM host_staged_refs WHERE outbox_seq = ?`, solo.outbox_seq);
				await tx.run(
					`UPDATE host_archive_outbox SET line_utf8 = ?, wire_bytes = ? WHERE outbox_seq = ?`,
					stub.lineUtf8,
					stub.wireBytes,
					solo.outbox_seq,
				);
				// Recompute all suffix offsets strictly from `acked_offset`!
				const remaining = await tx.all<OutboxMetaRow>(
					`SELECT outbox_seq, byte_offset, wire_bytes FROM host_archive_outbox ORDER BY outbox_seq ASC`,
				);
				let cursor = checked.wm.acked_offset;
				for (const row of remaining) {
					if (row.byte_offset !== cursor) {
						await tx.run(`UPDATE host_archive_outbox SET byte_offset = ? WHERE outbox_seq = ?`, cursor, row.outbox_seq);
					}
					cursor += row.wire_bytes;
				}
				const newOutboxBytes = cursor - checked.wm.acked_offset;
				await tx.run(
					`UPDATE host_archive_watermarks SET next_byte_offset = ?, outbox_bytes = ? WHERE singleton = 1`,
					cursor,
					newOutboxBytes,
				);
				await tx.run(
					`UPDATE host_meta
					 SET flush_gen = flush_gen + 1,
					     uncertain_ingest_offset = NULL,
					     archive_retry_attempts = 0,
					     projection_blocked_until_ack = CASE WHEN ? < ? THEN 0 ELSE projection_blocked_until_ack END,
					     next_archive_retry_at = NULL
					 WHERE singleton = 1`,
					newOutboxBytes,
					checked.wm.outbox_bytes,
				);
				return "stubbed";
			});
			return { retryImmediately: stubResult === "stubbed", progressed: stubResult === "stubbed" };
		}

		// Unknown / generic 400 (including `"bad_request"`): NEVER stub! Preserve original line intact and
		// escalate to `desynced` + `meta_dirty = 1` (or backoff if transient) without overwriting outbox!
		await cb.db.transaction(async (tx) => {
			const checked = await verifyFourTuple(tx, captured);
			if (!checked) return;
			await tx.run(
				`UPDATE host_meta
				 SET archive_state = 'desynced',
				     meta_dirty = 1,
				     meta_dirty_gen = meta_dirty_gen + 1,
				     next_archive_retry_at = NULL,
				     last_error = ?
				 WHERE singleton = 1`,
				`unknown_400:${code || "bad_request"}`,
			);
		});
		return { retryImmediately: false };
	}

	// `404 staged_line_not_found`
	if (status === 404 && code === "staged_line_not_found") {
		const retry = await cb.db.transaction(async (tx): Promise<boolean> => {
			const checked = await verifyFourTuple(tx, captured);
			if (!checked) return false;
			if (wasStaged && batchRows[0]) {
				await tx.run(`DELETE FROM host_staged_refs WHERE outbox_seq = ?`, batchRows[0].outbox_seq);
			}
			const nextRetries = checked.meta.stage_retry_count + 1;
			if (nextRetries <= 3) {
				await tx.run(`UPDATE host_meta SET stage_retry_count = ?, uncertain_ingest_offset = NULL WHERE singleton = 1`, nextRetries);
				return true;
			}
			await tx.run(
				`UPDATE host_meta
				 SET stage_retry_count = ?,
				     archive_retry_attempts = archive_retry_attempts + 1,
				     archive_state = 'paused',
				     meta_dirty = 1,
				     meta_dirty_gen = meta_dirty_gen + 1,
				     next_archive_retry_at = ?,
				     last_error = 'staged_line_not_found'
				 WHERE singleton = 1`,
				nextRetries,
				cb.now() + computeBackoffMs(checked.meta.archive_retry_attempts ?? 0),
			);
			return false;
		});
		return { retryImmediately: retry };
	}

	// `409` variants
	if (status === 409) {
		if (code === "reprepare") {
			const retry = await cb.db.transaction(async (tx): Promise<boolean> => {
				const checked = await verifyFourTuple(tx, captured);
				if (!checked) return false;
				const next = checked.meta.reprepare_attempts + 1;
				if (next <= 8) {
					await tx.run(`UPDATE host_meta SET reprepare_attempts = ?, uncertain_ingest_offset = NULL WHERE singleton = 1`, next);
					return true;
				}
				await tx.run(
					`UPDATE host_meta
					 SET reprepare_attempts = ?,
					     archive_retry_attempts = archive_retry_attempts + 1,
					     archive_state = 'paused',
					     meta_dirty = 1,
					     meta_dirty_gen = meta_dirty_gen + 1,
					     next_archive_retry_at = ?,
					     last_error = 'reprepare_exhausted'
					 WHERE singleton = 1`,
					next,
					cb.now() + computeBackoffMs(checked.meta.archive_retry_attempts ?? 0),
				);
				return false;
			});
			return { retryImmediately: retry };
		}

		if (code === "staged_line_mismatch") {
			const retry = await cb.db.transaction(async (tx): Promise<boolean> => {
				const checked = await verifyFourTuple(tx, captured);
				if (!checked) return false;
				if (batchRows[0]) {
					await tx.run(`DELETE FROM host_staged_refs WHERE outbox_seq = ?`, batchRows[0].outbox_seq);
				}
				const next = checked.meta.stage_retry_count + 1;
				if (next <= 3) {
					await tx.run(`UPDATE host_meta SET stage_retry_count = ?, uncertain_ingest_offset = NULL WHERE singleton = 1`, next);
					return true;
				}
				await tx.run(
					`UPDATE host_meta
					 SET stage_retry_count = ?,
					     archive_state = 'desynced',
					     meta_dirty = 1,
					     meta_dirty_gen = meta_dirty_gen + 1,
					     last_error = 'staged_line_mismatch'
					 WHERE singleton = 1`,
					next,
				);
				return false;
			});
			return { retryImmediately: retry };
		}

		if (code === "stale_archive_epoch") {
			if (cb.budget.canConsume("general")) {
				const cfgRes = await cb.fetchConfig();
				if (cfgRes.status === 410) {
					const handled = await handle410(cb, meta, cfgRes.body);
					return {
						retryImmediately: false,
						purged: handled.status === "purged",
						...(handled.purgeConfirmed ? { purgeConfirmed: handled.purgeConfirmed } : {}),
					};
				}
				if (cfgRes.status === 200 && cfgRes.body) {
					await cb.onConfigConverge(cfgRes.body);
					return { retryImmediately: false, progressed: true };
				}
			}
			await scheduleArchivePause(cb, captured, retryAfter, "stale_archive_epoch");
			return { retryImmediately: false };
		}

		// Astra P0-01 / Opus P1-1: `conversation_seal_pending` is a transient pre-seal guard — NEVER
		// persist irreversible `sealed = 1`! Keep outbox intact and pause/retry until sealing resolves.
		if (code === "conversation_seal_pending") {
			await scheduleArchivePause(cb, captured, retryAfter, "conversation_seal_pending");
			return { retryImmediately: false };
		}

		// Opus P1-1 / Astra P0-01: Never persist `sealed = 1` solely from a `409 conversation_sealed`
		// ingest error (which could race or lack manifest state). Authoritatively confirm via `/config`
		// that `lifecycleState === "sealed"` first; otherwise pause & retry safely.
		if (code === "conversation_sealed") {
			if (cb.budget.canConsume("general")) {
				const cfgRes = await cb.fetchConfig();
				if (cfgRes.status === 410) {
					const handled = await handle410(cb, meta, cfgRes.body);
					return {
						retryImmediately: false,
						purged: handled.status === "purged",
						...(handled.purgeConfirmed ? { purgeConfirmed: handled.purgeConfirmed } : {}),
					};
				}
				if (cfgRes.status === 200 && cfgRes.body?.lifecycleState === "sealed") {
					await cb.db.transaction(async (tx) => {
						await tx.run(`UPDATE host_meta SET sealed = 1, next_archive_retry_at = NULL WHERE singleton = 1`);
					});
					return { retryImmediately: false, sealed: true };
				}
				if (cfgRes.status === 200 && cfgRes.body) {
					await cb.onConfigConverge(cfgRes.body);
				}
			}
			await scheduleArchivePause(cb, captured, retryAfter, "conversation_sealed");
			return { retryImmediately: false };
		}

		if (code === "gap") {
			const details = (body?.details && typeof body.details === "object" ? body.details : body) as Record<string, unknown> | null;
			const gapKey = typeof details?.key === "string" ? details.key : "";
			const gapLen = details?.length;
			const expectedKey = `session:${captured.sessionId}`;
			if (gapKey === expectedKey && typeof gapLen === "number" && Number.isSafeInteger(gapLen) && gapLen === 0) {
				await cb.db.transaction(async (tx) => {
					const checked = await verifyFourTuple(tx, captured);
					if (!checked) return;
					await tx.run(`DELETE FROM host_archive_outbox`);
					await tx.run(`DELETE FROM host_staged_refs`);
					await tx.run(`UPDATE host_archive_watermarks SET acked_offset = 0, next_byte_offset = 0, outbox_bytes = 0 WHERE singleton = 1`);
					await tx.run(
						`UPDATE host_meta
						 SET flush_gen = flush_gen + 1,
						     projected_entry_id = 0,
						     last_projected_pika_id = NULL,
						     last_snapshot_hash = NULL,
						     folded_system_json = NULL,
						     reset_system_after_compaction = 0,
						     zero_progress_count = 0,
						     reprepare_attempts = 0,
						     stage_retry_count = 0,
						     archive_retry_attempts = 0,
						     uncertain_ingest_offset = NULL,
						     projection_blocked_until_ack = 0,
						     next_archive_retry_at = NULL,
						     archive_state = 'pending',
						     meta_dirty = 1,
						     meta_dirty_gen = meta_dirty_gen + 1,
						     last_error = NULL
						 WHERE singleton = 1`,
					);
				});
				return { retryImmediately: false, progressed: true };
			}
			await cb.db.transaction(async (tx) => {
				const checked = await verifyFourTuple(tx, captured);
				if (!checked) return;
				await tx.run(
					`UPDATE host_meta
					 SET archive_state = 'desynced',
					     meta_dirty = 1,
					     meta_dirty_gen = meta_dirty_gen + 1,
					     last_error = ?
					 WHERE singleton = 1`,
					`gap:${gapKey}:${String(gapLen)}`,
				);
			});
			return { retryImmediately: false };
		}

		if (code === "conflict" || code === "storage_inconsistency") {
			await cb.db.transaction(async (tx) => {
				const checked = await verifyFourTuple(tx, captured);
				if (!checked) return;
				await tx.run(
					`UPDATE host_meta
					 SET archive_state = 'desynced',
					     meta_dirty = 1,
					     meta_dirty_gen = meta_dirty_gen + 1,
					     last_error = ?
					 WHERE singleton = 1`,
					code,
				);
			});
			return { retryImmediately: false };
		}
	}

	// Any `413`
	if (status === 413) {
		if (batchRows.length > 1) {
			const half = Math.max(1, Math.floor(batchRows.length / 2));
			await cb.db.transaction(async (tx) => {
				const checked = await verifyFourTuple(tx, captured);
				if (!checked) return;
				await tx.run(
					`UPDATE host_meta
					 SET current_max_batch_lines = ?,
					     ok_batches_since_halve = 0,
					     uncertain_ingest_offset = NULL
					 WHERE singleton = 1`,
					half,
				);
			});
			return { retryImmediately: true };
		}
		await cb.db.transaction(async (tx) => {
			const checked = await verifyFourTuple(tx, captured);
			if (!checked) return;
			await tx.run(
				`UPDATE host_meta
				 SET archive_state = 'desynced',
				     meta_dirty = 1,
				     meta_dirty_gen = meta_dirty_gen + 1,
				     last_error = 'solo_line_413'
				 WHERE singleton = 1`,
			);
		});
		return { retryImmediately: false };
	}

	// Transient `401`/`404 not_found`/`429`/`502`/`503`/`504`
	if (status === 401 || status === 404 || status === 429 || status === 502 || status === 503 || status === 504) {
		await scheduleArchivePause(cb, captured, retryAfter, `http_${status}:${code || "transient"}`);
		return { retryImmediately: false };
	}

	// Deterministic `403` -> escalate to `desynced`
	if (status === 403) {
		await cb.db.transaction(async (tx) => {
			const checked = await verifyFourTuple(tx, captured);
			if (!checked) return;
			await tx.run(
				`UPDATE host_meta
				 SET archive_state = 'desynced',
				     meta_dirty = 1,
				     meta_dirty_gen = meta_dirty_gen + 1,
				     last_error = ?
				 WHERE singleton = 1`,
				`http_403:${code || "forbidden"}`,
			);
		});
		return { retryImmediately: false };
	}

	// `500` or any unlisted/malformed response: backoff, escalating 8x identical 500 at same offset to `desynced`
	if (status === 500) {
		await cb.db.transaction(async (tx) => {
			const checked = await verifyFourTuple(tx, captured);
			if (!checked) return;
			const sameOff = checked.meta.last_500_offset === captured.ackedOffset;
			const nextCount = sameOff ? checked.meta.same_500_count + 1 : 1;
			const nextState = nextCount >= 8 ? "desynced" : "paused";
			const retryAt = nextState === "desynced" ? null : cb.now() + computeBackoffMs(nextCount - 1, retryAfter);
			await tx.run(
				`UPDATE host_meta
				 SET same_500_count = ?,
				     last_500_offset = ?,
				     archive_retry_attempts = archive_retry_attempts + 1,
				     archive_state = ?,
				     meta_dirty = 1,
				     meta_dirty_gen = meta_dirty_gen + 1,
				     next_archive_retry_at = ?,
				     last_error = ?
				 WHERE singleton = 1`,
				nextCount,
				captured.ackedOffset,
				nextState,
				retryAt,
				`http_500:${code || "internal"}`,
			);
		});
		return { retryImmediately: false };
	}

	// Default fallback for any other status
	await scheduleArchivePause(cb, captured, retryAfter, `http_${status}:${code || "unexpected"}`);
	return { retryImmediately: false };
}
