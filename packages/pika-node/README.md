# pika-node

The per-machine daemon behind Pika nodes: per-root-session headless `agent-host` SDK workers (`agent.*`), Bots (`bot.*`), daemon-owned trajectory & Herder ingest (`src/ingest.ts`), shared `fff` sidecar, single multiplexed `/api/node/ws` link + Relay/board controller, cancelable provider auth (`models.*`), zero-display CDP `BrowserTab` (`browser.*`), on-demand WebRTC (`rtc.*` via `crates/pika-rtc-helper` `str0m` sidecar for low-RTT `pika-term/1` and opt-in `DesktopTab`), daemon-hosted Code Mode LSP (`lsp.*` with isolated `$PIKA_NODE_HOME/tools/lsp/` provisioning), `node.upgrade` / `node.diagnostics`, files, git checkouts, and auxiliary PTY terminals (`term.*`), reached end to end through the Pika server or over `ssh <node> pika-node attach`.

The wire contract is [`docs/specs/NODE.md`](../../docs/specs/NODE.md); [`@pika/protocol`](../protocol/) (`packages/protocol/src/protocol.ts` and `crypto.ts`) is its canonical zero-dependency copy. Zero-native-dependency setup, OS-service supervision, `node.sqlite` access, join, and idle-probe helpers are exported via `@pika/node/setup` (`src/setup.ts`) and shared with Electron Desktop.

## Install & enroll (per user)

### Recommended (Linux x64/arm64 & macOS arm64 — zero root, no git clone)

```sh
curl -fsSL https://github.com/minhuw/pika/releases/download/node-stable/install.sh | bash

# Generate a Join Ticket in Pika Desktop or Web (Settings -> Nodes -> Add Node):
pika-node join https://pika.example
pika-node service install
```

`install.sh` automatically bootstraps a private `Node.js >= 22.19` runtime under `~/.pika-node/runtime/node` if the system lacks one, verifies the Ed25519 release signature and SHA-256 checksum, installs into `~/.pika-node/runtime/current` with a stable `~/.local/bin/pika-node` wrapper, and enables idle auto-upgrade by default (pass `--auto-upgrade off` to disable).

### From source checkout (development)

```sh
scripts/install.sh                        # pnpm workspace install, native preflight, records node's real path in .node-path

# Recommended: zero-trust Join Ticket enrollment (ticket read from prompt/stdin, never argv)
bin/pika-node join https://pika.example   # paste pkt_<secret>.<adminSpkiSha256> on stdin
bin/pika-node service install             # install launchd / systemd --user / schtasks background service

# Or configure a manually minted pkn_ credential (from `pika node create <name>`):
bin/pika-node server https://pika.example # paste the pkn_ credential on stdin
bin/pika-node start
bin/pika-node identity                    # node fingerprint
```

Other operational commands:

```sh
bin/pika-node status                                  # running state, pid, version, link status
bin/pika-node clients [list|add <prefix>|remove <prefix>]
bin/pika-node config set desktop <off|view|control>   # opt-in Remote Desktop capability (default: off)
bin/pika-node config set auto-upgrade <on|off>        # idle auto-upgrade for managed runtime/current installs
bin/pika-node upgrade [--force]                       # Ed25519 + monotonic buildNumber upgrade from release origin
```

Node ≥ 22.19 runs the TypeScript directly (no build step). `$PIKA_NODE_HOME` (default `~/.pika-node`, mode `0700`) holds all state: `node.sqlite` (`0600`, WAL, `node:sqlite`, `PRAGMA user_version = 1` consolidating clients/pending, sessions/session_index, bots/automations/runs/needs, `relay_dedupe`, and `sync_state`), `config.json` (`0600`), `identity.json` (`0600`), `agent/auth.json` (`0600`), `bots/<botId>/{SOUL.md,MEMORY.md,workspace/}`, `conversations/`, `pika/` (daemon-owned ingest cursors), `tools/lsp/` (managed LSP generations, `.leases/`, `.watchdog/`), `uploads/`, and `run/` (`daemon.sock`, `daemon.pid`, `state.json`, `leases/`).

## Layout

- `src/setup.ts`: zero-native-dep `@pika/node/setup` barrel (`drain-probe.ts`, `errors.ts`, `join.ts`, `node-db.ts`, `paths.ts`, `service.ts`, `store.ts`) shared with Electron Desktop and the macOS installer.
- `src/node-db.ts`: unified `$PIKA_NODE_HOME/node.sqlite` storage engine built strictly on Node's built-in `node:sqlite` (`DatabaseSync`, WAL, `0600`, fail-closed `PRAGMA user_version > 1`).
- `src/cli.ts`: CLI commands (`start`, `stop`, `status`, `run`, `attach`, `clients`, `identity`, `server`, `join`, `service`, `upgrade`, `config`).
- `src/run.ts`: daemon supervisor process (socket, pid/state files, unified `/api/node/ws` server link + Relay/board controller, daemon-owned ingest, and bot engine).
- `src/daemon.ts`: inner protocol core, unified allowlisted client access, 8-flag `CAPABILITIES` (`"lsp"` projected on POSIX), terminals, attachments and `(writerEpoch, inSeq)` input dedupe, files, checkouts, and `agent.*` / `bot.*` / `models.*` / `browser.*` / `rtc.*` / `lsp.*` dispatch.
- `src/lsp.ts`, `src/lsp-installer.ts`, `src/lsp-catalog.ts`, `src/lsp-framing.ts`, `src/lsp-projection.ts`, & `src/lsp-watchdog.mjs`: pooled daemon-hosted LSP manager (`LspManager`, serialized `docLane`, `8 MiB` `diagPool`, `-pgid` group-RSS watchdog, direct detached spawn + `fd 3` watchdog) and isolated `$PIKA_NODE_HOME/tools/lsp/` installer (`LspInstaller`, durable host-boot `.leases/v1-*`, interruption-closed `.promote.json` recovery).
- `src/agent.ts`, `src/agent-host.ts`, & `src/agent-telemetry.ts`: per-root-session headless `AgentSession` SDK worker pool (`MAX_HOST_WORKERS = 32`, polymorphic `agent.spawn({ profile, agentId? })`, consolidated `agent.command` returning authoritative `agent`, FIFO `busy_queued` + low-RAM eviction, `15 min` idle `AgentSessionRuntime.dispose()` with `telemetry_summary_json` restore, `33 ms` delta coalescing, paged/ranged `agent.entry_read`, `host_exit` isolation, owner-first recursive delete, and direct `AgentHostContext` injection with zero `pkn_` tokens in workers).
- `src/ingest.ts`: daemon-owned JSONL trajectory & Herder ingest uploader (`POST /api/node/ingest/batch`, `PUT /api/node/ingest/stage-line`, inline `goalMd`/`planMd` up to `256 KiB` each).
- `src/bot.ts` & `src/bot-scheduler.ts`: Bot engine syncing `/api/node/sync/bots*`, materializing `SOUL.md`/`MEMORY.md`/`workspace/` alongside `node.sqlite`, running cron/interval/once/look_around/memory_upkeep schedules, webhook dispatch, and `@<slug>` chatroom triggers.
- `src/fff-host.ts`: daemon-owned shared `fff` IPC sidecar pooled per canonical `cwd`.
- `src/link.ts` & `src/relay.ts`: single unified `/api/node/ws` WebSocket (`transportVersion: 2`, client-initiated `{"type":"ping"}`, E2E `crypto.ts` channels, control-plane sync pushes, `64 KiB`-batched `agent.sync` & `session.upsert` up to `512` sessions, `node.sqlite` `relay_dedupe` ACK-after-persist, 1:1 & `@mention` wakeup, and daemon-owned `board_update` publishing).
- `src/models.ts`: cancelable `ModelRuntime.login` bridge (`models.*`) into `0600` `$PIKA_NODE_HOME/agent/auth.json`.
- `src/browser.ts`: ownership-verified loopback CDP `Page.startScreencast` (`<= 256 KiB` frames, multi-viewer non-blocking ack) and full-surface `Human Browser Lease`.
- `src/rtc.ts`: parent-channel-bound `rtc.*` manager (`0 s` revocation fence, single-fingerprint DTLS pinning, `pika-term/1`, `Human Input Lease`) supervising `crates/pika-rtc-helper`.
- `src/join.ts`, `src/service.ts`, `src/upgrade.ts`, `src/auto-upgrade.ts`, `src/drain-probe.ts`, `src/diagnostics.ts`: `pkt_` SHA-256-pinned enrollment (`POST /api/node/join`), OS service installation (`launchd`/`systemd --user` + `Linger` check/`schtasks`), Ed25519 monotonic upgrades, idle auto-upgrade scheduler (`node.upgrade_status` / `node.upgrade_config`), fail-closed idle probes, and redacted `<= 64 KiB` diagnostics.
- `src/terminal.ts` & `src/snapshot.ts`: auxiliary PTY + headless `libghostty-vt` (`@gkoreli/ghostty-vt-js` WASM) screen (sole query answerer, seq/snapshot).
- `src/socket.ts`: unix socket (`attach` and local idle-probe clients); `src/files.ts`: files (denying `$PIKA_NODE_HOME` except `uploads/`, and `~/.pi/agent`); `src/checkouts.ts` & `src/repository.ts`: checkouts, hardened `checkout.clone`/`create`, and worktrees; `src/store.ts`: `config.json` (`version: 1`), `identity.json`, and `node.sqlite`-backed allowlist (`PRAGMA data_version` live reload + `onClientsChanged`) and pending enrolments.

## Tests

`pnpm run test:node` (Vitest) and `pnpm --filter @pika/node typecheck`. Unit/lifecycle suites cover `agent-host` (`SIGKILL` `host_exit`, `33`rd worker queueing, `2 MiB` chunked `entry_read`, `33 ms` delta barrier flush), Relay v2 batching/dedupe, `dream` preemption, `models.*`, hardened `checkout.clone`, `join` SHA-256 pinning, Ed25519 monotonic `upgrade`, allowlist revocation & path-deny, `node.diagnostics` redaction, `browser.*` multi-viewer & lease isolation, and `rtc.*` `0 s` revocation fencing + `pika-term/1` dedupe. `@gkoreli/ghostty-vt-js` (`libghostty-vt` WASM) is pinned via the workspace `catalog:` so `packages/pika-node` and `apps/web` run the same VT engine version, and `tests/units.test.ts` fails if an upgrade changes which modes a snapshot restores.
