import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import tls from 'node:tls';

const [major, minor] = process.versions.node.split('.').map(Number);
const nativeProxy = major > 24 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21);

// Update requests only target HTTPS origins. Match Node's host, port and
// domain exclusions separately for each origin, including asset redirects.
function bypass(url: URL, exclusions: string): boolean {
  const host = url.hostname.toLowerCase();
  return exclusions.toLowerCase().split(',').some(value => {
    const rule = value.trim();
    if (rule === '*' || rule === host || rule === host + ':' + (url.port || '443')) return true;
    if (rule.startsWith('*.')) return host.endsWith(rule.slice(1));
    return rule.startsWith('.') && (host === rule.slice(1) || host.endsWith(rule));
  });
}

// Older Node releases silently ignore proxyEnv. Use the built-in HTTP parser
// to establish a tunnel, then authenticate the destination over its own TLS
// connection. Only the CONNECT request receives proxy credentials.
function tunnelAgent(url: URL, proxy: URL, auth: string, signal?: AbortSignal): https.Agent {
  const agent = new https.Agent({ keepAlive: false });
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const endpoint = url.hostname + ':' + (url.port || '443');
  const transport = proxy.protocol === 'https:' ? https : http;
  agent.createConnection = (options, callback) => {
    if (!callback) throw new Error('代理连接需要异步处理。');
    const connect = transport.request({
      hostname: proxy.hostname.replace(/^\[|\]$/g, ''),
      port: proxy.port || undefined,
      method: 'CONNECT', path: endpoint, agent: false,
      rejectUnauthorized: true,
      signal: signal || AbortSignal.timeout(12_000),
      headers: { Host: endpoint, ...(auth ? { 'Proxy-Authorization': auth } : {}) },
    });
    // The Node agent ignores the socket on error, including an early abort
    // before the proxy request has a socket.
    connect.once('error', error => callback(error, connect.socket!));
    connect.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200 || head.length) {
        socket.destroy();
        callback(new Error('代理未能建立更新连接。'), socket);
        return;
      }
      try {
        const secure = tls.connect({
          socket, host, servername: isIP(host) ? undefined : host,
          ca: options.ca, rejectUnauthorized: true,
        });
        callback(null, secure);
      } catch {
        socket.destroy();
        callback(new Error('无法验证更新连接。'), socket);
      }
    });
    connect.end();
    return undefined;
  };
  return agent;
}

export function updateAgent(url: URL, signal?: AbortSignal): https.Agent {
  const value = process.env.https_proxy || process.env.HTTPS_PROXY;
  const noProxy = process.env.no_proxy || process.env.NO_PROXY || '';
  if (!value) return new https.Agent({ keepAlive: false });
  try {
    if (!/^https?:\/\//i.test(value) || /[\r\n]/.test(value)) throw new Error();
    const proxy = new URL(value);
    if (nativeProxy) {
      const proxyEnv = { https_proxy: proxy.href, no_proxy: noProxy };
      return new https.Agent({ keepAlive: false, proxyEnv } as https.AgentOptions);
    }
    if (bypass(url, noProxy)) return new https.Agent({ keepAlive: false });
    const auth = proxy.username || proxy.password
      ? 'Basic ' + Buffer.from(decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password)).toString('base64')
      : '';
    return tunnelAgent(url, proxy, auth, signal);
  } catch {
    // URL and proxy parsing errors can contain the original credentials.
    throw new Error('更新代理地址无效。请使用 HTTP 或 HTTPS 代理。');
  }
}
