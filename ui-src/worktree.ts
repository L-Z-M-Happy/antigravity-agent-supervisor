import type { WorktreeResult } from '../src/workspace.js';

type Call = (action: 'preview' | 'preview_discard' | 'apply' | 'discard', fingerprint?: string) =>
  Promise<{ ok: boolean; data?: WorktreeResult; error?: string }>;

let current: HTMLDialogElement | null = null;

export function closeWorktreeDialog() {
  current?.close();
  current?.remove();
  current = null;
}

// This modal is independent of task-row redraws. A scope switch destroys it
// and invalidates any preview still on the wire, including same-folder chats.
export async function reviewWorktree(
  discard: boolean, workdir: string, call: Call, stillSelected: () => boolean, refresh: () => void,
) {
  if (current) return;
  const dialog = document.createElement('dialog');
  current = dialog;
  dialog.id = 'modal-worktree';
  dialog.className = 'modal';
  dialog.setAttribute('aria-labelledby', 'wt-heading');
  dialog.innerHTML = `<header class="modal-head"><h3 id="wt-heading"></h3></header>
    <section class="modal-body" style="display:block;overflow-wrap:anywhere"></section>
    <footer class="modal-foot">
      <button type="button" class="btn subtle" data-wt-close>取消</button>
      <button type="button" class="btn" data-wt-confirm hidden></button>
    </footer>`;
  const body = dialog.querySelector<HTMLElement>('section')!;
  const close = dialog.querySelector<HTMLButtonElement>('[data-wt-close]')!;
  const confirm = dialog.querySelector<HTMLButtonElement>('[data-wt-confirm]')!;
  const title = dialog.querySelector('h3')!;
  title.textContent = discard ? '核对工作树清理范围' : '本次将应用的累计改动';
  body.textContent = '正在检查文件和工作树状态…';
  close.onclick = () => {
    if (current === dialog) closeWorktreeDialog();
  };
  dialog.onclose = () => {
    dialog.remove();
    if (current === dialog) current = null;
  };
  document.body.appendChild(dialog);
  dialog.showModal();
  const active = () => current === dialog && dialog.open;
  const display = (text: string) => {
    body.textContent = text;
    close.textContent = '关闭';
    confirm.hidden = true;
  };
  const preview = await call(discard ? 'preview_discard' : 'preview');
  if (!active()) return;
  if (!stillSelected()) return closeWorktreeDialog();
  const data = preview.data;
  if (!preview.ok || !data?.ok) return display(data?.message || preview.error || '无法预览工作树。');
  body.replaceChildren();
  const paragraph = (text: string, className = '') => {
    const p = document.createElement('p');
    p.textContent = text;
    p.className = className;
    p.style.whiteSpace = 'pre-wrap';
    body.append(p);
  };
  paragraph(discard ? '将移除 ' + data.target : '工作树 ' + workdir + '\n主仓库 ' + data.target, 'sess-note');
  paragraph(data.message);
  if (data.warning) paragraph(data.warning, 'diff-warning');
  for (const file of data.files || []) {
    const entry = document.createElement('details');
    entry.className = 'diff-file-card';
    const summary = document.createElement('summary');
    summary.style.cssText = 'padding:8px;cursor:pointer;white-space:pre-wrap';
    const kind = file.kind === 'added' ? '新增' : file.kind === 'deleted' ? '删除' : '修改';
    summary.textContent = kind + '  ' + file.path + '  +' + file.additions + ' / −' + file.deletions +
      (file.truncated ? '  预览不完整' : file.copyUnavailable === 'binary' ? '  二进制摘要'
        : file.copyUnavailable === 'encoding' ? '  文本编码未确认' : '');
    const patch = document.createElement('pre');
    patch.style.cssText = 'overflow:auto;padding:8px;font-size:11px';
    patch.textContent = file.patch || '无文本补丁';
    entry.append(summary, patch);
    body.append(entry);
  }
  if (!data.fingerprint) {
    close.textContent = '关闭';
    return;
  }
  confirm.classList.add(discard ? 'danger-solid' : 'green');
  confirm.textContent = discard ? '确认丢弃并清理' : '应用并保留工作树';
  confirm.hidden = false;
  confirm.onclick = async () => {
    if (!active() || confirm.disabled) return;
    if (!stillSelected()) return closeWorktreeDialog();
    confirm.disabled = close.disabled = true;
    dialog.oncancel = e => e.preventDefault();
    confirm.textContent = '处理中…';
    const result = await call(discard ? 'discard' : 'apply', data.fingerprint);
    if (!active()) return;
    dialog.oncancel = null;
    close.disabled = false;
    title.textContent = result.ok && result.data?.ok ? '操作完成' : '请重新核对工作树';
    display(result.data?.message || result.error || '操作状态未确认，请先核对文件。');
    refresh();
  };
}
