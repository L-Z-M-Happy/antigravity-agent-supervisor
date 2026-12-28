<div align="center">

<img src="./assets/banner.svg" alt="Agent 监管器 · 在 Antigravity 侧边栏调度本机 Codex 和 OpenCode" width="100%" />

**在 Antigravity 里把任务交给本机的 Codex 或 OpenCode，随时到侧栏看进度、追问和检查改动。**

[![最新版本](https://img.shields.io/github/v/release/L-Z-M-Happy/antigravity-agent-supervisor?style=flat-square&label=Release&color=4285F4)](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/latest) [![构建与测试](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/actions/workflows/check.yml/badge.svg?branch=main)](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/actions/workflows/check.yml) [![下载量](https://img.shields.io/github/downloads/L-Z-M-Happy/antigravity-agent-supervisor/total?style=flat-square&label=Downloads&color=9B5CFF)](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases) [![MIT](https://img.shields.io/badge/License-MIT-FBBC04?style=flat-square)](./LICENSE)

[**下载正式版**](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/latest/download/antigravity-agent-supervisor.tar.gz) · [安装主分支](#安装主分支) · [界面预览](./docs/guide.md#界面预览) · [使用指南](./docs/guide.md) · [常见问题](./docs/guide.md#常见问题)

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

## 为什么做这个插件

我经常想把写代码和审代码分开，交给两个模型来做。这里有个很容易忽略的问题。**OpenCode 刚改完的文件，Codex 能看到吗？**

比如 OpenCode 在独立的 Git 工作树里改了几个文件，主目录里还是旧代码。这时候从主目录启动 Codex，就算把 OpenCode 的回复完整贴过去，Codex 打开文件看到的也可能是修改前的版本。

Agent 监管器把这几步放回了反重力的同一个对话里。你在主对话里说清楚想做什么，右侧会列出每个成员负责的事、用的模型、能不能改文件，以及要等谁先完成。审查任务可以直接跟到开发成员的工作目录里，连没提交的新文件也能看到。

只装了一个 CLI 也可以用。平时让 Codex 查个问题，或者叫 OpenCode 补两条测试，直接点名就行。插件沿用本机 CLI 的登录状态和模型配置。

## 看一次完整的派单

拿一个骑自行车的 SVG 动画举例。车轮和脚踏各自用了一个动画周期，调慢车轮以后，脚还在按原来的速度蹬。我会把这件事拆成两步，在反重力里一起交代清楚。

> 让 OpenCode 在独立工作树里改一下骑行动画，把车轮和脚踏的周期统一写到 `motion.css`。改完让 Codex 只读检查这次改动，先别合回主目录。

<p align="center">
  <img src="./assets/screenshots/batch.png" alt="协作确认页，OpenCode 可编辑独立工作树，Codex 只读审查第一位成员修改的文件" width="430" />
</p>

图里第二项写着「审查 01」，意思是 Codex 会等第一项结束，再去读 OpenCode 刚改过的文件。这里可以展开检查完整指令，换模型或调整分工。确认一次就能派出整组。图中的示例目录在工作区外，所以按钮也会写明这次要授权的目录。

如果看完效果，觉得骑得还是太快，点 OpenCode 那一项的「进入对话」，接着说就行。

> 再慢一点，两个动画都改成 1.7 秒。其他地方先别动。

这句话只发给 OpenCode。要是 Codex 还在审查，新的写入会先排队，避免它读到改了一半的文件。等 OpenCode 写完，原来的审查结论会标成「待复审」。点「重新审查」就能让 Codex 看新一轮的代码。引用了旧结论的报告也会标成「待更新」，不会混进最新汇总。

最后在「代码审查」里看一遍 Diff，确认改动合适，再决定要不要合回主目录。[查看代码交接和复审说明](./docs/guide.md#组内细聊与代码交接)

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

本文介绍的是 `main` 分支的功能。上面演示的成员对话和代码交接从 **v1.3.2** 开始提供。如果页首的 Release 徽章显示的版本更早，可以直接安装主分支。仓库里带了构建好的文件，不用再跑 `npm install`。

```bash
git clone https://github.com/L-Z-M-Happy/antigravity-agent-supervisor.git
cd antigravity-agent-supervisor
bash install.sh
```

两种方式装好后，都要在反重力的插件管理里启用 **Agent监管器**。如果希望任务完成或需要审批时能在原对话里收到消息，再启用 **Agent监管器完成通知** Sidecar。覆盖安装后请重载插件和 Sidecar，重新打开侧栏。把鼠标停在刷新按钮上，可以查看当前连接的服务版本。

[安装 CLI 和检查环境](./docs/guide.md#平台与必备工具) · [升级已有安装](./docs/guide.md#启用与升级) · [排查常见问题](./docs/guide.md#常见问题)

## 日常怎么用

### 先选好模型，再发第一条任务

在目标对话里说「打开监管器，先不要派单」。等侧栏绑定当前对话，切到 Codex 或 OpenCode，就可以在底部选模型、思考强度和权限。任务卡上显示的是这一轮实际回报的模型，底部显示的是准备发下一条时用的配置。

第一次用，建议挑一个自己熟悉的功能，让它顺着代码走一遍。

> 让 Codex 查一下这个项目从点击登录到保存会话都经过了哪些文件。如果请求超时，用户会看到什么？标出相关代码的位置，先不要改文件。

### 让几个模型各看一遍

有些任务适合各自独立地看完再比较。比如审论文时，可以让不同的模型分别读同一份文稿，最后把意见带回主对话。

> 用两个不同的 OpenCode 模型检查 `paper.md`。一个专门找实验设计的问题，另一个对照表格核对正文里的数字。都只读，最后把意见不一致的地方单独列出来。

在「协作」里可以看到两边各自的进度。想知道某个判断是怎么来的，就进入对应成员的对话追问。切到另一位成员时，没发出去的文字和附件会留在原来的输入框里。关闭面板前记得处理草稿，它们只保存在当前面板中。

### 几个容易弄混的地方

- **为什么换了对话，刚才的任务就看不到了？** 侧栏只显示当前反重力对话和目录的派单。即使两个对话打开了同一个项目，记录也分开。要查看其他对话，打开右上角的「会话管理」，勾选「查看所有派单对话」。
- **已经点了确认，为什么还会问权限？** 整组确认决定把哪些任务交给谁。执行中的命令是否需要批准，取决于 Codex 的侧栏权限或 OpenCode 的原生 Agent 配置。OpenCode 的 `plan` 按只读处理，`build` 沿用本机配置。
- **两个成员同时写代码，能直接看到彼此的改动吗？** 在各自的工作树里写入时，彼此看不到对方未合回的改动。如果是一个人写、另一个人审，把审查对象指定为开发成员。如果两个人分别改了前后端，要等两份改动合到一起再做联调。
- **机器有点吃力，怎么少跑几个？** 在右上角「设置」里调低最大并发数。默认均衡模式最多同时运行 3 项。「资源监控」里可以看各个进程占了多少内存，也能调整预留内存。资源不足时，协作任务排队，单独派单会提示稍后重试。

执行器运行在本机，模型请求仍会按各自 CLI 的配置发送给模型服务商。协作时，后续成员会收到前置任务的回复摘录。处理私有项目时，建议先核对模型来源、文件范围和各自的计费方式。

<details>
<summary><strong>展开查看任务进度、代码差异和资源监控</strong></summary>

| 单个成员的执行进度 | 本轮代码改动 |
| --- | --- |
| ![侧栏中的执行计划、工具调用与回复](./assets/screenshots/progress.png) | ![按文件查看本轮新增和删除的代码](./assets/screenshots/diff.png) |
| **并发设置** | **进程与内存占用** |
| ![最大并发数和设置入口](./assets/screenshots/automation.png) | ![资源模式和进程内存](./assets/screenshots/resources.png) |

</details>

<p align="center"><img src="./assets/divider.svg" alt="" width="100%" /></p>

<div align="center">

[安装与升级](./docs/guide.md#启用与升级) · [会话管理](./docs/guide.md#会话隔离与清理) · [MCP 工具](./docs/guide.md#mcp-工具) · [本地开发](./docs/guide.md#本地开发) · [MIT License](./LICENSE)

</div>
