# Local fork notes (animeotaku1987/cursor-bridge)

Forked from https://github.com/Vanyangyang/cursor-bridge (main @ dd4bd628, pi-cursor-bridge 0.5.0 / embedded Cursor Bridge 7.0.0).
Local path: `C:\Users\admin\.pi\agent\vendor\cursor-bridge`.

## What this fork changes vs upstream

1. **Molten Agents window support (Cursor 3.36.4+)** — upstream only knew the built-in glass Agents window.
   - `cursor-ensure-core.mjs`: `isAgentsWindowTitle` recognizes `Grok Build Agents`, `Grok Build Agents - …`, and exact `Grok Build` (Molten); `CURSOR_CDP_PATH` also matches `cursor-file://renderer/`.
   - `server.mjs`: molten branches in `EXPR_PAGE_CAPABILITIES`, `REACT_ADAPTER_BODY` (fiber props `{sections, activeId}`, `data-perf-id="glass-sidebar-agent-row"` rows), `WORKSPACE_SECTION_BODY` / `exprCreateAgentForWorkspace` / `exprInspectAgentWorkspace` (workspace section from sidebar props + per-workspace `新建智能体|New Agent` button), `SEND_PICKER_BODY` (`[data-composer-box]` + `[data-perf-id="glass-composer-send"]`), `EXPR_SNAP`/`EXPR_EXTRACT` (transcript rows `[data-react-transcript-row-kind="assistantMarkdown"]`, stop button `[data-perf-id="glass-composer-stop"]`), `EXPR_VISIBLE_COMPOSER`, stop click expressions.
2. **4-hour tool timeout** — `pi-packages/shared/mcp-stdio.ts` outer timeout 4h; `server.mjs` clamp + schema max/default 14,400,000 ms and description.
3. **Clipboard-toast false modal tolerance** — `server.mjs`: `CLIPBOARD_TOAST_FALSE_MODAL_MARKER` / `isClipboardToastFalseModal` / `_dismissClipboardToastFalseModal` (one Escape + 800ms re-probe per CDP connection, logs prefixed `【自动清除剪贴板复制提示假弹窗】`), wired into `_ensureChatPanel` / `_throwChatPanelUnavailableAfterNoInput`; `classifyChatPanelDiagnostic` evidence adds `toastAutoDismissed`.
4. **Solo mode does not pre-launch Cursor** — `pi-packages/pi-cursor-bridge/extensions/index.ts` passes `CURSOR_BRIDGE_NO_AUTOLAUNCH=1` when `~/.pi/agent/state/cursor-off.flag` exists (or env already `1`).
5. **Single-entry daemon + CLI** — `cursor-daemon.mjs` (HTTP 127.0.0.1:4747, owns one bridge adapter; POST /do, GET /wait?taskId=…, GET /status, /health) and `cursor-task-cli.mjs --daemon 1` (POST /do + blocking /wait). Used by subagents (they have no cursor_* MCP tools) and to avoid two adapters driving the same Cursor window at once.

## Build & local Pi package

```bash
npm install
# one-time for unrelated grok plugin build step:
(cd plugins/grok-build-supervisor && npm install)
npm run build                    # dist/cursor-bridge.mjs, dist/cursor-lifecycle-supervisor.mjs, ...
node scripts/build-pi-packages.mjs --out .pi-package-stage
```

`.pi-package-stage/pi-cursor-bridge` is the package Pi loads (`~/.pi/agent/settings.json` → `packages`: `vendor\cursor-bridge\.pi-package-stage\pi-cursor-bridge`). Re-run `npm run build` + `build-pi-packages.mjs` after source edits, then restart Pi.

## Daemon commands (from this directory after a build)

```bash
node cursor-daemon.mjs start|stop|status
node cursor-task-cli.mjs --daemon 1 --prompt '…' --readonly 1 --execution parallel_agent --timeout 120000
```

Daemon spawns `.pi-package-stage/pi-cursor-bridge/dist/cursor-bridge.mjs` (keep the staging build up to date).

## Upstream sync

```bash
git remote add upstream https://github.com/Vanyangyang/cursor-bridge.git   # already added
git fetch upstream main && git merge upstream/main
# re-apply/verify the fork changes above, then npm run build
```

Tested on Cursor 3.36.4 Molten window: `cursor_init` ready + `cursor_do` fifo/parallel read-only completed, daemon single + two concurrent subagents.
