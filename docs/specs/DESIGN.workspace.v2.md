# Workbench Shell v2 — Multi-Media Agent, Conversation & Human-Driven Desktop Shell

> **Status:** Implemented (aligned with [RFC-008](../rfcs/RFC-008.md) canonical domain model: **Workbench**, **Workspace**, **Agent**, **Conversation**, **Subagent**, and **Scratch**)
> **Scope:** Unified Electron Desktop & Web **Workbench** shell (`pika.app`) in `apps/web/src/pages/Workspace.tsx`, `apps/web/src/nodes/**`, and supporting protocol/daemon RPCs in `packages/protocol` & `packages/pika-node`.
> **Visual tokens:** Retains the cool-neutral semantic token system defined in [DESIGN.workspace.md](./DESIGN.workspace.md) and `apps/web/src/styles.css` (1px hairlines, indigo focus accent, status colors reserved for semantic glyphs, no decorative gradients/drop-shadows except subtle elevation on floating popovers/cards).

---

## 1. Product Positioning & North Star

1. **Desktop-First Unified Shell (`pika.app`)**
   - Workspace always requires authentication and is designed first and foremost for the macOS/Desktop Electron app (`titleBarStyle: "hiddenInset"`).
   - The **Pika Dashboard** (`Sessions`, `Active`, `Herder runs`, `Memory`, `Statistics`, `Extensions`, `Devices`, `Search`) is embedded inside the same shell as one icon on the far-left Activity Rail — eliminating the jarring full-page "Switch to Dashboard" jump and top-bar section dropdown.
   - **Web Browser (`https://pika-dev.minhuw.dev`)** stays focused on Public Pika / Archive Dashboard. It shares the same React bundle (`apps/web`), so authenticated `/workspace` routes continue to work without extra browser-only chrome maintenance.

2. **Radical Chrome Reduction (Zero Chins, Zero Bottom Bar)**
   - **Before (v1):** 3 stacked horizontal bars (`40px` AppBar + `36px` WorkspaceHeader + `36px` TabStrip = `112px`) plus a `24px` bottom StatusBar (`136px` vertical chrome).
   - **After (v2):**
     - **Agent Perspective:** **0 bordered top bars** (seamless borderless `40px` macOS `hiddenInset` drag region blended into the ground) + **0 bottom status bar**.
     - **Human-Driven Perspectives (`Code` / `Writing` / `Browser` / `Desktop`):** **Strictly 1 single `40px` top bar** + **0 bottom status bar**.

3. **Emacs-Inspired Major Mode & Minor Mode Architecture**
   - Every workspace session is anchored to **one bound Agent session** `(nodeId, place, agentId)` and has **one active Major Mode** (mutually exclusive — defines the **Left Sidebar**, **40px Top Strip**, and **Main Canvas**) plus composable **Minor Modes** layered on top:
     - **Major Modes:** `agent-mode` (`Agent`), `code-mode` (`Code`), `writing-mode` (`Writing`), `browser-mode` (`Browser`), `desktop-mode` (`Desktop`). Each Agent session remembers its last Major Mode (e.g., a paper session re-opens in `writing-mode`, a debugging session in `code-mode` or `agent-mode`).
     - **Minor Modes:** Composable overlays — agent-execution modes read cleanly from the protocol field `AgentInfo.sessionModes` (`goal`, `herder`, `swarm`, plus Bot permission modes `read-only` / `propose-only` / `full-access`), plus pure UI minor modes `companion-mode` (Docked Right Agent `⌘\`) and `terminal-mode` (bottom Xterm drawer `⌃\``).
   - **Mode-Native Left Sidebar:** Switching Major Modes swaps the Left Sidebar cleanly to that mode's native navigation (no cramped `[Threads | Files | Changes]` sub-tabs inside the sidebar). To switch Agent sessions while in a human-driven Major Mode, use the Docked Right Agent header's session switcher, `⌘K`, or return to `agent-mode` (`⌘1`).

4. **Anti-Slop Visual Craft Standards (Non-Negotiable)**
   - **Zero emoji or mixed Unicode glyphs in UI chrome:** Every icon uses a single consistent `1.5px` stroke vector icon set (`apps/web/src/components/icons` / Lucide-grade geometry, pixel-aligned `14–16px`). No `⚡`, `🛡`, `💬`, `⚠`, `⊕`, `⊞` in buttons, tabs, or badges.
   - **95% neutral palette discipline:** Active rows, tabs, and segmented controls use subtle neutral tonal stepping (`rgba(0,0,0,0.05)` light / `rgba(255,255,255,0.06)` dark) — never loud accent-tinted boxes across the chrome. Reserve the accent hue strictly for primary focal actions (e.g., Send button, focus ring, single active indicator).
   - **No boxes-inside-boxes:** Sidebar items are borderless flat rows with quiet hover/active fills (never bordered cards). Avoid nested bordered trays in the top bar; use tonal separation and single `1px` hairlines only where two structural panes meet.
   - **Codex-inspired inset canvas framing:** On desktop, the far-left rail + contextual sidebar share one calm recessed shell surface, while the active workspace canvas sits as a clean inset ground panel (`rounded-[10px]` / `rounded-tl-[10px]` with whisper-soft `1px` edge, optional macOS `vibrancy: "sidebar"`).
   - **Floating Highlights restraint:** Ultra-lightweight, high-whitespace surface (Codex `Outputs / Sources` cadence) — no heavy ALL-CAPS headers, no dense table grids, no decorative borders around every row.
   - **Strict 3-tier typographic luminance & spacing:** Generous breathing room (`16–24px` around content), tabular numerals only on live counters, no gratuitous `10px` micro-badges (`diff`, `Main`, `LaTeX`, `Companion`) unless actionable.
   - **Primitive architecture:** Keep Pika's existing `@base-ui/react` + `apps/web/src/components/ui-shadcn/` primitives (do not introduce a second headless runtime like `vercel-labs/ui`, which only provides unstyled interaction behaviors and does not improve visual craft).

---

## 2. Shell Geometry

```text
┌────┬──────────────┬──────────────────────────────────────────────────────────────────────┐
│ ●  │ [◧]          │  Fix auth token refresh race          [✦ Agent | </> | ✎ | 🌐 | 🖥] ⋯ │ ← 40px macOS hiddenInset
├────┤──────────────┤                                                                      │   (Agent: borderless;
│ ✦  │ Q Filter...  │                                                    ┌──────────────┐  │    Human: 1-row bar)
│ 💬 │              │                                                    │ Highlights   │  │
│ ◷  │ (Contextual  │                 Main Canvas                        │ · Overview   │  │ ← Agent mode only:
│    │  Sidebar:    │                                                    │ · Subagents  │  │   Floating 240px card
│    │  Workspaces  │   • Agent:   ~780px centered thread + Composer     │ · Bg Tasks   │  │   (auto-hides when
│    │  /Chatrooms  │   • Code:    [Monaco / Diff] + [Bottom Term] | [A] │ · 3 Changes  │  │    empty or collapsed)
│    │  /Pika Docs) │   • Writing: [Monaco | Live Preview]         | [A] └──────────────┘  │
│    │              │   • Browser: [CDP Interactive Viewport]      | [A]                   │
│ ◉  │              │   • Desktop: [WebRTC Remote Screen]          | [A]                   │
│ ☾  │              │                                                                      │
│ ⚙  │              │   [A] = Persistent Docked Right Agent (collapsible via ⌘\)            │
└────┴──────────────┴──────────────────────────────────────────────────────────────────────┘
 ^ 44px Activity Rail (no 24px bottom status bar)
```

### 2.1 Far-Left Activity Rail (`44px` fixed width)
- **Top padding on macOS desktop:** Clears native traffic lights cleanly (traffic lights sit in the top-left `40px` header band above the rail + sidebar).
- **Four pure top-level Workbench domains (top):**
  1. **Agents** (`data-rail-domain="agents"`) — Coding **Agents** (`kind !== "conversation"`) across local & remote nodes, organized via instant **Group by** (`Workspace | Project | Machine | Directory | Recents`), plus the 5 Major Modes (`Agent`, `Code`, `Writing`, `Browser`, `Desktop`).
  2. **Conversations** (`data-rail-domain="conversations"`) — Repo-less general AI **Conversations** (`kind === "conversation"`) in an Alma / Cherry Studio-style centered canvas with live `conversationTools` toggles (`Memory`, `Web`, `Browser`, `MCP`), Model/Thinking pickers, and zero code/git/worktree/Major-Mode chrome.
  3. **Chatrooms** (`data-rail-domain="chatrooms"`) — Multi-agent Relay v2 chatrooms grouped cleanly into **Workspace Rooms** (`#ws-*`), **Project Peer Rooms** (`#proj-*`, shown when active `>= 2` or unread/messages), and **Custom Rooms** (`#*`); managed rooms hide delete/topic/add/remove controls while keeping Representative selection enabled.
  4. **Pika** (`data-rail-domain="pika"`) — Embedded Pika Archive & Analytics Dashboard (`Sessions` with `All | Coding | Conversations` kind filter, `Active` with online dot, `Herder runs`, `Memory`, `Statistics`, `Extensions`, `Devices`, `Search`, `Settings`).
- **Utility icons (bottom — replaces both top-right clutter and the old `24px` bottom StatusBar):**
  1. **Node & Connection Health Dot** — Live status dot (muted solid = connected, dashed = reconnecting, amber = needs attention, red = failed). Hover/click opens a crisp popover listing connected nodes, reconnect state, notification opt-in, renderer status, and `pika` version.
  2. **Theme Toggle** — Light/dark toggle.
  3. **Menu / Settings** — Settings, Providers/Models (`ModelsPanel`), Keyboard Shortcuts (`?`), Documentation, and Sign Out.

### 2.2 Mode-Native Contextual Left Sidebar (`228px` default, resizable `200–360px`, collapsible via `[◧]` / `⌘B`)
- **Single-row top control** (eliminates both the old 2-row header stack and any `[Threads | Files | Changes]` sub-tab clutter):
  - **In Agents — adapts automatically to the active Major Mode:**
    - **`agent-mode`:** **Agents Sidebar** with instant **`Group by`** selector (`Workspace | Project | Machine | Directory | Recents`) and `Needs you` pinned cleanly at top:
      - **`Workspace`:** Server-authoritative collapsible Workspace groups (`GET/POST/PATCH/DELETE /api/v1/workspaces`, handling `429 workspace_limit_reached`), active member count, inline **Open Chatroom** action (`#ws-*`), `Ungrouped` bucket, and **Move to Workspace / Ungroup** (`PUT /api/v1/workspaces/agents/:nodeId/:agentId`).
      - **`Project`:** Groups strictly by canonical `projectKey` (`repo:<url>` merges checkouts across machines with subtle Node badges; duplicate basenames disambiguate via trailing parent path or org/host).
      - **`Machine`:** Groups by `nodeId`.
      - **`Directory`:** Groups by `(nodeId, cwd)`.
      - **`Recents`:** Priority status sections (`Needs you`, `Failed`, `Done`, `Working`, `Recents`).
    - **`code-mode`:** **Changes & Explorer** directly (Changed files at top with `+N/-M` counts + collapsible worktree File Tree below — pure VS Code / Zed clarity).
    - **`writing-mode`:** **Files & Document Outline** directly (Overleaf-style `.tex`/`.typ`/`.md` files with Main Document marker + live `\section` / `# Heading` Outline for instant jump).
    - **`browser-mode`:** **Browser Context** directly (Open pages/history, **Pinned DOM Elements**, and live Console/Network errors with one-click `"Fix with Agent"`).
    - **`desktop-mode`:** **Remote Nodes & Displays** directly (Online nodes, Displays selector, active Human Input Lease status, **Saved Frame Snapshots**, and recent clipboard sends).
  - **In Conversations:** Standalone Alma / Cherry Studio sidebar — `+ New Conversation` gated strictly on `welcome.capabilities.includes("conversation")` (shows legacy-node upgrade notice when no capable node is connected; never falls back to `agent.spawn`), search input, collapsible `Pinned` section, and `Recents` list.
  - **In Chatrooms:** Chatroom filter + grouped room list (`Workspace Rooms`, `Project Peer Rooms`, `Custom Rooms`, `Direct Messages`) + `+` create custom room.
  - **In Pika:** Section navigation (`Sessions`, `Active`, `Herder runs`, `Memory`, `Statistics`, `Extensions`, `Devices`, `Search`, `Settings`).

### 2.3 Unified `40px` Top Region (`data-workspace-bar`)
- **`Agent` Perspective (Codex calm — 0 horizontal dividing borders):**
  - Seamless borderless `40px` macOS drag region matching `--ground` (`bg-page`).
  - **Left:** `[◧]` sidebar toggle (when sidebar collapsed) + quiet active thread title + subtle status dot (`data-agent-header-status`) + optional compact worktree chip (`main · pika ⌄`) on hover/click.
  - **Right:** **Single current-mode pill** (`[✦ Agent]`, with a tiny subtle dot if another mode has live activity — freeing `>200px` of top-bar clutter!) + `[Q]` Quick Open + Highlights toggle + `⋯` thread overflow menu (`Compact`, `New Session`, `Archive`, `Stop`, `Delete`, read-only `cwd`/`pid`).
  - **Game-Style Left ↔ Right Magnetic Arc Fan Switcher:** Clicking OR press-holding (`>180ms`) the single mode pill (or pressing the mode switcher shortcut) blooms a minimalist frosted-glass **Horizontal Magnetic Arc Fan** (`Browser ← Code ← Agent → Write → Desktop`). Moving the mouse naturally left or right magnetically magnifies and lifts the focused icon card (`1.14×` spring curve) with **zero subtitle/instruction text clutter** (pure vector icons + 1-word label + subtle live dot). Releasing (on press-drag) or clicking commits immediately; `←`/`→`/`1–5`/`Enter`/`Esc` supported for keyboard flow.
  - **No tab strip in Agent mode** — threads live strictly in the Left Sidebar (`⌘K` / `⌘[` / `⌘]` to jump fast).
- **`Code` Perspective (Strictly 1 `40px` bar, Orca style):**
  - Open file / diff tabs directly in the `40px` bar (`[api.ts ×] [auth.ts (diff) ×] [+]`) + `[Q]` (`⌘P` Quick Open icon, replacing the old 440px search bar) + `[>_]` bottom terminal drawer toggle + perspective switcher + `[◨]` Docked Agent toggle.
- **`Writing` Perspective (Strictly 1 `40px` bar, Overleaf + Orca style):**
  - Open document tabs (`[main.tex ×] [sec2.tex ×]`) + Overleaf layout switch `[Split | Source | Preview]` + compile status badge (`✓ Compiled` / `⚠ 2 errors`) + perspective switcher + `[◨]` Docked Agent toggle.
- **`Browser` Perspective (Strictly 1 `40px` bar):**
  - Fused URL bar + Back/Forward/Reload + **`Take Control` / `Hand Back & Continue`** lease pill + **`Attach Frame` / `Pin Element`** button + perspective switcher + `[◨]` Docked Agent toggle. Zero inner sub-toolbar inside `BrowserTab`.
- **`Desktop` Perspective (Strictly 1 `40px` bar):**
  - Fused node/display label + **`P2P` / `TURN Relay`** transport pill + **`Take Control` / `Hand Back & Continue`** lease pill + **Send Clipboard** popover + **`Attach Frame` / `Crop Region`** button + perspective switcher + `[◨]` Docked Agent toggle. Zero inner sub-toolbar inside `DesktopTab`.

---

## 3. Five Major Modes & Bound Agent Session State

Every session is anchored to **one bound Agent session** `(nodeId, place, agentId)` and carries **one active Major Mode** (`agent-mode | code-mode | writing-mode | browser-mode | desktop-mode`, switchable via `⌘1`–`⌘5` or `⌘K`) plus composable **Minor Modes** (`goal`, `herder`, `swarm`, `companion`, `terminal`). Switching Major Modes never unmounts or resets the bound Agent thread, open Monaco models, or terminal PTYs.

| Major Mode | Shortcut | Mode-Native Left Sidebar | Main Canvas | Right Companion |
| --- | --- | --- | --- | --- |
| **`agent-mode`** (`Agent`) | `⌘1` | **Threads & Worktrees** (Pinned / Recents) | Centered `~680px` Agent trajectory + collapsible Worklog + above-composer Diff Strip + Composer Dock | **Floating Highlights Card** (`224px`, top-right, collapsible: Overview, Subagents, Tasks, Changes) |
| **`code-mode`** (`Code`) | `⌘2` | **Changes & Explorer** (Changed files + Worktree file tree) | Monaco Editor / Diff + Hunk Keep/Revert + Inline Review Notes + collapsible bottom Xterm (`⌃\``) | **Docked Right Agent** (bound session, collapsible `⌘\`, session switcher in header) |
| **`writing-mode`** (`Writing`) | `⌘3` | **Files & Outline** (Project docs + Main doc + Section Outline) | Overleaf-style `[Monaco Source | Live Preview]` (`Split` / `Source` / `Preview`) + compile diagnostics | **Docked Right Agent** (wide `≥1400px`: 3-pane `[Source \| Preview \| Agent]`; narrow: auto-tucks Left Sidebar when Agent opens) |
| **`browser-mode`** (`Browser`) | `⌘4` | **Pages, Pinned & Console** (URLs, pinned DOM selectors, console errors) | Full-bleed CDP live viewport (`BrowserTab`, `view_only` by default) + visual pin overlay | **Docked Right Agent** |
| **`desktop-mode`** (`Desktop`) | `⌘5` | **Nodes, Displays & Snapshots** (Online nodes, displays, lease, captured frames) | Full-bleed WebRTC H.264 `<video>` (`DesktopTab`, `view_only` by default) + region-crop overlay | **Docked Right Agent** |

### 3.1 Agent Mode Floating Highlights Card & Read-Only Descendant Inspector
- Replaces the cramped bottom `AgentLivePanels` strip with a calm, Codex/Antigravity-inspired floating card pinned to the top-right of the Agent canvas (`224px` wide, `12px` radius, `1px solid var(--line)`, subtle surface elevation).
- **Sections (only non-empty sections render; whole card collapses to a tiny `Highlights` chip when minimized or on narrow viewports `<1080px`):**
  - **Overview:** Active runtime modes (`Goal` / `Herder` / `Swarm` chips or Bot permission mode), run state, context meter.
  - **Subagents:** Depth-indented live subagent tree fed by `subagentsTelemetry` (arbitrary depth via `parentSubagentId`/`children`); clicking any Subagent opens the **Read-Only Descendant Inspector** with **ZERO prompt composer** and a typed **Stop Subagent** action (`agent.stopTask { kind: "subagent", subagentId }`) explicitly stating subtree cancellation.
  - **Council:** Active Council deliberations and read-only advisors (`thread.councils`); clicking opens the **Read-Only Descendant Inspector** with **Stop Council** (`agent.stopTask { kind: "council", councilId }`) strictly at the deliberation header (no per-advisor Stop button).
  - **Tasks:** Active `herderRuns` (with clickable read-only steps) and `processes`; **Stop Launch** (`herder_launch`) and **Abort Run** (`herder_run`) appear strictly at the Herder run header (individual Herder steps render read-only with NO per-step Stop button).
  - **Changes:** Live `ChangesStore` file list with `+N/-M` counts; clicking any file switches smoothly to **Code** (or **Writing** for `.md`/`.typ`/`.tex`) on that file's diff while keeping the **same Agent docked on the right**.
- Descendants (Subagents, Herder steps, Council advisors) are strictly ephemeral child executions — they NEVER register as sidebar Agents, Workspace members, or Relay Chatroom members.

### 3.2 Persistent Docked Right Agent
- Renders the exact same `AgentThreadView` (or `DraftThreadView`) in a compact companion layout (`360px` width, compact message padding, full Model/Thinking/Mode Composer Dock).
- Includes a minimal `32px` top strip showing a compact **Thread Switcher dropdown** (jump to another thread without leaving Code/Writing/Browser/Desktop) and a collapse button (`⌘\`).

---

## 4. Deep Bidirectional Agent Integration (The 3 Loops)

### 4.1 Loop A — Human → Agent: Transparent Removable Context Chips
- **Prompt Prefix Cache Invariant (strict):** Dynamic surface context is NEVER written into `systemPromptOptions.sections`. It is appended solely to the outgoing user message payload as structured context blocks / image attachments so Pi's prompt prefix cache holds across turns.
- **Composer Context Strip:** A single quiet row directly above the Composer textarea showing active, removable (`×`) context chips:
  - **Code:** Auto-tracks active file or active editor selection (`[📄 api.ts:42-68 ×]`); `⌘L` or Monaco floating `"Ask Agent"` pins additional snippets.
  - **Writing:** Auto-tracks active `.md`/`.typ`/`.tex` file/selection OR the **clicked preview paragraph** resolved via SyncTeX / Tinymist source spans (`[✎ sec2.tex:L18-L24 · Preview ×]`). When compilation fails, displays a prominent one-click `[⚠ 2 compile errors · Fix with Agent]` action that attaches the exact parsed compiler error + surrounding lines.
  - **Browser:** Auto-tracks active URL + page title (`[🌐 localhost:5173/login ×]`). Visual frames are **strictly on-demand** (never sent silently on every turn): clicking **Attach Frame** or **Pin Element** adds a removable `[🖼 Browser frame · button.submit ×]` chip containing the cropped/annotated frame + CDP DOM selector & bounding box.
  - **Desktop (WebRTC):** Auto-tracks node/display metadata (`[🖥 wangminhus-Mini · Display 1 ×]`). Clicking **Attach Frame** or **Crop Region** captures the current `<video>` frame (with optional drag-box crop + normalized coordinates `x,y,w,h`) as a removable `[🖼 Desktop crop (0.42,0.18) ×]` chip.

### 4.2 Loop B — Agent → Human: Auto / Review Modes + Hunk Keep/Revert + Inline Review Comments
- **Auto vs Review aligned to real Pi execution modes:**
  - **Auto (Direct / Unattended Bot `full-access`):** Agent writes directly to the worktree; Monaco updates live via `pushEditOperations` (preserving undo history), and Writing Studio auto-recompiles the live preview on file change.
  - **Review (`Interactive`):** Real Pi tool-approval gate (`standing-approval` / interactive approval cards) governs edits before execution.
- **Post-edit Hunk Keep/Revert (both modes):**
  - Inside Monaco Diff views (`Code` and `Writing` diff), each changed hunk offers inline **Keep** / **Revert** controls (revert applies inverse hunk cleanly to disk via existing `files.write` / git checkout hunk).
- **Orca / Overleaf Batched Inline Review Comments → Agent:**
  - Clicking the gutter or selecting lines in any Monaco file/diff (Code or Writing) opens a lightweight inline comment box (`Add review note…`).
  - Comments accumulate in a quiet review queue chip (`3 review comments · Send to Agent`), letting the user mark multiple issues across one or more files and dispatch them in **one structured turn** (`file:line` + snippet + user comment) so the Agent fixes all of them together.

### 4.3 Loop C — Visual Co-Pilot Handoff (`Browser` & `Desktop`)
- Both `BrowserTab` and `DesktopTab` keep their existing `view_only` safety default (`0` pointer/keyboard forwarding until explicit `Take Control`).
- When the Agent enters `waiting` / `approval` while a Browser or Desktop view is open, a subtle non-blocking banner surfaces: **`Agent waiting · Take Control`**.
- While the user holds the Human Lease, the primary action changes to **`Hand Back & Continue`** (plus secondary `Hand Back Only`): clicking **`Hand Back & Continue`** releases the `browser.control` / `rtc.control` lease AND automatically submits a concise resume prompt to the Docked Right Agent in one click.

---

## 5. Writing Studio Architecture (`Markdown` / `Typst` / `LaTeX`)

### 5.1 Supported Formats & Engines
| Format | Detection | Compiler / Renderer | Bidirectional Sync |
| --- | --- | --- | --- |
| **Markdown** (`.md`, `.mdx`) | Client-side | Live `react-markdown` + `remark-gfm` + KaTeX math + Mermaid diagrams | AST source-line data attributes (`data-source-line`) for scroll sync + click-in-preview → jump Monaco line / quote to Agent |
| **Typst** (`.typ`) | `pika-node` auto-detects `tinymist` (preferred) or `typst` CLI | Incremental SVG pages via `tinymist` preview / debounced `typst compile --format svg` (or PDF) on save | Source-span click in SVG preview → `file:line:col` jump & Agent quote; cursor follow from Monaco |
| **LaTeX** (`.tex`) | `pika-node` auto-detects `latexmk` (preferred), `tectonic`, or `pdflatex` | Compiles designated **Main Document** (auto-detected via `\documentclass`, user-overridable per worktree) with `-synctex=1` → PDF.js canvas preview | `synctex view` (Monaco → PDF highlight) & `synctex edit` (Cmd/Double-click PDF → Monaco line & Agent quote) |

### 5.2 Protocol & Daemon Additions (`packages/protocol`, `packages/pika-node`)
- `writing.detect` (`{ cwd }`) → available engines (`typst`, `tinymist`, `latexmk`, `tectonic`, `pdflatex`, `synctex`) + detected main `.tex`/`.typ` candidates.
- `writing.compile` (`{ cwd, entryFile, engine?, format?: "svg" | "pdf" }`) → `{ ok, durationMs, artifacts: [{ page, mimeType, data | path }], diagnostics: [{ file, line, col?, severity: "error" | "warning", message, excerpt? }], hasSynctex }`.
- `writing.sync` (`{ cwd, entryFile, direction: "forward" | "inverse", file?, line?, col?, page?, x?, y? }`) → resolved target coordinates/span (for both SyncTeX and Tinymist).
- All compile jobs run sandboxed inside the target worktree with strict path validation (no escaping worktree root), timeout guards, and single-flight debouncing (cancelling stale in-flight compiles on rapid edits).

### 5.3 Diagnostics & Preview UX
- **Parsed Compile Diagnostics:** Never forces reading raw `.log` walls; groups errors/warnings with clickable `file:line`, highlights offending lines in Monaco markers, and places a one-click **`Fix with Agent`** button on every error (plus **`Fix all errors`** in the drawer header).
- **Preview Toolbar (inline inside preview corner, zero extra full-width bar):** Zoom (`-` / `100%` / `+` / `Fit`), page indicator (`3 / 12`), manual **Recompile** (`⌘⏎`), **Main Document** selector, and **Export PDF**.

---

## 6. Four-Phase Delivery Plan

Each phase is independently verifiable (`pnpm run lint`, `pnpm run typecheck`, `pnpm test`, `pnpm run test:desktop:e2e`, real screenshot QA) and immediately installed into `/Applications/pika.app` via `pnpm run build:desktop:install` for live dogfooding before starting the next phase.

### Phase 1 — Unified Desktop Shell & Zero-Chin Chrome
- **Goal:** Eliminate all stacked top bars (`112px → 0px/40px`) and the `24px` bottom status bar, embed Pika Dashboard inside the Activity Rail, and ship the Agent Floating Highlights Card.
- **Key Deliverables:**
  - `ActivityRail.tsx` (`44px` far-left rail: `Workspaces` / `Chatrooms` / embedded `Pika Dashboard` + bottom health dot popover, theme, settings/shortcuts/sign-out).
  - Slimmed single-row Contextual Sidebar (`AgentRail.tsx` + embedded `PikaSidebar` / `ChatroomsSidebar`).
  - Borderless `40px` macOS `hiddenInset` top strip in `Agent` mode & single-row `40px` bar in non-Agent views (removes `WorkspaceHeader`, replaces 440px `Go to file…` bar with `⌘P` icon button, removes `WorkspaceStatusBar`).
  - `FloatingHighlightsCard.tsx` (`Overview`, `Subagents`, `Background Tasks`, `Changed Files`) replacing bottom `AgentLivePanels`.
  - Updated unit & Electron Playwright E2E selectors + fresh light/dark screenshots.

### Phase 2 — Multi-Media Perspectives (`Code`, `Browser`, `Desktop`) + Docked Agent + Review Loop
- **Goal:** Turn Pika into a seamless multi-media co-pilot across existing `CodeEditor`, `BrowserTab`, and `DesktopTab`.
- **Key Deliverables:**
  - `Perspective` state (`agent | code | writing | browser | desktop`, `⌘1`–`⌘5`) & persistent **Docked Right Agent** panel (`⌘\`, thread switcher dropdown).
  - `Code` perspective: top-bar file/diff tabs, sidebar `Threads | Files | Changes` switch, collapsible bottom Xterm drawer (`⌃\``), clickable Changed Files → Code Diff.
  - `Browser` & `Desktop` perspectives: fused `40px` bar controls, **`Hand Back & Continue`** lease handoff, on-demand **Attach Frame**, and click/box **Visual Pin** (plus lightweight `browser.inspect` CDP selector RPC in `pika-node` for Browser element picking).
  - **Composer Context Chips** (`api.ts:L42-L68 ×`, visual pins) + **Hunk Keep/Revert** + **Batched Inline Review Comments → Agent**.

### Phase 3 — Overleaf / Tinymist-Grade Writing Studio (`Markdown` / `Typst` / `LaTeX`)
- **Goal:** Deliver a first-class academic & technical writing environment with live preview, bidirectional sync, and Agent co-writing.
- **Key Deliverables:**
  - Protocol + `pika-node` `writing.detect`, `writing.compile`, and `writing.sync` RPCs (supporting `tinymist`, `typst`, `latexmk`, `tectonic`, `pdflatex`, `synctex`) with unit tests.
  - `WritingStudioView.tsx`: Overleaf `[Split | Source | Preview]` layout, responsive 3-pane `[Source | Preview | Agent]` auto-collapse, Markdown live GFM + KaTeX + Mermaid renderer with line-anchored scroll/click sync, SVG/PDF preview canvas with SyncTeX / source-span click-to-source & quote-to-Agent, Main Document picker, and parsed compile diagnostics with **`Fix with Agent`**.

### Phase 4 — Visual Craft, Native macOS Feel & Anti-Slop Refinement
- **Goal:** Dedicated polish pass auditing every screen, state, micro-interaction, and pixel against Codex / Orca / Linear craft standards — zero AI-slop artifacts.
- **Key Deliverables:**
  - **Iconography & Badge Purge:** Replace every stray Unicode/emoji glyph and gratuitous micro-pill across Workspace, Composer, Diffs, Writing, Browser, and Desktop with a single unified `1.5px`-stroke icon grammar.
  - **Tonal Palette, Inset Canvas & macOS Native Polish:** Tune light/dark luminance contrast, inset canvas corner radius & hairlines, optional macOS `vibrancy` on the recessed sidebar/rail, crisp hover/focus/press states, and smooth `120–180ms` layout transitions (sidebar collapse, docked Agent slide, Floating Highlights reveal, Composer height).
  - **Typography & Empty/Loading/Error States:** Polish reading-column line rhythm, code/diff typography, skeleton/empty canvases (Draft thread, empty repo, offline node, compile errors), and keyboard focus rings across all 5 perspectives.
  - **Side-by-Side Visual Audit:** Automated Playwright screenshot matrix across all 5 perspectives × Light/Dark × 1280px/1512px widths, reviewed pixel-by-pixel before final notarized release.
