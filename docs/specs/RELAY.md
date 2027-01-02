# pika relay (shared contract)

Relay lets a running (or hibernated) pi session send text messages to any other pi session on any machine connected to the same pika server, and shows every active session in the web UI. It is open by default and runs over each physical node's **single unified multiplexed WebSocket (`WS /api/node/ws`, `Bearer pkn_`)** alongside E2E channel routing, agent/workspace sync, and daemon-owned Swarm Board updates. Legacy per-session `/api/relay/v1/connect` and separate `/api/relay/v2/connect` WebSockets were consolidated into `/api/node/ws`.

- **Server:** `crates/pika-backend/src/ws_hub/` (shared by `workers/pika-edge` and `crates/pika-server`). The server is the only route between sessions, including two sessions on the same machine. Online and remembered presence are stored in the unified `relay_presence` table (SQLite v1).
- **Node daemon (`RelayClient`):** `packages/pika-node/src/relay.ts` shares `Link`'s single `/api/node/ws` WebSocket (`Bearer pkn_`), multiplexing up to `512` catalog sessions (live or hibernated) and pushing Swarm Board updates (`board_update`) directly from observed `orchestration_state` snapshots. Headless `agent-host` workers (`packages/agent-modules/pika/relay/`) hold **`0` `pkn_` credentials**, open **`0` direct Relay sockets**, and delegate `relay_*` tools over typed daemon IPC (`host.daemon.relay` on `AgentHostContext`).
- **Web:** `apps/web/`, Chatrooms & Active sessions UI (`/api/v1/relay/*`).

Deferred: addressing subagent and Herder child sessions directly, a same-machine shortcut, attachments, a blocking ask tool.

## Multiplexed Relay on Unified `GET {base}/api/node/ws`

Every physical node holds **1 multiplexed WebSocket (`/api/node/ws`)** carrying both E2E channel frames and Relay / catalog / workspace / board frames so up to `512` catalog sessions can hibernate at `0 MB` RAM while still waking on 1:1 messages and room `@mentions`:

- **Auth & transport:** `Authorization: Bearer <pkn_ credential>`, validated against `nodes.token_hash` before the upgrade (`401` otherwise). Outer transport uses `transportVersion: 2`: the node sends literal `{"type":"ping"}` every `20 s`, matched by Cloudflare Durable Object `setWebSocketAutoResponse` with literal `{"type":"pong"}` (`0` idle DO wakes). Revoking the node (`DELETE /api/v1/nodes/:id` or `pika node revoke`) closes `/api/node/ws` with `4401` within `2 s`.
- **Ownership:** ownership checks (`session.upsert`, `send`, `board_update`, room actions) accept sessions whose `sessions.node_id` matches the authenticated node's `id`.
- **Frame cap:** `64 KiB` UTF-8 JSON text frames for Relay payloads (`1 MiB` on `/api/node/ws` E2E frames; `4400` on invalid JSON or binary frames).

### Node → server frames (`/api/node/ws`)

- **`hello`** (first frame on connect): `{ type: "hello", host, version, protocolVersions, publicKey }` → server answers `welcome { type: "welcome", node, nodeName, serverVersion, limits, transportVersion: 2 }`.
- **`agent.sync` / `agent.upsert` / `agent.remove`**: synchronizes the node's root coding/conversation agent catalog and workspace/project room memberships (`agent.sync.ok`, `agent.upsert.ok`, `agent.remove.ok`).
- **`session.upsert`** (`<= 64 KiB` batched frames, up to **`512` catalog sessions** per node):
  `{ type: "session.upsert", sessions: [{ sessionId, name?, title?, cwd, project?, host?, model?, busy?, state?, runState?, piVersion?, archived?, pinned?, subscribeRoomWakeups?, rooms?: string[] }] }` (also accepts a single top-level session object).
  - `pika-node` (`batchSessionUpserts`) splits up to `512` catalog sessions into JSON frames each strictly `<= 64 KiB` UTF-8 (`MAX_RELAY_UPSERT_BATCH_BYTES = 65_536`).
  - Upserts unified `relay_presence` (online rows carry `conn_id IS NOT NULL`), registers listed existing `rooms`, answers `session.upsert.ok { count, total }` (or `error { code: "catalog_limit_exceeded", maxSessions: 512 }`), and immediately pushes every un-ACKed, unexpired `relay_mailbox` item for the upserted sessions.
- **`session.remove`**: `{ type: "session.remove", sessionIds?: string[], sessionId?: string }` → marks sessions offline in `relay_presence` (`conn_id = NULL`, retaining `remembered_until_ms` for the TTL window) and answers `session.remove.ok { count }`.
- **`send`**: `{ type: "send", fromSessionId, clientId, to? | room?, text, mentions?: string[], urgent?, replyTo?, hops }` → same validation, 1:1 / room `@mention` routing, `sent`, and `status` semantics as below.
- **`state`**: `{ type: "state", sessionId?, fromSessionId?, state?, name?, title?, model? }` → updates online presence metadata.
- **`board_update`**: `{ type: "board_update", sessionId, cards }` → daemon-owned Swarm Board snapshot update persisted in `relay_boards` (replaces legacy HTTP `PUT /api/relay/v1/boards/{sessionId}`).
- **`ack`**: `{ type: "ack", sessionId, messageId }` (alias `id`) → deletes `(messageId, sessionId)` from `relay_mailbox`, marks the `relay_events` row `delivered`, and sends `status: "delivered"` to the sender's current connection.
- **`room.join` / `room.leave`**: `{ type: "room.join" | "room.leave", room, sessionId }` → joins or leaves an existing chatroom for a node-owned session.
- **`ping`**: literal `{"type":"ping"}` every `20 s` (outer WS v2 keepalive).

### Server → node frames (`/api/node/ws`)

- **`deliver` / `message`**: `{ type: "deliver" | "message", toSessionId, messageId, id, room?, mentions?, from: Sender, text, urgent, replyTo?, hops, sentAt }`.
- **`session.upsert.ok`**, **`session.remove.ok`**, **`agent.sync.ok`**, **`agent.upsert.ok`**, **`agent.remove.ok`**, **`workspace.sync`**, **`sent`**, **`send_ack`**, **`status`**, **`room`**, **`board_update`**, **`welcome`**, **`pong`**, **`error`**.

### Hibernation wakeup, waiting delivery & ACK-after-worker-ack dedupe, & archive suppression (`pika-node`)

- **1:1 & room `@mention` wakeup:** `pika-node` wakes hibernated sessions (spawning an `agent-host` worker within `MAX_HOST_WORKERS = 32`, or holding messages un-ACKed in `relay_mailbox` while all `32` slots are full) on **both** direct 1:1 `toSessionId` messages and `#chatroom` `@mentions`. Waking a session on project `cwd` immediately cancels any in-flight `dream` worker on that `cwd`.
- **Waiting delivery & ACK-after-worker-ack dedupe (`node.sqlite`):** `pika-node` stores seen `(sessionId, messageId)` keys in the **`relay_dedupe`** table of `$PIKA_NODE_HOME/node.sqlite` (mode `0600`, WAL, O(1) insert/prune up to `10,000` entries). On receipt of `message`/`deliver`:
  1. If `(toSessionId, messageId)` is already in `relay_dedupe`, `pika-node` immediately sends `ack { sessionId: toSessionId, messageId }` without re-running a turn.
  2. Otherwise `pika-node` keeps a waiting entry (duplicate frames for the same `(toSessionId, messageId)` are ignored), wakes the session, and forwards the message to its newest worker Relay handle. A waiting message is re-sent when a new worker connection attaches (worker redelivery/compaction) or the transport reconnects, and is dropped after `300 s` counted from the frame's `sentAt` (falling back to receipt time), on sender-expired `status`, or when the session is deleted.
  3. The worker delivers the message and sends `{ type: "ack", id }`; only then does `pika-node` insert into `relay_dedupe` and send the server `ack`. If waking/forwarding throws, no server `ack` is sent. If the `relay_dedupe` commit fails, the error is logged, the waiting entry is kept, and no server `ack` is sent, so the server retains the message in `relay_mailbox` and retries without dropping or double-running turns across daemon restarts.
- **`agent.archive` room-wakeup suppression:** Calling `agent.archive({ agentId, archived: true })` sets `subscribeRoomWakeups = false` on the session's `session.upsert` record (unless `pinned === true`), suppressing unsolicited room `@mention` wakeups for archived sessions. Unarchiving or pinning re-enables room wakeups.

---

## Shared Semantics & Routing Rules

## Terms

- **Session id:** pi's session header `id` (a UUID), the same id pika uses for uploaded sessions. It is the only address; names and titles are for display.
- **Online session:** a session holding an open relay connection that has passed `hello`.
- **Device:** every `device` field is the device's id, which never changes; every object that carries `device` also carries `deviceName`, the device's current display name (its id when it has none; see "Identity" in `SPEC.md`). Ownership, addressing, limits, and revocation are keyed by the id. The server looks names up when it serializes an object, so a rename shows in the next `relay/sessions` or `relay/events` answer and in every frame sent after it.
- **Message:** UTF-8 text from a session, or from the user in the web UI, to one session id or to a chatroom (`#room`).
- **Delivered:** the target's pi process accepted the message into its session (`pi.sendMessage` returned and the receipt entry was appended) and acknowledged it. It does not mean the model has read it.

## Constants

| Name | Value |
| --- | --- |
| Message TTL (undelivered messages are dropped after) | 300 s |
| Server heartbeat interval (`ping`) | 20 s |
| Connection considered dead after no frame for | 45 s (both sides) |
| `hello` must arrive within | 10 s of the upgrade |
| Max message text | 32 KiB (UTF-8 bytes) |
| Max WebSocket frame | 64 KiB |
| Send rate per sending session | 60 per minute (sliding window) |
| Send rate per device, across its sessions | 300 per minute (sliding window) |
| Outgoing buffer per connection | 8 MiB of queued frames, above a full backlog (100 frames of at most 64 KiB plus metadata); a slower reader is closed with 1008 |
| A socket write must finish within | 45 s, or the connection is closed as dead |
| Owner memory after a session goes offline | the message TTL, and while messages are queued for it; at most 10,000 remembered sessions, the oldest forgotten first |
| Queued messages per target session | 100 |
| Queued messages in the whole mailbox | 10,000 |
| Online sessions per server | 1,000 |
| Connections per device | 64 |
| Dashboard event ring | last 500 events |
| Chatrooms per server | 200 |
| Members per chatroom | 200 |
| Kept messages per chatroom | 200 |
| Explicit mentions per room message (`mentions` array) | 64 |
| SQLite persistence queue | 4,096 pending operations (bounded channel to a dedicated writer thread) |

The server reads TTL and heartbeat from internal configuration so tests can shorten them. `PIKA_RELAY_TTL_SECS` and `PIKA_RELAY_HEARTBEAT_SECS` exist for tests and the end-to-end script only and are documented as such.

## Server

### Configuration and discovery

- `PIKA_RELAY` = `on` (default) | `off`. When off, every relay route answers 404 `{ error: "relay_disabled" }` and the WebSocket upgrade is refused with that response.
- `GET {base}/api/health` gains `features: string[]`, containing `"relay"` when relay is on. Older servers have no `features`; the extension treats that as "no relay".
- Version 0.4.0.

### Unified Node WebSocket Framing & Error Semantics (`GET {base}/api/node/ws`)

- **Auth:** `Authorization: Bearer <pkn_ credential>`, checked before the upgrade: `401 { error: "unauthorized" }` for a missing, unknown, or revoked credential.
- Proxies that authenticate must leave `/api/node/` open (including WebSocket upgrade headers on `/api/node/ws`).
- **Frames:** JSON text frames, one object each, with a string `type`. A frame that is not valid JSON or is binary closes the connection with code 4400; oversized frames close the connection (`1008` / `4400`); unknown notification `type`s are ignored without disconnecting so newer peers remain forward-compatible (see `COMPATIBILITY.md` §1.2).
- **Close codes:** 1001 server shutting down or connection silent too long, 1008 outgoing buffer full (slow reader), 4400 bad frame, 4401 token revoked, 4403 session belongs to another node, 4408 no `hello` in time, 4409 session conflict, 4410 replaced by a newer connection for the same node, 4429 rate-limited or too many connections/sessions, 4503 relay/nodes turned off.
- **Writes never block the connection:** each connection has a writer separate from its reader, so the silence timeout, heartbeat, token check, and close still run while a write waits. A write that does not finish within 45 s, or a queue over 8 MiB, closes the connection. Unacknowledged messages stay queued and are pushed again on reconnect.

#### Client → server

- `hello`, exactly once, first:
  ```
  { type: "hello", session: { id, name?, title?, cwd, project, host, model?, state: "idle" | "busy", piVersion?, relayVersion } }
  ```
  - `id` must look like a pi session id (1–128 characters of `[A-Za-z0-9._-]`); `name`, `title`, `model` are cut to 200 characters, `cwd` to 1024, `project` and `host` to 255.
  - `project` is the name of the git repository holding `cwd` as pika files the session: the main checkout's folder, also from a subdirectory, a linked worktree, a Herder step, or a Subagents worktree child. The extension gets it from the credentials registry's `repository(cwd)` and waits at most 3 s for it before each connect. Outside git, with an older pika without `repository`, or when it fails, `project` is the basename of `cwd`.
  - **Ownership:** the owner of a session id is, in order, the node pika's `sessions` table records for it, the node holding it online, or the node that last held it online if that was within the TTL or messages are still queued for it. A frame from a node other than a recorded or remembered owner closes 4403; one while the id is online from another node closes 4409. If it is online from the same node, the older connection is closed with 4410 and this one takes over. The same owner decides which node may act for a session in a room (`room.join` / `room.leave` or `POST {base}/api/node/relay/rooms`).
  - The token is checked again when `hello` arrives, so a device revoked between the upgrade and `hello` is closed with 4401.
  - On success the server answers `welcome` and then pushes every queued, unexpired message for this session in acceptance order.
- `state`: `{ type: "state", state?: "idle" | "busy", name?, title?, model? }` updates the online entry.
- `send`: `{ type: "send", clientId, to, text, urgent?: boolean, replyTo?: string, hops: number }`
  - `clientId` is the sender's correlation id (≤ 64 characters); `to` is a session id; `hops` is informational metadata and must be an integer ≥ 1, with no hop-count ceiling.
  - The server answers `sent` with the same `clientId`: either `{ type: "sent", clientId, id, status: "delivered" | "queued", to: Target }`, where `queued` means the target is offline or has not acknowledged yet, or `{ type: "sent", clientId, status: "rejected", reason }`.
  - **Rejection reasons, checked in this order:** `invalid` (empty text, bad id, bad hops), `self` (to its own session), `too_large` (text over 32 KiB, or a `message` frame over 64 KiB once JSON-encoded, which escaping control characters can cause; this applies to web sends too), `rate_limited` (per session or per device), `unknown_session` (`to` is neither online nor a session pika has recorded), `mailbox_full`.
  - A message to an online target is pushed at once; `sent` reports `delivered` only if the target's `ack` arrives within 2 s, otherwise `queued`.
- `send` to a room: `{ type: "send", clientId, room, text, mentions?: string[], urgent?, replyTo?, hops }`, without `to` (see Rooms).
  - Answered `{ type: "sent", clientId, id, status: "delivered", room, notified: Target[], to: Target, unmatched?: string[] }`, where `to` is `#<room>`, or rejected as above.
  - **Rejection reasons, checked in this order:** `invalid`, `too_large` (text over 32 KiB, or the frame over 64 KiB before mention expansion), `rate_limited`, `unknown_room` (no such room), `not_member` (the sending session is not a member). After resolving `@mentions` (such as `@all` or aliases) into target session ids, the server rechecks the encoded `message` frame against the 64 KiB `max_frame_bytes` limit and rejects with `too_large` (storing and notifying nothing) if it exceeds the limit.
- `ack`: `{ type: "ack", id }` from the target after it delivered message `id`. Unknown or already-acknowledged ids are ignored.
- `pong`: `{ type: "pong" }` in answer to `ping`. Any frame counts as liveness.

#### Server → client

- `welcome`: `{ type: "welcome", device, deviceName, serverVersion, limits: { ttlSeconds, heartbeatSeconds, maxTextBytes } }`.
- `message`: `{ type: "message", id, room?, mentions?, from: Sender, text, urgent, replyTo?, hops, sentAt }`, where `Sender` is `{ kind: "session", sessionId, device, deviceName, name?, title?, project? }` or `{ kind: "web" }`. Pushed again after a reconnect while unacknowledged; the client deduplicates by `id`.
- `status`: `{ type: "status", id, status: "delivered" | "expired", sessionId, to: Target, at }` for messages this session sent, where `sessionId` is the sender's session id. Sent to the sender's current connection; if the sender is offline it is dropped. Direct messages from Bots and Cloud conversations are sent as `{ kind: "web" }` (see HTTP send below) and their senders are not told of expiry.
- `ping`: `{ type: "ping", at }` every heartbeat interval.
- `room`: `{ type: "room", room, representative?, at }` when a room's representative changes (see Room representatives); `representative` is the new one's session id, absent when nobody represents the room now.

Clients ignore frame types they do not know, so a server may add frames.

`Target` is `{ sessionId, device?, deviceName?, name?, title?, project? }`, filled from the online entry or pika's records when known; `deviceName` is present exactly when `device` is. Servers older than 0.4 send no `deviceName` anywhere, so clients treat it as optional.

Message ids are server-generated and URL-safe, carrying 72 random bits plus a counter so they stay unique across restarts.

### Mailbox and lifecycle

- Live WebSocket connections and online state are held in memory; the mailbox (unexpired queued messages, re-armed for their remaining TTL or expired on startup), the 500-event ring, and chatrooms (up to 200 rooms, up to 200 members per room, with their representatives, monotonic `seq`, and the last 200,000 messages per room) are persisted in SQLite (`relay_*` tables, not cleared by `pika reindex`). Persistence operations are sent asynchronously in causal order through a bounded channel (4,096 operations) to a dedicated SQLite writer thread so disk I/O never blocks the relay mutex; if the queue fills, excess persistence writes are dropped with a warning. Session transcripts, which pika already uploads, are the permanent record.
- A message is accepted (`queued`), pushed while the target is online, and becomes `delivered` on `ack`. If it is not acknowledged within the TTL of its acceptance, it is removed and becomes `expired`, and the sender gets `status: expired`.
- **Bound to the target's device:** when a message is accepted, the target's owner (see Ownership) is recorded with it if known, and the message is pushed only to a connection of that device.
- **Sender reconnecting:** if the sender's connection changed between `send` and the outcome, a `delivered` outcome that can no longer be reported as `sent` goes to the sender's current connection as `status: delivered`.
- **Timers:** expiry and the 2 s ack wait are cancelled or ignored once a message is acknowledged; the number of pending timers never exceeds the number of queued messages plus sends in their 2 s ack wait.
- **Stopping the server** (SIGTERM or Ctrl+C) closes every relay connection with 1001, waits up to 3 s for them to finish, and flushes pending persistence writes to SQLite. A closing connection reads the peer's answer to its close frame for up to 2 s, because a socket closed with that answer unread is reset and the peer never sees the close frame.
- **Dead connections:** the server closes a connection after 45 s without any frame and marks the session offline. Unacknowledged messages stay queued for their remaining TTL.
- **Revoking a node** (`DELETE /api/v1/nodes/:id` or `pika node revoke`) closes the node's unified `/api/node/ws` socket with `4401` within `2 s`.
- `PIKA_RELAY=off` at startup disables relay routes and framing.

### Daemon-proxied Relay HTTP scope (`/api/node/relay/*`)

`packages/agent-modules/pika/relay/` issues Relay session/room lookups strictly through `host.daemon.relay.onHttp`, which confines paths to `/api/node/relay/*` (rejecting traversal or cross-namespace paths with `400`) and attaches `Authorization: Bearer <pkn_>` inside `pika-node`. These routes require `Bearer pkn_` (missing, unknown, or revoked → `401`), answer `404 relay_disabled` when relay is off, and never grant owner `/api/v1/relay/*` access (`pkn_` there is still `403 forbidden`).

- **Scope:** every request must name the calling session in the daemon-injected `X-Pika-Session-Id` header, which no worker can set. Without it all three routes answer `409 node_upgrade_required` with a loud error. The named session must be owned by the calling node under the ownership rule above (transcript record, live presence, or remembered presence within the TTL or with queued mail; a room-membership row is never ownership): another node's session answers `403 not_owner`, an unknown session `400 unknown_session`, and a malformed id `400 invalid`. A named session sees only the rooms it is a member of: `GET rooms` lists its member rooms, `GET rooms/{name}` requires membership (`403 not_member` for a non-member, `404 not_found` for an unknown room), and `POST rooms` acts only for that session (a body `sessionId` that disagrees with the header is `403 not_owner`). Leaving a room through the node route returns only the room name, empty members, and empty messages; leaving or unrepresenting a room the session is not a member of is `403 not_member`. The owner route keeps its idempotent `200` when the same member is removed again. Bot-controlled sessions are refused by the daemon (`RelayV2Client.onHttp`, `403 bot_controlled`) before any HTTP request, so the server never inspects Bot turn bindings or policy; after an owner takeover the same session works at once. `.` and `..` are refused as room names on creation.

- `GET {base}/api/node/relay/sessions` → `{ items: OnlineSession[] }`.
  ```
  OnlineSession = { id, device, deviceName, host, name?, title?, cwd, project, model?, state, piVersion?, connectedAt, stateSince, lastSeenAt, recorded: boolean }
  ```
  `recorded` says whether pika has the session's transcript. Items are sorted by `deviceName` case-insensitively, then by `device`, then by `connectedAt` with the newest first.
- `GET {base}/api/node/relay/rooms` → `{ items: RelayRoom[] }` (explicit topic chatrooms the caller may read). `RelayRoom` is `{ name, topic?, createdAt, updatedAt, messageCount, members, representative?, lastMessage? }`; `representative` is the session id of the room's representative, absent when it has none.
- `POST {base}/api/node/relay/rooms` with `{ room, sessionId, action?: "join" | "leave" | "represent" | "unrepresent", topic? }` → joins, leaves, represents, or stops representing an explicit room, only for a session the calling node owns.
- `GET {base}/api/node/relay/rooms/{name}?limit=&after=&before=` → `{ room: RelayRoom, messages: RoomMessage[], hasMore, nextBefore? }`, as the browser route below, only for a room the caller may read.

### Rooms (RFC-008 Managed & Custom Rooms)

- **Three room kinds (`RelayRoom.kind`):**
  1. **`workspace`** (`#ws-<slug>`, `workspaceId` set): 1:1 managed Chatroom automatically created and deleted with a server-authoritative **Workspace** (`/api/v1/workspaces`). Membership mirrors coding Agents assigned to that Workspace via `PUT /api/v1/workspaces/agents/:nodeId/:agentId`.
  2. **`project`** (`#proj-<slug>-<hash>`, `projectKey` set): automatic Project Peer Room linking coding Agents sharing the same canonical `projectKey` (visible in Chatrooms UI when active members `>= 2` or messages/unread exist; when the last active member leaves, auto-archived with `archivedAt` if it has messages or live room notes, else deleted at once; an archived room is revived with its notes when active members `>= 2` again, or deleted with them after 30 days).
  3. **`custom`** (`#*`): explicit user-created rooms via `/relay join`, `/relay represent`, or `POST /api/v1/relay/rooms`.
- **Logical decoupling (`0.11.0`, RFC-016 §5.1):** `Migration 4` (`migration:rooms_drop_project_key_unique`) replaces the unique `relay_rooms(project_key)` index with a non-unique one, so `N` logical `#room`s may bind to one logical `Project`; persistent `Room` membership is logical and is never auto-pruned, rebuilt, or merged by physical checkout/repo keys. Cloud Bot mentions are queued durably in `relay_cloud_deliveries` in the same transaction as the room message.
- **Managed room guards & reserved prefixes:**
  - Creating custom rooms with reserved prefixes `ws-` or `proj-` returns `403 { error: "reserved_room_prefix" }`.
  - Manual `join` / `leave` / `add` / `remove`, topic edits, and `DELETE /api/v1/relay/rooms/:name` on `workspace` or `project` managed rooms return `403 { error: "managed_room" }`. Representative election (`represent` / `unrepresent`) remains permitted on managed rooms.
  - Posting to an archived managed room returns `403 { error: "room_archived" }`.
  - Conversations (`kind === "conversation"`) and ephemeral descendants (`Subagent`, Herder step, Council advisor) NEVER join Relay rooms.
  - Each `RelayRoomMember` carries optional `cwd?: string` so peers and UI can distinguish multiple checkouts/worktrees of the same project.
- **Caps & Posting:** A server holds at most 200 rooms (`429 mailbox_full` past the cap; Workspaces enforce a separate 200-workspace cap returning `429 workspace_limit_reached`), and each room holds at most 200 members (`429 room_full`). Posting requires the room to exist (`unknown_room`) and the session to be a member (`not_member`); the web UI may post to any existing non-archived room. The `mentions` array accepts at most 64 tokens (`invalid`), and after resolving `@mentions` the encoded `message` frame must fit within `max_frame_bytes` (64 KiB, else `too_large`). Accepted posts join the room's kept messages (the last 200,000; the oldest go first) and answer `delivered`.
- **Mentions:** the tokens of `mentions` and the `@token`s in `text` resolve among the room's current members by session id (or a prefix of at least 8 characters), or by name, title, or project (case-insensitive, spaces as `-` or `_`), and among active Cloud Bot slugs (`bot_slugs.status = 'active'`; tombstones and project names never match). `all`, `everyone`, and `*` notify Human/session members only and **never wake Bots** (`all` and `everyone` are reserved Bot slugs). Each named session member except the sender gets a `message` with `room` and `mentions`, queued while it is offline, with no `status` to the sender; the others see the post only in the history.
- **Cloud Bot room wakes (`0.11.0`):** an explicit `@<slug>` for an enabled, unpaused Bot enqueues a durable `relay_cloud_deliveries` row (unique on `(room, msg_id, bot_id)`) committed atomically with `relay_room_messages`, carrying `hops`, `trigger_kind`, `trust_class`, and `bot_epoch`. `hops` is computed authoritatively on the server in `PikaDO` (ignoring client-supplied values): Human = `0`, Cloud Bot = `triggering_hops + 1`, local Agent = `issuingAdmission.hops + 1` from the daemon-injected `issuingAdmissionId`. At `hops > 3` the message posts visibly and notifies Humans but wakes zero Bots; each `(botId, room)` is limited to `5` wakes per sliding `60 s`; mentions from your own `owner_trusted` Bots/Agents inherit `owner_trusted` (`room_mention_owner`), while `untrusted_external` senders stay `untrusted_external` (`room_mention_non_owner`, never escalating). Suppressed wakes are reported to the sender (`bot_paused`, `bot_disabled`, `max_hops_exceeded`, `rate_limited`).
- **No direct Bot DMs (`0.11.0`):** a 1:1 `send` whose `to` names a Bot (`actor:bot:<id>`, `bot:<id>`, `bot_<id>`, or an active Bot slug) is rejected with reason `bot_dm_not_supported`; coordinate Bots through `#room`.
- `unmatched` lists the tokens that named no member or active Bot slug, in order (`all`, `everyone`, `*`, and a token naming the sender count as matched); it is absent when every token matched. Clients that predate it ignore it.

### Room representatives

A room may have one representative: a member session that stands for the user. The other members take it that the user does not read their own output and report to the representative, which talks to the user. The extension lets only a session with swarm mode represent (see `/relay represent`).

- `represent` makes the session a member if it is not one, and replaces any previous representative.
- `unrepresent` clears the representative only when this session is it; otherwise nothing changes.
- A representative that leaves the room, by `leave` or by the browser's member route, stops representing it. Deleting a room ends its representative too. Going offline does not.
- Each change pushes `room` to every online member of the room, and to the previous representative if it left. An action that changes nothing pushes nothing. Clients learn the current representatives from `GET rooms` when they connect.
- The representative is persisted with the room in SQLite (`relay_rooms`), so it survives restarts.

### Browser routes (authenticated like the rest of `{base}/api/v1/`)

- `GET relay/sessions` → `{ items: OnlineSession[] }`, the same list.
- `GET relay/rooms` → `{ items: RelayRoom[] }`, with `representative` as for devices.
- `POST relay/rooms` with `{ name, topic?: string | null, members?: string[] }` → creates or updates an explicit chatroom and its member sessions (enforcing the 200-room `429 mailbox_full` and 200-member `429 room_full` limits); omitting `topic` keeps an existing room's topic unchanged, while passing `null` or `""` (or whitespace) clears it.
- `GET relay/rooms/{name}?limit=&after=&before=` → `{ room: RelayRoom, messages: RoomMessage[], hasMore: boolean, nextBefore?: number }`: the newest `limit` (default 100, at most 200) messages with `after < seq < before`, the oldest first, and at most 1 MiB of their text columns (a message always fits on a page by itself). Without `before` the page ends at the newest message. `hasMore` says that older messages of the range are kept; `nextBefore` is then the `before` of the next page.
- `POST relay/rooms/{name}/members` with `{ sessionId, action?: "add" | "remove" | "represent" | "unrepresent" }` → adds, removes, elects as representative, or clears as representative a member session, whichever device owns it (429 `room_full` past 200 members, 429 `mailbox_full` if creating a new room past 200 rooms); removing the representative clears it.
- `DELETE relay/rooms/{name}` → deletes the room (`204 No Content`); if it had a representative, its online members get `room` without one.
- Owner browser sockets (`/api/v1/node/connect`) receive `room_updated { room }` after a committed room post, deletion, member change, managed-room creation or rename, project-room eviction, or removal by retention; it carries no message text.
- `POST relay/messages` with body `{ to, text, urgent?: boolean }` (1:1) or `{ room, text, mentions?: string[], urgent?: boolean, replyTo?: string }` (chatroom) → 200 `{ id, status: "delivered" | "queued", to: Target, room?, notified?, unmatched? }`, or 400, 403, 404, or 429 `{ error: <reason> }` with the same reasons as `send` (including `too_large` after mention resolution, no `self`; an unknown room is 404 `unknown_room`, and `not_member`, which a web post never gets, would be 403). The sender is `{ kind: "web" }`, with hops 0; direct messages from Bots and Cloud conversations are sent the same way and their senders are not told of expiry. In a chatroom, which must exist, only the `@`-mentioned members receive a `message` push that triggers a turn (see Rooms).
- `GET relay/events?limit=` (default 100, max 500) → `{ items: RelayEvent[] }`, newest first:
  ```
  RelayEvent = { id, at, from: Sender, to: Target, status: "queued" | "delivered" | "expired" | "rejected", reason?, deliveredAt?, urgent, replyTo?, hops, text }
  ```
  One entry per message, updated in place as its status changes. Rejected sends appear with a generated id.

### Boards (daemon-owned over `/api/node/ws`)

A swarm board is the kanban board of a coordinator session: its cards and their status. `packages/pika-node/src/relay.ts` observes `orchestration_state` snapshots emitted by workers, coalesces updates (`BOARD_UPDATE_THROTTLE_MS = 1_000 ms`, flushing immediately on hibernate or shutdown), and publishes `{ type: "board_update", sessionId, cards }` directly over the node's single `/api/node/ws` WebSocket (replacing legacy worker `board.ts` and HTTP `PUT /api/relay/v1/boards/{sessionId}`). The server keeps the latest snapshot per session in `relay_boards` (not derived, so `pika reindex` leaves it; deleting the session deletes it). Board routes are relay routes: `PIKA_RELAY=off` answers them 404 `relay_disabled`.

```
BoardUpdate = { type: "board_update", sessionId, cards: Card[] }
Card = { id, title, status: "todo" | "doing" | "blocked" | "done" | "failed" | "dropped", workerId?, agent?, note?,
         createdBy?, updatedBy?, createdAt?: number, updatedAt?: number }
```

- **WS `board_update` (`/api/node/ws`):** only the session's owning node may publish; updates `relay_boards` (capped at `<= 512` cards / `64 KiB` frame budget) and broadcasts to listening peers when applicable.
- **`GET /api/v1/relay/boards/{sessionId}`** (owner) → `BoardView`, or 404 `not_found` when the session has none.
- **`GET /api/v1/relay/rooms/{name}/boards`** (owner) → `{ room, items: BoardView[] }`, the boards of the room's member sessions in member order, each with the member's `online`; 404 `not_found` for an unknown room.
  ```
  BoardView = { sessionId, device, deviceName, name?, title?, project?, online?, updatedAt, receivedAt, cards: CardView[] }
  ```
  Times are ISO strings: `updatedAt` the snapshot's, `receivedAt` when the server stored it; `CardView` is `Card` with ISO `createdAt` and `updatedAt`. `name`, `title`, and `project` come from the online session, else the room member or pika's records.

### Tests (Rust)

Use a WebSocket client (for example `tokio-tungstenite`) against the real router. Cover:
- auth and the 401 response;
- `hello` and `welcome`, the 10 s hello timeout, and ownership (4403, 4409, 4410);
- delivery with `ack` and `sent: delivered`;
- an offline target: queued, then delivered on reconnect;
- expiry with a short TTL, sending `status: expired` to an online sender;
- deduplicated re-push after a dropped connection;
- large informational hop counts, every remaining rejection reason, the rate limit, and the per-target and global queue limits;
- the heartbeat timeout marking a session offline;
- revoking a device, and continuing it by pairing, which close with 4401;
- `deviceName` in every object that carries `device`, the sort order of the session lists, and renames showing at once;
- `PIKA_RELAY=off`, health `features`, and the browser routes, including web sends;
- room posts: `unknown_room`, `not_member` storing and pushing nothing, mentions reaching members only with the rest in `unmatched`, and web posts to any existing room;
- room actions only for the calling device's sessions: each from the owner, 403 `not_owner` from another device changing nothing, 400 `unknown_session` for an id nobody owns;
- node HTTP routes: named-session room lists/details/actions, `limit`/`after`/`before` paging with `hasMore`/`nextBefore`, a non-member room and non-member leave/unrepresent refused, leaving hides roster and messages, owner repeated removal stays `200`, `.`/`..` creation refused, requests without `X-Pika-Session-Id` answer `409 node_upgrade_required`, stale membership never grants ownership, revoked/missing `pkn_` refused, and `pkn_` refused on `/api/v1/relay/*`;
- boards: upload by the owner only, validation and the 200-card and 64 KiB caps, stale snapshots, the room and session reads, and deletion with the session;
- room representatives: `represent` replacing and joining, `unrepresent` by others changing nothing, leaving, browser removal, and deletion clearing it, the `room` frame reaching exactly the online members, and the summaries in every room route.

## Host Context & IPC Bridge (`packages/agent-modules/host-context.ts`)

Workers never receive `pkn_` credentials or process-global credential registries. `pika-node` passes `AgentHostContext` directly to `createModule(host)`:

- `host.daemon.relay` multiplexes session connect/send/ack/state over the daemon's single `/api/node/ws` WebSocket and proxies `/api/node/relay/*` HTTP lookups. Worker-originated frames are restricted by type to `send`, `ack`, `state`, and `pong`; `fromSessionId` is bound to the worker's session, `sessionId` is stripped, and any other frame type (such as `handoff`, catalog, board, or room-control frames) is refused and not forwarded.
- `host.config` supplies non-secret display `serverUrl`, `exclude` patterns, `disabled`, and `relay` settings (`sideAnswers`, `sideAnswerSeconds`).
- `host.childSessionHooks` and `host.sessionModes` replace process-global `Symbol.for("pi-extensions.*")` slots.

## Extension (`packages/agent-modules/pika/relay/`)

### When a session connects

A session connects over `host.daemon.relay` when all of these hold:
- `PI_RELAY_DISABLED` is not `1`;
- `host.daemon.relay` is present and `isExcluded(cwd)` is false;
- `ctx.mode` is `tui` or `rpc`;
- the session is not a child (and not a `conversation`);
- the user has not run `/relay off` in this session.

Otherwise it stays offline. `/relay` explains why, and the reason is reported once per process with `ctx.ui.notify` only for an unsupported server.

**Tools and the child hook follow the same conditions.** The tools are registered only in a session that is not a child and runs in `tui` or `rpc` mode; print and json sessions, including every Subagents and Herder child, never get them. The child-session hook is registered only while at least one session in the process could connect (not excluded, not `/relay off`, a supported mode, credentials present), because a registered hook makes Subagents persist every child session to disk; `/relay off` and `/relay on` re-evaluate it.

**Children:** the extension registers a child-session hook on `host.childSessionHooks` (`AgentHostContext`). Subagents and Herder append its factory last to every child session. The factory records the child's session id in a host-scoped set when its `session_start` runs. The relay instance in a child defers its connect decision until after `session_start` handlers have run, and stays offline if its id is in that set.

**Lifecycle:**
- One connection per online session, opened after `session_start`.
- On session replacement (`/new`, `/resume`, fork), the old connection closes and the new session connects.
- On `session_shutdown` the connection closes.
- A credentials change reconnects to the new server, or disconnects on logout.
- Reconnects use backoff of 1 s, 2 s, 4 s … up to 30 s, with jitter. Close codes 4401, 4403, 4409, 4410 and 4503 stop reconnecting until credentials change or `/relay on`. 4410 means another pi process opened the same session and took it over; `/relay on` takes it back.
- **Leaving:** on `session_before_switch` or `session_before_fork` the session closes its connection (code 1000) without reconnecting, so the server keeps its messages queued and enforces their TTL. Nothing is held locally. If `session_shutdown` has not followed within 10 s (the replacement was cancelled, or failed as a `/clone` of an unsaved session or a `/resume` of a session whose cwd is gone can), or at the next user prompt or `/relay` command, it reconnects and the server pushes again whatever has not expired.
- The extension answers `ping` with `pong`, and treats 45 s without any frame as a dead connection.
- It sends `state` on `agent_start` (busy) and `agent_end` (idle), and when the session name or model changes.

### Receiving

For each `message` not yet seen in this session:
1. Deliver it with `pi.sendMessage({ customType: "relay-message", content, display: true, details })`, where `details` holds the message fields:
   - when the session is idle, `{ triggerTurn: true }`;
   - when busy, `{ deliverAs: "steer", triggerTurn: true }` if the message is urgent, or if its peer is a conversation of the session (see below) and no earlier message of that peer waits as a follow-up;
   - otherwise `{ deliverAs: "followUp", triggerTurn: true }`.
2. Append a custom entry with `pi.appendEntry("relay-received", { id, from, text, replyTo, hops, urgent, at })`. It keeps the text in the transcript even if a queued delivery is later dropped: pressing Esc, or RPC `clear_queue`, clears pi's steer and follow-up queues, and only plain user messages are restored to the editor.
3. Send `ack`.

If `sendMessage` throws, there is no receipt and no `ack`, so the server pushes the message again. Delivering before recording means a failed delivery never leaves a receipt that would suppress that retry. If recording fails after delivery, the message is still acknowledged, because pi already holds it.

**Conversations:** pi holds a follow-up until the turn ends. A busy session that writes to the sender meanwhile has not read the sender's message, so the two messages cross and each side answers the other's stale one. A message's peer is its room (`#<room>`), else its sending session; web UI messages have none. A peer is a conversation of the session for 30 minutes after the session last sent to it (`relay_send`, `relay_room` send, `/relay send`) or its model last read a message of it, which is when pi emits `message_start` for the `relay-message`. A peer's message never overtakes an earlier one of the same peer that waits as a follow-up, unless it is urgent.

**Unread messages:** a delivered message of a peer stays unread until its `message_start`. `agent_settled` forgets what is still unread then, because Esc or RPC `clear_queue` dropped it. `relay_send` and `relay_room` send refuse a send to a peer once for each unread message of it (see Tools), so the model reads the peer's message before it writes again. `/relay send` comes from the user and is never refused.

**During replacement:** the session is offline while leaving (see Lifecycle), so no message or status arrives for it then.

**During compaction or a tree summary:** pi would start a run alongside it, so a message that arrives between `session_before_compact` and `session_compact` or `session_compact_failed` (or between `session_before_tree` and `session_tree`) is neither delivered nor acknowledged. When it ends, or the session is idle again, the session reconnects and the server pushes again whatever has not expired.

Seen ids are the `relay-received` entries of the current session (scanned on connect) plus an in-memory set, so a re-push after a reconnect or `/resume` is acknowledged without being delivered again.

**Content** for a session sender:
```
[relay] Message <id> from pi session <sessionId> ("<name or title>") on <deviceName, else device>, project <project>[, replying to <replyTo>][, marked urgent]:

<text>

This message came from another pi session through pika relay, not from your user. To answer, call relay_send with to "<sessionId>" and replyTo "<id>". Messages can cross on the way: if this one adds nothing to what you already sent, do not reply just to say so.
```
A room message ends with the same last sentence.
For the web UI:
```
[relay] Message <id> from your user in the pika web UI[, marked urgent]:

<text>
```

**Unanswered answers:** a message that starts a turn or waits as a follow-up reaches the model right after an answer the user has not replied to, in the same place a user's reply would take. The model then takes that answer for read and ends the new turn with a summary of it, so a question the user never saw scrolls away above the relay exchange. Every delivery from a session except a steered one therefore ends with one more paragraph:
```
Your user has not written since your last answer to them, so do not take that answer as read. If it still holds something they need (a question, a decision, a result), repeat that in full, not as a summary, in the answer that ends this turn, then say what changed since.
```
A steered message comes before the turn's answer and has no such paragraph; a web UI message is from the user and has none either.

Register a message renderer for `relay-message` that shows one line, `✉ relay ← <sender> [#room] [urgent] [reply to <id>] · <size>` (`42 chars`, `1.2k chars`, `12k chars`), and the text under it only when the message is expanded (Ctrl+O); the content the model reads stays as above. `relay_send` and `relay_room` render their calls and results the same way, one line each until expanded. Every send the server accepts is recorded with `pi.appendEntry("relay-sent", { id, to?, label?, room?, mentions?, text, replyTo?, urgent, status, at })` (`to` and `label` for a session, `room` for a chatroom; `status` is the `sent` answer's `delivered` or `queued`); a rejected, failed, or unanswered send records nothing. `/relay log` lists the branch's `relay-received` and `relay-sent` entries.

**Untrusted fields:** every field of a message comes from another device or the web UI. Before rendering, strip ESC sequences and C0/C1 control characters except `\n` and `\t` from the text and every sender field. In the model-facing header, also collapse whitespace (including newlines) in `name`, `title`, `device`, `deviceName`, and `project` and remove double quotes, so a field cannot forge a second header line.

### Swarm boards (daemon-owned)

Swarm boards are published directly by `packages/pika-node/src/relay.ts` from daemon-observed `orchestration_state` events (`board_update` over `/api/node/ws`, throttled to `<= 1/s` per session with immediate flush on hibernate/shutdown). Worker modules do not upload boards directly.

### Side answers

Client-only (`packages/agent-modules/pika/relay/side.ts`); the wire format is unchanged. A busy session that leaves a message from another session unread for `relay.sideAnswerSeconds` of `pika.json` (60 s; `relay.sideAnswers: false` or `/relay side off` turns it off) answers it with one model request beside the turn:

- **Request:** the messages of the turn's last `context_with_system` (pika loads last, so that is what the provider got), the non-error assistant messages and tool results since its `message_end`, a placeholder tool result ("still running for N") for each tool call without one, and a user message `[relay side request] …` holding the message and the answers already given in this run. It goes through `ctx.modelRegistry.streamSimple` with the session's model, `reasoning` set to its thinking level, and its session id, and no `toolChoice`, which on Anthropic would drop the cached messages. Tool calls in the response are never run. `timing.sideTimeoutMs` (120 s) bounds it.
- **Outcomes:** `NO_REPLY` sends nothing. Text sends `[side answer] <preamble>\n\n<answer>`. `DEFER: <reason>`, an empty or tool-call-only response, a failure, or the timeout sends `[busy notice] …` with the run's duration, the oldest running top-level tool and its duration, when the message is read (after the current tool calls when steered, else when the turn ends), and the reason. Both are replies (`replyTo` the message, `hops` the message's plus one; in a room with `mentions: [sender]`) through the same `send` as the tools, without the unread check.
- **The turn:** after an answer, a `relay-side` custom message `{ id, replyId, label, question, text }` is steered in, quoting the question and the answer. pi may deliver the message itself only after the turn, in a turn of its own, so the note comes first and tells the model to correct the answer rather than answer again. The message's unread entry is marked refused, so a correction is not refused.
- **Scheduling:** a timer per message, started after its `ack`; one request at a time, in due order. A message is skipped or its request aborted, and nothing is sent, when its `message_start` comes first, at `agent_settled`, when the session leaves or shuts down, and when side answers are turned off. `agent_start` forgets the previous run's request, so a message due before the run's first request gets a busy notice.
- **Never side-answered:** web UI messages, and messages whose text starts with `[side answer]` or `[busy notice]`, so two busy sessions cannot answer each other's automatic replies.

### Hops

The extension tracks `runHops`. It resets to 0 at `before_agent_start` with `messageType: "user"`. Each delivered relay message raises it to `max(runHops, message.hops)`. Outgoing messages carry `hops = runHops + 1`, and `/relay send` from the user carries 1. In `0.11.0` the server never trusts client-supplied `hops` for Cloud Bot delivery: `PikaDO` recomputes authoritative `hops` (Human `0`; Cloud Bot `triggering_hops + 1`; local Agent `issuingAdmission.hops + 1` resolved from the daemon-injected `issuingAdmissionId`) and stops Bot wakes at `hops > 3` while posting the message visibly. The local `runHops` count remains informational wire metadata; per-session and per-device send rates still bound relay activity, and servers from before this change may still enforce their former configured hop limit and answer `hop_limit`.

### Tools (registered in top-level sessions only)

- **`relay_list`** `{ device?, project?, query? }` → the online sessions from `GET /api/node/relay/sessions` (via daemon IPC), excluding this session, filtered (`device` matches the device name or id, `query` matches id, name, title, cwd, case-insensitively). Each line shows the id, device (its name, else its id), project, name or title, state, model, and how long it has been online.
- **`relay_send`** `{ to, text, urgent?, replyTo? }` → sends over the connection and waits for `sent` (up to 10 s):
  - `delivered` → "Delivered message <id> to <label>.";
  - `queued` → "Queued message <id> for <label>: it has not been delivered yet. If it is not delivered within 5 minutes it is dropped and you will get a notice.";
  - `rejected` → an error result naming the reason.
  - If the session is not connected, an error result explaining why.
  - If the target (a session id, or `#<room>`) has unread messages not yet refused for, an error result, without sending; the next send goes out unless another message arrived. When every such message is steered or starts a turn: "Not sent: message <id> from <label> arrived while you were writing yours, and you have not read it yet. It follows this result: read it, then send again if your message still adds something." When one waits as a follow-up: "Not sent: message <id> from <label> waits for you until your current turn ends. End your turn now to read it, then reply if your message still adds something."
  - No `sent` within 10 s, a connection that drops first, or an aborted tool call (pi's abort signal) → an error result saying the message may or may not have been accepted; `relay_status` records it as `unknown` (`timeout`, `closed`, or `cancelled`). A send that never left the session (the connection went offline, or the call was aborted before it was sent) is recorded as `failed`.
  - The `delivered` and `queued` results end with: "Any answer arrives as a new [relay] message after your current turn ends, never during it: do not sleep or poll for it. End your turn now, telling your user what you are waiting for if that helps." The tool descriptions of `relay_send` and `relay_status` say the same. In a live test a model otherwise kept sleeping and polling `relay_status` inside its turn, while pi held the answer until that turn ended. `/relay send` shows the results without this sentence.
- **`relay_room`** `{ action: "list" | "history" | "send", room?, text?, mentions?, urgent?, replyTo?, limit?, after?, before? }` → lists rooms, reads a room's history, or posts to a room. `history` requires a positive `limit` (default 50, max 200), passes `after` and `before` (including `before=0`) through, and shows `hasMore` / `nextBefore` (with the `before` value to page back) so the model can read older pages. Missing relay HTTP routes on older servers are reported as missing endpoints for collection requests, `relay_disabled` as relay being off, and malformed `items` payloads as errors rather than empty lists. It cannot join or leave: only the user does (`/relay join`, the web UI). A post refused as `unknown_room` or `not_member` says so, and an accepted one names its `unmatched` mentions.
- **`relay_status`** `{ id? }` → the state of messages this session sent in this process (`queued` | `delivered` | `expired` | `rejected` | `failed` | `unknown`), newest first, at most 50.

### Notices to the sender

On `status: expired`, the extension sends `pi.sendMessage({ customType: "relay-notice", content, display: true, details }, { deliverAs: "steer", triggerTurn: true })` with:
```
[relay] Your message <id> to <label> expired: it was not delivered within 5 minutes and was dropped.
```
When the session is idle, the notice starts a turn, and its content ends with the paragraph for unanswered answers (see Receiving). The renderer for `relay-notice` shows the first line only.

`status: delivered` updates `relay_status` silently and does not wake the session.

### Command `/relay`

- `/relay` shows the connection state and reason, the server URL, this session's id, and the online sessions.
- `/relay send <sessionId> <text>` sends as the user (hops 1).
- `/relay rooms`, `/relay join <room> [topic]`, and `/relay leave <room>` list, join, or leave chatrooms; `/relay log` lists the branch's relay messages.
- `/relay represent <room>` makes this session the room's representative, refused unless swarm mode is on; `/relay represent off [<room>]` stops. Turning swarm mode off stops representing every room.
- `/relay side [on|off]` shows side answers, or overrides `relay.sideAnswers` for this session.
- `/relay off` and `/relay on` disconnect or reconnect this session for its lifetime.

### Tests (Vitest, offline)

- A fake relay server using the `ws` package (a devDependency) and real pi sessions with the faux provider, as pika's tests do.
- Cover:
  - each connect condition: mode, child, excluded, disabled, unsupported server, and credentials appearing late or switching;
  - `hello` contents;
  - `state` updates;
  - delivery when idle (starts a turn), when busy (followUp), when urgent or from a conversation (steer), and in order behind a waiting follow-up;
  - the refusal of a send that would cross an unread message, once per message, and forgetting messages a cleared queue dropped;
  - the paragraph for unanswered answers on every delivery but a steered or web UI one, and on an idle session's expiry notice;
  - the receipt entry, deduplication across reconnect and `/resume`, and `ack`;
  - hop accounting;
  - the three tools and every `sent` outcome;
  - the expiry notice waking the sender;
  - reconnect backoff and the terminal close codes;
  - `/relay` subcommands;
  - side answers: the repeated request and its placeholder tool results, each outcome, tool calls never run, the note steered into the turn, rooms, dropping an answer the turn read first, the timeout, the settings, and never answering the web UI or an automatic reply;
  - a real Subagents child staying offline.

## Web (`apps/web/`)

- **"Active sessions" page** at `/active`, linked in the sidebar above Devices, with a count badge of online sessions.
  - Online sessions are grouped by device id, each group headed by the device name. Each row shows the name or title, project, cwd, an idle or busy indicator, the model, how long it has been online, and the last activity.
  - When `recorded`, the row links to the session page.
  - Each row has a "Message" action that opens a composer: text, an "urgent" checkbox, and Send. Send posts `relay/messages` and shows the resulting status.
  - The page polls `relay/sessions` and `relay/events` every 3 s while visible.
- **"Recent messages"** on the same page: the events, newest first. Each shows the sender, the target, the status (with the reason for rejections), the time, and the text collapsed to 3 lines and expandable.
- **Session page:** shows an "Online" badge and the same Message action when the session is online.
- **Turns started by a relay message:** `GET sessions/:id/turns` gains `customType?: string`, the `customType` of the `custom_message` that started the turn (absent for user prompts). It is read from the existing `entries.custom_type` at the turn's `startSeq`, so it needs no migration or reindex. The turn list shows a `relay-message` turn as "Relay message" with a message icon instead of "Prompt N" with a person icon, and other extension-started turns as "Extension message"; their text is unchanged.
- **Room boards:** a chatroom's header has a Messages | Board switch. Board replaces the messages and composer with the swarm boards of the room's members (`GET relay/rooms/{name}/boards`, polled every 3 s like the history): one group per coordinator session, headed by its name, project, device, and when it was updated, with columns To do, Doing, Blocked, and Done. Failed and dropped cards sit under Done with a "Failed" or "Dropped" tag. Each card shows its title, note, agent, and when it was updated. Without boards, one line says so.
- **No relay:** when the server has relay off, or health lacks `"relay"`, the page explains that relay is off and the sidebar item is hidden.
- Tests in the existing web suite, in the existing Notion-like style, in light and dark.

## Reverse proxies (`deploy/`)

- **nginx:** configure `location /api/node/ws` (and `/pika/api/node/ws` in the path example) and `location /api/v1/node/connect` with `proxy_http_version 1.1`, `Upgrade $http_upgrade`, and `Connection "upgrade"`.
  - Repeat `Host`, `X-Forwarded-For`, and `X-Forwarded-Proto`, because a location with its own `proxy_set_header` inherits none from the server block.
  - `auth_basic off` on `/api/node/*` (while keeping `/api/v1/*` protected).
  - The default 120 s read timeout is enough with the 20 s client-initiated `ping`/`pong` heartbeat.
- **Caddy:** proxies WebSockets as is. Exempt `/api/node/*`, `/api/public/*`, `/auth/clients/token`, and `/api/health` in the optional `basic_auth` matcher.

## End to end (`scripts/e2e.sh`)

- Two real pi processes (RPC mode, faux or mock provider) logged into the real server.
- A asks B something with `relay_send`; B's turn starts with the message, and B's reply reaches A.
- A nine-message relay chain preserves the informational hop counts without a hop rejection.
- A message to a session that goes offline expires with a short test TTL, and A receives the notice.
- The dashboard is screenshotted in light and dark with both sessions online and messages listed.
- A message sent from the dashboard reaches B.
