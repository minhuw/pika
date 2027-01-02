# Design of the web interface

These are the decisions that the code does not show, or that are easy to get wrong.
They hold for the whole app in the browser and on the desktop. The documentation site has its own, [DESIGN.md](DESIGN.md).
Exact values are in `apps/web/src/styles.css`. Protocols and engines are in [NODE.md](NODE.md) and [SPEC.md](SPEC.md).

## Principles

- The work fills the window. Panes lie flat beside each other, parted by one thin line.
- No box in a box. Rows, buttons and badges inside a pane have no border of their own.
- The interface is neutral. Colour says a state, never decoration. Logos, signs of file types and charts are the exceptions.
- Every fact has one home. Do not show it a second time because there is room.
- Nothing moves under the pointer, and nothing moves while the owner writes or drags.
- What cannot apply is left out. A control stays disabled only when its reason teaches something, and then it says the reason.
- Errors say what happened, in the place where it happened. Never open something blank instead.
- One filled button on a screen at most: the decision that is due now. `Send` does not count.

## Scales and colours

### Sizes

The scales are closed. A size outside them is a mistake, not a variant.

| What | Sizes in px |
| --- | --- |
| Text | 12, 13, 16, 20, 24, without letter spacing |
| Line heights | 20, 22, 26, 28, 32 |
| Weights | 400, 500, 600 |
| Icons | 14 beside text and for states, 16 in navigation and bars |
| Corners | 4 for small parts, 6 for controls and rows, 12 for what floats and for the composer |
| Controls | 24 inside a card, 28 elsewhere |
| Bars | 44 |

- The tab strip of a split is 36, because every stacked group would lose the height again. Status lines and the heads of terminal panes are 24 or 28, and 44 on a phone.
- 12 is for facts about a thing (`text-meta`, 20 px leading), 13 for labels and controls (`text-ui`, 20 px) and chat sentences (`text-talk`, 22 px), 16 for section and dialog headings (`text-section`, 22 px) and reading prose (`text-read`, 26 px), 20 for headings and key figures (`text-heading`, 28 px), and 24 for page titles (`text-title`, 32 px). Line heights are 20, 22, 26, 28 and 32 px; only one-line icons and badges use `line-height: 1`, and are named where they stand.
- Monospace (`--font-mono`) includes CJK fallbacks (`PingFang SC`, `Hiragino Sans GB`, `Noto Sans CJK SC`, `Microsoft YaHei`) so Chinese inside code, logs, and paths never falls back to serif or jagged system faces.
- Text uses the macOS system font first (`system-ui`: SF Pro with optical sizing and 400 / 500 / 600 kept distinct), with `PingFang SC` for Chinese; the static SF Pro cuts are not requested by name, so every Mac reads the same.
- Document prose and conversation prose both read at 16 / 26 (`text-read`); documents keep their own measure.
- Headings are 24, 20 and 16 in documents and the large conversation, and 20, 16 and 13 in the docked one. Code in a conversation is 13, and 12 in the docked one. Inline code in a conversation is unboxed: no ground, 13 px in the large conversation and 12 px in the docked one, in `--color-code-ink`; documents keep the soft pill (`padding: 1px 5px`, `--color-soft`). File icons are grey and links in code keep their link treatment.
- In a conversation, the line pitch is 26 px in the large one and 22 px in the docked one; top-level list items add 7 px in the large one and 8 px when docked, nested list items 4 px, paragraphs 14 px, the space above headings 36, 34 and 28 px in the large one and 22, 20 and 16 px when docked. A question is a right-aligned slip, at most 82% wide, with a hairline, corner 12, padding 9 / 15 and 16 px above and 12 px below it. Tables, code blocks and quotes keep the paragraph rhythm; the first column of a table does not wrap and wide tables scroll in their own box.
- Secondary actions inside panes use a borderless soft fill (`bg-soft hover:bg-soft-hover text-ink`), reserving `outline` for controls that sit on soft-tinted grounds. Disabled primary and destructive actions drop to a quiet soft fill (`bg-soft text-faint`) so a disabled CTA is never louder than enabled secondary controls.
- `Send` and `Stop` are round in every composer; `Jump to bottom` is a round arrow beside the column when there is room and above the composer otherwise. Chips and inline code take the 4px (`rounded-xs`) corner. Other buttons are not round.
- The large conversation reads at 760 px (`--container-chat`) at every window size; a table, code block, diff or picture that needs more may grow to 960 px (`--container-chat-wide`), centred on the column, never under the floating panel or past the pane; a small one keeps the text width. In a narrower pane the column fills it with the usual margin, with no step when the panel opens or closes. Documents read at their own measure. Telemetry takes one form by the width of its composer, not the window: from 480 px a strip at the top of the composer, its parts opening their panels on hover or click and left out when they have no data (TTFT, then tool time, drop as room runs out; context and cost stay longest); below 480 px no strip, and the context ring with its percentage stands in the controls before Send while usage is shown, opening the same panels (below 320 px only the ring, the percentage in its name and tooltip). `usage.toggle` or the strip's collapse button folds the large form to today's ring in the controls and the small form to today's compact meter (nothing below 75 %); the ring popover's button brings the large strip back.
- Icons are line icons of one set. No emoji and no Unicode signs as icons.
- Numbers that change have digits of equal width.

### Colours

| Colour | Means |
| --- | --- |
| Amber | Waits for the owner, or needs attention |
| Blue | Running, a link to a file or a place in the app, a search hit, focus, selection |
| Green | Added, done, online |
| Red | Removed, failed, or an action that destroys |

- Amber also marks that the owner controls a browser or a desktop: the agent is paused there until the owner gives it back, so something does wait.
- Colour never stands alone. Every state also has its own shape or word.
- The current row has only a neutral fill, no bar at its edge. A chosen picture, theme or colour has a ring in ink. A blue ring is the focus.
- A web link in prose is ink with an underline. Only links into the app are blue.
- All agents have the same circle, so the name stands beside it or in the label of the control.
- Text has a contrast of at least 4.5 on every ground it stands on, in both themes.
- Quieter text and icons use `muted` and `subtle`, never opacity or a part-transparent text colour. Opacity only shows or hides (0 and 100), marks something disabled (`opacity-disabled`), or marks something dragged or on its way out (`opacity-outgoing`).
- A disabled control fades its text to `faint` (and a solid fill drops to `bg-soft`), never both a colour token and an opacity.

### Surfaces and motion

- Light mode uses a Warm Paper elevation ladder: recessed sidebar (`#f5f1ea`) < page canvas (`#fbf8f3`) < raised cards and floating sheets (`#ffffff`), with borderless soft fills (`#f1ede5`) and warm hairline dividers (`#e9e4da` / `#d8d2c5`). Dark mode uses page `#1a1917`, sidebar `#141312`, soft `#24221f`, lines `#2e2c28` / `#43403a`.
- Prose text is softer than full ink (`--color-prose`: `#37332d` light, `#d8d4cb` dark); headings, bold and table heads keep full ink. Inline code uses `--color-code-ink` (`#6a6050` light, `#b5ae9f` dark).
- Dark mode pairs a subtle `1px` top specular highlight (`inset 0 1px 0 rgb(255 255 255 / 0.07)`) with restrained shadows on elevated popovers, dialogs, drawers, and floating inspectors, and steps `--color-soft` up inside elevated dark surfaces so nested chips and soft buttons keep clear separation.
- Primary tabbed and settings scroll containers reserve `scrollbar-gutter: stable` so switching tabs never shifts layout horizontally.
- Only the composer, what floats and the card in use have a shadow. Their edge is a border, never a ring inside the shadow, or it is double.
- The floating Inspector uses the plain `.surface-popover` surface with menus and pickers, not glass; `.surface-inspector` is only the LSP reference drawer.
- No gradients. The one exception is the fade at the upper and lower edge of a transcript: it says that the text goes on.
- No labels in capitals, and no spinners. Only the ring that is the sign of a state turns, and it stands still under reduced motion.
- Only an open card of a document has a coloured edge.

## The window

### Sidebar

- There is one sidebar. Never add a second rail of icons.
- From top to bottom: the places of the app, the list of the present view, `Fleet` and `Settings`. Only the list scrolls.
- Every place has its icon and its name. A place that the server does not offer is left out.
- In `Documents` the list holds the words that lead through the open document: headings, files, elements, views, columns.
- It never holds the pictures or the tools of a document. Adding, renaming and deleting a listed file belong to the list. Slides and diagrams have none.
- The columns of a table are names that lead to the column, without switches. Hidden ones are one row that opens the panel for them.
- In a text, an amber number marks a heading under which a change waits.
- A view without a list leaves the middle empty, without a heading.
- The group-by switcher, `Needs you` bell, Manage projects, New Agent and `⋯` actions share one line at the top.
- `Needs you` opens from that bell, collapsed by default, five rows at most, the longest wait first; with nothing waiting it says `Nothing needs you`.
- It is the one place of the sidebar with a ground of colour: light amber, and only while something waits.
- Projects and Machines, Recents, Workspaces and Directories are one axis at a time: Projects lists only projects and their agents, Machines only machines and their agents.
- A project stands beside a borderless single-letter tile, its overlapping 24 px agent faces (up to 4 by sidebar width: 1 below 208, 2 to 239, 3 to 279, 4 from 280; never a +1 badge), and its actions to the left of the faces on hover. Clicking a face opens that agent without folding the project. Branch and machine facts live in the tooltip.
- An agent face is the same circle everywhere, without the ring in the messages of a chatroom: by default it carries the model maker's official mark (or the first letter of an unknown model, and a spark when no model is set); the Appearance setting can switch every face to the warm-paper animal, retro desk-bot, or scientists sprite pack, or a locally generated custom pack. The ring around the face is the one state sign; colour never stands alone.
- A Bot has the same circle, but never the mark of a model: while agents show model marks, Bots show the desk-bot sprites, otherwise they follow the owner's pack. Bots get their pictures in order of creation, so two of them never look alike.
- Bot rows have two lines, because a Bot is the head of its work. Agent rows have one: a live agent row is one compact line with no permanent second line: a 24 px agent face (14 GPU-only state rings: approve, ask, cutoff, failed, quota, network, done, retry, delegate, stalled, edit, run, think, queued; only transform and opacity animate, and expanded project-header faces hold still while rows animate), the 13 px title (up to two lines; bot-controlled rows prepend a quiet inline 14 px bot icon), and a compact age (`now`/`3m`/`2h`, `Draft` when a draft exists, hidden below 208 px) that swaps for one 24 px `⋯` menu on hover or keyboard focus. Model, branch, diff chip, and tags stay out of the row; `Open Changes` lives in the `⋯` menu. Hovering a row does zero RPCs.
- Idle threads fold into a collapsed `Quiet (N)` section at the bottom as one-line 28 px rows; active threads stay under their project or machine. An idle agent with active subagents counts as working, is not flagged stale, and keeps its unread title in medium weight.
- A project header face opens the same passive K2 hover card (`surface-popover`, 300–316 px wide) as a row: 32 px face, title and semantic state line, optional callout, up to four recently-doing steps, and a strictly two-row footer (18 px official model logo + name + prior-model pill + host; 18 px context ring with compaction count + window ratio + compact input/output tokens and cache-hit badge). The card takes no pointer events or focus, opens cold at 320 ms, switches at 70 ms, closes at 120 ms, never flips left over the sidebar, and reads telemetry locally without RPCs.
- An agent that stops working keeps its section for a moment, because it may only retry.
- While the pointer is over the list, rows keep their places. An agent opened from `Done` stays there until another is opened.
- `Fleet` shows one fact, the most urgent one.
- While the sidebar is hidden, its button has an amber dot if something waits.

### Bots

- A click on a Bot opens its chat. There are no tabs and no overview page.
- The Bot row is 44 high: a 32 px face, the name, and below it `N working`, else `Paused` in amber, else the last activity. At its right stands the amber count of what waits, and nothing when nothing waits.
- The ring says what the Bot does, the count what waits for the owner. Working agents give the `delegate` ring with one to three dots, a running conversation alone gives `think`. At rest the face has a thin neutral outline, which is no state ring. An idle Bot keeps its full colour, only a paused one is dimmed.
- Below the row, 28 px each: `Chat`, up to four pieces of running work with `N more`, and `N earlier`, which opens the list of chats. Only the open Bot shows them, and those that the owner unfolded.
- Bots keep their order and never move by activity.
- `Waiting for N agents` above the composer counts only the agents of this chat.
- Bot Home is the pane at the right, 312 wide: who the Bot is, `Needs you`, `In progress`, `Waiting`, `Planned`, `Closed`, `Projects`, `Automations` (and `Recent` only while the Bot has no items). Linked Agents stand indented under their item in progress; `Planned` stays behind a closed `Disclosure`, and `Closed` shows three rows with `N more`. `In progress` always stands with `+` (and the `Board` icon from 720 px of canvas); other empty groups are left out, except `Projects` and `Automations`, which keep their `+`.
- From 720 px of canvas, `Board` replaces the chat with four columns (`Planned`, `In progress`, `Waiting`, `Closed`, showing 20 closed items with `N more`), closes Bot Home and hides `New chat` and the Bot Home button while keeping the chat mounted behind it; below 720 px it is not offered and gives way to the chat.
- In `Needs you` one row is open at a time, and none by itself. Only a request that runs something offers `Approve`. Questions share one card across `Needs you`, Bot Home, the Bot's chat and the item drawer (stacked option rows with `Recommended` on the first and an own-answer row; drafts persist across places and reloads). A `409` conflict (an answer won elsewhere, or an approval cancelled because its tool's settings changed) keeps the closed row in `lost` without counting it, showing the winner with the owner's own words and `Copy` or the server's cancellation message until dismissed.
- A question from an Agent controlled by a Bot starts `With the Bot` in the Bot's chat and the Agent's view (staying out of `Needs you` and notifications while the Agent counts as working), and shows `Waits for you` in amber once handed to the owner, `Sending` while waiting for the machine's receipt, `Machine offline` when the machine is away, and whose answer was not used with `Copy` when two answers cross.
- Settings, automations and items open in a `Drawer` (480 wide on desktop, full width on a phone), from the row, gear or `+` that concerns them. An item with an open question carries an amber dot before its age in Bot Home and on the Board; its drawer shows the open question card below the status and earlier closed questions with their answers above Notes.
- While Bot Home is closed, its button has an amber dot if something waits.

### Bar

- Left is what is open, right is what can be done with it. The state of the thread stands first at the right.
- The state never stands between the title and the branch, and `Idle` is not shown.
- One button shows the present mode and opens the others. There is no row of modes.
- Changing the mode never resets the thread, open files or terminals.
- `Browser` and `Desktop` have their controls in this bar and no second toolbar.
- `Code`, tables and LaTeX/Typst documents have a status line at the bottom. A document's line holds the problem counts, compile state, place and pages, and zoom; its problems list stays closed while typing and opens on a fatal engine failure. The language server shows there in `Code`, else in the tab strip, never in this bar or the sidebar.

### Docked agent

- It is the same thread as in `Agent`, only narrower, with the full composer. Both speakers share the left edge, repeated name headers are omitted, and questions and answers are set apart by spacing alone (12px within a pair, 24px before the next question).
- It stands beside every mode but `Agent`. There the inspector card floats instead, closed until the owner opens it.
- It is 340 wide and can be dragged. It has the ground of the page; the turns of the owner have a quiet fill.
- In `Documents` its header is level with the bar. Elsewhere it stands under the bar.

### Floating Inspector

- The Inspector in `Agent` is the one floating `.surface-popover` at the top right: 288 px overview, 360 px drilldown, 28 px rows, no title bar. Hairline dividers separate present top-level blocks only, never leading, trailing or consecutive.
- It uses two axes. The outer Level-0 axis holds section headers and bottom summary rows with the same `14 px` icon in a `16 px` slot, `px-2`, `gap-2`: `Subagents`, `Processes`, `Terminals`, then `Board done/total`, `Changes N +A −D`, `Chatrooms N [M new]`, `Memory N`, and `+ Terminal` when no Terminals section is shown. Open section rows sit indented (`pl-4`) on the inner Level-1 axis. Empty sections are left out; with nothing active, only `+ Terminal` remains.
- Heading counts cover live/visible items only (`liveSubagents`, `visibleProcesses`, `currentWorktreeTerminals`), never double-counting settled rows or other-worktree terminals. Settled rows fold from the heading: `N done` for Subagents, `N finished` for Processes; when only settled subagents exist, one outer `Subagents N done` row stands in place of the section. `Clear` lives on the Board only, never in the Inspector.
- `Subagents` rows are the sidebar's ring-only language: a 28 px row with a 24 px `AgentFace` carrying the official model logo and a live state ring (blocked uses the neutral stalled ring, never owner amber) and the title, with no right-side `blocked`/`now`/age text at rest (the ring carries state, the accessible label and the left-popping passive K2 hover card carry the words and elapsed time). Problems come first, live rows cap at four with a quiet `N more` / `Fewer` fold, and linked Swarm cards and workers are deduplicated by `workerId`. Hover or focus swaps in one 24 px Stop icon button. Hovering a row opens the passive K2 hover card to the left (8 px gap) with zero RPCs.
- `Processes` shows only live processes and unexpected non-zero exits, each on a 28 px row with one solid 6 px dot (blue while starting/running/ready, red for an unexpected exit, neutral when finished; no pulse), the name, a plain mono port chip six pixels after it (`:5173`, opens locally when the node is this machine, copies with a toast when remote), and right-aligned metadata (`exit N` or `failed` in red for unexpected exits, `starting`/`stopping` while transitioning, else the age). Restart and Stop swap in for the metadata when the node offers `process-control` (disabled for a Bot-controlled or disconnected agent). Finished exit-0 or stopped processes fold from the heading. Clicking a process opens the 360 px log-tail drilldown (`agent.process` logs, Refresh, Restart, Stop; read-only logs remain available on Bot-controlled agents); older nodes without `process-control` show no controls or drilldown. Process URLs must be valid http(s).
- `Terminals` shows current-worktree terminals first with the same solid 6 px blue dot while running and a `+` New Terminal button; terminals of other worktrees fold into `N in other worktrees`.
- `Board` opens the same per-agent board as the composer chip. `Changes` never lists files on the overview: it opens the 360 px file-list drilldown with `Code ↗` (the Code sidebar) and shows `+A −D` only when the worktree diff total is complete and the list is not truncated, else just `N` or `N+`. `Chatrooms` counts joined member rooms only and is left out at zero; `Memory` counts only notes this session read or saved and is left out at zero. Escape backs out of a drilldown one level before closing the Inspector and restoring focus; in the narrow Sheet each Escape pops exactly one level.
- Floating popover rows hover with `hover:bg-hover` (not `bg-menu-hi`), neutral 12 px facts use `text-muted` and brighten to `text-ink` on row hover, and structural rows use an inset blue focus outline so scrolling containers never clip focus rings.

### When it gets narrow

- Window from 1400: the sidebar is 240 wide; below it is 208, and the strip of pictures gets narrower too.
- Window of 1280 and less: the sidebar is 184. A width that the owner dragged stays at every size.
- There the strip folds to a small column while the docked agent is shown, and comes back when the agent goes.
- There the cards of a document become marks at the edge. They also do in a wider window where the canvas would get too small beside the docked agent, and in a text whose view is under 816.
- There the bar of a document loses the way back while the sidebar is shown, except when edits would be lost.
- When the owner opens `History` and the canvas would keep less than 460, the docked agent gives way until it closes. Slides and diagrams need 560, Typst source beside its pages 720.
- Bot Home is docked from 1112 of canvas: 760 for the chat, 20 at each side of it, and 312. Below that it is a `Sheet` from the right, closed at first. Whether the owner closed the docked one is remembered; folding it for want of room is not a choice.
- Canvas under 640, with its strip: `History` lies over it.

The bar of a document gives up, in this order:

1. `Current | Proposed` goes into the menu of `Direct` or `Review`, as soon as a long title keeps less than 320 or "Saved" would be cut.
2. The controls of the type get a second row of 44. Below 900 this and the first step happen at once, except in a text, LaTeX or Typst.
3. Below 560, who is here and "Saved" go. What needs attention never goes.

Web pages keep one row down to 800. They first leave out who is here, then cut the title. The LaTeX and Typst toolbar is icons only, so it keeps its row until the title would be cut.

## Where each fact stands

| Fact | Its one home | Not in |
| --- | --- | --- |
| State of the thread | Bar, or the head of the docked agent, and the sign in its sidebar row | Inspector |
| Folder and branch | Bar; in a draft, the quiet target rail above the composer | Composer |
| Model, effort and mode | Controls of the composer | Inspector |
| Use of the context | Strip above the prompt from 480 px wide, or the ring in the controls below that; collapsed to the ring in large composers or today's compact meter below 480 px | Inspector |
| Changed files | Inspector in `Agent`, sidebar in `Code` and `Writing` | Composer |
| Subagents, councils, rooms, processes | Inspector | Sidebar |
| Running work of a Bot | Three places, each with its own question: the sidebar (where to go), `In progress` in Bot Home (what this Bot has open), the line above the composer (why this chat is silent) | Bar, beyond `Working` |
| Open comments and proposals | Cards; their numbers in the bar | `History`, a panel |

## Documents

- `Direct`: the edit of an agent is in the document at once, with no right-margin `Keep / Revert` review cards and no amber pending-change approval pill in the bar. Live Direct edits surface a calm, undoable notice and remain undoable or restorable in `History`.
- `Review`: nothing goes in before the owner accepts it. The edit is a proposal (`Accept` / `Reject`), and `Proposed` shows the document with all that fit together, read only. Right-margin review/approval cards belong strictly to `Review` proposals and comments.

### Comments, changes and proposals

- Only the words are marked in the text. Buttons, names and times stand on the card, so the paragraph does not grow.
- Old words are red and struck, new words are green.
- Applied is solid, proposed is dashed, in the text and at the edge of the card.
- Words with an open comment have an amber ground, whoever has to answer. The mark at the edge says who.
- Comments and `Review` proposals share one column of cards at the right. There is no panel for them.
- In a text a card stands at the height of its words. In LaTeX/source `Split` view, comments and proposals anchor to `SourceEditor`'s built-in 48 px right-edge line strip (`notesHost`), opening cards over the preview (`noteSide: "right"`) on hover, click, or activation; the wide 260 px margin column is used only in `source` or `preview` views. Other views have the column beside the canvas.
- A card does not repeat words that the paragraph shows.
- It shows old and new text only where the paragraph cannot: slides, diagrams, web pages, tables, a proposal that is out of date.
- Cards beside their words that are too close form a stack with a count and arrows, at the place of the first.
- Caret or pointer on the words brings their card to the front. A card in which somebody writes stays in front.
- Without room for the column there is one mark at the edge for each stack, with the number of its cards. It opens the card.
- A mark is amber while it waits for the owner and neutral while it waits for an agent. Dashed means not sent.
- A card that appears by itself never closes the docked agent and never moves the document. A text keeps the room for cards free before the first one comes.
- After a decision, the next step goes on from the same place in the document.
- `History` holds versions, decisions on proposals with `Undo`, and recent Direct edits with `Undo`, never open proposals.

### Pictures and previews

- Slides of a deck and pages of a diagram stand in a strip beside the canvas, under the bar.
- An amber dot on a picture says that comments or changes wait there.
- The owner's choice to hide the strip is remembered. Folding for the agent does not change that choice.
- While the source has an error, the last good pages stay and the status line says `Last good preview`; the error count opens the problems list. An empty preview offers `Show errors`, or says that no compiler machine is online and that editing and comments still work.
- `Fix with agent` fills the composer and sends nothing.

## Conversations and the composer

- In the large conversation, thinking and tool calls fold into one closed row that says what runs. The docked one shows the last few calls. Errors stay visible in red.
- A request of an agent is a card in the thread, never a dialog. A Bot question (`bot_ask`) stands as the same question card directly after its `Worked` row in the chat, refreshes delivery status on `attention_updated`, and closes automatically when the owner sends a typed message in that chat.
- A new agent starts as a draft in a tab, never in a dialog.
- While a turn runs, a draft goes out as `Steer` or `Follow up`. Without a draft the button is `Stop`. `Stop` is the running state of the `Send` slot, not a second primary action.
- After a crash the owner presses `Continue`. Open tool calls are never repeated by themselves.
- What the agent will see of the present view stands as chips above the text. Every chip can be removed, and a picture of a page or screen is added only when the owner takes it.
- Context goes into the message, never into the system prompt, or the prompt cache is lost.
- Council members and Herder steps are read only. A running subagent can be steered, but has no full composer. None of them stands in the sidebar.
- `Stop` for a council or a Herder run stands at its head, not at each member or step.
- `Browser` and `Desktop` open to look only. `Hand Back & Continue` ends control and tells the agent to go on.
- In a cloud conversation, `Memory` excludes `Web` and `MCP` for good, so a dialog asks before `Web` or `MCP` closes it.
- In a diff, `Keep` marks a part as seen and writes nothing. `Revert` writes the old lines.
- Review notes on a diff gather across files and go out as one message.

### Chatrooms

- Messages of one sender within 5 minutes form a group with one face and one name.
- A face in a message has no ring. The ring stands in the members rail and on direct-message rows.
- A Bot has the same face in a room as in `Bots`.
- A message says who it woke or notified. It says nothing when nobody was.
- Hops, ids, machine and project of a message stand in its details only.
- The composer of a room says who will be woken before it is sent.
- An unread room has a semibold name, without a dot or a count.
- A document in a message is a reference. Its title and excerpt come from the document, never from the message.
- A document opens beside the room, which keeps at least 480. The members give way until it closes.

### Terminals

- A terminal in a tab has no toolbar: its actions stand in the tab strip and in the menu of the tab. Panes of a split and the drawer in `Code` have one small row.
- Notes float over it and take no room, or the program inside would be resized.
- A pane closes when its program ends. The pane of a setup script stays, so that a failure can be read, and offers what comes next.

### Live links in Cloud Conversations and Bot chats

- Only Cloud Conversations and Bot chats draw `[title](agent:ID)` and `[title](doc_ID)`: an Agent is its 16 px face with live state inside the sentence, a Cloud document reuses the chatroom `DocumentLink`, and an unknown id is plain words with its title. Everywhere else the link stays its words.
- A link takes its sign's room from the start; while a message streams a half-written link is hidden and nothing in it is clickable until it settles. A middle click on an Agent link opens nothing.

## Keyboard, menus and dialogs

- Everything works without a pointer. The focus ring shows for the keyboard only.
- Shortcuts are in `apps/web/src/nodes/keys.ts`; add them there, so that the owner can change them and the terminal keeps its keys. Keys inside a document stay with its editor.
- In a list, arrows move without opening. In a card, `Alt+↓` and `Alt+↑` go to the next and previous change; in the text they move the paragraph.
- Dividers take focus and move with the arrow keys.
- A tooltip is not a name. Every button with only an icon has its own label for screen readers.
- A dialog starts in its first field, a confirmation on `Cancel`.
- A press outside closes a dialog, and counts as `Cancel` in a confirmation. Escape does nothing while an action runs.
- What destroys something asks first or offers `Undo`, and says what stays.

## How to check

- Build from `apps/web/src/components/ui/` (one canonical Base UI + CVA + Tailwind 4 library: `Button`/`IconButton`, `Input`/`Textarea`/`Field`, `SegmentedControl`/`Switch`, `StatusDot`/`StatusLabel`/`AttentionCount`/`MetaLine`/`Badge`, `PaneHeader`, `Section`/`RowList`/`Row`/`Disclosure`, `ActionRow`, single root `Toast`/`SaveBar`, `ComposerFrame`, `Dialog`/`ConfirmDialog`/`Drawer`, `Callout`/`EmptyState`/`ErrorState`/`Properties`/`Page`/`Skeleton`). Do not write a menu, a popover, a select, a toast, or the frame of a dialog by hand, and add no second library for them.
- Question options are `OptionRow` rows: a radio or checkbox glyph, label, optional detail, `Recommended` badge, and an optional trailing keycap or action; a tap selects, never sends.
- Look at it in `/__design` of the dev server, and at documents in `/__documents/text`, with the real styles.
- Use untidy content: long names, Chinese text, an empty list, many agents, a failure.
- Take screenshots in light and dark, at 1440, 1280 and a narrower width, with the docked agent open and closed.
- Run `pnpm run test:gates`. It counts sizes outside the scales; the numbers in its baseline may only fall.
- When a decision changes, change its line here in the same commit.
