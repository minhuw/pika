# Pika Core Domain & State Ownership

This page is the single source of truth for Pika's domain nouns, cardinalities, cross-cutting invariants, and authoritative state owners. Sibling specs ([DOCUMENTS.md](./DOCUMENTS.md), [DESIGN_SYSTEM.md](./DESIGN_SYSTEM.md), [NODE.md](./NODE.md), [RELAY.md](./RELAY.md), [SPEC.md](./SPEC.md), [outbox/contract.md](./outbox/contract.md)) implement this contract and never redefine its nouns.

**In one sentence:** two **Actors** (`Human`, `Bot`) act on three **Resources** (`Conversation`, `Agent`, `Document`) optionally grouped by one **Scope** (`Project`) and coordinated through one **Shared Channel** (`Room`), with every mutable fact owned by one authoritative writer.

## 1. The 7 Core Nouns

Nothing else exists at the top level of Pika's domain model.

### Actors (2)

- **`Human`** (`actor:human:owner`) — Root Principal. Holds interactive owner authority via browser cookie, Desktop `pko_`, or allowlisted E2E `NodeSocket` (`origin: "e2e_client"`).
- **`Bot`** (`actor:bot:<botId>`) — Cloud-first Delegated Principal stored directly in per-tenant **`PikaDO`** (zero separate `BotDO` class; Cloud is strictly 2 layers: `PikaDO ↔ ConversationDO` + `DocumentDO`). Runs 24/7 via Cloud `Conversation`s and may operate local `Agent`s only within granted policy and node ceilings. `SOUL.md` (`<= 8 KiB`) holds persona and standing instructions only — never memory, never policy.

### Scope (1)

- **`Project`** (`project:<id>`) — Ultra-thin logical metadata scope uniting **UI grouping + IAM permission boundary + Memory scope**. Carries zero runtime logic and zero message routing. Replaces and retires legacy `Workspace`, `Deck`, and `Place` domain containers.
  - Default UX: attaching a Git `Repo` auto-creates a 1:1 `Project`.
  - Multi-repo Projects, zero-repo (pure docs/knowledge) Projects, and ad-hoc unscoped resources (`projectId = null`) are equally first-class.

### Resources (3)

- **`Conversation`** (`conv:<id>`) — Cloud-only durable multi-turn dialogue (`workers/pika-conv` `ConversationDO`), 24/7 available, with zero local filesystem or shell.
  - Fixed immutable `trustClass` (`owner_trusted | untrusted_external`) and fixed immutable `projectId?` are set at creation; incompatible-trust admissions never coalesce into one model turn.
  - Subsumes legacy `BotRun`: every scheduled, webhook, `#room`, or document Bot execution is a `Conversation` carrying trigger metadata.
  - Plain human Cloud Conversations keep `RFC-010`'s irreversible `private_memory` vs. `external_tools` latch (`PikaDO` is the single serialized writer committing the latch before either private-memory read or external/node effect executes); Bot Conversations enforce `RFC-014` policy isolation.
- **`Agent`** (`agent:<nodeId>/<agentId>`) — Local execution resource on a physical `pika-node` (`kind: "agent"` — the **only** live session kind on `pika-node`), bound to a `Node` + `Directory` or `Worktree` + `bash` + OS sandbox (`RFC-013`) + LSP + local tools/terminals.
  - Identified globally by composite `(nodeId, agentId)` plus verified `currentRoot`; spans live, hibernated, and archived lifecycle states.
  - Subsumes `Session` as a top-level noun (`Session` is demoted strictly to internal JSONL transcript/archive storage).
- **`Document`** (`doc:cloud:<id>` | `doc:local:<nodeId>:<path>`) — Editable and reviewable content artifact (`text`, `table`, `slides`, `diagram`, `latex`, `typst`, `web`/source) unifying product mental model, shared UI review shell, and permission actions (`doc:read`, `doc:comment`, `doc:propose`, `doc:edit`) across **two explicit storage backings (`backing: "cloud" | "local"`)**. Conflating Yjs `DocumentDO` persistence with local filesystem/Git persistence is strictly forbidden. Full contract: [DOCUMENTS.md](./DOCUMENTS.md).

### Shared Channel (1)

- **`Room`** (`room:<name>`, `#room`) — Named multi-party Relay channel holding persistent `Actors` (`Human`, `Bot`) and ephemeral task-scoped `Agents`, with optional `projectId?`.
  - Persistent `Room` membership (`Human`, `Bot`, `Agent`) is strictly logical and is **never** auto-pruned, rebuilt, or merged by physical checkout/repo keys; multiple `Room`s may bind to one logical `Project` (no `UNIQUE(project_key)` on `rooms`).
  - Entering a `Room` never escalates any member's permissions. In single-owner Pika, mentions from your own `Bot`s or `Agent`s in `#room` **inherit the sender's `trustClass`** (so an `owner_trusted` Bot A `@botB` stays `owner_trusted` with Project memory, while `untrusted_external` Webhooks never escalate).
  - Automatic replies (including failure lines) carry `autoReply: true` and never re-wake peers; `@all` and `@everyone` notify Humans/Room subscribers and never wake Bots.
  - Anti-loop protection reuses the existing `hops` column computed **server-side** in `PikaDO` (Human message = `0`, Bot/Agent message = `parentHops + 1`; `hops > 3` posts visibly without waking Bots) plus a simple per-Bot-per-Room rate limit (5 wakes/min).

## 2. Hidden Physical Layer

Infrastructure primitives below the 7 user-facing nouns (never top-level domain peers):

| Primitive | Canonical Key / Path | Role |
| --- | --- | --- |
| **`Node`** | `node:<nodeId>` | Physical machine running `pika-node` (`$PIKA_NODE_HOME`). |
| **`Repo`** | `repo:<normalized-url>` | Canonical cross-machine Git identity produced by one shared normalizer in `@pika/protocol`. |
| **`Folder`** | `local:<nodeId>:<sha256_16(canonicalRootPath)>` | Non-Git local root identity on a specific `Node`. Not the document folder of a Cloud `Document`, which is only a path in the owner's library ([DOCUMENTS.md](./DOCUMENTS.md) §4). |
| **`Directory`** | Canonical POSIX absolute path on a `Node` | Concrete local checkout or folder path. |
| **`Worktree`** | `<git-common-dir>/pika/worktrees/<purpose>/<id>` | Isolated Git working copy subordinate to an `Agent` or local review copy. |

**Hard restriction:** Exactly **one** canonical `local:` physical key format (`local:<nodeId>:<sha256_16(canonicalRootPath)>`) and **one** shared Git remote URL normalizer in `@pika/protocol` (keeping parity with `crates/pika-core/src/util.rs:250–259`) exist across the codebase. Legacy `local:<name>@node:<id>` (`Deck`) keys and raw unhashed browser paths are forbidden. Logical `Project` membership is always assigned explicitly per resource (`projectId`) separate from physical `repo:`/`local:` keys so a single Git `Repo` shared by Projects A and B composes cleanly in search, `dream`, and GC (`crates/pika-core/src/gc.rs`).

## 3. Graph Cardinalities

| Relationship | Cardinality | Rule |
| --- | --- | --- |
| `Bot ↔ Project` | `M : N` | Granted via `bot_projects` membership and constant Rust preset×trigger tables (`RFC-014`); `Project`s do not own `Bot`s. |
| `Project ↔ Repo` | `M : N` | Linked via lightweight `project_repos` references; `Project`s do not own `Repo`s. One-time `0.11.0` backfill migrates existing `projects(key)` and physical memory scopes 1:1 into logical `projects(id)` + `project_repos`; when a repo links to 2+ Projects, Human `Agent` launch deterministically selects `projectId` from the active Project context or explicit launch picker (`null` if unscoped). |
| `Resource (Conversation \| Agent \| Document) → Project` | `N : 0..1` | Strictly at most one `Project` (immutable on `Conversation`; `null` allowed). |
| `Room → Project` | `N : 0..1` | Optional logical grouping scope (`N` Rooms per Project; never unique on physical key); carries zero routing, auto-pruning, or permission escalation. |
| `Repo → Directory / Worktree` | `1 : N` | Physical mapping on `Node`s only. |

## 4. Cross-Cutting Primitives

1. **Cloud-Once Policy (Lightweight IAM v1), Single-Owner Non-Parked Approvals, & Authority Separation:**
   - Lightweight IAM v1 evaluates **once in Cloud `PikaDO`** via **two constant Rust tables** (`3 presets [Reader | Proposer | Operator] × 7 trigger kinds`, taking the stricter of `allow | ask | deny`) plus explicit Rust code scope checks (`this doc`, `this room`, `own conversation`, `this project`), passing a resolved `tool → effect` map to `ConversationDO` and 4 expanded concrete bounds (`execFloor`, `worktreePath`/`allocationId`, `allowedTools`, `allowedMemoryScopes`) to `pika-node` (zero custom policy DSL, zero duplicate TS/Node IAM evaluator).
   - Attribution never confers authority: `actor:human:owner` arriving from Cloud (`/api/node/ws`) is still bounded by `Node Local Ceiling` and `controllerGeneration` fencing; only `origin: "e2e_client"` holds direct E2E node authority.
   - **One single Cloud approval system (`ApprovalToolPark`, solely owned by `ConversationDO`):** Approvals are strictly **single-shot** (`approve_once` / `deny`) and **non-parked** — `ConversationDO` stores the frozen call + issuing `botEpoch` + expiry, returns `"waiting for owner"`, and ends the turn cleanly. `PikaDO` holds only the monotone Needs-you projection. Bot-controlled local `Agent`s run strictly `allow | deny` (zero `Node → Cloud` interactive approval bridge); interactive Human `Agent`s keep their direct `Web ↔ Node` UI unchanged.
   - Effective authority is the lattice meet of independent layers:
     `effective = Bot Preset ∩ Trigger Ceiling ∩ Conversation Scope/Trust ∩ Node Local Ceiling`
     where `Node Local Ceiling` (`config.cloudControl.mode: "off" | "propose-only" | "full"`, default `"propose-only"`) is backed by the `RFC-013` OS write sandbox (+ secret-file read deny below `"full"`) and applies strictly to `node_domain` actions (never to `doc:*`, `memory:*`, `room:*`, or `conv:*`).
   - **Single-writer epoch vs. generation boundary:** `PikaDO` is the **sole** writer of `botEpoch` (`kill_epoch`, synced to nodes as `{ botId, minEpoch }`), and `pika-node` is the **sole** writer of `controllerGeneration` — Cloud DOs never mutate `controllerGeneration`.
   - Modeled safety/liveness specs (narrowed to each model's declared abstraction bounds; files under `./bots/tla/` land with Commit 6 in this stack): [ApprovalToolPark.tla](./bots/tla/ApprovalToolPark.tla), [NodeControlTakeover.tla](./bots/tla/NodeControlTakeover.tla), and [BotPauseFence.tla](./bots/tla/BotPauseFence.tla).
2. **Relay Addressing, Unified Internal Admission, & `Wait` (`timer | node_online`):**
   - Relay routes strictly by explicit live entity (`actor:human:owner`, `agent:<nodeId>/<agentId>`) or `#room` — never inferred from `Repo` or `Directory` (direct `relay_send` to `actor:bot:<botId>` is refused in `0.11.0`; coordinate Bots via `#room`).
   - Every envelope carries authoritative `from`, `to`, `projectId?`, server-computed `hops`, and `idempotencyKey`.
   - All Cloud deliveries (schedules, webhooks, `#room`, document batches, `Wait` wakeups, `cloud_agent_inbox`) share one Unified Internal Admission Contract keyed by `(tenant, producer, occurrenceId, recipient)` with durable receipt deduplication independent of public client FIFOs ([InternalAdmissionInbox.tla](./bots/tla/InternalAdmissionInbox.tla)).
   - **Scoped `Wait` primitive (`PikaDO.waits` — `timer | node_online` only):** `PikaDO.waits` owns durable `timer` and `node_online` waits (each with a mandatory deadline under one atomic 32-slot tenant-wide quota for both `Bot` and plain `Human` `Conversation`s, producer `"pika_control"`, strict deadline priority over late `node_online`, and atomic `begin_seal` exclusion — [WaitLifecycle.tla](./bots/tla/WaitLifecycle.tla)). `agent_done`, `#room` mentions, and webhooks always wake natively via their own occurrence IDs (never wrapped in a Wait).
3. **Memory (`memory_notes`):**
   - One unified curated memory engine across scopes `user`, `project:<id>`, `bot:<botId>`, and `room:<room>` (`pinned` + `archival`, bounded Rust BM25 search in `crates/pika-core/src/memory_search.rs`, `memory_revisions`, secret screening, and `dream` consolidation). `SOUL.md` is Bot persona/rules only — never memory.
   - Logical `project:<id>` memory scopes are distinct from physical `repo:`/`local:` keys so repos linked to multiple Projects never collide during search, `dream` source filtering, or deletion/GC.
   - **Multi-project Bot visibility:** A scoped `Conversation` (`project:A`) with `trustClass = owner_trusted` auto-injects `SOUL` + `bot:<id>` + `project:A` only and restricts `memory_read` to `project:A`. An unscoped `Conversation` (`projectId = null`) auto-injects `SOUL` + `bot:<id>` only and allows on-demand `memory_read` across the Bot's policy-permitted projects. `trustClass = untrusted_external` takes precedence over automatic project injection and never auto-injects private `user` or `project:*` memory.
4. **Attention ("Needs you"):**
   - One canonical `AttentionItem` projection and one multi-tab notification deduplicator covering agent approvals/interruptions, bot needs, document review requests, and questions of Agents under a Bot (`agent_question`, with `with_bot`/`open`/`answered` before the final states; only `open` notifies).
   - Client write durability (`@pika/outbox`) and server background job queues (`PIKA_CLOUD_JOBS`) are separate mechanisms and never mixed into attention state.
5. **Orchestration:**
   - Core standardizes on two orthogonal primitives — **`Worker`** (async child execution with optional isolated worktree and one uniform completion event) and **`Board`** (shared task checklist) — plus one managed worktree namespace (`<git-common-dir>/pika/worktrees/<purpose>/<id>`).
   - `Herder` and `Foreman Arena` are decoupled opt-in extensions strictly on top of `Worker`: they never own separate worktree managers or leak into core tables, sandboxes, or permission policies.
6. **Bot items (`bot_items`):**
   - A **`BotItem`** is one entry of a Bot's lasting list of work across all its conversations (status `planned | in_progress | waiting | done | cancelled`, notes, links). It belongs to exactly one `Bot` (`Bot 1 : N BotItem`) and is **not** a core noun: it never replaces `Conversation`, `Agent`, `Document`, `Project`, `Room`, or `Wait`.

## 5. Forbidden Terms & Aliases

- **Never** use `"thread"` as an alias for `Conversation` (`thread` is reserved strictly for a `Document` margin `CommentThread`).
- **Never** use `"Run"` or `"BotRun"` as a top-level peer entity.
- **Never** use `"Session"` as a top-level peer of `Agent` (`Session` is internal JSONL transcript/archive storage only).
- **Never** use `"Workspace"`, `"Deck"`, or `"Place"` as a competing domain container alongside `Project`.
- **Never** create a `"MetaBot"`, `"Team"`, or `"Squad"` layer above `Bot` (top level is `Account/Tenant`; coordination is another `Bot` or `#room`).
- **Never** duplicate live mutable state across two Durable Objects or two SQLite databases.
- **Never** call a `BotItem` a task, card, or ticket, and never call it the `Board` of an orchestration (that `Board` is the shared task checklist of a `Worker` run).

## 6. Where Each Fact Lives, and Nowhere Else

| Fact | Single authoritative writer | Derived caches / read projections (never authoritative) |
| --- | --- | --- |
| Bot identity, slugs, config, `SOUL.md` (`<= 8 KiB`), `botEpoch` (`kill_epoch`), `bot_projects`, schedules, webhooks, preset (`Reader \| Proposer \| Operator`), & append-only budget ledger (`bot_budget_ledger`, `bot_usage_sources`) | `PikaDO` (per-tenant control plane; **sole** writer of `botEpoch` synced as `{ botId, minEpoch }` — zero separate `BotDO` class!) | None |
| `Project` metadata & `project_repos` references (`M:N`, incl. `is_legacy_default` for `< 0.11.0` physical-key lookup) | `PikaDO` (`projects`, `project_repos`) | Client UI grouping state |
| `Conversation` transcript entries, live turns, streaming state, single-owner non-parked Approvals, & archive outbox | `ConversationDO` (`workers/pika-conv`) — sole owner of live turn runtime & Approval execution; zero chat-body mirroring back to `PikaDO` | Ephemeral client UI stream; `PikaDO` Needs-you projection |
| `Conversation` control-plane index, config/tools authority, activation/archive/seal fences, & plain Human `data_access_mode` latch | `PikaDO` (`cloud_conversations`: existing columns incl. `config_revision`, `provider`/`model`/`tools_json`, `data_access_mode` latch, `init_nonce`/`init_deadline_ms`, monotone `meta_seq`, `archive_epoch`, `repair_state`/`repair_deadline_ms`, 4 seal witness cols `sealed_entry_id`/`sealed_entry_count`/`sealed_inbox_count`/`sealed_sha256`, plus new `project_id`, `owner_kind`, `bot_id`, `trust_class`, `logical_key`) | Cached read-only config snapshot inside `ConversationDO` |
| Durable `Wait` registrations (`timer \| node_online`) & tenant-wide 32-slot quota | `PikaDO` (`waits`) — **sole** owner for both `Bot` and plain `Human` `Conversation`s, waking via Unified Internal Admission (`producer: "pika_control"`) | None |
| `Agent` live state, process lifecycle, `agent_controllers`, `controllerGeneration`, `node_bot_min_epoch`, 3-state `cloud_agent_ops`, `node_allocations` | `pika-node` daemon (`$PIKA_NODE_HOME/node.sqlite`, sole SQLite writer) — **sole** writer of `controllerGeneration` (same-machine, same-directory; zero `restricted_sessions` or JSONL moves!) | `PikaDO` presence/catalog (`node_agents`, `relay_presence`, `cloud_agent_inbox`) |
| `Node` cryptographic identity, allowlist, & local `cloudControl.mode` ceiling | `pika-node` `$PIKA_NODE_HOME/{identity.json,node.sqlite,config.json}` | `PikaDO` `nodes` presence, `pkn_` hash, & `revoked_node_tokens` tombstone |
| `Room` logical membership (`Human`, `Bot`, `Agent`), history, & cloud delivery outbox (decoupled from physical checkout keys) | `PikaDO` (`relay_rooms`, `relay_room_members`, `relay_room_messages`, `relay_cloud_deliveries`) | Connected client/node caches |
| Transcript archive & full-text trajectory search | R2 (`.pjl` / `.pdx` / `.pix`) + `PikaDO` derived archive index | Local Pi JSONL source on `pika-node` prior to ingest |
| Cloud `Document` content, comments, proposals, versions, batch deliveries | `DocumentDO` (`workers/pika-docs`) + R2 `DOCUMENT_ASSETS` | `LibraryDO` owner summary index; browser `@pika/outbox` (`doc:...`) unsent drafts |
| Cloud document folder; index of links, tags, & past titles of Cloud `Document`s | `LibraryDO` (`workers/pika-docs`): folder in a column of its own, never in the document's summary; links & tags as pushed by `DocumentDO` from live content, resolved by title when asked | Graph, backlinks, & folder views in clients (bounded, `truncated` / `backfillPending`) |
| Local `Document` content & Git history | Local `Node` filesystem / Git checkout | Isolated review worktree under `<git-common-dir>/pika/worktrees/review/<id>` |
| Local review drafts & unsent edits/remarks | Browser `@pika/outbox` (`doc:...` / `file:...`; [outbox/contract.md](./outbox/contract.md)) | None (client-only until committed or explicitly sent) |
| Curated memory (`user`, `project:<id>`, `bot:<botId>`, `room:<room>`) | `PikaDO` `memory_notes` + `memory_revisions` | Session-start prompt injection; never mirrored to local `MEMORY.md` |
| Unified tenant Model Provider Catalog & Credential Snapshot (`vault:providers`) | `PikaDO` tenant Vault (AES-256-GCM under `PIKA_VAULT_KEY`, single `(tenantId, pairingGen, snapshotRev)`-versioned full Provider Catalog + Credential Snapshot; zero per-node provider overrides) | Synced read-only catalog & credentials in paired `pika-node` `$PIKA_NODE_HOME/agent/` & ephemeral in-memory `ConversationDO` config |
| Internal cross-worker authentication | Private `Edge → Docs`, `Edge → Conv`, and `Conv → Docs` Service Bindings trust reconstructed outbound identity headers (`Edge` builds fresh allowlisted `X-Pika-*` headers after route-specific auth — never global ingress stripping — `Conv → Docs` obtains concrete Rust decisions from `PikaDO` for argument-dependent Bot doc mutations, and CI/deploy gates enforce `workers_dev = false` and `preview_urls = false` on Docs/Conv); public-target `Conv → Edge` and `Docs → Edge` share `main`'s existing HMAC (`pika-tail` uses a shared-secret header) | None |
| Bot items (`bot_items`: title, status, body, links, last 20 notes) & per-Bot `bot_item_no:<botId>` counter | `PikaDO` (`bot_items`, `settings`) | Bot Home and Board read models in clients |
| Owner attention (`"Needs you"`) & tenant attention sequence | `PikaDO` (`attention_seq` cursor, closed-item log, & Needs-you projection; underlying truth in `ConversationDO` Approvals, `DocumentDO`, and local interactive Human `pika-node` prompts) | Canonical `AttentionItem` projection + single multi-tab notification deduplicator |
| Agent questions (`agent_question`) & who answered first | `pika-node` daemon (`agent.ts` `askedQuestions`/`respond` decides first; the worker receipt closes it) | `PikaDO` `attention_items` copy (ordered answers through it, `unused` when a receipt replaces a different answer), Bot chat and Needs-you cards |

## 7. Target vs. Current Transition & Doc-Rot Enforcement

- **Always-on core Pika, forward-only server/Edge migrations, & working remote node upgrade:** Cloud Conversations, Cloud Bots, and the Tenant Provider Vault are always on whenever `PIKA_CONV` is bound (replacing legacy feature toggles while keeping standalone `pika-server` and `AuthMode::None` refusal intact). Per `COMPATIBILITY.md` §1.4, migrations are **forward-only** for BOTH Cloudflare Edge/`PikaDO` AND standalone `pika-server` (native / Docker, which runs the same `init_schema` at `crates/pika-core/src/rusqlite_meta.rs:47` — operators must back up their SQLite DB before upgrading; `scripts/deploy-edge.sh` refuses Edge downgrade below `0.11.0` once migrated). A `pika-node` from an older release gets a clear `"update Pika"` error while remote upgrade keeps working: `PikaDO` keeps relaying opaque E2E encrypted frames so Web remote `"upgrade node"` works (`COMPATIBILITY.md` §1.5), sends NO `cloud_agent.*` or provider sync, and displays `"needs upgrade"` in UI. `0.11.0` drops legacy Bot v1 tables, `Deck`/`Workspace`/`Place` keys, local `MEMORY.md`, per-node model provider overrides, and dead local `conversation` branches on `pika-node`.
- **Mechanical anti-rot checks (`0.11.0` Phase C):** Factual invariants that can drift (top-level crate/package/worker/app inventory in `README.md`, `ddl.rs` table classification & counts, and prohibition of legacy `local:.*@node:` keys in living docs) are enforced in `tests/collection-manifest.test.ts` rather than hand-policed in prose.
- **Historical RFCs:** Files under `docs/rfcs/` are frozen point-in-time design records; whenever an RFC disagrees with this document, `docs/specs/DOMAIN.md` governs.
