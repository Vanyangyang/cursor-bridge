import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CursorSdkRunner, READ_TOOLS, WRITE_TOOLS, SETTING_SOURCES, createApproval, realTarget, redact, resolveAllowed, resolveDoSource } from '../cursor-sdk-runner.mjs';

function setup(behaviour = {}) {
  const root = realTarget(mkdtempSync(join(tmpdir(), 'sdk-runner-')));
  const workspace = join(root, 'project');
  mkdirSync(join(workspace, 'src'), { recursive: true });
  const log = { created: [], resumed: [], sent: [], closed: 0, cancelled: 0, active: 0, peak: 0 };
  const agent = (id, options) => ({
    agentId: id,
    async send(prompt) {
      log.sent.push(prompt);
      log.peak = Math.max(log.peak, ++log.active);
      let cancel;
      const stopped = new Promise(done => { cancel = () => { log.cancelled++; done({ status: 'cancelled' }); }; });
      const work = behaviour.hang ? new Promise(() => {}) : (async () => {
        await new Promise(done => setTimeout(done, 5));
        return behaviour.run ? behaviour.run(options, prompt) : { status: 'finished', result: 'ok' };
      })();
      return { wait: () => Promise.race([work, stopped]).finally(() => { log.active--; }), cancel: async () => cancel() };
    },
    close() { log.closed++; },
  });
  const sdk = {
    unionFs: mounts => mounts,
    ReadOnlyMountError: class extends Error {},
    Agent: {
      create: async (options) => { log.created.push(options); return agent(`agent-${log.created.length}`, options); },
      resume: async (id, options) => { log.resumed.push([id, options]); return agent(id, options); },
    },
    Cursor: { auth: { status: async () => behaviour.auth || { status: 'logged-in' } }, models: { list: async () => [{ id: 'grok-4.7' }] } },
  };
  const stateFile = join(root, 'state.json');
  const make = () => new CursorSdkRunner({ loadSdk: async () => sdk, stateFile });
  return { root, workspace, log, stateFile, make, runner: make() };
}
const parse = (response) => { assert.ok(!response.isError, response.content[0].text); return JSON.parse(response.content[0].text); };

test('source defaults to ide and rejects unknown values', () => {
  assert.equal(resolveDoSource({}), 'ide');
  assert.equal(resolveDoSource({ CURSOR_BRIDGE_DO_SOURCE: 'sdk' }), 'sdk');
  assert.throws(() => resolveDoSource({ CURSOR_BRIDGE_DO_SOURCE: 'x' }));
});

test('read_only gives only read tools; writes never get shell, delete, mcp or task', async () => {
  const { runner, workspace, log } = setup();
  for (const read_only of [true, false]) parse(await runner.call('cursor_do', { prompt: 'x', workspace_path: workspace, read_only, allowed_paths: ['.'], background: false }));
  assert.deepEqual(log.created[0].tools, [...READ_TOOLS]);
  assert.deepEqual(log.created[1].tools, [...WRITE_TOOLS]);
  for (const name of ['shell', 'delete', 'mcp', 'task', 'webFetch']) assert.ok(!WRITE_TOOLS.includes(name));
  assert.deepEqual(log.created[1].local.settingSources, [...SETTING_SOURCES]);
  assert.equal(log.closed, 2);
});

test('approval only accepts edits inside allowed_paths', async () => {
  const { workspace, root } = setup();
  const approve = createApproval({ workspace, allowed: resolveAllowed(workspace, ['src']), readOnly: false });
  const kind = async (path, type = 'write') => (await approve({ kind: type, path })).kind;
  assert.equal(await kind(join(workspace, 'src', 'new', 'a.js')), 'approved');
  assert.equal(await kind('src/a.js'), 'approved');
  assert.equal(await kind(join(workspace, 'b.js')), 'rejected');
  assert.equal(await kind(join(workspace, 'src-other', 'b.js')), 'rejected');
  assert.equal(await kind('src/../../out.txt'), 'rejected');
  for (const type of ['shell', 'delete', 'mcp', 'read', 'future']) assert.equal(await kind('src/a.js', type), 'rejected');
  symlinkSync(root, join(workspace, 'src', 'link'), 'junction');
  assert.equal(await kind('src/link/out.txt'), 'rejected');
  symlinkSync(join(root, 'gone'), join(workspace, 'src', 'broken'), 'junction');
  symlinkSync(join(workspace, 'src'), join(workspace, 'src', 'self'), 'junction');
  for (const path of ['src/broken', 'src/broken/x', 'src/self/x']) assert.equal(await kind(path), 'rejected');
  const all = createApproval({ workspace, allowed: [workspace], readOnly: false });
  for (const path of ['.git/config', '.Cursor/hooks.json', 'src/.claude/settings.json']) assert.equal((await all({ kind: 'write', path })).kind, 'rejected');
  for (const path of ['GIT~1/config', 'a.txt:stream', '.git./config', '.cursor /x', 'a.', '.git::$DATA', '.git:x', '\\\\?\\C:\\x', '//server/share', ''])  assert.equal((await all({ kind: 'write', path })).kind, 'rejected');
  assert.equal((await createApproval({ workspace, allowed: [workspace], readOnly: true })({ kind: 'write', path: 'src/a' })).kind, 'rejected');
  assert.throws(() => resolveAllowed(workspace, ['../x']));
  assert.throws(() => resolveAllowed(workspace, []));
});

test('approved writes and refusals are reported', async () => {
  const { runner, workspace } = setup({ run: async ({ local }) => {
    await local.fs['/project'].write('/src/a.js', 'a');
    await assert.rejects(local.fs['/project'].write('/b.js', 'b'));
    assert.equal((await local.onToolApproval({ kind: 'shell' })).kind, 'rejected');
    return { status: 'finished', result: 'done crsr_abcdefghijkl' };
  } });
  const result = parse(await runner.call('cursor_do', { prompt: 'x', workspace_path: workspace, allowed_paths: ['src'], background: false }));
  assert.equal(result.status, 'completed');
  assert.equal(result.result, 'done [redacted]');
  assert.deepEqual(result.approved_writes, [join(workspace, 'src', 'a.js')]);
  assert.equal(result.refused.length, 1);
  assert.equal(readFileSync(join(workspace, 'src', 'a.js'), 'utf8'), 'a');
});

test('fifo runs one at a time; parallel writes need separate paths', async () => {
  const { runner, workspace, log } = setup();
  const send = args => runner.call('cursor_do', { prompt: 'x', workspace_path: workspace, ...args });
  const serial = { background: false, allowed_paths: ['.'] };
  await Promise.all([send(serial), send(serial)]);
  assert.equal(log.peak, 1);
  assert.ok((await send({})).isError);
  parse(await send({ execution: 'parallel_agent', allowed_paths: ['src'] }));
  assert.ok((await send({ execution: 'parallel_agent', allowed_paths: ['src/a'] })).isError);
  parse(await send({ execution: 'parallel_agent', allowed_paths: ['docs'], background: false }));
});

test('cancel stops running and queued tasks', async () => {
  const { runner, workspace, log } = setup({ hang: true });
  const first = parse(await runner.call('cursor_do', { prompt: 'x', read_only: true, workspace_path: workspace }));
  const second = parse(await runner.call('cursor_do', { prompt: 'y', read_only: true, workspace_path: workspace }));
  await new Promise(done => setTimeout(done, 20));
  assert.ok((await runner.call('cursor_task_control', { task_id: second.task_id, action: 'cancel' })).isError);
  for (const { task_id } of [second, first]) {
    assert.equal(parse(await runner.call('cursor_task_control', { task_id, action: 'cancel', confirm: true })).status, 'cancelled');
  }
  await runner.queue;
  assert.equal(log.sent.length, 1);
  assert.match(log.sent[0], /\n\nx$/);
  assert.equal(log.cancelled, 1);
});

test('timeout cancels the run', async () => {
  const { runner, workspace } = setup({ hang: true });
  const task = runner.createTask({ prompt: 'x', workspacePath: workspace, readOnly: true });
  task.timeoutMs = 10;
  await task.done;
  assert.equal(task.status, 'timed_out');
});

test('sessions resume the same agent, survive a restart and never send twice', async () => {
  const { runner, make, workspace, log, stateFile } = setup();
  const created = parse(await runner.call('cursor_do', { prompt: 'one', workspace_path: workspace, read_only: true, session_mode: 'create', request_id: 'r1', background: false }));
  const next = make();
  const args = { prompt: 'two', session_mode: 'continue', session_id: created.session_id, request_id: 'r2', read_only: true, background: false };
  const turn = parse(await next.call('cursor_do', args));
  assert.equal(parse(await next.call('cursor_do', args)).task_id, turn.task_id);
  assert.ok((await make().call('cursor_do', args)).isError);
  assert.equal(log.sent.length, 2);
  assert.equal(log.resumed[0][0], 'agent-1');
  assert.deepEqual(log.resumed[0][1].tools, [...READ_TOOLS]);
  assert.ok(!readFileSync(stateFile, 'utf8').includes('two'));
  const control = action => next.call('cursor_session_control', { session_id: created.session_id, action, confirm: true });
  assert.ok((await control('forget')).isError);
  parse(await control('close'));
  assert.ok((await next.call('cursor_do', { ...args, request_id: 'r3' })).isError);
  parse(await control('forget'));
});

test('missing sign-in gives one clear state and no key', async () => {
  const behaviour = { auth: { status: 'logged-out' }, run: () => ({ status: 'error', error: { code: 'unauthenticated', message: 'bad crsr_abcdefghijkl' } }) };
  const { runner, workspace, log } = setup(behaviour);
  const init = parse(await runner.call('cursor_init', { path: workspace }));
  assert.equal(init.ready, false);
  assert.equal(init.auth.status, 'sdk-auth-required');
  const result = parse(await runner.call('cursor_do', { prompt: 'x', read_only: true, background: false }));
  assert.equal(result.status, 'failed');
  assert.match(result.error, /^sdk-auth-required/);
  assert.equal(log.sent.length, 0);
  behaviour.auth = { status: 'logged-in' };
  assert.match(parse(await runner.call('cursor_do', { prompt: 'x', read_only: true, background: false })).error, /^sdk-auth-required/);
  assert.equal(redact('Bearer abc.def crsr_abcdefghijkl'), 'Bearer [redacted] [redacted]');
});

test('bad input is refused before anything is sent', async () => {
  const { runner, workspace, log, root } = setup();
  writeFileSync(join(root, 'file'), '');
  for (const args of [{ prompt: '' }, { prompt: 'x', workspace_path: 'relative' }, { prompt: 'x', workspace_path: join(root, 'file') },
    { prompt: 'x', timeout_ms: 1 }, { prompt: 'x', execution: 'z' }, { prompt: 'x', session_mode: 'continue', session_id: 'z' }]) {
    assert.ok((await runner.call('cursor_do', { workspace_path: workspace, read_only: true, ...args })).isError);
  }
  assert.equal(log.sent.length, 0);
});

test('the real server speaks clean MCP with the real SDK and no sign-in', { timeout: 60000 }, async () => {
  const { root, workspace } = setup();
  const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT || '', HOME: root, USERPROFILE: root, APPDATA: root, CURSOR_BRIDGE_DO_SOURCE: 'sdk' };
  const errors = [];
  const client = new Client({ name: 'test', version: '1' });
  client.onerror = error => errors.push(error);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [process.env.CURSOR_BRIDGE_TEST_SERVER || new URL('../server.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')], env, stderr: 'ignore' }));
  try {
    assert.equal((await client.listTools()).tools.length, 7);
    assert.equal(parse(await client.callTool({ name: 'cursor_init', arguments: { path: workspace } })).auth.status, 'sdk-auth-required');
    const result = parse(await client.callTool({ name: 'cursor_do', arguments: { prompt: 'hi', read_only: true, background: false } }));
    assert.match(result.error, /^sdk-auth-required/);
    const edit = parse(await client.callTool({ name: 'cursor_do', arguments: { prompt: 'hi', allowed_paths: ['.'], background: false } }));
    assert.match(edit.error, /^sdk-auth-required/);
    assert.deepEqual(errors, []);
  } finally { await client.close(); }
});

test('a folder with keys is refused before anything is sent', async () => {
  for (const name of ['.env', '.env.local', 'secrets.env', 'server.PEM', 'id_ed25519']) {
    const { runner, workspace, log } = setup();
    mkdirSync(join(workspace, 'src', name));
    for (const tool of ['cursor_do', 'cursor_context_engine']) {
      const response = await runner.call(tool, { prompt: 'x', query: 'x', read_only: true, workspace_path: workspace, background: false });
      assert.ok(response.isError, name);
      assert.match(response.content[0].text, /protected/);
    }
    assert.equal(log.created.length, 0);
  }
  const { runner, workspace, root } = setup();
  symlinkSync(join(workspace, 'src'), join(workspace, 'inside'), 'junction');
  writeFileSync(join(workspace, '.env.example'), '');
  parse(await runner.call('cursor_do', { prompt: 'x', read_only: true, workspace_path: workspace, background: false }));
  mkdirSync(join(root, '.env', 'sub'), { recursive: true });
  assert.ok((await runner.call('cursor_do', { prompt: 'x', read_only: true, workspace_path: join(root, '.env', 'sub') })).isError);
  symlinkSync(join(root, 'gone'), join(workspace, 'src', 'broken'), 'junction');
  assert.ok((await runner.call('cursor_do', { prompt: 'x', read_only: true, workspace_path: workspace })).isError);
  symlinkSync(root, join(workspace, 'outside'), 'junction');
  assert.match((await runner.call('cursor_do', { prompt: 'x', read_only: true, workspace_path: workspace })).content[0].text, /leads outside/);
});
