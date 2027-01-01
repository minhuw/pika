# Agent execution guide

Pika is in alpha with one user, its owner: releases are forward-only, and self-hosted `pika-server` stays in step with the shared backend.

## What this repo is

Standalone **Pika** monorepo (`pnpm` workspaces + Cargo workspace): shared storage core (`pika-core`) and runtime-neutral backend (`pika-backend`), primary Cloudflare Worker (`workers/pika-edge`), thin standalone native adapter (`crates/pika-server`), zero-dep node protocol (`packages/protocol`), local `pika-node` daemon (`packages/pika-node`), 20 headless Pi agent modules (`packages/agent-modules`), unified Dashboard + Workspace web app (`apps/web`), hardened Electron desktop shell (`apps/desktop`), and real-stack E2E/perf suites (`e2e/`, `scripts/`).

Read [README.md](README.md), [COMPATIBILITY.md](COMPATIBILITY.md), and the target crate, package, or app README before modifying code.

## Layout

- `COMPATIBILITY.md` — Alpha compatibility rules (one release, forward-only, last-release data survival, remote node upgrade) and the SemVer & `BUILD_NUMBER` bumping policy (agents must read before changing any protocol, API, storage schema, or version).
- `Cargo.toml` — Native Rust workspace (`members = ["crates/edge-store", "crates/pika-core", "crates/pika-backend", "crates/pika-server"]`, `resolver = "3"`).
- `crates/edge-store/` — Zero-SQL, domain-blind storage primitives (`io`, `mem_cap`, `object_writer`, `util`, `archive::pjl`, `search::{tokenizer,codec}`, `redact`) targeting native and `wasm32-unknown-unknown`.
- `crates/pika-core/` — Shared storage engine, zstd blob store, derived trajectory projections, redaction, and `ObjectSearchIndex` (embeds `docs/specs/project-names.json`).
- `crates/pika-backend/` — Shared `wasm32`-clean Rust backend & domain layer (`auth`, `handlers`, `jobs`, `maintenance`, `memory`, `platform`, `read`, `routing`, `ui`, `ws_hub`) consumed by `workers/pika-edge` and `crates/pika-server`.
- `crates/pika-server/` — Thin standalone native adapter (`pika` binary): Axum HTTP/WS transport, per-user `rusqlite` metadata (`<dataDir>/users/<uid>.sqlite`), local filesystem objects, background job loop, embedded web UI (`apps/web/dist`), and CLI over `pika-core` + `pika-backend`.
- `workers/pika-edge/` — Standalone Cargo crate for Cloudflare `EdgeWorker` + `PikaDO` Durable Object, sharing `crates/pika-core/` and `crates/pika-backend/`, targeting `wasm32-unknown-unknown`.
- `pnpm-workspace.yaml` & `pnpm-lock.yaml` — Single `pnpm` workspace + shared dependency `catalog:` covering `packages/*`, `apps/*`, and `e2e`. Root `package.json` is a thin task runner; `biome.json` configures repo-wide JS/TS/JSON/CSS linting and formatting.
- `packages/protocol/` — Zero-dependency `@pika/protocol` package (`src/protocol.ts`, `src/crypto.ts`) implementing the `docs/specs/NODE.md` wire contract, imported by `apps/web`, `packages/pika-node`, and `e2e/node_owner.ts`.
- `packages/pika-node/` — Per-node daemon (`@pika/node`; `node-pty`, `libghostty-vt` via `@gkoreli/ghostty-vt-js` WASM, tests in `packages/pika-node/tests/`): unified `$PIKA_NODE_HOME/node.sqlite` (`node:sqlite`, zero external native DB deps), zero-native-dep `@pika/node/setup` (`packages/pika-node/src/setup.ts`) shared with Desktop, single multiplexed `/api/node/ws` link + Relay/board controller, daemon-owned ingest (`packages/pika-node/src/ingest.ts`), PTYs, headless snapshots, files, git checkouts, daemon-hosted Code Mode LSP (`lsp.*` + `$PIKA_NODE_HOME/tools/lsp/`), E2E encrypted channels, and managed `agent-host` worker lifecycle (`agent.*`). Never add its native dependencies to the root `package.json`.
- `packages/agent-modules/` — 20 Pi agent modules (`@pika/agent-modules`), `packages/agent-modules/manifest.ts` (`AGENT_RUNTIME_MODULES` and static `createRuntimeExtensions` direct factories, with `packages/agent-modules/pika/index.ts` strictly last; `AGENT_OPTIONAL_MODULES`: opt-in runtime modules such as `herder`, `arena`, and `council` from `packages/agent-modules/orchestration/{herder,arena,council}.ts`, enabled via `$PIKA_NODE_HOME/config.json` `optionalModules` or `PIKA_OPTIONAL_MODULES`; `AGENT_SKILL_DIRS`: 5 prompt directories), and `packages/agent-modules/host-context.ts` (typed per-worker `AgentHostContext` and host-bridge contract).
- `tests/` — Root Vitest cross-repo architecture gates: `tests/collection-manifest.test.ts` (manifest, README, and `apps/web/docs/sources.ts` consistency), `tests/agent-modules-headless.test.ts` (headless ratchet gate enforcing RFC-004 boundaries), and `tests/design-system-gate.test.ts` (shadow-vs-border separation, surface classes, closed-scale ratchet, and UI component anti-bypass gates).
- `apps/web/` — Unified Dashboard + Workspace React 19 / React Compiler / Vite 8 / Tailwind v4 application (`@pika/web`) standardized on `src/components/ui/` (Base UI) and unified semantic tokens in `src/styles.css`; builds `apps/web/dist` embedded into release `pika` binaries and copied into `apps/desktop/`.
- `apps/ios/` — SwiftUI iOS 27 app (`dev.pika.ios`; `Pika/`, `PikaKit/` Swift package with Mac tests in `PikaKit/Tests/`, `Config/Base.xcconfig`; build without a certificate via `xcodebuild … CODE_SIGNING_ALLOWED=NO` and `-derivedDataPath /tmp/pika-ios-dd`, never commit `Local.xcconfig` or change signing).
- `apps/desktop/` — Hardened Electron desktop shell (`@pika/desktop`; `electron-vite`, async `app://pika` handler, opt-in loopback `PIKA_DESKTOP_DEV_URL` HMR when unpackaged, `@pika/node/setup` for zero-native-dep local node provisioning/supervision, `@electron/fuses` `afterPack` hook, Playwright E2E in `apps/desktop/tests/e2e/`, app icon `apps/desktop/build/icon.png`).
- `e2e/` — Real-stack E2E suite (`@pika/e2e`; `e2e/driver.ts`, `e2e/node_owner.ts`, etc.) and HTTP perf benchmark (`e2e/perf/`).
- `scripts/` — `scripts/e2e.sh` (real-stack server + Pi + Chrome + `pika-node` + `apps/desktop/` Playwright E2E) and `scripts/perf.sh` (1-year corpus HTTP latency benchmark).
- `assets/` — Brand icons (`assets/pika-icon.svg`, `assets/pika-icon.png`).
- `deploy/` — Deployment templates (Caddy, nginx, and Docker Compose examples).
- `docs/` — User docs (`docs/installation.md`, `docs/configuration.md`, `docs/development.md`, `docs/guides/`), canonical specs (`docs/specs/`, including `DOMAIN.md`, `DOCUMENTS.md`, `DESIGN_SYSTEM.md`, and `outbox/contract.md`), and historical RFCs (`docs/rfcs/`).
- `Dockerfile` & `Dockerfile.dockerignore` — Root multi-stage container build (`pnpm` web stage -> Rust workspace -> `debian:bookworm-slim`).

## Verification commands

Run from the repository root with Node `>=22.19.0`, `pnpm` `>=10`, and stable Rust `>=1.89` (Rust `>=1.92` + `wasm32-unknown-unknown` for `workers/pika-edge`).

| Command | Scope |
| --- | --- |
| `pnpm install --frozen-lockfile` | Install all JS/TS workspace dependencies from root `pnpm-lock.yaml`. |
| `pnpm run lint` / `pnpm run typecheck` | Biome lint gate across TS/TSX/JSON/CSS and strict `noEmit` TypeScript check across every package (`root`, `protocol`, `agent-modules`, `node`, `web`, `desktop`, `e2e`, `e2e/perf`). |
| `pnpm test` | All JS/TS offline suites: `test:gates`, `test:protocol`, `test:agent-modules`, `test:node`, `test:web`, and `test:desktop`. |
| `pnpm --filter @pika/agent-modules run test:<module>` | Single agent-module offline suite (e.g., `test:orchestration`, `test:pika`, `test:relay`, `test:recall`, `test:scratch`, `test:processes`, `test:fff`). |
| `pnpm run build` | Production builds for `apps/web` (`build:web`) and `apps/desktop` (`build:desktop`). |
| `pnpm run test:desktop:e2e` | Electron Playwright E2E suite (`apps/desktop/tests/e2e/`). |
| `pnpm run rust:test` | Rust workspace (`edge-store` + `pika-core` + `pika-backend` + `pika-server`) unit and integration tests (`PIKA_PRICES=off`, no web dist needed). |
| `pnpm run rust:clippy` | Zero-warning clippy check on `edge-store`, `pika-core`, `pika-backend`, and `pika` (`--no-deps --all-targets -- -D warnings`). |
| `pnpm run worker:test && pnpm run worker:check && pnpm run worker:clippy` | Cloudflare Worker (`workers/pika-edge`) host tests, `wasm32-unknown-unknown` check, and clippy check. |
| `bash scripts/e2e.sh` / `PIKA_PERF_SCALE=0.02 bash scripts/perf.sh` | Full real-stack E2E suite (server + Pi + Chrome + `pika-node` + Electron desktop) / scaled HTTP latency benchmark. |

## Conventions

- Use conventional commits with a scope (`feat(server): ...`, `fix(node): ...`, `test(e2e): ...`).
- Follow [COMPATIBILITY.md](COMPATIBILITY.md) for every HTTP API, WebSocket frame, E2E RPC, SQLite schema, R2 object format, and `$PIKA_NODE_HOME` state change (forward-only, update every caller, old peer gets "update Pika", last-release data survives, remote node upgrade works). **Never bump SemVer versions or `BUILD_NUMBER` silently** — propose the bump level to the user and wait for explicit confirmation.
- Canonical domain & ownership: [`docs/specs/DOMAIN.md`](docs/specs/DOMAIN.md) is the single source of truth for Pika's core nouns, cardinalities, forbidden aliases, and authoritative writers (with [`docs/specs/DOCUMENTS.md`](docs/specs/DOCUMENTS.md) for `Document` backings). Any PR that adds or renames a core noun, changes a fact's authoritative writer, or adds a cross-worker binding MUST update `docs/specs/DOMAIN.md` in the same commit.
- Web UI: `docs/specs/DESIGN_SYSTEM.md` says how it looks and behaves.
  - Use only the closed scales: text `12 / 13 / 16 / 20 / 24px` on line heights `20 / 22 / 26 / 28 / 32px` and weights `400 / 500 / 600`, without letter spacing; icons `14 / 16px` (`uiIcon`), radii `4 / 6 / 12px`, controls `24 / 28px`, bars `44px`.
  - Opacity is only `opacity-0` / `opacity-100`, `opacity-disabled`, and `opacity-outgoing`; quieter text and icons use `muted` / `subtle`, never opacity or a `text-*` alpha.
  - Amber waits for the owner or needs attention; blue is running, a link to a file or a place in the app, a search hit, focus, or selection; green is added or done; red is removed or failed.
  - The one sidebar holds the places of the app and the words that lead through a document, never its pictures or tools.
  - Comments and changes of agents share one column of cards, never a panel.
  - Build on `apps/web/src/components/ui/`; check with messy fixtures (`/__design`, a Playwright screenshot) and `pnpm run test:gates`.
- TypeScript is strict (`noEmit`), linted with Biome (`biome.json`). Extension/app suites use Vitest; `apps/desktop/` E2E uses Playwright.
- Keep `packages/agent-modules/pika/index.ts` strictly last in `packages/agent-modules/manifest.ts` so payload/trajectory capture runs last.
- Keep `systemPromptOptions.sections` fixed after a session's first request so prompt prefix caches hold; send mid-session mode or language switches as hidden custom messages appended to the conversation.
- Cross-module isolation: agent modules never import each other; share per-worker state and host bridges exclusively through `packages/agent-modules/host-context.ts` (`AgentHostContext`), pure helpers under `packages/agent-modules/shared/`, `pi-extensions.session-link` entries, and `herder:run` events.
- `crates/pika-server/` debug builds and `cargo test` work without the web dist bundle; build `apps/web/` first (`pnpm run build:web`) for release builds and `apps/desktop/`.
- Orchestration tests (`packages/agent-modules/orchestration/vitest.config.ts`, 30 s timeout) use `packages/agent-modules/orchestration/tests/support/git-fixture.ts` (cleaned up in `finally`) and injectable `WorkerRuntime` executors or Pi's faux provider — never live providers.

## Web UI & Component Library Discipline

`apps/web/src/components/ui/` is the **ONLY** UI primitive and composite library for Pika (built on `@base-ui/react` + CVA + Tailwind 4, with one shared `cn` helper in `apps/web/src/lib/utils.ts`).

| Need | Canonical primitive (`apps/web/src/components/ui/`) |
| --- | --- |
| Buttons & icon buttons | `Button` (`default`/`primary`, borderless soft `secondary`, `outline`, `ghost`, `destructive`; sizes `xs` 24 px, `sm`/`default`/`md` 28 px) & `IconButton` (required `label`, optional `tooltip`) |
| Inputs, textareas & fields | `Input` (sans-serif default; pass `mono` ONLY for code, keys, URLs, slugs, paths, branches, or IDs), `Textarea`, `Field` (`label`, `hint`, `error`) |
| Segmented switches & toggles | `SegmentedControl` / `SegmentedControlItem` (Base UI `ToggleGroup`) & `Switch` |
| Disclosures & collapsibles | `Disclosure` (`variant="inline"` or `"row"`, Base UI `Collapsible`) & `Collapsible` |
| Settings sections & lists | `Section` (16 px `text-section` heading), `RowList` (`divide-y divide-line`), `Row` (`split` or `form`; never row-owned `border-b`) |
| List rows with actions | `ActionRow` (title, `MetaLine`, single quiet primary action + `DropdownMenu` overflow `⋯`) |
| Top pane bars | `PaneHeader` (canonical `h-11` 44 px bar) |
| Status, badges & metadata | `StatusDot`, `StatusLabel`, `MetaLine`, `Badge` |
| Notifications / toasts | Single root `AppToastProvider` (`App.tsx`) + `useToast()` / `toast` |
| Drawers & dialogs | `Drawer`, `Dialog`, `AlertDialog`, `ConfirmDialog` |
| Composers | `ComposerFrame` + `ComposerSubmitButton` (round 28 px Send/Stop) |
| Unsaved-changes footer | `SaveBar` (non-occluding `shrink-0` flex footer) |
| Notices & page chrome | `Callout`, `DismissibleNotice`, `EmptyState`, `ErrorState`, `Properties`, `Page`, `PageTitle`, `Skeleton`, `SkeletonLines` |

**Hard bans (enforced by `tests/design-system-gate.test.ts`):**
- **NO** direct `@base-ui/react` imports outside `apps/web/src/components/ui/`.
- **NO** raw `<select>` elements outside `apps/web/src/components/ui/` (always use `Select`).
- **NO** parallel `ui*.tsx` files or private toast, switch, segmented-control, or settings-row wrappers. Do not restore the retired ui-shadcn directory.
- **NO** `BUTTON` class maps, duplicate `cx` helpers, or `.ui-button` / `--ws-*` CSS overrides.
- **NO** literal Markdown backtick identifiers (e.g. ``(`foo.bar`)``) inside user-facing UI copy strings or JSX text.
- **NO** bumping `tests/design-system-gate.test.ts` ceilings or `tests/design-scale-baseline.json` upward — every ratchet is strictly non-increasing.
- If a size, variant, or primitive is missing, add it to `apps/web/src/components/ui/` first rather than bypassing with raw HTML or one-off Tailwind hacks.

## Authoring RFCs

Before proposing or marking any RFC in `docs/rfcs/` ready for sign-off:

- **Never commit draft RFCs:** Keep any RFC with `State: draft` (and its `docs/rfcs/README.md` index row) uncommitted in the working tree while authoring, iterating, or running review rounds. Only commit an RFC once it is signed off/accepted or when the user explicitly requests committing that specific draft.
- **Isolate fault domains by RFC or independent Step:** Never tangle unrelated structural refactors, data-plane/ingest changes, breaking wire cutovers, and upgrade state machines in one coupled delivery. Separate internal refactors from breaking contract cutovers into distinct RFCs or strictly isolated Steps that each land, verify, and roll back independently.
- **Pin one baseline commit and verify every symbol in code:** Measure LOC, file lists, error enums, and lockfile dependency versions from one committed `HEAD` (never mix `HEAD` with uncommitted edits). Never invent traits, methods, or variants without verifying dyn-compatibility (`E0038`), orphan rules, and independent Cargo feature builds (`--no-default-features` and single features).
- **Trace symmetric pairs end-to-end:** Never alter one side of a paired invariant without checking the other — prepare vs. commit (`crates/pika-core/src/ingest.rs`), streaming vs. DOM redaction (`crates/edge-store/src/redact/` and `crates/pika-core/src/redact.rs`), `crates/pika-backend/` vs. `workers/pika-edge/` pre-dispatch and query parsing, and `package.json` vs. `.github/workflows/ci.yml`, `Dockerfile`, and `.github/workflows/release.yml`.
- **Design from shipped-binary physics:** Pika is alpha, one user, forward-only (`COMPATIBILITY.md`); trace the deployed Cloudflare Worker/DO deployment window, the published `pika-node` remote-upgrade path, OS installers (`apps/desktop/scripts/install-mac.mjs`), and release workflows (`.github/workflows/release.yml`) where the change touches them.
- **Verify physical resource and RPC limits on the full path:** Check actual object formats, GC/intent ownership, `DO_MAX_SQL_LIMIT` bounds, per-RPC response caps (`ingest-heads` vs. `commit-batch`), and already-held `IsolateMemoryPool` permits (`crates/pika-core/src/mem_cap.rs`) against worst-case incompressible inputs before claiming bounded memory.
- **Keep RFC claims grounded:** Use relative Markdown links (never local `file://` URIs), cite only real test suites/scripts, and never claim `verified`, `zero regression`, or `0 remaining P1 findings` from static analysis or author-guided spot checks.
- **Self-review with unanchored counterexamples, not patch spot checks:** Before handing an RFC for sign-off, run fresh read-only reviewers with no edit-focused prompt anchoring, and force 5 concrete falsification checks: (1) cross-stage boundary truth tables (empty, one, many × delimiter variants), (2) whole-batch / whole-page / whole-session multiplicity (`N × medium` inputs that bypass single-line caps), (3) worst-case encoding/duplication amplification (base64 `4/3×`, JSON escaping `6×`, cloned `facts`/`drafts`), (4) every GC & lifecycle exit path (orphan GC, TTL `expire_intents_to_retired` → `sweep_gc`, commit consumption), and (5) algebraic invariant counterexamples (overlapping + gapped intervals breaking `SUM == diff`).

## Do not touch

- Generated build and dependency state (node_modules, Cargo target directories, web dist output, Electron out/dist/test-results, and the pika-node .node-path file).
- `<git-common-dir>/herder/` and Herder run refs under refs/herder/ — Herder run state; manage only through Herder commands.
