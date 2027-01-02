# Optional SDK source

Recent Cursor desktop builds refuse the debugging port that `cursor_do` and the `ide` source rely on (seen with Cursor 3.37.16 on Windows). The `sdk` source runs Cursor agents in the bridge process with the official [`@cursor/sdk`](https://www.npmjs.com/package/@cursor/sdk) instead. The desktop app is never started, closed or driven.

It is off by default. Without `CURSOR_BRIDGE_DO_SOURCE=sdk`, nothing changes.

## Setup

Needs Node 22.13 or later and a source checkout, because the SDK ships native binaries and is not part of the bundles.

```bash
npm install
node sdk-login.mjs
claude mcp add cursor-bridge -s user -e CURSOR_BRIDGE_DO_SOURCE=sdk -- node /path/to/cursor-bridge/dist/cursor-bridge.mjs
```

`sdk-login.mjs` prints a Cursor page to approve. The SDK keeps the key in `~/.cursor/sdk/auth.json`; the bridge never prints it.

| Variable | Effect |
|---|---|
| `CURSOR_BRIDGE_DO_SOURCE` | `ide` (default) or `sdk` |
| `CURSOR_BRIDGE_SDK_STATE_FILE` | State file. Default: `cursor-bridge/sdk-state.json` in `%APPDATA%`, or in `~/.config` |

## Tools

`cursor_init`, `cursor_do`, `cursor_context_engine`, `cursor_status`, `cursor_task_control`, `cursor_session_control` and `cursor_model`. `cursor_cce` and `cursor_runtime` are not offered, since they only concern the other sources. The default model is `grok-4.7`.

## File access

- Cursor sees only the workspace, through `cursor-sdk-files.mjs`. Writing needs `allowed_paths`.
- No deletion, shell, web, MCP or subagents.
- A workspace holding `.env` files or private keys is refused. `.git` is hidden; `.cursor` and `.claude` cannot be edited.
- The original of each changed file is copied to `backups/`, next to the state file.

In live trials, the SDK did not call `onToolApproval` for ordinary file reads and writes, so that callback alone does not protect files. This is why the source gives the SDK its own file tree (`local.fs`). Cursor hooks did not run on that tree.

What Cursor reads is sent to Cursor's servers, as with the other sources.

## Tests

`test/cursor-sdk-runner.test.mjs` and `test/sdk-files.test.mjs` run offline without a sign-in.
