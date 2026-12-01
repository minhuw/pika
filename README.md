<p align="left">
  <img src="./assets/pika-icon.svg" width="64" alt="Pika" />
</p>

# Pika

Standalone control plane, trajectory store, relay, local node daemon, headless agent runtime modules, web UI, and Electron desktop shell for [Pi](https://github.com/earendil-works/pi-coding-agent) coding-agent workflows.

## Architecture

| Directory | Role |
| --- | --- |
| [`crates/pika-core`](crates/pika-core/) | Shared Rust storage engine, content-addressed compressed blob store, derived trajectory projections, redaction, and `ObjectSearchIndex`. |
| [`crates/pika-backend`](crates/pika-backend/) | Shared `wasm32`-clean Rust backend & domain layer (`auth`, `handlers`, `jobs`, `maintenance`, `memory`, `platform`, `read`, `routing`, `ui`, `ws_hub`) powering both `workers/pika-edge` and `crates/pika-server`. |
| [`crates/pika-server`](crates/pika-server/) | Thin standalone native Rust adapter (`pika` binary, ~3.2k LOC): Axum HTTP/WebSocket transport, `rusqlite` metadata, local filesystem object store, background job loop, embedded web UI, and CLI over `pika-core` + `pika-backend`. See [`crates/pika-server/README.md`](crates/pika-server/README.md). |
| [`workers/pika-edge`](workers/pika-edge/) | Primary Cloudflare Worker (`EdgeWorker`) + Durable Object (`PikaDO`) production deployment sharing `pika-core` and `pika-backend`, compiling to `wasm32-unknown-unknown`. |
| [`packages/protocol`](packages/protocol/) | Zero-dependency TypeScript wire protocol and WebCrypto E2E layer (`@pika/protocol`), implementing `docs/specs/NODE.md` for `apps/web`, `packages/pika-node`, and `e2e`. |
| [`packages/pika-node`](packages/pika-node/) | Local per-machine daemon (`@pika/node`): PTY terminals, headless snapshots, files, git checkouts, end-to-end encrypted channels, and managed `pi --mode rpc` agent lifecycle (`agent.*`). |
| [`packages/agent-modules`](packages/agent-modules/) | 27 agent runtime modules, skills, and prompt templates (`@pika/agent-modules`) loaded by `manifest.ts` (21 runtime modules with `pika/index.ts` strictly last + 6 skill/prompt modules). |
| [`apps/web`](apps/web/) | Unified React 19 + React Compiler + Vite 8 + Tailwind v4 web application (`@pika/web`) combining the trajectory Dashboard, Statistics, Relay, Docs, and end-to-end encrypted Workspace. |
| [`apps/desktop`](apps/desktop/) | Hardened Electron desktop shell (`@pika/desktop`) bundling `apps/web`, async `app://pika` protocol + `@electron/fuses`, native Loopback + PKCE `pko_` pairing, and local `pika-node` supervision. |
| [`e2e`](e2e/) & [`scripts`](scripts/) | Real-stack end-to-end test suite (`scripts/e2e.sh`) and 1-year HTTP latency benchmark (`scripts/perf.sh`). |
| [`docs/specs`](docs/specs/) & [`docs/rfcs`](docs/rfcs/) | Protocol & product specs (`SPEC`, `NODE`, `RELAY`, `PERF`, `DESIGN`, `DESIGN.workspace`, `PRODUCT`) and architectural RFCs (`RFC-001`..`RFC-007`, `RFC-501`). |

## Quickstart

Requirements: Node `>=22.19.0`, `pnpm` `>=10` (`corepack enable`), stable Rust `>=1.89` (and `>=1.92` + `wasm32-unknown-unknown` target for `workers/pika-edge`), and git `>=2.38` for Herder worktrees.

### Build and run the server locally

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

### Connect a local `pika-node` daemon

```bash
# Mint a node credential on the server, then configure and start the daemon:
PIKA_DATA_DIR=./pika-data ./target/release/pika node create my-mac
./packages/pika-node/bin/pika-node server http://127.0.0.1:7171
./packages/pika-node/bin/pika-node start
```

## Documentation

The `pika` server serves repository documentation publicly at `/docs` under its configured base path:

- [Installation](docs/installation.md), [Configuration](docs/configuration.md), and [Development](docs/development.md)
- Guides: [Performance](docs/guides/performance.md), [Delegation](docs/guides/delegation.md), and [Code review](docs/guides/code-review.md)
- Server operations: [pika server README](crates/pika-server/README.md)
- Architecture RFCs: [RFC-001](docs/rfcs/RFC-001.md) through [RFC-007](docs/rfcs/RFC-007.md) and [RFC-501](docs/rfcs/RFC-501.md)

## Agent Modules

| Module | What it does |
| --- | --- |
| [Commit](packages/agent-modules/commit/README.md) | `/commit` commits in-scope changes as a self-contained patch series. |
| [Continue Session](packages/agent-modules/continue-session/README.md) | `/continue-session <session ID> [instructions]` reads a pika-recorded session and continues its work. |
| [Recap](packages/agent-modules/recap/README.md) | `/recap` summarizes the current session's goal, progress, and next step. |
| [Quality](packages/agent-modules/quality/README.md) | `/simplify`, `/review`, `/verify`, and `/deslop` prompt templates. |
| [Writer](packages/agent-modules/writer/README.md) | Eight conference-paper writing and review prompts. |
| [UI SDK](packages/agent-modules/ui-sdk/README.md) | Explicit-only `/skill:ui-sdk` skill for Vercel's headless UI SDK. |
| [Agent Browser](packages/agent-modules/agent-browser/README.md) | Isolated browser automation (`agent_browser`, `/agent-browser`). |
| [Agent Desktop](packages/agent-modules/agent-desktop/README.md) | Native desktop GUI automation (`agent_desktop`, `/agent-desktop`). |
| [Subagents](packages/agent-modules/subagents/README.md) | Bounded delegation (`Agent`, `SubagentWorkflow`, `recon`/`worker`/`analyst`). |
| [Council](packages/agent-modules/council/README.md) | Two-round blinded deliberation across `caspar`, `melchior`, and `balthasar` (`/council`). |
| [Herder](packages/agent-modules/herder/README.md) | Verified git-worktree coding runs (`/herder`, `/herder-improve`, `/herder-simplify`). |
| [Autoresearch](packages/agent-modules/autoresearch/README.md) | Approved baseline-and-optimize experiment loops (`/autoresearch`). |
| [Benchmark](packages/agent-modules/benchmark/README.md) | Reproducible comparative benchmarking (`benchmark_compare`, `/benchmark`). |
| [Goal](packages/agent-modules/goal/README.md) | Objective-driven session mode (`/goal`, `goal_update`). |
| [Molt](packages/agent-modules/molt/README.md) | Fresh sessions and model-written handovers (`/molt`, `/handoff`). |
| [Language](packages/agent-modules/language/README.md) | Cache-safe response language control (`/language`). |
| [Soul](packages/agent-modules/soul/README.md) | Core development principles inherited by child sessions (`/soul`). |
| [Spokesman](packages/agent-modules/spokesman/README.md) | Secondary communicator rewrite layer (`/spokesman`). |
| [Session Name](packages/agent-modules/session-name/README.md) | Automatic background session naming and title refreshes. |
| [Delegation](packages/agent-modules/delegation/README.md) | Background-agent swarm coordination and stall coach (`/swarm`). |
| [Selfdrive](packages/agent-modules/selfdrive/README.md) | Unattended proposal-based self-driving mode (`/selfdrive`). |
| [Workspace](packages/agent-modules/workspace/README.md) | Project-bounded writes and `.pi/workspaces/<name>` isolation (`/workspace`). |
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

# Rust workspace (pika-core + pika-backend + pika-server)
PIKA_PRICES=off cargo test --locked --workspace
cargo clippy --locked --no-deps -p pika-backend -p pika --all-targets -- -D warnings

# Cloudflare Worker (workers/pika-edge) + wasm32 check
cargo test --locked --manifest-path workers/pika-edge/Cargo.toml
cargo check --locked --target wasm32-unknown-unknown --manifest-path workers/pika-edge/Cargo.toml
cargo clippy --locked --manifest-path workers/pika-edge/Cargo.toml --all-targets -- -D warnings

# Real-stack E2E suite & 1-year latency benchmark
bash scripts/e2e.sh
PIKA_PERF_SCALE=0.02 bash scripts/perf.sh
```

## License

MIT for Pika's own code. The vendored UI SDK skill keeps its [Apache-2.0 license](packages/agent-modules/ui-sdk/LICENSE) and [notice](packages/agent-modules/ui-sdk/NOTICE.md).
