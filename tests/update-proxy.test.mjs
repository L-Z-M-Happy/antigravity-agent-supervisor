import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';

const temp = mkdtempSync(join(tmpdir(), 'update-proxy-'));
after(() => rmSync(temp, { recursive: true, force: true }));
const cert = join(temp, 'cert.pem');
const key = join(temp, 'key.pem');
execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
  '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost',
  '-addext', 'subjectAltName=DNS:localhost,DNS:download.example.test'], { stdio: 'ignore' });
const ca = readFileSync(cert);

async function load(name, define = {}) {
  const outfile = join(temp, name + '.mjs');
  buildSync({ entryPoints: [fileURLToPath(new URL('../src/update-proxy.ts', import.meta.url))],
    bundle: true, platform: 'node', format: 'esm', target: 'node22', define, outfile });
  return (await import(pathToFileURL(outfile))).updateAgent;
}
const current = await load('current');
const legacy = await load('legacy', { 'process.versions.node': '"22.13.0"' });

function resetProxy(t) {
  const keys = ['https_proxy','HTTPS_PROXY','no_proxy','NO_PROXY'];
  for (const k of keys) {
    const saved = process.env[k];
    delete process.env[k];
    if (saved !== undefined) t.after(() => { process.env[k] = saved; });
    t.after(() => { if (saved === undefined) delete process.env[k]; });
  }
}

async function listen(t, server) {
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    for (const socket of sockets) socket.destroy();
  });
  return server.address().port;
}

async function fixture(t) {
  resetProxy(t);
  const seen = [];
  const upstream = https.createServer({ key: readFileSync(key), cert: ca }, (req, res) => {
    seen.push({ path: req.url, auth: req.headers['proxy-authorization'] });
    res.end('ok');
  });
  const port = await listen(t, upstream);
  const tunnels = [];
  const proxy = http.createServer();
  proxy.on('connect', (req, client) => {
    tunnels.push({ host: req.url, auth: req.headers['proxy-authorization'] });
    const remote = net.connect(port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      remote.pipe(client).pipe(remote);
    });
    remote.on('error', () => client.destroy());
    client.on('error', () => remote.destroy());
  });
  const proxyPort = await listen(t, proxy);
  const url = new URL('https://localhost:' + port + '/latest');
  return { url, seen, tunnels, port, proxyPort };
}

function get(agentFor, url, trust = ca, signal = AbortSignal.timeout(5000)) {
  const agent = agentFor(url, signal);
  return new Promise((resolve, reject) => {
    const req = https.get(url, { agent, signal, ca: trust, family: 4, rejectUnauthorized: true,
      lookup: (_host, _options, done) => done(null, '127.0.0.1', 4) }, res => {
      res.resume();
      res.once('end', () => resolve(res.statusCode));
    });
    req.once('error', reject);
  }).finally(() => agent.destroy());
}

for (const [name, agent] of [['runtime', current], ['legacy', legacy]]) {
  test(name + ' HTTPS updates tunnel through a local proxy and keep authentication off the origin', async t => {
    const { url, seen, tunnels, port, proxyPort } = await fixture(t);
    process.env.HTTPS_PROXY = 'http://127.0.0.1:1';
    process.env.https_proxy = 'http://test:p%40ss@127.0.0.1:' + proxyPort;
    process.env.NO_PROXY = '*';
    process.env.no_proxy = 'localhost:1';
    assert.equal(await get(agent, url), 200);
    assert.deepEqual(tunnels, [{ host: 'localhost:' + port, auth: 'Basic ' + Buffer.from('test:p@ss').toString('base64') }]);
    assert.deepEqual(seen, [{ path: '/latest', auth: undefined }]);
    await assert.rejects(get(agent, url, []), /certificate/i);
    assert.equal(tunnels.length, 2);
    assert.equal(seen.length, 1);
  });

  test(name + ' NO_PROXY is evaluated again for each host, port and redirect', async t => {
    const { url, port, proxyPort, tunnels } = await fixture(t);
    process.env.HTTPS_PROXY = 'http://127.0.0.1:' + proxyPort;
    process.env.NO_PROXY = 'example.test, LOCALHOST:' + port;
    assert.equal(await get(agent, url), 200);
    assert.equal(tunnels.length, 0);
    const asset = new URL('https://download.example.test:' + port + '/asset');
    assert.equal(await get(agent, asset), 200);
    assert.deepEqual(tunnels.map(t => t.host), [asset.host]);
    for (const entry of ['.example.test', '*.example.test', '*']) {
      process.env.NO_PROXY = entry;
      assert.equal(await get(agent, asset), 200);
    }
    assert.equal(tunnels.length, 1);
  });

  test(name + ' invalid proxy settings cannot silently fall back to direct or expose credentials', t => {
    resetProxy(t);
    for (const invalid of ['socks5://name:private@localhost', 'http://private@', 'http://private\n@localhost']) {
      process.env.HTTPS_PROXY = invalid;
      assert.throws(() => agent(new URL('https://localhost/')), error =>
        /代理地址/.test(error.message) && !String(error).includes('private'));
    }
  });
}

test('legacy proxy checks TLS on a secure proxy before sending CONNECT', async t => {
  resetProxy(t);
  let count = 0;
  const proxy = https.createServer({ key: readFileSync(key), cert: ca });
  proxy.on('connect', (_req, socket) => { count++; socket.destroy(); });
  const port = await listen(t, proxy);
  process.env.HTTPS_PROXY = 'https://127.0.0.1:' + port;
  await assert.rejects(get(legacy, new URL('https://localhost/')), /certificate/i);
  assert.equal(count, 0);
});

test('legacy CONNECT stops waiting when the update is cancelled', async t => {
  resetProxy(t);
  const proxy = http.createServer();
  const port = await listen(t, proxy);
  process.env.HTTPS_PROXY = 'http://127.0.0.1:' + port;
  const controller = new AbortController();
  proxy.on('connect', () => controller.abort());
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
  await assert.rejects(get(legacy, new URL('https://localhost/'), ca, signal), { name: 'AbortError' });
  assert.ok(controller.signal.aborted);
});
