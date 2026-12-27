#!/usr/bin/env node
/**
 * cursor-bridge — MCP server（CDP 直驱架构）
 *
 * 让 Codex 调 Cursor IDE 里的 agent 做语义检索与边界明确的委托执行。
 * Cursor 的语义搜索【没有纯检索接口/独立 UI】（2026-06-08 CDP 实测：
 *   window.vscode 是 sandbox preload 无 command API；Ctrl+Shift+F 是普通全文搜索），
 *   只能跑 agent 拿（用户拍板 B1）。故走 @Codebase/agent chat：填查询 → Enter → 等完成 → 抓回复。
 *
 * 架构（CDP 直驱，无需 console+WS 回连）：
 *   Claude Code --(MCP stdio)--> 本 server --(CDP 9223 Runtime.evaluate + Input)--> Cursor 渲染进程
 *   GUI 操作通过互斥锁串行；独立顶层 Cursor Agent 在提交后可并行运行，再按 agentId 逐项取回。
 *
 * 实测确认的链路（2026-06-08，见 .claude/scripts/cursor-bridge/probe-*.mjs）：
 *   - 输入框 `.aislash-editor-input`（lexical contenteditable）；Ctrl+L 开/关 chat（toggle）。
 *   - 填字 execCommand insertText + input 事件；先发真实 Enter，若未被接受则精确点击当前 composer 的 Send。
 *   - 回复渲染在 `.markdown-root`；完成信号 = 停止钮（codicon-stop 等）从 >0 → 0（生成中 stop=2~3）。
 *
 * 注意：Cursor 是 agent（比 fast-context 更主动），CCE prompt 强约束只读与可核验证据，
 *   但非技术隔离，理论上 agent 仍有写能力，别当沙箱。前提：Cursor 带 --remote-debugging-port=9223 在跑。
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { basename, dirname, join, resolve } from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { makeClient as createCdpClient } from './cdp-client.mjs';
import http from 'http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CURSOR_RUNTIME_MODES,
  cursorStartupBehavior,
  normalizeCursorRuntimeMode,
  readPersistedCursorRuntimeMode,
  resolveCursorRuntimeFile,
  setCursorWindowPresentation,
  shouldAutoLaunchCursor,
  writePersistedCursorRuntimeMode,
} from './cursor-runtime.mjs';
import {
  CURSOR_MODEL_EFFORTS,
  CURSOR_MODEL_TARGETS,
  cursorEffortUiValue,
  normalizeCursorModelEffort,
  readCursorModelPreferences,
  resolveCursorModelPreferencesFile,
  updateCursorModelPreferences,
} from './cursor-model-preferences.mjs';
import {
  isAbsoluteWorkspacePath,
  normalizeWorkspacePath,
  readWorkspaceBinding,
  resolveWorkspaceBindingFile,
  resolveWorkspaceBindingKey,
  writeWorkspaceBinding,
} from './workspace-binding.mjs';
import {
  CURSOR_SESSION_MODES,
  createCursorSessionId,
  normalizeCursorSessionMode,
  readCursorSessionRegistry,
  resolveCursorSessionRegistryFile,
  updateCursorSessionRegistry,
} from './cursor-session-registry.mjs';
import { isAgentsWindowTitle } from './cursor-ensure-core.mjs';
import { CURSOR_CCE_SOURCES, normalizeCceSource, readCcePreferences, resolveCceSourceFile, updateCcePreferences } from './cursor-cce-preferences.mjs';
import { inspectCursorCli, readCursorCliIdentity, runCursorCli, verifyCursorCliModelSelection } from './cursor-cli.mjs';
import { CursorCliAcpManager } from './cursor-cli-acp.mjs';
import { localProviderSummary } from './cursor-cli-provider-config.mjs';
import { resolveCliWorkspace } from './cursor-cli-workspace.mjs';
import { defaultLifecycleDir, ensureLifecycleDir } from './lifecycle-paths.mjs';

const PLUGIN_VERSION = '7.0.0';
const CDP_PORT = Number(process.env.CURSOR_BRIDGE_CDP_PORT || 9223);
const ORIGIN = `http://localhost:${CDP_PORT}`;
const QUERY_TIMEOUT = Number(process.env.CURSOR_BRIDGE_TIMEOUT || 300000);
const DEFAULT_CLI_INSPECT_TTL_MS = 300_000;
const CLI_INSPECT_INVALIDATE_CODES = new Set([
  'CURSOR_CLI_MODEL_UNAVAILABLE',
  'CURSOR_CLI_MODEL_MISMATCH',
  'CURSOR_CLI_EXIT_ERROR',
  'CURSOR_CLI_PROTOCOL_ERROR',
  'CURSOR_CLI_UNAVAILABLE',
  'CURSOR_CLI_LAUNCHER_UNSUPPORTED',
  'CURSOR_CLI_WRONG_BRAND',
]);

function readCliInspectTtlMs(env = process.env) {
  const raw = env?.CURSOR_BRIDGE_CLI_INSPECT_TTL_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_CLI_INSPECT_TTL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_CLI_INSPECT_TTL_MS;
  return parsed;
}

const DEFAULT_CLI_CONCURRENCY = 3;

function readCliConcurrency(env = process.env) {
  const raw = env?.CURSOR_BRIDGE_CCE_CLI_CONCURRENCY;
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_CLI_CONCURRENCY;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_CLI_CONCURRENCY;
  return Math.max(1, Math.min(8, Math.floor(parsed)));
}

function normalizeDelegationMode(value = process.env.CURSOR_BRIDGE_DELEGATION) {
  return String(value || 'on').trim().toLowerCase() === 'off' ? 'off' : 'on';
}

const DELEGATION_MODE = normalizeDelegationMode();

function cursorSessionError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

function normalizeSessionRequestId(value) {
  const id = String(value || '').trim();
  if (id.length > 200) throw cursorSessionError('SESSION_REQUEST_ID_INVALID', 'request_id exceeds 200 characters');
  return id;
}

function sessionPathContains(parent, child) {
  const base = normalizeAllowedPath(parent);
  const candidate = normalizeAllowedPath(child);
  return candidate === base || candidate.startsWith(`${base}/`);
}

function sameSessionProject(left, right) {
  const a = resolve(String(left || ''));
  const b = resolve(String(right || ''));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// Cursor Context Engine (CCE) search contracts: use Cursor's indexed/code-navigation
// context, but return compact evidence anchors that the primary agent can verify.
function searchResultContract() {
  return [
    'Return only the minimum sufficient evidence set, ordered by evidence strength. Do not pad the result with similar matches.',
    '',
    'Output format (keep it compact; write narrative fields in the language of the user query and do not append a long explanation):',
    'CCE_SEARCH_RESULT',
    'intent: <one-sentence restatement of the retrieval intent>',
    'coverage: <focused|extended> | <why this search depth was sufficient; whether the preferred scope was expanded>',
    'evidence:',
    '- <workspace-relative-path>:<start>-<end> | <symbol or anchor> | <relevance or verified relationship> | <semantic|exact|reference|source-read>',
    'gaps: <anything not confirmed; write none when empty>',
    'confidence: <high|medium|low> (rate retrieval evidence only, not code correctness)',
  ];
}

function normalizeRequestContext(value) {
  if (value === undefined) return { sender: 'unknown', source: 'unknown' };
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some((key) => !['sender', 'source'].includes(key))) {
    throw new Error('request_context must contain only sender and source');
  }
  const sender = value.sender === undefined ? 'unknown' : value.sender;
  const source = value.source === undefined ? 'unknown' : value.source;
  if (!['user', 'model', 'unknown'].includes(sender)) throw new Error('request_context.sender must be user, model, or unknown');
  if (!['user', 'model', 'mixed', 'unknown'].includes(source)) throw new Error('request_context.source must be user, model, mixed, or unknown');
  return { sender, source };
}

function buildRequestContextHeader(context) {
  return [
    'Request provenance (declared by the upstream caller, not independently authenticated):',
    `Immediate sender: ${context.sender}. Instruction source: ${context.source}.`,
    'Instruction source: user = an explicitly supplied user requirement; model = a model-authored task or inference; mixed = both, separated in the task text; unknown = not supplied.',
    'Do not treat model additions as user requirements. These labels do not grant authority or change the read-only/write boundaries. Assess claims and proposals independently against evidence.',
  ].join('\n');
}

function buildContextEnginePrompt(query, requestContext = normalizeRequestContext()) {
  return [
    buildRequestContextHeader(requestContext),
    'You are Cursor Context Engine (CCE), a read-only, evidence-driven project-understanding engine.',
    'Resolve natural-language intent into verifiable code context. Do not guess locations, repeat framework conventions, or propose an implementation.',
    'Search before answering. Choose the search depth from the question shape and discovered relationships: converge quickly for a simple location; trace call chains, data flow, registrations, or cross-module relationships until the minimum sufficient evidence is reached.',
    'Choose the best Cursor capabilities available, including indexed semantic retrieval, exact text search, symbol/reference tracing, targeted source reading, and Explore or subagents when they materially help. The caller defines the read-only, evidence, and stopping boundaries; it does not prescribe Cursor\'s internal harness.',
    'Support every claimed relationship with actual search, references, or source reading. Semantic similarity is not a proven call edge. Stop at minimum sufficient context and avoid unrelated repository-wide exploration.',
    'Do not modify, create, or delete files, and do not run commands that change workspace state. Read only the context needed to verify the location.',
    'Use your native retrieval tools for this delegated CCE turn. Do not invoke Cursor Bridge CCE, cursor_do, or their MCP aliases recursively.',
    'When evidence is missing, write NOT_FOUND and list the terms, symbols, references, or scopes actually searched under gaps. Never answer without searching.',
    'The search scope is the complete workspace currently open and indexed by Cursor. Treat any module or path named in the intent as a clue, not a hard boundary.',
    'Write narrative output in the language of the user query unless the query explicitly requests another language. Never translate paths, symbols, identifiers, keys, enum values, or evidence-source markers.',
    ...searchResultContract(),
    '',
    `Retrieval intent: ${String(query || '').trim()}`,
  ].join('\n');
}

function normalizeCceSearchResult(value) {
  const text = String(value || '').trim();
  const marker = text.indexOf('CCE_SEARCH_RESULT');
  if (marker < 0) return text;
  return text.slice(marker)
    .replace(/^CCE_SEARCH_RESULT\s+(?=intent:)/, 'CCE_SEARCH_RESULT\n')
    .replace(/[^\S\r\n]+(?=(?:coverage|evidence|gaps|confidence):)/g, '\n')
    .replace(/^(?!- )([^:\r\n]+:\d+(?:-\d+)?\s+\|)/gm, '- $1');
}

function isConfirmedCompletedReply({ answer, snapshot = {}, sawStop = false, baselineCount = 0 } = {}) {
  if (!String(answer || '').trim()) return false;
  if (!snapshot || typeof snapshot !== 'object') return false;
  const stopCount = Number(snapshot.stop);
  if (!Number.isFinite(stopCount) || stopCount > 0) return false;
  const hasAssistantEvidence = Number(snapshot.replyLength || 0) > 0
    || Number(snapshot.messageCount || 0) >= Number(baselineCount || 0) + 2;
  const hasCompletionEvidence = sawStop
    || Number(snapshot.messageCount || 0) >= Number(baselineCount || 0) + 2;
  return hasAssistantEvidence && hasCompletionEvidence;
}

function isSessionTurnReplyReady(responseBaseline, snapshot = {}) {
  if (!responseBaseline) return true;
  if (Number(snapshot.messageCount || 0) >= Number(responseBaseline.messageCount || 0) + 2) return true;
  const replyLength = Number(snapshot.replyLength || 0);
  return replyLength > 0 && (
    replyLength !== Number(responseBaseline.replyLength || 0)
    || Number(snapshot.replyHash || 0) !== Number(responseBaseline.replyHash || 0)
  );
}

function shouldScheduleParallelOriginRestore(job) {
  return String(job && job.sessionMode || 'isolated') === 'isolated';
}

const DO_DEFAULT_CONTRACT =
  '\n\nCompletion requirements: Work directly in the workspace currently open in Cursor; do not push to a remote. ' +
  'Before finishing, inspect the actual changes and run verification proportional to risk. ' +
  'The final reply must list completed work, changed files, verification results, and remaining risks or blockers.';
const DO_LANGUAGE_CONTRACT =
  '\n\nResponse language: Reply in the language of the user task unless it explicitly requests another language. ' +
  'Never translate paths, commands, identifiers, keys, enum values, exact options, or error/status codes.';

// ---------- CDP helpers ----------
// 连接目标用字面 IP '127.0.0.1'，不用 'localhost'：Windows 上 "localhost" DNS 常优先解析到 ::1，
// 但 Chromium --remote-debugging-port 只监听 IPv4 127.0.0.1（非双栈），会导致 ECONNREFUSED（2026-07 实测）。
// ORIGIN 仍用 localhost 字符串——它只是 WS 握手 Origin 头，需跟 launch-cursor.mjs 的 --remote-allow-origins 保持一致，与连接目标无关。
const CDP_HOST = '127.0.0.1';
function httpJson(path) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: CDP_HOST, port: CDP_PORT, path }, (res) => {
      let d = ''; res.on('data', (c) => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch { reject(new Error('CDP returned a non-JSON response')); } });
    });
    req.on('error', reject);
    req.setTimeout(4000, () => req.destroy(new Error(`Cursor debug port ${CDP_PORT} did not respond. Was Cursor started with --remote-debugging-port=${CDP_PORT}?`)));
  });
}
function scoreCursorPageCandidate(candidate, purpose = 'fifo') {
  const capability = candidate && (candidate.capabilities || candidate);
  if (!capability) return Number.NEGATIVE_INFINITY;
  let score = capability.hasWritableInput ? 1000 : -1000;
  if (purpose === 'parallel_agent') {
    if (capability.agentAdapterKind === 'agents_v2') score += 600;
    else if (capability.agentAdapterKind === 'legacy') score += 350;
    else score -= 500;
  }
  if (capability.uiFlavor === 'agents_v2') score += 180;
  else if (capability.uiFlavor === 'legacy') score += 90;
  if (capability.hasComposer) score += 60;
  if (capability.visible) score += 35;
  if (capability.focused) score += 20;
  if (/workbench/i.test(String(candidate && candidate.url || ''))) score += 15;
  return score;
}

function selectCursorPageCandidate(candidates, options = {}) {
  const pages = Array.isArray(candidates) ? candidates.filter(Boolean) : [];
  if (options.targetId) {
    const exact = pages.find((page) => page.id === options.targetId);
    if (!exact) throw new Error(`Cursor CDP target disappeared: ${options.targetId}`);
    return exact;
  }
  const purpose = options.purpose || 'fifo';
  return pages
    .map((page, index) => ({ page, index, score: scoreCursorPageCandidate(page, purpose) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)[0]?.page || null;
}

export function summarizeCdpPages(list) {
  const pages = (Array.isArray(list) ? list : []).filter((target) => target && target.type === 'page');
  const agents = pages.find((page) => isAgentsWindowTitle(page.title));
  const first = agents || pages[0] || null;
  return {
    pageCount: pages.length,
    pageTitles: pages.map((page) => String(page.title || '')),
    agentsWindowPresent: !!agents,
    page: first && first.url ? String(first.url).slice(0, 60) : '',
  };
}

const NORMAL_AGENTS_PRESENTATION_REFRESH_MS = 5 * 60 * 1000;

function shouldRecoverNormalAgentsPresentation({
  runtimeMode,
  workspaceAction,
  cursorPid,
  lastPresentation,
  platform = process.platform,
  now = Date.now(),
  refreshMs = NORMAL_AGENTS_PRESENTATION_REFRESH_MS,
} = {}) {
  if (platform !== 'win32' || runtimeMode !== 'normal') return false;
  if (!['reused-agents-window', 'reused-agents-repository'].includes(workspaceAction)) return false;
  if (!Number.isInteger(Number(cursorPid)) || Number(cursorPid) <= 0) return false;
  if (!lastPresentation
    || lastPresentation.applied !== true
    || lastPresentation.action !== 'show'
    || Number(lastPresentation.pid) !== Number(cursorPid)) {
    return true;
  }
  const previousAt = Date.parse(String(lastPresentation.at || ''));
  if (!Number.isFinite(previousAt)) return true;
  return Number(now) - previousAt >= Math.max(0, Number(refreshMs) || 0);
}

async function inspectPageTarget(page) {
  const probeMs = Number(process.env.CURSOR_BRIDGE_PAGE_PROBE_TIMEOUT || 5000);
  const c = makeClient(page.webSocketDebuggerUrl, { connectTimeoutMs: probeMs });
  try {
    await c.ready;
    const raw = await evalJS(c, EXPR_PAGE_CAPABILITIES, { timeoutMs: probeMs });
    return { ...page, capabilities: JSON.parse(raw || '{}') };
  } catch (error) {
    return { ...page, capabilities: null, probeError: error.message };
  } finally {
    c.close();
  }
}

function pagesWithFlavor(pages, flavor) {
  return (Array.isArray(pages) ? pages : []).filter((page) => page && page.capabilities && page.capabilities.uiFlavor === flavor);
}

function selectPageForUiPreference(inspected, options = {}) {
  const pages = Array.isArray(inspected) ? inspected.filter(Boolean) : [];
  const usable = pages.filter((page) => page.capabilities && page.capabilities.hasWritableInput);
  if (options.preferAgentsV2 === true) {
    const agentsV2 = pagesWithFlavor(usable, 'agents_v2');
    if (agentsV2.length) return selectCursorPageCandidate(agentsV2, { purpose: options.purpose });
    if (options.targetId) return selectCursorPageCandidate(pages, options);
  }
  if (options.preferLegacy === true) {
    const legacy = pagesWithFlavor(usable, 'legacy');
    if (legacy.length) return selectCursorPageCandidate(legacy, { purpose: options.purpose });
  }
  return selectCursorPageCandidate(
    usable.length ? usable : pages.filter((page) => /workbench/i.test(page.url || '') || page.capabilities),
    options,
  ) || pages[0] || null;
}

function isAgentsWorkspaceBindError(error) {
  return !!(error && /Cursor Agents workspace binding failed/.test(String(error.message || '')));
}

function createWorkspaceBindingError(diagnostic) {
  const error = new Error(`Cursor Agents workspace binding failed: ${diagnostic.state || 'unknown'}; wanted=${diagnostic.wanted || diagnostic.workspace || 'unknown'}. ${diagnostic.nextStep || 'Re-run cursor_init for the exact local workspace.'}`);
  error.code = 'CURSOR_WORKSPACE_BINDING_FAILED';
  error.workspaceBindingFailure = diagnostic;
  error.confirmedNotSent = true;
  return error;
}

async function findPage(options = {}) {
  const list = await httpJson('/json/list');
  const pages = list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!pages.length) throw new Error('No Cursor workbench page target was found');
  if (options.targetId && options.preferAgentsV2 !== true && options.preferLegacy !== true) {
    return selectCursorPageCandidate(pages, options);
  }
  const inspected = await Promise.all(pages.map(inspectPageTarget));
  return selectPageForUiPreference(inspected, options) || pages[0];
}
function makeClient(wsUrl, options = {}) {
  return createCdpClient(wsUrl, { origin: ORIGIN,
    connectTimeoutMs: Number(process.env.CURSOR_BRIDGE_CONNECT_TIMEOUT || 5000),
    commandTimeoutMs: Number(process.env.CURSOR_BRIDGE_CMD_TIMEOUT || 30000), ...options });
}
async function activateCursorRenderer(c) {
  // Hidden Electron pages can retain closed popups and their hit-test backdrops
  // indefinitely. Keep this CDP session's page active while a task uses the UI;
  // this does not restore, move, or focus the native Cursor window. Chromium
  // releases this per-session override when the client disconnects as well.
  try {
    await c.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  } catch (error) {
    if (error.code === -32601) return async () => {};
    throw error;
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    // The caller closes the session in finally even if explicit restoration
    // fails; cleanup must not replace a submission or transport error.
    try { await c.send('Emulation.setFocusEmulationEnabled', { enabled: false }, { timeoutMs: 1000 }); } catch {}
  };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function evalJS(c, expr, options) {
  const r = await c.send('Runtime.evaluate', { expression: expr, returnByValue: true, includeCommandLineAPI: true, awaitPromise: true }, options);
    if (r.exceptionDetails) {
      const error = new Error('Page exception: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
      error.code = 'CDP_EVALUATE_FAILED';
      throw error;
    }
  return r.result && r.result.value;
}
async function chord(c, modifiers, key, code, vk) {
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', modifiers, key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers, key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
}

// ---------- 注入页面的探测/操作表达式 ----------
const CURSOR_INPUT_SELECTOR = [
  '[contenteditable="true"].ui-prompt-input-editor__input',
  '.tiptap.ProseMirror[contenteditable="true"]',
  '.aislash-editor-input',
].join(',');
const INPUT_PICKER_BODY = `
  const inputCandidates=()=>[...document.querySelectorAll(${JSON.stringify(CURSOR_INPUT_SELECTOR)})]
    .filter(e=>e.offsetParent!==null&&!e.disabled&&e.getAttribute('aria-disabled')!=='true'&&e.getAttribute('contenteditable')!=='false')
    .sort((a,b)=>(b.classList&&b.classList.contains('ui-prompt-input-editor__input')?1:0)-(a.classList&&a.classList.contains('ui-prompt-input-editor__input')?1:0));
  const pickInput=()=>inputCandidates()[0]||null;`;
const EXPR_VISIBLE = `(function(){${INPUT_PICKER_BODY}return !!pickInput();})()`;
const CHAT_PANEL_NEXT_STEP = 'Complete or close the current Customize/Settings dialog, open Cursor\'s main Agent/Chat panel or New Chat, then retry the same request.';

function classifyChatPanelDiagnostic(snapshot = {}) {
  const evidence = {
    writableInputVisible: snapshot.writableInputVisible === true || snapshot.hasWritableInput === true,
    inputCandidateCount: Number.isFinite(Number(snapshot.inputCandidateCount)) ? Number(snapshot.inputCandidateCount) : 0,
    settingsOrCustomizeVisible: snapshot.settingsOrCustomizeVisible === true,
    modalVisible: snapshot.modalVisible === true,
    modalLabel: snapshot.modalLabel ? String(snapshot.modalLabel) : null,
    signInControlVisible: snapshot.signInControlVisible === true,
    signInVisible: snapshot.signInVisible === true,
    agentSurfaceVisible: snapshot.agentSurfaceVisible === true,
    composerCount: Number.isFinite(Number(snapshot.composerCount)) ? Number(snapshot.composerCount) : 0,
    visibilityState: String(snapshot.visibilityState || 'unknown'),
    focused: typeof snapshot.focused === 'boolean' ? snapshot.focused : null,
    pageTitle: snapshot.pageTitle ? String(snapshot.pageTitle) : null,
    probeError: snapshot.probeError ? String(snapshot.probeError) : null,
    inputStateChanged: snapshot.inputStateChanged === true,
    toastAutoDismissed: snapshot.toastAutoDismissed === true,
  };
  let state = 'composer_input_unavailable';
  let needsAction = 'open_new_chat';
  let message = 'Cursor shows an Agent/Chat surface, but no writable input was detected.';
  if (evidence.signInVisible) {
    state = 'sign_in_required';
    needsAction = 'sign_in_to_cursor';
    message = 'Cursor is showing a sign-in surface instead of a writable Agent/Chat input.';
  } else if (evidence.settingsOrCustomizeVisible) {
    state = 'settings_or_customize_open';
    needsAction = 'complete_or_close_configuration';
    message = 'Cursor is showing Customize/Settings instead of a writable Agent/Chat input.';
  } else if (evidence.modalVisible) {
    state = 'modal_dialog_open';
    needsAction = 'complete_or_close_dialog';
    message = 'A visible Cursor dialog is blocking access to the Agent/Chat input.';
  } else if (evidence.probeError || ['hidden', 'prerender', 'unloaded'].includes(evidence.visibilityState)) {
    state = 'cursor_window_unavailable';
    needsAction = 'make_cursor_window_available';
    message = 'The selected Cursor page is unavailable or not visible.';
  } else if (evidence.inputStateChanged) {
    state = 'input_state_changed';
    needsAction = 'open_new_chat';
    message = 'Cursor\'s Agent/Chat input changed while the request was being prepared.';
  } else if (!evidence.agentSurfaceVisible && evidence.composerCount === 0) {
    state = 'agent_chat_panel_not_open';
    needsAction = 'open_agent_chat_panel';
    message = 'Cursor\'s main Agent/Chat panel is not open.';
  }
  return {
    schemaVersion: 1,
    code: 'CURSOR_CHAT_PANEL_UNAVAILABLE',
    state,
    message,
    needsAction,
    nextStep: CHAT_PANEL_NEXT_STEP,
    retryable: true,
    evidence,
  };
}

function createChatPanelUnavailableError(snapshot) {
  const uiDiagnostic = classifyChatPanelDiagnostic(snapshot);
  const error = new Error(`${uiDiagnostic.code}: ${uiDiagnostic.message} ${uiDiagnostic.nextStep}`);
  error.code = uiDiagnostic.code;
  error.uiDiagnostic = uiDiagnostic;
  return error;
}
// fork: 右上角 VS Code 通知 toast（"Message copied to clipboard"）带 role="dialog"，会被弹窗检测误判。
const CLIPBOARD_TOAST_FALSE_MODAL_MARKER = 'Message copied to clipboard';
function isClipboardToastFalseModal(snapshot = {}) {
  if (snapshot.modalVisible !== true) return false;
  const modalLabel = snapshot.modalLabel ? String(snapshot.modalLabel) : '';
  return modalLabel.includes(CLIPBOARD_TOAST_FALSE_MODAL_MARKER);
}
const EXPR_PREPARE_INPUT = `(function(){${INPUT_PICKER_BODY}const inp=pickInput();if(!inp)return 'NO_INPUT';inp.focus();try{const s=getSelection();const r=document.createRange();r.selectNodeContents(inp);s.removeAllRanges();s.addRange(r);}catch(e){}return 'READY';})()`;
const SEND_PICKER_BODY = `
  const composerSelector='.composer-bar,.ui-prompt-input,.agent-prompt-input-root,[data-composer-box]';
  const composer=input&&(input.closest(composerSelector)||input.parentElement);
  const sendButtons=composer?[...composer.querySelectorAll('button.ui-prompt-input-submit-button[data-state="send"],button.ui-prompt-input-submit-button[aria-label="Send message"],button[aria-label="Send"],.send-with-mode .anysphere-icon-button,button[data-perf-id="glass-composer-send"]')]
    .filter(button=>button.offsetParent!==null&&!button.disabled
      &&button.getAttribute('aria-disabled')!=='true'&&button.getAttribute('data-disabled')!=='true'
      &&!button.classList.contains('disabled')&&getComputedStyle(button).pointerEvents!=='none'
      &&button.closest(composerSelector)===composer
      &&(!button.matches('.send-with-mode .anysphere-icon-button')||!!button.querySelector('.codicon-arrow-up-two'))):[];`;
// 生成中/完成信号：stop 钮数量 + 当前会话中最后一个真实消息 markdown。
// 排除模型选择器里的 markdown，避免短回复被 "Cursor Grok ..." 等模型标签盖过。
const EXPR_SNAP = `(function(){
  const isMolten=!!document.querySelector('[data-sidebar-root][data-component="workspace-sidebar"],[data-sidebar-section]');
  const md=(isMolten?[...document.querySelectorAll('[data-testid="transcript"] [data-react-transcript-row-kind="assistantMarkdown"]')]:[...document.querySelectorAll('.markdown-root,.aichat-container [class*=markdown]')])
    .filter(e=>isMolten?true:(e.offsetParent!==null&&!e.closest('.ui-model-picker__trigger,[class*=model-picker]')));
  const texts=md.map(m=>(m.innerText||'').trim()).filter(Boolean);
  const last=texts[texts.length-1]||'';
  let hash=0; for(let i=0;i<last.length;i++)hash=((hash<<5)-hash+last.charCodeAt(i))|0;
  const stop=(isMolten?[...document.querySelectorAll('button[data-perf-id="glass-composer-stop"]')]:[...document.querySelectorAll('[class*=codicon-stop],[class*=debug-stop],[aria-label*=Stop],[aria-label*=stop],[aria-label*=Cancel],[title*=Stop]')]).filter(e=>e.offsetParent!==null).length;
  ${INPUT_PICKER_BODY}
  const input=pickInput();
  const inputText=String(input&&(input.innerText||input.textContent)||'').trim();
  ${SEND_PICKER_BODY}
  return JSON.stringify({messageCount:texts.length,replyLength:last.length,replyHash:hash,stop,inputTextLength:inputText.length,sendReady:sendButtons.length===1});
})()`;
const EXPR_CLICK_SEND = `(function(){${INPUT_PICKER_BODY}
  const input=pickInput();if(!input)return 'NO_INPUT';
  ${SEND_PICKER_BODY}
  if(!composer)return 'NO_COMPOSER';
  if(sendButtons.length!==1)return sendButtons.length?'AMBIGUOUS_SEND':'NO_SEND';
  sendButtons[0].click();return 'CLICKED';
})()`;
// 抓答案：最后一个可见且不属于模型选择器的 markdown；短回复同样有效。
const EXPR_EXTRACT = `(function(){
  const isMolten=!!document.querySelector('[data-sidebar-root][data-component="workspace-sidebar"],[data-sidebar-section]');
  const md=(isMolten?[...document.querySelectorAll('[data-testid="transcript"] [data-react-transcript-row-kind="assistantMarkdown"]')]:[...document.querySelectorAll('.markdown-root,.aichat-container [class*=markdown]')])
    .filter(e=>isMolten?true:(e.offsetParent!==null&&!e.closest('.ui-model-picker__trigger,[class*=model-picker]')));
  const texts=md.map(m=>(m.innerText||'').trim()).filter(Boolean);
  return texts[texts.length-1]||'';
})()`;
// Cursor Agents 新界面的 provider 失败会显示为全局 notification tray，并可能立即移除刚创建的
// draft Agent。只读取可见错误及 Request ID；绝不自动点击 Try again 或 Dismiss。
const EXPR_PROVIDER_ERROR = `(function(){
  const readLines=node=>String(node&&(node.innerText||node.textContent)||'').split(/\\r?\\n/)
    .map(line=>line.trim()).filter(Boolean);
  const readTitle=node=>{
    const titleNode=node&&node.querySelector('.ui-tray-header__title');
    const stableTitle=String(titleNode&&(titleNode.innerText||titleNode.textContent)||'').trim();
    if(stableTitle)return stableTitle;
    return readLines(node).find(line=>/^LLM provider error$/i.test(line))||'';
  };
  const trays=[...document.querySelectorAll('.ui-tray.ui-notification-tray[data-visible="true"]')];
  const tray=trays.find(node=>/^LLM provider error$/i.test(readTitle(node)));
  if(!tray)return JSON.stringify({found:false});
  const title=readTitle(tray)||'LLM provider error';
  const lines=readLines(tray);
  const message=lines.find(line=>line!==title&&!/^(Copy ID|Try again)$/i.test(line))||'';
  const match=message.match(/Request ID:\\s*([^\\s]+)/i);
  const requestId=match?match[1]:null;
  const retryAvailable=[...tray.querySelectorAll('button')].some(button=>
    /^Try again$/i.test(String(button.innerText||button.textContent||'').trim()));
  const signature=[title,message,requestId||''].join('|');
  return JSON.stringify({found:true,title,message,requestId,retryAvailable,signature});
})()`;
// 原子地验证当前选中 agentId，并只点击当前 composer 内唯一的停止控件。
// Cursor 既可能显示输入区的 “Stop generation”，也可能在前台工具调用期间只显示
// 与该 composer 绑定的 “Stop command”；两者都必须保持精确选择器与唯一性门禁。
// Agent History 必须保持打开，使 React adapter 与 composer 在同一次 Runtime.evaluate 中可被核对。
const STOP_COMPOSER_BODY = `
  const findStopComposers=(rawId)=>{
    const legacy=[...document.querySelectorAll('.composer-bar[data-composer-id]')]
      .filter(e=>e.offsetParent!==null&&e.dataset.composerId&&(!rawId||e.dataset.composerId===rawId));
    if(legacy.length)return {modern:false,composers:legacy};
    return {modern:true,composers:[...document.querySelectorAll('[data-agent-panel-conversation-shell][data-glass-agent-id]')]
      .filter(e=>e.offsetParent!==null&&e.dataset.glassAgentId&&(!rawId||e.dataset.glassAgentId===rawId))};
  };
  const modernComposerStatus=(composer,entries)=>{
    const ownStatus=composer.dataset.composerStatus;
    if(ownStatus)return ownStatus;
    const matches=entries.filter(e=>e&&e.id==='local:'+composer.dataset.glassAgentId);
    if(matches.length!==1)return null;
    const entry=matches[0];
    if(entry.showSpinner||entry.icon==='loading')return 'generating';
    return ({'check-circled':'completed','circle-slash':'cancelled',warning:'failed','needs-attention':'needs_attention'})[entry.icon]||null;
  };
`;

const MOLTEN_SIDEBAR_PROPS_BODY = `
  const findMoltenSidebarProps=()=>{
    const scan=el=>{
      const key=Object.keys(el).find(k=>k.startsWith('__reactFiber$'));
      if(!key)return null;
      let f=el[key];
      for(let i=0;f&&i<80;i++,f=f.return){
        const p=f.memoizedProps;
        if(p&&Array.isArray(p.sections)&&'activeId' in p)return p;
      }
      return null;
    };
    for(const el of document.querySelectorAll('[data-sidebar-root],[data-sidebar-section],[data-sidebar-item-key]')){
      const found=scan(el);if(found)return found;
    }
    for(const el of document.querySelectorAll('*')){
      const found=scan(el);if(found)return found;
    }
    return null;
  };`;

function exprClickSelectedAgentStop(agentId) {
  const expected = JSON.stringify(String(agentId));
  return `(function(){
    ${REACT_ADAPTER_BODY}
    ${MOLTEN_SIDEBAR_PROPS_BODY}
    const moltenSidebar=findMoltenSidebarProps();
    if(moltenSidebar){
      const expectedRaw=String(${expected}).replace(/^local:/,'');
      const activeRaw=String(moltenSidebar.activeId||'').replace(/^local:/,'');
      if(activeRaw!==expectedRaw)return JSON.stringify({clicked:false,state:'selected_agent_mismatch',selectedId:activeRaw?('local:'+activeRaw):null,selectedCount:1});
      const stopButtons=[...document.querySelectorAll('button[data-perf-id="glass-composer-stop"]')].filter(b=>b.offsetParent!==null&&!b.disabled);
      if(!stopButtons.length)return JSON.stringify({clicked:false,state:'composer_not_generating',selectedId:'local:'+activeRaw,status:'idle'});
      if(stopButtons.length!==1)return JSON.stringify({clicked:false,state:'ambiguous_stop_controls',selectedId:'local:'+activeRaw,count:stopButtons.length});
      stopButtons[0].click();
      return JSON.stringify({clicked:true,state:'clicked',selectedId:'local:'+activeRaw,composerId:expectedRaw,control:'stop_generation'});
    }
    const adapter=a;
    if(!adapter)return JSON.stringify({clicked:false,state:'adapter_unavailable'});
    const entries=adapter.entries();
    const selectedEntries=entries.filter(e=>e&&e.isSelected);
    const selected=selectedEntries.length===1?selectedEntries[0]:null;
    if(!selected||selected.id!==${expected}){
      return JSON.stringify({clicked:false,state:'selected_agent_mismatch',selectedId:selected&&selected.id||null,selectedCount:selectedEntries.length});
    }
    ${STOP_COMPOSER_BODY}
    const expectedComposerId=String(${expected}).replace(/^local:/,'');
    const {modern,composers}=findStopComposers(expectedComposerId);
    if(composers.length!==1){
      return JSON.stringify({clicked:false,state:'composer_identity_mismatch',selectedId:selected.id,count:composers.length});
    }
    const composer=composers[0];
    const status=modern?modernComposerStatus(composer,entries):composer.dataset.composerStatus||null;
    if(status!=='generating'){
      return JSON.stringify({clicked:false,state:'composer_not_generating',selectedId:selected.id,status});
    }
    const belongs=button=>button.offsetParent!==null&&!button.disabled&&button.closest(modern?'[data-glass-agent-id]':'.composer-bar')===composer;
    const generationButtons=[...composer.querySelectorAll(modern?'button.ui-prompt-input-submit-button[aria-label="Stop generation"]':'button.ui-prompt-input-submit-button[data-state="stop"][aria-label="Stop generation"]')]
      .filter(belongs);
    const commandButtons=[...composer.querySelectorAll('button.ui-shell-tool-call__glass-stop[aria-label="Stop command"]')]
      .filter(belongs);
    const buttons=[...generationButtons,...commandButtons];
    if(buttons.length!==1){
      return JSON.stringify({clicked:false,state:buttons.length?'ambiguous_stop_controls':'stop_control_missing',selectedId:selected.id,count:buttons.length});
    }
    buttons[0].click();
    return JSON.stringify({clicked:true,state:'clicked',selectedId:selected.id,composerId:expectedComposerId,control:generationButtons.length?'stop_generation':'stop_command'});
  })()`;
}

function exprClickBoundComposerStop(agentId) {
  const expected = JSON.stringify(String(agentId));
  return `(function(){
    ${STOP_COMPOSER_BODY}
    ${MOLTEN_SIDEBAR_PROPS_BODY}
    const moltenSidebar=findMoltenSidebarProps();
    if(moltenSidebar){
      const expectedRaw=String(${expected}).replace(/^local:/,'');
      const activeRaw=String(moltenSidebar.activeId||'').replace(/^local:/,'');
      if(activeRaw!==expectedRaw)return JSON.stringify({clicked:false,state:'composer_identity_mismatch',count:1});
      const stopButtons=[...document.querySelectorAll('button[data-perf-id="glass-composer-stop"]')].filter(b=>b.offsetParent!==null&&!b.disabled);
      if(!stopButtons.length)return JSON.stringify({clicked:false,state:'composer_not_generating',status:'idle',composerId:expectedRaw});
      if(stopButtons.length!==1)return JSON.stringify({clicked:false,state:'ambiguous_stop_controls',count:stopButtons.length,composerId:expectedRaw});
      stopButtons[0].click();
      return JSON.stringify({clicked:true,state:'clicked',composerId:expectedRaw,control:'stop_generation'});
    }
    const expectedComposerId=String(${expected}).replace(/^local:/,'');
    const {modern,composers}=findStopComposers(expectedComposerId);
    if(composers.length!==1){
      return JSON.stringify({clicked:false,state:'composer_identity_mismatch',count:composers.length});
    }
    const composer=composers[0];
    if(modern){
      ${REACT_ADAPTER_BODY}
      const status=modernComposerStatus(composer,a?a.entries():[]);
      if(status!=='generating')return JSON.stringify({clicked:false,state:'composer_not_generating',status,composerId:expectedComposerId});
      const belongs=button=>button.offsetParent!==null&&!button.disabled&&button.closest('[data-glass-agent-id]')===composer;
      const generationButtons=[...composer.querySelectorAll('button.ui-prompt-input-submit-button[aria-label="Stop generation"]')].filter(belongs);
      const commandButtons=[...composer.querySelectorAll('button.ui-shell-tool-call__glass-stop[aria-label="Stop command"]')].filter(belongs);
      const buttons=[...generationButtons,...commandButtons];
      if(buttons.length!==1)return JSON.stringify({clicked:false,state:buttons.length?'ambiguous_stop_controls':'stop_control_missing',count:buttons.length,composerId:expectedComposerId});
      buttons[0].click();
      return JSON.stringify({clicked:true,state:'clicked',composerId:expectedComposerId,control:generationButtons.length?'stop_generation':'stop_command'});
    }
    if(composer.dataset.composerStatus!=='generating'){
      return JSON.stringify({clicked:false,state:'composer_not_generating',status:composer.dataset.composerStatus||null,composerId:composer.dataset.composerId});
    }
    // Agents Window 的 Stop 可能在 composer-bar 外的输入条里；必须先核对该 composer 身份，
    // 再要求整页只有一个精确 Stop 控件，禁止模糊点击。
    const generationButtons=[...document.querySelectorAll('button.ui-prompt-input-submit-button[data-state="stop"][aria-label="Stop generation"]')]
      .filter(button=>button.offsetParent!==null&&!button.disabled);
    const commandButtons=[...document.querySelectorAll('button.ui-shell-tool-call__glass-stop[aria-label="Stop command"]')]
      .filter(button=>button.offsetParent!==null&&!button.disabled);
    const buttons=[...generationButtons,...commandButtons];
    if(buttons.length===1){
      buttons[0].click();
      return JSON.stringify({clicked:true,state:'clicked',composerId:composer.dataset.composerId,control:generationButtons.length?'stop_generation':'stop_command'});
    }
    const iconButtons=[...composer.querySelectorAll('.anysphere-icon-button')]
      .filter(button=>button.offsetParent!==null&&button.querySelector('.codicon-debug-stop,.codicon-stop'));
    const toolbarIcons=iconButtons.filter(button=>!button.closest('.composer-messages-container,.composer-react-transcript-root'));
    const iconPool=toolbarIcons.length?toolbarIcons:iconButtons;
    if(iconPool.length>=1){
      iconPool[iconPool.length-1].click();
      return JSON.stringify({clicked:true,state:'clicked',composerId:composer.dataset.composerId,control:'debug_stop_icon',count:iconPool.length});
    }
    return JSON.stringify({clicked:false,state:buttons.length?'ambiguous_stop_controls':'stop_control_missing',count:buttons.length,composerId:composer.dataset.composerId});
  })()`;
}
// "New Agent" 新对话钮中心坐标。新版 Cursor Agents 只有可见文本，旧版主要依赖 aria-label。
const EXPR_FIND_NEWAGENT = `(function(){const b=[...document.querySelectorAll('button,[role=button],a.action-label,.codicon')].find(e=>{if(e.offsetParent===null||e.closest('.glass-sidebar-agent-menu-btn'))return false;const s=(e.getAttribute('aria-label')||'')+' '+(e.getAttribute('title')||'')+' '+(e.innerText||'');return /(?:^|\\s)New (?:Agent|Chat)(?:\\s|$)/i.test(s);});if(!b)return '';const r=b.getBoundingClientRect();return JSON.stringify({x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)});})()`;

const MODEL_PICKER_VISIBLE_BODY = `
  ${INPUT_PICKER_BODY}
  const visible=(node)=>!!(node&&(node.offsetParent!==null||(node.getClientRects&&node.getClientRects().length>0)));
  const inputs=inputCandidates();
  const ownerSelector='.composer-bar[data-composer-id],.composer-bar,.ui-prompt-input-root,.agent-prompt-input-root,.ui-prompt-input';
  const composer=inputs.length===1?inputs[0].closest(ownerSelector):null;
  const triggerSelector='.ui-model-picker__trigger,.vscode-model-picker__trigger';
  const candidates=composer?[...composer.querySelectorAll(triggerSelector)]
    .filter(node=>visible(node)&&node.closest(ownerSelector)===composer):[];
  const trigger=candidates.length===1?candidates[0]:null;
  const shell=inputs.length===1?inputs[0].closest('[data-agent-panel-conversation-shell][data-glass-agent-id]'):null;
  const owner=trigger?{triggerId:trigger.getAttribute('id'),composerId:composer.getAttribute('data-composer-id'),agentId:shell&&shell.getAttribute('data-glass-agent-id')}:null;
`;

const EXPR_MODEL_PICKER_TRIGGER = `(function(){
  ${MODEL_PICKER_VISIBLE_BODY}
  if(!trigger)return JSON.stringify({found:false,state:inputs.length!==1?'input_ambiguous':!composer?'composer_missing':candidates.length>1?'trigger_ambiguous':'trigger_missing',inputCount:inputs.length,triggerCount:candidates.length});
  const rect=trigger.getBoundingClientRect();
  const text=String(trigger.querySelector('.ui-model-picker__trigger-text,.vscode-model-picker__trigger-text')?.innerText||trigger.innerText||'').replace(/\\s+/g,' ').trim();
  const detail=String(trigger.querySelector('.ui-model-picker__trigger-variant-suffix,.vscode-model-picker__trigger-variant-suffix')?.innerText||'').replace(/\\s+/g,' ').trim();
  const x=Math.round(rect.x+rect.width/2),y=Math.round(rect.y+rect.height/2);
  let state='ready',occluder=null;
  if(trigger.disabled||trigger.getAttribute('aria-disabled')==='true'||trigger.closest('[inert]')||getComputedStyle(trigger).pointerEvents==='none')state='trigger_disabled';
  else if(!Number.isFinite(x)||!Number.isFinite(y)||rect.width<=0||rect.height<=0||x<0||y<0||x>=innerWidth||y>=innerHeight)state='trigger_offscreen';
  else {
    const hit=document.elementFromPoint(x,y);
    if(!hit||hit!==trigger&&!trigger.contains(hit)){
      state='trigger_occluded';
      const menu=hit&&hit.closest('[data-component="menu-popup"]');
      // A transient Cursor menu can consume/block a click on the composer.
      // Never dismiss dialogs, arbitrary overlays, or offscreen controls.
      if(menu&&!hit.closest('[role="dialog"],[aria-modal="true"]'))occluder={kind:'menu',id:menu.getAttribute('id')||null};
    }
  }
  return JSON.stringify({found:true,state,interactive:state==='ready',expanded:trigger.getAttribute('aria-expanded'),occluder,text,detail,x,y,...owner});
})()`;

function exprActivateClosedModelPicker(expected) {
  return `(function(){
    const expected=${JSON.stringify(expected)};
    const current=JSON.parse(${EXPR_MODEL_PICKER_TRIGGER});
    if(!current.found||current.interactive!==true||current.expanded!=='false')return JSON.stringify({clicked:false,state:'trigger_not_closed_and_interactive'});
    if(!current.triggerId||['triggerId','composerId','agentId','x','y'].some(key=>(current[key]??null)!==(expected[key]??null)))return JSON.stringify({clicked:false,state:'trigger_changed'});
    ${MODEL_PICKER_VISIBLE_BODY}
    if(!trigger||trigger.getAttribute('id')!==current.triggerId)return JSON.stringify({clicked:false,state:'trigger_changed'});
    // Use the same button's normal click handler after a native click failed
    // to expand it. The closed-state and hit checks occur in this same turn.
    trigger.click();
    return JSON.stringify({clicked:true,state:'closed_trigger_activated',owner});
  })()`;
}

function classifyModelPickerRowKind(text, hasItemName, menuTestId, submenuTestId, ariaHaspopup, hasParamCheck, inSubmenu) {
  const menu = String(menuTestId || '').toLowerCase();
  const submenu = String(submenuTestId || '').toLowerCase();
  const haystack = menu + ' ' + submenu;
  if (hasItemName) return 'model';
  if (/^model(?:\s|$)/i.test(String(text || '')) && ariaHaspopup === 'menu') return 'model_control';
  if (/^effort(?:\s|$)/i.test(String(text || '')) && ariaHaspopup === 'menu') return 'effort_control';
  if (haystack.includes('parameter-submenu') || hasParamCheck) return 'parameter';
  if (/^add models$/i.test(String(text || '').trim())) return 'control';
  if (haystack.includes('model-list') || haystack.includes('model-picker-menu') || haystack.includes('model-selection')) return 'model';
  if (inSubmenu) return 'parameter';
  return 'control';
}

const EXPR_MODEL_PICKER_ROWS = `(function(){
  ${MODEL_PICKER_VISIBLE_BODY}
  ${classifyModelPickerRowKind.toString()}
  const visibleMenus=[...document.querySelectorAll('[data-testid="model-picker-menu"],[data-testid="selected-auto-menu"],[data-testid*="model-parameters"],[data-testid*="parameter-submenu"],[data-component="menu-popup"][data-submenu]')].filter(visible);
  const menus=[];
  if(trigger){
    // Modern menus are portalled. Follow the exact trigger's accessibility
    // links, including submenu triggers, instead of adopting another picker.
    const ids=new Set(),controls=new Set();
    const link=node=>{
      const id=node.getAttribute('id');if(id)ids.add(id);
      for(const id of String(node.getAttribute('aria-controls')||'').split(/\\s+/).filter(Boolean))controls.add(id);
    };
    link(trigger);
    for(let pass=0;pass<visibleMenus.length;pass++){
      let changed=false;
      for(const menu of visibleMenus){
        if(menus.includes(menu))continue;
        const id=menu.getAttribute('id'),labelledBy=String(menu.getAttribute('aria-labelledby')||'').split(/\\s+/).filter(Boolean);
        if(!(id&&controls.has(id))&&!labelledBy.some(id=>ids.has(id)))continue;
        menus.push(menu);link(menu);
        for(const node of menu.querySelectorAll('[id],[aria-controls]'))link(node);
        changed=true;
      }
      if(!changed)break;
    }
    if(!ids.size&&!controls.size&&visibleMenus.length===1
      &&[...document.querySelectorAll(triggerSelector)].filter(visible).length===1)menus.push(visibleMenus[0]);
  }
  const rows=[];
  const seen=new Set();
  for(const menu of menus){
    for(const row of menu.querySelectorAll('[data-component="menu-row"],[data-component="menu-submenu-trigger"],[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"]')){
      if(!visible(row)||seen.has(row))continue;
      seen.add(row);
      const rect=row.getBoundingClientRect();
      const itemName=row.querySelector('[data-model-picker-item-name]');
      const text=String(itemName&&(itemName.innerText||itemName.textContent)||row.innerText||row.textContent||'').replace(/\\s+/g,' ').trim();
      if(!text)continue;
      const menuTestId=String(menu.getAttribute('data-testid')||'');
      const submenuRoot=row.closest('[data-submenu],[data-testid*="parameter-submenu"],[data-testid*="model-list"]');
      const submenuTestId=String((submenuRoot&&submenuRoot.getAttribute('data-testid'))||'');
      const kind=row.getAttribute('data-testid')==='auto-mode-toggle'?'auto_control':classifyModelPickerRowKind(
        text,
        !!itemName||!!row.querySelector('.ui-model-picker__item-content-name,.vscode-model-picker__item-content-name'),
        menuTestId,
        submenuTestId,
        row.getAttribute('aria-haspopup'),
        !!row.querySelector('.ui-model-picker__param-check,.vscode-model-picker__param-check'),
        !!row.closest('[data-submenu]')
      );
      const edits=[...(row.querySelectorAll?.('button[data-testid="parameter-edit-btn"]')||[])]
        .filter(edit=>!edit.disabled&&edit.getAttribute('aria-disabled')!=='true'&&!['','true'].includes(edit.getAttribute('data-disabled')));
      const edit=edits.length===1?edits[0]:null;
      let parameterEdit=null;
      if(edit&&visible(edit)&&getComputedStyle(edit).pointerEvents!=='none'){
        const point=edit.getBoundingClientRect();
        if(point.width>0&&point.height>0)parameterEdit={x:Math.round(point.x+point.width/2),y:Math.round(point.y+point.height/2)};
      }
      const check=row.querySelector('[data-component="menu-item-right"] [data-icon-name="check"]');
      const ownCheck=!!check&&check.closest('[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"]')===row;
      rows.push({
        text,
        kind,
        ...(kind==='auto_control'?{menuId:menu.getAttribute('id')||null,autoMode:row.getAttribute('aria-checked')==='true'?true:row.getAttribute('aria-checked')==='false'?false:null}:{}),
        modelId:itemName&&itemName.getAttribute('data-model-picker-item-name')||null,
        hasParameterEdit:!!edit,
        parameterEdit,
        selected:row.getAttribute('data-selected')==='true'||row.getAttribute('aria-checked')==='true'||ownCheck||!!row.querySelector('.ui-model-picker__item-check,.ui-model-picker__param-check'),
        disabled:row.getAttribute('data-disabled')==='true'||row.getAttribute('aria-disabled')==='true',
        pointerEvents:getComputedStyle(row).pointerEvents,
        hasSubmenu:row.getAttribute('aria-haspopup')==='menu',
        submenu:!!row.closest('[data-submenu]'),
        x:Math.round(rect.x+rect.width/2),
        y:Math.round(rect.y+rect.height/2),
      });
    }
  }
  return JSON.stringify({open:menus.length>0,rows,owner});
})()`;

function modelPickerOwnerKey(owner) {
  return owner && JSON.stringify([owner.triggerId || null, owner.composerId || null, owner.agentId || null]);
}

function readCommittedModelTriggerConfig(trigger, composer, legacy, owner) {
  const source = legacy ? 'legacy_composer_model_trigger' : 'agents_composer_model_trigger';
  const fail = state => ({ found: false, state: (legacy ? 'legacy_model_' : 'model_trigger_') + state, source });
  const keys = Object.keys(trigger).filter(key => key.startsWith('__reactFiber$'));
  if (keys.length !== 1) return fail('tree_unconfirmed');
  const levels = [], visited = new Set();
  let root = null, currentRoot = null;
  for (let fiber = trigger[keys[0]]; fiber; fiber = fiber.return) {
    if (levels.length >= 256 || visited.has(fiber)) return fail('tree_unconfirmed');
    const alternate = fiber.alternate || null;
    if (alternate && (alternate === fiber || alternate.alternate !== fiber || visited.has(alternate))) return fail('tree_unconfirmed');
    visited.add(fiber); if (alternate) visited.add(alternate);
    const pair = alternate ? [fiber, alternate] : [fiber];
    levels.push(pair);
    const state = fiber.stateNode;
    if (state && state.current) {
      if (fiber.tag !== 3 || fiber.return || !pair.includes(state.current)
        || alternate && (alternate.tag !== 3 || alternate.stateNode !== state)) return fail('tree_unconfirmed');
      root = state; currentRoot = state.current; break;
    }
  }
  if (!root) return fail('tree_unconfirmed');
  const currentPath = [currentRoot], currentVisited = new Set(currentPath);
  let parent = currentRoot, nodeBudget = 2048;
  for (let depth = levels.length - 2; depth >= 0; depth--) {
    const candidates = [], siblings = new Set();
    for (let child = parent.child; child; child = child.sibling) {
      if (--nodeBudget < 0 || siblings.has(child)) return fail('tree_unconfirmed');
      siblings.add(child);
      if (levels[depth].includes(child)) candidates.push(child);
    }
    if (candidates.length !== 1 || currentVisited.has(candidates[0])) return fail('tree_unconfirmed');
    parent = candidates[0]; currentVisited.add(parent); currentPath.push(parent);
  }
  if (parent.stateNode !== trigger || !legacy && !currentPath.some(node => node.stateNode === composer)) return fail('tree_unconfirmed');
  const snapshots = new Set(), agentIds = new Set();
  const addAgentId = value => {
    const id = value && typeof value === 'object' && 'value' in value ? value.value : value;
    if (typeof id === 'string' && id.trim()) agentIds.add(id.trim().replace(/^local:/, ''));
  };
  for (const fiber of currentPath) {
    const props = fiber.memoizedProps;
    if (!props || typeof props !== 'object') continue;
    addAgentId(props.selectedAgent && props.selectedAgent.reference && props.selectedAgent.reference.header && props.selectedAgent.reference.header.id);
    if (!Object.prototype.hasOwnProperty.call(props, 'initialSelections')
      && !Object.prototype.hasOwnProperty.call(props, 'initialAutoMode')) continue;
    if (!Object.prototype.hasOwnProperty.call(props, 'initialSelections') || !Object.prototype.hasOwnProperty.call(props, 'initialAutoMode')
      || !Array.isArray(props.initialSelections) || typeof props.initialAutoMode !== 'boolean') return fail('schema_unconfirmed');
    if (props.initialAutoMode) return fail('auto');
    if (props.initialSelections.length !== 1) return fail('selection_ambiguous');
    const selected = props.initialSelections[0];
    if (!selected || typeof selected.modelId !== 'string' || !selected.modelId.trim()
      || selected.modelId !== selected.modelId.trim() || selected.count !== 1 || !Array.isArray(selected.parameters)) return fail('schema_unconfirmed');
    if (['auto', 'default'].includes(selected.modelId.toLowerCase())) return fail('auto');
    const parameters = [];
    for (const parameter of selected.parameters) {
      if (!parameter || typeof parameter.id !== 'string' || !parameter.id.trim() || parameter.id !== parameter.id.trim()
        || typeof parameter.value !== 'string' || !parameter.value.length || parameters.some(entry => entry[0] === parameter.id)) return fail('schema_unconfirmed');
      parameters.push([parameter.id, parameter.value]);
    }
    parameters.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    snapshots.add(JSON.stringify({ modelName: selected.modelId, selectedModels: [{ modelId: selected.modelId, parameters: Object.fromEntries(parameters) }] }));
  }
  if (!snapshots.size) return fail('schema_unconfirmed');
  if (snapshots.size !== 1) return fail('config_ambiguous');
  if (agentIds.size > 1 || !legacy && agentIds.size !== 1) return fail('agent_ambiguous');
  const ownerAgentId = owner && typeof owner.agentId === 'string' ? owner.agentId.replace(/^local:/, '') : null;
  if (ownerAgentId && agentIds.size && !agentIds.has(ownerAgentId)) return fail('agent_ambiguous');
  const snapshot = JSON.parse([...snapshots][0]);
  if (root.current !== currentRoot) return fail('tree_unconfirmed');
  return { found: true, verified: true, ...snapshot, source, agentId: [...agentIds][0] || ownerAgentId || null, owner };
}

const EXPR_SELECTED_AGENT_MODEL_CONFIG = `(function(){
  ${MODEL_PICKER_VISIBLE_BODY}
  if(inputs.length!==1)return JSON.stringify({found:false,state:'input_ambiguous',inputCount:inputs.length});
  const input=inputs[0],legacyComposer=input.closest('.composer-bar[data-composer-id]');
  let scope=composer,selectedTrigger=trigger,selectedOwner=owner;
  if(legacyComposer){
    scope=legacyComposer;
    const fail=state=>JSON.stringify({found:false,state,source:'legacy_composer_model_trigger'});
    if(input.closest('.composer-bar')!==scope||scope.parentElement&&scope.parentElement.closest('.composer-bar')
      ||scope.querySelectorAll('.composer-bar').length)return fail('legacy_composer_ambiguous');
    const id=scope.getAttribute('data-composer-id');
    const owners=[...document.querySelectorAll('.composer-bar[data-composer-id]')].filter(node=>node.getAttribute('data-composer-id')===id);
    if(typeof id!=='string'||!id.trim()||owners.length!==1||owners[0]!==scope)return fail('legacy_composer_ambiguous');
    const choices=[...scope.querySelectorAll('.vscode-model-picker__trigger')];
    if(choices.length!==1||!choices[0].classList.contains('vscode-model-picker__trigger')
      ||choices[0].closest('.composer-bar')!==scope)return fail('legacy_model_trigger_ambiguous');
    selectedTrigger=choices[0];
    selectedOwner={triggerId:selectedTrigger.getAttribute('id'),composerId:id,agentId:scope.getAttribute('data-agent-id')};
  }else if(!scope||!selectedTrigger){
    return JSON.stringify({found:false,state:!scope?'composer_missing':'model_trigger_ambiguous'});
  }
  ${readCommittedModelTriggerConfig.toString()}
  return JSON.stringify(readCommittedModelTriggerConfig(selectedTrigger,scope,!!legacyComposer,selectedOwner));
})()`;

function normalizeModelPickerText(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/extra[\s_-]*high/g, 'xhigh')
    .replace(/[^a-z0-9]+/g, '');
}

function normalizeModelPickerModelText(value) {
  const normalized = normalizeModelPickerText(value);
  return normalized.startsWith('cursor') && normalized.length > 'cursor'.length
    ? normalized.slice('cursor'.length)
    : normalized;
}

function isCursorEffortOptionText(text) {
  return CURSOR_MODEL_EFFORTS.includes(normalizeModelPickerText(text));
}

function modelPickerAvailableIsDecisive(kind, available) {
  if (!Array.isArray(available) || available.length === 0) return false;
  if (kind !== 'parameter') return true;
  return available.some((text) => isCursorEffortOptionText(text));
}

function selectModelPickerRow(rows, requested, kind = 'model') {
  const normalize = kind === 'parameter' ? normalizeModelPickerText : normalizeModelPickerModelText;
  const wanted = normalize(requested);
  if (!wanted) return null;
  const candidates = (Array.isArray(rows) ? rows : [])
    .filter((row) => row && row.disabled !== true && (kind === 'any' || row.kind === kind))
    .map((row) => {
      const normalized = normalize(row.text);
      let score = normalized === wanted ? 1000 : 0;
      if (kind !== 'parameter') {
        if (!score && normalized.startsWith(wanted)) score = 800;
        if (!score && wanted.startsWith(normalized)) score = 700;
        if (!score && normalized.includes(wanted)) score = 600;
      }
      return { row, score, distance: Math.abs(normalized.length - wanted.length) };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.distance - b.distance);
  if (candidates.length === 0) return null;
  if (candidates.length > 1
      && candidates[0].score === candidates[1].score
      && candidates[0].distance === candidates[1].distance) return null;
  return candidates[0].row;
}

function createModelSelectionError(message, failureClass, retryable, diagnostic = {}) {
  const error = new Error(message);
  error.code = `CURSOR_MODEL_${String(failureClass || 'PROBE_ERROR').toUpperCase()}`;
  error.modelSelectionFailure = { failureClass, retryable, ...diagnostic };
  return error;
}

// Agents Window groups histories by repository identity, not local directory.
// Only a registered workspace's file URI identifies the requested checkout.
// Historical Agent environments and remote aliases are diagnostics, never a
// substitute for a registered creation target (observed in Cursor 3.19.13).
const WORKSPACE_SECTION_BODY = String.raw`
  const workspaceScalar=value=>value&&typeof value==='object'&&'value' in value?value.value:value;
  const normalizeWorkspacePath=value=>{
    let path=String(value||'').replace(/\\/g,'/').replace(/^\/([a-z]:\/)/i,'$1').replace(/\/+$/,'');
    return /^[a-z]:\//i.test(path)||path.startsWith('//')?path.toLowerCase():path;
  };
  const localWorkspacePath=identifier=>{
    const uri=identifier&&(identifier.uri||identifier.configPath);
    if(!uri||uri.scheme!=='file'||uri.authority)return '';
    return normalizeWorkspacePath(uri.fsPath||uri.path);
  };
  const inputAgentHeaders=input=>{
    const headers=new Set();
    for(let node=input,n=0;node&&n<12;n++,node=node.parentElement){
      const key=Object.keys(node).find(key=>key.startsWith('__reactFiber$'));
      for(let f=key&&node[key],i=0;f&&i<36;i++,f=f.return){
        const selected=f.memoizedProps&&f.memoizedProps.selectedAgent;
        const header=selected&&selected.reference&&selected.reference.header;
        if(header)headers.add(header);
      }
    }
    return [...headers];
  };
  const headText=(el)=>String(el&&(el.innerText||el.textContent)||'').trim();
  const isNewAgentButton=(node)=>{
    if(!node)return false;
    const aria=String(node.getAttribute&&node.getAttribute('aria-label')||'').trim();
    const text=String(node.innerText||'').trim().split('\n')[0].trim();
    return /^New Agent$/i.test(aria)||/^New Agent$/i.test(text);
  };
  const findNewAgent=(root)=>[...(root&&root.querySelectorAll?root.querySelectorAll('button,[role=button]'):[])].find(isNewAgentButton)||null;
  const collectWorkspaceSections=()=>{
    const sections=[];
    const heads=new Set(document.querySelectorAll('.ui-sidebar-section-head'));
    for(const section of document.querySelectorAll('section.glass-sidebar-workspace-section-root')){
      const head=section.querySelector('.ui-sidebar-section-head');
      if(head)heads.add(head);
    }
    for(const headEl of heads){
      const name=headText(headEl);
      if(!name)continue;
      let metadata=null;
      const key=Object.keys(headEl).find(key=>key.startsWith('__reactFiber$'));
      for(let f=key&&headEl[key],i=0;f&&i<36;i++,f=f.return){
        const p=f.memoizedProps;
        if(p&&p.section&&Array.isArray(p.section.projects)){metadata=p.section;break;}
      }
      let scope=headEl;
      let chosen=null;
      for(let i=0;scope&&i<16;i++,scope=scope.parentElement){
        const nested=[...scope.querySelectorAll('.ui-sidebar-section-head')];
        const button=findNewAgent(scope);
        if(button&&nested.length===1&&nested[0]===headEl){
          chosen={node:scope,button};
          break;
        }
      }
      const source=metadata&&(metadata.newAgentTargetSource||metadata);
      sections.push({head:name,metadata,source,button:chosen&&chosen.button});
    }
    return sections;
  };
  const moltenSidebarProps=()=>{
    const scan=el=>{
      const key=Object.keys(el).find(k=>k.startsWith('__reactFiber$'));
      if(!key)return null;
      let f=el[key];
      for(let i=0;f&&i<80;i++,f=f.return){
        const p=f.memoizedProps;
        if(p&&Array.isArray(p.sections)&&'activeId' in p)return p;
      }
      return null;
    };
    for(const el of document.querySelectorAll('[data-sidebar-root],[data-sidebar-section],[data-sidebar-item-key]')){
      const found=scan(el);if(found)return found;
    }
    for(const el of document.querySelectorAll('*')){
      const found=scan(el);if(found)return found;
    }
    return null;
  };
  const inspectWorkspaceMolten=(wanted,molten)=>{
    const sections=(molten.sections||[]).map(section=>{
      const rawPath=(section.folder&&section.folder.path)||(typeof section.workspace==='string'?section.workspace:'');
      const path=normalizeWorkspacePath(rawPath);
      const dom=[...document.querySelectorAll('[data-sidebar-section]')].find(el=>el.getAttribute('data-sidebar-section')===section.id)||null;
      let button=null;
      if(dom){
        button=[...dom.querySelectorAll('button,[role=button]')].find(b=>{
          if(b.getAttribute('data-section-toggle')!==null)return false;
          const aria=String(b.getAttribute('aria-label')||'').trim();
          const text=String(b.innerText||'').trim().split('\n')[0].trim();
          return /新建智能体|New (?:Agent|Chat)/i.test(aria)||/新建智能体|New (?:Agent|Chat)/i.test(text);
        })||null;
      }
      return {head:String(section.label||''),id:String(section.id||''),path,metadata:section,button};
    });
    const available=sections.map(s=>({title:s.head,sectionId:s.id||null,projects:[{type:'workspace',workspaceId:s.id||null,path:s.path||null,remoteAuthority:null,repoUrls:[]}]}));
    const fail=state=>({ok:false,state,wanted,available,
      nextStep:'In Cursor Agents Window, add or open the exact local folder '+wanted+'. Ensure it has one registered local workspace creation target, then run cursor_init with that same path.'});
    const matches=sections.filter(s=>s.path===wanted);
    if(!matches.length)return {diagnostic:fail(sections.length?'workspace_registration_required':'workspace_identity_unavailable')};
    if(matches.length!==1)return {diagnostic:fail('workspace_ambiguous')};
    const section=matches[0];
    if(!section.button)return {diagnostic:fail('workspace_new_agent_unavailable')};
    const source={projects:[{type:'workspace',workspaceIdentifier:{id:section.id},remoteAuthority:null,repoUrls:[]}]};
    return {section:Object.assign({},section,{source}),diagnostic:{ok:true,state:'workspace_ready',workspace:wanted,workspaceId:section.id,sectionId:section.id,environment:'local',identitySource:'molten_sidebar_section',workspaceSelectionRequired:false,repoUrls:[]}};
  };
  const inspectWorkspace=projectPath=>{
    const wanted=normalizeWorkspacePath(projectPath);
    const molten=moltenSidebarProps();
    if(molten)return inspectWorkspaceMolten(wanted,molten);
    const sections=collectWorkspaceSections();
    const available=sections.map(s=>({
      title:s.head,sectionId:s.metadata&&s.metadata.id||null,
      projects:(s.source&&s.source.projects||[]).map(p=>({
        type:p.type,workspaceId:p.workspaceIdentifier&&p.workspaceIdentifier.id||null,
        path:localWorkspacePath(p.workspaceIdentifier)||null,remoteAuthority:p.remoteAuthority||null,
        repoUrls:Array.isArray(p.repoUrls)?p.repoUrls:[]
      }))
    }));
    const matches=[];
    for(const section of sections){
      for(const project of section.source&&section.source.projects||[]){
        if(project.type==='workspace'&&localWorkspacePath(project.workspaceIdentifier)===wanted){
          matches.push({section,project});
        }
      }
    }
    const fail=state=>({ok:false,state,wanted,available,
      nextStep:'In Cursor Agents Window, add or open the exact local folder (or .code-workspace file) '+projectPath+'. Ensure it has one registered local workspace creation target, then run cursor_init with that same path. Repository titles and historical Agents cannot establish the target.'});
    if(!matches.length)return {diagnostic:fail(sections.some(s=>s.metadata)?'workspace_registration_required':'workspace_identity_unavailable')};
    if(matches.length!==1)return {diagnostic:fail('workspace_ambiguous')};
    const {section,project}=matches[0];
    if(project.remoteAuthority||!project.workspaceIdentifier.id)return {diagnostic:fail('workspace_environment_unverified')};
    if(!section.button)return {diagnostic:fail('workspace_new_agent_unavailable')};
    return {section,diagnostic:{ok:true,state:'workspace_ready',workspace:wanted,
      workspaceId:project.workspaceIdentifier.id,sectionId:section.metadata.id,
      environment:'local',identitySource:'registered_workspace_file_uri',
      workspaceSelectionRequired:section.source.projects.length!==1,
      repoUrls:Array.isArray(project.repoUrls)?project.repoUrls:[]}};
  };
`;

function exprCreateAgentForWorkspace(projectPath) {
  return `(function(){
    ${WORKSPACE_SECTION_BODY}
    ${INPUT_PICKER_BODY}
    const result=inspectWorkspace(${JSON.stringify(String(projectPath || ''))});
    if(!result.diagnostic.ok)return JSON.stringify(result.diagnostic);
    const moltenPrev=moltenSidebarProps();
    const previousAgentIds=moltenPrev?[...new Set((moltenPrev.sections||[]).flatMap(section=>(section.agents||[]).map(agent=>String(workspaceScalar(agent&&agent.sessionId)||'')||String(workspaceScalar(agent&&agent.id)||''))).filter(Boolean))]:[...new Set(inputCandidates().flatMap(inputAgentHeaders)
      .map(header=>String(workspaceScalar(header.id)||'')).filter(Boolean))];
    result.section.button.click();
    return JSON.stringify({...result.diagnostic,state:'workspace_agent_creation_requested',previousAgentIds});
  })()`;
}

function matchSelectedAgentModelConfig(snapshot, requestedModel, requestedEffort) {
  if (!snapshot || snapshot.found !== true) return null;
  const requested = normalizeModelPickerModelText(requestedModel);
  if (!requested || ['auto', 'default'].includes(requested) || snapshot.autoMode !== undefined && snapshot.autoMode !== false) return null;
  const entries = snapshot.selectedModels;
  if (!Array.isArray(entries) || entries.length !== 1) return null;
  const match = entries[0];
  if (!match || typeof match.modelId !== 'string' || match.count !== undefined && match.count !== 1) return null;
  const candidate = normalizeModelPickerModelText(match.modelId);
  const named = normalizeModelPickerModelText(snapshot.modelName);
  if (candidate !== requested || named && named !== candidate) return null;
  const parameters = match.parameters || {};
  if (typeof parameters !== 'object' || Array.isArray(parameters)) return null;
  const reasoning = normalizeCursorModelEffort(parameters.reasoning_effort, '');
  const legacy = normalizeCursorModelEffort(parameters.effort, '');
  if (parameters.reasoning_effort !== undefined && !reasoning || parameters.effort !== undefined && !legacy
    || reasoning && legacy && reasoning !== legacy) return null;
  const effort = reasoning || legacy;
  if (requestedEffort && effort !== requestedEffort) return null;
  return { modelId: match.modelId, effort: effort || null };
}

function modelConfigMatchesJob(snapshot, job) {
  const rawId = value => typeof value === 'string' ? value.replace(/^local:/, '') : null;
  const expectedIds = new Set([job && job.agentId, job && job.provisionalAgentId,
    job && job.workspaceBinding && job.workspaceBinding.agentId,
    job && job.workspaceBindingChecks && job.workspaceBindingChecks.after_create && job.workspaceBindingChecks.after_create.agentId]
    .map(rawId).filter(Boolean));
  if (expectedIds.size > 1) return false;
  const expected = [...expectedIds][0] || null;
  const observed = rawId(snapshot.agentId || snapshot.owner && snapshot.owner.agentId);
  const composerId = rawId(snapshot.owner && snapshot.owner.composerId);
  if (expected && observed !== expected
    && !(snapshot.source === 'legacy_composer_model_trigger' && composerId === expected)) return false;
  if (job && job.composerId && composerId !== rawId(job.composerId)) return false;
  return true;
}

// Cursor 3.21 groups multiple local workspaces for the same repository under
// one sidebar section. The section-level New Agent action starts a draft using
// one default project; select the exact registered file URI before any prompt
// is filled or submitted.
function exprSelectAgentWorkspace(projectPath, options = {}) {
  return String.raw`(async function(){
    const path=${JSON.stringify(String(projectPath || ''))};
    const expectedWorkspaceId=${JSON.stringify(options.workspaceId || null)};
    const normalize=value=>{
      const path=String(value||'').trim().replace(/\\/g,'/').replace(/^\/([a-z]:\/)/i,'$1').replace(/\/+$/,'');
      return /^[a-z]:\//i.test(path)||path.startsWith('//')?path.toLowerCase():path;
    };
    const wanted=normalize(path);
    const visible=node=>!!(node&&(node.offsetParent!==null||(node.getClientRects&&node.getClientRects().length>0)));
    const pathTriggers=()=>[...document.querySelectorAll('button.ui-select-trigger,button[aria-haspopup="menu"]')]
      .filter(visible).filter(node=>/^(?:[a-z]:\/|\/)/i.test(normalize(node.innerText||node.textContent)));
    const triggers=pathTriggers();
    const fail=(state,extra={})=>JSON.stringify({ok:false,state,wanted,...extra,
      nextStep:'Select the exact local workspace '+path+' in the new Agent project picker before retrying.'});
    if(triggers.length!==1)return fail(triggers.length?'workspace_project_selector_ambiguous':'workspace_project_selector_unavailable',{triggerCount:triggers.length});
    const trigger=triggers[0];
    if(trigger.getAttribute?.('aria-expanded')!=='true')trigger.click();
    const readPopups=()=>[...document.querySelectorAll('[data-component="menu-popup"],[data-component="search-menu-popup"],[role="menu"],[role="dialog"],[role="listbox"]')].filter(visible)
      .filter(menu=>menu.getAttribute('aria-label')==='Select a project'||menu.querySelector('[aria-label="Select a project"]'));
    const readMenus=()=>[...new Set(readPopups()
      .map(menu=>{
        const nested=menu.querySelector('[role="menu"][aria-label="Select a project"],[role="listbox"][aria-label="Select a project"]');
        return visible(nested)?nested:menu.getAttribute('aria-label')==='Select a project'||menu.querySelector('[aria-label="Select a project"]')?menu:null;
      }).filter(visible))];
    const waitFor=async read=>{
      for(let attempt=0;attempt<20;attempt++){
        const result=read();
        if(result.length)return result;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      return read();
    };
    let menus=await waitFor(readMenus);
    if(!menus.length)return fail('workspace_project_menu_unavailable',{available:[],menuCount:0});
    if(menus.length!==1)return fail('workspace_project_option_ambiguous',{menuCount:menus.length});
    const modern=menus.some(menu=>/^search-menu-/.test(menu.getAttribute('data-component')||'')||['dialog','listbox'].includes(menu.getAttribute('role')));
    const rowWorkspace=row=>{
      const key=Object.keys(row).find(key=>key.startsWith('__reactFiber$'));
      const levels=[];const visited=new Set();
      let root=null,currentRoot=null,hasProject=false,belowMenu=true;
      for(let fiber=key&&row[key];fiber;fiber=fiber.return){
        if(levels.length>=256||visited.has(fiber))return null;
        visited.add(fiber);
        const alternate=fiber.alternate||null;
        if(alternate&&(alternate===fiber||alternate.alternate!==fiber||visited.has(alternate)))return null;
        const pair=alternate?[fiber,alternate]:[fiber];
        levels.push(pair);
        if(pair.some(node=>node.stateNode===menus[0]))belowMenu=false;
        if(belowMenu&&pair.some(node=>node.memoizedProps&&Object.prototype.hasOwnProperty.call(node.memoizedProps,'project')))hasProject=true;
        const state=fiber.stateNode;
        if(state&&state.current){
          if(!pair.includes(state.current)||alternate&&alternate.stateNode!==state)return null;
          root=state;currentRoot=state.current;break;
        }
      }
      if(!hasProject)return modern?null:{path:normalize(row.innerText||row.textContent)};
      if(!root)return null;
      // DOM expandos can retain old fibers. Prove every edge against the
      // committed parent's child/sibling list before trusting project metadata.
      const currentPath=[currentRoot];const currentVisited=new Set(currentPath);
      let parent=currentRoot,nodeBudget=2048;
      for(let depth=levels.length-2;depth>=0;depth--){
        const candidates=[];const siblings=new Set();
        for(let child=parent.child;child;child=child.sibling){
          if(--nodeBudget<0||siblings.has(child))return null;
          siblings.add(child);
          if(levels[depth].includes(child))candidates.push(child);
        }
        if(candidates.length!==1||currentVisited.has(candidates[0]))return null;
        parent=candidates[0];currentVisited.add(parent);currentPath.push(parent);
      }
      if(parent.stateNode!==row)return null;
      const menuIndexes=currentPath.flatMap((node,index)=>node.stateNode===menus[0]?[index]:[]);
      if(menuIndexes.length!==1)return null;
      const projects=new Set();
      for(const fiber of currentPath.slice(menuIndexes[0]+1)){
        const props=fiber.memoizedProps;
        if(props&&Object.prototype.hasOwnProperty.call(props,'project'))projects.add(props.project);
      }
      if(!projects.size)return null;
      const identities=new Set();
      for(const project of projects){
        const identifier=project&&project.workspaceIdentifier;
        const uri=identifier&&(identifier.uri||identifier.configPath);
        if(!project||project.type&&project.type!=='workspace'||project.remoteAuthority||!identifier||identifier.remoteAuthority
          ||typeof identifier.id!=='string'||!identifier.id.trim()
          ||expectedWorkspaceId&&identifier.id!==expectedWorkspaceId||project.worktreePath&&!expectedWorkspaceId
          ||!uri||uri.scheme!=='file'||uri.authority||uri.remoteAuthority)return null;
        const paths=[uri.fsPath,uri._fsPath,uri.path].filter(value=>typeof value==='string'&&value.length).map(normalize);
        if(!paths.length||paths.some(path=>path!==paths[0]))return null;
        identities.add(JSON.stringify([identifier.id,paths[0]]));
      }
      if(identities.size!==1)return null;
      const [workspaceId,path]=JSON.parse([...identities][0]);
      return {path,workspaceId,root,currentRoot};
    };
    const readRows=()=>{
      menus=readMenus();
      if(menus.length!==1)return [];
      const rows=[];const seen=new Set();
      for(const menu of menus){
        for(const row of menu.querySelectorAll('[data-component="menu-row"][role="menuitem"],[role="option"]')){
          if(!visible(row)||seen.has(row))continue;
          seen.add(row);
          const identity=rowWorkspace(row);
          const text=String(row.innerText||row.textContent||'').trim();
          const disabled=row.getAttribute?.('aria-disabled')==='true'||['','true'].includes(row.getAttribute?.('data-disabled'));
          const matches=!disabled&&identity&&identity.path===wanted;
          rows.push({row,text,matches,identity});
        }
      }
      return rows;
    };
    let rows=readRows();
    // Cursor's searchable picker initially shows basename-only recents. Search
    // the full path to expose registered local workspaces outside that list.
    if(!rows.some(row=>row.matches)){
      const inputs=[...new Set(readPopups().flatMap(menu=>[...(menu.querySelectorAll?.('input[role="combobox"],input[aria-label="Search menu items"]')||[])]))].filter(visible);
      if(inputs.length===1){
        const input=inputs[0];
        const searchPath=modern&&/^(?:[a-z]:\/|\/\/)/i.test(wanted)?wanted.replace(/\//g,'\\'):path;
        const setter=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input),'value')?.set;
        if(setter){
          setter.call(input,searchPath);
          input.dispatchEvent(new Event('input',{bubbles:true}));
        }
      }
    }
    let matches=rows.filter(row=>row.matches);
    if(!matches.length)matches=await waitFor(()=>{rows=readRows();return rows.filter(row=>row.matches);});
    const available=rows.map(row=>row.text.replace(/\s+/g,' '));
    if(matches.length!==1)return fail(matches.length?'workspace_project_option_ambiguous':'workspace_project_option_unavailable',{available});
    const selected=matches[0];
    if(selected.identity.root&&selected.identity.root.current!==selected.identity.currentRoot)return fail('workspace_project_option_unavailable',{available});
    selected.row.click();
    await new Promise(resolve=>setTimeout(resolve,350));
    // Selecting the already-current project can leave Cursor's search dialog
    // open. Close only the exact project trigger, after its displayed path
    // confirms the requested target, so its backdrop cannot block the model.
    let expanded=pathTriggers().filter(node=>node.getAttribute?.('aria-expanded')==='true');
    if(expanded.length){
      if(expanded.length!==1||normalize(expanded[0].innerText||expanded[0].textContent)!==wanted)return fail('workspace_project_menu_did_not_close',{available});
      expanded[0].click();
      await new Promise(resolve=>setTimeout(resolve,100));
      expanded=pathTriggers().filter(node=>node.getAttribute?.('aria-expanded')==='true');
      if(expanded.length)return fail('workspace_project_menu_did_not_close',{available});
    }
    return JSON.stringify({ok:true,state:'workspace_project_selection_requested',workspace:wanted,
      workspaceId:selected.identity.workspaceId||null,identitySource:modern?'project_picker_file_uri':'project_picker_path_text',available});
  })()`;
}

function exprInspectWorkspaceRepository(projectPath) {
  return `(function(){
    ${WORKSPACE_SECTION_BODY}
    return JSON.stringify(inspectWorkspace(${JSON.stringify(String(projectPath || ''))}).diagnostic);
  })()`;
}

// Explicit cursor_init only: use the same project service as Open Workspace.
// Never use repository labels or a fabricated workspace identifier to register.
function exprRegisterAgentsWorkspace(projectPath, workspaceFile = false) {
  return `(async function(){
    ${WORKSPACE_SECTION_BODY}
    const path=${JSON.stringify(String(projectPath || ''))};
    const before=inspectWorkspace(path).diagnostic;
    if(before.state!=='workspace_registration_required')return JSON.stringify(before);
    const fail=(state,error)=>JSON.stringify({...before,state,error});
    const services=new Set();
    for(const node of document.querySelectorAll('button[aria-label="Open Workspace"],.ui-sidebar-section-head')){
      const key=Object.keys(node).find(k=>k.startsWith('__reactFiber$'));
      for(let f=key&&node[key],i=0;f&&i<48;i++,f=f.return){
        for(let d=f.dependencies&&f.dependencies.firstContext;d;d=d.next){
          const service=d.memoizedValue&&d.memoizedValue.workspace&&d.memoizedValue.workspace.instantiationService;
          if(service)services.add(service);
        }
      }
    }
    const candidates=new Map();
    for(const service of services){
      const entries=new Map();
      for(let s=service,i=0;s&&i<8;i++,s=s._parent){
        for(const [id,value] of s._services&&s._services._entries||[]){
          if(!entries.has(String(id)))entries.set(String(id),value);
        }
      }
      const projects=entries.get('glassWorkspacesService');
      const workspaces=entries.get('workspacesService');
      const URI=entries.get('environmentService')?.userHome?.constructor;
      if(typeof projects?.replaceWorkspaceProject==='function'&&typeof URI?.file==='function'
          &&typeof workspaces?.getSingleFolderWorkspaceIdentifier==='function'
          &&typeof workspaces?.getWorkspaceIdentifier==='function'
          &&typeof projects?.refresh==='function'){
        candidates.set(projects,{projects,workspaces,URI});
      }
    }
    if(candidates.size!==1)return fail('workspace_registration_unavailable','Expected one Cursor workspace registration service');
    try{
      const {projects,workspaces,URI}=[...candidates.values()][0];
      const uri=URI.file(path);
      const identifier=await workspaces[${JSON.stringify(workspaceFile ? 'getWorkspaceIdentifier' : 'getSingleFolderWorkspaceIdentifier')}](uri);
      if(!identifier?.id||localWorkspacePath(identifier)!==normalizeWorkspacePath(path)){
        return fail('workspace_registration_identity_mismatch','Cursor returned a different workspace identity');
      }
      const current=inspectWorkspace(path).diagnostic;
      if(current.state!=='workspace_registration_required')return JSON.stringify(current);
      // addProject can skip folders already represented by Agent history.
      // With no 'replaces', this public service method upserts only this exact ID.
      await projects.replaceWorkspaceProject({project:{type:'workspace',workspaceIdentifier:identifier}});
      await projects.refresh();
      return JSON.stringify({ok:false,state:'workspace_registration_requested',wanted:before.wanted,
        workspaceId:identifier.id,registrationSource:'cursor_glass_workspaces_service'});
    }catch(error){return fail('workspace_registration_failed',String(error.message||error));}
  })()`;
}

function exprInspectAgentWorkspace(projectPath, options = {}) {
  return `(function(){
    ${WORKSPACE_SECTION_BODY}
    ${INPUT_PICKER_BODY}
    const wanted=normalizeWorkspacePath(${JSON.stringify(String(projectPath || ''))});
    const options=${JSON.stringify(options)};
    const rawId=id=>String(id||'').replace(/^local:/,'');
    const excluded=new Set((options.excludedAgentIds||[]).map(rawId));
    const fail=(state,observed=null)=>({ok:false,state,wanted,observed,
      nextStep:'Inspect task sendState before retrying. Select the exact local workspace '+${JSON.stringify(String(projectPath || ''))}+' in Cursor and retry cursor_init when no task may still be running. The Agent must expose an existing local environment for that same path; do not substitute a repository alias, cloud target, or another worktree.'});
    const moltenAgentSidebar=moltenSidebarProps();
    if(moltenAgentSidebar){
      const moltenInputs=inputCandidates();
      const activeRaw=String(moltenAgentSidebar.activeId||'').replace(/^local:/,'');
      let activeSection=null;
      for(const section of (moltenAgentSidebar.sections||[])){
        for(const agent of (section.agents||[])){
          if(String(workspaceScalar(agent&&agent.sessionId)||'').replace(/^local:/,'')===activeRaw)activeSection=section;
        }
      }
      const observed={agentId:'local:'+activeRaw,targetType:'existing',workspaceId:activeSection?String(activeSection.id||''):null,
        path:activeSection?normalizeWorkspacePath((activeSection.folder&&activeSection.folder.path)||(typeof activeSection.workspace==='string'?activeSection.workspace:'')):null,
        targetPath:null,locationType:'local'};
      observed.targetPath=observed.path;
      if(moltenInputs.length!==1)return JSON.stringify(fail('agent_workspace_identity_unavailable',{inputCount:moltenInputs.length,identitySource:'molten_sidebar_active_agent'}));
      if(!activeRaw||!activeSection||excluded.has(activeRaw)||options.agentId&&activeRaw!==rawId(options.agentId)){
        return JSON.stringify(fail('agent_workspace_identity_unavailable',{inputCount:moltenInputs.length,headerCount:(moltenAgentSidebar.sections||[]).reduce((n,section)=>n+((section.agents||[]).length),0),candidateAgentIds:activeRaw?[activeRaw]:[],identitySource:'molten_sidebar_active_agent',expectedAgentId:options.agentId||null,excludedAgentIdsMatched:activeRaw&&excluded.has(activeRaw)?[activeRaw]:[]}));
      }
      if(options.requireInputFocus&&!(document.activeElement===moltenInputs[0]||moltenInputs[0].contains(document.activeElement)))return JSON.stringify(fail('agent_input_focus_mismatch',observed));
      if(!wanted||observed.path!==wanted)return JSON.stringify(fail('agent_workspace_mismatch',observed));
      return JSON.stringify(Object.assign({ok:true,state:'agent_workspace_verified',workspace:wanted,environment:'local',identitySource:'molten_sidebar_active_agent'},observed));
    }
    const inputs=inputCandidates();
    if(inputs.length!==1)return JSON.stringify(fail('agent_workspace_identity_unavailable',{inputCount:inputs.length}));
    const headers=inputAgentHeaders(inputs[0]);
    const ids=[...new Set(headers.map(header=>rawId(workspaceScalar(header.id))).filter(Boolean))];
    if(ids.length!==1||excluded.has(ids[0])||options.agentId&&ids[0]!==rawId(options.agentId)){
      return JSON.stringify(fail('agent_workspace_identity_unavailable',{
        inputCount:inputs.length,headerCount:headers.length,candidateAgentIds:ids,
        identitySource:'writable_input_react_ancestors',expectedAgentId:options.agentId||null,
        excludedAgentIdsMatched:ids.filter(id=>excluded.has(id))
      }));
    }
    const id=ids[0];
    if(options.requireInputFocus&&document.activeElement!==inputs[0])return JSON.stringify(fail('agent_input_focus_mismatch'));
    let observed;
    for(const header of headers){
      const target=workspaceScalar(header.targetEnvironment);
      const environment=workspaceScalar(header.environment);
      const location=workspaceScalar(header.location);
      observed={agentId:'local:'+id,targetType:target&&target.type||null,
        workspaceId:environment&&environment.id||null,path:localWorkspacePath(environment)||null,
        targetPath:localWorkspacePath(target&&target.environment)||null,locationType:location&&location.type||null};
      if(!wanted||!environment||!environment.id||!target||target.type!=='existing'
        ||environment.remoteAuthority||target.remoteAuthority||target.environment&&target.environment.remoteAuthority
        ||observed.path!==wanted||observed.targetPath!==wanted||target.environment.id!==environment.id
        ||location&&(location.type!=='local'&&location.type!=='worktree'
          ||localWorkspacePath(location.environment)!==wanted
          ||location.type==='worktree'&&normalizeWorkspacePath(location.worktreePath)!==wanted)){
        return JSON.stringify(fail('agent_workspace_mismatch',observed));
      }
    }
    return JSON.stringify({ok:true,state:'agent_workspace_verified',workspace:wanted,
      environment:'local',identitySource:'selected_agent_existing_file_uri',...observed});
  })()`;
}

const EXPR_HISTORY_OPEN = `(function(){return !![...document.querySelectorAll('.compact-agent-history-react-menu-label')].find(e=>e.offsetParent!==null);})()`;
const EXPR_FIND_HISTORY = `(function(){const b=[...document.querySelectorAll('button,[role=button],a.action-label,.codicon')].find(e=>{if(e.offsetParent===null)return false;const s=(e.getAttribute('aria-label')||'')+' '+(e.getAttribute('title')||'');return /Show Chat History|Chat History|Agent History/i.test(s);});if(!b)return '';const r=b.getBoundingClientRect();return JSON.stringify({x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)});})()`;

// 旧版 Agent History 提供 entries + onOpenEntry(id)；新版 Cursor Agents 的侧栏提供
// section.headers + onSelectAgent(header)。两套不稳定 React 内部接口只在此处归一化。
const REACT_ADAPTER_BODY = `
  const readScalar=value=>value&&typeof value==='object'&&'value' in value?value.value:value;
  const normalizeTimestamp=(value,index)=>{
    const raw=readScalar(value);
    let timestamp=raw instanceof Date?raw.getTime():Number(raw);
    if(!Number.isFinite(timestamp))timestamp=Date.parse(String(raw||''));
    return Number.isFinite(timestamp)?timestamp:index;
  };
  const normalizeLegacy=(e,index)=>({
    id:String(e&&e.id||''),label:String(e&&e.label||''),searchText:String(e&&e.searchText||''),
    timestamp:normalizeTimestamp(e&&e.timestamp,index),isSelected:!!(e&&e.isSelected),
    showSpinner:!!(e&&e.showSpinner),
    icon:String(typeof (e&&e.icon)==='string'?e.icon:(e&&e.icon&&((e.icon.id)||(e.icon.props&&e.icon.props.id)||(e.icon.type&&e.icon.type.id)))||''),
    durable:true
  });
  const normalizeV2=(header,selectedId,index,section)=>{
    const rawId=String(readScalar(header&&header.id)||'').replace(/^local:/,'');
    const status=String(readScalar(header&&header.status)||'').toLowerCase();
    const label=String(readScalar(header&&header.name)||readScalar(header&&header.subtitle)||'');
    const searchText=[label,readScalar(header&&header.subtitle),readScalar(header&&header.location),readScalar(header&&header.source)].filter(Boolean).join(' ');
    let icon=status;
    if(/in_progress|running|generating/.test(status))icon='loading';
    else if(status==='done'||status==='completed')icon='check-circled';
    else if(/needs_attention/.test(status))icon='needs-attention';
    else if(/failed|error/.test(status))icon='warning';
    else if(/cancel/.test(status))icon='circle-slash';
    return {
      id:rawId?'local:'+rawId:'',label,searchText,
      timestamp:normalizeTimestamp(readScalar(header&&header.lastUpdatedAt)||readScalar(header&&header.createdAt),index),
      isSelected:!!rawId&&(String(selectedId||'')===rawId||String(selectedId||'')==='local:'+rawId),
      showSpinner:/in_progress|running|generating/.test(status),icon:icon||'draft',
      workspaceId:String(readScalar(section&&section.id)||''),workspaceLabel:String(readScalar(section&&section.displayName)||''),
      durable:true
    };
  };
  const findLegacyAdapter=()=>{
    const label=[...document.querySelectorAll('.compact-agent-history-react-menu-label')].find(e=>e.offsetParent!==null);
    if(!label)return null;
    const nodes=[]; let n=label;
    for(let i=0;n&&i<18;i++,n=n.parentElement)nodes.push(n);
    for(const node of nodes){
      for(const key of Object.keys(node)){
        if(!key.startsWith('__reactFiber$')&&!key.startsWith('__reactProps$'))continue;
        const seed=node[key];
        let f=key.startsWith('__reactFiber$')?seed:{memoizedProps:seed,return:null};
        for(let j=0;f&&j<36;j++,f=f.return){
          for(const p of [f.memoizedProps,f.pendingProps,f.stateNode&&f.stateNode.props]){
            if(p&&Array.isArray(p.entries)&&typeof p.onOpenEntry==='function')return p;
          }
        }
      }
    }
    return null;
  };
  const findV2Props=()=>{
    const found=[]; const seen=new Set();
    let globalSelectAgent=null;
    let globalSelectedAgentId=null;
    let sectionIdByAgentId=null;
    const roots=new Set([
      ...document.querySelectorAll('.glass-sidebar-agent-list-container'),
      ...document.querySelectorAll('.ui-sidebar-section-head')
    ]);
    for(const root of roots){
      const nodes=[]; let n=root;
      for(let i=0;n&&i<24;i++,n=n.parentElement)nodes.push(n);
      for(const node of nodes){
        for(const key of Object.keys(node)){
          if(!key.startsWith('__reactFiber$')&&!key.startsWith('__reactProps$'))continue;
          const seed=node[key];
          let f=key.startsWith('__reactFiber$')?seed:{memoizedProps:seed,return:null};
          for(let j=0;f&&j<80;j++,f=f.return){
            for(const p of [f.memoizedProps,f.pendingProps,f.stateNode&&f.stateNode.props]){
              if(p&&typeof p.onSelectAgent==='function'&&!globalSelectAgent){
                globalSelectAgent=p.onSelectAgent;
                globalSelectedAgentId=p.selectedAgentId!==undefined?p.selectedAgentId:p.committedSelectedAgentId;
              }
              if(p&&p.sectionIdByAgentId&&!sectionIdByAgentId)sectionIdByAgentId=p.sectionIdByAgentId;
              const selectAgent=p&&(typeof p.onSelectAgent==='function'
                ?p.onSelectAgent
                :(p.rowHandlers&&typeof p.rowHandlers.onSelect==='function'?p.rowHandlers.onSelect:null));
              if(p&&p.section&&Array.isArray(p.section.headers)&&selectAgent&&!seen.has(p)){
                seen.add(p);found.push({
                  section:p.section,
                  selectedAgentId:p.selectedAgentId!==undefined?p.selectedAgentId:p.committedSelectedAgentId,
                  onSelectAgent:selectAgent
                });
              }
            }
          }
        }
      }
    }
    found.globalSelectAgent=globalSelectAgent;
    found.globalSelectedAgentId=globalSelectedAgentId;
    found.sectionIdByAgentId=sectionIdByAgentId;
    return found;
  };
  ${MOLTEN_SIDEBAR_PROPS_BODY}
  const findMoltenAdapter=()=>{
    const props=findMoltenSidebarProps();
    if(!props)return null;
    const activeRaw=String(readScalar(props.activeId)||'').replace(/^local:/,'');
    return {
      kind:'agents_v2',
      entries:()=>{
        const out=[];const seen=new Set();
        for(const section of (props.sections||[])){
          for(const agent of (section.agents||[])){
            const raw=String(readScalar(agent&&agent.sessionId)||'').replace(/^local:/,'');
            const id=raw?'local:'+raw:'';
            if(!id||seen.has(id))continue;
            seen.add(id);
            const status=String(readScalar(agent&&agent.status)||'').toLowerCase();
            const failed=readScalar(agent&&agent.failed)===true;
            let icon=status;let spinner=false;
            if(/running|in_progress|generating|working|busy/.test(status)){icon='loading';spinner=true;}
            else if(/failed|error/.test(status)||failed)icon='warning';
            else if(/needs_attention/.test(status))icon='needs-attention';
            else if(/cancel/.test(status))icon='circle-slash';
            else if(/idle|done|completed|finished/.test(status))icon='check-circled';
            else icon=icon||'draft';
            const label=String(readScalar(agent&&agent.title)||'');
            out.push({id,label,searchText:label,
              timestamp:Number(readScalar(agent&&agent.updatedAtMs)||readScalar(agent&&agent.createdAtMs)||0)||0,
              isSelected:raw===activeRaw,showSpinner:spinner,icon,
              workspaceId:String(readScalar(section&&section.id)||''),
              workspaceLabel:String(readScalar(section&&section.label)||''),
              durable:true});
          }
        }
        return out;
      },
      open:async id=>{
        const raw=String(id||'').replace(/^local:/,'');
        const row=[...document.querySelectorAll('[data-perf-id="glass-sidebar-agent-row"]')].find(node=>{
          const li=node.closest('[data-sidebar-item-key]');
          return li&&String(li.getAttribute('data-sidebar-item-key'))===raw&&node.offsetParent!==null;
        });
        if(!row)return false;
        row.click();
        for(let i=0;i<25;i++){
          await new Promise(r=>setTimeout(r,100));
          const p=findMoltenSidebarProps();
          if(p&&String(readScalar(p.activeId)||'').replace(/^local:/,'')===raw)return true;
        }
        return false;
      }
    };
  };
  const findAdapter=()=>{
    const molten=findMoltenAdapter();
    if(molten)return molten;
    const v2=findV2Props();
    if(v2.length){
      return {
        kind:'agents_v2',
        entries:()=>{
          const entries=[];const seen=new Set();let index=0;
          let selectedRaw=String(readScalar(v2.globalSelectedAgentId)||'').replace(/^local:/,'');
          for(const p of v2){
            const selectedId=readScalar(v2.globalSelectedAgentId)||readScalar(p.selectedAgentId);
            if(!selectedRaw&&selectedId)selectedRaw=String(selectedId).replace(/^local:/,'');
            for(const header of p.section.headers){
              const entry=normalizeV2(header,selectedId,index++,p.section);
              if(entry.id&&!seen.has(entry.id)){seen.add(entry.id);entries.push(entry);}
            }
          }
          const selectedId=selectedRaw?'local:'+selectedRaw:'';
          if(selectedId&&!seen.has(selectedId)){
            const composer=[...document.querySelectorAll('.composer-bar[data-composer-id]')]
              .find(node=>String(node.dataset&&node.dataset.composerId||'').replace(/^local:/,'')===selectedRaw&&node.offsetParent!==null);
            if(composer){
              const status=String(composer.dataset&&composer.dataset.composerStatus||'').toLowerCase();
              let icon=status||'draft';
              if(/in_progress|running|generating/.test(status))icon='loading';
              else if(status==='done'||status==='completed')icon='check-circled';
              else if(/needs_attention/.test(status))icon='needs-attention';
              else if(/failed|error/.test(status))icon='warning';
              else if(/cancel/.test(status))icon='circle-slash';
              seen.add(selectedId);
              entries.push({
                id:selectedId,label:'',searchText:'',timestamp:0,isSelected:true,
                showSpinner:/in_progress|running|generating/.test(status),icon,
                workspaceId:String(v2.sectionIdByAgentId instanceof Map?v2.sectionIdByAgentId.get(selectedRaw)||'':v2.sectionIdByAgentId&&readScalar(v2.sectionIdByAgentId[selectedRaw])||''),
                workspaceLabel:'',durable:!!(v2.sectionIdByAgentId&&(v2.sectionIdByAgentId instanceof Map?v2.sectionIdByAgentId.has(selectedRaw):v2.sectionIdByAgentId[selectedRaw]!==undefined)),
                registeredBySectionMap:true
              });
            }
          }
          if(v2.sectionIdByAgentId){
            const registered=v2.sectionIdByAgentId instanceof Map?[...v2.sectionIdByAgentId.entries()]:Object.entries(v2.sectionIdByAgentId);
            for(const pair of registered){
              const raw=String(pair&&pair[0]||'').replace(/^local:/,'');
              if(!raw)continue;
              const id='local:'+raw;
              if(seen.has(id))continue;
              seen.add(id);
              entries.push({
                id,label:'',searchText:'',timestamp:0,isSelected:id===selectedId,
                showSpinner:false,icon:'registered',workspaceId:String(readScalar(pair[1])||''),workspaceLabel:'',
                durable:true,registeredBySectionMap:true
              });
            }
          }
          return entries;
        },
        open:async id=>{
          const raw=String(id||'').replace(/^local:/,'');
          if(String(readScalar(v2.globalSelectedAgentId)||'').replace(/^local:/,'')===raw)return true;
          if(v2.some(p=>String(readScalar(p.selectedAgentId)||'').replace(/^local:/,'')===raw))return true;
          for(const p of v2){
            const header=p.section.headers.find(h=>String(readScalar(h&&h.id)||'')===raw);
            if(header){return (await p.onSelectAgent(header))!==false;}
          }
          const registered=v2.sectionIdByAgentId&&(v2.sectionIdByAgentId instanceof Map?v2.sectionIdByAgentId.has(raw):v2.sectionIdByAgentId[raw]!==undefined);
          if(registered&&typeof v2.globalSelectAgent==='function'){
            return (await v2.globalSelectAgent(raw,{preserveSidebarAction:true}))!==false;
          }
          return false;
        }
      };
    }
    const legacy=findLegacyAdapter();
    if(!legacy)return null;
    return {
      kind:'legacy',
      entries:()=>legacy.entries.map(normalizeLegacy).filter(e=>e.id),
      open:id=>{
        const value=String(id||'');
        if(!legacy.entries.some(e=>String(e&&e.id||'')===value))return false;
        legacy.onOpenEntry(value);return true;
      }
    };
  };
  const a=findAdapter();`;

const EXPR_VISIBLE_COMPOSER = `(function(){
  ${STOP_COMPOSER_BODY}
  ${MOLTEN_SIDEBAR_PROPS_BODY}
  const moltenSidebar=findMoltenSidebarProps();
  if(moltenSidebar){
    const activeRaw=String(moltenSidebar.activeId||'').replace(/^local:/,'');
    let status='idle';
    for(const section of (moltenSidebar.sections||[])){
      for(const agent of (section.agents||[])){
        if(String(agent&&agent.sessionId||'').replace(/^local:/,'')===activeRaw){
          status=/run|progress|generat|work/i.test(String(agent.status||''))?'generating':String(agent.status||'idle');
        }
      }
    }
    const stopCount=[...document.querySelectorAll('button[data-perf-id="glass-composer-stop"]')].filter(e=>e.offsetParent!==null).length;
    if(stopCount>0)status='generating';
    if(!activeRaw)return JSON.stringify({ok:false,state:'composer_missing',count:0});
    return JSON.stringify({ok:true,id:'local:'+activeRaw,composerId:activeRaw,status});
  }
  const {modern,composers}=findStopComposers(null);
  if(composers.length!==1){
    return JSON.stringify({ok:false,state:composers.length?'ambiguous_composers':'composer_missing',count:composers.length});
  }
  const composer=composers[0];
  let status=composer.dataset.composerStatus||null;
  if(modern){
    ${REACT_ADAPTER_BODY}
    status=modernComposerStatus(composer,a?a.entries():[]);
  }
  const composerId=modern?composer.dataset.glassAgentId:composer.dataset.composerId;
  return JSON.stringify({
    ok:true,
    id:'local:'+composerId,
    composerId,
    status
  });
})()`;

const EXPR_AGENT_ADAPTER_READY = `(function(){${REACT_ADAPTER_BODY}return !!a;})()`;
const EXPR_PAGE_CAPABILITIES = `(function(){${INPUT_PICKER_BODY}
  const visible=node=>!!(node&&(node.offsetParent!==null||(typeof node.getClientRects==='function'&&node.getClientRects().length>0)));
  const label=node=>String(node&&(node.getAttribute&&(
    node.getAttribute('aria-label')||node.getAttribute('title'))||node.innerText||node.textContent)||'').replace(/\\s+/g,' ').trim();
  const input=pickInput();
  const inputCandidateCount=[...document.querySelectorAll(${JSON.stringify(CURSOR_INPUT_SELECTOR)})].filter(visible).length;
  const hasMoltenSidebar=!!document.querySelector('[data-sidebar-root][data-component="workspace-sidebar"],[data-sidebar-section]');
  const hasV2Sidebar=!!document.querySelector('.glass-sidebar-agent-list-container')||hasMoltenSidebar;
  const hasLegacyInput=!!document.querySelector('.aislash-editor-input');
  const hasLegacyHistory=!!document.querySelector('.compact-agent-history-react-menu-label')||
    [...document.querySelectorAll('button,[role=button],a.action-label,.codicon')].some(e=>/Show Chat History|Chat History|Agent History/i.test((e.getAttribute('aria-label')||'')+' '+(e.getAttribute('title')||'')));
  const dialogs=[...document.querySelectorAll('[role="dialog"],dialog[open],.monaco-dialog-box,.quick-input-widget')]
    .filter(visible).filter(node=>node.getAttribute('data-component')!=='preview-card-layer-popup');
  const dialog=dialogs[dialogs.length-1]||null;
  const dialogHeading=dialog&&dialog.querySelector('h1,h2,h3,[role="heading"]');
  const dialogLabel=dialog?String(dialog.getAttribute('aria-label')||dialog.getAttribute('title')||label(dialogHeading)||'').slice(0,120):null;
  const pageTitle=String(document.title||'').replace(/\\s+/g,' ').trim();
  const pagePath=String(globalThis.location&&globalThis.location.pathname||'');
  const headings=[...document.querySelectorAll('h1,h2,h3,[role="heading"]')]
    .filter(node=>visible(node)&&!node.closest('.markdown-root,.composer-messages-container,.composer-react-transcript-root,.aichat-container'))
    .map(label).filter(Boolean).slice(0,40);
  const configurationText=[pageTitle,pagePath,...headings,label(dialogHeading)].join(' ');
  const configurationSelector='.ui-customize-view,.settings-editor,.settings-body,.preferences-editor,[class*="settings-editor"],[class*="preferences-editor"],[data-testid*="customize"]';
  const settingsOrCustomizeVisible=[...document.querySelectorAll(configurationSelector)].some(visible)||/(?:settings?|customize|preferences|设置|設定|自定义|自訂)/i.test(configurationText);
  const authControls=[...document.querySelectorAll('button,a,[role="button"],[role="link"]')]
    .filter(node=>visible(node)&&!node.closest('.markdown-root,.composer-messages-container,.composer-react-transcript-root'));
  const signInPattern=/(?:sign|log)\\s*in(?:\\s+to\\s+cursor)?|authenticate(?:\\s+cursor)?|continue with (?:google|github|email|sso)|登录|登入/i;
  const signInControlVisible=authControls.some(node=>signInPattern.test(label(node)));
  const signInVisible=authControls.some(node=>signInPattern.test(label(node))&&!node.closest(configurationSelector));
  const composerCount=[...document.querySelectorAll('.composer-bar[data-composer-id],.composer-bar,.ui-prompt-input-root,[data-composer-box]')].filter(visible).length;
  const agentSurfaceVisible=composerCount>0||[...document.querySelectorAll('.glass-sidebar-agent-list-container,.compact-agent-history-react-menu-label,.aichat-container,[data-sidebar-root][data-component="workspace-sidebar"]')].some(visible)||authControls.some(node=>/(?:New (?:Agent|Chat)|(?:Chat|Agent) History)/i.test(label(node)));
  const uiFlavor=hasV2Sidebar||(input&&input.classList&&input.classList.contains('ui-prompt-input-editor__input'))?'agents_v2':hasLegacyInput?'legacy':'unknown';
  return JSON.stringify({
    hasWritableInput:!!input,inputCandidateCount,uiFlavor,
    agentAdapterKind:hasV2Sidebar?'agents_v2':hasLegacyHistory?'legacy':'none',
    hasComposer:!!document.querySelector('.composer-bar[data-composer-id]')||!!document.querySelector('[data-composer-box]'),
    modalVisible:!!dialog,modalLabel:dialogLabel,
    settingsOrCustomizeVisible,signInControlVisible,signInVisible,agentSurfaceVisible,composerCount,
    visibilityState:String(document.visibilityState||'unknown'),
    visible:document.visibilityState==='visible',focused:typeof document.hasFocus==='function'&&document.hasFocus(),
    documentTitle:pageTitle,pageTitle:pageTitle.slice(0,160)
  });
})()`;

const EXPR_HISTORY_ENTRIES = `(function(){${REACT_ADAPTER_BODY}
  if(!a)return JSON.stringify({ok:false,error:'REACT_ADAPTER_UNAVAILABLE'});
  return JSON.stringify({ok:true,kind:a.kind,entries:a.entries()});
})()`;

function exprOpenAgent(agentId) {
  const id = JSON.stringify(String(agentId));
  return `(async function(){${REACT_ADAPTER_BODY}
    if(!a)return 'REACT_ADAPTER_UNAVAILABLE';
    return (await a.open(${id}))?'OPENED':'AGENT_NOT_FOUND';
  })()`;
}

function normalizeAllowedPath(value) {
  const raw = String(value || '').trim().replace(/\\/g, '/');
  const prefix = /^[a-zA-Z]:/.test(raw) ? raw.slice(0, 2).toLowerCase() : '';
  const body = prefix ? raw.slice(2) : raw;
  const parts = [];
  for (const part of body.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
      else parts.push('..');
    } else {
      parts.push(part.toLowerCase());
    }
  }
  const normalized = (prefix ? prefix + '/' : '') + parts.join('/');
  return normalized || '.';
}

function pathsOverlap(a, b) {
  const left = normalizeAllowedPath(a);
  const right = normalizeAllowedPath(b);
  return left === '.' || right === '.' || left === right || left.startsWith(right + '/') || right.startsWith(left + '/');
}

function selectNewAgentEntry(beforeEntries, afterEntries) {
  const before = new Set((beforeEntries || []).map((e) => e.id));
  const fresh = (afterEntries || []).map((e, index) => ({ ...e, _index: index })).filter((e) => e.id && !before.has(e.id));
  if (fresh.length === 0) return null;
  const selected = fresh.filter((e) => e.isSelected);
  const pool = selected.length > 0 ? selected : fresh;
  return [...pool].sort((a, b) => (Number(b.timestamp || 0) - Number(a.timestamp || 0)) || b._index - a._index)[0];
}

function listNewAgentEntries(beforeEntries, afterEntries) {
  const before = new Set((beforeEntries || []).map((entry) => entry && entry.id).filter(Boolean));
  return (afterEntries || []).filter((entry) => entry && entry.id && !before.has(entry.id));
}

function normalizeAgentIdentityId(id) {
  return String(id || '').replace(/^local:/i, '');
}

function selectUniqueNewAgentEntry(beforeEntries, afterEntries) {
  const fresh = listNewAgentEntries(beforeEntries, afterEntries);
  if (fresh.length === 1) return fresh[0];
  const selected = fresh.filter((entry) => entry.isSelected === true);
  return selected.length === 1 ? selected[0] : null;
}

function isTerminalTask(job) {
  return !!job && ['completed', 'failed', 'cancelled', 'reaped', 'abandoned'].includes(job.status);
}

function isTargetedStopConfirmed(clickResult, stableTerminalCount) {
  return !!clickResult && clickResult.clicked === true && Number(stableTerminalCount) >= 2;
}

function updateStableEntryObservation(lastSignature, stableCount, entry) {
  const signature = entry ? `${entry.id}:${String(entry.icon || '')}:${entry.showSpinner ? '1' : '0'}` : '';
  return {
    signature,
    count: signature && signature === lastSignature ? Number(stableCount || 0) + 1 : (signature ? 1 : 0),
  };
}

function classifyParallelTerminalIcon(icon) {
  const value = String(icon || '');
  if (/circle-slash|cancel/i.test(value)) return 'cancelled';
  if (/needs[-_]attention/i.test(value)) return 'needs_attention';
  if (/error|failed|warning/i.test(value)) return 'failed';
  if (/check-circled|check/i.test(value)) return 'completed';
  return 'unknown';
}

function isDurablyRegisteredParallelEntry(entry) {
  return !!entry
    && entry.durable !== false
    && (entry.showSpinner || classifyParallelTerminalIcon(entry.icon) !== 'unknown');
}

function selectPromotedFifoEntry(beforeEntries, currentAgentId, afterEntries) {
  if (!Array.isArray(beforeEntries) || !Array.isArray(afterEntries)) return null;
  if (currentAgentId && afterEntries.some((entry) => entry && entry.id === currentAgentId)) return null;
  const candidate = selectNewAgentEntry(beforeEntries, afterEntries);
  if (!candidate || candidate.id === currentAgentId || candidate.isSelected !== true) return null;
  return isDurablyRegisteredParallelEntry(candidate) ? candidate : null;
}

function selectPromotedParallelEntry(beforeEntries, provisionalAgentId, afterEntries) {
  if (!Array.isArray(beforeEntries) || !Array.isArray(afterEntries)) return null;
  const fresh = listNewAgentEntries(beforeEntries, afterEntries);
  if (provisionalAgentId) {
    const exact = afterEntries.find((entry) => entry && entry.id === provisionalAgentId) || null;
    if (exact) return isDurablyRegisteredParallelEntry(exact) ? exact : null;
    const normalized = normalizeAgentIdentityId(provisionalAgentId);
    const promoted = fresh.filter((entry) =>
      entry.isSelected === true
      && normalizeAgentIdentityId(entry.id) === normalized
      && isDurablyRegisteredParallelEntry(entry));
    if (promoted.length === 1) return promoted[0];
    if (promoted.length > 1) return null;
  }
  const selected = fresh.filter((entry) => entry.isSelected === true && isDurablyRegisteredParallelEntry(entry));
  if (selected.length === 1) return selected[0];
  if (!provisionalAgentId) {
    const durable = fresh.filter(isDurablyRegisteredParallelEntry);
    if (durable.length === 1) return durable[0];
  }
  return null;
}

function uncertainSubmissionReservationScope(job, error) {
  if (error && error.requiresGlobalReservation) return 'global';
  return job && job.readOnly ? 'agent' : 'paths';
}

function providerErrorSignature(info) {
  if (!info || info.found !== true) return '';
  return String(info.signature || [info.title, info.message, info.requestId].filter(Boolean).join('|'));
}

function createProviderError(info) {
  const providerError = {
    found: true,
    title: String(info && info.title || 'LLM provider error'),
    message: String(info && info.message || ''),
    requestId: info && info.requestId ? String(info.requestId) : null,
    retryAvailable: !!(info && info.retryAvailable),
    signature: providerErrorSignature(info),
  };
  const detail = providerError.message || (providerError.requestId ? `Request ID: ${providerError.requestId}` : '');
  const error = new Error([providerError.title, detail].filter(Boolean).join(': '));
  error.sent = true;
  error.confirmedTerminal = true;
  error.terminalEvidence = `provider_error_tray:${providerError.requestId || providerError.signature || 'visible'}`;
  error.providerError = providerError;
  return error;
}

function promoteAgentsWorkspaceLifecycle(lifecycle, agentsWorkspace) {
  return {
    ...lifecycle,
    status: 'agents-workspace-ready',
    launchReason: 'agents-repository-ready',
    targetId: agentsWorkspace.targetId,
    targetUiFlavor: agentsWorkspace.targetUiFlavor,
    workspaceAction: 'reused-agents-repository',
    message: `CCE confirmed that workspace ${lifecycle.projectPath || agentsWorkspace.workspace || ''} is available in Cursor Agents.`,
    needsAction: null,
    nextStep: null,
    retryable: false,
  };
}

function lifecycleFromEnsureResult(result, fallbackRuntimeMode) {
  return {
    adapterPid: result.adapterPid ?? process.pid,
    supervisorPid: result.supervisorPid ?? null,
    reusedSupervisor: !!result.reusedSupervisor,
    createdSupervisor: !!result.createdSupervisor,
    launchReason: result.launchReason || result.status,
    status: result.status,
    spawnMethod: result.spawnMethod || null,
    lifecycleMode: result.lifecycleMode || null,
    persistent: result.persistent === true,
    degradedReason: result.degradedReason || null,
    spawnErrorCode: result.spawnErrorCode ?? null,
    supervisorErrorKind: result.supervisorErrorKind || null,
    supervisorError: result.supervisorError || null,
    supervisorStderr: result.supervisorStderr || null,
    supervisorSpawnCwd: result.supervisorSpawnCwd || null,
    lifecycleStorageMode: result.lifecycleStorageMode || null,
    spawnAttempts: result.spawnAttempts ?? null,
    capabilities: result.capabilities || null,
    cursorPid: result.cursorPid || null,
    runtimeMode: result.runtimeMode || fallbackRuntimeMode,
    projectPath: result.projectPath || null,
    targetId: result.targetId || null,
    workspaceAction: result.workspaceAction || null,
    presentation: result.presentation || null,
    windowGuard: result.windowGuard || null,
    startupWindowGuard: result.startupWindowGuard || null,
    startupWindow: result.startupWindow || null,
    message: result.message || null,
    needsAction: result.needsAction || null,
    nextStep: result.nextStep || null,
    retryable: result.retryable === true,
    cursorExecutable: result.cursorExecutable || null,
    cursorExecutableSource: result.cursorExecutableSource || null,
    runtimeFingerprint: result.runtimeFingerprint || null,
    runtimeScript: result.runtimeScript || null,
    runtimeUpgradeDeferred: result.runtimeUpgradeDeferred === true,
  };
}

function lifecycleFailureSummary(lifecycle, fallback) {
  if (!lifecycle) return fallback;
  const diagnostic = [
    `status=${lifecycle.status || 'unknown'}`,
    `lifecycleMode=${lifecycle.lifecycleMode || 'unknown'}`,
    `degradedReason=${lifecycle.degradedReason || 'none'}`,
    `spawnErrorCode=${lifecycle.spawnErrorCode ?? 'none'}`,
    `supervisorErrorKind=${lifecycle.supervisorErrorKind || 'none'}`,
    `spawnAttempts=${lifecycle.spawnAttempts ?? 'none'}`,
  ].join(' ');
  const original = lifecycle.supervisorError
    ? `Original supervisor error: ${lifecycle.supervisorError}`
    : null;
  return [lifecycle.message || fallback, `[${diagnostic}]`, original].filter(Boolean).join(' ');
}

function releaseAdapterWorkingDirectory({ targetDir = null, chdir = process.chdir } = {}) {
  // Do not create the lifecycle directory here. On Codex hosts that directory inherits
  // AppContainer ACLs, while the WMI-launched Supervisor runs outside the sandbox. The lifecycle
  // client owns first creation through its outside-job bootstrap. The Node executable directory is
  // stable, already exists, and safely releases the plugin cache cwd without creating state.
  const target = targetDir ? ensureLifecycleDir(targetDir) : dirname(process.execPath);
  chdir(target);
  return target;
}

class CursorBridge {
  constructor(options = {}) {
    this.adapterStartCwd = resolve(options.adapterStartCwd || process.cwd());
    this.environmentDelegationMode = normalizeDelegationMode(options.delegationMode || DELEGATION_MODE);
    this._syncDelegationState();
    this.runtimeFile = options.runtimeFile === null
      ? null
      : resolve(options.runtimeFile || resolveCursorRuntimeFile());
    this.runtimeModeDefault = normalizeCursorRuntimeMode(
      options.runtimeModeDefault || process.env.CURSOR_BRIDGE_RUNTIME_MODE,
      'normal',
    );
    const persistedRuntimeMode = options.runtimeMode === undefined
      ? readPersistedCursorRuntimeMode(this.runtimeFile)
      : null;
    const requestedRuntimeMode = options.runtimeMode !== undefined
      ? options.runtimeMode
      : persistedRuntimeMode || this.runtimeModeDefault;
    this.persistedRuntimeMode = persistedRuntimeMode;
    this.runtimeMode = normalizeCursorRuntimeMode(requestedRuntimeMode);
    this.runtimeModeSource = options.runtimeMode !== undefined
      ? 'constructor'
      : persistedRuntimeMode
        ? 'persistent'
        : process.env.CURSOR_BRIDGE_RUNTIME_MODE
          ? 'environment'
          : 'default';
    this.runtimeModeScope = persistedRuntimeMode
      ? 'persistent'
      : options.runtimeMode !== undefined
        ? 'constructor'
        : process.env.CURSOR_BRIDGE_RUNTIME_MODE
          ? 'environment'
          : 'default';
    this.workspaceFile = options.workspaceFile === null
      ? null
      : resolve(options.workspaceFile || resolveWorkspaceBindingFile());
    this.workspaceKey = options.workspaceKey || resolveWorkspaceBindingKey(process.env, { cwd: this.adapterStartCwd });
    const persistedWorkspace = options.projectPath === undefined
      ? readWorkspaceBinding(this.workspaceFile, this.workspaceKey)
      : null;
    this.projectPath = options.projectPath !== undefined
      ? resolve(String(options.projectPath))
      : persistedWorkspace && persistedWorkspace.projectPath || null;
    this.workspaceSource = options.projectPath !== undefined
      ? 'constructor'
      : persistedWorkspace
        ? 'persistent_init'
        : 'auto_detect';
    this.workspaceUpdatedAt = persistedWorkspace && persistedWorkspace.updatedAt || null;
    this.workspaceConfirmationRequired = this.workspaceKey === 'default' && options.projectPath === undefined;
    this.modelPreferencesFile = options.modelPreferencesFile === null
      ? null
      : resolve(options.modelPreferencesFile || resolveCursorModelPreferencesFile());
    this.modelPreferences = readCursorModelPreferences(this.modelPreferencesFile);
    this.cceSourceFile = options.cceSourceFile === null ? null : resolve(options.cceSourceFile || resolveCceSourceFile());
    this._defaultCceSource = options.cceSource !== undefined
      ? normalizeCceSource(options.cceSource, 'cli')
      : null;
    this.cliInspector = options.cliInspector || inspectCursorCli;
    this.cliIdentityReader = options.cliIdentityReader
      || (options.cliInspector ? async () => ({ available: true, key: 'injected-inspector' }) : readCursorCliIdentity);
    this.cliRunner = options.cliRunner || runCursorCli;
    this.cliInspections = new Set();
    this.cliClosing = false;
    this.cliMetadata = null;
    this.cliInspectCache = null;
    this.cliInspectInFlight = null;
    this.cliInspectStats = { hits: 0, misses: 0, invalidations: 0 };
    this.cliLastMcpIsolation = null;
    this._lastCliPrefKey = null;
    this._customAcpManager = options.acpManager !== undefined;
    this.acpManager = options.acpManager !== undefined
      ? options.acpManager
      : (options.cliRunner ? null : new CursorCliAcpManager({ env: process.env }));
    this.sessionFile = options.sessionFile === null
      ? null
      : resolve(options.sessionFile || resolveCursorSessionRegistryFile());
    this.sessionInstanceId = String(
      options.sessionInstanceId || `cursor-adapter-${createCursorSessionId().slice('cursor-session-'.length)}`,
    );
    this._lastPresentation = null;
    this.busy = false;
    this.queue = [];
    this._healing = null;
    this.tasks = new Map();
    this.nextTaskId = 1;
    this.activeCli = new Map();
    this.activeParallel = new Map();
    this.currentJob = null;
    this._uiTail = Promise.resolve();
    this._workspaceTail = Promise.resolve();
    this._workspacePending = 0;
    this.parallelRestoreAgentId = null;
    this.parallelRestoreTargetId = null;
  }

  workspaceView() {
    const resolvedProjectPath = this.projectPath || this._lastLifecycle && this._lastLifecycle.projectPath || null;
    return {
      workspaceKey: this.workspaceKey,
      workspaceIdentitySource: this.workspaceKey === 'default' ? 'unavailable' : this.workspaceKey.split(':')[0],
      workspaceBusy: this._workspacePending > 0,
      workspaceConfirmationRequired: this.workspaceConfirmationRequired,
      workspaceBindingWarning: this.workspaceConfirmationRequired
        ? 'This adapter has no host workspace identity. Run cursor_init with the intended project before using its shared saved binding.' : null,
      projectPath: resolvedProjectPath,
      workspaceSource: this.projectPath ? this.workspaceSource : resolvedProjectPath ? 'host_auto_detect' : this.workspaceSource,
      workspaceUpdatedAt: this.workspaceUpdatedAt,
      workspaceFile: this.workspaceFile,
      initialized: !!this.projectPath,
      reinitializable: true,
      interactionPreference: 'agents_v2_when_open_else_legacy',
      cursorUiPreferencePreserved: true,
      workspaceBinding: this._lastWorkspaceBinding || null,
    };
  }

  sessionRegistryView() {
    return {
      sessionStorageFile: this.sessionFile,
      sessionStoragePersistent: !!this.sessionFile,
      sessionStorageLocation: this.sessionFile ? 'user-config' : 'disabled',
    };
  }

  _readSession(sessionId) {
    const id = String(sessionId || '').trim();
    if (!id) throw cursorSessionError('SESSION_REQUIRED', 'session_id must not be empty');
    if (!this.sessionFile) throw cursorSessionError('SESSION_STORAGE_DISABLED', 'persistent session storage is disabled');
    return readCursorSessionRegistry(this.sessionFile).sessions[id] || null;
  }

  _sessionView(session) {
    if (!session) return null;
    return {
      sessionId: session.id,
      sessionState: session.state,
      projectPath: session.projectPath,
      workspaceKey: session.workspaceKey,
      agentId: session.agentId || null,
      agentLabel: session.agentLabel || null,
      turnIndex: Number(session.turnIndex || 0),
      activeTaskId: session.activeTaskId || null,
      lastTask: session.lastTask ? {
        ...session.lastTask,
        resultUnavailable: this.tasks.get(session.lastTask.taskId)?.result == null,
      } : null,
      modelPreference: session.modelPreference || null,
      readOnly: session.scopeEnvelope && session.scopeEnvelope.readOnly === true,
      allowedPaths: session.scopeEnvelope && Array.isArray(session.scopeEnvelope.allowedPaths)
        ? session.scopeEnvelope.allowedPaths
        : [],
      createdAt: session.createdAt || null,
      updatedAt: session.updatedAt || null,
      closedAt: session.closedAt || null,
      recoveryState: session.recoveryState || null,
      attention: session.attention || null,
    };
  }

  _claimNewSession({ taskId, projectPath, readOnly, allowedPaths, modelPreference, requestId, timeoutMs }) {
    this._ensureTaskCapacity();
    if (!this.sessionFile) throw cursorSessionError('SESSION_STORAGE_DISABLED', 'persistent session storage is disabled');
    const sessionId = createCursorSessionId();
    const now = new Date().toISOString();
    const session = {
      id: sessionId,
      state: 'creating',
      projectPath,
      workspaceKey: this.workspaceKey,
      agentId: null,
      agentLabel: null,
      modelPreference: modelPreference ? { ...modelPreference } : null,
      scopeEnvelope: { readOnly, allowedPaths: [...allowedPaths] },
      turnIndex: 1,
      epoch: 1,
      activeTaskId: taskId,
      lastRequestId: requestId || null,
      lastTask: null,
      lease: {
        taskId,
        instanceId: this.sessionInstanceId,
        epoch: 1,
        expiresAt: new Date(Date.now() + timeoutMs + 60000).toISOString(),
      },
      createdAt: now,
      updatedAt: now,
      closedAt: null,
      recoveryState: null,
      attention: null,
    };
    updateCursorSessionRegistry(this.sessionFile, (registry) => {
      if (registry.sessions[sessionId]) throw cursorSessionError('SESSION_ID_COLLISION', sessionId);
      registry.sessions[sessionId] = session;
    }, { now });
    return session;
  }

  _claimExistingSession({ sessionId, taskId, projectPath, readOnly, allowedPaths, requestId, timeoutMs }) {
    if (!this.sessionFile) throw cursorSessionError('SESSION_STORAGE_DISABLED', 'persistent session storage is disabled');
    const nowMs = Date.now();
    let expiredLease = false;
    const result = updateCursorSessionRegistry(this.sessionFile, (registry) => {
      const session = registry.sessions[sessionId];
      if (!session) throw cursorSessionError('SESSION_NOT_FOUND', sessionId);
      if (requestId && session.lastRequestId === requestId) {
        return { duplicate: true, session: { ...session } };
      }
      this._ensureTaskCapacity();
      if (!sameSessionProject(session.projectPath, projectPath)) {
        throw cursorSessionError('SESSION_WORKSPACE_MISMATCH', `session is bound to ${session.projectPath}`);
      }
      if (session.state === 'closed') throw cursorSessionError('SESSION_CLOSED', sessionId);
      const leaseExpiresAt = Date.parse(session.lease && session.lease.expiresAt || '');
      if (session.activeTaskId || session.state === 'busy' || session.state === 'creating') {
        if (Number.isFinite(leaseExpiresAt) && leaseExpiresAt <= nowMs) {
          expiredLease = true;
          session.state = 'needs_attention';
          session.recoveryState = 'expired_sender_lease';
          session.attention = 'The previous sender lease expired. Reconcile the exact Cursor Agent before continuing; no prompt was resent.';
          session.updatedAt = new Date(nowMs).toISOString();
          return { duplicate: false, session: { ...session } };
        }
        throw cursorSessionError('SESSION_BUSY', `active task ${session.activeTaskId || 'unknown'}`);
      }
      if (session.state !== 'ready') {
        throw cursorSessionError('SESSION_NOT_READY', `state=${session.state}; recovery=${session.recoveryState || 'none'}`);
      }
      if (session.lastTask?.status === 'completed' && !session.lastTask.resultCollectedAt
        && this.tasks.has(session.lastTask.taskId)) {
        throw cursorSessionError('SESSION_RESULT_UNCOLLECTED', `read cursor_status(task_id=${session.lastTask.taskId}, detail="result") before continuing`);
      }
      if (session.lastTask?.status === 'completed' && !session.lastTask.resultCollectedAt
        && !this.tasks.has(session.lastTask.taskId) && session.recoveryState !== 'reconciled_result_uncollected') {
        throw cursorSessionError('SESSION_RECONCILE_REQUIRED', 'the prior reply was not read before this adapter restarted; reconcile the exact Agent before continuing');
      }
      if (session.recoveryState === 'reconciled_result_uncollected'
        && (Number(session.turnIndex) <= 1 || session.responseBaseline)) {
        throw cursorSessionError('SESSION_RESULT_UNCOLLECTED', 'collect the interrupted reply with cursor_session_control(action=collect_result) before continuing');
      }
      if (!session.agentId) throw cursorSessionError('SESSION_AGENT_NOT_BOUND', sessionId);
      const envelope = session.scopeEnvelope || { readOnly: false, allowedPaths: [] };
      if (envelope.readOnly === true) {
        if (readOnly !== true || allowedPaths.length > 0) {
          throw cursorSessionError('SESSION_SCOPE_EXPANSION', 'a read-only session must remain explicitly read-only');
        }
      } else {
        if (readOnly === true || allowedPaths.length === 0) {
          throw cursorSessionError('SESSION_SCOPE_REQUIRED', 'a writable continuation must repeat an allowed_paths subset');
        }
        const outside = allowedPaths.find((candidate) =>
          !(envelope.allowedPaths || []).some((parent) => sessionPathContains(parent, candidate)));
        if (outside) throw cursorSessionError('SESSION_SCOPE_EXPANSION', `${outside} is outside the session envelope`);
      }
      const epoch = Number(session.epoch || 0) + 1;
      session.state = 'busy';
      session.turnIndex = Number(session.turnIndex || 0) + 1;
      session.epoch = epoch;
      session.activeTaskId = taskId;
      session.lastRequestId = requestId || null;
      delete session.responseBaseline;
      session.lease = {
        taskId,
        instanceId: this.sessionInstanceId,
        epoch,
        expiresAt: new Date(nowMs + timeoutMs + 60000).toISOString(),
      };
      session.updatedAt = new Date(nowMs).toISOString();
      session.recoveryState = null;
      session.attention = null;
      return { duplicate: false, session: { ...session } };
    }, { now: new Date(nowMs).toISOString() });
    if (expiredLease) {
      throw cursorSessionError('SESSION_RECONCILE_REQUIRED', 'the previous sender lease expired; no prompt was sent');
    }
    return result;
  }

  _bindSessionAgent(job) {
    if (!job || !job.sessionId || !job.agentId || !this.sessionFile) return;
    updateCursorSessionRegistry(this.sessionFile, (registry) => {
      const session = registry.sessions[job.sessionId];
      if (!session || session.activeTaskId !== job.id || Number(session.epoch) !== Number(job.sessionEpoch)) return;
      session.agentId = job.agentId;
      session.agentLabel = job.agentLabel || session.agentLabel || null;
      session.state = 'busy';
      session.updatedAt = new Date().toISOString();
    });
    job.sessionState = 'busy';
  }

  _persistSessionResponseBaseline(job) {
    if (!job.sessionId) return;
    const baseline = job.responseBaseline;
    if (!baseline || !['messageCount', 'replyLength', 'replyHash'].every((key) => Number.isFinite(baseline[key]))) {
      throw cursorSessionError('SESSION_BASELINE_UNAVAILABLE', 'a numeric response baseline is required before sending');
    }
    updateCursorSessionRegistry(this.sessionFile, (registry) => {
      const session = registry.sessions[job.sessionId];
      if (!session || session.activeTaskId !== job.id || Number(session.epoch) !== Number(job.sessionEpoch)) {
        throw cursorSessionError('SESSION_STALE_SENDER', 'the sender no longer owns this session turn');
      }
      session.responseBaseline = { messageCount: baseline.messageCount, replyLength: baseline.replyLength, replyHash: baseline.replyHash };
    });
  }

  _settleSessionJob(job, outcome, options = {}) {
    if (!job || !job.sessionId || !this.sessionFile) return;
    const now = new Date().toISOString();
    updateCursorSessionRegistry(this.sessionFile, (registry) => {
      const session = registry.sessions[job.sessionId];
      if (!session || session.activeTaskId !== job.id || Number(session.epoch) !== Number(job.sessionEpoch)) return;
      if (job.agentId) session.agentId = job.agentId;
      if (job.agentLabel) session.agentLabel = job.agentLabel;
      session.lastTask = {
        taskId: job.id,
        turnIndex: job.sessionTurn,
        status: outcome,
        finishedAt: job.finishedAt || now,
        error: job.error || null,
        uiDiagnostic: job.uiDiagnostic || null,
        terminalEvidence: job.terminalEvidence || null,
        resultUnavailable: job.resultUnavailable === true,
      };
      session.updatedAt = now;
      if (options.needsAttention === true) {
        session.state = 'needs_attention';
        session.recoveryState = job.recoveryState || outcome;
        session.attention = options.attention || job.error || 'The exact Cursor Agent requires reconciliation before another turn.';
        return;
      }
      session.activeTaskId = null;
      session.lease = null;
      if (outcome !== 'completed') delete session.responseBaseline;
      session.recoveryState = null;
      session.attention = null;
      session.state = session.agentId ? 'ready' : 'failed';
    }, { now });
    job.sessionState = options.needsAttention === true ? 'needs_attention' : (job.agentId ? 'ready' : 'failed');
  }

  _safeSettleSessionJob(job, outcome, options = {}) {
    try {
      this._settleSessionJob(job, outcome, options);
    } catch (error) {
      job.sessionState = 'needs_attention';
      job.sessionError = error instanceof Error ? error.message : String(error);
    }
  }

  _markTaskResultCollected(job) {
    if (!isTerminalTask(job) || job.result == null || job.resultCollectedAt) return;
    const now = new Date().toISOString();
    if (job.sessionId && this.sessionFile) {
      updateCursorSessionRegistry(this.sessionFile, (registry) => {
        const session = registry.sessions[job.sessionId];
        if (!session || session.lastTask?.taskId !== job.id || Number(session.epoch) !== Number(job.sessionEpoch)) return;
        session.lastTask.resultCollectedAt = now;
        delete session.responseBaseline;
      });
    }
    job.resultCollectedAt = now;
  }

  sessionStatus(sessionId) {
    const session = this._readSession(sessionId);
    return {
      found: !!session,
      ...this.sessionRegistryView(),
      ...(session ? this._sessionView(session) : { sessionId: String(sessionId || '') }),
    };
  }

  async _reconcileSession(sessionId, { collectResult = false } = {}) {
    const action = collectResult ? 'collect_result' : 'reconcile';
    const initial = this._readSession(sessionId);
    if (!initial) return { found: false, action, sessionId };
    if (collectResult && initial.recoveryState === 'reconciled_result_collected') {
      return { found: true, changed: false, action, ...this._sessionView(initial), state: 'already_collected', resultPersisted: false };
    }
    const unreadAfterRestart = initial.lastTask?.status === 'completed' && !initial.lastTask.resultCollectedAt
      && !this.tasks.has(initial.lastTask.taskId);
    if ((!collectResult && initial.state === 'ready' && !unreadAfterRestart) || initial.state === 'closed' || initial.state === 'failed') {
      return { found: true, changed: false, action, ...this._sessionView(initial) };
    }
    if (collectResult && (initial.state !== 'ready' || initial.activeTaskId || initial.lastTask?.status !== 'completed'
      || initial.recoveryState !== 'reconciled_result_uncollected')) {
      throw cursorSessionError('SESSION_RESULT_NOT_READY', 'reconcile a completed turn before collecting its reply');
    }
    if (collectResult && Number(initial.turnIndex) > 1 && !initial.responseBaseline) {
      throw cursorSessionError('SESSION_RESULT_BASELINE_UNAVAILABLE', 'this older interrupted turn has no reply signature; inspect the original Agent manually before continuing');
    }
    if (!initial.agentId) {
      return {
        found: true,
        changed: false,
        action,
        state: 'agent_missing',
        attention: 'No exact agentId is available. Confirm the Cursor task state manually before explicit abandon.',
        ...this._sessionView(initial),
      };
    }
    const projectPath = this._lastLifecycle && this._lastLifecycle.projectPath || this.projectPath || null;
    if (!sameSessionProject(initial.projectPath, projectPath)) {
      throw cursorSessionError('SESSION_WORKSPACE_MISMATCH', `session is bound to ${initial.projectPath}`);
    }
    await this._ensureCursor();
    const probe = {
      agentId: initial.agentId,
      targetId: this._lastLifecycle && this._lastLifecycle.targetId,
      execution: 'parallel_agent',
      effectiveExecution: 'parallel_agent',
      lastRecoveryAt: null,
      recoveryState: null,
      error: null,
      responseBaseline: initial.responseBaseline || null,
    };
    const observed = await this._readStableParallelEntry(probe);
    let collectedReply;
    if (collectResult) {
      if (!observed.stable || !observed.entry || observed.entry.showSpinner
        || classifyParallelTerminalIcon(observed.entry.icon) !== 'completed') {
        throw cursorSessionError('SESSION_RESULT_NOT_READY', 'the exact Agent must have a stable completed state');
      }
      try {
        collectedReply = await this._withUiLock(() => this._collectParallelAgent(probe));
      } catch (error) {
        if (probe.uiDiagnostic && error && typeof error === 'object') error.uiDiagnostic = probe.uiDiagnostic;
        throw error;
      }
      if (!String(collectedReply || '').trim()) throw cursorSessionError('SESSION_RESULT_UNAVAILABLE', 'no final reply was collected');
    }
    let result;
    updateCursorSessionRegistry(this.sessionFile, (registry) => {
      const session = registry.sessions[sessionId];
      if (!session) {
        result = { found: false, action, sessionId };
        return;
      }
      if (Number(session.epoch || 0) !== Number(initial.epoch || 0)
        || session.activeTaskId !== initial.activeTaskId || session.state !== initial.state) {
        result = { found: true, changed: false, action, state: 'stale_observation', ...this._sessionView(session) };
        return;
      }
      const now = new Date().toISOString();
      if (collectResult) {
        session.lastTask.resultCollectedAt = now;
        delete session.responseBaseline;
        session.recoveryState = 'reconciled_result_collected';
        session.attention = null;
        session.updatedAt = now;
        result = { found: true, changed: true, action, ...this._sessionView(session), result: collectedReply, resultPersisted: false, uiDiagnostic: probe.uiDiagnostic || null };
        return;
      }
      if (!observed.stable || !observed.entry) {
        session.state = 'needs_attention';
        session.recoveryState = probe.recoveryState || 'history_unavailable';
        session.attention = observed.error || 'The exact Agent state is not stable.';
        session.updatedAt = now;
        result = { found: true, changed: false, action: 'reconcile', state: session.recoveryState, ...this._sessionView(session) };
        return;
      }
      const entry = observed.entry;
      if (entry.showSpinner) {
        session.state = 'needs_attention';
        session.recoveryState = 'running_unowned';
        session.attention = 'The exact Cursor Agent is still running without an attached adapter. Do not submit another turn.';
        session.updatedAt = now;
        result = { found: true, changed: false, action: 'reconcile', state: 'running_unowned', ...this._sessionView(session) };
        return;
      }
      const terminalClass = classifyParallelTerminalIcon(entry.icon);
      if (!['completed', 'cancelled', 'failed'].includes(terminalClass)) {
        session.state = 'needs_attention';
        session.recoveryState = terminalClass === 'needs_attention' ? 'cursor_needs_attention' : 'idle_unconfirmed';
        session.attention = `The exact Cursor Agent has no confirmed terminal state: ${entry.icon || 'unknown'}`;
        session.updatedAt = now;
        result = { found: true, changed: false, action: 'reconcile', state: session.recoveryState, ...this._sessionView(session) };
        return;
      }
      session.lastTask = {
        taskId: session.activeTaskId || session.lastTask && session.lastTask.taskId || null,
        turnIndex: session.turnIndex,
        status: terminalClass,
        finishedAt: now,
        error: terminalClass === 'failed' ? `stable_history_icon:${entry.icon}` : null,
        terminalEvidence: `stable_history_icon:${entry.icon}`,
        resultUnavailable: terminalClass === 'completed',
      };
      session.activeTaskId = null;
      session.lease = null;
      session.state = 'ready';
      session.recoveryState = terminalClass === 'completed' ? 'reconciled_result_uncollected' : null;
      session.attention = terminalClass === 'completed'
        ? (Number(session.turnIndex) > 1 && !session.responseBaseline
          ? 'This older interrupted turn has no saved reply signature. Inspect the original Agent manually before continuing; automatic collection cannot identify its reply safely.'
          : 'The interrupted turn completed in Cursor, but its reply was not persisted. Use cursor_session_control(action=collect_result) before the next turn.')
        : null;
      if (terminalClass !== 'completed') delete session.responseBaseline;
      session.updatedAt = now;
      result = { found: true, changed: true, action: 'reconcile', state: terminalClass, ...this._sessionView(session) };
    });
    return result;
  }

  async sessionControl(sessionId, options = {}) {
    const id = String(sessionId || '').trim();
    if (!id) throw cursorSessionError('SESSION_REQUIRED', 'session_id must not be empty');
    const action = String(options.action || '').trim().toLowerCase();
    if (!['reconcile', 'collect_result', 'close', 'forget', 'abandon'].includes(action)) {
      throw cursorSessionError('SESSION_ACTION_UNSUPPORTED', 'expected reconcile, collect_result, close, forget, or abandon');
    }
    if (action === 'reconcile' || action === 'collect_result') {
      return this._withWorkspaceAdmission(() => {
        this._assertWorkspaceConfirmed();
        return this._reconcileSession(id, { collectResult: action === 'collect_result' });
      });
    }
    let result;
    updateCursorSessionRegistry(this.sessionFile, (registry) => {
      const session = registry.sessions[id];
      if (!session) {
        result = { found: false, sessionId: id, action };
        return;
      }
      if (action === 'forget') {
        if (options.confirm !== true) throw cursorSessionError('SESSION_CONFIRM_REQUIRED', 'forget requires confirm=true');
        if (session.state !== 'closed') throw cursorSessionError('SESSION_NOT_CLOSED', 'close the session before forgetting it');
        delete registry.sessions[id];
        result = { found: true, changed: true, action, sessionId: id, state: 'forgotten' };
        return;
      }
      if (action === 'abandon') {
        if (options.confirm !== true || options.acknowledgeMayStillWrite !== true || !String(options.reason || '').trim()) {
          throw cursorSessionError('SESSION_ABANDON_CONFIRM_REQUIRED', 'abandon requires confirm=true, acknowledge_may_still_write=true, and a non-empty reason');
        }
        session.lastTask = {
          taskId: session.activeTaskId || session.lastTask && session.lastTask.taskId || null,
          turnIndex: session.turnIndex,
          status: 'abandoned',
          finishedAt: new Date().toISOString(),
          error: String(options.reason).trim(),
          terminalEvidence: 'explicit_session_abandon_acknowledgement',
          resultUnavailable: true,
        };
        session.activeTaskId = null;
        session.lease = null;
        session.state = 'closed';
        session.closedAt = session.lastTask.finishedAt;
        session.updatedAt = session.closedAt;
        session.recoveryState = 'released_unconfirmed';
        session.attention = 'The Bridge mapping was closed without proving that the Cursor Agent stopped; it may still run or write.';
        result = { found: true, changed: true, action, warning: session.attention, ...this._sessionView(session) };
        return;
      }
      if (session.activeTaskId || ['busy', 'creating', 'needs_attention'].includes(session.state)) {
        throw cursorSessionError('SESSION_CLOSE_BLOCKED', 'an active or uncertain Agent must be resolved before close');
      }
      if (session.state === 'closed') {
        result = { found: true, changed: false, action, ...this._sessionView(session) };
        return;
      }
      session.state = 'closed';
      session.closedAt = new Date().toISOString();
      session.updatedAt = session.closedAt;
      result = { found: true, changed: true, action, ...this._sessionView(session) };
    });
    return result;
  }

  async initializeWorkspace(projectPath, options = {}) {
    const result = await this._withWorkspaceAdmission(() => this._initializeWorkspace(projectPath, options));
    return { ...result, workspaceBusy: this._workspacePending > 0 };
  }

  async _initializeWorkspace(projectPath, options = {}) {
    // Finish a prior read-only heal before changing its target or requesting registration.
    if (this._healing) await this._healing.catch(() => {});
    if (this.busy || this.activeCli.size > 0 || this.activeParallel.size > 0 || this.queue.length > 0) {
      throw new Error('cursor_init cannot change workspace while Cursor tasks are queued or running');
    }
    const previousProjectPath = this.projectPath || this._lastLifecycle && this._lastLifecycle.projectPath || null;
    const saved = writeWorkspaceBinding(this.workspaceFile, this.workspaceKey, projectPath);
    this.workspaceConfirmationRequired = false;
    this.projectPath = saved.projectPath;
    this.workspaceSource = 'persistent_init';
    this.workspaceUpdatedAt = saved.updatedAt;
    this._lastLifecycle = null;
    this._lastWorkspaceBinding = null;
    const canonicalInitPath = (value) => {
      const normalized = normalizeWorkspacePath(value);
      return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    };
    if (previousProjectPath && canonicalInitPath(previousProjectPath) !== canonicalInitPath(saved.projectPath)) {
      await this.acpManager?.invalidateWorkspace(previousProjectPath, 'workspace_changed');
    }
    if (this.ccePreferencesView().cceSource === 'cli') {
      const workspace = resolveCliWorkspace(saved.projectPath);
      const preferences = this._effectiveCcePreferences();
      const modelPreference = this._modelPreferenceFor('cce');
      let cli = null;
      try {
        cli = await this._inspectCli(options.signal, { provider: preferences.cliProvider, modelPreference, forceRefresh: true });
        if (cli && (Array.isArray(cli.models) || cli.providerVerification)) {
          verifyCursorCliModelSelection(cli, modelPreference);
        }
      } catch (error) {
        if (error?.code === 'CURSOR_CLI_CANCELLED') throw error;
        const failure = this._classifyCliInitFailure(error, cli);
        if (!failure) throw error;
        return {
          previousProjectPath,
          ...this.workspaceView(),
          ...this.ccePreferencesView(),
          bindingPersisted: true,
          ready: false,
          status: failure.status,
          errorCode: failure.errorCode,
          diagnosticCategory: failure.diagnosticCategory,
          ...(failure.availableModelsSample ? { availableModelsSample: failure.availableModelsSample } : {}),
          message: failure.message,
          nextStep: failure.nextStep,
          retryable: failure.retryable,
          lifecycle: null,
        };
      }
      if (!preferences.cliProvider && process.env.CURSOR_BRIDGE_CCE_CLI_CHILD !== '1') {
        void this.acpManager?.prewarm({ projectPath: saved.projectPath, modelPreference, cli });
      }
      this._lastWorkspaceBinding = {
        ok: true, state: 'workspace_ready', workspace: saved.projectPath,
        environment: 'local', identitySource: 'cursor_cli_workspace',
        roots: [workspace.cwd, ...workspace.additionalRoots], checkedAt: new Date().toISOString(),
      };
      return { previousProjectPath, ...this.workspaceView(), ...this.ccePreferencesView(),
        bindingPersisted: true, ready: true, status: 'ready',
        message: `CCE CLI is ready to use workspace ${saved.projectPath}.`,
        nextStep: 'You can now use cursor_context_engine directly.', lifecycle: null };
    }
    try {
      await this._ensureCursor({ registerWorkspace: true });
    } catch (error) {
      const lifecycle = this._lastLifecycle;
      const recoverableStatuses = new Set([
        'running-no-debug',
        'port-not-cursor',
        'no-exe',
        'timeout',
        'workspace-not-ready',
        'external-launch-required',
        'spawn-blocked',
      ]);
      if (!lifecycle || !recoverableStatuses.has(lifecycle.status)) throw error;
      return {
        previousProjectPath,
        ...this.workspaceView(),
        bindingPersisted: true,
        ready: false,
        status: lifecycle.status,
        message: lifecycleFailureSummary(lifecycle, 'CCE initialization is not complete, but the workspace binding was saved.'),
        nextStep: lifecycle.nextStep || 'Resolve the reported condition, then run the same initialization command again.',
        retryable: lifecycle.retryable !== false,
        lifecycle,
      };
    }
    return {
      previousProjectPath,
      ...this.workspaceView(),
      bindingPersisted: true,
      ready: true,
      status: 'ready',
      message: `CCE is ready to use workspace ${saved.projectPath}.`,
      nextStep: 'You can now use cursor_context_engine or cursor_do directly.',
      lifecycle: this._lastLifecycle,
    };
  }

  async _findAgentsWorkspace(projectPath, { registerWorkspace = false } = {}) {
    if (!projectPath) return null;
    this._lastWorkspaceBinding = null;
    let page;
    try {
      page = await findPage({ purpose: 'fifo', preferAgentsV2: true });
    } catch {
      return null;
    }
    if (!page || page.capabilities && page.capabilities.uiFlavor !== 'agents_v2') return null;
    const c = makeClient(page.webSocketDebuggerUrl);
    try {
      await c.ready;
      let repository = JSON.parse(await evalJS(c, exprInspectWorkspaceRepository(projectPath)) || '{}');
      if (registerWorkspace && repository.state === 'workspace_registration_required') {
        const registration = await this._withUiLock(async () => {
          if (this.busy || this.activeCli.size > 0 || this.activeParallel.size > 0 || this.queue.length > 0) {
            return { ok: false, state: 'workspace_registration_busy', error: 'Cursor tasks became queued or running before registration' };
          }
          return JSON.parse(await evalJS(c, exprRegisterAgentsWorkspace(projectPath, statSync(projectPath).isFile())) || '{}');
        });
        repository = registration;
        if (registration.state === 'workspace_registration_requested') {
          for (let attempt = 0; attempt < 20; attempt++) {
            repository = JSON.parse(await evalJS(c, exprInspectWorkspaceRepository(projectPath)) || '{}');
            if (repository.state !== 'workspace_registration_required') break;
            await sleep(250);
          }
          repository = { ...repository, registration };
        }
      }
      this._lastWorkspaceBinding = { ...repository, checkedAt: new Date().toISOString() };
      if (!repository.ok) return null;
      return {
        targetId: page.id,
        targetUiFlavor: 'agents_v2',
        workspace: repository.workspace,
      };
    } catch (error) {
      this._lastWorkspaceBinding = { ok: false, state: 'workspace_probe_failed', wanted: projectPath, error: String(error.message || error) };
      return null;
    } finally {
      c.close();
    }
  }

  _syncDelegationState() {
    this.delegationEnabled = this.environmentDelegationMode !== 'off';
    this.delegationMode = this.delegationEnabled ? 'on' : 'off';
  }

  delegationView() {
    return {
      delegationMode: this.delegationMode,
      delegationEnabled: this.delegationEnabled,
      environmentLockedOff: this.environmentDelegationMode === 'off',
    };
  }

  _refreshModelPreferences() {
    if (!this.modelPreferencesFile) return false;
    const next = readCursorModelPreferences(this.modelPreferencesFile);
    const prevTargets = JSON.stringify(this.modelPreferences?.targets);
    const changed = JSON.stringify(next) !== JSON.stringify(this.modelPreferences);
    this.modelPreferences = next;
    if (changed && JSON.stringify(next?.targets) !== prevTargets) {
      void this.acpManager?.invalidateAll('model_preferences_changed');
    }
    return changed;
  }

  modelPreferencesView() {
    this._refreshModelPreferences();
    return {
      modelPreferencesFile: this.modelPreferencesFile,
      modelPreferencesPersistAcrossRestart: !!this.modelPreferencesFile,
      modelPreferenceTargets: [...CURSOR_MODEL_TARGETS],
      availableEfforts: [...CURSOR_MODEL_EFFORTS],
      modelPreferences: {
        cce: this.modelPreferences.targets.cce,
        cursor_do: this.modelPreferences.targets.cursor_do,
      },
      modelPreferencesUpdatedAt: this.modelPreferences.updatedAt,
    };
  }

  configureModelPreferences(options = {}) {
    const beforeTargets = JSON.stringify(this.modelPreferences?.targets);
    this.modelPreferences = updateCursorModelPreferences(this.modelPreferencesFile, options);
    if (JSON.stringify(this.modelPreferences?.targets) !== beforeTargets) {
      void this.acpManager?.invalidateAll('model_preferences_changed');
    }
    return this.modelPreferencesView();
  }

  _effectiveCcePreferences() {
    const preferences = readCcePreferences(this.cceSourceFile);
    if (this._defaultCceSource && (!this.cceSourceFile || !existsSync(this.cceSourceFile))) {
      return { ...preferences, source: this._defaultCceSource };
    }
    return preferences;
  }

  ccePreferencesView() {
    const preferences = this._effectiveCcePreferences();
    return { cceSource: preferences.source, cceSourceFile: this.cceSourceFile,
      cceSourcePersistAcrossRestart: !!this.cceSourceFile, cceSourceUpdatedAt: preferences.updatedAt,
      cceCliProvider: localProviderSummary(preferences.cliProvider) };
  }

  configureCcePreferences(options = {}) {
    updateCcePreferences(this.cceSourceFile, options);
    if ((options?.action && options.action !== 'get' && options.action !== 'status')
      || options?.source !== undefined || Object.hasOwn(options || {}, 'cliProvider')) {
      this._invalidateCliInspectCache();
      this._lastCliPrefKey = null;
      void this.acpManager?.invalidateAll('cce_preferences_changed');
    }
    return this.ccePreferencesView();
  }

  _classifyCliInitFailure(error, cli = null) {
    if (!error || error.code === 'CURSOR_CLI_CANCELLED') return null;
    const code = typeof error.code === 'string' && error.code ? error.code : null;
    if (!code || !code.startsWith('CURSOR_CLI_')) return null;
    const category = typeof error.diagnosticCategory === 'string' ? error.diagnosticCategory : null;
    const availableModelsSample = Array.isArray(cli?.models)
      ? cli.models.slice(0, 12).map((model) => ({ id: model.id, name: model.name }))
      : undefined;
    let status = 'cli-preflight-failed';
    let nextStep = 'Run cursor_cce(action="doctor") to inspect CLI readiness, or switch CCE to IDE with cursor_cce(action="set", source="ide").';
    if (code === 'CURSOR_CLI_UNAVAILABLE') {
      status = 'cli-unavailable';
      nextStep = 'Install Cursor Agent CLI (cursor-agent / agent) on PATH or set CURSOR_BRIDGE_CLI_PATH, then run cursor_cce(action="doctor"), or switch with cursor_cce(action="set", source="ide").';
    } else if (code === 'CURSOR_CLI_LAUNCHER_UNSUPPORTED') {
      status = 'cli-launcher-unsupported';
      nextStep = 'Point CURSOR_BRIDGE_CLI_PATH to a supported Cursor CLI launcher, then re-run cursor_init or switch with cursor_cce(action="set", source="ide").';
    } else if (code === 'CURSOR_CLI_WRONG_BRAND') {
      status = 'cli-wrong-brand';
      nextStep = 'The resolved CLI launcher is not official Cursor Agent CLI. Fix PATH / CURSOR_BRIDGE_CLI_PATH or switch with cursor_cce(action="set", source="ide").';
    } else if (code === 'CURSOR_CLI_MODELS_UNAVAILABLE') {
      status = 'cli-models-unavailable';
      nextStep = 'Verify Cursor CLI authentication ("agent login" / "cursor-agent login") and run cursor_cce(action="doctor"), or switch with cursor_cce(action="set", source="ide").';
    } else if (code === 'CURSOR_CLI_MODEL_REQUIRED') {
      status = 'cli-model-required';
      nextStep = 'Configure an explicit CCE model and effort via cursor_model(action="set", target="cce", model="...", effort="medium"), then re-run cursor_init.';
    } else if (code === 'CURSOR_CLI_MODEL_UNAVAILABLE') {
      status = 'cli-model-unavailable';
      nextStep = 'Select one of the advertised CLI models using cursor_model(action="set", target="cce", model="...", effort="..."), then re-run cursor_init.';
    } else if (code === 'CURSOR_CLI_EXIT_ERROR') {
      if (category === 'auth') {
        status = 'cli-auth-required';
        nextStep = 'Sign in to Cursor CLI (for example "agent login" / "cursor-agent login"), then run cursor_cce(action="doctor") or re-run cursor_init.';
      } else if (category === 'trust') {
        status = 'cli-workspace-untrusted';
        nextStep = 'Confirm workspace trust in Cursor CLI, then re-run cursor_init.';
      } else if (category === 'network' || category === 'timeout' || category === 'rate_limit') {
        status = 'cli-network-error';
        nextStep = 'Check network connectivity and retry shortly, or run cursor_cce(action="doctor").';
      }
    } else if (code.startsWith('CURSOR_CLI_PROVIDER_')) {
      status = 'cli-provider-unavailable';
      nextStep = 'Check local cli_provider paths, base_url, api_key_file, and preload helper with cursor_cce(action="doctor"), or clear cli_provider.';
    } else if (code === 'CURSOR_CLI_PROTOCOL_ERROR') {
      status = 'cli-protocol-error';
    }
    return {
      status,
      errorCode: code,
      diagnosticCategory: category,
      availableModelsSample: availableModelsSample?.length ? availableModelsSample : undefined,
      message: error.message || 'CCE CLI initialization is not complete, but the workspace binding was saved.',
      nextStep,
      retryable: true,
    };
  }

  async diagnoseCce(options = {}) {
    const preferences = this._effectiveCcePreferences();
    const modelPreference = this._modelPreferenceFor('cce');
    const workspaceView = this.workspaceView();
    let workspaceValid = null;
    let workspaceRoots = null;
    let workspaceError = null;
    if (workspaceView.projectPath) {
      try {
        const resolved = resolveCliWorkspace(workspaceView.projectPath);
        workspaceValid = true;
        workspaceRoots = [resolved.cwd, ...resolved.additionalRoots];
      } catch (error) {
        workspaceValid = false;
        workspaceError = { code: error?.code || 'WORKSPACE_PATH_INVALID', message: error?.message || String(error) };
      }
    }
    if (preferences.source !== 'cli') {
      const ready = Boolean(workspaceView.initialized && !workspaceView.workspaceConfirmationRequired && workspaceValid !== false);
      return {
        ok: workspaceValid !== false,
        action: 'doctor',
        ready,
        status: workspaceValid === false
          ? 'workspace-invalid'
          : (ready ? 'ide-configured' : 'workspace-initialization-required'),
        ...this.ccePreferencesView(),
        modelPreference,
        workspace: {
          projectPath: workspaceView.projectPath,
          initialized: workspaceView.initialized,
          workspaceConfirmationRequired: workspaceView.workspaceConfirmationRequired,
          valid: workspaceValid,
          roots: workspaceRoots,
          error: workspaceError,
        },
        cli: null,
        acp: this.acpManager?.status?.() || null,
        message: 'CCE is currently configured to use Cursor IDE/Agents (ide).',
        nextStep: 'Run cursor_init to verify Cursor IDE/Agents connectivity, or switch to CCE CLI via cursor_cce(action="set", source="cli").',
      };
    }
    const identity = preferences.cliProvider
      ? null
      : await this.cliIdentityReader({ env: options.env }).catch((error) => ({
        available: false,
        key: null,
        reason: error?.code || 'CURSOR_CLI_UNAVAILABLE',
      }));
    let cli = null;
    let inspectionError = null;
    try {
      cli = await this._inspectCli(options.signal, {
        env: options.env,
        provider: preferences.cliProvider,
        modelPreference,
        forceRefresh: options.forceRefresh === true,
      });
    } catch (error) {
      if (error?.code === 'CURSOR_CLI_CANCELLED') throw error;
      inspectionError = error;
    }
    let modelSelection = null;
    let modelError = null;
    if (!inspectionError && cli && (Array.isArray(cli.models) || cli.providerVerification)) {
      try {
        modelSelection = verifyCursorCliModelSelection(cli, modelPreference);
      } catch (error) {
        modelError = error;
      }
    } else if (!inspectionError && (!modelPreference?.model || !modelPreference?.effort)) {
      modelError = Object.assign(new Error('An explicit named model and effort are required'), {
        code: 'CURSOR_CLI_MODEL_REQUIRED',
      });
    }
    const preloadFile = fileURLToPath(new URL('./cursor-cli-provider-preload.mjs', import.meta.url));
    const preloadPresent = existsSync(preloadFile);
    const cliFailure = inspectionError || modelError;
    const primaryError = cliFailure || (workspaceValid === false ? workspaceError : null);
    const classification = cliFailure ? this._classifyCliInitFailure(cliFailure, cli) : null;
    const ready = Boolean(
      !primaryError
      && workspaceView.projectPath
      && workspaceValid !== false
      && !workspaceView.workspaceConfirmationRequired
    );
    return {
      ok: !cliFailure && workspaceValid !== false,
      action: 'doctor',
      ready,
      status: primaryError
        ? (classification?.status || 'workspace-invalid')
        : (ready ? 'ready' : 'workspace-initialization-required'),
      ...this.ccePreferencesView(),
      modelPreference,
      modelSelection: modelSelection ? {
        cliModel: modelSelection.selected?.id || null,
        displayName: modelSelection.selected?.name || null,
        requestedModel: modelSelection.base,
        effort: modelSelection.effort,
      } : null,
      availableModelsSample: Array.isArray(cli?.models)
        ? cli.models.slice(0, 12).map((model) => ({ id: model.id, name: model.name }))
        : null,
      availableModelCount: Array.isArray(cli?.models) ? cli.models.length : null,
      launcher: cli?.launcher
        ? { command: cli.launcher.command, wrapper: cli.launcher.wrapper || null }
        : (identity?.launcher ? { command: identity.launcher.command, wrapper: identity.launcher.wrapper || null } : null),
      identity: identity ? { available: !!identity.available, key: identity.key || null, reason: identity.reason || null } : null,
      providerPreloadPresent: preloadPresent,
      inspectStats: { ...this.cliInspectStats },
      acp: this.acpManager?.status?.() || null,
      workspace: {
        projectPath: workspaceView.projectPath,
        initialized: workspaceView.initialized,
        workspaceConfirmationRequired: workspaceView.workspaceConfirmationRequired,
        valid: workspaceValid,
        roots: workspaceRoots,
        error: workspaceError,
      },
      ...(classification ? {
        errorCode: classification.errorCode,
        diagnosticCategory: classification.diagnosticCategory,
        message: classification.message,
        nextStep: classification.nextStep,
      } : {
        errorCode: workspaceError?.code || null,
        diagnosticCategory: null,
        message: ready
          ? 'CCE CLI diagnostics passed cleanly.'
          : (workspaceError?.message || 'CLI checks passed. Workspace is not bound yet.'),
        nextStep: ready
          ? 'You can call cursor_context_engine directly.'
          : (workspaceError ? 'Pass a valid local workspace directory to cursor_init.' : 'Run cursor_init with your project directory before calling cursor_context_engine.'),
      }),
    };
  }

  _invalidateCliInspectCache() {
    if (this.cliInspectCache) {
      this.cliInspectCache = null;
      this.cliInspectStats.invalidations += 1;
    }
    this.cliInspectInFlight = null;
  }

  _runUncachedCliInspection(signal, options = {}) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (this.cliClosing || signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    const inspection = { controller, promise: null };
    inspection.promise = Promise.resolve().then(() => {
      if (controller.signal.aborted) throw Object.assign(new Error('CCE CLI inspection cancelled'), {
        code: 'CURSOR_CLI_CANCELLED', cancelled: true, confirmedNotSent: true, confirmedTerminal: true,
      });
      return this.cliInspector({ ...options, signal: controller.signal });
    });
    this.cliInspections.add(inspection);
    return inspection.promise.then(metadata => {
      if (this.cliClosing || controller.signal.aborted) throw Object.assign(new Error('CCE CLI inspection cancelled before submission'), {
        code: 'CURSOR_CLI_CANCELLED', cancelled: true, confirmedNotSent: true, confirmedTerminal: true,
      });
      this.cliMetadata = { available: true, checkedAt: new Date().toISOString() };
      return metadata;
    }).catch(error => {
      if (!controller.signal.aborted && !this.cliClosing) this.cliMetadata = { available: false, checkedAt: new Date().toISOString(), errorCode: error.code || 'CURSOR_CLI_ERROR' };
      throw error;
    }).finally(() => {
      this.cliInspections.delete(inspection);
      signal?.removeEventListener('abort', cancel);
    });
  }

  shouldPrewarmIde() {
    if (process.env.CURSOR_BRIDGE_CCE_CLI_CHILD === '1') return false;
    try { return this.ccePreferencesView().cceSource === 'ide'; }
    catch (error) {
      console.error(`[cursor-bridge] CCE source configuration needs repair: ${error.message}`);
      return false;
    }
  }

  async _inspectCli(signal, options = {}) {
    if (this.cliClosing || signal?.aborted) {
      throw Object.assign(new Error('CCE CLI inspection cancelled'), {
        code: 'CURSOR_CLI_CANCELLED', cancelled: true, confirmedNotSent: true, confirmedTerminal: true,
      });
    }
    if (options.provider) {
      this._invalidateCliInspectCache();
      return this._runUncachedCliInspection(signal, options);
    }

    const ttlMs = readCliInspectTtlMs(options.env);
    if (options.forceRefresh) {
      this._invalidateCliInspectCache();
    } else if (ttlMs > 0 && this.cliInspectCache && !this.cliInspectInFlight) {
      const ageMs = Date.now() - this.cliInspectCache.cachedAtMs;
      if (ageMs >= 0 && ageMs < ttlMs) {
        const identity = await this.cliIdentityReader({ env: options.env }).catch(() => ({ key: null }));
        if (this.cliClosing || signal?.aborted) {
          throw Object.assign(new Error('CCE CLI inspection cancelled'), {
            code: 'CURSOR_CLI_CANCELLED', cancelled: true, confirmedNotSent: true, confirmedTerminal: true,
          });
        }
        if (identity?.key && this.cliInspectCache && identity.key === this.cliInspectCache.identityKey
          && (Date.now() - this.cliInspectCache.cachedAtMs) < ttlMs) {
          this.cliInspectStats.hits += 1;
          return this.cliInspectCache.metadata;
        }
      }
      this._invalidateCliInspectCache();
    }

    let flight = (!options.forceRefresh && this.cliInspectInFlight) || null;
    if (!flight) {
      this.cliInspectStats.misses += 1;
      const controller = new AbortController();
      const inspection = { controller, promise: null };
      const waiters = new Set();
      flight = { controller, inspection, waiters, promise: null };
      if (!options.forceRefresh) this.cliInspectInFlight = flight;
      inspection.promise = Promise.resolve().then(async () => {
        if (this.cliClosing || controller.signal.aborted) {
          throw Object.assign(new Error('CCE CLI inspection cancelled'), {
            code: 'CURSOR_CLI_CANCELLED', cancelled: true, confirmedNotSent: true, confirmedTerminal: true,
          });
        }
        const identityBefore = await this.cliIdentityReader({ env: options.env }).catch(() => ({ key: null }));
        if (this.cliClosing || controller.signal.aborted) {
          throw Object.assign(new Error('CCE CLI inspection cancelled'), {
            code: 'CURSOR_CLI_CANCELLED', cancelled: true, confirmedNotSent: true, confirmedTerminal: true,
          });
        }
        const metadata = await this.cliInspector({ ...options, signal: controller.signal });
        if (this.cliClosing || controller.signal.aborted) {
          throw Object.assign(new Error('CCE CLI inspection cancelled before submission'), {
            code: 'CURSOR_CLI_CANCELLED', cancelled: true, confirmedNotSent: true, confirmedTerminal: true,
          });
        }
        if (readCliInspectTtlMs(options.env) > 0 && identityBefore?.key) {
          this.cliInspectCache = { metadata, identityKey: identityBefore.key, cachedAtMs: Date.now() };
        }
        this.cliMetadata = { available: true, checkedAt: new Date().toISOString() };
        return metadata;
      }).catch(error => {
        if (!controller.signal.aborted && !this.cliClosing) {
          this.cliMetadata = { available: false, checkedAt: new Date().toISOString(), errorCode: error.code || 'CURSOR_CLI_ERROR' };
        }
        throw error;
      }).finally(() => {
        this.cliInspections.delete(inspection);
        if (this.cliInspectInFlight === flight) this.cliInspectInFlight = null;
      });
      this.cliInspections.add(inspection);
      flight.promise = inspection.promise;
    }

    const waiter = {};
    flight.waiters.add(waiter);
    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      const cleanup = () => {
        flight.waiters.delete(waiter);
        signal?.removeEventListener('abort', onCallerAbort);
      };
      const onCallerAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (flight.waiters.size === 0 || this.cliClosing) flight.controller.abort();
        rejectPromise(Object.assign(new Error('CCE CLI inspection cancelled'), {
          code: 'CURSOR_CLI_CANCELLED', cancelled: true, confirmedNotSent: true, confirmedTerminal: true,
        }));
      };
      if (this.cliClosing || signal?.aborted) {
        onCallerAbort();
        return;
      }
      signal?.addEventListener('abort', onCallerAbort, { once: true });
      flight.promise.then(
        value => { if (settled) return; settled = true; cleanup(); resolvePromise(value); },
        err => { if (settled) return; settled = true; cleanup(); rejectPromise(err); },
      );
    });
  }

  _modelPreferenceFor(target) {
    this._refreshModelPreferences();
    const preference = this.modelPreferences.targets[target];
    return preference ? { ...preference } : null;
  }

  _refreshPersistedRuntimeMode() {
    if (!this.runtimeFile || this.runtimeModeScope === 'session' || this.runtimeModeScope === 'constructor') {
      return false;
    }
    const persisted = readPersistedCursorRuntimeMode(this.runtimeFile);
    if (!persisted) return false;
    const changed = this.runtimeMode !== persisted
      || this.runtimeModeSource !== 'persistent'
      || this.runtimeModeScope !== 'persistent';
    this.persistedRuntimeMode = persisted;
    if (changed) {
      this.runtimeMode = persisted;
      this.runtimeModeSource = 'persistent';
      this.runtimeModeScope = 'persistent';
    }
    return changed;
  }

  runtimeModeView() {
    this._refreshPersistedRuntimeMode();
    const restartMode = this.persistedRuntimeMode || this.runtimeModeDefault;
    const modeStored = this.runtimeModeScope === 'persistent'
      && this.persistedRuntimeMode === this.runtimeMode;
    return {
      runtimeMode: this.runtimeMode,
      runtimeModeSource: this.runtimeModeSource,
      runtimeModeScope: this.runtimeModeScope,
      runtimeModeDefault: this.runtimeModeDefault,
      persistedRuntimeMode: this.persistedRuntimeMode,
      runtimeFile: this.runtimeFile,
      modeStored,
      persistsAcrossRestart: this.runtimeMode === restartMode,
      restartMode,
      availableRuntimeModes: [...CURSOR_RUNTIME_MODES],
      platformWindowControl: process.platform === 'win32' ? 'supported' : 'unsupported',
      startupBehavior: cursorStartupBehavior(this.runtimeMode),
      minimalModeWarning: this.runtimeMode === 'minimal'
        ? 'Cursor windows are continuously hidden. Switch CCE to normal mode before using the Cursor interface.'
        : null,
      lastPresentation: this._lastPresentation,
    };
  }

  async applyRuntimePresentation(action, { scope = 'process' } = {}) {
    const normalizedAction = String(action || '').trim().toLowerCase();
    if (!['hide', 'show'].includes(normalizedAction)) {
      throw new Error('cursor_runtime action supports hide or show');
    }
    const result = setCursorWindowPresentation({
      action: normalizedAction,
      port: CDP_PORT,
      scope,
    });
    this._lastPresentation = { ...result, at: new Date().toISOString() };
    return this._lastPresentation;
  }

  async recoverNormalAgentsPresentation(lifecycle = this._lastLifecycle, now = Date.now()) {
    if (!shouldRecoverNormalAgentsPresentation({
      runtimeMode: this.runtimeMode,
      workspaceAction: lifecycle?.workspaceAction,
      cursorPid: lifecycle?.cursorPid,
      lastPresentation: this._lastPresentation,
      now,
    })) {
      return null;
    }
    const presentation = await this.applyRuntimePresentation('show', { scope: 'agents' });
    if (lifecycle && typeof lifecycle === 'object') lifecycle.presentation = presentation;
    return presentation;
  }

  async setRuntimeMode(value, scope = 'persistent') {
    const normalizedScope = String(scope || 'persistent').trim().toLowerCase();
    if (!['persistent', 'session'].includes(normalizedScope)) {
      throw new Error('cursor_runtime supports scope=persistent or scope=session');
    }
    const normalized = normalizeCursorRuntimeMode(value, '');
    if (!CURSOR_RUNTIME_MODES.includes(normalized)) throw new Error(`unsupported Cursor runtime mode: ${value}`);
    if (normalizedScope === 'persistent') writePersistedCursorRuntimeMode(this.runtimeFile, normalized);
    const previousMode = this.runtimeMode;
    this.runtimeMode = normalized;
    this.runtimeModeSource = normalizedScope === 'persistent' ? 'persistent' : 'runtime';
    this.runtimeModeScope = normalizedScope;
    if (normalizedScope === 'persistent') this.persistedRuntimeMode = normalized;
    const presentation = await this.applyRuntimePresentation(normalized === 'minimal' ? 'hide' : 'show');
    return {
      previousMode,
      ...this.runtimeModeView(),
      presentation,
      recovery: normalized === 'minimal'
        ? 'Switch CCE to normal mode before opening Cursor manually.'
        : null,
    };
  }

  async contextEngine(query, options = {}) {
    if (process.env.CURSOR_BRIDGE_CCE_CLI_CHILD === '1') {
      throw cursorSessionError('CURSOR_CCE_RECURSION', 'A CCE CLI child must use its own retrieval tools instead of calling CCE again');
    }
    const text = String(query || '').trim();
    if (!text) throw new Error('query must not be empty');
    if (text.length > 20000) throw new Error('query exceeds the 20,000-character limit');
    const requestContext = normalizeRequestContext(options.requestContext);
    const job = await this._withWorkspaceAdmission(async () => {
      this._assertWorkspaceConfirmed(options.workspacePath);
      if (this._hasGlobalReservation()) {
        throw new Error('A global Cursor reservation has an unconfirmed Stop state; resolve blockingTaskIds from cursor_status first');
      }
      const preferences = this._effectiveCcePreferences();
      const source = preferences.source;
      const prefKey = `${source}|${preferences.cliProvider ? JSON.stringify(preferences.cliProvider) : 'official'}`;
      if (this._lastCliPrefKey && this._lastCliPrefKey !== prefKey) {
        this._invalidateCliInspectCache();
        void this.acpManager?.invalidateAll('cce_preferences_changed');
      }
      this._lastCliPrefKey = prefKey;
      const modelPreference = this._modelPreferenceFor('cce');
      let cli;
      if (source === 'ide') await this._ensureCursor();
      else {
        const projectPath = this.projectPath || this._lastLifecycle?.projectPath;
        if (!projectPath) throw this._workspaceRecoveryError('WORKSPACE_INITIALIZATION_REQUIRED', 'Run cursor_init with the intended project before submitting CCE CLI work.', options.workspacePath);
        resolveCliWorkspace(projectPath);
        cli = await this._inspectCli(options.signal, { provider: preferences.cliProvider, modelPreference });
      }
      this._assertWorkspaceConfirmed(options.workspacePath);
      if (source === 'cli' && (this.cliClosing || options.signal?.aborted)) {
        throw Object.assign(new Error('CCE CLI request cancelled before submission'), {
          code: 'CURSOR_CLI_CANCELLED', cancelled: true, stopConfirmed: true, confirmedTerminal: true, confirmedNotSent: true,
        });
      }
      return this._enqueue('context_engine', buildContextEnginePrompt(text, requestContext), {
        requestContext,
        timeoutMs: QUERY_TIMEOUT,
        newChat: true,
        execution: 'fifo',
        readOnly: true,
        allowedPaths: [],
        modelPreference,
        projectPath: source === 'cli' ? this.projectPath || this._lastLifecycle?.projectPath : this._lastLifecycle?.projectPath || this.projectPath || null,
        cceSource: source,
        cli,
      });
    });
    const cancel = () => {
      if (job.cceSource !== 'cli' || isTerminalTask(job)) return;
      job.cancelRequested = true;
      job.cancelReason = 'CCE CLI request cancelled';
      if (job.status === 'queued') this._cancelJob(job, job.cancelReason, { underlyingStopConfirmed: true });
      else job.cliAbortController?.abort();
    };
    if (options.signal?.aborted) cancel();
    else options.signal?.addEventListener('abort', cancel, { once: true });
    try {
      const result = normalizeCceSearchResult(await job.promise);
      this._markTaskResultCollected(job);
      return result;
    } finally { options.signal?.removeEventListener('abort', cancel); }
  }

  // Unlisted compatibility aliases for clients that cached the pre-3.0 tool surface.
  async search(query) { return this.contextEngine(query); }
  async searchDeep(query) { return this.contextEngine(query); }

  async doTask(prompt, options = {}) {
    const admitted = await this._withWorkspaceAdmission(() => this._prepareTask(prompt, options));
    if (admitted.duplicate) return admitted.response;
    const job = admitted.job;
    if (options.background !== false) return this._compactTaskView(job);
    await job.promise;
    return this._collectedTaskView(job);
  }

  async _prepareTask(prompt, options = {}) {
    if (process.env.CURSOR_BRIDGE_CCE_CLI_CHILD === '1') {
      throw cursorSessionError('CURSOR_CCE_RECURSION', 'A CCE CLI child cannot delegate another Bridge task');
    }
    if (!this.delegationEnabled) {
      throw new Error('cursor_do is disabled by CURSOR_BRIDGE_DELEGATION=off; restart the MCP server without that setting to enable delegation');
    }
    const text = String(prompt || '').trim();
    if (!text) throw new Error('prompt must not be empty');
    if (text.length > 100000) throw new Error('prompt exceeds the 100,000-character limit');
    const requestContext = normalizeRequestContext(options.requestContext);
    this._assertWorkspaceConfirmed(options.workspacePath);
    if (this._hasGlobalReservation()) {
      throw new Error('A global Cursor reservation has an unconfirmed Stop state; no new task may be submitted until it is explicitly recovered or released');
    }
    const sessionMode = normalizeCursorSessionMode(options.sessionMode, 'isolated');
    if (!sessionMode) {
      throw cursorSessionError('SESSION_MODE_INVALID', `expected ${CURSOR_SESSION_MODES.join(', ')}`);
    }
    const sessionId = String(options.sessionId || '').trim();
    if (sessionMode === 'continue' && !sessionId) {
      throw cursorSessionError('SESSION_REQUIRED', 'session_mode=continue requires session_id');
    }
    if (sessionMode !== 'continue' && sessionId) {
      throw cursorSessionError('SESSION_ID_UNEXPECTED', 'session_id is accepted only with session_mode=continue');
    }
    const requestId = normalizeSessionRequestId(options.requestId);
    if (sessionMode === 'isolated' && requestId) {
      throw cursorSessionError('SESSION_REQUEST_ID_UNEXPECTED', 'request_id is accepted only for a persistent session turn');
    }

    const execution = String(options.execution || (sessionMode === 'isolated' ? 'fifo' : 'parallel_agent'));
    if (execution !== 'fifo' && execution !== 'parallel_agent') {
      throw new Error(`Unsupported execution value ${execution}; expected fifo or parallel_agent`);
    }
    if (sessionMode !== 'isolated' && execution !== 'parallel_agent') {
      throw cursorSessionError('SESSION_EXECUTION_INVALID', 'persistent sessions require execution=parallel_agent and never fall back to FIFO');
    }
    const readOnly = options.readOnly === true;
    const requestedTimeoutMs = Number(options.timeoutMs ?? 600000);
    if (!Number.isFinite(requestedTimeoutMs)) throw new Error('timeout_ms must be finite');
    const timeoutMs = Math.max(30000, Math.min(14400000, requestedTimeoutMs));
    const allowedPaths = Array.isArray(options.allowedPaths)
      ? options.allowedPaths.map((x) => String(x).trim()).filter(Boolean)
      : [];
    if (readOnly && allowedPaths.length > 0) {
      throw new Error('read_only=true cannot be combined with allowed_paths because a read-only task cannot declare a write scope');
    }
    if (execution === 'parallel_agent' && !readOnly && allowedPaths.length === 0) {
      throw new Error('A parallel_agent write task must provide allowed_paths; set read_only=true explicitly for a read-only task');
    }
    if (execution === 'parallel_agent' && !readOnly) {
      this._validateParallelAllowedPaths(allowedPaths);
      this._assertNoParallelPathConflict(allowedPaths);
    }
    if (sessionMode === 'continue' && options.readOnlySpecified !== true && options.allowedPathsSpecified !== true) {
      throw cursorSessionError('SESSION_SCOPE_REQUIRED', 'repeat read_only=true or an allowed_paths subset for every continued turn');
    }

    await this._ensureCursor();
    this._assertWorkspaceConfirmed(options.workspacePath);
    const projectPath = this._lastLifecycle && this._lastLifecycle.projectPath || this.projectPath || null;
    if (sessionMode !== 'isolated' && !projectPath) {
      throw cursorSessionError('SESSION_WORKSPACE_REQUIRED', 'initialize one workspace before creating or continuing a session');
    }

    const contract = String(options.completionContract || '').trim();
    let fullPrompt = buildRequestContextHeader(requestContext) + '\n\nTask:\n' + text + DO_LANGUAGE_CONTRACT;
    if (readOnly) fullPrompt += '\n\nRead-only boundary: Do not modify, create, or delete files, and do not run commands that change workspace state.';
    if (allowedPaths.length > 0) {
      fullPrompt += '\n\nAllowed modification scope (do not cross this boundary):\n' + allowedPaths.map((x) => '- ' + x).join('\n');
    }
    fullPrompt += contract ? '\n\nAcceptance and reporting contract:\n' + contract : DO_DEFAULT_CONTRACT;

    const taskId = this._nextTaskId();
    let session = null;
    let duplicate = false;
    let modelPreference = this._modelPreferenceFor('cursor_do');
    if (sessionMode === 'create') {
      session = this._claimNewSession({
        taskId,
        projectPath,
        readOnly,
        allowedPaths,
        modelPreference,
        requestId,
        timeoutMs,
      });
    } else if (sessionMode === 'continue') {
      const claimed = this._claimExistingSession({
        sessionId,
        taskId,
        projectPath,
        readOnly,
        allowedPaths,
        requestId,
        timeoutMs,
      });
      session = claimed.session;
      duplicate = claimed.duplicate === true;
      modelPreference = session.modelPreference || null;
      if (duplicate) {
        const existing = this.tasks.get(session.activeTaskId || session.lastTask && session.lastTask.taskId || '');
        const response = existing
          ? { duplicate: true, ...(options.background === false
            ? this._collectedTaskView(existing)
            : this._compactTaskView(existing)) }
          : { duplicate: true, ...this._sessionView(session) };
        return { duplicate: true, response };
      }
    }

    const job = this._enqueue('do', fullPrompt, {
      requestContext,
      taskId,
      timeoutMs,
      requestedTimeoutMs,
      newChat: sessionMode !== 'continue',
      execution,
      readOnly,
      allowedPaths,
      preferLegacyUi: options.preferLegacyUi === true,
      modelPreference,
      projectPath,
      sessionMode,
      sessionId: session && session.id || null,
      sessionTurn: session && session.turnIndex || null,
      sessionEpoch: session && session.epoch || null,
      sessionState: session && session.state || null,
      requestId,
      agentId: sessionMode === 'continue' ? session && session.agentId : null,
      agentLabel: sessionMode === 'continue' ? session && session.agentLabel : null,
    });
    return { job };
  }

  _assertNoParallelPathConflict(allowedPaths) {
    if (this._hasGlobalReservation()) {
      throw new Error('A global Cursor reservation has an unconfirmed Stop state; no new parallel_agent write task may be submitted');
    }
    const live = [...this.tasks.values()].filter((job) =>
      job.execution === 'parallel_agent' && !job.readOnly && !isTerminalTask(job));
    for (const job of live) {
      const overlap = allowedPaths.some((a) => job.allowedPaths.some((b) => pathsOverlap(a, b)));
      if (overlap) throw new Error(`parallel_agent allowed_paths overlap task ${job.id}; use fifo or split the work into non-overlapping paths`);
    }
  }

  _validateParallelAllowedPaths(allowedPaths) {
    for (const raw of allowedPaths) {
      const slash = String(raw).replace(/\\/g, '/');
      if (/[*?\[\]{}!]/.test(slash)) throw new Error(`parallel_agent allowed_paths do not accept globs: ${raw}`);
      if (/^[a-zA-Z]:\//.test(slash) || slash.startsWith('/')) {
        throw new Error(`parallel_agent allowed_paths must use workspace-relative paths: ${raw}`);
      }
      const normalized = normalizeAllowedPath(slash);
      if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
        throw new Error(`parallel_agent allowed_paths must not be empty or escape the workspace: ${raw}`);
      }
    }
  }

  _nextTaskId() {
    return `cursor-${Date.now().toString(36)}-${this.nextTaskId++}`;
  }

  _enqueue(kind, prompt, options) {
    this._ensureTaskCapacity();
    const id = options.taskId || this._nextTaskId();
    let resolvePromise;
    let rejectPromise;
    const promise = new Promise((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    promise.catch(() => {});
    const job = {
      id,
      kind,
      prompt,
      requestContext: options.requestContext || normalizeRequestContext(),
      timeoutMs: options.timeoutMs,
      requestedTimeoutMs: options.requestedTimeoutMs ?? options.timeoutMs,
      newChat: options.newChat,
      preferLegacyUi: options.preferLegacyUi === true,
      execution: options.execution || 'fifo',
      effectiveExecution: options.execution || 'fifo',
      readOnly: options.readOnly === true,
      allowedPaths: options.allowedPaths || [],
      modelPreference: options.modelPreference ? { ...options.modelPreference } : null,
      modelSelection: options.modelPreference ? { configured: true, applied: false, ...options.modelPreference } : null,
      cceSource: options.cceSource || null,
      cli: options.cli || null,
      cliSessionId: null,
      projectPath: options.projectPath || this._lastLifecycle && this._lastLifecycle.projectPath || this.projectPath || null,
      sessionMode: options.sessionMode || 'isolated',
      sessionId: options.sessionId || null,
      sessionTurn: options.sessionTurn || null,
      sessionEpoch: options.sessionEpoch || null,
      sessionState: options.sessionState || null,
      requestId: options.requestId || null,
      responseBaseline: null,
      status: 'queued',
      phase: 'queued',
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      sentAt: null,
      agentId: options.agentId || null,
      provisionalAgentId: null,
      agentLabel: options.agentLabel || null,
      targetId: null,
      targetUiFlavor: null,
      fallbackReason: null,
      result: null,
      resultCollectedAt: null,
      waitDeadlineAt: null,
      error: null,
      cancelRequested: false,
      cancelReason: null,
      underlyingStopConfirmed: null,
      orphanedAt: null,
      lastRecoveryAt: null,
      recoveryState: null,
      monitorAttached: false,
      monitorGeneration: 0,
      monitorPromise: null,
      resultUnavailable: false,
      terminalEvidence: null,
      providerError: null,
      uiDiagnostic: null,
      sendState: 'not_sent',
      reservationScope: null,
      controlTail: Promise.resolve(),
      settled: false,
      promise,
      resolve: resolvePromise,
      reject: rejectPromise,
    };
    this.tasks.set(id, job);
    this.queue.push(job);
    this._trimTasks();
    this._drain();
    return job;
  }

  _finishJob(job, result) {
    if (isTerminalTask(job)) return;
    job.result = result;
    job.status = 'completed';
    job.phase = 'completed';
    job.finishedAt = new Date().toISOString();
    job.recoveryState = null;
    job.cancelRequested = false;
    job.resultUnavailable = false;
    this._safeSettleSessionJob(job, 'completed');
    if (!job.settled) {
      job.settled = true;
      job.resolve(result);
    }
  }

  _failJob(job, error) {
    if (isTerminalTask(job)) return;
    const e = error instanceof Error ? error : new Error(String(error));
    job.error = e.message;
    if (e.workspaceBindingFailure) job.workspaceBinding = e.workspaceBindingFailure;
    if (e.providerError) job.providerError = e.providerError;
    if (e.uiDiagnostic) job.uiDiagnostic = e.uiDiagnostic;
    if (e.terminalEvidence) job.terminalEvidence = e.terminalEvidence;
    job.status = 'failed';
    job.phase = 'failed';
    job.finishedAt = new Date().toISOString();
    job.recoveryState = null;
    job.cancelRequested = false;
    job.reservationScope = null;
    this._safeSettleSessionJob(job, 'failed');
    if (!job.settled) {
      job.settled = true;
      job.reject(e);
    }
  }

  _cancelJob(job, reason, options = {}) {
    if (isTerminalTask(job)) return this._taskView(job, true);
    const message = String(reason || 'Task cancelled').trim() || 'Task cancelled';
    this.queue = this.queue.filter((candidate) => candidate.id !== job.id);
    this.activeCli.delete(job.id);
    this.activeParallel.delete(job.id);
    this._invalidateParallelMonitor(job);
    job.cancelRequested = false;
    job.cancelReason = message;
    job.underlyingStopConfirmed = options.underlyingStopConfirmed === true;
    job.status = 'cancelled';
    job.phase = 'cancelled';
    job.error = message;
    job.finishedAt = new Date().toISOString();
    job.recoveryState = options.underlyingStopConfirmed === true ? 'stopped' : 'released_unconfirmed';
    job.reservationScope = null;
    this._safeSettleSessionJob(job, 'cancelled', {
      needsAttention: options.underlyingStopConfirmed !== true && job.sendState === 'sent',
      attention: 'Cancellation did not prove that the exact Cursor Agent stopped.',
    });
    if (!job.settled) {
      job.settled = true;
      const error = new Error(message);
      if (job.cceSource === 'cli') Object.assign(error, {
        code: 'CURSOR_CLI_CANCELLED', taskId: job.id, cancelled: true,
        confirmedTerminal: job.underlyingStopConfirmed, stopConfirmed: job.underlyingStopConfirmed,
        confirmedNotSent: job.sendState === 'not_sent',
      });
      job.reject(error);
    }
    if (options.wake !== false) {
      this._drain();
      this._maybeRestoreParallelOrigin();
    }
    return this._taskView(job, true);
  }

  _orphanParallelJob(job, error) {
    if (isTerminalTask(job)) return;
    const e = error instanceof Error ? error : new Error(String(error));
    job.error = e.message;
    job.status = 'needs_attention';
    job.phase = 'orphaned';
    job.finishedAt = null;
    job.orphanedAt = job.orphanedAt || new Date().toISOString();
    job.recoveryState = 'unverified';
    job.reservationScope = job.execution === 'parallel_agent' && job.agentId
      ? (job.readOnly ? 'agent' : 'paths')
      : 'global';
    // 保留在 activeParallel：真实 Cursor Agent 可能仍在运行。未绑定身份或 FIFO 孤儿使用全局占用。
    this.activeParallel.set(job.id, job);
    this._safeSettleSessionJob(job, 'needs_attention', { needsAttention: true });
    if (!job.settled) {
      job.settled = true;
      job.reject(e);
    }
  }

  _withUiLock(fn) {
    const run = this._uiTail.then(fn, fn);
    this._uiTail = run.catch(() => {});
    return run;
  }

  // Serialize target changes with preparation through enqueue, never with a running Agent.
  // The UI lock cannot serve this purpose: initialization may acquire it to register a project.
  _withWorkspaceAdmission(fn) {
    this._workspacePending++;
    const run = this._workspaceTail.then(fn, fn).finally(() => { this._workspacePending--; });
    this._workspaceTail = run.catch(() => {});
    return run;
  }

  _withJobLock(job, fn) {
    const previous = job.controlTail || Promise.resolve();
    const run = previous.then(fn, fn);
    job.controlTail = run.catch(() => {});
    return run;
  }

  _hasGlobalReservation() {
    return [...this.activeParallel.values()].some((job) =>
      !isTerminalTask(job) && job.reservationScope === 'global');
  }

  _invalidateParallelMonitor(job) {
    job.monitorGeneration = Number(job.monitorGeneration || 0) + 1;
    job.monitorPromise = null;
    job.monitorAttached = false;
  }

  _monitorOwns(job, generation) {
    return !isTerminalTask(job)
      && this.activeParallel.has(job.id)
      && job.monitorGeneration === generation;
  }

  // 自愈：每次查询前委托 ensureCursorRunning。并发去重。失败静默降级（_run 报清晰错）。
  // 统一走 ensureCursorRunning 复用其【单一身份校验来源】（cdpUp + cdpIsCursor）——避免热路径裸 /json/version 检查
  // 绕过身份校验、在别的 IDE 占 9223 时驱动错应用（2026-06-08 review #6）。
  _ensureCursor({ registerWorkspace = false } = {}) {
    this._refreshPersistedRuntimeMode();
    if (this._healing) return this._healing;
    this._healing = (async () => {
      try {
        const { ensureCursorRunning } = await import('./launch-cursor.mjs');
        const rr = await ensureCursorRunning({
          reason: 'adapter-heal',
          runtimeMode: this.runtimeMode,
          adapterStartCwd: this.adapterStartCwd,
          workspaceKey: this.workspaceKey,
          workspaceFile: this.workspaceFile,
          ...(this.projectPath ? { projectPath: this.projectPath } : {}),
        });
        this._lastLifecycle = lifecycleFromEnsureResult(rr, this.runtimeMode);
        // An already-open IDE folder does not register an Agents creation target.
        // Check the preferred Agents Window even when lifecycle found an IDE match.
        if ((rr.ok || rr.status === 'workspace-not-ready') && rr.projectPath) {
          const agentsWorkspace = await this._findAgentsWorkspace(rr.projectPath, { registerWorkspace });
          if (agentsWorkspace) {
            this._lastLifecycle = promoteAgentsWorkspaceLifecycle(this._lastLifecycle, agentsWorkspace);
          } else if (rr.ok && (rr.workspaceAction === 'reused-agents-window' || this._lastWorkspaceBinding)) {
            this._lastLifecycle = {
              ...this._lastLifecycle,
              status: 'workspace-not-ready',
              message: `Cursor is reachable, but Cursor Bridge could not verify workspace ${rr.projectPath} in the Agents Window (${this._lastWorkspaceBinding?.state || 'workspace_probe_unavailable'}).`,
              needsAction: 'open_workspace_in_cursor',
              nextStep: this._lastWorkspaceBinding?.nextStep || `Open workspace ${rr.projectPath} in Cursor, then retry the same operation.`,
              retryable: true,
            };
          }
        }
        if (this.runtimeMode === 'minimal') {
          this._lastPresentation = rr.presentation
            ? { ...rr.presentation, at: new Date().toISOString() }
            : await this.applyRuntimePresentation('hide');
        } else {
          await this.recoverNormalAgentsPresentation(this._lastLifecycle);
        }
        const life = 'adapterPid=' + this._lastLifecycle.adapterPid + ' supervisorPid=' + this._lastLifecycle.supervisorPid + ' reused=' + this._lastLifecycle.reusedSupervisor + ' reason=' + this._lastLifecycle.launchReason;
        if ((!rr.ok || this._lastLifecycle.status === 'workspace-not-ready') && this._lastLifecycle.status !== 'agents-workspace-ready') {
          const lifecycleError = new Error([
            lifecycleFailureSummary(this._lastLifecycle, rr.message || `Cursor lifecycle failed: ${rr.status}`),
            rr.nextStep,
          ].filter(Boolean).join(' '));
          lifecycleError.lifecycle = this._lastLifecycle;
          throw lifecycleError;
        }
        if (this._lastLifecycle.status === 'agents-workspace-ready') {
          console.error(`🪟 Cursor Agents repository ready: ${this._lastLifecycle.projectPath} -> ${this._lastLifecycle.targetId}`);
          return;
        }
        if (rr.status === 'already') {
          console.error('🪟 cursor ensure already: ' + life);
          return;
        }
        if (rr.status === 'port-not-cursor') { console.error('⚠️ ' + rr.message + ' | ' + life); return; }
        console.error('🪟 Cursor self-healing launch: ' + (rr.message || rr.status) + ' | ' + life);
      } catch (e) {
      console.error('⚠️ Cursor self-healing failed; CCE or delegation was stopped to avoid driving the wrong workspace:', e.message);
        throw e;
      }
      finally { this._healing = null; }
    })();
    return this._healing;
  }
  async _drain() {
    if (this.queue.length === 0 || this._hasGlobalReservation()) return;
    // Preserve unit-test manual queue pause (`bridge.busy = true` with `currentJob === null`).
    if (this.busy && this.currentJob === null) return;
    const isCliCceJob = (candidate) => candidate.kind === 'context_engine' && candidate.cceSource === 'cli';
    const cliLimit = readCliConcurrency();
    while (this.activeCli.size < cliLimit && !this._hasGlobalReservation()) {
      const cliIdx = this.queue.findIndex(isCliCceJob);
      if (cliIdx < 0) break;
      const [cliJob] = this.queue.splice(cliIdx, 1);
      void this._startCliJob(cliJob);
    }
    if (this.busy || this.queue.length === 0 || this._hasGlobalReservation()) return;
    const ideIdx = this.queue.findIndex((candidate) => !isCliCceJob(candidate));
    if (ideIdx < 0) return;
    if (this.queue[ideIdx].effectiveExecution !== 'parallel_agent' && this.activeParallel.size > 0) {
      // 由并行任务的明确终态、reap/cancel/abandon 主动唤醒；避免 orphan 时每 400ms 永久空转。
      return;
    }
    this.busy = true;
    const [job] = this.queue.splice(ideIdx, 1);
    this.currentJob = job;
    job.status = 'running';
    job.startedAt = new Date().toISOString();
    try {
      await this._withJobLock(job, async () => {
        try {
          if (job.effectiveExecution === 'parallel_agent') {
            job.phase = 'submitting';
            const submitted = await this._withUiLock(() =>
              job.sessionMode === 'continue'
                ? this._submitSessionTurn(job)
                : this._submitParallelAgent(job));
            if (submitted.fallbackReason) {
              if (job.sessionMode !== 'isolated') {
                throw cursorSessionError(
                  'SESSION_CONTINUITY_UNAVAILABLE',
                  `${submitted.fallbackReason}; persistent sessions never fall back to FIFO`,
                );
              }
              job.effectiveExecution = 'fifo';
              job.fallbackReason = submitted.fallbackReason;
              if (this.activeParallel.size > 0) {
                job.status = 'queued';
                job.phase = 'queued';
                this.queue.unshift(job);
                return;
              }
              job.phase = 'running';
              const result = await this._withUiLock(() => this._run(job.prompt, job));
              this._finishJob(job, result);
            } else {
              job.agentId = submitted.agent.id;
              job.agentLabel = submitted.agent.label || null;
              try {
                this._bindSessionAgent(job);
              } catch (error) {
                if (job.sendState === 'sent' || job.sentAt) error.sent = true;
                throw error;
              }
              job.sentAt = job.sentAt || new Date().toISOString();
              job.phase = 'running';
              job.reservationScope = job.readOnly ? 'agent' : 'paths';
              if (shouldScheduleParallelOriginRestore(job)
                  && !this.parallelRestoreAgentId && submitted.previousSelectedId) {
                this.parallelRestoreAgentId = submitted.previousSelectedId;
                this.parallelRestoreTargetId = job.targetId;
              }
              this.activeParallel.set(job.id, job);
              if (job.cancelRequested) {
                this._invalidateParallelMonitor(job);
                job.phase = 'cancelling';
                job.recoveryState = 'stopping_after_binding';
                let stopped;
                try { stopped = await this._stopParallelAgent(job); }
                catch (error) { stopped = { confirmed: false, state: 'stop_error', error: error.message }; }
                if (stopped.confirmed) {
                  job.terminalEvidence = `targeted_stop:${job.agentId}`;
                  this._cancelJob(job, job.cancelReason, { underlyingStopConfirmed: true });
                } else {
                  job.cancelRequested = false;
          this._orphanParallelJob(job, new Error(`Unable to confirm that the Cursor Agent stopped: ${stopped.error || stopped.state}`));
                  job.recoveryState = 'cancel_unconfirmed';
                }
              } else {
                this._startParallelMonitor(job);
              }
            }
          } else {
            job.phase = 'running';
            const result = job.kind === 'context_engine' && job.cceSource === 'cli'
              ? await this._runCceCli(job)
              : await this._withUiLock(() => this._run(job.prompt, job));
            this._finishJob(job, result);
          }
        } catch (error) {
          if ((error && error.cancelled) || job.cancelRequested) {
            if (error && error.stopConfirmed) {
        this._cancelJob(job, job.cancelReason || error.message || 'Task cancelled', {
                underlyingStopConfirmed: true,
              });
            } else {
              job.cancelRequested = false;
              const cause = job.cceSource === 'cli' && error instanceof Error
                ? error : new Error('Cancellation was requested, but Cursor could not be confirmed stopped; the reservation remains held');
              this._orphanParallelJob(job, cause);
              job.recoveryState = 'cancel_unconfirmed';
            }
          } else if (error && error.confirmedTerminal) {
            this.activeParallel.delete(job.id);
            this._failJob(job, error);
          } else if (error && error.sent) {
            job.firstWaitError ||= error.message;
      job.error = `Submission state is uncertain; monitoring continues by agentId: ${error.message}`;
            if (job.agentId) {
              job.phase = 'running';
              job.reservationScope = job.effectiveExecution === 'fifo' ? 'global' : (job.readOnly ? 'agent' : 'paths');
              this.activeParallel.set(job.id, job);
              this._startParallelMonitor(job);
            } else {
              this._orphanParallelJob(job, error);
            }
          } else {
            this._failJob(job, error);
          }
        }
      });
    } finally {
      this.busy = false;
      if (this.currentJob === job) {
        this.currentJob = this.activeCli.values().next().value || null;
      }
      this._drain();
      this._maybeRestoreParallelOrigin();
    }
  }

  async _startCliJob(job) {
    this.activeCli.set(job.id, job);
    if (!this.busy && !this.currentJob) this.currentJob = job;
    job.status = 'running';
    job.startedAt = new Date().toISOString();
    try {
      await this._withJobLock(job, async () => {
        try {
          job.phase = 'running';
          const result = await this._runCceCli(job);
          this._finishJob(job, result);
        } catch (error) {
          if ((error && error.cancelled) || job.cancelRequested) {
            if (error && error.stopConfirmed) {
              this._cancelJob(job, job.cancelReason || error.message || 'Task cancelled', {
                underlyingStopConfirmed: true,
              });
            } else {
              job.cancelRequested = false;
              const cause = error instanceof Error
                ? error
                : new Error('Cancellation was requested, but Cursor CLI could not be confirmed stopped; the reservation remains held');
              this._orphanParallelJob(job, cause);
              job.recoveryState = 'cancel_unconfirmed';
            }
          } else if (error && error.confirmedTerminal) {
            this.activeParallel.delete(job.id);
            this._failJob(job, error);
          } else if (error && error.sent) {
            job.firstWaitError ||= error.message;
            job.error = `Submission state is uncertain; monitoring continues by agentId: ${error.message}`;
            this._orphanParallelJob(job, error);
          } else {
            this._failJob(job, error);
          }
        }
      });
    } finally {
      this.activeCli.delete(job.id);
      if (this.currentJob === job) {
        this.currentJob = this.busy ? this.currentJob : (this.activeCli.values().next().value || null);
      }
      this._drain();
      this._maybeRestoreParallelOrigin();
    }
  }

  async _runCceCli(job) {
    if (this.cliClosing) {
      job.cancelRequested = true;
      job.cancelReason = 'CCE CLI host disconnected before execution';
    }
    this._throwIfCancelledBeforeSend(job);
    const controller = new AbortController();
    job.cliAbortController = controller;
    try {
      let outcome = null;
      const useAcp = this.acpManager && (this._customAcpManager || this.cliRunner === runCursorCli);
      if (useAcp) {
        const acpAttempt = await this.acpManager.runOrFallback({
          projectPath: job.projectPath,
          prompt: job.prompt,
          modelPreference: job.modelPreference,
          timeoutMs: job.timeoutMs,
          signal: controller.signal,
          cli: job.cli,
          onDispatch: () => { job.sendState = 'dispatching'; },
          onInit: ({ sessionId, modelSelection }) => {
            job.cliSessionId = sessionId;
            job.modelSelection = modelSelection;
            job.cliTransport = 'acp';
            job.sendState = 'sent';
            job.sentAt ||= new Date().toISOString();
          },
        });
        if (acpAttempt?.usedAcp) {
          outcome = acpAttempt;
        } else if (acpAttempt && acpAttempt.confirmedNotSent !== true) {
          throw Object.assign(new Error('ACP execution did not return confirmedNotSent before fallback'), {
            code: 'CURSOR_CLI_PROTOCOL_ERROR',
            confirmedTerminal: false,
            sent: true,
          });
        }
        if (!outcome) {
          this._throwIfCancelledBeforeSend(job);
        }
      }
      if (!outcome) {
        outcome = await this.cliRunner({
          projectPath: job.projectPath, prompt: job.prompt, modelPreference: job.modelPreference,
          timeoutMs: job.timeoutMs, signal: controller.signal, cli: job.cli,
          onDispatch: () => { job.sendState = 'dispatching'; },
          onInit: ({ sessionId, modelSelection }) => {
            job.cliSessionId = sessionId;
            job.modelSelection = modelSelection;
            job.cliTransport = 'print';
            job.sendState = 'sent';
            job.sentAt ||= new Date().toISOString();
          },
        });
      }
      job.cliSessionId = outcome.sessionId;
      job.modelSelection = outcome.modelSelection;
      job.cliTransport = outcome.cliTransport || job.cliTransport || 'print';
      if (outcome.mcpIsolation) this.cliLastMcpIsolation = outcome.mcpIsolation;
      job.terminalEvidence = `${job.cliTransport === 'acp' ? 'cursor_cli_acp_result' : 'cursor_cli_result'}:${outcome.sessionId}`;
      return outcome.result;
    } catch (error) {
      if (CLI_INSPECT_INVALIDATE_CODES.has(error?.code)) this._invalidateCliInspectCache();
      error.taskId = job.id;
      job.cliError = { code: error.code || 'CURSOR_CLI_ERROR', confirmedTerminal: error.confirmedTerminal === true,
        ...(error.cliProcessId ? { processId: error.cliProcessId } : {}),
        ...(error.cliConfigDirectory ? { configDirectory: error.cliConfigDirectory } : {}),
        ...(error.cliDataDirectory ? { dataDirectory: error.cliDataDirectory } : {}) };
      throw error;
    } finally {
      job.cliAbortController = null;
      job.cli = null;
    }
  }

  async shutdownCli() {
    this.cliClosing = true;
    const inspections = [...this.cliInspections];
    for (const inspection of inspections) inspection.controller.abort();
    const jobs = [...this.tasks.values()].filter(job => job.cceSource === 'cli' && !isTerminalTask(job));
    for (const job of jobs) {
      job.cancelRequested = true;
      job.cancelReason = 'CCE CLI host disconnected';
      if (job.status === 'queued') this._cancelJob(job, job.cancelReason, { underlyingStopConfirmed: true, wake: false });
      else job.cliAbortController?.abort();
    }
    await Promise.allSettled([
      ...jobs.map(job => job.promise),
      ...inspections.map(inspection => inspection.promise),
      this.acpManager ? this.acpManager.shutdown() : null,
    ].filter(Boolean));
  }

  async _run(prompt, options = {}) {
    let page = await findPage({
      targetId: options.targetId || (this._lastLifecycle && this._lastLifecycle.targetId),
      purpose: 'fifo',
      preferAgentsV2: options.preferLegacyUi !== true,
      preferLegacy: options.preferLegacyUi === true,
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      options.targetId = page.id;
      options.targetUiFlavor = page.capabilities && page.capabilities.uiFlavor || options.targetUiFlavor || null;
      const c = makeClient(page.webSocketDebuggerUrl);
      let releaseRenderer;
      try {
        await c.ready;
        releaseRenderer = await activateCursorRenderer(c);
        this._throwIfCancelledBeforeSend(options);
        await this._ensureChatPanel(c);
        const historyBefore = this._canBindFifoHistory(options)
          ? await this._snapshotAgentEntries(c)
          : null;
        if (historyBefore) options.historyBeforeEntries = historyBefore;
        if (options.newChat !== false) {
          try {
            await this._newChat(c, {
              uiFlavor: options.targetUiFlavor,
              projectPath: options.projectPath || this._lastLifecycle && this._lastLifecycle.projectPath || this.projectPath,
              job: options,
            });
          } catch (error) {
            if (attempt === 0 && options.targetUiFlavor === 'agents_v2' && isAgentsWorkspaceBindError(error) && !error.workspaceBindingFailure) {
              const fallback = await findPage({ purpose: 'fifo', preferLegacy: true });
              if (fallback && fallback.id !== page.id) {
                options.fallbackReason = 'agents_window_unbound_use_workbench';
                page = fallback;
                continue;
              }
            }
            throw error;
          }
        }
        await this._bindFifoAgentAfterComposerReady(c, options, historyBefore);
        await this._bindFifoComposerIdentity(c, options);
        this._throwIfCancelledBeforeSend(options);
        await this._applyModelPreference(c, options.modelPreference, options);
        this._throwIfCancelledBeforeSend(options);
        const filled = await this._fillPrompt(c, prompt, options);
        if (filled === 'NO_INPUT') await this._throwChatPanelUnavailableAfterNoInput(c);
      if (filled === 'NO_INPUT' || filled === 'EXEC_FAIL') throw new Error('Failed to enter the query because the input state was invalid');
        await sleep(450);
        this._throwIfCancelledBeforeSend(options);
        let baseline = { messageCount: 0 };
        try { baseline = JSON.parse(await evalJS(c, EXPR_SNAP)); } catch {}
        options.responseBaseline = baseline;
        const providerErrorBaseline = providerErrorSignature(await this._readProviderError(c));
        await this._verifyAgentsWorkspace(c, options, 'before_send');
        await this._verifyModelPreferenceBeforeSend(c, options, 'before_send');
        options.sendState = 'dispatching';
        try {
          await chord(c, 0, 'Enter', 'Enter', 13);
          await this._confirmSubmission(c, baseline.messageCount || 0, providerErrorBaseline, options);
          options.sendState = 'sent';
          options.sentAt = options.sentAt || new Date().toISOString();
          await this._bindFifoAgentAfterSend(c, options, historyBefore, providerErrorBaseline);
          await this._bindFifoComposerIdentity(c, options);
          return await this._waitComplete(
            c,
            options.timeoutMs || QUERY_TIMEOUT,
            baseline.messageCount || 0,
            options,
            providerErrorBaseline,
          );
        } catch (error) {
          if (error && error.confirmedNotSent) {
            options.sendState = 'not_sent';
            throw error;
          }
          error.sent = true;
          throw error;
        }
      } finally {
        try { await releaseRenderer?.(); } finally { c.close(); }
      }
    }
  }

  _throwIfCancelledBeforeSend(job) {
    if (!job || !job.cancelRequested || job.sendState === 'dispatching' || job.sendState === 'sent') return;
      const error = new Error(job.cancelReason || 'Task cancelled');
    error.cancelled = true;
    error.stopConfirmed = true;
    error.preSend = true;
    throw error;
  }

  async _readModelPickerValue(c, expression, kind, { timeoutMs = 3000 } = {}) {
    const startedAt = Date.now();
    try {
      const value = JSON.parse(await evalJS(c, expression, { timeoutMs }));
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        const error = new Error('Cursor picker returned an invalid snapshot');
        error.code = 'CURSOR_PICKER_RESPONSE_INVALID';
        throw error;
      }
      return value;
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      if (error instanceof SyntaxError) error.code = 'CURSOR_PICKER_PARSE_FAILED';
      error.pickerRead = { kind, elapsedMs: Date.now() - startedAt, code: error.code || 'CDP_READ_FAILED', message: error.message };
      throw error;
    }
  }

  async _readModelPickerTrigger(c, options) {
    return this._readModelPickerValue(c, EXPR_MODEL_PICKER_TRIGGER, 'trigger', options);
  }

  async _readModelPickerRows(c, options) {
    const snapshot = await this._readModelPickerValue(c, EXPR_MODEL_PICKER_ROWS, 'rows', options);
    return { open: snapshot.open === true, rows: Array.isArray(snapshot.rows) ? snapshot.rows : [], owner: snapshot.owner || null };
  }

  async _readSelectedAgentModelConfig(c, options) {
    return this._readModelPickerValue(c, EXPR_SELECTED_AGENT_MODEL_CONFIG, 'selected_agent_model_config', options);
  }

  async _clickModelPickerPoint(c, point) {
    if (!point || !Number.isFinite(Number(point.x)) || !Number.isFinite(Number(point.y))) {
      throw new Error('Cursor model picker returned an invalid target');
    }
    const x = Number(point.x);
    const y = Number(point.y);
    await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }

  async _hoverModelPickerPoint(c, point) {
    if (!point || !Number.isFinite(Number(point.x)) || !Number.isFinite(Number(point.y))) return;
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Number(point.x), y: Number(point.y) });
  }

  async _activateClosedModelPicker(c, trigger, options) {
    return this._readModelPickerValue(c, exprActivateClosedModelPicker(trigger), 'closed_trigger_activation', options);
  }

  async _openModelPicker(c, job = null, options = {}) {
    const timeoutMs = Math.max(0, Number(options.timeoutMs ?? 2000));
    const pollMs = Math.max(10, Number(options.pollMs ?? 50));
    const stableMs = Math.max(0, Number(options.stableMs ?? 100));
    const recoveryDelayMs = Math.max(0, Number(options.recoveryDelayMs ?? 750));
    const deadline = Date.now() + timeoutMs;
    let trigger = null, snapshot = { open: false, rows: [] };
    let stableSignature = null, stableSince = 0, clicked = false, clickedOwner = null;
    let clickedAt = 0, recoveryAttempted = false, lastPollError = null;
    let dismissedMenus = 0, dismissalOwner = null;
    const attempts = [];
    do {
      this._throwIfCancelledBeforeSend(job);
      // Exhaust the polling budget without inventing a one-millisecond CDP
      // failure that hides the last useful trigger/menu observations.
      if (deadline - Date.now() < 10) break;
      try {
        snapshot = await this._readModelPickerRows(c, { timeoutMs: deadline - Date.now() });
        if (deadline - Date.now() < 10) break;
        trigger = await this._readModelPickerTrigger(c, { timeoutMs: deadline - Date.now() });
      } catch (error) {
        if (error.code !== 'CDP_COMMAND_TIMEOUT' || Date.now() < deadline) throw error;
        lastPollError = error.pickerRead || { code: error.code, message: error.message };
        break;
      }
      this._throwIfCancelledBeforeSend(job);
      const sameOwner = modelPickerOwnerKey(snapshot.owner) === modelPickerOwnerKey(trigger);
      if (dismissalOwner !== null && dismissalOwner !== modelPickerOwnerKey(trigger)) {
        attempts.push('owner_changed_after_menu_dismissal');
        break;
      }
      if (snapshot.open && trigger.found && sameOwner && (!clicked || clickedOwner === modelPickerOwnerKey(trigger))) return { trigger, ...snapshot };
      if (snapshot.open && !sameOwner && !attempts.includes('owner_changed')) attempts.push('owner_changed');
      if (!clicked && !snapshot.open && trigger.found && trigger.state === 'trigger_occluded'
        && trigger.expanded === 'false' && trigger.occluder?.kind === 'menu' && dismissedMenus < 3) {
        this._throwIfCancelledBeforeSend(job);
        dismissalOwner = modelPickerOwnerKey(trigger);
        dismissedMenus++;
        attempts.push('dismiss_occluding_menu');
        await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
        await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
        stableSignature = null;
        await sleep(Math.min(150, Math.max(0, deadline - Date.now())));
        continue;
      }
      if (!clicked) {
        const interactive = trigger.found && trigger.interactive !== false;
        const signature = interactive ? JSON.stringify([trigger.triggerId, trigger.composerId, trigger.agentId, trigger.x, trigger.y]) : null;
        if (!interactive || signature !== stableSignature) {
          stableSignature = signature;
          stableSince = Date.now();
          const state = trigger.state || (interactive ? 'ready' : 'trigger_missing');
          if (!attempts.includes(state)) attempts.push(state);
        }
        if (interactive && trigger.expanded !== 'true' && Date.now() - stableSince >= stableMs) {
          this._throwIfCancelledBeforeSend(job);
          await this._clickModelPickerPoint(c, trigger);
          clicked = true;
          clickedAt = Date.now();
          clickedOwner = modelPickerOwnerKey(trigger);
          attempts.push('click_once', 'wait_menu');
        } else if (interactive && trigger.expanded === 'true' && !attempts.includes('already_expanded_wait_links')) {
          attempts.push('already_expanded_wait_links');
        }
      } else if (!recoveryAttempted && !snapshot.open && sameOwner
        && clickedOwner === modelPickerOwnerKey(trigger)
        && trigger.interactive === true && trigger.expanded === 'false'
        && Date.now() - clickedAt >= recoveryDelayMs && deadline - Date.now() >= 10) {
        this._throwIfCancelledBeforeSend(job);
        recoveryAttempted = true;
        const recovered = await this._activateClosedModelPicker(c, trigger, { timeoutMs: deadline - Date.now() });
        attempts.push(recovered.clicked ? 'activate_confirmed_closed_trigger' : recovered.state || 'activation_rejected');
      }
      if (Date.now() >= deadline) break;
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
    } while (Date.now() < deadline);
    throw createModelSelectionError('Cursor model picker did not open', 'picker_did_not_open', true, {
      attempts, trigger, lastPollError, menu: { open: snapshot.open, rows: (snapshot.rows || []).slice(0, 20) },
    });
  }

  async _closeModelPicker(c) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const snapshot = await this._readModelPickerRows(c);
      if (!snapshot.open) return;
      const trigger = await this._readModelPickerTrigger(c);
      if (snapshot.owner && ['triggerId', 'composerId', 'agentId'].some(key => (snapshot.owner[key] ?? null) !== (trigger[key] ?? null))) {
        throw new Error('Cursor model picker changed owner before closing');
      }
      // A hovered model preview can consume Escape and reopen immediately.
      // Move to this composer's trigger before dismissing the menu layers.
      await this._hoverModelPickerPoint(c, trigger);
      await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
      await sleep(150);
    }
    if ((await this._readModelPickerRows(c)).open) throw new Error('Cursor model picker did not close after selection');
  }

  async _openModelPickerControl(c, snapshot, controlKind, job = null) {
    this._throwIfCancelledBeforeSend(job);
    const control = (snapshot && snapshot.rows || []).find((row) => row.kind === controlKind && row.disabled !== true);
    if (!control) return snapshot;
    this._throwIfCancelledBeforeSend(job);
    await this._clickModelPickerPoint(c, control);
    await sleep(400);
    let next = await this._readModelPickerRows(c);
    const expectedKind = controlKind === 'model_control' ? 'model' : 'parameter';
    if (!next.rows.some((row) => row.kind === expectedKind)) {
      this._throwIfCancelledBeforeSend(job);
      await this._hoverModelPickerPoint(c, control);
      await sleep(350);
      next = await this._readModelPickerRows(c);
    }
    return next;
  }

  async _findModelPickerModel(c, snapshot, requestedModel, job = null) {
    this._throwIfCancelledBeforeSend(job);
    snapshot = await this._disableModelPickerAuto(c, snapshot, job);
    let modelRow = selectModelPickerRow(snapshot && snapshot.rows, requestedModel, 'model');
    if (modelRow) return { snapshot, modelRow };
    const expanded = await this._openModelPickerControl(c, snapshot, 'model_control', job);
    this._throwIfCancelledBeforeSend(job);
    modelRow = selectModelPickerRow(expanded && expanded.rows, requestedModel, 'model');
    return { snapshot: expanded, modelRow };
  }

  async _disableModelPickerAuto(c, snapshot, job = null) {
    const controls = (snapshot?.rows || []).filter(row => row.kind === 'auto_control');
    if (!controls.length) return snapshot;
    const reject = (state, current = snapshot) => {
      throw createModelSelectionError('Cursor Auto mode could not be safely disabled', `auto_${state}`, true, {
        menu: { open: current?.open === true, owner: current?.owner || null,
          rows: (current?.rows || []).slice(0, 20) },
      });
    };
    const expectedOwner = modelPickerOwnerKey(snapshot.owner);
    if (!snapshot.open || !snapshot.owner?.triggerId || !expectedOwner) reject('owner_unconfirmed');
    if (controls.length !== 1) reject('control_ambiguous');
    const control = controls[0];
    if (!control.menuId) reject('owner_unconfirmed');
    if (control.autoMode === false && control.selected !== true) return snapshot;
    if (control.autoMode !== true || control.selected !== true) reject('state_unconfirmed');
    if (control.disabled === true || control.pointerEvents === 'none') reject('control_unavailable');
    this._throwIfCancelledBeforeSend(job);
    await this._clickModelPickerPoint(c, control);
    const deadline = Date.now() + 1000;
    do {
      this._throwIfCancelledBeforeSend(job);
      const next = await this._readModelPickerRows(c, { timeoutMs: Math.max(1, deadline - Date.now()) });
      this._throwIfCancelledBeforeSend(job);
      if (modelPickerOwnerKey(next.owner) !== expectedOwner) reject('owner_changed', next);
      const remaining = (next.rows || []).filter(row => row.kind === 'auto_control');
      if (remaining.length > 1) reject('control_ambiguous', next);
      if (remaining.length === 1 && remaining[0].menuId !== control.menuId) reject('owner_changed', next);
      if (next.open && remaining.length === 1 && remaining[0].autoMode === false && remaining[0].selected !== true) return next;
      if (Date.now() >= deadline) reject('did_not_disable', next);
      await sleep(Math.min(100, Math.max(0, deadline - Date.now())));
    } while (true);
  }

  _inspectModelPickerRows(snapshot, requested, kind) {
    const rows = (snapshot && Array.isArray(snapshot.rows) ? snapshot.rows : [])
      .filter((row) => row && row.disabled !== true && row.kind === kind);
    const wanted = normalizeModelPickerText(requested);
    const exact = rows.filter((row) => normalizeModelPickerText(row.text) === wanted);
    return {
      snapshot,
      row: exact.length === 1 ? exact[0] : null,
      ambiguous: exact.length > 1,
      available: rows.map((row) => row.text),
    };
  }

  async _waitForModelPickerMatch(c, requested, kind, job, options = {}) {
    const timeoutMs = Math.max(0, Number(options.timeoutMs ?? 700));
    const pollMs = Math.max(10, Number(options.pollMs ?? 100));
    const stableMs = Math.max(0, Number(options.stableMs ?? 250));
    const deadline = Date.now() + timeoutMs;
    let stableSignature = null;
    let stableSince = 0;
    let last = this._inspectModelPickerRows({ open: false, rows: [] }, requested, kind);
    do {
      this._throwIfCancelledBeforeSend(job);
      last = this._inspectModelPickerRows(await this._readModelPickerRows(c, { timeoutMs: Math.max(1, deadline - Date.now()) }), requested, kind);
      if (last.row) return { ...last, state: 'matched' };
      const signature = JSON.stringify(last.available);
      if (modelPickerAvailableIsDecisive(kind, last.available)) {
        if (signature !== stableSignature) {
          stableSignature = signature;
          stableSince = Date.now();
        } else if (Date.now() - stableSince >= stableMs) {
          return { ...last, state: last.ambiguous ? 'ambiguous' : 'unsupported' };
        }
      } else {
        stableSignature = null;
        stableSince = 0;
      }
      if (Date.now() >= deadline) break;
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
    } while (Date.now() <= deadline);
    return { ...last, state: last.ambiguous ? 'ambiguous' : 'not_rendered' };
  }

  async _selectedEffortRow(c, modelRow, effort, job) {
    const requested = cursorEffortUiValue(effort);
    let snapshot = await this._readModelPickerRows(c);
    const immediate = this._inspectModelPickerRows(snapshot, requested, 'parameter');
    if (immediate.row) return { ...immediate, state: 'matched', attempts: ['visible'] };

    const attempts = [];
    const ownerKey = owner => owner ? JSON.stringify([owner.triggerId ?? null, owner.composerId ?? null, owner.agentId ?? null]) : null;
    const expectedOwner = ownerKey(snapshot.owner);
    const finish = result => ownerKey(result.snapshot?.owner) === expectedOwner
      ? { ...result, attempts }
      : { ...result, row: null, state: 'owner_changed', attempts: [...attempts, 'owner_changed'] };
    let effortControl = (snapshot.rows || [])
      .find((row) => row.kind === 'effort_control' && row.disabled !== true);
    if (effortControl) {
      this._throwIfCancelledBeforeSend(job);
      // The model submenu makes sibling root controls pointer-events:none.
      // Return to the root before using fresh Effort coordinates.
      const modelSubmenuOpen = () => snapshot.rows.some(row => row.kind === 'model' && row.submenu === true);
      if (modelSubmenuOpen()) {
        attempts.push('close_model_submenu');
        for (const type of ['keyDown', 'keyUp']) {
          await c.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
        }
        const deadline = Date.now() + 700;
        do {
          this._throwIfCancelledBeforeSend(job);
          snapshot = await this._readModelPickerRows(c, { timeoutMs: Math.max(1, deadline - Date.now()) });
          if (ownerKey(snapshot.owner) !== expectedOwner) return finish({ snapshot });
          if (!snapshot.open) break;
          effortControl = snapshot.rows.find(row => row.kind === 'effort_control' && row.disabled !== true && row.pointerEvents !== 'none');
          if (effortControl && !modelSubmenuOpen()) { attempts.push('fresh_effort_control'); break; }
          if (Date.now() >= deadline) break;
          await sleep(Math.min(50, deadline - Date.now()));
        } while (Date.now() <= deadline);
      }
      if (!snapshot.open || !effortControl || effortControl.pointerEvents === 'none' || modelSubmenuOpen()) {
        return { ...this._inspectModelPickerRows(snapshot, requested, 'parameter'), state: 'not_rendered', attempts };
      }
      attempts.push('effort_control');
      this._throwIfCancelledBeforeSend(job);
      await this._clickModelPickerPoint(c, effortControl);
      const result = await this._waitForModelPickerMatch(c, requested, 'parameter', job, { timeoutMs: 700 });
      return finish(result);
    }

    const matchingModels = () => (snapshot.rows || []).filter(row => row.kind === 'model' && row.disabled !== true
      && modelRow && (modelRow.modelId ? row.modelId === modelRow.modelId : row.text === modelRow.text));
    let editModels = matchingModels();
    const hasEdit = modelRow && (modelRow.hasParameterEdit || modelRow.parameterEdit)
      || editModels.length === 1 && editModels[0].hasParameterEdit;
    if (editModels.length === 1 && editModels[0].hasParameterEdit && !editModels[0].parameterEdit) {
      this._throwIfCancelledBeforeSend(job);
      attempts.push('reveal_parameter_edit');
      await this._hoverModelPickerPoint(c, editModels[0]);
      const deadline = Date.now() + 700;
      do {
        this._throwIfCancelledBeforeSend(job);
        snapshot = await this._readModelPickerRows(c, { timeoutMs: Math.max(1, deadline - Date.now()) });
        if (ownerKey(snapshot.owner) !== expectedOwner) return finish({ snapshot });
        editModels = matchingModels();
        if (!snapshot.open || editModels.length !== 1 || editModels[0].parameterEdit || Date.now() >= deadline) break;
        await sleep(Math.min(50, Math.max(0, deadline - Date.now())));
      } while (Date.now() <= deadline);
    }
    if (editModels.length === 1 && editModels[0].parameterEdit) {
      this._throwIfCancelledBeforeSend(job);
      attempts.push('parameter_edit');
      await this._clickModelPickerPoint(c, editModels[0].parameterEdit);
      const result = await this._waitForModelPickerMatch(c, requested, 'parameter', job, { timeoutMs: 700 });
      return finish(result);
    }
    if (hasEdit) {
      return { ...this._inspectModelPickerRows(snapshot, requested, 'parameter'), state: 'not_rendered', attempts: [...attempts, 'parameter_edit_unavailable'] };
    }

    this._throwIfCancelledBeforeSend(job);
    attempts.push('model_hover');
    await this._hoverModelPickerPoint(c, modelRow);
    let result = await this._waitForModelPickerMatch(c, requested, 'parameter', job, { timeoutMs: 700 });
    if (result.state !== 'not_rendered') return finish(result);

    if (modelRow && modelRow.hasSubmenu) {
      this._throwIfCancelledBeforeSend(job);
      attempts.push('model_click');
      await this._clickModelPickerPoint(c, modelRow);
      result = await this._waitForModelPickerMatch(c, requested, 'parameter', job, { timeoutMs: 1100 });
    }
    return finish(result);
  }

  async _waitForSelectedModelPickerRow(c, requested, kind, job, timeoutMs = 1500) {
    const deadline = Date.now() + timeoutMs;
    do {
      this._throwIfCancelledBeforeSend(job);
      const inspected = this._inspectModelPickerRows(await this._readModelPickerRows(c, { timeoutMs: Math.max(1, deadline - Date.now()) }), requested, kind);
      if (inspected.row && inspected.row.selected) return inspected.row;
      if (Date.now() >= deadline) break;
      await sleep(Math.min(100, Math.max(0, deadline - Date.now())));
    } while (Date.now() <= deadline);
    return null;
  }

  async _applyModelPreference(c, preference, job) {
    if (!preference) {
      if (job) job.modelSelection = null;
      return null;
    }
    const requestedModel = String(preference.model || '').trim();
    const requestedEffort = preference.effort ? normalizeCursorModelEffort(preference.effort, '') : null;
    let modelRow = null;
    let effectiveEffort = null;
    let primaryError = null;
    let pickerTouched = false;
    let configurationCheck = null;
    const selectionStartedAt = Date.now();
    let stage = 'verify_model_config';
    try {
      this._throwIfCancelledBeforeSend(job);
      const snapshot = await this._readSelectedAgentModelConfig(c);
      this._throwIfCancelledBeforeSend(job);
      const verified = snapshot.verified === true && matchSelectedAgentModelConfig(snapshot, requestedModel, requestedEffort);
      const identityMatches = modelConfigMatchesJob(snapshot, job);
      configurationCheck = { found: snapshot.found === true, verified: snapshot.verified === true,
        state: snapshot.state || null, source: snapshot.source || null, matches: !!verified, identityMatches };
      if (snapshot.verified === true && !identityMatches) {
        throw createModelSelectionError('Cursor model configuration belongs to another Agent', 'owner_changed', true);
      }
      if (verified && identityMatches) {
        const result = {
          configured: true,
          applied: true,
          requestedModel,
          requestedEffort,
          effectiveModel: verified.modelId,
          effectiveEffort: verified.effort,
          pickerDetail: null,
          verificationSource: this.runtimeMode === 'minimal' ? 'selected_agent_model_config' : 'committed_composer_model_config',
          configurationSource: snapshot.source || null,
          requiresConfigRecheck: true,
          verifiedAgentId: snapshot.agentId || null,
          verifiedComposerId: snapshot.owner && snapshot.owner.composerId || null,
          verifiedAt: new Date().toISOString(),
        };
        if (job) job.modelSelection = result;
        return result;
      }
      if (this.runtimeMode === 'minimal') {
        stage = 'verify_hidden_model_config';
        throw createModelSelectionError(
          `Cursor minimal runtime could not confirm ${requestedModel}${requestedEffort ? ` / ${requestedEffort}` : ''}; switch Cursor runtime to normal and retry`,
          'hidden_model_not_confirmed', true,
          { available: (snapshot.selectedModels || []).map((entry) => entry.modelId).filter(Boolean) },
        );
      }
      stage = 'open_picker';
      pickerTouched = true;
      const opened = await this._openModelPicker(c, job);
      stage = 'locate_model';
      let located = await this._findModelPickerModel(c, opened, requestedModel, job);
      modelRow = located.modelRow;
      if (!modelRow) {
        throw createModelSelectionError(
          `Configured Cursor model is unavailable or ambiguous: ${requestedModel}`,
          'model_unavailable',
          false,
          { available: (located.snapshot.rows || []).filter((row) => row.kind === 'model').map((row) => row.text) },
        );
      }

      let effortPickerReopened = false;
      const resolveEffort = async () => {
        let outcome = await this._selectedEffortRow(c, modelRow, requestedEffort, job);
        if (!outcome.row && outcome.state === 'not_rendered' && !effortPickerReopened) {
          effortPickerReopened = true;
          await this._closeModelPicker(c);
          const reopened = await this._openModelPicker(c, job);
          located = await this._findModelPickerModel(c, reopened, requestedModel, job);
          modelRow = located.modelRow;
          if (!modelRow) {
            throw createModelSelectionError(
              `Cursor model row disappeared while applying effort: ${requestedModel}`,
              'model_unavailable',
              true,
            );
          }
          outcome = await this._selectedEffortRow(c, modelRow, requestedEffort, job);
          outcome.attempts = ['picker_reopen', ...(outcome.attempts || [])];
        }
        return outcome;
      };
      const throwEffortFailure = (outcome) => {
        const failureClass = outcome.state === 'ambiguous'
          ? 'effort_ambiguous'
          : outcome.state === 'unsupported' ? 'effort_unsupported' : 'effort_menu_not_rendered';
        const message = failureClass === 'effort_menu_not_rendered'
          ? `Cursor effort menu did not render for model ${requestedModel}`
          : failureClass === 'effort_ambiguous'
            ? `Cursor model ${requestedModel} exposes ambiguous effort ${requestedEffort}`
            : `Cursor model ${requestedModel} does not expose effort ${requestedEffort}`;
        throw createModelSelectionError(
          message,
          failureClass,
          failureClass === 'effort_menu_not_rendered',
          { available: outcome.available || [], attempts: outcome.attempts || [],
            menu: outcome.snapshot ? { open: outcome.snapshot.open, rows: (outcome.snapshot.rows || []).slice(0, 20)
              .map(({ text, kind, selected, disabled, pointerEvents, submenu }) => ({ text, kind, selected, disabled, pointerEvents, submenu })) } : null },
        );
      };

      if (requestedEffort && modelRow.hasSubmenu) {
        stage = 'select_effort';
        const selectedEffort = await resolveEffort();
        if (!selectedEffort.row) throwEffortFailure(selectedEffort);
        if (!selectedEffort.row.selected || !modelRow.selected) {
          this._throwIfCancelledBeforeSend(job);
          await this._clickModelPickerPoint(c, selectedEffort.row);
          await sleep(550);
        }
      } else if (requestedEffort) {
        // Cursor 3.21 exposes model and effort as separate root controls. Its
        // model-list rows no longer advertise a submenu, so select the model
        // first and then apply the requested effort through the root control.
        if (!modelRow.selected) {
          stage = 'select_model';
          this._throwIfCancelledBeforeSend(job);
          await this._clickModelPickerPoint(c, modelRow);
          await sleep(550);
          const reopened = await this._openModelPicker(c, job);
          located = await this._findModelPickerModel(c, reopened, requestedModel, job);
          modelRow = located.modelRow;
          if (!modelRow) {
            throw createModelSelectionError(
              `Cursor model row disappeared while applying effort: ${requestedModel}`,
              'model_unavailable',
              true,
            );
          }
        }
        stage = 'select_effort';
        const selectedEffort = await resolveEffort();
        if (!selectedEffort.row) throwEffortFailure(selectedEffort);
        if (!selectedEffort.row.selected) {
          this._throwIfCancelledBeforeSend(job);
          await this._clickModelPickerPoint(c, selectedEffort.row);
          await sleep(550);
        }
      } else if (!modelRow.selected) {
        stage = 'select_model';
        this._throwIfCancelledBeforeSend(job);
        await this._clickModelPickerPoint(c, modelRow);
        await sleep(550);
      }

      stage = 'verify_model';
      let trigger = await this._readModelPickerTrigger(c);
      if (!trigger.found || !normalizeModelPickerModelText(trigger.text).includes(normalizeModelPickerModelText(requestedModel))) {
        const reopened = await this._openModelPicker(c, job);
        located = await this._findModelPickerModel(c, reopened, requestedModel, job);
        const selected = selectModelPickerRow(located.snapshot.rows.filter((row) => row.selected), requestedModel, 'model');
        if (!selected) {
          throw createModelSelectionError(
            `Cursor did not confirm configured model ${requestedModel}`,
            'model_not_confirmed',
            true,
          );
        }
        modelRow = selected;
      }

      if (requestedEffort) {
        stage = 'verify_effort';
        const reopened = await this._openModelPicker(c, job);
        located = await this._findModelPickerModel(c, reopened, requestedModel, job);
        modelRow = located.modelRow;
        if (!modelRow) {
          throw createModelSelectionError(
            `Cursor model row disappeared while applying effort: ${requestedModel}`,
            'model_unavailable',
            true,
          );
        }
        const effortOutcome = await resolveEffort();
        if (!effortOutcome.row) throwEffortFailure(effortOutcome);
        let effortRow = effortOutcome.row;
        if (!effortRow.selected) {
          effortRow = await this._waitForSelectedModelPickerRow(
            c,
            cursorEffortUiValue(requestedEffort),
            'parameter',
            job,
          );
        }
        if (!effortRow || !effortRow.selected) {
          throw createModelSelectionError(
            `Cursor did not confirm effort ${requestedEffort} for model ${requestedModel}`,
            'effort_not_confirmed',
            true,
          );
        }
        effectiveEffort = requestedEffort;
      }
    } catch (error) {
      primaryError = error instanceof Error ? error : new Error(String(error));
      let failure = primaryError.modelSelectionFailure;
      if (!failure) {
        const pickerUnavailable = /model picker (?:is unavailable|did not open)/i.test(primaryError.message);
        failure = {
          failureClass: primaryError.pickerRead ? 'picker_read_failed' : pickerUnavailable ? 'picker_did_not_open' : 'probe_error',
          retryable: true,
        };
      }
      const diagnostic = {
        configured: true,
        applied: false,
        stage,
        elapsedMs: Date.now() - selectionStartedAt,
        taskId: job?.id || null,
        targetId: job?.targetId || null,
        pickerRead: primaryError.pickerRead || null,
        cdp: primaryError.cdp || null,
        requestedModel,
        requestedEffort,
        failureClass: failure.failureClass,
        retryable: failure.retryable === true,
        errorCode: primaryError.code || `CURSOR_MODEL_${String(failure.failureClass).toUpperCase()}`,
        available: failure.available || [],
        attempts: failure.attempts || [],
        trigger: failure.trigger || null,
        lastPollError: failure.lastPollError || null,
        configurationCheck,
        menu: failure.menu || null,
        runtimeMode: this.runtimeMode,
        lastError: primaryError.message,
        failedAt: new Date().toISOString(),
      };
      primaryError.modelSelection = diagnostic;
      if (job) job.modelSelection = diagnostic;
      throw primaryError;
    } finally {
      if (pickerTouched) try {
        await this._closeModelPicker(c);
      } catch (cleanupError) {
        const message = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        if (!primaryError) {
          const error = createModelSelectionError(message, 'picker_cleanup_failed', true);
          const diagnostic = {
            configured: true,
            applied: false,
            requestedModel,
            requestedEffort,
            failureClass: 'picker_cleanup_failed',
            retryable: true,
            errorCode: error.code,
            available: [],
            attempts: [],
            runtimeMode: this.runtimeMode,
            lastError: message,
            failedAt: new Date().toISOString(),
          };
          error.modelSelection = diagnostic;
          if (job) job.modelSelection = diagnostic;
          throw error;
        }
        if (primaryError.modelSelection) primaryError.modelSelection.cleanupError = message;
        if (job && job.modelSelection) job.modelSelection.cleanupError = message;
      }
    }

    let trigger;
    try { trigger = await this._readModelPickerTrigger(c); }
    catch (error) {
      error.modelSelection = { configured: true, applied: false, requestedModel, requestedEffort,
        taskId: job?.id || null, targetId: job?.targetId || null, stage: 'final_trigger',
        failureClass: 'picker_read_failed', retryable: true, errorCode: error.code || 'CDP_READ_FAILED',
        pickerRead: error.pickerRead || null, cdp: error.cdp || null,
        elapsedMs: Date.now() - selectionStartedAt, lastError: error.message };
      if (job) job.modelSelection = error.modelSelection;
      throw error;
    }
    const result = {
      configured: true,
      applied: true,
      requestedModel,
      requestedEffort,
      effectiveModel: modelRow.text || trigger.text,
      effectiveEffort,
      pickerDetail: trigger.detail || null,
      verifiedAt: new Date().toISOString(),
    };
    if (job) job.modelSelection = result;
    return result;
  }

  async _verifyModelPreferenceBeforeSend(c, job, stage = 'before_send') {
    const selection = job && job.modelSelection;
    if (!selection || selection.requiresConfigRecheck !== true) return;
    let snapshot;
    try {
      this._throwIfCancelledBeforeSend(job);
      snapshot = await this._readSelectedAgentModelConfig(c);
      this._throwIfCancelledBeforeSend(job);
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      const diagnostic = { ...selection, applied: false, stage,
        failureClass: error.cancelled ? 'cancelled_before_send' : 'picker_read_failed',
        pickerRead: error.pickerRead || null, errorCode: error.code || null,
        lastError: error.message, failedAt: new Date().toISOString() };
      job.modelSelection = diagnostic;
      error.modelSelection = diagnostic;
      error.sent = ['dispatching', 'sent'].includes(job.sendState);
      error.confirmedNotSent = !error.sent;
      throw error;
    }
    const preference = job.modelPreference || { model: selection.requestedModel, effort: selection.requestedEffort };
    const verified = snapshot.verified === true && matchSelectedAgentModelConfig(snapshot, preference.model, preference.effort);
    const rawId = value => typeof value === 'string' ? value.replace(/^local:/, '') : null;
    const frozenIdentityMatches = (!selection.verifiedAgentId || rawId(snapshot.agentId) === rawId(selection.verifiedAgentId))
      && (!selection.verifiedComposerId || rawId(snapshot.owner && snapshot.owner.composerId) === rawId(selection.verifiedComposerId));
    if (verified && frozenIdentityMatches && modelConfigMatchesJob(snapshot, job)) {
      selection.lastVerifiedAt = new Date().toISOString();
      return;
    }
    const error = createModelSelectionError('Cursor model configuration changed before submission', 'configuration_changed', true);
    const diagnostic = { ...selection, applied: false, stage, failureClass: 'configuration_changed',
      retryable: true, errorCode: error.code, lastError: error.message, failedAt: new Date().toISOString(),
      configurationCheck: { found: snapshot.found === true, verified: snapshot.verified === true,
        state: snapshot.state || null, source: snapshot.source || null, matches: !!verified,
        identityMatches: frozenIdentityMatches && modelConfigMatchesJob(snapshot, job) } };
    error.modelSelection = diagnostic;
    error.sent = ['dispatching', 'sent'].includes(job.sendState);
    error.confirmedNotSent = !error.sent;
    job.modelSelection = diagnostic;
    throw error;
  }

  async _readChatPanelDiagnostic(c) {
    try {
      return JSON.parse(await evalJS(c, EXPR_PAGE_CAPABILITIES) || '{}');
    } catch (error) {
      return { probeError: error instanceof Error ? error.message : String(error) };
    }
  }

  async _ensureChatPanel(c) {
    const snapshot = await this._readChatPanelDiagnostic(c);
    if (snapshot.modalVisible !== true && snapshot.hasWritableInput === true) return snapshot;
    if (isClipboardToastFalseModal(snapshot)) {
      const retried = await this._dismissClipboardToastFalseModal(c, snapshot);
      if (retried.modalVisible !== true && retried.hasWritableInput === true) return retried;
      throw createChatPanelUnavailableError(retried);
    }
    throw createChatPanelUnavailableError(snapshot);
  }

  // fork: 右上角 VS Code 通知 toast（class 含 monaco-list-row、带 role="dialog"）会被弹窗检测误判成阻塞对话框，
  // 例如 "Message copied to clipboard"。只对这种假阳性发一次 Escape 清掉通知，再探测一次；不循环，每个 CDP 连接只发一次。
  async _dismissClipboardToastFalseModal(c, snapshot) {
    const modalLabel = snapshot && snapshot.modalLabel ? String(snapshot.modalLabel) : '';
    const alreadySent = !!(c && c.__clipboardToastEscapeSent);
    console.error(`【自动清除剪贴板复制提示假弹窗】触发原因 modalLabel=${JSON.stringify(modalLabel)} 本次投递此前是否已发过Escape=${alreadySent}`);
    if (alreadySent) {
      console.error('【自动清除剪贴板复制提示假弹窗】是否发出 Escape=否（一次性规则：同一次投递不重发）');
    } else {
      try {
        await chord(c, 0, 'Escape', 'Escape', 27);
        if (c) c.__clipboardToastEscapeSent = true;
        console.error('【自动清除剪贴板复制提示假弹窗】是否发出 Escape=是（modifiers=0 key=Escape vk=27）');
      } catch (error) {
        console.error(`【自动清除剪贴板复制提示假弹窗】是否发出 Escape=否（发送失败: ${error instanceof Error ? error.message : String(error)}）`);
      }
    }
    await sleep(800);
    const retried = await this._readChatPanelDiagnostic(c);
    const usable = retried.modalVisible !== true && retried.hasWritableInput === true;
    console.error(`【自动清除剪贴板复制提示假弹窗】重试后 modalVisible=${retried.modalVisible === true} hasWritableInput=${retried.hasWritableInput === true} 最终判定=${usable ? '继续' : '抛错'}`);
    return { ...retried, toastAutoDismissed: true };
  }

  async _throwChatPanelUnavailableAfterNoInput(c) {
    const snapshot = await this._readChatPanelDiagnostic(c);
    if (isClipboardToastFalseModal(snapshot)) {
      const retried = await this._dismissClipboardToastFalseModal(c, snapshot);
      if (retried.modalVisible !== true && retried.hasWritableInput === true) return;
      throw createChatPanelUnavailableError({ ...retried, inputStateChanged: retried.hasWritableInput === true });
    }
    throw createChatPanelUnavailableError({
      ...snapshot,
      inputStateChanged: snapshot.hasWritableInput === true,
    });
  }

  // 清空对话上下文：定位 "New Agent" 钮后【Alt+click】——Alt 修饰使其执行 Replace Agent（清空旧对话），
  // 而非新建（aria 标注 "New Agent (Ctrl+N) / [Alt] Replace Agent"）。2026-06-08 实测回复区 markdown DOM 清空
  // 2719→17，避免 extract 串旧对话。找不到钮则跳过沿用当前（不阻断查询）。
  async _newChat(c, options = {}) {
    if (options.uiFlavor === 'agents_v2' && options.projectPath) {
      const created = JSON.parse(await evalJS(c, exprCreateAgentForWorkspace(options.projectPath)) || '{}');
      if (options.job) {
        options.job.workspaceBindingChecks = { before_create: { ...created, checkedAt: new Date().toISOString() } };
      }
      if (!created.ok) {
        throw createWorkspaceBindingError(created);
      }
      if (created.workspaceSelectionRequired) {
        await sleep(250);
        const selected = JSON.parse(await evalJS(c, exprSelectAgentWorkspace(options.projectPath, { workspaceId: created.workspaceId })) || '{}');
        if (options.job) options.job.workspaceBindingChecks.project_selection = { ...selected, checkedAt: new Date().toISOString() };
        if (!selected.ok) throw createWorkspaceBindingError(selected);
      }
      await sleep(created.workspaceSelectionRequired ? 750 : 1100);
      const actual = JSON.parse(await evalJS(c, exprInspectAgentWorkspace(options.projectPath, { excludedAgentIds: created.previousAgentIds })) || '{}');
      if (options.job) options.job.workspaceBindingChecks.after_create = { ...actual, checkedAt: new Date().toISOString() };
      if (!actual.ok) throw createWorkspaceBindingError(actual);
      if (actual.workspaceId !== created.workspaceId) {
        throw createWorkspaceBindingError({ ...actual, ok: false, state: 'created_workspace_id_mismatch' });
      }
      return true;
    }
    return this._clickNewAgent(c, true);
  }

  async _clickNewAgent(c, replaceCurrent) {
    try {
      const pos = await evalJS(c, EXPR_FIND_NEWAGENT);
      if (!pos) return false;
      const { x, y } = JSON.parse(pos);
      const modifiers = replaceCurrent ? 1 : 0;
      await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1, modifiers });
      await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1, modifiers });
      await sleep(1100);   // 等新对话初始化（输入框重建 + 回复区清空）
      return true;
    } catch { return false; }
  }

  async _ensureHistoryOpen(c) {
    if (await evalJS(c, EXPR_AGENT_ADAPTER_READY)) return true;
    if (await evalJS(c, EXPR_HISTORY_OPEN)) return true;
    const pos = await evalJS(c, EXPR_FIND_HISTORY);
    if (!pos) return false;
    const { x, y } = JSON.parse(pos);
    await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    await sleep(450);
    return !!(await evalJS(c, EXPR_AGENT_ADAPTER_READY));
  }

  async _closeHistory(c) {
    try {
      if (await evalJS(c, EXPR_HISTORY_OPEN)) {
        await chord(c, 0, 'Escape', 'Escape', 27);
        await sleep(180);
      }
    } catch {}
  }

  async _readAgentEntries(c, keepOpen = false) {
    if (!(await this._ensureHistoryOpen(c))) throw new Error('Cursor Agent list adapter is unavailable');
    try {
      const snapshot = JSON.parse(await evalJS(c, EXPR_HISTORY_ENTRIES));
    if (!snapshot.ok) throw new Error(snapshot.error || 'Agent History React adapter is unavailable');
      return snapshot.entries || [];
    } finally {
      if (!keepOpen) await this._closeHistory(c);
    }
  }

  _canBindFifoHistory(job) {
    return !!job;
  }

  async _snapshotAgentEntries(c) {
    try {
      return await this._readAgentEntries(c);
    } catch {
      return null;
    }
  }

  async _resolveNewAgent(c, beforeEntries, options = {}) {
    if (!Array.isArray(beforeEntries)) return null;
    try {
      const candidate = selectNewAgentEntry(beforeEntries, await this._readAgentEntries(c));
      if (!candidate) return null;
      if (options.requireActive
        && !candidate.showSpinner
        && classifyParallelTerminalIcon(candidate.icon) === 'unknown') {
        return null;
      }
      return candidate;
    } catch {
      return null;
    }
  }

  _applyAgentIdentity(job, agent) {
    if (!job || !agent || !agent.id) return;
    job.agentId = agent.id;
    job.agentLabel = agent.label || job.agentLabel || null;
  }

  async _bindFifoComposerIdentity(c, job) {
    if (!this._canBindFifoHistory(job) || (job && job.agentId)) return;
    try {
      const snapshot = JSON.parse(await evalJS(c, EXPR_VISIBLE_COMPOSER) || '{}');
      if (snapshot && snapshot.ok && snapshot.id) this._applyAgentIdentity(job, { id: snapshot.id });
    } catch {}
  }

  async _bindFifoAgentAfterComposerReady(c, job, beforeEntries) {
    if (!this._canBindFifoHistory(job) || !Array.isArray(beforeEntries)) return;
    if (job.newChat === false) {
      const selected = beforeEntries.find((entry) => entry && entry.isSelected && entry.id);
      if (selected) this._applyAgentIdentity(job, selected);
      return;
    }
    for (let i = 0; i < 5 && !job.agentId; i++) {
      const agent = await this._resolveNewAgent(c, beforeEntries, { requireActive: false });
      if (agent) {
        this._applyAgentIdentity(job, agent);
        return;
      }
      await sleep(350);
    }
    if (job.agentId) return;
    try {
      const after = await this._readAgentEntries(c);
      const selected = (after || []).find((entry) => entry && entry.isSelected && entry.id);
      if (selected) this._applyAgentIdentity(job, selected);
    } catch {}
  }

  async _bindFifoAgentAfterSend(c, job, beforeEntries, providerErrorBaseline) {
    if (!this._canBindFifoHistory(job) || !Array.isArray(beforeEntries)) return;
    for (let i = 0; i < 24; i++) {
      await sleep(350);
      await this._throwIfNewProviderError(c, providerErrorBaseline);
      let entries = null;
      try { entries = await this._readAgentEntries(c); } catch {}
      if (!Array.isArray(entries)) continue;
      const promoted = selectPromotedFifoEntry(beforeEntries, job.agentId, entries);
      if (promoted) {
        job.provisionalAgentId = job.agentId || null;
        this._applyAgentIdentity(job, promoted);
        return;
      }
      const current = job.agentId ? entries.find((entry) => entry && entry.id === job.agentId) : null;
      if (current && isDurablyRegisteredParallelEntry(current)) return;
      if (!job.agentId) {
        const candidate = selectNewAgentEntry(beforeEntries, entries);
        if (candidate && isDurablyRegisteredParallelEntry(candidate)) {
          this._applyAgentIdentity(job, candidate);
          return;
        }
      }
    }
  }

  async _fillPrompt(c, text, job, timeoutMs = 2500) {
    await this._verifyAgentsWorkspace(c, job);
    const prepared = await evalJS(c, EXPR_PREPARE_INPUT);
    if (prepared !== 'READY') return prepared;
    try {
      await c.send('Input.insertText', { text: String(text) });
    } catch {
      return 'EXEC_FAIL';
    }
    const deadline = Date.now() + timeoutMs;
    let snapshot = {};
    do {
      this._throwIfCancelledBeforeSend(job);
      try { snapshot = JSON.parse(await evalJS(c, EXPR_SNAP)); } catch {}
      if (Number(snapshot.inputTextLength || 0) > 0 && snapshot.sendReady === true) {
        return String(text).slice(0, 30);
      }
      if (Date.now() >= deadline) break;
      await sleep(Math.min(100, Math.max(0, deadline - Date.now())));
    } while (Date.now() <= deadline);
    const error = new Error('Cursor composer did not become send-ready after trusted input');
    error.code = 'CURSOR_COMPOSER_NOT_SEND_READY';
    error.confirmedNotSent = true;
    error.composerDiagnostic = {
      inputTextLength: Number(snapshot.inputTextLength || 0),
      sendReady: snapshot.sendReady === true,
      runtimeMode: this.runtimeMode,
    };
    throw error;
  }

  async _verifyAgentsWorkspace(c, job, stage = 'before_fill') {
    if (!job || job.targetUiFlavor !== 'agents_v2') return;
    const projectPath = job.projectPath || this.projectPath;
    const diagnostic = JSON.parse(await evalJS(c, exprInspectAgentWorkspace(projectPath, {
      agentId: job.agentId || job.provisionalAgentId || job.workspaceBinding?.agentId,
      requireInputFocus: stage === 'before_send',
    })) || '{}');
    job.workspaceBinding = { ...diagnostic, checkedAt: new Date().toISOString() };
    job.workspaceBindingChecks = { ...job.workspaceBindingChecks, [stage]: job.workspaceBinding };
    if (!diagnostic.ok) throw createWorkspaceBindingError(diagnostic);
  }

  async _confirmSubmission(c, baselineCount = 0, providerErrorBaseline = '', job = null) {
    let lastSnapshot = {};
    const accepted = async () => {
      await this._throwIfNewProviderError(c, providerErrorBaseline);
      let snap = {};
      try { snap = JSON.parse(await evalJS(c, EXPR_SNAP)); } catch {}
      lastSnapshot = snap;
      const inputTextLength = Number(snap.inputTextLength);
      return Number(snap.stop || 0) > 0
        || Number(snap.messageCount || 0) > Number(baselineCount || 0)
        || (Number.isFinite(inputTextLength) && inputTextLength === 0);
    };
    for (let i = 0; i < 6; i++) {
      await sleep(250);
      if (await accepted()) return 'enter';
    }
    try {
      await this._verifyAgentsWorkspace(c, job, 'before_send_fallback');
      await this._verifyModelPreferenceBeforeSend(c, job, 'before_send_fallback');
    } catch (error) {
      // Enter was already dispatched. A changed target prevents another click,
      // but cannot prove that the first submission was never accepted.
      error.confirmedNotSent = false;
      error.sent = true;
      throw error;
    }
    const clicked = await evalJS(c, EXPR_CLICK_SEND);
    // Enter can be accepted between the last snapshot and the fallback click.
    // A missing/disabled Send button is not evidence that nothing was submitted.
    if (clicked === 'CLICKED' || clicked === 'NO_SEND') {
      for (let i = 0; i < 20; i++) {
        await sleep(250);
        if (await accepted()) return clicked === 'CLICKED' ? 'button' : 'enter';
      }
    }
    const error = new Error(`Cursor submission could not be confirmed (submission_uncertain: ${clicked || 'unknown'}); Enter was dispatched, so inspect the bound Agent before retrying`);
    error.confirmedNotSent = false;
    error.sent = true;
    error.composerDiagnostic = {
      inputTextLength: Number.isFinite(Number(lastSnapshot.inputTextLength)) ? Number(lastSnapshot.inputTextLength) : null,
      sendReady: lastSnapshot.sendReady === true,
      stop: Number(lastSnapshot.stop || 0),
      messageCount: Number(lastSnapshot.messageCount || 0),
      fallbackResult: clicked || 'unknown',
    };
    throw error;
  }

  async _readProviderError(c) {
    const raw = await evalJS(c, EXPR_PROVIDER_ERROR);
    try {
      return JSON.parse(raw || '{"found":false}');
    } catch {
      return { found: false };
    }
  }

  async _throwIfNewProviderError(c, baselineSignature = '') {
    const providerError = await this._readProviderError(c);
    if (!providerError || providerError.found !== true) return;
    const signature = providerErrorSignature(providerError);
    if (baselineSignature && signature === baselineSignature) return;
    throw createProviderError(providerError);
  }

  async _submitParallelAgent(job) {
    const page = await findPage({
      targetId: this._lastLifecycle && this._lastLifecycle.targetId,
      purpose: 'parallel_agent',
      preferAgentsV2: true,
    });
    job.targetId = page.id;
    job.targetUiFlavor = page.capabilities && page.capabilities.uiFlavor || null;
    const c = makeClient(page.webSocketDebuggerUrl);
    let releaseRenderer;
    let sent = false;
    try {
      await c.ready;
      releaseRenderer = await activateCursorRenderer(c);
      this._throwIfCancelledBeforeSend(job);
      await this._ensureChatPanel(c);
      let before;
      try {
        before = await this._readAgentEntries(c);
      } catch (e) {
      return { fallbackReason: `parallel_agent prerequisite is unavailable: ${e.message}` };
      }
      const previousSelectedId = (before.find((e) => e.isSelected) || {}).id || null;
      this._throwIfCancelledBeforeSend(job);
      let createdForWorkspace = false;
      try {
        createdForWorkspace = job.targetUiFlavor === 'agents_v2' && job.projectPath
          ? await this._newChat(c, { uiFlavor: job.targetUiFlavor, projectPath: job.projectPath, job })
          : await this._clickNewAgent(c, false);
      } catch (error) {
        if (isAgentsWorkspaceBindError(error) && !error.workspaceBindingFailure) {
      return { fallbackReason: 'Agents Window could not bind the current repository; downgraded to FIFO/workbench before submission' };
        }
        throw error;
      }
      if (!createdForWorkspace) {
      return { fallbackReason: 'Cursor New Agent button was not found; downgraded to FIFO before submission' };
      }

      let provisionalAgent = null;
      // Cursor may register a local:<UUID> draft before submission. Keep that identity provisional:
      // publishing it as agentId would let cancel/reap callers observe an ID that can still be replaced.
      for (let i = 0; i < 5 && !provisionalAgent; i++) {
        try { provisionalAgent = selectUniqueNewAgentEntry(before, await this._readAgentEntries(c)); } catch {}
        if (!provisionalAgent) await sleep(350);
      }
      if (provisionalAgent) job.provisionalAgentId = provisionalAgent.id;

      await this._closeHistory(c);
      await this._ensureChatPanel(c);
      this._throwIfCancelledBeforeSend(job);
      await this._applyModelPreference(c, job.modelPreference, job);
      this._throwIfCancelledBeforeSend(job);
      const filled = await this._fillPrompt(c, job.prompt, job);
      if (filled === 'NO_INPUT') await this._throwChatPanelUnavailableAfterNoInput(c);
    if (filled === 'NO_INPUT' || filled === 'EXEC_FAIL') throw new Error('Failed to enter the parallel_agent task');
      await sleep(350);
      this._throwIfCancelledBeforeSend(job);
      const providerErrorBaseline = providerErrorSignature(await this._readProviderError(c));
      let baseline = { messageCount: 0 };
      try { baseline = JSON.parse(await evalJS(c, EXPR_SNAP)); } catch {}
      await this._verifyAgentsWorkspace(c, job, 'before_send');
      await this._verifyModelPreferenceBeforeSend(c, job, 'before_send');
      job.sendState = 'dispatching';
      await chord(c, 0, 'Enter', 'Enter', 13);
      await this._confirmSubmission(c, baseline.messageCount || 0, providerErrorBaseline, job);
      sent = true;
      job.sendState = 'sent';
      job.sentAt = new Date().toISOString();

      // Cursor 3.7 可能只在首次消息发送后才把 composer 登记进 Agent History。
      // 新版还会先登记 draft；只有进入 running/terminal 状态才算发送确认。若同时出现新的
      // provider error tray，则这是明确失败终态，释放占用但不自动重试。
      let agent = null;
      let ambiguousAgentIds = [];
      for (let i = 0; i < 40 && !agent; i++) {
        await sleep(350);
        await this._throwIfNewProviderError(c, providerErrorBaseline);
        try {
          const entries = await this._readAgentEntries(c);
          if (!job.provisionalAgentId) {
            provisionalAgent = selectUniqueNewAgentEntry(before, entries);
            if (provisionalAgent) job.provisionalAgentId = provisionalAgent.id;
          }
          agent = selectPromotedParallelEntry(before, job.provisionalAgentId, entries);
          if (!agent) {
            const fresh = listNewAgentEntries(before, entries);
            const selectedDurable = fresh.filter((entry) => entry.isSelected === true && isDurablyRegisteredParallelEntry(entry));
            if (selectedDurable.length > 1) ambiguousAgentIds = selectedDurable.map((entry) => entry.id);
          }
        } catch {}
      }
      if (!agent) {
      const e = new Error(ambiguousAgentIds.length > 1
        ? `The task was submitted, but multiple durable Agent History rows matched (${ambiguousAgentIds.join(', ')}); identity was not guessed and the reservation remains held`
        : job.provisionalAgentId
          ? `Cursor Agent draft ${job.provisionalAgentId} was submitted but did not promote to one durable Agent History row; the reservation remains held and automatic resubmission is forbidden`
          : 'The task may have been submitted, but a unique agentId could not be captured from Agent History; the reservation remains held and automatic resubmission is forbidden');
        e.sent = true;
        e.requiresGlobalReservation = !!job.provisionalAgentId || ambiguousAgentIds.length > 1;
        e.recoveryState = ambiguousAgentIds.length > 1
          ? 'ambiguous_agent_identity'
          : job.provisionalAgentId ? 'awaiting_durable_history' : 'unbound_agent';
        throw e;
      }
      this._applyAgentIdentity(job, agent);
      return { agent, previousSelectedId };
    } catch (e) {
      if (sent) e.sent = true;
      throw e;
    } finally {
      try { await this._closeHistory(c); }
      finally {
        try { await releaseRenderer?.(); } finally { c.close(); }
      }
    }
  }

  async _readResponseSnapshot(c) {
    let snapshot = { messageCount: 0, replyLength: 0, replyHash: 0, stop: 0 };
    try { snapshot = JSON.parse(await evalJS(c, EXPR_SNAP) || '{}'); } catch {}
    return {
      messageCount: Number(snapshot.messageCount || 0),
      replyLength: Number(snapshot.replyLength || 0),
      replyHash: Number(snapshot.replyHash || 0),
      stop: Number(snapshot.stop || 0),
    };
  }

  async _captureSessionResponseBaseline(c, timeoutMs = 15000, pollMs = 250) {
    const deadline = Date.now() + timeoutMs;
    let lastKey = '';
    while (Date.now() < deadline) {
      const snapshot = await this._readResponseSnapshot(c);
      const key = snapshot.messageCount > 0 && snapshot.replyLength > 0 && snapshot.stop === 0
        ? `${snapshot.messageCount}:${snapshot.replyLength}:${snapshot.replyHash}`
        : '';
      if (key && key === lastKey) {
        return {
          messageCount: snapshot.messageCount,
          replyLength: snapshot.replyLength,
          replyHash: snapshot.replyHash,
        };
      }
      lastKey = key;
      await sleep(pollMs);
    }
    throw cursorSessionError('SESSION_BASELINE_UNAVAILABLE', 'the previous completed reply did not hydrate to a stable snapshot before continuation');
  }

  async _submitSessionTurn(job) {
    if (!job.agentId) throw cursorSessionError('SESSION_AGENT_NOT_BOUND', job.sessionId || 'unknown session');
    const page = await findPage({
      targetId: this._lastLifecycle && this._lastLifecycle.targetId,
      purpose: 'parallel_agent',
      preferAgentsV2: true,
    });
    job.targetId = page.id;
    job.targetUiFlavor = page.capabilities && page.capabilities.uiFlavor || null;
    const c = makeClient(page.webSocketDebuggerUrl);
    let releaseRenderer;
    let sent = false;
    try {
      await c.ready;
      releaseRenderer = await activateCursorRenderer(c);
      this._throwIfCancelledBeforeSend(job);
      await this._ensureChatPanel(c);
      const entries = await this._readAgentEntries(c, true);
      const target = entries.find((entry) => entry && entry.id === job.agentId);
      if (!target) {
        throw cursorSessionError('SESSION_AGENT_NOT_FOUND', `Agent History does not contain ${job.agentId}`);
      }
      const previousSelectedId = (entries.find((entry) => entry.isSelected) || {}).id || null;
      if (!target.isSelected) {
        const opened = await evalJS(c, exprOpenAgent(job.agentId));
        if (opened !== 'OPENED') {
          throw cursorSessionError('SESSION_AGENT_OPEN_FAILED', `${job.agentId}: ${opened}`);
        }
      }
      await this._closeHistory(c);
      await this._waitForSelectedAgent(c, job.agentId);
      await this._ensureChatPanel(c);
      this._throwIfCancelledBeforeSend(job);
      await this._applyModelPreference(c, job.modelPreference, job);
      this._throwIfCancelledBeforeSend(job);
      job.responseBaseline = await this._captureSessionResponseBaseline(c);
      this._persistSessionResponseBaseline(job);
      const providerErrorBaseline = providerErrorSignature(await this._readProviderError(c));
      const filled = await this._fillPrompt(c, job.prompt, job);
      if (filled === 'NO_INPUT') await this._throwChatPanelUnavailableAfterNoInput(c);
      if (filled === 'NO_INPUT' || filled === 'EXEC_FAIL') {
        throw cursorSessionError('SESSION_INPUT_FAILED', 'failed to enter the continued task');
      }
      await sleep(350);
      this._throwIfCancelledBeforeSend(job);
      await this._verifyAgentsWorkspace(c, job, 'before_send');
      await this._verifyModelPreferenceBeforeSend(c, job, 'before_send');
      job.sendState = 'dispatching';
      await chord(c, 0, 'Enter', 'Enter', 13);
      await this._confirmSubmission(c, job.responseBaseline.messageCount, providerErrorBaseline, job);
      sent = true;
      job.sendState = 'sent';
      job.sentAt = new Date().toISOString();
      return {
        agent: { id: job.agentId, label: target.label || job.agentLabel || null },
        previousSelectedId,
      };
    } catch (error) {
      if (sent) error.sent = true;
      throw error;
    } finally {
      try { await this._closeHistory(c); }
      finally {
        try { await releaseRenderer?.(); } finally { c.close(); }
      }
    }
  }

  async _readParallelEntry(job) {
    return this._withUiLock(async () => {
      const page = await findPage({ targetId: job.targetId, purpose: 'parallel_agent' });
      const c = makeClient(page.webSocketDebuggerUrl);
      await c.ready;
      try {
        let entries = await this._readAgentEntries(c);
        let entry = entries.find((e) => e.id === job.agentId) || null;
        if (!entry && (job.execution === 'fifo' || job.effectiveExecution === 'fifo')) {
          const promoted = selectPromotedFifoEntry(job.historyBeforeEntries, job.agentId, entries);
          if (promoted) {
            job.provisionalAgentId = job.agentId || null;
            this._applyAgentIdentity(job, promoted);
            entry = promoted;
          }
        }
        if (entry && entry.registeredBySectionMap && classifyParallelTerminalIcon(entry.icon) === 'unknown') {
          const opened = await evalJS(c, exprOpenAgent(job.agentId));
          if (opened === 'OPENED') {
            await sleep(350);
            entries = await this._readAgentEntries(c);
            entry = entries.find((e) => e.id === job.agentId) || entry;
          }
        }
        return entry;
      } finally { c.close(); }
    });
  }

  _startParallelMonitor(job) {
    if (isTerminalTask(job) || !this.activeParallel.has(job.id) || job.monitorPromise) return false;
    const generation = Number(job.monitorGeneration || 0) + 1;
    job.monitorGeneration = generation;
    job.monitorAttached = true;
    let monitorPromise;
    monitorPromise = this._monitorParallelAgent(job, generation)
      .catch((error) => this._withJobLock(job, async () => {
        if (!this._monitorOwns(job, generation)) return;
        this._failParallelJob(job, error);
      }))
      .finally(() => {
        if (job.monitorPromise === monitorPromise) {
          job.monitorPromise = null;
          job.monitorAttached = false;
        }
      });
    job.monitorPromise = monitorPromise;
    return true;
  }

  _taskWaitDeadline(job, timeoutMs = job?.timeoutMs) {
    if (!job) return Date.now() + timeoutMs;
    if (!Number.isFinite(job.waitDeadlineAt)) {
      const sentAt = Date.parse(job.sentAt || '');
      job.waitDeadlineAt = (Number.isFinite(sentAt) ? sentAt : Date.now()) + timeoutMs;
    }
    return job.waitDeadlineAt;
  }

  async _monitorParallelAgent(job, generation) {
    const deadline = this._taskWaitDeadline(job);
    let sawGenerating = false;
    let completedStable = 0;
    let missingPolls = 0;
    let transientErrors = 0;
    let terminalErrorStable = 0;
    let lastTerminalErrorSignature = '';
    let collectionAttempts = 0;
    let lastCollectionError = '';
    while (Date.now() < deadline) {
      if (!this._monitorOwns(job, generation)) return;
      await sleep(1400);
      if (!this._monitorOwns(job, generation)) return;
      let entry;
      try {
        entry = await this._readParallelEntry(job);
        if (!this._monitorOwns(job, generation)) return;
        transientErrors = 0;
      } catch (e) {
        transientErrors++;
        // Cursor 切换 Agent、收起侧栏或 History 菜单重渲染时可能短暂不可读。
        // 保留约一分钟恢复窗口；超出后进入 needs_attention，绝不把已发送任务自动重发。
        if (transientErrors >= 45) throw new Error(`Agent History remained unreadable: ${e.message}`);
        continue;
      }
      if (!entry) {
        missingPolls++;
        if (missingPolls >= 45) throw new Error(`Agent History continued to omit ${job.agentId}`);
        continue;
      }
      missingPolls = 0;
      if (entry.showSpinner) {
        sawGenerating = true;
        completedStable = 0;
        terminalErrorStable = 0;
        lastTerminalErrorSignature = '';
        continue;
      }
      const terminalClass = classifyParallelTerminalIcon(entry.icon);
      if (terminalClass === 'failed' || terminalClass === 'cancelled' || terminalClass === 'needs_attention') {
        const stableError = updateStableEntryObservation(lastTerminalErrorSignature, terminalErrorStable, entry);
        terminalErrorStable = stableError.count;
        lastTerminalErrorSignature = stableError.signature;
        completedStable = 0;
        if (terminalErrorStable >= 2) {
          if (terminalClass === 'needs_attention') {
        throw new Error(`Cursor Agent ${job.agentId} is waiting for user action`);
          }
          if (terminalClass === 'cancelled') {
            await this._withJobLock(job, async () => {
              if (!this._monitorOwns(job, generation)) return;
              job.terminalEvidence = `stable_history_icon:${entry.icon}`;
        this._cancelJob(job, `Cursor Agent ${job.agentId} reached a stable cancelled terminal state`, {
                underlyingStopConfirmed: true,
              });
            });
            return;
          }
        const error = new Error(`Cursor Agent ${job.agentId} reached stable failure state ${entry.icon}`);
          error.confirmedTerminal = true;
          throw error;
        }
        continue;
      }
      terminalErrorStable = 0;
      lastTerminalErrorSignature = '';
      const completedIcon = terminalClass === 'completed';
      if (completedIcon) {
        completedStable++;
        // 极短任务可能在首次轮询前已完成；此时以两次稳定完成状态替代 sawGenerating。
        if (sawGenerating || completedStable >= 2) {
          const outcome = await this._withJobLock(job, async () => {
            if (!this._monitorOwns(job, generation)) return 'stale';
            job.phase = 'collecting';
            try {
              const result = await this._withUiLock(() => this._collectParallelAgent(job));
              if (!this._monitorOwns(job, generation)) return 'stale';
              job.error = null;
              job.terminalEvidence = `stable_history_icon:${entry.icon}`;
              this.activeParallel.delete(job.id);
              this._finishJob(job, result);
              this._drain();
              this._maybeRestoreParallelOrigin();
              return 'completed';
            } catch (error) {
              if (!this._monitorOwns(job, generation)) return 'stale';
              collectionAttempts++;
              lastCollectionError = error.message;
        job.error = `Result collection attempt ${collectionAttempts} did not complete; retrying: ${error.message}`;
              job.phase = 'running';
              return 'retry';
            }
          });
          if (outcome === 'completed' || outcome === 'stale') return;
          completedStable = 0;
          await sleep(1200);
          continue;
        }
      } else {
        completedStable = 0;
      }
    }
    if (!this._monitorOwns(job, generation)) return;
    const detail = lastCollectionError ? `; last collection error: ${lastCollectionError}` : '';
    const recovered = await this._withJobLock(job, async () => {
      if (!this._monitorOwns(job, generation)) return true;
      // One terminal probe at expiry; only explicit reap grants another monitoring budget.
      const result = await this._reapParallelJobLocked(job, { reattach: false, preserveMonitor: true });
      return isTerminalTask(job) || result.state === 'terminal_uncollected';
    });
    if (!recovered) throw new Error(`Cursor ${job.effectiveExecution || job.execution || 'Agent'} task timed out (${job.timeoutMs}ms)${detail}`);
  }

  async _requestExactAgentSelection(c, agentId) {
    if (!(await this._ensureHistoryOpen(c))) return 'REACT_ADAPTER_UNAVAILABLE';
    try {
      return await evalJS(c, exprOpenAgent(agentId));
    } finally {
      await this._closeHistory(c);
    }
  }

  async _waitForSelectedAgent(c, agentId, timeoutMs = 15000, retryDelayMs = 2500, pollMs = 250) {
    const deadline = Date.now() + timeoutMs;
    const retryAt = Date.now() + retryDelayMs;
    let retried = false;
    while (Date.now() < deadline) {
      const entries = await this._readAgentEntries(c);
      const target = entries.find((e) => e.id === agentId);
      if (target && target.isSelected) return true;
      if (!retried && Date.now() >= retryAt) {
        retried = true;
        await this._requestExactAgentSelection(c, agentId);
      }
      await sleep(pollMs);
    }
    throw new Error(`After opening ${agentId}, it could not be confirmed as the selected Agent`);
  }

  async _withRestoredAgentSelection(c, job, operation) {
    const entries = await this._readAgentEntries(c, true);
    const previousSelectedId = (entries.find((entry) => entry.isSelected) || {}).id || null;
    try {
      return await operation();
    } finally {
      if (previousSelectedId && previousSelectedId !== job.agentId) {
        try {
          const opened = await this._requestExactAgentSelection(c, previousSelectedId);
          if (opened !== 'OPENED') throw new Error(`Unable to restore ${previousSelectedId}: ${opened}`);
          await this._waitForSelectedAgent(c, previousSelectedId);
        } catch (error) {
          job.uiDiagnostic = { ...job.uiDiagnostic, selectionRestore: { state: 'failed', agentId: previousSelectedId, detail: String(error.message).slice(0, 500) } };
        }
      }
    }
  }

  async _collectParallelAgent(job) {
    const page = await findPage({ targetId: job.targetId, purpose: 'parallel_agent' });
    const c = makeClient(page.webSocketDebuggerUrl);
    await c.ready;
    try {
      return await this._withRestoredAgentSelection(c, job, async () => {
      const opened = await evalJS(c, exprOpenAgent(job.agentId));
      if (opened !== 'OPENED') throw new Error(`Unable to open ${job.agentId}: ${opened}`);
      await this._closeHistory(c);
      await this._waitForSelectedAgent(c, job.agentId);

      let answer = '';
      let lastKey = '';
      let stable = 0;
      // Agent History 已给出完成图标，但打开会话后的 Markdown/虚拟列表仍可能延迟挂载。
      // 给视图约 24 秒稳定时间，并允许只有一个可见 Markdown（常见于用户 prompt 不是 markdown 的情况）。
      for (let i = 0; i < 80; i++) {
        const snap = await this._readResponseSnapshot(c);
        const candidate = String(await evalJS(c, EXPR_EXTRACT) || '').trim();
        const hasNewTurn = isSessionTurnReplyReady(job.responseBaseline, snap);
        if (candidate && hasNewTurn && Number(snap.stop || 0) === 0) {
          const key = `${snap.replyLength}:${snap.replyHash}`;
          if (key === lastKey) stable++; else { lastKey = key; stable = 0; }
          if (stable >= 1) { answer = candidate; break; }
        }
        await sleep(300);
      }
      if (!answer) throw new Error(`${job.agentId} was opened, but no final assistant reply was found`);

      return answer;
      });
    } finally {
      try { await this._closeHistory(c); } finally { c.close(); }
    }
  }

  _reapWithoutResult(job, error, evidence) {
    if (isTerminalTask(job)) return;
    const message = error instanceof Error ? error.message : String(error || 'The Cursor Agent terminated, but its final reply could not be collected');
    job.status = 'needs_attention';
    job.phase = 'orphaned';
    job.finishedAt = null;
    job.error = message;
    job.result = null;
    job.resultUnavailable = true;
    job.terminalEvidence = evidence || 'stable_completed_history_icon';
    job.recoveryState = 'terminal_result_uncollected';
    job.reservationScope = job.effectiveExecution === 'fifo' ? 'global' : uncertainSubmissionReservationScope(job, error);
    this._safeSettleSessionJob(job, 'terminal_result_uncollected', { needsAttention: true });
  }

  _abandonJob(job, reason) {
    if (isTerminalTask(job)) return this._taskView(job, true);
    const message = String(reason || '').trim();
    this._invalidateParallelMonitor(job);
    this.queue = this.queue.filter((candidate) => candidate.id !== job.id);
    this.activeCli.delete(job.id);
    this.activeParallel.delete(job.id);
    job.status = 'abandoned';
    job.phase = 'abandoned';
    job.finishedAt = new Date().toISOString();
    job.error = message;
    job.cancelReason = message;
    job.underlyingStopConfirmed = false;
    job.terminalEvidence = 'explicit_abandon_acknowledgement';
    job.recoveryState = 'released_unconfirmed';
    job.reservationScope = null;
    this._safeSettleSessionJob(job, 'abandoned', {
      needsAttention: true,
      attention: 'The Bridge released the task reservation without proving that the Cursor Agent stopped. This session cannot continue safely.',
    });
    if (!job.settled) {
      job.settled = true;
      job.reject(new Error(message));
    }
    this._drain();
    this._maybeRestoreParallelOrigin();
    return this._taskView(job, true);
  }

  async _readStableParallelEntry(job) {
    let first;
    let second;
    try {
      first = await this._readParallelEntry(job);
      await sleep(300);
      second = await this._readParallelEntry(job);
    } catch (error) {
      job.lastRecoveryAt = new Date().toISOString();
      job.recoveryState = 'history_unavailable';
      job.error = `Failed to recheck Agent History: ${error.message}`;
      return { stable: false, error: error.message, entry: null };
    }
    job.lastRecoveryAt = new Date().toISOString();
    if (!first || !second) {
      job.recoveryState = 'agent_missing';
      return { stable: false, error: 'The bound agentId was not found in Agent History', entry: second || first || null };
    }
    const stable = first.id === second.id && second.id === job.agentId
      && first.showSpinner === second.showSpinner
      && String(first.icon || '') === String(second.icon || '');
    return { stable, entry: second, error: stable ? null : 'Agent History state is not yet stable' };
  }

  async _reapParallelJob(job, options = {}) {
    if (!job) return { changed: false, state: 'missing', task: null };
    return this._withJobLock(job, () => this._reapParallelJobLocked(job, options));
  }

  async _reapParallelJobLocked(job, options = {}) {
    if (!job || isTerminalTask(job)) return { changed: false, state: 'terminal', task: this._taskView(job, true) };
    if (!this.activeParallel.has(job.id)) {
      return { changed: false, state: 'not_parallel_reservation', task: this._taskView(job, true) };
    }
    if (!job.agentId) {
      job.lastRecoveryAt = new Date().toISOString();
      job.recoveryState = 'unbound_agent';
      return { changed: false, state: 'unbound_agent', next: 'The FIFO orphan has no agentId that can be safely rebound. Confirm that it stopped in the Cursor UI before explicitly abandoning it.', task: this._taskView(job, true) };
    }

    // 显式 reconcile 接管该任务；使所有旧 monitor generation 失效，避免旧 catch/finally 覆盖本次结论。
    if (!options.preserveMonitor) this._invalidateParallelMonitor(job);

    const observed = await this._readStableParallelEntry(job);
    if (!observed.stable || !observed.entry) {
      return { changed: false, state: job.recoveryState || 'unstable', error: observed.error, task: this._taskView(job, true) };
    }
    const entry = observed.entry;
    const icon = String(entry.icon || '');
    if (entry.showSpinner) {
      job.status = 'running';
      job.phase = 'running';
      job.error = null;
      job.recoveryState = 'monitoring';
      // An explicit reap may grant a fresh monitoring budget; automatic recovery never does.
      if (options.reattach !== false && !job.cancelRequested) job.waitDeadlineAt = Date.now() + job.timeoutMs;
      const attached = options.reattach !== false && !job.cancelRequested && this._startParallelMonitor(job);
      return { changed: attached, state: 'running', monitorReattached: attached, task: this._taskView(job, true) };
    }
    const terminalClass = classifyParallelTerminalIcon(icon);
    if (terminalClass === 'cancelled') {
      job.terminalEvidence = `stable_history_icon:${icon || 'cancelled'}`;
      const task = this._cancelJob(job, `Cursor Agent ${job.agentId} reached a cancelled terminal state`, { underlyingStopConfirmed: true });
      return { changed: true, state: 'cancelled', task };
    }
    if (terminalClass === 'failed') {
      const error = new Error(`Cursor Agent ${job.agentId} reached stable failure state ${icon}`);
      job.terminalEvidence = `stable_history_icon:${icon}`;
      this.activeParallel.delete(job.id);
      this._failJob(job, error);
      this._drain();
      this._maybeRestoreParallelOrigin();
      return { changed: true, state: 'failed', task: this._taskView(job, true) };
    }
    if (terminalClass === 'completed') {
      job.phase = 'collecting';
      try {
        const result = await this._withUiLock(() => this._collectParallelAgent(job));
        job.error = null;
        job.terminalEvidence = `stable_history_icon:${icon}`;
        this.activeParallel.delete(job.id);
        this._finishJob(job, result);
        this._drain();
        this._maybeRestoreParallelOrigin();
        return { changed: true, state: 'completed', task: this._taskView(job, true) };
      } catch (error) {
        this._reapWithoutResult(job, error, `stable_history_icon:${icon}`);
        return {
          changed: false,
          state: 'terminal_uncollected',
          error: error.message,
        next: 'The underlying Agent is stably complete, but its final reply has not been collected. Retry with reap, or explicitly abandon only if a missing reply is acceptable.',
          task: this._taskView(job, true),
        };
      }
    }
    job.status = 'needs_attention';
    job.phase = 'orphaned';
    job.recoveryState = 'idle_unconfirmed';
    return { changed: false, state: 'idle_unconfirmed', task: this._taskView(job, true) };
  }

  async _readVisibleComposer(c) {
    try {
      return JSON.parse(await evalJS(c, EXPR_VISIBLE_COMPOSER) || '{}');
    } catch {
      return { ok: false, state: 'composer_evaluate_failed' };
    }
  }

  async _stopBoundAgentViaComposer(c, job) {
    let clickResult;
    try { clickResult = JSON.parse(await evalJS(c, exprClickBoundComposerStop(job.agentId))); }
    catch (error) { clickResult = { clicked: false, state: 'stop_evaluate_failed', error: error.message }; }
    if (!clickResult.clicked) {
      const snap = await this._readVisibleComposer(c);
      if (snap.ok && snap.id === job.agentId && snap.status && snap.status !== 'generating') {
        if (/cancel/.test(String(snap.status))) {
          return { confirmed: true, clicked: false, state: 'already_cancelled', icon: snap.status };
        }
        return { confirmed: false, clicked: false, state: 'target_not_generating', icon: snap.status };
      }
      return { confirmed: false, ...clickResult };
    }

    let stableTerminal = 0;
    let lastSignature = '';
    let status = null;
    for (let i = 0; i < 24; i++) {
      await sleep(250);
      const snap = await this._readVisibleComposer(c);
      if (!snap.ok) status = 'detached';
      else if (snap.id !== job.agentId) status = 'replaced';
      else status = snap.status || null;
      let stopCount = null;
      try {
        const pageSnap = JSON.parse(await evalJS(c, EXPR_SNAP) || '{}');
        stopCount = Number(pageSnap.stop);
      } catch {}
      const terminal = (status && status !== 'generating') || stopCount === 0;
      const signature = terminal ? `${job.agentId}:${status || 'stopped'}:${stopCount}` : '';
      if (terminal && signature === lastSignature) stableTerminal++; else stableTerminal = terminal ? 1 : 0;
      lastSignature = signature;
      if (stableTerminal >= 2) break;
    }
    const confirmed = isTargetedStopConfirmed(clickResult, stableTerminal);
    return {
      confirmed,
      clicked: true,
      state: confirmed ? 'stopped' : status && status !== 'generating' ? 'stop_unconfirmed' : 'composer_missing_after_stop',
      icon: status,
      click: clickResult,
    };
  }

  async _stopBoundAgentViaHistory(c, job, options = {}) {
    const restorePrevious = options.restorePrevious === true;
    let previousSelectedId = null;
    try {
      const entries = await this._readAgentEntries(c, true);
      const target = entries.find((entry) => entry.id === job.agentId);
      previousSelectedId = (entries.find((entry) => entry.isSelected) || {}).id || null;
      if (!target) return { confirmed: false, state: 'agent_missing' };
      if (!target.showSpinner) {
        const terminalClass = classifyParallelTerminalIcon(target.icon);
        if (terminalClass === 'cancelled') {
          return { confirmed: true, clicked: false, state: 'already_cancelled', icon: target.icon || null };
        }
        return { confirmed: false, clicked: false, state: 'target_not_generating', icon: target.icon || null };
      }
      const opened = await evalJS(c, exprOpenAgent(job.agentId));
      if (opened !== 'OPENED') return { confirmed: false, state: opened || 'open_failed' };
      await this._closeHistory(c);
      await this._waitForSelectedAgent(c, job.agentId);
      const selectedEntries = await this._readAgentEntries(c, true);
      const selected = selectedEntries.filter((entry) => entry.isSelected);
      const selectedTarget = selected.length === 1 && selected[0].id === job.agentId
        ? selected[0]
        : null;
      if (!selectedTarget || !selectedTarget.showSpinner) {
        return { confirmed: false, clicked: false, state: 'selected_agent_not_generating' };
      }
      let clickResult;
      try { clickResult = JSON.parse(await evalJS(c, exprClickSelectedAgentStop(job.agentId))); }
      catch (error) { clickResult = { clicked: false, state: 'stop_evaluate_failed', error: error.message }; }
      await this._closeHistory(c);
      if (!clickResult.clicked) return { confirmed: false, ...clickResult };

      let stableTerminal = 0;
      let lastSignature = '';
      let finalTarget = null;
      for (let i = 0; i < 24; i++) {
        await sleep(250);
        try {
          const afterEntries = await this._readAgentEntries(c);
          finalTarget = afterEntries.find((entry) => entry.id === job.agentId) || null;
        } catch {
          finalTarget = null;
        }
        const icon = String(finalTarget && finalTarget.icon || '');
        const terminal = !!finalTarget
          && !finalTarget.showSpinner
          && /circle-slash|cancel|check-circled|check|error|failed|warning/i.test(icon);
        const signature = terminal ? `${finalTarget.id}:${icon}` : '';
        if (terminal && signature === lastSignature) stableTerminal++; else stableTerminal = terminal ? 1 : 0;
        lastSignature = signature;
        if (stableTerminal >= 2) break;
      }
      const confirmed = isTargetedStopConfirmed(clickResult, stableTerminal);
      return {
        confirmed,
        clicked: true,
        state: confirmed ? 'stopped' : finalTarget ? 'stop_unconfirmed' : 'agent_missing_after_stop',
        icon: finalTarget && finalTarget.icon,
        click: clickResult,
      };
    } finally {
      try {
        if (restorePrevious && previousSelectedId && previousSelectedId !== job.agentId && await this._ensureHistoryOpen(c)) {
          await evalJS(c, exprOpenAgent(previousSelectedId));
          await this._closeHistory(c);
          await this._waitForSelectedAgent(c, previousSelectedId);
        }
      } catch {}
      await this._closeHistory(c);
    }
  }

  async _stopBoundAgentOnClient(c, job, options = {}) {
    if (!job || !job.agentId) return { confirmed: false, state: 'unbound_agent' };
    const preferComposer = options.preferComposer === true
      || job.execution === 'fifo'
      || job.effectiveExecution === 'fifo';
    if (preferComposer) {
      const composerStop = await this._stopBoundAgentViaComposer(c, job);
      if (composerStop.confirmed || composerStop.clicked) return composerStop;
    }
    let historyResult;
    try {
      historyResult = await this._stopBoundAgentViaHistory(c, job, options);
    } catch (error) {
      historyResult = { confirmed: false, state: 'history_unavailable', error: error.message };
    }
    if (historyResult.confirmed
      || !['adapter_unavailable', 'agent_missing', 'history_unavailable', 'unbound_agent'].includes(historyResult.state)
        && !/适配器不可用|REACT_ADAPTER|Agent History/.test(String(historyResult.error || ''))) {
      return historyResult;
    }
    if (preferComposer) return historyResult;
    return this._stopBoundAgentViaComposer(c, job);
  }

  async _stopParallelAgent(job) {
    if (!job.agentId) return { confirmed: false, state: 'unbound_agent' };
    return this._withUiLock(async () => {
      const page = await findPage({ targetId: job.targetId, purpose: 'parallel_agent' });
      const c = makeClient(page.webSocketDebuggerUrl);
      await c.ready;
      try {
        return await this._stopBoundAgentOnClient(c, job, { restorePrevious: true });
      } finally {
        c.close();
      }
    });
  }

  async taskControl(taskId, options = {}) {
    const id = String(taskId || '').trim();
    if (!id) throw new Error('task_id must not be empty');
    const job = this.tasks.get(id);
    if (!job) return { found: false, taskId: id };
    const action = String(options.action || 'reap').trim().toLowerCase();
    if (!['reap', 'cancel', 'abandon'].includes(action)) {
      throw new Error(`Unsupported action=${action}; expected reap, cancel, or abandon`);
    }
    const reason = String(options.reason || '').trim();
    const expectedAgentId = String(options.expectedAgentId || '').trim();
    if (action !== 'reap' && options.confirm !== true) throw new Error(`${action} requires confirm=true`);
    const submittingCancelWithoutPublishedId = action === 'cancel'
      && job.phase === 'submitting'
      && !expectedAgentId;
    if (job.agentId && action !== 'reap' && !submittingCancelWithoutPublishedId && expectedAgentId !== job.agentId) {
      throw new Error(`expected_agent_id does not match; the task is bound to ${job.agentId}`);
    }
    // cancel latch 必须在第一个 await 之前写入，避免 submitting 期间等待 job lock 而错过发送前门禁。
    if (action === 'cancel' && !isTerminalTask(job)) {
      job.cancelRequested = true;
    job.cancelReason = reason || (job.execution === 'parallel_agent' ? 'User requested Cursor Agent cancellation' : 'User requested FIFO task cancellation');
      job.cancelRequestSeq = Number(job.cancelRequestSeq || 0) + 1;
      if (job.cceSource === 'cli') job.cliAbortController?.abort();
    }
    const result = await this._withJobLock(job, () => this._taskControlLocked(job, action, {
      ...options,
      reason,
      expectedAgentId,
    }));
    if (result && result.task) result.task = this._compactTaskView(job);
    return result;
  }

  async _taskControlLocked(job, action, options) {
    if (action === 'reap') {
      if (job.cceSource === 'cli') {
        return { found: true, action, changed: false, state: job.status, task: this._taskView(job, true),
          ...(job.phase === 'orphaned' ? { next: 'Inspect the owned CLI process before explicitly abandoning an unconfirmed task; CLI tasks are never recovered through Agent History.' } : {}) };
      }
      const result = await this._reapParallelJobLocked(job, { reattach: true });
      if (result.state === 'not_parallel_reservation' && job.phase === 'orphaned') {
        result.next = job.agentId
        ? 'The bound task has no recoverable reservation. Inspect its current state before cancelling.'
        : 'The FIFO orphan has no agentId that can be safely rebound. Confirm that it stopped in the Cursor UI before explicitly abandoning it.';
      }
      return { found: true, action, ...result };
    }
    if (isTerminalTask(job)) {
      return { found: true, action, changed: false, state: job.status, alreadyTerminal: true, task: this._taskView(job, true) };
    }

    if (action === 'abandon') {
      if (options.acknowledgeMayStillWrite !== true) {
      throw new Error('abandon requires acknowledge_may_still_write=true');
      }
    if (!options.reason) throw new Error('abandon requires a non-empty reason');
      if (job.phase !== 'orphaned' && job.phase !== 'cancelling' && job.status !== 'needs_attention') {
      throw new Error('abandon is allowed only for tasks in needs_attention, orphaned, or cancelling state');
      }
      return {
        found: true,
        action,
        changed: true,
        state: 'abandoned',
      warning: 'The Bridge released its reservation, but cannot prove that the underlying Cursor Agent stopped; it may still write files.',
        task: this._abandonJob(job, options.reason),
      };
    }

    if (job.status === 'queued') {
      return {
        found: true,
        action,
        changed: true,
        state: 'cancelled',
        task: this._cancelJob(job, options.reason || 'Queued task cancelled', { underlyingStopConfirmed: true }),
      };
    }
    if (job.phase === 'orphaned' && !job.agentId) {
      job.cancelRequested = false;
      return {
        found: true,
        action,
        changed: false,
        state: 'cancel_unconfirmed',
        next: 'The task is orphaned without a safely targetable identity and still holds the global reservation. Confirm that it stopped in the Cursor UI before explicitly abandoning it.',
        task: this._taskView(job, true),
      };
    }
    if (job.phase === 'submitting') {
      job.phase = 'cancelling';
      job.recoveryState = job.sendState === 'dispatching' || job.sendState === 'sent'
        ? 'cancel_pending_binding'
        : 'cancel_pending_submission';
      return {
        found: true,
        action,
        changed: true,
        state: job.recoveryState,
        next: 'The Bridge latched the cancellation request. It will stop before submission, or bind the agentId and issue a targeted stop if the message was already sent.',
        task: this._taskView(job, true),
      };
    }
    const canTargetStop = job.execution === 'parallel_agent' || !!job.agentId;
    if (canTargetStop && (job.execution === 'parallel_agent' || job.phase === 'orphaned')) {
      if (this.activeParallel.has(job.id)) {
        this._invalidateParallelMonitor(job);
        const reaped = await this._reapParallelJobLocked(job, { reattach: false });
        if (isTerminalTask(job) || reaped.state === 'terminal_uncollected') {
          job.cancelRequested = false;
          return { found: true, action, ...reaped };
        }
      }
      job.phase = 'cancelling';
      job.recoveryState = 'stopping';
      let stopped;
      try { stopped = await this._stopParallelAgent(job); }
      catch (error) { stopped = { confirmed: false, state: 'stop_error', error: error.message }; }
      if (isTerminalTask(job)) {
        return {
          found: true,
          action,
          changed: false,
          state: job.status,
          stop: stopped,
          task: this._taskView(job, true),
        };
      }
      if (stopped.confirmed) {
        job.terminalEvidence = `targeted_stop:${job.agentId}`;
        return {
          found: true,
          action,
          changed: true,
          state: 'cancelled',
          stop: stopped,
          task: this._cancelJob(job, job.cancelReason, { underlyingStopConfirmed: true }),
        };
      }
      job.status = 'needs_attention';
      job.phase = 'orphaned';
      job.cancelRequested = false;
      job.recoveryState = 'cancel_unconfirmed';
          job.error = `Unable to confirm that the Cursor Agent stopped: ${stopped.error || stopped.state}`;
      return {
        found: true,
        action,
        changed: false,
        state: 'cancel_unconfirmed',
        stop: stopped,
            next: 'After confirming that the Cursor UI has stopped, retry cancel. Use abandon only when explicitly accepting the risk.',
        task: this._taskView(job, true),
      };
    }
    if (job.agentId) {
      job.phase = 'cancelling';
      job.recoveryState = 'cancel_pending_stop';
      return {
        found: true,
        action,
        changed: true,
        state: 'cancel_pending_stop',
        next: 'The Bridge latched the cancellation request. The running FIFO task will be stopped through its bound agentId without clicking an ambiguous Stop control.',
        task: this._taskView(job, true),
      };
    }

    job.phase = 'cancelling';
    job.recoveryState = 'cancel_pending_fifo';
    return {
      found: true,
      action,
      changed: true,
      state: 'cancel_pending_fifo',
      next: 'FIFO has no safely targetable agentId, so the Bridge will not click an ambiguous Stop control. The task becomes a global orphan reservation; confirm that it stopped manually before abandoning it.',
      task: this._taskView(job, true),
    };
  }

  _failParallelJob(job, error) {
    if (isTerminalTask(job)) return;
    if (error && error.confirmedTerminal) {
      this.activeParallel.delete(job.id);
      this._failJob(job, error);
      this._drain();
      this._maybeRestoreParallelOrigin();
      return;
    }
    this._orphanParallelJob(job, error);
  }

  _maybeRestoreParallelOrigin() {
    if (!this.parallelRestoreAgentId || this.busy || this.activeParallel.size > 0 ||
        this.queue.some((job) => job.execution === 'parallel_agent')) return;
    const agentId = this.parallelRestoreAgentId;
    const targetId = this.parallelRestoreTargetId;
    this.parallelRestoreAgentId = null;
    this.parallelRestoreTargetId = null;
    this._withUiLock(async () => {
      const page = await findPage({ targetId, purpose: 'parallel_agent' });
      const c = makeClient(page.webSocketDebuggerUrl);
      await c.ready;
      try {
        if (await this._ensureHistoryOpen(c)) {
          await evalJS(c, exprOpenAgent(agentId));
          await sleep(450);
        }
      } finally {
        await this._closeHistory(c);
        c.close();
      }
    }).catch((e) => console.error('⚠️ Failed to restore the original Cursor Agent: ' + e.message));
  }

  async _waitComplete(c, timeoutMs = QUERY_TIMEOUT, baselineCount = 0, job = null, providerErrorBaseline = '') {
    const deadline = this._taskWaitDeadline(job, timeoutMs);
    const INTERVAL = 1000;
    let sawStop = false;        // 观察到生成中（stop 钮出现过）
    let lastReplyKey = '', stableReply = 0;
    await sleep(1200);          // 给发送后 stop 钮起来留时间
    while (Date.now() < deadline) {
      await this._throwIfNewProviderError(c, providerErrorBaseline);
      if (job && job.cancelRequested) {
        if (job.agentId) {
          let stopped;
          try {
            stopped = await this._stopBoundAgentOnClient(c, job, { restorePrevious: false });
          } catch (error) {
            stopped = { confirmed: false, state: 'stop_error', error: error.message };
          }
          const e = new Error(job.cancelReason || 'Task cancelled');
          e.cancelled = true;
          e.stopConfirmed = stopped.confirmed === true;
          e.stop = stopped;
          if (stopped.confirmed) job.terminalEvidence = `targeted_stop:${job.agentId}`;
          throw e;
        }
        // 未绑定身份的 FIFO 禁止用宽泛 Stop/Cancel 选择器猜测性点击其他会话或工作台控件。
        const e = new Error(job.cancelReason || 'Task cancelled');
        e.cancelled = true;
        e.stopConfirmed = false;
        throw e;
      }
      let s;
      try { s = JSON.parse(await evalJS(c, EXPR_SNAP)); }
      catch { s = { stop: 0, messageCount: 0, replyLength: 0, replyHash: 0 }; }
      if (job) job.lastWaitObservation = { at: new Date().toISOString(), stop: s.stop, messageCount: s.messageCount, replyLength: s.replyLength, sawStop: sawStop || s.stop > 0 };
      if (s.stop > 0) sawStop = true;

      // 主路径：确认生成过、停止钮归零且存在非空回复；不再硬编码回复长度。
      if (sawStop && s.stop === 0 && s.replyLength > 0) {
        await sleep(800);      // 宽限：最后一次 DOM 追加
        const ans = await evalJS(c, EXPR_EXTRACT);
        if (ans) return ans;
      }
      // 兜底：没采到 stop 时，必须比发送前多出用户+助手两条消息，并且最后回复稳定。
      if (!sawStop && s.messageCount >= baselineCount + 2 && s.replyLength > 0) {
        const key = `${s.replyLength}:${s.replyHash}`;
        if (key === lastReplyKey) {
          stableReply++;
          if (stableReply >= 4) {
            const ans = await evalJS(c, EXPR_EXTRACT);
            if (ans) return ans;
          }
        } else {
          stableReply = 0;
          lastReplyKey = key;
        }
      }
      await sleep(INTERVAL);
    }
    // 超时边界仍需确认当前已停止生成。仅有半截 Markdown、曾见过 Stop 或消息数增长都不够。
    let finalSnap = null;
    try { finalSnap = JSON.parse(await evalJS(c, EXPR_SNAP)); } catch {}
    const ans = await evalJS(c, EXPR_EXTRACT);
    if (isConfirmedCompletedReply({
      answer: ans,
      snapshot: finalSnap,
      sawStop,
      baselineCount,
    })) return ans;
      const taskHint = job && job.id
        ? `; task_id=${job.id}. Inspect it with cursor_status(task_id) and follow the recovery flow`
        : '';
      throw new Error(`Cursor task timed out (${timeoutMs}ms) before generation was confirmed stopped with a complete assistant reply${taskHint}`);
  }

  _taskView(job, includeResult = false) {
    const view = {
      taskId: job.id,
      requestedTimeoutMs: job.requestedTimeoutMs ?? job.timeoutMs,
      effectiveTimeoutMs: job.timeoutMs,
      firstWaitError: job.firstWaitError || null,
      lastWaitObservation: job.lastWaitObservation || null,
      kind: job.kind,
      status: job.status,
      phase: job.phase,
      execution: job.execution,
      effectiveExecution: job.effectiveExecution,
      readOnly: job.readOnly,
      allowedPaths: job.allowedPaths,
      modelPreference: job.modelPreference,
      modelSelection: job.modelSelection,
      ...(job.cceSource ? { cceSource: job.cceSource, cliSessionId: job.cliSessionId, ...(job.cliTransport ? { cliTransport: job.cliTransport } : {}) } : {}),
      ...(job.cliError ? { cliError: job.cliError } : {}),
      requestContext: job.requestContext || normalizeRequestContext(),
      workspaceBinding: job.workspaceBinding || null,
      workspaceBindingChecks: job.workspaceBindingChecks || null,
      projectPath: job.projectPath,
      sessionMode: job.sessionMode || 'isolated',
      sessionId: job.sessionId || null,
      sessionTurn: job.sessionTurn || null,
      sessionState: job.sessionState || null,
      sessionError: job.sessionError || null,
      requestId: job.requestId || null,
      agentId: job.agentId,
      provisionalAgentId: job.provisionalAgentId || null,
      agentLabel: job.agentLabel,
      targetId: job.targetId,
      targetUiFlavor: job.targetUiFlavor,
      fallbackReason: job.fallbackReason,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      sentAt: job.sentAt,
      finishedAt: job.finishedAt,
      error: job.error,
      cancelRequested: job.cancelRequested,
      cancelReason: job.cancelReason,
      underlyingStopConfirmed: job.underlyingStopConfirmed,
      orphanedAt: job.orphanedAt,
      lastRecoveryAt: job.lastRecoveryAt,
      recoveryState: job.recoveryState,
      monitorAttached: job.monitorAttached,
      monitorGeneration: job.monitorGeneration,
      resultUnavailable: job.resultUnavailable,
      resultCollectedAt: job.resultCollectedAt || null,
      waitDeadlineAt: Number.isFinite(job.waitDeadlineAt) ? new Date(job.waitDeadlineAt).toISOString() : null,
      terminalEvidence: job.terminalEvidence,
      providerError: job.providerError,
      uiDiagnostic: job.uiDiagnostic,
      sendState: job.sendState,
      reservationScope: job.reservationScope,
      reservationHeld: this.activeParallel.has(job.id),
      blocksFifo: this.activeParallel.has(job.id) && !isTerminalTask(job),
      blocksAll: this.activeParallel.has(job.id) && !isTerminalTask(job) && job.reservationScope === 'global',
    };
    if (includeResult) view.result = job.result;
    if (job.phase === 'orphaned') {
      if (job.recoveryState === 'terminal_result_uncollected') {
      view.attention = 'Agent History proves that the underlying task ended, but its final reply has not been collected. Retry with reap, or explicitly abandon only if a missing reply is acceptable.';
      } else {
        view.attention = job.agentId
          ? (job.execution === 'parallel_agent'
          ? 'Use cursor_task_control(action=reap) to recheck the original agentId. Use cancel when a stop is needed, and abandon only after manual confirmation while accepting residual write risk.'
          : 'FIFO is bound to an agentId. Use reap to collect or resume monitoring; use cancel with the exact expected_agent_id to stop running work.')
        : 'This orphan has no agentId that can be safely rebound and globally blocks new delegation. Confirm that it stopped in the Cursor UI, then explicitly release it with cursor_task_control(action=abandon).';
      }
      if (job.cceSource === 'cli') view.attention = 'CLI process-tree termination could not be confirmed. Inspect the owned CLI process before an explicit abandon; this task is never recovered or stopped through IDE Agent History.';
    }
    return view;
  }

  _collectedTaskView(job) {
    this._markTaskResultCollected(job);
    return this._taskView(job, true);
  }

  _compactTaskView(job, { summary = false } = {}) {
    const full = this._taskView(job);
    const selection = full.modelSelection && {
      configured: full.modelSelection.configured,
      applied: full.modelSelection.applied,
      model: full.modelSelection.model,
      effort: full.modelSelection.effort,
      requestedModel: full.modelSelection.requestedModel ?? full.modelSelection.model ?? full.modelPreference?.model,
      requestedEffort: full.modelSelection.requestedEffort ?? full.modelSelection.effort ?? full.modelPreference?.effort,
      effectiveModel: full.modelSelection.effectiveModel,
      effectiveEffort: full.modelSelection.effectiveEffort,
      verificationSource: full.modelSelection.verificationSource,
      cliModel: full.modelSelection.cliModel,
      ...(full.modelSelection.acpModel !== undefined ? { acpModel: full.modelSelection.acpModel } : {}),
      provider: full.modelSelection.provider,
      providerResponseConfirmed: full.modelSelection.providerResponseConfirmed,
      providerRequestCount: full.modelSelection.providerRequestCount,
      configurationSource: full.modelSelection.configurationSource,
      requiresConfigRecheck: full.modelSelection.requiresConfigRecheck,
      lastVerifiedAt: full.modelSelection.lastVerifiedAt,
      failureClass: full.modelSelection.failureClass,
      stage: full.modelSelection.stage,
      elapsedMs: full.modelSelection.elapsedMs,
      pickerRead: full.modelSelection.pickerRead,
      cdp: full.modelSelection.cdp,
      available: full.modelSelection.available,
      attempts: full.modelSelection.attempts,
      menu: full.modelSelection.menu,
      cleanupError: full.modelSelection.cleanupError,
      configurationCheck: full.modelSelection.configurationCheck,
      retryable: full.modelSelection.retryable,
      errorCode: full.modelSelection.errorCode,
      lastError: full.modelSelection.lastError,
      failedAt: full.modelSelection.failedAt,
      verifiedAt: full.modelSelection.verifiedAt,
    };
    const view = {
      taskId: full.taskId,
      kind: full.kind,
      status: full.status,
      phase: full.phase,
      execution: full.execution,
      effectiveExecution: full.effectiveExecution,
      projectPath: full.projectPath,
      sessionId: full.sessionId,
      agentId: full.agentId,
      ...(full.cceSource ? { cceSource: full.cceSource, cliSessionId: full.cliSessionId, ...(full.cliTransport ? { cliTransport: full.cliTransport } : {}) } : {}),
      ...(full.cliError ? { cliError: full.cliError } : {}),
      sendState: full.sendState,
      modelSelection: selection,
      reservationHeld: full.reservationHeld,
      reservationScope: full.reservationScope,
      blocksFifo: full.blocksFifo,
      blocksAll: full.blocksAll,
      recoveryState: full.recoveryState,
      attention: full.attention,
      cancelRequested: full.cancelRequested,
      cancelReason: full.cancelReason,
      underlyingStopConfirmed: full.underlyingStopConfirmed,
      lastRecoveryAt: full.lastRecoveryAt,
      terminalEvidence: full.terminalEvidence,
      resultAvailable: job.result != null,
      resultLength: job.result == null ? 0 : String(job.result).length,
      resultUnread: job.result != null && !full.resultCollectedAt,
      resultUnavailable: full.resultUnavailable,
      resultCollectedAt: full.resultCollectedAt,
      error: full.error,
    };
    if (selection && Object.values(selection).every((value) => value === undefined)) view.modelSelection = null;
    if (full.sessionError) view.sessionError = full.sessionError;
    if (full.firstWaitError) view.firstWaitError = full.firstWaitError;
    if (full.providerError) view.providerError = full.providerError;
    if (full.uiDiagnostic) view.uiDiagnostic = full.uiDiagnostic;
    if (full.workspaceBinding && full.workspaceBinding.ok === false) view.workspaceBinding = full.workspaceBinding;
    if ((full.error || full.status === 'needs_attention') && full.workspaceBindingChecks) {
      view.workspaceBindingChecks = full.workspaceBindingChecks;
    }
    if (full.status === 'needs_attention' && full.lastWaitObservation) view.lastWaitObservation = full.lastWaitObservation;
    if (summary) {
      return {
        taskId: view.taskId,
        status: view.status,
        phase: view.phase,
        agentId: view.agentId,
        ...(view.cceSource ? { cceSource: view.cceSource, cliSessionId: view.cliSessionId, ...(view.cliTransport ? { cliTransport: view.cliTransport } : {}) } : {}),
        sessionId: view.sessionId,
        resultAvailable: view.resultAvailable,
        resultLength: view.resultLength,
        resultUnread: view.resultUnread,
        resultCollectedAt: view.resultCollectedAt,
        ...(view.sendState ? { sendState: view.sendState } : {}),
        ...(view.reservationHeld ? { reservationHeld: true, reservationScope: view.reservationScope } : {}),
        ...(view.blocksFifo ? { blocksFifo: true } : {}),
        ...(view.blocksAll ? { blocksAll: true } : {}),
        ...(view.recoveryState ? { recoveryState: view.recoveryState } : {}),
        ...(view.attention ? { attention: view.attention } : {}),
        ...(view.cancelRequested ? { cancelRequested: true } : {}),
        ...(view.cancelReason ? { cancelReason: view.cancelReason } : {}),
        ...(view.underlyingStopConfirmed != null ? { underlyingStopConfirmed: view.underlyingStopConfirmed } : {}),
        ...(view.lastRecoveryAt ? { lastRecoveryAt: view.lastRecoveryAt } : {}),
        ...(view.terminalEvidence ? { terminalEvidence: view.terminalEvidence } : {}),
        ...(view.resultUnavailable ? { resultUnavailable: true } : {}),
        ...(view.error ? { error: view.error } : {}),
        ...(view.providerError ? { providerError: view.providerError } : {}),
        ...(view.uiDiagnostic ? { uiDiagnostic: view.uiDiagnostic } : {}),
        ...(view.workspaceBinding ? { workspaceBinding: view.workspaceBinding } : {}),
        ...(view.workspaceBindingChecks ? { workspaceBindingChecks: view.workspaceBindingChecks } : {}),
      };
    }
    return {
      ...view,
      requestedTimeoutMs: full.requestedTimeoutMs,
      effectiveTimeoutMs: full.effectiveTimeoutMs,
      readOnly: full.readOnly,
      allowedPaths: full.allowedPaths,
      modelPreference: full.modelPreference,
      requestContext: full.requestContext,
      sessionMode: full.sessionMode,
      sessionTurn: full.sessionTurn,
      sessionState: full.sessionState,
      requestId: full.requestId,
      provisionalAgentId: full.provisionalAgentId,
      agentLabel: full.agentLabel,
      createdAt: full.createdAt,
      startedAt: full.startedAt,
      sentAt: full.sentAt,
      finishedAt: full.finishedAt,
    };
  }

  _compactStatusCommon() {
    const workspace = this.workspaceView();
    const runtime = this.runtimeModeView();
    const models = this.modelPreferencesView();
    return {
      pluginVersion: PLUGIN_VERSION,
      statusPath: 'json-list',
      workspaceKey: workspace.workspaceKey,
      workspaceIdentitySource: workspace.workspaceIdentitySource,
      workspaceBusy: workspace.workspaceBusy,
      workspaceConfirmationRequired: workspace.workspaceConfirmationRequired,
      workspaceBindingWarning: workspace.workspaceBindingWarning,
      projectPath: workspace.projectPath,
      initialized: workspace.initialized,
      ...(workspace.workspaceBinding && workspace.workspaceBinding.ok === false
        ? { workspaceBinding: workspace.workspaceBinding } : {}),
      ...this.delegationView(),
      runtimeMode: runtime.runtimeMode,
      minimalModeWarning: runtime.minimalModeWarning,
      modelPreferences: models.modelPreferences,
      modelPreferencesUpdatedAt: models.modelPreferencesUpdatedAt,
      cceSource: this.ccePreferencesView().cceSource,
      sessionStoragePersistent: !!this.sessionFile,
    };
  }

  _compactLifecycleView() {
    const lifecycle = this._lastLifecycle;
    if (!lifecycle) {
      return { adapterPid: process.pid, status: null, lifecycleMode: null, persistent: null, degradedReason: null };
    }
    if (lifecycle.degradedReason || lifecycle.spawnErrorCode || lifecycle.error || lifecycle.supervisorError
      || lifecycle.needsAction || lifecycle.nextStep || lifecycle.retryable || lifecycle.status === 'failed') {
      return lifecycle;
    }
    return {
      adapterPid: lifecycle.adapterPid,
      supervisorPid: lifecycle.supervisorPid,
      status: lifecycle.status,
      lifecycleMode: lifecycle.lifecycleMode,
      persistent: lifecycle.persistent,
      degradedReason: lifecycle.degradedReason,
      cursorPid: lifecycle.cursorPid,
    };
  }

  _workspaceRecoveryError(code, message, expectedProjectPath = null) {
    const error = new Error(`${code}: ${message}`);
    error.code = code;
    error.workspaceRecovery = {
      workspaceKey: this.workspaceKey,
      currentProjectPath: this._lastLifecycle?.projectPath || this.projectPath || null,
      expectedProjectPath,
      tool: 'cursor_init',
      arguments: expectedProjectPath ? { path: expectedProjectPath } : null,
      requiresIdle: true,
      retrySafe: true,
      submissionStarted: false,
      nextStep: 'Read cursor_status. When idle with no blocking tasks, run cursor_init with the caller\'s intended absolute project path, verify ready and the exact path, then retry this unsent request once. Never infer the target from a saved default binding or repository name.',
    };
    return error;
  }

  _assertWorkspaceConfirmed(workspacePath) {
    let expected = null;
    if (workspacePath !== undefined) {
      if (typeof workspacePath !== 'string' || !isAbsoluteWorkspacePath(workspacePath)) {
        throw cursorSessionError('WORKSPACE_PATH_INVALID', 'workspace_path must be an absolute project directory or .code-workspace path');
      }
      expected = normalizeWorkspacePath(workspacePath);
    }
    if (this.workspaceConfirmationRequired) {
      throw this._workspaceRecoveryError('WORKSPACE_CONFIRMATION_REQUIRED', 'this adapter has no host workspace identity. Run cursor_init with the intended project before submitting work; a saved default path is not confirmation.', expected);
    }
    if (expected) {
      const current = this._lastLifecycle?.projectPath || this.projectPath;
      if (!current) {
        throw this._workspaceRecoveryError('WORKSPACE_INITIALIZATION_REQUIRED', 'Run cursor_init with workspace_path before submitting work.', expected);
      }
      const canonical = path => {
        const normalized = normalizeWorkspacePath(path);
        return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
      };
      if (canonical(current) !== canonical(expected)) {
        throw this._workspaceRecoveryError('WORKSPACE_MISMATCH', 'workspace_path does not match the current binding. Run cursor_init with the intended project when idle; no work was submitted.', expected);
      }
    }
  }

  _ensureTaskCapacity() {
    this._trimTasks(49);
    if (this.tasks.size >= 50) {
      throw new Error('TASK_RETENTION_FULL: 50 tasks are active or have unread replies. Read each unreadResultTaskId with cursor_status(task_id, detail="result"), or wait for active tasks before submitting more work.');
    }
  }

  _trimTasks(limit = 50) {
    if (this.tasks.size <= limit) return;
    for (const [id, job] of this.tasks) {
      if (isTerminalTask(job) && (job.result == null || job.resultCollectedAt)) this.tasks.delete(id);
      if (this.tasks.size <= limit) break;
    }
  }

  async status(taskId = '', { detail = 'compact' } = {}) {
    const normalizedDetail = normalizeStatusDetail(detail);
    if (normalizedDetail === 'result') {
      if (!taskId) throw new Error('RESULT_TASK_REQUIRED: detail="result" requires task_id');
      const job = this.tasks.get(String(taskId));
      if (!job) throw new Error(`RESULT_TASK_NOT_FOUND: ${taskId}`);
      if (!isTerminalTask(job) || job.result == null) {
        throw new Error(`RESULT_NOT_AVAILABLE: ${taskId}; inspect compact status before retrying`);
      }
      const text = String(job.result);
      this._markTaskResultCollected(job);
      return text;
    }
    if (taskId) {
      const job = this.tasks.get(String(taskId));
      if (normalizedDetail === 'full') {
        if (!job) return { found: false, taskId: String(taskId), ...this.workspaceView(), ...this.delegationView(), ...this.runtimeModeView(), ...this.modelPreferencesView(), ...this.sessionRegistryView() };
        return { found: true, ...this.workspaceView(), ...this.delegationView(), ...this.runtimeModeView(), ...this.modelPreferencesView(), ...this.sessionRegistryView(), ...this._collectedTaskView(job) };
      }
      return { found: !!job, ...this._compactStatusCommon(), ...(job ? this._compactTaskView(job) : { taskId: String(taskId) }) };
    }
    const parallelRunning = this.activeParallel.size;
    const cliRunning = this.activeCli.size;
    const cliConcurrency = readCliConcurrency();
    const fifoBusy = this.busy;
    const anyRunning = fifoBusy || cliRunning > 0 || parallelRunning > 0;
    const uiBusy = fifoBusy && this.currentJob?.cceSource !== 'cli';
    const globalBlocked = this._hasGlobalReservation();
    const isCliCceJob = (job) => job.kind === 'context_engine' && job.cceSource === 'cli';
    const blockedQueuedCount = globalBlocked
      ? this.queue.length
      : (this.activeParallel.size > 0
        ? this.queue.filter((job) => !isCliCceJob(job) && job.effectiveExecution !== 'parallel_agent').length
        : 0);
    const common = normalizedDetail === 'full' ? {
      pluginVersion: PLUGIN_VERSION,
      statusPath: 'json-list',
      ...this.workspaceView(),
      ...this.delegationView(),
      ...this.runtimeModeView(),
      ...this.modelPreferencesView(),
      ...this.ccePreferencesView(),
      ...this.sessionRegistryView(),
      busy: anyRunning || this.queue.length > 0 || this._workspacePending > 0,
      uiBusy,
      cliRunning,
      cliConcurrency,
      parallelRunning,
      idle: !anyRunning && this.queue.length === 0 && this._workspacePending === 0,
      queued: this.queue.length,
      blockingTaskIds: [...this.activeParallel.values()].filter((job) => !isTerminalTask(job)).map((job) => job.id),
      globallyBlocked: globalBlocked,
      blockedQueuedCount,
      activeCli: [...this.activeCli.values()].map((job) => this._taskView(job)),
      activeParallel: [...this.activeParallel.values()].map((job) => this._taskView(job)),
      recentTasks: [...this.tasks.values()].slice(-10).map((job) => this._taskView(job)),
      unreadResultTaskIds: [...this.tasks.values()].filter((job) => isTerminalTask(job) && job.result != null && !job.resultCollectedAt).map((job) => job.id),
      taskRetentionLimit: 50,
      cdpPort: CDP_PORT,
      lifecycle: this._lastLifecycle || {
        adapterPid: process.pid,
        supervisorPid: null,
        reusedSupervisor: null,
        createdSupervisor: null,
        launchReason: null,
        status: null,
        spawnMethod: null,
        lifecycleMode: null,
        persistent: null,
        degradedReason: null,
        spawnErrorCode: null,
        capabilities: null,
        cursorPid: null,
        runtimeMode: this.runtimeMode,
        presentation: null,
      },
    } : {
      ...this._compactStatusCommon(),
      busy: anyRunning || this.queue.length > 0 || this._workspacePending > 0,
      uiBusy,
      cliRunning,
      cliConcurrency,
      parallelRunning,
      idle: !anyRunning && this.queue.length === 0 && this._workspacePending === 0,
      queued: this.queue.length,
      blockingTaskIds: [...this.activeParallel.values()].filter((job) => !isTerminalTask(job)).map((job) => job.id),
      globallyBlocked: globalBlocked,
      blockedQueuedCount,
      activeCli: [...this.activeCli.values()].map((job) => this._compactTaskView(job, { summary: true })),
      activeParallel: [...this.activeParallel.values()].map((job) => this._compactTaskView(job, { summary: true })),
      recentTasks: [...this.tasks.values()]
        .filter((job) => !this.activeParallel.has(job.id))
        .slice(-10)
        .map((job) => this._compactTaskView(job, { summary: true })),
      unreadResultTaskIds: [...this.tasks.values()].filter((job) => isTerminalTask(job) && job.result != null && !job.resultCollectedAt).map((job) => job.id),
      taskRetentionLimit: 50,
      lifecycle: this._compactLifecycleView(),
    };
    if (common.cceSource === 'cli') {
      const inspectTtlMs = readCliInspectTtlMs();
      return { connected: this.cliMetadata?.available === true, ...common, statusPath: 'cli-metadata',
        cli: {
          ...(this.cliMetadata || { available: null, checkedAt: null }),
          running: cliRunning,
          concurrency: cliConcurrency,
          inspectCache: {
            cached: Boolean(this.cliInspectCache),
            ttlMs: inspectTtlMs,
            ageMs: this.cliInspectCache ? Math.max(0, Date.now() - this.cliInspectCache.cachedAtMs) : null,
            hits: this.cliInspectStats.hits,
            misses: this.cliInspectStats.misses,
            invalidations: this.cliInspectStats.invalidations,
          },
          acp: this.acpManager
            ? this.acpManager.statusView()
            : { state: 'disabled', reason: 'custom_runner', readySessions: 0, activePrompts: 0, promptsServed: 0, fallbacks: 0, warmProcesses: 0 },
          ...(this.cliLastMcpIsolation ? { mcpIsolation: this.cliLastMcpIsolation } : {}),
        } };
    }
    try {
      const ver = await httpJson('/json/version');
      const list = await httpJson('/json/list');
      return { connected: true, ...common, browser: ver.Browser, ...summarizeCdpPages(list) };
    } catch (e) {
      return { connected: false, ...common, error: e.message };
    }
  }
}

function buildSearchInputSchema() {
  return {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Describe the behavior, concept, symbol relationship, or ownership boundary to locate. State intent instead of guessing a directory.' },
      workspace_path: WORKSPACE_PATH_SCHEMA,
      request_context: REQUEST_CONTEXT_SCHEMA,
    },
    required: ['query'],
  };
}

function normalizeStatusDetail(detail) {
  if (detail === undefined) return 'compact';
  if (typeof detail !== 'string' || !['compact', 'full', 'result'].includes(detail)) {
    throw new Error('detail must be compact, full or result');
  }
  return detail;
}

const REQUEST_CONTEXT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  description: 'Caller-declared provenance for this request only, not authentication or authorization. Missing values remain unknown; never infer them from the chosen model. Separate user requirements and model additions in mixed task text.',
  properties: {
    sender: { type: 'string', enum: ['user', 'model', 'unknown'], description: 'Who directly sends this Bridge request. AI callers should declare model, even when acting on a user request.' },
    source: { type: 'string', enum: ['user', 'model', 'mixed', 'unknown'], description: 'user for explicitly supplied user requirements, model for model-authored tasks/inferences, mixed when the prompt clearly separates both; unknown when not established.' },
  },
};

const WORKSPACE_PATH_SCHEMA = {
  type: 'string',
  description: 'The caller\'s intended absolute project directory or .code-workspace path. Supply it when known to reject stale or cross-task bindings before sending. This is a target assertion, not an automatic workspace switch. On a workspace confirmation, initialization, or mismatch error, check idle status, run cursor_init with this path, verify ready, and retry once.',
};

function buildToolDefinitions(bridgeInstance) {
  return [
    {
      name: 'cursor_init',
      description:
        'Initialize or reinitialize CCE for one local workspace. Give only the project path: Bridge persists the workspace binding and prepares the active CCE source. ' +
        'With the default cli source, cursor_init verifies Cursor Agent CLI availability, login/models, explicit CCE model configuration (cursor_model), and ACP prewarm; if CLI setup is incomplete, it preserves the binding and returns a recoverable status, errorCode, and nextStep. ' +
        'With ide source, Bridge finds Cursor IDE or Agents Window, ensures the required CDP connection, opens or verifies the matching project directly instead of Home, preserves Cursor login and old/new UI preference, and never force-closes Cursor.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute local project directory or .code-workspace path. Re-run initialization with another path to switch workspaces.' },
        },
        required: ['path'],
      },
    },
    {
      name: 'cursor_context_engine',
      description:
        'Use this evidence-driven, read-only Cursor Context Engine (CCE) for semantic retrieval when understanding an indexed project requires discovering an unknown implementation location or tracing behavior, symbols, callers/callees, call chains, data flow, registrations, interface implementations, ownership boundaries, or cross-module relationships. Skip it when a known exact file or symbol can answer the question through direct reading or exact search, the needed code is already in context, or the task is only editing, tests, logs, builds, Git work, or external documentation. Cursor autonomously chooses the necessary investigation depth and retrieval capabilities; the caller supplies one natural-language intent, not a harness recipe. ' +
        'Results return minimum sufficient context as compact verifiable workspace-relative path:line evidence, distinguish proven relationships from semantic similarity and gaps, and say NOT_FOUND instead of guessing from framework convention. ' +
        'Fresh installs default to CCE CLI (cli: isolated Cursor Ask mode over persistent ACP with print fallback and explicit model selection); ide remains available via cursor_cce. Both sources share the same workspace checks, evidence contract, and model preferences. Read-only behavior is strongly prompted and audited in the result contract, but it is not a filesystem sandbox.',
      inputSchema: buildSearchInputSchema(),
    },
    bridgeInstance.environmentDelegationMode !== 'off' ? {
      name: 'cursor_do',
      description:
        'Give Cursor a clearly bounded task and get back a task ID. fifo means first in, first out: Bridge runs one queued task at a time, starting it in a clean chat. parallel_agent creates a separate top-level Cursor Agent. ' +
        'Persistent continuity is explicit: session_mode=create starts one durable top-level Agent association, and session_mode=continue requires its exact session_id. Omission keeps the existing isolated behavior. ' +
        'Parallel write tasks must declare non-overlapping allowed_paths; mark read-only work with read_only=true. ' +
        'Collect the result with cursor_status(task_id, detail="result"); ordinary status calls are compact and do not acknowledge the reply. Cursor can do the work, but the main agent still owns review and final verification. A direct user opt-out always wins.',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'The task Cursor should receive. State the goal, boundaries, and what a complete result looks like.' },
          workspace_path: WORKSPACE_PATH_SCHEMA,
          request_context: REQUEST_CONTEXT_SCHEMA,
          background: { type: 'boolean', default: true, description: 'When true, return the task ID immediately. When false, wait for the task to finish or need attention.' },
          execution: { type: 'string', enum: ['fifo', 'parallel_agent'], default: 'fifo', description: 'fifo is the first-in, first-out serial queue and runs one task at a time in a clean chat. parallel_agent creates a separate top-level Cursor Agent.' },
          read_only: { type: 'boolean', default: false, description: 'Set true when Cursor must not change the workspace.' },
          timeout_ms: { type: 'integer', minimum: 30000, maximum: 14400000, default: 14400000, description: 'One monitoring budget after submission, shared by FIFO and automatic Agent recovery. Default 4 hours, maximum 4 hours; task status reports requested and effective budgets. Expiry probes the bound Agent once for completion; it does not cancel or resend work. Explicit reap may start a new budget for a still-running bound Agent, including FIFO.' },
          allowed_paths: { type: 'array', items: { type: 'string' }, description: 'Workspace-relative paths Cursor may write. Parallel write tasks require non-overlapping paths. This declaration is not a filesystem sandbox.' },
          completion_contract: { type: 'string', description: 'Optional acceptance checks or a required final-report format.' },
          session_mode: { type: 'string', enum: [...CURSOR_SESSION_MODES], default: 'isolated', description: 'isolated preserves the current clean-task behavior. create starts an update-safe persistent session. continue sends one new turn to the exact session_id.' },
          session_id: { type: 'string', description: 'Required only for session_mode=continue. This stable Bridge ID is not a Cursor agentId.' },
          request_id: { type: 'string', description: 'Optional idempotency key for a persistent session turn. Repeating the latest key returns its existing task/session instead of sending again.' },
        },
        required: ['prompt'],
      },
    } : null,
    {
      name: 'cursor_task_control',
      description:
        'Recover or terminate one exact in-memory Cursor task without resubmitting it; task records do not survive this MCP server process. ' +
        'Use reap for needs_attention/orphaned work only when it has a bound agentId; it explicitly rechecks that Agent and stores a stable terminal result when possible. Responses stay compact and never acknowledge the result; collect it later with cursor_status(task_id, detail="result"). ' +
        'Use cancel with confirm=true and the exact expected_agent_id to target Stop safely. ' +
        'FIFO or unbound orphans globally block delegation and require manual verification before abandon. ' +
        'Use abandon only with an explicit reason and acknowledge_may_still_write=true; it releases reservations without proving the Cursor Agent stopped.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'The exact task ID returned by cursor_do.' },
          action: { type: 'string', enum: ['reap', 'cancel', 'abandon'], description: 'reap rechecks/collects a bound Agent, cancel targets its exact Stop control, abandon explicitly releases an unconfirmed orphan.' },
          expected_agent_id: { type: 'string', description: 'Required for cancel/abandon once cursor_status has published an agentId; it must match exactly. A cancel latched while phase=submitting may omit it because Bridge has not published the pre-bound ID yet.' },
          confirm: { type: 'boolean', default: false, description: 'Must be true for cancel or abandon.' },
          reason: { type: 'string', description: 'Reason for cancel; required and non-empty for abandon.' },
          acknowledge_may_still_write: { type: 'boolean', default: false, description: 'Must be true for abandon. It acknowledges that the underlying Cursor Agent may still be running or writing.' },
        },
        required: ['task_id', 'action'],
      },
    },
    {
      name: 'cursor_session_control',
      description:
        'Recover, collect a reply, close, or forget one exact persistent cursor_do session. reconcile checks the exact Agent twice and never resends. collect_result reads the completed reconciled turn from that Agent without sending a prompt; it may temporarily select that Agent. close prevents future sends but does not stop or delete the Cursor Agent. ' +
        'An active or uncertain session cannot be closed. abandon is the explicit last resort when exact stop evidence is unavailable. forget requires confirm=true and is allowed only after close; it deletes only the Bridge mapping.',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: 'The exact session ID returned by cursor_do(session_mode=create).' },
          action: { type: 'string', enum: ['reconcile', 'collect_result', 'close', 'forget', 'abandon'], description: 'reconcile reads the exact Agent state; collect_result retrieves its completed latest turn before continuing; close ends safe continuity; forget removes a closed mapping; abandon releases an uncertain mapping without stop proof.' },
          confirm: { type: 'boolean', default: false, description: 'Required for forget and abandon.' },
          reason: { type: 'string', description: 'Required and non-empty for abandon.' },
          acknowledge_may_still_write: { type: 'boolean', default: false, description: 'Required for abandon; acknowledges that the underlying Cursor Agent may still run or write.' },
        },
        required: ['session_id', 'action'],
      },
    },
    {
      name: 'cursor_cce',
      description: 'Show, set, or diagnose the CCE execution source. Fresh installations default to cli (Cursor Agent CLI in read-only Ask mode over persistent isolated ACP with preflight checks and explicit model selection, optionally the official agent-local harness with an explicit own-key Responses provider). ide remains available via cursor_cce to route CCE through Cursor IDE/Agents over CDP. Both sources share the same query, evidence format, workspace checks, and CCE model preferences. Omit cli_provider to preserve it across source switches; failures never silently fall back. Use doctor for read-only CLI/model/workspace readiness diagnostics.',
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['show', 'set', 'doctor'], description: 'show reads the current source; set saves the user-selected source locally; doctor runs read-only CLI/model/workspace readiness diagnostics.' },
          source: { type: 'string', enum: [...CURSOR_CCE_SOURCES], description: 'Required for set: cli or ide.' },
          cli_provider: {
            description: 'Optional explicit agent-local own-key route. Omit to preserve it when switching sources; null explicitly clears it. Key contents are never accepted here.',
            anyOf: [{ type: 'null' }, { type: 'object', additionalProperties: false,
              properties: {
                kind: { type: 'string', enum: ['openai-responses'] },
                node_path: { type: 'string', description: 'Absolute path to the official agent-local bundled Node executable.' },
                entrypoint: { type: 'string', description: 'Absolute path to that agent-local index.js.' },
                base_url: { type: 'string', description: 'OpenAI-compatible Responses base URL, normally https://api.openai.com/v1.' },
                api_key_file: { type: 'string', description: 'Absolute local credential file path. Never supply the key itself.' },
              }, required: ['kind', 'node_path', 'entrypoint', 'base_url', 'api_key_file'] }],
          },
        },
        required: ['action'],
      },
    },
    {
      name: 'cursor_runtime',
      description:
        'Persistently switch Cursor presentation between normal and minimal. normal is the fresh-install default and restores ordinary visible Cursor use. ' +
        'minimal is the recommended opt-in background experience on tested Windows 11 systems: Cursor and CCE keep running while Cursor windows stay hidden. ' +
        'Before enabling minimal, tell the user that manually opening Cursor will remain hidden until CCE is switched back to normal. This is UI suppression, not a headless reimplementation.',
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: [...CURSOR_RUNTIME_MODES], description: 'normal shows Cursor and is the default. minimal is an explicit opt-in that keeps the Cursor-powered CCE running while continuously hiding its Windows UI.' },
        },
        required: ['mode'],
      },
    },
    {
      name: 'cursor_model',
      description:
        'Show, set, or reset persistent Cursor model defaults for CCE and cursor_do. Settings are independent per target and survive host tasks, MCP restarts, and Cursor Bridge restarts until the user explicitly changes or resets them. ' +
        'When configured, Bridge applies the model and optional effort in every newly created Cursor Agent before sending the prompt, then verifies the visible selection. A persistent session freezes that preference and reapplies it on continued turns instead of inheriting later global changes. An unavailable, ambiguous, unsupported, or unconfirmed selection fails before prompt submission instead of silently falling back to Auto. ' +
        'Use set/reset only when the user explicitly asks to change these defaults; use show for read-only inspection.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['show', 'set', 'reset'], description: 'show reads current defaults; set persists a model and optional effort; reset restores Cursor default selection for the target.' },
          target: { type: 'string', enum: ['cce', 'cursor_do', 'both'], description: 'Required for set/reset. CCE and cursor_do keep independent defaults; both changes both targets together.' },
          model: { type: 'string', description: 'Required for set. Use a model ID or display name currently available in the signed-in Cursor account.' },
          effort: { type: 'string', enum: [...CURSOR_MODEL_EFFORTS], description: 'Optional reasoning effort for set. Omit it to use that model\'s Cursor default.' },
        },
        required: ['action'],
      },
    },
    {
      name: 'cursor_status',
      description: 'Read-only snapshot of Cursor connectivity, queued/running work, reservations, execution availability, persistent model/effort defaults, sessions, and normal/minimal runtime presentation. Compact is the default and never includes or acknowledges a task result. Use detail="result" with task_id for only the complete reply as plain text, or detail="full" for JSON diagnostics and the reply; both record receipt and allow repeat reads while retained. Pass task_id for its configured and effective model selection or session_id for the durable association; never pass both. This tool never switches Agents, reconciles, or stops work.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          task_id: { type: 'string', description: 'A task ID returned by cursor_do.' },
          session_id: { type: 'string', description: 'A persistent session ID returned by cursor_do(session_mode=create).' },
          detail: { type: 'string', enum: ['compact', 'full', 'result'], default: 'compact', description: 'compact returns status without collecting the reply. result requires task_id and returns only its complete reply as plain text, recording receipt. full returns complete JSON details and the reply. Explicit result/full reads are repeatable while retained.' },
        },
      },
    },
  ].filter(Boolean);
}

const ADAPTER_START_CWD = process.cwd();
const bridge = new CursorBridge({ adapterStartCwd: ADAPTER_START_CWD });
const server = new Server(
  { name: 'cursor-bridge', version: PLUGIN_VERSION },
  { capabilities: { tools: { listChanged: true } } },
);

async function ensureBridgeCursor(targetBridge, reason) {
  return targetBridge._withWorkspaceAdmission(async () => {
    targetBridge._refreshPersistedRuntimeMode();
    const { ensureCursorRunning } = await import('./launch-cursor.mjs');
    const r = await ensureCursorRunning({
      reason,
      runtimeMode: targetBridge.runtimeMode,
      adapterStartCwd: targetBridge.adapterStartCwd,
      workspaceKey: targetBridge.workspaceKey,
      workspaceFile: targetBridge.workspaceFile,
      // Prewarming Cursor is not permission to open another task's saved default project.
      ...(targetBridge.workspaceConfirmationRequired ? { projectPath: null }
        : targetBridge.projectPath ? { projectPath: targetBridge.projectPath } : {}),
    });
    targetBridge._lastLifecycle = lifecycleFromEnsureResult(r, targetBridge.runtimeMode);
    if (targetBridge.runtimeMode === 'minimal') {
      targetBridge._lastPresentation = r.presentation
        ? { ...r.presentation, at: new Date().toISOString() }
        : await targetBridge.applyRuntimePresentation('hide');
    }
    return r;
  });
}

function toolErrorResult(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (error && (error.uiDiagnostic || error.modelSelection || error.pickerRead || error.cdp || error.workspaceRecovery || /^(?:CURSOR_CLI_|CURSOR_CCE_)/.test(error.code || ''))) {
    const payload = {
      error: { code: error.code || error.uiDiagnostic?.code || 'CURSOR_BRIDGE_ERROR', message },
      ...(error.uiDiagnostic ? { uiDiagnostic: error.uiDiagnostic } : {}),
      ...(error.modelSelection ? { modelSelection: error.modelSelection } : {}),
      ...(error.pickerRead ? { pickerRead: error.pickerRead } : {}),
      ...(error.cdp ? { cdp: error.cdp } : {}),
      ...(error.workspaceRecovery ? { workspaceRecovery: error.workspaceRecovery } : {}),
      ...(error.taskId ? { taskId: error.taskId } : {}),
      ...(error.cliProcessId ? { cliProcessId: error.cliProcessId } : {}),
      ...(error.cliConfigDirectory ? { cliConfigDirectory: error.cliConfigDirectory } : {}),
      ...(error.cliDataDirectory ? { cliDataDirectory: error.cliDataDirectory } : {}),
      ...(error.confirmedNotSent !== undefined ? { confirmedNotSent: error.confirmedNotSent } : {}),
      ...(error.confirmedTerminal !== undefined ? { confirmedTerminal: error.confirmedTerminal } : {}),
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
      isError: true,
    };
  }
  return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
}

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: buildToolDefinitions(bridge),
}));

server.onclose = () => { void bridge.shutdownCli(); };

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const { name, arguments: args } = request.params;
  try {
    if (name === 'cursor_init') {
      const result = await bridge.initializeWorkspace(String(args && args.path || ''), { signal: extra?.signal });
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
    if (name === 'cursor_context_engine' || name === 'cursor_search' || name === 'cursor_search_deep') {
      const result = await bridge.contextEngine(String((args && args.query) || ''), { requestContext: args && args.request_context, workspacePath: args && args.workspace_path, signal: extra?.signal });
      return { content: [{ type: 'text', text: String(result) }] };
    }
    if (name === 'cursor_do') {
      const result = await bridge.doTask(String((args && args.prompt) || ''), {
        workspacePath: args && args.workspace_path,
        requestContext: args && args.request_context,
        background: !args || args.background !== false,
        execution: args && args.execution,
        readOnly: !!(args && args.read_only),
        timeoutMs: args && args.timeout_ms,
        allowedPaths: args && args.allowed_paths,
        completionContract: args && args.completion_contract,
        sessionMode: args && args.session_mode,
        sessionId: args && args.session_id,
        requestId: args && args.request_id,
        readOnlySpecified: !!(args && Object.hasOwn(args, 'read_only')),
        allowedPathsSpecified: !!(args && Object.hasOwn(args, 'allowed_paths')),
      });
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
    if (name === 'cursor_task_control') {
      const result = await bridge.taskControl(args && args.task_id, {
        action: args && args.action,
        expectedAgentId: args && args.expected_agent_id,
        confirm: !!(args && args.confirm),
        reason: args && args.reason,
        acknowledgeMayStillWrite: !!(args && args.acknowledge_may_still_write),
      });
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
    if (name === 'cursor_session_control') {
      const result = await bridge.sessionControl(args && args.session_id, {
        action: args && args.action,
        confirm: !!(args && args.confirm),
        reason: args && args.reason,
        acknowledgeMayStillWrite: !!(args && args.acknowledge_may_still_write),
      });
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
    if (name === 'cursor_runtime') {
      const mode = args && args.mode;
      const action = args && args.action;
      let result = mode === undefined
        ? bridge.runtimeModeView()
        : await bridge.setRuntimeMode(mode, (args && args.scope) || 'persistent');
      if (mode !== undefined && shouldAutoLaunchCursor()) {
        result = { ...result, prewarm: await ensureBridgeCursor(bridge, 'runtime-mode-change') };
      }
      // Hidden compatibility for pre-5.0 clients. action remains intentionally absent from tools/list.
      if (action !== undefined) {
        result = { ...result, presentation: await bridge.applyRuntimePresentation(action) };
      }
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
    if (name === 'cursor_cce') {
      const normalizedAction = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : 'show';
      if (normalizedAction === 'doctor') {
        const result = await bridge.diagnoseCce({});
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }
      const options = { action: args?.action, source: args?.source };
      if (Object.hasOwn(args || {}, 'cli_provider')) {
        const names = { node_path: 'nodePath', base_url: 'baseUrl', api_key_file: 'apiKeyFile' };
        options.cliProvider = args.cli_provider == null ? null : Object.fromEntries(Object.entries(args.cli_provider).map(([key, value]) => [names[key] || key, value]));
      }
      const result = bridge.configureCcePreferences(options);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
    if (name === 'cursor_model') {
      const result = bridge.configureModelPreferences({
        action: args && args.action,
        target: args && args.target,
        model: args && args.model,
        effort: args && args.effort,
      });
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
    if (name === 'cursor_status') {
      if (args && args.task_id && args.session_id) {
        throw cursorSessionError('STATUS_SELECTOR_AMBIGUOUS', 'pass task_id or session_id, not both');
      }
      const detail = normalizeStatusDetail(args && args.detail);
      if (detail === 'result') {
        if (!args.task_id || args.session_id) throw new Error('RESULT_TASK_REQUIRED: detail="result" requires task_id only');
        return { content: [{ type: 'text', text: await bridge.status(args.task_id, { detail }) }] };
      }
      const statusMs = Math.max(1000, Number(process.env.CURSOR_BRIDGE_STATUS_TIMEOUT || 8000));
      let result;
      try {
        result = await Promise.race([
          args && args.session_id
            ? Promise.resolve(bridge.sessionStatus(args.session_id))
            : bridge.status(args && args.task_id, { detail }),
          new Promise((_, reject) => setTimeout(() => reject(new Error(`cursor_status_timeout_${statusMs}`)), statusMs)),
        ]);
      } catch (error) {
        result = detail === 'full'
          ? {
            connected: false,
            pluginVersion: PLUGIN_VERSION,
            statusPath: 'json-list',
            error: error instanceof Error ? error.message : String(error),
            ...bridge.workspaceView(),
            ...bridge.delegationView(),
            ...bridge.runtimeModeView(),
            ...bridge.modelPreferencesView(),
            ...bridge.ccePreferencesView(),
            ...bridge.sessionRegistryView(),
          }
          : {
            connected: false,
            ...bridge._compactStatusCommon(),
            ...(args && args.task_id ? { found: false, taskId: String(args.task_id) } : {}),
            ...(args && args.session_id ? { found: false, sessionId: String(args.session_id) } : {}),
            error: error instanceof Error ? error.message : String(error),
          };
      }
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
    if (name === 'cursor_launch') {
      const r = await ensureBridgeCursor(bridge, 'cursor_launch');
      return { content: [{ type: 'text', text: JSON.stringify(r, null, 2) }], isError: !r.ok };
    }
        throw new Error(`Unknown tool: ${name}`);
  } catch (error) {
      return toolErrorResult(error);
  }
});

async function main() {
  console.error('🚀 Starting cursor-bridge (direct CDP on port ' + CDP_PORT + ')...');
  const releasedCwd = releaseAdapterWorkingDirectory();
    console.error(`🔓 MCP working directory released from the plugin cache: ${releasedCwd}`);
  // Prewarm both runtime modes before the MCP handshake completes. In minimal mode this claims
  // Cursor's default single-instance slot with CDP enabled, then the PID-scoped guard keeps its
  // windows hidden. That prevents later "Open in Cursor" actions from stealing the slot without 9223.
  const startupEnsure = shouldAutoLaunchCursor() && bridge.shouldPrewarmIde()
    ? ensureBridgeCursor(bridge, 'adapter-startup')
      .then((r) => {
        console.error(
        '🪟 Startup Cursor check: ' + (r.message || r.status)
          + ' | adapterPid=' + bridge._lastLifecycle.adapterPid
          + ' supervisorPid=' + bridge._lastLifecycle.supervisorPid
          + ' reused=' + bridge._lastLifecycle.reusedSupervisor
          + ' reason=' + bridge._lastLifecycle.launchReason,
        );
        return r;
      })
      .catch((error) => {
      console.error('⚠️ Startup Cursor launch failed; continuing and retrying on demand:', error.message);
        return null;
      })
    : Promise.resolve(null);
  await server.connect(new StdioServerTransport());
  console.error('✅ MCP connected.');
  void startupEnsure;
}

// 仅在直接运行（node server.mjs）时启 MCP；被 import（如 test 脚本）时只导出 CursorBridge/bridge。
const isMain = import.meta.url === pathToFileURL(process.argv[1] || '').href;
if (isMain) {
  process.on('unhandledRejection', (r) => console.error('unhandledRejection:', r));
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void bridge.shutdownCli().finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.stdin.once('end', stop);
  process.stdin.once('close', stop);
main().catch((e) => { console.error('❌ Fatal error:', e); process.exit(1); });
}
export {
  CursorBridge,
  activateCursorRenderer,
  bridge,
  normalizeAllowedPath,
  normalizeDelegationMode,
  CURSOR_RUNTIME_MODES,
  cursorStartupBehavior,
  normalizeCursorRuntimeMode,
  shouldAutoLaunchCursor,
  buildContextEnginePrompt,
  normalizeRequestContext,
  normalizeCceSearchResult,
  isConfirmedCompletedReply,
  isSessionTurnReplyReady,
  shouldScheduleParallelOriginRestore,
  buildToolDefinitions,
  CURSOR_MODEL_EFFORTS,
  CURSOR_MODEL_TARGETS,
  normalizeCursorModelEffort,
  normalizeModelPickerModelText,
  normalizeModelPickerText,
  classifyModelPickerRowKind,
  isCursorEffortOptionText,
  modelPickerAvailableIsDecisive,
  selectModelPickerRow,
  pathsOverlap,
  scoreCursorPageCandidate,
  selectCursorPageCandidate,
  selectPageForUiPreference,
  classifyChatPanelDiagnostic,
  createChatPanelUnavailableError,
  toolErrorResult,
  selectNewAgentEntry,
  selectUniqueNewAgentEntry,
  selectPromotedParallelEntry,
  selectPromotedFifoEntry,
  EXPR_VISIBLE,
  EXPR_FIND_NEWAGENT,
  EXPR_MODEL_PICKER_TRIGGER,
  exprActivateClosedModelPicker,
  EXPR_MODEL_PICKER_ROWS,
  EXPR_SELECTED_AGENT_MODEL_CONFIG,
  matchSelectedAgentModelConfig,
  exprCreateAgentForWorkspace,
  exprSelectAgentWorkspace,
  exprInspectWorkspaceRepository,
  exprRegisterAgentsWorkspace,
  exprInspectAgentWorkspace,
  EXPR_PAGE_CAPABILITIES,
  EXPR_HISTORY_ENTRIES,
  EXPR_PROVIDER_ERROR,
  EXPR_CLICK_SEND,
  EXPR_SNAP,
  EXPR_PREPARE_INPUT,
  exprOpenAgent,
  exprClickSelectedAgentStop,
  EXPR_VISIBLE_COMPOSER,
  exprClickBoundComposerStop,
  isTargetedStopConfirmed,
  updateStableEntryObservation,
  classifyParallelTerminalIcon,
  isDurablyRegisteredParallelEntry,
  uncertainSubmissionReservationScope,
  providerErrorSignature,
  createProviderError,
  promoteAgentsWorkspaceLifecycle,
  shouldRecoverNormalAgentsPresentation,
  releaseAdapterWorkingDirectory,
  lifecycleFailureSummary,
  PLUGIN_VERSION,
};
