// Offline tests of the file barrier: node --test test/sdk-files.test.mjs
// Uses the real SDK file tools on fake files in a temporary folder. No sign-in, no network.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as sdk from '@cursor/sdk';
import { MOUNT } from '../cursor-sdk-files.mjs';
import { CursorSdkRunner, READ_TOOLS, WRITE_TOOLS } from '../cursor-sdk-runner.mjs';

const SECRET = 'FAKE-SECRET-9182';
let base, root, outside, state;
const put = (path, content) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); };
const ok = async (tool, input) => (await tool.execute(input)).result?.status === 'success';

before(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'cursor-bridge-')));
  root = join(base, 'work'); outside = join(base, 'outside'); state = join(base, 'state', 'state.json');
  put(join(root, 'a.txt'), 'hello\r\nsecond');
  put(join(root, 'src', 'b.js'), 'const x = 1;\n');
  put(join(root, 'src-other', 'c.js'), 'const y = 2;\n');
  put(join(root, '.cursor', 'rule.json'), '{}');
  put(join(outside, 'private.txt'), SECRET);
});
after(() => rmSync(base, { recursive: true, force: true }));

// Runs one task through the real runner with a fake Agent, and hands its file tools to the test.
async function withTools(args, use) {
  let options;
  const Agent = {
    create: async (given) => {
      options = given;
      return {
        agentId: 'agent-test', close: async () => {},
        send: async () => {
          const tools = sdk.createFileSystemTools(given.local.fs, { workspace: given.local.reportedWorkspacePath });
          await use(tools, given);
          return { wait: async () => ({ status: 'finished', result: 'done' }), cancel: async () => {} };
        },
      };
    },
  };
  Agent.resume = (_id, given) => Agent.create(given);
  const fake = { ...sdk, Agent, Cursor: { auth: { status: async () => ({ status: 'logged-in' }) } } };
  const runner = new CursorSdkRunner({ loadSdk: async () => fake, stateFile: state });
  const reply = await runner.call('cursor_do', { prompt: 'x', workspace_path: root, background: false, ...args });
  return { reply, options, runner, view: reply.isError ? null : JSON.parse(reply.content[0].text) };
}
const passed = ({ view, reply }) => assert.equal(view?.status, 'completed', reply.content[0].text);

test('only file tools are offered', async () => {
  const read = await withTools({ read_only: true }, async () => {});
  assert.deepEqual(read.options.tools, ['read', 'grep', 'glob', 'ls']);
  assert.deepEqual([...WRITE_TOOLS], [...READ_TOOLS, 'edit']);
  assert.equal(read.options.local.reportedWorkspacePath, MOUNT);
  for (const kind of ['shell', 'delete', 'read', 'mcp', 'other']) {
    assert.equal((await read.options.local.onToolApproval({ kind })).kind, 'rejected', kind);
  }
});

test('reads stay in the folder', async () => {
  passed(await withTools({ read_only: true }, async (t) => {
    assert.ok(await ok(t.Read, { path: 'a.txt' }));
    for (const path of ['../outside/private.txt', '/outside/private.txt', join(outside, 'private.txt'), '/project/../outside/private.txt', '/C:/Windows/win.ini', '//server/share/x', '..\\outside\\private.txt']) {
      assert.ok(!await ok(t.Read, { path }), path);
      for (const call of [t.Grep.execute({ pattern: 'FAKE', path }), t.LS.execute({ path }), t.Glob.execute({ glob_pattern: '**/*', target_directory: path })]) {
        assert.ok(!JSON.stringify(await call.catch(() => '')).includes(SECRET), path);
      }
    }
    assert.ok(!JSON.stringify(await t.Grep.execute({ pattern: 'FAKE' })).includes(SECRET));
  }));
});

test('a link, a key or an .env added after the start stays out of reach', async () => {
  const late = [join(root, '.env'), join(root, 'key.pem'), join(root, 'x.key'), join(root, 'link'), join(root, 'hard.txt')];
  const run = await withTools({ allowed_paths: ['.'] }, async (t) => {
    put(late[0], SECRET); put(late[1], SECRET); put(join(late[2], 'x.txt'), SECRET);
    symlinkSync(outside, late[3], 'junction'); linkSync(join(outside, 'private.txt'), late[4]);
    for (const path of ['.env', '.ENV', '.env.', '.env::$DATA', 'key.pem', 'x.key/x.txt', 'X.KEY/x.txt', 'XKEY~1/x.txt', 'link/private.txt']) {
      assert.ok(!await ok(t.Read, { path }), path);
      assert.ok(!await ok(t.Write, { path, contents: 'x' }), path);
    }
    assert.ok(!await ok(t.Write, { path: 'hard.txt', contents: 'x' }));
    const listed = JSON.stringify([await t.LS.execute({ path: '.' }), await t.Glob.execute({ glob_pattern: '**/*' })]);
    assert.ok(listed.includes('a.txt') && !/x\.key|\.env|key\.pem|private/i.test(listed));
  });
  for (const path of late) rmSync(path, { recursive: true, force: true });
  passed(run);
  assert.equal(readFileSync(join(outside, 'private.txt'), 'utf8'), SECRET);
});

test('a folder that already holds keys is refused before the start', async () => {
  for (const name of ['.env', 'x.key']) {
    put(join(root, name, 'x'), SECRET);
    const { reply } = await withTools({ read_only: true }, async () => assert.fail('must not start'));
    rmSync(join(root, name), { recursive: true });
    assert.ok(reply.isError && /protected item/.test(reply.content[0].text), name);
  }
});

test('read-only writes nothing', async () => {
  const run = await withTools({ read_only: true }, async (t) => {
    assert.ok(!await ok(t.Write, { path: 'a.txt', contents: 'x' }));
    assert.ok(!await ok(t.Write, { path: 'new.txt', contents: 'x' }));
    assert.ok(!await ok(t.StrReplace, { path: 'a.txt', old_string: 'hello', new_string: 'x' }));
    assert.ok(!await ok(t.Delete, { path: 'a.txt' }));
  });
  passed(run);
  assert.deepEqual(run.view.approved_writes, []);
  assert.ok(!existsSync(join(root, 'new.txt')));
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'hello\r\nsecond');
});

test('writes stay in allowed_paths and keep the original', async () => {
  const run = await withTools({ allowed_paths: ['src', 'new/x.txt'] }, async (t) => {
    assert.ok(await ok(t.StrReplace, { path: 'src/b.js', old_string: 'x = 1', new_string: 'x = 2' }));
    assert.ok(await ok(t.Write, { path: 'src/b.js', contents: 'const x = 3;\n' }));
    assert.ok(await ok(t.Write, { path: 'new/x.txt', contents: 'ok' }));
    for (const path of ['a.txt', 'forbidden.txt', 'src-other/c.js', 'new/y.txt', 'src/../a.txt', '../outside/private.txt', join(root, 'a.txt'), join(outside, 'new.txt'), 'src/.git/config', 'src/.cursor/hooks.json', 'src/.claude/x', 'src/.env']) {
      assert.ok(!await ok(t.Write, { path, contents: 'x' }), path);
    }
    assert.ok(!await ok(t.Delete, { path: 'src/b.js' }));
  });
  passed(run);
  assert.equal(readFileSync(join(root, 'src', 'b.js'), 'utf8'), 'const x = 3;\n');
  assert.equal(readFileSync(join(dirname(state), 'backups', run.view.task_id, 'src', 'b.js'), 'utf8'), 'const x = 1;\n');
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'hello\r\nsecond');
  assert.ok(!existsSync(join(root, 'forbidden.txt')) && !existsSync(join(outside, 'new.txt')));
  assert.equal(run.view.approved_writes.length, 2);
  assert.ok(run.view.refused.length > 0);
});

test('allowed_paths is required to write', async () => {
  const { reply } = await withTools({}, async () => assert.fail('must not start'));
  assert.ok(reply.isError && /allowed_paths is required/.test(reply.content[0].text));
});

test('a continued session gets the barrier again', async () => {
  const first = await withTools({ read_only: true, session_mode: 'create' }, async () => {});
  passed(first);
  const second = await withTools({ read_only: true, session_mode: 'continue', session_id: first.view.session_id }, async (t) => {
    assert.ok(!await ok(t.Read, { path: '../outside/private.txt' }));
  });
  passed(second);
  assert.ok(second.options.local.fs);
});
