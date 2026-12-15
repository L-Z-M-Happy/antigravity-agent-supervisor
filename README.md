<p align="left">
  <img src="./assets/logo.svg" alt="Agent监管器" width="52" height="52" />
</p>

# Agent监管器

给 Google Antigravity 用的侧边栏 MCP 插件，用来把编码、重构、排错和代码审查任务派给本机的 **Codex** 或 **OpenCode**，直接在侧边栏看执行过程、代码 Diff、上下文占用和额度。

插件直接走两个工具各自的原生接口，不改你本机原有的 Codex / OpenCode 配置、插件和登录状态；面板里也只显示和管理当前 Antigravity 对话、当前工作目录下发起的会话，不会混入你在终端或其他应用里的记录。

![任务进度与执行计划](./assets/screenshots/progress.png)

## 界面预览

**代码 Diff 审查（双栏行号、语法高亮与 Worktree 合回）**

![代码 Diff 审查](./assets/screenshots/diff.png)

**原生能力、额度与用量统计**

![原生能力与用量统计](./assets/screenshots/native.png)

## 主要功能

- **双执行器独立视图**：顶部切换 `Codex` / `OpenCode`，两边的会话列表、待审批项和 Diff 互相隔离；左侧会话栏支持折叠最小化，顶部可按轮次跳转历史对话。
- **实时流式进度与计划追踪**：检测到 Codex（`update_plan`）或 OpenCode（`todowrite` / Markdown 清单）输出计划时，直接展示 `已完成 / 总步骤` 进度百分比和可展开清单；简单对话按「连接 → 思考 → 工具执行 → 输出回复」阶段推进。写代码、大规模审查等较复杂任务会自动附带轻量提示，引导模型维护步骤清单。
- **代码 Diff 审查与 Worktree 隔离**：汇总执行器原生变更和 Git 工作区改动（含新增文件与中文路径），支持双栏行号、语法高亮、文件筛选、复制 Patch 和跳转打开原文件。写任务支持隔离 Git Worktree，合回主目录前会自动做冲突预检；OpenCode 支持暂存/取消/提交回滚。
- **底部模型与参数控制**：支持按名称搜索本机全部可用模型、滑动切换思考强度（含 `persistent` 档位）、随时中止运行中的任务，以及在任务运行中插队纠偏或排队（OpenCode `steer` / `queue`）。
- **上下文、额度与原生能力**：实时查看当前会话的上下文占用并触发压缩或分叉；面板内直接看 Codex 额度与 OpenCode 近 7 天分模型/工具统计，支持调用 OpenCode 原生 Agent 与斜杠命令。
- **完成自动通知**：开启内置的 `Agent监管器完成通知` Sidecar 后，Antigravity 派出去的任务在完成、失败或需要审批时会自动回报详情，不需要轮询查进度；你在侧边栏里自己和 Agent 单独聊天时不会打扰主对话。
- **按当前目录管理会话**：支持单条删除或批量清空当前对话与当前目录的插件会话，并可选同步清理对应的 Codex / OpenCode 原生会话记录，不影响其他目录或外部会话。

## 安装

环境要求：
- Google Antigravity
- Node.js >= 22
- 本机已安装并登录 `codex` 或 `opencode`（至少一个）

仓库和 Release 都已经带了预构建文件（`dist/` 与 `ui/app.html`），拉下来直接装就能用，不需要再编译：

```bash
git clone https://github.com/L-Z-M-Happy/antigravity-agent-supervisor.git
cd antigravity-agent-supervisor
bash install.sh
```

也可以去 [Releases](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases) 下载 `antigravity-agent-supervisor.tar.gz`：

```bash
tar -xzf antigravity-agent-supervisor.tar.gz
cd antigravity-agent-supervisor
bash install.sh
```

安装脚本会把文件复制到 `~/.gemini/config/plugins/agent-supervisor`。装完后：
1. 在 Antigravity 插件管理里确认已启用 **Agent监管器**。
2. 需要任务完成自动回报的话，在 Sidecar 列表里启用 **Agent监管器完成通知**。
3. 在侧边栏打开 **Agent监管器**，或者直接让 Antigravity 派单给 Codex / OpenCode。

## MCP 工具

插件注册了以下常用工具（另有若干供侧边栏前端调用的内部工具）：

| 工具 | 说明 |
| :--- | :--- |
| `open_supervisor` | 打开侧边栏面板，或发起新的 Codex / OpenCode 任务 |
| `continue_task` | 在已完成任务的同一会话与目录里继续追问或换模型重试 |
| `steer_task` | 向运行中任务插队纠偏（OpenCode 支持 `steer` / `queue`） |
| `reply_question` | 将你的审批决定或回答回传给执行器 |
| `cancel_task` | 中止运行中或待确认的任务 |
| `get_task_status` | 按需查看单个任务的状态、计划进度、上下文与回复 |
| `get_task_diff` | 获取任务或工作区的统一 Diff |
| `set_executor` | 切换当前对话默认执行器（`codex` / `opencode` / `ask`） |
| `list_models` | 读取本机 Codex / OpenCode 的模型列表、能力与额度 |
| `apply_worktree` | 将隔离 Worktree 的改动合回主目录或丢弃 |
| `clear_sessions` | 清理当前对话与当前目录的插件会话记录 |

## 本地开发

```bash
npm install
npm run typecheck
npm run build
```

构建产物会生成在 `dist/server.mjs`、`dist/notifier.mjs` 和 `ui/app.html`。

## License

[MIT](./LICENSE)
