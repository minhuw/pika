# Agent execution guide

## What this repo is

Standalone **Pika** monorepo: the Rust server (`pika`) and shared storage core (`pika-core`), Cloudflare Worker runtime (`pika-worker`), local `pika-node` daemon, 27 headless Pi agent modules (`packages/agent-modules/`), unified Dashboard + Deck web app (`apps/web/`), hardened Electron desktop shell (`apps/desktop/`), and real-stack E2E/perf suites (`e2e/`, `scripts/`).

Read [README.md](README.md) and the target crate, package, or app README before modifying code.

## Layout

- `Cargo.toml` — Rust workspace (`members = ["crates/pika-core", "crates/pika-server"]`, `exclude = ["crates/pika-worker"]`, `resolver = "3"`).
- `crates/pika-core/` — Shared storage engine, zstd blob store, derived trajectory projections, redaction, and `ObjectSearchIndex` (embeds `docs/specs/project-names.json`).
- `crates/pika-server/` — Standalone Rust server (`pika` binary): HTTP/WS routes, RFC-002 owner auth (`pko_`), device pairing, relay, node routing, per-user SQLite metadata (`<dataDir>/users/<uid>.sqlite`), and embedded web UI from `apps/web/dist`.
- `crates/pika-worker/` — Standalone Cargo crate for Cloudflare `EdgeWorker` + `PikaDO` Durable Object, sharing `crates/pika-core/` and targeting `wasm32-unknown-unknown`.
- `packages/pika-node/` — Per-node daemon (own `packages/pika-node/package.json` and lockfile; `node-pty`, `@xterm/headless`): PTYs, headless snapshots, files, git checkouts, end-to-end encrypted channels, and managed `pi --mode rpc` agent lifecycle (`agent.*`). `packages/pika-node/src/protocol.ts` and `packages/pika-node/src/crypto.ts` are the contract of `docs/specs/NODE.md`, imported by `apps/web/` and `e2e/node_owner.ts`. Never add its native dependencies to the root `package.json`.
- `packages/agent-modules/` — 27 Pi agent modules and `packages/agent-modules/manifest.ts` (`AGENT_RUNTIME_MODULES`: 21 runtime modules with `packages/agent-modules/pika/index.ts` strictly last; `AGENT_SKILL_DIRS`: 6 skill/prompt directories). Legacy TUI-only extensions (orca-bridge, pika-node-bridge, statusline-footer) and the legacy Codex relay plugin are removed.
- `tests/` — Root Vitest collection and architecture gates: `tests/collection-manifest.test.ts` (manifest, README, and `apps/web/docs/sources.ts` consistency) and `tests/agent-modules-headless.test.ts` (headless ratchet gate enforcing RFC-004 boundaries).
- `apps/web/` — Unified Dashboard + Deck React/Vite application; builds the web dist bundle embedded into release `pika` binaries and copied into `apps/desktop/`.
- `apps/desktop/` — Hardened Electron desktop shell (`electron-vite`, Playwright E2E in `apps/desktop/tests/e2e/`, app icon `apps/desktop/build/icon.png`).
- `e2e/` — Real-stack E2E suite (`e2e/driver.ts`, `e2e/node_owner.ts`, `e2e/api.ts`, `e2e/auth.ts`, `e2e/browser.ts`, `e2e/large.ts`, `e2e/relay.ts`, `e2e/rpc.ts`, `e2e/scenario.ts`, `e2e/server.ts`, `e2e/trajectory.ts`, `e2e/util.ts`, `e2e/watch.ts`, `e2e/support/`) and HTTP perf benchmark (`e2e/perf/`).
- `scripts/` — `scripts/e2e.sh` (real-stack server + Pi + Chrome + `pika-node` + `apps/desktop/` Playwright E2E) and `scripts/perf.sh` (1-year corpus HTTP latency benchmark).
- `assets/` — Brand icons (`assets/pika-icon.svg`, `assets/pika-icon.png`).
- `deploy/` — Deployment templates (Caddy, nginx, and Docker Compose examples).
- `docs/` — User docs (`docs/installation.md`, `docs/configuration.md`, `docs/development.md`, `docs/guides/`), specs (`docs/specs/`), and RFCs (`docs/rfcs/`).
- `Dockerfile` & `Dockerfile.dockerignore` — Root multi-stage container build (`apps/web/` -> `crates/` -> `debian:bookworm-slim`).

## Verification commands

Run from the repository root with Node `>=22.19.0` and stable Rust `>=1.89` (Rust `>=1.92` + `wasm32-unknown-unknown` for `pika-worker`).

| Command | Scope |
| --- | --- |
| `PIKA_PRICES=off CARGO_TARGET_DIR="$HOME/.cache/pika-target" cargo test --locked --workspace` | Rust workspace (`pika-core` + `pika-server`) unit and integration tests (no web dist needed). |
| `CARGO_TARGET_DIR="$HOME/.cache/pika-target" cargo clippy --locked --workspace --all-targets -- -D warnings` | Zero-warning Rust workspace lint check. |
| `cargo test --locked --manifest-path crates/pika-worker/Cargo.toml && cargo check --locked --target wasm32-unknown-unknown --manifest-path crates/pika-worker/Cargo.toml` | Cloudflare Worker host tests and `wasm32` compilation check. |
| `npm ci && npm run typecheck && npm test` | Root strict `noEmit` TS check (agent modules + subagents) and full offline Vitest suite including manifest & headless ratchet gates. |
| `npm run test:<module>` | Single agent-module offline suite (e.g., `test:pika`, `test:relay`, `test:recall`, `test:herder`, `test:subagents`, `test:council`, `test:processes`, `test:fff`). |
| `cd packages/pika-node && npm ci && npm test && npx tsc --noEmit` | `pika-node` daemon unit, real-PTY integration, managed-agent RPC, and crypto tests. |
| `cd apps/web && npm ci && npm test && npm run build` | Web UI Vitest suite, docs-content verification, typecheck, and production dist build. |
| `cd apps/desktop && npm ci && npm run typecheck && npm test && npm run build && npm run test:e2e` | Electron desktop typecheck, unit tests, bundle build, and Playwright E2E tests. |
| `npx tsc --noEmit -p e2e/tsconfig.json && npx tsc --noEmit -p e2e/perf/tsconfig.json` | E2E driver and perf benchmark typecheck. |
| `bash scripts/e2e.sh` / `PIKA_PERF_SCALE=0.02 bash scripts/perf.sh` | Full real-stack E2E suite (server + Pi + Chrome + `pika-node` + Electron desktop) / scaled HTTP latency benchmark. |

## Conventions

- Use conventional commits with a scope (`feat(server): ...`, `fix(node): ...`, `test(e2e): ...`).
- TypeScript is strict (`noEmit`). Extension/app suites use Vitest; `apps/desktop/` E2E uses Playwright.
- Keep `packages/agent-modules/pika/index.ts` strictly last in `packages/agent-modules/manifest.ts` so payload/trajectory capture runs last.
- Keep `systemPromptOptions.sections` fixed after a session's first request so prompt prefix caches hold; send mid-session mode or language switches as hidden custom messages appended to the conversation.
- Cross-module isolation: agent modules never import each other; share runtime hooks only via `Symbol.for("pi-extensions.*")` registries (`child-session-hooks`, `pika.credentials`, `fff.backend`, `session-modes`, `swarm-boards`, `standing-approval`, `external-agents`), `pi-extensions.session-link` entries, and `herder:run` events.
- `crates/pika-server/` debug builds and `cargo test` work without the web dist bundle; build `apps/web/` first for release builds and `apps/desktop/`.
- Herder tests (`packages/agent-modules/herder/vitest.config.ts`, 30 s timeout) use `packages/agent-modules/herder/tests/support/git-fixture.ts` (cleaned up in `finally`) and `packages/agent-modules/herder/tests/support/fake-runner.ts` or Pi's faux provider — never live providers.

## Do not touch

- Generated build and dependency state (node_modules, Cargo target directories, web dist output, Electron out/dist/test-results, and the pika-node .node-path file).
- `<git-common-dir>/herder/` and Herder run refs under refs/herder/ — Herder run state; manage only through Herder commands.
