import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'supervisor-review-evidence-'));
after(() => fs.rmSync(tmp, {recursive:true, force:true}));
for (const k of Object.keys(process.env)) if (k.startsWith('GIT_')) delete process.env[k];
Object.assign(process.env, {HOME:tmp, USERPROFILE:tmp, GIT_CONFIG_NOSYSTEM:'1'});
const bundle = path.join(tmp,'evidence.mjs');
buildSync({entryPoints:[fileURLToPath(new URL('../src/review-evidence.ts', import.meta.url))],
  platform:'node', format:'esm', target:'node22', bundle:true, outfile:bundle});
const {reviewFingerprint,reviewManifest} = await import(pathToFileURL(bundle));

function fixture() {
  const root = fs.mkdtempSync(path.join(tmp,'git-'));
  const project = path.join(root,'project');
  const dir = path.join(project,'pkg');
  fs.mkdirSync(dir,{recursive:true});
  const git = (...args) => execFileSync('git',['-C',project,'-c','user.name=Test','-c','user.email=test@local',...args],{encoding:'utf8'});
  git('init','-q');
  fs.writeFileSync(path.join(project,'.gitignore'),'*.private\n');
  fs.writeFileSync(path.join(dir,'app.js'),'v1');
  git('add','.');
  git('commit','-qm','start');
  return {root,project,git,dir};
}

test('review version covers scoped Git edits, the index, deletions and previously unknown files',async()=>{
  const {project,git,dir}=fixture();
  const file=path.join(dir,'app.js');
  const index=path.join(project,'.git/index');
  const before=fs.readFileSync(index);
  const head=git('rev-parse','HEAD');
  const objects=git('count-objects','-v');
  const base=await reviewFingerprint(dir);
  fs.writeFileSync(path.join(project,'sibling.txt'),'out of scope');
  fs.writeFileSync(path.join(dir,'secret.private'),'ignored');
  assert.equal(await reviewFingerprint(dir),base);
  fs.writeFileSync(file,'v2');
  const dirty=await reviewFingerprint(dir);
  assert.notEqual(dirty,base);
  const untracked=path.join(dir,'new\t文件.js');
  fs.writeFileSync(untracked,'x');
  const added=await reviewFingerprint(dir);
  assert.notEqual(added,dirty);
  fs.writeFileSync(untracked,'y');
  assert.notEqual(await reviewFingerprint(dir),added);
  fs.unlinkSync(untracked);
  assert.equal(await reviewFingerprint(dir),dirty);
  assert.deepEqual(fs.readFileSync(index),before);
  assert.equal(git('rev-parse','HEAD'),head);
  assert.equal(git('count-objects','-v'),objects);
  git('add','pkg/app.js');
  const staged=await reviewFingerprint(dir);
  assert.notEqual(staged,dirty);
  fs.unlinkSync(file);
  assert.notEqual(await reviewFingerprint(dir),staged);
});

test('review versions belong to the actual linked worktree and its subdirectory',async()=>{
  const {root,git,dir}=fixture();
  const wt=path.join(root,'isolated');
  git('worktree','add','--detach','-q',wt,'HEAD');
  const target=path.join(wt,'pkg');
  const source=await reviewFingerprint(dir);
  const original=await reviewFingerprint(target);
  assert.notEqual(original,source);
  fs.writeFileSync(path.join(target,'app.js'),'v2');
  assert.notEqual(await reviewFingerprint(target),original);
  assert.equal(await reviewFingerprint(dir),source);
  const current=await reviewFingerprint(target);
  fs.renameSync(target,target+'-moved');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target,'app.js'),'v2');
  assert.notEqual(await reviewFingerprint(target),current);
});

test('oversize index fails explicitly instead of signing a partial review',async()=>{
  const {project,dir,git}=fixture();
  const oid=git('rev-parse','HEAD:pkg/app.js').trim();
  // Populate the temporary index, without creating fifty thousand disk files.
  const input=Array.from({length:50_000},(_,i)=>'100644 '+oid+'\tpkg/staged-'+i+'\n').join('');
  execFileSync('git',['-C',project,'update-index','--index-info'],{input});
  await assert.rejects(reviewFingerprint(dir),/核验上限/);
});

test('review refuses unsafe parent replacements, nested repos, invalid path bytes and aborted scans',async()=>{
  const {root,git,dir}=fixture();
  const sub=path.join(dir,'sub');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub,'tracked'),'x');
  git('add','pkg/sub');
  fs.renameSync(sub,path.join(root,'away'));
  fs.symlinkSync(path.join(root,'away'),sub);
  await assert.rejects(reviewFingerprint(dir),/无法完整核验/);
  fs.unlinkSync(sub);
  fs.renameSync(path.join(root,'away'),sub);
  await assert.rejects(reviewFingerprint(dir,AbortSignal.abort()),{name:'AbortError'});
  const bad=Buffer.concat([Buffer.from(dir+'/'),Buffer.from([0xff])]);
  fs.writeFileSync(bad,'');
  await assert.rejects(reviewFingerprint(dir),/无法完整核验/);
  fs.unlinkSync(bad);
  const inner=path.join(dir,'nested');
  fs.mkdirSync(inner);
  execFileSync('git',['init','-q',inner]);
  fs.writeFileSync(path.join(inner,'only-copy'),'private');
  await assert.rejects(reviewFingerprint(dir),/嵌套仓库/);
});

test('a plain project version detects small changes, ignores symlink targets and never initializes Git',async()=>{
  const root=fs.mkdtempSync(path.join(tmp,'plain-'));
  const target=path.join(root,'sub');
  fs.mkdirSync(target);
  const other=path.join(root,'other');
  fs.writeFileSync(other,'x');
  fs.symlinkSync(other,path.join(target,'link'));
  const before=await reviewFingerprint(target);
  fs.writeFileSync(other,'out-of-scope change');
  assert.equal(await reviewFingerprint(target),before);
  const file=path.join(target,'new.txt');
  fs.writeFileSync(file,'a');
  const changed=await reviewFingerprint(target);
  assert.notEqual(changed,before);
  fs.chmodSync(file,0o700);
  assert.notEqual(await reviewFingerprint(target),changed);
  assert.deepEqual(fs.readdirSync(target).sort(),['link','new.txt']);
});

test('review manifest is bounded and explicitly incomplete for hidden paths, binary changes and partial previews',()=>{
  const entry={kind:'modified',additions:1,deletions:2,patch:'NEVER_INSERT_PATCH'};
  const make=(diffs,extra={})=>reviewManifest({dispatchId:'task-writer',workspaceKind:'worktree',diffs,...extra});
  const text=make([
    {...entry,path:'new.js',kind:'added'},
    {...entry,path:'gone.css',kind:'deleted'},
    {...entry,path:'after.ts',oldPath:'before.ts',kind:'renamed'},
    {...entry,path:'large.bin',copyUnavailable:'binary'},
    {...entry,path:'truncated.txt',truncated:true},
    ...['.env','a/.env.private','production.env','.planning/secret','id_rsa','private.key','/etc/password','../other','\nFAKE','a/../../no'].map(path=>({...entry,path})),
    {...entry,path:'should-not-appear',oldPath:'.env',kind:'renamed'},
  ],{diffWarning:'NEVER_INSERT_ERROR'});
  assert.match(text,/new.js.*added/);
  assert.match(text,/gone.css.*deleted/);
  assert.match(text,/after.ts.*before.ts.*renamed/);
  assert.match(text,/二进制/);
  assert.match(text,/补丁截断/);
  assert.match(text,/未核验/);
  assert.doesNotMatch(text,/NEVER_|\.env|\.planning|id_rsa|private|password|other|FAKE|should-not-appear/);
  const many=make(Array.from({length:2000},(_,i)=>({...entry,path:'文件'.repeat(110)+i})));
  assert.ok(Buffer.byteLength(many)<=8192);
  assert.match(many,/2000/);
  assert.match(many,/遗漏/);
  assert.match(make([]),/不能据此/);
});
