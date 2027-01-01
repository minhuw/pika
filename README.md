<p align="left">
  <img src="./assets/pika-icon.svg" width="64" alt="Pika" />
</p>

# Pika

Standalone control plane, trajectory store, relay, local node daemon, headless agent runtime modules, web UI, and Electron desktop shell for [Pi](https://github.com/earendil-works/pi-coding-agent) coding-agent workflows.

## Architecture

| Directory | Role |
| --- | --- |
| [`crates/edge-store`](crates/edge-store/) | Zero-SQL, domain-blind Rust storage primitives (`io`, `mem_cap`, `object_writer`, `archive::pjl`, `search::{tokenizer,codec}`, `redact`) compiled cleanly for both native and `wasm32-unknown-unknown`. |
| [`crates/pika-core`](crates/pika-core/) | Shared Rust storage engine, `CapAlloc` / `IsolateMemoryPool` bounded-memory runtime, `O(Block)` streaming `.pjl`/`.pdx` and `ObjectSearchIndex`, redaction, telemetry rollups, RFC-014 two-table policy engine (`policy.rs`), catalog migrations (`Migration 1..5`), and bounded BM25 memory search. |
| [`crates/pika-backend`](crates/pika-backend/) | Shared `wasm32`-clean Rust backend & domain layer (`auth`, `bots`, `handlers`, `jobs`, `maintenance`, `memory`, `model_catalog`, `nodes_v2`, `platform`, `query`, `read`, `route_table`, `routing`, `split_rpc`, `telemetry_api`, `ui`, `vault`, `ws_hub`) powering both `workers/pika-edge` and `crates/pika-server`. |
| [`crates/pika-server`](crates/pika-server/) | Thin standalone native Rust adapter (`pika` binary): Axum HTTP/WebSocket transport, per-user `rusqlite` metadata, local filesystem object store, background job loop, embedded web UI, and CLI over `pika-core` + `pika-backend`. See [`crates/pika-server/README.md`](crates/pika-server/README.md). |
| [`crates/pika-rtc-helper`](crates/pika-rtc-helper/) | On-demand pure-Rust `str0m` WebRTC sidecar (`0 MB` idle): ICE/DTLS-SRTP/SCTP media and DataChannel transport for low-RTT `pika-term/1` `ShellTab` and opt-in hardware H.264 `DesktopTab` capture/input (`desktop: off\|view\|control`). |
| [`crates/typst-wasm`](crates/typst-wasm/) | Pinned Typst-to-WASM compiler used by Cloud and local Typst documents (built separately from the root Rust workspace). |
| [`workers/pika-edge`](workers/pika-edge/) | Primary Cloudflare Worker (`EdgeWorker`), `pika-jobs` `QueueWorker`, and Zero-Bulk-I/O Durable Object (`PikaDO`: per-tenant control plane, Cloud Bot v2 home, `vault:providers`, `attention_items`, `waits`, and `cloud_agent_v1` node control) sharing `pika-core` and `pika-backend`, compiling to `wasm32-unknown-unknown`. |
| [`workers/pika-conv`](workers/pika-conv/) | Standalone TypeScript Cloudflare Worker hosting `ConversationDO` on `@earendil-works/pi-durable` for always-on Cloud Conversations and Cloud Bots (single-owner non-parked approvals, internal admission, `release`), reached only over private Service Binding `PIKA_CONV` (`workers_dev = false`, `preview_urls = false`). |
| [`workers/pika-docs`](workers/pika-docs/) | Private Cloudflare Worker hosting `DocumentDO` and `LibraryDO` for cloud `Document`s (Yjs text/tables/slides/diagrams, comments, proposals, batch delivery), reached only over private Service Bindings (`workers_dev = false`, `preview_urls = false`). |
| [`workers/pika-raster`](workers/pika-raster/) | Private Cloudflare Worker rasterizing slides/diagrams and document previews without exposing a public route. |
| [`workers/pika-tail`](workers/pika-tail/) | Dedicated non-recursive Cloudflare Tail Worker aggregating true V8 `cpuTime` and `exceededMemory` / `exceededCpu` / fatal exception anomalies into `POST /__internal/tail-ingest`. |
| [`packages/protocol`](packages/protocol/) | Zero-dependency TypeScript wire protocol and WebCrypto E2E layer (`@pika/protocol`), implementing `docs/specs/NODE.md` for `apps/web`, `packages/pika-node`, and `e2e`. |
| [`packages/pika-node`](packages/pika-node/) | Per-machine daemon (`@pika/node`) supervised as a user-level OS service: per-root-session headless `agent-host` SDK workers (`MAX_HOST_WORKERS = 32`), shared `fff` sidecar, multiplexed Relay v2 + `dream` scheduler, `node.sqlite` v2 activation gate, RFC-013 default-on OS command sandbox (Seatbelt/Bubblewrap), RFC-015 `cloud_agent_v1` control + unified provider snapshot sync, `models.*`, CDP `browser.*`, `rtc.*` (`pika-rtc-helper`), `node.upgrade`/`node.diagnostics`, files, git checkouts, and auxiliary PTY terminals (`term.*`). See [`packages/pika-node/README.md`](packages/pika-node/README.md). |
| [`packages/agent-modules`](packages/agent-modules/) | 20 headless agent modules, skills, and prompt templates (`@pika/agent-modules`) loaded via static typed factories in `manifest.ts`: 15 always-on runtime modules with `pika/index.ts` strictly last, 3 opt-in runtime modules (`herder`, `arena`, `council` from `orchestration/{herder,arena,council}.ts`), 5 prompt/skill-only directories, and 2 always-on skill directories. |
| [`packages/documents`](packages/documents/), [`packages/docs-text`](packages/docs-text/), [`packages/docs-table`](packages/docs-table/), [`packages/docs-canvas`](packages/docs-canvas/), [`packages/docs-slides`](packages/docs-slides/), [`packages/docs-diagram`](packages/docs-diagram/), [`packages/docs-source`](packages/docs-source/), [`packages/docs-script`](packages/docs-script/) | Shared `Document` editors, Yjs/tables/canvas/slides/diagram/source/script authorities, and review models used by `workers/pika-docs`, `apps/web`, and `packages/pika-node`. |
| [`packages/outbox`](packages/outbox/) | Client write-durability outbox (`@pika/outbox`) for unsent edits, comments, and remarks (`docs/specs/outbox/contract.md`). |
| [`apps/web`](apps/web/) | Unified React 19 + React Compiler + Vite 8 + Tailwind v4 web application (`@pika/web`) combining the trajectory Dashboard, Statistics (`Model Usage` & `System & Cost`), Relay, Docs, `Needs you` (`AttentionItem`) inbox, Cloud Conversations, Documents, and agent-first end-to-end encrypted workspace (`AgentRail`, `ShellTab`, `BrowserTab`, `DesktopTab`, sandbox controls). |
| [`apps/ios`](apps/ios/) | SwiftUI iOS 27 app (`dev.pika.ios`) for Needs you on the owner's phone; `PikaKit` Swift package holds JSON types, API, inbox loader, token store and drafts, tested on the Mac with `swift test --package-path apps/ios/PikaKit`. |
| [`apps/desktop`](apps/desktop/) | Hardened Electron desktop shell (`@pika/desktop`) bundling `apps/web`, async `app://pika` protocol + `@electron/fuses`, Loopback + PKCE `pko_` / `localJoinTicket` bootstrap, `⌘Q`-safe independent local `pika-node` OS service supervision with the `< 0.11.0` runtime fence and post-drain reconcile timer, and codesigned `PikaRtcHelper` packaging. |
| [`e2e`](e2e/) & [`scripts`](scripts/) | Real-stack end-to-end test suite (`scripts/e2e.sh`), Cloudflare deploy guardrails (`scripts/deploy-edge.sh`), and 1-year HTTP latency benchmark (`scripts/perf.sh`). |
| [`docs/specs`](docs/specs/) & [`docs/rfcs`](docs/rfcs/) | Canonical specs (`DOMAIN`, `BOTS`, `NODE`, `PRODUCT`, `DOCUMENTS`, `SPEC`, `RELAY`, `PERF`, `DESIGN`, `DESIGN_SYSTEM`, plus TLA+ models under `docs/specs/bots/tla/`) and architectural RFCs (`RFC-001`..`RFC-016`, `RFC-501`). |

## Quickstart

### Install Pika Desktop (macOS Apple Silicon)

Signed and notarized builds are published via Homebrew and [GitHub Releases](https://github.com/minhuw/pika/releases/latest):

```bash
brew install --cask minhuw/pika/pika
```

### Install `pika-node` (Linux x64/arm64 & macOS arm64)

```bash
curl -fsSL https://github.com/minhuw/pika/releases/download/node-stable/install.sh | bash
pika-node join https://<your-pika-host>
```

### Build and run the server locally

Requirements: Node `>=22.19.0`, `pnpm` `>=10` (`corepack enable`), stable Rust `>=1.89` (and `>=1.92` + `wasm32-unknown-unknown` target for `workers/pika-edge`), and git `>=2.38` for Herder worktrees.

```bash
# 1. Install workspace dependencies and build the web UI (writes apps/web/dist)
pnpm install --frozen-lockfile
pnpm run build:web

# 2. Build the release server binary (embeds apps/web/dist)
cargo build --release --locked --bin pika

# 3. Set an owner password and start serving
PIKA_DATA_DIR=./pika-data ./target/release/pika password set
PIKA_DATA_DIR=./pika-data ./target/release/pika serve --nodes --relay
```

### Run with Docker

```bash
docker build -t pika .
docker run --rm -it -v pika-data:/data pika password set
docker run -d -p 127.0.0.1:7171:7171 -v pika-data:/data -e PIKA_TRUST_PROXY=1 pika
```

### Connect a `pika-node` daemon

Pika uses a unified two-token model: owner tokens (`pko_`, or interactive browser cookies) and physical node credentials (`pkn_`, authenticating the unified `/api/node/*` namespace: multiplexed `WS /api/node/ws`, `/api/node/ingest/*`, `/api/node/agent/*`, and `/api/node/sync/*`).

```bash
# Recommended: mint a short-lived Join Ticket (pkt_<secret>.<adminSpkiSha256>) in the owner UI
# (Settings -> Nodes / Workspace -> Add Node), then enroll on the node (ticket read from stdin, never argv):
./packages/pika-node/bin/pika-node join https://pika.example
./packages/pika-node/bin/pika-node service install

# Or mint a pkn_ credential directly on a self-hosted server:
PIKA_DATA_DIR=./pika-data ./target/release/pika node create my-mac
./packages/pika-node/bin/pika-node server http://127.0.0.1:7171
./packages/pika-node/bin/pika-node start
```

## Documentation

The `pika` server serves repository documentation publicly at `/docs` under its configured base path:

- [Installation](docs/installation.md), [Configuration](docs/configuration.md), and [Development](docs/development.md)
- Guides: [Performance](docs/guides/performance.md), [Delegation](docs/guides/delegation.md), and [Code review](docs/guides/code-review.md)
- Server operations: [pika server README](crates/pika-server/README.md)
- Canonical specs: [Domain](docs/specs/DOMAIN.md), [Bots](docs/specs/BOTS.md), [Node protocol](docs/specs/NODE.md), [Product](docs/specs/PRODUCT.md), [Compatibility](COMPATIBILITY.md)
- Architecture RFCs: [RFC index](docs/rfcs/README.md) ([RFC-001](docs/rfcs/RFC-001.md) through [RFC-016](docs/rfcs/RFC-016.md) and [RFC-501](docs/rfcs/RFC-501.md))

## Agent Modules

| Module | What it does |
| --- | --- |
| [Commit](packages/agent-modules/commit/README.md) | `/commit` commits in-scope changes as a self-contained patch series. |
| [Continue Session](packages/agent-modules/continue-session/README.md) | `/continue-session <session ID> [instructions]` reads a pika-recorded session and continues its work. |
| [Recap](packages/agent-modules/recap/README.md) | `/recap` summarizes the current session's goal, progress, and next step. |
| [Quality](packages/agent-modules/quality/README.md) | `/simplify`, `/review`, `/verify`, and `/deslop` prompt templates. |
| [Writer](packages/agent-modules/writer/README.md) | Eight conference-paper writing and review prompts. |
| [Agent Browser](packages/agent-modules/agent-browser/README.md) | Isolated browser automation (`agent_browser`, `/agent-browser`). |
| [Agent Desktop](packages/agent-modules/agent-desktop/README.md) | Native desktop GUI automation (`agent_desktop`, `/agent-desktop`). |
| [Orchestration](packages/agent-modules/orchestration/README.md) | Core `Worker` + `Board` (`/swarm`, `/agents`, `/foreman`) plus decoupled opt-in modules: `herder` (`/herder`, `/herder-improve`, `/herder-simplify`), `arena` (Foreman Arena), and `council` (`/council`). |
| [Exec Floor](packages/agent-modules/exec-floor/README.md) | Execution-floor confinement for core `Agent`s: `read-only` and `propose-only` write boundaries. |
| [Goal](packages/agent-modules/goal/README.md) | Objective-driven session mode (`/goal`, `goal_update`). |
| [Molt](packages/agent-modules/molt/README.md) | Fresh sessions and model-written handovers (`/molt`, `/handoff`). |
| [Language](packages/agent-modules/language/README.md) | Cache-safe response language control (`/language`). |
| [Spokesman](packages/agent-modules/spokesman/README.md) | Optional secondary communicator rewrite layer (`/spokesman`). |
| [Session Name](packages/agent-modules/session-name/README.md) | Automatic background session naming and title refreshes. |
| [Scratch](packages/agent-modules/scratch/README.md) | Project-bounded writes and `.pi/scratch/<name>` isolation (`/scratch`). |
| [Processes](packages/agent-modules/processes/README.md) | Background service/job manager with readiness notifications and `/ps`. |
| [FFF](packages/agent-modules/fff/README.md) | Out-of-process fuzzy file search (`fffind`), content search (`ffgrep`), and `@` mentions. |
| [AGENTS.md](packages/agent-modules/agents-md/README.md) | Context-file linter (`agents_md_lint`), edit gate, and `/agents-md` audit. |
| [Magpie Provider](packages/agent-modules/magpie-provider/README.md) | Magpie gateway discovery and native compaction. |
| [pika](packages/agent-modules/pika/README.md) | Trajectory upload, two-device relay, cross-session recall, and background memory dreaming (loaded last). |

## Verification

```bash
# JS/TS workspace (Biome lint, strict typecheck, gates, protocol, agent-modules, node, web, desktop)
pnpm install --frozen-lockfile
pnpm run lint
pnpm run typecheck
pnpm test
pnpm run build
pnpm run test:desktop:e2e

# Rust workspace (edge-store + pika-core + pika-backend + pika-server)
PIKA_PRICES=off cargo test --locked --workspace
cargo clippy --locked --no-deps -p edge-store -p pika-core -p pika-backend -p pika --all-targets -- -D warnings

# Cloudflare Worker (workers/pika-edge) + wasm32 check & Tail Worker (workers/pika-tail)
cargo test --locked --manifest-path workers/pika-edge/Cargo.toml
cargo check --locked --target wasm32-unknown-unknown --manifest-path workers/pika-edge/Cargo.toml
cargo clippy --locked --manifest-path workers/pika-edge/Cargo.toml --all-targets -- -D warnings
pnpm --dir workers/pika-tail test
pnpm --dir workers/pika-tail run typecheck

# WebRTC sidecar (crates/pika-rtc-helper)
cargo test --locked --manifest-path crates/pika-rtc-helper/Cargo.toml
cargo clippy --locked --manifest-path crates/pika-rtc-helper/Cargo.toml --all-targets -- -D warnings

# Real-stack E2E suite & 1-year latency benchmark
bash scripts/e2e.sh
PIKA_PERF_SCALE=0.02 bash scripts/perf.sh
```

## License

MIT.
