// tools/run-lane-test.mjs — real end-to-end proof of Penpot MCP "lanes".
//
// A lane = one plugin-slot on the one Penpot MCP server: the lane proxy rewrites the
// plugin's ws ?userToken=<raw> to <raw>-<lane>, and host-side MCP calls use the same
// suffixed token. Penpot never validates the token; it is only a routing key.
//
// Everything below runs against the live stack (Penpot on http://localhost:9001):
//   1. default single-lane config: one lane, id 'default', NO suffix, raw token
//   2. default-lane proxy forwards /mcp/ws?userToken=<raw> byte-identically (sink)
//   3. two lane proxies (9310/laneA, 9311/laneB) suffix the WS token
//   4. a fake plugin (the _penpot_lane_poc protocol) behind each lane answers only
//      calls addressed to its own lane, through mcpCall -> HTTP /mcp/stream
//   5. a lane whose plugin went away fails immediately, the other lane survives
//   6. a configured port is fail-fast: busy means error, never a quiet +1
//   7. /healthz reports lane+suffix, /js/config.js is rewritten to that lane origin
//
// Run: node tools/run-lane-test.mjs   (exit 0 = PASS, 1 = assertion failure)

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { internals } from '../lib/index.js';

const UPSTREAM = 'http://localhost:9001';
const LANE1_PORT = 9310;
const LANE2_PORT = 9311;
const SINK_LANE_PORT = 9312;
const STRICT_PORT = 9313;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const cleanup = [];
let passed = 0;
const pass = (message) => {
  passed += 1;
  console.log('PASS ' + message);
};

const watchdog = setTimeout(() => {
  console.log('FAIL watchdog: lane test overran 120s');
  process.exit(1);
}, 120000);
watchdog.unref();

// Fake Penpot MCP plugin, same wire protocol as _penpot_lane_poc/fake-plugin.js:
// connect, no handshake; answer {id, task:'executeCode', params:{code}} with
// {id, success:true, data}. The lane stamp in data is what the assertions read.
function fakePlugin({ lane, port, token }) {
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/mcp/ws?userToken=' + encodeURIComponent(token));
  const state = { lane, handled: 0, codes: [], closed: false };
  cleanup.push(() => {
    try {
      ws.close();
    } catch {
      /* already gone */
    }
  });
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(state));
    ws.addEventListener('error', (event) => reject(new Error('lane ' + lane + ' socket error: ' + ((event && event.message) || 'unknown'))));
  });
  ws.addEventListener('close', (event) => {
    state.closed = true;
    state.closeCode = event && event.code;
  });
  ws.addEventListener('message', (event) => {
    const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8');
    let msg = null;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg) return;
    if (msg.task !== 'executeCode') {
      ws.send(JSON.stringify({ id: msg.id, success: false, error: 'fake-plugin: unsupported task ' + msg.task }));
      return;
    }
    state.handled += 1;
    const code = (msg.params && msg.params.code) || '';
    state.codes.push(code);
    ws.send(
      JSON.stringify({
        id: msg.id,
        success: true,
        // Real plugin answers execute_code with {"result": ..., "log": ...}; the
        // lane stamp travels inside "result" so coreRunCode/coreMcpStatus unwrap it.
        data: {
          result: {
            lane,
            file: 'fake-file-' + lane,
            page: 'Page 1',
            selection: 0,
            ok: true,
            task: msg.task,
            gotCode: code,
            handledIndex: state.handled,
            pluginPid: process.pid,
            answeredAt: new Date().toISOString(),
          },
          log: '',
        },
      })
    );
  });
  return { state, ready, ws };
}

// Accepts the upgrade and records the request line: proves which userToken the
// proxy actually put on the wire.
function startSink() {
  const sink = http.createServer((req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('sink');
  });
  const seen = [];
  sink.on('upgrade', (req, socket) => {
    seen.push(String(req.url || ''));
    // RFC 6455 handshake so the real WebSocket client accepts the 101.
    const key = String(req.headers['sec-websocket-key'] || '');
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ' + accept + '\r\n\r\n'
    );
    socket.on('error', () => {});
    setTimeout(() => socket.destroy(), 80);
  });
  return new Promise((resolve) => {
    sink.listen(0, '127.0.0.1', () => resolve({ sink, seen, port: sink.address().port }));
  });
}

function blockPort(port) {
  const server = net.createServer((socket) => socket.destroy());
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

try {
  const rawToken = internals.mcpBaseToken(internals.normalizeConfig({}));
  assert.ok(rawToken && rawToken.length > 100, 'MCP token readable from ~/.penpot-mcp-token');

  // ---------------------------------------------------------------- 1. defaults
  const plain = internals.normalizeConfig({});
  assert.equal(plain.lanes.length, 1, 'no lanes config => exactly one lane');
  assert.equal(plain.lanes[0].id, 'default', 'that lane is the default lane');
  assert.equal(plain.lanes[0].suffix, '', 'default lane has no token suffix');
  assert.equal(internals.mcpTokenFor(plain, plain.lanes[0]), rawToken, 'default lane uses the RAW token, byte for byte');
  assert.equal(internals.rewriteMcpWsUrl('/mcp/ws?userToken=' + rawToken, ''), '/mcp/ws?userToken=' + rawToken, 'no suffix => WS URL untouched');
  assert.equal(plain.lanes[0].port, 9002, 'default lane still starts at 9002');
  assert.deepEqual(plain.lanes[0].fallbackPorts, [9003, 9004, 9005, 9006], 'default lane keeps the legacy 9002..9006 scan');
  assert.equal(plain.lanes[0].strictPorts, false, 'legacy scan is allowed only for the unconfigured default lane');
  pass('default config: one suffix-free lane, raw token, legacy port scan');

  const configured = internals.normalizeConfig({ proxyPort: 9333 });
  assert.equal(configured.lanes[0].port, 9333, 'explicit proxyPort is honoured');
  assert.equal(configured.lanes[0].strictPorts, true, 'explicit port is fail-fast');
  assert.deepEqual(configured.lanes[0].fallbackPorts, [], 'explicit port never drifts to another port');
  pass('explicit port: strict, no fallback candidates');

  // --------------------------------------------- 2. default lane sends raw token
  const sink = await startSink();
  cleanup.push(() => sink.sink.close());
  const cfgSink = internals.normalizeConfig({
    penpotOrigin: 'http://127.0.0.1:' + sink.port,
    proxyHost: '127.0.0.1',
    lanes: [{ id: 'default', port: SINK_LANE_PORT }],
  });
  assert.equal(cfgSink.lanes[0].suffix, '', "a lane named 'default' stays suffix-free");
  const sinkProxy = internals.startProxy(cfgSink, () => {}, cfgSink.lanes[0]);
  cleanup.push(() => sinkProxy.dispose());
  await sinkProxy.start();
  const sinkPlugin = fakePlugin({ lane: 'default', port: SINK_LANE_PORT, token: rawToken });
  await sinkPlugin.ready;
  await sleep(80);
  assert.equal(sink.seen.length, 1, 'sink saw exactly one upgrade');
  assert.equal(sink.seen[0], '/mcp/ws?userToken=' + encodeURIComponent(rawToken), 'default lane forwarded the RAW token (no -default)');
  pass('default lane proxy forwarded the raw userToken unchanged');

  // --------------------------------------------------- 3. two real lanes, 9310/11
  const cfg = internals.normalizeConfig({
    penpotOrigin: UPSTREAM,
    proxyHost: '127.0.0.1',
    mcpTimeoutMs: 20000,
    lanes: [
      { id: 'laneA', port: LANE1_PORT },
      { id: 'laneB', port: LANE2_PORT },
    ],
  });
  const [laneA, laneB] = cfg.lanes;
  assert.equal(laneA.suffix, 'laneA', 'laneA suffix');
  assert.equal(laneB.suffix, 'laneB', 'laneB suffix');
  assert.equal(internals.mcpTokenFor(cfg, laneA), rawToken + '-laneA', 'laneA HTTP token is raw-laneA');
  assert.equal(internals.rewriteMcpWsUrl('/mcp/ws?userToken=' + rawToken, 'laneA'), '/mcp/ws?userToken=' + encodeURIComponent(rawToken + '-laneA'), 'laneA WS URL carries the suffix');
  assert.equal(internals.rewriteMcpWsUrl('/ws/notifications?userToken=' + rawToken, 'laneA'), '/ws/notifications?userToken=' + rawToken, 'non-MCP upgrades are never rewritten');

  const proxies = [laneA, laneB].map((lane) => internals.startProxy(cfg, () => {}, lane));
  for (const proxy of proxies) cleanup.push(() => proxy.dispose());
  const ports = [];
  for (const proxy of proxies) ports.push(await proxy.start());
  assert.deepEqual(ports, [LANE1_PORT, LANE2_PORT], 'lane proxies bound their configured ports');
  pass('lane proxies listening on 9310 (laneA) and 9311 (laneB)');

  const fake1 = fakePlugin({ lane: 'laneA', port: LANE1_PORT, token: rawToken });
  const fake2 = fakePlugin({ lane: 'laneB', port: LANE2_PORT, token: rawToken });
  await Promise.all([fake1.ready, fake2.ready]);
  await sleep(200); // let the MCP server register both plugin sockets
  assert.equal(fake1.state.closed, false, 'laneA plugin survived (no 1008 duplicate close)');
  assert.equal(fake2.state.closed, false, 'laneB plugin survived (no 1008 duplicate close)');
  pass('both plugins registered concurrently on the one MCP server');

  // ------------------------------------------------------------- 4. lane routing
  const code1 = 'return { hello: "laneA" };';
  const out1 = await internals.coreRunCode(cfg, code1, 'laneA');
  assert.equal(out1.ok, true, 'run_code laneA ok');
  assert.equal(typeof out1.text, 'string', 'run_code keeps its {ok,text,log} shape');
  assert.equal(typeof out1.log, 'string', 'run_code log stays a string');
  assert.equal(JSON.parse(out1.text).lane, 'laneA', 'laneA call answered by fake laneA');
  assert.equal(JSON.parse(out1.text).gotCode, code1, 'laneA received the exact code');
  assert.equal(fake2.state.handled, 0, 'laneB plugin saw nothing from a laneA call');

  const code2 = 'return { hello: "laneB" };';
  const out2 = await internals.coreRunCode(cfg, code2, 'laneB');
  assert.equal(JSON.parse(out2.text).lane, 'laneB', 'laneB call answered by fake laneB');
  assert.equal(fake1.state.handled, 1, 'laneA plugin handled exactly its own call');
  assert.equal(fake2.state.handled, 1, 'laneB plugin handled exactly its own call');
  pass('coreRunCode(laneA) hits fake1 only, coreRunCode(laneB) hits fake2 only');

  // -------------------------------------------------- 5. status + lane inventory
  const status1 = await internals.coreMcpStatus(cfg, 'laneA');
  assert.equal(status1.lane, 'laneA', 'status reports its lane');
  assert.equal(status1.lanePort, LANE1_PORT, 'status reports the lane port');
  assert.equal(status1.connected, true, 'laneA connected');
  assert.equal(internals.coreMcpStatus(cfg) instanceof Promise, true, 'status without a lane stays callable');
  const listing = await internals.coreLanes(cfg, undefined, '127.0.0.1');
  assert.equal(listing.count, 2, 'coreLanes lists two lanes');
  assert.equal(listing.defaultLane, 'laneA', 'first lane is the default entry point');
  assert.equal(listing.lanes[0].url, 'http://127.0.0.1:9310/', 'laneA URL');
  assert.equal(listing.lanes[1].url, 'http://127.0.0.1:9311/', 'laneB URL');
  assert.equal(listing.lanes[0].connected, true, 'laneA shows connected in the inventory');
  assert.equal(listing.lanes[1].connected, true, 'laneB shows connected in the inventory');
  pass('coreMcpStatus / coreLanes report per-lane port, url and connection state');

  // ------------------------------------- 6. healthz + config.js on the lane origin
  const health = await (await fetch('http://127.0.0.1:' + LANE1_PORT + '/healthz')).json();
  assert.equal(health.lane, 'laneA', 'healthz names the lane');
  assert.equal(health.suffix, 'laneA', 'healthz names the token suffix');
  const configRes = await fetch('http://127.0.0.1:' + LANE1_PORT + '/js/config.js');
  assert.equal(configRes.status, 200, 'laneA serves /js/config.js');
  const configBody = await configRes.text();
  assert.ok(configBody.includes('127.0.0.1:' + LANE1_PORT), 'config.js points at the lane origin');
  assert.ok(!configBody.includes('localhost:9001'), 'config.js no longer points at the raw upstream');
  pass('lane proxy serves a rewritten /js/config.js and a lane-stamped /healthz');

  // ------------------------------------------- 7. a dead lane fails, the other lives
  fake2.ws.close();
  await sleep(500);
  const dead = await internals.coreMcpStatus(cfg, 'laneB');
  assert.equal(dead.connected, false, 'laneB reports disconnected once its plugin is gone');
  assert.match(String(dead.error || ''), /No Penpot instance connected/i, 'laneB surfaces the upstream "no plugin" error');
  const stillAlive = await internals.coreRunCode(cfg, 'return { after: "laneB died" };', 'laneA');
  assert.equal(JSON.parse(stillAlive.text).lane, 'laneA', 'laneA still answers after laneB died');
  pass('a dead lane degrades alone; the surviving lane keeps working');

  // --------------------------------------------- 8. configured ports fail fast
  const blocker = await blockPort(STRICT_PORT);
  cleanup.push(() => blocker.close());
  const cfgStrict = internals.normalizeConfig({
    penpotOrigin: UPSTREAM,
    proxyHost: '127.0.0.1',
    lanes: [{ id: 'strict', port: STRICT_PORT }],
  });
  const strictProxy = internals.startProxy(cfgStrict, () => {}, cfgStrict.lanes[0]);
  cleanup.push(() => strictProxy.dispose());
  await assert.rejects(strictProxy.start(), /EADDRINUSE/, 'a busy configured port rejects instead of drifting +1');
  assert.equal(strictProxy.port, STRICT_PORT, 'the lane keeps advertising its configured port');
  pass('configured port is fail-fast: EADDRINUSE rejects, no silent +1');

  console.log('');
  console.log('ALL ' + passed + ' CHECKS PASSED (lanes: laneA@' + LANE1_PORT + ', laneB@' + LANE2_PORT + ', upstream ' + UPSTREAM + ')');
} catch (err) {
  console.log('FAIL ' + String((err && err.stack) || err));
  process.exitCode = 1;
} finally {
  for (const fn of cleanup.reverse()) {
    try {
      await fn();
    } catch {
      /* best effort */
    }
  }
  clearTimeout(watchdog);
  // Sockets, undici pools and the MCP server's 30s pings can all keep the loop alive;
  // this test process must never leave a listener behind.
  process.exit(process.exitCode || 0);
}
