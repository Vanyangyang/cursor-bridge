// Official route: runs Cursor agents in this process with @cursor/sdk.
// The Cursor desktop app is never started, closed, driven, or read.
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createProjectFiles, MOUNT } from './cursor-sdk-files.mjs';

export const READ_TOOLS = Object.freeze(['read', 'grep', 'glob', 'ls']);
export const WRITE_TOOLS = Object.freeze([...READ_TOOLS, 'edit']);
// Loads the user's, project's, team's and machine's Cursor rules and hooks. The SDK default loads none.
export const SETTING_SOURCES = Object.freeze(['project', 'user', 'team', 'mdm']);
export const DEFAULT_MODEL = Object.freeze({ id: 'grok-4.7' });
const AUTH_HINT = 'sdk-auth-required: no usable Cursor sign-in for the SDK on this computer. The user must sign in once with "node sdk-login.mjs". Never ask for a key in chat.';
const MAX_TASKS = 100;
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'timed_out']);

export function resolveDoSource(env = process.env) {
  const value = String(env.CURSOR_BRIDGE_DO_SOURCE || 'ide').trim().toLowerCase();
  if (value !== 'sdk' && value !== 'ide') throw new Error('CURSOR_BRIDGE_DO_SOURCE must be sdk or ide.');
  return value;
}

export function defaultStateFile(env = process.env) {
  return env.CURSOR_BRIDGE_SDK_STATE_FILE
    || join(env.APPDATA || join(homedir(), '.config'), 'cursor-bridge', 'sdk-state.json');
}

// Removes anything shaped like a Cursor key before text reaches a reply or a log.
export function redact(value) {
  return String(value ?? '').replace(/\b(?:crsr|grok|key)_[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/(bearer\s+)\S+/gi, '$1[redacted]');
}

const isMissing = path => !lstatSync(path, { throwIfNoEntry: false });

// Real location of a path that may not exist yet. A broken link throws instead of looking like a new file.
export function realTarget(path) {
  let current = resolve(path);
  const rest = [];
  while (isMissing(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    rest.unshift(basename(current));
    current = parent;
  }
  return join(realpathSync.native(current), ...rest);
}

export function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !/^\.\.[\\/]/.test(rel));
}

// Windows aliases (device and network prefixes, streams, short names, trailing dots or spaces) hide the real name.
export function hasAlias(path) {
  const value = String(path);
  return /^[\\/]{2}/.test(value)
    || value.replace(/^[A-Za-z]:(?=[\\/])/, '').split(/[\\/]/).some(part => part !== '.' && part !== '..' && /[:\0]|~\d|[. ]$/.test(part));
}

// The tool writes to the path it was given, so no part of it below the workspace may be a link.
function hasLink(workspace, path) {
  let current = path;
  while (current !== workspace && isInside(workspace, current)) {
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
    current = dirname(current);
  }
  return false;
}

const overlaps = (a, b) => isInside(a, b) || isInside(b, a);

export function resolveWorkspace(path) {
  if (!path || !isAbsolute(path)) throw new Error('workspace_path must be an absolute folder path.');
  if (!existsSync(path) || !statSync(path).isDirectory()) throw new Error('workspace_path is not an existing folder.');
  return realpathSync.native(path);
}

const SENSITIVE = /^(?:\.env(?:\..+)?|.+\.env|.+\.(?:pem|key|pfx|p12|kdbx|ppk)|id_(?:rsa|ed25519|ecdsa)|credentials\.json|auth\.json|\.npmrc|\.netrc)$/i;
const EXAMPLE = /\.(?:example|sample|template|dist)$/i;
const MAX_ENTRIES = 20000;

// Cursor's read tools have no approval step, and what they read goes to Cursor's servers.
// So a folder that holds key files is refused before anything is sent.
export function assertSafeToRead(workspace) {
  if (workspace.split(/[\\/]/).some(part => SENSITIVE.test(part))) throw new Error('This folder is protected.');
  const pending = [workspace];
  let seen = 0;
  while (pending.length) {
    const folder = pending.pop();
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (++seen > MAX_ENTRIES) throw new Error('This folder is too large to check for keys. Choose a smaller folder.');
      const path = join(folder, entry.name);
      if (SENSITIVE.test(entry.name) && !EXAMPLE.test(entry.name)) {
        throw new Error(`This folder holds a protected item (${relative(workspace, path)}). Choose a folder without it.`);
      }
      if (entry.isSymbolicLink() && !isInside(workspace, realTarget(path))) {
        throw new Error(`This folder holds a link that leads outside (${relative(workspace, path)}). Choose a folder without it.`);
      }
      if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git') pending.push(path);
    }
  }
}

export function resolveAllowed(workspace, allowedPaths) {
  if (allowedPaths === undefined || allowedPaths === null) throw new Error('allowed_paths is required when Cursor may write. Use ["."] for the whole folder.');
  if (!Array.isArray(allowedPaths) || !allowedPaths.length) throw new Error('allowed_paths must be a non-empty array.');
  return allowedPaths.map((entry) => {
    if (typeof entry !== 'string' || !entry.trim()) throw new Error('allowed_paths entries must be non-empty strings.');
    const target = realTarget(resolve(workspace, entry));
    if (!isInside(workspace, target)) throw new Error(`allowed_paths leaves the workspace: ${entry}`);
    return target;
  });
}

// Deny by default: only edits inside the allowed paths pass.
export function createApproval({ workspace, allowed, readOnly, onWrite = () => {}, onRefused = () => {} }) {
  const reject = (request, reason) => {
    onRefused({ kind: request?.kind, path: request?.path, reason });
    return { kind: 'rejected', reason };
  };
  return async (request) => {
    if (request?.kind !== 'write') return reject(request, `${request?.kind || 'unknown'} is not allowed by cursor-bridge.`);
    if (readOnly) return reject(request, 'This task is read-only.');
    if (typeof request.path !== 'string' || !request.path || hasAlias(request.path)) return reject(request, 'This file name is ambiguous on Windows.');
    let target;
    try {
      const path = resolve(workspace, request.path);
      if (hasLink(workspace, path)) return reject(request, 'This path goes through a link.');
      target = realTarget(path);
    } catch { return reject(request, 'The path could not be checked.'); }
    const parts = relative(workspace, target).split(/[\\/]/).map(part => part.toLowerCase());
    if (!isInside(workspace, target) || !allowed.some(path => isInside(path, target))) {
      return reject(request, 'This path is outside allowed_paths.');
    }
    if (parts.includes('.git') || parts.includes('.cursor') || parts.includes('.claude')) {
      return reject(request, 'Agent settings, hooks and git internals are protected.');
    }
    onWrite(target);
    return { kind: 'approved' };
  };
}

const text = value => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });

export class CursorSdkRunner {
  constructor({
    loadSdk = () => import('@cursor/sdk'), stateFile = defaultStateFile(),
    buildSearchPrompt = query => query, normalizeSearch = value => value,
  } = {}) {
    Object.assign(this, { loadSdk, stateFile, buildSearchPrompt, normalizeSearch });
    this.tasks = new Map();
    this.queue = Promise.resolve();
    this.state = { workspace: null, model: null, sessions: {} };
    if (existsSync(stateFile)) {
      try { this.state = { ...this.state, ...JSON.parse(readFileSync(stateFile, 'utf8')) }; }
      catch { throw new Error(`cursor-bridge state file is unreadable: ${stateFile}`); }
    }
  }

  save() {
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const temporary = `${this.stateFile}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.state, null, 2));
    renameSync(temporary, this.stateFile);
  }

  sdk() {
    this._sdk ||= Promise.resolve().then(this.loadSdk).catch((error) => {
      this._sdk = null;
      throw new Error(`The @cursor/sdk package could not be loaded: ${redact(error.message)}`);
    });
    return this._sdk;
  }

  async auth() {
    if (['CURSOR_API_KEY', 'GROK_BUILD_API_KEY', 'CURSOR_API_KEY_FILE', 'CURSOR_SERVICE_ACCOUNT_KEY'].some(name => process.env[name])) return { status: 'environment-key' };
    const { Cursor } = await this.sdk();
    const result = await Cursor.auth.status();
    return result.status === 'logged-in'
      ? { status: 'logged-in', expires_at: result.apiKeyExpiresAtMs ? new Date(result.apiKeyExpiresAtMs).toISOString() : undefined }
      : { status: 'sdk-auth-required', hint: AUTH_HINT };
  }

  workspace(path) { return resolveWorkspace(path || this.state.workspace); }

  async init(path) {
    this.state.workspace = resolveWorkspace(path);
    this.save();
    const auth = await this.auth();
    return { source: 'sdk', ready: auth.status !== 'sdk-auth-required', workspace: this.state.workspace, model: this.state.model || DEFAULT_MODEL, auth };
  }

  createTask({ prompt, workspacePath, readOnly, allowedPaths, execution = 'fifo', timeoutMs = 600000, sessionMode = 'isolated', sessionId, requestId, label = 'cursor_do' }) {
    if (!String(prompt || '').trim()) throw new Error('prompt is required.');
    if (!['fifo', 'parallel_agent'].includes(execution)) throw new Error('execution must be fifo or parallel_agent.');
    if (!['isolated', 'create', 'continue'].includes(sessionMode)) throw new Error('session_mode must be isolated, create or continue.');
    if (!Number.isInteger(timeoutMs) || timeoutMs < 30000 || timeoutMs > 900000) throw new Error('timeout_ms must be between 30000 and 900000.');

    let session = null;
    if (sessionMode === 'continue') {
      session = this.state.sessions[sessionId];
      if (!session) throw new Error('Unknown session_id.');
      if (session.closed) throw new Error('This session is closed.');
      if (requestId && session.requestId === requestId) {
        const previous = this.tasks.get(session.taskId);
        if (previous) return previous;
        throw new Error('This request_id was already sent before a restart. Use cursor_session_control(action="reconcile"); nothing was sent again.');
      }
      if (!session.agentId) throw new Error('This session has no agent yet.');
      const last = this.tasks.get(session.taskId);
      if (last && !TERMINAL.has(last.status)) throw new Error('This session already has a running turn.');
      if (workspacePath && resolveWorkspace(workspacePath) !== session.workspace) throw new Error('workspace_path differs from the session workspace.');
    }
    const workspace = session ? session.workspace : this.workspace(workspacePath);
    const allowed = readOnly ? [] : resolveAllowed(workspace, allowedPaths);
    assertSafeToRead(workspace);
    if (execution === 'parallel_agent' && !readOnly) {
      for (const other of this.tasks.values()) {
        if (!TERMINAL.has(other.status) && other.allowed.some(a => allowed.some(b => overlaps(a, b)))) {
          throw new Error(`allowed_paths overlap running task ${other.id}.`);
        }
      }
    }
    if (sessionMode === 'create') {
      if (requestId) {
        const known = Object.values(this.state.sessions).find(item => item.requestId === requestId);
        if (known) {
          const previous = this.tasks.get(known.taskId);
          if (previous) return previous;
          throw new Error(`This request_id already created session ${known.id}; nothing was sent again.`);
        }
      }
      session = { id: `sdk-session-${randomUUID()}`, workspace, agentId: null, closed: false };
      this.state.sessions[session.id] = session;
    }
    const task = {
      id: `sdk-task-${randomUUID()}`, label, status: 'queued', workspace, readOnly: !!readOnly, allowed, prompt, timeoutMs,
      sessionId: session?.id, agentId: session?.agentId || null, createdAt: new Date().toISOString(), written: new Set(), refused: [],
    };
    if (session) { session.taskId = task.id; session.requestId = requestId; this.save(); }
    this.tasks.set(task.id, task);
    for (const [id, old] of this.tasks) {
      if (this.tasks.size <= MAX_TASKS) break;
      if (TERMINAL.has(old.status)) this.tasks.delete(id);
    }
    // A serial write waits for earlier serial work; a parallel one starts now.
    task.done = execution === 'fifo' ? this.queue.then(() => this.execute(task)) : this.execute(task);
    if (execution === 'fifo') this.queue = task.done;
    return task;
  }

  async execute(task) {
    if (TERMINAL.has(task.status)) return task;
    let agent;
    let timer;
    try {
      task.status = 'running';
      const sdk = await this.sdk();
      const { Agent } = sdk;
      if ((await this.auth()).status === 'sdk-auth-required') throw new Error('auth');
      const approval = createApproval({
        workspace: task.workspace, allowed: task.allowed, readOnly: task.readOnly,
        onWrite: path => task.written.add(path), onRefused: entry => task.refused.push(entry),
      });
      const options = {
        model: this.state.model || DEFAULT_MODEL,
        mode: 'agent',
        // Not stored by the SDK: must be given again on resume.
        tools: [...(task.readOnly ? READ_TOOLS : WRITE_TOOLS)],
        local: {
          cwd: task.workspace, settingSources: [...SETTING_SOURCES],
          // The real limit on reads and writes. onToolApproval alone is never called for ordinary file tools.
          fs: sdk.unionFs({
            [MOUNT]: createProjectFiles({
              sdk, root: task.workspace, hidden: name => SENSITIVE.test(name) && !EXAMPLE.test(name),
              approve: path => approval({ kind: 'write', path }), backupDir: join(dirname(this.stateFile), 'backups', task.id),
              onRefused: entry => task.refused.push(entry),
            }),
          }),
          reportedWorkspacePath: MOUNT,
          onToolApproval: async request => (request?.kind === 'write'
            ? { kind: 'approved' } : { kind: 'rejected', reason: `${request?.kind || 'unknown'} is not allowed by cursor-bridge.` }),
        },
      };
      agent = task.agentId ? await Agent.resume(task.agentId, options) : await Agent.create(options);
      task.agentId = agent.agentId;
      if (task.sessionId) { this.state.sessions[task.sessionId].agentId = agent.agentId; this.save(); }
      if (task.cancelRequested) { task.status = 'cancelled'; return task; }
      task.run = await agent.send(`The project folder ${task.workspace} is available to you as ${MOUNT}. Use paths below ${MOUNT} or relative paths.\n\n${task.prompt}`);
      if (task.cancelRequested) await task.run.cancel();
      timer = setTimeout(() => {
        task.timedOut = true;
        Promise.resolve(task.run.cancel()).catch(() => {});
      }, task.timeoutMs);
      const result = await task.run.wait();
      task.result = redact(result.result || '');
      if (result.status === 'finished') task.status = 'completed';
      else if (result.status === 'cancelled') task.status = task.timedOut ? 'timed_out' : 'cancelled';
      else {
        task.status = 'failed';
        task.error = result.error?.code === 'unauthenticated' ? AUTH_HINT : redact(result.error?.message || 'Cursor returned an error.');
      }
    } catch (error) {
      task.status = task.cancelRequested ? 'cancelled' : 'failed';
      task.error = /auth|api key/i.test(`${error?.name} ${error?.code} ${error?.message}`) ? AUTH_HINT : redact(error?.message);
    } finally {
      clearTimeout(timer);
      try { await agent?.close(); } catch { /* the run is already over */ }
      task.run = null;
      task.finishedAt = new Date().toISOString();
    }
    return task;
  }

  view(task, full = false) {
    return {
      source: 'sdk', task_id: task.id, session_id: task.sessionId, status: task.status, workspace: task.workspace, read_only: task.readOnly,
      agent_id: task.agentId || undefined, created_at: task.createdAt, finished_at: task.finishedAt,
      approved_writes: [...task.written], refused: task.refused, error: task.error,
      ...(full ? { result: task.result } : {}),
    };
  }

  async doTask(args) {
    const prompt = [
      args.request_context ? `Caller context:\n${JSON.stringify(args.request_context)}` : '',
      String(args.prompt || ''),
      args.completion_contract ? `Done when:\n${args.completion_contract}` : '',
    ].filter(Boolean).join('\n\n');
    const task = this.createTask({
      prompt: String(args.prompt || '').trim() ? prompt : '', workspacePath: args.workspace_path, readOnly: args.read_only === true,
      allowedPaths: args.allowed_paths, execution: args.execution, timeoutMs: args.timeout_ms,
      sessionMode: args.session_mode, sessionId: args.session_id, requestId: args.request_id,
    });
    if (args.background === false) await task.done;
    return this.view(task, args.background === false);
  }

  async search(args) {
    const task = this.createTask({
      prompt: String(args.query || '').trim() ? this.buildSearchPrompt(args.query, args.request_context) : '',
      workspacePath: args.workspace_path, readOnly: true, execution: 'parallel_agent', label: 'cce',
    });
    await task.done;
    if (task.status !== 'completed') throw new Error(task.error || `Search ended as ${task.status}.`);
    return this.normalizeSearch(task.result);
  }

  async control(args) {
    const task = this.tasks.get(args.task_id);
    if (!task) throw new Error('Unknown task_id. Task records do not survive a restart.');
    if (args.action === 'reap') return this.view(task);
    if (args.action !== 'cancel') throw new Error('With the sdk source, action must be reap or cancel.');
    if (args.confirm !== true) throw new Error('cancel requires confirm=true.');
    if (args.expected_agent_id && task.agentId && args.expected_agent_id !== task.agentId) throw new Error('expected_agent_id does not match.');
    if (!TERMINAL.has(task.status)) {
      task.cancelRequested = true;
      if (task.status === 'queued') { task.status = 'cancelled'; task.finishedAt = new Date().toISOString(); }
      else { await task.run?.cancel(); await task.done; }
    }
    return this.view(task);
  }

  sessionControl(args) {
    const session = this.state.sessions[args.session_id];
    if (!session) throw new Error('Unknown session_id.');
    const task = this.tasks.get(session.taskId);
    const active = !!task && !TERMINAL.has(task.status);
    if (args.action === 'close') {
      if (active) throw new Error('An active session cannot be closed. Cancel its task first.');
      session.closed = true;
      this.save();
    } else if (args.action === 'forget') {
      if (!session.closed || args.confirm !== true) throw new Error('forget requires a closed session and confirm=true.');
      delete this.state.sessions[session.id];
      this.save();
      return { session_id: session.id, forgotten: true };
    } else if (!['reconcile', 'collect_result'].includes(args.action)) {
      throw new Error('With the sdk source, action must be reconcile, collect_result, close or forget.');
    }
    return {
      source: 'sdk', session_id: session.id, workspace: session.workspace, agent_id: session.agentId, closed: session.closed, active,
      last_task: task ? this.view(task, args.action === 'collect_result') : 'not in memory (the server restarted)',
    };
  }

  async model(args) {
    if (args.action === 'list') {
      const { Cursor } = await this.sdk();
      return { models: await Cursor.models.list() };
    }
    if (args.action === 'set') {
      if (!String(args.model || '').trim()) throw new Error('model is required.');
      this.state.model = { id: args.model.trim(), ...(args.params ? { params: args.params } : {}) };
      this.save();
    } else if (args.action !== 'show') throw new Error('action must be show, list or set.');
    return { source: 'sdk', model: this.state.model || DEFAULT_MODEL };
  }

  async status(args) {
    if (args.task_id) {
      const task = this.tasks.get(args.task_id);
      if (!task) throw new Error('Unknown task_id. Task records do not survive a restart.');
      return this.view(task, args.detail === 'result');
    }
    return {
      source: 'sdk', desktop_app: 'never started, closed or driven', auth: await this.auth(), workspace: this.state.workspace,
      model: this.state.model || DEFAULT_MODEL, tasks: [...this.tasks.values()].map(task => this.view(task)),
      sessions: Object.values(this.state.sessions).map(({ id, closed, workspace }) => ({ id, closed, workspace })),
    };
  }

  async shutdown() {
    await Promise.allSettled([...this.tasks.values()].filter(task => !TERMINAL.has(task.status)).map((task) => {
      task.cancelRequested = true;
      return task.run?.cancel();
    }));
  }

  async call(name, args = {}) {
    try {
      switch (name) {
        case 'cursor_init': return text(await this.init(args.path));
        case 'cursor_context_engine': return text(await this.search(args));
        case 'cursor_do': return text(await this.doTask(args));
        case 'cursor_task_control': return text(await this.control(args));
        case 'cursor_session_control': return text(this.sessionControl(args));
        case 'cursor_model': return text(await this.model(args));
        case 'cursor_status': return text(await this.status(args));
        default: throw new Error(`Unknown tool with the sdk source: ${name}`);
      }
    } catch (error) {
      return { ...text(`Error: ${redact(error?.message)}`), isError: true };
    }
  }

  tools() {
    const string = description => ({ type: 'string', description });
    const workspace = string('Absolute project folder. Defaults to the folder given to cursor_init.');
    const context = { type: 'object', description: 'Optional caller context passed to Cursor.' };
    const tool = (name, description, properties, required = []) => ({ name, description, inputSchema: { type: 'object', properties, required } });
    return [
      tool('cursor_init', 'Choose the project folder and check the Cursor sign-in. Uses the official Cursor SDK; the Cursor app is never touched.', { path: string('Absolute project folder.') }, ['path']),
      tool('cursor_context_engine', 'Ask Cursor to find and explain code in the project. Read-only.', { query: string('What to find, in plain language.'), workspace_path: workspace, request_context: context }, ['query']),
      tool('cursor_do',
        'Give Cursor one task in a local project. Cursor can read and edit files inside allowed_paths. Shell, deletion, MCP, web and sub-agents are off, and edits to .git, .cursor and .claude are refused. '
        + 'Never use this to do something that was refused to the caller. Check the files yourself before reporting success.',
        {
          prompt: string('Goal, limits, and what a complete result looks like.'), workspace_path: workspace, request_context: context,
          background: { type: 'boolean', default: true, description: 'true returns the task ID at once; false waits for the end.' },
          execution: { type: 'string', enum: ['fifo', 'parallel_agent'], default: 'fifo' },
          read_only: { type: 'boolean', default: false, description: 'true gives Cursor no tool that writes.' },
          timeout_ms: { type: 'integer', minimum: 30000, maximum: 900000, default: 600000, description: 'The task is cancelled at this limit.' },
          allowed_paths: { type: 'array', items: { type: 'string' }, description: 'Paths Cursor may edit, relative to the folder. Enforced. Required unless read_only is true.' },
          completion_contract: string('Optional acceptance checks.'),
          session_mode: { type: 'string', enum: ['isolated', 'create', 'continue'], default: 'isolated' },
          session_id: string('Required for continue.'), request_id: string('Optional key that prevents a double send in a session.'),
        }, ['prompt']),
      tool('cursor_task_control', 'Read (reap) or cancel one task.', {
        task_id: string('Task ID from cursor_do.'), action: { type: 'string', enum: ['reap', 'cancel'] },
        expected_agent_id: string('Optional check before cancelling.'), confirm: { type: 'boolean', default: false },
      }, ['task_id', 'action']),
      tool('cursor_session_control', 'Read, close or forget one saved session.', {
        session_id: string('Session ID.'), action: { type: 'string', enum: ['reconcile', 'collect_result', 'close', 'forget'] }, confirm: { type: 'boolean', default: false },
      }, ['session_id', 'action']),
      tool('cursor_model', 'Show, list or set the Cursor model.', {
        action: { type: 'string', enum: ['show', 'list', 'set'] }, model: string('Model ID for set.'),
        params: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, value: { type: 'string' } }, required: ['id', 'value'] } },
      }, ['action']),
      tool('cursor_status', 'Show the sign-in, the tasks, or one task. detail="result" returns its answer.', { task_id: string('Optional task ID.'), detail: { type: 'string', enum: ['summary', 'result'] } }),
    ];
  }
}
