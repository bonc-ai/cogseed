/**
 * DeepSeek Harness backend — speaks ACP via `dsh --profile acp`.
 *
 * Why ACP and not the one-shot surface:
 *   `dsh headless "<task>"` is the scripted surface (final answer on stdout,
 *   `--json` for an event stream), but its shipped patch layer disables the
 *   managed credential store (`credentials`, `authorization`,
 *   `deepseek-account` all `disabled: true`) and it composes the base model
 *   route rather than the GUI profile's. `--profile acp` keeps the store on and
 *   is a standard ACP v1 stdio peer. Both surfaces get the same generated
 *   overlay from `local_agents/dsh_route_overlay.ts`, which restores the store
 *   and re-applies the model route the GUI profile already uses.
 *
 * Verified against dsh 0.2.1-rc.5:
 *
 *     $ dsh --profile acp
 *     >> {"jsonrpc":"2.0","id":1,"method":"initialize",...}
 *     << {"result":{"protocolVersion":1,
 *          "agentInfo":{"name":"deepseek-harness-acp","version":"0.0.1"},
 *          "agentCapabilities":{...},"authMethods":[]}}
 *     >> {"jsonrpc":"2.0","id":2,"method":"session/new",
 *         "params":{"cwd":"/abs/project","mcpServers":[]}}
 *     << {"result":{"sessionId":"…","configOptions":[…]}}
 *
 * Model selection is the one thing this backend deliberately leaves alone:
 * DSH's `model` config option value is the composite `["provider","model"]`
 * string (e.g. `["deepseek-official","deepseek-v4-flash"]`), not a bare model
 * id, and a plain id handed to `session/new` is ignored. Until the ACP client
 * speaks `session/set_config_option`, an empty `runtime.model` means "use
 * whatever the Harness profile is configured with", which is also what
 * `CLI_EXEC_CONTROL.dsh` advertises (model/effort controls hidden).
 *
 * Stdin EOF is the documented shutdown signal for this profile ("The startup
 * provider binds stdin EOF to the launcher's bounded successful shutdown"), so
 * the generic ACP `child.stdin.end()` after the prompt result is exactly right.
 */

import { makeAcpBackend } from './_acp.js';
import { ensureDshHeadlessOverlay } from '../dsh_route_overlay.js';

export const dshBackend = makeAcpBackend({
  logName: 'local-agents:dsh',
  // Resolved per run: the overlay is rebuilt whenever the GUI's model route
  // changes, so a long-lived process must not pin argv at import time.
  argv: () => {
    const overlay = ensureDshHeadlessOverlay().path;
    return overlay
      ? ['--profile', 'acp', '--patch', overlay]
      : ['--profile', 'acp'];
  },
  clientName: 'cogseed',
  agentType: 'dsh',
  recordTranscript: true,
});
