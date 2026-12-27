import type { ExecutorStatus } from './types.js';

type Catalog = { status: ExecutorStatus; fetchedAtMs: number };

// Project defaults and model catalogs are scoped to a directory. The cache
// and active inspections have independent bounds: eviction never loses track
// of an existing process. Only completed results consume a cache slot.
export class InspectionCache<T extends Catalog> {
  private readonly entries = new Map<string, { value?: T; retryAt: number }>();
  private readonly jobs = new Map<string, Promise<T>>();
  private generation = 0;

  get busy(): boolean { return this.jobs.size > 0; }

  canRefresh(directory: string): boolean {
    return this.jobs.size < 2 && !this.jobs.has(directory) &&
      Date.now() >= (this.entries.get(directory)?.retryAt || 0);
  }

  get(directory: string): T | undefined {
    const entry = this.entries.get(directory);
    if (!entry) return;
    this.entries.delete(directory);
    this.entries.set(directory, entry);
    return entry.value;
  }

  set(directory: string, value: T | undefined, retryAt = 0): void {
    this.entries.delete(directory);
    if (this.entries.size >= 4) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(directory, { value, retryAt });
  }

  clear(): void {
    this.generation++;
    this.entries.clear();
    this.jobs.clear();
  }

  async refresh(directory: string, force: boolean, run: () => Promise<T>,
    commit: (result: T) => T): Promise<T> {
    const generation = this.generation;
    // Only foreground callers wait here. Background requests skip a full
    // pool and try again on the next panel read instead of building a queue.
    for (;;) {
      if (generation !== this.generation) throw new Error('探测已失效，请重新刷新。');
      const existing = this.jobs.get(directory);
      if (existing) return existing;
      if (this.jobs.size < 2) break;
      await Promise.race(this.jobs.values()).catch(() => {});
    }
    const job = run().then(result => {
      if (generation !== this.generation) throw new Error('探测已失效，请重新刷新。');
      if (result.status.available && result.status.error) {
        const previous = this.get(directory);
        this.set(directory, previous, Date.now() + 30_000);
        if (previous?.status.available && !previous.status.error) {
          return force ? { ...previous, status: { ...previous.status, error: result.status.error } } : previous;
        }
        return { ...result, fetchedAtMs: 0 };
      }
      return commit(result);
    }).finally(() => {
      if (this.jobs.get(directory) === job) this.jobs.delete(directory);
    });
    this.jobs.set(directory, job);
    return job;
  }
}
