export type ReviewState = 'approved' | 'changes' | 'required';

export interface PrChecks {
  state: 'passing' | 'failing' | 'pending';
  total: number;
  pending: number;
  failing: { name: string; url?: string }[];
}

export interface PrStatus {
  checks?: PrChecks;
  review?: ReviewState;
}

const PR_FIELDS = `
  reviewDecision
  commits(last: 1) { nodes { commit { statusCheckRollup {
    state
    contexts(first: 100) { totalCount nodes {
      __typename
      ... on CheckRun { name status conclusion detailsUrl }
      ... on StatusContext { context state targetUrl }
    } }
  } } } }`;

/** One GraphQL query for the status of several PRs, each under a `pr<number>` alias. */
export function statusQuery(numbers: number[]): string {
  const prs = numbers.map((n) => `pr${n}: pullRequest(number: ${n}) {${PR_FIELDS}}`).join('\n');
  return `query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { ${prs} } }`;
}

const REVIEW: Record<string, ReviewState> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes',
  REVIEW_REQUIRED: 'required',
};
const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);

/** Reads the `repository` object returned for {@link statusQuery}. */
export function parseStatuses(repository: any): Map<number, PrStatus> {
  const out = new Map<number, PrStatus>();
  for (const [alias, pr] of Object.entries<any>(repository ?? {})) {
    if (pr) out.set(Number(alias.slice(2)), { checks: parseChecks(pr), review: REVIEW[pr.reviewDecision] });
  }
  return out;
}

function parseChecks(pr: any): PrChecks | undefined {
  const rollup = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup;
  if (!rollup) return undefined;
  const failing: PrChecks['failing'] = [];
  let pending = 0;
  for (const c of rollup.contexts?.nodes ?? []) {
    if (!c) continue;
    const isRun = c.__typename === 'CheckRun';
    if (isRun ? c.status !== 'COMPLETED' : c.state === 'PENDING' || c.state === 'EXPECTED') pending++;
    else if (FAILED.has(isRun ? c.conclusion : c.state)) {
      failing.push({ name: isRun ? c.name : c.context, url: (isRun ? c.detailsUrl : c.targetUrl) ?? undefined });
    }
  }
  const state =
    rollup.state === 'SUCCESS'
      ? 'passing'
      : rollup.state === 'FAILURE' || rollup.state === 'ERROR'
        ? 'failing'
        : 'pending';
  return { state, total: rollup.contexts?.totalCount ?? 0, pending, failing };
}
