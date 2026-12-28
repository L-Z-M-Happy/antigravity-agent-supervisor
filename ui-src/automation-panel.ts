import type {
  AutomationPolicy, BatchAction, BatchTaskView, BatchView, PermissionProfile, ResolvedAutomation, TaskRole,
} from '../src/automation-types.js';
import type { Executor, ModelDescriptor, OpenCodeCapabilities, SupervisorSnapshot } from '../src/types.js';

type PanelApi = {
  current: () => SupervisorSnapshot | null;
  call: <T>(name: string, args: Record<string, unknown>, guard?: () => void) =>
    Promise<{ok:boolean; data?:T; error?:string}>;
  beforeOpen: () => void;
  refresh: () => Promise<boolean>;
  repaint: () => void;
  view: (item: BatchTaskView) => void;
};

type Catalog = 'agents' | Executor;
type Capabilities = Partial<Record<Executor, { models: ModelDescriptor[]; capabilities?: OpenCodeCapabilities }>>;
const cliNames = { codex: 'Codex', opencode: 'OpenCode' };
const roles: Record<TaskRole,string> = { develop:'开发', plan:'规划', review:'审查', research:'研究', test:'测试' };
const permissions: Record<PermissionProfile,string> = {
  'read-only':'只读', 'workspace-safe':'工作区按需审批', 'workspace-auto':'工作区免审批',
};
const workspaces = {auto:'智能工作区', worktree:'独立 Worktree', 'in-place':'原地目录'};
const labels = {
  awaiting:'待确认', queued:'排队中', starting:'启动中', pending:'待目录授权', running:'运行中', stopping:'停止中',
  completed:'已完成', failed:'失败', blocked:'依赖未完成', aborted:'已停止',
};
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const button = (id:string) => $<HTMLButtonElement>(id);
function element<K extends keyof HTMLElementTagNameMap>(tag:K, cls='', text='') {
  const node=document.createElement(tag);
  node.className=cls;
  node.textContent=text;
  return node;
}
function action(text:string, fn:()=>void, cls='subtle') {
  const node=element('button','btn sm '+cls,text);
  node.type='button';
  node.onclick=fn;
  return node;
}
export function taskPolicyLabel(config: ResolvedAutomation) {
  return [roles[config.role], config.agent, permissions[config.permission]].filter(Boolean).join(' · ');
}

function policyDialog(api:PanelApi) {
  const modal=$<HTMLDialogElement>('modal-settings');
  const body=$('automation-policy');
  const feedback=$('settings-feedback');
  const save=button('settings-save');
  const reload=button('settings-reset');
  let editing: AutomationPolicy | undefined;
  let generation=0;
  let saving=false;
  let dirty=false;
  const limits=['maxConcurrent','minFreeMiB'] as const;
  const invalidLimits=()=>limits.filter(key=>!$<HTMLInputElement>('automation-'+key).validity.valid);
  function sync() {
    if (!modal.open || !editing) return;
    button('settings-close').disabled=button('settings-cancel').disabled=saving;
    const conflict=api.current()?.automationPolicy?.revision!==editing.revision;
    reload.hidden=!conflict || saving;
    save.disabled=!dirty || saving || conflict;
    if (conflict && !saving) feedback.textContent='其他窗口修改了授权，请重新加载。';
  }
  function changed() {
    dirty=true;
    const invalid=editing?.enabled ? [] : invalidLimits();
    feedback.textContent=invalid.length
      ? invalid.map(key=>key==='maxConcurrent'?'并发数':'内存阈值').join('、')+'无效，关闭时沿用原值，其他修改一并保存。'
      : '';
    sync();
  }
  function reset() {
    generation++;
    saving=dirty=false;
    editing=undefined;
    body.replaceChildren();
    body.inert=false;
    feedback.textContent='';
    reload.hidden=true;
    save.disabled=true;
    button('settings-close').disabled=button('settings-cancel').disabled=false;
    save.textContent='保存';
  }
  function close() {
    if (modal.open) modal.close();
    reset();
  }

  function render() {
    reset();
    const initial=api.current();
    if (!initial?.automationPolicy) {
      feedback.textContent='请刷新面板后重新打开设置。';
      reload.hidden=false;
      return;
    }
    const epoch=generation;
    const draft=editing=structuredClone(initial.automationPolicy);
    const valid=()=>generation===epoch && modal.open;
    const controls=element('div','policy-controls');
    const warning=element('p','policy-warning');
    function updateWarning() {
      controls.hidden=!draft.enabled;
      warning.hidden=!draft.enabled || (draft.confirmEach && draft.maxPermission!=='workspace-auto');
      warning.textContent=[
        !draft.confirmEach ? '范围内的任务组可直接启动，并产生模型调用费用。' : '',
        draft.maxPermission==='workspace-auto' ? '仅 Codex 可免审批，仍需会话明确允许。' : '',
      ].join(' ').trim();
    }
    const toggle=(key: 'enabled'|'confirmEach'|'allowAgent'|'allowModel'|'allowEffort'|'allowWorkspace'|'allowPermission',
        label:string, detail='', onToggle?:()=>void)=>{
      const field=element('label','policy-toggle');
      const lines=element('span');
      lines.append(element('strong','',label));
      if(detail) lines.append(element('small','',detail));
      const input=element('input');
      input.type='checkbox';
      input.id='automation-'+key;
      input.checked=draft[key];
      input.onchange=()=>{
        draft[key]=input.checked;
        onToggle?.();
        updateWarning();
        changed();
      };
      field.append(lines,input);
      return field;
    };
    const catalogCards: Record<Executor,ModelDescriptor[]> = {
      codex:initial.codexModels, opencode:initial.opencodeModels,
    };
    let agents=initial.opencodeCapabilities.agents;
    const catalogDisplays=new Map<Catalog,()=>void>();
    const loading=new Set<Executor>();
    const problems=new Map<Executor,string>();
    async function fetchCatalog(cli:Executor) {
      if (!valid() || loading.has(cli)) return;
      loading.add(cli); problems.delete(cli);
      catalogDisplays.forEach(render=>render());
      const answer=await api.call<Capabilities>('list_models', {
        executor:cli, refresh:true, cwd:initial!.activeCwd, conversation_id:initial!.conversationId,
      },()=>{if(!valid())throw Error('设置面板已关闭');});
      if(!valid())return;
      loading.delete(cli);
      const data=answer.data?.[cli];
      if (!answer.ok || !data) problems.set(cli,answer.error || '读取失败，请刷新后重试。');
      else {
        catalogCards[cli]=data.models;
        if (cli==='opencode') agents=data.capabilities?.agents || [];
      }
      catalogDisplays.forEach(render=>render());
    }
    function catalog(key:Catalog) {
      const cli=key==='agents'?'opencode':key;
      const selected=key==='agents'?draft.agents:draft.models[key];
      const limit=key==='agents'?64:128;
      const group=element('details','policy-catalog');
      group.id='catalog-'+key;
      const summary=element('summary');
      const label=element('span','',key==='agents'?'OpenCode 主 Agent':cliNames[key]+' 模型');
      const count=element('span','policy-count');
      summary.append(label,count);
      const list=element('div','policy-options');
      const search=element('input','search-input');
      search.type='search';
      search.placeholder=key==='agents'?'搜索主 Agent':'搜索模型名称或 ID';
      search.setAttribute('aria-label',search.placeholder);
      const refresh=action('刷新',()=>void fetchCatalog(cli));
      refresh.dataset.catalogRefresh=key;
      const row=element('div','policy-search');
      row.append(search,refresh);
      const note=element('div','policy-hint');
      const syncCount=()=>{
        count.textContent=selected.length?'已选 '+selected.length:key==='agents'?'使用默认':'仅侧栏选定';
      };
      function display() {
        syncCount();
        if(!group.open) { list.replaceChildren(); return; }
        const options=key==='agents'
          ? agents.filter(a=>a.mode==='primary'||a.mode==='all').map(a=>({id:a.id,name:a.name}))
          : catalogCards[cli].map(m=>({id:m.id,name:m.displayName}));
        const choices=new Map(options.map(o=>[o.id,o.name]));
        const needle=search.value.trim().toLowerCase();
        const ids=Array.from(new Set([...selected,...choices.keys()])).filter(id=>
          !needle || (id+' '+(choices.get(id)||'')).toLowerCase().includes(needle));
        refresh.disabled=loading.has(cli);refresh.textContent=refresh.disabled?'读取中':'刷新';
        note.textContent=problems.get(cli) || (!ids.length
          ? needle?'未找到匹配项。':'暂无目录，可点击刷新读取本机配置。'
          : ids.length>80?'仅显示前 80 项，请搜索精确 ID。':'');
        note.hidden=!note.textContent;
        list.replaceChildren(...ids.slice(0,80).map(id=>{
          const field=element('label','policy-item');
          const input=element('input');
          input.type='checkbox'; input.checked=selected.includes(id);
          input.value=id;
          const text=element('span','',choices.get(id)||id);
          if(!choices.has(id))text.append(element('small','','当前目录未找到，取消勾选可移除'));
          else if(text.textContent!==id) text.append(element('small','',id));
          input.onchange=()=>{
            if (!valid()) return;
            if(input.checked && !selected.includes(id)){
              if(selected.length>=limit){
                input.checked=false;
                feedback.textContent='最多允许 '+limit+' 项。';
                return;
              }
              selected.push(id);
            } else if (!input.checked && selected.includes(id)) selected.splice(selected.indexOf(id),1);
            syncCount();
            changed();
          };
          field.append(input,text);
          return field;
        }));
      }
      search.oninput=display;
      group.ontoggle=display;
      group.append(summary,row,note,list);
      catalogDisplays.set(key,display);
      display();
      return group;
    }
    const intro=element('div','policy-intro');
    intro.append(toggle('enabled','反重力自动调度','全局授权 · 适用于主对话发起的派单'));
    const help=element('p','policy-hint','开启后，指令和前置任务回复可能发给不同模型并产生费用。侧栏手动派单仍用会话设置。');
    body.append(intro,help,controls);
    const options=element('div','policy-section');
    const modelList=element('div','policy-list');
    modelList.append(element('p','policy-hint','留空仅限侧栏明确选定的模型。跟随 CLI 默认时需勾选对应模型。'),catalog('codex'),catalog('opencode'));
    const agentList=element('div','policy-list');
    agentList.append(element('p','policy-hint','留空时，OpenCode 只读使用 plan，写任务沿用当前主 Agent。'),catalog('agents'));
    agentList.hidden=!draft.allowAgent && !draft.agents.length;
    options.append(toggle('allowModel','自动选择模型','仅使用下方授权的模型，关闭后限当前选择'),modelList,
      toggle('allowEffort','调整思考强度','最高仅选推理档位，Codex 自动任务不使用 ultra、persistent'),
      toggle('allowAgent','选择角色与 Agent','Codex 使用任务角色，OpenCode 使用主 Agent',()=>agentList.hidden=!draft.allowAgent && !draft.agents.length),agentList,
      toggle('allowWorkspace','选择工作区','保留原有隔离要求，多个写任务使用独立工作树'));
    const permission=element('section','policy-section policy-ceiling');
    permission.append(toggle('confirmEach','逐组确认','启动前核对模型、权限与指令'),
      toggle('allowPermission','自动选择权限方案','最高权限受下方上限和会话权限共同限制。'),
      element('strong','','权限上限'),element('small','policy-hint','OpenCode 写入最多按需审批。'));
    const levels=element('div','policy-levels');
    for(const [value,label] of [['read-only','只读'],['workspace-safe','按需审批'],['workspace-auto','免审批']] as const) {
      const item=element('label');
      const input=element('input');
      input.name='automation-permission';
      input.type='radio';
      input.value=value;
      input.checked=draft.maxPermission===value;
      input.onchange=()=>{if(input.checked){draft.maxPermission=value; updateWarning();changed();}};
      item.append(input,element('span','',label));
      levels.append(item);
    }
    permission.append(levels,warning);
    const resources=element('section','policy-section');
    function numeric(key:'maxConcurrent'|'minFreeMiB', label:string, max:number, hint:string) {
      const row=element('label','policy-toggle');
      const text=element('span');
      text.append(element('strong','', label),element('small','',hint));
      const input=element('input','search-input');
      input.type='number'; input.min='0';input.max=String(max);input.required=true;
      input.id='automation-'+key;
      input.value=String(draft[key]);
      input.oninput=()=>{draft[key]=input.valueAsNumber;changed();};
      row.append(text,input);
      return row;
    }
    resources.append(numeric('maxConcurrent','最大并发数',8,'1–8，0 跟随资源模式（节能 2 / 均衡 3 / 性能 6）'),
      numeric('minFreeMiB','预留内存（MiB）',65536,'低于阈值时暂停新任务，0 关闭'));
    controls.append(permission,options,resources);
    updateWarning();sync();
  }
  button('btn-settings').onclick=()=>{
    if (modal.open) return;
    api.beforeOpen();
    render();
    modal.showModal();
    sync();
  };
  button('settings-close').onclick=button('settings-cancel').onclick=close;
  modal.oncancel=e=>{e.preventDefault();if(!saving)close();};
  modal.onclose=()=>{if(!modal.open)reset();};
  reload.onclick=async()=>{
    const next=++generation;
    reload.disabled=true;
    try {
      if(await api.refresh() && modal.open && generation===next) render();
    } finally { reload.disabled=false; }
  };
  save.onclick=async()=>{
    if(!modal.open || saving || !editing || save.disabled || document.hidden) return;
    const snapshot=api.current();
    if(!snapshot || snapshot.automationPolicy?.revision!==editing.revision){sync();return;}
    const invalid=invalidLimits();
    if(editing.enabled && invalid.length){
      $<HTMLInputElement>('automation-'+invalid[0]).reportValidity();
      feedback.textContent='请检查并发数与内存阈值。';
      return;
    }
    // Invalid hidden inputs must not block disabling or discard unrelated grant edits.
    const policy=structuredClone(editing);
    for(const key of invalid) policy[key]=snapshot.automationPolicy[key];
    const epoch=generation;
    saving=true;
    body.inert=true;
    feedback.textContent='';
    save.textContent='保存中…';
    sync();
    const result=await api.call<{policy:AutomationPolicy}>('automation_settings',{policy},()=>{
      if(!modal.open || epoch!==generation || api.current()?.automationPolicy?.revision!==policy.revision){
        throw Error('调度授权已变化，请重新核对。');
      }
    });
    if(generation!==epoch || !modal.open)return;
    saving=false;body.inert=false;save.textContent='保存';
    if(result.ok && result.data?.policy) {
      const state=api.current();
      if (state && state.automationPolicy.revision<=result.data.policy.revision) state.automationPolicy=result.data.policy;
      close();
      void api.refresh();
      return;
    }
    feedback.textContent=result.error||'保存失败，请重试。';sync();
    reload.hidden=false;
  };
  return {sync,close};
}

const actionLabel: Record<BatchAction,string> = { approve:'确认调度', stop:'停止全部', retry:'重试失败项', dismiss:'移除任务组' };
const allowedActions: Partial<Record<BatchView['status'],BatchAction[]>> = {
  awaiting:['approve','stop'], queued:['stop'], running:['stop'], failed:['retry','dismiss'],
  completed:['dismiss'], aborted:['dismiss'],
};
const tone = (status:string) => status==='completed'?'green':status==='running'?'blue':
  status==='failed'?'red':['pending','awaiting','blocked'].includes(status)?'yellow':'';
const tokens = (n:number) => n.toLocaleString('zh-CN')+' tokens';

function taskRow(item:BatchTaskView, review:boolean, view?:()=>void) {
  const task=element('div','batch-task');
  const head=element('div','batch-task-head');
  const config=item.config;
  head.append(element('strong','',item.id),element('span','badge '+tone(item.status),labels[item.status]));
  if(view)head.append(action('查看',view));
  const model=element('div','batch-model',cliNames[config.executor]+' · '+config.model+' · '+(config.effort||'默认强度'));
  const details=[taskPolicyLabel(config),config.mode==='read-only'?'原地读取':workspaces[config.workspace]];
  if(item.tokens)details.push(tokens(item.tokens));
  task.append(head,model,element('div','policy-hint',details.join(' · ')));
  if(item.dependsOn.length)task.append(element('div','batch-deps','依赖 '+item.dependsOn.join('、')));
  if(item.error)task.append(element('div','batch-error',item.error));
  if(review && item.prompt)task.append(element('div','batch-prompt',item.prompt));
  else if (!review && (item.prompt || item.result)) {
    const text=element('details','batch-text');
    text.dataset.id=item.id;
    text.append(element('summary','',item.result ? item.prompt ? '指令与结果摘要' : '结果摘要' : '任务指令'));
    if(item.prompt)text.append(element('div','batch-prompt',item.prompt));
    if(item.result)text.append(element('div','batch-prompt',item.result));
    task.append(text);
  }
  return task;
}

function groupPanel(api:PanelApi) {
  const host=$('batch-groups');
  const modal=$<HTMLDialogElement>('batch-review');
  const confirm=button('batch-review-confirm');
  const body=$('batch-review-body');
  const feedback=$('batch-review-feedback');
  type GroupTarget={batch:BatchView;cid:string;cwd:string};
  let selection: (GroupTarget & {operation:BatchAction}) | null=null;
  let pending=false;
  // Keep each section stable while a different task is streaming.
  const cards=new Map<string,{node:HTMLDetailsElement;signature:string}>();
  const current=()=>api.current()?.batches ?? [];
  function matches(candidate:GroupTarget | null=selection) {
    const snapshot=api.current();
    const batch=current().find(b=>b.batchId===candidate?.batch.batchId);
    return !!candidate && !!snapshot && !!batch && snapshot.conversationId===candidate.cid &&
      snapshot.activeCwd===candidate.cwd && batch.revision===candidate.batch.revision &&
      batch.status===candidate.batch.status && batch.createdMs===candidate.batch.createdMs;
  }
  function applyReceipt(target:GroupTarget,receipt:BatchView,dismiss=false) {
    const state=api.current();
    const {batch}=target;
    if(!state || !matches(target) || receipt.batchId!==batch.batchId || receipt.createdMs!==batch.createdMs ||
      receipt.revision<batch.revision)return false;
    state.batches=dismiss ? state.batches.filter(b=>b.batchId!==batch.batchId)
      : state.batches.map(b=>b.batchId===batch.batchId?receipt:b);
    api.repaint();
    return true;
  }
  async function readStatus(target:GroupTarget) {
    const {batch,cid,cwd}=target;
    const result=await api.call<{batch:BatchView}>('batch_control',{
      conversation_id:cid,cwd,batch_id:batch.batchId,action:'status',revision:batch.revision,
    },()=>{
      if(!matches(target))throw Error('任务组已变化。');
    });
    return !!(result.ok && result.data?.batch && applyReceipt(target,result.data.batch));
  }
  function close() {
    selection=null;
    pending=false;
    if(modal.open)modal.close();
    body.replaceChildren();
  }
  function review(batch:BatchView,operation:BatchAction) {
    const snapshot=api.current();
    if(!snapshot || snapshot.conversationId==='_global' || modal.open ||
      !allowedActions[batch.status]?.includes(operation))return;
    api.beforeOpen();
    selection={batch,operation,cid:snapshot.conversationId,cwd:snapshot.activeCwd};
    $('batch-review-title').textContent=actionLabel[operation];
    confirm.textContent={approve:'确认启动',retry:'确认重试',stop:'确认停止',dismiss:'确认移除'}[operation];
    confirm.className='btn '+(operation==='stop'||operation==='dismiss'?'danger-solid':'primary');
    confirm.disabled=false;
    feedback.textContent='';
    const tasks=operation==='retry'?batch.tasks.filter(t=>t.status==='failed'||t.status==='blocked'):batch.tasks;
    const caution=operation==='dismiss'
      ? '仅移除任务组历史和待重试指令。派单记录、原生会话和工作文件会保留。'
      : operation==='stop'
      ? '将取消未启动的任务并请求停止运行项。已经写入的文件会保留。'
      : (operation==='retry'?'重试失败及依赖受阻的任务，可能重复部分操作。':'')+
        '指令会发给所列模型，可能产生费用。'+
        (tasks.some(t=>t.dependsOn.length)?'有依赖的模型还会收到前置任务的回复内容。':'');
    body.replaceChildren(element('strong','',batch.title),element('div','batch-path',snapshot.activeCwd),
      element('div','policy-warning',caution),...tasks.map(task=>taskRow(task,true)));
    modal.showModal();
    button('batch-review-cancel').focus();
  }
  button('batch-review-close').onclick=button('batch-review-cancel').onclick=()=>{if(!pending)close();};
  modal.oncancel=e=>{e.preventDefault();if(!pending)close();};
  modal.onclose=()=>{if(!modal.open)close();};
  confirm.onclick=async()=>{
    if(!selection || !modal.open || pending || confirm.disabled || document.hidden)return;
    const saved=selection;
    const {batch, operation, cid,cwd}=saved;
    pending=confirm.disabled=true;
    feedback.textContent='正在提交…';
    const result=await api.call<{batch:BatchView}>('batch_control',{
      conversation_id:cid,cwd,batch_id:batch.batchId,action:operation,revision:batch.revision,
    },()=>{
      if(selection!==saved || !matches() || !modal.open)throw Error('任务组已变化，请重新核对。');
    });
    if(selection!==saved || !modal.open)return;
    pending=false;
    const receipt=result.data?.batch;
    const accepted=result.ok && receipt?.batchId===batch.batchId && receipt.createdMs===batch.createdMs;
    if(accepted)close();
    else feedback.textContent=result.error||'未收到操作回执，请返回核对状态。';
    // A vanished workspace can block normal polls. Query only the original
    // registered group and never replay a stale stop/removal automatically.
    if(await api.refresh() || !matches(saved) || (operation!=='stop' && operation!=='dismiss'))return;
    if(!accepted) {
      await readStatus(saved);
    } else if(applyReceipt(saved,receipt,operation==='dismiss') && receipt.status==='stopping') {
      await readStatus({...saved,batch:receipt});
    }
  };

  function update(active:boolean) {
    const state=api.current();
    if(!state || state.conversationId==='_global') { reset(); return; }
    if(selection && !pending && !matches()) {
      confirm.disabled=true;
      feedback.textContent='任务组已变化，请返回重新核对。';
    }
    const groups=current();
    host.hidden=!active || !groups.length;
    const visible=new Set(groups.map(g=>g.batchId));
    for(const [key,card] of cards) {
      if(!visible.has(key)){card.node.remove(); cards.delete(key);}
    }
    if(host.hidden)return;
    // Active groups come before history. Older groups share one disclosure.
    const live:BatchView[]=[],past:BatchView[]=[];
    for(const batch of groups) {
      if(['completed','failed','aborted'].includes(batch.status))past.push(batch);
      else live.push(batch);
    }
    const openByDefault=live.find(b=>b.status==='awaiting')?.batchId || live[0]?.batchId;
    let history=host.querySelector<HTMLDetailsElement>('.batch-history');
    const recent=live.length?0:1;
    const overflow=past.length-recent;
    if(overflow>0) {
      if(!history){
        history=element('details','batch-history');
        history.append(element('summary'));
        history.ontoggle=()=>{if(history?.isConnected && !host.hidden)update(true);};
        host.append(history);
      }
      history.querySelector('summary')!.textContent='更早的任务组 · '+overflow;
    } else {history?.remove();history=null;}
    const rows=[...live,...past.slice(0,recent)];
    if(history?.open)rows.push(...past.slice(recent));
    const shown=new Set(rows.map(b=>b.batchId));
    for (const [id,card] of cards) if(!shown.has(id)){card.node.remove();cards.delete(id);}
    const visibleIds=new Map(state.tasks.map(t=>[t.dispatchId,t]));
    for (const [index,batch] of rows.entries()){
      const inHistory=index>=live.length+recent;
      const root=inHistory?history!:host;
      const pos=inHistory?index-live.length-recent+1:index;
      let card=cards.get(batch.batchId);
      if(!card) {
        const node=element('details','batch-card card');
        node.dataset.batchId=batch.batchId;
        node.open=batch.batchId===openByDefault;
        node.ontoggle=()=>{if(node.isConnected && !host.hidden)update(true);};
        card={node,signature:''};
        cards.set(batch.batchId,card);
      }
      const {node}=card;
      if(root.children[pos]!==node)root.insertBefore(node,root.children[pos]||null);
      const canView=(t:BatchTaskView)=>{
        const actual=visibleIds.get(t.dispatchId);
        return !!t.instanceId && actual?.instanceId===t.instanceId &&
          actual.executor===t.config.executor && actual.status!=='pending';
      };
      const signature=JSON.stringify([batch.createdMs,batch.revision,batch.status,batch.message,batch.totalTokens,node.open,
        batch.tasks.map(t=>[t.status,t.instanceId,t.tokens,t.error,t.result,canView(t)])]);
      if(card.signature===signature)continue;
      card.signature=signature;
      const completed=batch.tasks.filter(t=>t.status==='completed').length;
      const summary=element('summary');
      const head=element('span','batch-heading');
      head.append(element('strong','',batch.title),element('span','badge '+tone(batch.status),labels[batch.status]),
        element('span','batch-count',completed+'/'+batch.tasks.length));
      summary.append(head);
      const expanded=new Set(Array.from(node.querySelectorAll<HTMLDetailsElement>('.batch-text[open]'),n=>n.dataset.id));
      node.replaceChildren(summary);
      if(!node.open)continue;
      const meta=element('div','batch-meta');
      meta.append(element('span','',batch.batchId),element('span','',tokens(batch.totalTokens)));
      node.append(meta);
      if(batch.message)node.append(element('div','policy-hint',batch.message));
      for(const item of batch.tasks) {
        const task=taskRow(item,false,canView(item)?()=>api.view(item):undefined);
        const text=task.querySelector<HTMLDetailsElement>('.batch-text');
        if(text)text.open=expanded.has(item.id);
        node.append(task);
      }
      const actions=allowedActions[batch.status];
      if(actions){
        const buttons=element('div','action-row');
        for (const op of actions){
          const b=action(actionLabel[op],()=>review(batch,op),op==='stop'||op==='dismiss'?'subtle':'primary');
          b.dataset.batchAction=op;
          buttons.append(b);
        }
        node.append(buttons);
      } else if(batch.status==='stopping') {
        const target={batch,cid:state.conversationId,cwd:state.activeCwd};
        const refresh=action('刷新状态',async()=>{
          refresh.disabled=true;
          refresh.textContent=await readStatus(target)?'刷新状态':'刷新失败，重试';
          refresh.disabled=false;
        });
        refresh.dataset.batchAction='status';
        node.append(refresh);
      }
    }
  }
  function reset() {
    close();cards.clear();host.replaceChildren();host.hidden=true;
  }
  return {update,reset};
}

export function wireAutomationPanel(api:PanelApi) {
  const settings=policyDialog(api);
  const groups=groupPanel(api);
  let lastGroups:BatchView[]|undefined, lastActive:boolean|undefined;
  return {
    update(active:boolean){
      settings.sync();
      const groupsNow=api.current()?.batches;
      if(lastGroups===groupsNow && lastActive===active)return;
      lastGroups=groupsNow;
      lastActive=active;
      groups.update(active);
    },
    reset(){lastGroups=lastActive=undefined; settings.close();groups.reset();},
  };
}
