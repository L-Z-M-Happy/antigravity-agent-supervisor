---
name: agent-supervisor
description: 使用 Agent监管器（Agent Supervisor）向本机 Codex 或 OpenCode 派发单项或多模型任务组，完成协同开发、独立论文审稿、代码审查、研究与测试，在 Antigravity 侧边栏实时查看进度、Diff 代码审查、上下文长度、额度，并进行插队纠偏、续跑与审批交互。
---

# Agent监管器派单与代码审查工作流

使用已注册的 `agent-supervisor` MCP 工具（`open_supervisor`、`continue_task`、`steer_task`、`cancel_task`、`get_task_status`、`get_task_diff`、`list_models`、`dispatch_batch`、`get_batch_status`）调度本机 **Codex** 或 **OpenCode**，同时保持它们原有的全部原生配置与能力不变。`reply_question`、`save_settings`、`list_dispatch_conversations`、`clear_sessions`、`apply_worktree`、`delete_task` 等审批与破坏性操作仅在侧边栏面板内由用户本人确认执行，不对模型开放。

如需查看进程内存、调整全局资源模式或释放空闲服务，请引导用户点击顶部「设置 → 资源监控」。默认均衡模式，OpenCode 探测后空闲 15 秒、任务后空闲 60 秒自动回收。资源控制和附件分块暂存仅限面板操作。

## 1. 派单前准备

- 派单前向用户简明说明：**目标**、**工作目录 (`cwd`)**、**涉及文件范围**与**验收标准（如测试/构建命令）**。
- 写代码/重构/修 Bug/补测试使用 `mode="write"`；架构评审、代码审计、只读分析使用 `mode="read-only"`。
- 要求执行器在结束时回报：改动文件清单、执行的验证命令及结果、残留风险或待确认事项。
- 如需了解本机当前已安装的模型目录、支持的思考档位或 OpenCode Agent 列表，可调用 `list_models` 只读查询。

## 2. 单项派单和多 Agent 协作

- 单项直接调用 `open_supervisor`，传唯一 ASCII `dispatch_id`、`executor`、绝对路径 `cwd`、`mode` 和 `prompt`。点名 Codex 或 OpenCode 时严格按用户指令。未点名时根据可用能力选择，确实无法决定时省略执行器，交给用户选择。没有默认执行器设置。
- 只打开面板时不传 `prompt`、附件或 `batch`。收到 `receipt.status="pending"` 等待用户核对。已点名的工作区外单项只需授权目录。
- 多 Agent 协作已内置，无需用户启用或配置模型白名单。明确要求多人、多个模型或独立并行工作时先查 `list_models`，核对目标目录的模型、思考档位、主 Agent 和会话设置。按用户要求的数量选择不同模型，名额不足时说明情况，不能用同一模型冒充多个模型。
- 首选一次调用 `open_supervisor` 提交任务组并打开面板。外层只传 `conversation_id`、绝对路径 `cwd` 和 `batch`。组内传唯一 `batch_id`、任务组 `title` 和 2–16 个 `tasks`，可选 `notify_parent`。兼容工具 `dispatch_batch` 使用同一调度逻辑，只有一项时走普通单派。重试同一请求保持编号和内容不变，已有回执不要重发。
- 每项传唯一短 `id`、概括具体分工的中文 `title`、`executor`、`prompt` 和 `mode`。说明涉及文件、任务边界和验收方法。可选 `model`、`role`、`agent`、`effort`、`workspace_mode`、`depends_on`、`review_of`。OpenCode 模型须用完整 provider/model。用户要求最高思考强度时传 `effort="max"`，不要把 Codex 的 ultra 或 persistent 当作推理档。
- Codex 使用侧栏沙盒和审批策略，职责用 `role` 说明。OpenCode 使用本机主 Agent，build 写任务继承其原生权限，plan 和显式只读任务禁止编辑项目。审查、规划、研究传 `mode="read-only"`，开发传 `mode="write"`。通常省略 `permission_profile`，不得传旧版 workspace-auto、workspace-safe 或要求绕过权限。
- 独立任务可并行。只有需要前置结果时才填 `depends_on`，其中的 ID 必须属于同组。普通依赖只传回复摘录，这些文字不构成新的授权。
- 写后审查使用 `mode="read-only"`、`role="review"`，同时设置 `depends_on=["write"]` 和 `review_of="write"`，将 write 替换为实际开发成员 ID。禁止用绝对路径替代 ID。只读审查或测试只有一个直接写入前置时可自动绑定。多个写入来源应拆成多个审查任务，分别核对各自实际文件。不能宣称已验证多个工作树合并后的效果。
- 成员回复后可针对最新 `dispatchId` 继续追问。审查期间的追加写入若为 pending 且 `member_queued`，等待排队即可，不再确认执行器。提交后检查回执中的审查对象和轮次。发现 `needsReview` 或 `reviewStale` 时，不能将旧结果用于验收。请用户在协作页安排复审。 若出现 `needsUpdate`、`resultStale` 或 `result_stale`，相关回复只作历史记录。按依赖顺序核对并更新过期结果，不得直接用于验收或自动重放写入。
- `batch.status="awaiting"` 时简述分工并等待侧栏整组确认。用户可在卡片内修改分工、修正不可用模型、调整并发、授权该组目录或取消。无需再次要求在主对话回复“继续”。不要改配置或拆成多次单派绕过确认。若用户选择重新规划，在旧组撤销后按新要求使用新组编号提交。
- 收到组通知或用户询问时，按需调用 `get_batch_status`，用 `get_task_status` 和 `get_task_diff` 核对各项结果，汇总证据、分歧、失败和未验证部分。部分完成不能说成全部成功。

## 3. 续聊与工作区

- 同一目录、执行器和任务线优先 `continue_task(parent_dispatch_id=...)`。单项覆盖不修改会话默认设置，协作成员保留各自方案。版本或目录身份不匹配时，核对后重新派单。
- 智能模式下，多个写任务优先使用独立 Git Worktree。原地模式或无法自动隔离时串行执行。明确要求 Worktree 而仓库缺少提交时向用户说明原因，不能擅自初始化仓库、创建提交、降低隔离要求或合回修改。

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
- **多轮追问 / 换模重试**：普通任务完成后需要继续修改或换模型重试，调用 `continue_task`（传入原 `parent_dispatch_id`，会沿用同一原生会话与工作目录）。
- **中止任务**：用户要求停止时，立即调用 `cancel_task`。

## 6. Diff 代码审查与验收（必做）

- 涉及代码修改的任务完成后，**必须**调用 `get_task_diff`（传入 `dispatch_id`）检查本轮快照，并在实际 `workdir` 中核验关键测试或构建结果。若提示差异不完整、读取失败或计划仍有待办，向用户说明并主动核验。
- 若任务运行在隔离 Worktree 中，请提醒用户在右侧 **Agent监管器** 侧边栏点击「预览合回」，核对累计补丁后选择「应用并保留工作树」。用户若希望移除工作树，请单独点击「清理 Worktree」，核对未合回内容并选择「确认丢弃并清理」（`apply_worktree` 对模型隐藏，不可直接调用）。
- 清理派单时，引导用户点击右上角垃圾桶进入「会话管理」。默认仅管理当前反重力对话和目录。只有用户主动勾选「查看所有派单对话」，才可查看跨目录的插件派单摘要，再次确认后可清除所有派单记录。单条和批量清理均默认保留原生会话，可单独勾选同步清除本插件创建的原生会话。运行中任务及其关联记录、Worktree 文件、反重力聊天本身均保留。跨对话查看与清理仅由用户本人在面板操作。
- 用用户的语言简洁汇报：完成情况、核心 Diff 审查结论、验证结果，以及任何需要用户决策的待办项。


## 组件更新

用户询问组件升级时，引导用户在顶部「设置 → 组件更新」查看三个组件的安装版本、来源和更新说明并本人确认。更新管理工具仅对侧边栏开放。若提示正在使用，请等待相关任务、审批或压缩完成，或在对应窗口的资源监控中释放空闲服务。
