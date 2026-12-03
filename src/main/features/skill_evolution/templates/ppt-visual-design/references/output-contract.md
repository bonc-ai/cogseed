# Output contract

Deliver PPTX + PDF + page PNGs. The three files must describe the same deck.

- `deck.pptx`: editable, 16:9, no text-only pages.
- `deck.pdf`: rendered from the PPTX; visual truth for readers whose preview cannot show shapes.
- `preview/pNN.png`: one image per page; used when the in-app preview only reads text.

Record page count, geometry result, minimum contrast, dark-page count and CJK glyph check. Failures must be reported, not hidden.
