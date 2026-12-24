# Pika RFCs

Architectural RFCs for Pika are split into two numbering tracks:

- **Core (`001–500`)** — Storage, auth, search, headless agent runtime, WebRTC media plane, telemetry, and bounded-memory execution.
- **Addon (`501+`)** — Optional host integration, developer-ergonomics, and workflow layers built atop Core.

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
| [RFC-001](./RFC-001.md) | Core | `implemented` | Unified `.pjl` + `.pdx` session storage, per-user DO hub catalog, and `pika-core` engine | Core engine, Worker, `migrate-v2`, and Stateright/DST suites implemented; auth/Relay tables superseded by RFC-004, inline DO bulk/semaphores superseded by RFC-007; §6.2 `sync-cloud` CLI & live cutover pending |
| [RFC-002](./RFC-002.md) | Core | `implemented` | Electron desktop client, `pko_` owner tokens, and managed `pi --mode rpc` node sessions | Phases 1–2 (`pko_` auth, PKCE, hardened `apps/desktop`) implemented; Phase 3 / §5.3 superseded by RFC-004; `/api/v1/nodes*` `pko_` boundary amended by RFC-012 |
| [RFC-003](./RFC-003.md) | Core | `implemented` | Object-storage inverted search engine (`ObjectSearchIndex`: `.pix` / `.ppos` / `.pdc`) | Engine, tokenizer, and offline parity suites implemented; `DEFAULT_MAX_SPLIT_DOCS` superseded by RFC-007; live `W_prod` cutover deployment-gated |
| [RFC-004](./RFC-004.md) | Core | `implemented` | Headless `AgentSession` SDK host, unified `pkn_` node lifecycle, and agent-first `Workspace` | Phases 1–3 implemented; cookie-only `join-tickets` & `admin`/`member` split amended by RFC-012 |
| [RFC-005](./RFC-005.md) | Core | `implemented` | WebRTC E2E-authenticated direct media & interactive plane (`BrowserTab`, low-RTT `ShellTab`, & Remote Desktop) | Phases 1–3 implemented; live TURN probe deployment-gated, optional Phase 4 `ghostty-web` deferred; `DesktopTab` `"member"` role gate amended by RFC-012 (`config.desktop = "control"` retained) |
| [RFC-006](./RFC-006.md) | Core | `implemented` | Built-in infrastructure telemetry, Cloudflare cost accounting, & `v0.0.1` debugging lifelines | Implemented; live `pika-tail` probe & Net USD reconciliation deployment/config-gated; `node.diagnostics` `"member"` log gate amended by RFC-012 |
| [RFC-007](./RFC-007.md) | Core | `implemented` | Bounded-memory execution & Zero-OOM architecture (`pika-core`, `pika-backend`, `workers/pika-edge`, & `pika-node`) | Implemented; live production cutover replay deployment-gated |
| [RFC-008](./RFC-008.md) | Core | `implemented` | Canonical Domain Model — `Workspace`, `Agent`, `Conversation`, `Subagent`, and `Scratch` | Phases 1–3 implemented |
| [RFC-009](./RFC-009.md) | Core | `implemented` | Architecture Modularization, Backend & Protocol Cleanup, and Frontend Structural Consolidation (`edge-store`, `sql_table_row!`, `matchit 0.7`, `ApiError`, & Web Consolidation) | Steps 1–4 implemented & lockstep `v0.4.0` (`BUILD_NUMBER = 4`) bump applied; Step 5 live operational cutover deployment-gated |
| [RFC-010](./RFC-010.md) | Core | `implemented` | Cloud-Hosted Durable Conversations (`workers/pika-conv` on `@earendil-works/pi-durable`) | Stages 1–4 implemented, R2 S3 SigV4 atomic ops state verified live, and deployed in `v0.5.0` (`BUILD_NUMBER = 6`) |
| [RFC-011](./RFC-011.md) | Core | `implemented` | Automatic LSP Provisioning & Code Mode Language Intelligence (Prerequisites A–D + direct-spawn minimal `fd 3` watchdog pooled `LspManager` + host-boot `.leases/` cross-namespace quarantine & interruption-closed `$PIKA_NODE_HOME/tools/lsp/` installer + disjoint-URI `?hoverId=` Monaco 0.57.0 bridge + Step 4 release flip) | Phase 1A (`vtsls`) Prerequisites A–D + Steps 1–4 implemented & historical `v0.4.1` gates verified; SemVer `MINOR` bump pending user approval; Phase 1B/1C deferred; `lsp.*` `"member"` role gate amended by RFC-012 |
| [RFC-012](./RFC-012.md) | Core | `implemented` | Unified Single-Owner Node Authorization and Allowlisted Client Privileges | Implemented (`6af09dd`); unifies Cookie/`pko_` on `/api/v1/nodes*` & `join-tickets` and unifies allowlisted `pika-node` privileges while keeping `PROTOCOL_VERSION = 1` & `N/N-1` compatibility |
| [RFC-013](./RFC-013.md) | Core | `draft` | OS-Level Command Sandbox for `pika-node` & Headless Agent Execution (macOS Seatbelt + Linux Bubblewrap) | Proposed design (`720de74`); kernel write confinement for `bash` / `process_*` / child workers / `propose-only` Herder checks, host-Git hardening, claim-based `.pi/scratch` holds, `NODE.md` §4 hibernation amendment, `node.diagnostics` preflight, and headless Web/Desktop controls |
| [RFC-501](./RFC-501.md) | Addon | `draft` | Seamless host & local-dev integration (WebRTC `127.0.0.1` port forwarding, `fs.readChunk` media preview, & native handoffs) | Not implemented |
