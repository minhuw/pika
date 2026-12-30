# Compatibility & Versioning Guide

Pika ships **four components that upgrade on independent schedules**:

1. **Control Plane / Server** — Cloudflare Edge (`workers/pika-edge` + `PikaDO` SQLite + R2) and standalone native `pika` (`crates/pika-server`), sharing `crates/pika-core` and `crates/pika-backend`.
2. **Web UI** (`apps/web`) — Served by the Edge Worker or embedded into `pika-server`, though open browser tabs can lag behind a fresh deploy.
3. **Desktop App** (`apps/desktop`) — Hardened Electron shell shipping an offline copy of `apps/web/dist` and a bundled local `pika-node`; its UI version can lag behind or lead the remote server.
4. **Node Daemons** (`packages/pika-node`) — Long-lived daemons across macOS and Linux hosts that may stay offline for days before reconnecting and host active PTYs and `pi --mode rpc` agent processes.

Because **version skew is the normal operating state** (including during Cloudflare Durable Object isolate rotation on deploy), every change MUST preserve backward and forward compatibility across **at least N and N-1 published releases of each component** (`Server`, `Web`, `Desktop`, `Node`) unless an explicit breaking transition is approved by the user.

> **`v0.4.0` (`BUILD_NUMBER = 4`) clean-slate baseline:** With explicit user approval (RFC-009), `v0.4.0` establishes a clean-slate binary cutover moving structured HTTP error fields into canonical `ApiError.details`, enforcing strict raw-query parsing on JSON API routes, and removing `TerminalInfo.unread` / `pane.unread` / `pane.seen` from the node wire contract, while preserving all existing R2 objects and SQLite `settings.schema_version = 1` user data untouched. Legacy pre-`v0.4.0` `.pdx` summary sections larger than `12 MiB` raw are no longer stream-decoded (turns and trace views return a plain error: `"This old session is too large to show"`), while their `.pjl` lines remain intact and session export still returns every line. Upgrade Server/Edge, Web, Desktop, and `pika-node` together to `0.4.0+` (see `docs/rfcs/RFC-009.md` §7 runbook); from `v0.4.0` onward, all components evolve strictly additively under the N/N-1 contract below.

> **`v0.11.0` forward-only cutover (owner-approved, RFC-016 §7.1):** `v0.11.0` raises the minimum peer floor to **`0.11.0`** for Server/Edge (`workers/pika-edge` + `PikaDO`), standalone `pika-server`, Web, Desktop, and Node:
> - **Forward-only storage:** `Migration 1..5` (`migration:bots_v2_cutover`, `migration:projects_mn_backfill`, `migration:cloud_conv_released_state`, `migration:rooms_drop_project_key_unique`, `migration:vault_providers_v1`) run once on BOTH Cloudflare Edge/`PikaDO` and standalone `pika-server` (native/Docker share `init_schema`). Operators MUST back up `pika-server` SQLite before upgrading. Rolling back Edge below `0.11.0` is unsupported: `scripts/deploy-edge.sh` records the migrated floor (`PIKA_EDGE_VERSION`) and refuses any target below it, including `--edge-only`; never run a `0.10.0` `deploy-edge.sh` against a migrated deployment.
> - **Zero-brick node upgrade (`< 0.11.0` E2E relay):** `< 0.11.0` `pika-node` peers are never rejected at `hello`. `PikaDO` keeps relaying opaque E2E encrypted frames so Web remote `"upgrade node"` works, sends no `cloud_agent.*`/`bot_epoch_*`/provider sync, maps legacy physical project keys deterministically via `project_repos.is_legacy_default = 1`, and shows `"needs upgrade"`. A `0.11.0` node connecting to a `0.10.0` server whose `welcome` omits `tenantId`/`pairingGen` treats it as a legacy server (keeps E2E relay, zero hard reset).
> - **Local node v2 fence & Desktop:** once `node.sqlite` reaches `user_version = 2`, `pika-node` and Desktop refuse selecting or rolling back to any `< 0.11.0` runtime (`assertRuntimeSelectableForNodeDb`); Desktop's bundled-runtime start/install/reconcile paths enforce this fence. Pre-v2 boot stays additive at `user_version = 1`, preserving legacy Bot v1 tables and `file-review.json` for `0.10.0` rollback, and Cloud `agent.spawn`/`agent.assign` answer retryable `upgrade_activation_pending` until the unified 3-point activation gate passes (`docs/specs/NODE.md` §8).
> - **Removed surface:** legacy Bot v1 tables/sync endpoints (`410 bot_v1_retired`), `cloud_conv_enabled`/`bots_enabled` toggles, per-node provider overrides, legacy `Deck`/`Workspace`/`Place` keys, and local `conversation` node profiles. See `docs/specs/DOMAIN.md` §7 and `docs/rfcs/RFC-016.md` §7.

> **Component-scoped window (including open Web tabs):** `N` and `N-1` are counted per component's **published releases**, not by patch count on another component. Shipping two rapid Server patches does NOT give an offline `pika-node` two migration windows. Open **Web** browser tabs are counted under the **Server / Edge release version** that served their `apps/web/dist` bundle (a tab left open across a Server/Edge deploy acts as an `N-1` Web client talking to an `N` Server/Edge).

---

## 1. Compatibility Invariants

### 1.1 Additive-Only Wire & API Evolution (Expand & Contract)

Applies to all HTTP routes across the four canonical namespaces (`/api/v1/*`, `/api/node/*`, `/api/public/*`, `/auth/*`, plus `/api/health`), WebSocket frames (`Node` on `/api/node/ws` and `NodeBrowser` on `/api/v1/node/connect`), and end-to-end encrypted channel messages (`packages/protocol/src/protocol.ts`).

- **Only add** optional request/response fields, new routes, new frame types, or new capability identifiers.
- **Never** rename a field, delete a field, change a field's JSON type, or make an optional field required in a single release.
- Any breaking removal or replacement MUST follow a **three-stage Expand → Dual-Support → Contract** cycle:
  1. **Expand (Release N):** Introduce the new field/route/frame while continuing to accept and emit the legacy shape.
  2. **Migrate (Release N+1):** Ship updated peers (`Server`, `Desktop`, `Node`) that prefer the new shape while tolerating peers that only speak the old shape.
  3. **Contract (earliest: Release N+2):** `N+2` is the **earliest** release eligible to remove the legacy path. Actual removal requires that **every affected component's oldest still-supported version can already use the new interface** (e.g., once `N+1` adopted the new interface and `N` leaves the support window, `N+2` may remove the legacy path) and MUST receive explicit user approval.

### 1.2 Tolerant Readers & Non-Fatal Unknown Frames

- **Ignore unknown optional fields** in JSON payloads across Rust (`serde`), `packages/protocol`, `packages/pika-node`, and `apps/web`.
- **Never disconnect a live WebSocket** (`4400`) solely because a newer server or peer sends an unrecognized notification frame `type` (e.g. `settings_sync`, `pending_deletes`). Ignore unknown notifications cleanly; for unrecognized request RPCs, reply with a structured error (`unsupported` / `not_found`) without tearing down the channel. Keep `docs/specs/NODE.md` and `docs/specs/RELAY.md` aligned with this invariant (`4400` is reserved for malformed JSON, missing `hello`, malformed payloads on known frames, or binary frames).
- **Graceful UI degradation:** When `apps/web` or `apps/desktop` calls a newer server endpoint or node capability that returns `404` or is absent on an older peer, degrade cleanly with a clear upgrade hint rather than crashing or spinning forever.

### 1.3 Capability Negotiation & Protocol Versioning

- Gate optional features using **explicit capability flags** (`/api/health` `features[]`, node `welcome.capabilities[]`, and handshake capability lists) rather than fragile semver string parsing.
- Keep `PROTOCOL_VERSION = 1` / `PROTOCOL_VERSIONS = [1]` in `packages/protocol/src/protocol.ts` stable for all additive changes.
- **Handshake coexistence prerequisite:** Currently, the encrypted channel handshake in `packages/protocol/src/crypto.ts` (`startHandshake`, `answerHandshake`, `finishClientHandshake`) checks exact equality against the single scalar `PROTOCOL_VERSION` (`hs1.v !== PROTOCOL_VERSION`, `hs2.v !== PROTOCOL_VERSION`). **Merely changing `PROTOCOL_VERSIONS` to `[1, 2]` does NOT enable coexistence.** Before introducing any protocol version `> 1`, implement explicit version negotiation in the handshake (supporting both `v1` and `v2` across old/new clients and nodes), verify bidirectional compatibility tests, and only then introduce the new version.

### 1.4 Forward-Safe Storage & Write-Back-Verified Rollback

- **Server SQLite (`PikaDO` & `rusqlite`, `crates/pika-core/src/catalog/`):**
  - Clean-start schema baseline is `settings.schema_version = 1` on both `wasm32` DO SQLite and native `rusqlite` (native additionally sets `PRAGMA user_version = 1`; DO SQLite forbids `PRAGMA user_version`; `crates/pika-core/src/catalog/ddl.rs` & `schema.rs`). Subsequent migrations MUST be **additive and idempotent** (`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN ... DEFAULT ...`, or new namespaced keys in the `settings` KV table).
  - Never drop or destructively rewrite tables/columns read by the previous Worker version, because old and new Worker/DO isolates can briefly overlap during a Cloudflare deploy.
- **R2 / Object Storage Formats (PJL / PDX / PDC):**
  - Always deploy **reader support** for a new binary/envelope format version first, verify rollout, and enable **writer output** in a subsequent release.
- **Cloud Conversations Durable Object (`workers/pika-conv`, `ConversationDO` on `@earendil-works/pi-durable`) — Formal Forward-Only Rollback Policy:**
  - `workers/pika-edge` and `workers/pika-conv` evolve additively across `N`/`N-1` under the versioned internal Service Binding protocol (`X-Pika-Cloud-Conv-Proto: 1`).
  - **Formal exception to general N-1 downgrade rollback:** Every `@earendil-works/pi-durable` version bump is **forward-only** once any `ConversationDO` instance opens under the newer version (upstream SQLite schema migrations and document versions in `@earendil-works/pi-durable` / `@earendil-works/chord` are not downgrade-compatible).
  - Rolling back `workers/pika-edge` to `N-1` MUST use `scripts/deploy-edge.sh --edge-only` (leaving `workers/pika-conv` untouched; `ConversationDO` preserves all entries and outbox rows in paused backoff until Edge recovers).
  - Downgrading `workers/pika-conv` (`scripts/deploy-edge.sh --allow-conv-downgrade`) is permitted **strictly** as a pre-migration rollback when **zero** `ConversationDO` instances have opened under the newer `@earendil-works/pi-durable` version. If any DO has already opened under the newer version, recover forward or execute lossless sealed decommissioning (`POST /seal` → `GET /export` → conditional `DELETE`).
- **Forward-only `0.11.0` `PikaDO` / Edge & standalone `pika-server` migrations (owner-approved, RFC-016 §7.1):**
  - `0.11.0` executes `Migration 1..5` guarded by `migration:*` settings keys (`bots_v2_cutover`, `projects_mn_backfill`, `cloud_conv_released_state`, `rooms_drop_project_key_unique`, `vault_providers_v1`) on BOTH Cloudflare Edge/`PikaDO` and standalone `pika-server` (native/Docker run the same `init_schema`). These migrations are **forward-only**; do not downgrade to `0.10.0` once migrated.
  - Standalone `pika-server` operators MUST back up their SQLite database before upgrading to `0.11.0`.
  - `0.11.0` `scripts/deploy-edge.sh` records the migrated Edge floor (`PIKA_EDGE_VERSION`) and refuses any deploy below it, including `--edge-only` and `--dry-run`; on existing deployments with unknown floor and target `< 0.11.0` it fails closed. Never run a `0.10.0` `scripts/deploy-edge.sh` against a migrated deployment. Forward-fix only.
  - `workers/pika-docs` and `workers/pika-conv` must keep `workers_dev = false` and `preview_urls = false`; `scripts/deploy-edge.sh` enforces the public-route gate.
- **Local Node State (`$PIKA_NODE_HOME` — `node.sqlite`, `config.json`, `identity.json`, `agent/auth.json`, `agent/sandbox.json`, `pika/`, `run/*.json`):**
  - Structured daemon state (allowlisted/pending clients, agent session catalogs & index, Relay dedupe log, `sync_state`, plus additive `agent_controllers`, `node_bot_min_epoch`, `node_allocations`, `cloud_agent_ops`, and `source_transitions`) is consolidated into **`$PIKA_NODE_HOME/node.sqlite`** (`packages/pika-node/src/node-db.ts`, built strictly on Node's built-in `node:sqlite` `DatabaseSync`, WAL mode, `0600`, zero external native dependencies). `config.json` (`0600`, `version: 1`) and `identity.json` (`0600`) remain standalone JSON files shared with Desktop via zero-native-dep `@pika/node/setup` (`packages/pika-node/src/setup.ts`). Legacy Bot v1 `bots/<botId>/` materialization and local `MEMORY.md` are removed in `0.11.0`; curated Bot memory lives in `PikaDO` `memory_notes` (`bot:<botId>`).
  - **Schema `user_version` lifecycle (`1 → 2`):** Pre-activation boots stay strictly additive at `PRAGMA user_version = 1`, preserving legacy local Bot tables and `file-review.json` for `0.10.0` rollback safety; `0.11.0` v2 tables are created additively at v1. The first affirmative Cloud controller commit (`agent.spawn`/`agent.assign`) re-verifies the unified 3-point activation gate (no `pending-upgrade.json`, `realpath(runtime/current) === realpath(selfReleaseDir)` for staged binaries, `config.buildNumber === BUILD_NUMBER`), writes the controller row, drops legacy Bot tables, and raises `PRAGMA user_version = 2` in ONE transaction (deleting an empty `file-review.json` stub only after commit). Unactivated Cloud spawns return retryable `upgrade_activation_pending`. Once `user_version = 2`, `assertRuntimeSelectableForNodeDb` refuses selecting or rolling back to any `< 0.11.0` runtime across CLI/Join/Desktop writers.
  - **Rollback write-back safety invariant:** Rollback safety MUST be verified **through an actual load → modify → save write-back cycle**, not merely startup loading:
    1. **Unknown future schema `version`:** Older builds encountering an unknown future `PRAGMA user_version > 2` on `node.sqlite` (`openNodeDb`) or an unknown future `version` in `config.json` (`packages/pika-node/src/store.ts`) MUST **fail closed and refuse to overwrite** the state, **OR** the rollback procedure MUST restore the matching pre-migration backup **before** starting the older build.
    2. **Same-schema-version additive fields (`version: 1`):** When a newer build adds optional fields inside schema version `1`, older builds MUST **preserve unknown top-level and per-record fields round-trip** when modifying a known field and saving (enforced in `store.ts` for `config.json` and `clients.extras_json`, and in `apps/desktop/src/main/localNode.ts` via `@pika/node/setup`). Acceptance tests MUST verify an actual modify-and-save round-trip keeps unknown fields intact on disk.

### 1.5 Safe, Zero-Brick Node & Desktop Upgrades

- **Independent signed release origin, component-scoped channels, & unified manifests:** Preserve the independent release origin and signature verification invariants in `packages/pika-node/src/upgrade.ts`, `scripts/release-node.mjs`, `apps/desktop/src/main/updater.ts`, and `scripts/render-desktop-manifest.mjs` — neither `pika-node` nor Pika Desktop may EVER download release manifests or binaries from `PIKA_URL` (enforced via `resolveSafeUpdateOrigin` in Desktop). Official `vX.Y.Z` releases (`.github/workflows/release.yml` in `mode: release`) MUST emit and verify:
  - `pika-node`: the canonical single-file Ed25519-signed envelope `pika-node-manifest.json` (`{ manifestJson, signature }`) on its **component-scoped stable channel** (`releases/download/node-stable/pika-node-manifest.json`, updated only on stable official `vX.Y.Z` releases after Cloudflare Edge and container images are live) alongside immutable `vX.Y.Z` tarballs, `manifest.json`, and `manifest.json.sig`.
  - Pika Desktop (macOS arm64): `pika-desktop-manifest.json` (`{ version, name, buildNumber, url, sha256, size, dmg, pub_date, notes }`, with monotonic `CFBundleVersion` derived from `BUILD_NUMBER`) on its **component-scoped stable channel** (`releases/download/desktop-stable/pika-desktop-manifest.json`, pointing to the immutable notarized `vX.Y.Z` `pika-X.Y.Z-arm64-mac.zip`). Electron's built-in `autoUpdater` (`Squirrel.Mac`) natively verifies Apple Developer ID Team ID + bundle ID designated requirements before swapping the app bundle; `DesktopUpdater` validates manifest schema and strict monotonic `(version, buildNumber)` progression before triggering Squirrel, guards restart against interrupting active local runs when `stopLocalNodeOnQuit` is enabled, and `LocalNodeController` reconciles bundled `pika-node` builds via idle-gated LaunchAgent reload on launch without ever touching standalone `~/.pika-node/runtime/current` installs.
- **Upgrade commit, independent supervisor, & success condition:** An upgrade is **NOT** complete when an archive is downloaded or symlinked. It may commit `config.buildNumber` ONLY AFTER:
  1. Active agent runs have drained cleanly (within `drainTimeoutSec`, or explicitly forced / deferred until idle). Both OS installers (`apps/desktop/scripts/install-mac.mjs`) and Desktop service reconciliation (`apps/desktop/src/main/localNode.ts` `ensureRunning` / `start` / `installService`) share live daemon socket idle confirmation via zero-native-dep `@pika/node/setup` (`packages/pika-node/src/setup.ts` → `packages/pika-node/src/drain-probe.ts`, reading `daemon.sock` `welcome.activeRuns` and `run/state.json` refreshed on every run state transition) and **fail closed** — deferring automatic restart whenever a daemon is alive and idle cannot be confirmed unless explicitly forced (`--force-restart-node` / `forceRestart`).
  2. The `.tar.gz` release archive is **self-contained** (hoisted production `node_modules` + symlink-free `.mjs` shims for `@pika/protocol` and `@pika/agent-modules`) and **safely unpacked** (rejecting path traversal) into its versioned release directory with a runnable entry point (`packages/pika-node/src/cli.ts` / `bin/pika-node`, matching `apps/desktop/src/main/localNode.ts`) whose probed `VERSION` and `BUILD_NUMBER` match the signed manifest.
  3. An **independent, zero-dependency launcher/supervisor** (`packages/pika-node/src/upgrade-supervisor.mjs`, staged at `$PIKA_NODE_HOME/runtime/supervisor.mjs`, used by both CLI `pika-node upgrade` and RPC `node.upgrade`) stops the previous daemon, switches `runtime/current`, starts the candidate daemon, and verifies over `daemon.sock` that `welcome.version` AND `welcome.buildNumber` match the signed manifest **exact** values (`commitPendingUpgradeOnBoot` likewise requires exact `version` + `buildNumber` equality).
  4. If the candidate daemon exits early, times out, or reports a mismatched version/buildNumber, the supervisor **restores `runtime/current` to `runtime/previous` first**, terminates the failed candidate, clears `pending-upgrade.json` without advancing `config.buildNumber`, and restarts the previous daemon.
- **Security boundaries never regress:** Never weaken owner vs `Bearer pkn_` vs `Bearer pko_` route isolation, `Cache-Control: no-store` on credential/vault routes, `0600` local credential permissions, or fail-closed conflict handling for the sake of backward compatibility.

---

## 2. SemVer & Version Bumping Policy

### 2.1 Mandatory Agent Rule — Never Bump Silently

> **CRITICAL:** Agents MUST **NEVER** bump SemVer versions, `BUILD_NUMBER`, or `PROTOCOL_VERSION` / `PROTOCOL_VERSIONS` silently or unilaterally.

- Routine PRs, bug fixes, refactors, and local commits record their compatibility impact (e.g. in the PR/commit description) and **leave all version fields untouched**.
- When preparing a release or deployment, aggregate the **highest compatibility impact accumulated since the last release**, **explicitly ask the user** whether to bump, recommend the exact SemVer level (`PATCH`, `MINOR`, or `MAJOR`) with a brief rationale, and **wait for explicit confirmation** before editing any version file.

### 2.2 Choosing the SemVer Level (`MAJOR.MINOR.PATCH`)

Classify bumps by **external contract, user-visible behavior, and cross-component compatibility impact** — NOT by internal implementation mechanics. For example, a purely internal, backward- and rollback-safe SQLite column added to fix a bug ships as **`PATCH`**, not `MINOR`.

While Pika is in **`0.y.z` (pre-`1.0.0`)**:

| Bump | Example | When to recommend |
| --- | --- | --- |
| **`PATCH`** (`0.y.Z`) | `0.1.0` → `0.1.1` | Bug fixes, security fixes, UI/UX polish, refactors, perf improvements, and internal backward/rollback-safe migrations with no new external capabilities or breaking removals. |
| **`MINOR`** (`0.Y.0`) | `0.1.0` → `0.2.0` | New user-facing features, new additive HTTP/WS/RPC endpoints or capability flags, OR **any user-approved breaking change / Contract removal** in `0.x`. Breaking `0.x` releases MUST document **minimum compatible peer versions** and **required upgrade order** in release notes. |
| **`MAJOR`** (`1.0.0`) | `0.x.y` → `1.0.0` | Explicit user decision to cut the first stable `1.0.0` release. |

Once Pika reaches **`1.0.0+`**, follow strict **SemVer 2.0.0**:

| Bump | Example | When to recommend |
| --- | --- | --- |
| **`PATCH`** (`X.Y.Z`) | `1.0.0` → `1.0.1` | Backward-compatible bug fixes, security fixes, and internal backward/rollback-safe changes. |
| **`MINOR`** (`X.Y.0`) | `1.0.1` → `1.1.0` | Backward-compatible new features, additive endpoints/fields, new capabilities, OR **marking any public API, wire field, or behavior as `deprecated` for the first time** even when runtime behavior is unchanged (SemVer 2.0.0 §7 — serves as the Expand/Deprecate migration milestone). |
| **`MAJOR`** (`X.0.0`) | `1.4.2` → `2.0.0` | Breaking contract removals (Contract stage), dropping a legacy protocol version, incompatible storage format removal, or raising the minimum supported `Server` / `Desktop` / `Node` compatibility floor. Release notes MUST list minimum compatible versions and upgrade order. |

### 2.3 Version Files, Single-Source `BUILD_NUMBER`, & Immutable Artifacts

By default, Pika bumps **in lockstep** across the monorepo so Server, Web, Desktop, Protocol, Agent Modules, and `pika-node` share one clear release version (unless the user explicitly requests a targeted single-component bump).

When the user approves a version bump, run the deterministic one-command bump tool instead of editing files by hand:

```bash
pnpm run release:bump patch            # X.Y.Z -> X.Y.(Z+1), BUILD_NUMBER + 1
pnpm run release:bump minor            # X.Y.Z -> X.(Y+1).0, BUILD_NUMBER + 1
pnpm run release:bump major            # X.Y.Z -> (X+1).0.0, BUILD_NUMBER + 1
pnpm run release:bump 0.11.0 --build 14 --dry-run  # explicit SemVer/build preview, writes nothing
pnpm run release:check-versions        # read-only lockstep verification
```

`scripts/bump-version.mjs` updates every lockstep source below, refuses to write when the current tree is already drifted or any expected literal is missing/duplicated, validates the planned tree in memory before writing, and re-runs `--check` after writing. `--dry-run` prints the exact planned version, `BUILD_NUMBER`, and file list while writing zero files. `--build <N>` accepts only a strictly larger positive integer `BUILD_NUMBER`, and an explicit SemVer target must be strictly greater than the current version. Version facts live in one place: helper files that need the release version (`apps/desktop/src/main/rtcHelper.ts`, `apps/desktop/scripts/build-mac.mjs`, `crates/pika-rtc-helper/scripts/package-macos-app.sh`, `scripts/stage-node-workspace.mjs`, `packages/pika-node/tests/link.e2e.test.ts`) derive it dynamically from the package/crate manifest or `paths.ts`, and `packages/pika-node/src/upgrade.ts` reads `VERSION`/`BUILD_NUMBER` from `paths.ts`.

The script updates these sources of truth in lockstep:

- **Rust workspace & Cloudflare Worker**
  - `crates/edge-store/Cargo.toml`
  - `crates/pika-core/Cargo.toml`
  - `crates/pika-backend/Cargo.toml` — **source of `/api/health` `version`** (`env!("CARGO_PKG_VERSION")` in `crates/pika-backend/src/handlers/admin.rs`). Bumping `crates/pika-server/Cargo.toml` or `workers/pika-edge/Cargo.toml` without `crates/pika-backend/Cargo.toml` will still report the old version on `/api/health`!
  - `crates/pika-server/Cargo.toml`
  - `crates/pika-rtc-helper/Cargo.toml`
  - `workers/pika-edge/Cargo.toml`
  - Refresh the workspace package entries in `Cargo.lock`, `workers/pika-edge/Cargo.lock`, and `crates/pika-rtc-helper/Cargo.lock` when workspace package versions change (`scripts/bump-version.mjs` edits them offline; never touch unrelated external dependency versions, `pnpm-lock.yaml`, or `crates/typst-wasm/Cargo.toml`).
- **JS/TS workspace**
  - `package.json`
  - Every workspace package under `packages/*`, `apps/*`, `workers/*`, plus `e2e/package.json` (discovered dynamically; `packages/docs-script/package.json` is the explicit allowlisted unversioned package)
  - `packages/protocol/package.json`
  - `packages/agent-modules/package.json`
  - `packages/pika-node/package.json`
  - `packages/pika-node/src/paths.ts` (`VERSION` and `BUILD_NUMBER`)
  - `apps/web/package.json`
  - `apps/desktop/package.json` (used by `electron-builder` bundle metadata)
  - `e2e/package.json`
  - `workers/pika-tail/package.json`
  - `workers/pika-conv/package.json` (standalone package outside root `pnpm-workspace.yaml`; keep `@earendil-works/pi-durable`, `@earendil-works/chord`, and `@earendil-works/pi-ai` exact-pinned and follow the §1.4 forward-only rollback policy on upgrades)
- **Single-source strictly monotonic `BUILD_NUMBER`:** Allocate **one** strictly monotonic positive integer `BUILD_NUMBER` per release in `packages/pika-node/src/paths.ts` and embed that **exact same** value in both the packaged `pika-node` runtime and the signed release manifest. On official releases, `.github/workflows/release.yml` enforces BOTH equality with `paths.ts` AND strict increase (`candidate BUILD_NUMBER > previous published pika-node buildNumber`) plus verifying the signing key matches `EMBEDDED_PUBLISHER_PUBLIC_KEY_PEM`.
- **Workflow-dispatched immutable official releases (tag-last, no dev/edge deploys):** Dispatching `.github/workflows/release.yml` on `main` (`mode: dry-run` for full packaging/signing/notarization verification without mutations, `mode: release` for official publication) gates on a green `ci.yml` run for the exact commit SHA, multi-arch Docker smoke tests, signed + upgrade-verified `pika-node`, notarized macOS Desktop, and prebuilt Cloudflare Edge artifacts before atomically deploying Cloudflare Edge, publishing GHCR multi-arch images (`<x.y.z>`, `<x.y>`, `latest`, `sha-<commit>` — no `:edge` dev images), creating the annotated `vX.Y.Z` tag at exact `GITHUB_SHA`, publishing ONE immutable unified GitHub Release `vX.Y.Z` (`--latest=true`), updating the `node-stable` channel pointer (`--latest=false`), and updating Homebrew Cask. Dev/prerelease versions and `main` branch pushes never trigger deployments or releases. Once a versioned release tag (`vX.Y.Z`) and its signed artifacts/manifests are published, **never overwrite them in place**.
- **Protocol wire version (separate lifecycle):** Do NOT bump `PROTOCOL_VERSION` / `PROTOCOL_VERSIONS` in `packages/protocol/src/protocol.ts` during routine SemVer releases; only change it with explicit handshake version negotiation and user sign-off (§1.3).

### 2.4 Release Acceptance Criteria

After applying a user-approved version bump and building candidate release artifacts:

1. Check tests or fixtures asserting exact version strings (e.g. `packages/pika-node/tests/link.e2e.test.ts` checking `hello.version`).
2. Run the full repository verification gates:
   - `pnpm run lint && pnpm run typecheck && pnpm test`
   - `pnpm run rust:test && pnpm run rust:clippy`
   - `pnpm run worker:test && pnpm run worker:check && pnpm run worker:clippy`
3. **End-to-end previous-node upgrade verification (mandatory for official `vX.Y.Z` releases):**
   - When a prior published `pika-node` release exists (historical `node-v*` or unified `v*`), run the upgrade **from the previous released `pika-node` artifact** in a clean isolated directory while **preserving its built-in `EMBEDDED_PUBLISHER_PUBLIC_KEY_PEM` and default release channel contract**, and assert that the candidate daemon actually boots and reports the **exact** expected `version` and `buildNumber` over `$PIKA_NODE_HOME/run/daemon.sock`.
   - On a **first release** (no prior published `pika-node` release), unpack the self-contained candidate tarball into a clean directory outside the workspace, verify Ed25519 signature against `EMBEDDED_PUBLISHER_PUBLIC_KEY_PEM`, start the candidate daemon, and assert exact `version` and `buildNumber` over `daemon.sock`.
4. Commit the approved bump with a conventional release message, e.g. `chore(release): bump version to X.Y.Z` (never `git push` or publish tags unless the user explicitly asks).

---

## 3. Pre-Change Compatibility Matrix (Checklist for Agents)

Before modifying any HTTP route, WS frame, E2E RPC, handshake, SQLite schema, R2 object format, or `$PIKA_NODE_HOME` state file, verify all bidirectional combinations:

- [ ] **Old Node + New Server:** Does the previous released `pika-node` stay connected (no `4400` disconnect), sync safely, and run agents?
- [ ] **New Node + Old Server:** Does the updated `pika-node` degrade cleanly when talking to the previous Server (missing new routes/frames return `404`/no-op without crash loops)?
- [ ] **New Desktop / Web + Old Server:** Does the UI degrade gracefully if a new Server endpoint returns `404` or a new feature/field is absent?
- [ ] **Old Desktop / Web + New Server:** Are all existing Server routes, response fields, and types preserved?
- [ ] **New Desktop / Web + Old Node:** Does the UI gate new node RPCs/fields on `welcome.capabilities` and handle `unsupported` cleanly?
- [ ] **Old Desktop / Web + New Node:** Can the previous Desktop/Web still complete the E2E channel handshake and operate terminals/agents/files on the updated node?
- [ ] **Rolling Deploy Overlap:** Can old and new `PikaDO` / `pika-edge` isolates safely read the same SQLite tables and R2 objects during Cloudflare deploy rollover?
- [ ] **Edge × Cloud Conv (`X-Pika-Cloud-Conv-Proto: 1`) & Forward-Only Rollback:** Do `workers/pika-edge` and `workers/pika-conv` preserve N/N-1 internal protocol compatibility, use `scripts/deploy-edge.sh --edge-only` for Edge rollbacks, respect the `@earendil-works/pi-durable` forward-only storage policy, and keep the `0.11.0` Edge downgrade guard and private-Worker public-route gate intact (§1.4)?
- [ ] **`0.11.0` Node E2E Relay & Desktop Fence:** Does `PikaDO` keep relaying opaque E2E frames for `< 0.11.0` nodes without sending `cloud_agent.*`/provider sync (so remote `"upgrade node"` works), and do Desktop/`pika-node` refuse selecting `< 0.11.0` runtimes once `node.sqlite` is `user_version = 2`?
- [ ] **Rollback + Write-Back Safety:** If an older `pika-node` starts against files written by a newer build, does rollback restore a matching backup or refuse destructive overwrite on unknown schema versions, AND preserve unknown optional fields round-trip on load → modify → save within the same schema version (`version: 1`)?
- [ ] **No Silent Version Bump:** Did I leave all SemVer fields, `BUILD_NUMBER`, and `PROTOCOL_VERSION` untouched unless the user explicitly approved a bump?
