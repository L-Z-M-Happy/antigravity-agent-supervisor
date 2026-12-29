import type { Executor, ExecutorStatus, ModelDescriptor } from './types.js';
import { modelConfigStamp } from './model-config.js';

export interface InspectionOptions {
  backgroundOnly?: boolean;
  skipRefresh?: boolean;
  requested?: { model?: string; effort?: string }[];
}

type Catalog = { status: ExecutorStatus; models: ModelDescriptor[]; fetchedAtMs: number; configStamp?: string };

// Project defaults and model catalogs are scoped to a directory. The cache
// and active inspections have independent bounds: eviction never loses track
// of an existing process. Only completed results consume a cache slot.
export class InspectionCache<T extends Catalog> {
  private readonly entries = new Map<string, { value?: T; retryAt: number; nextCheck?: number }>();
  private readonly jobs = new Map<string, Promise<T>>();
  private generation = 0;

  constructor(private readonly executor: Executor) {}

  // A deliberate lookup waits for an up-to-date catalog. Polling keeps its
  // own much longer TTL, and inactive executors never reach the filesystem.
  needsLookup(directory: string, cached: T, opts: InspectionOptions): boolean {
    if (opts.backgroundOnly || opts.skipRefresh) return false;
    const age = Date.now() - cached.fetchedAtMs;
    return this.jobs.has(directory) || (cached.status.available && !!cached.status.error) || age < 0 || age >= 60_000 ||
      cached.configStamp !== modelConfigStamp(this.executor, directory) ||
      !!opts.requested?.some(({ model, effort }) => {
        if (!model) return false;
        const item = cached.models.find(m => m.id === model);
        return !item || (!!effort && effort !== 'max' && !item.efforts.includes(effort));
      });
  }

  configChanged(directory: string): boolean {
    const entry = this.entries.get(directory);
    if (!entry?.value || Date.now() < (entry.nextCheck ?? 0)) return false;
    entry.nextCheck = Date.now() + 5000;
    return (entry.value.status.available && !!entry.value.status.error) ||
      entry.value.configStamp !== modelConfigStamp(this.executor, directory);
  }

  get busy(): boolean { return this.jobs.size > 0; }

  busyExcept(directory: string): boolean {
    return this.jobs.size > (this.jobs.has(directory) ? 1 : 0);
  }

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
    // Usage samples patch the catalog without clearing a failed lookup's backoff.
    if (value?.status.error && !retryAt) retryAt = this.entries.get(directory)?.retryAt ?? 0;
    this.entries.delete(directory);
    if (this.entries.size >= 4) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(directory, { value, retryAt });
  }

  clear(): void {
    this.generation++;
    this.entries.clear();
    this.jobs.clear();
  }

  async refresh(directory: string, run: (stamp: string) => Promise<T>,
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
    const stamp = modelConfigStamp(this.executor, directory);
    const job = run(stamp).then(result => {
      if (generation !== this.generation) throw new Error('探测已失效，请重新刷新。');
      if (result.status.available && !result.status.error && stamp !== modelConfigStamp(this.executor, directory)) {
        result = { ...result, status: { ...result.status, error: '探测期间配置已变化，请重新刷新模型。' } };
      }
      if (result.status.available && result.status.error) {
        const previous = this.get(directory);
        const stale = previous?.status.available
          ? { ...previous, status: { ...previous.status, error: result.status.error } }
          : { ...result, fetchedAtMs: 0 };
        this.set(directory, stale, Date.now() + 30_000);
        return stale;
      }
      return commit({ ...result, configStamp: stamp });
    }).finally(() => {
      if (this.jobs.get(directory) === job) this.jobs.delete(directory);
    });
    this.jobs.set(directory, job);
    return job;
  }
}
