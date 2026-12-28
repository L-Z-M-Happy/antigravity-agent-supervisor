// Shared by the panel and the server. All decisions are re-evaluated on the
// server; a caller-supplied role is never itself a grant.
import type {
  ChatSettings, CodexApproval, Executor, ExecutorStatus, ModelDescriptor,
  OpenCodeCapabilities, TaskMode, WorkspaceMode,
} from './types.js';
import type {
  AutomationOptions, AutomationPolicy, PermissionProfile, ResolvedAutomation, TaskRole,
} from './automation-types.js';

const profiles: PermissionProfile[] = ['read-only', 'workspace-safe', 'workspace-auto'];
const roles: TaskRole[] = ['develop', 'plan', 'review', 'research', 'test'];
const workspaces: WorkspaceMode[] = ['auto', 'worktree', 'in-place'];
const reviewRoles = new Set<TaskRole>(['plan', 'review', 'research']);

export function defaultPolicy(): AutomationPolicy {
  return {
    enabled: false, confirmEach: true,
    allowModel: false, allowAgent: false, allowEffort: false,
    allowPermission: false, allowWorkspace: false,
    models: {codex: [], opencode: []}, agents: [],
    maxPermission: 'read-only', maxConcurrent: 0, minFreeMiB: 512, revision: 0,
  };
}

function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype,null].includes(Object.getPrototypeOf(value)) ||
      Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error('自动调度配置含未知字段或格式错误。');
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

function allowList(raw: unknown, limit: number, parse: (id: unknown) => string): string[] {
  if (!Array.isArray(raw) || raw.length > limit) throw new Error('自动调度名单格式错误或超过 ' + limit + ' 项。');
  return [...new Set(Array.from(raw, parse))];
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
  for (const key of ['enabled','confirmEach','allowModel','allowAgent','allowEffort','allowPermission','allowWorkspace'] as const) {
    if (!Object.hasOwn(input,key)) continue;
    if (typeof input[key] !== 'boolean') throw new Error('自动调度开关必须为布尔值。');
    result[key] = input[key];
  }
  if (Object.hasOwn(input,'models')) {
    const models = object(input.models,['codex','opencode']);
    for (const executor of ['codex','opencode'] as const) {
      if (Object.hasOwn(models,executor)) result.models[executor] = allowList(models[executor],128,id=>modelId(id,executor));
    }
  }
  if (Object.hasOwn(input,'agents')) {
    result.agents = allowList(input.agents,64,id=>identifier(id,'Agent',128));
  }
  if (Object.hasOwn(input,'maxPermission')) {
    if (!profiles.includes(input.maxPermission as PermissionProfile)) throw new Error('自动调度最高权限无效。');
    result.maxPermission = input.maxPermission as PermissionProfile;
  }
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

function codexPermissions(settings: CodexPermissionSource, status: CodexDefaults) {
  // Older catalogs substituted optimistic defaults for missing CLI settings.
  // Never treat those display values as authority to write.
  const verified = status.codexConfigVerified === true;
  const sandbox = settings.codexSandbox === 'inherit' ? verified && status.defaultSandbox : settings.codexSandbox;
  const approval = settings.codexApproval === 'inherit' ? verified && status.defaultApproval : settings.codexApproval;
  const writable = (sandbox === 'workspace-write' || sandbox === 'danger-full-access') &&
    (approval === 'on-request' || approval === 'untrusted' || approval === 'never');
  return { writable, approval };
}

// A queued or resumed task can keep stricter limits, but must never override
// a newly read-only sandbox or relax a newly tightened approval policy.
export function assertCodexWriteDefaults(
  settings: CodexPermissionSource, status: CodexDefaults,
  target: Pick<ResolvedAutomation,'codexSandbox'|'codexApproval'|'mode'>,
): void {
  if (target.mode !== 'write') return;
  const { writable, approval } = codexPermissions(settings, status);
  const permitsApproval = target.codexApproval === 'untrusted' ||
    (target.codexApproval === 'on-request' && approval !== 'untrusted') ||
    (target.codexApproval === 'never' && settings.codexApproval === 'never');
  if (!writable || target.codexSandbox !== 'workspace-write' || !permitsApproval) {
    throw new Error('Codex 权限已收紧或无法核实 CLI 默认值，已阻止自动写入。请核对沙盒和审批策略后重新派单。');
  }
}

function permissions({executor, settings, status, policy, options, mode}: Resolution) {
  const requested = options.permission;
  if (requested !== undefined && !profiles.includes(requested)) throw new Error('自动派单权限无效。');
  const role = options.role;
  if (role !== undefined && !roles.includes(role)) throw new Error('自动派单角色无效。');
  if (!policy.allowAgent && (role !== undefined || options.agent !== undefined)) {
    throw new Error('未授权自动选择任务角色或 Agent。');
  }
  if (mode !== undefined && mode !== 'read-only' && mode !== 'write') throw new Error('自动派单模式无效。');
  const plan = executor === 'opencode' && (options.agent ?? settings.opencodeAgent) === 'plan';
  const readOnly = mode === 'read-only' || Boolean(role && reviewRoles.has(role)) || requested === 'read-only' || plan;
  if (readOnly && (mode === 'write' || role === 'develop' || (requested && requested !== 'read-only'))) {
    throw new Error('只读任务或角色不能同时请求写权限。');
  }
  if (requested && requested !== 'read-only' && !policy.allowPermission) {
    throw new Error('未授权自动调节权限。');
  }

  const { writable, approval } = codexPermissions(settings, status);
  const canWrite = policy.maxPermission !== 'read-only' && (executor !== 'codex' || writable);
  if (!canWrite && (mode === 'write' || (requested && requested !== 'read-only') || (!readOnly && role === 'develop'))) {
    throw new Error('写入超出自动调度或当前会话的授权范围，或无法核对本机权限。');
  }
  if (requested === 'workspace-auto' && (executor !== 'codex' || policy.maxPermission !== 'workspace-auto' ||
      settings.codexApproval !== 'never' || settings.codexSandbox === 'read-only')) {
    throw new Error('工作区免审批仅允许明确授权的 Codex 会话。');
  }
  const permission: PermissionProfile = readOnly || !canWrite ? 'read-only' : requested ?? 'workspace-safe';
  const writing = permission !== 'read-only';
  const codexApproval: CodexApproval = permission === 'workspace-safe'
    ? approval === 'untrusted' ? 'untrusted' : 'on-request'
    : 'never';
  return {
    permission, mode: writing ? 'write' as const : 'read-only' as const,
    role: role ?? (writing ? 'develop' as const : plan ? 'plan' as const : 'review' as const),
    codexSandbox: writing ? 'workspace-write' as const : 'read-only' as const,
    codexApproval,
  };
}

export function resolveAutomation(arg: Resolution): ResolvedAutomation {
  const {executor, settings, options, status, models, agents} = arg;
  const policy = normalizePolicy(arg.policy);
  if (!policy.enabled) throw new Error('尚未启用自动调度，请在监管器设置中授权。');
  if (executor !== 'codex' && executor !== 'opencode') throw new Error('执行器无效。');
  if (!status.available) throw new Error('指定执行器不可用，请先检查本机 CLI。');
  object(options,['model','effort','agent','role','permission','workspace']);
  const effective = permissions({...arg, policy});
  const cx = executor === 'codex';
  const configured = cx ? settings.codexPolicy === 'custom' && settings.codexModel
    : settings.opencodePolicy === 'custom' && settings.opencodeModel;
  const current = configured || status.defaultModel || '';
  const model = modelId(options.model === undefined ? current : options.model, executor);
  if (model !== current && !policy.allowModel) throw new Error('未授权自动选择模型。');
  const allowed = policy.models[executor];
  // A project can override a CLI default without editing the panel policy.
  // Empty lists therefore only admit the exact model pinned by the user.
  if (allowed.length ? !allowed.includes(model) : model !== configured) {
    throw new Error('模型未获授权，请在侧栏明确选定模型，或在设置中勾选允许的模型。');
  }
  const descriptor = models.find(m=>m.id === model);
  if (!descriptor) throw new Error('目标目录没有该模型，请刷新本机模型列表。');

  const currentEffort = (cx ? settings.codexEffort : settings.opencodeVariant) || '';
  let effort = currentEffort;
  if (options.effort !== undefined) {
    if (!policy.allowEffort) throw new Error('未授权自动调节思考强度。');
    const requested = identifier(options.effort,'思考强度',64);
    effort = requested === 'max' ? highestEffort(descriptor.efforts,executor) : requested;
  }
  if (cx && specialCodexMode(effort || status.defaultEffort || '')) {
    throw new Error('Codex 的 ultra 和 persistent 包含额外自主行为，仅限手工派单。请在面板选择普通推理档，或授权自动调节并指定 max。');
  }
  if (effort && !descriptor.efforts.includes(effort)) {
    throw new Error('该模型未列出思考强度「' + effort + '」，请在面板中核对。');
  }

  let agent = '';
  if (cx) {
    if (options.agent !== undefined) throw new Error('Codex 主任务请使用 role 指定任务角色，不能指定 OpenCode Agent。');
  } else {
    const baseline = effective.mode === 'read-only' ? 'plan' : settings.opencodeAgent || 'build';
    agent = identifier(options.agent === undefined ? baseline : options.agent, 'Agent',128);
    if (policy.agents.length ? !policy.agents.includes(agent) : agent !== baseline) {
      throw new Error('该 Agent 不在当前自动调度的 Agent 白名单内。');
    }
    const chosen = agents.find(a=>a.id === agent);
    if (!chosen || (chosen.mode !== 'primary' && chosen.mode !== 'all')) {
      throw new Error('当前目录不支持该主 Agent，不能将子 Agent 作为主任务启动。');
    }
    if (effective.mode === 'write' && agent === 'plan') throw new Error('plan 角色只用于只读任务。');
  }

  const workspace = options.workspace ?? settings.workspaceMode;
  if (!workspaces.includes(workspace)) throw new Error('工作区模式无效。');
  if (options.workspace !== undefined && !policy.allowWorkspace) throw new Error('未授权自动选择工作区模式。');
  if (settings.workspaceMode === 'worktree' && workspace !== 'worktree') {
    throw new Error('当前会话要求隔离工作树，自动调度不能改用原地或智能模式。');
  }
  return {
    executor, model, effort, agent, workspace, ...effective,
    policyRevision:policy.revision, settingsRevision:settings.updatedMs,
  };
}
