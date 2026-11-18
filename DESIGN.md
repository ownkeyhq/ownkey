# Ownkey design

Two surfaces share one system: the seller dashboard (`app.ownkey.dev`), used by the seller's
team all day, and the customer account (`/account/{brand}`, hosted or in an iframe on the
brand's site), used by a buyer for a minute to copy a key, free a site or renew.

## Direction

- Neutral system UI, minimal, light first, with a dark theme from `prefers-color-scheme`.
  In the spirit of polar.sh (quiet surfaces, strong type, one dark primary action), not a copy
  of it: no brand marks, illustrations or color of theirs.
- Content leads. A screen shows the fewest elements that finish its task; no decoration,
  no icon tiles, no gradients, no shadows beyond a 1px border and the focus ring.
- The account page belongs to the brand: its logo and `brands.colors.primary` replace the
  Ownkey accent. Nothing else of the brand is themed, so every brand stays readable.

## Tokens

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

## Components

- Buttons: primary (accent fill), secondary (border), danger (text in `--danger`, border on
  hover). One primary per view.
- Tables for lists the seller scans; rows open a detail view. Long values truncate with the
  full value in `title`; keys and emails never wrap mid-token without `overflow-wrap:
  anywhere`.
- Empty states say what is missing and name the next action. Errors keep the user's input and
  say how to recover.
- Copy buttons change their label to "Copied" for 1.5 s and keep their width.

## Layout

- Dashboard: a left navigation column (Customers, Products, Connections, Events, Match queue,
  API keys) and one content column, max width 1120px. Below 760px the navigation becomes a
  top row that scrolls sideways.
- Account: one column, max width 720px, 16px side gutter on phones, no horizontal scroll at
  320px. In an iframe the page has no outer margin and reports its height to the parent.
