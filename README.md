<div align="center">

<a href="https://github.com/L-Z-M-Happy/antigravity-agent-supervisor">
  <img src="./assets/banner.svg" alt="Agent监管器 — Antigravity Agent Supervisor" width="100%" />
</a>

<br/>

<p>
  <a href="https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/tag/v1.0.0">
    <img src="https://img.shields.io/badge/release-v1.0.0-4285F4?style=for-the-badge&labelColor=111116" alt="Release v1.0.0" />
  </a>
  <img src="https://img.shields.io/badge/Codex-app--server-34A853?style=for-the-badge&labelColor=111116" alt="Codex app-server" />
  <img src="https://img.shields.io/badge/OpenCode-v2%20SSE-FBBC04?style=for-the-badge&labelColor=111116" alt="OpenCode v2 SSE" />
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A5%2022-9B5CFF?style=for-the-badge&labelColor=111116" alt="Node.js >= 22" />
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-EA4335?style=for-the-badge&labelColor=111116" alt="MIT License" />
  </a>
</p>

<p>
  <a href="#界面预览"><strong>界面预览</strong></a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#核心能力"><strong>核心能力</strong></a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#快速安装"><strong>快速安装</strong></a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#mcp-工具"><strong>MCP 工具</strong></a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#本地开发"><strong>本地开发</strong></a>
</p>

</div>

> [!NOTE]
> **原生协议直连，零侵入本机配置**
> 插件直接调用本机已安装的 `codex` 与 `opencode` 原生接口，**不会改动你原有的配置文件、插件、技能或登录态**；面板里也严格只展示和管理**当前 Antigravity 对话 + 当前工作目录**下发起的会话，绝不混入或误删你在终端或其他应用里的记录。

<br/>

## 界面预览

<div align="center">
  <img src="./assets/screenshots/progress.png" alt="任务进度与真实计划追踪" width="100%" />
  <p><sub><strong>任务进度与计划追踪</strong> — 真实 <code>update_plan</code> / <code>todowrite</code> 进度百分比、可展开计划清单、极简折叠活动栏、实时 Markdown 回复与底部紫色 <code>persistent</code> 思考滑块</sub></p>
</div>

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="./assets/screenshots/diff.png" alt="代码 Diff 审查与 Worktree 合回" width="100%" />
      <p align="center"><sub><strong>代码 Diff 审查</strong> — 双栏旧/新行号、语法高亮、增删行统计、文件筛选与 Worktree 冲突预检合回</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="./assets/screenshots/native.png" alt="原生能力与额度统计" width="100%" />
      <p align="center"><sub><strong>原生能力与用量统计</strong> — Codex 5h/7d 额度、OpenCode 7 天分模型与工具 P50 耗时表、斜杠命令及完整保留的插件生态</sub></p>
    </td>
  </tr>
</table>

<p align="center"><img src="./assets/divider.svg" alt="" width="100%" /></p>

## 核心能力

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>双引擎独立工作台</h3>
      <p>顶部一键切换 <kbd>Codex</kbd> / <kbd>OpenCode</kbd>，两边会话列表、计数徽章、待审批项与 Diff 完全独立。左侧会话栏支持点击折叠最小化，顶部三线按钮支持任意历史轮次快速跳转。</p>
    </td>
    <td width="50%" valign="top">
      <h3>真实计划进度与阶段流光</h3>
      <p>检测到 Codex (<code>update_plan</code>) 或 OpenCode (<code>todowrite</code> / Markdown 清单) 产出计划时，优先展示精确 <code>已完成 / 总步骤</code> 百分比；写代码与大规模审查自动附带轻量计划引导，简单对话则按「连接 → 思考 → 工具 → 回复」真实阶段平滑推进。</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>红绿 Diff 审查与安全 Worktree</h3>
      <p>汇总执行器原生变更与 Git 工作区差异（含新增未跟踪文件与中文路径），支持双栏行号、13 种语言语法高亮、单文件复制 Patch 与侧栏直跳原文件。并发写任务自动隔离至 Git Worktree，合回前自动冲突预检；OpenCode 原生支持暂存/取消/提交回滚。</p>
    </td>
    <td width="50%" valign="top">
      <h3>底部一体化模型与参数条</h3>
      <p>碳黑深色主题搭配 Antigravity 四色点缀并全局隐藏滚动条。内置全模型实时搜索、纯色胶囊思考强度滑块（含紫色 <code>persistent</code> 档位）、红色停止按钮，以及运行中实时插队 <code>steer</code> / 排队 <code>queue</code> 切换。</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>上下文压缩、额度与原生能力</h3>
      <p>实时显示当前会话上下文 Token 占用与缓存命中率，支持一键压缩（运行中自动排队，压缩时显示圆形旋转进度环并真实跟踪 Codex / OpenCode 的完成或失败）与会话分叉；面板内直接查看 Codex 5h/7d 额度、OpenCode 7 天分模型/工具统计，并可带参执行 OpenCode 原生 Agent 与斜杠命令。</p>
    </td>
    <td width="50%" valign="top">
      <h3>零轮询完成通知与精准清理</h3>
      <p>启用 <code>Agent监管器完成通知</code> Sidecar 后，Antigravity 派单完成或需审批时自动推送完整报告（0 轮询 Token 消耗）；你在侧边栏单独与 Agent 聊天时不打扰主对话。支持按当前对话与目录精准清理记录并可选同步删除对应原生会话。</p>
    </td>
  </tr>
</table>

<p align="center"><img src="./assets/divider.svg" alt="" width="100%" /></p>

### 侧边栏附件

把文件拖到输入框、粘贴截图，或点击回形针选取文件。消息可以只包含附件，不限制文件数量与总大小（附件按顺序编码并逐个写入本机副本，避免同时占用多份内存）。PNG、JPEG、GIF、WebP 以原生图片发送给 Codex 和 OpenCode。OpenCode 也接收原生 PDF 附件，其余文件通过执行器可读取的本机路径提供。删除监管器会话时会清理该会话上传的文件副本。

### Codex 会话权限

在 Codex 模式下，底部控制栏提供独立的 **权限** 按钮（也可在审批弹窗或「原生能力」页快速打开）。支持一键切换 **工作区自动（免审批）**、**完全访问（无沙盒 · 免审批）**、**工作区安全（按需审批）**、**只读保护** 或 **跟随 CLI 默认**，并可单独调整沙盒范围与审批策略（`never` / `on-request` / `untrusted`）。新任务与多轮续聊立即生效，且可保存为全局默认，不改动本机 `~/.codex/config.toml`。

底部输入框不再保留重复的「智能 / 新建 / 只读」模式按钮：只读分析直接使用 Codex 的「只读保护」权限或 OpenCode 的 Agent 选择器（如 `plan` / `explore`）完成，输入框始终按当前会话自动执行首次派单、运行中插队与完成后续聊。

## 快速安装

**环境要求**：Google Antigravity · `Node.js >= 22` · 本机已安装并登录 `codex` 或 `opencode`（至少其一）

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>方式一 · 从源码仓库一键安装（推荐）</strong>
      <p>仓库已附带预构建的 <code>dist/</code> 与 <code>ui/app.html</code>，拉取后直接安装即可使用：</p>
      <pre lang="bash"><code>git clone https://github.com/L-Z-M-Happy/antigravity-agent-supervisor.git
cd antigravity-agent-supervisor
bash install.sh</code></pre>
    </td>
    <td width="50%" valign="top">
      <strong>方式二 · 下载 Release 压缩包</strong>
      <p>前往 <a href="https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases">Releases</a> 下载 <code>antigravity-agent-supervisor.tar.gz</code>：</p>
      <pre lang="bash"><code>tar -xzf antigravity-agent-supervisor.tar.gz
cd antigravity-agent-supervisor
bash install.sh</code></pre>
    </td>
  </tr>
</table>

> [!TIP]
> **安装后启用两项开关即可体验完整能力**
> 1. 在 Antigravity 插件管理中确认已启用 **Agent监管器**（安装路径 `~/.gemini/config/plugins/agent-supervisor`）。
> 2. 在 Sidecar 管理中启用 **Agent监管器完成通知**，开启零轮询任务完成/审批自动回报。
> 3. 在侧边栏打开 **Agent监管器**，或直接对 Antigravity 说「用 Codex / OpenCode 帮我实现……」。

<p align="center"><img src="./assets/divider.svg" alt="" width="100%" /></p>

## MCP 工具

共注册 **20 个 MCP 工具**（9 个供模型与面板共用 + 11 个供侧边栏前端调用）：

<details open>
<summary><strong>查看常用 MCP 工具清单（9 个）</strong></summary>

<br/>

| 工具名 | 作用 |
| :--- | :--- |
| `open_supervisor` | 打开/刷新侧边栏面板，或发起新的 Codex / OpenCode 任务 |
| `continue_task` | 在已完成任务的同一原生会话与目录中继续追问或换模型重试 |
| `steer_task` | 向运行中任务实时插队纠偏（OpenCode 支持 `steer` / `queue`） |
| `reply_question` | 将你的审批决定或表单回答实时回传给执行器（严禁代审批） |
| `cancel_task` | 立即中止运行中或待确认的任务 |
| `get_task_status` | 按需查询任务状态、计划进度、上下文用量与分页回复 |
| `get_task_diff` | 获取任务或工作区的完整统一 Diff（含新增文件与中文路径） |
| `set_executor` | 切换当前对话默认执行器（`codex` / `opencode` / `ask`） |
| `list_models` | 读取本机 Codex / OpenCode 全部可用模型、思考档位、能力与额度 |

<sub>面板内部专用工具（对模型隐藏，强制校验当前对话与目录范围）：<code>poll_state</code> · <code>stream_task</code> · <code>save_settings</code> · <code>confirm_pending</code> · <code>compact_context</code> · <code>fork_session</code> · <code>run_opencode_action</code> · <code>delete_task</code> · <code>apply_worktree</code> · <code>clear_sessions</code> · <code>get_session_history</code></sub>

</details>

<p align="center"><img src="./assets/divider.svg" alt="" width="100%" /></p>

## 本地开发

```bash
npm install
npm run typecheck
npm run build
```

构建自动输出 `dist/server.mjs`、`dist/notifier.mjs` 与自包含单文件面板 `ui/app.html`。

<br/>

<p align="center"><img src="./assets/divider.svg" alt="" width="100%" /></p>

<div align="center">
  <sub>Released under the <a href="./LICENSE">MIT License</a> · Created by <a href="https://github.com/L-Z-M-Happy">L-Z-M-Happy</a></sub>
</div>
