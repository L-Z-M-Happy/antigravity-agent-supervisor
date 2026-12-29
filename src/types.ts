import type { AutomationPolicy, BatchView, ResolvedAutomation } from './automation-types.js';

export type Executor = 'codex' | 'opencode';
export type DefaultExecutor = 'ask' | Executor;
export type TaskMode = 'write' | 'read-only';
export type WorkspaceMode = 'auto' | 'worktree' | 'in-place';
export type WorkspaceKind = 'in-place' | 'worktree' | 'discarded' | 'plain';
export type ModelPolicy = 'inherit' | 'custom';
export type CodexSpeed = 'inherit' | 'standard' | 'fast';
export type CodexSandbox = 'inherit' | 'read-only' | 'workspace-write' | 'danger-full-access';
export type CodexApproval = 'inherit' | 'untrusted' | 'on-request' | 'never';
export type TaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'aborted';

export type AttachmentUpload = { name: string; data: string } | { name: string; upload_id: string };

export type ResourceMode = 'eco' | 'balanced' | 'performance';
export const RESOURCE_MODES = {
  eco: { inspectIdleMs: 5_000, workIdleMs: 15_000 },
  balanced: { inspectIdleMs: 15_000, workIdleMs: 60_000 },
  performance: { inspectIdleMs: 60_000, workIdleMs: 300_000 },
} as const satisfies Record<ResourceMode, { inspectIdleMs: number; workIdleMs: number }>;

export interface ResourceProcess {
  pid: number;
  parentPid: number;
  role: 'server' | 'notifier' | 'codex' | 'opencode';
  kind: string;
  bytes: number | null;
  status: 'resident' | 'busy' | 'idle' | 'starting' | 'stopping' | 'stuck';
  idleDeadlineMs?: number;
}

export interface ResourceSnapshot {
  mode: ResourceMode;
  inspectIdleMs: number;
  workIdleMs: number;
  sampledAtMs: number;
  metric: 'pss' | 'rss';
  totalBytes: number;
  partial: boolean;
  processes: ResourceProcess[];
  warnings: string[];
  message?: string;
}

/** Per-field change counters used by stream_task so unchanged large payloads are never resent. */
export interface TaskStreamVersions {
  events: number;
  plan: number;
  text: number;
  textLength?: number;
  diffs: number;
  usage: number;
  meta: number;
  questions: number;
}

export interface DiffFile {
  path: string;
  oldPath?: string;
  kind: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  patch: string;
  truncated?: boolean;
  copyUnavailable?: 'binary' | 'encoding';
  source: 'native' | 'git';
}

export interface PlanStep {
  step: string;
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
}

export interface TimelineEvent {
  id: string;
  ts: number;
  kind:
    | 'reasoning'
    | 'commentary'
    | 'command'
    | 'tool'
    | 'file_change'
    | 'compaction'
    | 'steer'
    | 'question'
    | 'error'
    | 'info';
  title?: string;
  text?: string;
  command?: string;
  output?: string;
  exitCode?: number | null;
  status?: 'running' | 'ok' | 'error';
  changes?: DiffFile[];
  durationMs?: number;
}

export interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  costUsd?: number;
}

export interface ContextUsage {
  usedTokens: number;
  limitTokens: number;
  percent: number | null;
  lastOutput?: number;
  lastReasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
  compacting?: boolean;
  compactions: number;
  updatedMs: number;
  breakdown?: {
    system?: number;
    tools?: number;
    messages?: number;
  };
}

export interface QuestionOption {
  label: string;
  value: string;
  description?: string;
}

export interface QuestionField {
  isSecret?: boolean;
  type?: string;
  required?: boolean;
  id: string;
  label: string;
  prompt?: string;
  options?: QuestionOption[];
  allowFreeText?: boolean;
}

export interface PendingQuestion {
  /** Computed for the viewing panel, not persisted in the question record. */
  otherWindow?: boolean;
  questionId: string;
  dispatchId: string;
  conversationId: string;
  executor: Executor;
  kind: 'approval' | 'user_input' | 'permission' | 'form' | 'elicitation';
  title: string;
  prompt: string;
  details?: Record<string, unknown>;
  options: QuestionOption[];
  fields?: QuestionField[];
  allowFreeText?: boolean;
  nativeRequestId?: string;
  status: 'open' | 'answered' | 'expired';
  answerSummary?: string;
  createdMs: number;
  answeredMs?: number;
}

export interface SessionTurnMessage {
  role: 'user' | 'assistant';
  text: string;
  ts?: number;
  model?: string;
  effort?: string;
  dispatchId?: string;
  eventsCount?: number;
  diffsCount?: number;
}

export interface QuotaWindow {
  key: string;
  label: string;
  windowMinutes: number | null;
  usedPercent: number;
  remainingPercent: number;
  resetsAtMs: number | null;
  status?: string;
}

export interface CodexQuota {
  planType: string | null;
  accountType?: string | null;
  email?: string | null;
  ordinaryUsageAllowed?: boolean;
  credits?: { hasCredits?: boolean; unlimited?: boolean; balance?: string } | null;
  primary: QuotaWindow | null;
  secondary: QuotaWindow | null;
  updatedMs: number;
  source: 'rpc' | 'rollout';
}

export interface OpenCodeUsageStats {
  sessions: number;
  prompts: number;
  steps: number;
  cost: number;
  tokens: {
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
  };
  models: Array<{
    model: string;
    steps: number;
    cost: number;
    tokens: number;
  }>;
  tools: Array<{
    name: string;
    calls: number;
    succeeded: number;
    failed: number;
    durationP50?: number;
  }>;
  updatedMs: number;
}

export interface OpenCodeQuota {
  plan?: string | null;
  windows: QuotaWindow[];
  updatedMs: number;
  source: 'api' | 'cache' | 'stats';
}

export interface ModelDescriptor {
  id: string;
  modelId: string;
  providerId?: string;
  displayName: string;
  description?: string;
  efforts: string[];
  defaultEffort?: string;
  contextWindow?: number;
  outputLimit?: number;
  isDefault?: boolean;
  cost?: {
    input?: number;
    output?: number;
    cacheRead?: number;
  };
}

export interface OpenCodeCapabilities {
  agents: Array<{ id: string; name: string; mode?: string; description?: string; model?: string; variant?: string }>;
  commands: Array<{ name: string; description?: string }>;
  skills: Array<{ id: string; name: string; description?: string }>;
  mcps: Array<{ name: string; status?: string }>;
  plugins: Array<{ id: string; name?: string }>;
}

export interface ExecutorStatus {
  available: boolean;
  path: string | null;
  version: string | null;
  error?: string | null;
  defaultModel?: string | null;
  defaultEffort?: string | null;
  defaultSpeed?: string | null;
  defaultSandbox?: string | null;
  defaultApproval?: string | null;
  /** Only a successful config/read is authoritative. Missing fields remain unknown. */
  codexConfigVerified?: boolean;
  defaultAgent?: string | null;
}

export interface ChatSettings {
  conversationId: string;
  executor: DefaultExecutor;
  workspaceMode: WorkspaceMode;
  codexPolicy: ModelPolicy;
  codexModel: string;
  codexEffort: string;
  codexSpeed: CodexSpeed;
  codexSandbox: CodexSandbox;
  codexApproval: CodexApproval;
  opencodePolicy: ModelPolicy;
  opencodeModel: string;
  opencodeVariant: string;
  opencodeAgent: string;
  updatedMs: number;
}

export interface GlobalDefaults {
  executor: DefaultExecutor;
  workspaceMode: WorkspaceMode;
  codexPolicy: ModelPolicy;
  codexModel: string;
  codexEffort: string;
  codexSpeed: CodexSpeed;
  codexSandbox: CodexSandbox;
  codexApproval: CodexApproval;
  opencodePolicy: ModelPolicy;
  opencodeModel: string;
  opencodeVariant: string;
  opencodeAgent: string;
}

export interface ReviewTarget {
  memberId: string;
  dispatchId: string;
  instanceId: string;
  version: string;
  turn: number;
}

// Bound to the inherited checkout, not to the last (possibly unsent) prompt.
export interface CodeSource extends ReviewTarget {
  batchId: string;
  tree: string;
  inPlace?: boolean;
  /** Present only after a byte-for-byte comparison during handoff. */
  rawVerified?: true;
}

export interface TurnMetadata {
  checkoutOwner?: {dispatchId:string;instanceId:string};
  codeSource?: CodeSource;
  batchMemberId?: string;
  effectiveSandbox?: CodexSandbox;
  effectiveApproval?: CodexApproval;
  reviewTarget?: ReviewTarget;
  reviewStale?: boolean;
  resultStale?: boolean;
  memberQueued?: boolean;
  outputVersion?: string;
}

export interface DispatchRecord extends TurnMetadata {
  automation?: ResolvedAutomation;
  batchId?: string;
  /** A durable native revert is staged or still awaiting verification. */
  revertPending?: boolean;
  /** Per-creation identity, independent of the caller-chosen dispatch ID. */
  instanceId?: string;
  dispatchId: string;
  conversationId: string;
  parentDispatchId: string;
  executor: Executor | '';
  status: TaskStatus;
  mode: TaskMode;
  prompt: string;
  attachmentNames?: string[];
  needsWorkspaceConfirmation?: boolean;
  /** Executor explicitly named for a dispatch awaiting directory authorization. */
  requestedExecutor?: Executor;
  diffWarning?: string;
  requestHash?: string;
  title: string;
  sourceCwd: string;
  workdir: string;
  workspaceKind: WorkspaceKind;
  /** Bound at creation. Never derive a missing binding from a path during resume. */
  worktreeIdentity?: string;
  /** Preserve the original directory binding after one-off model overrides expire. */
  sourceIdentity?: string;
  workspaceModeRequested: WorkspaceMode | '';
  baseCommit: string;
  model: string;
  effort: string;
  codexSpeed: CodexSpeed;
  codexSandbox: CodexSandbox;
  codexApproval: CodexApproval;
  opencodeAgent: string;
  nativeSessionId: string;
  nativeTurnId: string;
  /** True only when the plugin itself created the native Codex/OpenCode session (safe to delete natively). */
  nativeOwned?: boolean;
  events: TimelineEvent[];
  planSteps?: PlanStep[];
  planExplanation?: string;
  diffs: DiffFile[];
  contextUsage: ContextUsage | null;
  tokens: TokenUsage | null;
  finalMessage: string;
  error: string;
  compactingState: 'idle' | 'queued' | 'running' | 'completed' | 'failed';
  compactingError: string;
  createdMs: number;
  startedMs: number | null;
  endedMs: number | null;
  updatedMs: number;
  revision: number;
  notifyParent?: boolean;
  external?: boolean;
  /** Lightweight poll_state entries omit heavy payload (events/diffs/reply) until selected; stream_task fills them. */
  summaryOnly?: boolean;
  diffCount?: number;
  eventCount?: number;
}

export interface SupervisorSnapshot {
  automationPolicy: AutomationPolicy;
  batches: BatchView[];
  changed: boolean;
  fingerprint: string;
  serverTimeMs: number;
  conversationId: string;
  conversationTitle?: string;
  historyScope: 'current';
  hasMore?: boolean;
  query: string;
  focusDispatchId?: string;
  executors: {
    codex: ExecutorStatus;
    opencode: ExecutorStatus;
  };
  settings: ChatSettings;
  globalDefaults: GlobalDefaults & { updatedMs: number };
  inheritsGlobalDefaults: boolean;
  codexModels: ModelDescriptor[];
  opencodeModels: ModelDescriptor[];
  opencodeCapabilities: OpenCodeCapabilities;
  codexQuota: CodexQuota | null;
  opencodeQuota: OpenCodeQuota | null;
  opencodeStats7d: OpenCodeUsageStats | null;
  opencodeStatsToday: OpenCodeUsageStats | null;
  tasks: DispatchRecord[];
  externalSessions: DispatchRecord[];
  pendingQuestions: PendingQuestion[];
  activeCwd: string;
  notifierActive?: boolean;
}

/** Scoped cleanup summary, without prompts or full task details. */
export interface DispatchConversation {
  conversationId: string;
  title: string;
  updatedMs: number;
  sessions: Array<{
    dispatchId: string;
    executor: Executor | '';
    requestedExecutor?: Executor;
    needsWorkspaceConfirmation?: boolean;
    title: string;
    cwd: string;
    status: TaskStatus;
    turnCount: number;
    busy?: boolean;
    nativeDeletable?: boolean;
  }>;
}
