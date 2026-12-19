# Configuration

Start with the defaults, then configure the services and workflows you need. Each extension owns its settings; there is no collection-wide configuration file.

| Feature | Default | Optional setup |
| --- | --- | --- |
| Prompts and individual agents | Available after installation; `Agent` runs in the foreground by default. | Use `/agents` to inspect the fleet and settings. |
| Response language | No configured default. | Use `/language English` for this session or `/language default English` for new sessions. |
| Spokesman model | Off until configured (`auto` mode by default). | Use `/spokesman <model>` for this session or `/spokesman default <model>` for new sessions. |
| Magpie models | Discovers a gateway at `http://127.0.0.1:3425` by default; needs a running gateway. | Run `/login magpie`, then `/model`. |
| pika uploads, relay, and recall | Inactive until a node is enrolled. | Enroll the machine with `pika-node join <url>` (from Settings → Nodes); set `PIKA_DISABLED=1` to disable uploads. |
| Subagents scripted workflows | Disabled; package agent/workflow discovery is also off. | Explicitly set `workflowsEnabled: true` in `subagents.json`, then reload with no agents running. |
| Optional runtime modules (`council`) | Disabled by default so ordinary sessions stay lean. | Add `"optionalModules": ["council"]` to `$PIKA_NODE_HOME/config.json` (or set `PIKA_OPTIONAL_MODULES=council`). |
| Goal work | Installation starts no active goals. | Start `/goal <objective>` explicitly with an optional `--budget`. |
| Herder | Starts only when requested. | Requires Git 2.38+, goal approval, and delivery confirmation in TUI or RPC. |

## Response language

```text
/language
/language English
/language reset
/language default English
/language default off
```

The [Language module](../packages/agent-modules/language/README.md) stores the new-session default in `<agentDir>/language.json` (`$PIKA_NODE_HOME/agent/language.json` under `pika-node`, or `~/.pi/agent/language.json` standalone). A session switch applies to the next prompt and is saved with that conversation. A session pins its default at its first run. Changing the default afterward does not change that session. Language settings apply to top-level sessions, not child agents.

## Model gateway

Start Magpie separately, then configure its URL and key through Pi:

```text
/login magpie
/model
```

[Magpie's reference](../packages/agent-modules/magpie-provider/README.md) documents Pi's credential store, `MAGPIE_BASE_URL`, and `MAGPIE_API_KEY`. Saved fields take precedence over their environment equivalents. Use one configuration owner: the module conflicts with a `providers.magpie` entry in Pi's `models.json` and with Magpie's Pi config-sync feature. Follow the reference's migration instructions if either is already configured.

## Session storage

Run your [pika server](../crates/pika-server/README.md), then enroll each machine through `pika-node`:

```bash
pika-node join https://homelab.example/pika
```

Generate a Join Ticket in the web UI under **Settings → Nodes** (or run `pika node create <name>` on the server and pipe the `pkn_` credential to `pika-node server <url>`). `pika-node` stores the connection in `$PIKA_NODE_HOME/config.json` and passes typed host configuration into managed `agent-host` workers via `AgentHostContext` (`packages/agent-modules/host-context.ts`, keeping `pkn_` credentials strictly inside the daemon). Uploads include file contents and command output; use a server you control.

Use `/pika` (or `/pika status`) inside a session to inspect upload status, `/pika project` to configure repository project identity, and `PIKA_DISABLED=1` to disable uploads. See the [pika module reference](../packages/agent-modules/pika/README.md#configuration) for exclude patterns, memory dream settings, and relay side-answer settings. Relay and recall share the same node connection.

## Delegation settings

[Orchestration](../packages/agent-modules/orchestration/README.md) reads global and project `subagents.json` settings, with project settings taking precedence; its reference lists the supported locations. Individual `recon`, `worker`, and `analyst` agents (as well as the opt-in three-model [Council](../packages/agent-modules/orchestration/README.md) via `/council` or the `council` tool when enabled in `$PIKA_NODE_HOME/config.json` `optionalModules`) do not require scripted workflows. Enabling `workflowsEnabled` only makes the workflow tool available: orchestration still requires an explicit user request. Package discovery and nested delegation have separate opt-ins.

Use the [Delegation guide](guides/delegation.md) to choose between an individual agent, a scripted workflow, and a durable Herder run. The [Performance guide](guides/performance.md) covers objective-driven performance work with `/goal` and verified delivery with Herder.
