# CogSeed Development Guide

English · [简体中文](./DEVELOPMENT.zh-CN.md)

> **Audience**: Developers and contributors. For user onboarding, see the
> [README](../README.md).
> **Scope**: Architecture, development, testing, and maintenance details for
> CogSeed.

## Table of Contents

- [Architecture](#architecture)
- [Execution Boundaries](#execution-boundaries)
- [Skills, Connectors, and Library](#skills-connectors-and-library)
- [Cognition and Recall](#cognition-and-recall)
- [Data and Security](#data-and-security)
- [Runtime and Dependencies](#runtime-and-dependencies)
- [Repository Layout](#repository-layout)
- [Development Setup](#development-setup)
- [Development](#development)
- [Packaging](#packaging)
- [Troubleshooting](#troubleshooting)

---

## Architecture

```text
┌─────────────────────────────────────────────────────────┐
│ Renderer · React 19 / TypeScript / Vite                │
│ Tasks · Spaces · Automation · Assets · Connections      │
└───────────────────────────┬─────────────────────────────┘
                            │ window.cogseed.invoke / stream
┌───────────────────────────▼─────────────────────────────┐
│ Preload: contextBridge allow-list                       │
└───────────────────────────┬─────────────────────────────┘
                            │ Electron IPC
┌───────────────────────────▼─────────────────────────────┐
│ Main process: IPC validation → feature workflows        │
│ Group Chat · Recall · Knowledge Base · Connectors       │
└──────────────┬────────────────┬────────────────┬────────┘
               │                │                │
               ▼                ▼                ▼
┌──────────────────┐  ┌──────────────────┐  ┌──────────────────┐
│ Core Agent       │  │ Runtime worker   │  │ Child processes  │
│ In-process       │  │ JSONL protocol   │  │ Local CLI / MCP  │
└──────────────────┘  └──────────────────┘  └──────────────────┘
```

### Execution Boundaries

| Boundary | Responsibility |
|---|---|
| Renderer | React components render the desktop UI and call only the exposed `window.cogseed` API. |
| Preload | Maintains the explicit contextBridge allow-list and maps invoke or stream requests to Electron IPC. |
| IPC handlers | Validate request arguments and delegate to feature modules; business logic stays out of handlers. |
| Feature layer | Owns conversations, workspaces, agents, skills, Recall, connectors, messaging, and other workflows. |
| Core Agent | Runs model sessions and tool orchestration in-process through the dynamically loaded `#core-agent`. |
| CogSeed Runtime | Runs isolated backend work through a dedicated worker process and JSONL protocol. |
| Local Agent runner | Owns the approved child-process path for supported CLI agents. |
| MCP client | Owns stdio connector processes and exposes connected actions through connector meta-tools. |
| Storage and paths | Centralize user data paths, path sandboxing, JSON/JSONL storage, and the KB vector database. |

## Skills, Connectors, and Library

### Skills and Agents

- Custom agents and skills live in user-scoped cloud state.
- Platform agents and skills are installed marketplace content stored in the machine-local tier.
- Custom skills may override a same-name platform skill; platform duplicates remain addressable by internal ID.
- Skill execution goes through `bin/run-skill.cjs` and the installed skill tier.
- Quality, trust, and path checks run before sensitive skill operations are admitted.

### Connectors

- Hosted connector authorization starts through the configured account service and returns through the application protocol callback (`cogseed://` deep link).
- Token-bearing grant and transport state is encrypted before local persistence.
- The model receives only currently connected, enabled, and session-eligible connectors.
- Connector actions are discovered with `list_connector_tools` and invoked with `call_connector_tool`.

### Library and Knowledge Base

- Source files are user-managed and may be sync-eligible.
- Derived chunks, embeddings, model configuration, and the vector database remain machine-local.
- Agents search and read Library content through dedicated KB tools.
- PDF and DOCX access follows file-stat and bounded read paths rather than eager attachment extraction.

## Cognition and Recall

Nightly discovery reads new conversation content, summarizes its context, judges
future value, and proposes complete cognition and related ontology changes.
Human confirmation, or the configured automatic-confirmation policy, precedes
formal saving. Content retains its identity, source, scope, and version.

Task-time selection independently checks whether saved content may be used.
Reading, actual adoption, output checks, and demonstrated effectiveness are
separate records; saving a rule does not grant tool permissions or prove that it
has been applied. Related cognition and ontology changes share the established
storage and version checks.

## Data and Security

### User Data Domains

```text
<container>/data/<uid>/
├── cloud/
│   ├── conversations, sessions, attachments, and artifacts
│   ├── projects, automations, contexts, memory, agents, and skills
│   └── saved apps, marketplace manifests, and user configuration
└── local/
    ├── account and session cache
    ├── marketplace installations and local-agent archives
    ├── indexes, vector database, model caches, and tool-result spills
    └── workspace selection and other machine-private state
```

The `cloud` and `local` names describe synchronization eligibility, not public visibility or proof of an upload. This repository's open-source build does not integrate multi-device content synchronization. Sync-eligible state, including conversations, attachments, cognitive assets, and user configuration, stays on the machine in this build; caches, indexes, and device state belong to the machine-private domain.

Hub login authorizes the account and binds the device, exchanging necessary account, installation, and device information with the account service. Login alone does not enable content synchronization. Builds that integrate hosted synchronization also depend on service configuration and account entitlements.

Model and connector calls are separate from synchronization: task execution and candidate extraction may send necessary context to the service actually used. Model credentials are accessed through local credential storage and used for authentication; local CLIs manage their own login credentials. Hosted connector OAuth starts on the server, and the grants, tokens, and transport information received by the client are encrypted before storage.

### Security Controls

| Control | Enforcement |
|---|---|
| Renderer isolation | Context isolation and the preload allow-list prevent direct Node.js access. |
| No local web backend | The main process does not expose an HTTP server or local authentication surface. |
| Path sandbox | File-class tools validate workspace and attachment paths at entry. |
| Process choke points | Runtime workers, local CLI agents, and MCP stdio connectors spawn only through approved modules. |
| Artifact isolation | `chat-app://` serves validated artifact files to sandboxed iframes without exposing IPC. |
| Secret handling | Hosted secrets and token-bearing connector state stay behind encrypted local storage facades. |
| Tool result limits | Large results pass through centralized caps and spill handling. |
| User confirmation | Sensitive operations use explicit permission and confirmation flows instead of silent escalation. |

## Runtime and Dependencies

| Component | Repository baseline | Purpose |
|---|---|---|
| Electron | `^41.10.6` | Desktop shell and main/renderer process boundary |
| TypeScript | `^6.0.3` | Main-process, feature, model, and test code |
| Node.js runtime bundle | `24.17.0` | Node-based skills and packaged command execution |
| Python runtime bundle | `3.12.13` | Python skills, package tooling, and resource tests |
| uv | `0.11.21` | Python environment and package management |
| SQLite and sqlite-vec | Repository dependencies | Local structured storage and KB vector search |
| OfficeCLI | Prepared platform resource | Enabled document and office workflows |

Pinned runtime downloads are described and checksummed in `resources/runtime/manifest.json`.

## Repository Layout

This checkout contains release source, tests, build tools, product resources and public documentation. Keep design drafts, historical plans, meeting records, private workflow tools and verification reports outside the repository. Downloaded dependencies, runtime binaries and generated output are local build material; prepare them when developing and remove them before handing off a source-only tree. Git metadata stays local and is never part of a source upload.

| Path | Purpose |
|---|---|
| `bootstrap.cjs` | Electron entry shim, runtime identity selection, and TypeScript loader registration |
| `src/main/` | Main process, IPC, storage, model adapters, utilities, and feature workflows |
| `src/renderer-next/` | Desktop React application, strict TypeScript, Vite configuration, dependency lockfile and generated dist |
| `src/renderer/` | Shared styles, DOMPurify, locale tables and classic sources with test consumers |
| `src/core-agent/` | Core Agent sessions, providers, tool orchestration, and execution loop |
| `src/main/features/group_chat/` | Conversation bus, plan execution, worker scheduling, and abort handling |
| `src/main/features/local_agents/` | Supported CLI detection, adapters, sessions, and centralized runner |
| `src/main/features/recall/` | Nightly discovery, proposals, assets, task-time selection, and usage evidence |
| `src/main/features/connectors/` | Connector metadata, authorization state, MCP clients, and tool exposure |
| `resources/builtin/` | Platform agents, skills, and marketplace seed content |
| `resources/runtime/` | Pinned runtime manifests and platform assets |
| `p3394-gateway/` | Local Bridge gateway, protocol integration, and publication guidance |
| `test/` | Main-process, renderer, resource, native, and cross-layer tests |
| `scripts/` | Dependency preparation, diagnostics, packaging, audits, and verification tools |

## Development Setup

### Prerequisites

CogSeed's primary development platforms are macOS and Windows. Use the native
launcher for the host platform; WSL delegates to the Windows launcher so IME
and desktop integration run in the Windows environment.

Install these host tools before setting up the repository:

- Git;
- Node.js 24.x, matching the version used by CI;
- npm 11.11.0, matching the `packageManager` field in `package.json`;
- on macOS, Xcode Command Line Tools for native-module recovery or rebuilds;
- on Windows, current PowerShell and the Visual C++ build tools when a native
  dependency cannot use a prebuilt binary.

The Node.js, Python, and uv versions listed under
[Runtime and Dependencies](#runtime-and-dependencies) are application runtime
assets. They do not replace the host Node.js installation used by normal npm
development commands.

### Install

To try a release from source, use the version-specific commands in the [README](../README.md#run-from-source). For contribution development, clone your fork and create a branch from the latest `upstream/main` as described in [CONTRIBUTING.md](../CONTRIBUTING.md), then run:

```bash
npm ci
npm run test:resources:setup
```

Use `npm ci` for a reproducible install from `package-lock.json`. The
`postinstall` step rebuilds native Electron modules and downloads the embedding
and speech assets required by development and tests, so the first installation
needs network access and can take several minutes. Do not commit downloaded or
generated runtime output.

### Run from source

On macOS or Linux:

```bash
./run.sh
```

On Windows:

```bat
run.cmd
```

The launchers prepare dependencies, keep development data isolated to this
worktree, and start Electron with the CogSeed development identity. API keys
and provider credentials are optional until you exercise a feature that needs
them; configure secrets in the application, never in repository files.

Before changing code, confirm that the baseline is healthy:

```bash
npm run typecheck
npm run lint
npm test
npm run readme:check
```

## Development

### Common Commands

| Command | Purpose |
|---|---|
| `./run.sh` | Launch the source application on macOS or Linux |
| `run.cmd` | Launch the source application on Windows |
| `npm run typecheck` | Run TypeScript checking without emitting files |
| `npm run lint` | Run static checks for source, tests, and scripts |
| `npm test` | Run JavaScript and resource test suites with native ABI management |
| `npm run test:js -- <file>` | Run one JavaScript/TypeScript test file through the repository runner |
| `npm run test:resources` | Run the Python resource tests |
| `npm run test:coverage` | Run the JavaScript suite with coverage |
| `npm run test:platform-native` | Run platform-native verification |
| `npm run readme:check` | Validate local README links and bundled assets |
| `npm run tokens:check` | Verify Renderer design-token invariants |
| `npm run runtime:ensure` | Verify or prepare the pinned runtime bundle |
| `npm run builtin:manifest:check` | Verify the built-in marketplace manifest |
| `npm run audit:workspace` | Audit the local workspace layout and invariants |
| `npm run diagnose:agents` | Diagnose supported local Agent installations |
| `npm run rebuild:sqlite:electron` | Repair the Electron SQLite native ABI |
| `npm run rebuild:pty:electron` | Repair the Electron node-pty native ABI |
| `scripts/restart-cogseed.sh` | Restart only this worktree's CogSeed runtime |

Use `npm test` rather than invoking Vitest directly. The repository test runner
manages Electron and Node native SQLite ABI switching and recovery. Use
`npm run test:js -- test/path/file.test.ts` for a focused JavaScript or
TypeScript test; `npm test -- <file>` does not target the composed JavaScript
and resource suites reliably.

### Pull Request Verification

Follow the verification necessity and cost rules in `AGENTS.md`. Before running
a check, identify the uncertainty, why existing evidence is insufficient, the
smallest useful scope, expected cost, and how the result will affect the work.
Reuse applicable results and prefer focused checks. A full regression needs a
specific cross-module risk that focused checks cannot resolve; do not repeat
runs without a relevant change or diagnosis. A user's stop request remains in
effect until they explicitly authorize verification again.

Describe the checks actually run and unverified platforms in the PR. Public CI
is governed by its actual repository settings; this guide does not assert that
a particular remote check is enabled.

Submit external PRs against public `main`. Reviewed patches are imported into
private development, preserving author attribution and DCO sign-offs. The
public PR stays open after import. Once the source candidate passes its release
gates, required CI and CODEOWNERS approval precede a merge commit that retains
the contributor commits. The next snapshot uses that updated public history.
See [Contributing](../CONTRIBUTING.md#contribution-integration).

The public test suite covers application and build-tool contracts. The private
repository additionally runs its internal governance checks under `test/private/`;
those checks and the internal records they verify are not part of public exports.

### Development Rules

- Shared Renderer changes must reuse existing APIs; do not raise the raw-control baseline in `test/renderer/shared-ui-adoption-guard.test.ts` to bypass a regression.
- For the classic test fixtures, shell header actions are rendered by `uiShellHeaderTools()`, wrapped by `uiShellHeaderSlot()`; hydrate the static `[data-shell-header-slot]` placeholders instead of duplicating header markup.
- Renderer layers use the named `--z-*` tokens; keyboard shortcuts must ignore IME composition.
- Visible strings use locale files and `t(...)`; dynamic chrome updates on `i18n-change`.
- File tools enforce path sandboxing, and tool results use the existing result caps.
- New npm dependencies require maintainer discussion before they are added.

- The [desktop renderer](../src/renderer-next/README.md) uses typed React components and explicit imports. Keep UI state in React, pure models in TypeScript and privileged operations behind IPC. Extend the shared controls, page parts, navigation, modal, icon and avatar components before adding page-local structure.
- The following global APIs describe the remaining classic fixture contracts only. Do not import them into React.
  - Actions and forms: `uiButton(...)`, `uiIconButton(...)`, `uiInput(...)`, `uiCheckbox(...)`, `uiSwitch(...)`, `uiTextarea(...)`, `uiSelect(...)`, `uiDateRangePicker(...)`, `uiField(...)`, and `uiForm(...)`.
  - Feedback and decisions: `uiEmptyState(...)`, `uiToast(...)`, `uiAlert(...)`, `uiConfirm(...)`, `uiConfirmDanger(...)`, `uiChoice(...)`, and `uiPrompt(...)`.
  - Navigation and shell: `uiSegmentedControl(...)` for compact filters, `uiTabs(...)` plus `hydrateUiTabs(...)` for same-object views, `uiPageHeader(...)`, `uiSidebarTools(...)`, `uiUserMenuTrigger(...)`, and `uiUserMenuPanel(...)`.
  - Data and status: `uiTag(...)` for non-interactive metadata, `uiChip(...)` for interactive filters, `uiBadge(...)` for compact counts or labels, `uiStatusPill(...)` and `uiStatusDot(...)` for state, `uiProgressBar(...)` for measurable work, and `uiSkeleton(...)` for unknown-duration content loading.
  - Structure: `uiCard(...)` adopts business-owned card content into the shared shell, `uiResourceCard(...)` renders the standard titled resource card (`layout: 'compact-row'` accepts one title, one description and a `menu` trigger; no body or footer), and `uiResourceGrid(...)` owns the responsive card grid.
  - Structured data: `uiDataTable(...)` for native tabular data, `uiAccordion(...)` for independent disclosure sections, and `uiTree(...)` plus `hydrateUiTrees(...)` for hierarchical navigation with shared keyboard behavior. Business-specific graph or mind-map canvases remain page-owned.
  - Menus: `uiDropdownMenu({ trigger, items })` reuses the `showContextMenu(...)` runtime for anchored actions, separators, disabled/loading/destructive states, keyboard navigation and focus return. `items` may be a function for current state; destroy controllers before removing their triggers.
  - Overlays: `uiModal(...)` for new decision dialogs and `uiModalController(...)` when adopting existing business-owned dialog DOM; `uiFormModal(...)` for async form dialogs with shared submission, busy state and inline errors; `uiDrawer(...)` for new side panels and `uiDrawerController(...)` when adopting an existing business-owned drawer without changing its data or event wiring.
  - Icons: `uiIconHtml(...)` for generated markup and `hydrateUiIcons(...)` for existing DOM placeholders.

- Keep IPC handlers focused on validation and feature delegation.
- Build the sole desktop entry with `node scripts/build-bot-renderer.cjs`. Keep the Vite dependency checks and packaged-entry tests in sync.
- Dynamically import `#core-agent`; static imports can break startup ordering and ESM resolution.
- Route user-private data through the active user ID and the canonical storage helpers.
- Register boot-time asynchronous work through `util/boot_init.ts`.
- Add new Core Agent tools to the central catalog and runner wiring.
- Run `npm run typecheck` after merges that touch renderer-to-main IPC contracts.

## Packaging

Packaging is platform-specific. A locally built artifact is development or
test evidence; it is not an official release unless the signed release
workflow has completed.

### macOS development application

Create an unsigned, directly runnable development app and verify its packaged
runtime:

```bash
npm run package:dev:mac
npm run verify:package:dev:mac
```

The app is written below `dist-dev/`. For real-environment verification after
code changes, restart only this worktree with:

```bash
scripts/restart-cogseed.sh
```

### Release-oriented builds

The repository exposes `npm run build:mac` and `npm run build:win` for
platform build diagnostics. Official releases require maintainer-controlled
source verification, platform builds, signing where applicable, and publication
checks. These publishing workflows are not part of the public source export.
Do not present a local build as signed, notarized, accepted, or released.

## Troubleshooting

### Native SQLite errors

```bash
npm run rebuild:sqlite:electron
```

### Terminal or node-pty ABI errors

```bash
npm run rebuild:pty:electron
```

### Missing bundled runtime resources

```bash
npm run runtime:ensure
```

### Local Agent is not detected

```bash
npm run diagnose:agents
```

Confirm that the corresponding CLI is installed and available to the shell used to launch CogSeed.

### Windows and WSL

Use `run.cmd` for the Windows-native runtime. The shell launcher delegates to it when WSL and the required Windows bridge commands are available.

### Model connection problems

Open **Connections → Models & Quota**, test the authorization again, and select a model returned by the configured provider. Do not place API keys in repository files or README examples.
