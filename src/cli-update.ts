import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProcessManager } from './process-manager.js';
import { compareVersions, validVersion } from './update-version.js';

type Cli = 'codex' | 'opencode';
const packages = { codex: '@openai/codex', opencode: '@opencode/cli' } as const;
const bins = { codex: 'codex.js', opencode: 'opencode.exe' } as const;
const registry = 'https://registry.npmjs.org/';

export interface CliInstall {
  source: string;
  blocked?: string;
  kind?: 'bun' | 'npm' | 'pnpm' | 'standalone';
  executable?: string;
  command?: string;
  prefix?: string;
  version?: string;
  entry?: string;
  managerId?: string;
}

function blocked(source: string, reason = '无法确认原安装来源，请使用原安装工具手动更新。'): CliInstall {
  return {source, blocked:reason};
}

function owned(file: string, directory = false) {
  const s = fs.lstatSync(file, { throwIfNoEntry:false });
  return !!s && (directory ? s.isDirectory() : s.isFile()) && !(s.mode & 0o002) &&
    (s.uid === 0 || s.uid === process.getuid?.());
}

function identity(file: string): string {
  const stat = fs.statSync(file, {bigint:true});
  return [stat.dev,stat.ino,stat.size,stat.ctimeNs].join('/');
}

function trusted(file: string): boolean {
  if (!owned(file) || fs.realpathSync(file) !== file) return false;
  for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (owned(dir,true)) continue;
    const st = fs.lstatSync(dir);
    if (st.uid !== 0 || !(st.mode & 0o1000)) return false;
  }
  return true;
}

function isBinary(file:string):boolean {
  if (!trusted(file)) return false;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const bytes=Buffer.alloc(4);
    fs.readSync(fd,bytes);
    return process.platform === 'linux' ? bytes.readUInt32BE() === 0x7f454c46 :
      [0xcffaedfe,0xfeedfacf,0xcafebabe,0xcafebabf].includes(bytes.readUInt32BE());
  } finally {
    fs.closeSync(fd);
  }
}

// Resolve only known global roots. A package.json, executable or manager found
// on a project-supplied PATH is not enough to authorize running an installer.
function npmCli(prefix?:string):string|undefined {
  const roots = [prefix, '/usr', '/usr/local', '/opt/homebrew', path.dirname(path.dirname(process.execPath))];
  for (const base of roots) {
    if (!base || !fs.existsSync(path.join(base,'bin/npm'))) continue;
    const script = fs.realpathSync(path.join(base,'bin/npm'));
    if (script !== path.join(base,'lib/node_modules/npm/bin/npm-cli.js') &&
        script !== '/usr/share/nodejs/npm/bin/npm-cli.js' &&
        !/^\/(?:opt\/homebrew|usr\/local)\/Cellar\/node(?:@\d+)?\/[0-9.]+\/lib(?:exec\/lib)?\/node_modules\/npm\/bin\/npm-cli\.js$/.test(script)) continue;
    if (trusted(script)) return script;
  }
}

function versionOf(folder:string, component:Cli):string | undefined {
  const file = path.join(folder,'package.json');
  if (!trusted(file) || fs.statSync(file).size > 128*1024) return;
  const manifest = JSON.parse(fs.readFileSync(file,'utf8'));
  const bin = manifest.bin?.[component];
  if (manifest.name !== packages[component] || !validVersion(manifest.version) ||
      typeof bin !== 'string' || bin.replace(/^\.\//,'') !== 'bin/'+bins[component]) return;
  return manifest.version;
}

function writable(dir:string) {
  try { fs.accessSync(dir,fs.constants.W_OK); return true; }
  catch { return false; }
}

function npmPrefix(file:string,home:string) {
  const prefix = path.dirname(path.dirname(file));
  const fixed = ['/usr','/usr/local','/opt/homebrew',path.join(home,'.npm-global'),path.join(home,'.local')];
  if (fixed.includes(prefix) || /^\.nvm\/versions\/node\/v\d+\.\d+\.\d+$/.test(path.relative(home,prefix))) return prefix;
}

export function detectCliInstall(component: Cli, cliPath: string): CliInstall {
  const unavailable = blocked('未知来源');
  if (!cliPath || !path.isAbsolute(cliPath) || path.normalize(cliPath) !== cliPath ||
      path.basename(cliPath) !== component || !(component === 'codex' || component === 'opencode')) return unavailable;
  if (process.platform !== 'linux' && process.platform !== 'darwin') return blocked('手动安装','当前平台请使用原安装工具更新。');
  try {
    const home = fs.realpathSync(os.homedir());
    const executable = fs.realpathSync(cliPath);
    fs.accessSync(cliPath,fs.constants.X_OK);
    if (!trusted(executable) || fs.realpathSync(path.dirname(cliPath)) !== path.dirname(cliPath)) return unavailable;
    if (component === 'opencode' && cliPath === path.join(home,'.opencode/bin/opencode')) {
      if (cliPath !== executable || !isBinary(executable) || fs.statSync(executable).uid !== process.getuid?.()) return unavailable;
      if (!writable(path.dirname(executable))) return blocked('独立安装','安装目录不可写，请手动更新。');
      const command = npmCli();
      if (!command || !['x64','arm64'].includes(process.arch)) return blocked('独立安装','需要受支持的架构和可信 npm 工具才能安装官方二进制。');
      return {kind:'standalone',source:'独立安装',executable,command,managerId:identity(command)};
    }
    if (/^\/(?:opt\/homebrew|usr\/local|home\/linuxbrew\/\.linuxbrew)\/(?:Caskroom|Cellar)\/(?:codex|opencode)\//.test(executable)) {
      // brew upgrade cannot pin an arbitrary version from the user's confirmation.
      return blocked('Homebrew','Homebrew 由配方决定版本，请在终端使用 brew upgrade '+component+'。');
    }
    if (component === 'opencode' && executable.includes('/node_modules/opencode-ai/')) {
      return blocked('opencode-ai','旧版 opencode-ai 与 OpenCode 2 使用不同的软件包，请手动迁移。');
    }
    const base = path.dirname(path.dirname(executable));
    const name = packages[component];
    const match = (root:string) => executable === path.join(root,name,'bin',bins[component]);
    const bun = path.join(home,'.bun');
    const npm = npmPrefix(cliPath,home);
    let kind: 'bun' | 'npm' | 'pnpm';
    let prefix:string;
    let command:string|undefined;
    let location = base;
    if (cliPath === path.join(bun,'bin',component) && match(path.join(bun,'install/global/node_modules'))) {
      kind='bun';
      prefix=bun;
      const binary=path.join(bun,'bin/bun');
      if (isBinary(binary)) command=binary;
    } else if (npm && cliPath===path.join(npm,'bin',component) && match(path.join(npm,'lib/node_modules'))) {
      kind='npm';
      prefix=npm;
      command=npmCli(npm);
    } else {
      // pnpm 9/10 global v5 layout. A generated POSIX shim is a file, not a symlink.
      const root = path.dirname(cliPath);
      if (![path.join(home,'.local/share/pnpm'),path.join(home,'Library/pnpm')].includes(root)) return unavailable;
      const modules=path.join(root,'global/5/node_modules');
      const entry=path.join(modules,name);
      if (!fs.existsSync(entry)) return blocked('pnpm');
      location=fs.realpathSync(entry);
      if (location !== entry && (!location.startsWith(path.join(modules,'.pnpm')+'/') ||
          !location.endsWith('/node_modules/'+name))) return unavailable;
      const target=path.join(location,'bin',bins[component]);
      if (!trusted(target)) return unavailable;
      if (executable!==target && !(executable===cliPath && fs.statSync(executable).size<16384 &&
          fs.readFileSync(cliPath,'utf8').includes('global/5/node_modules/'+name+'/bin/'+bins[component]))) return unavailable;
      prefix=root;
      kind='pnpm';
      const binary=path.join(root,'pnpm');
      if (isBinary(binary)) command=binary;
      for (const root of ['/usr','/usr/local','/opt/homebrew']) {
        const script=path.join(root,'lib/node_modules/pnpm/bin/pnpm.cjs');
        if (!command && trusted(script)) command=script;
      }
    }
    const source=kind==='bun'?'Bun 全局':kind+' 全局';
    const version=versionOf(location,component);
    if (!version) return blocked(source);
    if (!command || (component==='opencode'&&!npmCli())) return { ...blocked(source), version };
    if (!writable(location) || !writable(path.dirname(cliPath))) {
      return { ...blocked(source,'当前用户无写入权限，请用原安装工具手动更新。'), version };
    }
    return {kind,source,executable,command,prefix,version,entry:path.join(location,'bin',bins[component]),managerId:identity(command)};
  } catch { return unavailable; }
}

function binaryPackage():string {
  const arch = process.arch;
  const platform = process.platform;
  if (!['x64','arm64'].includes(arch) || !['linux','darwin'].includes(platform)) {
    throw new Error('当前系统没有可核对的 OpenCode 平台包。');
  }
  // The baseline x64 build works on older CPUs too. Choose it when AVX2
  // support cannot be established without executing a host utility.
  let baseline = arch === 'x64';
  if (baseline && platform === 'linux') {
    try { baseline = !/\bavx2\b/.test(fs.readFileSync('/proc/cpuinfo','utf8')); }
    catch { /* keep the baseline build */ }
  }
  const musl = platform === 'linux' && !(process.report.getReport() as {header:{glibcVersionRuntime?:string}}).header.glibcVersionRuntime;
  return '@opencode/cli-'+platform+'-'+arch+(baseline?'-baseline':'')+(musl?'-musl':'');
}

function isolatedEnv(dir:string):NodeJS.ProcessEnv {
  const env:NodeJS.ProcessEnv = {
    HOME:dir, TMPDIR:dir, XDG_CONFIG_HOME:dir, XDG_CACHE_HOME:dir, XDG_DATA_HOME:dir, XDG_STATE_HOME:dir,
    PATH:[path.dirname(process.execPath),'/usr/bin','/bin'].join(path.delimiter),
    CI:'1', NO_COLOR:'1', OPENCODE_DISABLE_AUTOUPDATE:'1', OPENCODE_DISABLE_MODELS_FETCH:'1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS:'1', npm_config_ignore_scripts:'true', npm_config_registry:registry,
    npm_config_strict_ssl:'true', npm_config_fetch_retries:'1', npm_config_userconfig:path.join(dir,'user.npmrc'),
    npm_config_globalconfig:path.join(dir,'global.npmrc'),
  };
  // Respect the host network transport. Never forward auth tokens, project
  // configuration, dynamic linker overrides or interpreter startup options.
  for (const key of ['HTTP_PROXY','HTTPS_PROXY','NO_PROXY','http_proxy','https_proxy','no_proxy']) {
    if (process.env[key]) env[key]=process.env[key];
  }
  return env;
}

export function cliVersionBlock(component:Cli, current:string|null, target:string|null):string|undefined {
  if (component==='opencode') {
    if (current && !current.startsWith('2.')) return '当前 OpenCode 版本不支持一键更新，请先按官方说明手动迁移到 2.x。';
    if (target && !target.startsWith('2.')) return '此 OpenCode 版本需要手动迁移，仅支持在 2.x 内更新。';
  }
  if (component==='codex' && target && /-(?:linux|darwin|win32)-(?:arm64|x64)$/.test(target)) {
    return '此 Codex 版本为平台专用包，请通过原安装工具手动更新。';
  }
}

export async function installCliUpdate(opts:{
  component:Cli; cliPath:string; targetVersion:string; manager:ProcessManager; progress:(message:string)=>void;
}):Promise<void> {
  const {component,cliPath,targetVersion,manager,progress}=opts;
  if (!validVersion(targetVersion)) throw new Error('未确认可安装的 CLI 版本。');
  const targetBlock=cliVersionBlock(component,null,targetVersion);
  if (targetBlock) throw new Error(targetBlock);
  const source=detectCliInstall(component,cliPath);
  const {kind,command,prefix,executable}=source;
  if (!kind || !command || !executable || source.blocked) throw new Error(source.blocked || '无法确认安装来源。');
  const previous=identity(executable);
  const installer=identity(command);
  const verifyOrigin = () => {
    const actual=detectCliInstall(component,cliPath);
    if (JSON.stringify(actual)!==JSON.stringify(source) || identity(executable)!==previous ||
        identity(command)!==installer || manager.closing) throw new Error('安装来源或文件已变化，请重新检查。');
  };
  const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'supervisor-cli-update-'));
  try {
    const env=isolatedEnv(dir);
    const run=(file:string,args:string[],timeout=240_000) =>
      manager.execFile(file,args,{cwd:dir, env, timeout,maxBuffer:1024*1024},'update');
    const probe=async (file:string) => {
      const {stdout}=await run(file,['--version'],12_000);
      const version=stdout.trim().replace(component==='codex'?/^codex-cli\s+/:/^opencode\s+v?/,'');
      if (!validVersion(version)) throw new Error('无法核实 CLI 的版本。');
      return version;
    };
    const current=source.version || await probe(executable);
    const currentBlock=cliVersionBlock(component,current,null);
    if (currentBlock) throw new Error(currentBlock);
    if (compareVersions(targetVersion,current)<=0) throw new Error('目标版本没有更新，请重新检查。');
    const common=['--ignore-scripts','--registry='+registry];
    let staged:string|undefined;
    if (component==='opencode') {
      progress('正在下载 OpenCode 官方平台包并验证版本…');
      const npm=npmCli();
      if (!npm) throw new Error('找不到可信 npm。');
      const name=binaryPackage();
      const stage=path.join(dir,'stage');
      // Use npm's integrity-checked platform package, never pipe a remote
      // installer into a shell. No package lifecycle scripts need to run.
      await run(process.execPath,[npm,'install','--prefix',stage,'--no-audit','--no-fund',
        '--no-save','--package-lock=false',...common,name+'@'+targetVersion]);
      const root=path.join(stage,'node_modules',name);
      staged=path.join(root,'bin/opencode');
      const pkg=path.join(root,'package.json');
      if (!trusted(pkg) || fs.statSync(pkg).size>128*1024 || !isBinary(staged)) {
        throw new Error('平台包缺失或格式不正确。');
      }
      const manifest=JSON.parse(fs.readFileSync(pkg,'utf8'));
      if (manifest.name!==name || manifest.version!==targetVersion || await probe(staged)!==targetVersion) {
        throw new Error('OpenCode 平台包与所选版本不一致。');
      }
    }
    verifyOrigin();
    progress(kind==='standalone' ? '正在替换 OpenCode 独立程序…' : '正在通过 '+source.source+' 更新至 '+targetVersion+'…');
    const spec=packages[component]+'@'+targetVersion;
    if (kind==='bun') {
      env.BUN_INSTALL=prefix!;
      await run(command,['add','--global','--exact','--no-progress','--no-env-file',...common,spec]);
    } else if (kind==='npm') {
      await run(process.execPath,[command,'install','--global','--prefix',prefix!,'--no-fund','--no-audit',...common,spec]);
    } else if (kind==='pnpm') {
      env.PNPM_HOME=prefix!;
      const args=['add','--global','--save-exact','--global-dir',path.join(prefix!,'global'),
        '--global-bin-dir',prefix!,...common,spec];
      if (command.endsWith('.cjs')) await run(process.execPath,[command,...args]);
      else await run(command,args);
    }
    if (staged) {
      // @opencode/cli normally copies this file in postinstall. Reproduce only
      // the verified file copy and publish it in a single same-directory rename.
      const after=detectCliInstall(component,cliPath);
      if (after.kind!==kind || after.prefix!==prefix || after.blocked ||
          (kind!=='standalone'&&after.version!==targetVersion)) throw new Error('未能确认新版本的安装位置。');
      const destination=after.entry || after.executable!;
      const expected=identity(destination);
      const tmp=fs.mkdtempSync(path.join(path.dirname(destination),'.supervisor-update-'));
      try {
        const pending=path.join(tmp,'opencode');
        await fs.promises.copyFile(staged,pending,fs.constants.COPYFILE_EXCL);
        fs.chmodSync(pending,0o755);
        if (kind==='standalone') verifyOrigin();
        if (!trusted(destination) || identity(destination)!==expected || manager.closing) throw new Error('安装目标已变化。');
        fs.renameSync(pending,destination);
      } finally {
        fs.rmSync(tmp,{recursive:true,force:true});
      }
    }
    const result=detectCliInstall(component,cliPath);
    if (result.kind!==kind || !result.executable || result.prefix!==prefix ||
        (kind!=='standalone'&&result.version!==targetVersion) || await probe(cliPath)!==targetVersion) {
      throw new Error('安装后的 CLI 版本与目标不符，请重新检查。');
    }
  } finally {
    await fs.promises.rm(dir,{recursive:true,force:true,maxRetries:2,retryDelay:100});
  }
}
