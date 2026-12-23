import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The last history shown for a repository, kept on disk so the next window can paint it in its first
 * frame and only then check whether anything changed.
 */
export interface Snapshot<State> {
  /** Extension version that wrote it; the state's shape can change between versions. */
  version: string;
  signature: string;
  state: State;
}

const fileFor = (dir: string, root: string) =>
  join(dir, `history-${createHash('sha1').update(root).digest('hex').slice(0, 16)}.json`);

export function readSnapshot<State>(dir: string, root: string, version: string): Snapshot<State> | undefined {
  try {
    const snapshot = JSON.parse(readFileSync(fileFor(dir, root), 'utf8')) as Snapshot<State>;
    return snapshot.version === version ? snapshot : undefined;
  } catch {
    return undefined;
  }
}

export async function writeSnapshot<State>(dir: string, root: string, snapshot: Snapshot<State>): Promise<void> {
  const file = fileFor(dir, root);
  // Two views can save at once, so each writes its own temporary file.
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  await mkdir(dir, { recursive: true });
  await writeFile(tmp, JSON.stringify(snapshot));
  await rename(tmp, file);
}

/** JSON that's safe inside a <script> element. */
export const inlineJson = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');
