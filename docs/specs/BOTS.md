# Pika Bots v2 (Cloud-First on `PikaDO` + `ConversationDO`)

Single source of truth for **Pika Bots** in `0.11.0` across the control plane (`crates/pika-core`, `crates/pika-backend`, `crates/pika-server`, `workers/pika-edge` `PikaDO`), execution plane (`workers/pika-conv` `ConversationDO`), local daemon (`packages/pika-node`), and UI (`apps/web`, `apps/desktop`).

Per [`DOMAIN.md`](./DOMAIN.md), a **`Bot`** is a Delegated **Actor** (`actor:bot:<botId>`), not a node runtime kind. `pika-node` runs only core `kind: "agent"` processes; every Bot execution is a Cloud **`Conversation`** on `ConversationDO`. Cloud is strictly two layers (`PikaDO ↔ ConversationDO`) plus `DocumentDO` — there is no separate `BotDO` class and zero cross-DO Bot projections.

- **Availability:** Cloud Bots and Cloud Conversations are **always on whenever `PIKA_CONV` is bound**. Standalone `pika-server` without `PIKA_CONV` omits the `"cloud_bots"` health capability and returns `404 bots_cloud_required` on `/api/v1/bots*` and `/api/public/webhooks/*`.
- **Protocol:** wire/HTTP/WS changes ship with all components under `PROTOCOL_VERSION = 1` ([`COMPATIBILITY.md`](../../COMPATIBILITY.md)); releases are forward-only.
- **Formal models:** [`docs/specs/bots/tla/README.md`](./bots/tla/README.md) (`ApprovalToolPark.tla`, `BotPauseFence.tla`, `NodeControlTakeover.tla`, `InternalAdmissionInbox.tla`, `WaitLifecycle.tla`).

---

## 1. Retirement of Bot v1 (`0.11.0` Clean-Slate Cutover)

Bot v1 (node-hosted Bots, per-node `SOUL.md`/`MEMORY.md`, `bot_*` local tables, `bot.*` RPCs, and host reassignment) is deleted in `0.11.0`. `0.11.0` drops:

- Legacy `PikaDO` tables `bots` (node-hosted shape), `bot_automations`, `bot_webhooks`, `bot_webhook_deliveries`, `bot_runs`, and `bot_needs`, replaced by clean `0.11.0` tables via `Migration 1` (`migration:bots_v2_cutover`, `crates/pika-core/src/catalog/ddl.rs`).
- Legacy node sync endpoints `GET /api/node/sync/bots` and `/api/node/sync/bots/*`: they answer `410 bot_v1_retired` ("legacy node-hosted bot v1 sync endpoints are retired in 0.11.0; upgrade pika-node").
- Legacy owner endpoints `POST /api/v1/bots/:id/move` and `POST /api/v1/bots/:id/memory/undo`: both answer `410 bot_v1_retired`.
- `POST /api/v1/bots/:id/needs/:needId/resolve`: answers `409 approval_owned_by_conversation_do`; approvals belong exclusively to `ConversationDO` and are resolved through `POST /api/v1/attention/:id/resolve`.
- Local node Bot runtime files and state: `packages/pika-node/src/bot.ts`, `bot-scheduler.ts`, `packages/agent-modules/bot/`, local `node.sqlite` Bot tables (`bots`, `bot_automations`, `bot_runs`, `bot_needs`), and `$PIKA_NODE_HOME/bots/<botId>/` materialization.
- `kind: "bot"` from `AGENT_KINDS`; local node conversations (`profile: { kind: "conversation" }`, `conversation.updateTools`) also return `unsupported` and general Conversations run exclusively in Cloud.
- Legacy `selfdrive` module and `agent.spawn.selfdrive` field (retired earlier) remain absent.

`node.sqlite` keeps the legacy local Bot tables at `user_version = 1` until the first affirmative Cloud controller commit atomically drops them together with raising `user_version = 2` (see [`NODE.md`](./NODE.md) §8).

---

## 2. Control-Plane State (`PikaDO` SQLite)

All Bot control-plane state lives in per-tenant `PikaDO` SQLite alongside `settings`, `vault`, `memory_notes`, `attention_items`, `relay_rooms*`, `cloud_conversations`, and `nodes`. All timestamps are integer Unix milliseconds.

1. **`bots`** — `bot_id TEXT PRIMARY KEY`, `slug TEXT NOT NULL`, `name`, `description`, `avatar`, `soul_md` (`<= 8,192` UTF-8 bytes enforced at save time with `400 soul_too_large`), `preset TEXT NOT NULL DEFAULT 'proposer' CHECK (preset IN ('reader', 'proposer', 'operator'))`, `enabled`, `paused`, `bot_epoch INTEGER NOT NULL DEFAULT 1`, `default_model`, `default_thinking`, `budget_cap_usd_micros`, `budget_cap_tokens`, `budget_period` (`daily | monthly`, default `monthly`), `block_unpriced_models`, `created_at`, `updated_at`.
2. **`bot_slugs`** — `(slug TEXT PRIMARY KEY, bot_id TEXT NOT NULL, status TEXT CHECK (status IN ('active', 'tombstone')), slug_rev INTEGER, updated_at)`. There is no `UNIQUE(bot_id)`, so tombstones coexist beside active slugs. `valid_bot_slug` accepts `1..=64` characters of `[a-z0-9_-]` starting with `[a-z0-9]` and **reserves `all` and `everyone`** (case-insensitively). Renaming a Bot tombstones the old slug and activates the new one; `@<slug>` resolution matches only `status = 'active'` slugs and never tombstones or project names. Explicit colliding slugs return `409 slug_taken`; name-derived slugs get a deterministic 4-hex suffix.
3. **`bot_projects`** — `(bot_id, project_id)` `M:N` scope membership. Projects do not own Bots.
4. **`bot_automations`** — `id`, `bot_id`, `name`, `prompt` (`<= 64 KiB`), `trigger_kind` (`cron | interval | once | look_around`), `schedule_spec`, `timezone` (default `UTC`), `project_id`, `conversation_mode` (`persistent` default | `fresh`), `overlap_policy` (`skip` default | `queue_one`), `max_turns` (`1..=500`, default `24`), `enabled`, `revoked`, `missed_run_grace_min` (default `60`), `schedule_rev`, `next_run_at`, `last_conv_id`, `last_status`, `created_at`, `updated_at`. Maximum `128` automations per Bot (`400 too_many_automations`).
5. **`bot_schedule_claims`** — `(automation_id, schedule_rev, utc_slot_ms)` PK with `bot_id`, `conv_id`, `occurrence_id`, `admission_id`, `frozen_envelope_json`, `content_digest`, `bot_epoch`, `retry_until_ms`, `status` (`claimed | dispatched | settled | cancelled | once_completed`), timestamps.
6. **`bot_webhooks`** — `id`, `bot_id`, `automation_id?`, `name`, `provider` (`generic` default | `github`), `secret_enc` (AES-256-GCM encrypted at rest; never returned), `secret_preview`, `event_filter_json`, `project_id`, `enabled`, `created_at`, `updated_at`, `last_delivery_at`.
7. **`bot_webhook_outbox`** — `receipt_id TEXT PRIMARY KEY`, `webhook_id`, `bot_id`, `dedup_key`, `conv_id`, `frozen_admission_id`, `serialized_envelope`, `content_digest`, `status` (`pending | dispatched | settled | filtered | expired | dead_letter`), `expires_at`, timestamps, `UNIQUE (webhook_id, dedup_key)`.
8. **`bot_budget_ledger`** — `(bot_id, period_key)` PK with `usd_micros`, `tokens`, `unpriced_turns`, `updated_at`; **`bot_usage_sources`** — `source_key TEXT PRIMARY KEY` (`cloud:<convId>:<turnId>` or `node:<nodeId>:<sessionId>:<turnUuid>`), `bot_id`, `period_key`, `usd_micros`, `tokens`, `pricing_status` (`priced | unpriced`), `price_source_version`, `created_at`.
9. **`cloud_abort_outbox`** — `(conv_id, abort_epoch)` PK with `bot_id`, `status` (`pending | acked`), `attempts`, `next_retry_at`, `acked_at`, timestamps; **`bot_node_epoch_acks`** — `(node_id, bot_id)` PK with `acked_epoch`, `updated_at`.
10. **`waits`** — single-owner tenant-wide `32`-slot table strictly for `kind IN ('timer', 'node_online')` (`producer = 'pika_control'`), with `wait_id`, `conversation_id`, `bot_id?`, `target_node_id?`, `occurrence_id`, `state` (`active | waking_event | waking_deadline | settled_event | settled_deadline | cancelled | dead_letter`), `winner`, `outbox_body`, `deadline_ms`, `quota_held`, trigger/scope columns, timestamps. Default TTL `60 min`, max `24 h`.
11. **`revoked_node_tokens`** — `(token_hash, node_id, tenant_id, revoked_at)` tombstone written on node revocation so offline revoked nodes reliably receive `401 node_revoked`.
12. **`attention_items`** / **`attention_closed`** — the unified Needs-you projection and closed-item log (see §7).
13. **`cloud_agent_turn_bindings`**, **`cloud_agent_session_watermarks`**, **`cloud_agent_inbox`**, **`relay_cloud_deliveries`** — RFC-015 turn attribution, 3-sink callback inbox, and durable `#room` Bot delivery queue.
14. **`bot_items`** — `(bot_id, item_no)` PK with `title`, `status` (`planned | in_progress | waiting | done | cancelled`, checked in Rust), `origin_key` (`<convId>:<taskId>` from the Bot, `owner:<requestId>` from the owner), `created_at`, `updated_at`, `closed_at`, `links_json` (`agent:<nodeId>/<agentId>`, `doc:cloud:<id>`, `https://…`), `notes_json` (last 20, oldest first: `{ at, by, convId?, taskId?, status, text }`, where `status` is the item's status after that change), and `body`. `item_no` comes from the `bot_item_no:<botId>` counter so numbers are never used twice; a Bot keeps at most 200 open items (`400 too_many_items`), and deleting the Bot deletes its items and counter.

---

## 3. `SOUL.md` Persona-Only & Unified `memory_notes` (`bot:<botId>`)

- **`SOUL.md`** (`bots.soul_md`) holds persona and standing instructions only — never memory, never policy. Save-time cap is `<= 8,192` UTF-8 bytes (`400 soul_too_large`). First-turn Bot prompt budgets are separate, using conservative `ceil(UTF-8 bytes / 3)` estimates that include exact section tags/delimiters, the pinned language text (`Default response language: ...` plus `Keep code, identifiers, commands, and file paths unchanged.`), and the fixed `live_links` section (`workers/pika-conv/src/live-links.ts`, 202 chars and no more than 80 tokens):
  - **Persona & memory allowance (`4,096` estimated tokens):** `baseSystemPrompt + pinned language + live_links + SOUL.md + pinned memory_notes` (including the `<pinned_memory>` wrapper). Pinned excerpts truncate first to fit; if base + language + SOUL alone exceed `4,096`, admission fails fast with `400 prompt_budget_exceeded`.
  - **Tool schema ceiling (`12,288` estimated tokens, `BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS`):** selected registered tool schema declarations are validated independently; exceeding the ceiling fails `400 prompt_budget_exceeded` (`owner_doc_batch` still narrows explicitly to document/memory/bot tools first).
  - **Model-aware context admission:** Bot conversations reserve `maxTokens` plus the actual fixed persona tokens (base + language + live_links + SOUL) and actual selected schema tokens, requiring positive input headroom for active history, queued inputs, and the next message (excluding the persisted `pi.system` baseline already covered by the reserve, and deriving compaction trigger/keep-recent budgets from the same effective input headroom); tiny-context models that leave no viable input room are rejected (`400 prompt_budget_exceeded`) instead of admitting a doomed turn, and combined model + language PATCHes validate the prospective reserve before commit. Pinned memory prefixed into message content is counted once as message content, never double-charged in the fixed reserve. Plain Human conversations keep the fixed `4,096`-token system reserve and PATCH validation unchanged.
- **Memory** lives exclusively in `PikaDO` `memory_notes` + `memory_revisions` across scopes `user`, `project:<id>`, `bot:<botId>`, and `room:<room>`, with bounded Rust BM25 search (`crates/pika-core/src/memory_search.rs`), secret screening, and `dream` consolidation. There is no local `MEMORY.md`, no `prev_memory_md` undo snapshot, and no Bot memory sync endpoints.
- **Visibility** is snapshotted once on first turn as `bot_projects ∩ Conversation.projectId? ∩ trustClass`:
  - `trustClass = untrusted_external` takes strict precedence over `projectId`: auto-inject `SOUL.md` + pinned `bot:<botId>` only (never `user`, `project:*`, or `room:*` memory); direct `memory:bot_write` is `Deny`, so untrusted runs propose updates via `bot_propose_memory` (an `AttentionItem` of kind `bot_memory_proposal`) until owner approval.
  - `owner_trusted` with `projectId = proj_A`: auto-inject `SOUL.md` + pinned `bot:<botId>` + pinned `project:proj_A`; `memory:project_*` and `recall:read` are restricted strictly to `proj_A`.
  - `owner_trusted` with `projectId = null`: auto-inject `SOUL.md` + pinned `bot:<botId>` only; on-demand `memory_read` / `recall_search` may span whichever Projects are in the Bot's `bot_projects` list.

---

## 4. Lightweight IAM v1: 3 Presets × 7 Triggers (`RFC-014`)

Policy is evaluated **once in Cloud `PikaDO`** by two constant Rust tables in `crates/pika-core/src/policy.rs` (zero custom policy JSON DSL, zero glob matchers, zero duplicate TypeScript/Node evaluator):

- **`PRESET_TABLE`** — `3` Bot presets: `reader`, `proposer` *(default)*, `operator`.
- **`TRIGGER_TABLE`** — `7` trigger kinds: `owner_chat`, `owner_doc_batch`, `owner_schedule`, `look_around`, `room_mention_owner`, `room_mention_non_owner`, `external_webhook`.

**Formula:** `base = stricter(PRESET_TABLE[preset][capability], TRIGGER_TABLE[trigger_kind][capability])` (lattice `Deny < Ask < Allow`), followed by explicit Rust code scope checks:

- **`this doc` (`owner_doc_batch`):** on `targetDocId`, document capabilities use `base`; on any other Cloud Document, `doc:comment`/`propose`/`edit`/`script`/`upload` attenuate to at most `Ask` and `doc:delete` stays `Deny`.
- **`this room` (`room_mention_*`):** `room:read`, `room:post`, and `memory:room_read` apply only to `roomName == ctx.targetRoom` (other rooms `Deny`).
- **`own conversation`:** `conv:*` and `wait:manage` apply only to the actor's own `conversationId`.
- **`this project`:** `memory:project_*`, `recall:read`, and project-scoped Cloud Documents enforce `bot_projects` `M:N` membership intersected with `ctx.projectId?`.
- **`bot_item`:** maps to `memory:bot_write` (denied for look-around, webhooks, and foreign mentions) and is also denied in document batches, whose tool effects keep a fixed list (`document_*`, `memory_read`, `memory_save`, `bot_ask`, `bot_propose_memory`).
- **No Bot DM:** direct `relay_send` targeting `actor:bot:<id>` is unconditionally `Deny` in `0.11.0`; coordinate Bots through `#room`.
- **`Agent` ownership:** `agent:read`, `agent:send`, and `agent:stop` require matching `(actor, trustClass, projectId)` controller binding; `untrusted_external` may inspect/control only Agents spawned by its own `conversationId`.

### 4.1 Preset table (`Reader ≤ Proposer ≤ Operator`)

| Capability | Reader | Proposer *(default)* | Operator |
| --- | --- | --- | --- |
| `doc:list`, `doc:read`, `doc:comment` | `allow` | `allow` | `allow` |
| `doc:create`, `doc:propose`, `doc:upload` | `deny` | `allow` | `allow` |
| `doc:edit`, `doc:script` (Direct mode) | `deny` | `ask` | `allow` |
| `doc:delete` | `deny` | `deny` | `ask` |
| `conv:read`, `conv:post`, `conv:create` (own), `wait:manage` | `allow` | `allow` | `allow` |
| `room:list`, `room:read`, `room:post`, `actor:message` (Human/own Agent), `relay:status` | `allow` | `allow` | `allow` |
| `memory:{bot,user,project,room}_read`, `recall:read` | `allow` | `allow` | `allow` |
| `memory:bot_write` | `allow` | `allow` | `allow` |
| `memory:user_write` | `deny` | `ask` | `allow` |
| `memory:project_write`, `memory:room_write` | `deny` | `deny` | `allow` |
| `memory:forget` | `deny` | `deny` | `ask` |
| `tool:web_search` | `allow` | `allow` | `allow` |
| `tool:mcp_list` | `deny` | `allow` | `allow` |
| `tool:mcp_call` (`replay: "unsafe"`) | `deny` | `ask` | `allow` |
| `bot:report_need`, `bot:config_read` | `allow` | `allow` | `allow` |
| `node:list`, `node:capabilities`, `agent:list`, `agent:read`, `agent:spawn`, `agent:send`, `agent:stop`, `agent:exec_read` | `allow` | `allow` | `allow` |
| `worktree:create`, `agent:exec_propose` | `deny` | `allow` | `allow` |
| `agent:exec_full` (capped by `cloudControl.mode`) | `deny` | `deny` | `allow` |
| `worktree:remove` | `deny` | `deny` | `ask` |
| `tool:browser`, `tool:desktop` | `deny` | `deny` | `deny` |

### 4.2 Trigger ceilings (`7` trigger kinds)

`owner_chat`, `owner_doc_batch`, `owner_schedule`, and `room_mention_owner` (including mentions from your own owner-trusted Bots/Agents) are `owner_trusted`; `room_mention_non_owner` and `external_webhook` are `untrusted_external`. `look_around` is `owner_trusted` but denies write/execution capabilities. `untrusted_external` ceilings deny `memory:bot_write`, `memory:project_*`, `memory:user_*`, `memory:room_*`, `memory:forget`, `recall:read`, and `doc:create`/`doc:upload`/`doc:delete`; `room:post` is allowed in the triggering room for `room_mention_non_owner` and requires `Ask` only for `external_webhook`; `tool:web_search`, `tool:mcp_call`, `worktree:create`, `agent:spawn`, `agent:send`, `agent:exec_read`, and `agent:exec_propose` require `Ask`; and `agent:exec_full`, `worktree:remove`, `tool:browser`, `tool:desktop`, and direct `actor:message` are denied. Continuation admissions (`agent_event`, `approval_result`, `wait_fired`) inherit the originating Conversation's frozen `TriggerKind` and `trustClass`; different-trigger or different-trust admissions never coalesce into one model turn. Full `47`-capability tables live in `crates/pika-core/src/policy.rs` and [`RFC-014.md`](../rfcs/RFC-014.md) §3.2–3.3.

### 4.3 Effective authority & single-owner non-parked approvals

`effective = Bot Preset ∩ Trigger Ceiling ∩ Conversation Scope/Trust ∩ Node Local Ceiling`, where `Node Local Ceiling` is local `config.cloudControl.mode: "off" | "propose-only" | "full"` (default `"propose-only"`) backed by the `RFC-013` OS write sandbox and secret-file read deny below `"full"`. It applies strictly to `node_domain` actions, never to `doc:*`, `memory:*`, `room:*`, or `conv:*`.

- **Delivery:** `PikaDO` sends a resolved `toolEffects: Record<ToolName, "allow" | "ask" | "deny">` map to `ConversationDO` per admission and `4` expanded concrete bounds (`execFloor`, `worktreePath`/`allocationId`, `allowedTools`, `allowedMemoryScopes`) to `pika-node` via `cloud_agent.req`. For argument-dependent Bot Document mutations (`document_edit`, `document_script`, `document_reply`, `document_upload`), `ConversationDO` obtains the concrete Rust decision from `PikaDO` for `(actor, convId, botEpoch, triggerKind, targetDocId, mode)` before mutating `DocumentDO`.
- **Single-owner non-parked `ConversationDO` approvals:** when a tool resolves to `"ask"`, `ConversationDO` commits ONE local SQLite transaction inserting `host_approvals` (`approval_id`, `intent_key`, tool/normalized args, immutable `frozen_policy_target_json`, `replay_safety`, `bot_epoch`, `state = 'open'`, `expires_at = now + 24 h`, and for remote MCP calls / web search a `destination_json` record with the shown origin and path, query flag, server id and an HMAC digest over the full URL, headers and key), returns `"waiting for owner"`, and **ends the turn cleanly** (never parking the inbox). `PikaDO` holds only the monotone Needs-you projection (`attention_items`, kind `host_approval`).
- **Owner `Approve` / `Deny`:** via the conversation command route with a two-await `PikaDO` snapshot bound to the immutable `approvalId` and `frozenPolicyTarget`. `Approve` is single-shot `approve_once` (`open → executing`), requires `intent_bot_epoch >= convMinEpoch && snapEpoch >= convMinEpoch && snapEpoch === intent_bot_epoch`, invokes the frozen call once, requires a durable external receipt before `completed`, and feeds the result back as an `approval_result` internal admission. For remote MCP calls and web search, `Approve` loads the present configuration without the cache and compares the recorded destination before claiming: a missing or changed destination cancels the approval (`destination_not_recorded` / `destination_changed`) and tells the Bot it may ask again; an unavailable configuration answers `503 destination_unavailable` and leaves the approval open; a repeated call keeps the first record. Recovery of an executing safe web search compares the destination again and settles `"unknown"` (`destination_changed_after_attempt`) when it no longer matches. `replay: "unsafe"` never re-executes after eviction; `replay: "safe"` consults only a retained receipt after expiry or during Pause and otherwise settles to `"unknown"`.
- **Bot-controlled local `Agent`s** run strictly `allow | deny` (no `Node → Cloud` interactive approval bridge). Interactive Human `Agent`s keep their direct Web ↔ Node approvals.
- **Untrusted external data:** `untrusted_external` Conversations never auto-inject private `user` or `project:*` memory and cannot inspect Agents spawned by an `owner_trusted` Conversation.

---

## 5. Triggers, Cloud Conversations, & Isolated-Run Release

Every Bot execution is a Cloud `Conversation` on `ConversationDO` with **one immutable `trustClass`** (`owner_trusted | untrusted_external`) and **one immutable `projectId?`**, set at creation. Every Conversation also carries `owner_kind` (`human | bot_persistent | bot_automated`), `logical_key`, and lifecycle `initializing | active | sealed | released | deleting`.

| Surface | Logical key | `trustClass` | `owner_kind` | Lifecycle |
| --- | --- | --- | --- | --- |
| Direct Chat (Home Chat) | `direct:<botId>`, or `direct:<botId>:<projectId>` for work assigned in a project | `owner_trusted` | `bot_persistent` | Reusable. |
| Direct Chat (`New chat` on the web) | none | `owner_trusted` | `bot_persistent` | Always a new Conversation. |
| Chatroom (`#room`) | `room:<roomName>:<trustClass>` | `owner_trusted` or `untrusted_external` | `bot_persistent` | Reusable per `(botId, roomName, trustClass)`. |
| Cloud Document | `doc:<docId>` | `owner_trusted` | `bot_persistent` | Reusable. |
| Scheduled (`persistent`, default) | `auto:<autoId>` | `owner_trusted` | `bot_persistent` | Reusable; never released on turn completion. |
| Scheduled (`fresh`) | none | `owner_trusted` | `bot_automated` | Isolated; settles via `release`. |
| Webhook | `hook:<receiptId>` | `untrusted_external` | `bot_automated` | Isolated; settles via `release`. |

**Create by logical key.** Creating a `bot_persistent` Conversation with a `logicalKey` returns the live, unarchived Conversation of the same `(botId, logicalKey)` when there is one, in the same `PikaDO` transaction, so two tabs never open two Home Chats. A different `trustClass`, or a named `projectId` that differs, answers `409 immutable_context_mismatch`. Without a key, and for `bot_automated` runs, create always makes a new Conversation.

**Continue in a new chat (`continueFrom`).** A `bot_persistent` create may carry `continueFrom: <old id>`; the old Conversation must exist, be `bot_persistent`, and match the requested `botId`/`projectId` (loud 4xx otherwise). The successor copies the old row's `trust_class` inside the transaction, never the request's. An unarchived `active`/`initializing` successor with `continued_from = old id` (initializing only while `init_deadline_ms` is still live) is returned instead of creating another, so two clicks or windows end in the same chat and a lost reply retries to it. Otherwise the new Conversation is created with `continued_from = old id` and no `logicalKey`; only when activation succeeds does `PikaDO` move whatever logical key the old unarchived Conversation still holds (home, room, document, or `auto:<id>`, also updating `bot_automations.last_conv_id`) to the successor and clear it from the old Conversation, in the same transaction. An archived old Conversation keeps its key. Any failure before or at activation leaves the old key and old Conversation untouched (never archived by continuing).

**Listing.** `GET /api/v1/cloud/conversations` takes `owner=human|bot|all` (default `human`) and `botId=<id>`. `botId` alone implies `owner=bot`, and `botId` with `owner=human` answers `400`. Enumerating every Conversation needs `owner=all`.

1. **Direct chat (`owner_chat`)** — owner conversation in the Cloud Conversation UI; carries `bot_epoch` and the Bot's preset.
2. **Schedules (`owner_schedule`, `look_around`)** — driven by `PikaDO.alarm()` from `bot_automations`:
   - **Single-TX claim:** one atomic SQLite TX per due slot checks `bots.paused = 0 && enabled = 1 && revoked = 0 && schedule_rev = current`, advances `next_run_at` past the slot (including under `overlap_policy = 'skip'`, recording skipped without stalling the cursor; `queue_one` coalesces at most one pending slot), inserts `bot_schedule_claims(status = 'claimed')` (`INSERT OR IGNORE`), marks `once` consumed (`enabled = 0`, distinct from explicit `revoked = 1`), freezes `(conv_id, occurrence_id, admission_id, content_digest, bot_epoch, retry_until_ms)`, and pre-arms the alarm planner for crash recovery.
   - **Serialized `claimed → dispatched` TX:** before `POST /__internal/admit`, re-verifies `status = 'claimed' && !paused && enabled-or-once-consumed && !revoked && schedule_rev = current && bot_epoch = current` and marks `status = 'dispatched'`. Pause, revoke, or edit before dispatch marks `cancelled`. Once dispatched, lost responses reconcile against the original `conv_id` before rotating recipients.
3. **Signed webhooks (`external_webhook`)** — `POST /api/public/webhooks/:hookId`:
   - **256 KiB** raw body cap (`413 payload_too_large`). Missing/disabled hook or Bot returns `404`.
   - **Constant-time HMAC-SHA256** over raw body bytes: `provider = "github"` requires `X-Hub-Signature-256: sha256=<hex>` and extracts `X-GitHub-Event` / `X-GitHub-Delivery`; `provider = "generic"` accepts `X-Pika-Signature-256` or `X-Hub-Signature-256` (`sha256=<hex>`) and extracts optional `X-Pika-Event` / `X-Pika-Delivery`. Invalid signature returns `401 invalid_signature`.
   - **Synchronous ingest-time filter evaluation in ONE `PikaDO` TX** (idempotent on `(webhook_id, dedup_key)`, where `dedup_key = "p:" + sha256_hex(providerDeliveryId)` or `"g:" + ulid`): evaluates hook and bound-automation `eventFilter` (`events[]`, `actions[]`, `repos[]`, `rooms[]`) against raw headers + parsed payload. Non-match (or disabled/revoked bound automation) records a compact `filtered` audit row, discards the payload immediately, and returns `202 { ok: true, accepted: false, reason: "filtered", receiptId, deliveryId, deduplicated }`.
   - **Match:** retains only the sanitized forwarding header allowlist, truncates only the preview with an explicit truncation marker so the **final serialized `ConversationDO` queued-item envelope** (wrapper + headers + escaped preview) stays strictly under `512 KiB`, freezes the envelope into `bot_webhook_outbox` with `expires_at = now + 60 min`, and pre-arms `PikaDO.alarm()` before returning `202 { ok: true, accepted: true, receiptId, deliveryId, status, deduplicated }`. `PikaDO` retries transient DO failures up to `60 min` without re-evaluating filters. Maintenance deletes terminal rows after `24 h` (`BOT_DELIVERY_RETENTION_MS`).
   - **Secret lifecycle:** `POST /api/v1/bots/:id/webhooks` and `.../webhooks/:hookId/rotate` generate a CSPRNG 32-byte hex secret, encrypt it at rest (`secret_enc`), and return the raw `secret` **once** with `Cache-Control: no-store`; list/read return only `secretPreview` and `ingestUrl`.
4. **Chatroom `@<slug>` (`room_mention_owner | room_mention_non_owner`)** — decoupled logical `#room`:
   - **Decoupled membership:** `Migration 4` (`migration:rooms_drop_project_key_unique`) drops `UNIQUE(project_key)` on `relay_rooms`; `N` Rooms may bind to one logical `Project`; persistent `Room` membership is logical and never auto-pruned, rebuilt, or merged by physical checkout/repo keys.
   - **Explicit mention only:** an active `bot_slugs` entry matched by `@<slug>` in a room message wakes that Bot. `@all`, `@everyone`, and `@*` notify Humans/sessions only and **never wake Bots** (`all` and `everyone` are reserved slugs).
   - **Server-computed `hops`:** computed authoritatively in `PikaDO`, ignoring client-supplied `hops`: Human = `0`; Cloud Bot = `triggering_hops + 1`; local Agent = `issuingAdmission.hops + 1` resolved from the daemon-injected `issuingAdmissionId`. At `hops > 3` the message posts visibly to `#room` and notifies Humans but wakes **zero** Bots.
   - **Rate limit:** at most `5` Bot wakes per `(botId, room)` in a sliding `60 s` window (`BOT_ROOM_RATE_WINDOW_MS` / `MAX_BOT_ROOM_WAKES_PER_MIN`).
   - **Single-owner trust inheritance:** mentions from the owner's own `owner_trusted` Bots/Agents inherit `owner_trusted` (`room_mention_owner`); mentions from `untrusted_external` Bots/Agents stay `untrusted_external` (`room_mention_non_owner`) and never escalate.
   - **Durable delivery:** `relay_cloud_deliveries` is committed atomically with the room message (`UNIQUE (room, msg_id, bot_id)`), surviving history trim; suppressed wakes are reported to the sender (`bot_paused`, `bot_disabled`, `max_hops_exceeded`, `rate_limited`).
   - **Pinned recipient:** the resolved `conv_id` is written in the same transaction that marks a room delivery `dispatched`, before the first send; retries go to that id even if the conversation is archived. A failed init leaves the row `pending` and unsent; `discardedStaleEpoch` on a 200 counts as not delivered and settles visibly. A row dispatched before the upgrade uses its one conversation with this key created before dispatch (archived included) or settles visibly without sending. Document batches do not use this pin.
   - **No direct Bot DMs:** `relay_send` to `actor:bot:<id>` is refused in `0.11.0`.
5. **Document batches (`owner_doc_batch`)** — `DocumentDO` / `PikaDO` quick-send and document batches choose the deterministic `doc:<docId>` Bot Conversation once via `POST /__internal/doc-batch-recipient` (find or create, wait until active), store that id on the delivery, and every retry admits to exactly that conversation (`ConversationDO` deduplicates the occurrence); archived conversations stay valid, while deleted/released/sealed ones end the delivery as failed with one `doc_mention` Needs-you item instead of choosing another. Pre-upgrade tried deliveries without a stored recipient reuse exactly one existing active conversation older than the batch (archived included) or fail without creating one; `this doc` scope checks apply.
6. **Look around (`look_around`)** — an automation trigger kind (`owner_trusted`, read-only ceiling by default) for bounded periodic inspection; findings surface as Needs-you items.

### Isolated-run `release`, quotas, & `PikaDO.waits`

- **Quota:** `human: 500`, `bot_persistent: 250`, `bot_automated: 128` active (`initializing | active`; `released` excluded). Reaching `128` isolated runs rejects new ones with `429 isolated_quota_full` and surfaces a high-priority `isolated_quota_full` `AttentionItem`. A Conversation whose own storage reaches its limit reports `storageBytes`/`storageLimitBytes` in its meta callback; crossing to full opens/coalesces one per-conversation `isolated_quota_full` item (`convId`, metadata `sourceKind: "conversation_storage"`, clear “Conversation storage full” title), does not reopen while still full after dismissal, and auto-resolves when storage recovers below the limit, including an already-full chat's first callback after upgrade. The notice body reports sizes in MiB. A refused admit/message on an already-full chat marks meta dirty so that callback is sent; the Bot chat view merges live page capacity when the detail came from an older server.
- **`release` transition:** completed `bot_automated` runs (webhooks and `fresh` schedules) settle via `release`: `PikaDO` serializes initiation against new admissions, active/waking waits, and pending automatic continuations; `ConversationDO` executes a local freeze/drain ACK verifying **zero live tasks**, empty inbox, zero open/executing/recovery approvals, no undelivered approval results, final Needs-you projection sync, and final archive ingest ACK; `PikaDO` marks `lifecycle_state = 'released'`, sets `archive_expires_at_ms = now + 30 days`, retains the R2 archive (so `/s/:id` reads from R2), and enqueues a durable runtime-only DO purge retried by `PikaDO.alarm()` until ACKed. After `archive_expires_at_ms`, GC removes the expired archive and metadata row.
- **`PikaDO.waits`:** strictly `timer | node_online` (`producer = "pika_control"`, `32` active per tenant across Bots and Humans, default TTL `60 min`, max `24 h`). `node_online` returns synchronously `{ status: "already_online" }` without consuming a slot when the target is online; on `NodeComesOnline`, a reached deadline strictly wins (`ArbitrateDeadline`); cancel/pause covers `active` and unsent `waking_*`; `PikaBeginSeal` refuses silent seal while any wait for `conv_id` is active/waking; quota releases exactly once. `agent_done`, `#room` mentions, and webhooks always wake natively on their own occurrence IDs — never wrapped in a Wait.

---

## 6. Pause (`pause_committed` vs `cascade_drained`), Resume, & Epoch Fencing

Single-writer separation: **`PikaDO` is the sole writer of `bots.bot_epoch`** (`kill_epoch`, synced to nodes as `{ botId, minEpoch }`); **`pika-node` is the sole writer of `controllerGeneration`**. Cloud DOs never mutate `controllerGeneration`.

1. **Pause commit:** `POST /api/v1/bots/:id/stop` (alias `POST /api/v1/bots/:id/pause`) commits ONE `PikaDO` SQLite TX: sets `bots.paused = 1`, increments `bot_epoch += 1`, cancels open Bot `waits`, and inserts `cloud_abort_outbox(conv_id, bot_id, abort_epoch = bot_epoch)` rows for **every unreleased Bot Conversation with `lifecycle_state = 'active'`** in `PikaDO`'s authoritative `cloud_conversations` index (irrespective of projected runtime activity, inbox state, or projected approvals). It returns immediately:
   `{ status: "pause_committed", botId, botEpoch, alreadyPaused, cancelledWaits, enqueuedCloudAborts, pendingCloudAborts, connectedControlNodes, notifiedControlNodes, drainStatus }`.
   If any known node is offline, it opens a `bot_paused` `AttentionItem` naming them.
2. **All-connected node sync:** `PikaDO` immediately pushes `{ type: "bot_epoch_sync", botId, minEpoch }` to **all connected `"cloud_agent_v1"` nodes** (retrying on alarm until ACKed) and serves `botMinEpochs` in every reconnect `welcome`. Each node persists `node_bot_min_epoch[botId] := MAX(cur, minEpoch)`, checks each running Bot turn's immutable running turn epoch (`turnEpoch < minEpoch` stops and drains descendants; `turnEpoch >= minEpoch` preserves newer post-Resume turns), cancels only queued `cloud_agent_ops` with `bot_epoch < minEpoch`, leaves durable Bot sessions `idle` (never touching Human sessions), and replies `{ type: "bot_epoch_ack", botId, ackedEpoch }`.
3. **Epoch-fenced Cloud cutoff:** `GET /__internal/cloud-conv/config` returns `paused: true` for a paused Bot. `ConversationDO` handling `AbortMsg(abort_epoch)` advances `convMinEpoch := max(convMinEpoch, abort_epoch)`, cancels `open` approvals with `intent_bot_epoch < abort_epoch`, aborts only a running turn with `turnEpoch < abort_epoch` (never a newer post-Resume turn), keeps existing admission receipts idempotent, and terminally discards stale queued or late internal admissions with `admitEpoch < convMinEpoch` without firing a turn. If an approval is `"executing"`, it advances `convMinEpoch` immediately and **holds its cutoff ACK until that execution settles**.
4. **Drain status (`pause_committed` → `cascade_drained`):** `GET /api/v1/bots/:id/pause-status` returns `BotPauseDrainStatusView`:
   `{ status: "running" | "pause_committed" | "cascade_drained", botId, paused, botEpoch, pauseCommitted, cascadeDrained, cloudDrained, pendingCloudAborts: string[], connectedControlNodesAcked, pendingConnectedNodes: string[], ackedNodeIds: string[], knownNodeIds: string[], offlineNodes: OfflineBotNode[] }`.
   `cascade_drained` requires **both** every `cloud_abort_outbox` row across all `lifecycle_state = 'active'` Bot Conversations ACKed (after any executing approval settles) **and** every connected `"cloud_agent_v1"` node reporting `ackedEpoch >= bot_epoch`. Offline nodes are named explicitly (`offline: <nodeName>, will fence on reconnect`) and do not block `cascade_drained` once connected peers and Cloud cutoffs are drained.
5. **Resume:** `POST /api/v1/bots/:id/resume` refuses with `409 pause_drain_pending` (details `{ botId, botEpoch, pendingCloudAborts }`) while any `cloud_abort_outbox` row for `bot_epoch` remains unacked. It stays non-blocking on offline nodes, clears `paused = 0`, keeps `bot_epoch` unchanged, and auto-resolves open `bot_paused` AttentionItems (`status: "resumed"` or `"already_running"`). Stale callbacks (`cbEpoch < bots.bot_epoch`) still receive transport ACK and usage accounting while their wake is discarded. The next accepted post-Resume `agent.send` atomically advances `agent_controllers.bot_epoch` on the node. Resume also re-arms every `@owner` answer wake of the Bot that is `skipped`, `pending` or `wake_in_flight` to `pending` with the current epoch, `created_at = now`, `last_attempt_at = NULL`, broadcasts those questions, and sets the alarm to now.

---

## 7. HTTP API, Unified `AttentionItem` (`Needs you`), & Bot Tools

### 7.1 Owner-authenticated HTTP API (`/api/v1/bots/*`)

Owner authentication is required (owner session cookie or `Bearer pko_`; `Bearer pkn_` returns `403`). Secret-emitting responses set `Cache-Control: no-store`.

| Method & Path | Behavior |
| --- | --- |
| `GET /api/v1/bots` | `{ bots: BotView[] }` (up to 500, bounded by `8 MiB`), each with `openNeedsCount`, `automationsCount`, `webhooksCount`, `projectIds`. |
| `POST /api/v1/bots` | `201 { bot }`; validates name/slug (`409 slug_taken`), preset, `SOUL.md` (`400 soul_too_large`), optional `projectIds`, budgets. |
| `GET /api/v1/bots/:id` | `{ bot, projectIds, slugs, automations, webhooks, conversations, runs, needs, pauseStatus }`. |
| `PATCH /api/v1/bots/:id` | `{ bot }`; updates mutable fields, slug (tombstoning the old one), preset, `SOUL.md`, budgets, `enabled`; bumps `updated_at`. |
| `DELETE /api/v1/bots/:id` | `{ ok: true, deleted: true }`; cascades Bot rows, closes open AttentionItems as `cancelled`, tombstones active slugs, releases wait quota once. |
| `POST /api/v1/bots/:id/stop` (alias `/pause`) | Pause commit (§6). |
| `POST /api/v1/bots/:id/resume` | Resume or `409 pause_drain_pending` (§6). |
| `GET /api/v1/bots/:id/pause-status` | `BotPauseDrainStatusView`. |
| `GET /api/v1/bots/:id/projects` | `{ projectIds }` (Bot `M:N` Project grants). |
| `POST /api/v1/bots/:id/projects` | `{ projectId }` — grants Project access. |
| `DELETE /api/v1/bots/:id/projects` (or `/projects/:projectId`, `?projectId=`) | Revokes Project access. |
| `POST /api/v1/bots/:id/move` | `410 bot_v1_retired`. |
| `POST /api/v1/bots/:id/memory/undo` | `410 bot_v1_retired`. |
| `GET / POST /api/v1/bots/:id/automations` | Lists or creates automations (`201 { automation }`). |
| `PATCH / DELETE /api/v1/bots/:id/automations/:autoId` | Updates (`{ automation }`) or deletes (`{ ok: true, deleted: true }`). |
| `GET / POST /api/v1/bots/:id/webhooks` | Lists webhooks (`secretPreview` + `ingestUrl`, never `secretEnc`) or creates one (`201 { webhook, secret, ingestUrl }`). |
| `PATCH / DELETE /api/v1/bots/:id/webhooks/:hookId` | Updates (`{ webhook }`) or deletes (`{ ok: true, deleted: true }`). |
| `POST /api/v1/bots/:id/webhooks/:hookId/rotate` | Rotates secret, returning `{ webhook, secret, ingestUrl }` once. |
| `GET /api/v1/bots/:id/webhooks/:hookId/deliveries` | Recent 50 `BotWebhookDeliveryView` rows. |
| `GET /api/v1/bots/:id/runs` | Recent Cloud Conversations of the Bot (`{ conversations, runs }`, limit `1..200`, default `50`). |
| `GET /api/v1/bots/:id/needs` | AttentionItems for the Bot (`{ needs }`, optional `?status=`). |
| `POST /api/v1/bots/:id/needs/:needId/resolve` | `409 approval_owned_by_conversation_do`. |
| `GET /api/v1/bots/:id/items` | `{ items, closed, closedCount }`: all open items last changed first, the newest 200 closed items last closed first, and the count of all closed items. |
| `POST /api/v1/bots/:id/items` | `{ requestId, title, body?, status?, note?, links? }` → `201 { item }`; replay by `owner:<requestId>` → `200 { item }`. |
| `GET /api/v1/bots/:id/items/:no` | `{ item, questions }`; `questions` is the newest 20 `AttentionItemView`s. |
| `PATCH /api/v1/bots/:id/items/:no` | Any of `title`, `body`, `status`, `note`, `links` → `200 { item }`; only named fields change. |
| `DELETE /api/v1/bots/:id/items/:no` | `200 { ok: true, deleted: true }`. |

### 7.2 Unified `AttentionItem` (`Needs you`)

One canonical tenant-wide Needs-you projection and one `attention_seq` cursor live in `PikaDO` (`attention_items`, `attention_closed`). It covers Agent approvals/interruptions, Bot needs, and Document review requests; underlying truth remains in `ConversationDO` approvals, `DocumentDO`, and local interactive Human prompts.

- **Kinds:** `host_approval`, `bot_question`, `bot_need`, `bot_memory_proposal`, `isolated_quota_full`, `bot_paused`, `bot_failure`, `node_offline`, `doc_proposal`, `doc_mention`.
- **States:** `open`, `approved`, `executing`, `completed`, `denied`, `expired`, `cancelled`, `unknown`, `resolved`, `dismissed`.
- **Sources:** `conv`, `pika`, `docs`, `node`. **Priorities:** `normal`, `high`.
- **Routes:**
  - `GET /api/v1/attention?sinceSeq=&state=&kind=&botId=&limit=` → `{ attentionSeq, items: AttentionItemView[], closed: AttentionClosedView[], hasMore }` (limit `1..200`, default `100`). `AttentionItemView` carries `id`, `itemId`, `kind`, `source`, `state`, `priority`, `attentionSeq`, `projRev`, optional `convId`/`botId`/`botName`/`nodeId`/`docId`/`toolName`/`title`/`body`/`targetSummary`/`frozenPolicyTarget`/`metadata`/`resolution`/`expiresAt`, `createdAt`, `updatedAt`, `resolvedAt`, and for a `bot_question` also `questions` (`[{ question, options: [{ label, detail? }] }]`; an old row has one entry from `body` else `title` with `options: []`), `answers`, `answeredFrom`, `delivery` (`pending | held | delivered | failed`), and `item` (`{ no, title? }`) when the question names a Board item (its `title` is missing once the item is deleted); `resolution` is left out when `answers` is there and `metadata` when the questions came from it.
  - `GET /api/v1/attention/:id` → `{ item: AttentionItemView, call, phoneApprove }` for every kind and owner credential; `call` is `null` in `PikaDO` (the Edge adds it for approvals), and `phoneApprove` is `{ allowed: false, code: "approval_check_unavailable" }` when `call` is null.
  - `POST /api/v1/attention/ack` with `{ attentionSeq }` → `{ ok: true, ackedSeq }`.
  - `POST /api/v1/attention/:id/resolve` with `{ action: "approve" | "deny" | "resolve" | "dismiss" | "answer", reason?, answers?, from?, resolution? }` → `{ ok, attentionSeq, item, noteId?, alreadyResolved? }`. `host_approval` is owned by `ConversationDO` and resolved through the conversation approval flow (`409 approval_owned_by_conversation_do` from the local-only path). `bot_memory_proposal` `approve`/`resolve` creates an archival `bot:<botId>` memory note (`noteId`). `bot_question` `answer` takes one trimmed non-empty text for each question (`answers` as JSON text at most 32,768 bytes; `400 answer_too_large` above) and a `from` place (`chat | needs_you | bot_home | item | agent | phone`; a phone token always writes `phone`, and any other token sending `phone` is `400`): the answer and its `@owner` wake are saved in ONE transaction, the first answer wins, the same answers again give `200` with `alreadyResolved`, and different answers give `409 already_answered` (or `409 already_resolved` when dismissed/cancelled) with `details.item` as the full view. `resolve` closes the question with no answers (the owner wrote in the chat). Terminal states are recorded as tombstones in `attention_closed` (retention `30` days, cap `2,000` rows).
- **Owner-answer wakes:** An answer to a `bot_question` is saved in one transaction with one `@owner` wake in the shared `cloud_agent_inbox` queue (`node_id = "@owner"`, `session_id = questionId`, `controller_gen = 0`, `event_seq = 1`, `occurrence_id = attention_answer:<questionId>`, `skipped` while the Bot is paused). The alarm admits its `answer_message` to the chat as `user_chat` (`owner_chat`, or `external_webhook` for an untrusted chat). A wake refused for good or still undelivered one hour after the answer becomes `dead_letter` and opens one high-priority `bot_failure` notice `answer_failed:<questionId>` with no `conv_id`, the answer words and the reason (`The chat is closed.`, `The Bot is disabled.`, `The chat refused it.`, or `The chat did not take it within an hour.`); there is no notice when the question, chat or Bot is gone, or the chat is `deleting`.
- **Broadcasts:** `attention_updated { attentionSeq, itemId, kind, state, convId?, botId?, updatedAt }` to both `NodeBrowser` and `CloudBrowser` owner sockets; `attentionSeq` is also advertised in the client `welcome`.

### 7.3 Bot Conversation tools & Cloud-to-Node surface

A Bot Conversation runs in `ConversationDO` with the `RFC-014` tool inventory (`bot_ask`, `bot_item`, `bot_propose_memory`, `wait_create`/`wait_cancel`, `room_read`/`room_post`/`relay_room`, `memory_*`, `recall_*`, `document_*`, `mcp__magpie_web_search__web_search`, `cloud_mcp_list_tools`/`cloud_mcp_call`, and `RFC-015` `node_list`/`worktree_create`/`agent_spawn`/`agent_send`/`agent_status`/`agent_stop`). Local Agent execution is governed by `cloud_agent.req` (§[`NODE.md`](./NODE.md) "Cloud-controlled core Agents") and the 4 concrete bounds.

- `bot_ask` creates one `bot_question` `AttentionItem` in the chat that asked with 1-3 questions, each with 2-4 options (labels differ; question `<= 1,000`, label `<= 80`, detail `<= 160` characters), and replays the row of the same `<convId>\n<taskId>` (`ask_<sha256>`); a task id that is empty or `0` is `400 missing_task_id`, and a non-Bot chat is `403 policy_denied`. An optional `item` number may be named only in an `owner_trusted` chat (`403 policy_denied` otherwise), must exist (`404 item_not_found`) and be open (`409 item_closed`), and is stored as `metadata.itemNo`; the new question closes the older open question of that item in any chat as `cancelled` with resolution `replaced`, and an ask without an item closes only the older itemless question of its own chat. An answer to a question about an item starts with `Item <no>.` (`Item 12.\n\nAnswer to "…":\n…`). It keeps capability `BotReportNeed` and is allowed in every run; existing direct Bot chats rise one `config_revision` once per `BOT_TOOLS_REV` (`bot_tools_rev`). `bot_propose_memory` creates `bot_memory_proposal` with `<= 120`-char title, `<= 150`-char hook, and `<= 8,192`-byte body.
- `bot_item` (`list`, `get`, `create`, `update`) reads and changes this Bot's lasting list of work (§2); only its named fields are sent. `create` and `update` require a task id (`400 missing_task_id` for empty or `0`) and replay by `<convId>:<taskId>` in `origin_key`; `waiting`, `done` and `cancelled` require a note (`400 note_required`). `list` returns open items with the newest note cut to 120 characters, `closedCount`, and `asks: true` on an item with an open question; `get` returns the item and its newest 10 questions (`{ questions, answers?, state }`); `create` and `update` return `{ item: { no, title, status } }`. Closing an item (`done`/`cancelled`) cancels its open questions with resolution `item_closed`, deleting it cancels them with `item_deleted`, and both broadcast `attention_updated` and `bot_items_updated`. It maps to `MemoryBotWrite`, so it is denied for look-around, webhooks, foreign mentions and document batches.
- A waking Local Agent result reaches the Bot as `agent:<nodeId>/<agentId> finished.`, `... finished after a hint of the owner.`, `... failed.` or `... was handed off to the owner.`, with its summary (for `turn_failed`, the reason) on the next line.
- **One wake for several results:** A normal Agent result waits until the oldest untried result of its chat is 15 s old (`AGENT_RESULT_WINDOW_MS`). `turn_failed`, `handed_off`, `question_asked` and owner answers are never held back: failures and hand-offs take the waiting results of their group along, while `question_asked` and owner answers go alone. A group is at most 8 untried rows of one chat with equal trigger, document, room, hops and epoch. Before the first send one transaction freezes a multi-row group with `occurrence_id = agent_group:<hash of the sorted old ids>`, `wake_in_flight` and `last_attempt_at`, so a retry sends the same text and digest, and a later result goes alone; a row tried before keeps its id. The WebSocket wake sets the alarm to `next_agent_wake_due_ms`.
- Plain Human Cloud Conversations keep the irreversible `private_memory` vs `external_tools` latch; Bot Conversations enforce `RFC-014` policy isolation and immutable `trustClass`.
- Owner-only `"Assign to Bot X"` (`POST /api/v1/nodes/:id/agents/:agentId/assign`) requires `owner_trusted`, stops any live unrestricted Human worker and managed processes first, re-verifies the activation gate, upserts `agent_controllers` with `controller_generation = prev + 1` and the 4 concrete bounds, and spawns a fresh bounded worker. Direct Human typing in a Bot-controlled Agent is an **Owner Hint**; **Take over** (`agent.take_over` / `POST /api/v1/nodes/:id/agents/:agentId/take-over`) detaches the Bot and cancels queued Bot ops.

---

## 8. Budget, Compatibility, & Forward-Only `0.11.0` Cutover

- **Append-only budget ledger:** optional owner-only `budget_cap_usd_micros` / `budget_cap_tokens` per Bot (`budget_period` `daily | monthly`, default `monthly`; default unset relying on `max_turns`). `INSERT OR IGNORE` into `bot_usage_sources` (`cloud:<convId>:<turnId>` or `node:<nodeId>:<sessionId>:<turnUuid>`) increments `bot_budget_ledger` only when a row is actually inserted, including stale-epoch callbacks. `pricing_status` is `priced | unpriced` with `price_source_version`; unpriced turns warn by default, and `block_unpriced_models = 1` blocks unpriced automated turns. There are no in-flight budget reservations.
- **Retired protocol surface:** Bot v1 node RPCs (`bot.*`), `bot.chat.spawn`, `bot_sync`/`bot_webhook` outer frames, and `/api/node/sync/bots*` are removed or return `410 bot_v1_retired`. `PROTOCOL_VERSION` remains `1`; `"cloud_agent_v1"` is the explicit `hello` capability for control-capable nodes.
- **Forward-only migration:** `Migration 1` (`migration:bots_v2_cutover`) runs once in `init_schema` on both `PikaDO` and native `rusqlite`, dropping legacy Bot v1 tables before creating v2 tables. Per [`COMPATIBILITY.md`](../../COMPATIBILITY.md) §1.4, `0.11.0` Edge/`PikaDO` and standalone `pika-server` migrations are forward-only (back up `pika-server` SQLite before upgrading; `scripts/deploy-edge.sh` refuses Edge downgrade below `0.11.0` once migrated). A `pika-node` from an older release gets a clear `"update Pika"` error while remote upgrade keeps working: `PikaDO` keeps relaying opaque E2E frames so remote `"upgrade node"` reaches it, sends no `cloud_agent.*`/`bot_epoch_*`/provider sync, and displays `"needs upgrade"`.
