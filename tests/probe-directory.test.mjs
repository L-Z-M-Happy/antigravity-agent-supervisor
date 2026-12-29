import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// These probes deliberately drop files in both the process cwd and OpenCode's
// requested location. Only temporary folders can be touched by the fixture.
test('installed panel keeps unbound probes out of the installation and never dispatches to a probe', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ags-runtime-'));
  const client = new Client({ name:'location-test', version:'1' });
  t.after(async () => { await client.close(); fs.rmSync(home,{recursive:true,force:true}); });
  const root = path.join(home,'.gemini/config/plugins/agent-supervisor');
  const data = path.join(home,'data');
  const project = path.join(home,'project');
  const alias = path.join(home,'alias');
  fs.mkdirSync(project);
  execFileSync('bash',['install.sh'],{cwd:new URL('../',import.meta.url),env:{HOME:home,PATH:process.env.PATH}});
  fs.symlinkSync(root,alias);
  const env={HOME:home,USERPROFILE:home,PATH:home,PWD:root,TMPDIR:home,CODEX_HOME:home,
    XDG_DATA_HOME:home,XDG_CONFIG_HOME:home,AGENT_SUPERVISOR_DATA_DIR:data,
    AGENT_SUPERVISOR_DISABLE_AUTO_CHECK:'1',AGENT_SUPERVISOR_CONVERSATION_DB:path.join(home,'missing')};
  const scope={conversation_id:'test'};
  const hook=(workspacePaths, tool='open_supervisor') => JSON.parse(execFileSync(process.execPath,
    [path.join(root,'scripts/hook.mjs'),'pre-tool'],{cwd:root,env,input:JSON.stringify({
      conversationId:'test',cwd:alias,workspacePaths,toolCall:{name:'mcp_agent-supervisor_hub_'+tool,args:{}},
    })}));
  assert.equal(hook([alias]).overwrite.cwd,undefined);
  const context=JSON.parse(fs.readFileSync(path.join(data,'active-context.json'),'utf8'));
  assert.deepEqual([context.cwd,context.workspacePaths,context.workspaceKnown],['',[],true]);
  const probe = '#!'+process.execPath+'\n'+String.raw`
    const fs=require('node:fs'), path=require('node:path');
    const name=path.basename(process.argv[1]);
    if (process.cwd()!==process.env.PWD) process.exit(2);
    const mark=(dir)=>fs.mkdirSync(path.join(dir,'.'+name,'probe'),{recursive:true});
    mark(process.cwd());
    if (process.argv[2]==='--version') {console.log('fixture');process.exit(0);}
    if (name==='codex') {
      require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
        const {id,method}=JSON.parse(line);
        if (id!=null) console.log(JSON.stringify({id,result:method==='model/list'?{data:[{id:'cx'}]}:{}}));
      });
    } else {
      const server=require('node:http').createServer((req,res)=>{
        const url=new URL(req.url,'http://127.0.0.1');
        const dir=url.searchParams.get('location[directory]');
        if(dir)mark(dir);
        res.end(JSON.stringify({data:url.pathname==='/api/model'?[{providerID:'test',id:'oc'}]:url.pathname==='/api/plugin'?[{id:'builtin'}]:[]}));
      });
      server.listen(0,'127.0.0.1',()=>console.log('listening on http://127.0.0.1:'+server.address().port+'\npassword fixture'));
    }
  `;
  for (const id of ['codex','opencode']) fs.writeFileSync(path.join(home,id),probe,{mode:0o700});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'dist/server.mjs')],cwd:root,env}));
  async function call(name,args={}) {
    const response=await client.callTool({name,arguments:args});
    if(response.isError)throw Error(response.content[0].text);
    return response.structuredContent;
  }
  const ui={_ui_token:(await call('ui_handshake')).uiToken};
  const catalog=await call('list_models',scope);
  assert.equal(catalog.codex.models[0]?.id,'cx');
  assert.equal(catalog.opencode.models[0]?.id,'test/oc');
  const probeDir=path.join(home,fs.readdirSync(home).find(n=>n.startsWith('agent-supervisor-probe-')));
  for(const dir of ['.codex','.opencode']) {
    assert.ok(fs.existsSync(path.join(probeDir,dir,'probe')));
    assert.ok(!fs.existsSync(path.join(root,dir)));
  }
  for (const cwd of [undefined,root,alias,path.join(alias,'dist'),probeDir]) {
    assert.equal((await call('poll_state',{...scope,...ui,cwd})).activeCwd,'');
    for(const token of [{},ui]) await assert.rejects(call('open_supervisor',{
      ...scope,...token,cwd,prompt:'never send',executor:'opencode',dispatch_id:'blocked',
    }),/项目目录|不能用作工作区/);
  }
  await assert.rejects(call('open_supervisor',{...scope,prompt:'never send',executor:'codex',model:'cx'}),/项目目录/);
  await assert.rejects(call('list_models',{...scope,cwd:' '+alias+' '}),/不能用作工作区/);
  assert.equal(hook([alias,project],'list_models').overwrite.cwd,project);
  assert.equal((await call('open_supervisor',scope)).activeCwd,project);
  assert.equal((await call('list_models',{...scope,executor:'opencode'})).opencode.models[0]?.id,'test/oc');
  await client.close();
  assert.ok(!fs.existsSync(probeDir));
  assert.ok(fs.existsSync(path.join(project,'.opencode/probe')));
  assert.ok(!fs.existsSync(path.join(root,'.opencode')));
});
