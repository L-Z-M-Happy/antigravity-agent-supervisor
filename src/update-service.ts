import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { version as VERSION } from '../package.json';
import type { SupervisorCoordinator } from './coordinator.js';
import type { UpdateComponent, UpdateItem, UpdateJob, UpdateSnapshot } from './update-types.js';
import type { Executor } from './types.js';
import { ProcessManager } from './process-manager.js';
import { CodexBridge } from './codex-bridge.js';
import { OpenCodeBridge } from './opencode-bridge.js';
import { birth } from './ownership.js';
import { compareVersions, validVersion } from './update-version.js';
import { latestRelease, downloadSupervisor, releaseUrl, ReleaseLimit, type UpdateRelease } from './update-releases.js';
import { cliVersionBlock, detectCliInstall, installCliUpdate } from './cli-update.js';
import { installSelfUpdate, selfUpdateBlock, SelfUpdateError } from './self-update.js';
import { resolveExecutable } from './workspace.js';

const ORDER: UpdateComponent[] = ['codex','opencode','supervisor'];
const TTL = 30 * 60_000;
const RETRY = 2 * 60_000;
const MANUAL_INTERVAL = 15_000;
type Settings = Pick<UpdateSnapshot,'autoCheck'|'prerelease'>;
type Catalog = Partial<Record<UpdateComponent,{
  checkedMs?:number; attemptedMs?:number; release?:UpdateRelease; error?:string; retryAtMs?:number;
  manualVersion?:string;
}>>;
type Local = { current:string|null; source:string; blocked?:string; file?:string; identity:string };
type Locations = Record<UpdateComponent,Local>;
type Outcome = { at:number; progress:UpdateJob['progress'] };
export type UpdateRequest = {
  action:'status'|'check'|'settings'|'install';
  auto_check?:boolean;
  prerelease?:boolean;
  confirmation?:string;
  components?:UpdateComponent[];
};

function describe(error:unknown): string {
  // Constructed locally with a user-relative backup location, never raw I/O text.
  if (error instanceof SelfUpdateError) return error.message;
  // Installer stdout, request URLs, paths and environment details never go to the panel.
  const text = error instanceof Error ? error.message : '';
  return /^[\u3400-\u9fffA-Za-z0-9，。、（）… ·！：.\-]{1,220}$/.test(text) &&
    /[\u3400-\u9fff]/.test(text) ? text : '操作失败，请检查网络、权限和安装来源后重试。';
}

function localCli(component:Executor): Local {
  const file = resolveExecutable(component,process.env['AGENT_SUPERVISOR_' + component.toUpperCase() + '_PATH'],
    component === 'opencode' ? [path.join(os.homedir(),'.opencode','bin','opencode')] : []);
  if (!file) return {current:null,source:'未安装',blocked:'未找到可执行文件。',identity:''};
  const install = detectCliInstall(component,file);
  const {source,blocked} = install;
  try {
    const st = fs.statSync(file,{bigint:true});
    const identity = JSON.stringify([file,install, String(st.dev),String(st.ino),String(st.ctimeNs),String(st.size)]);
    return {file,source,identity,current:install.version || null, blocked: blocked ||
      (!install.kind ? '无法确认安装来源，请手动更新。' : undefined)};
  } catch {
    return {current:null,source,blocked:'安装位置发生变化，请重新检查。',identity:''};
  }
}

function probeContext(dir:string) {
  return {cwd:dir,env:{ HOME:dir, USERPROFILE:dir, TMPDIR:dir, CODEX_HOME:dir,
    XDG_DATA_HOME:dir, XDG_CONFIG_HOME:dir, XDG_CACHE_HOME:dir, XDG_STATE_HOME:dir,
    PATH:[path.dirname(process.execPath),'/usr/bin','/bin'].join(path.delimiter),
    OPENCODE_DISABLE_AUTOUPDATE:'1', OPENCODE_DISABLE_MODELS_FETCH:'1', OPENCODE_DISABLE_DEFAULT_PLUGINS:'1',
    HTTPS_PROXY:'http://127.0.0.1:1',HTTP_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1,localhost' }};
}

function parseVersion(component:Executor, raw:string):string|null {
  const version = raw.trim().replace(component==='codex' ? /^codex-cli\s+/ : /^opencode\s+v?/,'');
  return validVersion(version) ? version : null;
}

async function probeVersion(component:Executor, file:string, manager:ProcessManager):Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'agent-supervisor-version-'));
  try {
    const {stdout} = await manager.execFile(file,['--version'],{
      ...probeContext(dir), timeout:8000,maxBuffer:16*1024,
    },'version');
    const version = parseVersion(component,stdout);
    if (!version) throw new Error('无法核实已安装版本。');
    return version;
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
}

export class UpdateService {
  private readonly store;
  private readonly abort = new AbortController();
  private readonly key = crypto.randomBytes(32);
  private nonce = crypto.randomUUID();
  private task?:Promise<void>;
  private localRead?:Promise<void>;
  private readonly current = new Map<Executor,{identity:string;version:string|null}>();
  private readonly managers = new Set<ProcessManager>();

  constructor(private readonly coordinator:SupervisorCoordinator, private readonly root:string) {
    this.store = coordinator.store;
  }

  private settings(): Settings {
    const saved = this.store.getKV<Settings>('updates.settings')?.value;
    return {autoCheck:saved?.autoCheck !== false,prerelease:saved?.prerelease === true};
  }

  private catalogKey(preview:boolean) { return 'updates.' + (preview ? 'preview' : 'stable'); }

  // Shared startup cache, but neither an executable path nor an install command
  // comes from it. A user-confirmed operation always re-fetches the release.
  start(): void {
    if (this.abort.signal.aborted) return;
    try {
      if (this.settings().autoCheck) this.check(false);
      else this.clearStartupRetry();
    } catch (err) {
      const code = Number((err as {errcode?:number}).errcode) & 255;
      if (code === 5 || code === 6) this.retryStartup();
    }
  }

  private reserve(kind:UpdateJob['kind'],components:UpdateComponent[]):UpdateJob {
    if (this.store.updateJob() || this.task) throw new Error('另一个窗口正在检查或更新，请稍后重试。');
    const job:UpdateJob = { id:crypto.randomUUID(),owner:process.pid,birth,kind,components,progress:{} };
    if (kind === 'install') for (const id of components) job.progress[id] = {phase:'queued'};
    this.store.setKV('updates.job',job);
    if (kind === 'install') this.store.setKV('updates.outcome',null);
    return job;
  }

  private pendingApiResume = 0;
  private startupRetry?: NodeJS.Timeout;
  private startupAttempts = 0;

  private retryStartup(): void {
    if (this.startupRetry || this.abort.signal.aborted || this.startupAttempts >= 9) return;
    const ms = Math.min(3000,150 * 2 ** this.startupAttempts++);
    this.startupRetry = setTimeout(() => {
      this.startupRetry = undefined;
      this.start(); // Re-read preferences and the shared cache after the lock.
    },ms).unref();
  }

  private clearStartupRetry(): void {
    clearTimeout(this.startupRetry);
    this.startupRetry = undefined;
    this.startupAttempts = 0;
  }

  // Do network and installation work once. Retry only the final SQLite
  // transaction, keeping other panels fenced until it can publish the result.
  private launch(job:UpdateJob, perform:()=>Promise<void | (()=>void)>):void {
    let publish: void | (() => void);
    const work = Promise.resolve().then(perform).then(result => { publish = result; }).catch(err => {
      for (const id of job.components) {
        if (job.progress[id]?.phase !== 'success') job.progress[id] = {phase:'failed', message:describe(err)};
      }
    }).finally(async () => {
      const commit = () => {
        if (this.store.updateJob()?.id !== job.id) return;
        publish?.();
        if (this.pendingApiResume > Date.now()) {
          const saved = this.store.getKV<number>('updates.apiResume')?.value || 0;
          this.store.setKV('updates.apiResume',Math.max(saved,this.pendingApiResume));
        }
        if (job.kind === 'install') this.store.setKV('updates.outcome',{at:Date.now(),progress:job.progress});
        this.store.setKV('updates.job',null);
      };
      let wait = 100;
      while (!this.abort.signal.aborted) {
        if (this.store.tryWrite(commit)) return;
        await delay(wait,undefined,{signal:this.abort.signal}).catch(()=>{});
        wait = Math.min(wait*2,3000);
      }
      this.store.withWriteLock(commit);
    }).catch(() => {
      console.error('[agent-supervisor] 组件更新状态写入失败');
    }).finally(() => { this.pendingApiResume = 0; this.task = undefined; });
    this.task = work;
  }

  private apiResume():number {
    const until = this.store.getKV<number>('updates.apiResume')?.value;
    return Math.max(this.pendingApiResume > Date.now() ? this.pendingApiResume : 0,
      typeof until==='number' && until>Date.now() ? until : 0);
  }

  private sourceOptions(current:string|null, installing=false) {
    return {
      current, installing,
      apiResume:()=>this.apiResume(),
      pauseApi:(until:number)=>{
        // The job itself excludes checks in other windows until this is saved.
        this.pendingApiResume = Math.max(this.pendingApiResume,until);
      },
    };
  }

  private manualResume(preview:boolean):number {
    const until = this.store.getKV<number>('updates.manualResume')?.value || 0;
    return Math.max(until>Date.now() ? until : 0,preview ? this.apiResume() : 0);
  }

  private check(force:boolean): boolean {
    const preview = this.settings().prerelease;
    const key = this.catalogKey(preview);
    let job:UpdateJob|undefined;
    const reserve = () => {
      const other = this.store.updateJob();
      if (other?.kind==='check' || (!force && other)) return;
      if (force && this.manualResume(preview)) return;
      const catalog = this.store.getKV<Catalog>(key)?.value || {};
      const now = Date.now();
      const components = ORDER.filter(id => {
        const prev = catalog[id];
        if (prev?.retryAtMs) return now>=prev.retryAtMs;
        // v1.2.0 discarded a good release on errors. Recheck those rows once
        // using the new independent stable channels, even on an immediate upgrade.
        if (prev?.error && !prev.attemptedMs) return true;
        const age = now - (prev?.attemptedMs || prev?.checkedMs || 0);
        return force || !prev || age < 0 || age >= (prev.error ? RETRY : TTL);
      });
      if (!components.length) return;
      job = this.reserve('check',components);
      if (force) this.store.setKV('updates.manualResume',now+MANUAL_INTERVAL);
    };
    if (force) this.store.withWriteLock(reserve);
    else if (!this.store.tryWrite(reserve)) {
      this.retryStartup();
      return false;
    }
    this.clearStartupRetry();
    if (!job) return false;
    const running = job;
    this.launch(running,async () => {
      const catalog = this.store.getKV<Catalog>(key)?.value || {};
      const changes:Catalog = {};
      const checkOne = async (id:UpdateComponent) => {
        const last = catalog[id];
        let stableTag:string|undefined;
        try {
          const release = await latestRelease(id,preview,this.abort.signal,{
            ...this.sourceOptions(id==='supervisor' ? VERSION : null),
            onStableTag:version=>{stableTag=version;},
          });
          if (!release.notes && last?.release?.version===release.version) release.notes=last.release.notes;
          changes[id] = {release,checkedMs:Date.now()};
        } catch (err) {
          // Keep the last verified metadata for display only. The stale row
          // cannot generate an update confirmation or authorize installation.
          changes[id] = {
            release:last?.release,checkedMs:last?.release ? last.checkedMs : undefined,attemptedMs:Date.now(),
            manualVersion:stableTag,
            ...(err instanceof ReleaseLimit ? {retryAtMs:err.retryAtMs} : {error:describe(err)}),
          };
        }
      };
      // Preview queries share one API quota. Observe a rate-limit response
      // before attempting the next component, including in other windows.
      if (preview) {
        for (const id of running.components) await checkOne(id);
      } else await Promise.all(running.components.map(checkOne));
      return () => {
        this.store.setKV(key,{...catalog,...changes});
        const prior = this.store.getKV<Outcome>('updates.outcome')?.value;
        if (!prior) return;
        for (const id of running.components) {
          if (changes[id]?.release && !changes[id]?.attemptedMs) delete prior.progress[id];
        }
        this.store.setKV('updates.outcome',Object.keys(prior.progress).length ? prior : null);
      };
    });
    return true;
  }

  private local():Locations {
    const cli = (id:Executor) => {
      const result = localCli(id);
      const cached = this.current.get(id);
      if (cached?.identity === result.identity) result.current = cached.version;
      if (result.blocked && result.file && !result.current) {
        result.current = parseVersion(id,this.coordinator[id].knownCliVersion(result.file) || '');
      }
      return result;
    };
    return {
      supervisor:{current:VERSION,source:'GitHub Release',identity:this.root,
        blocked:selfUpdateBlock(this.root,this.store.dataDir,VERSION)},
      codex:cli('codex'),opencode:cli('opencode'),
    };
  }

  private async withManager<T>(manager:ProcessManager, run:()=>Promise<T>):Promise<T> {
    this.abort.signal.throwIfAborted();
    this.managers.add(manager);
    this.coordinator.updateManagers.push(manager);
    manager.onSpawn = (pid,kind) => this.store.ownership.register(manager.role,pid,kind);
    try { return await run(); }
    finally {
      await manager.shutdownAndWait(800);
      this.managers.delete(manager);
      const list = this.coordinator.updateManagers;
      const i = list.indexOf(manager);
      if (i >= 0) list.splice(i,1);
    }
  }

  private async readLocal(force:boolean):Promise<void> {
    if (this.localRead) return this.localRead;
    const job = Promise.all((['codex','opencode'] as const).map(async id => {
      const local = localCli(id);
      if (local.blocked || !local.file || this.store.isUpdating(id)) return;
      if (!force && (local.current || this.current.get(id)?.identity === local.identity)) return;
      const manager = new ProcessManager(id);
      const version = await this.withManager(manager,()=>probeVersion(id,local.file!,manager)).catch(()=>null);
      if (!this.abort.signal.aborted) this.current.set(id,{identity:local.identity, version});
    })).then(()=>{});
    this.localRead = job;
    try { await job; } finally { this.localRead = undefined; }
  }

  private blocked(id:UpdateComponent):string|undefined {
    if (id !== 'codex') {
      const daemon = this.coordinator.opencode.getResourceState();
      if (daemon.busy || daemon.starting) return 'OpenCode 正在处理请求，请稍后重试。';
    }
    return this.store.updateBlock(id);
  }

  private snapshot(local=this.local()):UpdateSnapshot {
    const settings = this.settings();
    const job = this.store.updateJob();
    const outcome = this.store.getKV<Outcome>('updates.outcome')?.value;
    const progress = job?.progress || (outcome && Date.now()-outcome.at < TTL ? outcome.progress : {});
    const catalog = this.store.getKV<Catalog>(this.catalogKey(settings.prerelease))?.value || {};
    const apiResume = this.apiResume();
    const items:UpdateItem[] = ORDER.map(component => {
      const {current,source,blocked} = local[component];
      const row = catalog[component];
      const release = row?.release;
      const latest = release && validVersion(release.version) ? release.version : null;
      const newer = !!(latest && current && validVersion(current) && compareVersions(latest,current)>0);
      // Only preview and supervisor upgrades require the GitHub REST API.
      const needsApi = settings.prerelease || (component === 'supervisor' && newer);
      const retryAtMs = Math.max(row?.retryAtMs || 0, needsApi ? apiResume : 0) || undefined;
      const previous=progress[component];
      const installed = previous?.phase === 'success' && component === 'supervisor' &&
        !!latest && previous.installedVersion === latest;
      const stale = !installed && !!(retryAtMs || row?.error);
      const manualReason=component!=='supervisor' && cliVersionBlock(component,current,latest);
      const available = !stale && newer && !manualReason && previous?.phase!=='success';
      const item:UpdateItem = {component,current,source,latest,available,
        checkedMs:latest ? row?.checkedMs : undefined, stale:stale || undefined,retryAtMs:installed ? undefined : retryAtMs,
        notes:release?.notes,releaseUrl:latest ? releaseUrl(component,latest) : undefined,
        error:row?.error,...(stale && previous?.phase==='success' ? {message:'上次更新已完成。'} : previous)};
      if (manualReason) {
        item.manualOnly=true;
        item.blocked=manualReason;
      } else if ((!current || available) && item.phase!=='queued' && item.phase!=='installing') item.blocked = blocked || (!current ? '本机版本未确认，请重新检查。' :
        component === 'supervisor' && !release?.asset ? '该版本没有附带可核验的安装包。' :
        !job && available ? this.blocked(component) : undefined);
      if (!installed && component==='supervisor' && current && (stale || (newer && !release?.asset))) {
        // A tag is a link for the user, never a substitute for a verified catalog
        // entry. In particular, never combine a new tag with an older digest.
        const hint = row?.manualVersion ?? (retryAtMs || !release?.asset ? latest : null);
        if (hint && validVersion(hint) && !hint.includes('-') && compareVersions(hint,current)>0) {
          item.manualVersion=hint;
          item.releaseUrl=releaseUrl(component,hint);
          item.notes=undefined;
          item.available=false;
        }
      }
      return item;
    });
    // Bound to the running server, this set of installations and this catalog.
    // Keep the panel polling while a deferred startup check waits for
    // another writer. No install confirmation should use the old result.
    const deferred = !!this.startupRetry && settings.autoCheck && !job;
    const confirmation = !job && !deferred && items.some(i => i.available && !i.blocked && !i.error && !i.phase)
      ? crypto.createHmac('sha256',this.key).update(JSON.stringify([this.nonce,settings,local,catalog])).digest('hex') : undefined;
    const next = items.every(i=>i.retryAtMs) ? Math.min(...items.map(i=>i.retryAtMs!)) : 0;
    return {...settings,items,checking:deferred || job?.kind==='check',installing:job?.kind==='install',confirmation,
      githubRetryAtMs:this.apiResume() || undefined,
      retryAtMs:Math.max(this.manualResume(settings.prerelease), next>Date.now()?next:0) || undefined};
  }

  async handle(input:UpdateRequest):Promise<UpdateSnapshot> {
    if (this.abort.signal.aborted) throw new Error('监管器正在退出。');
    let forceProbe=false;
    if (input.action==='settings') {
      const changed = this.store.withWriteLock(() => {
        if (this.store.updateJob()) throw new Error('检查或更新完成后才能修改选项。');
        const saved = this.settings();
        const next = {autoCheck:input.auto_check ?? saved.autoCheck,prerelease:input.prerelease ?? saved.prerelease};
        this.store.setKV('updates.settings',next);
        if (saved.prerelease!==next.prerelease) this.store.setKV('updates.outcome',null);
        return saved.prerelease!==next.prerelease || (!saved.autoCheck && next.autoCheck);
      });
      if (changed) this.check(false);
    } else if (input.action==='check') forceProbe=this.check(true);
    if (input.action==='install') this.install(input);
    else await this.readLocal(forceProbe);
    return this.snapshot();
  }

  private install(input:UpdateRequest):void {
    const requested = input.components || [];
    const components = ORDER.filter(c => requested.includes(c));
    if (!components.length || components.length !== requested.length || !input.confirmation) {
      throw new Error('请在面板中选择并确认要更新的组件。');
    }
    const {local,job,preview,items,expectedDigest} = this.store.withWriteLock(() => {
      const local = this.local();
      const state = this.snapshot(local);
      if (!state.confirmation || state.confirmation !== input.confirmation) throw new Error('版本或使用状态已变化，请重新检查后确认。');
      for (const id of components) {
        const item = state.items.find(i=>i.component===id)!;
        if (item.blocked || !item.available || item.error || item.phase) throw new Error(item.blocked || '当前不能安装所选版本。');
      }
      const expectedDigest = this.store.getKV<Catalog>(this.catalogKey(state.prerelease))?.value?.supervisor?.release?.asset?.sha256;
      return {local,job:this.reserve('install',components),preview:state.prerelease,items:state.items,expectedDigest};
    });
    this.nonce = crypto.randomUUID();
    this.launch(job, async () => {
      const limited = new Map<UpdateComponent,number>();
      let stableTag:string|undefined;
      for (const id of components) {
        const progress = (message:string) => {
          this.abort.signal.throwIfAborted();
          if (job.id !== this.store.updateJob()?.id) throw new Error('更新已中断。');
          if (id === 'supervisor') {
            const reason = this.blocked(id);
            if (reason) throw new Error(reason);
          }
          job.progress[id]={phase:'installing',message};
          this.store.setKV('updates.job',job);
        };
        try {
          progress('正在重新核对官方版本…');
          const item = items.find(i=>i.component===id)!;
          const fresh = await latestRelease(id,preview,this.abort.signal,{
            ...this.sourceOptions(item.current,true),
            onStableTag:version=>{stableTag=version;},
          });
          if (fresh.version!==item.latest || !item.current || compareVersions(fresh.version,item.current)<=0) {
            throw new Error('官方版本已变化，请重新检查并确认。');
          }
          if (id !== 'codex' && this.coordinator.opencode.isServerAlive()) {
            progress('正在释放空闲的 OpenCode 服务…');
            if (!await this.coordinator.opencode.releaseIdle()) throw new Error('OpenCode 正在使用中，未执行更新。');
          }
          const reason = this.blocked(id);
          if (reason) throw new Error(reason);
          if (id==='supervisor') {
            if (!fresh.asset || fresh.asset.sha256!==expectedDigest) throw new Error('安装包已更改，请重新检查。');
            progress('正在下载官方安装包…');
            const archive = await downloadSupervisor(fresh,this.abort.signal);
            const warning=await installSelfUpdate({root:this.root,dataDir:this.store.dataDir,currentVersion:VERSION,
              targetVersion:fresh.version,archive,sha256:fresh.asset.sha256,progress});
            job.progress[id]={phase:'success',installedVersion:fresh.version,message:`已成功更新至 v${fresh.version}。请重新打开面板，若仍显示旧版本，请在插件管理中重载监管器和通知 Sidecar。`+(warning || '')};
          } else {
            await this.upgradeCli(id,local[id],fresh.version,progress);
            job.progress[id]={phase:'success',message:'版本和原生接口已验证。'};
          }
        } catch (err) {
          if (err instanceof ReleaseLimit) limited.set(id,err.retryAtMs);
          job.progress[id] = {phase:'failed',message:describe(err),recovery:err instanceof SelfUpdateError};
        }
        if (this.abort.signal.aborted) break;
        this.store.tryWrite(() => {
          if (job.id === this.store.updateJob()?.id) this.store.setKV('updates.job',job);
        });
      }
      return () => {
        // A channel switch or another component's progress can clear the
        // transient outcome. The failed target itself must stay unverified
        // in its own catalog until a successful, fresh check.
        const failed = components.filter(id => job.progress[id]?.phase === 'failed');
        if (!failed.length) return;
        const key = this.catalogKey(preview);
        const catalog = this.store.getKV<Catalog>(key)?.value || {};
        for (const id of failed) {
          const retryAtMs = limited.get(id);
          catalog[id] = {...catalog[id],attemptedMs:Date.now(),retryAtMs,
            manualVersion:id==='supervisor' && retryAtMs ? stableTag : undefined,
            error:retryAtMs ? undefined : job.progress[id]?.message || '更新未完成，请重新检查。'};
        }
        this.store.setKV(key,catalog);
      };
    });
  }

  private async upgradeCli(component:Executor, local:Local, targetVersion:string, progress:(m:string)=>void):Promise<void> {
    const cliPath = local.file!;
    const manager = new ProcessManager(component);
    try {
      await this.withManager(manager,async () => {
        const current = localCli(component);
        if (current.blocked || current.identity !== local.identity ||
            await probeVersion(component,cliPath,manager) !== local.current) throw new Error('本机版本或安装位置已变化，请重新检查。');
        await installCliUpdate({component,cliPath,targetVersion,manager,progress});
      });
      const after = localCli(component);
      if (after.file !== cliPath || after.blocked) throw new Error('更新后无法确认安装位置。');
      this.current.set(component,{identity:after.identity,version:targetVersion});
      progress('安装已完成，正在验证原生接口…');
      const bridge = component==='codex' ? new CodexBridge() : new OpenCodeBridge();
      const workspace = fs.mkdtempSync(path.join(os.tmpdir(),'agent-supervisor-protocol-'));
      bridge.processes.isolatedChild = probeContext(workspace);
      try {
        await this.withManager(bridge.processes,async () => {
          try { await bridge.verifyUpdate(cliPath,targetVersion); }
          finally { await bridge.shutdownAndWait(); }
        });
      } catch { throw new Error('已更新文件，但原生接口验证失败，请检查兼容性。'); }
      finally { await fs.promises.rm(workspace,{recursive:true,force:true,maxRetries:2,retryDelay:100}); }
    } finally {
      // A package manager can exit nonzero after changing files. Invalidate
      // stale capabilities in every window even in this partial-failure case.
      try { fs.rmSync(path.join(this.store.dataDir,component+'-inspect-cache.json'),{force:true}); } catch { /* optional cache */ }
      this.store.setKV('updates.revision.'+component,crypto.randomUUID());
      this.coordinator.syncCliUpdates();
    }
  }

  async close():Promise<void> {
    this.clearStartupRetry();
    this.abort.abort();
    await Promise.allSettled([...this.managers].map(m=>m.shutdownAndWait(800)));
    await Promise.allSettled([this.task,this.localRead]);
  }
}
