<p align="left">
  <img src="./assets/pika-icon.svg" width="64" alt="Pika" />
</p>

# Pika

Standalone control plane, trajectory store, relay, local node daemon, headless agent runtime modules, web UI, and Electron desktop shell for [Pi](https://github.com/earendil-works/pi-coding-agent) coding-agent workflows.

## Architecture

| Directory | Role |
| --- | --- |
| [`crates/edge-store`](crates/edge-store/) | Zero-SQL, domain-blind Rust storage primitives (`io`, `mem_cap`, `object_writer`, `archive::pjl`, `search::{tokenizer,codec}`, `redact`) compiled cleanly for both native and `wasm32-unknown-unknown`. |
| [`crates/pika-core`](crates/pika-core/) | Shared Rust storage engine, `CapAlloc` / `IsolateMemoryPool` bounded-memory runtime, `O(Block)` streaming `.pjl`/`.pdx` and `ObjectSearchIndex`, redaction, and telemetry rollups. |
| [`crates/pika-backend`](crates/pika-backend/) | Shared `wasm32`-clean Rust backend & domain layer (`auth`, `handlers`, `jobs`, `maintenance`, `memory`, `nodes_v2`, `platform`, `read`, `routing`, `split_rpc`, `telemetry_api`, `ui`, `ws_hub`) powering both `workers/pika-edge` and `crates/pika-server`. |
| [`crates/pika-server`](crates/pika-server/) | Thin standalone native Rust adapter (`pika` binary): Axum HTTP/WebSocket transport, per-user `rusqlite` metadata, local filesystem object store, background job loop, embedded web UI, and CLI over `pika-core` + `pika-backend`. See [`crates/pika-server/README.md`](crates/pika-server/README.md). |
| [`crates/pika-rtc-helper`](crates/pika-rtc-helper/) | On-demand pure-Rust `str0m` WebRTC sidecar (`0 MB` idle): ICE/DTLS-SRTP/SCTP media and DataChannel transport for low-RTT `pika-term/1` `ShellTab` and opt-in hardware H.264 `DesktopTab` capture/input (`desktop: off\|view\|control`). |
| [`workers/pika-edge`](workers/pika-edge/) | Primary Cloudflare Worker (`EdgeWorker`), `pika-jobs` `QueueWorker`, and Zero-Bulk-I/O Durable Object (`PikaDO`) production deployment sharing `pika-core` and `pika-backend`, compiling to `wasm32-unknown-unknown`. |
| [`workers/pika-tail`](workers/pika-tail/) | Dedicated non-recursive Cloudflare Tail Worker aggregating true V8 `cpuTime` and `exceededMemory` / `exceededCpu` / fatal exception anomalies into `POST /__internal/tail-ingest`. |
| [`packages/protocol`](packages/protocol/) | Zero-dependency TypeScript wire protocol and WebCrypto E2E layer (`@pika/protocol`), implementing `docs/specs/NODE.md` for `apps/web`, `packages/pika-node`, and `e2e`. |
| [`packages/pika-node`](packages/pika-node/) | Per-machine daemon (`@pika/node`) supervised as a user-level OS service: per-root-session headless `agent-host` SDK workers (`MAX_HOST_WORKERS = 32`), shared `fff` sidecar, multiplexed Relay v2 + `dream` scheduler, `models.*`, CDP `browser.*`, `rtc.*` (`pika-rtc-helper`), `node.upgrade`/`node.diagnostics`, files, git checkouts, and auxiliary PTY terminals (`term.*`). See [`packages/pika-node/README.md`](packages/pika-node/README.md). |
| [`packages/agent-modules`](packages/agent-modules/) | 20 headless agent runtime modules, skills, and prompt templates (`@pika/agent-modules`) loaded via static typed factories in `manifest.ts` (14 always-on coding runtime modules, 6 base Conversation modules, Bot runtime modules, with `pika/index.ts` strictly last; 1 opt-in `council` module; and 5 prompt directories). |
| [`apps/web`](apps/web/) | Unified React 19 + React Compiler + Vite 8 + Tailwind v4 web application (`@pika/web`) combining the trajectory Dashboard, Statistics (`Model Usage` & `System & Cost`), Relay, Docs, and agent-first end-to-end encrypted Workspace (`AgentRail`, `ShellTab`, `BrowserTab`, `DesktopTab`). |
| [`apps/desktop`](apps/desktop/) | Hardened Electron desktop shell (`@pika/desktop`) bundling `apps/web`, async `app://pika` protocol + `@electron/fuses`, Loopback + PKCE `pko_` / `localJoinTicket` bootstrap, `⌘Q`-safe independent local `pika-node` OS service supervision, and codesigned `PikaRtcHelper` packaging. |
| [`e2e`](e2e/) & [`scripts`](scripts/) | Real-stack end-to-end test suite (`scripts/e2e.sh`) and 1-year HTTP latency benchmark (`scripts/perf.sh`). |
| [`docs/specs`](docs/specs/) & [`docs/rfcs`](docs/rfcs/) | Protocol & product specs (`SPEC`, `NODE`, `RELAY`, `PERF`, `DESIGN`, `DESIGN.workspace`, `PRODUCT`) and architectural RFCs (`RFC-001`..`RFC-011`, `RFC-501`). |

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
- Architecture RFCs: [RFC index](docs/rfcs/README.md) ([RFC-001](docs/rfcs/RFC-001.md) through [RFC-011](docs/rfcs/RFC-011.md) and [RFC-501](docs/rfcs/RFC-501.md))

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
| [Orchestration](packages/agent-modules/orchestration/README.md) | Unified `WorkerRuntime`, git worktree auto-land, Swarm board (`/swarm`, `/agents`), verified Herder runs (`/herder`, `/herder-improve`, `/herder-simplify`), and opt-in Council deliberation (`/council`). |
| [Goal](packages/agent-modules/goal/README.md) | Objective-driven session mode (`/goal`, `goal_update`). |
| [Molt](packages/agent-modules/molt/README.md) | Fresh sessions and model-written handovers (`/molt`, `/handoff`). |
| [Language](packages/agent-modules/language/README.md) | Cache-safe response language control (`/language`). |
| [Spokesman](packages/agent-modules/spokesman/README.md) | Optional secondary communicator rewrite layer (`/spokesman`). |
| [Session Name](packages/agent-modules/session-name/README.md) | Automatic background session naming and title refreshes. |
| [Bot](packages/agent-modules/bot/README.md) | Runtime-enforced Bot identity, permission modes (`read-only`, `propose-only`, `full-access`), machine-change awareness, and structured memory/needs tools. |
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
