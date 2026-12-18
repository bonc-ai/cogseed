# CogSeed BOT desktop renderer

Electron loads `dist/index.html` from this package. The Vite entry `index.html` loads `src/main.tsx`, initializes appearance and mounts `App` in React Strict Mode. Main checks the entry path and exposes allow-listed IPC through `src/main/preload.js`. Never run the desktop client by opening the HTML file directly.

## Build and run

From the repository root with Node.js 24 and npm 11, use `node scripts/build-bot-renderer.cjs` to install pinned frontend dependencies as needed and run strict TypeScript and Vite. The root TypeScript project checks Main separately. Run `./run.sh` on macOS or `run.cmd` on Windows to build and launch the desktop app.

The Vite build checks static and dynamic imports, watched CSS dependencies, and emitted HTML. The only neighboring inputs are `avatar.css`, `composer-chrome.css`, `tokens.css`, `ui-components.css` and the vendored DOMPurify script. Main reads the four locale tables separately. Source under the older `modules` directory still has test consumers and is excluded from the desktop bundle.

## Ownership

| Path under `src` | Responsibility |
|---|---|
| `App.tsx`, `navigation.ts` | Assistant directory, selected workspace, account menu, route transitions and history |
| `api/` | IPC payloads and response contracts, including Zod validation and bounded ontology reads |
| `components/SharedFormControls.tsx`, `SharedPageParts.tsx`, `NavigationTabs.tsx`, `Modal.tsx`, `Tooltip.tsx` | Shared controls, keyboard behavior, status and focus management |
| `components/Icon.tsx` and `Avatar.tsx` | Icon registry, assistant identities, catalog and portrait selection |
| `components/Composer.tsx`, `useBotTimeline.ts`, `useThreadExecution.ts` | Drafts, scoped history, submission and live execution |
| `components/TaskContinuation.tsx`, `TaskForm.tsx` | Resume the original task with its owner, IDs and confirmation receipt |
| `components/RunCenter.tsx`, `runModels.ts`, `runDirectory.ts` | Run projections, scoped attempt selection and agent directory |
| `components/CognitionOntology.tsx`, `ontologyGraphModel.ts`, `ontology-graph-engine.ts` | Markdown-backed documents, pure projections and layout, per-view diagram controller |
| `components/markdown.ts`, `dashboard.ts`, `documentControls.tsx` | Sanitized document rendering and static document fragments |
| `components/PluginManager.tsx`, `PluginIframeHost.tsx`, `EduSeedBot.tsx` | Plugin actions, isolated content and bound education assistants |

## Verification

After assessing the affected scope, use `npm run test:js -- test/renderer/ontology-graph-model.test.ts` for an example of a pure model check. For an affected desktop path, build first and run the corresponding `react-*.test.ts` with `COGSEED_VERIFY_REACT_DESKTOP=1`. The CI driver `node .github/verify-bot-desktop.cjs` runs all desktop paths plus dedicated thread modes and rejects incomplete reports. It uses isolated profiles. Production OAuth, live models and remote peers require separate evidence.

For test setup, use the conversation owner and search index reconciler for history, and the task-store creation, update and event writers for task history. Verify the original task and scope after a continuation. Do not seed task JSON manually. A fixture that injects a response only establishes the behavior on the client side of that boundary.
