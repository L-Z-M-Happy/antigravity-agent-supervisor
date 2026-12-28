import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(here, '..');
const outDir = path.join(pluginRoot, 'ui');
fs.mkdirSync(outDir, { recursive: true });

const built = await esbuild.build({
  stdin: {
    contents: fs.readFileSync(path.join(here, 'app.ts'), 'utf8'),
    resolveDir: here,
    sourcefile: 'app.ts',
    loader: 'ts',
  },
  bundle: true,
  format: 'iife',
  target: 'es2020',
  minify: true,
  write: false,
});

const js = built.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
const cssBuilt = await esbuild.transform(fs.readFileSync(path.join(here, 'styles.css'), 'utf8'), {
  loader: 'css',
  minify: true,
});
const css = cssBuilt.code.replace(/<\/style>/gi, '<\\/style>');
const logoSvg = fs.readFileSync(path.join(pluginRoot, 'assets', 'logo.svg'), 'utf8').trim();

const { version } = JSON.parse(fs.readFileSync(path.join(pluginRoot,'package.json'), 'utf8'));
const html = `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="agent-supervisor-version" content="${version}">
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Agent监管器</title>
<style>${css}</style>
</head>
<body>
<div class="app-shell">
  <div class="spectrum-bar" id="spectrum-bar"></div>

  <header class="topbar">
    <div class="brand">
      <div class="brand-logo" id="brand-logo">${logoSvg}</div>
      <div class="brand-title">
        <span class="brand-title-text">Agent监管器</span>
        <span class="dot pulse" id="running-pulse" hidden></span>
      </div>
    </div>

    <div class="topbar-right">
      <div class="exec-switch" id="exec-switch" data-active="codex" role="group" aria-label="切换视图和手动派单执行器">
        <div class="exec-thumb" aria-hidden="true"></div>
        <button type="button" class="exec-btn" data-exec="collab" id="btn-exec-collab" aria-pressed="false" hidden>
          <span>协作</span><span class="exec-cnt" id="cnt-collab" hidden></span>
        </button>
        <button type="button" class="exec-btn active" data-exec="codex" id="btn-exec-codex">
          <span class="dot" id="dot-codex"></span><span>Codex</span><span class="exec-cnt" id="cnt-codex" hidden></span>
        </button>
        <button type="button" class="exec-btn" data-exec="opencode" id="btn-exec-opencode">
          <span class="dot" id="dot-opencode"></span><span>OpenCode</span><span class="exec-cnt" id="cnt-opencode" hidden></span>
        </button>
      </div>

      <button type="button" class="quiet-pill" id="btn-quota" title="查看实时额度与用量统计">
        <span class="hide-xs">额度</span><strong id="quota-val">—</strong>
        <svg class="quota-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
          <circle cx="8" cy="8" r="6"/><path d="M8 2v6h6"/>
        </svg>
      </button>
      <button type="button" class="ghost-btn" id="btn-settings" title="设置 · 任务并发、资源监控与组件更新" aria-label="设置" aria-haspopup="dialog" aria-controls="modal-settings">
        <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="10" cy="10" r="2.8"/>
          <path d="M8.5 1.5h3l.5 2 1.2.5 1.8-1 2 2-1 1.8.5 1.2 2 .5v3l-2 .5-.5 1.2 1 1.8-2 2-1.8-1-1.2.5-.5 2h-3l-.5-2-1.2-.5L5 17l-2-2 1-1.8-.5-1.2-2-.5v-3l2-.5.5-1.2L3 5l2-2 1.8 1L8 3.5Z"/>
        </svg>
        <span>设置</span>
        <i id="updates-dot" aria-hidden="true" hidden></i>
      </button>

      <button type="button" class="ghost-btn" id="btn-sessions" title="会话管理与清除历史">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
      </button>
      <button type="button" class="ghost-btn" id="btn-refresh" title="强制刷新模型与额度">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>
      </button>
    </div>
  </header>

  <div class="subbar">
    <div class="subbar-left">
      <button type="button" class="sidebar-toggle-btn" id="btn-sidebar-toggle" aria-expanded="true" title="收起左侧会话历史栏">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="2" y="2.5" width="12" height="11" rx="2"/>
          <line x1="6" y1="2.5" x2="6" y2="13.5"/>
        </svg>
      </button>
      <nav class="nav-tabs" role="tablist" id="collab-tabs" aria-label="协作任务组" hidden>
        <button type="button" class="nav-tab" data-tab="groups" id="tab-groups" role="tab" aria-selected="false">任务总览<span id="badge-groups" class="tab-count" hidden></span></button>
        <button type="button" class="nav-tab" data-tab="changes" id="tab-changes" role="tab" aria-selected="false">代码审查</button>
        <button type="button" class="nav-tab" data-tab="stats" id="tab-stats" role="tab" aria-selected="false">执行统计</button>
      </nav>
      <nav class="nav-tabs" role="tablist" id="personal-tabs" aria-label="执行器会话">
        <button type="button" class="nav-tab active" data-tab="tasks" id="tab-tasks" role="tab" aria-selected="true">
          <span id="tab-tasks-label">进度</span><span class="tab-count" id="badge-tasks">0</span>
        </button>
        <button type="button" class="nav-tab" data-tab="diff" id="tab-diff" role="tab" aria-selected="false">
          <span>代码审查</span><span class="tab-count" id="badge-diff">0</span>
        </button>
        <button type="button" class="nav-tab" data-tab="native" id="tab-native" role="tab" aria-selected="false">
          <span>原生能力</span>
        </button>
      </nav>
    </div>
    <div class="subbar-right">
      <span class="conv-current" id="conv-current" title="当前反重力对话">
        <span class="conv-bind-ico" aria-hidden="true">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 9.5l3-3"/><path d="M9 5.5l1.2-1.2a2.5 2.5 0 0 1 3.5 3.5L12.5 9"/><path d="M7 10.5l-1.2 1.2a2.5 2.5 0 1 1-3.5-3.5L3.5 7"/></svg>
        </span>
        <span class="conv-bind-label" id="conv-bind-label">当前对话</span>
      </span>
      <button type="button" class="quiet-pill" id="btn-workspace" title="点击切换 Git 工作区策略：智能 / Worktree / 原地">
        <span id="ws-val">智能工作区</span>
      </button>
      <button type="button" class="turn-jump-btn" id="btn-turn-jump" aria-expanded="false" title="对话历史跳转（切换查看任意一轮内容）" hidden>
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <rect x="2.2" y="3.2" width="11.6" height="1.6" rx="0.8" fill="currentColor" opacity="0.38"/>
          <rect x="2.2" y="7.2" width="11.6" height="1.6" rx="0.8" fill="currentColor" opacity="0.58"/>
          <rect x="2.2" y="11.2" width="11.6" height="1.8" rx="0.9" fill="currentColor"/>
        </svg>
      </button>
    </div>
    <div class="turn-jump-popover" id="turn-jump-popover" hidden></div>
  </div>

  <div id="member-bar" hidden>
    <button type="button" id="btn-member-back" class="btn sm subtle">← 返回协作</button>
    <button type="button" id="btn-member-switch" aria-controls="member-menu" aria-expanded="false">
      <span id="member-label"></span><span id="member-pos"></span>
      <svg class="chev" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>
    </button>
    <div id="member-menu" class="task-picker-menu" aria-label="切换本组成员" hidden></div>
  </div>

  <div class="panel-error-bar" id="panel-error-bar" role="alert" hidden>
    <span class="panel-error-ico" aria-hidden="true">!</span>
    <span class="panel-error-text" id="panel-error-text"></span>
    <button type="button" class="panel-error-close" id="panel-error-close" aria-label="关闭错误提示">✕</button>
  </div>

  <div class="main-body" id="main-body">
    <aside class="task-sidebar" id="task-sidebar">
      <div class="side-controls">
        <input type="search" class="search-input" id="side-search" placeholder="搜索当前目录会话 / 模型…" />
      </div>
      <div class="side-list" id="side-list"></div>
    </aside>

    <main class="pane-scroll" id="pane-main">
      <section id="batch-groups" aria-label="多模型任务组" hidden></section>
      <div class="pane-inner" id="pane-inner"></div>
    </main>
  </div>

  <!-- Sleek Bottom Composer Dock with Inline Model Picker & Animated Thinking Slider -->
  <footer class="composer-dock" id="composer-dock" hidden>
    <div class="composer-popover" id="composer-popover" hidden></div>

    <div class="composer-card" id="composer-card">
      <div class="dispatch-defaults" id="dispatch-defaults" hidden>
        <button type="button" class="btn sm subtle" id="defaults-cancel" hidden>取消</button>
        <button type="button" class="btn sm primary" id="defaults-save" disabled>保存全局默认</button>
      </div>
      <details id="composer-drafts" hidden>
        <summary></summary>
        <div class="parked-drafts"></div>
      </details>
      <div class="composer-attachments" id="composer-attachments" aria-label="待发送附件" hidden></div>
      <div class="composer-upload" id="composer-upload" role="status"></div>
      <div class="composer-policy" id="composer-policy" hidden></div>
      <div class="composer-error" id="composer-error" role="alert" hidden></div>
      <div class="composer-error" id="composer-guard" role="status" hidden>
        <span id="composer-guard-text"></span>
        <button type="button" class="btn sm subtle" id="composer-review" hidden></button>
      </div>
      <div class="composer-input-row">
        <textarea class="composer-input" id="composer-input" rows="1" placeholder="输入任务指令，或对当前会话继续追问 / 运行中插队…"></textarea>
        <div class="composer-actions">
          <input type="file" id="composer-file" multiple hidden>
          <button type="button" class="quiet-pill composer-attach" id="composer-attach" aria-label="添加附件" title="添加附件，也可直接拖入文件或粘贴图片">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m8 13 6-6a2 2 0 0 1 3 3l-7 7a4 4 0 0 1-6-6l8-8a6 6 0 0 1 8 8l-8 8"/></svg>
          </button>
          <button type="button" class="stop-btn" id="composer-stop" hidden title="停止当前任务">
            <svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true"><rect x="1.5" y="1.5" width="9" height="9" rx="2"/></svg>
            <span id="composer-stop-label">停止</span>
          </button>
          <button type="button" class="send-btn" id="composer-send" title="发送 (Ctrl+Enter)">
            <span id="composer-send-label">发送</span>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>
          </button>
        </div>
      </div>

      <div class="composer-controls">
        <div class="composer-left">
          <button type="button" class="inline-trigger" id="btn-pick-model" aria-expanded="false" title="选择模型与配置">
            <span class="inline-trigger-label" id="pick-model-label">默认模型</span>
            <svg class="chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m4 6 4 4 4-4"/></svg>
          </button>

          <!-- Codex-style Animated Thinking Effort Slider -->
          <div class="effort-slider-wrap" id="effort-slider-wrap" data-tone="medium" title="拖动或点击滑动条切换思考强度">
            <div class="effort-track" id="effort-track" role="slider" tabindex="0" aria-label="思考强度" aria-valuemin="0" aria-valuemax="4" aria-valuenow="0">
              <div class="effort-rail">
                <div class="effort-fill" id="effort-fill"></div>
                <div class="effort-ticks" id="effort-ticks"></div>
                <div class="effort-thumb" id="effort-thumb"></div>
              </div>
            </div>
            <span class="effort-readout" id="effort-readout">默认</span>
          </div>
        </div>

        <div class="composer-right">
          <button type="button" class="inline-trigger" id="btn-exec-extra" title="Codex Fast 速度 / OpenCode Agent">
            <span class="inline-trigger-label" id="exec-extra-label">⚡ 标准</span>
          </button>
          <button type="button" class="inline-trigger mode-trigger" id="btn-composer-mode" title="点击切换发送模式：续聊 → 新建会话 → 只读审查">
            <span class="inline-trigger-label" id="composer-mode-label">续聊</span>
          </button>
          <button type="button" class="inline-trigger perm-trigger" id="btn-codex-perm" aria-expanded="false" hidden title="设置 Codex 会话权限（沙盒与审批策略）">
            <svg class="perm-ico" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.8 13 3.8v4c0 3.2-2.1 5.6-5 6.5-2.9-.9-5-3.3-5-6.5v-4L8 1.8Z"/></svg>
            <span class="inline-trigger-label" id="codex-perm-label">默认权限</span>
            <svg class="chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m4 6 4 4 4-4"/></svg>
          </button>
          <button type="button" class="quiet-pill" id="btn-steer-delivery" hidden title="OpenCode 运行中投递方式：立刻插队 (steer) 或 排队执行 (queue)">
            <span id="steer-delivery-label">插队</span>
          </button>
        </div>
      </div>
    </div>
  </footer>
</div>

<!-- Native settings also work when the unbound panel hides the composer. -->
<dialog class="modal" id="native-permissions" aria-labelledby="permission-title"></dialog>

<dialog class="modal" id="modal-settings" aria-labelledby="settings-title">
  <div class="modal-head">
    <h3 id="settings-title">设置</h3>
    <button type="button" class="ghost-btn" id="settings-close" aria-label="关闭设置">✕</button>
  </div>
  <div class="modal-body">
    <div class="settings-shortcuts">
      <button type="button" class="btn subtle" id="btn-resources" title="资源监控与空闲进程管理" aria-haspopup="dialog" aria-controls="modal-resources">
        <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M1 9h4l2.5-6 3 12 2.5-6h4"/>
        </svg>资源监控
      </button>
      <button type="button" class="btn subtle" id="btn-updates" title="组件更新" aria-haspopup="dialog" aria-controls="modal-updates">
        <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M10 2v10m-4-4 4 4 4-4M3 12v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3"/>
        </svg>组件更新<i id="settings-update-dot" aria-hidden="true" hidden></i>
      </button>
    </div>
    <section class="limit-section" aria-labelledby="concurrency-label">
      <div class="limit-row">
        <label id="concurrency-label" for="automation-maxConcurrent">最大并发数</label>
        <div class="limit-stepper">
          <button type="button" aria-label="减少并发数" id="concurrency-minus">−</button>
          <div class="limit-value">
            <input type="number" min="0" max="8" step="1" required id="automation-maxConcurrent" aria-describedby="concurrency-hint">
            <span aria-hidden="true">自动</span>
          </div>
          <button type="button" aria-label="增加并发数" id="concurrency-plus">＋</button>
        </div>
      </div>
      <p id="concurrency-hint">1–8，协作任务超限排队，单派超限提示重试。设为 0 跟随资源模式，节能 2、均衡 3、性能 6。</p>
    </section>
  </div>
  <div class="modal-foot">
    <span id="settings-feedback" role="status"></span>
    <button type="button" class="btn subtle" id="settings-reset" hidden>重新加载</button>
    <button type="button" class="btn subtle" id="settings-cancel">取消</button>
    <button type="button" class="btn primary" id="settings-save" disabled>保存</button>
  </div>
</dialog>

<dialog class="modal" id="batch-review" aria-labelledby="batch-review-title">
  <div class="modal-head">
    <h3 id="batch-review-title"></h3>
    <button type="button" class="ghost-btn" id="batch-review-close" aria-label="关闭任务组确认">✕</button>
  </div>
  <div class="modal-body" id="batch-review-body"></div>
  <div class="modal-foot">
    <span id="batch-review-feedback" role="alert"></span>
    <button type="button" class="btn subtle" id="batch-review-cancel">返回</button>
    <button type="button" class="btn primary" id="batch-review-confirm">确认</button>
  </div>
</dialog>

<!-- Quota & Telemetry Sheet -->
<dialog class="modal" id="modal-quota">
  <div class="modal-head">
    <h3>实时额度与用量统计</h3>
    <button type="button" class="ghost-btn" id="modal-quota-close">✕</button>
  </div>
  <div class="modal-body" id="modal-quota-body"></div>
  <div class="modal-foot">
    <button type="button" class="btn subtle" id="modal-quota-refresh">刷新数据</button>
    <button type="button" class="btn primary" id="modal-quota-ok">关闭</button>
  </div>
</dialog>

<dialog class="modal" id="modal-updates" aria-labelledby="updates-title">
  <div class="modal-head">
    <h3 id="updates-title">组件更新</h3>
    <span id="updates-checked"></span>
    <button type="button" class="ghost-btn" id="updates-close" aria-label="关闭组件更新">✕</button>
  </div>
  <div class="modal-body" id="updates-main">
    <div id="updates-status" role="status"></div>
    <div class="updates-options">
      <label><input type="checkbox" id="updates-auto" disabled>启动时检查更新</label>
      <label><input type="checkbox" id="updates-prerelease" disabled>包含预发布版</label>
    </div>
    <div id="updates-feedback" role="alert" hidden></div>
    <div id="updates-list"></div>
  </div>
  <div class="modal-body" id="updates-review" hidden>
    <p>将按下列顺序更新本机组件，所有窗口都会使用新版本。</p>
    <div id="updates-targets"></div>
    <p class="updates-warning" id="updates-warning"></p>
  </div>
  <div class="modal-foot">
    <button type="button" class="btn subtle" id="updates-check">检查更新</button>
    <button type="button" class="btn primary" id="updates-all" disabled>全部更新</button>
    <button type="button" class="btn subtle" id="updates-back" hidden>返回</button>
    <button type="button" class="btn primary" id="updates-confirm" hidden>确认安装</button>
  </div>
</dialog>

<dialog class="modal" id="modal-resources" aria-labelledby="resource-title">
  <div class="modal-head">
    <h3 id="resource-title">资源监控</h3>
    <span id="resource-sample"></span>
    <button type="button" class="ghost-btn" id="resource-close" aria-label="关闭资源监控">✕</button>
  </div>
  <div class="modal-body">
    <section id="resource-overview" aria-label="内存占用">
      <div class="resource-caption"><span>监管器总内存</span><span id="resource-metric"></span></div>
      <div class="resource-summary"><strong id="resource-total">—</strong><span id="resource-count"></span></div>
      <div id="resource-meter" aria-hidden="true"></div>
    </section>
    <div id="resource-processes"></div>
    <div id="resource-warnings" role="alert" hidden></div>
    <section aria-label="资源模式">
      <div class="resource-caption"><span>资源模式</span><span>全局生效</span></div>
      <div class="resource-modes" role="group" aria-label="切换资源模式">
        <button type="button" data-resource-mode="eco" aria-pressed="false" disabled>节能</button>
        <button type="button" data-resource-mode="balanced" aria-pressed="false" disabled>均衡</button>
        <button type="button" data-resource-mode="performance" aria-pressed="false" disabled>性能</button>
      </div>
      <p id="resource-policy"></p>
    </section>
    <section class="limit-section" id="resource-reserve" aria-labelledby="reserve-label">
      <div class="limit-row">
        <label for="automation-minFreeMiB" id="reserve-label">预留内存（MiB）</label>
        <input type="number" class="search-input" min="0" max="65536" step="1" required id="automation-minFreeMiB" aria-describedby="reserve-hint">
        <button type="button" class="btn sm subtle" id="reserve-save" disabled>应用</button>
      </div>
      <p id="reserve-hint">可用内存不足时暂停启动排队任务。设为 0 可关闭。</p>
      <div id="reserve-feedback" role="status"></div>
    </section>
    <div id="resource-feedback" class="sess-feedback" role="status" hidden></div>
  </div>
  <div class="modal-foot">
    <button type="button" class="btn subtle" id="resource-release" disabled>释放空闲进程</button>
    <button type="button" class="btn primary" id="resource-done">关闭</button>
  </div>
</dialog>

<!-- Session Management & Clear History Modal -->
<dialog class="modal" id="modal-sessions">
  <div class="modal-head">
    <h3>会话管理</h3>
    <button type="button" class="ghost-btn" id="modal-sessions-close">✕</button>
  </div>
  <div class="modal-body" id="modal-sessions-body"></div>
  <div class="modal-foot">
    <button type="button" class="btn subtle" id="session-batches" hidden>协作记录</button>
    <button type="button" class="btn subtle" id="modal-sessions-refresh">刷新列表</button>
    <button type="button" class="btn primary" id="modal-sessions-ok">完成</button>
  </div>
</dialog>

<script>${js}</script>
</body>
</html>`;

fs.writeFileSync(path.join(outDir, 'app.html'), html, 'utf8');
console.log(`Built ui/app.html (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB)`);
