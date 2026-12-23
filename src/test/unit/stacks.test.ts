import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { readRefs } from '../../git';
import { computeStacks, detectTrunk, type PrInfo } from '../../stacks';
import { TestRepo } from './repo';

let repo: TestRepo;
beforeEach(() => {
  repo = new TestRepo();
  repo.commit('base');
});
afterEach(() => repo.remove());

const read = async (prs: Record<string, PrInfo> = {}) => {
  const refs = await readRefs('git', repo.dir);
  return computeStacks('git', repo.dir, refs, detectTrunk(refs)!, new Map(Object.entries(prs)));
};

describe('computeStacks', () => {
  test('finds a stack from history, with each branch’s own commits', async () => {
    repo.git('checkout', '-q', '-b', 'one');
    const a = repo.commit('a');
    const b = repo.commit('b');
    repo.git('checkout', '-q', '-b', 'two');
    const c = repo.commit('c');
    repo.git('checkout', '-q', 'main');
    repo.commit('main moves on');
    const { trunk, stacks } = await read();
    assert.equal(trunk, 'main');
    assert.equal(stacks.length, 1);
    assert.deepEqual(
      stacks[0].branches.map((x) => [x.name, x.parent, x.depth, x.commits, x.needsRestack, x.source]),
      [
        ['one', 'main', 0, [b, a], false, 'history'],
        ['two', 'one', 1, [c], false, 'history'],
      ]
    );
  });

  test('ignores merged and lone branches', async () => {
    repo.git('branch', 'merged');
    repo.git('checkout', '-q', '-b', 'lone');
    repo.commit('lone');
    assert.deepEqual((await read()).stacks, []);
  });

  test('flags a branch whose PR base was rewritten', async () => {
    repo.git('checkout', '-q', '-b', 'one');
    repo.commit('a');
    repo.git('checkout', '-q', '-b', 'two');
    repo.commit('b');
    repo.git('checkout', '-q', 'one');
    repo.git('commit', '-q', '--amend', '-m', 'a, reworded', '--author', 'Ada <ada@example.com>');
    const [stack] = (await read({ two: { number: 2, state: 'open', base: 'one' } })).stacks;
    assert.deepEqual(
      stack.branches.map((x) => [x.name, x.needsRestack, x.source]),
      [
        ['one', false, 'history'],
        ['two', true, 'pr'],
      ]
    );
  });

  test('reads parents and PRs from Graphite metadata, skipping deleted branches and bad blobs', async () => {
    repo.git('checkout', '-q', '-b', 'one');
    repo.commit('é');
    repo.git('checkout', '-q', '-b', 'two');
    repo.commit('b');
    repo.graphite('gone', { parentBranchName: 'main' });
    repo.graphite('main', 'not metadata');
    repo.graphite('one', { parentBranchName: 'main', prInfo: { number: 1, title: 'Première', state: 'OPEN' } });
    repo.graphite('two', { parentBranchName: 'one', prInfo: { number: 2, state: 'OPEN', isDraft: true } });
    const { stacks, prs } = await read();
    assert.deepEqual(
      stacks[0].branches.map((x) => [x.name, x.source, x.pr?.number, x.pr?.state]),
      [
        ['one', 'graphite', 1, 'open'],
        ['two', 'graphite', 2, 'draft'],
      ]
    );
    assert.equal(prs.one.title, 'Première');
  });

  test('survives branches that claim each other as parent', async () => {
    for (const name of ['one', 'two']) {
      repo.git('checkout', '-q', '-b', name, 'main');
      repo.commit(name);
    }
    repo.graphite('one', { parentBranchName: 'two' });
    repo.graphite('two', { parentBranchName: 'one' });
    assert.equal((await read()).stacks.length, 1);
  });
});
