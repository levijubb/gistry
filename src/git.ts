import { execFile } from 'node:child_process';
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

export async function countCommits(gitPath: string, cwd: string, revArgs: string[]): Promise<number> {
  const out = await runGit(gitPath, cwd, ['rev-list', '--count', ...revArgs, '--']);
  return Number(out.trim()) || 0;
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
