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
  const policy = {
    ...defaultPolicy(), enabled:true, allowModel:true, allowWorkspace:true, allowPermission:true,
    allowAgent:true, allowEffort:true, maxPermission:'workspace-safe', revision:42,
    models:{codex:['cx','cx-alt'],opencode:['native/oc','native/group/oc']},agents:['plan','custom','build'],
  };
  const settings = {
    executor:'ask', conversationId:'A', workspaceMode:'auto', codexPolicy:'custom', codexModel:'cx',
    codexEffort:'',codexSpeed:'inherit', codexSandbox:'workspace-write',codexApproval:'on-request',
    opencodePolicy:'custom',opencodeModel:'native/oc',opencodeVariant:'',opencodeAgent:'build',updatedMs:7,
  };
  const status = {available:true,defaultModel:executor==='codex'?'cx':'native/oc',
    defaultApproval:'on-request',defaultSandbox:'workspace-write'};
  const models = [...policy.models[executor],'other/private'].map(id=>({
    id,efforts:id==='cx'?['low','high','xhigh']:['medium','high','max','persistent'],
  }));
  const agents = ['build','plan','custom','explore','general'].map(id=>({
    id,mode:['explore','general'].includes(id)?'subagent':'primary',
  }));
  const resolve = (options={},mode) => resolveAutomation({executor,policy,settings,status,options,mode,models,agents});
  return { resolve,policy,settings,models,agents,status };
}

test('automation starts disabled, and malformed policy grants never become truthy', () => {
  const initial = defaultPolicy();
  assert.equal(initial.enabled,false);
  assert.equal(initial.confirmEach,true);
  assert.equal(initial.maxPermission,'read-only');
  assert.equal(initial.maxConcurrent,0);
  assert.equal(initial.minFreeMiB,512);
  initial.agents.push('custom');
  assert.deepEqual(defaultPolicy().agents,[]);
  for(const item of [
    null, [], {enabled:'true'}, {enabled:1}, {allowModel:{}}, {confirmEach:0},
    {maxPermission:'danger-full-access'},{models:{untrusted:['cx']}},{models:{codex:['*'.repeat(257)]}},
    {models:{opencode:['model-without-provider']}},{models:{opencode:['native/oc#custom']}},
    {agents:new Array(65).fill('plan')},{models:{codex:new Array(129).fill('cx')}},
    {revision:-1},{revision:1.5},{maxConcurrent:9},{minFreeMiB:-1},{minFreeMiB:65537},
    JSON.parse('{"__proto__":{"enabled":true}}'),{someNewOption:true},
  ]) assert.throws(()=>normalizePolicy(item));
  assert.deepEqual(normalizePolicy({models:{codex:['cx','cx']}}).models.codex,['cx']);
});

test('task overrides produce a frozen decision without editing another chat or the catalog', () => {
  const {resolve,policy,settings,models}=fixture();
  const before=structuredClone({policy,settings,models});
  const data=resolve({model:'cx-alt',effort:'max',role:'develop',permission:'workspace-safe',workspace:'worktree'});
  assert.deepEqual(data,{
    executor:'codex', model:'cx-alt', role:'develop', effort:'max', agent:'', mode:'write',
    permission:'workspace-safe',workspace:'worktree',codexSandbox:'workspace-write',codexApproval:'on-request',
    policyRevision:42,settingsRevision:7,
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

test('an empty list never accepts a project-controlled CLI default or another exact model', () => {
  const {resolve,settings,status,policy,models}=fixture('opencode');
  policy.models.opencode=[];
  assert.equal(resolve({role:'review'}).model,'native/oc');
  assert.throws(()=>resolve({model:'native/group/oc'}),/授权/);
  assert.throws(()=>resolve({model:'native/oc#high'}));
  settings.opencodePolicy='inherit';
  status.defaultModel='other/private';
  assert.throws(()=>resolve(),/授权/);
  policy.models.opencode=['native/group/oc'];
  assert.equal(resolve({model:'native/group/oc'}).model,'native/group/oc');
  models.splice(1,1);
  assert.throws(()=>resolve({model:'native/group/oc'}),/目录/);
  status.available=false;
  assert.throws(()=>resolve(),/不可用/);
});

test('every automation gate is checked separately and requested isolation cannot be reduced', () => {
  for(const [key,requested] of [
    ['enabled',{}], ['allowModel',{model:'cx-alt'}], ['allowAgent',{role:'research'}],
    ['allowEffort',{effort:'high'}],['allowWorkspace',{workspace:'worktree'}],
    ['allowPermission',{permission:'workspace-safe'}],
  ]) {
    const {resolve,policy}=fixture();
    policy[key]=false;
    assert.throws(()=>resolve(requested),/授权|启用/);
  }
  const {resolve,settings,policy}=fixture();
  settings.workspaceMode='worktree';
  for(const workspace of ['in-place','auto'])assert.throws(()=>resolve({workspace}),/隔离/);
  policy.allowPermission=false;
  assert.equal(resolve({permission:'read-only'}).mode,'read-only');
});

test('Codex automation intersects the current sandbox and never silently grants full access', () => {
  const {resolve,policy,settings,status}=fixture();
  settings.codexSandbox='danger-full-access';
  settings.codexApproval='never';
  assert.equal(resolve({}).codexSandbox,'workspace-write');
  assert.equal(resolve({}).codexApproval,'on-request');
  assert.throws(()=>resolve({permission:'workspace-auto'}));
  policy.maxPermission='workspace-auto';
  assert.equal(resolve({permission:'workspace-auto'}).codexApproval,'never');
  for (const allowPermission of [true,false]) {
    policy.allowPermission = allowPermission;
    for (const mode of [undefined,'write']) {
      const safe=resolve({},mode);
      assert.equal(safe.permission,'workspace-safe');
      assert.equal(safe.codexApproval,'on-request');
    }
    if (!allowPermission) assert.throws(()=>resolve({permission:'workspace-auto'}),/未授权/);
  }
  policy.allowPermission=true;
  settings.codexApproval='untrusted';
  assert.throws(()=>resolve({permission:'workspace-auto'}));
  assert.equal(resolve({permission:'workspace-safe'}).codexApproval,'untrusted');
  settings.codexSandbox='read-only';
  settings.codexApproval='never';
  assert.equal(resolve({}).mode,'read-only');
  assert.throws(()=>resolve({role:'develop'}));
  assert.throws(()=>resolve({permission:'workspace-safe'}));
  settings.codexSandbox='inherit';
  settings.codexApproval='inherit';
  status.defaultSandbox='read-only';
  assert.throws(()=>resolve({},'write'));
  status.defaultSandbox='workspace-write';
  status.defaultApproval=null;
  assert.equal(resolve({}).mode,'read-only');
  policy.maxPermission='read-only';
  assert.throws(()=>resolve({permission:'workspace-safe'}));
});

test('unverified CLI permissions never authorize automated writes, including legacy cached defaults', () => {
  const {resolve,settings,status}=fixture();
  const explicit=resolve({},'write');
  settings.codexSandbox='inherit';
  settings.codexApproval='inherit';
  assert.throws(()=>resolve({},'write'),/写入超出/);
  assert.throws(()=>assertCodexWriteDefaults(settings,status,explicit),/权限/);
  status.codexConfigVerified=false;
  assert.equal(resolve({},'read-only').mode,'read-only');
  assert.throws(()=>resolve({permission:'workspace-safe'}),/写入超出/);
  status.codexConfigVerified=true;
  assert.equal(resolve({},'write').mode,'write');
  status.defaultApproval='untrusted';
  assert.throws(()=>assertCodexWriteDefaults(settings,status,explicit),/权限/);
  assert.equal(resolve({},'write').codexApproval,'untrusted');
  status.defaultApproval=null;
  assert.throws(()=>resolve({},'write'),/写入超出/);
  settings.codexApproval='on-request';
  assert.equal(resolve({},'write').mode,'write');
  status.defaultSandbox=null;
  assert.throws(()=>resolve({},'write'),/写入超出/);
  settings.codexSandbox='workspace-write';
  status.codexConfigVerified=false;
  assert.doesNotThrow(()=>assertCodexWriteDefaults(settings,status,explicit));
});

test('OpenCode requires verified primary agents and disallows automatic unapproved writes', () => {
  const {resolve,policy,agents}=fixture('opencode');
  assert.equal(resolve({role:'plan'}).agent,'plan');
  const plan=resolve({agent:'plan'});
  assert.equal(plan.mode,'read-only');
  assert.equal(plan.role,'plan');
  assert.equal(plan.permission,'read-only');
  assert.throws(()=>resolve({agent:'plan',permission:'workspace-safe'}),/只读/);
  assert.throws(()=>resolve({agent:'plan',role:'develop'}),/只读/);
  assert.equal(resolve({role:'test'}).agent,'build');
  assert.equal(resolve({role:'review',agent:'custom'}).agent,'custom');
  for(const agent of ['general','explore']){
    policy.agents.push(agent);
    assert.throws(()=>resolve({agent}),/子 Agent/);
  }
  assert.throws(()=>resolve({agent:'plan'},'write'));
  agents[0].mode=undefined;
  assert.throws(()=>resolve(),/主 Agent/);
  agents[0].mode='all';
  assert.equal(resolve().agent,'build');
  policy.maxPermission='workspace-auto';
  assert.throws(()=>resolve({permission:'workspace-auto'}));
  policy.agents=[];
  assert.throws(()=>resolve({agent:'custom'}));
});
