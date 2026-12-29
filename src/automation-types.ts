import type { CodexApproval, CodexSandbox, Executor, TaskMode, WorkspaceKind, WorkspaceMode } from './types.js';

export type PermissionProfile = 'native' | 'read-only' | 'workspace-safe' | 'workspace-auto';
export type TaskRole = 'develop' | 'plan' | 'review' | 'research' | 'test';
export interface AutomationPolicy {
  /** 0 follows the resource mode */
  maxConcurrent: number;
  minFreeMiB: number;
  revision: number;
}
export interface AutomationOptions {
  model?: string;
  effort?: string;
  agent?: string;
  role?: TaskRole;
  permission?: PermissionProfile;
  workspace?: WorkspaceMode;
}
export interface ResolvedAutomation {
  /** Server-only binding captured before model discovery and kept through retries. */
  projectIdentity?: string;
  executor: Executor;
  model: string;
  effort: string;
  agent: string;
  role: TaskRole;
  permission: PermissionProfile;
  workspace: WorkspaceMode;
  mode: TaskMode;
  codexSandbox: CodexSandbox;
  codexApproval: CodexApproval;
  schemaVersion: 2;
  single?: boolean;
  /** A missing model is editable in a draft, never runnable. */
  selectionIssue?: string;
  settingsRevision: number;
}
export interface BatchScope { conversationId: string; cwd: string }
export interface BatchTask {
  id: string;
  title?: string;
  reviewOf?: string;
  /** Unique upstream writer whose completed checkout seeds this member. */
  codeFrom?: string;
  dispatchId: string;
  prompt: string;
  dependsOn: string[];
  /** Scheduling only. Never disclose extra results as prompt dependencies. */
  serialAfter?: string[];
  config: ResolvedAutomation;
  notifyParent: boolean;
}
export type BatchAction = 'rereview' | 'stop_member' | 'edit' | 'stop' | 'approve' | 'retry' | 'dismiss';
export interface BatchTaskView extends Omit<BatchTask, 'notifyParent'> {
  result?: string;
  currentStep?: string;
  turnCount?: number;
  reviewTurn?: number;
  reviewStale?: boolean;
  resultStale?: boolean;
  workdir?: string;
  workspaceKind?: WorkspaceKind;
  effectiveSandbox?: CodexSandbox;
  effectiveApproval?: CodexApproval;
  stopping?: boolean;
  status: 'awaiting' | 'queued' | 'starting' | 'pending' | 'running' | 'completed' | 'failed' | 'aborted' | 'blocked';
  error?: string;
  instanceId?: string;
  tokens?: number;
}
export interface BatchView {
  batchId: string;
  title: string;
  revision: number;
  status: 'awaiting' | 'queued' | 'running' | 'stopping' | 'completed' | 'failed' | 'aborted';
  tasks: BatchTaskView[];
  createdMs: number;
  startedMs?: number;
  endedMs?: number;
  totalTokens: number;
  maxConcurrent?: number;
  concurrencyLimit?: number;
  needsDirectoryGrant?: boolean;
  /** Whether the group requests a parent summary. Not a delivery guarantee. */
  notifyParent?: boolean;
  /** Unlike a partial stop, a group stop revokes every continuation. */
  stopped?: boolean;
  serializeWrites?: boolean;
  message?: string;
}
