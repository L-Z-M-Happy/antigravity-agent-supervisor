import type { ResourceMode, ResourceProcess, ResourceSnapshot } from '../src/types.js';

type MonitorAction = 'status' | 'set_mode' | 'release_idle';
type Request = (action: MonitorAction, mode?: ResourceMode) =>
  Promise<{ ok: boolean; data?: ResourceSnapshot; error?: string }>;

const groups = { server: 'MCP 主服务', notifier: '通知器', codex: 'Codex', opencode: 'OpenCode' };
const roles = Object.keys(groups) as ResourceProcess['role'][];
const processKinds: Record<string, string> = {
  server: '主服务', notifier: '通知器', serve: '本地服务', version: '版本探测', stats: '用量统计',
  turn: '任务进程', inspect: '模型探测', quota: '额度查询', compact: '上下文压缩',
  notify: '通知投递', child: '子进程',
};
const statuses = {
  resident: '常驻', busy: '运行中', idle: '空闲', starting: '启动中', stopping: '退出中', stuck: '退出异常',
};
const modeLabels = { eco: '节能', balanced: '均衡', performance: '性能' };

function memory(bytes: number): string {
  if (bytes === 0) return '0 MiB';
  if (bytes < 1024 * 1024) return Math.ceil(bytes / 1024) + ' KiB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MiB';
}

function duration(ms: number): string {
  return ms > 0 && ms < 1000 ? ms + ' 毫秒' : Math.ceil(ms / 1000) + ' 秒';
}

function element(tag: string, className: string, label = ''): HTMLElement {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = label;
  return el;
}

function createGroup(role: ResourceProcess['role']) {
  const segment = element('span', 'resource-' + role);
  const row = element('div', 'resource-group resource-' + role);
  const head = element('div', 'resource-row');
  const label = groups[role];
  const count = element('span', 'resource-group-count');
  const usage = element('strong', 'resource-bytes');
  const body = element('div', 'resource-children');
  head.append(element('i', 'resource-key'), element('strong', '', label), count, usage);
  row.append(head, body);

  function update(processes: ResourceProcess[], total: number, sampledAt: number) {
    const entries = processes.filter(p => p.role === role);
    const known = entries.filter(p => p.bytes !== null);
    const bytes = known.reduce((sum, p) => sum + p.bytes!, 0);
    segment.style.width = total > 0 ? Math.min(100, bytes * 100 / total) + '%' : '0';
    segment.title = label + ' · ' + memory(bytes);
    count.textContent = entries.length ? (entries.length > 1 ? entries.length + ' 个进程' : '') : '未运行';
    usage.textContent = known.length ? (known.length < entries.length ? '≥ ' : '') + memory(bytes) : '—';
    row.classList.toggle('inactive', !entries.length);
    // Reuse the PID rows so an update neither moves focus nor recreates the dialog.
    while (body.childElementCount > entries.length) body.lastElementChild!.remove();
    entries.forEach((p, index) => {
      const child = body.children[index] || element('div', 'resource-row');
      if (!child.childElementCount) {
        child.append(element('span','resource-pid'), element('span','resource-kind'),
          element('span','resource-state'), element('span','resource-bytes'));
        body.append(child);
      }
      const [pid, kind, state, size] = child.children;
      pid.textContent = 'PID ' + p.pid;
      const description = Object.hasOwn(processKinds, p.kind) ? processKinds[p.kind] : '进程';
      kind.textContent = entries.length > 1 ? description : '';
      child.setAttribute('title', description + ' · 父进程 ' + p.parentPid);
      state.setAttribute('data-status', p.status);
      const remaining = p.idleDeadlineMs === undefined ? null : p.idleDeadlineMs - sampledAt;
      state.textContent = p.status === 'idle' && remaining !== null
        ? remaining > 0 ? '空闲 · ' + duration(remaining) + '后释放' : '等待释放'
        : statuses[p.status];
      size.textContent = entries.length > 1 ? (p.bytes === null ? '—' : memory(p.bytes)) : '';
    });
  }
  return { row, segment, update };
}

// A dialog-only sampling loop. It never asks either executor to launch or refresh models.
export function wireResourceMonitor(request: Request, beforeOpen: () => void): void {
  const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const dialog = get<HTMLDialogElement>('modal-resources');
  const release = get<HTMLButtonElement>('resource-release');
  const modeButtons = dialog.querySelectorAll<HTMLButtonElement>('[data-resource-mode]');
  const feedback = get('resource-feedback');
  const groups = roles.map(createGroup);
  for (const group of groups) {
    get('resource-processes').append(group.row);
    get('resource-meter').append(group.segment);
  }

  let timer: number | undefined;
  let revision = 0;
  let pending: MonitorAction | null = null;
  let changing = false;
  let ready = false;
  let canRelease = false;

  function controls() {
    release.disabled = !ready || changing || !canRelease;
    release.textContent = pending === 'release_idle' ? '正在释放…' : '释放空闲进程';
    release.title = canRelease ? '仅关闭本监管器的空闲服务，保留运行中和等待审批的任务' : '暂无可释放的空闲服务';
    modeButtons.forEach(btn => { btn.disabled = changing || !ready; });
  }

  function notice(message: string, error = false) {
    feedback.textContent = message;
    feedback.hidden = !message;
    feedback.className = 'sess-feedback ' + (error ? 'err' : 'ok');
  }

  function display(data: ResourceSnapshot) {
    const { processes, totalBytes, partial } = data;
    const warnings = [...data.warnings];
    if (partial && !warnings.length) warnings.push('有进程的内存无法读取，合计仅含已知用量。');
    const stuck = processes.filter(p => p.status === 'stuck');
    if (stuck.length && !warnings.length) warnings.push('以下进程未正常退出，请检查 PID ' + stuck.map(p => p.pid).join('、'));
    const sampled = new Date(data.sampledAtMs);
    get('resource-sample').textContent = sampled.toLocaleTimeString('zh-CN', { hour12: false }) + ' 更新';
    const total = processes.some(p => p.bytes !== null) ? memory(totalBytes) : '—';
    get('resource-total').textContent = (partial && total !== '—' ? '≥ ' : '') + total;
    get('resource-count').textContent = processes.length + ' 个进程';
    get('resource-metric').textContent = data.metric === 'pss' ? 'PSS · 已分摊共享内存' : 'RSS · 共享内存可能重复计算';
    for (const group of groups) group.update(processes, totalBytes, data.sampledAtMs);
    modeButtons.forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.resourceMode === data.mode)));
    get('resource-policy').textContent = 'OpenCode 空闲回收时间 · 探测后 ' + duration(data.inspectIdleMs)
      + '，任务后 ' + duration(data.workIdleMs) + '。运行中和待审批的任务会保留。';
    get('resource-warnings').textContent = warnings.join('\n');
    get('resource-warnings').hidden = !warnings.length;
    canRelease = processes.some(p => p.status === 'idle' && p.role === 'opencode' && p.kind === 'serve');
  }

  async function sample(action: MonitorAction = 'status', mode?: ResourceMode) {
    if (!dialog.open || document.hidden || changing || (action === 'status' && pending)) return;
    clearTimeout(timer);
    const current = ++revision;
    pending = action;
    changing = action !== 'status';
    controls();
    try {
      const result = await request(action, mode);
      if (revision !== current || !dialog.open) return;
      if (!result.ok || !result.data) throw new Error(result.error || '无法读取资源状态。');
      const data = result.data;
      display(data);
      if (!ready) notice('');
      ready = true;
      if (action === 'set_mode') notice(data.message || '已切换到' + modeLabels[data.mode] + '模式。');
      if (action === 'release_idle') notice(data.message || '已请求释放空闲进程。');
    } catch (error) {
      if (revision !== current || !dialog.open) return;
      ready = false;
      get('resource-sample').textContent = '等待重试';
      notice(error instanceof Error ? error.message : '资源监控暂不可用。', true);
    } finally {
      if (revision === current) {
        pending = null;
        changing = false;
        controls();
        if (dialog.open && !document.hidden) timer = window.setTimeout(() => void sample(), ready ? 1200 : 2000);
      }
    }
  }

  function reset() {
    revision++;
    clearTimeout(timer);
    pending = null;
    ready = canRelease = changing = false;
    controls();
    modeButtons.forEach(btn => btn.setAttribute('aria-pressed', 'false'));
    ['resource-count', 'resource-metric', 'resource-policy', 'resource-warnings'].forEach(id => { get(id).textContent = ''; });
    get('resource-warnings').hidden = true;
    get('resource-total').textContent = '—';
    get('resource-sample').textContent = '正在读取…';
    for (const group of groups) group.update([], 0, 0);
    notice('');
  }

  get('btn-resources').addEventListener('click', () => {
    if (dialog.open) return;
    beforeOpen();
    reset();
    dialog.showModal();
    void sample();
  });
  get('resource-close').addEventListener('click', () => dialog.close());
  get('resource-done').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { if (!dialog.open) reset(); });
  release.addEventListener('click', () => void sample('release_idle'));
  modeButtons.forEach(btn => btn.addEventListener('click', () => {
    if (btn.getAttribute('aria-pressed') !== 'true') void sample('set_mode', btn.dataset.resourceMode as ResourceMode);
  }));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(timer);
    else if (dialog.open) void sample();
  });
}
