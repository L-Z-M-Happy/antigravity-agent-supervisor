import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { UpdateComponent } from './update-types.js';
import { compareVersions, validVersion } from './update-version.js';
import { updateAgent } from './update-proxy.js';

const repos = {
  supervisor: 'L-Z-M-Happy/antigravity-agent-supervisor',
  codex: 'openai/codex',
  opencode: 'anomalyco/opencode',
} as const;

const MiB = 1024 * 1024;
const DOWNLOAD_HOSTS = new Set(['github.com', 'release-assets.githubusercontent.com',
  'objects.githubusercontent.com', 'github-releases.githubusercontent.com']);

export interface UpdateRelease {
  version: string;
  tag: string;
  notes: string;
  asset?: { name: string; size: number; sha256: string };
}

export function releaseUrl(component: UpdateComponent, version: string): string {
  if (!validVersion(version)) throw new Error('版本号无效。');
  const tag = (component === 'codex' ? 'rust-v' : 'v') + version;
  return 'https://github.com/' + repos[component] + '/releases/tag/' + tag;
}

// Quota is shared by all three projects and by windows using the same data
// directory. Never send credentials or retry the API before GitHub permits it.
export class ReleaseLimit extends Error {
  constructor(readonly retryAtMs: number, readonly api: boolean) {
    super(api ? 'GitHub API 暂时限流，请稍后检查。' : '官方版本服务暂时限流，请稍后检查。');
  }
}

export interface CheckOptions {
  current?: string | null;
  installing?: boolean;
  apiResume?: () => number;
  pauseApi?: (until: number) => void;
  onStableTag?: (version: string) => void;
}

function limits(res: IncomingMessage, api: boolean, options: CheckOptions) {
  const status = res.statusCode;
  const headers = res.headers;
  const exhausted = headers['x-ratelimit-remaining'] === '0';
  const retry = headers['retry-after'];
  const limited = status === 429 || (status === 403 && (exhausted || retry !== undefined));
  if (!limited && !exhausted) return;
  const now = Date.now();
  const serverTime = Date.parse(headers.date || '') || now;
  const reset = exhausted ? Number(headers['x-ratelimit-reset']) * 1000 - serverTime : 0;
  const wait = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry || '') - serverTime;
  const ms = Math.max(Number.isFinite(reset) ? reset : 0, Number.isFinite(wait) ? wait : 0);
  const until = now + (ms > 0 ? ms + 1000 : 60_000);
  if (api) options.pauseApi?.(until);
  if (limited) {
    res.destroy();
    throw new ReleaseLimit(until,api);
  }
}

type Source = 'api' | 'registry' | 'latest' | 'asset';
async function request(url: URL, source: Source, signal: AbortSignal, options: CheckOptions) {
  const api = source === 'api';
  const allowed = source === 'asset' ? DOWNLOAD_HOSTS.has(url.hostname) :
    url.hostname === (api ? 'api.github.com' : source === 'registry' ? 'registry.npmjs.org' : 'github.com');
  if (!allowed || url.protocol !== 'https:' || url.username || url.password || url.port) {
    throw new Error('官方发布地址核对失败。');
  }
  const until = api && options.apiResume?.();
  if (until && until > Date.now()) throw new ReleaseLimit(until,true);
  const agent = updateAgent(url,signal);
  const res = await new Promise<IncomingMessage>((resolve,reject) => {
    const req = https.get(url, {
      agent, signal, rejectUnauthorized:true, method:source==='latest' ? 'HEAD' : 'GET',
      headers:{'User-Agent':'antigravity-agent-supervisor',
        Accept:api ? 'application/vnd.github+json' : source === 'registry' ? 'application/json' :
          source === 'latest' ? 'text/html' : 'application/octet-stream'},
    },resolve);
    req.once('error',reject);
  }).catch(() => { throw new Error('无法连接官方版本服务，请检查网络或稍后重试。'); });
  limits(res,api,options);
  return res;
}

async function read(url: URL, limit: number, signal: AbortSignal, source: Exclude<Source,'latest'>,
  options: CheckOptions = {}): Promise<Buffer> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(source==='asset' ? 90_000 : 12_000)]);
  for (let hop = 0; hop <= 3; hop++) {
    const res = await request(url,source,deadline,options);
    const status = res.statusCode || 0;
    if (source==='asset' && [301,302,303,307,308].includes(status)) {
      res.destroy();
      const next = res.headers.location;
      if (!next) break;
      url = new URL(next,url);
      continue;
    }
    if (status !== 200 || Number(res.headers['content-length']) > limit) {
      res.destroy();
      throw new Error(status === 200 ? '官方响应超过大小限制。' : '读取官方发布失败（HTTP ' + status + '）。');
    }
    let size = 0;
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of res) {
        if ((size += chunk.length) > limit) throw new Error('响应过大');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks,size);
    } catch {
      res.destroy();
      throw new Error('下载中断或响应超过大小限制。');
    }
  }
  throw new Error('官方发布地址重定向异常。');
}

function json(bytes: Buffer): unknown {
  try { return JSON.parse(bytes.toString('utf8')); }
  catch { throw new Error('官方版本信息无效。'); }
}

// Read only the redirect target from the documented latest-release page.
// It is a version hint, never a download URL or authority to replace files.
async function stableTag(component: UpdateComponent, signal: AbortSignal): Promise<UpdateRelease> {
  const root = 'https://github.com/' + repos[component] + '/releases/';
  const res = await request(new URL(root+'latest'),'latest',AbortSignal.any([signal,AbortSignal.timeout(8000)]),{});
  res.destroy();
  const location = res.headers.location || '';
  const prefix = component === 'codex' ? 'rust-v' : 'v';
  const version = location.slice((root+'tag/'+prefix).length);
  if (![301,302,303,307,308].includes(res.statusCode || 0) || !validVersion(version) ||
      version.includes('-') || location !== releaseUrl(component,version)) {
    throw new Error('无法核对官方正式版标签。');
  }
  return {tag:prefix+version,version,notes:''};
}

async function registryRelease(component: 'codex'|'opencode', signal: AbortSignal): Promise<UpdateRelease> {
  const name = component==='codex' ? '@openai/codex' : '@opencode/cli';
  const url = new URL('https://registry.npmjs.org/'+name.replace('/','%2f')+'/latest');
  const data = json(await read(url,128*1024,signal,'registry')) as {name?:string;version?:string};
  const version = data?.version;
  if (data?.name !== name || !version || !validVersion(version) || version.includes('-') ||
      (component==='opencode' && !version.startsWith('2.'))) {
    throw new Error('无法核对 npm 官方包名称或版本。');
  }
  return {tag:(component==='codex'?'rust-v':'v')+version,version,notes:''};
}

function parse(component: UpdateComponent, data: unknown, preview: boolean): UpdateRelease | null {
  if (!data || typeof data !== 'object') return null;
  const r = data as Record<string,unknown>;
  const prefix = component === 'codex' ? 'rust-v' : 'v';
  if (r.draft !== false || typeof r.prerelease !== 'boolean' || (!preview && r.prerelease) ||
      typeof r.tag_name !== 'string' || !r.tag_name.startsWith(prefix)) return null;
  const version = r.tag_name.slice(prefix.length);
  if (!validVersion(version) || (!preview && version.includes('-')) || (r.prerelease && !version.includes('-'))) return null;
  const notes = typeof r.body === 'string'
    ? r.body.slice(0, 2200).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,'').trim() : '';
  const release: UpdateRelease = {version, tag:r.tag_name, notes};
  if (component === 'supervisor' && Array.isArray(r.assets)) {
    const names = ['antigravity-agent-supervisor.tar.gz', 'antigravity-agent-supervisor-v' + version + '.tar.gz'];
    for (const name of names) {
      const a = r.assets.find(x => x?.name === name);
      if (a?.state === 'uploaded' && Number.isSafeInteger(a.size) && a.size > 0 && a.size <= 16 * MiB &&
          typeof a.digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(a.digest)) {
        release.asset = {name, size:a.size, sha256:a.digest.slice(7)};
        break;
      }
    }
  }
  return release;
}

export async function latestRelease(component:UpdateComponent, preview:boolean, signal:AbortSignal,
  options:CheckOptions = {}):Promise<UpdateRelease> {
  const base = 'https://api.github.com/repos/' + repos[component] + '/releases';
  const load = async (suffix:string) => json(await read(new URL(base+suffix),8*MiB,signal,'api',options));
  if (preview) {
    const recent = await load('?per_page=8');
    if (!Array.isArray(recent)) throw new Error('预发布版本信息无效。');
    const candidates = recent.map(r => parse(component,r,true)).filter((x):x is UpdateRelease => !!x);
    // A burst of previews can push the last stable release off the first page.
    if (!candidates.some(r => !r.version.includes('-'))) {
      const stable = parse(component,await load('/latest'),false);
      if (stable) candidates.push(stable);
    }
    if (!candidates.length) throw new Error('未找到有效的官方发布版本。');
    return candidates.sort((a,b)=>compareVersions(b.version,a.version))[0];
  }
  if (component !== 'supervisor') {
    const published = await registryRelease(component,signal);
    if (options.installing) {
      // An install needs agreement from both official sources, even when
      // metadata from the public REST API is unavailable.
      const tag = await stableTag(component,signal);
      if (tag.version !== published.version) throw new Error('官方发布与 npm 版本尚未同步，请稍后重试。');
    }
    return published;
  }
  const tag = await stableTag(component,signal);
  // Preserve the independently checked tag even if the digest lookup fails.
  // Only a matching REST response below can provide an installable asset.
  options.onStableTag?.(tag.version);
  if (!options.installing && options.current && compareVersions(tag.version,options.current)<=0) return tag;
  // Self-updates still require a fresh digest from the official release API.
  const release = parse(component,await load('/latest'),false);
  if (!release || release.version!==tag.version) throw new Error('监管器发布版本已变化，请稍后重新检查。');
  return release;
}

export async function downloadSupervisor(release: UpdateRelease, signal: AbortSignal): Promise<Buffer> {
  const asset = release.asset;
  if (!asset || !validVersion(release.version) || release.tag !== 'v' + release.version ||
      !['antigravity-agent-supervisor.tar.gz', 'antigravity-agent-supervisor-v' + release.version + '.tar.gz'].includes(asset.name) ||
      !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 16 * MiB) {
    throw new Error('此版本缺少可核验的官方安装包。');
  }
  const url = new URL('https://github.com/' + repos.supervisor + '/releases/download/' + release.tag + '/' + asset.name);
  const bytes = await read(url, asset.size, signal, 'asset');
  if (bytes.length !== asset.size) throw new Error('监管器下载不完整。');
  return bytes;
}
