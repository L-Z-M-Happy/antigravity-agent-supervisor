import { panelTest } from './panel-harness.mjs';

panelTest('the home logo pulses in both bound and unbound empty panels', async ({
  $, check, state, send, show, flush,
}) => {
  const checkLogo = () => {
    const logo = $('#pane-inner .empty-state svg.home-logo');
    // An unresolved <use> can have a nonempty viewport but no artwork.
    check(logo && logo.getBoundingClientRect().width > 0 && logo.getBBox().width > 0,
      'missing home logo for ' + state.conversationId);
    const core = $('.logo-core');
    check(core, 'missing central dot');
    const doc = core.ownerDocument;
    const style = doc.defaultView.getComputedStyle(core);
    check(style.fill === 'rgb(66, 133, 244)', 'wrong core color');
    if (doc.defaultView.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      check(style.animationName === 'none', 'reduced motion ignored');
      return;
    }
    check(style.animationDuration === '2s' && style.animationIterationCount === 'infinite', 'wrong pulse cadence');
    const pulse = [...doc.styleSheets].flatMap(sheet => [...sheet.cssRules])
      .find(rule => rule.type === CSSRule.KEYFRAMES_RULE && rule.name === style.animationName);
    check(pulse && new Set([...pulse.cssRules].map(frame => frame.style.opacity)).size > 1,
      'the dot should change opacity');
  };
  checkLogo();
  state.conversationId = state.settings.conversationId = '_global';
  send({method:'ui/notifications/host-context-changed',params:{conversationId:null,cwd:state.activeCwd}});
  show();
  await flush();
  check($('#pane-inner').textContent.includes('等待绑定当前对话') && $('#dispatch-defaults').hidden && !$('#default-executor') &&
    $('.composer-input-row').hidden && $('#composer-send').disabled,
    'unbound panel should wait for a conversation');
  checkLogo();
});

panelTest('branding, executor tools and composer controls fit narrow and wide panels', async ({
  $, check, state, task, show, flush, input,
}) => {
  const frame = document.querySelector('iframe');
  const fit = (selectors, context) => {
    const rects = [];
    for (const selector of selectors) {
      const node = $(selector);
      const box = node.getBoundingClientRect();
      check(box.width > 0 && box.height > 0 && box.left >= 0 && box.right <= frame.clientWidth + 0.5 &&
        box.top >= 0 && box.bottom <= frame.clientHeight + 0.5, context + ' clipped ' + selector);
      for (const [other, r] of rects) {
        check(box.right <= r.left + 0.5 || box.left >= r.right - 0.5 ||
          box.bottom <= r.top + 0.5 || box.top >= r.bottom - 0.5, context + ' overlap ' + selector + ' ' + other);
      }
      rects.push([selector, box]);
    }
  };
  const model = 'a-long-model-name-for-the-narrow-sidebar';
  Object.assign(state.settings, {codexPolicy:'custom',codexModel:model,
    opencodePolicy:'custom',opencodeModel:'provider/' + model});
  state.tasks = ['codex','opencode'].map(executor => ({
    ...task, executor, dispatchId:executor, nativeSessionId:executor, status:'running', endedMs:null,
  }));
  for (const executor of ['codex','opencode']) {
    state.focusDispatchId = state.settings.executor = executor;
    show();
    await flush();
    input('#composer-input','追加指令');
    for (const width of [320,360,395,396,400,403,410,450,451,495,496,520,521,525,526,560,561,635,636,735,736,900]) {
      frame.width = width;
      await flush();
      const context = executor + ' ' + width;
      const label = $('.brand-title-text');
      check(label.textContent === 'Agent监管器' && label.scrollWidth <= label.clientWidth + 1, context + ' title');
      fit(['#brand-logo','.brand-title-text','#btn-exec-codex','#btn-exec-opencode',
        '#btn-quota','#btn-settings','#btn-sessions','#btn-refresh'], context);
      fit(['#composer-input','#composer-attach','#composer-stop','#composer-send','#btn-pick-model',
        '#effort-slider-wrap','#btn-exec-extra','#btn-composer-mode',
        executor === 'codex' ? '#btn-codex-perm' : '#btn-steer-delivery'], context);
    }
    input('#composer-input','');
  }
});
