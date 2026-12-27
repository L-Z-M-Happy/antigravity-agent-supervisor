import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { UpdateComponent } from './update-types.js';
import { compareVersions, validVersion } from './update-version.js';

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

// All initial URLs are constructed here, never taken from the panel, release
// notes or the SQLite cache. Only the public release CDN may receive a redirect.
async function read(url: URL, limit: number, signal: AbortSignal, asset = false): Promise<Buffer> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(asset ? 90_000 : 12_000)]);
  for (let hop = 0; hop <= 3; hop++) {
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        (asset ? !DOWNLOAD_HOSTS.has(url.hostname) : url.hostname !== 'api.github.com')) {
      throw new Error('官方发布地址核对失败。');
    }
    // Use a per-request agent, so proxy settings never affect loopback MCP or
    // native executor traffic. Do not forward GitHub or package-manager tokens.
    const res = await new Promise<IncomingMessage>((resolve,reject) => {
      const agent = new https.Agent({keepAlive:false,proxyEnv:process.env} as https.AgentOptions);
      const request = https.get(url, {
        agent, signal:deadline, rejectUnauthorized:true,
        headers:{ 'User-Agent':'antigravity-agent-supervisor', Accept:asset ? 'application/octet-stream' : 'application/vnd.github+json' },
      },resolve);
      request.once('error',reject);
    }).catch(() => { throw new Error('无法连接 GitHub，请检查网络或稍后重试。'); });
    const status = res.statusCode || 0;
    if (asset && [301,302,303,307,308].includes(status)) {
      res.destroy();
      const next = res.headers.location;
      if (!next) break;
      url = new URL(next,url);
      continue;
    }
    if (status !== 200 || Number(res.headers['content-length']) > limit) {
      res.destroy();
      if (status === 403 || status === 429) throw new Error('GitHub 限制了请求，请稍后重试。');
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

export async function latestRelease(component: UpdateComponent, preview: boolean, signal: AbortSignal): Promise<UpdateRelease> {
  const base = 'https://api.github.com/repos/' + repos[component] + '/releases';
  const load = async (suffix:string) => {
    const bytes = await read(new URL(base + suffix), 8 * MiB, signal);
    try { return JSON.parse(bytes.toString('utf8')) as unknown; }
    catch { throw new Error('GitHub 返回的版本信息无效。'); }
  };
  const [stable, recent] = await Promise.all([load('/latest'), preview ? load('?per_page=8') : []]);
  const candidates = [parse(component,stable,false),
    ...(Array.isArray(recent) ? recent.map(r => parse(component,r,true)) : [])]
    .filter((x): x is UpdateRelease => x !== null);
  if (!candidates.length) throw new Error('未找到有效的官方发布版本。');
  return candidates.sort((a,b) => compareVersions(b.version,a.version))[0];
}

export async function downloadSupervisor(release: UpdateRelease, signal: AbortSignal): Promise<Buffer> {
  const asset = release.asset;
  if (!asset || !validVersion(release.version) || release.tag !== 'v' + release.version ||
      !['antigravity-agent-supervisor.tar.gz', 'antigravity-agent-supervisor-v' + release.version + '.tar.gz'].includes(asset.name) ||
      !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 16 * MiB) {
    throw new Error('此版本缺少可核验的官方安装包。');
  }
  const url = new URL('https://github.com/' + repos.supervisor + '/releases/download/' + release.tag + '/' + asset.name);
  const bytes = await read(url, asset.size, signal, true);
  if (bytes.length !== asset.size) throw new Error('监管器下载不完整。');
  return bytes;
}
