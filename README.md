<div align="center">

<img src="./assets/logo.svg" alt="Agent监管器 Logo" width="92" height="92" />

# Agent监管器 · Antigravity Agent Supervisor

**Google Antigravity 原生 MCP App 插件 — 在侧边栏统一调度、流式监管与代码审查本机 Codex 与 OpenCode**

[![Antigravity MCP App](https://img.shields.io/badge/Antigravity-MCP%20App-4285F4?style=flat-square&logo=google&logoColor=white)](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor)
[![Codex CLI](https://img.shields.io/badge/Codex-app--server%20JSON--RPC-34A853?style=flat-square)](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor)
[![OpenCode v2](https://img.shields.io/badge/OpenCode-v2%20HTTP%20%2B%20SSE-FBBC04?style=flat-square)](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%E2%89%A5%2022%20(node%3Asqlite)-EA4335?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Polling](https://img.shields.io/badge/Notifier-Zero%20Polling%20Sidecar-9B5CFF?style=flat-square)](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor)
[![License: MIT](https://img.shields.io/badge/License-MIT-22c55e?style=flat-square)](./LICENSE)

[✨ 核心亮点](#-核心亮点) · [🏗️ 架构原理](#-架构原理) · [🚀 快速安装](#-快速安装) · [🧰 MCP 工具清单](#-mcp-工具清单) · [🔐 隔离与安全设计](#-隔离与安全设计) · [🛠️ 开发构建](#-开发与构建)

</div>

---

## 📖 项目简介

**Agent监管器（`agent-supervisor`）** 是专为 **Google Antigravity** 打造的原生 MCP App 侧边栏插件。它让 Antigravity 担任架构师与审查官，将多文件编码、重构、排错、测试补全与只读深度审查无缝派发给本机已安装的 **Codex CLI** 与 **OpenCode**，并在侧边栏中提供**实时流式进度、统一红绿 Diff 代码审查、全模型与思考强度实时切换、上下文长度/压缩监控、额度统计及零轮询完成自动通知**。

> **核心原则：100% 非侵入原生直连**
> 全程通过官方原生协议（`codex app-server --listen stdio://` JSON-RPC 与 `opencode serve` v2 HTTP/SSE API）通信，**绝不修改 Codex 与 OpenCode 原有的任何配置文件、插件、技能或登录凭据**。

---

## ✨ 核心亮点

| 模块 | 能力说明 |
| :--- | :--- |
| **🔀 双引擎独立会话视图** | 顶部 `Codex \| OpenCode` 分段开关 **0ms 切换**，双方对话列表、计数徽章、待审批提问与 Diff 严格隔离；多轮追问自动聚合为单条会话。 |
| **🎯 当前对话 + 当前目录强隔离** | 通过 `SessionStart` / `PreInvocation` / `PreToolUse` 钩子与 MCP `roots/list` 自动绑定当前 Antigravity 对话和工作区目录，**绝不混入其他应用/终端、其他对话或其他目录的会话**。 |
| **⚡ 160ms 零闪烁真流式 & 极简折叠** | 思考过程、命令执行与工具调用默认折叠为一行极简摘要（`运行了 N 条命令 · M 次思考`），展开后显示单行日志与每步真实耗时；支持原地 DOM 流式增量更新，展开后绝不闪烁回缩；顶部三线图标支持任意历史轮次一键跳转。 |
| **🔔 零轮询事件驱动通知 Sidecar** | 内置 `Agent监管器完成通知` 后台 Sidecar，平时完全休眠（**0 轮询 Token 消耗**）；任务完成、失败、中止或需要用户审批时，在原对话空闲后自动推送完整结果与变更文件清单（支持原子抢占防重复、指数退避与 24h TTL）。 |
| **🔍 专业红绿 Diff & 安全 Worktree** | 聚合原生 Diff 与 Git 工作区（含中文/Unicode 路径与新增未跟踪文件），提供**双栏旧/新行号、13 种语言语法高亮、文件筛选、单文件 Patch 复制、侧栏直接打开原文件**；支持 OpenCode 暂存/取消/提交回滚，以及隔离 Git Worktree 基线隔离、冲突预检与一键合回主目录。 |
| **🎛️ 底部一体化控制台** | 融合谷歌反重力四色点缀与纯碳黑深色主题，全局隐藏原生滚动条；内置**可搜索全模型选择器**、**纯色胶囊思考强度滑块**（含 `persistent` 紫色档位）、**ChatGPT / Codex 风格红色停止按钮**、以及 OpenCode 运行中 **Steer（插队）/ Queue（排队）** 切换。 |
| **📊 上下文、额度与原生能力全景** | 实时显示上下文 Token 占比与一键压缩/排队压缩、会话分叉、Codex 5h/7d 额度与 Credits、OpenCode 近 7 天分模型用量排行与工具成功率/P50 耗时，以及带参执行 OpenCode 原生斜杠命令。 |
| **🧹 精准三层会话管理** | 仅管理当前反重力对话与当前目录的插件会话，支持单条整会话删除与批量清空，并可选同步从 Codex（`state_*.sqlite` + rollout `.jsonl`）与 OpenCode（`DELETE /api/session/:id` + `opencode.db`）中彻底清除由本插件发起的对应原生会话，**绝不误删外部应用会话**。 |

---

## 🏗️ 架构原理

```mermaid
flowchart LR
    subgraph AGY["Google Antigravity Host"]
        LLM["Antigravity Agent<br/>(架构师 / 审查官)"]
        UI["侧边栏 MCP App UI<br/>(ui/app.html · 碳黑深色主题)"]
        HOOK["Lifecycle Hooks<br/>(SessionStart / PreInvocation / PreToolUse)"]
    end

    subgraph SUP["Agent监管器 (agent-supervisor)"]
        SRV["MCP Server<br/>(dist/server.mjs · 20 Tools)"]
        COORD["SupervisorCoordinator<br/>(内存流式热缓存 + 目录/对话强隔离)"]
        DB[("SQLite WAL<br/>supervisor.sqlite + active-context.json")]
        SIDECAR["Notifier Sidecar<br/>(dist/notifier.mjs · UDP 唤醒)"]
    end

    subgraph LOCAL["本机原生执行器 (零配置侵入)"]
        CX["Codex CLI<br/>(codex app-server stdio JSON-RPC)"]
        OC["OpenCode v2<br/>(opencode serve HTTP + SSE)"]
        WT["Git Worktree / Diff Engine<br/>(冲突预检 + 基线隔离)"]
    end

    LLM <-->|"MCP Tools"| SRV
    UI <-->|"MCP App postMessage<br/>(160ms stream_task)"| SRV
    HOOK -->|"注入 conversation_id / cwd"| DB
    SRV <--> COORD
    COORD <--> DB
    COORD <--> CX
    COORD <--> OC
    COORD <--> WT
    COORD -.->|"UDP 唤醒 (完成/审批)"| SIDECAR
    SIDECAR -->|"空闲后 agentapi send-message"| LLM
```

---

## 🚀 快速安装

### 环境要求

- **Google Antigravity**（支持 MCP Apps、Hooks 与 Sidecar）
- **Node.js ≥ 22**（使用内置 `node:sqlite`，无需任何原生二进制编译）
- 本机已安装至少一个执行器：**Codex CLI**（`codex`）或 **OpenCode**（`opencode`）

### 方式一：一键脚本安装（推荐，开箱即用，无需 `npm install`）

仓库与 Release 均已包含预构建好的 `dist/server.mjs`、`dist/notifier.mjs` 与 `ui/app.html`：

```bash
git clone https://github.com/L-Z-M-Happy/antigravity-agent-supervisor.git
cd antigravity-agent-supervisor
bash install.sh
```

脚本会将插件安装到 `~/.gemini/config/plugins/agent-supervisor`。

### 方式二：下载 Release 压缩包安装

从 [Releases](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases) 下载 `antigravity-agent-supervisor.tar.gz`：

```bash
tar -xzf antigravity-agent-supervisor.tar.gz
cd antigravity-agent-supervisor
bash install.sh
```

### 启用插件与零轮询完成通知

1. 打开 Antigravity **插件管理（Plugins Manager）**，确认 **Agent监管器（`agent-supervisor`）** 已启用（更新后可点击重载 MCP 服务）。
2. 在 Antigravity **Sidecar 管理面板** 中启用 **`Agent监管器完成通知`（`agent-supervisor/notifier`）**，即可开启任务完成/待审批自动推送（0 轮询 Token 消耗）。
3. 在任意对话侧边栏点击 **`+` → `Agent监管器`**，或在聊天中直接说「打开 Agent监管器」或「用 Codex / OpenCode 实现……」。

---

## 🧰 MCP 工具清单

所有工具名严格满足 Antigravity 64 字符命名限制，共注册 **20 个 MCP 工具**：

### 模型与面板共用工具（11 个）

| 工具名 | 作用 |
| :--- | :--- |
| `open_supervisor` | 打开/刷新侧边栏面板，或向 Codex / OpenCode 派发新任务（支持只读审查、自定义模型/思考强度、Worktree 隔离） |
| `continue_task` | 在已完成任务的同一原生会话与工作目录中继续多轮追问或换模重试 |
| `steer_task` | 向运行中任务实时插队纠偏（`steer`）或 OpenCode 排队执行（`queue`），已结束时自动无缝续跑 |
| `reply_question` | 将用户本人的审批决定或表单回答实时送达执行器（严禁代用户审批） |
| `cancel_task` | 立即中止运行中或待确认的任务 |
| `get_task_status` | 读取任务实时进度、上下文用量、Diff 摘要与分页回复（按需查询，无需轮询） |
| `get_task_diff` | 获取任务或当前工作区的完整统一红绿 Diff（含新增未跟踪文件与中文路径） |
| `set_executor` | 切换当前对话默认执行器（`codex` / `opencode` / `ask`） |
| `list_models` | 实时读取本机 Codex / OpenCode 全部可用模型、思考档位、Agents、斜杠命令与额度 |
| `apply_worktree` | 将隔离 Worktree 中的改动经冲突预检后安全合回主工作区（或丢弃 Worktree） |
| `clear_sessions` | 批量清理当前反重力对话与当前目录的插件会话（可选同步清除对应的原生会话） |

### 侧边栏 UI 专用工具（9 个，对模型隐藏）

`poll_state` · `stream_task` · `save_settings` · `confirm_pending` · `compact_context` · `fork_session` · `run_opencode_action` · `delete_task` · `get_session_history`

---

## 🔐 隔离与安全设计

- **不改原生配置**：不会写入或覆盖 `~/.codex/config.toml`、`~/.config/opencode/opencode.json` 或任何登录凭据与已安装插件。
- **用户审批边界**：执行器提出的命令审批、文件审批或交互提问一律完整交由用户拍板，插件与 Agent 均不会绕过审批。
- **对话与目录强隔离**：列表展示、单条删除与批量清空均严格校验 `conversationId + activeCwd`，绝不显示、绝不误删其他对话、其他工作目录或其他应用/终端中的原生会话。
- **安全 Worktree 预检**：合回主工作区前先执行 `git apply --check` 与新文件/符号链接冲突预检，任何异常立即中止并保留 Worktree 防止数据丢失。

---

## 📁 目录结构

```text
antigravity-agent-supervisor/
├── plugin.json                 # Antigravity 插件清单
├── mcp_config.json             # MCP Server 启动配置
├── hooks.json                  # SessionStart / PreInvocation / PreToolUse 钩子配置
├── install.sh                  # 一键本地安装脚本
├── assets/logo.svg             # 原创谷歌反重力配色图标
├── rules/AGENTS.md             # Antigravity 协作与零轮询审查规则
├── skills/agent-supervisor/    # 内置工作流技能 (SKILL.md)
├── sidecars/notifier/          # 事件驱动完成通知 Sidecar 配置
├── scripts/hook.mjs            # 自动记录对话/目录上下文并注入工具参数
├── src/                        # TypeScript 后端源码
│   ├── server.ts               # MCP Server 与 20 个工具注册
│   ├── coordinator.ts          # 调度协调器、内存流式缓存与隔离逻辑
│   ├── codex-bridge.ts         # Codex CLI app-server JSON-RPC 桥接
│   ├── opencode-bridge.ts      # OpenCode v2 HTTP + SSE 桥接
│   ├── workspace.ts            # Git Worktree 隔离、预检合回与 Diff 解析
│   ├── store.ts                # Node 22 内置 node:sqlite WAL 持久化
│   ├── notifier.ts             # 零轮询事件完成通知 Sidecar
│   └── types.ts                # 领域类型定义
├── ui-src/                     # MCP App 前端源码 (TypeScript + CSS + 单文件构建器)
├── dist/                       # 预构建服务端产物 (server.mjs / notifier.mjs)
└── ui/app.html                 # 预构建自包含单文件侧边栏 UI
```

---

## 🛠️ 开发与构建

如需二次开发或修改源码：

```bash
npm install
npm run typecheck
npm run build
```

构建后自动输出：
- `dist/server.mjs` — MCP Server 主服务
- `dist/notifier.mjs` — 零轮询完成通知 Sidecar
- `ui/app.html` — 自包含单文件 MCP App 面板

---

## 📄 License

本项目基于 [MIT License](./LICENSE) 开源，版权归 [L-Z-M-Happy](https://github.com/L-Z-M-Happy) 所有。
