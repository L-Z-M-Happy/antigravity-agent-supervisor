---
name: agent-supervisor
description: 使用 Agent监管器（Agent Supervisor）向本机 Codex 或 OpenCode 派发编码、重构、测试、脚本与代码审查任务，在 Antigravity 侧边栏实时查看进度、Diff 代码审查、上下文长度、额度，并进行插队纠偏、续跑与审批交互。
---

# Agent监管器派单与代码审查工作流

使用已注册的 `agent-supervisor` MCP 工具（`open_supervisor`、`continue_task`、`steer_task`、`cancel_task`、`get_task_status`、`get_task_diff`、`set_executor`、`list_models`）调度本机 **Codex** 或 **OpenCode**，同时保持它们原有的全部原生配置与能力不变。`reply_question`、`save_settings`、`list_dispatch_conversations`、`clear_sessions`、`apply_worktree`、`delete_task` 等审批与破坏性操作仅在侧边栏面板内由用户本人确认执行，不对模型开放。

如需查看进程内存、调整全局资源模式或释放空闲服务，请引导用户点击顶部「资源监控」。默认均衡模式，OpenCode 探测后空闲 15 秒、任务后空闲 60 秒自动回收。资源控制和附件分块暂存仅限面板操作。

## 1. 派单前准备

- 派单前向用户简明说明：**目标**、**工作目录 (`cwd`)**、**涉及文件范围**与**验收标准（如测试/构建命令）**。
- 写代码/重构/修 Bug/补测试使用 `mode="write"`；架构评审、代码审计、只读分析使用 `mode="read-only"`。
- 要求执行器在结束时回报：改动文件清单、执行的验证命令及结果、残留风险或待确认事项。
- 如需了解本机当前已安装的模型目录、支持的思考档位或 OpenCode Agent 列表，可调用 `list_models` 只读查询。

## 2. 执行器切换与侧边栏全项设置（完全以侧边栏为准）

- 当用户明确点名「派给 Codex」或「派给 OpenCode」时，先调用 `set_executor` 或在 `open_supervisor` 传入 `executor`。
- **所有执行器详细参数完全以侧边栏当前设置为准**：包括 **模型、思考强度、Codex 速度档位、Codex 沙盒/审批权限、OpenCode Agent（`build` / `general` / `explore` / `plan`）与工作区隔离模式（`智能工作区` / `Worktree` / `原地目录`）**。Antigravity 调用 `open_supervisor` / `continue_task` 时**不要传 `model`、`effort`、`codex_speed` 或 `workspace_mode`**（服务端已强制忽略模型传入的覆盖参数，严格按用户在侧边栏的实时选择执行）。如果用户希望切换上述任一设置，提示用户在右侧 **Agent监管器** 侧边栏直接调整即可。
- 沙盒/审批权限、OpenCode Agent、模型与工作区模式均仅由用户在侧边栏面板操作（`save_settings` 仅面板可用），模型不得尝试传参覆写或提权。

## 3. 提交任务与并发隔离

- **同会话优先复用原则**：同一目录、同一执行器下的连续修改、追问、复审或修 Bug 闭环，**优先调用 `continue_task(parent_dispatch_id=...)` 复用已有原生会话**（可命中历史上下文缓存并保持侧边栏清爽，不要每轮都 `open_supervisor` 新开会话）。仅在以下情况才使用 `open_supervisor` 创建新会话：① 首次派单；② 需要并行执行；③ 切换另一执行器；④ 原会话上下文接近上限或切换到完全无关的新任务主题。
- 调用 `open_supervisor` 提交全新任务时，传入唯一的 ASCII `dispatch_id`（例如 `feat-auth-01`）、聚焦的 `prompt` 和绝对路径 `cwd`；工具会自动打开/刷新侧边栏的 **Agent监管器** 面板。
- Git 写任务的工作区隔离方式严格遵循侧边栏顶部工作区开关（默认 `智能工作区`：空闲时原地编辑，并发写入自动切入隔离 Git Worktree；也可在侧边栏切为 `Worktree` 或 `原地目录`）。
- 如果 `open_supervisor` 返回 `status="pending"`，请核对回执，可能需要用户选执行器或确认工作区外目录。请用户本人在面板中核对目录、模式和指令后操作。
- 仅查看或打开面板（不派单）时，直接调用 `open_supervisor`（可只传 `cwd`），不传 `prompt`。

## 4. 完成自动通知（禁止轮询省 Token）

- **严禁定时轮询或循环查进度**：派单返回 `running` 或 `pending` 后，**不要使用 `schedule` 定时器轮询，也不要反复调用 `get_task_status` 盯着进度**，避免浪费主对话 Token。
- 派单后简明告诉用户：任务已派发给 Codex / OpenCode，可在右侧 **Agent监管器** 面板实时查看过程；然后**直接结束当前回合，等待任务完成后自动通知**。
- 当收到 `[Agent监管器任务完成报告]` 时，消息中已附带任务摘要（状态、模型、思考强度、耗时、执行计划进度、关键执行步骤、改动文件清单、上下文用量与执行器详细输出），若回复被截断，使用 `get_task_status` 按 offset 分页补读，再进入第 6 节。
- 对于代码实现、多文件改造或大规模审查等非简单闲聊任务，监管器会在派发时自动轻量引导 Codex（`update_plan`）与 OpenCode（`todowrite` / Markdown 进度清单）维护真实步骤清单，便于侧边栏实时呈现精确进度百分比。
- 当收到 `[Agent监管器审批/提问通知]` 时，完整向用户展示问题与选项，请用户直接在右侧 **Agent监管器** 面板的审批卡片中点击确认或回复（`reply_question` 仅面板可用，严禁模型代审批）。
- 仅在用户主动询问「现在进度如何」或未启用完成通知 Sidecar 且用户要求检查结果时，才按需调用一次 `get_task_status`。

## 5. 运行中干预、多轮续跑与审批

- **中途插队纠偏**：任务运行中发现方向偏差，调用 `steer_task`（支持 `delivery_mode="steer"` 立刻插队或 OpenCode 的 `"queue"` 排队；若任务刚跑完自动无缝续跑）。
- **审批与提问**：当 `pending_questions` 非空时，**必须完整向用户展示问题与选项，请用户直接在右侧面板审批卡片中操作**，`reply_question` 对模型隐藏，绝不可代用户批准命令或文件修改。
- **多轮追问 / 换模重试**：任务完成后需要继续修改或换模型重试，调用 `continue_task`（传入原 `parent_dispatch_id`，会沿用同一原生会话与工作目录）。
- **中止任务**：用户要求停止时，立即调用 `cancel_task`。

## 6. Diff 代码审查与验收（必做）

- 任务完成后，**必须**调用 `get_task_diff`（传入 `dispatch_id`）检查本轮快照，并在实际 `workdir` 中核验关键测试或构建结果。若提示差异不完整、读取失败或计划仍有待办，向用户说明并主动核验。
- 若任务运行在隔离 Worktree 中，请提醒用户在右侧 **Agent监管器** 侧边栏点击「应用回主目录 / 丢弃 Worktree」并二次确认（`apply_worktree` 对模型隐藏，不可直接调用）。
- 清理派单时，引导用户点击右上角垃圾桶进入「会话管理」。默认仅管理当前反重力对话和目录。只有用户主动勾选「查看所有派单对话」，才可查看跨目录的插件派单摘要，再次确认后可清除所有派单记录。全局清理默认保留原生会话，可单独勾选同步清除本插件创建的原生会话。运行中任务及其关联记录、Worktree 文件、反重力聊天本身均保留。跨对话查看与清理仅由用户本人在面板操作。
- 用用户的语言简洁汇报：完成情况、核心 Diff 审查结论、验证结果，以及任何需要用户决策的待办项。
