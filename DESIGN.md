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
- The dashboard and account share the tokens, Geist type, two-tone headings and pill buttons
  of `www.ownkey.dev`. Each surface loads its own styles.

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
  are monochrome in `currentColor` (`apps/web/src/shared/provider-mark.tsx`).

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

### Tokens and typography

The account declares its palette in `apps/web/src/shared/base.css` and applies dark values
with `prefers-color-scheme`. It shares the dashboard values for `--bg`, `--fg`, `--muted`,
`--border`, `--plate`, `--frame`, `--subtle`, `--hover`, `--ok`, `--warn`, `--danger` and
`--scrim`.

| Token | Light | Dark |
|---|---|---|
| `--well` | `#f0f0f2` | `#1f1f23` |
| `--ring` | `rgb(0 0 0 / 8%)` | `rgb(255 255 255 / 12%)` |
| `--shadow-strength` | 1 | 6 |

Raised surfaces use the half-pixel ring and two-layer `--shadow-xs` for cards or `--shadow-md`
for menus and account popovers. `--shadow-lg` is for dashboard dialogs and drawers. Every
shadow alpha scales with `--shadow-strength`. List cards use a 1px `--border` and radius 24px.

The brand's primary color supplies `--accent` and its contrasting `--accent-fg`. The neutral
pair comes from `--fg` and `--bg`. In dark mode the neutral pair also takes over when the brand
color has less than 3:1 contrast against the background. Use the accent for the primary action
and the 2px focus ring, with a 2px offset.

Geist and Geist Mono load from the account origin. Body is 14px/1.5 with weights 400 and 500.
Titles use 30px, or 26px below 640px, with weight 400 and −0.02em tracking. The first phrase uses
`--fg` and the supporting phrase uses `--muted`. Section headings use 20px, labels use 13px,
and keys and versions use monospace.

### Components and layout

- Keep one column up to 760px wide, with 16px side gutters and 40px top padding. Leave 56px
  between sections, or 40px below 640px. Sign-in content is 440px wide with 72px top padding.
  The hosted view shows the brand mark. The embedded view reports its height to the parent.
- Key and download cards are raised with 28px padding, or 20px below 640px. Keep lists in
  plain bordered cards with 6px vertical and 22px horizontal padding. Rows use 14px vertical
  padding and extend 16px past the content edge. Inset dividers align with text and disappear
  beside a hovered interactive row. Interactive rows use radius 14px.
- Buttons use a pill at 30px, 36px or 44px. Primary uses the accent, secondary uses an inset
  border, soft uses `--well`, and ghost uses a transparent background. Show one primary
  action per view. A busy action keeps its place and reports errors nearby.
- The key plate uses `--well`, radius 22px, and wraps the full key. Copy uses a 32px icon
  button with a check on success, 200ms transitions, a 1600ms reset, and a polite status
  announcement.
- Site and device deactivation uses a 1200ms hold with a left-to-right fill. Release, leave,
  cancel, blur and Escape cancel an unfinished hold. Space and Enter work without repeat.
  An assistive click confirms once. Confirmation and failure appear next to the action.
- Use anchored menus with a 32px trigger, radius 14px, 4px padding and 36px items. Arrow keys
  move focus. Escape returns focus to the trigger. Tab and an outside click dismiss the menu.
  The account popover shares the menu surface and is non-modal.
- The 36px avatar shows Gravatar with a no-referrer image and falls back to initials. The
  account popover shows identity, the purchase count and sign-out.
- Open installation steps and versions in sibling cards beneath the key and download card.
  Keep one panel open. Escape closes it and returns focus to the trigger. Use inline
  feedback and disclosure in the iframe, with no fixed overlays or modal dialogs.
- Reduce motion by removing button scale and menu motion. Copy transitions use opacity
  alone, and the hold keeps an immediate visual cue while its timer runs.

### License states

| State | Visible status | Notice and action |
|---|---|---|
| Renews automatically | | Billing shows the date and known price. Download is primary. |
| Canceled, more than 30 days | | Renewable licenses explain when to renew. Download is primary. |
| Renewable, ends within 30 days | Ends in N days | Renew is primary. |
| Past due | Payment failed | Update payment method is primary when available. |
| Paused | | Billing shows the pause. Download is primary. |
| Expired | Expired | Show the end date. Renew is primary when available. Plans with lifetime download rights retain the latest download. |
| Disabled | Disabled | Explain the known cause and provide support guidance. |
| Lifetime | | Billing identifies the one-time purchase. Download is primary. |

A visible status has a 6px dot and a text label. Notice boxes use radius 14px, a tone at 35%
for the border and at 7% for the fill. License expiry copy explains renewal without promising
what the product does after expiry.
