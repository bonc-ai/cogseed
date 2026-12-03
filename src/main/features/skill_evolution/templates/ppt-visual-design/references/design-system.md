# Design system

Source: the 17-page KSTAR × Skill deck built in task `ksreq-97e584549879` and restyled in `ksreq-4f1f9339756a`.

## Tokens

- Paper: `#FCFCF9`; panel: `#FFFFFF`; ink: `#15181D`; muted: `#535C68`; dim: `#6B7480`.
- KSTAR teal: `#0F7A6B`; Skill amber: `#B4610C`; blue `#2F5D8C`; rose `#A3485A`.
- Tints: `#EEF6F3` (teal), `#F0F4EC` (warm), `#EEF1F5` (slate), `#F7EDEF` (rose).
- 16:9 slide: 13.3333 × 7.5 inches.

## Primitives

`helpers.py` provides `new`, `rect`, `txt`, `kicker`, `head`, `footer`, `item`, `card`, and `C` (hex → RGBColor). Reuse these before adding page-local drawing code.

## Rules

- Default light. Dark only on explicit request.
- No text-only page: every page gets a background treatment and at least one card/color block.
- Body copy stays readable at projection size; headings are the visual anchor.
- Keep the same token set across pages; do not introduce one-off hex values.
