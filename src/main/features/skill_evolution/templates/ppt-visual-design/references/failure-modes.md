# Failure modes

- Missing input: ask; do not fabricate.
- Missing rendering engine: state the limitation and deliver the PPTX plus any text preview; do not claim a rendered PDF.
- Preview shows only text: diagnose the preview layer, deliver PDF/PNG, do not rebuild the deck blindly.
- User says “too dark” or “no dark”: switch to the light token set and rebuild every page.
- Text overflow: fix layout, not font size alone; re-run geometry checks.
