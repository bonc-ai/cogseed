# Original mechanical companions

Six original AI-generated character portraits for the external Agent catalog.
These are application-owned character designs, not official product artwork or
reproductions of third-party logos or mascots. Product names identify the runtime
mapping only; they do not appear in the images.

| Asset | Stable identity | User-specified design |
| --- | --- | --- |
| codex.webp | external-codex | Square face, one headset cup |
| claude.webp | external-claude | Round face, folded page |
| hermes.webp | external-hermes | Oval face, two receivers, short antenna |
| workbuddy.webp | external-workbuddy | Flat round face, wide visor, chest clipboard |
| openclaw.webp | external-openclaw | Hexagonal face, short articulated arms |
| opencode.webp | external-opencode | Tall capsule, vertical visor, folding tool arm |

Generated with the unmodified imagegen skill CLI in user-authorized fallback
mode, requesting `gpt-image-2`, high quality and 1024×1024. The configured provider
returned 1254×1254 PNGs. Each design had its own prompt and generation request.
WorkBuddy received one additional local-object edit to remove an unrequested
propeller. All selected images were visually inspected before WebP conversion.

Delivered assets are 256×256 WebP, Lanczos downsampled without cropping, quality
92, method 6. `provenance.json` records selected originals, exact prompt files,
dimensions and SHA-256 hashes. Originals and prompts remain in
`output/imagegen/bot10-11/`; no credentials or private provider configuration are
stored there. `source_type` and `source_file` replace legacy `source_url` metadata.

The six catalog rows retain their stable IDs. Only the original portraits ship
with the application.
