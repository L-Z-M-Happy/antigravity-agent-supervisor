import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { RESOURCE_MIME_TYPE, RESOURCE_URI_META_KEY } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { SupervisorCoordinator, type CallScope } from './coordinator.js';
import type {
  CodexApproval,
  CodexSandbox,
  CodexSpeed,
  DefaultExecutor,
  Executor,
  ModelPolicy,
  TaskMode,
  WorkspaceMode,
} from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const APP_URI = 'ui://agent-supervisor/app.html';

const PANE_META: Record<string, unknown> = {
  ui: { resourceUri: APP_URI },
  [RESOURCE_URI_META_KEY]: APP_URI,
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Agent监管器', hideFloatingComposer: true },
      { type: 'global', title: 'Agent监管器' },
    ],
  },
};

const MODEL_AND_APP_META: Record<string, unknown> = { ui: { visibility: ['model', 'app'] } };
const APP_ONLY_META: Record<string, unknown> = { ui: { visibility: ['app'] } };
const attachmentsSchema = z
  .array(
    z.object({
      name: z.string().min(1).max(255),
      data: z.string(),
    }),
  )
  .optional()
  .describe('侧边栏上传的附件，包含原文件名和 Base64 内容（不限制数量与总大小）。');

function requireScope(args: { conversation_id?: string; cwd?: string }, requireCwd = false): CallScope {
  const conversationId = (args.conversation_id || '').trim();
  if (!conversationId) throw new Error('缺少 conversation_id，已拒绝跨对话访问。');
  const cwd = (args.cwd || '').trim();
  if (requireCwd && !cwd) throw new Error('缺少 cwd，已拒绝跨目录访问。');
  return { conversationId, cwd: cwd || undefined };
}

const coordinator = new SupervisorCoordinator();

const server = new McpServer(
  {
    name: 'agent-supervisor',
    version: '1.0.0',
  },
  {
    instructions:
      'Agent监管器 (Agent Supervisor) dispatches and supervises local Codex and OpenCode tasks with live progress, ' +
      'unified Diff code review, model/thinking selection, context length monitoring & compaction, and quota tracking. ' +
      'Use open_supervisor to open the side pane or launch a new scoped task, continue_task to follow up in the same ' +
      'session, steer_task to inject mid-turn guidance, reply_question for user decisions/approvals, cancel_task to ' +
      'stop a run, get_task_status and get_task_diff to inspect progress and diffs, set_executor to switch between ' +
      'codex and opencode, and list_models to read live models, reasoning efforts, and OpenCode agents/commands.',
  },
);

function okResult(text: string, structured: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text }],
    structuredContent: structured,
  };
}

function errResult(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: 'text' as const, text: msg }],
    structuredContent: { error: msg },
    isError: true,
  };
}

function readAppHtml(): string {
  const override = process.env.AGENT_SUPERVISOR_UI_HTML?.trim();
  const target = override && fs.existsSync(override) ? override : path.join(PLUGIN_ROOT, 'ui', 'app.html');
  if (!fs.existsSync(target)) {
    return '<!doctype html><html><body><p>Agent监管器 UI 尚未构建，请运行 npm run build。</p></body></html>';
  }
  return fs.readFileSync(target, 'utf8');
}

function addTool<T extends z.ZodRawShape>(
  name: string,
  config: {
    title: string;
    description: string;
    schema: T;
    meta: Record<string, unknown>;
    annotations?: {
      readOnlyHint?: boolean;
      destructiveHint?: boolean;
      idempotentHint?: boolean;
      openWorldHint?: boolean;
    };
  },
  handler: (args: z.infer<z.ZodObject<T>>) => Promise<ReturnType<typeof okResult> | ReturnType<typeof errResult>>,
) {
  // Enforce Antigravity's 64-char namespaced tool name limit: mcp_agent-supervisor_hub_<name>
  if (`mcp_agent-supervisor_hub_${name}`.length > 64) {
    throw new Error(`Tool name exceeds 64-character Antigravity limit: ${name}`);
  }
  (server.registerTool as (name: string, cfg: Record<string, unknown>, cb: (args: unknown) => Promise<unknown>) => unknown)(
    name,
    {
      title: config.title,
      description: config.description,
      inputSchema: config.schema,
      annotations: config.annotations,
      _meta: config.meta,
    },
    (rawArgs: unknown) => handler((rawArgs ?? {}) as z.infer<z.ZodObject<T>>),
  );
}

// ── UI Resource ──────────────────────────────────────────────────────────────
server.registerResource(
  'Agent监管器 面板',
  APP_URI,
  {
    description: 'Agent监管器交互面板（支持 Codex 与 OpenCode 任务监控、Diff 代码审查、选模与思考强度、上下文与额度）。',
    mimeType: RESOURCE_MIME_TYPE,
    _meta: { ui: { prefersBorder: false } },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: readAppHtml(),
        _meta: { ui: { prefersBorder: false } },
      },
    ],
  }),
);

// ── 1. open_supervisor (Model + App + Side-pane & Global Entrypoint) ─────────
addTool(
  'open_supervisor',
  {
    title: 'Agent监管器',
    description:
      '打开 Agent监管器 侧边栏面板，或向本机 Codex / OpenCode 派发一个新的任务。' +
      '没有消息和附件时仅打开/刷新面板；传入消息或附件时派单（若本对话处于“询问”模式且双执行器均可用，将在侧边栏等待用户点选 Codex 或 OpenCode）。' +
      '新任务请传唯一 dispatch_id；重试同一请求沿用原 dispatch_id。',
    schema: {
      conversation_id: z.string().optional().describe('当前 Antigravity 对话 ID（Hook 会自动注入）。'),
      dispatch_id: z.string().optional().describe('唯一任务 ID；省略时自动生成。重试同一请求请沿用原 ID。'),
      prompt: z.string().optional().describe('派发给执行器的明确任务指令；可单独发送附件。'),
      attachments: attachmentsSchema,
      cwd: z.string().optional().describe('目标工作区绝对路径。'),
      executor: z.enum(['', 'codex', 'opencode']).optional().describe('显式指定本单执行器（codex 或 opencode）；留空遵循本对话设定。'),
      mode: z.enum(['write', 'read-only']).optional().describe('任务模式：write（写代码）或 read-only（只读审查）。'),
      model: z.string().optional().describe('可选模型 ID 覆盖（Codex 如 gpt-6.3-astra；OpenCode 如 provider/model）。'),
      effort: z.string().optional().describe('思考/推理强度（如 low / medium / high / xhigh / max / ultra / persistent）。'),
      codex_speed: z.enum(['inherit', 'standard', 'fast']).optional().describe('Codex 速度档位：fast / standard / inherit。'),
      workspace_mode: z.enum(['auto', 'worktree', 'in-place']).optional().describe('Git 写任务工作区模式：auto / worktree / in-place。'),
      notify_parent: z.boolean().optional().describe('任务完成后是否自动推送详细报告到 Antigravity 主对话（默认 true；侧边栏用户手动单独对话时传 false）。'),
    },
    meta: PANE_META,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async (args) => {
    try {
      const cid = args.conversation_id || '';
      if (args.cwd) coordinator.rememberCwd(cid, args.cwd);
      if (args.prompt?.trim() || args.attachments?.length) {
        const receipt = await coordinator.submitDispatch({
          conversationId: cid,
          dispatchId: args.dispatch_id,
          prompt: args.prompt || '',
          attachments: args.attachments,
          cwd: args.cwd,
          executor: (args.executor || '') as Executor | '',
          mode: (args.mode || 'write') as TaskMode,
          model: args.model,
          effort: args.effort,
          codexSpeed: args.codex_speed as CodexSpeed | undefined,
          workspaceMode: args.workspace_mode as WorkspaceMode | undefined,
          notifyParent: args.notify_parent,
        });
        const snap = await coordinator.buildSnapshot({
          conversationId: cid,
          cwd: args.cwd,
          focusDispatchId: receipt.dispatchId,
        });
        return okResult(
          `${receipt.message}\n回执文件：${receipt.receiptFile}（dispatch_id=${receipt.dispatchId}）`,
          { ...snap, receipt },
        );
      }
      const snap = await coordinator.buildSnapshot({
        conversationId: cid,
        cwd: args.cwd,
        focusDispatchId: args.dispatch_id,
      });
      const runningCount = snap.tasks.filter((t) => t.status === 'running').length;
      const summary =
        `Agent监管器已就绪（Codex: ${snap.executors.codex.available ? snap.executors.codex.version || '可用' : '未安装'}，` +
        `OpenCode: ${snap.executors.opencode.available ? snap.executors.opencode.version || '可用' : '未安装'}，` +
        `当前任务 ${snap.tasks.length} 项，运行中 ${runningCount} 项）。`;
      return okResult(summary, snap as unknown as Record<string, unknown>);
    } catch (err) {
      return errResult(err);
    }
  },
);

// ── 2. continue_task ─────────────────────────────────────────────────────────
addTool(
  'continue_task',
  {
    title: '回复并继续任务',
    description: '在已结束任务的同一原生会话和工作目录中继续多轮追问或换模重试。运行中任务请使用 steer_task。',
    schema: {
      parent_dispatch_id: z.string().describe('已结束的父任务 dispatch_id。'),
      reply: z.string().describe('继续发送给执行器的后续要求或追问。'),
      attachments: attachmentsSchema,
      dispatch_id: z.string().optional().describe('新的子任务 ID，留空自动生成。'),
      conversation_id: z.string().optional().describe('当前 Antigravity 对话 ID。'),
      cwd: z.string().optional().describe('当前工作目录绝对路径。'),
      model: z.string().optional().describe('可选，本次续跑切换的新模型 ID。'),
      effort: z.string().optional().describe('可选，本次续跑使用的思考强度。'),
      codex_speed: z.enum(['inherit', 'standard', 'fast']).optional().describe('可选，Codex 速度覆盖。'),
      notify_parent: z.boolean().optional().describe('续跑完成后是否通知 Antigravity 主对话（默认 true；侧边栏用户手动对话时传 false）。'),
    },
    meta: MODEL_AND_APP_META,
  },
  async (args) => {
    try {
      const receipt = await coordinator.continueDispatch({
        parentDispatchId: args.parent_dispatch_id,
        conversationId: args.conversation_id || '',
        cwd: args.cwd,
        reply: args.reply,
        attachments: args.attachments,
        dispatchId: args.dispatch_id,
        model: args.model,
        effort: args.effort,
        codexSpeed: args.codex_speed as CodexSpeed | undefined,
        notifyParent: args.notify_parent,
      });
      return okResult(receipt.message, { receipt });
    } catch (err) {
      return errResult(err);
    }
  },
);

// ── 3. steer_task ────────────────────────────────────────────────────────────
addTool(
  'steer_task',
  {
    title: '中途插队纠偏',
    description: '向正在运行中的 Codex 或 OpenCode 任务注入插队指令（steer）或排队指令（queue）。若任务刚结束且 fallback=continue，会自动无缝续跑。',
    schema: {
      dispatch_id: z.string().describe('目标任务 dispatch_id。'),
      message: z.string().describe('要送达的补充指令或纠偏内容。'),
      attachments: attachmentsSchema,
      conversation_id: z.string().optional().describe('当前 Antigravity 对话 ID。'),
      cwd: z.string().optional().describe('当前工作目录绝对路径。'),
      delivery_mode: z.enum(['steer', 'queue']).optional().describe('投递方式：steer（立刻插队）或 queue（当前步骤结束后排队执行，OpenCode 原生支持）。'),
      fallback: z.enum(['continue', 'fail']).optional().describe('任务已结束时的策略：continue（自动续跑）或 fail（报错）。'),
      notify_parent: z.boolean().optional().describe('若触发自动续跑，完成后是否通知 Antigravity 主对话（默认 true；侧边栏手动输入时传 false）。'),
    },
    meta: MODEL_AND_APP_META,
  },
  async (args) => {
    try {
      const res = await coordinator.steerDispatch({
        dispatchId: args.dispatch_id,
        conversationId: args.conversation_id || '',
        cwd: args.cwd,
        message: args.message,
        attachments: args.attachments,
        deliveryMode: args.delivery_mode,
        fallback: args.fallback || 'continue',
        notifyParent: args.notify_parent,
      });
      return okResult(res.message, res);
    } catch (err) {
      return errResult(err);
    }
  },
);

// ── 4. reply_question ────────────────────────────────────────────────────────
addTool(
  'reply_question',
  {
    title: '回复执行器审批或提问',
    description: '将用户本人的决定转发给 Codex 或 OpenCode 的待处理审批/提问。绝不可未经用户同意自行审批。',
    schema: {
      question_id: z.string().describe('待处理问题的 question_id。'),
      answers: z.union([z.string(), z.record(z.string(), z.array(z.string()))]).describe('用户的决定或回答内容（审批必须严格为 accept/acceptForSession/decline、once/always/reject 或 turn/session/decline）。'),
      conversation_id: z.string().optional().describe('当前对话 ID。'),
      cwd: z.string().optional().describe('当前工作目录绝对路径。'),
    },
    meta: MODEL_AND_APP_META,
  },
  async (args) => {
    try {
      const res = await coordinator.replyQuestion(args.question_id, args.answers, {
        conversationId: args.conversation_id,
        cwd: args.cwd,
      });
      return okResult(res.message, res);
    } catch (err) {
      return errResult(err);
    }
  },
);

// ── 5. cancel_task ───────────────────────────────────────────────────────────
addTool(
  'cancel_task',
  {
    title: '中止任务',
    description: '中止正在运行或待确认的 Codex / OpenCode 任务。',
    schema: {
      dispatch_id: z.string().describe('要中止的任务 dispatch_id。'),
      conversation_id: z.string().optional().describe('当前对话 ID。'),
      cwd: z.string().optional().describe('当前工作目录绝对路径。'),
      reason: z.string().optional().describe('中止原因。'),
    },
    meta: MODEL_AND_APP_META,
    annotations: { destructiveHint: true },
  },
  async (args) => {
    try {
      const res = await coordinator.cancelDispatch(args.dispatch_id, args.reason || '', {
        conversationId: args.conversation_id,
        cwd: args.cwd,
      });
      const text = res.stopping
        ? `已向执行器发送中止请求（${args.dispatch_id}），等待执行器确认停止…`
        : `任务 ${args.dispatch_id} 已停止（状态：${res.status}）。`;
      return okResult(text, res);
    } catch (err) {
      return errResult(err);
    }
  },
);

// ── 6. get_task_status ───────────────────────────────────────────────────────
addTool(
  'get_task_status',
  {
    title: '查询任务进度与回执',
    description: '读取指定任务的实时进度、状态、上下文用量、Diff 文件摘要、待处理问题以及分页的最终回复。',
    schema: {
      dispatch_id: z.string().describe('要查询的 dispatch_id。'),
      conversation_id: z.string().optional().describe('当前对话 ID。'),
      cwd: z.string().optional().describe('当前工作目录绝对路径。'),
      offset: z.number().int().min(0).optional().describe('最终回复的字符偏移量。'),
      limit: z.number().int().min(100).max(20000).optional().describe('本次返回的最终回复最大字符数（默认 4000）。'),
    },
    meta: MODEL_AND_APP_META,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  async (args) => {
    try {
      const rec = coordinator.assertDispatchAccess(args.dispatch_id, {
        conversationId: args.conversation_id,
        cwd: args.cwd,
      });
      const offset = args.offset ?? 0;
      const limit = args.limit ?? 4000;
      const page = rec.finalMessage.slice(offset, offset + limit);
      const questions = coordinator.store.listQuestionsForDispatch(rec.dispatchId).filter((q) => q.status === 'open');
      const payload = {
        dispatch_id: rec.dispatchId,
        executor: rec.executor,
        status: rec.status,
        mode: rec.mode,
        model: rec.model,
        effort: rec.effort,
        workdir: rec.workdir,
        workspace_kind: rec.workspaceKind,
        native_session_id: rec.nativeSessionId,
        events_count: rec.events.length,
        plan_steps: rec.planSteps || [],
        recent_events: rec.events.slice(-6).map((e) => ({ kind: e.kind, title: e.title, status: e.status })),
        diff_files: rec.diffs.map((d) => ({ path: d.path, kind: d.kind, additions: d.additions, deletions: d.deletions })),
        context_usage: rec.contextUsage,
        tokens: rec.tokens,
        pending_questions: questions,
        final_message_page: page,
        final_message_total_length: rec.finalMessage.length,
        has_more: offset + page.length < rec.finalMessage.length,
        error: rec.error,
      };
      return okResult(JSON.stringify(payload, null, 2), payload);
    } catch (err) {
      return errResult(err);
    }
  },
);

// ── 7. get_task_diff ─────────────────────────────────────────────────────────
addTool(
  'get_task_diff',
  {
    title: '读取代码审查 Diff',
    description: '获取指定任务（或工作目录）的完整统一红绿代码 Diff（含新增未跟踪文件、修改、删除、重命名与增删行统计），用于代码审查。',
    schema: {
      dispatch_id: z.string().optional().describe('要审查的任务 dispatch_id；省略时检查 cwd。'),
      cwd: z.string().optional().describe('当省略 dispatch_id 时要审查的 Git 工作区绝对路径。'),
      conversation_id: z.string().optional().describe('当前对话 ID。'),
    },
    meta: MODEL_AND_APP_META,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  async (args) => {
    try {
      const res = await coordinator.getTaskDiff(args.dispatch_id, args.cwd, args.conversation_id);
      const text =
        `${res.summary}\n\n` +
        res.files
          .slice(0, 15)
          .map((f) => `### ${f.path} (${f.kind}, +${f.additions}/-${f.deletions})\n\`\`\`diff\n${f.patch.slice(0, 4000)}\n\`\`\``)
          .join('\n\n');
      return okResult(text, res as unknown as Record<string, unknown>);
    } catch (err) {
      return errResult(err);
    }
  },
);

// ── 8. set_executor ──────────────────────────────────────────────────────────
addTool(
  'set_executor',
  {
    title: '切换本对话执行器',
    description: '将当前对话后续新任务的执行器切换为 codex、opencode 或 ask（首单询问）。',
    schema: {
      executor: z.enum(['codex', 'opencode', 'ask']).describe('目标执行器：codex / opencode / ask。'),
      conversation_id: z.string().optional().describe('当前对话 ID。'),
    },
    meta: MODEL_AND_APP_META,
    annotations: { idempotentHint: true },
  },
  async (args) => {
    try {
      const scope = requireScope({ conversation_id: args.conversation_id });
      const res = coordinator.saveSettings({
        conversationId: scope.conversationId,
        scope: 'chat',
        patch: { executor: args.executor as DefaultExecutor },
      });
      return okResult(`已将本对话默认执行器切换为：${args.executor}。`, res as unknown as Record<string, unknown>);
    } catch (err) {
      return errResult(err);
    }
  },
);

// ── 9. list_models ───────────────────────────────────────────────────────────
addTool(
  'list_models',
  {
    title: '查看可用模型与原生能力',
    description: '实时读取本机 Codex 和 OpenCode 的所有可用模型、支持的思考强度/变体、上下文窗口上限、OpenCode Agents/斜杠命令，以及实时额度与统计。',
    schema: {
      executor: z.enum(['all', 'codex', 'opencode']).optional().describe('查询范围：all / codex / opencode（默认 all）。'),
      cwd: z.string().optional().describe('工作区绝对路径，用于加载项目级配置。'),
      conversation_id: z.string().optional().describe('当前对话 ID。'),
      refresh: z.boolean().optional().describe('是否强制忽略缓存重新拉取。'),
    },
    meta: MODEL_AND_APP_META,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  async (args) => {
    try {
      const scope = args.executor || 'all';
      const dir = coordinator.resolveActiveCwd(args.conversation_id || '', args.cwd);
      const out: Record<string, unknown> = {};
      if (scope === 'all' || scope === 'codex') {
        const cx = await coordinator.codex.inspect(dir, Boolean(args.refresh));
        out.codex = {
          status: cx.status,
          models: cx.models,
          quota: cx.quota,
        };
      }
      if (scope === 'all' || scope === 'opencode') {
        const oc = await coordinator.opencode.inspect(dir, Boolean(args.refresh));
        out.opencode = {
          status: oc.status,
          models: oc.models,
          capabilities: oc.capabilities,
          quota: oc.quota,
          stats7d: oc.stats7d,
        };
      }
      return okResult(JSON.stringify(out, null, 2), out);
    } catch (err) {
      return errResult(err);
    }
  },
);

// ═════════════════════════════════════════════════════════════════════════════
// APP-ONLY PANEL TOOLS (hidden from LLM, invoked directly by the sidebar UI)
// ═════════════════════════════════════════════════════════════════════════════

addTool(
  'poll_state',
  {
    title: '轮询监管器面板状态',
    description: 'Panel-UI-only: 增量轮询面板快照，指纹未变时返回 changed=false。',
    schema: {
      conversation_id: z.string().optional(),
      history_scope: z.enum(['current', 'all']).optional(),
      query: z.string().optional(),
      cwd: z.string().optional(),
      focus_dispatch_id: z.string().optional(),
      last_fingerprint: z.string().optional(),
      refresh_capabilities: z.boolean().optional(),
    },
    meta: APP_ONLY_META,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  async (args) => {
    try {
      const snap = await coordinator.buildSnapshot({
        conversationId: args.conversation_id,
        historyScope: args.history_scope,
        query: args.query,
        cwd: args.cwd,
        focusDispatchId: args.focus_dispatch_id,
        lastFingerprint: args.last_fingerprint,
        refreshCapabilities: args.refresh_capabilities,
      });
      return okResult(snap.changed ? 'updated' : 'unchanged', snap as unknown as Record<string, unknown>);
    } catch (err) {
      return errResult(err);
    }
  },
);

addTool(
  'save_settings',
  {
    title: '保存面板配置',
    description: 'Panel-UI-only: 保存本对话或全局默认配置（执行器、模型、思考强度、Codex 速度/沙盒/审批、OpenCode Agent、工作区隔离模式）。',
    schema: {
      conversation_id: z.string().optional(),
      scope: z.enum(['chat', 'global']).default('chat'),
      executor: z.enum(['ask', 'codex', 'opencode']).optional(),
      workspace_mode: z.enum(['auto', 'worktree', 'in-place']).optional(),
      codex_policy: z.enum(['inherit', 'custom']).optional(),
      codex_model: z.string().optional(),
      codex_effort: z.string().optional(),
      codex_speed: z.enum(['inherit', 'standard', 'fast']).optional(),
      codex_sandbox: z.enum(['inherit', 'read-only', 'workspace-write', 'danger-full-access']).optional(),
      codex_approval: z.enum(['inherit', 'untrusted', 'on-request', 'never']).optional(),
      opencode_policy: z.enum(['inherit', 'custom']).optional(),
      opencode_model: z.string().optional(),
      opencode_variant: z.string().optional(),
      opencode_agent: z.string().optional(),
    },
    meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const patch: Record<string, unknown> = {};
      if (args.executor !== undefined) patch.executor = args.executor as DefaultExecutor;
      if (args.workspace_mode !== undefined) patch.workspaceMode = args.workspace_mode as WorkspaceMode;
      if (args.codex_policy !== undefined) patch.codexPolicy = args.codex_policy as ModelPolicy;
      if (args.codex_model !== undefined) patch.codexModel = args.codex_model;
      if (args.codex_effort !== undefined) patch.codexEffort = args.codex_effort;
      if (args.codex_speed !== undefined) patch.codexSpeed = args.codex_speed as CodexSpeed;
      if (args.codex_sandbox !== undefined) patch.codexSandbox = args.codex_sandbox as CodexSandbox;
      if (args.codex_approval !== undefined) patch.codexApproval = args.codex_approval as CodexApproval;
      if (args.opencode_policy !== undefined) patch.opencodePolicy = args.opencode_policy as ModelPolicy;
      if (args.opencode_model !== undefined) patch.opencodeModel = args.opencode_model;
      if (args.opencode_variant !== undefined) patch.opencodeVariant = args.opencode_variant;
      if (args.opencode_agent !== undefined) patch.opencodeAgent = args.opencode_agent;

      const scope = requireScope({ conversation_id: args.conversation_id });
      const res = coordinator.saveSettings({
        conversationId: scope.conversationId,
        scope: args.scope || 'chat',
        patch,
      });
      return okResult('设置已保存', res as unknown as Record<string, unknown>);
    } catch (err) {
      return errResult(err);
    }
  },
);

addTool(
  'confirm_pending',
  {
    title: '确认待派单执行器',
    description: 'Panel-UI-only: 在侧边栏为等待选择执行器的任务选定 Codex 或 OpenCode 并启动。',
    schema: {
      dispatch_id: z.string(),
      executor: z.enum(['codex', 'opencode']),
      conversation_id: z.string().optional().describe('当前对话 ID。'),
      cwd: z.string().optional().describe('当前工作目录绝对路径。'),
    },
    meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const scope = requireScope({ conversation_id: args.conversation_id, cwd: args.cwd });
      const receipt = await coordinator.confirmPendingDispatch(args.dispatch_id, args.executor, scope);
      return okResult(receipt.message, { receipt });
    } catch (err) {
      return errResult(err);
    }
  },
);

addTool(
  'compact_context',
  {
    title: '压缩上下文',
    description: 'Panel-UI-only: 在 Codex 或 OpenCode 原生会话中触发上下文压缩（Codex 运行中支持排队与取消）。',
    schema: {
      dispatch_id: z.string(),
      action: z.enum(['start', 'queue', 'cancel']).default('start'),
      conversation_id: z.string().optional().describe('当前对话 ID。'),
      cwd: z.string().optional().describe('当前工作目录绝对路径。'),
    },
    meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const scope = requireScope({ conversation_id: args.conversation_id, cwd: args.cwd });
      const res = await coordinator.compactContext(args.dispatch_id, args.action || 'start', scope);
      return okResult(res.message, res);
    } catch (err) {
      return errResult(err);
    }
  },
);

addTool(
  'fork_session',
  {
    title: '分叉会话',
    description: 'Panel-UI-only: 从当前 Codex 或 OpenCode 原生会话分叉出新分支会话。',
    schema: {
      dispatch_id: z.string(),
      conversation_id: z.string().optional().describe('当前对话 ID。'),
      cwd: z.string().optional().describe('当前工作目录绝对路径。'),
    },
    meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const scope = requireScope({ conversation_id: args.conversation_id, cwd: args.cwd });
      const res = await coordinator.forkSession(args.dispatch_id, scope);
      return okResult(`已分叉出新会话 ${res.newSessionId}`, res);
    } catch (err) {
      return errResult(err);
    }
  },
);

addTool(
  'run_opencode_action',
  {
    title: '执行 OpenCode 原生命令或回滚',
    description: 'Panel-UI-only: 在 OpenCode 会话中运行原生斜杠命令（/review、/init、/goal 等）或执行文件回滚（stage/commit/clear）。',
    schema: {
      dispatch_id: z.string(),
      action: z.enum(['command', 'revert_stage', 'revert_commit', 'revert_clear']),
      command_name: z.string().optional(),
      command_args: z.string().optional(),
      conversation_id: z.string().optional().describe('当前对话 ID。'),
      cwd: z.string().optional().describe('当前工作目录绝对路径。'),
    },
    meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const scope = requireScope({ conversation_id: args.conversation_id, cwd: args.cwd });
      const res = await coordinator.runOpenCodeAction({
        dispatchId: args.dispatch_id,
        action: args.action,
        commandName: args.command_name,
        commandArgs: args.command_args,
        conversationId: scope.conversationId,
        cwd: scope.cwd,
      });
      return okResult(res.message, res);
    } catch (err) {
      return errResult(err);
    }
  },
);

addTool(
  'delete_task',
  {
    title: '删除单条会话与任务记录',
    description: 'Panel-UI-only: 删除当前反重力对话与当前目录下的一条已结束插件会话（支持同步从 Codex / OpenCode 彻底清除对应原生会话并清理托管 Worktree）。',
    schema: {
      dispatch_id: z.string(),
      cleanup_worktree: z.boolean().optional(),
      delete_native: z.boolean().optional(),
      conversation_id: z.string().optional(),
      cwd: z.string().optional(),
    },
    meta: APP_ONLY_META,
    annotations: { destructiveHint: true },
  },
  async (args) => {
    try {
      // Destructive APP_ONLY tool: both conversation and directory scope are mandatory.
      const scope = requireScope({ conversation_id: args.conversation_id, cwd: args.cwd }, true);
      const res = await coordinator.deleteTask(
        args.dispatch_id,
        args.cleanup_worktree !== false,
        args.delete_native !== false,
        scope,
      );
      return okResult(res.message, res);
    } catch (err) {
      return errResult(err);
    }
  },
);

addTool(
  'clear_sessions',
  {
    title: '批量清除会话历史',
    description: '批量清除当前 Antigravity 对话与当前工作目录下由本插件创建的 Codex / OpenCode 对话记录，并可选同步删除对应的原生会话（绝不触碰其他对话、其他目录、外部应用会话、配置文件或运行中任务）。',
    schema: {
      scope: z.enum(['current_chat', 'executor', 'all']).default('current_chat').describe('清理范围（始终严格限定在当前反重力对话与当前目录内）。'),
      executor: z.enum(['all', 'codex', 'opencode']).optional().describe('目标执行器：all / codex / opencode。'),
      delete_native: z.boolean().optional().describe('是否同时从 Codex / OpenCode 原生数据库与 rollout 文件中真正清除本插件创建的对应会话（默认 true）。'),
      cleanup_worktrees: z.boolean().optional().describe('是否一并清理关联的托管 Git Worktree（默认 true）。'),
      conversation_id: z.string().optional().describe('当前 Antigravity 对话 ID。'),
      cwd: z.string().optional().describe('当前工作区目录绝对路径。'),
    },
    meta: APP_ONLY_META,
    annotations: { destructiveHint: true },
  },
  async (args) => {
    try {
      const scope = requireScope({ conversation_id: args.conversation_id, cwd: args.cwd }, true);
      const res = await coordinator.clearSessions({
        scope: args.scope || 'current_chat',
        conversationId: scope.conversationId,
        cwd: scope.cwd,
        executor: (args.executor || 'all') as Executor | 'all',
        deleteNative: args.delete_native !== false,
        cleanupWorktrees: args.cleanup_worktrees !== false,
      });
      return okResult(res.message, res);
    } catch (err) {
      return errResult(err);
    }
  },
);

addTool(
  'apply_worktree',
  {
    title: '应用或丢弃隔离 Worktree 改动',
    description: '将隔离 Git Worktree 中的任务改动安全预检并应用回主工作区（仅在用户明确确认后执行），或丢弃 Worktree。',
    schema: {
      dispatch_id: z.string().describe('运行在隔离 Worktree 中的任务 dispatch_id。'),
      action: z.enum(['apply', 'apply_and_cleanup', 'discard']).default('apply_and_cleanup').describe('操作：apply（应用并保留 Worktree）/ apply_and_cleanup（应用并清理 Worktree）/ discard（仅丢弃 Worktree）。'),
      conversation_id: z.string().optional().describe('当前对话 ID。'),
      cwd: z.string().optional().describe('当前工作目录绝对路径。'),
    },
    meta: APP_ONLY_META,
    annotations: { destructiveHint: true },
  },
  async (args) => {
    try {
      const scope = requireScope({ conversation_id: args.conversation_id, cwd: args.cwd }, true);
      const res = coordinator.applyWorktreeChanges(args.dispatch_id, args.action || 'apply_and_cleanup', scope);
      return okResult(res.message, res);
    } catch (err) {
      return errResult(err);
    }
  },
);

addTool(
  'get_session_history',
  {
    title: '读取会话完整历史消息',
    description: 'Panel-UI-only: 读取同一插件会话的多轮完整对话记录。',
    schema: {
      dispatch_id: z.string(),
      conversation_id: z.string().optional().describe('当前对话 ID。'),
      cwd: z.string().optional().describe('当前工作目录绝对路径。'),
    },
    meta: APP_ONLY_META,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  async (args) => {
    try {
      const scope = requireScope({ conversation_id: args.conversation_id, cwd: args.cwd });
      const res = coordinator.getSessionHistory(args.dispatch_id, scope);
      return okResult(`共 ${res.messages.length} 条历史消息`, res as unknown as Record<string, unknown>);
    } catch (err) {
      return errResult(err);
    }
  },
);

addTool(
  'stream_task',
  {
    title: '流式增量拉取单任务实时输出',
    description: 'Panel-UI-only: 极低延迟拉取单个运行中任务的实时流式回复、思考过程、命令输出与上下文进度（无变化时仅返回 minimal ack）。',
    schema: {
      dispatch_id: z.string(),
      last_revision: z.number().int().min(0).optional(),
      known_versions: z.record(z.string(), z.number()).optional().describe('客户端已持有的字段版本号，用于只回传发生变化的字段。'),
      conversation_id: z.string().optional().describe('当前对话 ID。'),
      cwd: z.string().optional().describe('当前工作目录绝对路径。'),
    },
    meta: APP_ONLY_META,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  async (args) => {
    try {
      const scope = requireScope({ conversation_id: args.conversation_id, cwd: args.cwd });
      const res = coordinator.getTaskStream(
        args.dispatch_id,
        args.last_revision ?? 0,
        scope,
        args.known_versions,
      );
      return okResult(res.changed ? 'delta' : 'same', res as unknown as Record<string, unknown>);
    } catch (err) {
      return errResult(err);
    }
  },
);

// ── Start stdio MCP transport ────────────────────────────────────────────────
let exitInProgress = false;
async function gracefulExit(): Promise<void> {
  if (exitInProgress) return;
  exitInProgress = true;
  try {
    await Promise.allSettled([
      coordinator.opencode.shutdownAndWait(1200),
      coordinator.codex.shutdownAndWait(800),
    ]);
  } catch {
    // ignore
  }
  try {
    coordinator.store.close();
  } catch {
    // ignore
  }
  process.exit(0);
}

process.once('SIGINT', () => void gracefulExit());
process.once('SIGTERM', () => void gracefulExit());
process.stdin.once('end', () => void gracefulExit());
process.stdin.once('close', () => void gracefulExit());

async function syncMcpRoots(): Promise<void> {
  try {
    if (!server.server.getClientCapabilities()?.roots) return;
    const res = await server.server.listRoots();
    const paths = (res.roots || [])
      .map((r) => {
        try {
          return r.uri?.startsWith('file://') ? fileURLToPath(r.uri) : '';
        } catch {
          return '';
        }
      })
      .filter(Boolean);
    if (paths.length > 0) coordinator.setWorkspaceRoots(paths);
  } catch {
    // Host does not support roots/list
  }
}

server.server.oninitialized = () => {
  // Do not spawn OpenCode/Codex subprocesses during Antigravity startup:
  // warm caches are served instantly on first panel request and refreshed lazily in the background.
  void syncMcpRoots();
};

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch(async (err) => {
  console.error('[agent-supervisor] fatal error:', err);
  try {
    await Promise.allSettled([
      coordinator.opencode.shutdownAndWait(1000),
      coordinator.codex.shutdownAndWait(600),
    ]);
  } catch {
    // ignore
  }
  process.exit(1);
});
