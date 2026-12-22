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

pika keeps the complete, verbatim record. Every session line is stored byte-identical (`pika export` reproduces the original JSONL), the captured provider request is kept for every model call, and subagents, workflow children, and Herder steps are linked into families across machines. One Rust binary serves the record to one owner, with no team, tenant, or vendor in between, and the same server relays messages between the owner's running sessions.

## Operating Context

- Devices upload through the pika extension; each device pairs once from the web UI and keeps a per-device token.
- Optional Cloud Conversations (RFC-010) run repo-less general AI chats directly on Cloudflare (`workers/pika-conv`) when zero physical `pika-node` machines are online or `PIKA_NODES_ENABLED=false`, projecting committed turns into the same owner archive under the reserved `Cloud` runtime.
- Sessions come from Pi with subagents (single agents and scripted workflows), Herder runs (journal, goal, plan, steps), compactions, model switches, and images.
- The UI runs behind a reverse proxy under any base path, protected by pika's password (server-side sessions) or by the proxy.
- `/public`, `/public?project=<name>`, and `/public/s/<id>` serve published projects anonymously. Publishing serves prompts, responses, thinking, tool inputs and outputs, images, and raw entries scrubbed before leaving the server: agent memory (including memory tool calls, results, and any images inside omitted memory entries) is omitted, and rule-based redaction strips recognized credentials and secret-named fields (including pika device tokens and node credentials). Because redaction is rule-based and does not scrub personal data (such as emails) or text inside non-memory images, owners should review a project before publishing. Captured provider requests stay private, and the public UI has no relay or management controls.

## Capabilities and Constraints

- **Views:** a unified **Workbench** shell with four top-level domains (**Agents** with 5-mode `Group by` across Workspaces, canonical Projects, Machines, Directories, and Recents, plus 5 Major Modes; **Conversations** for repo-less general AI chats—both node-hosted with live `Memory`/`Web`/`Browser`/`MCP` tool toggles and zero-node **Cloud Conversations**; **Chatrooms** grouped into Workspace `#ws-*`, Project Peer `#proj-*`, and Custom `#*` rooms; and **Pika** Archive & Analytics); a public Statistics dashboard of daily tokens, model requests, trajectories, recorded cost, cache share, outcomes and measured performance, with searchable project/model breakdowns; filtered session list (`All | Coding | Conversations`) with families shown as trees; session view with timeline, ledger, and inspector, plus transcript, per-tool renderers, inline subagents, a context drawer showing exact request payloads, and replay; agent tree with timing and cost per family; Herder runs and run detail; active sessions with relay messaging; nodes (joining, renaming, revoking, browser sessions); full-text search; settings with canonical `project_key` published projects, Adopt Local Project prompts, and origin-bound `Cloud Magpie` / Cloud provider settings; login.
- **Terminology (RFC-008 canonical nouns & RFC-010 Cloud terms):** Workbench, Workspace (user-named cross-repo task group with 1:1 `#ws-*` Chatroom), Agent (coding session bound to a directory/project), Conversation (repo-less general AI chat, either node-hosted or Cloud-hosted), Cloud Conversation (durable Cloudflare-hosted general AI chat running without a physical node), Cloud Magpie (origin-bound `vault:magpie_cloud` inference configuration), Subagent (read-only nested child execution), Scratch (temporary working directory outside any repo), canonical `project_key` (`repo:<url>` / `local:<nodeId>:<hash>`), session, trajectory, turn, record, model call, tool call, family, Herder run, step, Council deliberation, device/node, published project, relay, compaction. Record kinds: Prompt, Model call, Shell, Read & search, Write, Other tool, Subagent, Compaction.
- **Scale (from `docs/PERF.md`):** a year of data from five machines is 10,000 sessions and 2.56M entries over 40 projects and 6 models; sessions average about 256 entries, with outliers at 5,000 and 20,000; 30% of sessions are children. Tool results have a median of about 1 KiB and reach about 50 KiB. Latency targets: session list p95 < 100 ms, a 5,000-entry session p95 < 200 ms, search p95 < 300 ms.
- **Delivery:** the web UI is React, Vite, TypeScript, and Tailwind in `apps/web/`; release builds embed `apps/web/dist` in the binary, and one build works under any base path.
- **Themes:** light and dark both exist; the UI follows the system until the user picks one.
- **Tests:** `apps/web/tests` (Vitest) and the end-to-end script in `e2e/` drive the UI through `data-*` attributes and accessible names; future work keeps those hooks.

## Cloud Conversations (RFC-010)

Cloud Conversations extend the Workbench **Conversations** domain so the owner can hold durable, repo-less general AI chats even when zero physical `pika-node` machines are online (for example, on mobile while a laptop is asleep, or with `PIKA_NODES_ENABLED=false`). Coding `Agents`, `Bots`, Herder/Swarm/Council, and local `agent-browser` remain strictly on physical nodes.

- **Zero-node Workspace experience:** From Web or Desktop, the owner can create, stream, steer (`prompt` / `steer` / `follow_up`), continue, compact, pin, rename, search, repair, export, and delete Cloud Conversations without pairing or waking any machine. Multi-tab live wakeup continues to work with zero physical nodes via the cloud browser WebSocket (`CloudBrowser`), with focus/reconnect fallback polling.
- **`Cloud` badge & Archive integration (`409 cloud_session_active`):** Committed Cloud turns project into the Pika Archive as verbatim trajectories attributed to the reserved `Cloud` runtime (displayed with a `Cloud` badge, distinct from physical machines, excluded from Relay direct messaging and public project publishing). "Resume in Workspace" routes archived Cloud sessions straight back to the live Cloud Conversation canvas while active. Regular Archive session or project deletes whose deletion closure touches an initializing, active, or sealed Cloud Conversation are blocked with `409 cloud_session_active`, requiring lifecycle management through the Cloud Conversation flow; deleting or archive-repairing a Cloud Conversation withdraws only that single Cloud stream without cascading into any linked physical child sessions.
- **Origin-bound `Cloud Magpie` (`vault:magpie_cloud`):** Cloud Conversations authenticate inference strictly through a dedicated, origin-bound **Cloud Magpie** configuration (`vault:magpie_cloud`, validating an explicit `https://` origin and requiring a non-empty API key on creation or origin change) with **zero implicit fallback** to the node `vault:magpie` credential.
- **Irreversible `private_memory` vs `external_tools` data isolation:** To prevent prompt-injection exfiltration across trust boundaries, each Cloud Conversation enforces an irreversible, mutually exclusive data-access mode once latched: accessing private user memory locks the conversation to `private_memory` (subsequent attempts to enable `web` or `mcp` return `409 memory_already_exposed`), while enabling external tools (`web` or remote `mcp`) locks it to `external_tools` (blocking memory access with `403 memory_tainted`). Cloud memory is locked strictly to the owner's `user` scope: bounded `memory_read` (`<= 20` notes / `<= 64 KiB`) and create-only `archival` `memory_save` (no updates, forgets, project scopes, or dream tools).
- **Stage 4 multimodal, provider, & remote MCP extensions:** Layered atop Stage 1–3 text, Magpie, memory, and Magpie Web search, Stage 4 adds client-sized image attachments (PNG/JPEG/WebP downscaled on the client to `<= 512 KiB` base64, up to `2` images per message, zero server-side image decoding), direct provider credentials (`vault:cloud_providers`), and owner-allowlisted remote Streamable HTTP MCP servers (`vault:cloud_mcp`, defaulting to `replay: "unsafe"` and enforcing `external_tools` isolation).
- **Sealed export & decommissioning workflow:** Backups and decommissioning follow a lossless **freeze → seal → streaming export → verified conditional delete** flow: freezing halts new conversation creation; sealing atomically stops active runs while preserving every queued inbox input and records a deterministic 4-tuple manifest (`sealedEntryId`, `sealedEntryCount`, `sealedInboxCount`, `sealedSha256`); streaming NDJSON export independently verifies the manifest checksum (blocking decommissioning delete whenever incomplete or unverified); and conditional `DELETE` requires matching the verified sealed manifest before wiping Durable Object storage and withdrawing the Archive stream.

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
