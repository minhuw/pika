# Spokesman

Rewrites the main coding model's final assistant replies with a secondary communicator model so dense or shorthand summaries read clearly without losing code, paths, commands, or technical accuracy.

Off by default until configured — incurs zero startup I/O, zero system-prompt tokens, and zero per-tool overhead when inactive.

## Commands

| Command | Action |
| --- | --- |
| `/spokesman` or `/spokesman status` | Show the active spokesman model, global default, main-model filter, and session rewrite count. |
| `/spokesman <model>` | Enable or switch the spokesman model for the current session (e.g. `/spokesman openai/gpt-5.4`). |
| `/spokesman off` | Disable spokesman for the current session. |
| `/spokesman default [<model> \| off]` | Inspect, set, or clear the default spokesman model in `<agentDir>/spokesman.json`. |
| `/spokesman for [<pattern>... \| all]` | Restrict automatic rewrites to matching main models (e.g. `/spokesman for gpt-6-* openai/*`) or allow `all`. |
| `/spokesman rewrite [<model>]` | Manually rewrite the latest final assistant response on the current branch. |

## Behavior

- **Automatic rewrites:** On a final assistant reply (`stopReason: "stop"`, no tool calls) in a top-level session, if an active spokesman model is configured, differs from the main model, and the main model matches `mainModels`, Spokesman sends the user's request, recent dialogue, tool work record from the session branch, active [`language`](../language/README.md) setting (if any), and draft reply to the spokesman model.
- **Persistence & Pika compatibility:** Automatic rewrites replace the assistant message's text with the rewritten response prefixed by `<!-- spokesman:rewritten -->\n` and record a `spokesman-rewrite` custom entry (`targetEntryId`, `originalText`, `rewrittenText`, `originalModel`, `spokesmanModel`, `usage`, `durationMs`, `timestamp`). The `context` hook strips the internal marker and projects manual rewrites cleanly across compactions. [Magpie's native compaction](../magpie-provider/NATIVE-COMPACTION.md#protocol-and-checkpoint-compatibility) asks for the same text through `pi.events`.
- **Zero-overhead when off:** Registers only `message_end`, `turn_end`, and `context` hooks (no startup reads, no per-tool listeners, no system-prompt changes, and no TUI status/widget loops).
