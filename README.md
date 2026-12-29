<div align="center">

<img src="./assets/banner.svg" alt="Agent 监管器 · 在 Antigravity 侧边栏调度本机 Codex 和 OpenCode" width="100%" />

**在反重力里派单给 Codex 和 OpenCode，在侧栏接着聊、看 Diff、做复审。**

[![最新版本](https://img.shields.io/github/v/release/L-Z-M-Happy/antigravity-agent-supervisor?style=flat-square&label=Release&color=4285F4)](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/latest) [![构建与测试](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/actions/workflows/check.yml/badge.svg?branch=main)](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/actions/workflows/check.yml) [![下载量](https://img.shields.io/github/downloads/L-Z-M-Happy/antigravity-agent-supervisor/total?style=flat-square&label=Downloads&color=9B5CFF)](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases) [![MIT](https://img.shields.io/badge/License-MIT-FBBC04?style=flat-square)](./LICENSE)

[**下载正式版**](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/latest/download/antigravity-agent-supervisor.tar.gz) · [校验文件](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/latest/download/SHA256SUMS) · [安装说明](#安装) · [协作实录](#从一行-css-看两个-agent-怎么配合) · [Releases](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases) · [使用指南](./docs/guide.md) · [常见问题](./docs/guide.md#常见问题)

<table>
  <tr>
    <td width="200" align="center" valign="top">
      <a href="./docs/guide.md#多模型协作"><img src="./assets/icons/dispatch.svg" alt="" width="46" height="46" /><br/><strong>派单</strong></a><br/>
      <sub>多模型协作</sub>
    </td>
    <td width="200" align="center" valign="top">
      <a href="./docs/guide.md#派单与审批"><img src="./assets/icons/approval.svg" alt="" width="46" height="46" /><br/><strong>审批</strong></a><br/>
      <sub>按需授权</sub>
    </td>
    <td width="200" align="center" valign="top">
      <a href="./docs/guide.md#git-工作区与变更验收"><img src="./assets/icons/review.svg" alt="" width="46" height="46" /><br/><strong>审查</strong></a><br/>
      <sub>预览改动</sub>
    </td>
    <td width="200" align="center" valign="top">
      <a href="./docs/guide.md#资源监控与自动回收"><img src="./assets/icons/monitor.svg" alt="" width="46" height="46" /><br/><strong>监控</strong></a><br/>
      <sub>内存与进程</sub>
    </td>
  </tr>
</table>

</div>

> **v1.5.0** 侧栏用短模型名显示，悬停或打开菜单可核对完整供应商 ID。另一窗口切换 OpenCode 模型后，新建或续聊前会提示核对已有草稿。Worktree 合回和清理会重新核对文件字节、暂存区和排队任务。[查看更新说明](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/tag/v1.5.0)

> 未打开项目时也能查看模型、修改设置和检查更新。监管器在临时目录探测模型，派单前需要选定实际项目。发布包和安装文件均排除 `.opencode/`、`.codex/`。[了解更新时的清理范围](./docs/guide.md#组件更新)

> **首次启动遇到 `database is locked`，随后提示 `initialize: EOF`？** [v1.3.6](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/tag/v1.3.6) 修复了多个窗口和通知服务同时启动时的数据库锁冲突。旧版面板打不开时，可以[下载正式版覆盖安装](#安装正式版)，无需删除数据库。

## 我为什么写这个插件

我平时在 Antigravity（反重力）里讨论需求。碰到一个 bug，有时想让 OpenCode 先动手修，再请 Codex 看看有没有漏掉的情况。我不想来回切终端，给两边各讲一遍项目背景，就把派单、追问和看改动这几件事放进了同一个侧栏。

做这个插件时，最费心的是让两个工具交接好代码。假设 OpenCode 在独立的 Git 工作树里写了一个新文件，这时从项目主目录启动 Codex，它根本看不到那个文件。把两段对话接起来，解决不了这个问题。

所以我在侧栏里把**谁改的、审的是第几轮**放在了一起。选定审查对象后，监管器会把审查者带到开发者实际写代码的目录里。你可以从审查对话直接打开那一轮的 Diff，自己对一遍。

## 从一行 CSS 看两个 Agent 怎么配合

下面是我联调 v1.3.2 时用的例子。一个骑自行车的 SVG 动画，车轮和脚踏各有一段动画。我想调慢速度，又怕只改到其中一处，就把任务这样交给反重力。

> 让 OpenCode 在独立工作树里新建 `motion.css`，让车轮和脚踏共用一个动画周期。写完交给 Codex，只读检查这次改动，先不要合回主目录。

### 派单前，我先核对分工和权限

| 整组分工 | 展开调整 Codex 的任务 |
| :---: | :---: |
| [![两名成员的任务、权限和依赖，Codex 审查第一项](./assets/screenshots/team.png)](./assets/screenshots/team.png) | [![编辑完整指令，选择模型、推理档位和审查对象](./assets/screenshots/assignment.png)](./assets/screenshots/assignment.png) |

左图里，OpenCode 的 `build` 可以编辑文件，Codex 是只读。右图最下面的「审查对象」选了第一项。这样，Codex 会等 OpenCode 写完，再到同一份工作树里启动自己的会话。确认一次就能派出整组。

这里我特意写了「独立工作树」。虽然有两个成员，实际动手改文件的只有 OpenCode。如果沿用智能模式，没碰上其他写任务，它就会直接在主目录里改。

平时只派一件事就简单得多。比如「让 Codex 只读检查登录超时的原因」，在已授权的项目里会直接派给 Codex。只装了一个 CLI 也能用。

### 写到一半，怎么单独追问一个成员

| 从审查对话切换成员 | 在 OpenCode 原会话里追问 |
| :---: | :---: |
| [![从成员菜单查看各自的任务、模型、权限和状态](./assets/screenshots/members.png)](./assets/screenshots/members.png) | [![OpenCode 第一轮回复以及准备发给它的调速要求](./assets/screenshots/follow-up.png)](./assets/screenshots/follow-up.png) |

第一轮文件里写的是 `1.246s`。这时我从 Codex 的审查对话切回 OpenCode，在底部补了一句。

> 请把动画速度再调慢一些，保留原有的同步关系。

这句话只发给 OpenCode。要是 Codex 还在读第一轮代码，监管器会把这条追问排成新一轮。启动前可以单独撤销，上一轮结果仍然保留。如果 OpenCode 还在执行上一步，点「排队」会把消息发进它自己的会话。这样的消息无法单独撤销，点「停止」会中断整轮。

### 改了第二次，第一份审查报告还算数吗

| 第一轮结论已过期 | 第二轮实际改动 |
| :---: | :---: |
| [![协作页标出待复审，并提供重新审查入口](./assets/screenshots/review-needed.png)](./assets/screenshots/review-needed.png) | [![motion.css 的第二轮差异，动画周期从 1.246 秒改为 1.735 秒](./assets/screenshots/review-diff.png)](./assets/screenshots/review-diff.png) |

右图就是这次追问产生的全部改动。两个选择器还在同一条规则里，周期从 `1.246s` 变成了 `1.735s`。左图里第一份审查已经标成「待复审」。点「重新审查」后，Codex 会开一个新的只读会话，开发任务不会再跑一遍。

为了确认交接真的生效，我在测试里让 Codex 直接执行 `cat motion.css`。两轮分别读到了上面两个值，主目录始终没有这个文件。要是下游成员已经根据第一份审查写了报告，那份报告也会标成「待更新」，直到你让对应成员重新核对。

准备合回时，我会让反重力查两件事。Codex 审完以后，工作树有没有再变过？哪些测试实际跑过？最后我会回到 OpenCode 那边点「预览合回」，看看两轮累计要带回主目录的改动。单看上面第二轮的 Diff，就只能看到这次调速。

这六张图来自同一次侧栏联调。测试使用真实的 Codex 和 OpenCode CLI、本地模拟的模型回复和临时 Git 仓库。点图可以查看原图。[更多界面截图](./docs/guide.md#界面预览) · [工作树与合回](./docs/guide.md#git-工作区与变更验收)

## 安装

**目前仅支持 Linux，Windows 正在适配中。**

需要 [Antigravity](https://antigravity.google/download)、Bash 和 [Node.js](https://nodejs.org/en/download)。推荐 Node.js 24，使用 22 系列时至少需要 22.13.0。[Codex CLI](https://developers.openai.com/codex/cli/) 和 [OpenCode CLI 2.x](https://opencode.ai/docs/) 至少装一个，先在终端里确认能正常对话。要用独立工作树，还需要安装 Git，并且仓库里至少有一次提交。

### 安装正式版

从 [GitHub Releases](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/latest) 下载 [安装包](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/latest/download/antigravity-agent-supervisor.tar.gz) 和 [SHA256SUMS](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/latest/download/SHA256SUMS)，放在同一个空目录里。用平时运行反重力的用户打开终端，在这个目录执行以下命令。

```bash
sha256sum -c SHA256SUMS &&
tar -xzf antigravity-agent-supervisor.tar.gz &&
cd antigravity-agent-supervisor &&
bash install.sh
```

### 安装主分支

想试还没发版的改动，可以直接从 `main` 安装。仓库附带构建好的文件，不用另跑 `npm install`。

```bash
git clone https://github.com/L-Z-M-Happy/antigravity-agent-supervisor.git
cd antigravity-agent-supervisor
bash install.sh
```

两种方式装好后，都要在反重力的插件管理里启用 **Agent监管器**。如果希望任务完成或需要审批时能在原对话里收到消息，再启用 **Agent监管器完成通知** Sidecar。把鼠标停在刷新按钮上，可以查看当前连接的服务版本。

### 已经安装过，怎么更新

先处理运行中的任务、待审批和待回滚事项，再打开「设置 → 组件更新」。如果 GitHub 暂时限制了请求，可以等到面板提示的时间再检查，或按上面的步骤下载、校验并安装。安装后重新打开侧栏，仍显示旧版时再重载插件和通知 Sidecar。

升级前，先核对并保存接力开发中的改动。升级到 v1.5.0 后，请重新预览待合回或待清理的工作树。v1.4.1 及更早版本从原地交给 Worktree 的旧任务缺少逐字节核验记录，升级后仍可查看历史和文件，但无法验证来源时会阻止追问或合回。请保留工作树并核对后重新派单。

从 v1.3.6 起，监管器和通知服务遇到短暂的数据库占用会自动等待并重试。如果约 5 秒后仍提示占用，请等其他窗口完成操作，再重载插件和通知服务。[查看启动排障步骤](./docs/guide.md#常见问题)

从 v1.3.5 起，手动安装脚本与在线更新器都会先暂存旧版。新版就位并核对文件后，自动删除这次替换下来的旧程序。v1.3.8 的安装器还会清理本次旧安装中确认无数据、无占用的 OpenCode Goal 残留。旧版发起的在线升级仍沿用旧版清理规则。切换或校验失败时会尝试还原旧版。[查看恢复方法和适用范围](./docs/guide.md#组件更新)

[安装 CLI 和检查环境](./docs/guide.md#平台与必备工具) · [升级已有安装](./docs/guide.md#启用与升级) · [排查常见问题](./docs/guide.md#常见问题)

## 日常怎么用

### 先选好模型，再发第一条任务

在目标对话里说「打开监管器，先不要派单」。等侧栏绑定当前对话，切到 Codex 或 OpenCode，就可以在底部选模型、思考强度和权限。任务卡上显示的是这一轮实际回报的模型，底部显示的是准备发下一条时用的配置。

打开模型菜单时，监管器会按当前项目核对列表。OpenCode Go 与普通 OpenCode 的同名模型分开显示。使用 Go 时请确认完整 ID 以 `opencode-go/` 开头。选中后只影响当前对话，需要跨对话复用时点「设为默认模型」，已有单独设置的对话仍保留原选择。刚添加了供应商或模型，可以重新打开菜单。如果仍然找不到，点击右上角刷新。遇到 OpenCode 配置变化且服务正在使用时，等任务结束再刷新。[了解刷新时机](./docs/guide.md#模型列表什么时候刷新)

第一次用，建议挑一个自己熟悉的功能，让它顺着代码走一遍。

> 让 Codex 查一下这个项目从点击登录到保存会话都经过了哪些文件。如果请求超时，用户会看到什么？标出相关代码的位置，先不要改文件。

如果只是想弄懂上次改了什么，可以直接说「请你根据上一轮的回复和 Diff 解释一下，别再派单」。在侧栏的可编辑会话里追问一句「只解释」，不会收回原有写权限。

### 什么时候分两次派

「OpenCode 改完，Codex 接着审」可以一次交给监管器。换成下面这句话，我会先看 Codex 的结论。

> 先让 Codex 只读审查登录重试方案。只有它明确同意，才让 OpenCode 实现。

即使 Codex 回答「方案有问题」，它的审查任务也算执行完了。所以第一步只派审查，反重力核实意见后再决定能否派写入任务。想自己把关，也可以直接说「等我确认再改」。

### 让几个模型各看一遍

协作卡片用 K、M、B 显示 token 数，悬停可看精确值。

有些任务适合各自独立地看完再比较。比如审论文时，可以让不同的模型分别读同一份文稿，最后把意见带回主对话。

> 用两个不同的 OpenCode 模型检查 `paper.md`。一个专门找实验设计的问题，另一个对照表格核对正文里的数字。都只读，最后把意见不一致的地方单独列出来。

在「协作」里可以看到两边各自的进度。想知道某个判断是怎么来的，就进入对应成员的对话追问。切到另一位成员时，没发出去的文字和附件会留在原来的输入框里。关闭面板前记得处理草稿，它们只保存在当前面板中。

## 权限和机器占用

| Codex 当前会话的权限 | 资源监控与空闲回收 |
| :---: | :---: |
| [![选择 Codex 的沙盒范围和命令审批策略](./assets/screenshots/permissions.png)](./assets/screenshots/permissions.png) | [![查看各进程内存、空闲倒计时和预留内存设置，图中为示例数据](./assets/screenshots/resources.png)](./assets/screenshots/resources.png) |

**确认分工以后，为什么有时还会弹审批？** 我把派单和执行命令分开处理。Codex 按侧栏选定的沙盒和审批策略执行。OpenCode 的 `plan` 按只读处理，`build` 沿用本机的 Agent 权限。如果本机配置要求某条命令先审批，侧栏仍会把它列出来。

**同时跑几个合适？** 默认的均衡模式最多同时跑 3 项。机器内存紧张时，可以在「设置」里调低最大并发数，也可以在「资源监控」里给其他程序留出内存。资源不足时协作任务会排队，单独派单会提示稍后重试。上图的进程和内存数字是示例，实际用量取决于你的项目和 CLI。

**换个对话，刚才的任务去哪了？** 我经常在同一个仓库里开几个反重力对话，所以侧栏按对话和工作目录分别显示记录。要找其他对话里的任务，可以点右上角的垃圾桶，打开「会话管理」，勾选「查看所有派单对话」。只查看不会删除记录。

模型请求会按本机 CLI 的配置发送给服务商，后续成员也会收到前置任务的回复摘录。处理私有代码时，请先核对模型来源、文件范围和计费方式。

## 如果你也想改这个插件

我把调度和侧栏分开写了。遇到「第二个任务为什么还没开始」，可以先看 [任务组调度](./src/batches.ts) 里的前置依赖和并发检查。要弄清楚「Codex 到底读了哪个目录」，从 [代码交接](./src/review-guard.ts) 和 [版本核验](./src/review-evidence.ts) 看起。侧栏的组卡片和成员切换分别在 [automation-panel.ts](./ui-src/automation-panel.ts) 和 [app.ts](./ui-src/app.ts)。

仓库里有一组 [交接回归测试](./tests/coordinator.test.mjs)。调试这部分时，我会特意在审查结束、下游还没启动的间隙修改文件，检查旧结论能不能被拦住。如果你改了调度逻辑，建议也跑一下这个场景。

```bash
npm ci
npm run typecheck
npm run build
node --test --test-name-pattern='handoff:' tests/coordinator.test.mjs
```

完整测试用 `npm test`，面板用例还需要 Chrome 或 Chromium。[本地开发说明](./docs/guide.md#本地开发)

<p align="center"><img src="./assets/divider.svg" alt="" width="100%" /></p>

<div align="center">

[安装与升级](./docs/guide.md#启用与升级) · [会话管理](./docs/guide.md#会话隔离与清理) · [MCP 工具](./docs/guide.md#mcp-工具) · [本地开发](./docs/guide.md#本地开发) · [MIT License](./LICENSE)

</div>
