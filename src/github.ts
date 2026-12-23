import * as vscode from 'vscode';
import { parseStatuses, statusQuery } from './checks';
import type { RemoteInfo } from './git';
import type { PrInfo } from './stacks';

const SCOPES = ['repo'];

export async function githubSession(interactive: boolean): Promise<vscode.AuthenticationSession | undefined> {
  try {
    return await vscode.authentication.getSession(
      'github',
      SCOPES,
      interactive ? { createIfNone: true } : { silent: true }
    );
  } catch {
    return undefined;
  }
}

export interface GitHubPrs {
  connected: boolean;
  prs: Map<string, PrInfo>;
}

const MAX_STATUSES = 40;

/**
 * Reads the repository's PRs, keyed by head branch. Open PRs whose branch is in `branches` also get
 * their CI and review status, which can take GitHub several seconds, so `onListed` is given the PRs
 * as soon as they're known. Throws if a request fails.
 */
export async function fetchGitHubPrs(
  remote: RemoteInfo,
  branches: string[],
  interactive: boolean,
  onListed: (prs: Map<string, PrInfo>) => void
): Promise<GitHubPrs> {
  const prs = new Map<string, PrInfo>();
  if (remote.kind !== 'github' || remote.host !== 'github.com') return { connected: false, prs };
  const session = await githubSession(interactive);
  if (!session) return { connected: false, prs };

  const fullName = `${remote.owner}/${remote.repo}`;
  const request = async (path: string, body?: unknown) => {
    const res = await fetch(`https://api.github.com/${path}`, {
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'gistry-vscode',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (!res.ok) throw new Error(`GitHub API ${res.status}`);
    return (await res.json()) as any;
  };

  const [open, closed] = await Promise.all([
    request(`repos/${fullName}/pulls?state=open&per_page=100`),
    request(`repos/${fullName}/pulls?state=closed&sort=updated&direction=desc&per_page=50`),
  ]);
  for (const p of [...closed, ...open]) {
    if (p?.head?.repo?.full_name && p.head.repo.full_name.toLowerCase() !== fullName.toLowerCase()) continue;
    const branch = p?.head?.ref;
    if (typeof branch !== 'string') continue;
    prs.set(branch, {
      number: p.number,
      title: p.title,
      url: p.html_url,
      base: p.base?.ref,
      state: p.state === 'open' ? (p.draft ? 'draft' : 'open') : p.merged_at ? 'merged' : 'closed',
    });
  }

  const local = new Set(branches);
  const live = [...prs]
    .filter(([branch, pr]) => local.has(branch) && (pr.state === 'open' || pr.state === 'draft'))
    .map(([, pr]) => pr)
    .slice(0, MAX_STATUSES);
  if (live.length) {
    onListed(new Map([...prs].map(([branch, pr]) => [branch, { ...pr }])));
    const { data } = await request('graphql', {
      query: statusQuery(live.map((pr) => pr.number)),
      variables: { owner: remote.owner, repo: remote.repo },
    });
    const statuses = parseStatuses(data?.repository);
    for (const pr of live) Object.assign(pr, statuses.get(pr.number));
  }
  return { connected: true, prs };
}
