# Validation contract

Before delivery:

1. PPTX opens and has the expected number of slides.
2. No shape or text box exceeds the slide bounds.
3. Body text contrast is at least 3.0 against its own background (target 4.5).
4. No full-page dark background unless the user explicitly asked for dark.
5. Chinese text has no missing-glyph boxes.
6. PDF renders every page; PNG previews are exported from the same deck.

The `verify_pptx` script checks file presence, size and slide count. Geometry/contrast checks belong to the page's own build script or the host renderer.
