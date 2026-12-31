import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { inlineJson, readSnapshot, writeSnapshot } from '../../snapshot';

describe('snapshots', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gistry-snapshot-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));

  const snapshot = { version: '1.0.0', signature: 'abc', state: { subject: 'hi' } };

  test('come back for the same repository and version only', async () => {
    const storage = join(dir, 'not', 'created', 'yet');
    await writeSnapshot(storage, '/repo', snapshot);
    assert.deepEqual(readSnapshot(storage, '/repo', '1.0.0'), snapshot);
    assert.equal(readSnapshot(storage, '/other', '1.0.0'), undefined);
    assert.equal(readSnapshot(storage, '/repo', '1.1.0'), undefined);
  });

  test('are ignored when damaged', async () => {
    await writeSnapshot(dir, '/repo', snapshot);
    writeFileSync(join(dir, readdirSync(dir)[0]), '{"version":"1.0');
    assert.equal(readSnapshot(dir, '/repo', '1.0.0'), undefined);
  });

  test('cannot break out of the script element they are embedded in', () => {
    const subject = '</script><script>alert(1)</script><!--';
    const json = inlineJson({ subject });
    assert.doesNotMatch(json, /</);
    assert.equal(JSON.parse(json).subject, subject);
  });
});
