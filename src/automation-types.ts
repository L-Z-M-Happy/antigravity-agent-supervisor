import type { CodexApproval, CodexSandbox, Executor, TaskMode, WorkspaceMode } from './types.js';

export type PermissionProfile = 'read-only' | 'workspace-safe' | 'workspace-auto';
export type TaskRole = 'develop' | 'plan' | 'review' | 'research' | 'test';
export interface AutomationPolicy {
  enabled: boolean;
  confirmEach: boolean;
  allowModel: boolean;
  allowAgent: boolean;
  allowEffort: boolean;
  allowPermission: boolean;
  allowWorkspace: boolean;
  models: Record<Executor, string[]>;
  agents: string[];
  maxPermission: PermissionProfile;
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
  policyRevision: number;
  settingsRevision: number;
}
export interface BatchScope { conversationId: string; cwd: string }
export interface BatchTask {
  id: string;
  dispatchId: string;
  prompt: string;
  dependsOn: string[];
  config: ResolvedAutomation;
  notifyParent: boolean;
}
export type BatchAction = 'stop' | 'approve' | 'retry' | 'dismiss';
export interface BatchTaskView extends Omit<BatchTask, 'notifyParent'> {
  result?: string;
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
  totalTokens: number;
  message?: string;
}
