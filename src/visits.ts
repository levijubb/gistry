/** What was on screen when the history was last looked at. */
export interface Seen {
  at: number;
  /** Tip of each branch when it was last shown. */
  tips: Record<string, string>;
}

export interface SeenStore {
  get(): Seen | undefined;
  set(seen: Seen): void;
}

/** Lists the commits reachable from `tips` but not from `exclude`. */
export type ListNew = (tips: string[], exclude: string[]) => Promise<string[]>;

const AWAY = 5 * 60 * 1000;

/**
 * Tracks which commits arrived since the history was last looked at. Commits that land while it's on
 * screen don't count, and marks stay until you've been away for a while, so a quick glance at another
 * window doesn't clear them.
 */
export class Visits {
  readonly fresh = new Set<string>();
  /** When the history was last looked at before the fresh commits arrived. */
  since = 0;
  private readonly lookers = new Set<unknown>();
  private leftAt = 0;
  private arriving = true;
  private known: Map<string, string> = new Map();
  private readonly own = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: SeenStore,
    private readonly now: () => number = Date.now
  ) {}

  enter(looker: unknown) {
    if (!this.lookers.size) {
      this.arriving = true;
      if (this.now() - this.leftAt > AWAY) this.fresh.clear();
    }
    this.lookers.add(looker);
  }

  leave(looker: unknown) {
    if (!this.lookers.delete(looker) || this.lookers.size) return;
    this.leftAt = this.now();
    const seen = this.store.get();
    if (seen) this.store.set({ ...seen, at: this.leftAt });
  }

  /** Never mark this commit: the user just made it from the editor. */
  ignore(hash: string) {
    this.own.add(hash);
    this.fresh.delete(hash);
  }

  /** Call with every branch tip, and the names of the branches on screen, whenever history is read. */
  update(tips: Map<string, string>, shown: string[], listNew: ListNew): Promise<void> {
    const run = this.queue.then(() => this.apply(tips, shown, listNew));
    this.queue = run.catch(() => {});
    return run;
  }

  private async apply(tips: Map<string, string>, shown: string[], listNew: ListNew) {
    const looking = this.lookers.size > 0;
    const seen = this.store.get();
    if (!seen) {
      this.known = tips;
      this.arriving &&= !looking;
      this.store.set({ at: this.now(), tips: Object.fromEntries(tips) });
      return;
    }

    const watched = looking && !this.arriving;
    const next = { ...seen.tips };
    const moved: string[] = [];
    for (const name of shown) {
      const tip = tips.get(name);
      if (!tip || tip === seen.tips[name]) continue;
      if (watched && this.known.get(name) !== tip) next[name] = tip;
      else moved.push(tip);
    }
    if (moved.length) {
      const hashes = (await listNew(moved, [...new Set(Object.values(next))])).filter((h) => !this.own.has(h));
      if (hashes.length && !this.fresh.size) this.since = seen.at;
      for (const h of hashes) this.fresh.add(h);
    }
    if (!looking) return;

    this.known = tips;
    this.arriving = false;
    for (const name of shown) if (tips.has(name)) next[name] = tips.get(name)!;
    for (const name of Object.keys(next)) if (!tips.has(name)) delete next[name];
    this.store.set({ at: this.now(), tips: next });
  }
}
