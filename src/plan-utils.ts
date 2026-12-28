import type { Executor, PlanStep, TaskMode } from './types.js';

export const SUPERVISOR_PLAN_HINT_PREFIX = '【Agent监管器进度提示：';

export function normalizePlanStatus(raw: unknown): PlanStep['status'] {
  if (raw === true) return 'completed';
  const s = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (
    s === 'completed' ||
    s === 'complete' ||
    s === 'done' ||
    s === 'finished' ||
    s === 'ok' ||
    s === 'x' ||
    s === '已完成' ||
    s === '完成'
  ) {
    return 'completed';
  }
  if (
    s === 'in_progress' ||
    s === 'inprogress' ||
    s === 'in-progress' ||
    s === 'running' ||
    s === 'active' ||
    s === 'doing' ||
    s === 'working' ||
    s === '~' ||
    s === '>' ||
    s === '/' ||
    s === '进行中' ||
    s === '执行中'
  ) {
    return 'in_progress';
  }
  if (s === 'cancelled' || s === 'canceled' || s === 'skipped' || s === '-' || s === '已取消' || s === '已跳过') {
    return 'cancelled';
  }
  return 'pending';
}

function cleanStepText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

export function normalizePlanSteps(raw: unknown): PlanStep[] {
  if (!Array.isArray(raw)) return [];
  const out: PlanStep[] = [];
  for (const item of raw) {
    if (out.length >= 20) break;
    if (typeof item === 'string') {
      const step = cleanStepText(item);
      if (step) out.push({ step, status: 'pending' });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const step = cleanStepText(
      obj.step ?? obj.content ?? obj.title ?? obj.text ?? obj.task ?? obj.description ?? obj.label ?? '',
    );
    if (!step) continue;
    const status =
      obj.status !== undefined
        ? normalizePlanStatus(obj.status)
        : obj.completed === true || obj.done === true
          ? 'completed'
          : obj.inProgress === true || obj.in_progress === true || obj.active === true
            ? 'in_progress'
            : 'pending';
    out.push({ step, status });
  }
  return out;
}

const NATIVE_PLAN_TOOL_RE = /(?:^|[_./:-])(?:todo_?write|write_?todos?|update_?plan|plan_?write|set_?plan|todo)$/i;
const FILE_WRITE_TOOL_RE = /(?:^|[_./:-])(?:write|edit|patch|apply_?patch|file_?write|create_?file)$/i;
const PLAN_FILENAME_RE = /(?:^|[\\/])(?:task_?plan|plan|todo|checklist)\.md$/i;

export function isNativePlanToolName(toolName: string): boolean {
  return NATIVE_PLAN_TOOL_RE.test((toolName || '').trim());
}

export function extractPlanFromToolInput(
  toolName: string,
  input: unknown,
): { steps: PlanStep[]; isNative: boolean } | null {
  const name = (toolName || '').trim();
  if (!name || input == null) return null;

  let parsed: unknown = input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = input;
      }
    }
  }

  if (isNativePlanToolName(name)) {
    if (Array.isArray(parsed)) {
      const steps = normalizePlanSteps(parsed);
      return steps.length > 0 ? { steps, isNative: true } : null;
    }
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      const candidate = obj.plan ?? obj.todos ?? obj.items ?? obj.steps ?? obj.tasks;
      const steps = normalizePlanSteps(candidate);
      if (steps.length > 0) return { steps, isNative: true };
    }
    return null;
  }

  // Fallback for planning-with-files style Markdown plan files (e.g. task_plan.md)
  if (FILE_WRITE_TOOL_RE.test(name) && parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    const targetPath = String(obj.path ?? obj.filePath ?? obj.file_path ?? obj.target ?? '');
    if (PLAN_FILENAME_RE.test(targetPath)) {
      const body = String(obj.content ?? obj.newString ?? obj.new_string ?? obj.text ?? '');
      const steps = extractMarkdownPlanSteps(body);
      if (steps && steps.length >= 2) return { steps, isNative: false };
    }
  }

  return null;
}

const CHECKBOX_LINE_RE = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX~>\-\/])\]\s+(.+)$/;
const STATUS_TOKEN_SRC =
  'completed|complete|done|in_progress|inProgress|in-progress|pending|cancelled|canceled|已完成|进行中|执行中|待执行|未开始|待处理|已取消';
const PREFIX_STATUS_LINE_RE = new RegExp(
  `^\\s*(?:[-*+]|\\d+[.)、])\\s+[\\\`\\[（(]?(${STATUS_TOKEN_SRC})[\\\`\\]）)]?\\s*[:：\\-—]?\\s+(.+)$`,
  'i',
);
const SUFFIX_STATUS_LINE_RE = new RegExp(
  `^\\s*(?:[-*+]|\\d+[.)、])\\s+(.+?)\\s*(?:[\\\`\\[（(](${STATUS_TOKEN_SRC})[\\\`\\]）)]|[—\\-:]\\s*[\\\`]?(${STATUS_TOKEN_SRC})[\\\`]?)\\s*$`,
  'i',
);
const HEADING_LINE_RE = /^\s*#{1,4}\s+\S/;
const FENCE_LINE_RE = /^\s*(?:```|~~~)/;

function parsePlanLine(line: string): PlanStep | null {
  const mBox = CHECKBOX_LINE_RE.exec(line);
  if (mBox) {
    const step = cleanStepText(mBox[2]);
    if (!step) return null;
    return { step, status: normalizePlanStatus(mBox[1] === ' ' ? 'pending' : mBox[1]) };
  }
  const mPre = PREFIX_STATUS_LINE_RE.exec(line);
  if (mPre) {
    const step = cleanStepText(mPre[2]);
    if (!step) return null;
    return { step, status: normalizePlanStatus(mPre[1]) };
  }
  const mSuf = SUFFIX_STATUS_LINE_RE.exec(line);
  if (mSuf) {
    const step = cleanStepText(mSuf[1]);
    const st = mSuf[2] || mSuf[3];
    if (!step || !st) return null;
    return { step, status: normalizePlanStatus(st) };
  }
  return null;
}

/**
 * Extracts the latest contiguous Markdown task checklist or status-tagged step list (>= 2 items)
 * outside fenced code blocks. If the model emits updated lists over the course of a turn, returns the newest block.
 */
export function extractMarkdownPlanSteps(text: string): PlanStep[] | null {
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  let inFence = false;
  let current: PlanStep[] = [];
  let latestValid: PlanStep[] | null = null;

  const flush = () => {
    if (current.length >= 2) {
      latestValid = current.slice(0, 20);
    }
    current = [];
  };

  for (const line of lines) {
    if (FENCE_LINE_RE.test(line)) {
      inFence = !inFence;
      flush();
      continue;
    }
    if (inFence) continue;

    const parsed = parsePlanLine(line);
    if (parsed) {
      current.push(parsed);
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (HEADING_LINE_RE.test(line) && current.length > 0) {
      continue;
    }
    flush();
  }
  flush();

  return latestValid;
}

const STEP_UPDATE_CN_RE = new RegExp(
  `第\\s*(\\d{1,2})\\s*步\\s*(?:已|已经|状态为|改为|更新为|标记为|为|：|:|\\s)*[\\\`\\[（(]?\\s*(${STATUS_TOKEN_SRC}|完成)\\s*[\\\`\\]）)]?`,
  'gi',
);
const STEP_UPDATE_EN_RE = new RegExp(
  `\\bstep\\s*#?(\\d{1,2})\\s*(?:is|->|=>|status\\s*[:=]?|:|\\s)+[\\\`\\[(]?\\s*(${STATUS_TOKEN_SRC})\\s*[\\\`\\])]?`,
  'gi',
);
const ALL_DONE_RE =
  /(?:全部|所有|[二两三四五六七八九十\d]+)\s*步(?:均|都)?已完成|all\s+(?:\d+\s+)?steps?\s+(?:are\s+)?(?:completed|done)/i;

function stripCodeFences(text: string): string {
  const lines = text.split(/\r?\n/);
  let inFence = false;
  const out: string[] = [];
  for (const line of lines) {
    if (FENCE_LINE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) out.push(line);
  }
  return out.join('\n');
}

/**
 * Extracts either a full plan/checklist block from text, or applies incremental step status updates
 * (e.g., "第 1 步已 `completed`，第 2 步 `in_progress`") onto `currentSteps`.
 */
export function extractPlanUpdateFromText(text: string, currentSteps: PlanStep[] = []): PlanStep[] | null {
  if (!text) return null;
  const full = extractMarkdownPlanSteps(text);
  if (full && full.length >= 2) return full;

  if (currentSteps.length < 2) return null;
  const plain = stripCodeFences(text);
  const next = currentSteps.map((s) => ({ ...s }));
  let changed = false;

  const applyMatches = (re: RegExp) => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(plain)) !== null) {
      const idx = Number(m[1]) - 1;
      if (idx >= 0 && idx < next.length) {
        const st = normalizePlanStatus(m[2]);
        if (next[idx].status !== st) {
          next[idx].status = st;
          changed = true;
        }
      }
    }
  };

  applyMatches(STEP_UPDATE_CN_RE);
  applyMatches(STEP_UPDATE_EN_RE);

  if (ALL_DONE_RE.test(plain)) {
    for (const s of next) {
      if (s.status !== 'cancelled' && s.status !== 'completed') {
        s.status = 'completed';
        changed = true;
      }
    }
  }

  return changed ? next : null;
}

// Only fallback plan extraction is batched. Live text and native plans still
// reach the panel immediately. Keep just the latest snapshot per active item.
export function createPlanTracker(onUpdate?: (steps: PlanStep[], explanation?: string) => void) {
  let native = false;
  let signature = '';
  let current: PlanStep[] = [];
  let pendingText = '';
  let pendingItem = '';
  let timer: NodeJS.Timeout | undefined;
  let nextScan = 0;

  function clearPending() {
    clearTimeout(timer);
    timer = undefined;
    pendingText = pendingItem = '';
  }

  function publish(steps: PlanStep[], explanation?: string) {
    const sig = JSON.stringify({ steps, explanation: explanation || '' });
    if (signature === sig) return;
    signature = sig;
    current = steps;
    onUpdate?.(steps, explanation);
  }

  function flush() {
    const text = pendingText;
    clearPending();
    if (!text || native) return;
    const steps = extractPlanUpdateFromText(text, current);
    nextScan = performance.now() + 200;
    if (steps) publish(steps);
  }

  return {
    text(text: string, item = '', complete = false) {
      if (!onUpdate || native) return;
      if (pendingText && item !== pendingItem) flush();
      pendingText = text;
      pendingItem = item;
      const wait = nextScan - performance.now();
      if (complete || wait <= 0) flush();
      else timer ??= setTimeout(flush, Math.ceil(wait)).unref();
    },
    plan(steps: PlanStep[], isNative: boolean, explanation?: string) {
      if (!steps.length || (!isNative && native)) return;
      clearPending();
      if (isNative) native = true;
      publish(steps, explanation);
    },
    flush,
  };
}

const TRIVIAL_CHAT_RE =
  /^(?:你好|您好|嗨|哈喽|早上好|下午好|晚上好|谢谢|多谢|感谢|好的|好哒|收到|明白|了解|知道了|ok|okay|hi|hello|hey|thanks|thank you|ping|继续|嗯|哦|哈哈)[！!。.?？\s]*$/i;

const IDENTITY_OR_ENV_RE =
  /^(?:请问|告诉我)?你(?:是|叫|用|用的是|在|再|知道你|目前在|现在在|当前在).{0,26}[吗嘛呢？?]?$/;

const GENERIC_CAPABILITY_RE =
  /^(?:请问)?你(?:可以|能够|能|会|支持)(?:写代码|编程|改代码|看代码|干活|做什么|干什么|干嘛|使用什么|用什么).{0,10}[吗嘛呢？?]?$/;

const ENGINEERING_INTENT_CN_RE =
  /写代码|编写|实现|开发|新增|添加|创建|改造|重构|优化|修复|修\s*bug|排查|调试|补全|迁移|接入|集成|封装|拆分|升级|部署|打包|写个|做一个|做个|脚本|单测|单元测试|集成测试|测试|完善|修改|改动|更新|审查|评审|巡检|检索|全面检查|全局检查|深度分析|架构|设计方案|分析代码|代码审查|找\s*bug|查\s*bug|检查\s*bug|安全审计|性能分析|梳理整个|遍历|批量|多文件|完整实现|逐一修改/;

const ENGINEERING_INTENT_EN_RE =
  /\b(?:implement|build|create|add|refactor|fix|debug|test|migrate|integrate|optimize|develop|write\s+code|update|modify|upgrade|deploy|review|audit|inspect|analyze|architecture|codebase|scan|investigate|diagnose|benchmark|script|patch|rewrite)\b/i;

const SOURCE_FILE_RE =
  /\b[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|cpp|cc|c|h|hpp|vue|svelte|css|scss|html|sql|sh|json|yaml|yml|toml)\b/i;

const LIST_ITEM_RE = /^\s*(?:\d+[.)]|[-*•])\s+\S/gm;

export function shouldEncouragePlan(opts: {
  prompt: string;
  mode: TaskMode;
  notifyParent?: boolean;
}): boolean {
  const prompt = (opts.prompt || '').trim();
  if (!prompt) return false;
  if (prompt.includes(SUPERVISOR_PLAN_HINT_PREFIX)) return false;

  // Never inject on trivial greetings or brief capability/identity chitchat
  if (TRIVIAL_CHAT_RE.test(prompt)) return false;
  if (
    prompt.length <= 42 &&
    !prompt.includes('\n') &&
    (IDENTITY_OR_ENV_RE.test(prompt) || GENERIC_CAPABILITY_RE.test(prompt))
  ) {
    return false;
  }

  const hasEngineeringIntent = ENGINEERING_INTENT_CN_RE.test(prompt) || ENGINEERING_INTENT_EN_RE.test(prompt);

  // Tasks delegated by Antigravity itself (notifyParent !== false):
  // almost always real coding / review / investigation work unless very short trivial probe
  if (opts.notifyParent !== false) {
    if (hasEngineeringIntent) return true;
    if (prompt.length >= 24) return true;
    if (SOURCE_FILE_RE.test(prompt)) return true;
    return false;
  }

  // Direct side-panel conversations (notifyParent === false):
  // inject for coding, large review, multi-step, or substantial tasks; keep simple Q&A clean
  if (hasEngineeringIntent) return true;
  if (prompt.length >= 90) return true;
  const listMatches = prompt.match(LIST_ITEM_RE);
  if (listMatches && listMatches.length >= 2) return true;
  if (opts.mode === 'read-only' && prompt.length >= 20) return true;
  if (SOURCE_FILE_RE.test(prompt) && prompt.length >= 20) return true;

  return false;
}

export function buildDispatchedPrompt(opts: {
  executor: Executor;
  prompt: string;
  mode: TaskMode;
  notifyParent?: boolean;
}): string {
  if (!shouldEncouragePlan(opts)) return opts.prompt;
  if (opts.executor === 'codex') {
    return (
      `${SUPERVISOR_PLAN_HINT_PREFIX}本任务涉及代码实现或深度分析。若当前工具列表有 update_plan 请调用它维护 3–6 条简洁步骤计划；若没有 update_plan，请在开始与每步完成时直接在简短过程说明中输出规范 Markdown 进度清单（使用 - [x] / - [~] / - [ ] 标明 3–6 个核心步骤，每步完成后更新对应项为 - [x]、下一步为 - [~]，完成前全部更新为 - [x]）。】\n\n` +
      opts.prompt
    );
  }
  return (
    `${SUPERVISOR_PLAN_HINT_PREFIX}本任务涉及代码实现或深度分析。若当前环境提供 todowrite / Todo 工具，请先建立 3–6 条简洁 Todo 清单并在每步推进时实时更新状态；若无 Todo 工具，请在开始与每步完成时输出规范 Markdown 进度清单（使用 - [x] / - [~] / - [ ] 标明 3–6 个核心步骤，每步完成后更新对应项为 - [x]、下一步为 - [~]，完成前全部更新为 - [x]）。】\n\n` +
    opts.prompt
  );
}

export function stripSupervisorPromptPrefix(text: string): string {
  if (!text) return '';
  return text
    .replace(/^\[只读审查模式：[^\]]*\]\s*/s, '')
    .replace(/^【Agent监管器进度提示：[^】]*】\s*/s, '')
    .replace(/^\[只读审查模式：[^\]]*\]\s*/s, '')
    .trim();
}
