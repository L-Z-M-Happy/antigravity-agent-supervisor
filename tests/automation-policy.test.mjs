import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'supervisor-policy-'));
after(() => fs.rmSync(temp, { recursive:true,force:true }));
const output = path.join(temp,'automation.mjs');
buildSync({entryPoints:[fileURLToPath(new URL('../src/automation.ts',import.meta.url))],
  bundle:true,platform:'node',format:'esm',target:'node22',outfile:output});
const {defaultPolicy,normalizePolicy,resolveAutomation,highestEffort,assertCodexWriteDefaults} = await import(pathToFileURL(output));

function fixture(executor = 'codex') {
  const policy = {...defaultPolicy(),revision:42};
  const catalog = {codex:['cx','cx-alt'],opencode:['native/oc','native/group/oc']};
  const settings = {
    executor:'ask', conversationId:'A', workspaceMode:'auto', codexPolicy:'custom', codexModel:'cx',
    codexEffort:'',codexSpeed:'inherit', codexSandbox:'workspace-write',codexApproval:'on-request',
    opencodePolicy:'custom',opencodeModel:'native/oc',opencodeVariant:'',opencodeAgent:'build',updatedMs:7,
  };
  const status = {available:true,defaultModel:executor==='codex'?'cx':'native/oc',
    defaultApproval:'on-request',defaultSandbox:'workspace-write'};
  const models = [...catalog[executor],'other/private'].map(id=>({
    id,efforts:id==='cx'?['low','high','xhigh']:['medium','high','max','persistent'],
  }));
  const agents = ['build','plan','custom','explore','general'].map(id=>({
    id,mode:['explore','general'].includes(id)?'subagent':'primary',
  }));
  const resolve = (options={},mode) => resolveAutomation({executor,policy,settings,status,options,mode,models,agents});
  return { resolve,policy,settings,models,agents,status };
}

test('built-in collaboration only persists versioned resource limits', () => {
  assert.deepEqual(defaultPolicy(),{revision:0,maxConcurrent:0,minFreeMiB:512});
  assert.deepEqual(normalizePolicy({maxConcurrent:1,minFreeMiB:0}),{revision:0,maxConcurrent:1,minFreeMiB:0});
  for (const item of [
    null, [], {enabled:false},{allowModel:true},{confirmEach:false},{models:{}},{agents:[]},{allowPermission:true},
    {maxPermission:'workspace-auto'}, {revision:-1}, {revision:1.5}, {maxConcurrent:9}, {maxConcurrent:'2'},
    {minFreeMiB:-1},{minFreeMiB:65537},JSON.parse('{"__proto__":{"enabled":true}}'),{someNewOption:true},
  ]) assert.throws(()=>normalizePolicy(item));
});

test('task overrides produce a frozen decision without editing another chat or the catalog', () => {
  const {resolve,policy,settings,models}=fixture();
  const before=structuredClone({policy,settings,models});
  const data=resolve({model:'cx-alt',effort:'max',role:'develop',permission:'native',workspace:'worktree'});
  assert.deepEqual(data,{
    executor:'codex', model:'cx-alt', role:'develop', effort:'max', agent:'', mode:'write',
    permission:'native',workspace:'worktree',codexSandbox:'workspace-write',codexApproval:'on-request',
    schemaVersion:2,settingsRevision:7,
  });
  assert.deepEqual({policy,settings,models},before);
  for(const role of ['review','research','plan']){
    const review=resolve({role,effort:'max'});
    assert.equal(review.mode,'read-only');
    assert.equal(review.codexSandbox,'read-only');
    assert.equal(review.codexApproval,'never');
    assert.equal(review.effort,'xhigh');
    assert.throws(()=>resolve({role},'write'));
    assert.throws(()=>resolve({role,permission:'workspace-safe'}));
  }
  assert.throws(()=>resolve({permission:'workspace-safe'},'read-only'));
  assert.throws(()=>resolve({permission:'danger-full-access'}));
  assert.throws(()=>resolve({codexApproval:'never'}));
  assert.throws(()=>resolve({cwd:'/different'}));
});

test('highest maps only an advertised, ordered capability and reports unknown rankings', () => {
  assert.equal(highestEffort(['high','low','xhigh']),'xhigh');
  assert.equal(highestEffort(['off','minimal','low','medium','high','max','ultra','persistent']),'max');
  assert.equal(highestEffort(['low','high','max','persistent'],'opencode'),'max');
  for(const list of [[],['off','none'],['max','unknown'],['persistent','ultra'],['low','standard']]) {
    assert.throws(()=>highestEffort(list),/最高/);
  }
  const {resolve,models,settings}=fixture();
  models[0].efforts=['quick','deep'];
  assert.equal(resolve({effort:'deep'}).effort,'deep');
  assert.throws(()=>resolve({effort:'max'}),/最高/);
  assert.throws(()=>resolve({effort:'high'}));
  settings.codexEffort='high';
  assert.throws(()=>resolve(),/未列出/);
});

test('automatic Codex requests never inherit special execution modes from the panel or CLI',()=>{
  const {resolve,settings,status,models}=fixture();
  models[0].efforts=['high','max','ultra','persistent'];
  for(const special of ['persistent','ultra']){
    assert.throws(()=>resolve({effort:special}), /手工/);
    settings.codexEffort=special;
    assert.throws(()=>resolve(), /手工/);
    assert.equal(resolve({effort:'max'}).effort,'max');
    settings.codexEffort='';
    status.defaultEffort=special;
    assert.throws(()=>resolve(), /手工/);
    assert.equal(resolve({effort:'high'}).effort,'high');
  }
});

test('any exact catalog model can be selected without creating an allowlist', () => {
  const {resolve,settings,status,models}=fixture('opencode');
  assert.equal(resolve({role:'review'}).model,'native/oc');
  assert.equal(resolve({model:'native/group/oc'}).model,'native/group/oc');
  for (const model of ['native/oc#high','oc','native/oc ','missing/oc']) assert.throws(()=>resolve({model}));
  settings.opencodePolicy='inherit';
  status.defaultModel='other/private';
  assert.equal(resolve().model,'other/private');
  models.splice(1,1);
  assert.throws(()=>resolve({model:'native/group/oc'}),/目录/);
  status.available=false;
  assert.throws(()=>resolve(),/不可用/);
});

test('the actual primary agent and its native model take precedence over generic CLI defaults',()=>{
  const {resolve,settings,status,agents}=fixture('opencode');
  Object.assign(agents[2],{model:'native/group/oc',variant:'high'});
  settings.opencodePolicy='inherit';
  settings.opencodeAgent='';
  status.defaultAgent='custom';
  assert.equal(resolve().agent,'custom');
  assert.equal(resolve().model,'native/group/oc');
  assert.equal(resolve().effort,'high');
  assert.equal(resolve({model:'native/oc'}).effort,'');
  assert.equal(resolve({model:'native/oc',effort:'max'}).effort,'max');
  assert.equal(resolve({role:'review'}).agent,'plan');
  settings.opencodePolicy='custom';
  assert.equal(resolve().model,'native/oc');
  assert.equal(resolve().effort,'');
  settings.opencodeAgent='build';
  assert.equal(resolve().agent,'build');
  settings.opencodeAgent='';
  status.defaultAgent='plan';
  assert.equal(resolve().mode,'read-only');
  assert.throws(()=>resolve({},'write'),/只读/);
});

test('changing models never passes an unsupported inherited effort to a different model',()=>{
  const {resolve,settings}=fixture();
  settings.codexEffort='xhigh';
  assert.equal(resolve({model:'cx-alt'}).effort,'');
  assert.throws(()=>resolve({model:'cx-alt',effort:'xhigh'}),/思考强度/);
  assert.equal(resolve().effort,'xhigh');
});

test('model, agent and workspace controls are per job and cannot reduce forced isolation',()=>{
  const {resolve,settings,policy}=fixture();
  assert.equal(resolve({model:'cx-alt',role:'develop',effort:'high',workspace:'worktree'}).workspace,'worktree');
  settings.workspaceMode='worktree';
  for(const workspace of ['in-place','auto'])assert.throws(()=>resolve({workspace}),/隔离/);
  assert.equal(resolve({permission:'read-only'}).mode,'read-only');
  const task = resolve();
  policy.revision++;
  policy.minFreeMiB++;
  assert.deepEqual(resolve(),task);
});

test('Codex uses the exact sidebar grants, and task arguments cannot escalate or restore old profiles',()=>{
  const {resolve,settings}=fixture();
  for (const sandbox of ['workspace-write','danger-full-access','inherit']) {
    for (const approval of ['inherit','untrusted','on-request','never']) {
      settings.codexSandbox=sandbox;
      settings.codexApproval=approval;
      const task=resolve({},'write');
      assert.deepEqual([task.permission,task.codexSandbox,task.codexApproval],['native',sandbox,approval]);
      const review=resolve({role:'review'});
      assert.deepEqual([review.permission,review.codexSandbox,review.codexApproval],['read-only','read-only','never']);
    }
  }
  settings.codexSandbox='read-only';
  assert.equal(resolve().mode,'read-only');
  assert.throws(()=>resolve({role:'develop'}),/只读/);
  assert.throws(()=>resolve({permission:'native'},'write'),/只读/);
  for (const permission of ['workspace-safe','workspace-auto']) assert.throws(()=>resolve({permission}),/旧版/);
  for (const field of ['sandbox','approval','codexSandbox','codexApproval','settings']) {
    assert.throws(()=>resolve({[field]:'danger-full-access'}));
  }
});

test('an inherited Codex grant is checked on launch and never guessed from a stale catalog',()=>{
  const {resolve,settings,status}=fixture();
  const explicit=resolve({},'write');
  settings.codexSandbox='inherit';
  settings.codexApproval='inherit';
  assert.equal(resolve().mode,'read-only');
  const task=resolve({},'write');
  assert.equal(task.codexSandbox,'inherit');
  assert.throws(()=>assertCodexWriteDefaults(settings,status,task),/权限/);
  status.codexConfigVerified=true;
  assert.throws(()=>assertCodexWriteDefaults(settings,status,explicit),/权限/);
  assert.doesNotThrow(()=>assertCodexWriteDefaults(settings,status,task));
  status.defaultSandbox='read-only';
  assert.throws(()=>assertCodexWriteDefaults(settings,status,task),/权限/);
  assert.throws(()=>resolve({},'write'),/只读/);
  assert.equal(resolve().mode,'read-only');
  status.defaultSandbox=null;
  assert.equal(resolve().codexSandbox,'read-only');
  assert.equal(resolve({},'write').codexSandbox,'inherit');
  settings.codexSandbox='workspace-write';
  settings.codexApproval='on-request';
  status.codexConfigVerified=false;
  assert.doesNotThrow(()=>assertCodexWriteDefaults(settings,status,explicit));
});

test('OpenCode accepts installed primary roles and forces plan to read-only',()=>{
  const {resolve,agents}=fixture('opencode');
  assert.equal(resolve({role:'plan'}).agent,'plan');
  const plan=resolve({agent:'plan'});
  assert.equal(plan.mode,'read-only');
  assert.equal(plan.role,'plan');
  assert.equal(plan.permission,'read-only');
  assert.throws(()=>resolve({agent:'plan',role:'develop'}),/只读/);
  assert.equal(resolve({role:'test'}).agent,'build');
  assert.equal(resolve({role:'review',agent:'custom'}).agent,'custom');
  for(const agent of ['general','explore'])assert.throws(()=>resolve({agent}),/子 Agent/);
  assert.throws(()=>resolve({agent:'plan'},'write'),/只读/);
  agents[0].mode=undefined;
  assert.throws(()=>resolve(),/主 Agent/);
  agents[0].mode='all';
  assert.equal(resolve().agent,'build');
  assert.equal(resolve().permission,'native');
  assert.throws(()=>resolve({permission:'workspace-auto'}),/旧版/);
  assert.equal(resolve({agent:'custom'}).agent,'custom');
});
