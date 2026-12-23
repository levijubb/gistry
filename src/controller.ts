import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  avatarUrl,
  type CommitInfo,
  countCommits,
  listNew,
  parseSearch,
  type RefSnapshot,
  type RemoteInfo,
  readChanges,
  readLog,
  readRefs,
  readRemote,
  runGit,
  searchLog,
} from './git';
import type { API, Repository } from './gitApi';
import { fetchGitHubPrs, type GitHubPrs } from './github';
import { inlineJson, readSnapshot, type Snapshot, writeSnapshot } from './snapshot';
import { computeStacks, detectTrunk, type PrInfo, type StackResult } from './stacks';
import { type Seen, Visits } from './visits';

const PR_TTL = 2 * 60 * 1000;
/** How often to check PRs while some of their CI is still running. */
const PR_TTL_PENDING = 30 * 1000;
/** How long the first commits may wait for stacks and totals, so that they usually arrive together. */
const EXTRAS_GRACE = 60;
const SEARCH_LIMIT = 200;
/** The furthest back "Show in graph" will load. */
const MAX_REVEAL = 5000;

export const ALL_BRANCHES = '__all__';

const GIT_PATH_KEY = 'gistry.gitPath';

type Mode = 'view' | 'panel';

/** The view or panel a controller draws into. */
export interface Host {
  readonly webview: vscode.Webview;
  isVisible(): boolean;
  /** Whether an editor panel is the active one. */
  isActive?(): boolean;
  readonly onDidChangeVisible: vscode.Event<unknown>;
  close?(): void;
}

/** Everything the webview needs to draw a history. */
interface HistoryState {
  type: 'state';
  repo: { root: string; name: string };
  repos: { root: string; name: string }[];
  branches: string[];
  selected: { value: string | null; label: string; mainName: string | null };
  head: { name: string | null; commit: string };
  tipIsHead: boolean;
  commits: CommitInfo[];
  /** Null until it has been counted. */
  total: number | null;
  hasMore: boolean;
  uncommitted: number;
  avatars: Record<string, string>;
  trunk: string;
  stacks: StackResult['stacks'];
  prs: StackResult['prs'];
  remote: Pick<RemoteInfo, 'kind' | 'web' | 'prUrl'> | null;
  github: { available: boolean; connected: boolean };
  /** Commits that arrived since the history was last looked at. */
  fresh: { hashes: string[]; since: number };
}

/** The choices and GitHub data that decide what a history looks like, held still while it loads. */
interface View {
  ref: string | null;
  limit: number;
  connected: boolean;
  prs: Map<string, PrInfo>;
}

interface Saved {
  history: HistoryState;
  prs: [string, PrInfo][];
}

const NO_STACKS: StackResult = { trunk: '', stacks: [], prs: {} };

const visitsByRoot = new Map<string, Visits>();

const delay = (ms: number) => new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ms));

// Painted with the very first frame, before main.js has loaded, so the view never flashes
// blank. main.js adopts this markup instead of re-rendering it (see skeletonHtml there).
const BOOT_SHELL = `<div class="shell"><div class="card"><header class="hdr"><span class="title">Commit History</span><span class="spacer"></span><span class="ref-btn ghost" aria-hidden="true"></span></header><div class="scroller"><div class="skel" aria-hidden="true">${'<div class="sk-row"><i></i><i></i><i></i><i></i><i></i></div>'.repeat(14)}</div></div></div></div>`;

export class HistoryController implements vscode.Disposable {
  /**
   * The repository on screen. Reading history needs only this and `gitPath`, so it doesn't wait for
   * the Git extension, which can take seconds to start and scan the workspace.
   */
  private root: string | undefined;
  private gitPath: string | undefined;
  /** The Git extension's handle on `root`, once it has opened it. */
  private repo: Repository | undefined;
  private api: API | undefined;
  private gitOff = false;

  private ref: string | null = null;
  private limit: number;
  /** Identifies what's on screen; empty when it must be read again. */
  private signature = '';
  private uncommitted = 0;
  /** Whether `repo` has finished a full `git status` since it was opened. */
  private statusRead: 'no' | 'reading' | 'yes' = 'no';
  private reposKey = '';
  private busy = false;
  private pending = false;
  private ready = false;
  private looking = false;
  private timer: NodeJS.Timeout | undefined;
  private prTimer: NodeJS.Timeout | undefined;
  private saveTimer: NodeJS.Timeout | undefined;
  private snapshot: Snapshot<Saved> | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private repoDisposables: vscode.Disposable[] = [];

  private refs: RefSnapshot | undefined;
  private remote: RemoteInfo | undefined;
  private remoteRead: Promise<void> | undefined;
  private forge: GitHubPrs & { at: number; loading: boolean } = this.noForge();
  private stackCache: { key: string; result: StackResult } | undefined;
  private search: { id: number; abort: AbortController } | undefined;
  private focusSearch = false;

  constructor(
    private readonly host: Host,
    private readonly ctx: vscode.ExtensionContext,
    /** Resolves to undefined if Git is disabled or missing; attach() is called if that changes. */
    private readonly git: Promise<API | undefined>,
    readonly mode: Mode
  ) {
    const { webview } = host;
    this.limit = this.pageSize();
    const gitPath = ctx.globalState.get<string>(GIT_PATH_KEY);
    // On Linux it's usually just `git`, to be found on the PATH.
    const installed = gitPath && (!path.isAbsolute(gitPath) || existsSync(gitPath));
    if (installed && this.gitEnabled()) this.gitPath = gitPath;

    webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'media')],
    };
    this.setRoot(this.gitPath ? this.guessRoot() : undefined);
    webview.html = this.html(this.restore());

    this.disposables.push(
      webview.onDidReceiveMessage((m) => this.onMessage(m)),
      host.onDidChangeVisible(() => this.updateLooking()),
      vscode.window.onDidChangeWindowState(() => this.updateLooking()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        if (!this.root) this.reload();
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration('gistry')) return;
        this.limit = Math.max(this.limit, this.pageSize());
        this.refresh();
      })
    );
    this.updateLooking();
    void git.then((api) => {
      if (api) this.attach(api);
      else if (!this.api) {
        this.gitOff = true;
        this.reload();
      }
    });
  }

  /** Connects to the Git API, which adds live updates, diffs and the list of repositories. */
  attach(api: API) {
    if (this.api) return;
    this.api = api;
    this.gitOff = false;
    this.gitPath = api.git.path;
    void this.ctx.globalState.update(GIT_PATH_KEY, api.git.path);
    this.disposables.push(
      api.onDidOpenRepository(() => this.bind()),
      api.onDidChangeState(() => this.bind()),
      api.onDidCloseRepository((r) => {
        if (r === this.repo) this.selectRepo(this.pickRepo());
        else this.reload();
      })
    );
    this.bind();
  }

  dispose() {
    this.ready = false;
    this.setLooking(false);
    this.search?.abort.abort();
    for (const t of [this.timer, this.prTimer, this.saveTimer]) clearTimeout(t);
    this.repoDisposables.forEach((d) => d.dispose());
    this.disposables.forEach((d) => d.dispose());
  }

  refresh() {
    this.signature = '';
    this.remoteRead = undefined;
    this.forge.at = 0;
    this.reload();
  }

  get isActivePanel() {
    return this.host.isActive?.() ?? false;
  }

  openSearch() {
    this.focusSearch = !this.ready;
    this.post({ type: 'openSearch' });
  }

  private pageSize() {
    return Math.max(20, vscode.workspace.getConfiguration('gistry').get<number>('pageSize', 200));
  }

  private gitEnabled() {
    return vscode.workspace.getConfiguration('git').get<boolean>('enabled', true);
  }

  /** Finds a repository without the Git extension: the active file's workspace folder, or the first one that has one. */
  private guessRoot(): string | undefined {
    const editor = vscode.window.activeTextEditor;
    const active = editor && vscode.workspace.getWorkspaceFolder(editor.document.uri);
    return [...(active ? [active] : []), ...(vscode.workspace.workspaceFolders ?? [])]
      .filter((f) => f.uri.scheme === 'file')
      .map((f) => f.uri.fsPath)
      .find((dir) => existsSync(path.join(dir, '.git')));
  }

  private pickRepo(): Repository | undefined {
    if (!this.api) return undefined;
    const editor = vscode.window.activeTextEditor;
    const active = editor && this.api.getRepository(editor.document.uri);
    return active ?? this.api.repositories[0];
  }

  /** Matches `root` to the Git extension's repositories, which open one by one after startup. */
  private bind() {
    const api = this.api;
    if (!api) return;
    if (!this.repo) {
      const match = api.repositories.find((r) => r.rootUri.fsPath === this.root);
      if (match) this.watch(match);
      else if (!this.root || (api.state === 'initialized' && api.repositories.length)) {
        return this.selectRepo(this.pickRepo());
      }
    }
    this.reload();
  }

  private selectRepo(repo: Repository | undefined) {
    this.watch(repo);
    this.setRoot(repo?.rootUri.fsPath);
    this.reload();
  }

  private watch(repo: Repository | undefined) {
    this.repoDisposables.forEach((d) => d.dispose());
    this.repoDisposables = [];
    this.repo = repo;
    this.statusRead = 'no';
    if (!repo) return;
    this.repoDisposables.push(
      repo.state.onDidChange(() => {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.reload(), 120);
      })
    );
    const committed = repo.onDidCommit?.(() => {
      const hash = repo.state.HEAD?.commit;
      if (!hash) return;
      this.visits?.ignore(hash);
      void this.reload();
    });
    if (committed) this.repoDisposables.push(committed);
  }

  private setRoot(root: string | undefined) {
    this.setLooking(false);
    clearTimeout(this.saveTimer);
    this.snapshot = undefined;
    this.root = root;
    this.signature = '';
    this.uncommitted = 0;
    this.limit = this.pageSize();
    this.refs = undefined;
    this.remote = undefined;
    this.remoteRead = undefined;
    this.forge = this.noForge();
    this.stackCache = undefined;
    this.search?.abort.abort();
    this.search = undefined;
    this.ref = root ? this.ctx.workspaceState.get<string | null>(this.refKey(), null) : null;
    this.updateLooking();
  }

  private refKey() {
    return `gistry.ref:${this.root}`;
  }

  private get visits(): Visits | undefined {
    const { root } = this;
    if (!root) return undefined;
    let visits = visitsByRoot.get(root);
    if (!visits) {
      const key = `gistry.seen:${root}`;
      visits = new Visits({
        get: () => this.ctx.workspaceState.get<Seen>(key),
        set: (seen) => void this.ctx.workspaceState.update(key, seen),
      });
      visitsByRoot.set(root, visits);
    }
    return visits;
  }

  private updateLooking() {
    this.setLooking(this.host.isVisible() && vscode.window.state.focused);
  }

  private setLooking(looking: boolean) {
    if (looking === this.looking || (looking && !this.root)) return;
    this.looking = looking;
    if (!looking) {
      clearTimeout(this.prTimer);
      this.visits?.leave(this);
      return;
    }
    this.visits?.enter(this);
    this.reload();
  }

  private post(msg: unknown) {
    if (this.ready) void this.webview.postMessage(msg);
  }

  private get webview() {
    return this.host.webview;
  }

  /** Undefined until the Git extension knows. */
  private countUncommitted(): number | undefined {
    const { repo } = this;
    const s = repo?.state;
    if (!s?.HEAD) return undefined;
    const set = new Set<string>();
    for (const list of [s.workingTreeChanges, s.indexChanges, s.mergeChanges, s.untrackedChanges ?? []]) {
      for (const c of list) set.add(c.uri.fsPath);
    }
    // It reports the branch before it has listed any changes, so when it opens a repository, "none"
    // may only mean "not yet".
    if (!set.size && this.uncommitted && this.statusRead !== 'yes') {
      if (this.statusRead === 'no') {
        this.statusRead = 'reading';
        void repo!.status().finally(() => {
          if (repo !== this.repo) return;
          this.statusRead = 'yes';
          void this.reload();
        });
      }
      return undefined;
    }
    return set.size;
  }

  private repos() {
    const roots = this.api?.repositories.map((r) => r.rootUri.fsPath) ?? [];
    if (this.root && !roots.includes(this.root)) roots.unshift(this.root);
    return roots.map((root) => ({ root, name: path.basename(root) }));
  }

  /** Reads the history again if anything it depends on changed. */
  private async reload() {
    if (!this.ready) return;
    if (this.busy) {
      this.pending = true;
      return;
    }
    this.busy = true;
    // Most reloads are quicker than the progress bar would be visible for.
    let slow = false;
    const progress = setTimeout(() => {
      slow = true;
      this.post({ type: 'loading' });
    }, 200);
    try {
      await this.load();
    } catch (err) {
      this.post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
    } finally {
      clearTimeout(progress);
      this.busy = false;
      if (this.pending) {
        this.pending = false;
        void this.reload();
      } else if (slow) {
        // Nothing else is sent if the history turned out to be the same.
        this.post({ type: 'loading', done: true });
      }
    }
  }

  private async load() {
    const { root, gitPath } = this;
    if (this.gitOff || !this.gitEnabled()) {
      this.signature = '';
      this.post({ type: 'empty', reason: 'nogit' });
      return;
    }
    if (!root || !gitPath) {
      // The Git extension only reports 'initialized' after its initial repository scan, so having
      // no repository before then means it's still looking.
      const folders = vscode.workspace.workspaceFolders ?? [];
      const reason = this.api?.state !== 'initialized' ? 'loading' : folders.length ? 'norepo' : 'nofolder';
      this.post({ type: 'empty', reason, folder: folders.length === 1 ? folders[0].name : undefined });
      return;
    }

    const { limit, ref: wanted } = this;
    const readCommits = (ref: string | null) => readLog(gitPath, root, revArgs(ref), limit + 1, new Map());
    // With nothing on screen yet the commits are certainly needed, so don't wait for the refs.
    const early = this.signature ? undefined : readCommits(wanted).catch(() => undefined);

    const refs = await readRefs(gitPath, root);
    const { head } = refs;
    if (root !== this.root) return;
    this.refs = refs;
    if (this.ref && this.ref !== ALL_BRANCHES && !refs.branches.includes(this.ref)) {
      this.ref = null;
      void this.ctx.workspaceState.update(this.refKey(), null);
    }

    const uncommitted = this.countUncommitted() ?? this.uncommitted;
    const repos = this.repos();
    const reposKey = JSON.stringify(repos);
    if (!head.commit) {
      this.signature = '';
      this.post({ type: 'empty', reason: 'nocommits' });
      return;
    }

    const visits = this.visits!;
    await this.markFresh(visits, refs).catch(() => {}); // Never worth losing the history over.
    void this.readRemote(gitPath, root).then(() => this.refreshPrs());

    const { ref, forge } = this;
    const view: View = { ref, limit, connected: forge.connected, prs: forge.prs };
    const signature = this.sign(refs, view);
    const shown = `${signature}|${visits.fresh.size && `${visits.fresh.size}@${visits.since}`}`;
    if (shown === this.signature) {
      if (uncommitted !== this.uncommitted || reposKey !== this.reposKey) {
        this.uncommitted = uncommitted;
        this.reposKey = reposKey;
        this.post({ type: 'status', uncommitted, repos });
        if (this.snapshot) {
          Object.assign(this.snapshot.state.history, { uncommitted, repos });
          this.saveSoon();
        }
      }
      return;
    }

    const extras = Promise.all([this.stacks(gitPath, root, refs, view.prs), this.readRemote(gitPath, root)]);
    const read = (ref === wanted && (await early)) || (await readCommits(ref));
    const hasMore = read.length > limit;
    const commits = hasMore ? read.slice(0, limit) : read;
    for (const c of commits) c.refs = refs.byCommit.get(c.hash) ?? [];
    const total = hasMore ? countCommits(gitPath, root, revArgs(ref)) : Promise.resolve(commits.length);

    const label = ref === ALL_BRANCHES ? 'All branches' : (ref ?? head.name ?? head.commit.slice(0, 7));
    const base = {
      type: 'state' as const,
      repo: { root, name: path.basename(root) },
      repos,
      branches: [...refs.branches].sort((a, b) => (a === head.name ? -1 : b === head.name ? 1 : a.localeCompare(b))),
      selected: { value: ref, label, mainName: ref === ALL_BRANCHES ? (head.name ?? null) : label },
      head: { name: head.name ?? null, commit: head.commit },
      tipIsHead: ref === null || ref === head.name || (ref === ALL_BRANCHES && commits[0]?.hash === head.commit),
      commits,
      hasMore,
      uncommitted,
      avatars: this.avatars(commits),
      fresh: { hashes: commits.filter((c) => visits.fresh.has(c.hash)).map((c) => c.hash), since: visits.since },
    };
    const state = (stacks: StackResult, count: number | null): HistoryState => ({
      ...base,
      total: count,
      trunk: stacks.trunk,
      stacks: stacks.stacks,
      prs: stacks.prs,
      remote: this.remote ? { kind: this.remote.kind, web: this.remote.web, prUrl: this.remote.prUrl } : null,
      github: {
        available: this.remote?.host === 'github.com' && this.prsEnabled(),
        connected: view.connected,
      },
    });

    const all = Promise.all([extras, total]);
    if (!(await Promise.race([all, delay(EXTRAS_GRACE)]))) {
      if (root !== this.root) return;
      this.post(state(this.stackCache?.result ?? NO_STACKS, null));
    }
    const [[stacks], count] = await all;
    if (root !== this.root) return;
    const full = state(stacks, count);
    this.post(full);
    this.signature = shown;
    this.uncommitted = uncommitted;
    this.reposKey = reposKey;
    this.save(full, refs, view);
  }

  /** Everything a history depends on, apart from which commits are marked as new. */
  private sign(refs: RefSnapshot, view: View): string {
    const config = [this.avatarsEnabled(), this.prsEnabled()];
    return hash([refs.raw, view.ref, view.limit, view.connected, [...view.prs], config]);
  }

  private async markFresh(visits: Visits, refs: RefSnapshot) {
    const tips = new Map(refs.tips);
    if (!refs.head.name) tips.set('HEAD', refs.head.commit!);
    const shown = this.ref === ALL_BRANCHES ? [...tips.keys()] : [this.ref ?? refs.head.name ?? 'HEAD'];
    await visits.update(tips, shown, (from, exclude) => listNew(this.gitPath!, this.root!, from, exclude));
  }

  private avatarsEnabled() {
    return vscode.workspace.getConfiguration('gistry').get<string>('avatars', 'remote') === 'remote';
  }

  private avatars(commits: CommitInfo[]) {
    const avatars: Record<string, string> = {};
    if (!this.avatarsEnabled()) return avatars;
    for (const c of commits) {
      const key = c.email.toLowerCase();
      if (key && !avatars[key]) avatars[key] = avatarUrl(c.email);
    }
    return avatars;
  }

  private readRemote(gitPath: string, root: string): Promise<void> {
    this.remoteRead ??= readRemote(gitPath, root).then((remote) => {
      if (root === this.root) this.remote = remote;
    });
    return this.remoteRead;
  }

  private snapshotVersion() {
    return String(this.ctx.extension.packageJSON.version);
  }

  /** Remembers the first page of this history for the next time the view opens. */
  private save(state: HistoryState, refs: RefSnapshot, view: View) {
    const page = this.pageSize();
    this.snapshot = {
      version: this.snapshotVersion(),
      signature: this.sign(refs, { ...view, limit: page }),
      state: {
        history: {
          ...state,
          commits: state.commits.slice(0, page),
          hasMore: state.hasMore || state.commits.length > page,
          fresh: { hashes: [], since: 0 },
        },
        prs: [...view.prs],
      },
    };
    this.saveSoon();
  }

  private saveSoon() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      const dir = this.ctx.storageUri?.fsPath;
      if (!dir || !this.snapshot) return;
      writeSnapshot(dir, this.snapshot.state.history.repo.root, this.snapshot).catch(() => {
        // Only costs the next window its head start.
      });
    }, 500);
  }

  /** Picks up where the last window left off. The first load then checks whether anything changed. */
  private restore(): HistoryState | undefined {
    const dir = this.ctx.storageUri?.fsPath;
    if (!dir || !this.root) return undefined;
    const snapshot = readSnapshot<Saved>(dir, this.root, this.snapshotVersion());
    if (!snapshot || snapshot.state.history.selected.value !== this.ref) return undefined;
    this.snapshot = snapshot;
    const { history, prs } = snapshot.state;
    // The setting may have changed since, and the first frame mustn't request photos if it's off.
    if (!this.avatarsEnabled()) history.avatars = {};
    this.signature = `${snapshot.signature}|0`;
    this.uncommitted = history.uncommitted;
    this.reposKey = JSON.stringify(history.repos);
    this.forge = { ...this.noForge(), connected: history.github.connected, prs: new Map(prs) };
    return history;
  }

  private prsEnabled() {
    return vscode.workspace.getConfiguration('gistry').get<boolean>('github.pullRequests', true);
  }

  private noForge(): GitHubPrs & { at: number; loading: boolean } {
    return { connected: false, prs: new Map(), at: 0, loading: false };
  }

  /** Fetches PRs in the background if they're out of date, and keeps them current while on screen. */
  private refreshPrs(interactive = false) {
    const { forge, remote, refs } = this;
    if (!remote || !refs || !this.prsEnabled()) return;
    if (forge.loading && !interactive) return;
    clearTimeout(this.prTimer);
    const running = [...forge.prs.values()].some((pr) => pr.checks?.state === 'pending');
    const wait = forge.at + (running ? PR_TTL_PENDING : PR_TTL) - Date.now();
    if (wait > 0 && !interactive) {
      if (this.looking && forge.connected) this.prTimer = setTimeout(() => this.refreshPrs(), wait);
      return;
    }
    forge.loading = true;
    const onListed = (prs: Map<string, PrInfo>) => {
      if (forge !== this.forge) return;
      // Until the new statuses arrive, the last known ones are better than none.
      for (const [branch, pr] of prs) {
        const last = forge.prs.get(branch);
        if (last?.number === pr.number && last.state === pr.state) {
          Object.assign(pr, { checks: last.checks, review: last.review });
        }
      }
      Object.assign(forge, { connected: true, prs });
      void this.reload();
    };
    fetchGitHubPrs(remote, refs.branches, interactive, onListed)
      .then(
        ({ connected, prs }) => Object.assign(forge, { connected, prs }),
        () => {} // Offline or rate limited: keep showing what we have.
      )
      .finally(() => {
        forge.loading = false;
        forge.at = Date.now();
        if (forge !== this.forge) return;
        void this.reload();
      });
  }

  private async stacks(
    gitPath: string,
    root: string,
    refs: RefSnapshot,
    prs: Map<string, PrInfo>
  ): Promise<StackResult> {
    const key = hash([root, refs.raw, [...prs]]);
    if (this.stackCache?.key === key) return this.stackCache.result;
    let result = NO_STACKS;
    try {
      const trunk = detectTrunk(refs);
      if (trunk) result = await computeStacks(gitPath, root, refs, trunk, prs);
    } catch {}
    this.stackCache = { key, result };
    return result;
  }

  private async runSearch(id: number, input: string) {
    this.search?.abort.abort();
    this.search = undefined;
    const { root, gitPath, refs } = this;
    const query = parseSearch(input);
    if (!root || !gitPath || !refs || !(query.text.length || query.author.length || query.file.length)) return;

    const search = (this.search = { id, abort: new AbortController() });
    const send = (commits: CommitInfo[], done: boolean, truncated = false) => {
      if (this.search !== search) return;
      this.post({ type: 'results', id, commits, done, truncated, avatars: this.avatars(commits) });
    };
    let last = Date.now();
    try {
      const { commits, truncated } = await searchLog(
        gitPath,
        root,
        revArgs(this.ref),
        query,
        SEARCH_LIMIT,
        refs.byCommit,
        search.abort.signal,
        (found) => {
          if (Date.now() - last < 150) return;
          last = Date.now();
          send(found.slice(0, SEARCH_LIMIT), false);
        }
      );
      send(commits, true, truncated);
    } catch (err) {
      if (this.search === search) this.post({ type: 'results', id, commits: [], done: true, error: String(err) });
    }
  }

  /** Loads enough history to include a commit that a search found. */
  private async reveal(commit: string) {
    const { root, gitPath, refs } = this;
    if (!root || !gitPath || !refs) return;
    const position = async (ref: string | null) =>
      (await runGit(gitPath, root, ['rev-list', ...revArgs(ref), '--'])).split('\n').indexOf(commit);

    let ref = this.ref;
    let at = await position(ref);
    if (at < 0 && ref !== ALL_BRANCHES) {
      ref = ALL_BRANCHES;
      at = await position(ref);
    }
    if (root !== this.root) return;
    if (at < 0 || at > MAX_REVEAL) {
      const why = at < 0 ? 'isn’t on any local branch' : `is ${at.toLocaleString('en-US')} commits back`;
      this.post({ type: 'revealFailed' });
      void vscode.window.showInformationMessage(`Gistry can’t show ${commit.slice(0, 7)} in the graph: it ${why}.`);
      return;
    }
    if (ref !== this.ref) {
      this.ref = ref;
      this.limit = this.pageSize();
      await this.ctx.workspaceState.update(this.refKey(), ref);
    }
    const page = this.pageSize();
    this.limit = Math.max(this.limit, Math.ceil((at + 20) / page) * page);
    await this.reload();
  }

  private async onMessage(m: any) {
    try {
      switch (m?.type) {
        case 'ready':
          this.ready = true;
          if (this.focusSearch) this.openSearch();
          await this.reload();
          break;
        case 'refresh':
          this.refresh();
          break;
        case 'selectRef':
          this.ref = m.ref ?? null;
          this.limit = this.pageSize();
          await this.ctx.workspaceState.update(this.refKey(), this.ref);
          await this.reload();
          break;
        case 'selectRepo': {
          const repo = this.api?.repositories.find((r) => r.rootUri.fsPath === m.root);
          if (repo && repo.rootUri.fsPath !== this.root) this.selectRepo(repo);
          break;
        }
        case 'loadMore':
          this.limit += this.pageSize();
          await this.reload();
          break;
        case 'search':
          await this.runSearch(Number(m.id), String(m.query ?? ''));
          break;
        case 'reveal':
          await this.reveal(String(m.hash));
          break;
        case 'details': {
          if (!this.root || !this.gitPath) return;
          const { base, files } = await readChanges(this.gitPath, this.root, m.hash, m.parent);
          this.post({ type: 'details', hash: m.hash, base, files });
          break;
        }
        case 'openDiff':
          await this.openDiff(m);
          break;
        case 'copy':
          await vscode.env.clipboard.writeText(String(m.text ?? ''));
          vscode.window.setStatusBarMessage(`$(check) Copied ${m.label ?? 'to clipboard'}`, 2000);
          break;
        case 'openUrl': {
          const url = String(m.url ?? '');
          if (/^https:\/\//.test(url)) await vscode.env.openExternal(vscode.Uri.parse(url));
          break;
        }
        case 'connectGitHub':
          this.refreshPrs(true);
          break;
        case 'run': {
          // Actions offered by the empty states. Mapped here so the webview can't run arbitrary commands.
          const commands: Record<string, [string, ...unknown[]]> = {
            init: ['git.init'],
            clone: ['git.clone'],
            openFolder: ['workbench.action.files.openFolder'],
            gitSettings: ['workbench.action.openSettings', 'git.enabled'],
          };
          const run = commands[String(m.action)];
          if (run) await vscode.commands.executeCommand(...run);
          break;
        }
        case 'openScm':
          await vscode.commands.executeCommand('workbench.view.scm');
          break;
        case 'close':
          this.host.close?.();
          break;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (m?.type === 'details') this.post({ type: 'details', hash: m.hash, error: message, files: [] });
      else void vscode.window.showErrorMessage(`Gistry: ${message}`);
    }
  }

  private async openDiff(m: { hash: string; base: string; path: string; oldPath?: string; status: string }) {
    if (!this.root) return;
    const root = vscode.Uri.file(this.root);
    const api = this.api ?? (await this.git);
    if (!api) return;
    const rightUri = vscode.Uri.joinPath(root, m.path);
    const leftUri = vscode.Uri.joinPath(root, m.oldPath ?? m.path);
    const left = api.toGitUri(leftUri, m.base);
    const right = api.toGitUri(rightUri, m.hash);
    const short = m.hash.slice(0, 7);
    const title = `${path.basename(m.path)} (${short}^ ↔ ${short})`;
    await vscode.commands.executeCommand('vscode.diff', left, right, title, { preview: true });
  }

  private html(state: HistoryState | undefined): string {
    const w = this.webview;
    const media = (f: string) => w.asWebviewUri(vscode.Uri.joinPath(this.ctx.extensionUri, 'media', f));
    const nonce = [...Array(32)].map(() => Math.floor(Math.random() * 36).toString(36)).join('');
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${w.cspSource} https: data:; style-src ${w.cspSource} 'unsafe-inline'; font-src ${w.cspSource}; script-src 'nonce-${nonce}';" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="stylesheet" href="${media('main.css')}" />
<title>Commit History</title>
</head>
<body data-mode="${this.mode}">
<div id="app">${BOOT_SHELL}</div>
${state ? `<script type="application/json" id="snapshot">${inlineJson(state)}</script>` : ''}
<script nonce="${nonce}" src="${media('main.js')}"></script>
</body>
</html>`;
  }
}

function revArgs(ref: string | null): string[] {
  if (ref === ALL_BRANCHES) return ['--branches', 'HEAD'];
  return [ref ? `refs/heads/${ref}` : 'HEAD'];
}

const hash = (value: unknown) => createHash('sha1').update(JSON.stringify(value)).digest('hex');

export async function commitCommand(
  api: API,
  action: 'copySha' | 'copyMessage' | 'createBranch' | 'checkout',
  arg: { hash?: string; root?: string } | undefined
) {
  if (!arg?.hash || !arg.root) return;
  const repo = api.repositories.find((r) => r.rootUri.fsPath === arg.root);
  const short = arg.hash.slice(0, 7);
  switch (action) {
    case 'copySha':
      await vscode.env.clipboard.writeText(arg.hash);
      vscode.window.setStatusBarMessage(`$(check) Copied ${short}`, 2000);
      break;
    case 'copyMessage': {
      const msg = await runGit(api.git.path, arg.root, ['log', '-1', '--format=%B', arg.hash]);
      await vscode.env.clipboard.writeText(msg.trim());
      vscode.window.setStatusBarMessage(`$(check) Copied message of ${short}`, 2000);
      break;
    }
    case 'createBranch': {
      if (!repo) return;
      const name = await vscode.window.showInputBox({
        prompt: `Create a branch at ${short} and check it out`,
        placeHolder: 'Branch name',
        validateInput: (v) => (/^[^\s~^:?*[\\]+$/.test(v) ? undefined : 'Enter a valid branch name'),
      });
      if (name) await repo.createBranch(name, true, arg.hash);
      break;
    }
    case 'checkout': {
      if (!repo) return;
      const ok = await vscode.window.showWarningMessage(
        `Check out ${short}? This puts the repository in a detached HEAD state.`,
        { modal: true },
        'Checkout'
      );
      if (ok === 'Checkout') await repo.checkout(arg.hash);
      break;
    }
  }
}
