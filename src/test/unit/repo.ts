import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** A throwaway repository whose commits are a minute apart. */
export class TestRepo {
  readonly dir = mkdtempSync(join(tmpdir(), 'gistry-test-'));
  private clock = 1_700_000_000;

  constructor() {
    this.git('init', '-q', '-b', 'main');
  }

  git(...args: string[]): string {
    return this.run(args);
  }

  /** Commits a change to `file` and returns the new SHA. */
  commit(message: string, { file = 'a.txt', author = 'Ada', at = (this.clock += 60) } = {}): string {
    const path = join(this.dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${message} ${at}\n`);
    this.git('add', '-A');
    const email = `${author.toLowerCase()}@example.com`;
    this.run(['commit', '-q', '-m', message], {
      GIT_AUTHOR_NAME: author,
      GIT_AUTHOR_EMAIL: email,
      GIT_AUTHOR_DATE: `@${at}`,
      GIT_COMMITTER_NAME: author,
      GIT_COMMITTER_EMAIL: email,
      GIT_COMMITTER_DATE: `@${at}`,
    });
    return this.git('rev-parse', 'HEAD');
  }

  /** Commits `count` files (`f0.txt`, `f1.txt`, …) to main in one go and returns the SHAs, oldest first. */
  commitMany(count: number): string[] {
    const stream = Array.from({ length: count }, (_, i) => {
      const message = `commit number ${i}`;
      const who = `Ada <ada@example.com> ${(this.clock += 60)} +0000`;
      return `commit refs/heads/main\ncommitter ${who}\ndata ${message.length}\n${message}\nM 100644 inline f${i}.txt\ndata 1\nx\n`;
    });
    this.run(['fast-import', '--quiet'], {}, stream.join(''));
    this.git('reset', '-q', '--hard');
    return this.git('rev-list', '--reverse', 'main').split('\n');
  }

  /** Records a branch's parent and PR the way Graphite does. */
  graphite(branch: string, meta: unknown) {
    const file = join(this.dir, '.git', 'graphite-meta');
    writeFileSync(file, JSON.stringify(meta));
    this.git('update-ref', `refs/branch-metadata/${branch}`, this.git('hash-object', '-w', file));
  }

  remove() {
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 10 });
  }

  private run(args: string[], env: Record<string, string> = {}, input?: string): string {
    return execFileSync('git', args, {
      cwd: this.dir,
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_COMMITTER_NAME: 'Ada',
        GIT_COMMITTER_EMAIL: 'ada@example.com',
        ...env,
      },
      input,
      stdio: 'pipe',
    })
      .toString()
      .trim();
  }
}
