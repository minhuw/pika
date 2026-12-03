---
name: Workspace
description: Workspace's design system, for /workspace/* (terminals, files and agents on the owner's nodes); applies to apps/web/src/pages/Workspace.tsx and apps/web/src/nodes/**, scoped under the [data-workspace] root on top of the unified semantic tokens in apps/web/src/styles.css. Excludes /docs/* (DESIGN.md) and the rest of the pika dashboard.
colors:
  dk-ground: "#fcfcfd"
  dk-chrome: "#f1f3f5"
  dk-line: "#dde1e6"
  dk-line-strong: "#c3c9d0"
  dk-code: "#eceff2"
  dk-raised: "#ffffff"
  dk-menu-line: "rgb(22 26 31 / 0.16)"
  dk-menu-hi: "rgb(90 70 200 / 0.13)"
  dk-tip: "#23282e"
  dk-tip-ink: "#f1f3f5"
  dk-ink: "#161a1f"
  dk-ink-2: "#4f5863"
  dk-ink-3: "#626a74"
  dk-accent: "#5a46c8"
  dk-on-accent: "#ffffff"
  dk-needs: "#b25e00"
  dk-needs-ink: "#8f4b00"
  dk-failed: "#c4321f"
  dk-failed-ink: "#b02a19"
  dk-on-failed: "#ffffff"
  dk-done: "#1d8a4a"
  dk-done-ink: "#16703b"
  dk-working: "#2b71b8"
  dk-working-ink: "#22609e"
  dk-dark-ground: "#111417"
  dk-dark-chrome: "#171a1e"
  dk-dark-line: "#262b31"
  dk-dark-line-strong: "#383f47"
  dk-dark-code: "#1d2126"
  dk-dark-raised: "#1f2328"
  dk-dark-menu-line: "#383f47"
  dk-dark-menu-hi: "rgb(165 150 255 / 0.2)"
  dk-dark-tip: "#e4e7eb"
  dk-dark-tip-ink: "#111417"
  dk-dark-ink: "#e4e7eb"
  dk-dark-ink-2: "#a6aeb8"
  dk-dark-ink-3: "#8a929c"
  dk-dark-accent: "#a596ff"
  dk-dark-on-accent: "#111417"
  dk-dark-needs: "#f2a33a"
  dk-dark-failed: "#ff7a6b"
  dk-dark-on-failed: "#111417"
  dk-dark-done: "#4fc47f"
  dk-dark-working: "#6cb0ea"
typography:
  dk-ui:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif'
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.45
  dk-row-title:
    fontFamily: "{typography.dk-ui.fontFamily}"
    fontSize: "13px"
    fontWeight: 500
    lineHeight: 1.45
  dk-section-label:
    fontFamily: "{typography.dk-ui.fontFamily}"
    fontSize: "12px"
    fontWeight: 600
    lineHeight: 1.45
  dk-meta:
    fontFamily: "{typography.dk-ui.fontFamily}"
    fontSize: "11.5px"
    fontWeight: 400
    lineHeight: 1.45
  dk-mono:
    fontFamily: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace'
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.2
rounded:
  dk-small: "2px"
  dk-control: "3px"
  dk-bar-control: "4px"
  dk-menu: "6px"
  dk-dialog: "8px"
spacing:
  dk-1: "4px"
  dk-2: "8px"
  dk-3: "12px"
  dk-row-y: "5px"
  dk-child-indent: "18px"
components:
  dk-rail-row:
    textColor: "{colors.dk-ink}"
    typography: "{typography.dk-row-title}"
    padding: "5px 12px"
  dk-section-header:
    textColor: "{colors.dk-ink-2}"
    typography: "{typography.dk-section-label}"
    height: "28px"
  dk-row-action:
    backgroundColor: "{colors.dk-chrome}"
    textColor: "{colors.dk-ink-2}"
    rounded: "{rounded.dk-control}"
    size: "22px"
  dk-view-toggle:
    textColor: "{colors.dk-ink-2}"
    rounded: "{rounded.dk-control}"
    height: "24px"
  dk-tab-active:
    backgroundColor: "{colors.dk-ground}"
    textColor: "{colors.dk-ink}"
  dk-app-bar:
    backgroundColor: "{colors.dk-chrome}"
    height: "40px"
  dk-status-bar:
    backgroundColor: "{colors.dk-chrome}"
    textColor: "{colors.dk-ink-2}"
    typography: "{typography.dk-meta}"
    height: "24px"
  dk-bar-button:
    textColor: "{colors.dk-ink-2}"
    rounded: "{rounded.dk-bar-control}"
    size: "28px"
  dk-menu:
    backgroundColor: "{colors.dk-raised}"
    rounded: "{rounded.dk-menu}"
    padding: "4px"
  dk-menu-item:
    backgroundColor: "{colors.dk-menu-hi}"
    textColor: "{colors.dk-ink}"
    typography: "{typography.dk-ui}"
    height: "26px"
    padding: "0 8px 0 6px"
    rounded: "{rounded.dk-bar-control}"
  dk-menu-header:
    textColor: "{colors.dk-ink-3}"
    typography: "{typography.dk-meta}"
  dk-button-primary:
    backgroundColor: "{colors.dk-accent}"
    textColor: "{colors.dk-on-accent}"
    rounded: "{rounded.dk-bar-control}"
    height: "28px"
  dk-button-secondary:
    backgroundColor: "{colors.dk-raised}"
    textColor: "{colors.dk-ink}"
    rounded: "{rounded.dk-bar-control}"
    height: "28px"
  dk-tooltip:
    backgroundColor: "{colors.dk-tip}"
    textColor: "{colors.dk-tip-ink}"
    rounded: "{rounded.dk-bar-control}"
---

# Design System: Workspace

## Overview

**Creative North Star: "The work is the ground; only status speaks in colour."**

Workspace (`/workspace/*`; legacy `/deck/*` redirects) is an **agent-first** Operate surface for the owner's headless `AgentSession` threads across every physical node, organized in `AgentRail` / `Inbox` sorted by what needs attention, beside split tab groups of agent transcripts, files, diffs, and auxiliary `ShellTab`, `BrowserTab`, and `DesktopTab` panes, with Explorer and Changes on the right. Used for hours at a time next to a real editor and terminal in both themes, it behaves like a native desktop app (Zed, VS Code, Orca) rather than a web page: it fills the window with its own frame, keeps cool neutral grounds, spends one accent solely on "where you are", and reserves four status colours for status alone.

It is scoped. `docs/specs/DESIGN.md` (Swiss Typographic Concordance) owns `/docs/*`; the rest of the pika dashboard keeps its monochrome identity, where red is the only colour. Both Dashboard and Workspace share one semantic token set in `apps/web/src/styles.css` and one stock Base UI primitive layer in `apps/web/src/components/ui-shadcn/`; `[data-workspace]` in `apps/web/src/nodes/chrome/workspace.css` adds only the Workspace desktop-chrome overrides (font, cursor/selection, status ring, compact control height).

**Name in one place.** The name "Workspace" lives in `apps/web/src/nodes/chrome/tokens.ts` (`WORKSPACE`), the scoped chrome stylesheet is `apps/web/src/nodes/chrome/workspace.css`, and the root attribute is `data-workspace` (`WORKSPACE_ROOT`). The route is `/workspace` and the dashboard band's tab says "Workspace"; "node" stays the word for a machine.

**Key characteristics**

- Cool neutral grounds: the work (terminal, editor, active tab) on the lightest ground, chrome (rail, Explorer, tab strips) one step down. No shadows for structure; one-pixel lines.
- One accent, an indigo violet (`dk-accent`), for selection, focus, the active tab and group, splitter focus and drop targets, menu highlights (as a tint), a dialog's primary action, the terminal's selection and search, and Monaco's cursor. It never marks a status.
- Status colours, reserved: needs you amber, failed red, done green, working blue; idle and quiet are ink. Every status also has its own glyph shape, so colour is never the only cue.
- The system UI face at 13px, 11.5px metadata, tabular numerals; monospace only for terminals, code, and the browser key.

## Colors

Restrained strategy: tinted neutrals plus one accent; colour does the status job and nothing else.

| Role | Light | Dark | Use |
| --- | --- | --- | --- |
| Ground `dk-ground` | `#fcfcfd` | `#111417` | Terminal and editor background, active tab, page |
| Chrome `dk-chrome` | `#f1f3f5` | `#171a1e` | Rail, Explorer, tab strips, row-action chips |
| Line `dk-line` / `dk-line-strong` | `#dde1e6` / `#c3c9d0` | `#262b31` / `#383f47` | Hairlines; strong for control frames and splitter hover |
| Ink `dk-ink` / `dk-ink-2` / `dk-ink-3` | `#161a1f` / `#4f5863` / `#626a74` | `#e4e7eb` / `#a6aeb8` / `#8a929c` | Text; secondary; receded (quiet rows, times, `branch · project · node`) |
| Accent `dk-accent` | `#5a46c8` | `#a596ff` | Location and focus only; `dk-accent-soft` (11% / 15%) for the selected row and worktree card |
| Needs you | glyph `#b25e00`, text `#8f4b00` | `#f2a33a` | Waiting dialogs, questions, logins; "Needs you" header when non-empty |
| Failed | glyph `#c4321f`, text `#b02a19` | `#ff7a6b` | pi's error status, a nonzero exit, a node that needs attention |
| Done | glyph `#1d8a4a`, text `#16703b` | `#4fc47f` | Finished since last seen; the unread dot |
| Working | glyph `#2b71b8`, text `#22609e` | `#6cb0ea` | The working ring and header badge |

Contrast, measured against ground and chrome: ink 17.0 / 15.7, ink-2 7.0 / 6.5, ink-3 5.3 / 4.9, accent 6.5 / 6.0, the `-ink` status tones ≥ 5.5 in light; in dark every text token is ≥ 5.5 on both grounds. White on the light accent is 6.7:1, ground on the dark accent 7.4:1.

Inside the root, semantic tokens (`--color-page`, `--color-chrome`, `--color-ink`, `--color-muted`, `--color-line`, `--color-accent`, `--color-needs`, `--color-failed`, `--color-done`, `--color-working`, …) live centrally in `apps/web/src/styles.css` with desktop-chrome overrides under `[data-workspace]` in `apps/web/src/nodes/chrome/workspace.css`. Text selection uses the soft accent; focus rings use the accent; scrollbars are ink at 22%.

The terminal and Monaco take the same values as literals from `WORKSPACE_TOKENS` (`apps/web/src/nodes/chrome/tokens.ts`); `tests/node-rail.test.tsx` fails if they drift from the CSS. Terminal selection is the accent over ground at 20% (light) / 30% (dark); search matches at 22%, the active match at 50%. Monaco adds the accent cursor and focus border, the chrome as current-line highlight, and line numbers at ink-2 over ground at 70%.

**Named rule — Status Is Reserved.** Amber, red, green and blue appear only on a status glyph, a status label, the attention line under a row, or a count of those. A control, a selection, a link, or decoration never uses them. The accent never means a status.

## Typography

One family: the platform UI face (`system-ui`, SF on macOS), because this page sits beside the user's own editor and terminal and should read like them. Aileron, the dashboard's face, stays outside the root.

| Role | Size / weight | Where |
| --- | --- | --- |
| UI | 13px / 400, line-height 1.45 | Base inside the root |
| Row title | 13px / 500; 600 when unread or selected; 400 in ink-3 when quiet | Agent rows, project headings (600), worktree cards |
| Section label | 12px / 600, ink-2, sentence case | Needs you, Failed, Done, Working, Quiet |
| Meta | 11.5px / 400, ink-3, tabular numerals | `branch · project · node`, a card's branch, times, counts, attention line |
| Mono | 13px | xterm, Monaco, the browser key |

No uppercase tracking, no eyebrow labels. Times and counts are `tabular-nums` so ticking values do not jitter.

## Density and layout

- App bar 40px, status bar 24px; panel headers (rail, workspace breadcrumb, Explorer/Changes switch) and tab strips 36px, so their bottom lines meet; controls in the bars 28px.
- Rail 280px by default, 220–500 resizable; Explorer 300px. Rail header 36px; section headers 28px; agent rows two lines (title, then `branch · project · node` or the attention text) at 5px vertical padding, about 40px; activity rows 24px, indented 18px from their agent's text.
- Spacing steps of 4px; rows use 12px side padding. In the Projects view: project headings 12px (after the chevron), checkout rows 24px, worktree cards 32px, their agents 44px.
- Rows draw with `content-visibility: auto` (`contain-intrinsic-size: auto 40px`), so a long rail lays out only what is on screen.
- Radius 2–3px on controls only; rows, sections, tab strips and panels are square.

## The rail

### Status view (the default): the inbox

One list for every agent on every node, in sections by what the user has to do (`apps/web/src/nodes/workspace/inbox.ts`):

| Section | An agent is here when | Right slot | Second line |
| --- | --- | --- | --- |
| Needs you | Merged state `waiting`: OSC 7501 `blocked`, the bridge waiting, or a waiting activity | Kind (Permission / Question / Login) in needs ink, then age | The dialog's message, or "<activity> is waiting" |
| Failed | pi's program status `error`, or exited with a nonzero code | Age | The error message, or "Exited with code N" |
| Done | Idle and unread (finished since last seen) | Age; title semibold with a green dot | `branch · project · node` |
| Working | Busy (pi's turn or background activities) | Ticking elapsed time, `2m14s` | `branch · project · node`, or "No update in 34m" when stale |
| Quiet | Idle and seen, or ended by itself (exit 0 or a signal) | Age, or "Exited" | `branch · project · node` |

- **Order:** within a section, newest return to the user first (T3 Code's `sortInboxThreadsByReturn`); Working keeps terminal creation order so it does not shuffle as agents take turns.
- **Exit grace:** an agent that stops working stays in Working for 2 s (T3's `WORKING_EXIT_GRACE_MS`), so pi idling between a turn and its retry, compaction or queued message does not flicker it out. Needing the user, failing, or exiting show at once.
- **Pointer hold:** while the pointer is over the list, rows keep their places (a changed glyph still updates); they move when it leaves.
- **Selection hold:** an agent the user opens from Done stays in Done, marked seen, until they move to another agent.
- **Staleness:** a Working agent whose status has not changed for 30 min shows a dashed still ring and "No update in …" (Orca's freshness rule).
- **Sections:** header with chevron, label and count; empty sections hide, except Needs you, which says "Nothing needs you". Quiet starts folded; folding is remembered (`pika.nodes.rail`).
- **Row:** status glyph, label (pi session name, else terminal title, else program, else "Shell"), right status slot, second line. The second line names its worktree's branch and its project (a folder's project alone; a terminal in no listed worktree, its folder's name). Click: switch to the agent's worktree, activate its tab, focus its pane, mark it seen.
- **Hover actions** replace the status slot in place, without moving anything: Close pane (only when the agent has a pane in a workspace), and Kill, or Remove for an exited terminal. They also show on keyboard focus.
- **Background activities** (subagents, Herder steps, from a live bridge) list under their agent, waiting first, up to four, with progress and elapsed time, then "N more"; clicking one opens the agent.
- **Nodes:** a compact strip at the top lists every node with its link state; it is the way to a node with no agents and to pairing. Rows of a node that is not connected show at 60% opacity with the state on the row (Orca's disconnected host). Chosen over a per-row marker only because a node with no agents would otherwise be unreachable from the rail.

### Projects view

The toggle in the rail header switches to Orca's levels: node → project → checkout → worktree card → agents (`NODE.md`, "Checkouts"). A node reports checkouts (a repository's common dir with its worktrees, or a plain folder); the server's project key (`POST workspace/project-keys`, asked in batches and kept for the page) groups them, so clones of one remote are one project and a fork is another. A checkout whose key is not known yet joins the others of its repository for now; one with no key is a project of its own.

- **Node header:** link glyph and state; folds in this browser.
- **Project heading (28px, 13px/600):** chevron, the server's name for the project (`workspace/projects`) else its first checkout's name, the path of its only checkout, and, folded, its strongest status glyph and agent count (T3's aggregated dot). A click folds it; the server keeps folding for every browser (a project without a key folds in this browser). F2 or Rename Project… names it on the server. Its menu: New Worktree… (a submenu of checkouts when there are several; only checkouts that can make worktrees, git with a main worktree, so never a folder or a bare repository), Rename Project…, Collapse, Copy Repository URL; with one checkout, that checkout's items too.
- **Checkout row (24px, monospace path in ink-2):** only when the node has two or more checkouts of the project; otherwise the heading stands for it. Menu: Rename on <node>…, Worktree Settings… (where new worktrees go, the base, a setup script; not for a folder or a bare repository), Reveal in Explorer, Copy Path, Keep in Workspace (one found on its own), Remove from Workspace (hidden on the node, with a five-second Undo).
- **Worktree card (two lines):** the folder's name with `detached`, `locked`, `prunable` markers, then the branch (or short commit) in monospace with a branch glyph; the main worktree first. A click shows its workspace. Menu: New Terminal, New pi Agent, Reveal in Explorer, Copy Path, Copy Branch Name, Remove Worktree… (linked ones only).
- **Agents** sit under the card of the worktree their node places them in (the shell's live cwd), in the inbox's order. Terminals in no listed worktree go under the node's "Other" card.
- **Shown:** projects with agents, the one on screen, and checkouts added by hand; the rest wait behind "N more projects". The filter matches agents and project names, paths, and branches.

Split layouts are kept per worktree (`node + checkoutId + worktreePath`, workspace store version 2; the old per-project layouts are dropped).

### Keyboard

Arrow keys move between rows without opening them, Home/End jump, Right unfolds or enters, Left folds or goes to the parent (T3's `sidebarTree`, ported in `rail-tree.ts`). The page shortcuts walk the same order: next/previous agent, and next agent needing you.

### Badge and title

With the rail hidden, its button carries a badge: the needs glyph and the count of agents needing you or failed, else the working ring and the working count (Orca's activity badge). The tab title counts waiting and done agents, else working ones: `(2 waiting, 1 done) pika`, `(3 working) pika`.

## Glyphs and motion

One shape per state, 12px (after Orca's `AgentStateDot`): needs you, a filled question bubble; failed, a filled disc with a cross; done, a filled disc with a check; working, a ring open at the top; stale, a dashed ring; idle, a hollow dot; exited, a short dash. Node links: solid dot online, turning ring connecting, filled warning triangle on error, struck circle offline, dashed dot unpaired.

The working ring turns in twelve steps per second, every ring in phase (Orca's day-long `steps()` keyframe with each ring's start anchored at 0), and stands still under `prefers-reduced-motion`. There are no spinners and no other looping motion; the chevron rotates 90° on fold (no transition under reduced motion). Elapsed and relative times come from one shared clock: every second while anything works, every 30 s otherwise.

## The frame

Workspace is an app of its own inside pika: its route renders outside the dashboard's `Layout`, so the black sign band and the colophon are gone and nothing scrolls the page (`apps/web/src/nodes/chrome/Chrome.tsx`).

- **App bar (40px, chrome):** the app menu on the left (the pika mark, "Workspace", a chevron), opening every other pika section, Settings, Documentation, Keyboard shortcuts and Sign out; "Go to file…" with its shortcut in the middle (quick open, disabled until a node is connected); on the right the agent-list and explorer toggles (a window glyph whose panel fills while it shows; the list's toggle carries the inbox badge while hidden), a hairline, shortcuts `?`, and the theme.
- **Status bar (24px, chrome, meta type):** the browser socket (Connected, Connecting…, Reconnecting…), nodes online, "N need you" in needs ink and "N working", then "Turn on notifications" until the browser has been asked, and the server's build.
- **Workspace breadcrumb (36px):** the place (`branch · project`) is a menu button listing the node's worktrees under their projects (checked) and "Other terminals"; then the node, the pane's session, the focused pane's state; New terminal as a `+` icon button with its shortcut in the tooltip.
- **Rail header:** "Agents" and the Status/Projects switch; the shortcuts button and socket state moved to the bars.

## Desktop conventions

- **Cursor and selection:** the arrow everywhere, including buttons, tabs, rows and tree items; the I-beam only over text fields and selectable text. Chrome does not select: the root sets `user-select: none`, and inputs, code, `kbd`, and anything marked `data-selectable` select again (commands, fingerprints, the build).
- **Focus:** rings for the keyboard only (`:focus-visible`); a click leaves none.
- **Primitives:** menus, tooltips, dialogs, confirmations, the Add Repository completion list, the undo notice, buttons, badges, skeletons, collapsibles, toggle groups, text fields and checkboxes are stock shadcn/ui components on Base UI (`@base-ui/react`) in `apps/web/src/components/ui-shadcn/`, styled with the shared semantic tokens from `apps/web/src/styles.css`; Base UI does the keyboard, focus, dismissal, placement and ARIA. They portal into the Workspace root (`PortalContainer`), so `[data-workspace]` overrides reach them. Nothing hand-rolls a menu, a bubble or a modal frame any more.
- **One menu (`Menu.tsx`, data drawn by `ui-shadcn/dropdown-menu.tsx`)** for every context menu and drop-down, drawn like a native one (macOS, Zed, VS Code):
  - **Sheet:** `dk-raised`, a 1px `dk-menu-line` hairline, 6px radius, the soft two-layer `dk-shadow`, 4px inside; 220–380px wide.
  - **Rows:** 26px, 13px text in full ink, 6px/8px side padding, 4px radius. A 16px icon column always comes first (the item's 14px icon in ink-2, the check of a chosen one, or blank), then the label, a hint in ink-3 at 12px that truncates first (a worktree's path), the shortcut right-aligned in ink-3 tabular figures, and a chevron for a submenu.
  - **Highlight:** the accent tint `dk-menu-hi` (13% light, 20% dark) with the text staying ink, whether the pointer or the keyboard put it there; the item whose submenu is open stays highlighted. Destructive items (Kill, Remove, Re-pair…) are failed ink with a failed-ink icon, highlighted or not.
  - **Groups:** separators are inset hairlines with 4px above and below; a header names the items under it (11.5px, 600, ink-3, aligned with the labels) and makes them a `group` for assistive technology. A note is one line of ink-2 text where there is nothing to choose.
  - **Disabled is rare.** A menu is never a list of disabled items. What cannot apply here is left out (splits for a group's only tab, Close Others with nothing to close, a fingerprint never pinned); a node that is not connected leaves out everything that needs it and the menu says so once, in a note ("node01 is not connected"). An item stays disabled only when that teaches something, today only "Update pika-node on X to use this". Disabled text is ink at 40%; the item can still be highlighted (with a hover tint, not the accent), and its reason shows once, in a tooltip bubble beside the menu, and is the item's `aria-describedby`; never a second line under every item.
  - **Placement:** under the button or row that opened it, or with its corner at the pointer for a context menu (a virtual anchor); it flips above or to the left rather than run off the window, 4px from its edge.
  - **Submenus** open beside their item, first rows level (flipping left at the window's edge), when the pointer rests on it, on a click, or with Right, Enter or Space; Left or Escape closes one and returns to its item.
  - **Keyboard:** opened from the keyboard (Enter on its button, the menu key, Shift+F10), focus starts on the checked or first enabled item; opened by the pointer, nothing is highlighted until an arrow or the pointer picks a row, as on the desktop. With only a note the sheet itself takes focus, so Escape still works. Arrows wrap, a letter jumps by label, Enter/Space choose, Escape closes and returns focus. A chosen item returns focus where it was before it runs, so the item may move it on (a dialog, a file). A press outside the menu and its submenus (leaving focus where the press puts it), a resize or the window losing focus closes it; opening one closes any other; pressing the button that opened it closes it. Context menus exist on tabs, agent rows, project headings, checkout rows, worktree cards, nodes and tree items.
  - **The rail's "+"** targets a node: the node on screen (or the only connected one) without asking, under a header naming where things land ("atlas · main · mac") when there is a worktree on screen or another node; the worktree on screen is the default, and New Worktree… (of its checkout) appears only there. Other connected nodes follow as submenus under "Other nodes". With no node on screen and up to four connected, each is a group under its name, so one choice picks node and action; beyond four, one submenu per node. With none connected, it offers "Pair <node>…" for each unpaired node, or says which nodes are not connected.
- **Buttons:** 28px, 4px radius. In dialogs they are `ui-shadcn/button.tsx` (`default` the accent, as a desktop's default button: Add Repository, Create Worktree; `outline` framed in `dk-line-strong` on `dk-raised`; `ghost` quiet; `destructive` a `dk-failed` fill with `dk-on-failed` text: Kill, Remove Worktree, Forget the Key). Elsewhere the shared `BUTTON` set is re-toned to the same look through its `ui-button*` names. Text fields are 28px, `dk-line-strong`, turning accent with a soft accent ring on focus; checkboxes are 14px boxes filled with the accent when checked.
- **Tooltips (`Tooltips.tsx`)** replace `title`: an inverse bubble (`dk-tip`) after 600ms, at once while another just showed, with the action's shortcut beside the name; hidden on press, key, scroll, or leaving; never on touch. One Base UI tooltip, anchored to the control under the pointer, serves every `data-tip`: below it, above at the window's bottom, kept 4px inside the window. The bubble is `aria-hidden`; every control keeps its own accessible name.
- **Dialogs** are sheets like the menus (8px radius, raised surface framed in strong line, the same shadow) over a 30% (dark: 50%) backdrop, named by their title and described by their first line. Focus goes to the first field, or to Cancel in a confirmation, stays inside, and returns when they close; Workspace's shortcuts stand still while one is open (the popup says `aria-modal`). Escape cancels unless an action is in flight. A press on the backdrop cancels a dialog but not a confirmation (`role="alertdialog"`: kill, close unsaved, remove a worktree, forget a key). New Worktree shows the branch (as typed) and the folder it lands in (`<location>/<repo>-<slug>`) as the name is typed, starts from the checkout's base, and opens the setup script's terminal when the node starts one (see "Setup terminals"). Remove Worktree keeps the branch unless "Also delete branch" is checked; when terminals run in it, the node refuses and the button becomes "Stop N terminals and Remove"; git's refusal (changes, untracked files, a lock) shows in place. Add Repository lists the node's folders under its field (Base UI Autocomplete): arrows pick, Tab or Enter or a click completes, Enter with nothing picked adds the path.
- **The undo notice** (after Remove from Workspace) is a Base UI toast at the bottom left, above the status bar: the message, Undo in the accent, five seconds held while the pointer or focus is on it, announced politely; a failed undo replaces the message.
- **Glyphs** are drawn SVG (chevrons, the panel toggles, the diff arrows), never Unicode triangles or arrows.
- **Scrollbars** are thin, ink at 22%.

## Chrome outside the rail

- Tab strips on chrome; the active tab on ground with a 2px accent underline; the focused group's strip has a 2px accent top line. Status glyphs on terminal tabs use the same set.
- While a group's active tab is a terminal, its strip ends in that terminal's actions (see "Terminal chrome"), then a hairline, then the group's `+`.
- Splitters are 1px lines that turn `dk-line-strong` on hover and accent on focus; drop targets are accent-framed over `dk-accent-soft`.
- The workspace header shows the focused pane's state as glyph plus label in the state's ink, never a boxed pill. "New terminal" is a quiet framed button; the accent is not spent on it.
- An empty tab group offers "New terminal" once, as a labelled button in its body; its strip has no `+` until it holds a tab.

## Agent-first Workspace surface (RFC-004 & RFC-005)

Workspace treats headless `AgentSession` runs (`agent-host` SDK workers managed by `pika-node`) as first-class threads while keeping PTY shells, headless Chromium inspection, and Remote Desktop as auxiliary tabs on the same split-group grid.

### `AgentRail`, `Inbox`, & thread lifecycle (`AgentRail.tsx`, `AgentThreadView.tsx`, `DraftThreadView.tsx`)

- **Agent-first `Inbox`:** `AgentRail` and `Inbox` track `AgentSession` threads across every connected node by `AgentRunState` (`waiting_approval` / `waiting_input` → **Needs you**, `interrupted` → **Failed**, unread settled → **Done**, `running` / `queued` → **Working**, `idle` / `hibernated` → **Quiet**).
- **Zero-toolbar tab strip & centered transcript (`WorkspaceView.tsx`, `AgentThreadView.tsx`):** Embedded agent tabs follow the same zero-internal-toolbar rule as `ShellTab` (no third header bar inside the tab body; the focused agent's status renders in the workspace header's focused-pane state slot, and compact 28px `Browser`, `Shell`, and `⋯` overflow actions — containing `Compact`, `New Session`, `Archive`/`Unarchive`, `Stop process`, `Delete`, and read-only `cwd` + `pid` metadata — live at the right end of `TabStrip` before the group's `+`). Transcript content starts directly under the tab strip and centers within `max-w-[780px]`: user prompts, clean assistant prose (with hover Copy / Fork here / Navigate branch), and collapsible `WorklogGroupView` drawers.
- **Collapsible turn worklog (`WorklogGroup.tsx`):** Consecutive thinking blocks, `toolCall`s, and matching `toolResult`s fold into one `WorklogBlock` drawer per turn without splitting on metadata records or emitting colored `<Pill>` badges. Active turns expand live (`Working · N steps` with stepped working glyph) and auto-collapse once settled into a single clickable summary (`Worked · N steps >`, preserving failed status glyphs and error counts in failed ink).
- **Lossless paged/ranged transcript:** Attaches with `agent.attach({ agentId, afterEntryId?, limit })`, paginates upward via `agent.entries({ beforeEntryId, limit })`, and expands oversized entry stubs (`> 256 KiB`) on demand via ranged `agent.entry_read` (`<= 512 KiB` chunks). Live streaming deltas coalesce on the node at `33 ms` and flush synchronously before lifecycle barriers.
- **Unified Composer Dock (`ComposerDock.tsx`, `ModelPickerPopover.tsx`, `ThinkingEffortPicker.tsx`, `ModeStatusPill.tsx`):** Anchored at the bottom of live and draft threads (`max-w-[780px]`, `8px` radius, `dk-ground` surface, single `dk-line-strong` border turning accent on focus):
  - **Above-composer `ChangesReviewBar`:** Appears quietly above the composer when the active worktree has uncommitted git changes (`N files changed` + `Review`), opening the right-hand Changes sidebar on click.
  - **Inline autocomplete & attachments:** Typing `@` searches lazily cached `fs.list` paths for the thread's directory; typing `/` at line start searches `availableCommands` returned by `agent.attach`; paste, drop, or Attach attaches images with thumbnail previews.
  - **Bottom control row:** Left controls hold `ModelPickerPopover` (`⌘⇧M`, grouped into Favorites / Recent / Configured / Unconfigured from `agent.models`, sticky local preferences, custom `provider/model` fallback, and `admin`-only **Connect provider…**), `ThinkingEffortPicker` (`⌘⇧E`, `off`–`xhigh`, adapting quietly when a model does not support reasoning), and `ModeStatusPill` (Selfdrive / active session modes toggle). Right controls hold `ContextUsageMeter` (compact percentage + ring with 1-click **Compact** above 75%) and the primary `Send` / `Stop` (`Esc`) / `Steer` + `Queue` action buttons.
- **Zero-modal Draft Thread canvas (`DraftThreadView.tsx`):** Clicking **New Agent** (or shortcut `agent.new`) opens a transient `draft` tab immediately in the active pane rather than blocking behind a modal. The target bar picks from the node's checkouts and worktrees (defaulting to the active place), supports an inline **New isolated worktree** toggle (`worktree.create` before `agent.spawn`) and a **Custom path…** escape hatch (plus `AgentSpawnDialog` for custom naming), and submits straight into a live agent tab (running `/selfdrive` first when enabled, then dispatching the initial prompt and images).
- **Inline Providers & Models dialog (`Workspace.tsx`, `ModelsPanel.tsx`):** Clicking **Connect provider…** from any `ModelPickerPopover` opens `ModelsPanel` in a Workspace `Dialog` and immediately refreshes the node's `agent.models` catalog when authentication completes or the dialog closes.
- **Crash recovery (`host_exit`):** An unexpected `agent-host` exit marks the thread `interrupted`, clears pending approval cards, and shows an explicit recovery banner (**Continue** / new prompt) without ever auto-replaying trailing `toolCall` side effects.
- **Safe `Archive`, `Resume`, & `Delete`:**
  - **Archive (`⌘W`):** Calls `agent.archive({ agentId, archived: true })`, hiding the thread from the active rail and unloading the worker (and suppressing Relay room wakeups unless pinned) while leaving `.jsonl` and server records intact.
  - **Resume in Workspace:** Calls `agent.resume({ sessionId })` with header verification on the node; missing local transcripts surface `origin_unavailable` rather than opening a blank session.
  - **Delete:** Owner-first confirmation dialog calls `DELETE /api/v1/sessions/:id` on the hub first (computing recursive `session-link` child closure and queuing `pending_node_deletes`), then invokes `admin`-only `agent.delete({ sessionId })` on the node.
- **Node operations dialogs (zero TUI):**
  - `AddNodeModal.tsx`: mints cookie-only `pkt_<secret>.<sha256_hex(adminSpki)>` Join Tickets (never callable via `Bearer pko_`) and copies the `pika-node join <url>` command.
  - `ModelsPanel.tsx`: drives cancelable `models.*` provider auth (`api_key`, OAuth URL, device code, manual prompt, `AbortSignal` cancel) and **Sync Magpie to Nodes** (pushing freshly entered credentials only).
  - `CloneCheckoutDialog.tsx`: drives `admin`-only `checkout.clone` / `checkout.create`.
  - `NodeClientsPanel.tsx`: manages `clients.json` allowlist entries and `role: "admin" | "member"` badges.
  - `NodeDiagnosticsModal.tsx`: displays `node.diagnostics` (OS/arch, `< 10%` free disk warnings, per-session worker RSS/heap table, RTT, ICE/TURN stats, and `admin`-only redacted `<= 64 KiB` log tails).

### Live execution panels & native approval cards (`AgentLivePanels.tsx`)

- **Live panels:** Subscribed per-session `agent.event` streams drive three collapsible panels beside or below the thread:
  - **Subagent Tree** (`subagents_telemetry`): live tree of delegated child sessions, roles, states, and progress.
  - **Herder progress** (`herder_run`): current phase, step statuses, verification results, and commits for active Herder runs.
  - **Processes Drawer** (`processes_state`): managed background `service` and `job` processes (`kind: "service"` stays alive across `15 min` agent hibernation) with status and stop controls.
- **Native structured approval cards:** `extension_ui_request` cards locked to `(agentId, requestId)` render inline in React (never raw terminal prompts) for both standard prompts (`select`, `confirm`, `input`, `editor`) and structured workflows:
  - **`diff_review`:** side-by-side/unified before-and-after diff with file path, tool badge (`edit`/`write`), optional lint/findings annotations, and `apply` / `reject` + optional note actions.
  - **`findings_picker`:** selectable audit findings list with severity/effort/risk/confidence badges, dependency hints, recommended pre-selection, and `selected[]` submission.
  - **`herder_review`:** rendered Markdown goal, plan, or delivery summary (`kind: "goal" | "delivery" | "confirm"`) with `approve` / `reject` + optional note actions.

### Auxiliary `ShellTab`, `BrowserTab`, & `DesktopTab`

- **`ShellTab` (`TerminalView.tsx`, `TerminalSplitView.tsx`):** Auxiliary PTY shell (`term.*`) with `xterm.js` and the zero-toolbar chrome below. When RFC-005 Plane 2 is active, `ShellTab` upgrades to ordered reliable `pika-term/1` (`term.attach` bounded snapshot + `(writerEpoch, inSeq)` input deduplication across Plane 2 ↔ Plane 1 failover) and displays a quiet **`P2P`** or **`TURN Relay`** transport badge in the status strip.
- **`BrowserTab` (`BrowserTab.tsx`):** Zero-display loopback CDP screencast (`browser.attach` / `browser.frame`, `<= 256 KiB` JPEG/PNG/WebP frames, `<= 12 fps` over `NodeSocket` or opportunistic `pika-browser/1`) for an `agentId`-owned `agent-browser` daemon. Opens strictly in **`view_only`** mode; clicking **Take Control** (or **Pause Run & Take Control**) acquires a **`Human Browser Lease`** (`browser.control`), draining any in-flight `agent_browser` call and pausing all agent observation and mutation (`screenshot`, `snapshot`, `click`, `fill`) while the interactive takeover banner and **Hand Back to Agent** action are shown.
- **`DesktopTab` (`DesktopTab.tsx`):** Opt-in remote desktop view (`desktop: "off" | "view" | "control"` in node config; default `"off"`), streaming hardware H.264 video from `pika-rtc-helper` over WebRTC (`rtc.open`) with a live **`P2P` / `TURN Relay`** badge. Opens in **`view_only`** mode; `admin` clients on `desktop: "control"` nodes may click **Take Control** (or **Pause Run & Take Control**) to acquire a **`Human Input Lease`** (`rtc.control`), pausing all `agent_desktop` observation and mutation, enabling `desktop-input/1` pointer/keyboard forwarding, and offering explicit **Send Clipboard** (`rtc.clipboard`). Any Plane 1 disconnect, `clients.remove`, or `4401` immediately (`0 s`) suspends media/input and releases held keys.

## Terminal chrome (`ShellTab`)

A terminal has no toolbar of its own: the box under the tab strip is all terminal, as in VS Code, Zed or Ghostty, so a tab costs the app bar and one strip, never a third bar (`TerminalView.tsx`). What used to sit in its 36px bar moved to the chrome that already exists, or floats over the grid only while it is true. Nothing floating takes layout, so showing or hiding it never changes the size the terminal fits, and the fit measures the whole box.

- **Actions (tab strip):** for the group's active terminal tab, 28px-wide icon buttons at the strip's right end, in ink-2 turning ink on hover: Find (search glyph, ⌘F), Upload files (not once the terminal exited), Split right, Split down (their pane shortcuts). Tooltips name them with their shortcuts. A press keeps focus in the terminal. They act on the tab's focused pane, through the terminal layer (`TerminalSlots.command`). A file or diff tab shows none.
- **Agent tabs (`AgentThreadView.tsx`):** follow the same zero-internal-toolbar tab-strip rule as `ShellTab` — no internal `<header>` bar inside Workspace tabs. For the group's active agent tab, compact 28px icon buttons sit at the strip's right end before the 1px hairline and `+` (`Browser`, `Shell`, and the `⋯` overflow menu with `Compact`, `New Session`, `Archive`/`Unarchive`, `Stop process`, `Delete`, and quiet `cwd`/`pid` metadata), while the focused agent's status renders in the workspace header's focused-pane state slot.
- **Actions (tab menu):** a terminal tab's menu starts with Find, Upload Files…, Split Terminal Right, Split Terminal Down, and ends, after Close and Close Others, with Kill Terminal… (Remove Terminal… once it exited), red, which asks first as the rail's Kill does.
- **Find:** ⌘F in the terminal, the strip's Find, or the menu opens a find widget floating at the terminal's top right (VS Code's): a raised sheet like the menus (`dk-raised`, `dk-menu-line`, 6px radius, `dk-shadow`) with the field, the match count ("3 of 12", "No matches") in ink-3 tabular figures, previous, next and close. Enter and ⇧Enter step, typing searches from the current match, ⌘F again selects the field, Escape closes and gives focus back to the terminal. Matches use the accent at 22%, the active one at 50%.
- **Floating notes** share one look: a 32px raised chip like the find widget, 12px text. Per item:

| Former toolbar item | Where it went | Why |
| --- | --- | --- |
| Find button | Strip action, tab menu, ⌘F; the bar became the floating widget | An action of the tab, as an editor's find; the widget never pushes the grid down |
| Upload button | Strip action and tab menu; the hidden file input stays in the terminal; drop and image paste unchanged | An action of the tab; the picker opens inside the click that asked |
| Kill / Remove button | Tab menu (Kill Terminal…, Remove Terminal…); an exited terminal's notice keeps a Remove button; the rail row's hover actions unchanged | Destructive and rare: a menu item with a confirmation, not a one-click icon beside Find |
| "Sized by another window" + Fit here | A chip at the bottom right, "Sized by another window · 80×24" with Fit here, shown only to a window that does not own the size and whose fit differs, after the node said so (`term.resized`); while the chip shows, the tab menu has Fit Here too (after Upload Files…), which does the same | Transient and actionable, and about this terminal only; the owner, the usual case, sees nothing |
| "Sized by this window" | Dropped | The normal state; nothing to do about it |
| `cols×rows` | Centred chip for 1 s after this window resizes the grid (as Ghostty and iTerm2 show it while a window resizes); a non-owner's chip states the size | Only interesting while it changes |
| WebGL fallback note | Status bar, "DOM renderer", its reason in the tooltip, while a terminal on screen draws without WebGL (`SlotRegistry.fallback`) | Environmental, not actionable, and usually page-wide (no WebGL2): one quiet item, not a banner over every pane forever |
| "Attaching…" | Centred chip while attaching | Transient |
| "⌘-click opens …" | Chip at the bottom left while the pointer is on a path, as a browser shows a link's address | Transient, follows the pointer |
| Upload progress and failure | Chips at the bottom right (progress with Cancel; the failure in failed ink with Dismiss); they used to be rows that resized the terminal mid-upload | Transient |

- **In the flow** stay only what describes the terminal for good: the exited notice (with Remove) and "Could not attach", and a setup terminal's footer.

## Setup terminals

A worktree's setup script runs in a terminal the node marks `role: "setup"` (`NODE.md`, "Terminals"), so every browser treats it alike. Any other terminal's pane closes when its program exits; a setup terminal's pane stays, so a script that fails fast (`npm ci`) is read where it ran, not found as a Failed row (`keepsPaneOnExit`, `panes/actions.ts`). A restored layout keeps it too.

- **Footer (`workspace/SetupFooter.tsx`):** under the last screen, 32px on chrome with a top hairline, 12px text. The status glyph and the outcome in its ink: "Setup finished" (done, exit 0), "Setup failed (exit N)" (failed), "Setup stopped (SIGNAL)" (the exited dash, ink-2). On the right three quiet buttons (`ghost`, 24px): Rerun, Open shell here, Close; all three are disabled while one runs.
- **Rerun:** the node starts the same argv, env and cwd again (`term.restart`; the script's `PIKA_WORKTREE_*` variables never reach the browser), the new terminal takes the pane with focus, and the exited one leaves the node's list. Other browsers showing it swap it the same way (`term.removed`'s `replacedBy`). The rail's Restart uses the same request.
- **Open shell here:** a login shell in the worktree takes the pane with focus; the exited terminal is removed.
- **Close:** the pane closes and the exited terminal is removed.
- **Rail:** the row keeps its Done or Failed state until one of these removes the terminal.

## Do's and Don'ts

**Do**

- Keep every Workspace desktop-chrome override inside `[data-workspace]`; read semantic tokens from `apps/web/src/styles.css`, and from `WORKSPACE_TOKENS` only where a canvas or Monaco needs literals.
- Give every status both its colour and its shape; keep times tabular.
- Let quiet things recede (ink-3, regular weight) and let attention carry weight.

**Don't**

- Don't use status colours for controls, selection or decoration, or the accent for status.
- Don't add spinners, gradients, glass, coloured side stripes, pills for states, or shadows for structure.
- Don't reorder rows under the pointer or yank a row the user just opened.
- Don't apply `[data-workspace]` desktop-chrome overrides to `/docs/*` or the rest of the dashboard.

## Sources

Ported, with headers naming the source: T3 Code (`apps/web/src/lib/sidebarTree.ts` → `rail-tree.ts`; inbox ordering and grace semantics from `packages/client-runtime/src/state/threadInbox.ts`), MIT © 2026 T3 Tools Inc., notice in `apps/web/src/nodes/workspace/T3-LICENSE`. Orca (short ages, the stepped working ring, glyph set and badge behaviour), MIT © 2026 Lovecast Inc., notice in `apps/web/src/nodes/workspace/ORCA-LICENSE`. shadcn/ui (the Base UI flavour of `dropdown-menu`, `tooltip`, `dialog`, `alert-dialog`, `button`, `badge`, `skeleton`, `collapsible`, `toggle-group`, `input`, `checkbox`, `toast`, and its combobox for the autocomplete), MIT © 2023 shadcn, notice in `apps/web/src/components/ui-shadcn/SHADCN-LICENSE`, which also records the dependencies: Base UI (`@base-ui/react`, MIT © 2019 Material-UI SAS), clsx and tailwind-merge (MIT), class-variance-authority (Apache-2.0).
