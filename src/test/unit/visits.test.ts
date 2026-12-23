import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { type Seen, Visits } from '../../visits';

const MINUTE = 60_000;

describe('Visits', () => {
  let saved: Seen | undefined;
  let now: number;
  let history: string[];
  let visits: Visits;
  const store = { get: () => saved, set: (s: Seen) => (saved = s) };
  // Branch history is a straight line, so "new" is whatever comes after the last excluded commit.
  const listNew = async (tips: string[], exclude: string[]) => {
    const to = Math.max(...tips.map((t) => history.indexOf(t)));
    const from = Math.max(...exclude.map((t) => history.indexOf(t)));
    return history.slice(from + 1, to + 1);
  };
  const load = (shown = ['main'], tips: Record<string, string> = { main: history.at(-1)! }) =>
    visits.update(new Map(Object.entries(tips)), shown, listNew);
  const fresh = () => [...visits.fresh].sort();

  beforeEach(async () => {
    saved = undefined;
    now = 100 * MINUTE;
    history = ['a', 'b'];
    visits = new Visits(store, () => now);
    visits.enter('view');
    await load();
  });

  test('marks nothing the first time', () => {
    assert.deepEqual(fresh(), []);
    assert.equal(saved?.tips.main, 'b');
  });

  test('marks what arrived while away, and remembers when you last looked', async () => {
    now += MINUTE;
    visits.leave('view');
    const left = now;
    now += 60 * MINUTE;
    history.push('c', 'd');
    await load();
    assert.deepEqual(fresh(), ['c', 'd']);
    assert.equal(visits.since, left);
    assert.equal(saved?.tips.main, 'b', 'not seen until someone looks');
    visits.enter('view');
    await load();
    assert.deepEqual(fresh(), ['c', 'd']);
    assert.equal(saved?.tips.main, 'd');
  });

  test('does the same across restarts', async () => {
    visits.leave('view');
    history.push('c');
    visits = new Visits(store, () => now);
    visits.enter('view');
    await load();
    assert.deepEqual(fresh(), ['c']);
  });

  test('does not mark commits that land while looking', async () => {
    history.push('c');
    await load();
    assert.deepEqual(fresh(), []);
    assert.equal(saved?.tips.main, 'c');
  });

  test('keeps marks through a quick glance away, and clears them after a longer one', async () => {
    visits.leave('view');
    history.push('c');
    visits.enter('view');
    await load();
    visits.leave('view');
    now += MINUTE;
    visits.enter('view');
    await load();
    assert.deepEqual(fresh(), ['c']);
    visits.leave('view');
    now += 10 * MINUTE;
    visits.enter('view');
    await load();
    assert.deepEqual(fresh(), []);
  });

  test('marks another branch’s commits when it is first shown', async () => {
    visits.leave('view');
    history.push('c');
    const tips = { main: 'b', agent: 'c' };
    visits.enter('view');
    await load(['main'], tips);
    assert.deepEqual(fresh(), []);
    await load(['main', 'agent'], tips);
    assert.deepEqual(fresh(), ['c']);
  });

  test('stays in the visit while any view is open', async () => {
    visits.enter('panel');
    visits.leave('view');
    history.push('c');
    await load();
    assert.deepEqual(fresh(), []);
  });

  test('never marks your own commit', async () => {
    visits.leave('view');
    history.push('c', 'd');
    visits.ignore('d');
    visits.enter('view');
    await load();
    assert.deepEqual(fresh(), ['c']);
  });
});
