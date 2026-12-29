import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'supervisor-worktree-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
for (const k in process.env) if (k.startsWith('GIT_')) delete process.env[k];
Object.assign(process.env, { HOME: root, USERPROFILE: root, GIT_CONFIG_NOSYSTEM: '1', TMPDIR: root });
const out = path.join(root,'worktree.mjs');
buildSync({
  stdin: {resolveDir: fileURLToPath(new URL('../src/',import.meta.url)),
    contents: "export * from './workspace.ts'; export * from './git-review.ts'"},
  bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile: out,
});
const { planWorkspace, applyWorktreeToMain, startGitReview } = await import(pathToFileURL(out));
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd,
  '-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], { encoding: 'utf8' });

function fixture() {
  const dataDir = fs.mkdtempSync(path.join(root, 'case-'));
  const main = path.join(dataDir, 'main');
  fs.mkdirSync(main);
  git(main,'init','-q');
  fs.writeFileSync(path.join(main,'.gitignore'),'*.local\n');
  fs.writeFileSync(path.join(main,'a.txt'),'initial\n');
  fs.writeFileSync(path.join(main,'b.txt'),'base\n');
  fs.mkdirSync(path.join(main,'tracked'));
  fs.writeFileSync(path.join(main,'tracked','source.txt'),'base\n');
  git(main,'add','.');
  git(main,'commit','-qm','init');
  const plan = planWorkspace({
    dataDir, conversationId:'A',dispatchId:'one',requestedCwd:main,
    mode:'write',workspaceMode:'worktree',activeWriteDirs:[],
  });
  const wt = plan.workdir;
  const act = (action, fingerprint) => applyWorktreeToMain({
    ...plan, dataDir, action, fingerprint, sign: digest => digest,
  });
  const preview = () => act('preview');
  const apply = review => act('apply',review.fingerprint);
  const write = (file,text,dir = wt) => fs.writeFileSync(path.join(dir,file),text);
  const read = (file,dir = main) => fs.readFileSync(path.join(dir,file),'utf8');
  return {main,wt,act,apply,preview,write,read,dataDir,base:plan.baseCommit};
}

test('ignored files stay private and block cleanup even when introduced after confirmation preview', () => {
  const {main,wt,act,apply,preview,write,read} = fixture();
  const empty = act('preview_discard');
  assert.ok(empty.fingerprint);
  write('only.local','unique');
  assert.equal(act('apply_and_cleanup').ok,false);
  assert.equal(preview().fingerprint,undefined);
  assert.equal(act('discard',empty.fingerprint).ok,false);
  assert.match(act('preview_discard').warning,/only.local/);
  write('a.txt','normal\n');
  assert.equal(apply(preview()).ok,true);
  assert.equal(read('only.local',wt),'unique');
  assert.equal(fs.existsSync(path.join(main,'only.local')),false);
  assert.equal(read('a.txt'),'normal\n');
});

test('nested Git repositories and cached removals are never lost on apply', () => {
  const {main,wt,act,preview,write,read} = fixture();
  const inner = path.join(wt,'nested');
  fs.mkdirSync(inner);
  git(inner,'init','-q');
  write('nested/one','unique');
  git(inner,'add','.');
  git(inner,'commit','-qm','nested');
  assert.match(preview().warning,/nested/);
  assert.ok(!preview().fingerprint && !act('preview_discard').fingerprint);
  assert.equal(read('nested/one',wt),'unique');
  assert.ok(!fs.existsSync(path.join(main,'nested')));
  const second = fixture();
  git(second.wt,'rm','--cached','a.txt');
  second.write('.gitignore','a.txt\n');
  second.write('a.txt','private');
  const removing = second.preview();
  assert.ok(!removing.fingerprint);
  assert.match(removing.warning,/同名文件/);
  assert.equal(second.read('a.txt'),'initial\n');
  assert.equal(second.read('a.txt',second.wt),'private');
});

test('an independent repository inside tracked files blocks discard despite a clean parent diff', () => {
  for (const separate of [false,true]) {
    const {wt,act,write,dataDir} = fixture();
    const prior = act('preview_discard');
    assert.ok(prior.fingerprint);
    const inner = path.join(wt,'tracked');
    git(inner,'init','-q',...(separate ? ['--separate-git-dir',path.join(dataDir,'independent')] : []));
    for (const value of ['unique\n','base\n']) {
      write('tracked/source.txt',value);
      git(inner,'add','source.txt');
      git(inner,'commit','-qm','inner');
    }
    assert.equal(git(wt,'diff','HEAD'),'');
    assert.equal(act('discard',prior.fingerprint).ok,false);
    const current=act('preview_discard');
    assert.match(current.warning,/嵌套仓库.*tracked/);
    assert.equal(current.fingerprint,undefined);
    assert.equal(git(inner,'rev-list','--count','HEAD').trim(),'2');
  }
});

test('workspace changes from a file into a directory apply without following symlinks', () => {
  const {wt,main,preview,apply,write,read,act}=fixture();
  fs.unlinkSync(path.join(wt,'a.txt'));
  fs.mkdirSync(path.join(wt,'a.txt'));
  write('a.txt/child','new\n');
  const first=preview();
  assert.ok(first.fingerprint,first.message);
  fs.unlinkSync(path.join(main,'a.txt'));
  fs.symlinkSync('tracked',path.join(main,'a.txt'));
  assert.equal(apply(first).ok,false);
  assert.ok(!fs.existsSync(path.join(main,'tracked','child')));
  fs.unlinkSync(path.join(main,'a.txt'));
  write('a.txt','initial\n',main);
  const current=preview();
  assert.ok(apply(current).ok,current.message);
  assert.equal(read('a.txt/child'),'new\n');
  const discard=act('preview_discard');
  assert.ok(discard.fingerprint,discard.warning);
  assert.equal(act('discard',discard.fingerprint).ok,true);
});

test('non-UTF8 text previews cannot be copied and direct application preserves the original bytes', async () => {
  const {wt,main,write,preview,apply,act}=fixture();
  const review=startGitReview(wt);
  const bytes=Buffer.from([0x63,0x61,0x66,0xe9,0x0a]);
  try {
    write('legacy.txt',bytes);
    assert.equal(review.read().files[0].copyUnavailable,'encoding');
    assert.equal((await review.readAsync()).files[0].copyUnavailable,'encoding');
    assert.ok(apply(preview()).ok);
    assert.deepEqual(fs.readFileSync(path.join(main,'legacy.txt')),bytes);
    fs.unlinkSync(path.join(main,'legacy.txt'));
    assert.match(preview().warning,/主目录已变化/);
    write('next.txt','new');
    assert.match(preview().warning,/仅应用新增差异/);
    assert.equal(act('preview_discard').fingerprint,undefined);
  } finally { review.close(); }
});

test('forced Worktree never falls back to in-place writes for a non-Git directory', () => {
  const dataDir=fs.mkdtempSync(path.join(root,'plain-'));
  const params={dataDir,conversationId:'A',dispatchId:'plain',requestedCwd:dataDir,mode:'write',workspaceMode:'worktree',activeWriteDirs:[]};
  assert.throws(()=>planWorkspace(params),/Worktree/);
  assert.equal(planWorkspace({...params,mode:'read-only'}).workspaceKind,'plain');
  assert.equal(planWorkspace({...params,workspaceMode:'auto'}).workspaceKind,'plain');
});

test('cumulative preview includes committed and later manual edits, subsequent applications are incremental', () => {
  const {main,wt,act,apply,preview,write,read} = fixture();
  write('a.txt','first\n');
  git(wt,'add','.');
  git(wt,'commit','-qm','first turn');
  write('later.txt','later');
  const check = preview();
  assert.deepEqual(check.files.map(f=>f.path),['a.txt','later.txt']);
  assert.ok(check.fingerprint);
  assert.equal(act('discard',check.fingerprint).ok,false);
  assert.ok(apply(check).ok);
  assert.equal(read('a.txt'),'first\n');
  assert.equal(read('later.txt'),'later');
  assert.ok(!apply(check).ok);
  assert.ok(!preview().fingerprint);
  write('a.txt','second\n');
  const next = preview();
  assert.deepEqual(next.files.map(f=>f.path),['a.txt']);
  assert.match(next.files[0].patch,/-first\n\+second/);
  assert.ok(apply(next).ok);
  assert.equal(read('a.txt'),'second\n');
  assert.equal(git(main,'diff','--cached'),'');
  assert.equal(git(wt,'diff','--cached'),'');
  const discard = act('preview_discard');
  assert.ok(!discard.fingerprint);
  assert.match(discard.warning,/引用/);
});

test('stale source or destination invalidates apply, staged variants block discard', () => {
  const {wt,main,apply,preview,act,write,read} = fixture();
  write('a.txt','from task\n');
  const original = preview();
  assert.ok(original.fingerprint);
  assert.equal(act('apply').ok,false);
  write('new.txt','manual\n');
  assert.equal(apply(original).ok,false);
  assert.equal(read('a.txt'),'initial\n');
  const next = preview();
  write('a.txt','external\n',main);
  assert.equal(apply(next).ok,false);
  assert.ok(!fs.existsSync(path.join(main,'new.txt')));
  git(wt,'add','a.txt');
  write('a.txt','initial\n');
  const discard = act('preview_discard');
  assert.match(discard.warning,/暂存版本/);
  assert.equal(discard.fingerprint,undefined);
});

test('a file replaced by a symlink groups both segments without shifting subsequent patch cards', async () => {
  const {wt,write} = fixture();
  const review = startGitReview(wt);
  try {
    fs.unlinkSync(path.join(wt,'a.txt'));
    fs.symlinkSync('b.txt',path.join(wt,'a.txt'));
    write('b.txt','modified\n');
    write('z\t中文.txt','new file');
    const initial = review.readAsync();
    assert.equal(initial,review.readAsync());
    const live = await initial;
    assert.deepEqual(live,review.read());
    assert.equal(live.warning,undefined);
    assert.equal(live.files[0].patch.split('diff --git ').length,3);
    assert.match(live.files[1].patch,/\+modified/);
    assert.match(live.files[2].patch,/\+new file/);
  } finally { review.close(); }
});

test('skipped files, changed receiving paths and interrupted applications prevent cleanup', () => {
  const {wt,main,act,apply,preview,write} = fixture();
  git(wt,'update-index','--assume-unchanged','a.txt');
  write('a.txt','hidden\n');
  const hidden = act('preview_discard');
  assert.match(hidden.warning,/跳过检查/);
  assert.ok(!hidden.fingerprint);
  git(wt,'update-index','--no-assume-unchanged','a.txt');
  assert.ok(apply(preview()).ok);
  const clean = act('preview_discard');
  assert.ok(clean.fingerprint);
  write('a.txt','initial\n',main);
  assert.equal(act('discard',clean.fingerprint).ok,false);
  assert.match(act('preview_discard').warning,/主目录已变化/);
  const admin = git(wt,'rev-parse','--absolute-git-dir').trim();
  write('agent-supervisor-applied.patch.pending','unfinished',admin);
  assert.match(preview().message,/意外中断/);
  assert.equal(fs.existsSync(wt),true);
});

test('built MCP binds worktree confirmations to a task and protects other busy turns', async t => {
  const {main,wt,dataDir,base,write,read} = fixture();
  const client = new Client({name:'worktree-test',version:'1'});
  t.after(()=>client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('../dist/server.mjs',import.meta.url))],
    cwd:main, env:{HOME:dataDir, USERPROFILE:dataDir, AGENT_SUPERVISOR_DISABLE_AUTO_CHECK:'1', AGENT_SUPERVISOR_DATA_DIR:dataDir,
      GIT_CONFIG_NOSYSTEM:'1',CODEX_HOME:dataDir,XDG_DATA_HOME:dataDir,
      AGENT_SUPERVISOR_CONVERSATION_DB:path.join(dataDir,'missing.db')},
  }));
  const token = (await client.callTool({name:'ui_handshake',arguments:{}})).structuredContent.uiToken;
  const db = new DatabaseSync(path.join(dataDir,'supervisor.sqlite'));
  t.after(()=>db.close());
  const insert = db.prepare(`INSERT INTO dispatches (dispatch_id,conversation_id,executor,status,prompt,title,
    source_cwd,workdir,workspace_kind,base_commit,created_ms,updated_ms,native_session_id)
    VALUES (?,'A','codex','completed','text','title',?,?,'worktree',?,1,1,'sid')`);
  for (const id of ['one','two']) insert.run(id,main,wt,base);
  const call = (action,preview_fingerprint,extra = {}) => client.callTool({name:'apply_worktree',arguments:{
    dispatch_id:'one',conversation_id:'A',cwd:main,_ui_token:token,action,preview_fingerprint,...extra,
  }});
  write('a.txt','confirmed\n');
  assert.ok((await call('preview',undefined,{_ui_token:''})).isError);
  assert.ok((await call('apply_and_cleanup')).isError);
  const view = (await call('preview')).structuredContent;
  assert.ok(view.fingerprint,view.message);
  assert.equal((await call('apply',view.fingerprint,{dispatch_id:'two'})).structuredContent.ok,false);
  db.exec("UPDATE dispatches SET status='running' WHERE dispatch_id='two'");
  assert.ok((await call('apply',view.fingerprint)).isError);
  assert.equal(read('a.txt'),'initial\n');
  db.exec("UPDATE dispatches SET status='completed' WHERE dispatch_id='two'");
  const approved = await call('apply',(await call('preview')).structuredContent.fingerprint);
  assert.equal(approved.structuredContent.ok,true,JSON.stringify(approved.content));
  assert.equal(read('a.txt'),'confirmed\n');
  assert.equal(read('a.txt',wt),'confirmed\n');
  const previewSingle = () => client.callTool({name:'list_dispatch_conversations',arguments:{
    scope:'current_chat',dispatch_id:'one',conversation_id:'A',cwd:main,_ui_token:token,
  }});
  const deleteSingle = preview_fingerprint => client.callTool({name:'delete_task',arguments:{
    dispatch_id:'one',conversation_id:'A',cwd:main,_ui_token:token,preview_fingerprint,
  }});
  const first=(await previewSingle()).structuredContent;
  assert.equal(first.turnCount,2);
  assert.equal(first.dispatchId,'one');
  assert.ok((await deleteSingle()).isError);
  insert.run('after-confirmation',main,wt,base);
  assert.ok((await deleteSingle(first.fingerprint)).isError);
  const fresh=(await previewSingle()).structuredContent;
  assert.equal(fresh.turnCount,3);
  assert.equal((await deleteSingle(fresh.fingerprint)).structuredContent.ok,true);
  assert.equal(db.prepare('SELECT count(*) AS n FROM dispatches').get().n,0);
  assert.equal(read('a.txt',wt),'confirmed\n');
});

test('discard rechecks copied drafts in main and accounts for incremental edits to those same paths', () => {
  const {main,dataDir,write,read} = fixture();
  write('pending.txt','draft\n',main);
  write('a.txt','dirty tracked\n',main);
  const plan = planWorkspace({
    dataDir, conversationId:'A',dispatchId:'seeded',requestedCwd:main,
    mode:'write',workspaceMode:'worktree',activeWriteDirs:[],
  });
  const wt = plan.workdir;
  const act = (action, fingerprint) => applyWorktreeToMain({
    ...plan,dataDir,action,fingerprint,sign:digest=>digest,
  });
  const first = act('preview_discard');
  assert.ok(first.fingerprint,first.warning);
  fs.unlinkSync(path.join(main,'pending.txt'));
  assert.equal(act('discard',first.fingerprint).ok,false);
  assert.match(act('preview_discard').warning,/草稿/);
  assert.equal(read('pending.txt',wt),'draft\n');
  write('pending.txt','draft\n',main);
  write('pending.txt','edited draft\n',wt);
  assert.equal(act('apply',act('preview').fingerprint).ok,true);
  const updated = act('preview_discard');
  assert.ok(updated.fingerprint,updated.warning);
  write('a.txt','initial\n',main);
  assert.equal(act('discard',updated.fingerprint).ok,false);
  assert.equal(read('a.txt',wt),'dirty tracked\n');
  write('a.txt','dirty tracked\n',main);
  assert.equal(act('discard',act('preview_discard').fingerprint).ok,true);
  assert.equal(read('pending.txt'),'edited draft\n');
  assert.equal(read('a.txt'),'dirty tracked\n');
});

test('a directory can become a file without dropping other changes, both previews recheck the paths', () => {
  const {wt,main,preview,apply,write,read,act}=fixture();
  fs.rmSync(path.join(wt,'tracked'),{recursive:true});
  write('tracked','single file\n');
  const initial=preview();
  assert.ok(initial.fingerprint,initial.message);
  write('tracked/keep.local','important',main);
  assert.equal(apply(initial).ok,false);
  assert.equal(read('tracked/keep.local'),'important');
  fs.unlinkSync(path.join(main,'tracked/keep.local'));
  write('tracked/source.txt','different\n',main);
  assert.equal(apply(initial).ok,false);
  assert.equal(read('tracked/source.txt'),'different\n');
  write('tracked/source.txt','base\n',main);
  const current=preview();
  assert.ok(current.fingerprint,current.message);
  const result=apply(current);
  assert.ok(result.ok,result.message);
  assert.equal(read('tracked'),'single file\n');
  const discard=act('preview_discard');
  assert.ok(discard.fingerprint,discard.warning || discard.message);
  assert.ok(act('discard',discard.fingerprint).ok);
  assert.equal(read('tracked'),'single file\n');
});

test('directory replacement cannot follow a substituted symlink', () => {
  const {wt,main,preview,apply,write,read}=fixture();
  fs.rmSync(path.join(wt,'tracked'),{recursive:true});
  write('tracked','file\n');
  const first=preview();
  assert.ok(first.fingerprint,first.message);
  fs.renameSync(path.join(main,'tracked'),path.join(main,'elsewhere'));
  fs.symlinkSync('elsewhere',path.join(main,'tracked'));
  assert.equal(apply(first).ok,false);
  assert.equal(read('elsewhere/source.txt'),'base\n');
  assert.ok(fs.lstatSync(path.join(main,'tracked')).isSymbolicLink());
});

for (const filter of [false,true]) test('discard rejects physical changes hidden by '+(filter?'clean filter':'case folding'),()=>{
  const f=fixture();
  if(filter){
    git(f.wt,'config','filter.nooutputs.clean',"sed '/^output=/d'");
    const attr=git(f.wt,'rev-parse','--path-format=absolute','--git-common-dir').trim()+'/info/attributes';
    fs.writeFileSync(attr,'a.txt filter=nooutputs\n');
  }else git(f.wt,'config','core.ignoreCase','true');
  const original=f.act('preview_discard');
  assert.ok(original.fingerprint);
  const file=filter?'a.txt':'A.txt';
  f.write(file,filter?'initial\noutput=unique\n':'unique\n');
  const after=f.act('preview_discard');
  assert.ok(!after.fingerprint);
  assert.equal(f.act('discard',original.fingerprint).ok,false);
  assert.match(f.read(file,f.wt),/unique/);
});

test('preview and confirmation re-read same-size changes even when Git stat data still matches',()=>{
  const f=fixture();
  git(f.wt,'config','core.trustctime','false');
  git(f.wt,'config','core.checkStat','minimal');
  const target=path.join(f.wt,'a.txt');
  const old=new Date(Date.now()-5000);
  fs.utimesSync(target,old,old);
  git(f.wt,'update-index','--really-refresh');
  f.write('a.txt','changed\n');
  fs.utimesSync(target,old,old);
  const pre=f.preview();
  assert.ok(pre.fingerprint,pre.message);
  assert.equal(f.preview().fingerprint,pre.fingerprint);
  f.write('a.txt','another\n');
  fs.utimesSync(target,old,old);
  assert.equal(f.apply(pre).ok,false);
  const current=f.preview();
  const result=f.apply(current);
  assert.ok(result.ok,result.message);
  assert.equal(f.read('a.txt'),'another\n');
});

function sharedCheckout(f, requestedCwd=f.main) {
  return planWorkspace({
    dataDir:f.dataDir, conversationId:'A', dispatchId:'shared', requestedCwd,
    mode:'write', workspaceMode:'worktree', activeWriteDirs:[], sharedInput:true,
  });
}

test('in-place handoff checks physical bytes before and after Git conversion and cleans up rejected copies',()=>{
  const f=fixture();
  const before=git(f.main,'worktree','list','--porcelain');
  git(f.main,'config','core.autocrlf','input');
  f.write('a.txt','source\r\n',f.main);
  assert.throws(()=>sharedCheckout(f),/原地代码快照/);
  assert.equal(f.read('a.txt'),'source\r\n');
  assert.equal(git(f.main,'worktree','list','--porcelain'),before);

  // This time the source matches the stored blob, but checkout converts it.
  f.write('a.txt','initial\n',f.main);
  git(f.main,'config','core.autocrlf','true');
  assert.throws(()=>sharedCheckout(f),/原地代码快照/);
  assert.equal(f.read('a.txt'),'initial\n');
  assert.equal(git(f.main,'worktree','list','--porcelain'),before);
});

test('in-place handoff verifies only the authorized subtree, including modes and non-ignored new paths',()=>{
  const f=fixture();
  git(f.main,'config','core.autocrlf','input');
  git(f.main,'config','core.filemode','false');
  f.write('a.txt','outside\r\n',f.main);
  const scoped=path.join(f.main,'tracked');
  f.write('source.txt','inner\r\n',scoped);
  assert.throws(()=>sharedCheckout(f,scoped),/原地代码快照/);
  f.write('source.txt','inner\n',scoped);
  fs.chmodSync(path.join(scoped,'source.txt'),0o755);
  fs.symlinkSync('source.txt',path.join(scoped,'link'));
  f.write('private.local','ignored\r\n',scoped);
  const {workdir}=sharedCheckout(f,scoped);
  assert.equal(f.read('source.txt',workdir),'inner\n');
  assert.ok(fs.statSync(path.join(workdir,'source.txt')).mode&0o100);
  assert.equal(fs.readlinkSync(path.join(workdir,'link')),'source.txt');
  assert.ok(!fs.existsSync(path.join(workdir,'private.local')));
  assert.equal(f.read('a.txt'),'outside\r\n');
});

test('discard checks the final mode even when a seed and its applied patch cancel each other out',()=>{
  const f=fixture();
  git(f.main,'config','core.filemode','false');
  const mainFile=path.join(f.main,'a.txt');
  fs.chmodSync(mainFile,0o755);
  const plan=sharedCheckout(f);
  const act=(action,fingerprint)=>applyWorktreeToMain({
    ...plan,dataDir:f.dataDir,action,fingerprint,sign:digest=>digest,
  });
  fs.chmodSync(path.join(plan.workdir,'a.txt'),0o644);
  assert.ok(act('apply',act('preview').fingerprint).ok);
  assert.equal(fs.statSync(mainFile).mode&0o100,0);
  const pre=act('preview_discard');
  assert.ok(pre.fingerprint,pre.warning);
  fs.chmodSync(mainFile,0o755);
  assert.equal(act('discard',pre.fingerprint).ok,false);
  assert.match(act('preview_discard').warning,/权限/);
  assert.ok(fs.existsSync(plan.workdir));
  fs.chmodSync(mainFile,0o644);
  assert.ok(act('discard',act('preview_discard').fingerprint).ok);
});

test('incremental reversals retain the protected mode even when the cumulative patch becomes empty',()=>{
  const f=fixture();
  const name='a.txt';
  const chmod=(dir,mode)=>fs.chmodSync(path.join(dir,name),mode);
  git(f.main,'config','core.filemode','false');
  for(const mode of [0o755,0o644]){
    chmod(f.wt,mode);
    assert.ok(f.apply(f.preview()).ok);
    assert.equal(fs.statSync(path.join(f.main,name)).mode&0o100,mode&0o100);
  }
  const pre=f.act('preview_discard');
  assert.ok(pre.fingerprint,pre.warning);
  chmod(f.main,0o755);
  assert.ok(!f.act('discard',pre.fingerprint).ok);
  chmod(f.main,0o644);
  f.write('b.txt','unrelated\n');
  assert.ok(f.apply(f.preview()).ok);
  chmod(f.main,0o755);
  assert.match(f.act('preview_discard').warning,/权限/);
  chmod(f.main,0o644);
  assert.ok(f.act('discard',f.act('preview_discard').fingerprint).ok);
});
for(const restore of [true,false])test('unique staged file protected '+restore,()=>{
 const f=fixture();
 git(f.wt,'config','core.trustctime','false');git(f.wt,'config','core.checkStat','minimal');
 const file=path.join(f.wt,'a.txt'),date=new Date(Date.now()-120000);
 f.write('a.txt','staged!\n');fs.utimesSync(file,date,date);git(f.wt,'add','a.txt');
 f.write('a.txt','initial\n');if(restore)fs.utimesSync(file,date,date);
 const p=f.act('preview_discard');assert.ok(!p.fingerprint,JSON.stringify(p));assert.ok(fs.existsSync(f.wt));
});
for(const crlf of [true,false])test('bytes applied '+crlf,()=>{
 const f=fixture();git(f.wt,'config','core.autocrlf','input');
 const val=crlf?'changed\r\n':'changed\n';
 f.write('a.txt',val);const pre=f.preview();
 if(!pre.fingerprint){assert.ok(crlf);assert.equal(f.read('a.txt'),'initial\n');return;}
 const res=f.apply(pre);
 assert.ok(!res.ok?crlf:f.read('a.txt')===val);
});
for(const variant of ['crlf','same-stats','clean'])test('standalone dirty seed '+variant,()=>{
 const f=fixture();const file=path.join(f.main,'a.txt');
 if(variant==='crlf'){git(f.main,'config','core.autocrlf','input');f.write('a.txt','changed\r\n',f.main);}
 if(variant==='same-stats'){
  git(f.main,'config','core.trustctime','false');git(f.main,'config','core.checkStat','minimal');
  const date=new Date(Date.now()-120000);fs.utimesSync(file,date,date);git(f.main,'update-index','--really-refresh');
  f.write('a.txt','changed\n',f.main);fs.utimesSync(file,date,date);
 }
 let plan;try{plan=planWorkspace({dataDir:f.dataDir,conversationId:'A',dispatchId:'another',requestedCwd:f.main,mode:'write',workspaceMode:'worktree',activeWriteDirs:[]})}catch(e){
  if(variant==='clean')throw e;
  assert.match(e.message,/基线|核对|快照|草稿/);return;
 }
 assert.equal(f.read('a.txt',plan.workdir),f.read('a.txt'));
});

for (const mode of ['crlf','filter']) test(mode+' normalized edit with generated output',()=>{
 const f=fixture();const a='a.txt';const edited=mode==='crlf'?'initial\r\n':'initial\noutput=unique\n';
 if(mode==='crlf')git(f.wt,'config','core.autocrlf','input');
 else{
   git(f.wt,'config','filter.nooutputs.clean',"sed '/^output=/d'");
   const attr=git(f.wt,'rev-parse','--path-format=absolute','--git-common-dir').trim()+'/info/attributes';
   fs.writeFileSync(attr,'a.txt filter=nooutputs\n');
 }
 f.write(a,edited);f.write('derived.txt','length='+f.read(a,f.wt).length);
 const pre=f.preview();
 const res=f.apply(pre);
 assert.ok(!pre.fingerprint);assert.match(pre.warning,/逐字节/);
 assert.equal(res.ok,false);
 assert.ok(!fs.existsSync(path.join(f.main,'derived.txt')));
 assert.equal(f.read(a,f.wt),edited);
});

for(const mode of ['auto-crlf','output-filter','main-attr','main-draft','explicit-lf'])test('apply preserves raw bytes or stops before conversion: '+mode,()=>{
  const f=fixture();
  if(mode==='auto-crlf')git(f.wt,'config','core.autocrlf','true');
  if(mode==='output-filter'){
    git(f.wt,'config','filter.convert.smudge',"sed 's/example/normalized/'");
    const attr=git(f.wt,'rev-parse','--path-format=absolute','--git-common-dir').trim()+'/info/attributes';
    fs.writeFileSync(attr,'sample.txt filter=convert\n');
  }
  if(mode==='main-attr')f.write('.gitattributes','sample.txt eol=crlf\n',f.main);
  if(mode==='explicit-lf')f.write('.gitattributes','sample.txt text eol=lf\n',f.main);
  if(mode==='main-draft'){
    f.write('.gitattributes','a.txt text eol=lf\n',f.main);
    f.write('a.txt','initial\r\n',f.main);
    f.write('a.txt','changed\n');
  }
  f.write('sample.txt','example\n');
  const pre=f.preview();
  const result=f.apply(pre);
  if(mode==='auto-crlf' || mode==='explicit-lf'){
    assert.ok(result.ok,pre.warning||result.message);
    assert.equal(f.read('sample.txt'),'example\n');
    if(mode==='auto-crlf')assert.equal(git(f.main,'config','core.autocrlf').trim(),'true');
  }else{
    assert.ok(!pre.fingerprint);assert.equal(result.ok,false);
    assert.ok(!fs.existsSync(path.join(f.main,'sample.txt')));
    if(mode==='main-draft')assert.equal(f.read('a.txt'),'initial\r\n');
  }
});
