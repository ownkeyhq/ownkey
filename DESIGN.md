# Ownkey design

Two surfaces: the seller dashboard (`app.ownkey.dev`), used by the seller's team all day, and
the customer account (`/account/{brand}`, hosted or in an iframe on the brand's site), used by a
buyer for a minute to copy a key, free a site or renew. They share the direction below and keep
separate stylesheets: the dashboard loads `apps/web/src/dashboard/styles.css` (Tailwind, Geist),
the account loads `apps/web/src/shared/base.css` and `account.css`, and no dashboard CSS reaches
the account page (`apps/worker/test/web-assets.test.ts`).

## Direction

- Neutral system UI, minimal, light first, with a dark theme from `prefers-color-scheme`.
  In the spirit of polar.sh (quiet surfaces, strong type, one dark primary action), not a copy
  of it: no brand marks, illustrations or color of theirs.
- Content leads. A screen shows the fewest elements that finish its task; no decoration,
  no icon tiles, no gradients. Shadows distinguish raised surfaces.
- The account page belongs to the brand: its logo and `brands.colors.primary` replace the
  Ownkey accent. Nothing else of the brand is themed, so every brand stays readable.
- The dashboard looks like the same product as `www.ownkey.dev`: its tokens, Geist type,
  two-tone headings and pill primary button.

## Dashboard

### Tokens

CSS custom properties on `:root` in `apps/web/src/dashboard/styles.css`, overridden under
`@media (prefers-color-scheme: dark)`, and mapped into Tailwind with `@theme inline` (`bg-bg`,
`text-muted`, `border-border`, ...). There is no theme toggle.

| Token | Light | Dark | Use |
|---|---|---|---|
| `--bg` | `#ffffff` | `#0a0a0b` | page, drawer |
| `--fg` | `#0b0b0c` | `#f4f4f5` | body and headings |
| `--muted` | `#6b6b73` | `#9b9ba3` | secondary values, labels, the second half of a heading |
| `--border` | `#e6e6e9` | `#26262b` | 1px dividers, inputs, frames |
| `--plate` | `#f4f4f5` | `#121214` | the sidebar |
| `--frame` | `#ffffff` | `#18181b` | menus, palette, dialogs |
| `--subtle` | `#f7f7f8` | `#1c1c1f` | notices, the key plate, filled inputs |
| `--hover` | `#f4f4f5` | `#232327` | row and menu-item hover, the current nav item |
| `--well` | `#f0f0f2` | `#1f1f23` | inset surfaces |
| `--ring` | `rgb(0 0 0 / 8%)` | `rgb(255 255 255 / 12%)` | 0.5px outline around raised surfaces |
| `--shadow-strength` | `1` | `6` | multiplier for shadow opacity |
| `--shadow-xs` | 1px and 2px offsets | same offsets | small elevation token |
| `--shadow-md` | 2px and 8px offsets | same offsets | menus, select content, popovers, tooltips, palette |
| `--shadow-lg` | 4px and 16px offsets | same offsets | dialogs, drawers, sheets |
| `--primary` | `#0b0b0c` | `#f4f4f5` | primary button, focus ring |
| `--primary-fg` | `#ffffff` | `#0b0b0c` | text on the primary |
| `--ok` | `#137a3d` | `#4ade80` | valid, paid |
| `--warn` | `#9a5b00` | `#fbbf24` | expiring, past due, pending, missing setup |
| `--danger` | `#c4232d` | `#ff6b6b` | destructive actions, failed, disabled, chargeback |
| `--scrim` | `rgb(11 11 12 / 0.16)` | `rgb(0 0 0 / 0.5)` | behind a drawer, palette or dialog |
| `--chart` | `#2f6fed` | `#6b9bff` | the bars of the overview chart |

Layout tokens: `--page-pad` 40px (16px below 760px), `--page-top` 48px, `--gap-section` 48px,
`--row-pad` 13px, `--title-size` 30px, `--stat-size` 36px.

- Type: Geist (`--font`) and Geist Mono (`--mono`), self-hosted from `@fontsource-variable` because the dashboard CSP
  allows fonts only from `'self'`. Weights 400 and 500 only. Body 14px/1.5; page title 30px,
  drawer title 22px, both 400 with a negative tracking. Mono only for keys, ids, versions, event
  types and hashes, which people copy or match.
- Radius 10px for inputs and buttons that are not pills, 12px for frames (menus, palette,
  dialogs). Primary buttons are pills.
- Focus: a 2px `--primary` outline with 2px offset on every interactive element.
- Icons: hugeicons (`@hugeicons/react`, `@hugeicons/core-free-icons`) at 16px, stroke 1.5;
  chevrons and arrows from `lucide-react`. Provider marks (Lemon Squeezy, Paddle, Polar, EDD)
  are monochrome in `currentColor` (`kit/provider-mark.tsx`).

### Components

The kit is `apps/web/src/dashboard/kit/`, on shadcn/ui primitives in `components/ui/`. A screen
uses the kit and adds no parallel component.

- Raised surfaces use the 0.5px ring and a two-layer shadow without a border. Use
  `shadow-raised-md` for menus, select content, popovers, tooltips and the palette, and
  `shadow-raised-lg` for dialogs, drawers and sheets. In forced-colors mode, a system outline
  marks their edges. Cards, tables and settings rows stay flat with 1px borders or dividers.
- Heading: two-tone. The lead is `--fg`, an optional rest is `--muted`, and a title ends with a
  period ("Customers.").
- Buttons: primary (pill, `--primary` fill), secondary (1px border), ghost, danger (text in
  `--danger`). One primary per view. A write shows its busy label ("Saving…", "Replaying…"),
  ignores a second click while busy, and keeps the user's input with the error beside the
  control when it fails. `WriteButton` is disabled for the support role with the title "View
  only. Ask an owner or admin to make changes."
- Status: a word with a 6px dot in its tone, never color alone. Healthy states are silent: a
  valid license, an active connection and a processed event show no status in lists.
- Tables for lists the seller scans: a 1px divider per row, rounded hover on the whole row, the
  whole row opens the drawer, a chevron at the end. Long values truncate with the full value in
  `title`; keys and emails never wrap mid-token without `overflow-wrap: anywhere`.
- Settings are plain rows (label and one line of help on the left, value or control on the
  right), not cards.
- At most four stats on a page.
- A stat may carry hint lines under its label (13px, `--muted`): the change from the previous
  period ("+12% from the previous 30 days", U+2212 for minus) or what the number covers. A change
  is not a status, so it has no color.
- Charts: one series at a time, bars by UTC day, horizontal grid lines in `--border`, muted 12px
  axis labels, no animation, and a visually hidden caption that states the total and the peak.
  The bars use `--chart`, or the selected brand's `colors.primary` when one brand is selected and
  that color keeps a 3:1 contrast with `--bg` in the current scheme.
- Ids and technical fields (ids, external ids, sha256, raw reasons) live in a drawer's Details
  section, never in lists or headers. License keys are masked in lists and shown in full with
  Copy in the drawer.
- Empty states say what is missing and name the next action. Errors keep the user's input and
  say how to recover.
- Copy buttons change their label to "Copied" for 1.5 s and keep their width.
- Destructive actions confirm first in a dialog whose text names the consequence.

### Layout

- A 240px sidebar on `--plate`: wordmark, seller name with the brand switcher ("All brands"),
  Search with `⌘K` (Ctrl K off macOS), the navigation (Overview, Customers, Licenses, Payments, Products, Activity with a count
  of failed events and open match items, Settings with its sub-pages), and the signed-in email
  with the role and Sign out at the bottom.
- One content column, centered, max 1200px, `--page-pad` on the sides.
- Detail and edits open in a right drawer, 560px wide and full width below 640px, over a scrim.
  A form replaces the drawer's view with Back; drawers never stack. Esc closes the innermost
  layer (palette, then dialog, then form, then drawer) and focus returns to its opener.
- Below 760px the sidebar becomes a top bar with the wordmark and a Menu button that opens the
  same sidebar as a sheet.
- The URL is the state of a list: filters, the open drawer (`id`) and its tab (`tab`) are search
  params, so reload, Back and a shared link reopen the same view.

## Account

### Tokens

CSS custom properties on `:root`, overridden under `@media (prefers-color-scheme: dark)`.

| Token | Light | Dark | Use |
|---|---|---|---|
| `--bg` | `#ffffff` | `#0b0b0c` | page |
| `--bg-subtle` | `#f7f7f8` | `#141416` | sidebars, table headers, code |
| `--border` | `#e6e6e9` | `#26262b` | 1px dividers and inputs |
| `--text` | `#0b0b0c` | `#f4f4f5` | body and headings |
| `--text-muted` | `#6b6b73` | `#9b9ba3` | secondary values, labels |
| `--accent` | `#0b0b0c` | `#f4f4f5` | primary button; the account page sets it from the brand |
| `--accent-text` | `#ffffff` | `#0b0b0c` | text on the accent |
| `--danger` | `#c4232d` | `#ff6b6b` | destructive actions, failed states |
| `--ok` | `#137a3d` | `#4ade80` | valid / paid states |
| `--warn` | `#9a5b00` | `#fbbf24` | expiring, past due |

- Type: the system stack (`-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica,
  Arial, sans-serif`); monospace (`ui-monospace, SFMono-Regular, Menlo, monospace`) only for
  license keys, ids and versions, which people copy. Sizes 13, 14 (body), 16, 20, 28; weights
  400, 500, 600.
- Spacing on a 4px grid: 4, 8, 12, 16, 24, 32, 48. Radius 6 for controls, 10 for panels.
- Focus: a 2px `--accent` ring with 2px offset on every interactive element.
- Status is a word with a small dot in its color, never color alone.

### Components

- Buttons: primary (accent fill), secondary (border), danger (text in `--danger`, border on
  hover). One primary per view.
- Empty states say what is missing and name the next action. Errors keep the user's input and
  say how to recover.
- Copy buttons change their label to "Copied" for 1.5 s and keep their width.

### Layout

- Account: one column, max width 720px, 16px side gutter on phones, no horizontal scroll at
  320px. In an iframe the page has no outer margin and reports its height to the parent.
