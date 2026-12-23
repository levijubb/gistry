import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseStatuses, statusQuery } from '../../checks';

const pr = (state: string | null, nodes: unknown[] = [], reviewDecision: string | null = null) => ({
  reviewDecision,
  commits: {
    nodes: [{ commit: { statusCheckRollup: state && { state, contexts: { totalCount: nodes.length, nodes } } } }],
  },
});
const run = (name: string, status: string, conclusion: string | null = null) => ({
  __typename: 'CheckRun',
  name,
  status,
  conclusion,
  detailsUrl: `https://ci/${name}`,
});

describe('PR statuses', () => {
  test('asks for each PR by number', () => {
    const query = statusQuery([7, 12]);
    assert.match(query, /pr7: pullRequest\(number: 7\)/);
    assert.match(query, /pr12: pullRequest\(number: 12\)/);
  });

  test('summarises check runs and commit statuses', () => {
    const nodes = [
      run('build', 'COMPLETED', 'SUCCESS'),
      run('lint', 'COMPLETED', 'FAILURE'),
      run('e2e', 'IN_PROGRESS'),
      { __typename: 'StatusContext', context: 'deploy', state: 'ERROR', targetUrl: null },
    ];
    assert.deepEqual(parseStatuses({ pr7: pr('FAILURE', nodes, 'CHANGES_REQUESTED') }).get(7), {
      checks: {
        state: 'failing',
        total: 4,
        pending: 1,
        failing: [
          { name: 'lint', url: 'https://ci/lint' },
          { name: 'deploy', url: undefined },
        ],
      },
      review: 'changes',
    });
  });

  test('copes with PRs that have no checks, no review or could not be read', () => {
    const statuses = parseStatuses({ pr1: pr(null), pr2: null });
    assert.deepEqual(statuses.get(1), { checks: undefined, review: undefined });
    assert.equal(statuses.has(2), false);
    assert.equal(parseStatuses(undefined).size, 0);
  });
});
