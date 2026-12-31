# Pika RFCs

Architectural RFCs for Pika are split into two numbering tracks:

- **Core (`001–500`)** — Storage, auth, search, headless agent runtime, WebRTC media plane, telemetry, and bounded-memory execution.
- **Addon (`501+`)** — Optional host integration, developer-ergonomics, and workflow layers built atop Core.

> **Historical ADR Notice:** RFCs in `docs/rfcs/` are point-in-time architectural decision records documenting *why* a design was proposed or changed at a specific baseline commit. Living domain nouns, ownership boundaries, and system invariants live exclusively in [`docs/specs/DOMAIN.md`](../specs/DOMAIN.md) and its sibling specifications under [`docs/specs/`](../specs/). Do not treat historical RFCs as overriding `docs/specs/DOMAIN.md`.

> The implementation summaries for RFC-001–016 and RFC-501 reflect the reviewed `main` commit `1bf0f865`. The separate `Status` notes and sign-offs are historical.

## State values

Every RFC header includes a standardized `State` field (alongside a descriptive `Status` note for superseded subsections or deployment gates):

| State | Meaning |
| --- | --- |
| `draft` | Proposed design; not yet implemented in the codebase. |
| `in-progress` | Implementation is actively underway. |
| `partial` | Initial phases are implemented; remaining planned phases are still unbuilt. |
| `implemented` | Implemented in the codebase (deployment-gated live probes/cutovers or optional deferred phases are noted in `Status`). |
| `superseded` | Fully replaced by a newer RFC. |
| `rejected` | Declined and archived for historical context. |

## Index

| RFC | Track | State | Title | Notes |
| --- | --- | --- | --- | --- |
| [RFC-001](./RFC-001.md) | Core | `implemented` | Unified `.pjl` + `.pdx` session storage, per-user DO hub catalog, and `pika-core` engine | The storage engine, Worker and DST suite shipped. The standalone Stateright suite and `migrate-v2` were removed. There is no `sync-cloud` command. |
| [RFC-002](./RFC-002.md) | Core | `implemented` | Electron desktop client, `pko_` owner tokens, and managed `pi --mode rpc` node sessions | Phases 1–2 (`pko_` auth, PKCE, hardened `apps/desktop`) implemented; Phase 3 / §5.3 superseded by RFC-004; `/api/v1/nodes*` `pko_` boundary amended by RFC-012 |
| [RFC-003](./RFC-003.md) | Core | `implemented` | Object-storage inverted search engine (`ObjectSearchIndex`: `.pix` / `.ppos` / `.pdc`) | Engine, tokenizer, and offline parity suites implemented; `DEFAULT_MAX_SPLIT_DOCS` superseded by RFC-007; live `W_prod` cutover deployment-gated |
| [RFC-004](./RFC-004.md) | Core | `implemented` | Headless `AgentSession` SDK host, unified `pkn_` node lifecycle, and agent-first `Workspace` | The headless host and node lifecycle shipped. `Project` is now the canonical scope for memory and permissions. Workspace endpoints and managed rooms remain. |
| [RFC-005](./RFC-005.md) | Core | `implemented` | WebRTC E2E-authenticated direct media & interactive plane (`BrowserTab`, low-RTT `ShellTab`, & Remote Desktop) | WebRTC signaling shipped. The helper defaults to loopback and the macOS video source is a stub. The web terminal uses `libghostty-vt`. |
| [RFC-006](./RFC-006.md) | Core | `implemented` | Built-in infrastructure telemetry, Cloudflare cost accounting, & `v0.0.1` debugging lifelines | Metrics coverage is partial. The live `pika-tail` probe and Net USD reconciliation depend on deployment and configuration. |
| [RFC-007](./RFC-007.md) | Core | `implemented` | Bounded-memory execution & Zero-OOM architecture (`pika-core`, `pika-backend`, `workers/pika-edge`, & `pika-node`) | Implemented; live production cutover replay deployment-gated |
| [RFC-008](./RFC-008.md) | Core | `implemented` | Canonical Domain Model — `Workspace`, `Agent`, `Conversation`, `Subagent`, and `Scratch` | `Project` replaced `Workspace` as the canonical scope for memory and permissions. Workspace endpoints and managed rooms remain. |
| [RFC-009](./RFC-009.md) | Core | `implemented` | Architecture Modularization, Backend & Protocol Cleanup, and Frontend Structural Consolidation (`edge-store`, `sql_table_row!`, `matchit 0.7`, `ApiError`, & Web Consolidation) | Steps 1–4 shipped in `v0.4.0`. Forward-only migrations block Step 5 rollback to versions below `v0.11.0`. |
| [RFC-010](./RFC-010.md) | Core | `implemented` | Cloud-Hosted Durable Conversations (`workers/pika-conv` on `@earendil-works/pi-durable`) | Cloud Conversations shipped in `v0.5.0`. Availability now depends on the `PIKA_CONV` binding, and nodes share `vault:providers`. |
| [RFC-011](./RFC-011.md) | Core | `implemented` | Automatic LSP Provisioning & Code Mode Language Intelligence (Prerequisites A–D + direct-spawn minimal `fd 3` watchdog pooled `LspManager` + host-boot `.leases/` cross-namespace quarantine & interruption-closed `$PIKA_NODE_HOME/tools/lsp/` installer + disjoint-URI `?hoverId=` Monaco 0.57.0 bridge + Step 4 release flip) | Managed `vtsls` shipped. `basedpyright` and `rust-analyzer` require host installs. In-memory leases replaced the proposed disk leases. |
| [RFC-012](./RFC-012.md) | Core | `implemented` | Unified Single-Owner Node Authorization and Allowlisted Client Privileges | Unified owner authorization shipped with `PROTOCOL_VERSION = 1`. Once `node.sqlite` reaches v2, nodes block rollback to runtimes below `v0.11.0`. |
| [RFC-013](./RFC-013.md) | Core | `partial` | OS-Level Command Sandbox for `pika-node` & Headless Agent Execution (macOS Seatbelt + Linux Bubblewrap) | The sandbox switch defaults on for macOS and Linux, but the process manager launches shells without applying `launchGate`. |
| [RFC-014](./RFC-014.md) | Core | `implemented` | Actor × Project × Resource Model & Lightweight Permission Engine | Policy presets, triggers, approvals, Cloud tool registration, pinned-memory injection, and verified node-turn attribution shipped. |
| [RFC-015](./RFC-015.md) | Core | `partial` | Cloud-to-Node Core `Agent` Control Protocol | Edge supports live Agent assignment and takeover. Node callbacks report settlement, handoff, and failures (`turn_failed`) with structured turn usage. |
| [RFC-016](./RFC-016.md) | Core | `partial` | Cloud-First Bots (`PikaDO` + `ConversationDO`) & `0.11.0` Core Architecture Consolidation | Cloud Bots run on `PikaDO` and `ConversationDO` with enforced Bot budgets (terminal caps, recoverable transient checks, durable usage retry-to-ACK) and guarded scheduled `release_after_ms` auto-release for isolated runs. |
| [RFC-017](./RFC-017.md) | Core | `draft` | Unified Resource Lifecycle & Garbage Collection Policy | Owner decisions finalized for `0.12.0` (`a104a4512`); whole-system A/B/C resource lifecycle & GC model across Node and Cloud, unified in-repo worktree containment (`<git-common-dir>/pika/worktrees/{user,cloud,review}/<id>`, removing legacy sibling default & `checkout.settings.worktreeLocation`), `DirectoryRemovalLease` + additive `node_allocations` ledger, `PROTOCOL_VERSION = 1` `node-gc` RPCs (`node.gc_scan`/`node.gc_run`), Class A automatic idle/boot sweep + Class B manual default (never auto-deleting dirty), Fleet → Node → Storage UI on `apps/web/src/components/ui/`, and Phase 2 Node caches/uploads/releases/logs + Cloud `attention_closed` pruning + Document 30 d Trash & 24 h unreferenced R2 asset sweep |
| [RFC-018](./RFC-018.md) | Core | `draft` | Bot Items & the Bot Board: durable, cross-conversation work items of a Pika `Bot` | Owner-approved converged design (Opus draft + Astra adversarial review): Phase 0 prompt-budget fix first, then trusted items & passive links, reliable single-recipient answer delivery & Board UI, and cross-link navigation. Nothing implemented yet. |
| [RFC-501](./RFC-501.md) | Addon | `draft` | Seamless host & local-dev integration (WebRTC `127.0.0.1` port forwarding, `fs.readChunk` media preview, & native handoffs) | The addon remains a proposal. The existing `fs.readBytes` API is separate from the proposed `fs.readChunk`. |
