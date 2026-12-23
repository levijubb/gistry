import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { childrenFirst, listNew, parseSearch, readLog, readRefs, searchLog } from '../../git';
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

describe('listNew', () => {
  test('lists commits since a tip, even if another tip was pruned', async () => {
    const seen = repo.commit('seen');
    const fresh = [repo.commit('one'), repo.commit('two')].reverse();
    const gone = 'deadbeef'.repeat(5);
    assert.deepEqual(await listNew('git', repo.dir, [fresh[0]], [seen, gone]), fresh);
  });
});

describe('parseSearch', () => {
  test('separates fields, quotes and plain words', () => {
    assert.deepEqual(parseSearch('Fix author:"Mia Chen" upload file:src/Api.ts "two words"'), {
      text: ['fix', 'upload', 'two words'],
      author: ['mia chen'],
      file: ['src/Api.ts'],
    });
  });

  test('ignores a field that has no value yet', () => {
    assert.deepEqual(parseSearch('fix author:'), { text: ['fix'], author: [], file: [] });
  });
});

describe('searchLog', () => {
  const search = async (query: string, revs = ['HEAD'], limit = 50) => {
    const { commits, truncated } = await searchLog('git', repo.dir, revs, parseSearch(query), limit, new Map());
    return { found: commits.map((c) => c.subject), truncated };
  };

  beforeEach(() => {
    repo.commit('feat: upload files', { author: 'Mia', file: 'src/upload/index.ts' });
    repo.commit('fix: retry uploads', { author: 'Sam', file: 'src/upload/retry.ts' });
    repo.commit('docs: explain retries', { author: 'Mia', file: 'app/[id]/page.tsx' });
  });

  test('matches every word against the message or author', async () => {
    assert.deepEqual((await search('UPLOAD')).found, ['fix: retry uploads', 'feat: upload files']);
    assert.deepEqual((await search('mia upload')).found, ['feat: upload files']);
    assert.deepEqual((await search('author:sam')).found, ['fix: retry uploads']);
    assert.deepEqual((await search('nothing')).found, []);
  });

  test('matches file paths, literally and ignoring case', async () => {
    assert.deepEqual((await search('file:RETRY')).found, ['fix: retry uploads']);
    assert.deepEqual((await search('file:[id]')).found, ['docs: explain retries']);
    assert.deepEqual((await search('author:mia file:upload')).found, ['feat: upload files']);
  });

  test('treats a word that looks like a path as a file too', async () => {
    assert.deepEqual((await search('src/upload')).found, ['fix: retry uploads', 'feat: upload files']);
    assert.deepEqual((await search('page.tsx')).found, ['docs: explain retries']);
  });

  test('finds a SHA, even outside the history being searched', async () => {
    repo.git('checkout', '-q', '-b', 'side');
    const hash = repo.commit('only on side');
    assert.deepEqual((await search(hash.slice(0, 8), ['main'])).found, ['only on side']);
  });

  test('stops at the limit and says so', async () => {
    assert.deepEqual(await search('author:example.com', ['HEAD'], 2), {
      found: ['docs: explain retries', 'fix: retry uploads'],
      truncated: true,
    });
  });

  test('ends quietly when aborted', async () => {
    const abort = new AbortController();
    const run = searchLog('git', repo.dir, ['HEAD'], parseSearch('src/upload'), 5, new Map(), abort.signal);
    abort.abort();
    await run;
  });

  test('reports git errors', async () => {
    await assert.rejects(search('fix', ['no-such-branch']), /no-such-branch/);
  });
});
