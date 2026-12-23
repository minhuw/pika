# Pika Design System — Graphite Flat Compact

Single canonical visual language for Pika across Workspace (`Agent`, `Code`, `Writing`, `Browser`, `Desktop`, `Conversations`, `Chatrooms`), Archive/Trace, Settings, Dialogs, and Desktop chrome.

Architecture and interaction workflows live in [DESIGN.workspace.v2.md](DESIGN.workspace.v2.md) and [DESIGN.workspace.md](DESIGN.workspace.md). All **visual tokens, surface ownership rules, typography, radii, elevation, and component primitives** are governed here and enforced by `tests/design-system-gate.test.ts` (`pnpm run test:gates`).

---

## 1. Visual Identity

- **Palette Temperature — Subtle Warm Graphite:** Eliminates cold blue-slate sterility while staying strictly neutral enough for Monaco syntax highlighting, ANSI terminals, Diff greens/reds, and macOS native chrome.
- **Flat Tiled Architecture (Zero Boxed Cards):** Full-bleed edge-to-edge split panes (`0px` outer panes separated by crisp 1px hairlines) and symmetrical recessed side rails (left sidebar + optional right Inspector rail using identical `bg-sidebar` material and 1px border hairlines).
- **95% Monochrome Accent:** Primary CTAs, active selections, and focus rings use high-contrast Graphite Ink (`#1c1b1a` light / `#f5f4ef` dark). Decorative brand purple/blue fills are retired.
- **Color Means State:** Saturated hue is reserved exclusively for real semantic state (`blue` running, `green` online/done, `amber` needs approval/attention, `red` error/destructive) and Trace record-kind / model badges.
- **Borderless Interior Discipline:** Outer containers carry a single clean 1px border; interior controls, toolbar buttons, list rows, and badges default to **borderless** surfaces separated by whitespace and whisper-light hover/active fills (`bg-hover` / `bg-soft`). Never build box-in-box wireframes or stack borders inside borders.
- **Compact High-Density Layout:** `28px` standard control and nav-row height, `44px` calm top chrome strip, tight vertical rhythm, crisp scannable metadata with tabular numbers.

---

## 2. Surface Ownership Table (Single Home Per Datum)

Every session datum has **one primary home**. Never duplicate live status, mode, context percentage, or changed-file counts across multiple simultaneously visible surfaces.

| Datum | Primary Home | Secondary / On-Demand Home | Forbidden Duplication |
| --- | --- | --- | --- |
| **Thread Title & Run Status** | Top Chrome Strip (`Chrome.tsx`): pure identity breadcrumb (`Title \| Branch`) on the left; `AgentStatusBadge` in the right cluster before action controls (`Idle` hidden, `Hibernated` quiet sleep icon + hover tooltip, active/alert states full glyph + label) | Left Sidebar row glyph | Never wedge status between Title and Branch, never show noisy `Idle` prose in top chrome, and never repeat `Status` inside the right Inspector card |
| **Worktree / Node Place** | Top Chrome Strip (`Chrome.tsx`, borderless ghost trigger) | Draft thread header | Never repeat cwd/branch in composer toolbar |
| **Active Model, Effort, Tier & Mode (`Goal` / `Herder` / `Swarm` / Bot permission)** | Bottom `ComposerDock` borderless toolbar | Model Picker popover | Never repeat `Mode` inside the right Inspector card |
| **Context Window % & Telemetry (`tok/s`, `TTFT`, cost, tools)** | Integrated `30px` top hairline status strip inside `.surface-composer` (`HudBezel`, single-layer card, absent on empty drafts) | Five separate hover-to-peek / click-to-pin `.surface-popover` cards (Performance Waterfall, Context Breakdown, Tool Stats, split Token Breakdown, split Cost Breakdown) | Never merge Token/Cost into Context, never duplicate `%` in the bottom-right composer toolbar, and never repeat `Context` in the Inspector |
| **Changed Files** | Floating Right Inspector card (`Changes` section) when open; otherwise compact `ComposerDock` review strip when closed | Code Mode Left Sidebar (`Changes`) | Never show `ChangesReviewBar` in `ComposerDock` while the right Inspector card is open |
| **Active Operational Entities (Chatrooms, Subagents, Council, Tasks/Herder/Processes)** | Floating Right Inspector card (`FloatingHighlightsCard`, compact top-right frosted card sized to content, closed by default; quiet activity dot on `[◨]` toggle when active) | Read-only `DescendantInspector` on row click | Never stretch full-height as a heavy side rail or repeat session Overview rows |
| **Code Mode Bottom Status Line & LSP Status (`CodeStatusBar` + `LspStatusPill`)** | Compact `24px` bottom status line in Code Mode (`CodeStatusBar`: Git branch, changed count, clickable `⊗ / ⚠` diagnostics, inline `LspStatusPill` on left; `Ln / Col`, indentation, encoding, EOL, language on right); `TabStrip` inline pill only for non-Code splits | On-demand `.surface-popover` menu opening upward (Install / Trust / Re-check / Claim / Reconnect / Restart / Fix with Agent) | Never duplicate LSP status simultaneously in Top Chrome Strip and Bottom Status Line, and never repeat LSP state inside the sidebar |
| **LSP References & Peek Drawer (`LspReferenceDrawer`)** | Compact floating top-right `.surface-inspector` card over Code Mode canvas (closed by default, never shifting the editor) | Row click lazily opens target `FileTab` or read-only `LspTargetTab` | Never mount Monaco's native embedded PeekZoneWidget alongside Pika's drawer |
| **Read-Only External / Stdlib Target (`LspTargetTab` / `LspTargetView`)** | Ephemeral Code Mode tab (`kind: "lsp-target"`) with compact `32px` read-only banner + real 1-based gutter offsets | Auto-forgotten on close, never persisted to `localStorage` | Never register read-only stdlib buffers as editable `pika-node://` LSP bindings |

---

## 3. Typography

Two-voice desktop typography: **SF Pro Text / SF Pro Display** for UI chrome (placed ahead of `-apple-system` so Chromium/Electron selects true optical `400 / 500 / 600` cuts instead of collapsing Medium into Regular, with `-0.006em` Apple HIG tracking) paired with self-hosted **Google Sans** for reading prose and composer content (`-0.004em` tracking, `1.6` line-height, SIL OFL 1.1 offline in `apps/web/src/assets/fonts/` — zero external CDN requests), plus theme-aware macOS font smoothing (`auto` CoreText stem darkening in light mode, `antialiased` in dark mode). Code and terminal surfaces always use self-hosted **Google Sans Code**.

| Role | Token | Font Stack |
| --- | --- | --- |
| **UI Chrome** | `--font-sans` | `"SF Pro Text", "SF Pro", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif` |
| **Reading Prose & Composer Content** | `--font-reading` | `"Google Sans", "PingFang SC", "Hiragino Sans GB", "SF Pro Text", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif` |
| **UI Display Headings (`16px+`)** | `--font-display` | `"SF Pro Display", "SF Pro", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Segoe UI", Roboto, sans-serif` |
| **Code, Paths, Branches, Terminal** | `--font-mono` | `"Google Sans Code", "Symbols Nerd Font Mono", ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace` |
| **Brand Wordmark** | `--font-brand` | `"Aileron", "Google Sans", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif` |

### Strict Integer Type Scale (6 steps)

| Step | Size | Line Height | Usage |
| --- | --- | --- | --- |
| `micro` | `11px` | `1.35` | Badges, counts, timestamps, shortcut `kbd` hints, diff counters |
| `meta` | `12px` | `1.4` | Section headers (`Projects`, `Chatrooms`, `Changes`, `Inspector`), top-strip status/branch, `Thought` disclosures, `59 files changed / Review`, quiet `4%` ring |
| `ui` | `13px` | `1.45` | Native macOS desktop UI chrome (`SF Pro Text`): sidebar rows (`New thread`, `Active fleet`, threads), search inputs, primary composer toolbar controls (`Grok 4.7`, `High`, `Interactive`), inspector item rows, buttons |
| `title` | `14px` | `1.35` | Chrome anchor titles (`Agents`, `Conversations`, top-strip thread title, dialog titles) |
| `reading` | `14px` | `1.65` | Primary reading content (`Google Sans` + `PingFang SC`): assistant prose, user prompt bubbles (`1.55` lh), composer prompt textarea (`1.55` lh); paired with `0.86em` (`~12px`) inline code chips and `12px` code blocks |
| `display` | `16px+` | `1.25` | Markdown headings (`h1–h3`), top-level page titles, and empty-state headers |

**Zero off-scale micro sizes:** Never introduce `9px`, `9.5px`, `10px`, `10.5px`, `11.5px`, `12.5px`, or `13.5px` in redesigned workspace components (ratchet-enforced by `tests/design-system-gate.test.ts`). Use `tabular-nums` (`tnum`) exclusively on counts, durations, costs, and timestamps.

---

## 4. Color, Ink Contrast Ladder & Single-Layer Lines

One unified token set in `apps/web/src/styles.css` (`@theme` and `[data-theme="dark"]`). Workspace `--ws-*` utilities in `apps/web/src/nodes/chrome/workspace.css` alias directly to these tokens so Workspace, Dialogs, Menus, Archive, and Settings share one palette.

| Level | Semantic Role | Light (`:root`) | Dark (`[data-theme="dark"]`) |
| --- | --- | --- | --- |
| `shell` (`--color-sidebar` / `--ws-shell`) | Recessed app chrome, Activity Rail, contextual left sidebar | `#f5f5f3` | `#141413` |
| `card` (`--color-soft` / `--ws-card`) | Secondary recessed fills, subtle table headers, settled rows | `#fbfbfa` | `#1b1b19` |
| `canvas` (`--color-page` / `--ws-inset`) | Main document sheet, thread stream, editor canvas | `#ffffff` | `#171715` |
| `raised` (`--color-raised` / `--ws-pill`) | Composer container, inputs, secondary buttons, active sidebar pill | `#ffffff` | `#242421` |
| `float` (`--color-float`) | Context menus, popovers, dialogs, floating pills | `#ffffff` | `#20201d` |

### 3-Step Ink Contrast Ladder & Single-Layer Hairlines

| Token | Light | Dark | Role |
| --- | --- | --- | --- |
| `--color-ink` | `#171716` | `#f0efe9` | Solid primary prose, thread titles, active controls |
| `--color-muted` | `#57544f` | `#a6a39b` | Clearly legible secondary metadata, labels, inactive nav items |
| `--color-subtle` | `#827e78` | `#7d7a72` | Calm tertiary hints, timestamps, section headers |
| `--color-line` | `#e7e6e2` | `#2a2a27` | Structural hairlines (top strip, sidebar, docked inspector, section dividers) |
| `--color-line-strong` | `#d8d6d0` | `#383733` | Interactive container borders (composer, inputs, secondary buttons) |
| `--color-menu-line` | `rgb(28 27 25 / 0.09)` | `rgb(248 246 240 / 0.10)` | Single crisp 1px outer border for floating popovers, menus, dialogs |

### Monochrome Accent & Semantic Status

| Token | Light | Dark | Usage |
| --- | --- | --- | --- |
| `--color-accent` | `#1c1b1a` | `#f5f4ef` | Primary CTA background, active indicators, keyboard focus rings |
| `--color-on-accent` | `#ffffff` | `#141413` | Text/icons on `--color-accent` |
| `--color-accent-soft` | `rgb(28 27 25 / 0.08)` | `rgb(245 244 239 / 0.14)` | Subtle focus halo, selection tint, highlighted rows |
| `--color-menu-hi` | `rgb(28 27 25 / 0.065)` | `rgb(248 246 240 / 0.085)` | Menu item hover/focus highlight (strictly neutral) |
| `--color-blue` / `-glyph` | `#2563eb` | `#68aaf7` | Running agent, active streaming, inspector activity dot |
| `--color-green` / `-glyph` | `#167a3e` | `#52d183` | Online node, completed run, git additions |
| `--color-yellow` / `-glyph` | `#b45309` | `#f5ba42` | Needs approval / attention, warnings |
| `--color-red` / `-glyph` | `#c82c23` | `#f6796d` | Error, failed command, destructive action |

---

## 5. Geometry, Shadow-vs-Border Separation & Canonical Surfaces

### Proportional Radii (`4 / 6 / 12 / 14px`)

Corner radii scale proportionally with container size to preserve optical concentricity across nested elements:

| Tier | Token | Value | Usage |
| --- | --- | --- | --- |
| `pane` | — | `0px` | Split panes, main canvas sheet, left sidebar |
| `xs` | `--radius-xs` | `4px` | Status badges, `kbd` keys, inline code chips, mini icon controls |
| `sm` | `--radius-sm` | `6px` | Buttons, inputs, search bars, sidebar nav rows, inspector rows, menu items, toolbar ghost controls |
| `md` | `--radius-md` | `12px` | Composer container (`.surface-composer`), floating right Inspector card (`.surface-inspector`), embedded cards |
| `lg` | `--radius-lg` | `14px` | Floating overlays (`.surface-popover`), Model Picker, dialogs, context popovers |
| `pill` | `9999px` | `9999px` | Live status dots, circular send/stop buttons, floating `Jump to bottom` chip |

### Strict Shadow-vs-Border Separation Rule

**NEVER embed `0 0 0 1px` border rings inside ANY `--shadow-*` or `--ws-*-shadow` token.**

Borders belong exclusively to `border` (`1px solid var(--color-line-strong)` or `var(--color-menu-line)`). Box shadows draw **ambient lift only**. Combining a `0 0 0 1px` shadow ring with a CSS `border` creates a muddy 2px double-stroke halo — this invariant is enforced permanently by `tests/design-system-gate.test.ts`.

| Shadow Token | Light | Dark |
| --- | --- | --- |
| `--shadow-composer` (`--shadow-hud`) | `0 2px 10px -2px rgb(28 27 25 / 0.05), 0 1px 2px rgb(28 27 25 / 0.03)` | `0 4px 16px -4px rgb(0 0 0 / 0.36), 0 1px 2px rgb(0 0 0 / 0.24)` |
| `--shadow-popover` (`--shadow-hud-float`) | `0 12px 32px -8px rgb(28 27 25 / 0.14), 0 2px 8px -2px rgb(28 27 25 / 0.06)` | `0 18px 42px -10px rgb(0 0 0 / 0.62), 0 2px 8px -2px rgb(0 0 0 / 0.35)` |
| `--shadow-float` | `0 12px 28px -8px rgb(28 27 25 / 0.12), 0 2px 6px -2px rgb(28 27 25 / 0.05)` | `0 16px 36px -10px rgb(0 0 0 / 0.56), 0 2px 6px -2px rgb(0 0 0 / 0.3)` |

### Reusable Semantic Surface Classes (`@layer components` in `styles.css`)

- **`.surface-composer`**: `rounded-[var(--radius-md)]` (`12px`), `1px solid var(--color-line-strong)`, `bg-raised`, `shadow-[var(--shadow-composer)]`, crisp `focus-within` ink hairline (`25%`).
- **`.surface-popover`**: `rounded-[var(--radius-lg)]` (`14px`), `1px solid var(--color-menu-line)`, `bg-float`, `shadow-[var(--shadow-popover)]`.
- **`.surface-inspector`**: compact floating top-right panel (`rounded-[var(--radius-md)]` `12px`, single `1px solid var(--color-menu-line)`, frosted `bg-float` with `backdrop-filter: blur(12px)`, ambient `var(--shadow-float)`).

### Control Heights & Shell Geometry

- **Control heights:** `compact` `24px` (`h-6`), `standard` `28px` (`h-7`), `prominent` `32px` (`h-8`).
- **Far-Left Activity Rail:** `56px` wide, `40×40px` mode buttons, `20px` icons (`1.65px` stroke).
- **Contextual Left Sidebar:** `272px` default width (`220–420px` resizable), recessed `bg-sidebar`, `border-r border-line`.
- **Floating Right Session Inspector Card:** `256px` width (`w-[256px] surface-inspector`, `top-3 right-3`, auto-height capped to `calc(100% - 24px)` of the transcript viewport so it never collides with `ComposerDock` or shifts prose), closed by default (`highlightsOpen: false`), toggled via `[◨]` in the top strip.
- **Top Chrome Strip:** `44px` height (`h-11`), hairline `border-b border-line`, unified `rounded-[6px]` `h-7` ghost controls, borderless inline status indicator.
- **Icons & Motion:** Two-tier icon system — **Lucide** (`lucide-react`, uniform `1.55px` `absoluteStrokeWidth` via `apps/web/src/components/icons.tsx`) for all high-frequency `11–16px` UI controls, paired with **Kubai-style layered Graphite icons** (`apps/web/src/components/KubaiIcons.tsx`) for the 5 Activity Rail domains (`20px`) and empty-state/onboarding focal heroes (`32–48px`); `120ms` micro-interactions, `180ms` panel transitions; respect `prefers-reduced-motion`.

---

## 6. Component Primitives (`apps/web/src/components/ui-shadcn/`)

All new and updated UI surfaces must use these primitives or match their exact token contract:

- **`Button`**: `rounded-[6px]`, `h-7` default (`h-6` sm / `h-8` md). Flat hairline `outline` (zero drop shadow), monochrome Graphite Ink `default` (`bg-accent text-on-accent`), neutral `ghost`, error `destructive`.
- **`Input`**: `rounded-[6px]`, `h-7`, crisp 1px hairline border (`border-line-strong`), flat `bg-raised`.
- **`Dialog` / `AlertDialog` / `Popover`**: `.surface-popover` (`rounded-[14px]`, `bg-float`, single `border-menu-line`, `--shadow-popover`).
- **`DropdownMenu` / Context Menu**: `.surface-popover` container, `p-1`, `h-[26px]` borderless items with `rounded-[6px]` neutral hover highlight (`--color-menu-hi`), soft red hover on destructive items.
- **`Badge`**: `rounded-[4px]`, `text-[11px]`, tabular numbers.
- **`Composer` (Agent & Conversations)**: `.surface-composer` (`rounded-[12px]`, single `border-line-strong`, `bg-raised`, `--shadow-composer`, borderless bottom toolbar).

---

## 7. Closed-Loop Design Fidelity Workflow

Static mockups hide real-world failure modes (long custom gateway model labels, empty-state voids, stacked borders, scroll-state edge cases). Every UI craft change follows a closed-loop verification workflow:

1. **Real-CSS Dev Studio (`/__design`):** Prototype and inspect components inside the Vite dev studio route (`/__design`) using the real compiled `styles.css` + `workspace.css` tokens — never isolated mock CSS.
2. **Real Messy Fixtures:** Verify every component against realistic edge-case fixtures: unmatched custom gateway models (e.g., `Grok 4.7 @ 500k`), long worktree names, empty threads (verifying zero false-positive `Jump to bottom`), active subagents/processes, and both Light + Dark themes.
3. **Playwright Visual Screenshot Check:** Capture live desktop/light/dark screenshots via Playwright and inspect pixel-level alignment, border weight, typography hierarchy, and resting-state calm before shipping.
4. **Automated Ratchet Gate (`pnpm run test:gates`):** Run `tests/design-system-gate.test.ts` to guarantee zero `0 0 0 1px` shadow rings, intact semantic surface classes + proportional radii, and zero off-scale micro typography regressions.
