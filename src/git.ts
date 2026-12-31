import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

export interface RefInfo {
  type: 'branch' | 'remote' | 'tag';
  name: string;
}

export interface CoAuthor {
  name: string;
  email: string;
}

export interface CommitInfo {
  hash: string;
  parents: string[];
  author: string;
  email: string;
  date: number;
  subject: string;
  body: string;
  coAuthors: CoAuthor[];
  refs: RefInfo[];
}

export interface FileChange {
  path: string;
  oldPath?: string;
  status: string;
  added: number;
  removed: number;
  binary: boolean;
}

const GLOBAL_ARGS = ['-c', 'core.quotepath=off', '-c', 'log.showSignature=false'];
const gitEnv = () => ({ ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' });

/** Runs git to completion. `input`, if given, is written to its stdin. */
export function runGit(gitPath: string, cwd: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      gitPath,
      [...GLOBAL_ARGS, ...args],
      { cwd, maxBuffer: 256 * 1024 * 1024, env: gitEnv() },
      (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message).trim()));
        else resolve(stdout);
      }
    );
    if (input !== undefined) {
      // Git may exit before reading everything; the exit code above is what matters.
      child.stdin?.on('error', () => {});
      child.stdin?.end(input);
    }
  });
}

export interface RefSnapshot {
  /** Changes whenever any ref, or the checked-out branch or commit, changes. */
  raw: string;
  byCommit: Map<string, RefInfo[]>;
  branches: string[];
  tips: Map<string, string>;
  /** `name` is undefined when detached; `commit` is undefined before the first commit. */
  head: { name?: string; commit?: string };
  /** The branch origin/HEAD points at. */
  remoteHead?: string;
  /** Graphite's per-branch metadata blobs, by branch name. */
  graphite: Map<string, string>;
}

const GRAPHITE_REFS = 'refs/branch-metadata/';

export async function readRefs(gitPath: string, cwd: string): Promise<RefSnapshot> {
  let raw = await runGit(gitPath, cwd, [
    'for-each-ref',
    '--format=%(refname)%1f%(objectname)%1f%(*objectname)%1f%(HEAD)%1f%(symref)',
    'refs/heads',
    'refs/remotes',
    'refs/tags',
    GRAPHITE_REFS,
  ]);
  const head: RefSnapshot['head'] = {};
  const graphite = new Map<string, string>();
  let remoteHead: string | undefined;
  const byCommit = new Map<string, RefInfo[]>();
  const branches: string[] = [];
  const tips = new Map<string, string>();
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const [ref, obj, peeled, current, symref] = line.split('\x1f');
    const target = peeled || obj;
    let info: RefInfo | undefined;
    if (ref.startsWith('refs/heads/')) {
      info = { type: 'branch', name: ref.slice(11) };
      branches.push(info.name);
      tips.set(info.name, target);
      if (current === '*') Object.assign(head, { name: info.name, commit: target });
    } else if (ref.startsWith(GRAPHITE_REFS)) {
      graphite.set(ref.slice(GRAPHITE_REFS.length), obj);
    } else if (ref.startsWith('refs/remotes/')) {
      const name = ref.slice(13);
      if (name.endsWith('/HEAD')) {
        if (name === 'origin/HEAD') remoteHead = symref.replace('refs/remotes/origin/', '') || undefined;
        continue;
      }
      info = { type: 'remote', name };
    } else if (ref.startsWith('refs/tags/')) {
      info = { type: 'tag', name: ref.slice(10) };
    }
    if (!info) continue;
    const list = byCommit.get(target) ?? [];
    list.push(info);
    byCommit.set(target, list);
  }
  if (!head.commit) {
    try {
      head.commit = (await runGit(gitPath, cwd, ['rev-parse', '-q', '--verify', 'HEAD'])).trim();
      raw += `HEAD ${head.commit}`;
    } catch {}
  }
  return { raw, byCommit, branches, tips, head, remoteHead, graphite };
}

const CO_AUTHOR_RE = /^co-authored-by:\s*(.+?)\s*<([^>]*)>\s*$/gim;

const LOG_FORMAT = '--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1f%b%x1e';

function parseRecord(rec: string, refs: Map<string, RefInfo[]>): CommitInfo | undefined {
  rec = rec.replace(/^\n+/, '');
  if (!rec) return undefined;
  const [hash, parents, author, email, at, subject, body = ''] = rec.split('\x1f');
  const coAuthors: CoAuthor[] = [];
  for (const m of body.matchAll(CO_AUTHOR_RE)) coAuthors.push({ name: m[1], email: m[2] });
  return {
    hash,
    parents: parents ? parents.split(' ') : [],
    author,
    email,
    date: Number(at),
    subject,
    body: body.trim(),
    coAuthors,
    refs: refs.get(hash) ?? [],
  };
}

export async function readLog(
  gitPath: string,
  cwd: string,
  revArgs: string[],
  limit: number,
  refs: Map<string, RefInfo[]>
): Promise<CommitInfo[]> {
  // Not --date-order: without a commit-graph file it walks the whole history before printing anything.
  const out = await runGit(gitPath, cwd, ['log', `--max-count=${limit}`, LOG_FORMAT, ...revArgs, '--']);
  const commits: CommitInfo[] = [];
  for (const rec of out.split('\x1e')) {
    const c = parseRecord(rec, refs);
    if (c) commits.push(c);
  }
  return childrenFirst(commits);
}

/** Git's default order can put a parent above its child when clocks disagree; the graph needs children first. */
export function childrenFirst<T extends Pick<CommitInfo, 'hash' | 'parents'>>(commits: T[]): T[] {
  const index = new Map(commits.map((c, i) => [c.hash, i]));
  const waiting = new Array<number>(commits.length).fill(0);
  let ordered = true;
  commits.forEach((c, i) => {
    for (const p of c.parents) {
      const k = index.get(p);
      if (k === undefined) continue;
      waiting[k]++;
      if (k < i) ordered = false;
    }
  });
  if (ordered) return commits;

  const out: T[] = [];
  let reached = 0;
  const emit = (start: number) => {
    const stack = [start];
    while (stack.length) {
      const i = stack.pop()!;
      out.push(commits[i]);
      waiting[i] = -1;
      for (const p of commits[i].parents) {
        const k = index.get(p);
        // A parent that was already passed over goes right below its last child.
        if (k !== undefined && --waiting[k] === 0 && k < reached) stack.push(k);
      }
    }
  };
  for (; reached < commits.length; reached++) if (waiting[reached] === 0) emit(reached);
  return out;
}

export interface SearchQuery {
  /** Lower-cased words that must all appear in the message, author or SHA. */
  text: string[];
  author: string[];
  file: string[];
}

/** Splits `fix upload author:mia file:"src/my dir"` into its parts. */
export function parseSearch(input: string): SearchQuery {
  const q: SearchQuery = { text: [], author: [], file: [] };
  for (const m of input.matchAll(/(?:(author|file|path):)?(?:"([^"]*)"?|(\S+))/gi)) {
    const word = (m[2] ?? m[3] ?? '').trim();
    if (!word || /^(author|file|path):$/i.test(word)) continue;
    const field = m[1]?.toLowerCase();
    if (field === 'author') q.author.push(word.toLowerCase());
    else if (field) q.file.push(word);
    else q.text.push(word.toLowerCase());
  }
  return q;
}

const looksLikePath = (word: string) => /[\w)\]]\/|\/[\w([]|\w\.[a-z]\w{0,5}$/i.test(word);

export interface SearchResult {
  commits: CommitInfo[];
  /** There are more matches than `limit`. */
  truncated: boolean;
}

/**
 * Searches the whole history of `revArgs`, stopping as soon as `limit` commits match. A word that
 * looks like a path matches changed files as well as messages. Abort `signal` to stop git early.
 */
export async function searchLog(
  gitPath: string,
  cwd: string,
  revArgs: string[],
  query: SearchQuery,
  limit: number,
  refs: Map<string, RefInfo[]>,
  signal?: AbortSignal,
  onProgress?: (commits: CommitInfo[]) => void
): Promise<SearchResult> {
  const found = new Map<string, CommitInfo>();
  const result = () => [...found.values()].sort((a, b) => b.date - a.date);
  const add = (c: CommitInfo) => {
    found.set(c.hash, c);
    onProgress?.(result());
  };
  const runs = [streamMatches(gitPath, cwd, revArgs, query, limit + 1, refs, signal, add)];

  const paths = query.text.filter(looksLikePath);
  if (paths.length) {
    const byFile = { ...query, text: query.text.filter((w) => !paths.includes(w)), file: [...query.file, ...paths] };
    runs.push(streamMatches(gitPath, cwd, revArgs, byFile, limit + 1, refs, signal, add));
  }
  // A SHA may belong to a commit outside the history being searched.
  if (query.text.length === 1 && !query.author.length && !query.file.length && /^[0-9a-f]{4,40}$/.test(query.text[0])) {
    runs.push(
      runGit(gitPath, cwd, ['log', '-1', LOG_FORMAT, `${query.text[0]}^{commit}`, '--']).then(
        (out) => {
          const c = parseRecord(out.split('\x1e')[0], refs);
          if (c) add(c);
        },
        () => {}
      )
    );
  }
  await Promise.all(runs);
  const commits = result();
  return { commits: commits.slice(0, limit), truncated: commits.length > limit };
}

function streamMatches(
  gitPath: string,
  cwd: string,
  revArgs: string[],
  query: SearchQuery,
  limit: number,
  refs: Map<string, RefInfo[]>,
  signal: AbortSignal | undefined,
  onMatch: (c: CommitInfo) => void
): Promise<void> {
  const matches = (c: CommitInfo) => {
    const author = `${c.author} ${c.email} ${c.coAuthors.map((a) => `${a.name} ${a.email}`).join(' ')}`.toLowerCase();
    if (!query.author.every((w) => author.includes(w))) return false;
    if (!query.text.length) return true;
    const text = `${c.subject}\n${c.body}`.toLowerCase();
    return query.text.every((w) => text.includes(w) || author.includes(w) || (w.length >= 4 && c.hash.startsWith(w)));
  };
  // `*` and `?` work as wildcards; brackets are common in file names (`[id].tsx`), so they're literal.
  // They can't be escaped with a backslash, which git turns into a slash on Windows.
  const pathspecs = query.file.map((f) => `:(icase)*${f.replaceAll('[', '[[]')}*`);

  return new Promise((resolve, reject) => {
    if (signal?.aborted) return resolve();
    const child = spawn(gitPath, [...GLOBAL_ARGS, 'log', LOG_FORMAT, ...revArgs, '--', ...pathspecs], {
      cwd,
      env: gitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let buffer = '';
    let stderr = '';
    let count = 0;
    let stopped = false;
    // Kill manually instead of passing `signal` to `spawn`, which emits `AbortError` before the process exits.
    const onAbort = () => {
      stopped = true;
      child.kill();
    };
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    child.stdout.on('data', (chunk: string) => {
      if (stopped) return;
      const records = (buffer + chunk).split('\x1e');
      buffer = records.pop()!;
      for (const rec of records) {
        const c = parseRecord(rec, refs);
        if (!c || !matches(c)) continue;
        onMatch(c);
        if (++count >= limit) {
          stopped = true;
          child.kill();
          break;
        }
      }
    });
    child.on('error', (err) => {
      cleanup();
      if (signal?.aborted) resolve();
      else reject(err);
    });
    child.on('close', (code) => {
      cleanup();
      if (code && !stopped && !signal?.aborted) reject(new Error(stderr.trim() || `git log exited with ${code}`));
      else resolve();
    });
  });
}

export async function countCommits(gitPath: string, cwd: string, revArgs: string[]): Promise<number> {
  const out = await runGit(gitPath, cwd, ['rev-list', '--count', ...revArgs, '--']);
  return Number(out.trim()) || 0;
}

/** The commits reachable from `tips` but not from `exclude`, whose commits may since have been pruned. */
export async function listNew(gitPath: string, cwd: string, tips: string[], exclude: string[]): Promise<string[]> {
  const input = [...tips, ...exclude.map((h) => `^${h}`)].map((rev) => `${rev}\n`).join('');
  const args = ['rev-list', '--ignore-missing', '--max-count=1000', '--stdin'];
  return (await runGit(gitPath, cwd, args, input)).split('\n').filter(Boolean);
}

let emptyTreeCache: string | undefined;
async function emptyTree(gitPath: string, cwd: string): Promise<string> {
  if (!emptyTreeCache) {
    emptyTreeCache = (await runGit(gitPath, cwd, ['hash-object', '-t', 'tree', '/dev/null'])).trim();
  }
  return emptyTreeCache;
}

export async function readChanges(
  gitPath: string,
  cwd: string,
  hash: string,
  parent: string | undefined
): Promise<{ base: string; files: FileChange[] }> {
  const base = parent ?? (await emptyTree(gitPath, cwd));
  const [numstat, nameStatus] = await Promise.all([
    runGit(gitPath, cwd, ['diff', '-z', '-M', '--numstat', base, hash]),
    runGit(gitPath, cwd, ['diff', '-z', '-M', '--name-status', base, hash]),
  ]);

  const files = new Map<string, FileChange>();
  const ns = nameStatus.split('\0');
  for (let i = 0; i < ns.length; ) {
    const status = ns[i++];
    if (!status) continue;
    const letter = status[0];
    if (letter === 'R' || letter === 'C') {
      const oldPath = ns[i++];
      const path = ns[i++];
      files.set(path, { path, oldPath, status: letter, added: 0, removed: 0, binary: false });
    } else {
      const path = ns[i++];
      files.set(path, { path, status: letter, added: 0, removed: 0, binary: false });
    }
  }

  const nt = numstat.split('\0');
  for (let i = 0; i < nt.length; ) {
    const head = nt[i++];
    if (!head) continue;
    const [a, d, p] = head.split('\t');
    let path = p;
    if (p === '') {
      i++;
      path = nt[i++];
    }
    const f = files.get(path);
    if (!f) continue;
    if (a === '-') f.binary = true;
    else {
      f.added = Number(a) || 0;
      f.removed = Number(d) || 0;
    }
  }
  return { base, files: [...files.values()] };
}

export function avatarUrl(email: string): string {
  const e = email.trim().toLowerCase();
  let m = /^(\d+)\+[^@]+@users\.noreply\.github\.com$/.exec(e);
  if (m) return `https://avatars.githubusercontent.com/u/${m[1]}?s=80&v=4`;
  m = /^([^@+]+)@users\.noreply\.github\.com$/.exec(e);
  if (m) return `https://github.com/${encodeURIComponent(m[1])}.png?size=80`;
  const md5 = createHash('md5').update(e).digest('hex');
  return `https://www.gravatar.com/avatar/${md5}?s=80&d=404`;
}

export interface RemoteInfo {
  kind: 'github' | 'gitlab' | 'other';
  host: string;
  owner: string;
  repo: string;
  web: string;
  prUrl?: string;
}

export async function readRemote(gitPath: string, cwd: string): Promise<RemoteInfo | undefined> {
  try {
    const names = (await runGit(gitPath, cwd, ['remote'])).split('\n').filter(Boolean);
    if (!names.length) return undefined;
    const name = names.includes('origin') ? 'origin' : names[0];
    const url = (await runGit(gitPath, cwd, ['remote', 'get-url', name])).trim();
    const m =
      /^(?:[\w.+-]+@)?([^:/\s]+):(?!\/)([^\s]+?)(?:\.git)?\/?$/.exec(url) ||
      /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([^\s]+?)(?:\.git)?\/?$/.exec(url);
    if (!m) return undefined;
    const host = m[1].toLowerCase();
    const path = m[2];
    const parts = path.split('/');
    if (parts.length < 2) return undefined;
    const web = `https://${host}/${path}`;
    const kind =
      host === 'github.com' || host.includes('github') ? 'github' : host.includes('gitlab') ? 'gitlab' : 'other';
    const prUrl = kind === 'github' ? `${web}/pull/{n}` : kind === 'gitlab' ? `${web}/-/merge_requests/{n}` : undefined;
    return { kind, host, owner: parts.slice(0, -1).join('/'), repo: parts[parts.length - 1], web, prUrl };
  } catch {
    return undefined;
  }
}
