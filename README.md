<div align="center">

<img src="./assets/banner.svg" alt="Agent 监管器 · 在 Antigravity 侧边栏调度本机 Codex 和 OpenCode" width="100%" />

**在 Antigravity 里，一句话让 Codex 和 OpenCode 并行审查或分步协作。**

[![最新版本](https://img.shields.io/github/v/release/L-Z-M-Happy/antigravity-agent-supervisor?style=flat-square&label=Release&color=4285F4)](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/latest) [![构建与测试](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/actions/workflows/check.yml/badge.svg?branch=main)](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/actions/workflows/check.yml) [![下载量](https://img.shields.io/github/downloads/L-Z-M-Happy/antigravity-agent-supervisor/total?style=flat-square&label=Downloads&color=9B5CFF)](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases) [![MIT](https://img.shields.io/badge/License-MIT-FBBC04?style=flat-square)](./LICENSE)

[**下载安装包**](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/latest/download/antigravity-agent-supervisor.tar.gz) · [界面预览](./docs/guide.md#界面预览) · [使用指南](./docs/guide.md) · [常见问题](./docs/guide.md#常见问题)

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

## 快速安装

**目前仅支持 Linux，Windows 正在适配中。**

准备好 Antigravity、Bash 和 [Node.js 22.13+](https://nodejs.org/en/download)，再配置 [Codex CLI](https://developers.openai.com/codex/cli/) 或 [OpenCode CLI 2.x](https://opencode.ai/docs/)，任选一个即可。[环境自检](./docs/guide.md#平台与必备工具)

下载 [安装包](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/latest/download/antigravity-agent-supervisor.tar.gz) 和 [SHA256SUMS](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/latest/download/SHA256SUMS) 到同一空目录，用运行 Antigravity 的用户执行以下命令。

```bash
sha256sum -c SHA256SUMS &&
tar -xzf antigravity-agent-supervisor.tar.gz &&
cd antigravity-agent-supervisor &&
bash install.sh
```

在插件管理中启用 **Agent监管器**。如需让审批请求和完成通知回到原对话，同时启用 **完成通知 Sidecar**。

## 首次派单

打开项目，在目标 Antigravity 对话里试一句。想先选模型和权限，可以先说「打开监管器，先不要派单」。

> 请让 Codex 只读审查当前项目，列出最值得修复的三个问题，标明文件和行号。

## 多模型协作

在齿轮设置中开启「反重力自动调度」，勾选允许的模型和 Agent。**默认关闭，开启后对本机所有反重力对话生效。** 建议首次保留「逐组确认」和「只读」。

> 请让 OpenCode 的 plan 分析这次改动，再让 Codex 复核结论，列出分歧和遗漏。全程只读。

前置任务的回复摘录会发给下游模型，各模型可能分别计费。并行写入使用独立 Git 工作树，合回前由你确认。[查看授权和工作树说明](./docs/guide.md#多模型协作)

<details>
<summary><strong>展开查看任务进度和侧栏界面</strong></summary>

![侧栏显示任务进度、计划、工具调用与回复，使用示例数据](./assets/screenshots/progress.png)

[更多截图](./docs/guide.md#界面预览) · [自动调度设置](./assets/screenshots/automation.png) · [任务组与依赖](./assets/screenshots/batch.png)

</details>

<p align="center"><img src="./assets/divider.svg" alt="" width="100%" /></p>

<div align="center">

[安装与升级](./docs/guide.md#启用与升级) · [会话管理](./docs/guide.md#会话隔离与清理) · [MCP 工具](./docs/guide.md#mcp-工具) · [本地开发](./docs/guide.md#本地开发) · [MIT License](./LICENSE)

</div>
