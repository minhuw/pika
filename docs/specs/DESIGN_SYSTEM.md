# Pika Design System — Graphite Compact

Single canonical visual language for Pika across Workspace (`Agent`, `Code`, `Writing`, `Browser`, `Desktop`, `Conversations`, `Chatrooms`), Archive/Trace, Settings, Dialogs, and Desktop chrome.

Architecture and interaction workflows live in [DESIGN.workspace.v2.md](DESIGN.workspace.v2.md) and [DESIGN.workspace.md](DESIGN.workspace.md). All **visual tokens, typography, radii, elevation, and component primitives** are governed here.

---

## 1. Visual Identity

- **Palette Temperature — Subtle Warm Graphite:** Eliminates cold blue-slate sterility while staying strictly neutral enough for Monaco syntax highlighting, ANSI terminals, Diff greens/reds, and macOS native chrome.
- **95% Monochrome Accent:** Primary CTAs, active selections, and focus rings use high-contrast Graphite Ink (`#1c1b1a` light / `#f5f4ef` dark). Decorative brand purple/blue fills are retired.
- **Color Means State:** Saturated hue is reserved exclusively for real semantic state (`blue` running, `green` online/done, `amber` needs approval/attention, `red` error/destructive) and Trace record-kind / model badges.
- **Compact High-Density Layout:** `28px` standard control and nav-row height, tight vertical rhythm, crisp scannable metadata with tabular numbers.
- **Soft Native Elevation:** Translucent hairlines (`rgb(... / 0.08)`) paired with light environmental shadows (and dark-mode `inset 0 1px 0` micro-bevel) rather than heavy hard borders.

---

## 2. Typography

All primary fonts are self-hosted offline in `apps/web/src/assets/fonts/` under SIL OFL 1.1 (zero external CDN requests).

| Role | Token | Font Stack |
| --- | --- | --- |
| **UI & Prose** | `--font-sans` | `"Google Sans", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", system-ui, sans-serif` |
| **Code, Paths, Branches, Terminal** | `--font-mono` | `"Google Sans Code", "Symbols Nerd Font Mono", ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace` |
| **Brand Wordmark** | `--font-brand` | `"Aileron", "Google Sans", system-ui, sans-serif` |

### Strict Type Scale (5 steps)

| Step | Size | Line Height | Usage |
| --- | --- | --- | --- |
| `micro` | `11px` | `1.35` | Card metadata, badges, timestamps, `kbd` hints, secondary tags |
| `chrome` | `12px` | `1.4` | Sidebar items, toolbar labels, menus, compact controls |
| `body` | `13px` | `1.45` | Default UI body, buttons, inputs, thread prose, dialog body |
| `title` | `14px` | `1.35` | Card titles, dialog titles, section headings |
| `display` | `16px+` | `1.25` | Top-level page titles and empty-state headers |

Avoid inventing half-pixel intermediates (`10.5px`, `11.5px`, `12.5px`, `13.5px`) in new code; prefer these 5 steps (`12px` or `13px`). Use `tabular-nums` (`tnum`) on all counts, durations, costs, and timestamps.

---

## 3. Color & Surface Ladder

One unified token set in `apps/web/src/styles.css` (`@theme` and `[data-theme="dark"]`). Workspace `--ws-*` utilities in `apps/web/src/nodes/chrome/workspace.css` alias directly to these tokens so Workspace, Dialogs, Menus, Archive, and Settings share one palette.

| Level | Semantic Role | Light (`:root`) | Dark (`[data-theme="dark"]`) |
| --- | --- | --- | --- |
| `shell` (`--color-sidebar` / `--ws-shell`) | Recessed app chrome, Activity Rail, sidebar canvas | `#f5f5f3` | `#141413` |
| `card` (`--color-soft` / `--ws-card`) | Adaptive sidebar cards, secondary surfaces | `#fbfbfa` | `#1b1b19` |
| `canvas` (`--color-page` / `--ws-inset`) | Main document sheet, thread stream, editor canvas | `#ffffff` | `#171715` |
| `raised` (`--color-raised` / `--ws-pill`) | Active pill rows, inputs, secondary buttons, search bar | `#ffffff` | `#242421` |
| `float` (`--color-float`) | Context menus, popovers, dialogs, floating cards | `#ffffff` | `#20201d` |

### Ink & Lines

| Token | Light | Dark |
| --- | --- | --- |
| `--color-ink` | `#1a1918` | `#efeee9` |
| `--color-muted` | `#57544f` | `#a3a199` |
| `--color-subtle` | `#7d7973` | `#7a7870` |
| `--color-line` | `#e7e6e2` (`--ws-line`: `rgb(28 27 25 / 0.085)`) | `#2a2a27` (`--ws-line`: `rgb(248 246 240 / 0.085)`) |
| `--color-line-strong` | `#d5d3cd` (`--ws-line-strong`: `rgb(28 27 25 / 0.15)`) | `#3b3a36` (`--ws-line-strong`: `rgb(248 246 240 / 0.15)`) |

### Monochrome Accent & Semantic Status

| Token | Light | Dark | Usage |
| --- | --- | --- | --- |
| `--color-accent` | `#1c1b1a` | `#f5f4ef` | Primary CTA background, active indicators, keyboard focus rings |
| `--color-on-accent` | `#ffffff` | `#141413` | Text/icons on `--color-accent` |
| `--color-accent-soft` | `rgb(28 27 25 / 0.08)` | `rgb(245 244 239 / 0.14)` | Subtle focus halo, selection tint, highlighted rows |
| `--color-menu-hi` | `rgb(28 27 25 / 0.065)` | `rgb(248 246 240 / 0.085)` | Menu item hover/focus highlight (strictly neutral) |
| `--color-blue` / `-glyph` | `#2563eb` | `#68aaf7` | Running agent, active streaming |
| `--color-green` / `-glyph` | `#167a3e` | `#52d183` | Online node, completed run, git additions |
| `--color-yellow` / `-glyph` | `#b45309` | `#f5ba42` | Needs approval / attention, warnings |
| `--color-red` / `-glyph` | `#c82c23` | `#f6796d` | Error, failed command, destructive action |

---

## 4. Geometry, Density & Elevation

### Strict Radii (4 tiers + pill)

| Tier | Token | Value | Usage |
| --- | --- | --- | --- |
| `xs` | `--radius-xs` | `4px` | Status badges, `kbd` keys, inline code chips |
| `sm` | `--radius-sm` | `6px` | Buttons, inputs, search bars, sidebar nav rows, menu items |
| `md` | `--radius-md` | `9px` | Adaptive cards, context menus, popovers, dialogs, floating cards |
| `lg` | `--radius-lg` | `12px` | Composers, inset canvas sheets |
| `pill` | `9999px` | `9999px` | Circular icon sends, live status dots |

Do not introduce off-scale radii (`3px`, `5px`, `7px`, `8px`, `10px`, `11px`, `14px`) in new code.

### Control Heights

| Tier | Height | Usage |
| --- | --- | --- |
| `compact` | `24px` (`h-6`) | Inline hover icon buttons, dense toolbar pills |
| `standard` | `28px` (`h-7`) | Standard buttons, inputs, sidebar rows, menu items (`26–28px`) |
| `prominent` | `32px` (`h-8`) | Sidebar search pill, primary dialog CTAs |

### Shell Geometry

- **Far-Left Activity Rail:** `56px` wide, `40×40px` mode buttons, `20px` icons (`1.65px` stroke).
- **Contextual Left Sidebar:** `272px` default width (`220–420px` resizable), `40px` header aligned with macOS traffic lights (`{ x: 16, y: 13 }`).
- **Top Strip:** `40px` height (`h-10`).

### Iconography & Motion

- **Icons:** Linear stroke `1.5px` in standard UI, `1.65px` on Activity Rail; sizes `14px` (inline/menu), `16px` (toolbar), `20px` (Activity Rail).
- **Motion:** `120ms ease` for hover/press/menu micro-interactions; `180ms ease` for panel collapse/expand; respect `prefers-reduced-motion`.

---

## 5. Component Primitives (`apps/web/src/components/ui-shadcn/`)

All new and updated UI surfaces must use these primitives or match their exact token contract:

- **`Button`**: `rounded-[6px]`, `h-7` default (`h-6` sm / `h-8` md). `default` = monochrome Graphite Ink (`bg-accent text-on-accent`), `outline` = raised surface with soft hairline + subtle pill shadow, `ghost` = neutral hover, `destructive` = error tone.
- **`Input`**: `rounded-[6px]`, `h-7`, soft hairline + pill shadow, `bg-raised`, clean sans text (`font-mono` opt-in for code/paths).
- **`Dialog` / `AlertDialog`**: `rounded-[9px]`, `bg-[var(--color-float)]`, soft hairline border + `--shadow-float`.
- **`DropdownMenu` / Context Menu**: `rounded-[9px]`, `p-1`, `h-[26px]` items with `rounded-[6px]` neutral hover highlight (`--color-menu-hi`), soft red hover on destructive items.
- **`Popover`**: `rounded-[9px]`, `bg-[var(--color-float)]`, soft hairline + `--shadow-float`.
- **`Badge`**: `rounded-[4px]`, `text-[11px]`/`text-[12px]`, tabular numbers.
- **`Composer` (Agent & Conversations)**: `rounded-[12px]`, `bg-[var(--ws-inset)]`, `--ws-composer-shadow`.
