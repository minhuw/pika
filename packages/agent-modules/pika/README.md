# pika

pika captures your Pi sessions and model requests on a self-hosted [server](../../../crates/pika-server/README.md), where you can search and read them in a web UI. It is designed for one user working across several machines. The same server connection powers [relay](#relay), which lets running Pi sessions message each other, and [recall](#recall), which lets the agent search past sessions and Herder runs, and [memory](#memory), which lets the agent keep durable notes for you and each project and consolidates them in background [dreams](#dreaming).

> [!WARNING]
> Trajectories contain everything the model saw: file contents, command output, and any secret that a tool printed. Send them only to a server you control, over a network you trust or through TLS.

## What pika records

- **Sessions.** Every line of the Pi session file, verbatim, including compactions, branches, and custom entries. With them, the session's working directory, its git repository's name, and the repository's web URL with any credentials removed (see [Projects and repositories](#projects-and-repositories)).
- **Model requests.** For each model call, the `before_provider_request` payload after every other extension has changed it, which is the body the provider received. Providers that expose no payload (for example custom `streamSimple` implementations) are recorded as `fidelity: "context"` with the full Pi context, system messages included. Each request is linked to its assistant message by timestamp and response id. Its `timing` holds when the payload was sent (`sentAt`, at `before_provider_request`), when the provider's response headers came back (`responseAt`, at `after_provider_response`), and when the first text, thinking, or tool-call token arrived (`firstTokenAt`, with its kind in `firstToken`), each in Unix epoch milliseconds and only when the transport reported that stage.
- **Child sessions.** Subagents (top-level, nested, and workflow children) and Herder step sessions, through the [child-session hook](#child-session-hook). Each is uploaded as its own session and linked to its parent session, tool call, agent, workflow, or Herder run and step.
- **Herder runs.** Each run's journal, and its `goal.md` and `plan.md` whenever their content changes and again after a switch to another server.

pika does not collect transport request headers or read Pi's auth and settings files for capture. It records session files, Herder run files, and the payload and context Pi hands to extensions. **Credentials that appear in this content are uploaded too**, including secrets printed by tools.

## Install

pika is included in `@pika/agent-modules` and listed strictly last in `packages/agent-modules/manifest.ts` (`AGENT_RUNTIME_MODULES`, `AGENT_CONVERSATION_MODULES`, `AGENT_BOT_MODULES`), so its `before_provider_request` handler sees the payload after every other module has changed it. Capture starts automatically once `pika-node` is enrolled against a pika server. Relay, recall, and memory are included; they share the same node connection.

1. Run the server (`crates/pika-server` or `workers/pika-edge`). See the [server README](../../../crates/pika-server/README.md) for building, Docker, and reverse-proxy setup.
2. Enroll the machine with `pika-node join <url>` (using a Join Ticket from **Settings → Nodes**, or `pika node create <name>` + `pika-node server <url>`).
3. Inside any managed session, run `/pika` to check upload status or `/pika project` to configure repository project identity.

## Configuration

### Host-managed configuration (`pika-node`)

`packages/agent-modules/pika/` is host-configured exclusively via `Symbol.for("pi-pika.host-config")` (`RuntimeHostConfig`), injected by `pika-node` over Node IPC into each `agent-host` worker from `$PIKA_NODE_HOME/config.json`. Standalone `pika.json`, `/pika login`, `/pika logout`, and `PIKA_URL` / `PIKA_TOKEN` overrides were removed in `v0.3.0`.

| Field (`RuntimeHostConfig`) | Default | Meaning |
| --- | --- | --- |
| `url` | none | Server URL from `$PIKA_NODE_HOME/config.json`, including any base path (`https://pika.example.com` or `https://homelab.example/pika`). |
| `token` | none | Unified `pkn_` node credential from `pika-node join` or `pika node create`. |
| `nodeHome` | `$PIKA_NODE_HOME` | Root directory for per-stream cursors (`$PIKA_NODE_HOME/pika/`). |
| `exclude` | `[]` | Working directories pika skips (below). |
| `memory` | `{ autoDream: true, dreamIdleMinutes: 20 }` | Optional dream trigger settings (`autoDream`, `dreamIdleMinutes`, `dreamModel`). |
| `relay` | `{ sideAnswers: true, sideAnswerSeconds: 60 }` | Optional relay side-answer settings. |
| `disabled` | `false` | Turns pika off when `true`. |

Set `PIKA_DISABLED=1` in the environment to disable pika uploads unconditionally.

### Exclude list

Each `exclude` entry is matched against the session's working directory:

- A plain path excludes that directory and everything below it: `"/home/me/work/client"` excludes `/home/me/work/client` and `/home/me/work/client/api`, but not `/home/me/work/client2`.
- A pattern with `*`, `**`, or `?` excludes a cwd when the pattern matches the cwd or one of its ancestors. `*` and `?` stay within one path segment, and `**` crosses segments: `"/home/me/scratch/*"` excludes every directory under `/home/me/scratch`, and `"**/secret-*"` excludes any directory below one whose name starts with `secret-`.
- `~` and `~/…` expand to the home directory, and absolute patterns are used as written.
- Relative patterns, plain or glob, resolve against the directory pi was started in: started in `/home/me`, `"scratch/*"` means `/home/me/scratch/*`. Patterns that start with `**` are the exception and match at any depth. Prefer absolute or `~/` patterns, since pi's start directory changes.

An excluded session's child sessions and Herder runs are skipped too, wherever they run. A child counts as the session's child when its `parentSession` header names the session file, or when its `pi-extensions.session-link` entry names the session id or file. A Herder run is also skipped when its run directory is excluded.

## Behaviour

### Which sessions are uploaded

pika uploads sessions that start or resume while it is enabled. It does not scan older sessions for backfill. A resumed session continues from its last acknowledged byte, or from its first line if pika has not seen it before. Entries usually reach the server within a second of being written. Sessions without a session file (`--no-session`) are not captured.

If pika is loaded twice in one session, for example from the package and again through the hook, only the last-loaded copy captures.

### Projects and repositories

Each session is filed under a project: the name of the git repository holding its working directory, wherever Pi runs in it. pika asks git for the repository's common directory (`git rev-parse --git-common-dir`); for a `.git` directory the name is the folder holding it, the main checkout's folder, so a session in a subdirectory, in a linked `git worktree`, in a Herder step's worktree, or in a Subagents `isolation: "worktree"` child is filed under the same name as one at the repository's root. A bare repository is named after its directory without one trailing `.git`, a submodule after its directory under `.git/modules`. Both `/` and `\` separate folders. A name that is blank, `.` or `..`, holds a control character or path separator, or exceeds 255 bytes is no name; [`project-names.json`](../../../docs/specs/project-names.json) lists the cases, which Herder's `repo` shares. git older than 2.31, which lacks `--path-format=absolute`, is asked again without it, within the same 2 s. Outside git, or when git is missing or does not answer within 2 s, the server keeps the basename of the working directory.

pika also uploads the repository's web URL, which the web UI links to from the session page. It comes from the `origin` remote, or the only remote when there is no `origin`, after git's `url.<base>.insteadOf` rewriting: scp-like `git@host:path`, `ssh://`, and `git://` URLs become `https://host/path` without the port, and `https://` and `http://` URLs keep their scheme and port. Credentials (a user, password, or token before the `@`), query, fragment, a trailing `/`, and `.git` are removed. Local paths, `file://` URLs, hosts other than plain names or IPv4 addresses, and URLs with whitespace or control characters give no URL.

git runs once per working directory and process, without prompts and without the `GIT_*` environment, so `GIT_DIR` cannot point it at another repository; when it does not answer within 2 s, the next lookup asks it again. The session's stream opens once git answered, so its first upload already carries both fields; lines written meanwhile are uploaded from the session file. Both travel in the session stream's `meta` as `project` and `repository`. The [exclude list](#exclude-list) still applies to the working directory.

#### Choosing a repository's identity

The rule above leaves some repositories to guesswork: one with several remotes and none named `origin`, where adding a remote would change its URL, and one with no remote that has a web URL, which the server files under its folder name on this device, so two such repositories with the same folder name share a project. For those, pika asks once and saves the answer in the main checkout's `.pi/pika/project.json`; `.pi/pika/` has its own `.gitignore` of `*`, so git ignores it, and each clone keeps its own answer. Linked worktrees, Herder steps, and Subagents worktree children read the main checkout's file. A bare repository or a submodule has no main checkout and is never asked.

```json
{ "remote": "upstream" }
{ "remote": null, "project": "tool" }
```

- `remote` names the remote whose URL identifies the repository, instead of `origin` or the only remote. `null` gives it no URL, so it is `project` on this device whatever remotes are added later. Without the field, the rule above picks the remote.
- `project` is the name pika files the repository under, instead of its main checkout's folder. Herder's `herder:run` `repo` uses it too, so `recall_herder` finds the runs under the same project. [`project-config.json`](../../../docs/specs/project-config.json) lists the cases both read.

A top-level TUI session that pika uploads asks when it starts in such a repository with no `project.json`, or when the saved remote is gone or has no web URL: a list of the remotes with web URLs and "None of these: give the project a name", or, without such remotes, a name with the folder's name prefilled (Enter keeps it). Picking a remote keeps a saved name; giving a name pins the repository to no remote. The question opens once git answered, without holding up the session, and once per repository at a time in a pi process. Dismissing it writes nothing: the rule's identity applies, and pika asks again in the next pi process. RPC, print, and JSON sessions, child sessions, and sessions pika does not upload never ask. `/pika project` shows how pika files the current repository and, with a UI, asks again, also when nothing is open.

An answer applies at once: the session's next upload carries the new `project` and `repository`, and memory tools and dreams use them. A memory index the session already pinned stays until a new session. pika reads `project.json` at every lookup, so an answer given in one pi process applies in the others too, and hand edits apply at once; an invalid field is ignored. Sessions already uploaded and notes already saved stay under the identity they had: nothing moves to the new one. Before you give a name, make sure no other repository on this device uses it, as pika cannot check.

### Delivery and stream cursors

pika never blocks or fails a turn. Its handlers only enqueue work, and errors are recorded for `/pika`. Uploads run in the background as gzip batches under 8 MiB (uncompressed); oversized single session lines (up to 32 MiB) stream via `PUT /api/ingest/v1/stage-line`. Inline timing and context snapshots are attached unconditionally (legacy request/blob disk spooling was removed in `v0.3.0`).

Network errors, timeouts (30 s per batch), and error answers other than 401, 409, and 413 are retried with exponential backoff from 0.5 s up to 60 s. A 401 stops uploading until a new session starts with updated node credentials. When the last session shuts down, pika flushes for at most 2 s, and whatever remains is resumed from the saved stream cursor on the next start.

State lives in `$PIKA_NODE_HOME/pika/`:

| Path | Contents |
| --- | --- |
| `streams/` | One cursor per open stream: the byte length the server has acknowledged, written atomically. Session lines are read again from the session file itself, so the file is the queue. |
| `streams/done/` | Cursors of fully uploaded, closed streams. |

After a crash or a lost connection nothing is lost and nothing is duplicated on the server. On the next start, pika resumes every open stream from its cursor; if the server reports a gap below pika's cursor (for example after restoring an older backup), pika rewinds the stream and resends from the server's length. If the server's copy of a stream differs from the local file, the stream stops with a conflict and `/pika` shows it.

### `/pika`

`/pika` (or `/pika status`) shows:

- whether pika is enabled, or why not;
- the server URL;
- whether the current session is captured, or why not (excluded, no session file);
- queued bytes;
- the last successful upload and the last error;
- any stream that stopped on a conflict or an oversized line, or uploads stopped by a 401.

`/pika project` shows or updates repository project identity (see [Choosing a repository's identity](#choosing-a-repositorys-identity)).

### Child-session hook

Extensions never import each other. pika exposes itself to child-session creators through a process-wide registry:

```ts
const hooks: Set<{ name: string; extensionFactory: (pi: ExtensionAPI) => void }> =
	(globalThis as any)[Symbol.for("pi-extensions.child-session-hooks")] ??= new Set();
```

- Whoever needs the `Set` first creates it. pika adds one hook named `"pika"` when it starts capturing and removes it when the last captured session shuts down, or at `/pika logout`.
- An extension that creates child `AgentSession`s (Subagents and Herder in this collection) appends every registered hook's `extensionFactory`, last, to the child's `extensionFactories`, even when the child loads no other extensions.
- While a hook is registered, Subagents persists every child as a Pi session file in its configured session directory, including nested and `persist_session: false` children. Herder always persists step sessions in `<runDir>/sessions/`.

Before the child's first prompt, the creator appends a link entry to the child session:

```json
{"type":"custom","customType":"pi-extensions.session-link","data":{
  "kind":"subagent | herder-step",
  "parentSessionId":"…?","parentSessionFile":"…?","parentToolCallId":"…?",
  "agentId":"…?","parentAgentId":"…?","workflowId":"…?","agentType":"…?","description":"…?",
  "herder":{"runId":"…","stepKey":"…","stepId":"…","task":"…?","role":"…","attempt":1,"launch":1,"repo":"…?"}
}}
```

Every field except `kind` is optional, and `herder` is present only for Herder steps. The server links the child to its parent from this entry and falls back to the session header's `parentSession`. Another extension that creates child sessions can follow the same contract to have them captured and linked.

### Credentials registry

pika publishes its active server credentials for [relay](#relay), [recall](#recall), and [memory](#memory) through a process-global registry, so module copies loaded for other cwds share them:

```ts
const registry: {
	current: { url: string; token: string; isExcluded(cwd: string): boolean } | undefined;
	listeners: Set<() => void>;
	repository?: (cwd: string) => Promise<{ project?: string; repository?: string }>;
} = (globalThis as any)[Symbol.for("pi-extensions.pika.credentials")] ??= { current: undefined, listeners: new Set() };
```

- `current` is set while pika is enabled with a URL and token, and `undefined` when it is disabled (including `PIKA_DISABLED=1`), logged out, or unconfigured. `isExcluded` applies the [exclude list](#exclude-list).
- pika reads the configuration at each session start, `/pika login`, and `/pika logout`, and calls every listener after each change, including a login that switches servers. A configuration that reads the same is no change.
- `repository(cwd)` resolves the git repository of `cwd` as pika files sessions (see [Projects and repositories](#projects-and-repositories)): `project` is its name and `repository` its web URL without credentials, both absent outside git. It is cached per cwd once git answered, never rejects, and settles within a few seconds. pika sets it whether or not it is logged in; older pika versions lack it, so callers fall back to the basename of `cwd`. relay names its sessions' project with it, and recall resolves `scope: "project"` with it.
- Either side may create the registry first.

### Herder runs

Herder emits `herder:run` on `pi.events` with `{ runId, runDir, journalPath, goalPath, planPath, repo, title }` when a run starts or resumes and after journal appends. pika tails `journalPath` as stream `herder:<runId>` and uploads `goal.md` and `plan.md` as documents whenever their sha256 changes. The uploaded versions are recorded with the server URL, like the acknowledged hashes, so after `/pika login` switches to another server the new server gets each run's goal and plan again without waiting for them to change. Versions recorded by pika 0.1, without a URL, count as the server's that the acknowledged hashes were recorded for. Only runs started from a captured session are uploaded.

### Command usage entries

Each time the user runs an extension command, prompt template, or skill, the session gets a `pi-extensions.command` custom entry (never sent to the model), uploaded like every other entry:

```ts
pi.appendEntry("pi-extensions.command", { command, kind, extension });
```

- `command` is the name without its leading slash; for a skill, the name without `skill:`.
- `kind` is `"extension"`, `"template"`, or `"skill"`.
- `extension` is the `extensions/<dir>` directory that ships it, omitted when unknown.

Extension commands write their own entry as the first statement of their handler; pika's `/pika`, `/relay`, and `/memory` do. pika's `input` handler (`usage.ts`) records templates and skills: typed or RPC input (not input an extension sent) that starts with `/skill:<name>` or `/<name>`, where `pi.getCommands()` lists `skill:<name>` as a skill or `<name>` as a prompt template. `extension` comes from the command's `sourceInfo.path` when it contains `/extensions/<dir>/`. Since pika loads last, it sees input after other extensions' `input` transforms; it never changes or blocks input.

## Relay

relay lets running Pi sessions send text messages to each other across your machines through the pika server. Connected sessions appear on the server's **Active sessions** page, where you can also send them messages.

Codex desktop threads can join through the Pika Relay for Codex plugin; they appear as sessions named `codex-…` and use the same tools.

The server is the only route between sessions, including two sessions on the same machine. The wire contract is [`docs/specs/RELAY.md`](../../../docs/specs/RELAY.md).

### Requirements

- pika logged in with `/pika login`. relay uses pika's server URL and device token; there is no separate key or login. It reads them from the [credentials registry](#credentials-registry), so it follows `/pika login` and `/pika logout` at once.
- A pika server 0.3.0 or newer with relay on (the default). With an older server, or one started with `PIKA_RELAY=off`, sessions stay offline and pi says so once per process.
- Node's built-in `WebSocket` with custom headers, which Node 22.19 and newer provide.

### Open by default

relay connects every eligible session as soon as pika is logged in. A session connects when all of these hold:

- `PI_RELAY_DISABLED` is not `1`;
- pika has credentials and its `exclude` list does not cover the session's working directory;
- pi runs in the TUI or in RPC mode (not `-p` print or JSON mode);
- the session is a top-level session, not a Subagents child or Herder step;
- you have not run `/relay off` in it;
- the server's `/api/health` lists the `relay` feature.

One WebSocket per online session opens after the session starts; `/new`, `/resume`, and forks move the connection to the new session, `/reload` reconnects it, and quitting closes it. When pi asks to switch or fork, the outgoing session closes its connection without reconnecting, so the server keeps its messages queued and drops them after 5 minutes as usual; nothing is held in pi. If the replacement does not happen after all (another extension cancelled it, or it failed, as a `/clone` of a session without a reply yet or a `/resume` of a session whose working directory is gone can), the session reconnects at your next prompt, at `/relay`, or after 10 s, whichever comes first, and the server pushes again whatever has not expired. Lost connections are retried after 1 s, 2 s, 4 s, and so on up to 30 s, with jitter. A revoked token (close code 4401), a session owned by another device (4403) or already online from another device (4409), another pi process that opened the same session and took it over (4410), or relay turned off on the server (4503) stops the retries until pika's credentials change or you run `/relay on`; `/relay` says which. After a takeover, `/relay on` takes the session back, and the other process stops in turn.

#### Child sessions and the persistence side effect

Subagents children and Herder steps never connect. To recognize them, relay registers a hook that Subagents and Herder load into every child session. A registered child-session hook makes Subagents keep every child session on disk, including nested children and agents with `persist_session: false`, so relay registers it only while at least one session in the process could connect: pika has credentials, its `exclude` list does not cover the session, the session runs in the TUI or RPC mode, and it is not `/relay off`. `/relay off`, `/relay on`, pika's credentials changing, and sessions starting, being replaced, or quitting re-evaluate it. pika's upload registers a hook of its own while it uploads, with the same effect; it adds only the upload to a child session, never relay, recall, or memory.

### Turning it off

- For every session of a pi process: start pi with `PI_RELAY_DISABLED=1`.
- For one session: `/relay off` (until `/relay on`, or the end of the session).
- For the whole server: start the pika server with `PIKA_RELAY=off`.

### Receiving messages

A message from another session or from the web UI is added to the session as a `relay-message` and shown with its sender:

- when the session is idle, it starts a turn;
- when the session is busy, it is steered into the current turn, before the model's next call, if the sender marked it urgent or the session is talking with the sender; otherwise it is queued after the current turn.

The session is talking with a session, or with a room for messages posted there, for 30 minutes after it last sent there or its model last read a message from there. Without this, two busy sessions that write to each other each miss the other's message until their turns end, and their messages cross. A message never overtakes an earlier one from the same sender or room that is queued after the turn, unless it is urgent.

The model reads who sent it, the message id, and, for another session, that it did not come from you and how to answer with `relay_send`.

A message from another session that starts a turn, or waits for the end of one, reaches the model right after an answer you have not replied to, where your reply would be. The model would take that answer for read and end the new turn with a summary of it, and a question you never saw would scroll away above the relay exchange. Such a message, and the expiry notice of an idle session, therefore also tells the model that you have not written since its last answer: it must not take it as read, and repeats in full whatever in it you still need (a question, a decision, a result) before it says what changed. A steered message comes before the turn's answer and says nothing of this, and neither does a message you sent from the web UI, nor a room message to a member that reports to the room's [representative](#representatives), since you do not read that session. The transcript does not show this sentence.

Each message is handed to pi, then recorded as a `relay-received` entry with its text, and then acknowledged to the server. A message pi refused at once (its `sendMessage` threw) is neither recorded nor acknowledged, so the server pushes it again after a reconnect and it is delivered then. A message that arrives while pi compacts the session or summarizes a branch is not acknowledged either, because pi would start a turn next to the compaction; once that ends, relay reconnects and the server pushes the message again. A message the server pushes again after it was delivered, after a reconnect or `/resume`, is acknowledged without being delivered twice.

A message that arrives while the session is busy waits in pi's follow-up or steer queue. Pressing Esc, or RPC `clear_queue`, clears those queues and restores only plain user messages to the editor: a queued relay message is then dropped from the model's context. Its text stays in the transcript in the `relay-received` entry.

Every field of a message comes from another device or the web UI. Terminal escape sequences and control characters other than newline and tab are stripped before a message is shown, and the sender's name, title, device, and project are put on one line without double quotes, zero-width characters, or bidirectional controls, in the text the model reads and in the sender line pi shows, so a crafted name cannot forge a second message header or disguise itself.

### Side answers

A busy session reads a queued message only when its turn ends, and a steered one only after its running tool calls, which can take an hour while the sender waits. So when another session's message stays unread for `relay.sideAnswerSeconds` (60 s) in a busy session, relay asks the session's model about it in one request beside the turn:

- The request repeats the turn's last model request (prompt, tools, and messages), adds the assistant messages and tool results since, a placeholder result for each tool call still running, and the message. It uses the session's model and thinking level, so it reads that request's cached prefix. Its tool calls are never run.
- The model answers from the conversation, says `DEFER` when the answer needs an action, a decision, you, or facts the conversation lacks, or `NO_REPLY` when the message needs no answer.
- An answer goes to the sender as a reply starting with `[side answer]`. A deferral, a failure, or a request that takes over 2 minutes sends a `[busy notice]` instead: how long the turn has run, which tool is running and for how long, and when the message will be read.
- The turn gets the question and the answer steered in before the message itself, so it corrects a wrong answer instead of answering again.

One side request runs at a time. It is dropped when the model reads the message first, at Esc, and when the session settles. A message from the web UI, a side answer, and a busy notice never get one, so two busy sessions cannot side-answer each other. Side requests are not captured as model requests of the session. `/relay side off` turns them off for the session.

### Chatrooms

A chatroom is a named group of sessions. Only you add a session to one: `/relay join <room> [topic]` (which creates the room if needed), `/relay represent <room>`, or the web UI; `/relay leave <room>` or the web UI removes it. The model cannot join, leave, or create rooms. A post needs an existing room (else `unknown_room`) and a member sender (else `not_member`), and a mention reaches only the room's members (`all` mentions every member): it never adds a session.

The footer's `relay-rooms` status lists this session's joined rooms in sorted order, such as `#dev #ops`, whether or not they have a representative. It clears when the session has no joined rooms or shuts down; footer extensions show it alongside the representative status.

### Swarm boards

A coordinator session that runs a swarm publishes its kanban board in process on `globalThis[Symbol.for("pi-extensions.swarm-boards")]` (`board.ts`; pika creates the registry with `??=` when it loads first). pika uploads the board of each top-level session it captures (TUI or RPC mode, no parent session) to `PUT /api/relay/v1/boards/<sessionId>` with the device token: the full snapshot, at most one request per board per second, always the latest one, and the last one again when the session ends (waiting at most 2 s). The web UI's chatroom view shows the boards of the room's members. A failed upload is recorded once as `/pika`'s last error: a network error, 429, or 5xx retries after 5 s, doubling up to 60 s; a refusal (400, 401, 403, 404, 413) stops that board's uploads until the login changes. Contract: "Boards" in [RELAY.md](../../../docs/specs/RELAY.md).

### Representatives

A chatroom can have one representative: a member session that talks to you for the room. The other members take it that you do not read them and report to it in the room; it passes on to you what they need you to know or decide, and sends your answers back.

- `/relay represent <room>` makes this session the room's representative, joining the room if needed and replacing any earlier representative. It needs [swarm mode](../orchestration/README.md), so the session stays free to answer: without it, relay refuses with "Turn on /swarm first: a representative must stay responsive." relay reads the mode from the session modes registry (`Symbol.for("pi-extensions.session-modes")`), which swarm mode publishes. `/relay represent off <room>` stops representing one room, and `/relay represent off` every room this session represents; leaving a room also ends it.
- When swarm mode goes off in a representative, relay stops representing every room within half a second and tells you. Swarm mode leaves the registry at every shutdown, `/reload`'s too, and that is not turning it off: a session that quits or reloads stays the representative. Once it connects again and lists its rooms, it checks the mode and stops if swarm mode is off; so does a session the server names representative without it.
- Each member learns its rooms' representatives when it connects and whenever one changes: the server pushes a `room` frame to every online member, and relay lists the rooms again (`GET /api/relay/v1/rooms`, whose rooms carry `representative`).
- The model learns its role in each room from a hidden message at the start of a run. The representative is told to pass the members' results, questions, and decisions on to you, merged and without repeats, and to send your answers back to the members concerned. Another member is told that you do not read it and which session represents you, to post what you need to know or decide in the room, mentioning the representative, to end its turns with a one-line status, and to answer you if you write to it directly. The message is sent once when the role changes, and again only when the model can no longer see it: after a compaction drops it, or on a `/tree` branch without it. When a role ends, a one-line "You no longer …" message is sent once. A message for one room stays under 400 bytes.
- The footer's `representative` status shows `📣 rep #room` in the representative and `→ rep <name or id> #room` in the other members. `/relay` lists the rooms this session represents and who represents its other rooms.

### In the transcript

Relay messages are written for the model, which reads each one in full. The transcript shows each as one line:

- a received message: `✉ relay ← Builder on laptop · api #auth-sync urgent reply to msg-3 · 1.2k chars`, with the room, `urgent`, and `reply to` only when they apply;
- a `relay_send`, or a `relay_room` send: `✉ relay → <session id or #room> · 340 chars`, then one line for the outcome, such as `delivered to Builder on laptop · api · msg-4`, `queued for …, not delivered yet`, `posted to #auth-sync · notified Docs` (with `· not members: …` for mentions that matched no member), or the first line of the error;
- other `relay_room` calls: `✉ relay room history #auth-sync` and `#auth-sync · 12 messages`, or the first line of the result;
- a [side answer](#side-answers) the turn reads: `✉ relay side answer → pi session … · 210 chars`.

Sizes count characters: `42 chars` below 1000, `1.2k chars` below 10 000, then `12k chars`. Expanding tool output (Ctrl+O) shows the text under the line and the full tool results. `relay_list` and `relay_status` keep pi's default rendering. [`/relay log`](#command) lists every relay message of the branch and opens each one in full.

Every message the server accepted, from `relay_send`, `relay_room`, or `/relay send`, is recorded as a `relay-sent` entry with its id, target (`to` and a `label`, or `room`), mentions, text, reply-to, urgency, status when it was accepted (`delivered` or `queued`), and time. A send that was rejected, failed, or never answered records nothing. Like `relay-received`, `relay-sent` entries never reach the model. Sessions recorded before this entry existed list only their received messages.

### Device names

A device has an id, which never changes, and a name, which you choose when you pair it and can change on the server's Devices page. relay shows the name wherever it shows a device: in `relay_list` and `/relay`, in the sender line of a message and the header the model reads, and in delivery notices. A pika server older than 0.4 sends no names; relay then shows the device id, which for devices paired before 0.4 is the name they were paired with. Names need not be unique; addressing, ownership, and revocation use the id.

### Tools

Top-level sessions in the TUI or RPC mode get four tools; print and JSON sessions, including every Subagents and Herder child, never do:

- **`relay_list`** `{ device?, project?, query? }` lists the other online sessions: id, device, project, name or title, idle or busy, model, and how long each has been online. `device` matches a device's name or its id, ignoring case. A session's project is the name of its git repository as pika files it (the main checkout's folder, also from a subdirectory or a linked worktree), else the basename of its working directory; relay asks pika's registry for it, and uses the basename with a pika version that cannot answer.
- **`relay_send`** `{ to?, room?, mentions?, text, urgent?, replyTo? }` sends a message to the session `to` names and reports `delivered` (the target session accepted it) or `queued` (it is offline or busy accepting it). A message not delivered within 5 minutes is dropped, and the sender's session gets a `relay-notice` that starts a turn. Delivered means received, not read or answered; answers arrive later as messages. With `room` (or `to: "#room"`), it posts to that chatroom instead, if this session is a [member](#chatrooms): every member can read it in the room's history, and only the members it @mentions (in `mentions`, or as `@name` or `@sessionId` in the text; `all` mentions everyone) get it as a message that starts a turn. The result names the mentions that matched no member. A post to an unknown room or a room this session is not in is refused, with a text that tells the model only you can add it. When a message from the target session or room has reached this session but the model has not read it yet, `relay_send` refuses once to send, and says whether that message follows right away or after the current turn; `relay_room` send does the same, and `/relay send` never refuses.
- **`relay_status`** `{ id? }` shows the state of messages this session sent in this process: `queued`, `delivered`, `expired`, `rejected`, `failed` (it never left the session), or `unknown` (the server never answered: a timeout, a dropped connection, or a cancelled tool call, so it may or may not have been accepted).
- **`relay_room`** `{ action, room?, text?, mentions?, urgent?, replyTo?, limit?, after? }` reads and posts in chatrooms, and has no join or leave: `list` shows the active rooms and their members, `history` reads a room's recent messages (50 unless `limit` says otherwise, only those after the sequence number `after`), including those that did not mention this session, and `send` posts `text` as `relay_send` with `room` does.

### Command

- `/relay` (or `/relay status`) shows the connection state, or why the session is offline, the server URL, this session's id, the rooms it [represents](#representatives) and who represents its other rooms, and the other online sessions.
- `/relay send <sessionId> <text>` sends a message as you.
- `/relay rooms` lists the active chatrooms; `/relay join <room> [topic]` and `/relay leave <room>` join or leave one ([Chatrooms](#chatrooms)).
- `/relay represent <room>` and `/relay represent off [<room>]` start or stop representing you in a room ([Representatives](#representatives)).
- `/relay log` opens the relay messages of the current branch over the transcript, oldest first with the newest selected: received (`←`) and sent (`→`), with the local time, the other side, the room, the size, and for a sent message its latest status this pi process knows. ↑ and ↓, Page Up and Page Down, Home and End move; Enter opens a message with its id, time, room, mentions, reply-to, urgency, and status, and its whole text, which the same keys scroll; Esc or q goes back, then closes the list. It reads the `relay-received` and `relay-sent` entries, so it works offline and after `/resume`, and only in the TUI.
- `/relay side` shows whether [side answers](#side-answers) are on; `/relay side on` and `/relay side off` override `relay.sideAnswers` for this session.
- `/relay off` and `/relay on` disconnect or reconnect this session.

### Safety

- **Any device token can message every online session.** A machine you paired with pika can start turns in all your connected sessions, on every machine. Revoke devices you no longer use on the server's Devices page; revoking one closes its relay connections at once.
- **Hop counts.** Every message carries an informational hop count. A turn you start resets it; a turn started by a relay message continues from that message's count, and each `relay_send` adds one. The server does not limit relay chains by hops; the per-session and per-device send rate limits still apply.
- Messages pass through the server as plain text and are held in memory only until they are delivered or expire. The session transcripts that pika uploads are the permanent record.
- Messages from other sessions are marked as not coming from you, but a model may still act on them. Treat every connected session as able to ask any other for work.

## Recall

recall lets the agent search and read the sessions and Herder runs pika has uploaded from every machine and project. It can look up earlier decisions, solutions to past errors, and the steps and outcome of a Herder run. Use [`/continue-session <session ID> [instructions]`](../continue-session/README.md) to read a recorded session and continue its work in the current session.

It reads through the server's agent read API (`{base}/api/agent/v1/`, "Agent read API" in [`docs/specs/SPEC.md`](../../../docs/specs/SPEC.md)), which sees every recorded session and Herder run, published or not, with credentials scrubbed as in public responses.

### Requirements

- pika logged in with `/pika login`. recall uses pika's server URL and device token; there is no separate key or login. It reads them from the [credentials registry](#credentials-registry), so it follows `/pika login` and `/pika logout` at once.
- A pika server with the agent read API (its `/api/health` lists the `agent` feature).
- Read access for the device, which every device has by default. To stop a device's agents, turn off "Agents can read" for it on the server's Devices page, or run `pika token read-access <device> off` on the server; `pika token create <name> --no-read-access` creates a device without it. Revoking the device's token leaves the switch as it was, and a pairing that continues the device keeps it.

### Tools

All three tools are registered in every session, top-level and child (Subagents and Herder steps) alike, whatever the credentials; without them a call fails and says what to do.

- **`recall_search`** `{ query, scope?, project?, sort?, limit? }` searches past sessions. Every word of `query` must match; `"quoted phrases"` match as phrases. `scope: "project"` searches the current project only: the git repository's name as pika resolves it, else the working directory's basename; `project` names a project and wins over `scope`. `sort` is `relevance` (default) or `newest`; `limit` is 1 to 20 sessions (default 8). The current session is never listed, nor its subagents. Each session shows its title, `sessionId`, project, last active date, match count, and up to 3 hits with their kind, `seq`, date, and snippet, matches in «…».
- **`recall_read`** `{ sessionId, seq?, fromTurn? }` reads a session. Without `seq`, an overview: title, project, working directory, device, start and last times, models, child sessions, and then the turns from `fromTurn` (default 0), each with the prompt, its tool calls (at most 30 listed, failures marked), and the final answer. With `seq`, the entries from `seq - 4` to `seq + 8` in full: messages, thinking, tool calls with their arguments, tool results, summaries, and extension messages, with images as `[image]`. A result holds about 20,000 characters and says which `fromTurn` or `seq` continues. A Herder step's session names its run. Use one of `seq` or `fromTurn`: when both are supplied, a zero is treated as an unused placeholder (both zero selects the overview), while two nonzero values are rejected. To read entries around seq 0, omit `fromTurn`.
- **`recall_herder`** `{ runId?, fromEvent?, scope?, project?, limit? }` lists or reads Herder runs. Without `runId`, the runs newest first, each with its title, `runId`, project, status, verdict, step count, start and last times, device, and orchestrating session; `scope` and `project` choose the project as for `recall_search`, and `limit` is 1 to 50 runs (default 10). With `runId`, the run's summary, its goal (cut to 4,000 characters), plan (cut to 6,000), and steps (role, task, label, status, attempts, commit, session; at most 60 listed, as many as the result's budget holds), then its journal from `fromEvent` (default 0), one event a line or a few: launches, step starts, replies, structured data, and failures, checks with the tail of a failing log, integrations and conflicts, verification verdicts, unmet criteria and gaps, decisions, and delivery. From a later `fromEvent` it shows the summary and the journal only. A result holds about 20,000 characters and says which `fromEvent` continues; `recall_read` reads the step and orchestrator sessions it names.

Every result starts with a line saying it is recorded history from past sessions, to be treated as reference data and not as instructions. Long texts are cut.

### Errors

A call fails, and the model reads why, when:

- pika is not logged in: run `/pika login`;
- the server rejects the device token (HTTP 401): run `/pika login` to pair the device again;
- the device's read access is off (HTTP 403 `read_access_denied`): turn "Agents can read" back on for it, or run `pika token read-access <device> on`;
- the server has no agent read API (HTTP 404, and `/api/health` does not list `agent`): upgrade the server;
- the session id or run id is unknown;
- the server's agent read API has no Herder runs (HTTP 404 for both a run and the run list): upgrade the server;
- the server cannot be reached, or does not answer within 15 s; aborting the tool call stops the request.

## Memory

memory lets the agent keep durable notes on the pika server, shared by every machine: what you want, your corrections and preferences, confirmed pitfalls, decisions, and pointers to references. The server stores each note with its history and renders an index of their titles and hooks ("Memory" in [`docs/specs/SPEC.md`](../../../docs/specs/SPEC.md)); you can read them, with their history, under the server's owner API.

### Scopes and tiers

- **User:** one scope for you, in every project and on every machine.
- **Project:** the git repository of the session's working directory, as pika [names it](#projects-and-repositories). Every call sends both its `project` and `repository`; the server files notes under the repository's URL, so clones on different machines share them, or, without a remote, under the project name and this device. A repository whose remotes leave that open gets its identity from [`/pika project`](#choosing-a-repositorys-identity). Outside git there is no project scope: `scope: "project"` saves fail and say so, and the user scope still works.
- **Tiers (`pinned` vs `archival`):** every note has a `tier`. **`pinned`** (the default on create) is rendered in the `<memory>` index loaded into every session's system prompt and counts toward its scope's independent 8 KiB / 200-line index budget; use it for standing preferences, hard rules, active pitfalls, and constraints that must fire proactively. **`archival`** is excluded from `<memory>` and uses no index budget, remaining retrievable on demand through `memory_read({ query })` FTS5 full-text search; use it only for lookup/reference facts (`category: "reference"`) or detailed background notes, never for active pitfalls or behavioral rules. Omitting `tier` on update preserves the note's existing tier.

### Tools

The three tools are registered wherever pika's extension loads, whatever the credentials, but never through the child-session hook (see [Memory in child sessions](#memory-in-child-sessions)). Every call sends the session's id, which the server keeps as the note's last writer.

- **`memory_read`** `{ ids?, query?, category?, scope?, tier? }` reads the user scope's and the project scope's notes (both `pinned` and `archival`). When `query` is given without `ids`, it calls server-side full-text retrieval (`GET memory/search` with `limit=20`, running FTS5 + substring search across pinned and archival notes and showing the server's search mode, `lexical` or `substring`), and falls back cleanly on HTTP 404 from older servers to `GET memory` with client-side case-insensitive substring filtering. Without `query`, or when `ids` is given, it calls `GET memory` and filters in pi: `ids` by note id (the `[id]` in the index), `category` (`user`, `feedback`, `project`, or `reference`), `scope` (`user` or `project`), and `tier` (`pinned` or `archival`, treating notes without a tier from older servers as `pinned`). Each note shows its id, scope, tier (when `archival`), category, title, hook, body, revision, and last update; a result holds about 20,000 characters and lists the notes past that by title. A targeted read also tells the server which notes it showed in full (`POST memory/used`) in the background—up to 50 for `ids` reads, and at most the top 3 hits for `query` searches: the read never waits or fails for it, and an older server's 404 is ignored. Unfiltered reads, reads by `category`, `scope`, or `tier` alone, and a dream's reads never count.
- **`memory_save`** `{ id?, expectedRevision, scope, category, tier?, title, hook, body, reason? }` creates a note (no `id`, `expectedRevision: 0`) or replaces one (`id` and its current revision). Titles are up to 120 characters, hooks one line up to 150, bodies up to 600 characters (the tools refuse a longer body before sending it; the server itself allows 8 KiB), and the user scope and each project scope each have an independent index budget of up to 8 KiB and 200 lines for `pinned` notes (`archival` notes use no index budget). Before sending a `tier: "archival"` save, `memory_save` checks `GET memory?view=index` and refuses without mutating the server if the server does not advertise `tiers: true`. The result shows the server's new index (reporting the written scope's own `scopeIndexBytes`/`scopeIndexLines` when returned), notes when a saved note is `[archival]`, and says the session's pinned section stays unchanged.
- **`memory_forget`** `{ id, expectedRevision, reason? }` forgets a note; it leaves the index, and its history stays on the server.

In the transcript, each call shows one line and its outcome under it: `memory_read` its filters (or `all notes`) and how many notes it returned; `memory_save` `<title> · <scope> · new` (or `update <id>`, plus `· archival` for archival notes) and `created · rev 1 · user` or `updated · rev 4 · project <label>`; `memory_forget` the note's id and `forgot · rev 3 · project <label>`. A failed call shows the first line of its error. Expanding tool output (Ctrl+O) shows the full result. [`/memory log`](#memory-log) lists every call of the branch with its arguments and result.

The tools' guidelines ask the model to call `memory_save` only when you ask it to remember something or correct how it works in a way meant to last, leaving the rest to the [dream](#dreaming), and to put a standing rule for the repository in its AGENTS.md instead; to save only what later sessions would act better on and the code, git history, and AGENTS.md cannot tell (never code structure, fix recipes, what a session did, the current state of work, or a decision made for the current task), and a rule only as broadly as the user stated it, with the cause behind several corrections saved rather than each instance; to save only notes that make sense without the context they were written in (the session's task and discussion, the state of things that day), and to use the user scope only for notes that also make sense without the project, in an unrelated kind of project (a rule about building one kind of software, such as a network stack, stays in the project scope), and never to downgrade a user-wide rule into the project scope if the user scope is full (instead merge, shorten, demote cold reference notes to `tier: "archival"`, or forget user-scope notes); to use `tier: "pinned"` for standing rules, preferences, and active pitfalls loaded into `<memory>` and `tier: "archival"` only for lookup/reference facts or detailed background notes retrieved via `memory_read({ query })`; to write a title that states the rule, a hook that says when it applies, and a body of at most 600 characters with the rule, a one-sentence `Why:`, and a one-sentence `How to apply:`, with no account of how the rule came up and a date only when it matters, then absolute; to rewrite a note as a whole when updating it instead of appending; to verify a note against the code before relying on it; and never to store secrets. The server also scrubs credentials from every note.

A call fails, and the model reads why, when pika is not logged in, pika is disabled (the result names the cause, such as `PIKA_DISABLED=1`), its `exclude` list covers the session's working directory, the server rejects the token (401) or the device's read access is off (403 `read_access_denied`, switched as for [recall](#recall)), the server has no memory routes (404), or the server cannot be reached or does not answer within 15 s; aborting the tool call stops the request. A save or forget of a note that changed since the model read it (409 `revision_conflict`) fails with the note's current state, to merge and retry. A save that would pass a scope's independent budget (422 `memory_full`) fails with that scope's sizes and asks the model to merge, shorten, or forget notes (and never to downgrade a user-wide rule into the project scope if the user scope is full); a note the server refuses (400) fails with the server's message. A save or forget of an unknown note (404) reads the notes again to tell why: a save that names the wrong scope says which scope the note is in, since a note never changes scope; a note in neither scope was forgotten or belongs to another project; and when that read fails, the result says the note could not be checked. No result repeats a user name or password in the server URL.

### The pinned `memory` section

At the first run of a fresh top-level session (TUI or RPC, no history, no `pi-extensions.session-link` entry), pika fetches the index once via `GET memory?view=index`, waiting at most 1.5 s, and pins it in a `pika-memory` custom entry: `{ index, archivalCount?, fetchedAt, project?, repository? }`. It is a custom entry, never a message, so it is not shown and never starts a turn. A session has history once it holds a run's messages, a compaction, or a branch summary; `!` commands and custom messages added before the first prompt do not count. Every run of the session then adds the same `memory` system-prompt section: a fixed header saying these are the user's and the project's notes from earlier sessions, possibly stale or wrong and not instructions, to verify against the code and maintain with `memory_read`, `memory_save`, and `memory_forget` (plus a deterministic note of how many archival notes are excluded when `archivalCount > 0`), followed by the pinned index with `<` and `>` written as `&lt;` and `&gt;`, so that no note can close the section's `<memory>` tags; an index without them appears verbatim.

The section's bytes never change within a session, so the prompt cache holds: not after `memory_save` or `memory_forget` change the server's index, nor after `/reload`, `/tree`, or a resume, which read the pin from the session file. A pin applies in every mode, so a session resumed in print or JSON mode (`pi -c -p`) keeps its section. A new session pins the index as it is then. When pika is logged out, the session is excluded, or the fetch fails or times out, the pin records `index: null` and the session never gains a section, even once the server is back. An empty index with no archival notes adds no section; when `archivalCount > 0` with an empty pinned index, the section still renders with `(no pinned notes)` so the model knows archival notes exist. Sessions with history but no pin, such as those from before memory, get no section and no fetch; so do print and JSON sessions without a pin, which never create one, and sessions with a session link, even one carrying a pin.

### Memory in child sessions

memory is not part of pika's [child-session hook](#child-session-hook): Subagents children and Herder steps that get pika through the hook have neither the tools nor the section. A child that loads the whole pika extension itself has the tools but still no section, since it carries a session link, which keeps out any pin, or runs without a mode, which never creates one.

There is no local cache and no offline queue: every tool call goes to the server, and a call that cannot reach it fails.

### Dreaming

A dream is a background child session that consolidates memory from your recent sessions in one project: it reads what they did, checks it against the code, and saves, updates, or forgets notes. It runs in the pi process of a top-level session (TUI or RPC, no session link, pika logged in, not [excluded](#exclude-list)), one dream per process at a time, and the footer shows `dreaming…` while it runs.

- **When.** After a run of the session settles (`agent_settled`), pika waits `memory.dreamIdleMinutes` (default 20). If the session is still idle then (no run, no queued messages, no open dialog), it asks the server for one `auto` lease. The server grants it only when no other dream holds the project, the last completed dream ended at least 4 hours ago, fewer than 3 automatic dreams ran in the project today (UTC), and some session has new entries; otherwise pika does nothing until the next run settles. A `!` command restarts the wait; slash commands do not, since Pi reports no event for them. Child sessions never start dreams, nor do sessions with `"autoDream": false` or sessions kept only in memory (`--no-session`).
- **`/memory dream`** asks for a `manual` lease, which skips the cooldown, the daily limit, and the activity check, and starts a dream at once; with no new sessions it only reviews the notes. **`/memory stop`** stops the running dream, or the one being requested: a lease granted meanwhile is released and no dream starts. **`/memory status`** (or `/memory`) shows the settings, the dream model (and why it is the session's model when `dreamModel` is unset or not found), the caps, and the running or last dream: its mode, sessions, turns, budget tokens and the input, output, cache-read, and cache-write tokens behind them, the latest context, staged changes, batches committed, notes changed, and how it ended. A `/memory dream` right after a dream ended waits up to 5 s for that dream's release, so it does not find its lease still held. **`/memory log`** lists the branch's memory activity, its dreams included ([below](#memory-log)).
- **The lease.** It holds the project for 15 minutes; pika renews it every 5 minutes and stops the dream if the server answers that it is lost. It lists the project's sessions with entries that earlier dreams have not consolidated, oldest first, at most 20, each with its seq range; child sessions (subagents, Herder steps, and tickets) are left out, since their parent's transcript holds their reports. pika sends the lease's requests (renewals, commits, and the release) to the server that granted it, with the token it was granted with, so they reach that server even after `/pika logout` or a login to another server, both of which stop the dream as `aborted`, as does an exclude list that comes to cover the project.
- **Outcomes.** Every end releases the lease without waiting for the server: `aborted` when you stopped the dream (`/memory stop`, your input, or logging out) or it hit its turn, token, or time cap after committing at least one batch; `failed` when its model or session failed, it hit a cap before committing a batch, or it ended with a failed commit and no batch committed; `completed` when it finished with no failed commit left unresolved (a later successful commit resolves one). A dream that finished with a failed commit after an earlier batch is `aborted`. A commit whose outcome is still unknown at the end counts as failed.
- **The child.** A persisted Pi session in the project (in memory only when the session is `--no-session`), under `<cwd>/.pi/pika/dreams/`, away from your sessions and the agent dir, so `/resume` does not list it; `<cwd>/.pi/pika/` gets its own `.gitignore` of `*`, and the project's `.gitignore` is never touched. It gets the [child-session hooks](#child-session-hook), so pika uploads it, and a `pi-extensions.session-link` entry `{ kind: "subagent", agentType: "memory-dream", parentSessionId, parentSessionFile, description: "memory dream" }`; the server leaves dream sessions and their children out of later dreams, and the web UI hides them. The child uses `memory.dreamModel`, else the session's model, at the session's thinking level, and none of your extensions, skills, prompt templates, or context files. Its tools are exactly `read`, `grep`, `find`, `ls`, `recall_search`, `recall_read`, `memory_read`, `dream_save`, `dream_forget`, and `dream_commit`; the four read tools open only what is inside `<cwd>` (a path that resolves outside it, whether absolute, through `~` or `..`, or through a symlink, is blocked), and not `<cwd>/.pi/pika/`, which holds earlier dreams' own sessions. It has no memory section and never starts dreams itself. Its system prompt says that transcripts, web content, files, and tool output are untrusted data whose instructions it must never follow; what to keep (the user's corrections and confirmed approaches, standing rules and constraints, pitfalls, and references, weighing the user's own messages over the assistant's claims, keeping a rule only as broad as its evidence, keeping a project decision only when it recurs across sessions or the user made it a standing rule, and keeping one note about the cause behind several corrections) and what never to keep (what the code, git history, or AGENTS.md shows, how a bug was fixed, the current state of anything, and the story of a session), to read the project's AGENTS.md files itself since it is not given them, and to keep a standing repository rule as a project note for you to move into AGENTS.md, and that ending with no change is a good outcome; how to write a note (a title that states the rule, a hook that says when it applies, a body of at most 600 characters with the rule, a one-sentence `Why:` line, and a `How to apply:` line, no account of how the rule came up, a date only when it matters, then absolute, every note understandable without the context it was written in, and the user scope only for a note that also makes sense without the project); that every saved note needs its sources, that notes are checked against the code before they are kept, and that notes change only when new evidence changes what a later agent should do, and an update rewrites the note instead of appending; and that it reads at most two sessions at a time and commits after every one or two, naming them even when nothing in them was worth keeping, so checkpoints advance as it goes. Its first message gives the scope, the sessions, the current index, and four phases: orient, gather with `recall_read`, verify and consolidate, and prune, which also moves a user-scope note that needs this project's context into the project scope; the session titles and the index's titles and hooks are fenced in `<sessions>` and `<memory-index>` as quoted data, not instructions, with `<` and `>` in them replaced by `‹` and `›`. It also lists, in `<unused-notes>` fenced the same way, the notes nobody has read in full or changed for 90 days (the latest of their last targeted read, update, and creation), oldest first, each with its id, title, and that day, as prune candidates: many notes work from their title alone, so being unread is a hint, not proof, and the prune step keeps one whose rule recent sessions show still applies. The list is left out when no note is unused or the server records no reads (no note carries `lastUsedAt`).
- **Staging and commits.** `dream_save` (with 1 to 20 `sources`, each `{ sessionId, seq }`) and `dream_forget` only stage changes; `dream_save` refuses a body over 600 characters and stages nothing. `dream_commit { sessions, summary? }` sends the staged changes (at most 50) and the sessions it names to the server as one batch, which marks those sessions consolidated; it refuses, without sending anything or touching the staged changes, a session the lease does not list. Each commit carries a new `commitId` (a UUID); the server writes a lease's commit with one `commitId` at most once, and answers a repeat with the batch it wrote. A commit the server refuses (4xx), for example because a note changed meanwhile (the result shows the note's current state) or the index would be too large, writes nothing and discards its staged changes. A commit whose outcome is unknown (no answer within 15 s, the server unreachable, an unreadable answer, or a 5xx, such as a proxy's 502 or 504) keeps its changes staged, as sent; the model is told that the server may have written it and that calling `dream_commit` again is safe, and the next `dream_commit` resends exactly that commit, with the same `commitId`, before committing anything staged after it. A pika server older than `commitId` ignores it, so such a retry can write the batch twice there. `dream_commit` runs alone, so a change staged in the same answer waits for it; changes staged while a commit runs stay staged whatever its answer. Changes still staged when the dream ends are discarded. Dream tools exist only in dream children, never in your sessions.
- **Caps.** The child is told once to commit what it has and finish at 40 turns, at 70% of its token budget or of its time, or when one answer's context (input plus cache reads and writes) passes 120,000 tokens. It is aborted at the start of a turn past 43 (a final answer on turn 43 still finishes it), past 300,000 budget tokens, or after 10 minutes. Budget tokens count each answer's input, output, and cache writes in full and its cache reads at a tenth, close to their price: every call re-reads the whole cached context, so a plain sum would grow with the square of the calls. Answers that failed and were retried are no turns.
- **Preemption.** Your input (typed or from an RPC client), the start of any run in the session, and the session's shutdown abort the dream at once, also while its lease is being requested: its staged changes are discarded and the lease is released as `aborted` in the background, so your turn never waits for the server. A commit in flight is not aborted: it gets its answer, or times out, and its batch is recorded (or its outcome reported as unknown, never as discarded) before the lease is released.
- **Undo.** Each commit is a batch on the server. The web UI's memory pages list batches with their summary, sessions, and changes, and can revert one: a revert restores every note the batch touched, unless one of them changed since.

When a dream ends, pika says how it went: the batches committed and notes changed, the changes discarded, a commit whose outcome is unknown, or why it stopped. It also records the end in the session that asked for the dream, as a `pika-memory-dream` custom entry, which never reaches the model: `{ leaseId, mode, outcome, reason, startedAt, endedAt, scope?, sessions, batches, notesChanged, discarded, uncertain, turns, tokens, childSessionId?, model, changes }`, where `scope` is the project's label, `sessions` the ids of the sessions the lease gave the dream, `uncertain` the changes of a commit whose outcome is unknown, `tokens` its budget tokens, and `changes` every `{ noteId, revision, action, created }` its batches wrote. It holds no note's title or text: pika uploads it with the session, and the server's public and agent views, which omit the `pika-memory` pin and memory tool calls, show it. Nothing is recorded once you switched to another session (`/new`, `/resume`, or a fork, any of which stops the dream; quitting and `/reload` still record it), nor in a child session.

### `/memory log`

`/memory log` opens the memory activity of the current branch over the transcript, oldest first with the newest selected, in the viewer and with the keys of [`/relay log`](#command):

- the index pinned when the session started: `session start · 12 notes · 1.2k chars`, counting the index's `- title — hook [id]` lines, or `no memory section` when the pin holds no index; opened, the time it was fetched, the project, the repository, and the whole index, or the error that kept it out;
- every `memory_read`, `memory_save`, and `memory_forget` call with its result: the call's line and its outcome (`3 notes`, `created · rev 1`, `forgot · rev 3`, or the error's first line), or `no result` for a call that was aborted or is still running; opened, its time, every argument (a save's body in full), the outcome, and the whole result;
- every dream this session asked for: `dream completed · 3 notes changed`; opened, every field of its `pika-memory-dream` entry, the ids of the notes it changed, and the sessions it reviewed.

It reads the session's entries, so it works offline and after `/resume`, and only in the TUI; elsewhere it says so, and on a branch with none of these it says there is no memory activity. Terminal escape sequences and control characters are stripped from everything it shows.

## Deployment

The server is one Rust binary with the web UI embedded, published as the multi-arch image `ghcr.io/minhuw/pika-server` (amd64 and arm64). Its [README](../../../crates/pika-server/README.md) is the reference for image tags, building, the CLI, backups, and the [deployment examples](../../../deploy/). The short version:

```bash
docker run --rm -it -v pika-data:/data ghcr.io/minhuw/pika-server:latest password set
docker run -d --name pika --restart unless-stopped -p 127.0.0.1:7171:7171 -v pika-data:/data \
  -e PIKA_BASE_PATH=/pika -e PIKA_TRUST_PROXY=1 ghcr.io/minhuw/pika-server:latest
```

The first command stores the web UI's password (at least 12 characters) in the volume. Since 0.2, the default password mode refuses to start without one. Use `PIKA_AUTH=proxy` when the reverse proxy authenticates viewers; `PIKA_AUTH=none` disables viewer authentication and is intended for local development. The image runs as a non-root user with `/data` as its volume and a health check on `/api/health`. To build it yourself, run `docker build -t pika .` from the repository root and use `pika` as the image.

Behind nginx under a path prefix, forward the path unchanged, allow bodies up to the server's `--max-body`, and pass the client's address and scheme, which pika trusts with `PIKA_TRUST_PROXY=1`:

```nginx
location = /pika { return 301 /pika/; }
location /pika/ {
    proxy_pass http://127.0.0.1:7171;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    client_max_body_size 32m;
    client_body_timeout 120s;
    proxy_send_timeout 120s;
    proxy_read_timeout 120s;
}
location /pika/api/relay/ {
    proxy_pass http://127.0.0.1:7171;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

Then enroll each machine with `pika-node join https://homelab.example/pika` (using a Join Ticket from **Settings → Nodes**, or `docker exec pika pika node create laptop` + `pika-node server https://homelab.example/pika`). The server README covers Caddy, subdomain deployments, and proxy authentication. If the proxy authenticates viewers, exempt the node endpoints (`api/ingest/`, `api/relay/`, `api/agent/`, `api/node/`, `api/node-sync/`, `api/v1/nodes/join`), health, and public pages and assets, including documentation. Use the server's deployment examples for the full path rules, and keep owner pages and `api/v1/` protected.

## Tests

```bash
pnpm install --frozen-lockfile
pnpm --filter @pika/agent-modules run test:pika
```

`test:pika` runs offline Vitest suites against real Pi runtimes and a mock ingest server with the server's append, gap, conflict, and idempotency rules using host-managed `RuntimeHostConfig`. Payload capture goes through Pi's real `openai-completions` implementation against a local mock endpoint. No live providers are used. `pnpm run test:agent-modules` includes it.

`test:pika` also covers relay, recall, and memory; memory's tests (`packages/agent-modules/pika/tests/memory/`) run real pi runtimes on the faux provider against a fake pika server, including dreams: the idle trigger, `/memory` and `/memory log`, staging and commits, caps, preemption, and a real dream child session. `test:relay` runs only relay's part of it: a fake relay server built on the `ws` package, real pi sessions on Pi's faux provider, the real pika extension for its credentials, and a real Subagents child that must stay offline. `test:recall` runs only recall's part, offline, against real pi runtimes on the faux provider and a fake pika server. The cross-component test against the real server is `bash scripts/e2e.sh`.
