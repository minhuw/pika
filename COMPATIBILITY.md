# Compatibility & Versioning Guide

> Pika is in alpha and has one user, its owner: all components are released and upgraded together, forward-only, and self-hosted `pika-server` stays in step with the shared backend. This ends with the first outside user.

Pika ships four components: **Control Plane / Server** (Cloudflare Edge `workers/pika-edge` + `PikaDO` and standalone `pika-server`, sharing `crates/pika-core` and `crates/pika-backend`), **Web UI** (`apps/web`), **Desktop App** (`apps/desktop`), and **Node Daemons** (`packages/pika-node`). They are released and upgraded together: no older server, open web tab, desktop, or node is supported, and there is no way back. An old peer gets a clear "update Pika" error.

## 1. Compatibility Invariants

### 1.1 Forward-Only Changes

- A change may rename or remove a field, route, frame, table, file, or setting at once, in all places and with its callers.
- Keep `PROTOCOL_VERSION = 1` / `PROTOCOL_VERSIONS = [1]` in `packages/protocol/src/protocol.ts`; change the protocol version only together with the handshake and every peer. Gate optional platform features on capability flags (`/api/health features[]`, node `welcome.capabilities[]`), not semver parsing.
- Every peer version check must answer a mismatch with a clear "update Pika" error, never a silent hang or partial operation.

### 1.2 Deployment Windows & Tolerant Readers

- During the minutes of a deployment a request may fail and be retried. Durable work (paid, external, or visible actions) must not silently vanish or happen twice: keep idempotency keys, outboxes, and retryable errors.
- Ignore unknown optional JSON fields and WebSocket notification `type`s; never disconnect a live socket (`4400`) solely for an unrecognized notification, and answer unrecognized request RPCs with `unsupported` / `not_found` without tearing down the channel.

### 1.3 Security Boundaries

Never weaken owner vs `Bearer pkn_` vs `Bearer pko_` route isolation, `Cache-Control: no-store` on credential/vault routes, `0600` local credential permissions, or fail-closed conflict handling.

### 1.4 Storage & Deletion Safety

- Data of the last release survives the upgrade: every storage migration ships with a test that runs it on a database of that release and checks the data. Migrations are forward-only with no downgrade path.
- Nothing is deleted unverified: GC and deletion verify ownership, containment, and fresh cleanliness before removing; dirty or unknown items are kept and user data needs explicit confirmation.
- Edge/`PikaDO` and `pika-server` share `init_schema`; back up standalone SQLite before upgrading.
- `workers/pika-tail/package.json` and `workers/pika-conv/package.json` keep `@earendil-works/pi-durable`, `@earendil-works/chord`, and `@earendil-works/pi-ai` exact-pinned; every `@earendil-works/pi-durable` bump is forward-only once any `ConversationDO` opens under it. `scripts/deploy-edge.sh` keeps its floor guards: `--edge-only` leaves `workers/pika-conv` untouched; `--allow-conv-downgrade` is only a pre-migration rollback when zero `ConversationDO` instances opened under the newer version. Never run an older `deploy-edge.sh` against a migrated deployment.

### 1.5 Remote Node Upgrade

- Remote upgrade of a node must keep working (otherwise a machine has to be visited): Edge/`PikaDO` keeps relaying opaque E2E frames so an older node can receive remote "upgrade node", and sends it no control frames or provider sync until updated.
- Keep the independent signed release origin and signature verification (`packages/pika-node/src/upgrade.ts`, `apps/desktop/src/main/updater.ts`); neither `pika-node` nor Desktop may download from `PIKA_URL`.
- An upgrade commits `config.buildNumber` only after active runs drain (fail-closed idle confirmation via `@pika/node/setup` and `daemon.sock`), the archive is safely unpacked, and `upgrade-supervisor.mjs` confirms exact `version` and `buildNumber` over `daemon.sock`. On candidate exit, timeout, or mismatch, restore `runtime/previous`, clear `pending-upgrade.json`, keep the old `buildNumber`, and restart the previous daemon. Official releases publish immutable signed manifests on component-scoped stable channels; Desktop verifies Apple Team ID + bundle ID and monotonic `(version, buildNumber)`.

---

## 2. SemVer & Version Bumping Policy

### 2.1 Mandatory Agent Rule — Never Bump Silently

> **CRITICAL:** Agents MUST **NEVER** bump SemVer versions, `BUILD_NUMBER`, or `PROTOCOL_VERSION` / `PROTOCOL_VERSIONS` silently or unilaterally.

Routine PRs, fixes, refactors, and local commits record their compatibility impact and leave all version fields untouched. When preparing a release, aggregate the highest impact since the last release, ask the user whether to bump, recommend `PATCH`, `MINOR`, or `MAJOR` with a brief rationale, and wait for explicit confirmation before editing any version file.

### 2.2 Choosing the SemVer Level (`MAJOR.MINOR.PATCH`)

Classify by external contract and user-visible impact, not internal mechanics. While in **`0.y.z`**: `PATCH` for fixes, polish, refactors, perf, and internal migrations with no new capability or breaking removal; `MINOR` for new user-facing features, endpoints, capability flags, or any approved breaking change; `MAJOR` (`1.0.0`) only on explicit user decision. From **`1.0.0`**, follow strict **SemVer 2.0.0**: `PATCH` compatible fixes; `MINOR` compatible features, fields, or first `deprecated` marking; `MAJOR` breaking removals, dropping a protocol version, incompatible storage changes, or raising the minimum supported peer floor. Breaking release notes list minimum compatible versions and upgrade order.

### 2.3 Version Files, Single-Source `BUILD_NUMBER`, & Immutable Artifacts

Pika bumps **in lockstep** so Server, Web, Desktop, Protocol, Agent Modules, and `pika-node` share one release version (unless the user requests a targeted single-component bump). When the user approves a bump, run the bump tool instead of editing by hand:

```bash
pnpm run release:bump patch            # X.Y.Z -> X.Y.(Z+1), BUILD_NUMBER + 1
pnpm run release:bump minor            # X.Y.Z -> X.(Y+1).0, BUILD_NUMBER + 1
pnpm run release:bump major            # X.Y.Z -> (X+1).0.0, BUILD_NUMBER + 1
pnpm run release:bump 0.11.0 --build 14 --dry-run  # explicit SemVer/build preview, writes nothing
pnpm run release:check-versions        # read-only lockstep verification
```

`scripts/bump-version.mjs` updates every lockstep source, refuses to write when the tree is drifted or a literal is missing/duplicated, validates the planned tree in memory, and re-runs `--check` after writing. `--dry-run` prints the planned version, `BUILD_NUMBER`, and files without writing. `--build <N>` accepts only a strictly larger positive integer; an explicit SemVer target must exceed the current version. Helper files derive the version dynamically from the manifest or `paths.ts`; `packages/pika-node/src/upgrade.ts` reads `VERSION`/`BUILD_NUMBER` from `paths.ts`.

The script updates these sources of truth in lockstep:

- **Rust workspace & Cloudflare Worker:** all six Cargo.toml manifests (`edge-store`, `pika-core`, `pika-backend` — source of `/api/health` `version` — `pika-server`, `pika-rtc-helper`, `workers/pika-edge`) and workspace entries in their three Cargo.lock files (never touch external dependency versions, `pnpm-lock.yaml`, or `crates/typst-wasm/Cargo.toml`).
- **JS/TS workspace:** `package.json`, every package under `packages/*`, `apps/*`, `workers/*`, `e2e/package.json` (`packages/docs-script/package.json` allowlisted unversioned), `packages/pika-node/src/paths.ts` (`VERSION`/`BUILD_NUMBER`), `workers/pika-tail/package.json`, and `workers/pika-conv/package.json` (standalone; exact-pin `@earendil-works/pi-durable`, `@earendil-works/chord`, `@earendil-works/pi-ai`).
- **Single-source strictly monotonic `BUILD_NUMBER`:** Allocate **one** strictly monotonic positive integer `BUILD_NUMBER` per release in `packages/pika-node/src/paths.ts` and embed that exact value in the packaged runtime and signed manifest. `.github/workflows/release.yml` enforces equality with `paths.ts`, strict increase over the previous published `buildNumber`, and a signing key matching `EMBEDDED_PUBLISHER_PUBLIC_KEY_PEM`.
- **Workflow-dispatched immutable official releases (tag-last, no dev/edge deploys):** Dispatch `.github/workflows/release.yml` on `main` (`dry-run` verifies; `release` publishes) after a green `ci.yml` for the exact SHA and signed, notarized, upgrade-verified artifacts; then deploy Edge, publish GHCR images (`<x.y.z>`, `<x.y>`, `latest`, `sha-<commit>`), tag `vX.Y.Z` at `GITHUB_SHA`, publish one immutable GitHub Release, and update `node-stable` and Homebrew Cask. Dev/prerelease versions and `main` pushes never deploy or release; never overwrite published artifacts.
- **Protocol wire version (separate lifecycle):** Do NOT bump `PROTOCOL_VERSION` / `PROTOCOL_VERSIONS` during routine SemVer releases; only change it together with the handshake and every peer (§1.1).

### 2.4 Release Acceptance Criteria

After applying a user-approved version bump and building candidate release artifacts:

1. Check tests or fixtures asserting exact version strings (e.g. `packages/pika-node/tests/link.e2e.test.ts` checking `hello.version`).
2. Run the gates: `pnpm run lint && pnpm run typecheck && pnpm test`; `pnpm run rust:test && pnpm run rust:clippy`; `pnpm run worker:test && pnpm run worker:check && pnpm run worker:clippy`.
3. Run the storage migration test on a database of the last release (§1.4).
4. **Previous-node upgrade verification (mandatory for official `vX.Y.Z` releases):** upgrade from the previous published `pika-node` artifact (or on a first release the unpacked signed candidate) in a clean directory preserving its `EMBEDDED_PUBLISHER_PUBLIC_KEY_PEM` and channel contract; assert exact `version` and `buildNumber` over `$PIKA_NODE_HOME/run/daemon.sock`.
5. Commit with a conventional message, e.g. `chore(release): bump version to X.Y.Z` (never `git push` or publish tags unless the user asks).

---

## 3. Pre-Change Compatibility Checklist

Before changing any HTTP route, WS frame, E2E RPC, handshake, SQLite schema, R2 format, or `$PIKA_NODE_HOME` state:

- [ ] **Forward-only:** Updated every place and caller at once; an old peer gets a clear "update Pika" error?
- [ ] **Last-release data:** Survives, with a test on a database of that release?
- [ ] **Deployment window:** In-flight work can fail and retry without silent loss or repetition?
- [ ] **Deletion safety:** Nothing deleted unverified (ownership, containment, freshness checked)?
- [ ] **Remote node upgrade:** Still works (relay, drain, signed manifest, exact version/buildNumber, rollback)?
- [ ] **No silent bump:** SemVer, `BUILD_NUMBER`, and `PROTOCOL_VERSION` untouched unless the user approved?
