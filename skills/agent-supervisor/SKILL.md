---
name: agent-supervisor
description: 使用 Agent监管器（Agent Supervisor）向本机 Codex 或 OpenCode 派发编码、重构、测试、脚本与代码审查任务，在 Antigravity 侧边栏实时查看进度、Diff 代码审查、上下文长度、额度，并进行插队纠偏、续跑与审批交互。
---

# Agent监管器派单与代码审查工作流

使用已注册的 `agent-supervisor` MCP 工具（`open_supervisor`、`continue_task`、`steer_task`、`reply_question`、`cancel_task`、`get_task_status`、`get_task_diff`、`set_executor`、`list_models`）调度本机 **Codex** 或 **OpenCode**，同时保持它们原有的全部原生配置与能力不变。`clear_sessions`、`apply_worktree`、`delete_task` 等破坏性操作仅在侧边栏面板内由用户二次确认执行，不对模型开放。

## 1. 派单前准备

- 派单前向用户简明说明：**目标**、**工作目录 (`cwd`)**、**涉及文件范围**与**验收标准（如测试/构建命令）**。
- 写代码/重构/修 Bug/补测试使用 `mode="write"`；架构评审、代码审计、只读分析使用 `mode="read-only"`。
- 要求执行器在结束时回报：改动文件清单、执行的验证命令及结果、残留风险或待确认事项。
- 如用户需要特定模型、思考强度或 OpenCode Agent，可先调用 `list_models` 获取本机真实的模型 ID、支持的思考档位（`low`/`medium`/`high`/`xhigh`/`max`/`ultra`/`persistent`）及 OpenCode Agent 列表，**不要凭空猜测模型 ID**。

## 2. 执行器切换与模型/思考强度

- 当用户明确点名「派给 Codex」或「派给 OpenCode」时，先调用 `set_executor` 或在 `open_supervisor` 传入 `executor`。
- 默认遵循用户在侧边栏或本机 CLI 中的模型配置；只有当用户点名模型或要求切换时才传 `model`。
- 根据任务复杂度合理选择 `effort`（若用户已在面板固定或明确指定，优先遵从用户选择）：
  - `low`：机械重命名、格式化、简单样板
  - `medium`（默认）：常规脚本、单模块修 Bug、补充单测
  - `high`：跨多文件重构、疑难排错、复杂逻辑实现
  - `xhigh` / `max` / `ultra`：核心算法、安全鉴权、高风险并发（仅在所选模型支持时使用）
- Codex 的 `codex_speed`（`fast` / `standard` / `inherit`）可由模型传参；**沙盒/审批权限与 OpenCode Agent 只能由用户在侧边栏权限按钮 / Agent 选择器里设置**（`save_settings` 仅面板可用），模型不得尝试传 `codex_sandbox` / `codex_approval` / `opencode_agent` 提权。
- OpenCode 的原生 Agent（`build` / `plan` / `general` / `explore` 等）及全部本机已安装的插件、MCP、技能与斜杠命令由用户在侧边栏切换，或按任务 `mode="read-only"` 由插件自动使用只读 Agent。

## 3. 提交任务与并发隔离

- 调用 `open_supervisor` 提交新任务，传入唯一的 ASCII `dispatch_id`（例如 `feat-auth-01`）、聚焦的 `prompt` 和绝对路径 `cwd`；工具会自动打开/刷新侧边栏的 **Agent监管器** 面板。
- Git 写任务默认使用 `workspace_mode="auto"`（空闲时原地编辑，并发写入自动切入隔离 Git Worktree）；高风险重构或并行写任务可主动传 `workspace_mode="worktree"`。
- 如果 `open_supervisor` 返回 `status="pending"`，说明当前处于「询问执行器」模式且 Codex 与 OpenCode 均可用——请提示用户在右侧 **Agent监管器** 面板点选执行器启动，不要重复派单。
- 仅查看或打开面板（不派单）时，直接调用 `open_supervisor`（可只传 `cwd`），不传 `prompt`。

## 4. 完成自动通知（禁止轮询省 Token）

- **严禁定时轮询或循环查进度**：派单返回 `running` 或 `pending` 后，**不要使用 `schedule` 定时器轮询，也不要反复调用 `get_task_status` 盯着进度**，避免浪费主对话 Token。
- 派单后简明告诉用户：任务已派发给 Codex / OpenCode，可在右侧 **Agent监管器** 面板实时查看过程；然后**直接结束当前回合，等待任务完成后自动通知**。
- 当收到 `[Agent监管器任务完成报告]` 时，消息中已附带完整任务信息（状态、模型、思考强度、耗时、执行计划进度、关键执行步骤、改动文件清单、上下文用量与执行器详细输出），直接进入第 6 节的 Diff 审查与总结交付即可。
- 对于代码实现、多文件改造或大规模审查等非简单闲聊任务，监管器会在派发时自动轻量引导 Codex（`update_plan`）与 OpenCode（`todowrite` / Markdown 进度清单）维护真实步骤清单，便于侧边栏实时呈现精确进度百分比。
- 当收到 `[Agent监管器审批/提问通知]` 时，完整向用户展示问题与选项，等用户拍板后再调 `reply_question`。
- 仅在用户主动询问「现在进度如何」或未启用完成通知 Sidecar 且用户要求检查结果时，才按需调用一次 `get_task_status`。

## 5. 运行中干预、多轮续跑与审批

- **中途插队纠偏**：任务运行中发现方向偏差，调用 `steer_task`（支持 `delivery_mode="steer"` 立刻插队或 OpenCode 的 `"queue"` 排队；若任务刚跑完自动无缝续跑）。
- **审批与提问**：当 `pending_questions` 非空时，**必须完整向用户展示问题与选项，由用户本人决定**，绝不代用户批准命令或文件修改；用户答复后再调用 `reply_question`。
- **多轮追问 / 换模重试**：任务完成后需要继续修改或换模型重试，调用 `continue_task`（传入原 `parent_dispatch_id`，会沿用同一原生会话与工作目录）。
- **中止任务**：用户要求停止时，立即调用 `cancel_task`。

## 6. Diff 代码审查与验收（必做）

- 任务完成后，**必须**调用 `get_task_diff`（传入 `dispatch_id`）审查所有新增/修改/删除文件的红绿 Diff，并在实际 `workdir` 中核验关键测试或构建结果。
- 若任务运行在隔离 Worktree 中，请提醒用户在右侧 **Agent监管器** 侧边栏点击「应用回主目录 / 丢弃 Worktree」并二次确认（`apply_worktree` 对模型隐藏，不可直接调用）。
- 需要清理当前对话与当前工作目录的插件会话（及对应的 Codex/OpenCode 原生会话）时，请引导用户在侧边栏「会话管理」中二次确认清理（`clear_sessions` 对模型隐藏；清理严格限定当前 Antigravity 对话与当前目录，自动跳过运行中任务，绝不触碰其他对话、其他目录、外部应用会话或配置/登录态）。
- 用用户的语言简洁汇报：完成情况、核心 Diff 审查结论、验证结果，以及任何需要用户决策的待办项。
