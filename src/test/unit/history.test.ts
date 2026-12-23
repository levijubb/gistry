import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { childrenFirst, readLog, readRefs } from '../../git';
import { TestRepo } from './repo';

let repo: TestRepo;
beforeEach(() => {
  repo = new TestRepo();
});
afterEach(() => repo.remove());

describe('readRefs', () => {
  test('reports the checked-out branch', async () => {
    const commit = repo.commit('first');
    assert.deepEqual((await readRefs('git', repo.dir)).head, { name: 'main', commit });
  });

  test('reports a detached HEAD, and notices when it moves', async () => {
    const first = repo.commit('first');
    const second = repo.commit('second');
    repo.git('checkout', '-q', '--detach');
    const at = await readRefs('git', repo.dir);
    assert.deepEqual(at.head, { commit: second });
    repo.git('checkout', '-q', first);
    const moved = await readRefs('git', repo.dir);
    assert.deepEqual(moved.head, { commit: first });
    assert.notEqual(moved.raw, at.raw);
  });

  test('has no HEAD commit before the first one', async () => {
    assert.deepEqual((await readRefs('git', repo.dir)).head, {});
  });

  test('changes when another branch at the same commit is checked out', async () => {
    repo.commit('first');
    const before = await readRefs('git', repo.dir);
    repo.git('branch', 'other');
    const branched = await readRefs('git', repo.dir);
    repo.git('checkout', '-q', 'other');
    const switched = await readRefs('git', repo.dir);
    assert.equal(new Set([before.raw, branched.raw, switched.raw]).size, 3);
  });

  test('reads the default branch of origin', async () => {
    repo.commit('first');
    repo.git('update-ref', 'refs/remotes/origin/release/next', 'HEAD');
    repo.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/release/next');
    assert.equal((await readRefs('git', repo.dir)).remoteHead, 'release/next');
  });
});

describe('commit order', () => {
  test('puts children above their parents when the clock went backwards', async () => {
    const old = repo.commit('first', { at: 1_700_000_100 });
    const skewed = repo.commit('second', { at: 1_700_000_900 });
    const tip = repo.commit('third', { at: 1_700_000_200 });
    repo.git('checkout', '-q', '-b', 'side', old);
    const side = repo.commit('side', { at: 1_700_000_500 });
    const log = await readLog('git', repo.dir, ['--branches'], 50, new Map());
    const at = (h: string) => log.findIndex((c) => c.hash === h);
    assert.equal(log.length, 4);
    assert.ok(at(tip) < at(skewed) && at(skewed) < at(old) && at(side) < at(old));
  });

  test('moves a parent that came too early below its last child', () => {
    const c = (hash: string, ...parents: string[]) => ({ hash, parents });
    const order = (list: { hash: string; parents: string[] }[]) => childrenFirst(list).map((x) => x.hash);
    assert.deepEqual(order([c('b', 'a'), c('d', 'b'), c('c', 'b'), c('a')]), ['d', 'c', 'b', 'a']);
    const fine = [c('d', 'b'), c('c', 'b'), c('b', 'a'), c('a')];
    assert.equal(childrenFirst(fine), fine);
  });
});
