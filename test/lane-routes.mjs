// Lane HTTP-route check (no fake host): boots the real apply() with two lanes on
// 9310/9311, connects one fake plugin per lane proxy, then drives the real routes
// (/penpot/lanes, /penpot/mcp/status?lane=, /penpot/mcp/call with body.lane and ?lane=).
// Requires the live Penpot MCP on http://localhost:9001 and ~/.penpot-mcp-token.
import http from 'node:http';
import { apply, internals } from '../lib/index.js';
const RAW = internals.mcpBaseToken(internals.normalizeConfig({}));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const routes = [];
const disposers = [];
const ctx = {
  webServer: {
    register(route) { routes.push(route); return () => {}; },
    port: 3080,
    protocol: 'http',
    getOrigin: () => 'http://127.0.0.1:3080',
  },
  effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => {}; },
  tools: { register() { return () => {}; } },
  logger: { info() {}, warn() {}, error() {} },
};

function fakePlugin(lane, port) {
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/mcp/ws?userToken=' + encodeURIComponent(RAW));
  const st = { lane, closed: false };
  ws.addEventListener('close', () => { st.closed = true; });
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.task !== 'executeCode') { ws.send(JSON.stringify({ id: msg.id, success: false, error: 'unsupported ' + msg.task })); return; }
    ws.send(JSON.stringify({ id: msg.id, success: true, data: { result: { lane, fileId: 'file-' + lane, pageId: 'page-' + lane, file: 'fake-' + lane, page: 'P', selection: 0, gotCode: (msg.params || {}).code }, log: '' } }));
  });
  return { ws, st, ready: new Promise((res) => ws.addEventListener('open', res)) };
}

function get(port, p) {
  return new Promise((resolve, reject) => {
    const req = http.request('http://127.0.0.1:' + port + p, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject); req.end();
  });
}
function post(port, p, payload) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(payload));
    const req = http.request('http://127.0.0.1:' + port + p, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': data.length } }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject); req.write(data); req.end();
  });
}

try {
  apply(ctx, { penpotOrigin: 'http://localhost:9001', proxyHost: '127.0.0.1', lanes: [{ id: 'laneA', port: 9310 }, { id: 'laneB', port: 9311 }] });
  await sleep(1200);
  const fa = fakePlugin('laneA', 9310);
  const fb = fakePlugin('laneB', 9311);
  await Promise.all([fa.ready, fb.ready]);
  await sleep(300);
  const listener = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const route = routes.find((r) => r.kind === 'exact' && r.path === u.pathname);
    if (!route) { res.statusCode = 404; res.end('no route ' + u.pathname); return; }
    route.handler(req, res);
  });
  await new Promise((r) => listener.listen(19031, '127.0.0.1', r));

  const lanesRes = await get(19031, '/penpot/lanes');
  const lanes = JSON.parse(lanesRes.body);
  console.log('GET /penpot/lanes ->', lanesRes.status, JSON.stringify({ count: lanes.count, defaultLane: lanes.defaultLane, lanes: (lanes.lanes || []).map((l) => ({ id: l.id, port: l.port, url: l.url, connected: l.connected, file: l.file })) }));

  const stRes = await get(19031, '/penpot/mcp/status?lane=laneB');
  const st = JSON.parse(stRes.body);
  console.log('GET /penpot/mcp/status?lane=laneB ->', stRes.status, JSON.stringify({ lane: st.lane, lanePort: st.lanePort, connected: st.connected, file: st.file }));

  const callRes = await post(19031, '/penpot/mcp/call', { code: 'return { via: "route" };', lane: 'laneA' });
  const call = JSON.parse(callRes.body);
  console.log('POST /penpot/mcp/call {lane:laneA} ->', callRes.status, JSON.stringify({ ok: call.ok, laneAnswered: JSON.parse(call.text || '{}').lane, gotCode: JSON.parse(call.text || '{}').gotCode, log: call.log }));
  const call2Res = await post(19031, '/penpot/mcp/call?lane=laneB', { code: 'return { via: "query" };' });
  const call2 = JSON.parse(call2Res.body);
  console.log('POST /penpot/mcp/call?lane=laneB ->', call2Res.status, JSON.stringify({ ok: call2.ok, laneAnswered: JSON.parse(call2.text || '{}').lane }));

  listener.close();
  try { fa.ws.close(); fb.ws.close(); } catch {}
} catch (err) {
  console.log('ROUTE FAIL', String((err && err.stack) || err));
  process.exitCode = 1;
} finally {
  await sleep(200);
  for (const d of disposers) { try { await d(); } catch {} }
  setTimeout(() => process.exit(process.exitCode || 0), 200);
}
