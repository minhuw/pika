# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **The owner (primary).** One person who runs Pi coding agents on several of their own machines and self-hosts pika in a homelab, behind a reverse proxy that terminates TLS. They come back to pika to see what their agents did, what it cost, and what is running right now.
- **Public visitors (first-class, confirmed).** People the owner sends to a published project or trajectory at `/public`. They arrive without a login, without the owner beside them, and usually without knowing Pi, and the published pages have to make sense to them on their own.

## Product Purpose

pika stores every Pi trajectory from all of the owner's machines and serves it back. The owner uses it for four jobs, about equally often (confirmed):

1. **Debug a run:** what the agent did, in what order, and where it went wrong, down to the exact request each model call received.
2. **Audit cost and effort:** tokens, prompt-cache share, cost, and time across sessions, subagent families, and Herder runs.
3. **Watch live work:** which sessions are online and busy now, and messaging any of them through relay.
4. **Share:** publish chosen projects so that strangers can replay their trajectories.

Success means the owner can answer "what happened, what did it cost, what's running" without leaving the page they're on, and a stranger can follow a published trajectory from its first prompt to its last tool call.

## Positioning

pika keeps the complete, verbatim record. Every session line is stored byte-identical (`pika export` reproduces the original JSONL), the captured provider request is kept for every model call, and subagents, workflow children, and Herder steps are linked into families across machines. One Rust binary serves the record to one owner, with no team, tenant, or vendor in between, and the same server relays messages between the owner's running sessions. Cloudflare deployments (`PikaDO` ↔ `ConversationDO` + `DocumentDO`) extend the same record with always-on Cloud Conversations, Cloud Bots, and Cloud Documents.

## Operating Context

- Devices upload through the pika extension; each device pairs once from the web UI and keeps a per-device token.
- **Cloud Conversations (RFC-010, `0.11.0`):** repo-less general AI chats run directly on Cloudflare (`workers/pika-conv` `ConversationDO`) whenever `PIKA_CONV` is bound — always on for Cloudflare deployments, with no feature toggles — and project committed turns into the same owner archive under the reserved `Cloud` runtime. Coding Agents, local terminals, browser/desktop control, and local document backings remain on physical `pika-node` machines.
- **Cloud Bots (RFC-016, `0.11.0`):** Bots are cloud-first Actors (`actor:bot:<botId>`) owned by `PikaDO` and executed as Cloud Conversations on `ConversationDO`; `SOUL.md` holds persona only, curated memory lives in unified `memory_notes` (`bot:<botId>`), and permission presets are the fixed 3 × 7 Rust tables of RFC-014. Cloud Bots can drive local Agents on paired nodes only through RFC-015 control within the node's local `cloudControl.mode` ceiling.
- **Unified tenant model providers:** one tenant Vault (`vault:providers`) owns the full Provider Catalog and Credential Snapshot; paired `pika-node` daemons sync it over `/api/node/sync/providers`, and `ConversationDO` reads it in memory. There are no per-node provider overrides and no separate Cloud Magpie vault.
- Sessions come from Pi with subagents (single agents and scripted workflows), Herder runs (journal, goal, plan, steps), compactions, model switches, and images.
- The UI runs behind a reverse proxy under any base path, protected by pika's password (server-side sessions) or by the proxy.
- `/public`, `/public?project=<name>`, and `/public/s/<id>` serve published projects anonymously. Publishing serves prompts, responses, thinking, tool inputs and outputs, images, and raw entries scrubbed before leaving the server: agent memory (including memory tool calls, results, and any images inside omitted memory entries) is omitted, and rule-based redaction strips recognized credentials and secret-named fields (including pika device tokens and node credentials). Because redaction is rule-based and does not scrub personal data (such as emails) or text inside non-memory images, owners should review a project before publishing. Captured provider requests stay private, and the public UI has no relay or management controls.

## Core Domain (7 Nouns, RFC-014/RFC-016)

Nothing else exists at the top level of Pika's domain model ([`DOMAIN.md`](./DOMAIN.md)):

| Kind | Noun | Role |
| --- | --- | --- |
| Actor | **`Human`** (`actor:human:owner`) | Root Principal with interactive owner authority. |
| Actor | **`Bot`** (`actor:bot:<botId>`) | Cloud-first Delegated Principal stored in `PikaDO`; persona in `SOUL.md` (`<= 8 KiB`), memory in `memory_notes` (`bot:<botId>`), fixed 3 presets × 7 triggers IAM. |
| Scope | **`Project`** | Ultra-thin logical grouping + IAM boundary + Memory scope, linked **`M:N`** to Git **`Repo`**s (`projects` + `project_repos`); replaces legacy Workspace/Deck/Place containers. |
| Resource | **`Conversation`** | Cloud-only durable dialogue on `ConversationDO`, with immutable `trustClass` (`owner_trusted | untrusted_external`) and immutable `projectId?`; subsumes `BotRun`; plain Human Conversations keep the irreversible `private_memory` vs `external_tools` latch. |
| Resource | **`Agent`** | Local execution on a physical `pika-node` (`kind: "agent"` — the only live session kind on the node), bound to a Node + directory/worktree + bash + RFC-013 OS sandbox + LSP. |
| Resource | **`Document`** | Editable/reviewable content (`text`, `table`, `slides`, `diagram`, `latex`, `typst`, `web`/source) with two explicit backings: cloud `DocumentDO` and local filesystem/Git. |
| Channel | **`Room`** | Logical multi-party Relay channel (`#room`) holding persistent `Human`/`Bot` and ephemeral `Agent` members, with optional `projectId?`; decoupled from physical checkout/repo keys; server-computed `hops <= 3` and single-owner trust inheritance. |

## Capabilities and Constraints

- **Views:** a unified **Workbench** shell whose sidebar holds the places of the app, the list of the present view, `Fleet`, and `Settings`. Top-level places cover **Agents** (coding `Agent`s grouped across Projects, Machines, Directories, and Recents), **Conversations** (always-on Cloud Conversations for repo-less general AI chats, with live `Memory`/`Web`/`Browser`/`MCP` tool controls), **Documents** (cloud and local documents with Direct/Review proposals), **Chatrooms** (`#room` logical channels), and **Pika** Archive & Analytics; a public Statistics dashboard of daily tokens, model requests, trajectories, recorded cost, cache share, outcomes and measured performance, with searchable project/model breakdowns; filtered session list (`All | Coding | Conversations`) with families shown as trees; session view with timeline, ledger, and inspector, plus transcript, per-tool renderers, inline subagents, a context drawer showing exact request payloads, and replay; agent tree with timing and cost per family; Herder runs and run detail (when the opt-in `herder` module is enabled); active sessions with relay messaging; nodes (joining, renaming, revoking, browser sessions, RFC-013 sandbox settings, RFC-015 cloud-control ceiling, `needs upgrade` for `< 0.11.0` nodes); full-text search; settings with logical Projects (`M:N` Repos), Adopt Local Project prompts, unified tenant model providers (`vault:providers`), and Cloud MCP servers; login.
- **Unified `Needs you` (`AttentionItem`):** one tenant-wide inbox and `attention_seq` cursor in `PikaDO` projecting ConversationDO approvals (`host_approval`), Bot questions/needs/memory proposals, paused/offline-node incidents, isolated-quota saturation, and Document review requests/mentions. `Needs you` stands on top of the agents in every sidebar grouping, five rows at most, longest wait first.
- **Desktop notifications and the Dock badge** are on by default on macOS. While the window is unfocused, Pika alerts once for each new `Needs you` item and each `Agent` run that finishes or fails. Initial sync and reconnects stay silent. Clicking an alert brings Pika to the front and opens the item or Agent thread. The Dock badge shows the full count of open `Needs you` items and clears when none remain, notifications are off, or the user signs out.
- **Terminology:** Workbench, `Human`, `Bot`, `Project` (`project:<id>`), `Repo` (`repo:<normalized-url>`), `Folder` (`local:<nodeId>:<sha256_16(canonicalRootPath)>`), `Conversation` (`conv:<id>`), Cloud Conversation, `Agent` (`agent:<nodeId>/<agentId>`), `Document` (`doc:cloud:<id>` | `doc:local:<nodeId>:<path>`), `Room` (`room:<name>`), `Needs you` (`AttentionItem`), Subagent (read-only nested child execution), Scratch (temporary working directory outside any repo), session, trajectory, turn, record, model call, tool call, family, Herder run, step, Council deliberation, device/node, published project, relay, compaction. Record kinds: Prompt, Model call, Shell, Read & search, Write, Other tool, Subagent, Compaction.
- **Scale (from `docs/PERF.md`):** a year of data from five machines is 10,000 sessions and 2.56M entries over 40 projects and 6 models; sessions average about 256 entries, with outliers at 5,000 and 20,000; 30% of sessions are children. Tool results have a median of about 1 KiB and reach about 50 KiB. Latency targets: session list p95 < 100 ms, a 5,000-entry session p95 < 200 ms, search p95 < 300 ms.
- **Delivery:** the web UI is React, Vite, TypeScript, and Tailwind in `apps/web/`; release builds embed `apps/web/dist` in the binary, and one build works under any base path.
- **Themes:** light and dark both exist; the UI follows the system until the user picks one.
- **Tests:** `apps/web/tests` (Vitest) and the end-to-end script in `e2e/` drive the UI through `data-*` attributes and accessible names; future work keeps those hooks.
- **Orchestration modules:** core is `Worker` + `Board` + one managed worktree namespace (`<git-common-dir>/pika/worktrees/<purpose>/<id>`). `Herder`, `Foreman Arena`, and `council` are decoupled **opt-in** runtime modules (`optionalModules` / `PIKA_OPTIONAL_MODULES`), each with one manifest entry (`herder`, `arena`, `council`); without them no `herder`/`foreman_*`/`council` tools or commands are registered.

## Cloud Conversations, Cloud Bots, & Unified Providers (`0.11.0`)

Cloud Conversations, Cloud Bots, and the tenant provider Vault are **always on whenever `PIKA_CONV` is bound**; standalone `crates/pika-server` without `PIKA_CONV` returns `404` and omits `"cloud_bots"` from health. Legacy `cloud_conv_enabled` / `bots_enabled` toggles are removed; `cloud_emergency_drain` is the single operator kill/drain knob, and `AuthMode::None` still refuses public Cloud routes unless explicitly opted in.

- **Zero-node Workbench experience:** From Web or Desktop, the owner can create, stream, steer (`prompt` / `steer` / `follow_up`), continue, compact, pin, rename, search, repair, export, and delete Cloud Conversations without pairing or waking any machine. Multi-tab live wakeup works with zero physical nodes via the cloud browser WebSocket (`CloudBrowser`), with focus/reconnect fallback polling.
- **`Cloud` badge & Archive integration (`409 cloud_session_active`):** Committed Cloud turns project into the Pika Archive as verbatim trajectories attributed to the reserved `Cloud` runtime (displayed with a `Cloud` badge, distinct from physical machines, excluded from Relay direct messaging and public project publishing). "Resume in Workspace" routes archived Cloud sessions straight back to the live Cloud Conversation canvas while active. Regular Archive session or project deletes whose deletion closure touches an initializing, active, or sealed Cloud Conversation are blocked with `409 cloud_session_active`; deleting or archive-repairing a Cloud Conversation withdraws only that single Cloud stream without cascading into any linked physical child sessions. Completed isolated Bot runs (`bot_automated`) settle via `release` with a `30`-day R2 archive TTL.
- **Unified tenant model providers (`vault:providers`):** one encrypted tenant Vault record holds the Provider Catalog and Credential Snapshot (migrated once from `vault:magpie` + `vault:magpie_cloud` + `vault:cloud_providers` by `Migration 5`). `PikaDO` is the sole writer of monotone `snapshotRev === catalogRev`; paired `pika-node` daemons sync via `GET /api/node/sync/providers` + `POST .../ack` and hot-refresh on `settings_sync` scope `providers`. Local provider mutations are disabled while paired; there are no per-node provider overrides and no implicit Cloud-to-node credential fallback. Cloud provider endpoints still require an explicit public `https://` origin.
- **Irreversible `private_memory` vs `external_tools` data isolation:** plain Human Cloud Conversations latch one of the two mutually exclusive data-access modes in `PikaDO` once used: private memory and Cloud Documents acquire `private_memory` (subsequent `web`/`mcp` attempts return `409 memory_already_exposed`), while web search, remote MCP, and RFC-015 node tools acquire `external_tools` (blocking memory and Document calls with `403 memory_tainted`). Cloud memory is locked strictly to the owner's `user` scope: bounded `memory_read` (`<= 20` notes / `<= 64 KiB`) and create-only `archival` `memory_save` (no updates, forgets, project scopes, or dream tools). Bot Conversations enforce RFC-014 policy isolation and immutable `trustClass` instead.
- **Stage 4 multimodal & remote MCP extensions:** client-sized image attachments (PNG/JPEG/WebP downscaled on the client to `<= 512 KiB` base64, up to `2` images per message, zero server-side image decoding) and owner-allowlisted remote Streamable HTTP MCP servers (`vault:cloud_mcp`, defaulting to `replay: "unsafe"` and enforcing `external_tools` isolation).
- **Sealed export & decommissioning workflow:** Backups and decommissioning follow a lossless **freeze → seal → streaming export → verified conditional delete** flow: freezing halts new conversation creation; sealing atomically stops active runs while preserving every queued inbox input and records a deterministic 4-tuple manifest (`sealedEntryId`, `sealedEntryCount`, `sealedInboxCount`, `sealedSha256`); streaming NDJSON export independently verifies the manifest checksum (blocking decommissioning delete whenever incomplete or unverified); and conditional `DELETE` requires matching the verified sealed manifest before wiping Durable Object storage and withdrawing the Archive stream.
- **Forward-only migrations & remote node upgrade:** Cloudflare Edge/`PikaDO` and standalone `pika-server` migrations are forward-only (`COMPATIBILITY.md` §1.4); `scripts/deploy-edge.sh` refuses Edge downgrade below `0.11.0` once migrated. A `pika-node` from an older release gets a clear `"update Pika"` error while remote upgrade keeps working: it keeps relaying opaque E2E frames, receives no cloud control or provider sync, and shows `"needs upgrade"`.

## Brand Commitments

- The name is **pika**, lowercase.
- The logo is binding: a geometric pika-shaped "p" with a blue body `#4D90C2`, a coral ear `#F9856D`, a gold lower panel `#FCC64D`, and a white eye (`assets/pika-icon.svg`, `assets/pika-icon.png`). Its colors should inform the UI's system (confirmed); how they do so is a visual decision, not recorded here.

## Evidence on Hand

- Real content is the owner's own sessions on their server; none of it is in the repository.
- Realistic synthetic content: `e2e/scenario.ts` (real Pi sessions driven by the end-to-end script) and the deterministic one-year dataset from `scripts/perf.sh`.
- No user counts, testimonials, customers, or benchmarks beyond the `docs/PERF.md` targets; do not invent any.

## Product Principles

1. **The record is the product.** Show what happened completely and verbatim; never summarize away evidence the owner may need.
2. **Four jobs, one record.** Debugging, auditing, watching, and sharing are equal citizens, and none is a second-class view.
3. **Legible to strangers.** Anything the owner publishes must read without the owner there to explain it.
4. **One owner, their own data.** No team, tenant, or SaaS framing; the owner's machines, projects, and devices are the whole world.
