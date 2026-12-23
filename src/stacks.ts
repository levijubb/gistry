import type { PrChecks, ReviewState } from './checks';
import { type RefSnapshot, runGit } from './git';

export type PrState = 'open' | 'draft' | 'merged' | 'closed';

export interface PrInfo {
  number: number;
  title?: string;
  state?: PrState;
  url?: string;
  base?: string;
  /** CI status and review decision of an open PR, when connected to GitHub. */
  checks?: PrChecks;
  review?: ReviewState;
}

export interface StackBranch {
  name: string;
  tip: string;
  parent: string;
  depth: number;
  commits: string[];
  needsRestack: boolean;
  source: 'graphite' | 'pr' | 'history';
  pr?: PrInfo;
}

export interface Stack {
  trunk: string;
  branches: StackBranch[];
}

export interface StackResult {
  trunk: string;
  stacks: Stack[];
  prs: Record<string, PrInfo>;
}

const MAX_BRANCHES = 80;
const MAX_SEGMENT = 300;

export function detectTrunk(refs: RefSnapshot): string | undefined {
  const { branches, remoteHead, head } = refs;
  if (remoteHead && branches.includes(remoteHead)) return remoteHead;
  for (const b of ['main', 'master', 'trunk', 'develop', 'dev']) if (branches.includes(b)) return b;
  return head.name ?? branches[0];
}

interface GraphiteMeta {
  parent?: string;
  pr?: PrInfo;
}

async function readGraphite(gitPath: string, cwd: string, refs: RefSnapshot): Promise<Map<string, GraphiteMeta>> {
  const out = new Map<string, GraphiteMeta>();
  // Graphite keeps metadata for deleted branches; only the live ones matter.
  const names = [...refs.graphite.keys()].filter((b) => refs.tips.has(b));
  if (!names.length) return out;
  let blobs: string;
  try {
    const oids = names.map((b) => refs.graphite.get(b)).join('\n');
    blobs = await runGit(gitPath, cwd, ['cat-file', '--batch=%(objectname) %(objectsize)'], `${oids}\n`);
  } catch {
    return out;
  }

  const data = Buffer.from(blobs);
  let at = 0;
  for (const name of names) {
    const eol = data.indexOf(10, at);
    if (eol < 0) break;
    const size = Number(data.toString('utf8', at, eol).split(' ')[1]);
    at = eol + 1;
    if (!Number.isInteger(size)) continue; // "<oid> missing"
    const blob = data.toString('utf8', at, at + size);
    at += size + 1;
    try {
      const json = JSON.parse(blob);
      const meta: GraphiteMeta = {};
      if (typeof json.parentBranchName === 'string') meta.parent = json.parentBranchName;
      const p = json.prInfo;
      if (p && typeof p.number === 'number') {
        const st = String(p.state ?? '').toUpperCase();
        meta.pr = {
          number: p.number,
          title: typeof p.title === 'string' ? p.title : undefined,
          url: typeof p.url === 'string' ? p.url : undefined,
          base: typeof p.base === 'string' ? p.base : undefined,
          state:
            st === 'MERGED'
              ? 'merged'
              : st === 'CLOSED'
                ? 'closed'
                : p.isDraft
                  ? 'draft'
                  : st === 'OPEN'
                    ? 'open'
                    : undefined,
        };
      }
      out.set(name, meta);
    } catch {}
  }
  return out;
}

/** Every commit on a local branch but not on trunk, with its parents. One git process however many branches there are. */
async function readUnmerged(gitPath: string, cwd: string, trunk: string): Promise<Map<string, string[]>> {
  const dag = new Map<string, string[]>();
  try {
    const out = await runGit(gitPath, cwd, ['rev-list', '--parents', '--branches', `^refs/heads/${trunk}`, '--']);
    for (const line of out.split('\n')) {
      if (!line) continue;
      const [hash, ...parents] = line.split(' ');
      dag.set(hash, parents);
    }
  } catch {}
  return dag;
}

export async function computeStacks(
  gitPath: string,
  cwd: string,
  refs: RefSnapshot,
  trunk: string,
  prs: Map<string, PrInfo>
): Promise<StackResult> {
  const { tips } = refs;
  const [graphite, dag] = await Promise.all([readGraphite(gitPath, cwd, refs), readUnmerged(gitPath, cwd, trunk)]);

  const candidates = [...tips.keys()].filter((b) => b !== trunk && dag.has(tips.get(b)!)).slice(0, MAX_BRANCHES);
  const candSet = new Set(candidates);

  /** The unmerged commits reachable from a branch, including its tip. */
  const reachCache = new Map<string, Set<string>>();
  const reach = (branch: string): Set<string> => {
    let seen = reachCache.get(branch);
    if (seen) return seen;
    seen = new Set();
    const queue = [tips.get(branch)!];
    while (queue.length) {
      const h = queue.pop()!;
      if (seen.has(h) || !dag.has(h)) continue;
      seen.add(h);
      queue.push(...dag.get(h)!);
    }
    reachCache.set(branch, seen);
    return seen;
  };
  /** First-parent commits of a branch that `exclude` doesn't have (or trunk, which `dag` already leaves out). */
  const ownCommits = (branch: string, exclude: string): string[] => {
    const skip = exclude === trunk ? undefined : reach(exclude);
    const out: string[] = [];
    let h: string | undefined = tips.get(branch);
    while (h && dag.has(h) && !skip?.has(h) && out.length < MAX_SEGMENT) {
      out.push(h);
      h = dag.get(h)![0];
    }
    return out;
  };

  const tipOwners = new Map<string, string[]>();
  for (const b of candidates) {
    const t = tips.get(b)!;
    tipOwners.set(t, [...(tipOwners.get(t) ?? []), b]);
  }

  const parents = new Map<string, { parent: string; source: StackBranch['source'] }>();
  for (const b of candidates) {
    const pr = prs.get(b);
    const declared =
      graphite.get(b)?.parent ?? (pr && (pr.state === 'open' || pr.state === 'draft') ? pr.base : undefined);
    if (declared && declared !== b && (declared === trunk || candSet.has(declared))) {
      parents.set(b, { parent: declared, source: graphite.get(b)?.parent ? 'graphite' : 'pr' });
      continue;
    }
    const below = ownCommits(b, trunk)
      .slice(1)
      .find((h) => tipOwners.has(h));
    parents.set(b, { parent: below ? tipOwners.get(below)!.sort()[0] : trunk, source: 'history' });
  }

  for (const b of candidates) {
    const seen = new Set<string>([b]);
    let cur = parents.get(b)?.parent;
    while (cur && cur !== trunk && candSet.has(cur)) {
      if (seen.has(cur)) {
        parents.set(b, { parent: trunk, source: 'history' });
        break;
      }
      seen.add(cur);
      cur = parents.get(cur)?.parent;
    }
  }

  const children = new Map<string, string[]>();
  const roots: string[] = [];
  for (const b of candidates) {
    const p = parents.get(b)!.parent;
    if (p === trunk || !candSet.has(p)) roots.push(b);
    else children.set(p, [...(children.get(p) ?? []), b]);
  }

  const prOf = (b: string): PrInfo | undefined => prs.get(b) ?? graphite.get(b)?.pr;

  const stacks: Stack[] = [];
  for (const root of roots.sort()) {
    const order: { name: string; depth: number }[] = [];
    const walk = (b: string, depth: number) => {
      order.push({ name: b, depth });
      for (const c of (children.get(b) ?? []).sort()) walk(c, depth + 1);
    };
    walk(root, 0);
    if (order.length < 2) continue;

    const branches = order.map(({ name, depth }): StackBranch => {
      const { parent, source } = parents.get(name)!;
      const p = candSet.has(parent) ? parent : trunk;
      const tip = tips.get(name)!;
      const needsRestack = p !== trunk && !reach(name).has(tips.get(p)!);
      return { name, tip, parent: p, depth, commits: ownCommits(name, p), needsRestack, source, pr: prOf(name) };
    });
    const seen = new Map<string, number>();
    for (const b of branches) for (const h of b.commits) seen.set(h, (seen.get(h) ?? 0) + 1);
    for (const b of branches) b.commits = b.commits.filter((h) => seen.get(h) === 1);
    stacks.push({ trunk, branches });
  }

  const prRecord: Record<string, PrInfo> = {};
  for (const b of new Set([...candidates, ...prs.keys()])) {
    const p = prOf(b);
    if (p) prRecord[b] = p;
  }
  return { trunk, stacks, prs: prRecord };
}
