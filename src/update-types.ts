export type UpdateComponent = 'supervisor' | 'codex' | 'opencode';

export interface UpdateItem {
  component: UpdateComponent;
  current: string | null;
  latest: string | null;
  source: string;
  available: boolean;
  checkedMs?: number;
  stale?: boolean;
  retryAtMs?: number;
  warning?: string;
  /** Verified official tag for display only, never an install candidate. */
  manualVersion?: string;
  manualOnly?: boolean;
  recovery?: boolean;
  installedVersion?: string;
  notes?: string;
  releaseUrl?: string;
  blocked?: string;
  error?: string;
  phase?: 'queued' | 'installing' | 'success' | 'failed';
  message?: string;
}

export interface UpdateSnapshot {
  autoCheck: boolean;
  prerelease: boolean;
  checking: boolean;
  retryAtMs?: number;
  githubRetryAtMs?: number;
  installing: boolean;
  items: UpdateItem[];
  confirmation?: string;
  message?: string;
}

// Kept in the shared plugin database. A job is valid only for its live owner.
export interface UpdateJob {
  id: string;
  owner: number;
  birth: string;
  kind: 'check' | 'install';
  components: UpdateComponent[];
  progress: Partial<Record<UpdateComponent, Pick<UpdateItem,'phase' | 'message' | 'recovery' | 'installedVersion'>>>;
}
