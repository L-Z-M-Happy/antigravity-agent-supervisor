import type {
  AutomationPolicy, BatchAction, BatchTaskView, BatchView, PermissionProfile, ResolvedAutomation, TaskRole,
} from '../src/automation-types.js';
import type { DispatchRecord, Executor, SupervisorSnapshot } from '../src/types.js';
import { exactTokens, fmtTokens } from './tokens.js';

type PanelApi = {
  current: () => SupervisorSnapshot | null;
  call: <T>(name: string, args: Record<string, unknown>, guard?: () => void) =>
    Promise<{ok:boolean; data?:T; error?:string}>;
  beforeOpen: () => void;
  refresh: () => Promise<boolean>;
  repaint: () => void;
  view: (item: BatchTaskView) => void;
  copy?: (text:string)=>Promise<boolean>;
  sendMessage?: (text:string)=>Promise<boolean>;
};

const cliNames = { codex: 'Codex', opencode: 'OpenCode' };
export function openCodeProviderName(id: string): string {
  const provider = id.split('/')[0];
  return provider === 'opencode-go' ? 'OpenCode Go' : provider === 'opencode' ? 'OpenCode' : provider;
}
const engineName=(exec:Executor,model:string)=>exec==='opencode' && model?.startsWith('opencode-go/') ? 'OpenCode Go' : cliNames[exec];
const roles: Record<TaskRole,string> = { develop:'开发', plan:'规划', review:'审查', research:'研究', test:'测试' };
const permissions: Record<PermissionProfile,string> = {
  'native':'原生权限', 'read-only':'只读', 'workspace-safe':'工作区按需审批', 'workspace-auto':'工作区免审批',
};
const workspaces = {auto:'智能工作区', worktree:'独立 Worktree', 'in-place':'原地目录'};
const sandboxLabels = {inherit:'CLI 沙盒', 'read-only':'只读', 'workspace-write':'工作区可写', 'danger-full-access':'完全访问'};
const approvalLabels = {inherit:'CLI 审批', 'on-request':'按需审批', untrusted:'审批命令', never:'免审批'};
type Access = {label:string; tone:'blue'|'yellow'|'red'|'gray'; detail:string};

// Cards, the member switcher and the conversation all describe the same
// turn. Never use the current composer's permissions to label a prior turn.
export function taskAccess(item:BatchTaskView|DispatchRecord,live?:DispatchRecord):Access {
  const config='config' in item ? item.config : item;
  const executor=live?.executor || config.executor;
  const actual=live?.effectiveSandbox ?? item.effectiveSandbox;
  const sandbox=actual ?? config.codexSandbox;
  const approval=live?.effectiveApproval ?? item.effectiveApproval ?? config.codexApproval;
  const read=config.mode==='read-only' || live?.mode==='read-only';
  if(executor==='opencode'){
    return read
      ? {label:'只读',tone:'blue',detail:'仅允许只读工具，禁止编辑项目文件。'}
      : {label:'可编辑',tone:'yellow',detail:'依 OpenCode 主 Agent 原生权限执行。实际编辑和命令仍受工具与路径规则限制。'};
  }
  if(!executor)return {label:'待确认',tone:'gray',detail:'尚未选择执行器。'};
  if(read || sandbox==='read-only'){
    return {label:'只读',tone:'blue',detail:'Codex 只读沙盒，禁止编辑项目文件。'};
  }
  const detail=[actual?'执行器回报':'派单设置',sandboxLabels[sandbox],approvalLabels[approval]].filter(Boolean).join(' · ');
  if(sandbox==='danger-full-access')return {label:'完全访问',tone:'red',detail};
  if(sandbox==='workspace-write')return {label:'可编辑',tone:'yellow',detail};
  return {label:'待核实',tone:'gray',detail:'写入任务，尚未收到本轮 Codex 沙盒回报。'};
}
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
  const desc=[roles[config.role], config.agent];
  if(config.permission!=='native')desc.push(permissions[config.permission]);
  else if(config.executor==='codex'){
    desc.push(sandboxLabels[config.codexSandbox],approvalLabels[config.codexApproval]);
  }else desc.push('原生权限');
  return desc.filter(Boolean).join(' · ');
}

function policyDialog(api:PanelApi) {
  const modal=$<HTMLDialogElement>('modal-settings');
  const resources=$<HTMLDialogElement>('modal-resources');
  const concurrency=$<HTMLInputElement>('automation-maxConcurrent');
  const memory=$<HTMLInputElement>('automation-minFreeMiB');
  const save=button('settings-save');
  const apply=button('reserve-save');
  const reload=button('settings-reset');
  const feedback=$('settings-feedback');
  const reserveFeedback=$('reserve-feedback');
  let base: AutomationPolicy | undefined;
  let generation=0;
  let pending: 'maxConcurrent'|'minFreeMiB'|undefined;
  const conflict=()=>!base || api.current()?.automationPolicy?.revision!==base.revision;

  function sync() {
    if(!modal.open && !resources.open)return;
    const stale=conflict();
    const count=concurrency.valueAsNumber;
    const reserved=memory.valueAsNumber;
    const blocked=!!pending || stale;
    button('settings-close').disabled=button('settings-cancel').disabled=!!pending;
    button('btn-resources').disabled=button('btn-updates').disabled=!!pending;
    button('resource-close').disabled=button('resource-done').disabled=pending==='minFreeMiB';
    reload.hidden=!stale || !!pending;
    concurrency.disabled=memory.disabled=blocked;
    concurrency.classList.toggle('auto',count===0);
    button('concurrency-minus').disabled=blocked || count<=0;
    button('concurrency-plus').disabled=blocked || count>=8;
    save.disabled=blocked || count===base?.maxConcurrent;
    apply.disabled=blocked || reserved===base?.minFreeMiB;
    save.textContent=pending==='maxConcurrent'?'保存中…':'保存';
    apply.textContent=pending==='minFreeMiB'?'应用中…':'应用';
    if(stale && !pending) {
      feedback.textContent=base?'其他窗口已修改资源设置，请重新加载。':'无法读取资源设置，请重新加载。';
      reserveFeedback.textContent='请返回设置重新加载。';
    }
  }

  function load() {
    base=api.current()?.automationPolicy;
    concurrency.value=String(base?.maxConcurrent ?? 0);
    memory.value=String(base?.minFreeMiB ?? 512);
    feedback.textContent=reserveFeedback.textContent='';
    sync();
  }
  function close() {
    generation++;
    pending=base=undefined;
    if(modal.open)modal.close();
    button('resource-close').disabled=button('resource-done').disabled=false;
  }
  button('btn-settings').onclick=()=>{
    if(modal.open)return;
    api.beforeOpen();
    load();
    modal.showModal();
    sync();
  };
  button('settings-close').onclick=button('settings-cancel').onclick=close;
  modal.oncancel=e=>{e.preventDefault();if(!pending)close();};
  modal.onclose=()=>{if(!modal.open)close();};
  button('btn-resources').addEventListener('click',()=>{
    if(!modal.open)load();
    memory.value=String(base?.minFreeMiB ?? 512);
    reserveFeedback.textContent='';
    sync();
  });
  resources.addEventListener('cancel',event=>{if(pending==='minFreeMiB')event.preventDefault();});
  reload.onclick=async()=>{
    const epoch=++generation;
    reload.disabled=true;
    try {
      if(await api.refresh() && modal.open && generation===epoch)load();
    } finally { reload.disabled=false; }
  };
  concurrency.oninput=()=>{feedback.textContent='';sync();};
  memory.oninput=()=>{reserveFeedback.textContent='';sync();};
  function adjust(delta:number) {
    const value=Number.isInteger(concurrency.valueAsNumber)?concurrency.valueAsNumber:0;
    concurrency.value=String(Math.max(0,Math.min(8,value+delta)));
    feedback.textContent='';
    sync();
  }
  button('concurrency-minus').onclick=()=>adjust(-1);
  button('concurrency-plus').onclick=()=>adjust(1);

  async function commit(key: 'maxConcurrent'|'minFreeMiB') {
    const isMemory=key==='minFreeMiB';
    const dialog=isMemory?resources:modal;
    const input=isMemory?memory:concurrency;
    const message=isMemory?reserveFeedback:feedback;
    if(!dialog.open || pending || !base || input.disabled || document.hidden)return;
    if(conflict())return sync();
    if(!input.reportValidity()){
      message.textContent=isMemory?'请输入 0–65536 的整数。':'请输入 0–8 的整数。';
      return;
    }
    if(input.valueAsNumber===base[key])return;
    // Both controls share a revision. Applying a memory limit must not commit
    // a different unsaved concurrency choice in the underlying settings panel.
    const {revision,maxConcurrent,minFreeMiB}=base;
    const policy={revision,maxConcurrent,minFreeMiB,[key]:input.valueAsNumber};
    const epoch=generation;
    pending=key;
    message.textContent='';
    sync();
    const result=await api.call<{policy:AutomationPolicy}>('automation_settings',{policy},()=>{
      if(epoch!==generation || !dialog.open || conflict())throw Error('资源设置已变化，请重新核对。');
    });
    if(epoch!==generation)return;
    pending=undefined;
    const state=api.current();
    const next=result.data?.policy;
    if(result.ok && next && state && state.automationPolicy.revision<=next.revision){
      state.automationPolicy=base=next;
      if(isMemory) {
        memory.value=String(next.minFreeMiB);
        message.textContent='已应用';
      } else close();
    } else {
      message.textContent=result.error||'保存失败，请核对设置。';
    }
    sync();
    void api.refresh();
  }
  save.onclick=()=>void commit('maxConcurrent');
  apply.onclick=()=>void commit('minFreeMiB');
  return {sync,close};
}

type ReviewAction = 'retry' | 'rereview' | 'stop' | 'dismiss' | 'stop_member' | 'replan';
type GroupTarget = { batch:BatchView; cid:string; cwd:string };
type GroupCard = {
  node: HTMLDetailsElement; signature: string; createdMs:number;
  limit?:number; busy?:boolean; editor?:HTMLFormElement; editedId?:string;
};
const actionLabel:Record<ReviewAction,string> = {
  retry:'重试失败项', rereview:'重新审查', stop:'停止全部', dismiss:'移除任务组', stop_member:'停止本项', replan:'重新规划',
};
const tone = (status:string) => status==='completed'?'green':status==='running'?'blue':
  status==='failed'?'red':['pending','awaiting','blocked'].includes(status)?'yellow':'';
function tokens(n:number) {
  const label=element('span','',fmtTokens(n)+' tokens');
  label.title=exactTokens(n);
  return label;
}
const jobName=(item:BatchTaskView)=>item.title || item.id;
const jobNumber=(batch:BatchView,id:string)=>{
  const index=batch.tasks.findIndex(t=>t.id===id);
  return index<0?id:String(index+1).padStart(2,'0');
};
const finished=(batch:BatchView)=>['completed','failed','aborted'].includes(batch.status);
const needsReview=(batch:BatchView)=>finished(batch) && (batch.status!=='aborted'||batch.stopped===false) && !batch.stopped && batch.tasks.some(t=>t.reviewStale);
const needsUpdate=(batch:BatchView)=>finished(batch) && !batch.stopped && batch.tasks.some(t=>t.resultStale);

function memberWorkspace(batch:BatchView,item:BatchTaskView,live?:DispatchRecord) {
  const source=batch.tasks.find(t=>t.id===item.reviewOf);
  const kind=live?.workspaceKind || item.workspaceKind;
  const path=live?.workdir || item.workdir;
  const key=jobNumber(batch,item.reviewOf||item.id);
  const label=kind==='discarded'?'工作树已清理'
    :kind==='worktree'?'工作树 '+key
    :kind?'项目目录'
    :source?'跟随工作区'
    :item.config.mode==='read-only'?'项目目录':workspaces[item.config.workspace];
  const target=item.reviewOf?'审查 '+key+(item.reviewTurn?' 第 '+item.reviewTurn+' 轮':''):
    item.codeFrom?'继承 '+jobNumber(batch,item.codeFrom)+' 的代码快照':'';
  return {label, path, target, source};
}

function executionTime(task:DispatchRecord|undefined) {
  if(!task?.startedMs)return;
  const elapsed=Math.round(Math.max(0,(task.endedMs||Date.now())-task.startedMs)/1000);
  const time=element('span','batch-duration',elapsed<60?elapsed+' 秒':Math.floor(elapsed/60)+' 分 '+elapsed%60+' 秒');
  if(task.status==='running')time.dataset.liveTimer=String(task.startedMs);
  time.title='当前轮次耗时';
  return time;
}
function control(name:string,label:string,handler:()=>void,style='subtle'){
  const b=action(label,handler,style);
  b.dataset.batchAction=name;
  return b;
}

// Do not fetch full patches to calculate summary statistics. A single
// changed member can use its stored count; otherwise require all paths.
function finishedStats(batch:BatchView,
  actual:(item:BatchTaskView)=>SupervisorSnapshot['tasks'][number]|undefined){
  const stats:string[]=[];
  if(batch.startedMs && batch.endedMs && batch.endedMs>=batch.startedMs){
    const seconds=Math.round((batch.endedMs-batch.startedMs)/1000);
    stats.push('耗时 '+(seconds<1?'<1 秒':seconds<60?seconds+' 秒':Math.floor(seconds/60)+' 分 '+seconds%60+' 秒'));
  }
  const changed=new Set<string>();
  let partial=0, members=0;
  for(const item of batch.tasks){
    if(!item.instanceId)continue;
    const t=actual(item);
    if(!t||t.diffWarning)return stats;
    const n=t.diffCount??t.diffs?.length;
    if(n===undefined)return stats;
    if(!n)continue;
    members++;
    if(t.diffs?.length!==n)partial=n;
    else for(const file of t.diffs)changed.add(t.workdir+'\0'+file.path);
  }
  if(members && (!partial || members===1))stats.push((partial||changed.size)+' 个文件改动');
  return stats;
}

function renderEditor(
  api:PanelApi, target:GroupTarget, item:BatchTaskView, valid:()=>boolean,
  submit:(task:Record<string,unknown>)=>Promise<void>, cancel:()=>void,
) {
  const form=element('form','batch-editor'), config=item.config;
  const wrap=(layer:HTMLElement,caption:string,field:HTMLElement)=>{
    const label=element('label');
    label.append(element('span','',caption),field);layer.append(label);
    return label;
  };
  const title=element('input','search-input');
  title.name='title';title.value=item.title||'';title.maxLength=100;title.placeholder='例如：定位掉帧原因';
  wrap(form,'职责标题',title);
  const prompt=element('textarea','search-input');
  prompt.name='prompt';prompt.rows=4;prompt.required=true;prompt.maxLength=32768;prompt.value=item.prompt;
  wrap(form,'完整指令',prompt);

  const grid=element('div','batch-fields');
  form.append(grid);
  const select=(name:string,caption:string)=>{
    const field=element('select','search-input');field.name=name;
    wrap(grid,caption,field);return field;
  };
  const options=(field:HTMLSelectElement, values:string[], selected:string, titles:Record<string,string>={})=>{
    const name=(value:string)=>Object.hasOwn(titles,value)?titles[value]:value;
    // Replacing an unchanged option list can close the native picker during a cache hit.
    if(field.value===selected && field.options.length===values.length && values.every((v,i)=>
      field.options[i].value===v && field.options[i].textContent===name(v)))return;
    field.replaceChildren(...values.map(value=>{
      const choice=element('option','',name(value));
      choice.value=value;return choice;
    }));
    field.value=values.includes(selected)?selected:values[0]??'';
    field.title=field.value;
  };
  const executor=select('executor','执行器');
  options(executor,['codex','opencode'],config.executor,cliNames);
  const mode=select('mode','权限');
  options(mode,['read-only','write'],config.mode,{'read-only':'只读',write:'可写'});
  const model=select('model','模型');
  model.parentElement!.className='batch-full';
  const effort=select('effort','思考强度');
  const role=select('role','职责类型');
  const agent=select('agent','主 Agent');
  const workspace=select('workspace_mode','工作区');
  const locked=api.current()?.settings.workspaceMode==='worktree';
  options(workspace,locked?['worktree']:Object.keys(workspaces),config.workspace,workspaces);
  const hint=element('div','policy-hint');
  const warning=element('div','policy-warning');
  warning.hidden=true;warning.setAttribute('role','status');
  const error=element('div','batch-error');error.setAttribute('role','alert');
  const extras=element('div','action-row');
  form.append(hint,warning);
  const deps=element('details','batch-dep-picker');
  const summary=element('summary');
  deps.append(summary);
  const selected=()=>Array.from(deps.querySelectorAll<HTMLInputElement>('input:checked'),input=>input.value);
  const reviewOf=element('select','search-input');
  reviewOf.name='review_of';
  let requestedSource=item.reviewOf || '';
  reviewOf.onchange=()=>{requestedSource=reviewOf.value;};
  const updateDeps=()=>{
    const ids=selected();
    summary.textContent='前置任务 · '+(ids.length?ids.map(id=>jobNumber(target.batch,id)).join('、'):'无');
    const writers=target.batch.tasks.filter(t=>t.config.mode==='write' && ids.includes(t.id));
    const visible=mode.value==='read-only' && writers.length>0;
    reviewOf.parentElement!.hidden=!visible;
    reviewOf.disabled=!visible;
    if(!writers.some(t=>t.id===requestedSource))requestedSource='';
    if(!visible)return;
    const required=role.value==='review'||role.value==='test';
    const source=requestedSource || (required && writers.length===1 ? writers[0].id : '');
    reviewOf.required=required;
    const names=Object.fromEntries(writers.map(t=>[t.id,jobNumber(target.batch,t.id)+' · '+jobName(t)]));
    names['']=required?'请选择要读取的代码':'只接收文字摘要';
    options(reviewOf,['',...writers.map(t=>t.id)],source,names);
  };
  for(const peer of target.batch.tasks){
    if(peer.id===item.id)continue;
    const row=element('label'), check=element('input');
    check.type='checkbox';check.name='depends_on';check.value=peer.id;
    check.checked=item.dependsOn.includes(peer.id);check.onchange=updateDeps;
    row.append(check,element('span','',jobNumber(target.batch,peer.id)+' '+jobName(peer)));
    deps.append(row);
  }
  if(target.batch.tasks.length>1)form.append(deps);
  wrap(form,'审查对象 · 跟随这一项的实际工作目录',reviewOf);
  role.onchange=updateDeps;
  form.append(error,extras);
  const save=control('save','保存本次修改',()=>form.requestSubmit(),'primary');
  const refresh=control('refresh','刷新模型',()=>void load('force'));
  extras.append(refresh,control('discard','取消',cancel),save);

  let catalog:SupervisorSnapshot['codexModels']=[];
  let agents:string[]=[];
  let missingModel='', missingAgent='';
  let version=0;
  const setEffort=(value:string)=>{
    const levels=catalog.find(m=>m.id===model.value)?.efforts??[];
    const usable=executor.value==='codex'?levels.filter(v=>v!=='ultra' && v!=='persistent'):levels;
    const missing=!!value && !usable.includes(value);
    options(effort,['',...usable,...(missing?[value]:[])],value,
      {'':'沿用默认',...(missing?{[value]:value+' 已不可用，请重新选择'}:{})});
    effort.setCustomValidity(missing?'请重新选择思考强度。':'');
    effort.disabled=!usable.length&&!missing;
  };
  effort.onchange=()=>setEffort(effort.value);
  function syncAccess(){
    const read=mode.value==='read-only', oc=executor.value==='opencode';
    const candidates=Object.keys(roles).filter(key=>key==='test'||(read?key!=='develop':key==='develop'));
    options(role,candidates,role.value||(config.role??''),roles);
    agent.parentElement!.hidden=!oc;
    if(oc){
      const validAgents=read?agents:agents.filter(id=>id!=='plan');
      const requested=agent.value||missingAgent||(config.executor==='opencode'?config.agent:'');
      const fallback=read?'plan':'build';
      missingAgent=requested && !agents.includes(requested)?requested:'';
      if(missingAgent){
        options(agent,['',...validAgents],'',{'':requested+' 已不可用，请重新选择'});
      }else options(agent,validAgents,validAgents.includes(requested)?requested:fallback);
    }
    workspace.parentElement!.hidden=read;
    workspace.disabled=locked;
    hint.textContent=read?'仅分析项目文件，禁止写入。':oc?'使用所选 Agent 的原生权限。':'使用侧栏的 Codex 沙盒和审批策略。';
    updateDeps();
  }
  syncAccess();
  const setCatalog=(models:SupervisorSnapshot['codexModels'], capabilities?:SupervisorSnapshot['opencodeCapabilities'])=>{
    catalog=models;
    agents=(capabilities?.agents??[]).filter(a=>a.mode==='primary'||a.mode==='all').map(a=>a.id);
    const same=executor.value===config.executor;
    const current=model.value || missingModel || (same?config.model:'');
    const level=model.value||missingModel?effort.value:same?config.effort:'';
    const ids=models.map(m=>m.id);
    const missing=!!current && !ids.includes(current);
    missingModel=missing?current:'';
    const choices=missing||!current?['',...ids]:ids;
    const names=executor.value==='opencode'
      ? Object.fromEntries(ids.filter(id=>id.startsWith('opencode-go/')).map(id=>[id,openCodeProviderName(id)+' · '+id])) : {};
    options(model,choices,current,{...names,'':missing?'已不可用，请重新选择':'请选择模型'});
    model.required=true;
    setEffort(level);
    syncAccess();
    refresh.disabled=false;
    save.disabled=!models.length || (executor.value==='opencode'&&!agents.length);
    if(save.disabled)error.textContent='没有可用的模型或主 Agent，请刷新或切换执行器。';
    else if(missing)error.textContent='模型 '+current+' 不在当前目录的列表中，请重新选择。';
  };
  function showWarning(message?:string|null){
    warning.hidden=!message;
    warning.title=message||'';
    warning.textContent=message?'未能核实最新列表，选项可能已过期。请稍后刷新模型。':'';
  }
  async function load(reason:'initial'|'menu'|'force'='initial'){
    if(reason==='menu' && refresh.disabled)return;
    const seq=++version;
    const state=api.current();if(!state)return;
    error.textContent='';
    const exec=executor.value as Executor;
    const models=exec==='codex'?state.codexModels:state.opencodeModels;
    showWarning(state.executors[exec].error);
    if(reason==='initial'&&models?.length&&(exec==='codex'||state.opencodeCapabilities?.agents?.length)){
      setCatalog(models,state.opencodeCapabilities);
      return;
    }
    const active=()=>valid() && seq===version && form.isConnected;
    save.disabled=refresh.disabled=true;
    hint.textContent='正在读取模型…';
    const result=await api.call<Partial<Record<Executor,{models:SupervisorSnapshot['codexModels'];capabilities?:SupervisorSnapshot['opencodeCapabilities'];status?:{error?:string|null}}>>>(
      'list_models',{conversation_id:target.cid,cwd:target.cwd,executor:exec,refresh:reason==='force'},()=>{
        if(!active())throw Error('已退出编辑。');
      });
    if(!active())return;
    const data=result.data?.[exec];
    if(data?.models){
      showWarning(data.status?.error);
      setCatalog(data.models,data.capabilities);
    }
    else {
      refresh.disabled=false;
      hint.textContent='';
      error.textContent=result.error||'无法读取当前模型，请刷新。';
    }
  }
  for(const picker of [model,agent]){
    picker.onpointerdown=e=>{if(e.button===0)void load('menu');};
    picker.onkeydown=e=>{
      if(!e.repeat && [' ','Enter','F4','ArrowDown','ArrowUp'].includes(e.key))void load('menu');
    };
    picker.onclick=e=>{if(!e.detail)void load('menu');};
  }
  model.onchange=()=>{model.title=model.value;error.textContent='';setEffort('');};
  executor.onchange=()=>{
    model.replaceChildren();agent.replaceChildren();effort.replaceChildren();
    missingModel=missingAgent='';catalog=[];agents=[];
    syncAccess();void load();
  };
  mode.onchange=syncAccess;
  form.onsubmit=e=>{
    e.preventDefault();
    if(save.disabled || !valid())return;
    if(!prompt.value.trim()){error.textContent='请填写完整指令。';prompt.focus();return;}
    if(executor.value==='opencode'&&!agent.value){error.textContent='请选择与权限匹配的主 Agent。';return;}
    const name=title.value.trim();
    void submit({
      id:item.id,...(name?{title:name}:{}),executor:executor.value,prompt:prompt.value.trim(),
      model:model.value, ...(effort.value?{effort:effort.value}:{}),role:role.value, mode:mode.value,
      ...(executor.value==='opencode'?{agent:agent.value}:{}),
      ...(!reviewOf.disabled && reviewOf.value?{review_of:reviewOf.value}:{}),
      ...(mode.value==='write'?{workspace_mode:workspace.value}:{}),depends_on:selected(),
    });
  };
  queueMicrotask(()=>{if(valid()&&form.isConnected)void load();});
  return form;
}

function groupPanel(api:PanelApi) {
  const host=$('batch-groups');
  const modal=$<HTMLDialogElement>('batch-review');
  const confirm=button('batch-review-confirm');
  const body=$('batch-review-body');
  const feedback=$('batch-review-feedback');
  const cards=new Map<string,GroupCard>();
  let selection:(GroupTarget & {operation:ReviewAction;taskId?:string})|undefined;
  let pending=false;
  const current=()=>api.current()?.batches??[];
  function selected(target:GroupTarget){
    const state=api.current();
    if(!state || state.conversationId!==target.cid || state.activeCwd!==target.cwd)return;
    return current().find(b=>b.batchId===target.batch.batchId && b.createdMs===target.batch.createdMs);
  }
  function matches(target:GroupTarget) {
    const latest=selected(target);
    return !!latest && latest.revision===target.batch.revision && latest.status===target.batch.status &&
      latest.needsDirectoryGrant===target.batch.needsDirectoryGrant &&
      latest.concurrencyLimit===target.batch.concurrencyLimit;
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
  const request=(target:GroupTarget,operation:BatchAction|'status',params:Record<string,unknown>,guard:()=>boolean)=>
    api.call<{batch:BatchView}>('batch_control',{
      conversation_id:target.cid,cwd:target.cwd,batch_id:target.batch.batchId,
      action:operation,revision:target.batch.revision,...params,
    },()=>{
      if(!matches(target)||!guard())throw Error('任务组已变化，请重新核对。');
    });
  async function readStatus(target:GroupTarget) {
    const result=await request(target,'status',{},()=>true);
    return !!(result.ok && result.data?.batch && applyReceipt(target,result.data.batch));
  }
  function close() {
    selection=undefined;
    pending=false;
    if(modal.open)modal.close();
    body.replaceChildren();
  }
  function review(target:GroupTarget,operation:ReviewAction,item?:BatchTaskView) {
    if(!matches(target) || modal.open || document.hidden)return;
    api.beforeOpen();
    const {batch,cwd}=target;
    selection={...target,operation,taskId:item?.id};
    $('batch-review-title').textContent=actionLabel[operation];
    confirm.textContent={retry:'确认重试',rereview:'确认复审',stop:'确认停止',dismiss:'确认移除',
      stop_member:'停止本项',replan:'撤销并请求重排'}[operation];
    confirm.className='btn '+(operation==='retry'||operation==='rereview'||operation==='replan'?'primary':'danger-solid');
    confirm.disabled=false;
    feedback.textContent='';
    body.replaceChildren(element('strong','',batch.title),element('div','batch-path',cwd));
    if(operation==='replan'){
      body.append(element('div','policy-hint','撤销未启动的旧方案，再将以下文本发给当前反重力对话。新方案仍需你确认。若宿主不支持发送，可手动复制。'));
      const field=element('textarea','search-input');
      field.rows=5;field.maxLength=2000;field.setAttribute('aria-label','重新规划要求');
      field.value='请重新规划刚才的协作任务，使用新的任务组编号提交给我确认。';
      field.oninput=()=>{confirm.disabled=!field.value.trim() || !selection || !matches(selection);};
      body.append(field);
    } else {
      const downstream=new Set([item?.id]);
      // Include indirect dependents if the user interrupts a prerequisite.
      if(item && operation==='stop_member'){
        let count;
        do{
          count=downstream.size;
          for(const t of batch.tasks)if(t.dependsOn.some(id=>downstream.has(id)))downstream.add(t.id);
        }while(count!==downstream.size);
      }
      const caution=operation==='dismiss'
        ? '仅移除任务组历史和待发汇总。派单记录、原生会话和工作文件会保留。'
        : operation==='rereview'?'将新建只读会话审查最新改动，并保留之前的记录。复审完成后，因本项过期而暂停的下游任务会继续。可能产生模型调用费用。'
        : operation==='stop'?'取消排队并中断运行项，已经写入的文件会保留。'
        : operation==='stop_member' && item?.status==='queued' && item.instanceId?'仅撤销本条排队追问，保留上一轮结果。':
          operation==='stop_member'?'仅停止所选任务，已写入文件保留。'+
          (downstream.size>1?'依赖它的 '+(downstream.size-1)+' 项将无法继续。':'')
        : '仅重试失败和受阻的任务，可能重复部分操作并产生费用。';
      body.append(element('div','policy-warning',caution));
      if(operation==='rereview' && item) {
        const source=batch.tasks.find(t=>t.id===item.reviewOf);
        if(source) {
          body.append(element('div','batch-deps','审查对象 · '+jobNumber(batch,source.id)+' '+jobName(source)+
            ' · 第 '+(source.turnCount || 1)+' 轮'));
          if(source.workdir && source.workdir!==cwd)body.append(element('div','batch-path',source.workdir));
        }
      }
      if((operation==='retry' || operation==='rereview') && batch.needsDirectoryGrant){
        body.append(element('div','policy-warning','工作区外目录 · 仅授权本组使用 '+cwd));
        confirm.textContent=operation==='retry'?'授权此目录并重试':'授权此目录并复审';
      }
      const rows=item?[item]:operation==='retry'?batch.tasks.filter(t=>t.status==='failed'||t.status==='blocked'):batch.tasks;
      for(const t of rows){
        const row=element('div','batch-task');
        row.append(element('strong','',jobName(t)),element('div','batch-model',
          [engineName(t.config.executor,t.config.model),t.config.model,t.config.effort,taskPolicyLabel(t.config)].filter(Boolean).join(' · ')));
        if((operation==='retry'||operation==='rereview') && t.prompt)row.append(element('div','batch-prompt',t.prompt));
        body.append(row);
      }
    }
    modal.showModal();
    button('batch-review-cancel').focus();
  }
  button('batch-review-close').onclick=button('batch-review-cancel').onclick=()=>{if(!pending)close();};
  modal.oncancel=e=>{e.preventDefault();if(!pending)close();};
  modal.onclose=()=>{if(!modal.open)close();};
  confirm.onclick=async()=>{
    if(!selection || !modal.open || pending || confirm.disabled || document.hidden)return;
    const saved=selection;
    const {batch,operation,taskId}=saved;
    const replan=body.querySelector('textarea');
    const text=replan?.value;
    if(replan)replan.readOnly=true;
    pending=confirm.disabled=true;
    feedback.textContent='正在提交…';
    const actionName=operation==='replan'?'stop':operation;
    const ready=()=>selection===saved && modal.open;
    const extra={
      ...(taskId?{task_id:taskId}:{}),
      ...((operation==='retry'||operation==='rereview') && batch.needsDirectoryGrant ? {authorize_directory:true}:{}),
    };
    const result=await request(saved,actionName,extra,ready);
    if(!ready())return;
    const receipt=result.data?.batch;
    const accepted=result.ok && receipt?.batchId===batch.batchId && receipt.createdMs===batch.createdMs;
    if(accepted && operation==='replan' && replan && text){
      // Never let an outgoing message outlive its scope or an unconfirmed stop.
      applyReceipt(saved,receipt);
      const latest=selected(saved);
      if(ready() && receipt.status==='aborted' && latest?.status==='aborted' &&
          latest.revision===receipt.revision && !document.hidden) {
        const sent=await api.sendMessage?.(text).catch(()=>false);
        if(!ready())return;
        if(!sent){
          pending=false;selection=undefined;
          feedback.textContent='旧方案已撤销。请核对主对话是否收到要求，未收到时可复制发送。';
          body.append(action('复制要求',async()=>{
            if(await api.copy?.(text))return;
            if(replan.isConnected) {replan.focus();replan.select();}
          }));
          void api.refresh();
          return;
        }
      } else {
        pending=false;feedback.textContent='未核实原对话和撤销状态，未发送重排要求。';
        return;
      }
    }
    pending=false;
    if(accepted)close();
    else feedback.textContent=result.error||'未收到操作回执，请返回核对状态。';
    if(await api.refresh() || !matches(saved) || (operation!=='stop' && operation!=='dismiss'))return;
    if(!accepted)await readStatus(saved);
    else if(applyReceipt(saved,receipt,operation==='dismiss') && receipt.status==='stopping'){
      await readStatus({...saved,batch:receipt});
    }
  };

  // The visible group itself is the approval. Bind its directory, intent and
  // revision before awaiting the transport or a token refresh.
  async function commit(target:GroupTarget,card:GroupCard,kind:'edit'|'approve'|'stop',task?:Record<string,unknown>){
    const {batch}=target;
    const attached=()=>cards.get(batch.batchId)===card && card.node.open && !host.hidden &&
      !document.hidden && (kind==='edit'?!!card.editor?.isConnected:!card.editor);
    if(card.busy||!matches(target)||!attached()||batch.status!=='awaiting')return;
    const error=(card.editor||card.node).querySelector<HTMLElement>('.batch-error[role=alert]')!;
    const extras=kind==='edit'?{task}:kind==='approve'?{
      max_concurrent:card.limit??batch.maxConcurrent??0,
      ...(batch.needsDirectoryGrant?{authorize_directory:true}:{}),
    }:{};
    card.busy=true;
    card.node.inert=true;
    error.textContent=kind==='edit'?'正在保存…':kind==='approve'?'正在派单…':'正在取消…';
    const result=await request(target,kind,extras,attached);
    card.busy=false;card.node.inert=false;
    if(cards.get(batch.batchId)!==card || !matches(target))return;
    const receipt=result.data?.batch;
    if(result.ok && receipt && receipt.revision>batch.revision &&
       receipt.batchId===batch.batchId && receipt.createdMs===batch.createdMs){
      if(kind==='edit'){
        card.editedId=card.editor?.dataset.id;
        card.editor=undefined;
      }
      applyReceipt(target,receipt);
    }else{
      error.textContent=result.error||'未收到回执，请刷新后核对状态。';
    }
    if(!await api.refresh() && kind==='stop' && matches(target))await readStatus(target);
  }

  function update(active:boolean) {
    const state=api.current();
    if(!state || state.conversationId==='_global') { reset(); return; }
    if(selection && !pending && !matches(selection)) {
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
      if(finished(batch) && !needsReview(batch) && !needsUpdate(batch))past.push(batch);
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
    }else{history?.remove();history=null;}
    const rows=[...live,...past.slice(0,recent)];
    if(history?.open)rows.push(...past.slice(recent));
    const shown=new Set(rows.map(b=>b.batchId));
    for(const [id,card] of cards)if(!shown.has(id)){card.node.remove();cards.delete(id);}
    const visibleIds=new Map(state.tasks.map(t=>[t.dispatchId,t]));
    const approvals=new Set(state.pendingQuestions.filter(q=>q.status==='open').map(q=>q.dispatchId));
    for(const [index,batch] of rows.entries()){
      const inHistory=index>=live.length+recent;
      const root=inHistory?history!:host;
      const pos=inHistory?index-live.length-recent+1:index;
      const plan=batch.status==='awaiting';
      let card=cards.get(batch.batchId);
      if(!card || card.createdMs!==batch.createdMs){
        card?.node.remove();
        const node=element('details','batch-card card');
        node.dataset.batchId=batch.batchId;
        node.open=batch.batchId===openByDefault;
        node.ontoggle=()=>{if(node.isConnected&&!host.hidden)update(true);};
        card={node,signature:'',createdMs:batch.createdMs};
        cards.set(batch.batchId,card);
      }
      const {node}=card;
      if(root.children[pos]!==node)root.insertBefore(node,root.children[pos]||null);
      const actual=(t:BatchTaskView)=>{
        const a=visibleIds.get(t.dispatchId);
        return t.instanceId && a?.instanceId===t.instanceId && a.executor===t.config.executor && a.status!=='pending'?a:undefined;
      };
      const runningGroup=!finished(batch);
      const stale=needsReview(batch), outdated=needsUpdate(batch);
      const stats=!runningGroup && node.open?finishedStats(batch,actual):[];
      const signature=JSON.stringify([stats,batch.createdMs,batch.revision,batch.status,batch.message,batch.totalTokens,
        batch.needsDirectoryGrant,batch.concurrencyLimit,batch.serializeWrites,node.open,
        !plan&&batch.tasks.map(t=>{
          const a=actual(t);
          return [t.status,t.dispatchId,t.instanceId,t.tokens,t.error,t.result,t.currentStep,t.stopping,t.turnCount,
            t.reviewStale,t.resultStale,t.reviewOf,t.reviewTurn,a?.workspaceKind||t.workspaceKind,a?.workdir||t.workdir,
            a?.effectiveSandbox||t.effectiveSandbox,a?.effectiveApproval||t.effectiveApproval,
            a?.model,a?.effort,a?.opencodeAgent,a?.startedMs,a?.endedMs,approvals.has(t.dispatchId)];
        })]);
      if(card.signature===signature)continue;
      const lostEdit=!!card.editor;
      card.signature=signature;
      card.editor=undefined;
      const target={batch,cid:state.conversationId,cwd:state.activeCwd};
      const count=batch.tasks.length;
      const completed=batch.tasks.filter(t=>t.status==='completed'&&!t.reviewStale&&!t.resultStale).length;
      const writers=batch.tasks.filter(t=>t.config.mode==='write').length;
      const summary=element('summary');
      const head=element('span','batch-heading');
      head.append(element('strong','',batch.title),element('span','badge '+(stale||outdated?'yellow':tone(batch.status)),stale?'待复审':outdated?'待更新':labels[batch.status]),
        element('span','batch-count',plan?count+' 项':completed+'/'+count));
      summary.append(head);
      const expanded=new Set(Array.from(node.querySelectorAll<HTMLDetailsElement>('.batch-text[open]'),n=>n.dataset.id));
      node.replaceChildren(summary);
      if(!node.open)continue;
      const meta=element('div','batch-meta');
      meta.title=batch.batchId;
      if(plan){
        node.append(element('div','batch-path',target.cwd));
        meta.append(element('span','', (count-writers)+' 只读 · '+writers+' 可写'));
        const max=Math.max(1,Math.min(batch.concurrencyLimit||state.automationPolicy?.maxConcurrent||3,count));
        const limit=element('div','batch-concurrency');
        const amount=element('strong');
        const less=control('less','−',()=>adjust(-1));
        const more=control('more','+',()=>adjust(1));
        less.setAttribute('aria-label','减少本组并发');more.setAttribute('aria-label','增加本组并发');
        const adjust=(by:number)=>{
          const n=Math.max(1,Math.min(max,(card.limit||batch.maxConcurrent||max)+by));
          if(by || (card.limit??batch.maxConcurrent??0)>max)card.limit=n;
          less.disabled=n===1;more.disabled=n===max;
          amount.textContent=String(n);
        };
        adjust(0);
        limit.append(element('span','','本组并发'),less,amount,more);
        meta.append(limit);
      }else{
        const counts=(states:BatchTaskView['status'][])=>states.flatMap(status=>{
          const n=batch.tasks.filter(t=>t.status===status).length;
          return n?[n+' '+labels[status]]:[];
        });
        const info=(runningGroup
          ?[...counts(['starting','running','queued','pending']),'并发上限 '+(batch.maxConcurrent||batch.concurrencyLimit||'自动')]
          :['完成 '+completed+' 项',...counts(['failed','aborted','blocked']),...stats]).join(' · ');
        meta.append(element('span','',info),tokens(batch.totalTokens));
      }
      node.append(meta);
      if(stale)node.append(element('div','policy-warning','代码已变化，原审查结果已过期。请核对最新一轮后重新审查。'));
      if(batch.message && (!stale || batch.status==='failed'))node.append(element('div','policy-hint',batch.message));
      if(batch.serializeWrites && runningGroup)node.append(element('div','policy-hint',
        batch.tasks.some(t=>t.serialAfter?.length)?'原地写入按交接顺序执行，先审查再继续写入。':'写入任务按顺序执行。'));
      const buttons=element('div','action-row batch-actions');
      const controls=element('div','batch-footer');
      const error=element('div','batch-error');
      error.setAttribute('role','alert');
      if(lostEdit)error.textContent='任务组已更新，原编辑未保存，请重新核对。';
      const redraw=()=>{card.signature='';card.editor=undefined;update(true);};
      for(const item of batch.tasks){
        const task=element('div','batch-task');
        const details=element('details','batch-text');
        details.dataset.id=item.id;details.open=expanded.has(item.id);
        const line=element('summary');
        const header=element('span','batch-task-head');
        const config=item.config;
        const liveItem=actual(item);
        const needsAnswer=liveItem && approvals.has(item.dispatchId);
        const blocking=item.dependsOn.filter(id=>batch.tasks.some(t=>t.id===id&&t.status!=='completed'));
        const expired=item.reviewStale && (item.status==='completed' || item.status==='failed');
        let label=labels[item.status],color=tone(item.status);
        if(item.stopping){
          label=labels.stopping;color='yellow';
        } else if(needsAnswer){
          label='待答复';color='yellow';
        } else if(expired){
          label=batch.status==='aborted'?'已过期':'待复审';color='yellow';
        } else if(item.resultStale && item.status==='completed'){
          label='待更新';color='yellow';
        } else if(item.status==='queued' && blocking.length)label='等前置';
        header.append(element('span','batch-number',jobNumber(batch,item.id)),element('strong','',jobName(item)));
        if(!plan && item.instanceId && item.status!=='pending'){
          const view=control('view','进入对话',()=>{if(matches(target))api.view(item);});
          view.setAttribute('aria-label','进入对话 · '+jobName(item));
          view.addEventListener('click',e=>e.preventDefault());
          header.append(view);
        }
        if(!plan)header.append(element('span','badge '+color,label));

        const engine=element('span','batch-engine '+config.executor,engineName(config.executor,liveItem?.model||config.model));
        const model=element('span','batch-model');
        model.append(engine,document.createTextNode(' · '+(liveItem?.model||config.model||'跟随 CLI')+' · '+(liveItem?.effort||config.effort||'默认强度')));
        const access=taskAccess(item,liveItem);
        const badge=element('span','batch-access '+access.tone,access.label);
        badge.title=access.detail;
        const policy=element('span','batch-policy');
        const zone=memberWorkspace(batch,item,liveItem);
        const agent=liveItem?.opencodeAgent || config.agent;
        const sandbox=liveItem?.effectiveSandbox ?? item.effectiveSandbox ?? config.codexSandbox;
        const approval=liveItem?.effectiveApproval ?? item.effectiveApproval ?? config.codexApproval;
        const rules=access.tone==='blue'?'':config.executor==='codex'?approvalLabels[approval]:'原生权限';
        const turn=!plan && item.turnCount && (item.instanceId||item.turnCount>1)?'第 '+item.turnCount+' 轮':'';
        const role=agent||(item.reviewOf && config.role==='review'?'':roles[config.role]);
        const description=[role,rules,zone.label,turn].filter(Boolean).join(' · ');
        if(plan)header.append(badge);
        else policy.append(badge);
        policy.append(element('span','',description));
        if(zone.path)policy.title=zone.path;
        const refs=item.dependsOn.filter(id=>id!==item.reviewOf);
        const sequence=plan && item.serialAfter?.length?'排在 '+item.serialAfter.map(id=>jobNumber(batch,id)).join('、')+' 之后':'';
        const dep=[zone.target,sequence,plan && refs.length?'依赖 '+refs.map(id=>jobNumber(batch,id)).join('、'):''].filter(Boolean).join(' · ');
        if(dep){
          const source=element('span','batch-deps',dep);
          if(zone.source)source.title=jobName(zone.source);
          policy.append(source);
        }
        if(plan && card.editedId===item.id)policy.append(element('span','batch-edited','已调整'));
        const progress=item.stopping?'正在等待执行器确认停止':needsAnswer?'等待审批或提问答复':expired?'审查已过期'
          :item.status==='queued'?item.currentStep || (blocking.length?'等待 '+blocking.map(id=>jobNumber(batch,id)).join('、')+' 完成'
            :batch.message||(batch.serializeWrites && config.mode==='write' && batch.tasks.some(t=>t.config.mode==='write'&&['running','starting'].includes(t.status))?'等待上一项写入完成':'等待并发空位'))
          :item.status==='running'?item.currentStep||'正在执行'
          :item.resultStale?(item.codeFrom?'上游代码已变化，请保留改动后重新派单':'前置结果已更新，请进入对话重新核对'):item.status==='completed'?item.result||'任务已完成'
          :item.error||'';
        line.append(header);
        if(plan && item.prompt && item.prompt!==jobName(item)){
          line.append(element('span','batch-brief',item.prompt.slice(0,120)));
        }
        line.append(model,policy);
        if(plan && config.selectionIssue)line.append(element('span','batch-error',config.selectionIssue));
        if(!plan) {
          const statusLine=element('span','batch-progress');
          if(progress)statusLine.append(element('span','batch-sub',progress));
          const time=item.status==='queued'?undefined:executionTime(liveItem);
          if(item.tokens || time){
            const usage=element('span','batch-usage');
            if(item.tokens)usage.append(tokens(item.tokens));
            if(time)usage.append(time);
            statusLine.append(usage);
          }
          if(statusLine.childNodes.length)line.append(statusLine);
        }
        details.append(line);
        const extra=element('div','batch-extra');
        const assignment=taskPolicyLabel({...config,agent,codexSandbox:sandbox,codexApproval:approval});
        extra.append(element('div','policy-hint',[item.id,assignment,zone.label].filter(Boolean).join(' · ')));
        if(zone.path)extra.append(element('div','batch-path',zone.path));
        if(zone.source)extra.append(element('div','batch-deps',zone.target+' · '+jobName(zone.source)));
        if(refs.length)extra.append(element('div','batch-deps','依赖 '+refs.join('、')));
        if(item.prompt)extra.append(element('div','batch-prompt',item.prompt));
        if(item.result&&!item.resultStale)extra.append(element('div','batch-prompt',(expired?'过期结果 · ':'')+item.result));
        if(item.error)extra.append(element('div','batch-error',item.error));
        const actions=element('div','action-row');
        if(plan){
          const edit=control('edit','调整本项',()=>{
            if(card.editor || card.busy || !matches(target))return;
            const valid=()=>matches(target) && card.editor===editor;
            const editor:HTMLFormElement=renderEditor(api,target,item,valid,task=>commit(target,card,'edit',task),redraw);
            editor.dataset.id=item.id;
            card.editor=editor;
            extra.replaceChildren(editor);
            node.querySelectorAll<HTMLButtonElement>('[data-batch-action=edit],.batch-actions button').forEach(b=>b.disabled=true);
            const preventClose=(e:Event)=>{if(card.editor===editor)e.preventDefault();};
            line.onclick=preventClose;
            summary.onclick=preventClose;
            editor.scrollIntoView({block:'nearest'});
          });
          actions.append(edit);
        }else if(!inHistory && !item.stopping && batch.status!=='stopping' && ['starting','queued','pending','running'].includes(item.status)){
          actions.append(control('stop_member','停止本项',()=>review(target,'stop_member',item),'danger'));
        }
        if(actions.childElementCount)extra.append(actions);
        details.append(extra);task.append(details);
        if(expired && stale && zone.source?.status==='completed' && zone.source.workspaceKind!=='discarded'){
          const redo=control('rereview','重新审查',()=>review(target,'rereview',item),'primary');
          redo.setAttribute('aria-label','重新审查 · '+jobName(item));
          const bar=element('div','batch-redo');
          bar.append(element('span','','只读审查 '+jobNumber(batch,zone.source.id)+' 第 '+(zone.source.turnCount||1)+' 轮'),redo);
          task.append(bar);
        }
        node.append(task);
      }
      if(plan){
        if(batch.needsDirectoryGrant)controls.append(element('div','policy-warning','工作区外目录 · 仅授权本组使用 '+target.cwd));
        const notice='展开查看完整指令和分工。'+(batch.tasks.some(t=>t.dependsOn.length)?'前置任务回复摘录会发给下游模型。':'')+'模型可能分别计费。';
        controls.append(element('div','policy-hint',notice));
        buttons.append(
          control('stop','取消派单',()=>void commit(target,card,'stop')),
          control('replan','重新规划',()=>review(target,'replan')),
          control('approve',batch.needsDirectoryGrant?'授权此目录并派单':'确认派单 · '+count+' 项',()=>void commit(target,card,'approve'),'primary'),
        );
        if(batch.tasks.some(t=>t.config.selectionIssue)) {
          buttons.querySelector<HTMLButtonElement>('[data-batch-action=approve]')!.disabled=true;
        }
      }else if(batch.status==='stopping'){
        const refresh=control('status','刷新状态',async()=>{
          refresh.disabled=true;
          refresh.textContent=await readStatus(target)?'刷新状态':'刷新失败，重试';
          refresh.disabled=false;
        });
        buttons.append(refresh);
      }else if(batch.status==='running'||batch.status==='queued'){
        buttons.append(control('stop','停止全部',()=>review(target,'stop'),'danger'));
      }else{
        buttons.append(control('dismiss','移除任务组',()=>review(target,'dismiss')));
        if(batch.status==='failed' && !needsReview(batch) && !batch.tasks.some(t=>t.codeFrom && t.resultStale))buttons.append(control('retry','重试失败项',()=>review(target,'retry'),'primary'));
      }
      controls.append(error,buttons);
      node.append(controls);
    }
  }
  function focusGroup(id:string) {
    if(host.hidden || !current().some(b=>b.batchId===id))return;
    // History cards are mounted lazily. Reveal their container first.
    const history=host.querySelector<HTMLDetailsElement>('.batch-history');
    if(!cards.has(id) && history && !history.open) {
      history.open=true;
      update(true);
    }
    const card=cards.get(id);
    if(!card)return;
    if(!card.node.open) {
      card.node.open=true;
      update(true);
    }
    card.node.scrollIntoView({block:'start'});
  }
  function reset() {
    close();cards.clear();host.replaceChildren();host.hidden=true;
  }
  return {update,reset,focusGroup};
}

export function wireAutomationPanel(api:PanelApi) {
  const settings=policyDialog(api);
  const groups=groupPanel(api);
  let lastGroups:BatchView[]|undefined, lastActive:boolean|undefined;
  return {
    focusGroup:groups.focusGroup,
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
