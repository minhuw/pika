# Compatibility & Versioning Guide

Pika ships **four components that upgrade on independent schedules**:

1. **Control Plane / Server** — Cloudflare Edge (`workers/pika-edge` + `PikaDO` SQLite + R2) and standalone native `pika` (`crates/pika-server`), sharing `crates/pika-core` and `crates/pika-backend`.
2. **Web UI** (`apps/web`) — Served by the Edge Worker or embedded into `pika-server`, though open browser tabs can lag behind a fresh deploy.
3. **Desktop App** (`apps/desktop`) — Hardened Electron shell shipping an offline copy of `apps/web/dist` and a bundled local `pika-node`; its UI version can lag behind or lead the remote server.
4. **Node Daemons** (`packages/pika-node`) — Long-lived daemons across macOS and Linux hosts that may stay offline for days before reconnecting and host active PTYs and `pi --mode rpc` agent processes.

Because **version skew is the normal operating state** (including during Cloudflare Durable Object isolate rotation on deploy), every change MUST preserve backward and forward compatibility across **at least N and N-1 releases** unless an explicit breaking transition is planned with the user.

---

## 1. Compatibility Invariants

### 1.1 Additive-Only Wire & API Evolution (Expand & Contract)

Applies to all HTTP routes (`/api/v1/*`, `/api/node-sync/v1/*`, `/api/public/v1/*`, `/api/agent/v1/*`, `/api/ingest/v1/*`), WebSocket frames (`NodeAgent`, `NodeBrowser`, `RelayV2`), and end-to-end encrypted channel messages (`packages/protocol/src/protocol.ts`).

- **Only add** optional request/response fields, new routes, new frame types, or new capability identifiers.
- **Never** rename a field, delete a field, change a field's JSON type, or make an optional field required in a single release.
- Any breaking removal or replacement MUST follow a **three-release Expand → Dual-Support → Contract** cycle:
  1. **Release N (Expand):** Introduce the new field/route/frame while continuing to accept and emit the legacy shape.
  2. **Release N+1 (Migrate):** Switch clients/nodes to prefer the new shape while tolerating servers/peers that only speak the old shape.
  3. **Release N+2 (Contract):** Remove the legacy path only after raising the minimum compatibility floor with explicit user approval.

### 1.2 Tolerant Readers & Non-Fatal Unknown Frames

- **Ignore unknown optional fields** in JSON payloads across Rust (`serde`), `packages/protocol`, `packages/pika-node`, and `apps/web`.
- **Never disconnect a live WebSocket** (`4400 protocol_error`) solely because a newer server or peer sends an unrecognized notification frame `type` (e.g. `settings_sync`, `pending_deletes`). Ignore unknown notifications cleanly; for unrecognized request RPCs, reply with a structured error (`unsupported` / `not_found`) without tearing down the channel.
- **Graceful UI degradation:** When `apps/web` or `apps/desktop` calls a newer server endpoint or node capability that returns `404` or is absent on an older peer, degrade cleanly with a clear upgrade hint rather than crashing or spinning forever.

### 1.3 Capability Negotiation Over Version Guessing

- Gate optional features using **explicit capability flags** (`/api/health` `features[]`, node `welcome.capabilities[]`, and handshake capability lists) rather than fragile semver string parsing.
- Keep `PROTOCOL_VERSIONS` in `packages/protocol/src/protocol.ts` stable (`[1]`) for additive changes. Only introduce a new integer protocol version for incompatible outer framing or cryptographic handshake changes, and continue accepting `[1, 2]` during the overlap window.

### 1.4 Forward-Safe Storage & State Migrations

- **Server SQLite (`PikaDO` & `rusqlite`, `crates/pika-core/src/catalog.rs`):**
  - Migrations MUST be **additive and idempotent** (`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN ... DEFAULT ...`, or new namespaced keys in the `settings` KV table).
  - Never drop or destructively rewrite tables/columns read by the previous Worker version, because old and new Worker/DO isolates can briefly overlap during a Cloudflare deploy.
- **R2 / Object Storage Formats (PJL / PDX / PDC):**
  - Always deploy **reader support** for a new binary/envelope format version first, verify rollout, and enable **writer output** in a subsequent release.
- **Local Node State (`$PIKA_NODE_HOME`):**
  - Keep `config.json`, `agents.json`, `conversations.json`, `auth.json`, and `run/*.json` backward-readable whenever practical.
  - When introducing a new local state schema revision, preserve compatibility or write an atomic backup before migrating so a rollback to the previous `pika-node` build cannot corrupt or brick the node.

### 1.5 Safe, Zero-Brick Node & Desktop Upgrades

- Preserve the **independent release origin and Ed25519 signature verification** invariants in `packages/pika-node/src/upgrade.ts` and `scripts/release-node.mjs` — `pika-node` MUST NEVER download release manifests or binaries from `PIKA_URL`.
- Never abruptly terminate active agent turns during automated upgrades; respect drain/idle boundaries (`drainTimeoutSec`) and keep `BUILD_NUMBER` strictly monotonic so anti-rollback checks remain intact.
- Never weaken security boundaries (owner vs `Bearer pkn_` vs `Bearer pko_` route isolation, `Cache-Control: no-store` on credential/vault routes, `0600` local credential permissions, fail-closed conflict handling) for the sake of backward compatibility.

---

## 2. SemVer & Version Bumping Policy

### 2.1 Mandatory Agent Rule — Never Bump Silently

> **CRITICAL:** Agents MUST **NEVER** bump SemVer versions, `BUILD_NUMBER`, or `PROTOCOL_VERSIONS` silently or unilaterally.

- If your changes justify a version bump (or the user is preparing a release or deployment), **explicitly ask the user** whether they want to bump the version, recommend the appropriate SemVer increment (`PATCH`, `MINOR`, or `MAJOR`) with a one-line reason, and **wait for explicit confirmation** before editing any version field.
- Routine feature PRs, bug fixes, refactors, and local commits leave all version numbers untouched unless the user explicitly approves a bump.

### 2.2 Choosing the SemVer Level (`MAJOR.MINOR.PATCH`)

While Pika is in **`0.y.z` (pre-`1.0.0`)**:

| Bump | Example | When to recommend |
| --- | --- | --- |
| **`PATCH`** (`0.y.Z`) | `0.1.0` → `0.1.1` | Bug fixes, security fixes, UI/UX polish, refactors, perf improvements, and internal changes with no new protocol/API capabilities. |
| **`MINOR`** (`0.Y.0`) | `0.1.0` → `0.2.0` | New user-facing features, new additive HTTP/WS/RPC endpoints or capability flags, additive SQLite tables/columns, or pre-1.0 contract expansions. |
| **`MAJOR`** (`1.0.0`) | `0.x.y` → `1.0.0` | Explicit decision by the user to cut the first stable release. |

Once Pika reaches **`1.0.0+`**, follow strict **SemVer 2.0.0**:

| Bump | Example | When to recommend |
| --- | --- | --- |
| **`PATCH`** (`X.Y.Z`) | `1.0.0` → `1.0.1` | Backward-compatible bug fixes, security fixes, and internal improvements. |
| **`MINOR`** (`X.Y.0`) | `1.0.1` → `1.1.0` | Backward-compatible new features, additive endpoints/fields, and new capabilities. |
| **`MAJOR`** (`X.0.0`) | `1.4.2` → `2.0.0` | Breaking contract removals (Contract phase), dropping a legacy `PROTOCOL_VERSIONS` entry, incompatible storage format removal, or raising the minimum supported node/desktop/server compatibility floor. |

### 2.3 Version Files Inventory

By default, Pika bumps **in lockstep** across the monorepo so Server, Web, Desktop, Protocol, Agent Modules, and `pika-node` share one clear release version (unless the user explicitly asks for a targeted single-component bump).

When the user approves a version bump, update **all** applicable sources of truth:

- **Rust workspace & Cloudflare Worker**
  - `crates/pika-core/Cargo.toml`
  - `crates/pika-backend/Cargo.toml`
  - `crates/pika-server/Cargo.toml` (exposed via `/api/health` `version`)
  - `crates/pika-rtc-helper/Cargo.toml`
  - `workers/pika-edge/Cargo.toml` (exposed via Edge `/api/health` `version`)
  - Refresh `Cargo.lock` and `workers/pika-edge/Cargo.lock` if Cargo updates workspace member versions.
- **JS/TS workspace**
  - `package.json`
  - `packages/protocol/package.json`
  - `packages/agent-modules/package.json`
  - `packages/pika-node/package.json`
  - `packages/pika-node/src/paths.ts` — update `VERSION` **and** strictly increment `BUILD_NUMBER` (`+1`) whenever cutting a new `pika-node` release so monotonic anti-rollback verification passes.
  - `apps/web/package.json`
  - `apps/desktop/package.json` (used by `electron-builder` bundle metadata)
  - `e2e/package.json`
- **Protocol wire version (separate lifecycle)**
  - `packages/protocol/src/protocol.ts` (`PROTOCOL_VERSIONS`): **do NOT bump** during routine SemVer releases; only update on explicit breaking framing/handshake changes.

### 2.4 Release Bump Verification Checklist

After applying a user-approved version bump:

1. Check tests or fixtures that assert exact version strings (for example `packages/pika-node/tests/link.e2e.test.ts` checking `hello.version`).
2. Run the full verification gates:
   - `pnpm run lint && pnpm run typecheck && pnpm test`
   - `pnpm run rust:test && pnpm run rust:clippy`
   - `pnpm run worker:test && pnpm run worker:check && pnpm run worker:clippy`
3. Commit with a conventional release message, e.g. `chore(release): bump version to X.Y.Z` (never `git push` or publish tags unless the user explicitly asks).

---

## 3. Quick Pre-Change Compatibility Checklist for Agents

Before modifying any HTTP route, WS frame, E2E RPC, SQLite schema, R2 object format, or `$PIKA_NODE_HOME` file, verify:

- [ ] **Old Node + New Server:** Does an un-upgraded `pika-node` still connect, stay online, and run agents cleanly without `4400` disconnects?
- [ ] **New Desktop / Web + Old Server:** Does the UI degrade gracefully if a new endpoint returns `404` or a new field is absent?
- [ ] **Old Desktop / Web + New Server:** Are all existing response fields, types, and routes preserved?
- [ ] **Rolling Deploy Overlap:** Can old and new `PikaDO` / `pika-edge` isolates safely read the same SQLite tables and R2 objects during deploy rollover?
- [ ] **No Silent Version Bump:** Did I leave all SemVer fields and `BUILD_NUMBER` untouched unless the user explicitly approved a bump?
