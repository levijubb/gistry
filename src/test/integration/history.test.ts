import * as assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { HistoryController } from '../../controller';
import type { API, GitExtension, Repository } from '../../gitApi';
import { TestRepo } from '../unit/repo';

/** A controller drawing into a fake webview that records what it's sent. */
class TestView {
  readonly messages: any[] = [];
  readonly controller: HistoryController;
  html = '';
  private readonly incoming = new vscode.EventEmitter<any>();

  constructor(ctx: vscode.ExtensionContext, git: Promise<API | undefined>) {
    const view = this;
    const webview = {
      options: {},
      cspSource: '',
      asWebviewUri: (uri: vscode.Uri) => uri,
      onDidReceiveMessage: this.incoming.event,
      postMessage: async (m: any) => this.messages.push(m) > 0,
      get html() {
        return view.html;
      },
      set html(html: string) {
        view.html = html;
      },
    };
    const host = {
      webview: webview as unknown as vscode.Webview,
      isVisible: () => true,
      onDidChangeVisible: new vscode.EventEmitter<void>().event,
    };
    this.controller = new HistoryController(host, ctx, git, 'view');
  }

  send(message: unknown) {
    this.incoming.fire(message);
  }

  /** Waits for the next message of a type, counting from the last one returned. */
  async next(type: string, matches: (m: any) => boolean = () => true): Promise<any> {
    for (const end = Date.now() + 10_000; Date.now() < end; ) {
      const i = this.messages.findIndex((m) => m.type === type && matches(m));
      if (i >= 0) return this.messages.splice(0, i + 1)[i];
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`No "${type}" message; got ${this.messages.map((m) => m.type).join(', ') || 'none'}`);
  }
}

const memento = () => {
  const data = new Map<string, unknown>();
  return {
    keys: () => [...data.keys()],
    get: (key: string, fallback?: unknown) => data.get(key) ?? fallback,
    update: async (key: string, value: unknown) => void data.set(key, value),
    setKeysForSync() {},
  };
};

suite('History', () => {
  let api: API & { openRepository(uri: vscode.Uri): Promise<Repository | null> };
  let storage: string;
  let ctx: vscode.ExtensionContext;
  const views: TestView[] = [];
  const open = (git: Promise<API | undefined>) => {
    const view = new TestView(ctx, git);
    views.push(view);
    return view;
  };
  const never = new Promise<undefined>(() => {});

  /** Shows the workspace's history without the Git extension, and waits for it to be saved. */
  const showAndSave = async () => {
    const view = open(never);
    assert.doesNotMatch(view.html, /id="snapshot"/);
    view.send({ type: 'ready' });
    const state = await view.next('state', (m) => m.total !== null);
    for (const end = Date.now() + 10_000; !readdirSync(storage).some((f) => f.endsWith('.json')); ) {
      assert.ok(Date.now() < end, 'the history should be saved');
      await new Promise((r) => setTimeout(r, 20));
    }
    return state;
  };

  suiteSetup(async () => {
    const git = await vscode.extensions.getExtension<GitExtension>('vscode.git')!.activate();
    api = git.getAPI(1) as typeof api;
  });
  setup(() => {
    storage = mkdtempSync(join(tmpdir(), 'gistry-storage-'));
    const extension = vscode.extensions.getExtension('gistry.gistry')!;
    ctx = {
      extension,
      extensionUri: extension.extensionUri,
      storageUri: vscode.Uri.file(storage),
      globalState: memento(),
      workspaceState: memento(),
    } as unknown as vscode.ExtensionContext;
  });
  teardown(() => {
    for (const v of views.splice(0)) v.controller.dispose();
    rmSync(storage, { recursive: true, force: true, maxRetries: 10 });
  });

  test('shows history without waiting for the Git extension, then restores it in the next window', async () => {
    // This is all the Git extension reports on Linux. Elsewhere it's a full path.
    await ctx.globalState.update('gistry.gitPath', 'git');
    const state = await showAndSave();
    assert.ok(state.commits.length > 0);

    const second = open(never);
    const saved = /<script type="application\/json" id="snapshot">(.*?)<\/script>/s.exec(second.html);
    assert.ok(saved, 'the page should contain the last history');
    assert.equal(JSON.parse(saved[1]).commits[0].hash, state.commits[0].hash);
    second.send({ type: 'ready' });
    await new Promise((r) => setTimeout(r, 500));
    const drawn = second.messages.filter((m) => m.type !== 'loading');
    assert.deepEqual(drawn, [], 'nothing changed, so nothing should be drawn again');
  });

  test('hides the progress bar after a slow check that finds nothing new', async function () {
    if (process.platform === 'win32') this.skip(); // The slow git is a shell script.
    await ctx.globalState.update('gistry.gitPath', api.git.path);
    await showAndSave();

    const slowGit = join(storage, 'slow-git');
    writeFileSync(slowGit, `#!/bin/sh\nsleep 0.3\nexec "${api.git.path}" "$@"\n`, { mode: 0o755 });
    await ctx.globalState.update('gistry.gitPath', slowGit);
    const view = open(never);
    view.send({ type: 'ready' });
    await view.next('loading', (m) => !m.done);
    await view.next('loading', (m) => m.done);
  });

  test('says so when Git is unavailable', async () => {
    const view = open(Promise.resolve(undefined));
    view.send({ type: 'ready' });
    await view.next('empty', (m) => m.reason === 'nogit');
  });

  suite('in a repository', () => {
    let repo: TestRepo;
    let view: TestView;
    let hashes: string[];
    let opened: Repository;

    setup(async () => {
      repo = new TestRepo();
      hashes = repo.commitMany(230);
      const found = await api.openRepository(vscode.Uri.file(realpathSync.native(repo.dir)));
      assert.ok(found, 'the Git extension should open the test repository');
      opened = found;
      const root = opened.rootUri.fsPath;
      // Knowing where git is makes the view start on the workspace's own repository.
      await ctx.globalState.update('gistry.gitPath', api.git.path);
      view = open(Promise.resolve(api));
      view.send({ type: 'ready' });
      await view.next('state', (m) => m.repo.root !== root && m.total !== null);
      view.send({ type: 'selectRepo', root });
      const state = await view.next('state', (m) => m.repo.root === root && m.total !== null);
      assert.equal(state.commits.length, 200);
      assert.equal(state.total, 230);
      assert.equal(state.hasMore, true);
    });
    teardown(async () => {
      // Windows can't delete a folder that's being watched, and the Git extension lets go of it a bit later.
      await vscode.commands.executeCommand('git.close', opened);
      const root = opened.rootUri.fsPath;
      assert.ok(!api.repositories.some((r) => r.rootUri.fsPath === root), 'the test repository should be closed');
      await rm(repo.dir, { recursive: true, force: true, maxRetries: 10 }).catch(() => {}); // It's only a temporary folder.
    });

    test('searches past the loaded page and shows a result in the graph', async () => {
      view.send({ type: 'search', id: 1, query: 'number 3 author:ada file:f3.txt' });
      const results = await view.next('results', (m) => m.id === 1 && m.done);
      assert.deepEqual(
        results.commits.map((c: any) => c.hash),
        [hashes[3]]
      );
      view.send({ type: 'reveal', hash: hashes[3] });
      const state = await view.next('state', (m) => m.commits.length > 200);
      assert.ok(state.commits.some((c: any) => c.hash === hashes[3]));
    });

    test('picks up new commits and branches', async () => {
      // The Git extension only notices changes by itself while its window is focused, so ask it to look.
      const hash = repo.commit('made outside the editor');
      await opened.status();
      await view.next('state', (m) => m.commits[0].hash === hash);
      repo.git('checkout', '-q', '-b', 'topic');
      await opened.status();
      const state = await view.next('state', (m) => m.head.name === 'topic');
      assert.equal(state.selected.label, 'topic');
      repo.git('checkout', '-q', '--detach');
      await opened.status();
      await view.next('state', (m) => m.head.name === null && m.selected.label === hash.slice(0, 7));
    });
  });
});
