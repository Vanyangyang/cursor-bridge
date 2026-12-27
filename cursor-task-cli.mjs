// 命令行投递 Cursor 任务（供子代理/脚本用）：通过 MCP stdio 调用 pi-cursor-bridge。
// 用法示例：
//   node cursor-task-cli.mjs --prompt "只回复 PONG" --readonly 1 --execution parallel_agent --timeout 180000
// 可选参数：--workspace C:\Users\admin  --init 1  --mode do|status|init  --task-id <id>
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const args = process.argv.slice(2);
const opt = {};
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith("--")) {
    const k = args[i].slice(2);
    const v = args[i + 1] && !args[i + 1].startsWith("--") ? args[++i] : "1";
    opt[k] = v;
  }
}
const mode = opt.mode || "do";
const workspace = opt.workspace || "C:\\Users\\admin";
const execution = opt.execution || "fifo";
const readOnly = opt.readonly === "1" || opt.readonly === "true";
const timeoutMs = Number(opt.timeout || 180000);
const prompt = opt.prompt || "";
if (mode === "do" && !prompt) {
  console.error("missing --prompt");
  process.exit(2);
}

const useDaemon = opt.daemon === "1" || opt.daemon === "true";
if (useDaemon) {
  const port = Number(opt.port || process.env.CURSOR_DAEMON_PORT || 4747);
  const base = `http://127.0.0.1:${port}`;
  const health = async () => {
    try {
      const r = await fetch(base + "/health", { signal: AbortSignal.timeout(1500) });
      return r.ok;
    } catch { return false; }
  };
  if (!(await health())) {
    const { spawn } = await import("node:child_process");
    spawn(process.execPath, ["C:/Users/admin/.pi/agent/vendor/cursor-bridge/cursor-daemon.mjs", "start"], { stdio: "ignore", detached: true }).unref();
    for (let i = 0; i < 60 && !(await health()); i++) await new Promise((r) => setTimeout(r, 500));
    if (!(await health())) { console.error("CURSOR_DAEMON_START_FAILED"); process.exit(1); }
  }
  const doRes = await fetch(base + "/do", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt, workspace_path: workspace, execution, read_only: readOnly, timeout_ms: timeoutMs }),
  });
  const doJson = await doRes.json();
  if (!doRes.ok || !doJson.taskId) { console.error("DAEMON_DO_FAILED: " + JSON.stringify(doJson)); process.exit(1); }
  const waitRes = await fetch(`${base}/wait?taskId=${encodeURIComponent(doJson.taskId)}&timeout_ms=${timeoutMs + 15000}`, { signal: AbortSignal.timeout(timeoutMs + 25000) });
  const waitJson = await waitRes.json();
  console.log(JSON.stringify({ taskId: doJson.taskId, ...waitJson }));
  process.exit(waitJson.status === "completed" ? 0 : 1);
}

const transport = new StdioClientTransport({
  command: "node",
  args: ["C:/Users/admin/.pi/agent/vendor/cursor-bridge/.pi-package-stage/pi-cursor-bridge/dist/cursor-bridge.mjs"],
  env: {
    ...Object.fromEntries(Object.entries(process.env).filter(([, v]) => typeof v === "string")),
    CODEX_THREAD_ID: undefined,
    CLAUDE_PROJECT_DIR: undefined,
    CLAUDE_CODE_PROJECT_DIR: undefined,
    CLAUDE_CODE_SESSION_ID: undefined,
    CLAUDE_SESSION_ID: undefined,
    CURSOR_BRIDGE_HOST_ID: "pi:c:/users/admin",
    CURSOR_PROJECT_PATH: workspace,
    CURSOR_BRIDGE_NO_AUTOLAUNCH: "1",
  },
  stderr: "inherit",
});
const client = new Client({ name: "cursor-task-cli", version: "0.0.1" }, { capabilities: {} });
await client.connect(transport);

function text(result) {
  const items = result?.content || [];
  return items.map((i) => i.text || JSON.stringify(i)).join("\n");
}
async function call(name, a) {
  const r = await client.callTool({ name, arguments: a || {} }, undefined, { timeout: timeoutMs, maxTotalTimeout: timeoutMs });
  return text(r);
}

try {
  if (mode === "status") {
    console.log(await call("cursor_status", opt["task-id"] ? { task_id: opt["task-id"], detail: opt.detail || "compact" } : {}));
  } else if (mode === "init") {
    console.log(await call("cursor_init", { path: workspace }));
  } else {
    if (opt.init === "1") {
      const initRaw = await call("cursor_init", { path: workspace });
      let init = null;
      try { init = JSON.parse(initRaw); } catch {}
      if (!init || init.ready !== true) {
        console.error("cursor_init failed:", initRaw);
        process.exitCode = 1;
        process.exit();
      }
    }
    const raw = await call("cursor_do", {
      prompt,
      workspace_path: workspace,
      read_only: readOnly,
      background: false,
      execution,
      timeout_ms: timeoutMs,
      request_context: { sender: "user", source: "user" },
    });
    console.log(raw);
  }
} catch (e) {
  console.error("CURSOR_TASK_CLI_ERROR:", e && e.message || e);
  process.exitCode = 1;
} finally {
  await client.close().catch(() => {});
}
