# Scratch

Scratch keeps agent file writes inside the current project (`<cwd>`), gives side checkouts and scratch directories a predictable home under `<cwd>/.pi/scratch/<name>`, and guards against unapproved writes to `~/projects` or other directories outside the project.

The collection loads this extension automatically; use `/reload` after installing or updating it.

```text
/scratch                                   list project scratch directories, safety states, and allowed external paths
/scratch list                              list project scratch directories, safety states, and allowed external paths
/scratch gc [--dry-run] [--yes] [--all]    clean up SAFE scratch directories and review REVIEW directories
/scratch allow <path>                      allow writes to an external path for this project
/scratch deny <path>                       revoke an allowed external path for this project
/scratch pin <name>                        pin a scratch directory so garbage collection never removes it
/scratch unpin <name>                      unpin a scratch directory
```

> **Transition compatibility:** Existing `<cwd>/.pi/workspaces/policy.json` files are read automatically and migrated to `<cwd>/.pi/scratch/policy.json` on write; existing `<cwd>/.pi/workspaces/*` directories appear in `/scratch list` and `/scratch gc`; `/workspace` remains available as a hidden deprecated compatibility alias pointing to `/scratch`.

## Project-closure model and `/tmp`

When a session starts or runs a prompt, the extension ensures `<cwd>/.pi/scratch/` exists with a local `<cwd>/.pi/scratch/.gitignore` containing `*`. Every side scratch directory under `<cwd>/.pi/scratch/<name>` is ignored by Git automatically without creating or modifying `<cwd>/.gitignore`.

At `before_agent_start`, the extension adds a `<scratch>` system prompt section instructing the model to:

- keep project file writes inside `<cwd>`,
- place side git clones, linked worktrees, and isolated experiments under `<cwd>/.pi/scratch/<name>` (or create them with the `scratch` tool),
- use `/tmp` for ephemeral temporary files, and
- never create or modify directories in `~/projects` or other paths outside `<cwd>` without explicit user approval.

Touching any path under `<cwd>/.pi/scratch/<name>` through `write`, `edit`, or `bash` (other than deleting it with `rm` or `rmdir`) automatically ensures `<cwd>/.pi/scratch/.gitignore` (`*`) exists and registers `<name>` in `<cwd>/.pi/scratch/.registry.json` for the calling session, subject to the [per-session quota](#lifecycle-quota-release-sweep-and-telemetry). A first path segment that is not a valid scratch name (such as an unexpanded glob) registers nothing.

## External path confirmation

The extension inspects `write`, `edit`, mutating `bash` tool calls (`mkdir`, `touch`, `rm`, `rmdir`, `cp`, `mv`, `ln`, `install`, `tee`, `dd of=`, `tar -C`/`-cf`, `unzip -d`, `git clone`, `git init`, `git worktree add`, `cargo new`/`init`, `npm`/`pnpm`/`yarn` `--prefix`/`-C`/`--dir`/`--cwd`, `cd <dir> && ...`, and shell output redirections `>`, `>>`, `>|`, `&>`, `&>>`, and `<>`), `process_start` shell commands and optional `cwd`, `agent_browser` optional `cwd`, write flags (`--profile <path>`/`--profile=<path>`, `--download-path <path>`/`--download-path=<path>`), and file-writing subcommands (`screenshot <path>`, `pdf <path>`, `trace start`/`stop <path>`, `state save <path>`, `download [ref] <path>`, `record start <path>`), and `agent_desktop` write flags (`--screenshot <path>`/`--screenshot=<path>`, `--trace <path>`/`--trace=<path>`) and file-writing subcommands (`screenshot <path>`, `trace export [--out <path>|--out=<path>]`, resolving relative targets and omitted `--out` against optional `cwd`; read-only `agent_desktop` calls and bare `screenshot` without an output path are not blocked even with an external `cwd`).

All candidate paths are canonicalized before evaluation:

- A leading `~` is expanded in a `write` or `edit` `path`; `$HOME` and `${HOME}` are not.
- A word of a `bash` command is read the way bash reads it, and the result is final: it is resolved as written and never expanded again.
  - `$HOME` and `${HOME}` become the home directory, bare or inside double quotes: `$HOME/f`, `"${HOME}/f"`.
  - `~` becomes the home directory when it starts the word, nothing quotes it, and `/` or the end of the word follows: `~`, `~/f`. The same holds right after the first `=` of a word whose text before that `=` is a variable name: `dd of=~/f`, but not `--out=~/f`.
  - A quoted or escaped `~`, `$HOME`, or space is literal, and nothing is trimmed: `'~/f'`, `"~/f"`, and `\~/f` name a file in a directory named `~` under `<cwd>`, `'$HOME/f'` and `\$HOME/f` a file in a directory named `$HOME`, and `' f'` a file whose name starts with a space. Quote characters inside quotes stay: `"'q'"` is `'q'`.
  - Every other expansion keeps its source text; see [Limits](#limits).
- A `write` or `edit` `path` is first normalized the way Pi's file tools resolve it: Unicode spaces become plain spaces, one leading `@` is dropped, and a `file://` URL becomes its filesystem path, so `@/x/f` and `file:///x/f` are judged as `/x/f`. A `file://` URL that names no local file is blocked. After that normalization the path is taken literally, with no trimming, quote stripping, or `$HOME` expansion, as in Pi: `$HOME/f` is a file in a directory named `$HOME` under `<cwd>`, and ` f` is a file whose name starts with a space. Words in `bash` commands keep `@` and `file:` literal.
- Symlinks are resolved through the deepest existing ancestor on disk, so a symlink inside `<cwd>` that points outside `<cwd>` is evaluated by its real external target. A link's target text is read literally, as the OS reads it.
- Writes inside `<cwd>` (including `<cwd>/.pi/scratch/<name>`), the repository's git common directory, `/tmp` (and `os.tmpdir()`), and paths in the session or project allowlist succeed without prompting, except for the [guard state files](#guard-state-files).

When a tool call targets an unapproved path outside `<cwd>` and `/tmp`:

- **Interactive top-level sessions (`hasUI: true`):** Pi prompts with `ctx.ui.select`:
  - `Allow once` — permits this single tool call only.
  - `Allow for this session` — permits exactly the path the prompt shows for the rest of the current session and any child sessions it spawns.
  - `Allow for this project` — records exactly the path the prompt shows in `<cwd>/.pi/scratch/policy.json` (`allowedPaths`) and permits it across sessions for this project.
  - `Deny` — blocks the tool call and directs the model to `<cwd>/.pi/scratch/<name>` or `/tmp`.

  The prompt title, `Allow write outside project (<path>)?`, names the canonical path, and `Allow for this session` and `Allow for this project` cover that path only, never its parent directory: after `~/notes/a.txt` is allowed, a later write to `~/notes/a.txt` does not prompt and a write to `~/notes/b.txt` prompts again. When the path shown is a directory (for example the target of `mkdir` or `cp`), allowing it allows everything under it. To allow a directory when the prompt shows a file, run `/scratch allow <dir>`. The approval is stored and matched as the exact path the prompt shows, with no trimming, quote stripping, or `~` / `$HOME` expansion, and `allowedPaths` entries in `policy.json` are absolute paths taken as written (a hand-written `~/x` or `$HOME/x` entry is not expanded; use `/scratch allow <path>` to expand `~` or `$HOME` before saving).
- **Child sessions and non-interactive sessions (`print`, `json`):** While any top-level session is open, the extension registers itself in `globalThis[Symbol.for("pi-extensions.child-session-hooks")]` and removes the hook when all sessions shut down. Child sessions (including sessions carrying a `pi-extensions.session-link` entry) inherit the active session and project allowlists, and immediately block unapproved external writes without prompting.

### Guard state files

`<cwd>/.pi/scratch/policy.json` (the project allowlist) and `<cwd>/.pi/scratch/.registry.json` (the scratch registry that `/scratch gc` reads), along with legacy `<cwd>/.pi/workspaces/policy.json` and `<cwd>/.pi/workspaces/.registry.json`, are written only by the extension: `/scratch allow`, `/scratch deny`, `/scratch pin`, `/scratch unpin`, `/scratch gc`, the `scratch` tool, automatic scratch registration, and the `Allow for this project` choice.

A `write`, `edit`, `bash`, `process_start`, `agent_browser`, or `agent_desktop` call whose target resolves to any of these files is blocked without a prompt in interactive, non-interactive, and child sessions, so the model cannot approve its own external writes. The target is compared by canonical path, ignoring letter case (macOS resolves `POLICY.JSON` to the same file), so a relative, absolute, `..`, or symlinked spelling is caught. No session or project allowlist entry unblocks these files, including an entry for `<cwd>/.pi/scratch` or for the file itself. The block reason says that the file is managed by the scratch extension and that the user changes it with `/scratch allow <path>` or `/scratch deny <path>`. Other writes under `<cwd>/.pi/scratch/`, such as scratch directories and their contents, stay allowed.

For `bash`, the block does not depend on recognizing the writing command. A write redirection onto any state file (`cat a > .pi/scratch/policy.json`) and every target of the command list above are blocked whatever the verb. Beyond those, a call is blocked when any simple command in it has a verb outside the read-only list below and meets one of two rules:

1. **It names a state file.** One of its words resolves to a state file: `sed -i s/a/b/ .pi/scratch/policy.json`, `truncate -s 0 .pi/scratch/.registry.json`, `rsync /tmp/policy.json .pi/scratch/policy.json`, `git checkout -- .pi/scratch/policy.json`, `python3 tool.py --out=.pi/scratch/policy.json`.
2. **It drops a same-named file into the directory.** One of its words resolves to the `<cwd>/.pi/scratch` directory itself, and another word's last path segment is `policy.json` or `.registry.json`: `cp /tmp/policy.json .pi/scratch/`, `mv /tmp/policy.json .pi/scratch`, `install -t .pi/scratch /tmp/.registry.json`, `cd .pi/scratch && cp /tmp/policy.json .`.

The read-only list is exactly `cat`, `head`, `tail`, `wc`, `ls`, `stat`, `test`, `[`, `diff`, `cmp`, `jq`, and `grep`. The verb is the command name after leading `KEY=VALUE` assignments and `sudo`, `env`, `command`, `nohup`, `nice`, and `timeout` wrappers (including their option flags and `env -C`/`--chdir` or `sudo -D`/`--chdir` directory shifts). Any other verb that names a state file is blocked, even when it would only read the file or pass its name to another machine (`ssh host rm .pi/scratch/policy.json`), so `echo .pi/scratch/policy.json | xargs truncate -s 0` is blocked at `echo`. A word resolves the way a write target does: read as bash reads it, against the working directory after `cd` and `pushd`, with symlinks followed, ignoring letter case. It resolves as itself and, when it contains `=`, also as the text after its first `=` (`--file=PATH`, `of=PATH`). For these two rules only, that text is also read with a leading `~` or `~/` as the home directory whatever precedes the `=`: bash passes `--out=~/f` on unchanged, and the program may expand the `~` itself. Either reading blocks. The rules apply to the same commands the write guard walks: subshells, pipelines, command substitutions, and heredocs read by a local shell.

Reading with a listed verb (`cat .pi/scratch/policy.json > policy-copy.json`, `jq . .pi/scratch/policy.json`, `ls -la .pi/scratch`), work inside a scratch directory (`cp /tmp/policy.json .pi/scratch/side/`, `rm -rf .pi/scratch/side`), and a same-named file elsewhere (`sed -i s/a/b/ policy.json` in the project root) stay allowed without a prompt.

### Limits

The `write` and `edit` guards are exact: every call is checked against its canonicalized `path`. The `bash` guard is a best-effort heuristic over the fixed command list above, not a sandbox. It parses the command with [`unbash`](https://github.com/webpro-nl/unbash) and inspects every simple command, including those in `if`/`for`/`while`/`case` bodies, subshells, and command and process substitutions. It tracks `cd` (scoped to subshells and pipeline stages), unwraps leading `KEY=VALUE` assignments and `sudo`, `env`, `command`, `nohup`, `nice`, and `timeout` wrappers (including their option flags and `env -C`/`--chdir` or `sudo -D`/`--chdir` directory shifts), expands only `~`, `$HOME`, and `${HOME}` where bash does, and ignores descriptor duplication (`2>&1`) and bash pseudo-devices (`/dev/null`, `/dev/stderr`, `/dev/fd/N`, `/dev/tcp/...`). Remote commands are not local writes: `ssh host mkdir /x`, quoted or escaped `>` (`ssh host echo hi \> /x`), and heredoc bodies (`ssh host <<EOF`, `cat > run.sh <<EOF`) are skipped; only the local side, such as `ssh host cmd > /x/log`, is checked. A heredoc or here-string is inspected as commands only when a local shell (`sh`, `bash`, `zsh`, `dash`, `ksh`) in the same pipeline reads it (`bash <<EOF`, `cat <<EOF | sh`); in a heredoc body with an unquoted delimiter, `$HOME` and `${HOME}` are expanded first, whatever quotes surround them there, as bash does. It does not run or evaluate the shell, so writes like these are not caught:

- interpreters and nested shells: `python -c "open('/x/f','w')"`, `node -e ...`, `bash -c "touch /x/f"`;
- in-place editors and unlisted writers: `sed -i`, `perl -i`, `rsync`, `curl -o`, `wget -O`, `find -delete`, `chmod`, `npm install -g`;
- shell expansion the guard does not model, which keeps its source text: variables other than `HOME` (`D=/x; touch $D/f`), `${HOME...}` forms with an operator, prefix, or index (`touch ${HOME:-/x}/f`), `~user` (`touch ~root/f`), `~+` and `~-`, a `~` after `+=` or a `:` (`X+=~/b`, `X=/a:~/b`), globs, brace lists (`touch {/x,a}/f`), quoted command substitution (`touch "$(dirname /x/a)/f"`), and backtick verbs;
- `\u` and `\U` escapes in `$'...'` on a bash older than 4.2, such as the macOS `/bin/bash`: the guard decodes them, and that bash keeps them as written (`touch $'a\u002fb/../../x/f'`);
- indirection and unlisted wrappers: `echo /x/f | xargs rm`, `eval "touch /x/f"`, or other command wrappers outside the unwrapped set above;
- a [guard state file](#guard-state-files) that no static word of the command names (a named one is blocked whatever the command, including the editors, unlisted writers, and `xargs` above): globs (`rm .pi/scratch/*.json`), variables (`f=.pi/scratch/policy.json; rm $f`), interpreters and nested shells (`python -c ...`, `bash -c ...`), and replacing or deleting a parent directory (`rm -rf .pi/scratch`, `mv /tmp/ws .pi/scratch`).

Other tools are not inspected.

## The `scratch` tool

The model can manage side scratch directories directly with the `scratch` tool:

```ts
scratch({
  action: "create",
  name: "exp-parser",
  purpose: "test parser refactor on a clean worktree",
  ttlHours: 24
})
```

| Parameter | Accepts |
| --- | --- |
| `action` | `"create"`, `"list"`, `"pin"`, `"unpin"`, or `"release"`. |
| `name` | Required for `"create"`, `"pin"`, `"unpin"`, and `"release"`. Single directory name (1–120 characters, not starting with `.`, not `policy.json`, no path separators, `..`, or glob characters `* ? [ ] { }`). |
| `purpose` | Optional short description (up to 500 characters) recorded with `"create"`. |
| `ttlHours` | Optional retention window in hours (`>= 0`) after the scratch directory is last accessed or its owning session closes. |

`"release"` marks the scratch directory released, then removes it (as garbage collection does, including `git worktree remove` and `prune`) when it is `SAFE`. Otherwise it keeps the scratch directory and returns its state and reasons, so the model can commit and push, delete scratch files, and release again, or pin it.

Metadata for each scratch directory is stored in `<cwd>/.pi/scratch/.registry.json` (which also holds `lastSweepAt`), and projects that create scratch directories are indexed in `<agentDir>/scratch-index.json` so `/scratch gc --all` can find them across repositories.

## Lifecycle: quota, release, sweep, and telemetry

The limits are `SCRATCH_LIMITS` in `registry.ts`: `maxHeldPerSession` 3, `sweepIntervalMs` 6 hours, and `reviewNoticeThreshold` 10.

- **Lease.** Every registration (the `scratch` tool's `"create"` and the guard's automatic registration) records the session id and `process.pid`. A scratch directory is `ACTIVE` while its session is open in this process, or while its `pid` is another live process. This process's own pid counts only through its open sessions. `/reload` keeps the session open: its scratch directories are neither closed nor collected.
- **Ownership.** Touching a scratch directory that another live session holds (open in this process, or recorded with another live process's pid) updates only its `lastAccessedAt`: the owner stays, and the toucher's quota is unaffected. Ownership moves to the toucher only when the scratch directory is released or its owner is gone.
- **Quota.** A session holds a scratch directory it owns that is neither released nor pinned. A call that would make a session hold more than `maxHeldPerSession` fails: `"create"` throws, and the guard blocks the `write`, `edit`, or `bash` call before any approval prompt. The error lists the held scratch directories and asks to release or pin one first. Touching a scratch directory the session already holds never counts; child sessions have their own quota.
- **Removal is not a touch.** A target only `rm` or `rmdir` names neither registers a scratch directory nor counts toward the quota, so a session at its limit can still `rm -rf .pi/scratch/<name>`. The external-path checks and the [guard state file](#guard-state-files) block still apply to it.
- **Sweep.** At `session_start` of a top-level `tui` or `rpc` session (not a child session or a `print`/`json` run), the extension runs `/scratch gc --yes` for the project in the background, at most once per `sweepIntervalMs` per project and once at a time per project in the process. It removes `SAFE` scratch directories only. A failure is shown with an error notification. When `reviewNoticeThreshold` or more `REVIEW` scratch directories remain, one notification gives their count and size and suggests `/scratch gc`. The system prompt never changes.
- **Telemetry.** Bound sessions append `pi-extensions.scratch` custom entries with `data.event`:

| `event` | Fields |
| --- | --- |
| `create` | `name`, `source` (`"tool"` or `"guard"`), `held` (count after), `projectTotal`; only when the session starts holding the scratch directory. |
| `quota_refused` | `name`, `held` (names), `limit`. |
| `release` | `name`, `status`, `removed`, `reasons`, `sizeBytes`, `ageMs`. |
| `sweep` | `trigger` (`"session_start"` or `"manual"` for a non-dry-run `/scratch gc`), `removed` (names), `bytesFreed`, `counts` (`PINNED`, `ACTIVE`, `SAFE`, `REVIEW`), `durationMs`. |
| `session_end` | `reason` (the `session_shutdown` reason), `held` (names the session still holds). |

## Safety states and garbage collection

Scratch inspection classifies each `<cwd>/.pi/scratch/<name>` (and legacy `<cwd>/.pi/workspaces/<name>`) directory into one of four states before garbage collection:

| State | Meaning | GC behavior |
| --- | --- | --- |
| `PINNED` | Explicitly pinned via `/scratch pin <name>`, the `scratch` tool, or interactive GC review. | Always kept. |
| `ACTIVE` | Owned by a currently active session, another running pi process (`pid`), or still within its configured `ttlMs` retention window (and not explicitly `release`d). | Always kept. |
| `SAFE` | Empty directory, clean remote git clone with all commits pushed to a remote, or clean linked `git worktree` with no uncommitted, untracked, or gitignored files, no stashes, and no unmerged/unpushed commits. | Removed automatically by `/scratch gc`. |
| `REVIEW` | Contains non-git files, files outside nested git repositories, uncommitted or untracked changes, gitignored files, git stash entries, a local-only git repository with no remote, or unpushed/unmerged commits. | Kept by default; interactive `/scratch gc` prompts whether to `Keep for now`, `Pin permanently`, or `Remove anyway`. |

When removing a scratch directory that is a linked `git worktree`, garbage collection runs `git worktree remove --force` and `git worktree prune` against the main repository so Git's worktree metadata stays clean.

A symbolic link under `<cwd>/.pi/scratch/` or `<cwd>/.pi/workspaces/` is not a scratch directory, whether it points outside the project, elsewhere inside it, or at another scratch directory. `/scratch list` and `/scratch gc` skip it, a registry entry for it is dropped, and garbage collection removes neither the link nor its target. Garbage collection removes only an entry directly under `<cwd>/.pi/scratch/` or `<cwd>/.pi/workspaces/` that is not a symbolic link: a `path` in `.registry.json` cannot redirect it anywhere else, and `/scratch gc` fails with an error when a scratch directory turns into a link while its review prompt is open.

## `/scratch` subcommands

- `/scratch` or `/scratch list` — synchronize `<cwd>/.pi/scratch/` (and any legacy `<cwd>/.pi/workspaces/*`) with `.registry.json` and display each scratch directory's safety state (`PINNED`, `ACTIVE`, `SAFE`, `REVIEW`), reasons, byte size, purpose, and path, along with any allowed external paths.
- `/scratch gc [--dry-run | --yes | --all]` — garbage-collect scratch directories (including legacy `<cwd>/.pi/workspaces/*`):
  - `--dry-run` reports which scratch directories would be removed or kept without deleting anything.
  - `--yes` skips interactive review prompts (removing `SAFE` directories and keeping `REVIEW`, `ACTIVE`, and `PINNED` directories).
  - `--all` runs garbage collection across every project closure listed in `<agentDir>/scratch-index.json` and prunes entries whose project directories no longer exist.
- `/scratch allow <path>` — canonicalize `<path>` and add it to `<cwd>/.pi/scratch/policy.json` and the current session allowlist. A directory allows everything under it.
- `/scratch deny <path>` — remove `<path>` from `<cwd>/.pi/scratch/policy.json` and active session allowlists.
- `/scratch pin <name>` — mark scratch directory `<name>` as `PINNED`.
- `/scratch unpin <name>` — clear the `PINNED` flag on scratch directory `<name>`.

## Development

```sh
pnpm --filter @pika/agent-modules run test:scratch
pnpm run typecheck
```

The offline Vitest suite covers path canonicalization, symlink escape detection, bash write target extraction, `.pi/scratch` closure and registry persistence, legacy `.pi/workspaces/` read/migrate/gc compatibility and the deprecated `/workspace` alias, `PINNED` / `ACTIVE` / `SAFE` / `REVIEW` safety classification, pid leases, ownership, the per-session quota, deletions that never register, release removal, sweep gating, telemetry entries, linked `git worktree` cleanup, symlinked `.pi/scratch/<name>` entries that garbage collection must not follow, and real Pi session runs on the faux provider.
