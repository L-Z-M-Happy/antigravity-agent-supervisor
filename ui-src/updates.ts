import type { UpdateComponent, UpdateItem, UpdateSnapshot } from '../src/update-types.js';
import { compareVersions, validVersion } from '../src/update-version.js';
import type { App } from './mcp-app-client.js';

type Action = 'status' | 'check' | 'settings' | 'install';
type Request = (args: {
  action: Action; auto_check?: boolean; prerelease?: boolean; components?: UpdateComponent[]; confirmation?: string;
}) => Promise<{ ok: boolean; data?: UpdateSnapshot; error?: string }>;

const order: UpdateComponent[] = ['codex', 'opencode', 'supervisor'];
const names = { supervisor: 'Agent 监管器', codex: 'Codex CLI', opencode: 'OpenCode CLI' };
const repos = {
  supervisor: 'L-Z-M-Happy/antigravity-agent-supervisor', codex: 'openai/codex', opencode: 'anomalyco/opencode',
};
const phases = { queued: '等待更新', installing: '更新中', success: '更新成功', failed: '更新失败' };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, label = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = label;
  return node;
}

function releaseLink(item: UpdateItem) {
  // Never render a URL or Markdown link supplied by release notes.
  if (!item.latest || !validVersion(item.latest)) return '';
  const tag = (item.component === 'codex' ? 'rust-v' : 'v') + item.latest;
  const trusted = 'https://github.com/' + repos[item.component] + '/releases/tag/' + tag;
  return item.releaseUrl === trusted ? trusted : '';
}

// A tag from the latest-release redirect is useful for a manual download.
// It must never be combined with a cached digest or used as an install target.
function manualDownload(item: UpdateItem) {
  if (item.component !== 'supervisor' || item.recovery || (item.phase && item.phase !== 'failed')) return;
  const version = item.manualVersion;
  const root = 'https://github.com/' + repos.supervisor + '/releases/';
  if (version && validVersion(version) && !version.includes('-') &&
      item.current && validVersion(item.current) && compareVersions(version,item.current) > 0) {
    return {version, url:root + 'tag/v' + version};
  }
  if (item.retryAtMs) return {version:undefined, url:root + 'latest'};
}

function newerRelease(item: UpdateItem) {
  return Boolean(!item.stale && !item.retryAtMs && !item.error && !item.manualVersion &&
    item.current && item.latest && validVersion(item.current) && validVersion(item.latest) &&
    compareVersions(item.latest,item.current) > 0);
}

function isUpgrade(item: UpdateItem) {
  return !item.recovery && !item.manualOnly && item.available && newerRelease(item);
}

function localTime(ms: number) {
  const date = new Date(ms);
  const day = date.toDateString() === new Date().toDateString() ? '' :
    date.toLocaleDateString('zh-CN', {month:'numeric',day:'numeric'}) + ' ';
  return day + date.toLocaleTimeString('zh-CN', {hour12:false});
}

function status(item: UpdateItem, manualVersion?: string) {
  if (item.phase) return phases[item.phase];
  if (manualVersion) return '有新版';
  if (item.manualOnly) return item.component === 'opencode' ? '需手动迁移' : '需手动更新';
  if (item.stale || item.retryAtMs) return item.latest ? '上次结果' : '待核实';
  if (item.error) return '检查失败';
  if (!item.current) return item.source === '未安装' ? '未安装' : '版本未核实';
  if (isUpgrade(item)) return '有更新';
  if (!item.latest) return '未检查';
  return item.current === item.latest ? '已是最新' : '无需更新';
}

function versions(item: UpdateItem, manualVersion?: string) {
  if (!item.current) return item.source === '未安装' ? '未找到可执行文件' : '已安装，版本未核实';
  const parts = [item.current];
  if (manualVersion) parts.push(manualVersion);
  // The old service can still report its version until the host reloads.
  else if (item.latest && (isUpgrade(item) ||
    (item.component === 'supervisor' && item.phase === 'success' && newerRelease(item)))) parts.push(item.latest);
  return parts.join(' → ');
}

export function wireUpdates(
  request: Request,
  host: Pick<App, 'request' | 'getHostCapabilities'>,
  beforeOpen: () => void,
  refreshPanel: () => void,
) {
  const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const button = (id: string) => get<HTMLButtonElement>(id);
  const dialog = get<HTMLDialogElement>('modal-updates');
  const opener = button('btn-updates');
  const check = button('updates-check');
  const all = button('updates-all');
  const back = button('updates-back');
  const confirm = button('updates-confirm');
  const auto = get<HTMLInputElement>('updates-auto');
  const prerelease = get<HTMLInputElement>('updates-prerelease');
  const feedback = get('updates-feedback');
  const warning = el('div','updates-warning');
  warning.id = 'updates-limit';
  warning.hidden = true;
  get('updates-status').after(warning);
  let snapshot: UpdateSnapshot | undefined;
  let selection: { components: UpdateComponent[]; confirmation: string } | undefined;
  let pending: Action | undefined;
  let ready = false;
  let disposed = false;
  let timer: number | undefined;
  let retryTimer: number | undefined;
  let revision = 0;
  let startupRetry = true;

  function notice(message: string) {
    feedback.textContent = message;
    feedback.hidden = !message;
  }

  // The API reset can be much later than the manual refresh cooldown. Never
  // block a fresh check of other available sources just because GitHub is busy.
  function checkControl(free: boolean, checking: boolean) {
    clearTimeout(retryTimer);
    const remaining = (snapshot?.retryAtMs || 0) - Date.now();
    check.disabled = !free || remaining > 0;
    check.textContent = checking ? '检查中…' : remaining <= 0 ? '检查更新' :
      remaining <= 60_000 ? Math.ceil(remaining/1000) + ' 秒后重试' : Math.ceil(remaining/60_000) + ' 分钟后重试';
    if (remaining > 0 && free && dialog.open && !document.hidden && !disposed) {
      const unit = remaining <= 60_000 ? 1000 : 60_000;
      retryTimer = window.setTimeout(() => checkControl(free, checking), remaining % unit || unit);
    }
  }

  function canInstall(item: UpdateItem) {
    return isUpgrade(item) && (snapshot?.prerelease || !item.latest?.includes('-')) && !item.blocked && !item.error &&
      !item.phase;
  }

  function card(id: UpdateComponent) {
    const section = el('section', 'update-card');
    section.dataset.updateComponent = id;
    const head = el('div', 'update-row');
    const badge = el('span', 'update-badge');
    head.append(el('strong', '', names[id]), badge);
    const row = el('div', 'update-row');
    const info = el('div', 'update-info');
    const version = el('div', 'update-version');
    const source = el('div', 'update-source');
    info.append(version, source);
    const update = el('button', 'btn sm subtle', '更新');
    update.type = 'button';
    update.dataset.update = id;
    update.addEventListener('click', () => review([id]));
    row.append(info, update);
    const reason = el('div', 'update-reason');
    const more = el('details', 'update-notes');
    const notes = el('p', '');
    const link = el('a', '', '在 GitHub 查看发布说明 ↗');
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.addEventListener('click', ev => {
      if (!link.hasAttribute('href')) return;
      if (!host.getHostCapabilities()?.openLinks) return;
      ev.preventDefault();
      const url = link.href;
      const fallback = () => {
        if (dialog.open && !selection && link.href === url) notice('无法打开发布页，请复制链接到浏览器。\n' + url);
      };
      void host.request<{isError?:boolean}>({ method:'ui/open-link', params:{url} })
        .then(res => { if (res?.isError) fallback(); }).catch(fallback);
    });
    more.append(el('summary', '', '更新说明'), notes, link);
    section.append(head, row, reason, more);
    get('updates-list').append(section);

    return (item: UpdateItem | undefined, enabled: boolean) => {
      section.hidden = !item;
      if (!item) return;
      const manual = manualDownload(item);
      const label = status(item,manual?.version);
      badge.textContent = label;
      badge.dataset.tone = item.phase === 'failed' || (item.error && !manual && !item.retryAtMs && !item.stale) ? 'error' :
        item.phase === 'success' || label === '已是最新' ? 'ok' : isUpgrade(item) || manual?.version ? 'available' : '';
      version.textContent = versions(item,manual?.version);
      source.textContent = item.source === '未安装' ? '' : item.source || '安装来源未确认';
      if (item.checkedMs && !manual) source.title = '上次成功检查 ' + new Date(item.checkedMs).toLocaleString('zh-CN');
      else source.removeAttribute('title');
      const guidance = manual ? (item.blocked ? '' : '暂无法核验安装包。') +
        '可在 GitHub 下载压缩包和 SHA256SUMS，校验后手动安装。' :
        item.phase === 'failed' && !item.recovery ? '请先检查更新，核实本机版本后再决定是否重试。' : '';
      const previous = !manual && !item.recovery && item.stale && item.latest ? '上次查到 ' + item.latest +
        (item.checkedMs ? ' · ' + localTime(item.checkedMs) : '') : '';
      const details = item.retryAtMs || manual ? [] : [item.warning, item.error];
      const messages = item.recovery && item.message ? [item.message] :
        [item.message, previous, ...details, item.blocked, guidance];
      reason.textContent = [...new Set(messages.filter(Boolean))].join('\n');
      reason.hidden = !reason.textContent;
      reason.classList.toggle('error', badge.dataset.tone === 'error');
      update.disabled = !enabled || !canInstall(item);
      update.hidden = !isUpgrade(item) || item.phase === 'installing' || item.phase === 'queued' || item.phase === 'success';
      update.setAttribute('aria-label', '更新 ' + names[id]);
      const url = manual?.url || releaseLink(item);
      const parent = manual ? row : more;
      if (link.parentElement !== parent) parent.append(link);
      link.textContent = manual ? '手动下载 ↗' : '在 GitHub 查看发布说明 ↗';
      link.className = manual ? 'btn sm subtle' : '';
      if (url) link.href = url;
      else link.removeAttribute('href');
      link.hidden = !url;
      notes.textContent = manual ? '' : item.notes || '';
      notes.hidden = !notes.textContent;
      more.hidden = !!manual || (!item.notes && !url);
    };
  }

  const cards = new Map(order.map(id => [id, card(id)]));
  const items = () => order.map(id => snapshot?.items.find(i => i.component === id)).filter((i): i is UpdateItem => !!i);
  function render() {
    const list = items();
    const available = list.filter(i => i.phase !== 'success' && (isUpgrade(i) || manualDownload(i)?.version)).length;
    const unconfirmed = list.filter(i => i.stale || i.retryAtMs);
    const retryAt = Math.max(0,...list.map(i => i.retryAtMs || 0));
    const count = list.filter(canInstall).length;
    const updating = pending === 'install' || snapshot?.installing;
    const checking = pending === 'check' || snapshot?.checking;
    const free = !updating && !checking && (!pending || pending === 'status') && !selection;
    const enabled = ready && free && !!snapshot?.confirmation;
    const summary = updating ? '正在更新组件…' : checking ? '正在检查更新…' :
      !snapshot ? pending ? '正在读取组件状态…' : '未获取组件状态' :
      list.some(i => i.phase === 'failed') ? '更新未全部完成，请查看失败原因' :
      available ? available + ' 个组件有新版本' :
      list.some(i => i.manualOnly) ? '部分组件需手动处理' :
      list.some(i => i.phase === 'success') ? unconfirmed.length ? '安装成功，暂未核实最新版本' : '更新完成' :
      unconfirmed.length ? (unconfirmed.length === list.length ? '暂未核实最新版本' : '部分组件待核实') :
      list.some(i => i.error) ? (list.every(i => i.error) ? '暂时无法检查更新' : '部分组件检查失败') :
      list.some(i => !i.current && i.source !== '未安装') ? '部分组件的版本未核实' :
      list.some(i => i.latest) ? '暂无可用更新' : '尚未检查更新';
    get('updates-dot').hidden = available === 0;
    get('settings-update-dot').hidden = available === 0;
    button('btn-settings').title = '设置 · 任务并发、资源监控与组件更新' + (available ? ' · ' + summary : '');
    opener.title = '组件更新 · ' + summary;
    opener.setAttribute('aria-label', opener.title);
    if (!dialog.open) return;
    get('updates-status').textContent = summary + (snapshot?.message ? '\n' + snapshot.message : '');
    get('updates-status').classList.toggle('busy', !!updating || !!checking);
    const github = (snapshot?.githubRetryAtMs || 0) > 0;
    const deadline = Math.max(snapshot?.githubRetryAtMs || 0,retryAt);
    warning.textContent = !retryAt || updating || checking ? '' : deadline > Date.now()
      ? (github ? 'GitHub' : '版本服务') + ' 暂时限制了检查请求，预计 ' + localTime(deadline) + ' 后可重试。已安装版本不受影响。'
      : '可以重新检查更新了。';
    warning.hidden = !warning.textContent;
    const latest = Math.max(0, ...list.map(i => i.checkedMs || 0));
    get('updates-checked').textContent = latest ? '上次检查 ' + new Date(latest).toLocaleString('zh-CN', {
      month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false,
    }) : '';
    if (snapshot) {
      auto.checked = snapshot.autoCheck;
      prerelease.checked = snapshot.prerelease;
    }
    auto.disabled = prerelease.disabled = !ready || !free;
    checkControl(free,Boolean(checking));
    all.disabled = !enabled || !count;
    all.textContent = count ? '全部更新 (' + count + ')' : '全部更新';
    for (const [id, display] of cards) display(list.find(item => item.component === id), enabled);
    get('updates-main').hidden = check.hidden = all.hidden = !!selection;
    get('updates-review').hidden = back.hidden = confirm.hidden = !selection;
    get('updates-title').textContent = selection ? '确认更新' : '组件更新';
  }

  function schedule() {
    clearTimeout(timer);
    if (disposed || document.hidden || selection || pending) return;
    const busy = snapshot?.checking || snapshot?.installing;
    const waiting = startupRetry && snapshot?.autoCheck && !items().some(i => i.checkedMs || i.error);
    if (!busy && !waiting && !dialog.open) return;
    if (waiting) startupRetry = false;
    timer = window.setTimeout(() => {
      if (busy || waiting || dialog.open) void run({action:'status'});
    }, busy || waiting ? 1200 : 6000);
  }

  async function run(args: Parameters<Request>[0]) {
    if (disposed || document.hidden || selection || (pending && pending !== 'status')) return;
    if (args.action !== 'status' && !dialog.open) return;
    const seq = ++revision;
    clearTimeout(timer);
    pending = args.action;
    if (pending !== 'status') notice('');
    render();
    try {
      const result = await request(args);
      if (seq !== revision || disposed) return;
      if (!result.ok || !result.data || !Array.isArray(result.data.items)) {
        throw new Error(result.error || '无法获取更新信息，请稍后重试。');
      }
      const wasInstalling = snapshot?.installing || args.action === 'install';
      snapshot = result.data;
      ready = true;
      notice('');
      if (wasInstalling && !snapshot.installing) refreshPanel();
    } catch (error) {
      if (seq !== revision || disposed) return;
      const interrupted = args.action === 'install' || snapshot?.installing;
      ready = false;
      snapshot = undefined;
      const message = error instanceof Error ? error.message : '无法获取更新状态。';
      notice(interrupted ? message + '\n安装状态未确认，请先检查更新，避免重复安装。' : message);
    } finally {
      if (seq === revision && !disposed) {
        pending = undefined;
        render();
        schedule();
      }
    }
  }

  function review(ids: UpdateComponent[]) {
    if (!dialog.open || document.hidden || all.disabled || !snapshot?.confirmation || selection) return;
    const targets = items().filter(i => ids.includes(i.component) && canInstall(i));
    if (!targets.length) return;
    // Freeze the exact names, versions and matching server confirmation until the user decides.
    clearTimeout(timer);
    ++revision;
    pending = undefined;
    selection = { components: targets.map(i => i.component), confirmation:snapshot.confirmation };
    get('updates-targets').replaceChildren(...targets.map(i => {
      const row = el('div', 'update-card');
      row.append(el('strong','',names[i.component]), el('div','update-version',versions(i)),
        el('div','update-source',i.source));
      return row;
    }));
    const caution = ['更新期间请勿退出反重力。'];
    if (targets.some(i => i.latest?.includes('-'))) caution.push('包含预发布版本，可能存在兼容性问题。');
    if (selection.components.includes('supervisor')) caution.push('更新监管器后，请重新打开面板。');
    get('updates-warning').textContent = caution.join('\n');
    render();
    back.focus();
  }

  opener.addEventListener('click', () => {
    if (disposed || dialog.open) return;
    beforeOpen();
    ready = false;
    selection = undefined;
    notice('');
    dialog.showModal();
    render();
    void run({action:'status'});
  });
  check.onclick = () => void run({action:'check'});
  auto.onchange = () => void run({action:'settings',auto_check:auto.checked});
  prerelease.onchange = () => void run({action:'settings',prerelease:prerelease.checked});
  all.onclick = () => review(order);
  back.onclick = () => {
    selection = undefined;
    ready = false;
    void run({action:'status'});
    check.focus();
  };
  confirm.onclick = () => {
    if (!selection || !dialog.open || document.hidden) return;
    const chosen = selection;
    selection = undefined;
    void run({action:'install',...chosen});
  };
  button('updates-close').onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    clearTimeout(retryTimer);
    selection = undefined;
    for (const notes of dialog.querySelectorAll('details')) notes.open = false;
    schedule();
  });
  document.addEventListener('visibilitychange', () => {
    clearTimeout(timer);
    clearTimeout(retryTimer);
    if (document.hidden) {
      selection = undefined;
      ready = false;
    } else if (!disposed) {
      void run({action:'status'});
    }
  });

  return {
    start: () => run({action:'status'}),
    dispose: () => {
      disposed = true;
      clearTimeout(timer);
      clearTimeout(retryTimer);
      dialog.close();
    },
  };
}
