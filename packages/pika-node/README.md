# pika-node

The per-machine daemon behind Pika nodes: per-root-session headless `agent-host` SDK workers (`agent.*`), shared `fff` sidecar, multiplexed Relay v2 + `dream` scheduler, cancelable provider auth (`models.*`), zero-display CDP `BrowserTab` (`browser.*`), on-demand WebRTC (`rtc.*` via `crates/pika-rtc-helper` `str0m` sidecar for low-RTT `pika-term/1` and opt-in `DesktopTab`), `node.upgrade` / `node.diagnostics`, files, git checkouts, and auxiliary PTY terminals (`term.*`), reached end to end through the Pika server or over `ssh <node> pika-node attach`.

The wire contract is [`docs/specs/NODE.md`](../../docs/specs/NODE.md); [`@pika/protocol`](../protocol/) (`packages/protocol/src/protocol.ts` and `crypto.ts`) is its canonical zero-dependency copy (re-exported from `src/protocol.ts` and `src/crypto.ts`).

## Install & enroll (per user)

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
bin/pika-node upgrade [--force]                       # Ed25519 + monotonic buildNumber upgrade from release origin
```

Node ≥ 22.19 runs the TypeScript directly (no build step). `$PIKA_NODE_HOME` (default `~/.pika-node`, mode `0700`) holds all state (`config.json`, `identity.json`, `clients.json`, `pending.json`, `agents.json`, `agent/auth.json`, `pika/`, `uploads/`, `run/leases/`).

## Layout

- `src/cli.ts`: CLI commands (`start`, `stop`, `status`, `run`, `attach`, `clients`, `identity`, `server`, `join`, `service`, `upgrade`, `config`).
- `src/run.ts`: daemon supervisor process (socket, pid/state files, server link, Relay v2, `dream` scheduler).
- `src/daemon.ts`: inner protocol core, `role: "admin" | "member"` enforcement, terminals, attachments and `(writerEpoch, inSeq)` input dedupe, files, checkouts, and `agent.*` / `models.*` / `browser.*` / `rtc.*` dispatch.
- `src/agent.ts` & `src/agent-host.ts`: per-root-session headless `AgentSession` SDK worker pool (`MAX_HOST_WORKERS = 32`, FIFO `busy_queued` + low-RAM eviction, `15 min` idle `AgentSessionRuntime.dispose()`, `33 ms` delta coalescing, paged/ranged `agent.entry_read`, `host_exit` isolation, owner-first recursive delete).
- `src/fff-host.ts`: daemon-owned shared `fff` IPC sidecar pooled per canonical `cwd`.
- `src/relay.ts` & `src/dream.ts`: single multiplexed `/api/relay/v2/connect` connection (`64 KiB`-batched `session.upsert` up to `512` sessions, persistent ACK-after-persist dedupe, 1:1 & `@mention` wakeup) and wake-preempted `20 min` per-project `dream` timers.
- `src/models.ts`: cancelable `ModelRuntime.login` bridge (`models.*`) into `0600` `$PIKA_NODE_HOME/agent/auth.json`.
- `src/browser.ts`: ownership-verified loopback CDP `Page.startScreencast` (`<= 256 KiB` frames, multi-viewer non-blocking ack) and full-surface `Human Browser Lease`.
- `src/rtc.ts`: parent-channel-bound `rtc.*` manager (`0 s` revocation fence, single-fingerprint DTLS pinning, `pika-term/1`, `Human Input Lease`) supervising `crates/pika-rtc-helper`.
- `src/join.ts`, `src/service.ts`, `src/upgrade.ts`, `src/diagnostics.ts`: `pkt_` SHA-256-pinned enrollment, OS service installation (`launchd`/`systemd --user` + `Linger` check/`schtasks`), Ed25519 monotonic upgrades, and `admin`-redacted `<= 64 KiB` diagnostics.
- `src/terminal.ts` & `src/snapshot.ts`: auxiliary PTY + headless `@xterm/headless` screen (sole query answerer, OSC 7501, seq/snapshot).
- `src/link.ts`: `?v=2` WebSocket to the server (client-initiated `{"type":"ping"}`) and E2E `crypto.ts` channels; `src/protocol.ts` & `src/crypto.ts`: re-exports of `@pika/protocol`.
- `src/socket.ts`: unix socket (bridge and `attach` clients); `src/files.ts`: files (denying `$PIKA_NODE_HOME` except `uploads/`, and `~/.pi/agent`); `src/checkouts.ts` & `src/repository.ts`: checkouts, hardened `checkout.clone`/`create`, and worktrees; `src/store.ts`: config, identity, allowlist (`role`), pending enrolments.

## Tests

`pnpm run test:node` (Vitest) and `pnpm --filter @pika/node typecheck`. Unit/lifecycle suites cover `agent-host` (`SIGKILL` `host_exit`, `33`rd worker queueing, `2 MiB` chunked `entry_read`, `33 ms` delta barrier flush), Relay v2 batching/dedupe, `dream` preemption, `models.*`, hardened `checkout.clone`, `join` SHA-256 pinning, Ed25519 monotonic `upgrade`, `role: "member"` gates, path-deny, `node.diagnostics` redaction, `browser.*` multi-viewer & lease isolation, and `rtc.*` `0 s` revocation fencing + `pika-term/1` dedupe. `@xterm/headless` and `@xterm/addon-serialize` are pinned exactly: `apps/web` must use the same xterm version, and `tests/units.test.ts` fails if a new version changes which modes a snapshot restores.
