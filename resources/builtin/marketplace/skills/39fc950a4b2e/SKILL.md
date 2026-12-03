---
name: release-audit
description: "Build and verify a release-readiness audit from scope, merge evidence, dated QA and incidents, and item dependencies. Use for a release gate review or to reconcile release-audit JSON and Markdown."
description_en: "Build and verify a release-readiness audit from scope, merge evidence, dated QA and incidents, and item dependencies. Use for a release gate review or to reconcile release-audit JSON and Markdown."
description_zh: "从发版范围、合入记录、带时间的验收与事故记录、依赖关系，逐项判定是否可发布，并校验 JSON 与 Markdown。适用于发版准入核对或修订发版审计报告。"
category: "data"
---

# Release audit

Use the supplied release rules and evidence to prepare an audit. This skill implements the policy below. When the supplied policy differs, explain the difference before using the result.

1. Read the authorized sources with file tools. Build a single evidence JSON value using the shape below. Keep exact source locators, stable IDs and timestamps with timezones. Use empty arrays for observed empty collections. If an input source was unavailable or the source scope is unclear, record the gap and report the result as provisional.
2. Run the script in `json` and `markdown` modes with the same evidence JSON. With `run_skill`, select this skill, script `audit` and args `[mode, evidenceJson]`. In a chat with the shell Skill runner, use the same arguments via:

   ```sh
   "$COGSEED_NODE" "$COGSEED_PC_DIR/bin/run-skill.cjs" release-audit audit -- MODE EVIDENCE_JSON
   ```

   The arguments are individual strings. Quote them for the current shell. The evidence payload accepts up to 16,000 UTF-8 bytes. A failed request returns `ok: false` and a diagnostic. Inspect the source and correct the input before retrying.
3. Each render starts at offset 0. If `artifact.nextOffset` is present, call the same mode with args `[mode, evidenceJson, String(nextOffset)]` until there is no next offset. Join the content strings verbatim with no extra separator, and use the resulting text as the corresponding `artifact.name` file through normal file tools. Every page has the same complete artifact hash. If a page hash changes, render again from offset 0 with one evidence snapshot. Use the actual saved paths, including any collision suffix reported by the write tool. If the same task needs to correct its output, revise the existing output through the file tools and verify again.
4. Read both saved files. Use `freshness: "verify"` where supported. Take the actual `file_hash` from each read receipt and call the same script with args `["verify", evidenceJson, readbackHashesJson]`. The hash JSON has keys `json` and `markdown`. Use the observed read hashes. If the result returns `ARTIFACT_MISMATCH`, correct the indicated file and rerun the verification. Declare both files through `publish_outputs` when available after verification succeeds. Summarize findings and any source gaps for the user.

## Evidence fields

| Field | Row fields |
| --- | --- |
| `release` | Exact target release ID, e.g. `v2.3.0`. |
| `features` | `id`, `title`, `target`, `source`, `requiredQa` (QA keys), `dependsOn` (feature IDs). |
| `merges` | `featureId`, `status` (`MERGED`, `REVIEW`, `OPEN`), `source`. One current row per feature. |
| `checks` | `id`, `key`, `at` (RFC 3339 with timezone), `status` (`PASS`, `FAIL`, `UNKNOWN`), `source`. Keep previous rows with distinct record IDs. |
| `incidents` | `id`, `featureId`, `at`, `status` (`OPEN`, `RESOLVED`), `severity` (`BLOCKER`, `MINOR`), `source`. Reuse the incident ID across its timeline. |

Items targeting a different release are `DEFER`. An in-scope item is `HOLD` when merge evidence is missing or incomplete, a required QA result is missing or non-passing, a blocking incident remains open, or a direct dependency is not `READY`. Use the newest timestamp for each QA key or incident ID. All other in-scope items are `READY`. Conflicting timestamps, unknown feature references and in-scope dependency cycles are input errors. The script verifies decisions against supplied evidence; source completeness and any release approval remain separate decisions.
