# Ownkey design

Two surfaces: the seller dashboard (`app.ownkey.dev`), used by the seller's team all day, and
the customer account (`/account/{brand}`, hosted or in an iframe on the brand's site), used by a
buyer for a minute to copy a key, free a site or renew. Both load `shared/palette.css` and
`shared/controls.css` for design tokens, status, avatars and site icons. The dashboard compiles
Tailwind in `dashboard/styles.css`. The account builds `shared/base.css` and `account/account.css`
without Tailwind (`apps/worker/test/web-assets.test.ts`).

## Direction

- Neutral system UI, minimal, light first, with a dark theme from the system or the seller's
  choice (theme button).
  In the spirit of polar.sh (quiet surfaces, strong type, one dark primary action), not a copy
  of it: no brand marks, illustrations or color of theirs.
- Content leads. A screen shows the fewest elements that finish its task; no decoration,
  no icon tiles, no gradients. Shadows distinguish raised surfaces.
- Logos, avatars and other images carry no border. Where an edge is needed, such as a tile
  with no image or a logo preview on a light or dark plate, it is an inset 0.5px `--ring`
  outline drawn over the content, never a 1px `--border`.
- An avatar, logo or icon beside text centers on the text's first line, whatever the size of
  that line: a list row, a drawer header or a page title.
- A busy button shows a 16px spinner left of its busy label (`shared/BusySwap.tsx`). The new
  label fades in and the button's width eases to fit over 200ms. The busy button keeps full
  opacity and `aria-busy`, while the controls it blocks look disabled. With reduced motion only
  the fade remains and the spinner stands still.
- The account page belongs to the brand: its logo and `brands.colors.primary` replace the
  Ownkey accent. Nothing else of the brand is themed, so every brand stays readable.
- The dashboard and account share the tokens, Geist type, two-tone headings and pill buttons
  of `www.ownkey.dev`. Each surface loads its own styles.

## Dashboard

### Tokens

Shared CSS custom properties live in `apps/web/src/shared/palette.css`, with light and dark values.
The dashboard maps them into Tailwind with `@theme inline` (`bg-bg`, `text-muted`, `border-border`).

| Token | Light | Dark | Use |
|---|---|---|---|
| `--bg` | `#ffffff` | `#0a0a0b` | page, drawer |
| `--fg` | `#0b0b0c` | `#f4f4f5` | body and headings |
| `--muted` | `#6b6b73` | `#9b9ba3` | secondary values, labels, the second half of a heading |
| `--border` | `#e6e6e9` | `#26262b` | 1px dividers, inputs, frames |
| `--plate` | `#fafafa` | `#121214` | the sidebar |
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
| `--chart` | `#2f6fed` | `#6b9bff` | revenue on Overview, the fallback for a brand color on Products |
| `--series-new` | `#269364` | `#0e9a3f` | overview: new purchases in the chart and the New licenses stat, green like the New badge |
| `--series-renewal` | `#1b97e2` | `#1180b5` | overview chart: renewals, blue like the Renewal badge |
| `--series-upgrade` | `#6a4ce2` | `#9887ef` | overview chart: upgrades |
| `--series-refund` | `#ec4647` | `#eb6263` | overview chart: refunds and chargebacks |
| `--series-1` to `--series-5` | `#2f6fed` `#f47230` `#00b894` `#f2a600` `#ee7fac` | `#6496fd` `#e76624` `#00a888` `#d28e05` `#e24d8b` | overview chart: top products by revenue |
| `--series-other` | `#a1a1aa` | `#6b6b73` | overview chart: the rest of the products |

Layout tokens: `--page-pad` 40px (16px below 760px), `--page-top` 40px, `--gap-section` 32px,
`--row-pad` 12px, `--title-size` 30px, `--stat-size` 30px.

- Type: Geist (`--font`) and Geist Mono (`--mono`), self-hosted from `@fontsource-variable` because the dashboard CSP
  allows fonts only from `'self'`. Weights 400 and 500 only. Body 14px/1.5; page title 30px,
  drawer title 22px, both 400 with a negative tracking. Mono only for keys, ids, versions, event
  types and hashes, which people copy or match.
- Radius 10px for inputs and buttons that are not pills, 12px for frames (menus, palette,
  dialogs). Primary buttons are pills.
- Focus: a 2px `--primary` outline with 2px offset on every interactive element.
- Icons: hugeicons (`@hugeicons/react`, `@hugeicons/core-free-icons`) at 16px, stroke 1.5;
  chevrons and arrows from `lucide-react`. Provider marks (Lemon Squeezy, Paddle, Polar,
  Stripe, EDD) are monochrome in `currentColor` (`apps/web/src/shared/provider-mark.tsx`).

### Components

The kit is `apps/web/src/dashboard/kit/`, on shadcn/ui primitives in `components/ui/`. A screen
uses the kit and adds no parallel component.

- Raised surfaces use the 0.5px ring and a two-layer shadow without a border. Use
  `shadow-raised-md` for menus, select content, popovers, tooltips and the palette, and
  `shadow-raised-lg` for dialogs, drawers and sheets. In forced-colors mode, a system outline
  marks their edges. Detail disclosures and their lists have flat edges. Use spacing and a light
  hover fill to group related rows. Keep the full border for controls and for groups of stats.
- Heading: two-tone. The lead is `--fg`, an optional rest is `--muted`, and a title ends with a
  period ("Customers.").
- Buttons use `--button-weight` (400). Primary (pill, `--primary` fill), secondary (1px border), ghost, danger (text in
  `--danger`). One primary per view. A write shows its busy label ("Saving…", "Replaying…"),
  ignores a second click while busy, and keeps the user's input with the error beside the
  control when it fails. `WriteButton` is disabled for the support role with the tooltip "View
  only. Ask an owner or admin to make changes."
- Status pairs a word with a 6px dot in a lightly tinted pill. Pill text is 12px at weight 500.
  Healthy states are silent in lists where the default state is already clear. A list row names a blocking problem with a
  warn status after its name and the full reason in the shared tooltip. Unknown data shows no
  status. Detail views can confirm that a payment is
  paid or a license is valid.
- Tables for lists the seller scans: a straight 1px divider aligned with the content edges,
  a rounded hover that extends past those edges, and a chevron when the row opens a drawer.
  Top-align cells and center an avatar or logomark against its row's first line. Long values
  truncate with the full value in the shared tooltip. Keys and emails wrap mid-token only with
  `overflow-wrap: anywhere`. Show compact currency symbols with the currency's full
  fractional precision, whole amounts included ($39.00). A labelled drawer section can visually hide
  redundant column headings.
  Mark the basis of monetary amounts when one table can show amounts with different meanings.
  When a verified proceeds amount is unavailable, show the recorded sale amount with its own
  basis. Keep one basis across a monetary chart or total.
  Adjacent drawer sections use a single separator.
  Show one row per payment. Use a blue amount badge for renewals and a red badge for refunds
  and chargebacks. Put the type or adverse status in the amount tooltip. Keep the provider and
  relative date at the right edge. The payment details show the refund history, tax, fee and net
  amounts. Link related records with the whole row. The linked license in a payment drawer
  shows the full key.
  Event rows put the status and a one-line, redacted failure reason under the event type. A
  row action, such as Replay, sits immediately left of the relative date, does not open the
  drawer, and keeps its busy label and error inside the row. Below 360px it becomes a 30px
  icon button with the same accessible name.
- A list toolbar puts search first, then one pill button per filter, and the sort at the right.
  Search starts at 3 characters, 250ms after the last keystroke. A filter that takes several
  values reads "All" when empty, the option's name for one, and its label with a count for
  several ("Product · 2"). Its menu holds checkbox items with their logo or provider mark,
  toggles without closing, and ends with a Clear item once something is selected. Below 760px
  search takes its own row and the buttons wrap under it.
- Every screen with a period uses `PeriodFilter`, after the picker in Rounds. Its button names the
  days ("26 Nov – 25 Dec 2026", or "All time") without a label. Its panel holds the presets beside
  two months of calendar, and one month under the presets below 760px. The first click on a day
  starts a range, the pointed day shows where it would end, and the second click applies it. Arrows
  move by days and weeks, Page Up and Page Down by months. There is no Apply button and no date
  field. Column headings do not repeat the period.
- A period in the past ends on its last day: current values, such as Valid licenses, show that
  day's value and say so ("On 30 Nov", or a column "Valid on 30 Nov"), and nothing reads "today" or "so far".
- License and payment rows show the product's 14px logo before the product line.
- When each group of a table is a thing of its own, such as a brand with its connections, use
  `sections`: the group's name is a 15px heading over its own divided rows, 36px below the group
  before it. A problem of the whole group and the link that fixes it sit beside the heading.
- Activity lists name the provider and the brand. Below 1000px only the provider's mark
  stays, with the name in its tooltip. A column that does not fit moves under the row's name
  instead of pushing the table sideways.
- A tab names the work that waits behind it ("2 failed"), for the brand picked in the header.
- In customer lists, country flags match the avatar diameter and overlap its right side by 25%,
  with a 1.25px cutout. Reserve the flag space so customer names line up even without a flag.
  In a detail header, keep the avatar separate and put the flag beside the country name.
  Serve flags with dashboard assets. Show relative time in
  activity lists and for event timestamps in drawers. Use the shared tooltip for the exact UTC time.
- Native disclosures hide the browser marker and end their label with a 15px muted chevron
  that turns 180° while open.
- Settings are plain rows (label and one line of help on the left, value or control on the
  right), not cards. When a missing value stops a connection from working, a bordered notice
  with the primary action comes first in its drawer.
- A limit is one bar: the amount used and the limit on the left, what is left or over on the
  right. Over the limit the bar and the amount over it turn `--warn`.
- Group up to four stats in one divided surface.
- A stat may carry hint lines under its label (13px, `--muted`): the change from the previous
  period ("+12% from the previous 30 days", U+2212 for minus) or what the number covers.
  Pair positive and negative changes with Lucide's `TrendingUp` or `TrendingDown` icon at 14px, a
  sign and the corresponding foreground tone. Revenue always compares with the period before, also
  when some of its amounts are recorded sales without confirmed proceeds. Neutral hints use
  `--muted`. A hint wraps to a second line only when it does not fit, then clamps. Sparklines align to the bottom of their stat.
- Charts come from `@reuse-sh/charts` and keep its look: dotted grid, rounded bars, one dark
  tooltip, and a pill that names the point on the axis. `dashboard/styles.css` maps its colors to
  the dashboard theme. Do not restyle a chart here; change the library. The one exception is the
  wider tooltip of the overview chart, which keeps long product names apart.
- Sparklines show daily values in UTC, with a dot on the last day. The overview chart opens on
  Total: revenue after refunds as a line, over a dashed grey line of the period it compares with.
  A single day is a bar beside a paler bar of the day it compares with.
  Kind and Product stack the same revenue in bars, refunds below zero. Their series use the
  `--series-*` tokens, the tooltip adds the number of payments to each amount, and the share table
  under the chart dims the other series on hover. A menu picks Daily, Weekly or Monthly points; until
  then points are daily to three months, weekly to 80 weeks and monthly beyond. A choice that would
  draw fewer than 2 or more than 400 points is off. Draw the
  selected period's data in summary sparklines. Show a count when history is unavailable. A
  group of stat sparklines shares one selected day: hovering, dragging across, or arrowing over
  one sparkline marks that day on all of them, and one tooltip lists its date and every value.
  Each stat of a group has its own color, and the tooltip marks its value with a square of that
  color. Overview uses `--chart` for Revenue, `--series-new` for New licenses, and the library's
  violet for Valid licenses, lighter in the light theme to show on the dark tooltip, and orange for Production sites. Licenses uses the same violet for
  Valid, amber for Expiring and red for Disabled. A brand color does not replace them, because it
  could match another stat.
  The Licenses stat cards form such a group over the last 30 days; a stat without stored
  history (Past due) shows its count only. A product row (Products, Top products) may carry a
  static sparkline: no hover, tooltip or focus. In Top products it sits left of its number in
  the cell and hides below 760px. The Products table shows one line per product (name and
  readiness, no slug) where the Name column holds both; where it does not, the readiness badge wraps under the name instead of truncating it. It draws one revenue sparkline per row in its own fixed-width column, narrower
  below 1150px, so the line never moves with the width of a number. A product with no revenue
  draws a flat grey line there. Revenue, New, Valid licenses and Plans are right-aligned
  columns of fixed width, Valid licenses sized to content below 1100px; Valid licenses carries its change over the period beside the count (+55 green,
  −2 red, 0 muted). New and Plans hide below 1045px, so the table fits beside the sidebar, and Valid licenses hides below 480px. Below 760px the Name column may take 176px, so a short name and its badge fit; from 760px to 1045px it is capped at the room the other columns leave with amounts up to five digits, so a long name truncates instead of pushing the table sideways. A product row's revenue sparkline draws the trailing
  7-day average of daily values; weekly buckets draw as they are. A revenue sparkline on Products uses the selected brand's
  primary color when it has a 3:1 contrast with `--bg` in the current scheme, or else `--chart`.
- A drawer shows the current state and actions first. Align the content of each row with its
  section heading. Extend the rounded row hover 12px to either side. Use light dividers and a
  thin, stable scrollbar with a transparent track. Pending content shows a static skeleton.
  A drawer opened from a list shows what its row already holds at once, with skeletons only for
  the rest. When a filter, sort, period or search changes, the previous rows stay in place and
  fade to half opacity after 250ms if the answer has not come (`kit/updating.tsx`). Rows of
  another brand never stay.
  Use full-width dividers between
  customer sections and detail groups. Customer sections show compact license and payment
  rows. A row opens the selected record in the same drawer. Keep license keys masked in the
  summary, and show the full key with Copy in the details. Keep customer identity and status
  in the header and group revenue, payments, and licenses in compact stats below it.
- Empty states say what is missing and name the next action. Errors keep the user's input and
  say how to recover.
- Copy buttons change their label to "Copied" for 1.5 s and keep their width.
- Destructive actions confirm first in a dialog whose text names the consequence.

### Layout

- A 240px sidebar on `--plate` holds the logo, Search, navigation and signed-in user. The
  theme button sits at the right end of the logo row: a ghost icon button showing the active
  scheme (sun in light, moon in dark), named "Switch to dark" or "Switch to light". A click
  flips the scheme; landing on the system scheme forgets the choice. The account page follows the
  system only.
  Active navigation uses `--well`. The desktop header to the right of the sidebar holds the
  seller name and brand switcher. On narrow screens the menu sheet holds those controls.
  Search shows the platform key shortcut in the interface font without a border.
- One content column, centered, max 1200px, `--page-pad` on the sides.
- Detail and edits open in a right drawer, 560px wide and full width below 640px, over a scrim.
  A form replaces the drawer's view with Back, and Close keeps its place; drawers never stack. Esc closes the innermost
  layer (palette, then dialog, then form, then drawer) and focus returns to its opener.
- Below 760px the sidebar becomes a top bar with the logo, the theme button and a Menu button
  that opens the same sidebar as a sheet.
- The logo is the Ownkey mark and wordmark lockup (`dashboard/kit/ownkey-logo.tsx`), 20px tall
  in `currentColor`, with the accessible name "Ownkey". The sidebar, the top bar and the
  sign-in page show it. The favicon is the mark alone in `--fg`, light and dark, and the
  180px Apple touch icon puts it on `--bg` light. Account pages and buyer emails carry the
  seller's brand, not the Ownkey logo.
- The URL is the state of a list: filters, the open drawer (`id`), detail selection
  (`license` or `payment` on Customers) and any section hint (`tab`) are search params.
  Reload and Back reopen the corresponding view.

## Account

### Tokens and typography

The account and dashboard use `apps/web/src/shared/palette.css` for light and dark themes.
Both use the same values for `--bg`, `--fg`, `--muted`,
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
  The hosted view shows the brand mark. The embed fills from its top to the bottom of the viewport, at least
  480px, and grows with content. Embedded account views start
  `--section-gap` (56px) below the frame's top, and the first skeleton line sits where the
  title's letters start. Until the account is ready the embed shows a skeleton in its place,
  then fades the account in. Account skeletons are thin lines in a light tint of the text color
  that pulse slowly, and stay still under reduced motion. Storefronts give the embed the full page
  width between their navigation and footer, with no title of their own.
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
  An assistive click confirms once. Confirmation and failure appear next to the action. On
  large screens with a fine pointer, reveal an idle deactivation action on row hover or
  focus without moving text. Site rows use the same component in the account and dashboard,
  with visible actions on narrow and touch layouts. Below 640px, use a square icon next to
  the site address. In the account, the icon opens an anchored confirmation with Cancel
  and a separate action button. Keep the hold action for sites on wider screens and for devices.
- Use anchored menus with a 32px trigger, radius 14px, 4px padding, 36px items and a 1px gap.
  Pointer opening leaves items neutral. Arrow keys move focus. Escape returns focus to the trigger. Tab and an outside click dismiss the menu.
  The account popover shares the menu surface and is non-modal.
- The 26px account trigger avatar and compact dashboard customer avatars show Gravatar with a
  no-referrer image over a deterministic Marble fallback. Use the shared site icon before a
  site address. Local, staging and unavailable icons use a globe. The account popover shows
  identity, the purchase count and sign-out.
- Open installation steps and versions in sibling cards beneath the key and download card.
  Keep one panel open. Escape closes it and returns focus to the trigger. Show feedback
  next to the action and expand disclosures within the iframe's page flow.
- The payment success moment is one centered status with no card: a 48px accent ring mark, a
  26px title, one muted line, then at most one primary action. While confirming, an arc spins
  on the ring. On payment it closes into the ring (about 380ms), the check draws, and side
  bursts of confetti fire once over the whole page, drawn by `embed.js` when embedded. With
  reduced motion the arc stands still, the success mark fades in and no confetti falls.
- Reduce motion by removing button scale and menu motion. Copy transitions use opacity
  alone, and the hold keeps an immediate visual cue while its timer runs.

### License states

| State | Visible status | Notice and action |
|---|---|---|
| Renews automatically | | Billing shows the date and known price. Download is primary. |
| Canceled, more than 30 days | | Renewable licenses explain when to renew. Download is primary. |
| Provider will not charge again | | Billing names the old provider, says it will not charge again, and explains renewal: pay now, the new period starts at the end date, the key stays, then it renews each period. The old provider's billing line and manage action are hidden. Within 30 days the bar says the subscription will not charge again, with Renew, and Billing keeps the payment terms. |
| Renewable, ends within 30 days | Ends in N days | Renew is primary. |
| Past due | Payment failed | Update payment method is primary when available. |
| Paused | | Billing shows the pause. Download is primary. When paying resumes the subscription, Billing offers Renew and says the card is charged at once. |
| Expired | Expired | Show the end date. Renew is primary when available, and says the card is charged at once when it resumes a paused subscription. Plans with lifetime download rights retain the latest download. |
| Disabled | Disabled | Explain the known cause and provide support guidance. |
| Test purchase | Test purchase | The bar says downloads and updates open after a live payment. Billing promises no updates and says a live payment adds updates from its date. Replaces every status except Disabled and Expired without lifetime download rights. |
| Lifetime | | Billing identifies the one-time purchase. Download is primary. |

A visible status has a 6px dot and a text label. The status, one sentence about it and its
primary action share one bordered state bar under the license title. Below 640px the action
spans the bar. Billing keeps the facts and any other action, never a second copy of the bar's
action. Routine manual-renewal guidance belongs in Billing when no bar shows. The account
avatar sits at the right of the brand row. The embed has no brand row, so there the avatar sits
at the right of the page title. License expiry copy explains renewal without promising
what the product does after expiry. When the store cannot take a renewal online, Billing says so,
gives the date updates continue to and links support when the brand has a support page, in place
of a Renew that would fail or the server's error.
