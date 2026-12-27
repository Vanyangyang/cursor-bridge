// Cursor 任务单入口 daemon：持有一个 pi-cursor-bridge MCP 适配器进程，向本机 HTTP 提供投递/等待。
// 用法：node cursor-daemon.mjs [serve|start|stop|status]
//   start  = 后台常驻启动（detached）
//   serve  = 前台运行（调试用）
// HTTP:
//   POST /do    {prompt, workspace_path?, execution?, read_only?, allowed_paths?, timeout_ms?, request_context?} -> {taskId}
//   GET  /wait?taskId=xxx&timeout_ms=...  -> 阻塞直到终态 {taskId,status,result,error}
//   GET  /status -> cursor_status compact JSON
//   GET  /health -> {ok:true,pid}
import http from "node:http";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PORT = Number(process.env.CURSOR_DAEMON_PORT || 4747);
const PKG_DIR = "C:/Users/admin/.pi/agent/vendor/cursor-bridge";
const BRIDGE = PKG_DIR + "/dist/cursor-bridge.mjs";
const DEFAULT_WS = "C:\\Users\\admin";
const STATE_FILE = path.join(os.homedir(), ".pi", "agent", "state", "cursor-daemon.json");
const TERMINAL = new Set(["completed", "failed", "cancelled", "reaped", "abandoned"]);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function log(...a) { console.error(new Date().toISOString(), ...a); }
function writeState(port) {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify({ pid: process.pid, port }));
  } catch {}
}

let client = null;
let currentProjectPath = null;
let initPromise = null;

async function ensureClient() {
  if (client) return client;
  const transport = new StdioClientTransport({
    command: "node",
    args: [BRIDGE],
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([, v]) => typeof v === "string")),
      CODEX_THREAD_ID: undefined,
      CLAUDE_PROJECT_DIR: undefined,
      CLAUDE_CODE_PROJECT_DIR: undefined,
      CLAUDE_CODE_SESSION_ID: undefined,
      CLAUDE_SESSION_ID: undefined,
      CURSOR_BRIDGE_HOST_ID: "pi:c:/users/admin",
      CURSOR_PROJECT_PATH: DEFAULT_WS,
      CURSOR_BRIDGE_NO_AUTOLAUNCH: "1",
    },
    stderr: "inherit",
  });
  const c = new Client({ name: "cursor-daemon", version: "0.0.1" }, { capabilities: {} });
  await c.connect(transport);
  client = c;
  return client;
}

function textOf(result) {
  const items = result?.content || [];
  return items.map((i) => i.text || JSON.stringify(i)).join("\n");
}

async function callTool(name, args, timeoutMs = 120000) {
  const c = await ensureClient();
  const r = await c.callTool({ name, arguments: args || {} }, undefined, {
    timeout: timeoutMs,
    maxTotalTimeout: timeoutMs,
  });
  return textOf(r);
}

async function ensureInit(workspacePath) {
  const ws = workspacePath || DEFAULT_WS;
  if (initPromise) {
    await initPromise.catch(() => {});
  }
  if (currentProjectPath && samePath(currentProjectPath, ws)) return;
  initPromise = (async () => {
    const raw = await callTool("cursor_init", { path: ws }, 60000);
    let j = null;
    try { j = JSON.parse(raw); } catch {}
    if (!j || j.ready !== true) throw new Error("cursor_init not ready: " + raw.slice(0, 500));
    currentProjectPath = ws;
    log("initialized workspace", ws);
  })();
  try {
    await initPromise;
  } finally {
    initPromise = null;
  }
}

function samePath(a, b) {
  return String(a || "").replace(/[\\/]+$/, "").toLowerCase() === String(b || "").replace(/[\\/]+$/, "").toLowerCase();
}

async function handleDo(body) {
  const workspacePath = body.workspace_path || DEFAULT_WS;
  await ensureInit(workspacePath);
  const args = {
    prompt: String(body.prompt || ""),
    workspace_path: workspacePath,
    execution: body.execution || "parallel_agent",
    read_only: body.read_only === true,
    background: true,
    timeout_ms: Number(body.timeout_ms || 180000),
    request_context: body.request_context || { sender: "user", source: "user" },
  };
  if (Array.isArray(body.allowed_paths) && body.allowed_paths.length) args.allowed_paths = body.allowed_paths;
  const raw = await callTool("cursor_do", args, 120000);
  let j = null;
  try { j = JSON.parse(raw); } catch {}
  if (!j || !j.taskId) throw new Error("cursor_do did not return taskId: " + raw.slice(0, 500));
  return j;
}

async function handleWait(taskId, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 180000);
  let last = null;
  while (Date.now() < deadline) {
    const raw = await callTool("cursor_status", { task_id: taskId }, 30000);
    let j = null;
    try { j = JSON.parse(raw); } catch { j = null; }
    last = j;
    if (j && j.found === false) {
      return { taskId, status: "not_found", result: null, error: "task not found in daemon adapter" };
    }
    const st = j && (j.status || j.phase);
    if (st && TERMINAL.has(st)) {
      let result = null;
      if (st === "completed") {
        try {
          result = await callTool("cursor_status", { task_id: taskId, detail: "result" }, 30000);
          if (typeof result === "string") {
            // toolContent returns text; bridge returns plain result text
            result = result;
          }
        } catch (e) {
          result = null;
          return { taskId, status: "completed", result: null, error: "result fetch failed: " + (e?.message || e) };
        }
      }
      return {
        taskId,
        status: st,
        result,
        error: (j && j.error) || null,
        agentId: (j && j.agentId) || null,
      };
    }
    await sleep(500);
  }
  return { taskId, status: (last && last.status) || "timeout", result: null, error: "wait timeout" };
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return {}; }
}

async function serve() {
  await ensureClient().catch((e) => log("MCP connect failed (will retry):", e.message));
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        return json(res, 200, { ok: true, pid: process.pid, port: PORT });
      }
      if (req.method === "POST" && url.pathname === "/do") {
        const body = await readBody(req);
        const r = await handleDo(body);
        return json(res, 200, { taskId: r.taskId, execution: r.execution, status: r.status });
      }
      if (req.method === "GET" && url.pathname === "/wait") {
        const taskId = url.searchParams.get("taskId");
        if (!taskId) return json(res, 400, { error: "taskId required" });
        const timeoutMs = Number(url.searchParams.get("timeout_ms") || 180000);
        const r = await handleWait(taskId, timeoutMs);
        return json(res, 200, r);
      }
      if (req.method === "GET" && url.pathname === "/status") {
        const raw = await callTool("cursor_status", {}, 30000);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        return res.end(raw);
      }
      json(res, 404, { error: "not found" });
    } catch (e) {
      json(res, 500, { error: e?.message || String(e) });
    }
  });
  server.listen(PORT, "127.0.0.1", () => {
    log("cursor-daemon listening on http://127.0.0.1:" + PORT);
    writeState(PORT);
  });
}

function health(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/health", timeout: 1000 }, (res) => {
      let d = "";
      res.on("data", (c) => (d += c));
      res.on("end", () => {
        try { resolve(JSON.parse(d)); } catch { resolve(null); }
      });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
  });
}

async function cmdStart() {
  const h = await health(PORT);
  if (h && h.ok) { console.log(JSON.stringify({ ok: true, alreadyRunning: true, pid: h.pid, port: PORT })); return; }
  const outPath = path.join(os.homedir(), ".pi", "agent", "state", "cursor-daemon.log");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const out = fs.openSync(outPath, "a");
  const child = spawn(process.execPath, [process.argv[1], "serve"], {
    detached: true,
    stdio: ["ignore", out, out],
    env: { ...process.env },
    cwd: PKG_DIR,
  });
  child.unref();
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    const h2 = await health(PORT);
    if (h2 && h2.ok) { console.log(JSON.stringify({ ok: true, started: true, pid: h2.pid, port: PORT })); return; }
  }
  console.error("daemon failed to start; see " + outPath);
  process.exitCode = 1;
}

async function cmdStop() {
  try {
    const st = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (st && st.pid) {
      try { process.kill(st.pid); } catch {}
    }
  } catch {}
  try { fs.unlinkSync(STATE_FILE); } catch {}
  console.log("stopped");
}

async function cmdStatus() {
  const h = await health(PORT);
  console.log(JSON.stringify(h || { ok: false, port: PORT }));
}

const cmd = process.argv[2] || "serve";
if (cmd === "start") await cmdStart();
else if (cmd === "stop") await cmdStop();
else if (cmd === "status") await cmdStatus();
else await serve();
