// The only files a Cursor agent can reach. The SDK does not ask for approval before ordinary reads and
// writes (checked on 2027-01-02), so its file tools run on this tree instead of the host disk.
// No Cursor hook runs on this tree: every check is here. Anything not foreseen is refused.
import { randomUUID } from 'node:crypto';
import { constants, existsSync, lstatSync, promises as fs, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative } from 'node:path';

export const MOUNT = '/project';
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 20000;
const RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

/** Splits a tree path into plain names, or returns null when a name could mean something else on Windows. */
export function plainNames(path) {
  const names = String(path).split('/').filter(Boolean);
  const bad = name => name === '.' || name === '..' || /[\\:*?"<>|\u0000-\u001f]/.test(name)
    || /[. ]$/.test(name) || /~\d/.test(name) || RESERVED.test(name);
  return names.some(bad) ? null : names;
}

/**
 * @param sdk       the loaded @cursor/sdk module (for its error classes)
 * @param root      real path of the workspace
 * @param hidden    name => true when the agent must not see it
 * @param approve   async host path => { kind: 'approved' | 'rejected', reason }
 * @param backupDir where the original of each changed file is kept
 * @param onRefused called with { kind, path, reason } for a refused read or delete
 */
export function createProjectFiles({ sdk, root, hidden, approve, backupDir, onRefused = () => {} }) {
  const saved = new Set();
  const isHidden = name => name.toLowerCase() === '.git' || hidden(name);

  // Host path of a tree path. null when it is hidden, goes through a link, or ends up outside.
  function locate(path) {
    const names = plainNames(path);
    if (!names || names.some(isHidden)) return null;
    const full = join(root, ...names);
    let current = root;
    for (const name of names) {
      current = join(current, name);
      let stat;
      try { stat = lstatSync(current, { throwIfNoEntry: false }); } catch { return null; }
      if (!stat) break;
      if (stat.isSymbolicLink()) return null;
    }
    let parent = full;
    while (!existsSync(parent)) parent = dirname(parent);
    const rel = relative(root, realpathSync.native(parent));
    if (isAbsolute(rel) || rel.split(/[\\/]/).some(part => part === '..' || (part && isHidden(part)))) return null;
    return { names, full };
  }

  async function* walk(names, depth, counter) {
    let entries;
    try { entries = await fs.readdir(join(root, ...names), { withFileTypes: true }); } catch { return; }
    const cut = depth !== undefined && depth <= 1;
    const rows = entries
      .filter(entry => (entry.isFile() || entry.isDirectory()) && !isHidden(entry.name) && plainNames(entry.name))
      .map(entry => ({ entry, key: entry.isDirectory() && !cut ? `${entry.name}/` : entry.name }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const { entry } of rows) {
      if (++counter.seen > MAX_FILES) return;
      const next = [...names, entry.name];
      if (entry.isFile()) yield { path: `/${next.join('/')}`, kind: 'file' };
      else if (cut) yield { path: `/${next.join('/')}`, kind: 'directory' };
      else yield* walk(next, depth === undefined ? undefined : depth - 1, counter);
    }
  }

  const matches = (subject, pattern) => { try { return posix.matchesGlob(subject, pattern); } catch { return false; } };
  const under = names => (names.length ? `/${names.join('/')}/` : '/');

  const files = {
    async *list(prefix = '/', options = {}) {
      const at = locate(prefix);
      if (!at || (options.maxDepth !== undefined && options.maxDepth < 1)) return;
      let count = 0;
      for await (const row of walk(at.names, options.maxDepth, { seen: 0 })) {
        if (options.limit !== undefined && count++ >= options.limit) return;
        yield row;
      }
    },
    async stat(path) {
      const at = locate(path);
      const stat = at && lstatSync(at.full, { throwIfNoEntry: false });
      return { kind: stat?.isDirectory() ? 'directory' : stat?.isFile() ? 'file' : 'missing' };
    },
    async *glob(pattern, dir = '/', options = {}) {
      const at = locate(dir);
      if (!at) return;
      let count = 0;
      for await (const row of files.list(dir)) {
        if (!matches(row.path.slice(under(at.names).length), pattern)) continue;
        if (options.limit !== undefined && count++ >= options.limit) return;
        yield row;
      }
    },
    async read(path) {
      const at = locate(path);
      if (!at) {
        onRefused({ kind: 'read', path, reason: 'This path is protected or outside the folder.' });
        throw new sdk.FileNotFoundError(path);
      }
      const stat = lstatSync(at.full, { throwIfNoEntry: false });
      if (!stat?.isFile()) throw new sdk.FileNotFoundError(path);
      if (stat.size > MAX_BYTES) throw new sdk.FileNotFoundError(path, `file too large (5 MB max): ${path}`);
      const bytes = await fs.readFile(at.full);
      return bytes.includes(0) ? new Uint8Array(bytes) : bytes.toString('utf8');
    },
    async *grep(query) {
      let pattern;
      try { pattern = new RegExp(query.pattern, query.caseInsensitive ? 'i' : ''); }
      catch { throw new sdk.InvalidGrepPatternError(query.pattern); }
      const target = query.path || '/';
      const { kind } = await files.stat(target);
      if (kind === 'missing') return;
      const { names } = locate(target);
      let count = 0;
      for await (const row of kind === 'file' ? [{ path: `/${names.join('/')}` }] : files.list(target)) {
        if (query.glob && !matches(query.glob.includes('/') ? row.path.slice(under(names).length) : posix.basename(row.path), query.glob)) continue;
        if (row.path.includes('/node_modules/')) continue;
        let content;
        try { content = await files.read(row.path); } catch { continue; }
        if (typeof content !== 'string') continue;
        for (const [index, line] of content.split(/\r?\n/).entries()) {
          if (line.length > 5000 || !pattern.test(line)) continue;
          yield { path: row.path, lineNumber: index + 1, line };
          if (query.maxResults !== undefined && ++count >= query.maxResults) return;
        }
      }
    },
    async write(path, contents) {
      const at = locate(path);
      // An unsafe path still goes through approve, so that the refusal is recorded in one place.
      const decision = await approve(at ? at.full : String(path));
      if (!at || decision?.kind !== 'approved') {
        throw new sdk.ReadOnlyMountError(path, `write refused: ${decision?.reason || 'this path is protected.'} (${path})`);
      }
      const bytes = Buffer.from(contents);
      const before = lstatSync(at.full, { throwIfNoEntry: false });
      // A hard link shares its content with a file that may be elsewhere.
      if (bytes.length > MAX_BYTES || (before && (!before.isFile() || before.nlink > 1))) throw new sdk.WriteFailedError(path);
      const key = at.full.toLowerCase();
      if (before && !saved.has(key)) {
        const copy = join(backupDir, ...at.names);
        await fs.mkdir(dirname(copy), { recursive: true });
        await fs.copyFile(at.full, copy, constants.COPYFILE_EXCL);
      }
      saved.add(key);
      await fs.mkdir(dirname(at.full), { recursive: true });
      const temporary = join(dirname(at.full), `.cursor-bridge-${randomUUID()}.tmp`);
      try {
        await fs.writeFile(temporary, bytes, { flag: 'wx' });
        await fs.rename(temporary, at.full);
      } catch {
        await fs.rm(temporary, { force: true });
        throw new sdk.WriteFailedError(path);
      }
    },
    async delete(path) {
      onRefused({ kind: 'delete', path, reason: 'Deleting is never allowed.' });
      throw new sdk.DeleteNotSupportedError(path);
    },
  };
  return files;
}
