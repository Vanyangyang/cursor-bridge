// @ts-nocheck
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createStdioMcpExtension } from "./mcp-stdio.ts";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hostCwd = resolve(process.cwd());
const hostWorkspaceId = hostCwd.replace(/\\/g, "/").toLowerCase();
// fork: Pi 独干模式（cursor-off.flag 存在）下不在启动时预拉 Cursor；显式调用不受影响。
const cursorOffFlag = join(homedir(), ".pi", "agent", "state", "cursor-off.flag");
const cursorDelegationDisabled = existsSync(cursorOffFlag);

export default createStdioMcpExtension({
  label: "Cursor Bridge",
  clientName: "pi-cursor-bridge",
  packageVersion: "0.5.0",
  serverName: "cursor-bridge",
  serverScript: join(packageRoot, "dist", "cursor-bridge.mjs"),
  cwd: hostCwd,
  env: {
    // A Pi process can be launched from Codex or Claude Code during testing.
    // Do not let inherited host variables steal Pi's workspace identity.
    CODEX_THREAD_ID: undefined,
    CLAUDE_PROJECT_DIR: undefined,
    CLAUDE_CODE_PROJECT_DIR: undefined,
    CLAUDE_CODE_SESSION_ID: undefined,
    CLAUDE_SESSION_ID: undefined,
    CURSOR_BRIDGE_HOST_ID: `pi:${hostWorkspaceId}`,
    CURSOR_PROJECT_PATH: hostCwd,
    CURSOR_BRIDGE_NO_AUTOLAUNCH: cursorDelegationDisabled || process.env.CURSOR_BRIDGE_NO_AUTOLAUNCH === "1" ? "1" : undefined,
  },
});
