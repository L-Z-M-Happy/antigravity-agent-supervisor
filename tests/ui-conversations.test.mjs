import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

// This runs inside a local parent page. All RPC requests end here, including clear_sessions.
async function exercisePanel(html, serverVersion) {
  const frame = document.querySelector('iframe');
  const $ = (selector) => frame.contentDocument.querySelector(selector);
  const click = (selector) => {
    const el = $(selector);
    if (!el || el.disabled) throw new Error('Unavailable control ' + selector);
    el.click();
  };
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const waitFor = async (condition, description) => {
    for (let i = 0; i < 100; i++) {
      if (condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Timeout waiting for ' + description);
  };
  const cwd = '/shared';
  const sessions = ['A', 'B'].map((id) => ({
    conversationId: id, title: 'Chat-' + id, updatedMs: 100,
    sessions: [{
      dispatchId: 'id-' + id, title: 'Dispatch-' + id, cwd, status: 'completed',
      executor: id === 'A' ? 'codex' : 'opencode', turnCount: 1,
    }],
  }));
  function snapshot(id) {
    const chat = sessions.find((c) => c.conversationId === id);
    const task = chat.sessions[0];
    const settings = {
      executor: task.executor, workspaceMode: 'auto', codexPolicy: 'inherit', codexModel: '',
      codexEffort: '', codexSpeed: 'inherit', codexSandbox: 'inherit', codexApproval: 'inherit',
      opencodePolicy: 'inherit', opencodeModel: '', opencodeVariant: '', opencodeAgent: '',
    };
    return {
      changed: true, fingerprint: 'local-' + id, serverTimeMs: Date.now(), activeCwd: cwd,
      conversationId: id, conversationTitle: chat.title, focusDispatchId: task.dispatchId,
      settings: { ...settings, conversationId: id, updatedMs: 100 }, globalDefaults: settings,
      executors: { codex: { available: true }, opencode: { available: true } },
      codexModels: [], opencodeModels: [], opencodeCapabilities: { agents: [], commands: [], skills: [], mcps: [], plugins: [] },
      historyScope: 'current', query: '', externalSessions: [], pendingQuestions: [],
      tasks: [{
        ...task, conversationId: id, sourceCwd: cwd, workdir: cwd, workspaceKind: 'in-place',
        mode: 'write', prompt: task.title, finalMessage: 'Answer-' + id, nativeSessionId: 'session-' + id,
        events: [], diffs: [], planSteps: [], model: '', effort: '', compactingState: 'idle',
        createdMs: 100, startedMs: 100, endedMs: 101, updatedMs: 101, revision: 1,
      }],
    };
  }

  const previews = [];
  const clears = [];
  let deferPreview = false;
  let finishPreview;
  const send = (data) => frame.contentWindow.postMessage({ jsonrpc: '2.0', ...data }, '*');
  const bind = (id) => send({ method: 'ui/notifications/tool-input', params: { arguments: { conversation_id: id, cwd } } });
  const show = (id) => send({ method: 'ui/notifications/tool-result', params: { structuredContent: snapshot(id) } });
  // Messages from one source are delivered in order. Ping after input to wait for the UI handler.
  let ping = 0;
  let pong = '';
  async function flush() {
    const id = 'ping-' + ++ping;
    send({ method: 'ping', id });
    await waitFor(() => pong === id, id);
  }
  window.addEventListener('message', ({ source, data }) => {
    if (source !== frame.contentWindow) return;
    const { method, id, params } = data;
    if (!method) { pong = id; return; }
    if (method === 'ui/initialize') {
      send({ id, result: { protocolVersion: params.protocolVersion, hostContext: {}, hostCapabilities: {} } });
    } else if (method === 'ui/notifications/initialized') {
      bind('A');
      show('A');
    } else if (method === 'tools/call') {
      const ok = (structuredContent) => send({ id, result: { structuredContent, content: [] } });
      const args = params.arguments;
      if (params.name === 'ui_handshake') ok({ uiToken: 'test-token', serverVersion });
      else if (params.name === 'poll_state') ok(snapshot(args.conversation_id || 'A'));
      else if (params.name === 'list_dispatch_conversations') {
        previews.push(args);
        finishPreview = () => ok({ conversations: sessions, fingerprint: 'fp' });
        if (!deferPreview) finishPreview();
      } else if (params.name === 'clear_sessions') {
        clears.push(args);
        ok({ deletedDispatches: 2, message: 'Fixture cleared' });
      } else ok({});
    }
  });
  frame.srcdoc = html;
  const main = () => $('.app-shell').textContent;
  const dialog = () => $('#modal-sessions');
  const all = '[data-clear-key="all_dispatches"]';
  await waitFor(() => $('#side-list')?.textContent.includes('Dispatch-A'), 'A');
  check(!/Chat-B|Dispatch-B/.test(main()) && !$('#btn-conv-bind'), 'Unexpected cross-chat view');
  click('#btn-sessions');
  await flush();
  check(!$('#chk-all-conversations').checked && !dialog().textContent.includes('Chat-B'), 'Global view on open');
  check(previews.length === 0, 'Global history requested before opt-in');
  click('#chk-all-conversations');
  await waitFor(() => dialog().textContent.includes('Chat-B'), 'history preview');
  check(previews.length === 1 && previews[0].conversation_id === 'A' && previews[0].cwd === cwd
    && previews[0]._ui_token === 'test-token', 'Preview is not bound to A');
  check(!/Chat-B|Dispatch-B/.test(main()), 'Preview leaked into the active panel');
  click(all);
  await flush();
  check(clears.length === 0, 'Missing confirmation');
  click(all);
  await waitFor(() => clears.length === 1, 'confirmed clear');
  const clear = clears[0];
  check(clear.scope === 'all_dispatches' && clear.preview_fingerprint === 'fp'
    && clear.conversation_id === 'A' && clear.cwd === cwd && clear._ui_token === 'test-token',
    'Wrong clear scope or preview fingerprint');
  check(!clear.delete_native && !clear.cleanup_worktrees, 'Global clear requested destructive extras by default');
  await flush();
  click('#modal-sessions-close');
  await flush();
  const previousRequests = previews.length;
  click('#btn-sessions');
  await flush();
  check(!$('#chk-all-conversations').checked && !dialog().textContent.includes('Chat-B')
    && previews.length === previousRequests, 'Reopen must reset to the current chat');

  // Previously the confirmation still named A while submitting a request to clear B.
  const local = '[data-clear-key="all"]';
  $('#composer-input').value = 'Unsent notes for A';
  click(local);
  bind('B');
  await flush();
  check(!/Chat-A|Dispatch-A|Answer-A/.test(main()), 'A remained on screen during the switch');
  if (dialog().open) $(local)?.click();
  show('B');
  await waitFor(() => $('#side-list').textContent.includes('Dispatch-B'), 'B');
  show('A');
  await flush();
  check(clears.length === 1, 'Stale confirmation submitted after switching');
  check(!$('#composer-input').value, 'A draft was copied into B');
  check($('#conv-bind-label').textContent.includes('Chat-B') && !/Chat-A|Dispatch-A|Answer-A/.test(main()),
    'Late response restored A');

  // A delayed global preview must not repopulate a newly opened local dialog.
  if (!dialog().open) click('#btn-sessions');
  deferPreview = true;
  finishPreview = undefined;
  click('#chk-all-conversations');
  await waitFor(() => finishPreview, 'deferred preview request');
  click('#modal-sessions-close');
  await flush();
  click('#btn-sessions');
  finishPreview();
  await flush();
  check(!$('#chk-all-conversations').checked && !dialog().textContent.includes('Chat-A'),
    'Late global preview escaped the dialog where it was requested');
}

test('panel isolates chats and only clears across conversations after preview and confirmation', (t) => {
  const browser = process.env.CHROME_BIN || ['google-chrome', 'chromium', 'chromium-browser']
    .find((name) => spawnSync(name, ['--version'], { timeout: 5000 }).status === 0);
  if (!browser) return t.skip('Install Chrome or set CHROME_BIN to run the panel test');
  const dir = mkdtempSync(join(tmpdir(), 'supervisor-ui-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = readFileSync(new URL('../ui/app.html', import.meta.url), 'base64');
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const page = join(dir, 'host.html');
  writeFileSync(page, `<!doctype html><meta charset="utf-8"><iframe width="960" height="700"></iframe>
    <script>
      const report = text => document.documentElement.dataset.report = encodeURIComponent(text);
      const html = new TextDecoder().decode(Uint8Array.from(atob('${app}'), c => c.charCodeAt(0)));
      (${exercisePanel})(html,${JSON.stringify(version)}).then(() => report('ok'), err => report(err.stack || String(err)));
    </script>`);
  const run = spawnSync(browser, [
    '--headless', '--user-data-dir=' + join(dir, 'profile'), '--no-first-run', '--disable-background-networking',
    '--disable-sync', '--disable-component-update', '--disable-extensions', '--disable-gpu',
    '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(page).href,
  ], { encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
  if (run.error) throw run.error;
  assert.equal(run.status, 0, run.stderr);
  const result = run.stdout.match(/data-report="([^"]*)"/)?.[1];
  assert.equal(decodeURIComponent(result || 'No test result from headless browser'), 'ok');
});
