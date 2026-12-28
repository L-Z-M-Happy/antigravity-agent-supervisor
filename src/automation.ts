// Shared by the panel and the server. All decisions are re-evaluated on the
// server; a caller-supplied role is never itself a grant.
import type {
  ChatSettings, Executor, ExecutorStatus, ModelDescriptor,
  OpenCodeCapabilities, TaskMode, WorkspaceMode,
} from './types.js';
import type {
  AutomationOptions, AutomationPolicy, PermissionProfile, ResolvedAutomation, TaskRole,
} from './automation-types.js';

const roles: TaskRole[] = ['develop', 'plan', 'review', 'research', 'test'];
const workspaces: WorkspaceMode[] = ['auto', 'worktree', 'in-place'];
const reviewRoles = new Set<TaskRole>(['plan', 'review', 'research']);

export function defaultPolicy(): AutomationPolicy {
  return {maxConcurrent: 0, minFreeMiB: 512, revision: 0};
}

function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype,null].includes(Object.getPrototypeOf(value)) ||
      Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error('配置含有未知字段或格式错误。');
  }
  return value as Record<string,unknown>;
}

function identifier(value: unknown, label: string, limit: number): string {
  if (typeof value !== 'string' || !value || value.length > limit ||
      value.trim() !== value || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(label + ' 标识无效。');
  }
  return value;
}

function modelId(value: unknown, executor: Executor): string {
  const id = identifier(value, '模型', 256);
  if (executor === 'opencode' && (!/^[^/]+\/.+$/.test(id) || id.includes('#'))) {
    throw new Error('OpenCode 请使用目录里的完整 provider/model 标识。');
  }
  return id;
}

function integer(value: unknown, high: number, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > high) {
    throw new Error(label + '应为 0 到 ' + high + ' 的整数。');
  }
  return value;
}

export function normalizePolicy(value: unknown): AutomationPolicy {
  const result = defaultPolicy();
  if (value === undefined) return result;
  const input = object(value, Object.keys(result));
  if (Object.hasOwn(input,'maxConcurrent')) result.maxConcurrent = integer(input.maxConcurrent,8,'并发数');
  if (Object.hasOwn(input,'minFreeMiB')) result.minFreeMiB = integer(input.minFreeMiB,65536,'最低可用内存');
  if (Object.hasOwn(input,'revision')) result.revision = integer(input.revision,Number.MAX_SAFE_INTEGER,'配置版本');
  return result;
}

// Codex reports delegation and long-running modes in its reasoning catalog.
// Neither is a higher reasoning depth. A group must not activate them implicitly.
const strength = ['off','none','minimal','low','medium','high','xhigh','max'];
export function specialCodexMode(level: string): boolean {
  return level === 'ultra' || level === 'persistent';
}

export function highestEffort(levels: string[], executor: Executor = 'codex'): string {
  const pure = executor === 'codex' ? levels.filter(level => !specialCodexMode(level)) : levels;
  if (executor === 'opencode' && pure.includes('max')) return 'max';
  const ranks = pure.map(level => strength.indexOf(level));
  if (!ranks.some(rank => rank > 1) || ranks.includes(-1)) {
    throw new Error('无法确认当前模型的最高思考强度，请刷新模型列表或明确指定支持的档位。');
  }
  return pure.reduce((a,b) => strength.indexOf(a) > strength.indexOf(b) ? a : b);
}

interface Resolution {
  allowMissingModel?: boolean;
  executor: Executor;
  policy: AutomationPolicy;
  settings: ChatSettings;
  options: AutomationOptions;
  models: ModelDescriptor[];
  agents: OpenCodeCapabilities['agents'];
  status: ExecutorStatus;
  mode?: TaskMode;
}

type CodexPermissionSource = Pick<ChatSettings,'codexSandbox'|'codexApproval'>;
type CodexDefaults = Pick<ExecutorStatus,'defaultSandbox'|'defaultApproval'|'codexConfigVerified'>;

// Inherit means omit the corresponding RPC parameter. An absent CLI setting is
// resolved by the CLI, then checked against the native thread acknowledgement.
// Never convert a server-supplied or old task value into a sidebar grant.
export function assertCodexWriteDefaults(
  settings: CodexPermissionSource, status: CodexDefaults,
  target: Pick<ResolvedAutomation,'codexSandbox'|'codexApproval'|'mode'>,
): void {
  if (target.mode !== 'write') return;
  const inherit = settings.codexSandbox === 'inherit' || settings.codexApproval === 'inherit';
  if (target.codexSandbox !== settings.codexSandbox || target.codexApproval !== settings.codexApproval ||
      (inherit && status.codexConfigVerified !== true) || settings.codexSandbox === 'read-only' ||
      (settings.codexSandbox === 'inherit' && status.defaultSandbox === 'read-only')) {
    throw new Error('Codex 权限已变化、只读或无法核实，未发送写入指令。请核对侧栏和 CLI 设置。');
  }
}

function permissions({executor, settings, status, options, mode}: Resolution) {
  const {permission, role} = options;
  if (permission === 'workspace-safe' || permission === 'workspace-auto') {
    throw new Error('旧版权限方案已停用，请移除 permission_profile 后重新派单。');
  }
  if (permission !== undefined && permission !== 'native' && permission !== 'read-only') {
    throw new Error('派单权限无效。');
  }
  if (role !== undefined && !roles.includes(role)) throw new Error('派单角色无效。');
  if (mode !== undefined && mode !== 'read-only' && mode !== 'write') throw new Error('派单模式无效。');
  const cx = executor === 'codex';
  const plan = !cx && (options.agent || settings.opencodeAgent || status.defaultAgent) === 'plan';
  const forcedReadOnly = mode === 'read-only' || Boolean(role && reviewRoles.has(role)) ||
    permission === 'read-only' || plan;
  const wantsWrite = mode === 'write' || role === 'develop';
  if (forcedReadOnly && wantsWrite) throw new Error('只读任务或角色不能同时请求写权限。');

  const inherited = cx && settings.codexSandbox === 'inherit';
  const locked = cx && (settings.codexSandbox === 'read-only' ||
    (inherited && status.codexConfigVerified && status.defaultSandbox === 'read-only'));
  if (wantsWrite && locked) throw new Error('当前 Codex 会话为只读，请先在侧栏核对权限。');
  const readOnly = forcedReadOnly || locked || (!wantsWrite && inherited &&
    (!status.codexConfigVerified || !status.defaultSandbox));
  const profile: PermissionProfile = readOnly ? 'read-only' : 'native';
  return {
    permission: profile, mode: readOnly ? 'read-only' as const : 'write' as const,
    role: role ?? (plan ? 'plan' as const : readOnly ? 'review' as const : 'develop' as const),
    codexSandbox: readOnly ? 'read-only' as const : settings.codexSandbox,
    codexApproval: readOnly ? 'never' as const : settings.codexApproval,
  };
}

export function resolveAutomation(arg: Resolution): ResolvedAutomation {
  const {executor, settings, options, status, models, agents} = arg;
  if (executor !== 'codex' && executor !== 'opencode') throw new Error('执行器无效。');
  if (!status.available) throw new Error('指定执行器不可用，请先检查本机 CLI。');
  object(options,['model','effort','agent','role','permission','workspace']);
  const effective = permissions(arg);
  const cx = executor === 'codex';
  let agent = '';
  if (cx) {
    if (options.agent !== undefined) throw new Error('Codex 请使用 role 指定任务角色，不能指定 OpenCode Agent。');
  } else {
    const baseline = effective.mode === 'read-only' ? 'plan' : settings.opencodeAgent || status.defaultAgent || 'build';
    agent = identifier(options.agent === undefined ? baseline : options.agent, 'Agent',128);
  }
  const selected = cx ? undefined : agents.find(a=>a.id === agent);
  if (!cx && (!selected || (selected.mode !== 'primary' && selected.mode !== 'all'))) {
    throw new Error('当前目录不支持该主 Agent，不能将子 Agent 作为主任务启动。');
  }

  const configured = cx ? settings.codexPolicy === 'custom' && settings.codexModel
    : settings.opencodePolicy === 'custom' && settings.opencodeModel;
  const current = configured || selected?.model || status.defaultModel || models.find(m=>m.isDefault)?.id;
  if (!current && options.model === undefined) throw new Error('无法确定当前目录的默认模型，请明确选择模型。');
  const model = modelId(options.model === undefined ? current : options.model, executor);
  const descriptor = models.find(m=>m.id === model);
  if (!descriptor && !arg.allowMissingModel) throw new Error('目标目录没有该模型，请刷新本机模型列表。');

  const savedEffort = cx ? settings.codexEffort : settings.opencodeVariant;
  const agentEffort = selected?.model === model ? selected?.variant : undefined;
  // A one-off model change must not carry another model's unsupported variant.
  let effort = savedEffort || agentEffort || '';
  if (options.effort !== undefined) {
    const requested = identifier(options.effort,'思考强度',64);
    effort = descriptor && requested === 'max' ? highestEffort(descriptor.efforts,executor) : requested;
  }
  if (cx && specialCodexMode(effort || status.defaultEffort || '')) {
    throw new Error('Codex 的 ultra 和 persistent 包含额外自主行为，仅限手工派单。请指定普通推理档或 max。');
  }
  if (descriptor && effort && !descriptor.efforts.includes(effort)) {
    if (options.effort !== undefined || model === current) {
      throw new Error('该模型未列出思考强度「' + effort + '」，请在面板中核对。');
    }
    effort = agentEffort && descriptor.efforts.includes(agentEffort) ? agentEffort : '';
  }
  const workspace = options.workspace ?? settings.workspaceMode;
  if (!workspaces.includes(workspace)) throw new Error('工作区模式无效。');
  if (settings.workspaceMode === 'worktree' && workspace !== 'worktree') {
    throw new Error('当前会话要求隔离工作树，不能改用原地或智能模式。');
  }
  return {
    executor, model, effort, agent, workspace, ...effective,
    schemaVersion:2, settingsRevision:settings.updatedMs,
    ...(!descriptor ? {selectionIssue:'当前目录没有此模型，请展开并调整本项。'} : {}),
  };
}
