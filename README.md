<div align="center">

<a href="https://github.com/L-Z-M-Happy/antigravity-agent-supervisor">
  <img src="./assets/banner.svg" alt="Agent监管器 — Antigravity Agent Supervisor" width="100%" />
</a>

<br/>

<p>
  <a href="#快速安装">
    <img src="https://img.shields.io/badge/version-v1.2.4-4285F4?style=for-the-badge&labelColor=111116" alt="Version v1.2.4" />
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
> 插件直接调用本机已安装的 `codex` 与 `opencode` 原生接口，**不会改动你原有的配置文件、插件、技能或登录态**。日常面板仅显示**当前 Antigravity 对话和工作目录**下的派单。只有在「会话管理」中主动勾选「查看所有派单对话」，才会加载跨对话的派单摘要。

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
      <p>实时显示当前会话上下文 Token 占用与缓存命中率，支持一键压缩（Codex 运行中自动排队，压缩时显示圆形旋转进度环并真实跟踪 Codex / OpenCode 的完成或失败）与会话分叉；面板内直接查看 Codex 5h/7d 额度、OpenCode 7 天分模型/工具统计，并可带参执行 OpenCode 原生 Agent 与斜杠命令。</p>
    </td>
    <td width="50%" valign="top">
      <h3>零轮询完成通知与精准清理</h3>
      <p>启用 <code>Agent监管器完成通知</code> Sidecar 后，Antigravity 派单完成或需审批时自动推送完整报告（0 轮询 Token 消耗）；你在侧边栏单独与 Agent 聊天时不打扰主对话。支持按当前对话与目录精准清理记录并可选同步删除对应原生会话。</p>
    </td>
  </tr>
</table>

<p align="center"><img src="./assets/divider.svg" alt="" width="100%" /></p>

### 会话隔离与清理

在目标反重力对话中打开监管器或派单。即便多个对话共用一个项目，侧栏、搜索、轮次、审批和任务计数也只显示当前对话的记录。未收到对话 ID 时，面板会等待绑定，避免凭最近活跃时间选错对话。

1. 点击右上角垃圾桶打开「会话管理」。默认只管理当前对话和目录。侧栏默认加载最近 200 轮，可继续加载历史。运行中、待确认、待审批及压缩中的任务会额外显示。会话管理独立统计完整范围，确认前请核对会话和轮次数量。
2. 勾选「查看所有派单对话」，按反重力对话分组查看所有目录中的 Codex 和 OpenCode 派单。关闭弹窗或切换对话后自动恢复当前范围。
3. 点击「清除所有派单对话」并再次确认。全局清理默认只清除插件记录和附件副本，保留 Worktree 文件。若还想同步删除本插件创建的原生会话，需单独勾选。运行中任务及其关联记录会保留。反重力聊天本身不会被删除。

单条及批量清理默认保留原生会话。需要同步删除时，在「会话管理」中单独勾选。清理开始前会核对预览，范围变化时需重新确认。开始后新增的派单不加入本次清理。同一原生会话清理期间无法续跑、压缩或分叉。清理中断或结果尚未确认时，先核对原生会话，再在面板重试清理。删除记录后将无法从该记录合回 Worktree，请先处理需要合回的修改。

### 派单与审批

- 草稿及附件按反重力对话、目录、执行器和任务分别保留在当前面板。搜索、切换或刷新后，目标不匹配会暂停发送。其他窗口更改权限时，请核对当前设置再发送。面板关闭后未发送的草稿不会写入磁盘。
- 每条派单都有独立标识。如果其他窗口删除任务并复用原派单编号，旧卡片的确认和续聊会被拒绝。面板提交成功但没有收到回执时，会根据后续查询中的派单编号、目标和内容核对是否已送达。
- OpenCode 的斜杠命令参数跟随任务。搜索、切换任务或权限变化时请先核对命令目标，之前的回执不会清空其他任务正在编辑的参数。
- 多窗口分别调整不同设置时会合并修改。同一组选项发生冲突时，面板要求重新确认。新建、续聊和确认派单都会在写入时核对配置版本。
- 点击停止会取消本轮仍在准备的发送。执行器已经收到的请求需等待中断确认。停止、失败或已有更新轮次时，迟到的插队不会自动开启下一轮。停止后仍可主动续聊有原生会话的任务。
- 审批卡片显示任务归属。请在发起任务的窗口核对后答复，停止中及答复提交期间暂时不能重复操作。数据库繁忙时，运行中任务的审批会等待保存。通知器交接时会给正在发送的通知保留 90 秒，避免另一实例过早重复投递。若已收到送达回执但数据库暂时被占用，只重试保存回执。

### 组件更新

点击顶部「组件更新」可查看 Agent 监管器、Codex CLI 和 OpenCode CLI 的当前版本、安装来源、更新说明和检查时间。有新版时图标显示红点。选择单项「更新」或「全部更新」，核对版本和来源后点「确认安装」。批量更新依次处理 Codex、OpenCode、监管器，自动跳过不可更新的项目。更新监管器后请重新打开面板。

- 默认在服务启动和面板打开时后台检查正式版。多个窗口共享 30 分钟缓存。手动「检查更新」可跳过缓存，连续手动刷新间隔为 15 秒。遇到限流，面板会显示可重试时间。联网失败时保留上次核实的版本并标明状态，切换更新通道不会恢复旧的安装确认。启动检查遇到数据库忙时会有限次重试，退出或关闭自动检查后停止重试。「包含预发布版」默认关闭。关闭「启动时检查更新」后仍可手动检查。设置在本机共享。
- 正式版检查分别从 npm 官方注册表查询两个 CLI 的包版本，从 GitHub 官方发布页确认监管器版本。查询预发布版或核对新版监管器安装包摘要时才使用 GitHub REST API。不会上传任务、对话、文件或登录凭据，也不会自动安装。离线或被限流时仍可派单。使用代理时，建议使用支持 `proxyEnv` 的 Node.js 版本。设置 `AGENT_SUPERVISOR_DISABLE_AUTO_CHECK=1` 可禁用后台联网检查。
- 有任务执行、等待审批、会话操作或其他窗口仍在使用目标组件时，请等待完成或释放空闲进程。更新会自动释放当前实例的空闲 OpenCode 服务。请先结束独立终端启动的同一 CLI，更新期间请勿退出反重力。安装正式版 CLI 前会核对 npm 包名和版本与 GitHub 正式发布标签是否一致。安装失败会显示结果，不自动降级、回滚或重装。
- 仅从面板确认后安装。执行器更新完成后会复核版本、在隔离目录验证原生模型接口并让各窗口刷新能力缓存。若接口验证失败，文件可能已经更新，请按面板提示核查。

| 组件 | 支持的更新来源 |
|---|---|
| [Agent 监管器](https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases) | 标准插件安装目录。只接受对应 Release 的 `antigravity-agent-supervisor.tar.gz` 或带 `-v版本号` 的同名安装包，核对 GitHub 返回的 SHA-256、目录结构、版本和文件清单。替换前保留旧目录，不执行压缩包中的安装脚本。 |
| [Codex CLI](https://github.com/openai/codex/releases) | 可核实的 npm、Bun、pnpm 全局安装，使用原管理器安装明确版本的 `@openai/codex`。 |
| [OpenCode CLI](https://github.com/anomalyco/opencode/releases) | OpenCode 2 的 `~/.opencode/bin/opencode` 独立安装，或可核实的 `@opencode/cli` 全局安装。需要可用的 npm 获取对应平台包。独立版保持在原路径。 |

一键更新 CLI 主要支持 Linux 和 macOS 上可验证的安装布局。Homebrew、旧版 `opencode-ai`、来源不明或无写权限时会提示手动处理。不会自动提权。GitHub Release 与 npm 平台包可能存在发布时间差，遇到未发布的目标包请稍后重试。

### 资源监控与自动回收

点击顶部的「资源监控」按钮，查看当前监管器实例、通知器、Codex 和 OpenCode 进程的 PID、内存、状态及空闲倒计时。面板只在打开且可见时采样，间隔约 1.2 秒。Linux 优先展示分摊共享页后的 PSS，不支持时使用 RSS 或标记部分用量不可用。统计范围不包含浏览器窗口、其他独立监管器实例或用户从终端启动的服务。

| 全局模式 | 仅探测后空闲退出 | 执行任务后空闲退出 | 用量统计 |
| --- | ---: | ---: | --- |
| 节能 | 5 秒 | 15 秒 | 手动刷新 |
| **均衡（默认）** | **15 秒** | **60 秒** | 按需刷新 |
| 性能 | 60 秒 | 300 秒 | 活动期间定期刷新 |

- 上表的空闲期限作用于 OpenCode。原生服务只在需要时启动，统计优先复用已经运行的服务。Codex 每轮结束回收对应进程。调整模式会保存到监管器的 SQLite 设置，其他实例在后续请求中读取。若配置了 AGENT_SUPERVISOR_OPENCODE_INSPECT_IDLE_MS 或 AGENT_SUPERVISOR_OPENCODE_IDLE_MS，面板以实际生效的毫秒参数为准。
- 每个执行器按项目目录缓存最近 4 份模型信息，同一目录复用进行中的探测，同时最多探测 2 个目录。OpenCode 追加消息会核对收件箱、消息记录与最终空闲状态，队列未处理完时保留目录占用。
- 「释放空闲进程」只释放当前实例空闲的 OpenCode 服务。运行、等待审批、压缩及处理请求时不允许强制回收。关闭资源弹窗或隐藏面板不取消任务。
- 退出监管器时停止新请求、回收本实例管理的进程、同步任务状态。中断未确认时继续占用写目录。若提示退出异常，请先核对 PID 与实际工作目录，再安排写任务。
- 最近活动记录按 260 条和约 2 MiB 两个上限保留，完成回复与 Diff 独立保存。连续更新时只发送变化的事件和新增文本，版本不一致时重新同步。无变化时增量查询从 160 ms 逐步放慢到 640 ms，收到变化后恢复。

- OpenCode 退出前会限时中断本实例的活动任务，核对并清理本轮确认归属的排队消息。若旧版留下未核实的忙碌会话、未投递消息或未处理的原生回滚，新版本会暂停续聊、压缩和分叉。请先核对原生会话或另建会话，不要重复提交。
- OpenCode 提交确认中断后会显示「待核实」，继续检查原生会话并保留目录占用。请勿重复发单。Codex 等本轮进程组关闭后才核验最终文件变化和释放写入占用。
- 在 Linux 上，重启后会核对上次监管器登记的进程组、系统启动标识和进程启动时间。仅对确认属于已退出实例的独立进程组自动回收。身份或退出状态无法确认时保留占用，并在资源面板显示警告。旧版未登记的进程无法追溯，其他系统上的自动恢复能力也可能受限。
- 手动压缩由后台跟踪，同一原生会话同时只允许一个操作。Codex 有运行轮次时先排队。关闭面板不取消已启动的压缩。服务意外中断后，重启会核对原操作的归属和进程状态。

### 侧边栏附件

把文件拖到输入框、粘贴截图，或点击回形针选取文件。消息可以只包含附件，每次最多 20 个文件，每个最多 20 MiB，合计最多 40 MiB。PNG、JPEG、GIF、WebP 以原生图片发送给 Codex 和 OpenCode。OpenCode 也接收原生 PDF 附件，其余文件通过执行器可读取的本机路径提供。总量超过 512 KiB 的附件按块上传，暂存文件限定在原对话和目录，提交后清理，未完成上传超时回收。当前窗口跨对话草稿附件合计上限为 80 MiB。使用「当前对话草稿」取回或丢弃同目录暂存的草稿。文件选择器打开期间切换目标时，面板会提示重新选择附件。删除监管器会话时会清理该会话上传的文件副本。

### Codex 会话权限

在 Codex 模式下，底部控制栏提供独立的 **权限** 按钮（也可在审批弹窗或「原生能力」页快速打开）。支持一键切换 **工作区自动（免审批）**、**完全访问（无沙盒 · 免审批）**、**工作区安全（按需审批）**、**只读保护** 或 **跟随 CLI 默认**，并可单独调整沙盒范围与审批策略（`never` / `on-request` / `untrusted`）。新任务与多轮续聊立即生效，且可保存为全局默认，不改动本机 `~/.codex/config.toml`。

底部模式可切换续聊、新会话和只读审查。只读任务优先于写权限设置，Codex 使用只读沙盒并拒绝提权，OpenCode 限制到只读工具。原生服务不能确认所需权限或目录时，插件会停止派单并提示原因。旧版 OpenCode 会话缺少只读规则时，请新建只读会话。

派单到工作区外时，确认卡显示目标目录、完整任务及附件名。默认只授权本次。仅勾选「在当前对话中记住此目录及其子目录」后才会保存授权。选择只读保护不能改变已经运行的写任务，请先停止或等待该轮结束。

### 验收变更

- Git 项目使用独立临时索引记录派单前后差异，完成后保存本轮快照。可切换到当前工作区查看后续编辑。子目录只显示授权范围内的路径。若有外部程序同时改动文件，快照不能判断具体修改人。
- 改名文件可按原路径或新路径筛选。二进制摘要和无法可靠复制的文本补丁禁用复制，合回仍使用 Git 原始补丁。超出补丁预览限制时显示警告和文件清单，Git 读取失败时提示人工核对。非 Git 目录依赖执行器报告。计划进度保留执行器最后一次上报的状态。
- 点击「预览合回」查看实际将应用的累计变化，包括其他轮次、手动编辑和提交。确认后选择「应用并保留工作树」。源文件或目标内容变化时需要重新预览。工作树的 Git 管理目录中会以仅当前用户可读写的权限保存已应用的累计补丁，后续只应用新增差异，正常删除工作树时一并移除。
- 单独点击「清理 Worktree」核对未合回的内容，再点「确认丢弃并清理」。如含忽略文件、嵌套仓库、独有提交或无法核对的暂存内容，面板会拦截清理。请先保存需要保留的文件和提交。同一工作树的分叉共享文件。清理成功后将保留原路径与历史，不能再从该记录续聊、分叉或回滚。旧版本曾把已清理的记录改成原地执行，升级后无法可靠区分这些记录。使用强制 Worktree 模式时，非隔离任务的可写续聊会被拦截，请新建隔离会话。
- 合回支持普通文件与同名目录之间的转换。如果目标目录中还有补丁未列出的文件，请先核对并保存，避免覆盖其他改动。

### OpenCode 文件回滚

1. 在可写会话的最新轮次打开 Diff，点击「预览回滚」。预览仅读取文件范围，本轮没有文件变更时不会发起暂存。
2. 核对目标消息与路径后，再点「暂存回滚」并确认。**确认暂存会立即更改磁盘文件，可能删除该轮新增的文件。** 请勿在暂存期间手动编辑这些路径。监管器会保持目录和会话占用，其他终端与编辑器仍可操作磁盘。
3. 提交会保留回滚后的文件状态，并移除原生会话中对应的消息。取消暂存会把文件恢复到暂存前。两项操作都需确认。切换窗口或重启后可回到原任务的 Diff 页「核对暂存状态」。
4. 文件与预览不一致时会暂停操作。请先将新编辑保存到工作目录之外，核对暂存状态后再处理。不能核实的原生差异不允许直接回滚。重新暂存后，请按最新预览确认。
- 新提交的表单回答不再写入答复摘要。升级不会追溯清除旧版已保存的回答。

## 快速安装

**环境要求**：Google Antigravity · `Node.js >= 22` · Node 需要支持内置 `node:sqlite` 的 `DatabaseSync` 和 `StatementSync.iterate` · 本机已安装并登录 `codex` 或 `opencode`（至少其一）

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

安装器会先检查运行文件和版本，再替换安装目录。原安装备份在 `~/.gemini/config/plugin-backups/agent-supervisor/` 下，实际路径以安装输出为准。派单数据单独保存，不随安装目录替换。

> [!TIP]
> **安装后启用两项开关即可体验完整能力**
> 1. 在 Antigravity 插件管理中确认已启用 **Agent监管器**（安装路径 `~/.gemini/config/plugins/agent-supervisor`）。
> 2. 在 Sidecar 管理中启用 **Agent监管器完成通知**，开启零轮询任务完成/审批自动回报。
> 3. 在目标反重力对话中打开监管器或派单。升级后重载插件，关闭旧面板并重新打开。鼠标悬停右上角刷新按钮，确认显示「已连接服务 v1.2.4」。如果提示版本不匹配，请在插件管理中停用后重新启用监管器，并重启完成通知 Sidecar。

<p align="center"><img src="./assets/divider.svg" alt="" width="100%" /></p>

## MCP 工具

共注册 **25 个 MCP 工具**，其中 8 个供模型与面板共用，17 个仅供面板调用。

<details open>
<summary><strong>查看常用 MCP 工具清单（8 个）</strong></summary>

<br/>

| 工具名 | 作用 |
| :--- | :--- |
| `open_supervisor` | 打开/刷新侧边栏面板，或发起新的 Codex / OpenCode 任务 |
| `continue_task` | 在已完成任务的同一原生会话与目录中继续追问或换模型重试 |
| `steer_task` | 向运行中任务实时插队纠偏（OpenCode 支持 `steer` / `queue`） |
| `cancel_task` | 请求停止运行中的任务或撤销待确认任务，等待执行器确认 |
| `get_task_status` | 按需查询任务状态、计划进度、上下文用量与分页回复 |
| `get_task_diff` | 查看本轮任务快照或当前工作区的 Git 差异，超限时提供预览提示 |
| `set_executor` | 切换当前对话默认执行器（`codex` / `opencode` / `ask`） |
| `list_models` | 读取本机 Codex / OpenCode 全部可用模型、思考档位、能力与额度 |

<sub>面板内部专用工具（对模型隐藏）包括 <code>ui_handshake</code> · <code>manage_updates</code> · <code>resource_monitor</code> · <code>stage_attachment</code> · <code>reply_question</code> · <code>list_dispatch_conversations</code> · <code>poll_state</code> · <code>stream_task</code> · <code>save_settings</code> · <code>confirm_pending</code> · <code>compact_context</code> · <code>fork_session</code> · <code>run_opencode_action</code> · <code>delete_task</code> · <code>apply_worktree</code> · <code>clear_sessions</code> · <code>get_session_history</code></sub>

</details>

<p align="center"><img src="./assets/divider.svg" alt="" width="100%" /></p>

## 本地开发

```bash
npm install
npm run typecheck
npm run build
npm test
```

回归测试使用临时工作目录和隔离数据。面板测试需要 Chrome 或 Chromium，可设置 `CHROME_BIN` 指向可执行文件。

构建自动输出 `dist/server.mjs`、`dist/notifier.mjs` 与自包含单文件面板 `ui/app.html`。

<br/>

<p align="center"><img src="./assets/divider.svg" alt="" width="100%" /></p>

<div align="center">
  <sub>Released under the <a href="./LICENSE">MIT License</a> · Created by <a href="https://github.com/L-Z-M-Happy">L-Z-M-Happy</a></sub>
</div>
