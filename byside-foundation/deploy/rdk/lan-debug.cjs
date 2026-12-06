'use strict';

const http = require('node:http');
const net = require('node:net');

const port = 4173;
const lanAddress = process.env.BYSIDE_LAN_ADDRESS;
const [network, prefix] = (process.env.BYSIDE_DEBUG_SUBNET || '').split('/');
if (!net.isIPv4(lanAddress) || !net.isIPv4(network) || !/^\d{1,2}$/.test(prefix || '')) {
  throw new Error('Configure an RDK IPv4 address and the wired subnet in CIDR notation');
}
const lanClients = new net.BlockList();
lanClients.addSubnet(network, Number(prefix), 'ipv4');
if (!lanClients.check(lanAddress, 'ipv4')) throw new Error('The wired address is outside the configured subnet');
const lanHost = `${lanAddress}:${port}`;
const lanOrigin = `http://${lanHost}`;
const upstreamHost = `127.0.0.1:${port}`;
const upstreamOrigin = `http://${upstreamHost}`;
const debugPage = '/desk-console.html';
const hopHeaders = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

function allowed(req) {
  return lanClients.check(req.socket.remoteAddress, 'ipv4') && req.headers.host === lanHost &&
    req.url.startsWith('/') && !req.url.startsWith('//') &&
    (!req.headers.origin || req.headers.origin === lanOrigin);
}

function endToEnd(headers) {
  const copy = { ...headers };
  const connectionHeaders = String(copy.connection || '').split(',').map(name => name.trim().toLowerCase());
  for (const name of [...hopHeaders, ...connectionHeaders]) delete copy[name];
  return copy;
}

function requestHeaders(req) {
  const copy = endToEnd(req.headers);
  copy.host = upstreamHost;
  copy['x-byside-lan'] = '1';
  if (copy.origin) copy.origin = upstreamOrigin;
  return copy;
}

const gateway = http.createServer((req, res) => {
  if (!allowed(req)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('局域网调试入口仅供 RDK 所在网段访问');
    return;
  }
  if (req.url === '/' && (req.method === 'GET' || req.method === 'HEAD') &&
      !req.headers.referer?.startsWith(`${lanOrigin}/`) && req.headers['sec-fetch-site'] !== 'same-origin') {
    res.writeHead(302, { Location: debugPage, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  const upstream = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: requestHeaders(req) }, incoming => {
    const headers = endToEnd(incoming.headers);
    if (req.url.split('?')[0] === '/projection.html') headers['referrer-policy'] = 'same-origin';
    res.writeHead(incoming.statusCode, headers);
    res.flushHeaders();
    incoming.on('error', error => res.destroy(error));
    incoming.pipe(res);
  });
  upstream.on('error', error => {
    if (res.headersSent) res.destroy(error);
    else { res.writeHead(502); res.end('BySide is unavailable'); }
  });
  req.on('aborted', () => upstream.destroy());
  res.on('close', () => { if (!res.writableFinished) upstream.destroy(); });
  req.pipe(upstream);
});

gateway.on('upgrade', (req, client, head) => {
  if (!allowed(req) || req.headers.upgrade?.toLowerCase() !== 'websocket') {
    client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return;
  }
  const upstream = net.connect({ host: '127.0.0.1', port });
  client.on('error', () => upstream.destroy());
  client.on('close', () => upstream.destroy());
  upstream.on('error', () => client.destroy());
  upstream.on('close', () => client.destroy());
  upstream.on('connect', () => {
    const headers = { ...requestHeaders(req), connection: 'Upgrade', upgrade: 'websocket' };
    const lines = Object.entries(headers).flatMap(([key, value]) => [value].flat().map(item => `${key}: ${item}`));
    upstream.write([`${req.method} ${req.url} HTTP/1.1`, ...lines, '', ''].join('\r\n'));
    if (head.length) upstream.write(head);
    client.pipe(upstream).pipe(client);
  });
});

gateway.listen(port, lanAddress, () => console.log(`BySide LAN debug ${lanOrigin} -> ${upstreamOrigin}`));
