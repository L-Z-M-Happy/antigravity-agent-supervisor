<div align="center">

<img src="./assets/banner.svg" alt="Agent监管器 · Antigravity Agent Supervisor" width="100%" />

**让 Antigravity 负责拆解任务与验收，让本机 Codex 和 OpenCode 执行。**

在 Google Antigravity 侧边栏里派单、追问、审批和审查代码。可以只用一个执行器，也可以让两个执行器并行处理独立任务。

[![最新版本](https://img.shields.io/github/v/release/L-Z-M-Happy/antigravity-agent-supervisor?style=flat-square&label=Release&color=4285F4)](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/latest) [![构建与测试](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/actions/workflows/check.yml/badge.svg?branch=main)](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/actions/workflows/check.yml) [![发布附件下载量](https://img.shields.io/github/downloads/L-Z-M-Happy/antigravity-agent-supervisor/total?style=flat-square&label=Downloads&color=9B5CFF)](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases) [![Linux](https://img.shields.io/badge/Platform-Linux-FBBC04?style=flat-square)](#平台与必备工具) [![Node.js 22.13+](https://img.shields.io/badge/Node.js-22.13%2B-34A853?style=flat-square)](#平台与必备工具) [![MIT](https://img.shields.io/badge/License-MIT-EA4335?style=flat-square)](./LICENSE)

[**下载最新安装包**](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/latest/download/antigravity-agent-supervisor.tar.gz) · [环境要求](#平台与必备工具) · [快速安装](#快速安装) · [首次派单](#首次派单) · [多模型协作](#多模型协作) · [界面预览](#界面预览) · [核心能力](#核心能力) · [使用指南](#使用指南) · [常见问题](#常见问题) · [本地开发](#本地开发)

</div>

> [!IMPORTANT]
> **目前仅支持 Linux，Windows 正在适配中。**

## 平台与必备工具

安装前请准备好 Antigravity、Node.js 和 Bash，并至少配置一个可用的执行器。

| 工具 | 什么时候需要 | 如何检查 |
|---|---|---|
| [Google Antigravity](https://antigravity.google/download) | 必需。使用支持插件、MCP 侧边栏和 Hooks 的宿主 | 能进入插件管理并打开项目 |
| [Node.js](https://nodejs.org/en/download) | 必需。推荐 **Node.js 24**，使用 22 系列时至少 **22.13.0**，需内置 [SQLite 迭代接口](https://nodejs.org/download/release/v22.13.0/docs/api/sqlite.html#statementiteratenamedparameters-anonymousparameters) | `node -v`，以及下方自检 |
| [Codex CLI](https://developers.openai.com/codex/cli/) | 需要支持 `app-server`，并完成登录或模型配置 | `codex --version` |
| [OpenCode CLI](https://opencode.ai/docs/) | 使用支持 `serve` 的 OpenCode **2.x**，并配置可用模型 | `opencode --version` |
| Bash、tar、gzip、sha256sum | Bash 运行安装脚本，其余用于解压和校验发布包 | `command -v bash tar gzip sha256sum` |

<details>
<summary><strong>安装执行器、检查 Node.js 和查看可选工具</strong></summary>

如果已经能在终端使用对应 CLI，就不用重复安装。选择 npm 安装时，按需执行下面的一条或两条命令。

```bash
npm install -g @openai/codex
npm install -g @opencode/cli
```

首次运行 `codex` 或 `opencode`，按提示完成模型配置，确认能在终端正常对话。插件沿用本机 CLI 的模型和登录状态。模型服务可能产生费用。

检查宿主使用的 Node.js 能否运行插件所需的 SQLite 接口。成功时会输出 `1`。

```bash
node --input-type=module -e "import {DatabaseSync} from 'node:sqlite'; const db=new DatabaseSync(':memory:'); console.log(db.prepare('SELECT 1 AS ok').iterate().next().value.ok); db.close()"
```

| 可选工具 | 用途 |
|---|---|
| [Git](https://git-scm.com/downloads/linux) | 从源码安装、Git 差异快照、Worktree 隔离与合回。创建 Worktree 还需要仓库至少有一次提交 |
| `agentapi` | 完成通知 Sidecar 用来向原 Antigravity 对话发送消息。优先使用 `~/.gemini/antigravity/bin/agentapi`，其次查找 `PATH` |
| npm、Bun、pnpm | 按原安装来源更新全局 CLI。面板更新 OpenCode 2 时还需要可用的 npm 获取平台包 |
| Chrome 或 Chromium | 仅本地运行面板回归测试时需要 |

安装发布包无需在插件目录运行 `npm install`，也无需单独安装 SQLite、GitHub CLI 或 Python。

</details>

## 快速安装

### 下载正式版

从 [最新 Release](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/latest) 的 **Assets** 下载 [antigravity-agent-supervisor.tar.gz](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/latest/download/antigravity-agent-supervisor.tar.gz) 和 [SHA256SUMS](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/latest/download/SHA256SUMS)，放进同一个空目录。使用运行 Antigravity 的 Linux 用户在该目录执行以下命令。

```bash
sha256sum -c SHA256SUMS &&
tar -xzf antigravity-agent-supervisor.tar.gz &&
cd antigravity-agent-supervisor &&
bash install.sh
```

<details>
<summary>也可以用 Git 安装主分支</summary>

主分支可能包含尚未发布的改动。仓库附带预构建文件，可直接安装。

```bash
git clone https://github.com/L-Z-M-Happy/antigravity-agent-supervisor.git
cd antigravity-agent-supervisor
bash install.sh
```

</details>

### 启用与升级

1. 在 Antigravity 插件管理中启用 **Agent监管器**。安装路径为 `~/.gemini/config/plugins/agent-supervisor/`。
2. 如需任务结束或等待审批时自动通知主对话，再启用 **Agent监管器完成通知** Sidecar。
3. 重新打开面板，将鼠标悬停在右上角刷新按钮上，核对已连接的服务版本。

从 v1.2.0 起，可从顶部「设置 → 组件更新」检查并单独更新监管器。更早的版本请按上方步骤手动升级。升级前先结束正在运行的任务，处理待审批和待回滚事项。手动覆盖安装会把旧程序备份到 `~/.gemini/config/plugin-backups/agent-supervisor/`，派单数据独立保存。升级后请重载插件和通知 Sidecar，关闭旧面板再打开。

## 首次派单

想先选好模型和权限，可以按需要选择设置范围。

- **只设置当前对话**。在目标对话里说「打开监管器，先不要派单」。确认侧栏已绑定，再用底部控件设置模型、思考强度和权限。
- **设置派单默认值**。面板显示「未绑定对话」时，顶部切换 Codex 或 OpenCode 可查看各自的模型。底部选择默认执行器、模型、强度、Codex 速度或 OpenCode Agent，点击「保存全局默认」。Codex 权限需要在权限弹窗中单独确认保存。默认值仅影响没有单独设置的对话。未绑定时不能发送任务或添加附件。
- **只改默认模型**。对话绑定后，在模型菜单点击「设为默认模型」，只同步当前执行器的模型和思考强度，保留权限、工作区、默认执行器和另一侧的配置。模型列表加载期间仍使用已保存的强度。如果模型明确不支持该档位，侧栏会提示重新选择。

打开一个项目，在**目标 Antigravity 对话**里发送下面任意一句。第一次建议先试只读审查。

| 目的 | 可以直接发送的指令 |
|---|---|
| 只读审查 | 请用 OpenCode 只读审查当前项目，列出最值得修复的三个问题，不要修改文件。 |
| 写代码并验收 | 请派给 Codex 修复登录超时问题，补充回归测试。完成后请你审查 Diff 并总结结果。 |
| 继续已有任务 | 继续刚才那条 Codex 会话，补测网络中断后重试的情况。 |
| 并行处理 | 用 Codex 完善表单校验，用 OpenCode 补充导出功能测试。两个任务分别使用独立工作树，完成后让我确认合回。 |

并行写入前，请确认 Git 仓库至少已有一次提交，并在侧栏将工作区策略切到 **Worktree**，确保两条新任务都隔离执行。执行器的模型、权限和隔离策略以面板设置为准。只有一个 CLI 时，把示例中的执行器换成已安装的那个即可。

还可以在侧栏直接输入指令。发送前核对当前对话、目标目录、执行器和读写模式。遇到审批请求时，请在发起任务的窗口核对命令及范围后再决定。

<p align="center"><img src="./assets/divider.svg" alt="" width="100%" /></p>

## 多模型协作

在反重力对话中提出目标，监管器负责核对授权、排队和执行。**自动调度默认关闭，开启后对本机所有反重力对话生效。** 侧栏手动新建任务继续使用会话设置。

1. 打开右上角齿轮，开启「反重力自动调度」。初次建议保留「逐组确认」和「只读」上限。
2. 按需开启模型、角色与 Agent、思考强度、权限方案和工作区选择。勾选允许调用的模型和 OpenCode 主 Agent，点击保存。模型名单留空时只允许侧栏明确选定的模型。如果使用 CLI 默认，请先勾选对应模型。
3. 在目标对话中发出指令。反重力读取可用模型和授权范围，拆分任务并提交任务组。逐组确认开启时，先核对每项的模型、权限、工作目录和完整指令，再点「确认启动」。工作区外的目录和具体工具审批仍需单独核对。

| 场景 | 可以直接发送的指令 |
|---|---|
| 独立审稿 | 请派两个不同的 Codex 模型和一个 OpenCode 模型，全部最高思考强度，分别从方法、实验和论证角度独立只读审查项目里的 paper.md。请核实分歧并汇总。 |
| 并行开发 | 请派两个已授权的 OpenCode 模型用 build 实现前端与后端，分别使用独立工作树，按需审批。完成后逐项检查差异，等我确认合回。 |
| 顺序协作 | 先用 OpenCode plan 只读分析问题，再由 Codex 根据分析结果修复。第一步失败时不要启动第二步。 |

| 设置与授权 | 任务组与依赖 |
|:--:|:--:|
| ![自动调度设置](./assets/screenshots/automation.png) | ![任务组示例](./assets/screenshots/batch.png) |

**角色和权限。** Codex 使用职责指令配合原生沙盒与审批策略。OpenCode 使用项目中实际可用的主 Agent 和会话工具规则，不能将子代理当作主任务启动。规划、审查和研究角色强制只读。OpenCode 的受限写入对文件编辑和命令请求单次审批，属于原生工具限制，不提供操作系统级隔离。Codex 的工作区免审批需要同时满足用户授权、当前会话明确允许和本单明确请求。自动任务不会启用完全访问。

**继承 Codex 权限。** 自动写任务在批准、启动和续聊时会复核继承的 CLI 权限。面板显示「CLI 未确认」时，请检查本机配置并刷新，或在会话中明确选择受限的沙盒和审批方式。无法核实所需权限时，监管器会阻止自动写入。仍可派发明确的只读任务。

**任务与费用。** 指令和必要的文件内容可能由各 CLI 发送给所选供应商。直接依赖项的最终文本摘录合计最多 16,000 字符，会发送给下游模型。不同模型分别计费，Token 数以原生接口回报为准。任务组展示各项进度、摘要和用量。反重力负责核实结论和分歧。多写任务使用各自的工作树，依赖只传文字，不自动合并文件。最高档按模型支持的推理级别解析，自动调度排除 Codex 的额外委派与持续工作模式。无法确认时会提示核对。

**并发和收尾。** 每组 1–16 项，最多 8 个活动组。默认最大并发跟随节能、均衡、性能模式，分别为 2、3、6，可自定义为 1–8。默认可用内存低于 512 MiB 时暂停启动新任务，设为 0 可关闭该检查。已运行的手工任务也计入调度占用。点击「停止全部」取消排队并请求停止运行项，保留已完成的修改。重试仅针对失败和受阻成员，重试前请检查上次写入。

**设置变更。** 自动任务保留原模型、角色和权限。授权或对话设置变化会使旧的待启动任务失效，已开始的任务需手动停止。逐组确认下需从面板续聊。自动调度使用工作区内的文件路径，直接上传附件请在面板中手动发送。待确认的任务组 30 分钟后过期，服务退出时不自动重发排队指令。完成后可移除任务组历史，派单记录和工作文件仍会保留。

关闭自动调度时会一并保存有效的授权修改。开启期间，如果默认执行器是「派单时询问」，在面板上为一单选择执行器不会改变会话默认值或取消排队任务。

**项目移动或替换。** 任务组绑定提交时的目录和 Git 仓库。原项目被移走或替换后，请在原对话中停止剩余任务，核对新目录后重新派单。旧版未记录目录身份的自动任务也需重新派单。普通文件修改和新提交不影响目录校验。隔离任务还会核对实际工作树和目标子目录。旧记录缺少工作树身份时仍可查看历史和预览改动，请在核对文件后新建会话。

## 界面预览

以下截图来自监管器实际面板，使用示例任务与模拟数据。模型、思考档位、额度和资源占用以本机环境为准。

![执行进度、真实计划清单、工具调用与流式回复](./assets/screenshots/progress.png)

| 代码审查与 Worktree 合回 | 原生能力与额度统计 |
|:---:|:---:|
| ![按文件查看本轮变更和增删行](./assets/screenshots/diff.png) | ![执行器版本、权限入口及用量统计](./assets/screenshots/native.png) |
| **首页与对话绑定** | **Codex 独立权限弹窗** |
| ![等待绑定当前对话的首页](./assets/screenshots/home.png) | ![工作区权限预设和审批策略](./assets/screenshots/permissions.png) |
| **资源监控与空闲回收** | **组件更新与版本检查** |
| ![均衡模式、进程内存与回收倒计时](./assets/screenshots/resources.png) | ![三个组件的版本、安装来源和更新入口](./assets/screenshots/updates.png) |

## 核心能力

<table>
  <tr>
    <td width="50%" valign="top"><h3>双执行器调度</h3><p>连接本机 Codex app-server 和 OpenCode 2。按任务选择执行器，分别查看会话、进度和文件差异。</p></td>
    <td width="50%" valign="top"><h3>计划与实时进度</h3><p>执行器给出计划时展示已完成步数和比例。无计划时显示当前阶段，百分比为估算。活动记录可展开查看。</p></td>
  </tr>
  <tr>
    <td valign="top"><h3>代码审查与工作树</h3><p>区分本轮快照与工作区现状。合回前预览累计改动，检测冲突，单独确认是否清理工作树。</p></td>
    <td valign="top"><h3>模型与思考强度</h3><p>搜索本机可用模型，按支持情况选择思考档位、Codex 速度或 OpenCode Agent。窄侧栏按空间自动换行。</p></td>
  </tr>
  <tr>
    <td valign="top"><h3>多轮会话与上下文</h3><p>切换历史轮次、继续追问、压缩上下文或分叉会话。运行中可以插队，OpenCode 还支持排队。</p></td>
    <td valign="top"><h3>权限、附件与审批</h3><p>可发送图片、文件或仅附件消息。支持只读审查，工作区外派单需要确认目录。审批由用户本人处理。</p></td>
  </tr>
  <tr>
    <td valign="top"><h3>资源监控</h3><p>查看受管进程、内存和回收倒计时。默认均衡模式，也可切换节能或性能模式。</p></td>
    <td valign="top"><h3>组件更新</h3><p>分别检查监管器、Codex CLI、OpenCode CLI 的版本。支持单项或批量更新，安装前核对版本与来源。</p></td>
  </tr>
</table>

## 使用指南

[会话清理](#会话隔离与清理) · [权限设置](#codex-会话权限) · [工作区与合回](#git-工作区与变更验收) · [OpenCode 回滚](#opencode-文件回滚) · [内存管理](#资源监控与自动回收) · [更新方式](#组件更新) · [MCP 工具](#mcp-工具)

### 会话隔离与清理

在目标反重力对话中打开监管器或派单。即便多个对话共用一个项目，侧栏、搜索、轮次、审批和任务计数也只显示当前对话的记录。未收到对话 ID 时，面板会等待绑定，避免凭最近活跃时间选错对话。

1. 点击右上角垃圾桶打开「会话管理」。默认只管理当前对话和目录。侧栏默认加载最近 200 轮，可继续加载历史。运行中、待确认、待审批及压缩中的任务会额外显示。会话管理独立统计完整范围，确认前请核对会话和轮次数量。
2. 勾选「查看所有派单对话」，按反重力对话分组查看所有目录中的 Codex 和 OpenCode 派单。关闭弹窗或切换对话后自动恢复当前范围。
3. 点击「清除所有派单对话」并再次确认。全局清理默认只清除插件记录和附件副本，保留 Worktree 文件。若还想同步删除本插件创建的原生会话，需单独勾选。运行中任务及其关联记录会保留。反重力聊天本身不会被删除。

单条及批量清理默认保留原生会话。需要同步删除时，在「会话管理」中单独勾选。清理开始前会核对预览，范围变化时需重新确认。开始后新增的派单不加入本次清理。同一原生会话清理期间无法续跑、压缩或分叉。清理中断或结果尚未确认时，先核对原生会话，再在面板重试清理。删除记录后将无法从该记录合回 Worktree，请先处理需要合回的修改。

### 派单与审批

- 草稿及附件按反重力对话、目录、执行器和任务分别保留在当前面板。搜索、切换或刷新后，目标不匹配会暂停发送。其他窗口更改权限时，请核对当前设置再发送。面板关闭后未发送的草稿不会写入磁盘。
- 每条新派单请使用独立编号。只有重试同一请求才沿用原编号，改变工作目录、执行器或读写模式后应换用新编号。如果其他窗口删除任务并复用原派单编号，旧卡片的确认和续聊会被拒绝。面板提交成功但没有收到回执时，会根据后续查询中的派单编号、目标和内容核对是否已送达。
- OpenCode 的斜杠命令参数跟随任务。搜索、切换任务或权限变化时请先核对命令目标，之前的回执不会清空其他任务正在编辑的参数。
- 多窗口分别调整不同设置时会合并修改。同一组选项发生冲突时，面板要求重新确认。新建、续聊和确认派单都会在写入时核对配置版本。
- 点击停止会取消本轮仍在准备的发送。执行器已经收到的请求需等待中断确认。停止、失败或已有更新轮次时，迟到的插队不会自动开启下一轮。停止后仍可主动续聊有原生会话的任务。如果任务在建立原生会话前就已停止或失败，请新建派单。
- 审批卡片显示任务归属。请在发起任务的窗口核对后答复，停止中及答复提交期间暂时不能重复操作。数据库繁忙时，运行中任务的审批会等待保存。通知器交接时会给正在发送的通知保留 90 秒，避免另一实例过早重复投递。若已收到送达回执但数据库暂时被占用，只重试保存回执。

### 完成通知与数据范围

- 由 Antigravity 派单且已启用通知 Sidecar 时，任务结束或需要审批会通知原对话，主对话无需反复调用工具查询进度。面板仍会同步状态，通知器也会在本机检查待发送记录。直接在侧栏与执行器聊天时，默认不向主对话推送。
- 手动停止个别成员或修改设置导致排队项取消时，任务组仍汇总已执行成员的成功或失败结果。点击「停止全部」不会发送整组总结。重试、移除任务组历史或删除成员记录会撤销对应的待发旧摘要。已交给 `agentapi` 发送的消息无法撤回。
- 超长回复会在通知中截断，可在侧栏查看或使用 `get_task_status` 分页读取。通知可能包含任务内容、目录和文件名，分享前请检查。
- 插件数据通常保存在 `~/.gemini/antigravity/plugin_data/agent-supervisor/`。派单记录、文件差异和附件副本可能含有项目内容。新表单回答不写入答复摘要，升级不会追溯删除旧摘要。
- 执行器运行在本机，模型请求按所选 CLI 及其服务商配置发送。使用在线模型时，请遵守项目的数据使用要求。

### 侧边栏附件

把文件拖到输入框、粘贴截图，或点击回形针选取文件。消息可以只包含附件，每次最多 20 个文件，每个最多 20 MiB，合计最多 40 MiB。PNG、JPEG、GIF、WebP 以原生图片发送给 Codex 和 OpenCode。OpenCode 也接收原生 PDF 附件，其余文件通过执行器可读取的本机路径提供。总量超过 512 KiB 的附件按块上传，暂存文件限定在原对话和目录，提交后清理，未完成上传超时回收。当前窗口跨对话草稿附件合计上限为 80 MiB。使用「当前对话草稿」取回或丢弃同目录暂存的草稿。文件选择器打开期间切换目标时，面板会提示重新选择附件。删除会话后，面板按实际删除的任务实例释放草稿附件，保留文字。磁盘副本清理未完成时，下次清理或重启会重试。

附件按对话和任务实例隔离。授权前会核对附件清单和内容。旧版待授权任务如果缺少可核验的附件记录，请撤销后重新添加文件派单。

### Codex 会话权限

点击 Codex 底部的权限按钮，或打开 **原生能力 → Codex → 修改权限**。独立权限弹窗在未绑定对话时也能打开。从 OpenCode 进入不会切换当前执行器或清空草稿。

| 当前状态 | 设置范围 |
|---|---|
| 已绑定对话 | 选择后保存到当前对话，应用于后续新任务和续聊。点击「设为全局默认」才会同步到默认设置 |
| 未绑定对话 | 编辑全局默认权限，点击「保存默认权限」才写入。关闭、取消或切换对话会放弃待保存的选择 |

支持跟随 CLI 默认、只读保护、工作区安全（按需审批）、工作区自动（免审批）和完全访问。设置保存在监管器中，不改写 `~/.codex/config.toml`。**「完全访问」预设会解除沙盒限制并免审批，仅在确认项目可信后选择。** 也可以在细项中分别选择沙盒范围和审批策略。即使沙盒范围选了完全访问，审批选「CLI 默认」时仍沿用 Codex 的审批配置。

底部模式可切换续聊、新会话和只读审查。只读任务优先于写权限设置，Codex 使用只读沙盒并拒绝提权，OpenCode 限制到只读工具。原生服务不能确认所需权限或目录时，插件会停止派单并提示原因。旧版 OpenCode 会话缺少只读规则时，请新建只读会话。

派单到工作区外时，确认卡显示目标目录、任务模式、完整指令及附件名。明确指定 Codex 或 OpenCode 后，核对执行器并点击「授权目录并启动」即可，不会改变当前对话的默认执行器。未指定时仍可在授权卡上选择执行器。

宿主明确清空工作区后，原目录不再自动获得授权。默认只授权本次。仅勾选「在当前对话中记住此目录及其子目录」后才会保存授权。选择只读保护不能改变已经运行的写任务，请先停止或等待该轮结束。

### Git 工作区与变更验收

| 工作区策略 | 新建写任务时的行为 |
|---|---|
| 智能 | 默认在项目目录执行。检测到重叠写任务时，尝试从 Git 当前提交创建隔离工作树 |
| Worktree | 每条新写任务使用隔离工作树。非 Git 项目或没有初始提交时会拒绝启动 |
| 原地 | 直接在项目目录执行。发生写入冲突时拒绝启动 |

只读任务在原目录执行。非 Git 目录不能用 Worktree 解决并发写入冲突。主工作区正在被其他任务写入时，新建的隔离工作树不会复制那里的未提交编辑。如果并行任务依赖这些编辑，请先等相关任务完成，并将所需改动提交到 Git。

- 较大的 Diff 默认仅显示文件标题，展开时加载补丁，收起时释放正文。Git 项目使用独立临时索引记录派单前后差异，完成后保存本轮快照。可切换到当前工作区查看后续编辑。子目录只显示授权范围内的路径。若有外部程序同时改动文件，快照不能判断具体修改人。
- 改名文件可按原路径或新路径筛选。二进制摘要和无法可靠复制的文本补丁禁用复制，合回仍使用 Git 原始补丁。超出补丁预览限制时显示警告和文件清单，Git 读取失败时提示人工核对。非 Git 目录依赖执行器报告。计划进度保留执行器最后一次上报的状态。
- 点击「预览合回」查看实际将应用的累计变化，包括其他轮次、手动编辑和提交。确认后选择「应用并保留工作树」。源文件或目标内容变化时需要重新预览。工作树的 Git 管理目录中会以仅当前用户可读写的权限保存已应用的累计补丁，后续只应用新增差异，正常删除工作树时一并移除。
- 单独点击「清理 Worktree」核对未合回的内容，再点「确认丢弃并清理」。如含忽略文件、嵌套仓库、独有提交或无法核对的暂存内容，面板会拦截清理。请先保存需要保留的文件和提交。同一工作树的分叉共享文件。清理成功后将保留原路径与历史，不能再从该记录续聊、分叉或回滚。旧版本曾把已清理的记录改成原地执行，升级后无法可靠区分这些记录。使用强制 Worktree 模式时，非隔离任务的可写续聊会被拦截，请新建隔离会话。
- 合回支持普通文件与同名目录之间的转换。如果目标目录中还有补丁未列出的文件，请先核对并保存，避免覆盖其他改动。

### OpenCode 文件回滚

1. 在可写会话的最新轮次打开 Diff，点击「预览回滚」。预览仅读取文件范围，本轮没有文件变更时不会发起暂存。
2. 核对目标消息与路径后，再点「暂存回滚」并确认。**确认暂存会立即更改磁盘文件，可能删除该轮新增的文件。** 请勿在暂存期间手动编辑这些路径。监管器会保持目录和会话占用，其他终端与编辑器仍可操作磁盘。
3. 提交会保留回滚后的文件状态，并移除原生会话中对应的消息。取消暂存会把文件恢复到暂存前。两项操作都需确认。切换窗口或重启后可回到原任务的 Diff 页「核对暂存状态」。
4. 文件与预览不一致时会暂停操作。请先将新编辑保存到工作目录之外，核对暂存状态后再处理。不能核实的原生差异不允许直接回滚。重新暂存后，请按最新预览确认。

### 资源监控与自动回收

点击顶部齿轮中的「资源监控」，查看当前监管器实例、通知器、Codex 和 OpenCode 进程的 PID、内存、状态及空闲倒计时。面板只在打开且可见时采样，间隔约 1.2 秒。Linux 优先展示分摊共享页后的 PSS，不支持时使用 RSS 或标记部分用量不可用。统计范围不包含浏览器窗口、其他独立监管器实例或用户从终端启动的服务。

| 全局模式 | 仅探测后空闲退出 | 执行任务后空闲退出 | 用量统计 |
| --- | ---: | ---: | --- |
| 节能 | 5 秒 | 15 秒 | 手动刷新 |
| **均衡（默认）** | **15 秒** | **60 秒** | 按需刷新 |
| 性能 | 60 秒 | 300 秒 | 活动期间定期刷新 |

- 上表的空闲期限作用于 OpenCode。原生服务只在需要时启动，统计优先复用已经运行的服务。Codex 每轮结束回收对应进程。调整模式会保存到监管器的 SQLite 设置，其他实例在后续请求中读取。若配置了 `AGENT_SUPERVISOR_OPENCODE_INSPECT_IDLE_MS` 或 `AGENT_SUPERVISOR_OPENCODE_IDLE_MS`，面板以实际生效的毫秒参数为准。
- 每个执行器按项目目录缓存最近 4 份模型信息，同一目录复用进行中的探测，同时最多探测 2 个目录。OpenCode 追加消息会核对收件箱、消息记录与最终空闲状态，队列未处理完时保留目录占用。
- 「释放空闲进程」只释放当前实例空闲的 OpenCode 服务。运行、等待审批、压缩及处理请求时不允许强制回收。关闭资源弹窗或隐藏面板不取消任务。
- 退出监管器时停止新请求、回收本实例管理的进程、同步任务状态。中断未确认时继续占用写目录。若提示退出异常，请先核对 PID 与实际工作目录，再安排写任务。
- 最近活动记录按 260 条和约 2 MiB 两个上限保留，完成回复与 Diff 独立保存。连续更新时只发送变化的事件和新增文本，版本不一致时重新同步。无变化时增量查询从 160 ms 逐步放慢到 640 ms，收到变化后恢复。
- OpenCode 退出前会限时中断本实例的活动任务，核对并清理本轮确认归属的排队消息。若旧版留下未核实的忙碌会话、未投递消息或未处理的原生回滚，新版本会暂停续聊、压缩和分叉。请先核对原生会话或另建会话，不要重复提交。
- OpenCode 提交确认中断后会显示「待核实」，继续检查原生会话并保留目录占用。请勿重复发单。Codex 等本轮进程组关闭后才核验最终文件变化和释放写入占用。
- 在 Linux 上，重启后会核对上次监管器登记的进程组、系统启动标识和进程启动时间。仅对确认属于已退出实例的独立进程组自动回收。身份或退出状态无法确认时保留占用，并在资源面板显示警告。旧版未登记的进程无法追溯，其他系统上的自动恢复能力也可能受限。
- 手动压缩由后台跟踪，同一原生会话同时只允许一个操作。Codex 有运行轮次时先排队。关闭面板不取消已启动的压缩。服务意外中断后，重启会核对原操作的归属和进程状态。

### 组件更新

点击顶部「设置 → 组件更新」可查看 Agent 监管器、Codex CLI 和 OpenCode CLI 的当前版本、安装来源、更新说明和检查时间。有新版时图标显示红点。选择单项「更新」或「全部更新」，核对版本和来源后点「确认安装」。批量更新依次处理 Codex、OpenCode、监管器，自动跳过不可更新的项目。更新监管器后请重新打开面板。

- 默认在服务启动和面板打开时后台检查正式版。多个窗口共享 30 分钟缓存。手动「检查更新」可跳过缓存，连续手动刷新间隔为 15 秒。遇到限流，面板会显示可重试时间。联网失败时保留上次核实的版本并标明状态，切换更新通道不会恢复旧的安装确认。启动检查遇到数据库忙时会有限次重试，退出或关闭自动检查后停止重试。「包含预发布版」默认关闭。关闭「启动时检查更新」后仍可手动检查。设置在本机共享。
- 正式版检查分别从 npm 官方注册表查询两个 CLI 的包版本，从 GitHub 官方发布页确认监管器版本。查询预发布版或核对新版监管器安装包摘要时才使用 GitHub REST API。不会上传任务、对话、文件或登录凭据，也不会自动安装。离线或被限流时仍可派单。使用代理时，建议使用支持 `proxyEnv` 的 Node.js 版本。设置 `AGENT_SUPERVISOR_DISABLE_AUTO_CHECK=1` 可禁用后台联网检查。
- 有任务执行、等待审批、会话操作或其他窗口仍在使用目标组件时，请等待完成或释放空闲进程。更新会自动释放当前实例的空闲 OpenCode 服务。请先结束独立终端启动的同一 CLI，更新期间请勿退出反重力。安装正式版 CLI 前会核对 npm 包名和版本与 GitHub 正式发布标签是否一致。安装失败会显示结果，不自动降级、回滚或重装。
- 仅从面板确认后安装。执行器更新完成后会复核版本、在隔离目录验证原生模型接口并让各窗口刷新能力缓存。若接口验证失败，文件可能已经更新，请按面板提示核查。

| 组件 | 支持的更新来源 |
|---|---|
| [Agent 监管器](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases) | 标准插件安装目录。只接受对应 Release 的 `antigravity-agent-supervisor.tar.gz` 或带 `-v版本号` 的同名安装包，核对 GitHub 返回的 SHA-256、目录结构、版本和文件清单。替换前保留旧目录，不执行压缩包中的安装脚本。 |
| [Codex CLI](https://github.com/openai/codex/releases) | 可核实的 npm、Bun、pnpm 全局安装，使用原管理器安装明确版本的 `@openai/codex`。 |
| [OpenCode CLI](https://github.com/anomalyco/opencode/releases) | OpenCode 2 的 `~/.opencode/bin/opencode` 独立安装，或可核实的 `@opencode/cli` 全局安装。需要可用的 npm 获取对应平台包。独立版保持在原路径。 |

Linux 上仅为可识别且有写入权限的安装布局提供一键更新。Homebrew、旧版 `opencode-ai`、来源不明或无写权限时会提示手动处理。不会自动提权。GitHub Release 与 npm 平台包可能存在发布时间差，遇到未发布的目标包请稍后重试。

## 常见问题

<details>
<summary><strong>安装后找不到插件，或面板一直显示「等待绑定当前对话」</strong></summary>

确认 Antigravity 和 `bash install.sh` 在同一 Linux 环境中由同一用户运行。确认插件已启用，打开具体项目和目标对话，在该对话中说「打开 Agent监管器侧边栏」。插件不会根据最近活跃时间猜测应绑定的对话。

</details>

<details>
<summary><strong>终端能用 Codex 或 OpenCode，面板却显示未安装</strong></summary>

在宿主所在的 Linux 环境运行 `command -v node`、`command -v codex` 或 `command -v opencode`。桌面启动的程序可能没有继承终端的 `PATH`。确保宿主能直接找到 `node`，必要时在其启动环境中用 `AGENT_SUPERVISOR_CODEX_PATH` 或 `AGENT_SUPERVISOR_OPENCODE_PATH` 指定 CLI 可执行文件的绝对路径，重启宿主后刷新。

</details>

<details>
<summary><strong>任务完成后没有自动通知</strong></summary>

确认任务由 Antigravity 主对话派发。在「原生能力」查看完成通知 Sidecar 是否运行，再检查 `~/.gemini/antigravity/bin/agentapi` 或 `PATH` 中的 `agentapi` 是否可执行。主对话忙碌时，通知可能延后送达。

</details>

<details>
<summary><strong>提示 GitHub 限流或更新失败</strong></summary>

等待面板显示的时间后重新检查。若旧版仍然无法检查，可按[快速安装](#快速安装)下载正式版并校验后覆盖安装。Homebrew 或未知来源的 CLI 请通过原安装工具更新。

</details>

<details>
<summary><strong>更新后版本不匹配，或旧任务无法继续</strong></summary>

先重载插件和通知 Sidecar，再关闭旧面板并重新打开。若 OpenCode 仍有排队消息或处于忙碌状态，请核对原生会话。若有未决回滚，请从原任务的 Diff 页核对暂存状态。原工作树已经清理时，请在正确目录新建会话。

</details>

<p align="center"><img src="./assets/divider.svg" alt="" width="100%" /></p>

## MCP 工具

共注册 **29 个 MCP 工具**，其中 10 个供模型与面板共用，19 个仅供面板调用。

<details>
<summary><strong>查看常用 MCP 工具清单（10 个）</strong></summary>

<br/>

| 工具名 | 作用 |
| :--- | :--- |
| `dispatch_batch` | 兼容已有批量派单调用。需要同时打开面板时，使用 `open_supervisor` 的 `batch` 参数，组内可声明任务依赖 |
| `get_batch_status` | 按当前对话、目录和任务组编号读取状态、实际配置、用量和结果摘要 |
| `open_supervisor` | 打开/刷新侧边栏面板，或发起新的 Codex / OpenCode 任务 |
| `continue_task` | 在可恢复的原生会话与目录中继续追问或换模型重试 |
| `steer_task` | 向运行中任务实时插队纠偏（OpenCode 支持 `steer` / `queue`） |
| `cancel_task` | 请求停止运行中的任务或撤销待确认任务，等待执行器确认 |
| `get_task_status` | 按需查询任务状态、计划进度、上下文用量与分页回复 |
| `get_task_diff` | 查看本轮任务快照或当前工作区的 Git 差异，超限时提供预览提示 |
| `set_executor` | 切换当前对话默认执行器（`codex` / `opencode` / `ask`） |
| `list_models` | 读取本机 Codex / OpenCode 全部可用模型、思考档位、能力与额度 |

<sub>面板内部专用工具（对模型隐藏）包括 <code>automation_settings</code> · <code>batch_control</code> · <code>ui_handshake</code> · <code>manage_updates</code> · <code>resource_monitor</code> · <code>stage_attachment</code> · <code>reply_question</code> · <code>list_dispatch_conversations</code> · <code>poll_state</code> · <code>stream_task</code> · <code>save_settings</code> · <code>confirm_pending</code> · <code>compact_context</code> · <code>fork_session</code> · <code>run_opencode_action</code> · <code>delete_task</code> · <code>apply_worktree</code> · <code>clear_sessions</code> · <code>get_session_history</code></sub>

</details>

<p align="center"><img src="./assets/divider.svg" alt="" width="100%" /></p>

## 本地开发

```bash
npm ci
npm run typecheck
npm run build
npm test
```

开发需要 Git、Node.js 和 npm。CI 在 Ubuntu 上分别使用 Node.js 22 和 24 执行检查。回归测试使用临时工作目录和隔离数据。面板测试需要 Chrome 或 Chromium，可设置 `CHROME_BIN` 指向可执行文件。

构建自动输出 `dist/server.mjs`、`dist/notifier.mjs` 与自包含单文件面板 `ui/app.html`。

<br/>

<p align="center"><img src="./assets/divider.svg" alt="" width="100%" /></p>

<div align="center">
  <sub>Released under the <a href="./LICENSE">MIT License</a> · Created by <a href="https://github.com/L-Z-M-Happy">L-Z-M-Happy</a></sub>
</div>
