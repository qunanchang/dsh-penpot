// dsh-penpot host half.
//
// Two jobs:
//   1. register /penpot/* JSON routes on the DSH web server (same origin as the GUI)
//   2. run a small reverse proxy (default:0.0.0.0:9002) in front of the self-hosted Penpot,
//      stripping the headers that would block an iframe and injecting the saved login cookie
//      so the sidebar tab is already signed in.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decode, decodeMaybe, encode, keyword, uuid } from './transit.js';
import { createSidebarBridge, guardCode, openResult, pageIds } from './workspace.js';
import { embedEditor } from './editor.js';

const BASE = '/penpot';
const PORT_CANDIDATES = [9002, 9003, 9004, 9005, 9006];
const DEFAULT_LANE_ID = 'default';
const MAX_LANES = 16;

// ------------------------------------------------------------------- lanes
// One "lane" = one reverse-proxy origin + one MCP token suffix.
//
// Penpot ≥ 2.17 keeps exactly ONE MCP plugin connection per user token
// (clientsByToken -> close(1008, "Duplicate connection for given user token"))
// and never validates that token: it is only ever used as a routing key. So a
// proxy may rewrite the plugin's `?userToken=<real>` to `<real>-<lane>` on the
// WebSocket upgrade, and send the same suffix on HTTP `/mcp/stream`, and the one
// shared MCP server then keeps an independent plugin slot per lane. Every lane
// also needs its own origin, because the SPA broadcasts :mcp/force-disconnect on
// an origin-scoped BroadcastChannel.
//
// Default (no config): exactly one lane, id 'default', NO suffix, port 9002 —
// i.e. the single-tab behaviour this plugin always had.
// Verified end-to-end in _penpot_lane_poc (13/13 assertions, 2026-10-24).
function cleanLaneId(raw, fallback) {
  const value = String(raw === undefined || raw === null ? '' : raw)
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return value || fallback;
}

// Append -<suffix> to the userToken value; every other query pair stays
// byte-identical (the MCP server keys its plugin registry by this string).
function suffixUserToken(rawQuery, suffix) {
  const query = String(rawQuery || '');
  if (!suffix) return query;
  return query
    .split('&')
    .map((pair) => {
      if (!pair.startsWith('userToken=')) return pair;
      const rawValue = pair.slice('userToken='.length);
      let value = rawValue;
      try {
        value = decodeURIComponent(rawValue);
      } catch {
        /* keep the raw bytes */
      }
      if (!value || value.endsWith('-' + suffix)) return pair;
      return 'userToken=' + encodeURIComponent(value + '-' + suffix);
    })
    .join('&');
}

// Only the MCP plugin socket carries the routing key. /ws/notifications must pass
// through untouched: a suffixed token there would join a different notification room.
function rewriteMcpWsUrl(rawUrl, suffix) {
  const raw = String(rawUrl || '');
  if (!suffix) return raw;
  const queryAt = raw.indexOf('?');
  const pathPart = queryAt < 0 ? raw : raw.slice(0, queryAt);
  if (pathPart !== '/mcp/ws') return raw;
  const query = queryAt < 0 ? '' : raw.slice(queryAt + 1);
  const next = suffixUserToken(query, suffix);
  return pathPart + (next ? '?' + next : '');
}

function normalizeLanes(cfg, proxyPort) {
  const basePort = Number(proxyPort) > 0 ? Math.trunc(Number(proxyPort)) : 9002;
  const raw = cfg ? cfg.lanes : undefined;
  if (Array.isArray(raw) && raw.length) {
    const lanes = [];
    const usedIds = new Set();
    const usedPorts = new Set();
    raw.slice(0, MAX_LANES).forEach((entry, index) => {
      const row = typeof entry === 'string' || typeof entry === 'number' ? { id: entry } : entry && typeof entry === 'object' ? entry : {};
      let id = cleanLaneId(row.id, index === 0 ? DEFAULT_LANE_ID : 'lane' + (index + 1));
      while (usedIds.has(id)) id += '-' + (index + 1);
      usedIds.add(id);
      let port = Math.trunc(Number(row.port));
      if (!Number.isFinite(port) || port <= 0 || port > 65535) port = basePort + index;
      // A port written in the config is taken literally: a duplicate/occupied port
      // must fail loudly (state.error, /penpot/lanes) instead of silently moving the
      // lane's origin out from under every URL the browser already holds.
      usedPorts.add(port);
      // Explicit `suffix` wins ('' = keep the raw token); otherwise the lane id is
      // the suffix, except for the default lane which must stay suffix-free.
      const suffix = Object.prototype.hasOwnProperty.call(row, 'suffix')
        ? cleanLaneId(row.suffix, '')
        : id === DEFAULT_LANE_ID
          ? ''
          : id;
      lanes.push({ id, port, suffix, isDefault: id === DEFAULT_LANE_ID, fallbackPorts: [], strictPorts: true });
    });
    return lanes;
  }
  const count = Math.min(Math.max(Math.trunc(Number(cfg && cfg.laneCount)) || 1, 1), MAX_LANES);
  const firstPort = Math.trunc(Number(cfg && cfg.laneBasePort)) || basePort;
  if (count <= 1) {
    // Nobody asked for a port: keep the historical 9002..9006 scan. As soon as a
    // port IS configured, it is authoritative and must not drift.
    const configured = Boolean(cfg) && (Object.prototype.hasOwnProperty.call(cfg, 'proxyPort') || Object.prototype.hasOwnProperty.call(cfg, 'laneBasePort'));
    return [{
      id: DEFAULT_LANE_ID,
      port: firstPort,
      suffix: '',
      isDefault: true,
      fallbackPorts: configured ? [] : PORT_CANDIDATES.filter((port) => port !== firstPort),
      strictPorts: configured,
    }];
  }
  const lanes = [];
  for (let index = 0; index < count; index += 1) {
    const id = 'lane' + (index + 1);
    lanes.push({ id, port: firstPort + index, suffix: id, isDefault: false, fallbackPorts: [], strictPorts: true });
  }
  return lanes;
}

// Works for a raw config object (hand-written tests pass one straight to startProxy).
function fallbackLane(cfg) {
  const port = Math.trunc(Number(cfg && cfg.proxyPort)) || 9002;
  return {
    id: DEFAULT_LANE_ID,
    port,
    suffix: '',
    isDefault: true,
    // Raw config handed straight to startProxy (tests / ad-hoc use): legacy scan.
    fallbackPorts: PORT_CANDIDATES.filter((candidate) => candidate !== port),
    strictPorts: false,
  };
}

function lanesFor(cfg) {
  if (cfg && Array.isArray(cfg.lanes) && cfg.lanes.length) return cfg.lanes;
  return [fallbackLane(cfg)];
}

function resolveLane(cfg, requested) {
  const lanes = lanesFor(cfg);
  const want = String(requested === undefined || requested === null ? '' : requested).trim();
  if (!want) return lanes[0];
  let hit = lanes.find((lane) => lane.id === want);
  if (!hit && /^\d+$/.test(want)) hit = lanes[Number(want)];
  if (hit) return hit;
  const err = new Error('未知 lane「' + want + '」，可用：' + lanes.map((lane) => lane.id).join(', '));
  err.status = 400;
  err.code = 'UNKNOWN_LANE';
  throw err;
}

function laneSuffix(lane) {
  return lane && lane.suffix ? String(lane.suffix) : '';
}

// Every plugin load gets its own MCP slot. Penpot keeps exactly one plugin
// connection per token and closes duplicates, so a socket left behind by an
// earlier proxy would lock every later frame out of the shared token.
const INSTANCE_TAG = Math.random().toString(36).slice(2, 8);
// The token of each lane's latest MCP socket. The host talks to that socket only.
const LIVE_TOKENS = new Map();
let MCP_SOCKET_SEQ = 0;
function laneTokenSuffix(lane) {
  return [laneSuffix(lane), INSTANCE_TAG].filter(Boolean).join('-');
}

function laneToken(baseToken, lane) {
  const suffix = laneTokenSuffix(lane);
  return suffix ? String(baseToken) + '-' + suffix : String(baseToken);
}

function laneStateOf(runtime, id) {
  if (!Array.isArray(runtime)) return null;
  const entry = runtime.find((row) => row && row.lane && row.lane.id === id);
  return entry ? entry.state : null;
}

export const inject = ['webServer', 'tools'];
export const name = 'dsh-penpot';

const DROPPED_RESPONSE_HEADERS = [
  'x-frame-options',
  'content-security-policy',
  'content-security-policy-report-only',
  'cross-origin-embedder-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'strict-transport-security',
  'permissions-policy',
  'report-to',
  'nel',
];

const HOP_BY_HOP = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

function normalizeConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  const origin = String(cfg.penpotOrigin || process.env.PENPOT_URL || 'http://localhost:9001').replace(/\/+$/, '');
  const proxyPort = Number(cfg.proxyPort || 9002);
  return {
    penpotOrigin: origin,
    proxyHost: String(cfg.proxyHost || '0.0.0.0'),
    proxyPort,
    // lanes: [{id, port, suffix?}] or laneCount + laneBasePort. Absent => one
    // 'default' lane with no suffix, i.e. the single-tile behaviour unchanged.
    lanes: normalizeLanes(cfg, proxyPort),
    rpcTimeoutMs: Number(cfg.rpcTimeoutMs || 20000),
    cacheMs: Number(cfg.cacheMs || 20000),
    accessTokenFile: cfg.accessTokenFile ? String(cfg.accessTokenFile) : '',
    authCookieFile: cfg.authCookieFile ? String(cfg.authCookieFile) : path.join(os.homedir(), '.penpot-auth.json'),
    exportDir: cfg.exportDir ? String(cfg.exportDir) : path.join(os.homedir(), '.dsh', 'penpot-exports'),
    exportTimeoutMs: Number(cfg.exportTimeoutMs || 120000),
    mcpTokenFile: cfg.mcpTokenFile ? String(cfg.mcpTokenFile) : path.join(os.homedir(), '.penpot-mcp-token'),
    mcpToken: cfg.mcpToken ? String(cfg.mcpToken) : '',
    mcpTimeoutMs: Number(cfg.mcpTimeoutMs || 60000),
  };
}

function readAccessToken(cfg) {
  const fromEnv = String(process.env.PENPOT_ACCESS_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  const candidates = [cfg.accessTokenFile, path.join(os.homedir(), '.penpot-access-token')].filter(Boolean);
  for (const file of candidates) {
    try {
      const value = fs.readFileSync(file, 'utf8').trim();
      if (value) return value;
    } catch {
      /* absent: fall through */
    }
  }
  return '';
}

// ~/.penpot-auth.json is written by the local tooling as { value, exp }.
// value is either the bare JWE or a ready-made 'auth-token=...' cookie fragment.
function readAuthCookie(cfg) {
  for (const file of [cfg.authCookieFile, path.join(os.homedir(), '.penpot-auth.json')].filter(Boolean)) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      let value = String(raw && (raw.value || raw.token || raw.cookie) || '').trim();
      if (!value) continue;
      value = value.split(';')[0].trim();
      if (value.startsWith('auth-token=')) value = value.slice('auth-token='.length);
      if (value) return value;
    } catch {
      /* absent or malformed: ignore */
    }
  }
  return '';
}

async function rpc(cfg, command, args) {
  const token = readAccessToken(cfg);
  if (!token) {
    const err = new Error('Penpot access token not found');
    err.code = 'NO_TOKEN';
    throw err;
  }
  const method = /^(get|fetch|list|retrieve)-/.test(command) ? 'GET' : 'POST';
  let url = cfg.penpotOrigin + '/api/rpc/command/' + command;
  const headers = { accept: 'application/json', authorization: 'Token ' + token };
  let body;
  if (method === 'GET') {
    if (args) url += '?' + new URLSearchParams(args).toString();
  } else {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(args || {});
  }
  const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(cfg.rpcTimeoutMs) });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

const listCache = { at: 0, data: null };

async function discoverFiles(cfg, force) {
  if (!force && listCache.data && Date.now() - listCache.at < cfg.cacheMs) return listCache.data;
  const teamsRes = await rpc(cfg, 'get-teams');
  if (teamsRes.status !== 200) throw new Error('get-teams failed with HTTP ' + teamsRes.status);
  const teams = Array.isArray(teamsRes.json) ? teamsRes.json : teamsRes.json ? [teamsRes.json] : [];
  const files = [];
  for (const team of teams) {
    let projects = [];
    try {
      const res = await rpc(cfg, 'get-projects', { 'team-id': team.id });
      projects = Array.isArray(res.json) ? res.json : [];
    } catch {
      projects = [];
    }
    for (const project of projects) {
      let projectFiles = [];
      try {
        const res = await rpc(cfg, 'get-project-files', { 'project-id': project.id });
        projectFiles = Array.isArray(res.json) ? res.json : [];
      } catch {
        projectFiles = [];
      }
      for (const file of projectFiles) {
        files.push({
          id: file.id,
          name: file.name,
          teamId: team.id,
          teamName: team.name,
          projectId: project.id,
          projectName: project.name,
          modifiedAt: file.modifiedAt || null,
          revn: typeof file.revn === 'number' ? file.revn : null,
        });
      }
    }
  }
  files.sort((a, b) => String(b.modifiedAt || '').localeCompare(String(a.modifiedAt || '')));
  const data = { teams: teams.map((t) => ({ id: t.id, name: t.name })), files };
  listCache.at = Date.now();
  listCache.data = data;
  return data;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload === undefined ? null : payload);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(body);
}

function rewriteSetCookie(cookie) {
  let out = String(cookie).replace(/;\s*secure/gi, '').replace(/;\s*domain=[^;]*/gi, '');
  if (!/;\s*path=/i.test(out)) out += '; Path=/';
  return out;
}

function proxyOriginFor(req, port) {
  const host = String(req.headers.host || '').split(':')[0] || 'localhost';
  return 'http://' + host + ':' + port;
}

// The sidebar's frame navigation often carries no Referer and its fetch
// metadata can read as cross-site, so the frame is recognized by its
// destination and marker alone. The parent check is left to the bridge, which
// only answers the origins the sidebar reported to the host.
function isSidebarFrame(req, origins) {
  return req.headers['sec-fetch-dest'] === 'iframe' && Boolean(origins?.size);
}


// How the sidebar's editor frames were served. No URLs or referrers are kept.
// Origins the sidebar may post from: its Origin header, or the origin it reports
// when its own requests are bridged and carry no Origin at all.
const SIDEBAR_ORIGIN = /^(null|[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>\\]+)$/;
// What the sidebar's own feed requests looked like. Local values only.
const feedStats = { listens: 0, last: null };
const frameStats = { requests: 0, injected: 0, last: null, recent: [] };
frameStats.feed = feedStats;

function startProxy(cfg, log, laneOpt) {
  const target = new URL(cfg.penpotOrigin);
  const lane = laneOpt || fallbackLane(cfg);
  const suffix = laneTokenSuffix(lane);
  const upstream = target.protocol === 'https:' ? https : http;
  const sockets = new Set();
  const upgraded = new Set();
  const authCookie = readAuthCookie(cfg);

  const server = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      sendJson(res, 200, { ok: true, lane: lane.id, suffix, port: proxyPortValue, upstream: cfg.penpotOrigin });
      return;
    }
    const reqPath = String(req.url || '').split('?')[0];
    const headers = {};
    const embedded = req.url === '/?dsh-embed=1' && isSidebarFrame(req, cfg.sidebarOrigins);
    frameStats.recent.unshift({ at: Date.now(), method: String(req.method || ''), path: String(req.url || '').split('?')[0], dest: String(req.headers['sec-fetch-dest'] || ''), site: String(req.headers['sec-fetch-site'] || ''), embedded });
    if (frameStats.recent.length > 12) frameStats.recent.length = 12;
    if (req.url === '/?dsh-embed=1') {
      frameStats.requests += 1;
      frameStats.last = { at: Date.now(), dest: String(req.headers['sec-fetch-dest'] || ''), site: String(req.headers['sec-fetch-site'] || ''), referer: Boolean(req.headers.referer), host: String(req.headers.host || ''), origin: String(req.headers.origin || ''), embedded };
    }
    for (const [key, value] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.includes(key) && key !== 'host') headers[key] = value;
    }
    headers.host = target.host;
    // Ask upstream for plain bodies: the proxy rewrites config.js and cannot decode gzip/br here.
    delete headers['accept-encoding'];
    if (authCookie) {
      const current = String(headers.cookie || '');
      headers.cookie = current && /auth-token=/.test(current) ? current : (current ? current + '; ' : '') + 'auth-token=' + authCookie;
    }
    const upstreamReq = upstream.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        method: req.method,
        path: embedded ? '/' : req.url,
        headers,
      },
      (upstreamRes) => {
        res.statusCode = upstreamRes.statusCode || 502;
        for (const [key, value] of Object.entries(upstreamRes.headers)) {
          if (DROPPED_RESPONSE_HEADERS.includes(key)) continue;
          if (key === 'set-cookie') {
            res.setHeader('set-cookie', [].concat(value).map(rewriteSetCookie));
            continue;
          }
          if (key === 'location' && typeof value === 'string' && value.startsWith(cfg.penpotOrigin)) {
            res.setHeader('location', proxyOriginFor(req, proxyPortValue) + value.slice(cfg.penpotOrigin.length));
            continue;
          }
          res.setHeader(key, value);
        }
        const contentType = String(upstreamRes.headers['content-type'] || '');
        const wantsConfig = reqPath === '/js/config.js';
        const wantsHtml = /text\/html/i.test(contentType);
        if (wantsConfig || wantsHtml) {
          // 1) config.js bakes Penpot's public URI; rewrite it to this proxy (same origin),
          //    otherwise the SPA talks straight to :9001 and the browser blocks it as CORS.
          // 2) index.html gets a fixed suffix on the config.js version query so a copy
          //    cached from an earlier (broken) build cannot keep pointing at the upstream.
          const chunks = [];
          upstreamRes.on('data', (chunk) => chunks.push(chunk));
          upstreamRes.on('end', () => {
            const proxyOrigin = proxyOriginFor(req, proxyPortValue);
            let body = Buffer.concat(chunks).toString('utf8');
            if (wantsConfig) body = body.split(cfg.penpotOrigin).join(proxyOrigin);
            if (wantsHtml) {
              body = body.replace(/(\/js\/config\.js\?version=)([0-9A-Za-z._-]+)/g, (match, prefix, version) =>
                version.endsWith('-pcfg1') ? match : prefix + version + '-pcfg1'
              );
            }
            res.removeHeader('content-length');
            if (embedded && wantsHtml) {
              body = embedEditor(body, [...cfg.sidebarOrigins].filter(origin => SIDEBAR_ORIGIN.test(origin)));
              frameStats.injected += 1;
              res.setHeader('cache-control', 'no-store');
            }
            res.setHeader('content-length', Buffer.byteLength(body));
            if (wantsConfig) res.setHeader('cache-control', 'no-store');
            res.end(body);
          });
          upstreamRes.on('error', () => res.destroy());
          return;
        }
        upstreamRes.pipe(res);
      }
    );
    upstreamReq.on('error', (err) => {
      log('proxy error: ' + err.message);
      if (!res.headersSent) {
        res.statusCode = 502;
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.end('<h1>Penpot 不可达</h1><p>' + String(cfg.penpotOrigin) + ' 没有响应：' + err.message + '</p>');
      } else {
        res.destroy();
      }
    });
    req.pipe(upstreamReq);
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  server.on('upgrade', (req, socket, head) => {
    const headers = {};
    for (const [key, value] of Object.entries(req.headers)) {
      const lower = key.toLowerCase();
      // WebSocket handshake headers (connection/upgrade) must survive: they are the
      // upgrade request itself, not transfer framing. Dropping them makes nginx
      // answer with a plain HTTP error (non-101) and the socket never upgrades.
      if (lower === 'connection' || lower === 'upgrade') continue;
      if (HOP_BY_HOP.includes(lower)) continue;
      headers[lower] = value;
    }
    headers.connection = 'Upgrade';
    headers.upgrade = String(req.headers.upgrade || 'websocket');
    headers.host = target.host;
    // Lane routing key: rewrite ?userToken= only on the MCP plugin socket. Every
    // other upgrade (/ws/notifications, ...) is forwarded verbatim.
    // Every MCP socket gets its own routing key. Penpot keeps one plugin connection
    // per token and closes duplicates, so a socket the server has not cleaned up
    // would otherwise lock the lane's next frame out.
    const isMcpSocket = String(req.url || '').split('?')[0] === '/mcp/ws';
    const upstreamUrl = rewriteMcpWsUrl(req.url, isMcpSocket ? suffix + '-' + (++MCP_SOCKET_SEQ) : suffix);
    if (isMcpSocket) {
      const token = new URLSearchParams(upstreamUrl.split('?')[1] || '').get('userToken');
      if (token) LIVE_TOKENS.set(lane.id, token);
      log('lane ' + lane.id + ': MCP socket #' + MCP_SOCKET_SEQ);
    }
    const upstreamSocket = net.connect(
      Number(target.port || (target.protocol === 'https:' ? 443 : 80)),
      target.hostname,
      () => {
        const lines = ['GET ' + upstreamUrl + ' HTTP/1.1'];
        for (const [key, value] of Object.entries(headers)) {
          for (const item of [].concat(value)) lines.push(key + ': ' + item);
        }
        upstreamSocket.write(lines.join('\r\n') + '\r\n\r\n');
        if (head && head.length) upstreamSocket.write(head);
        socket.pipe(upstreamSocket);
        upstreamSocket.pipe(socket);
      }
    );
    upgraded.add(upstreamSocket);
    upstreamSocket.on('close', () => { upgraded.delete(upstreamSocket); socket.destroy(); });
    socket.on('close', () => upstreamSocket.destroy());
    upstreamSocket.on('error', () => socket.destroy());
    socket.on('error', () => upstreamSocket.destroy());
  });

  let proxyPortValue = Number(lane.port || cfg.proxyPort || 9002);
  // strictPorts: the configured port is the contract (browser URLs, MCP session
  // keys, /penpot/lanes all quote it) — EADDRINUSE is an error, never a retry on
  // the next port. Only the historical single-lane default still scans 9002..9006.
  const attemptPorts =
    lane.strictPorts === false
      ? [proxyPortValue].concat((lane.fallbackPorts || []).filter((port) => port && port !== proxyPortValue))
      : [proxyPortValue];

  const listen = (index) =>
    new Promise((resolve, reject) => {
      const port = index < attemptPorts.length ? attemptPorts[index] : 0;
      const onError = (err) => {
        if (err && err.code === 'EADDRINUSE' && index + 1 < attemptPorts.length) {
          resolve(listen(index + 1));
          return;
        }
        reject(err);
      };
      server.once('error', onError);
      server.listen(port, cfg.proxyHost, () => {
        server.removeListener('error', onError);
        const address = server.address();
        proxyPortValue = typeof address === 'object' && address ? address.port : port;
        resolve(proxyPortValue);
      });
    });

  return {
    lane: lane.id,
    suffix,
    start: () => listen(0),
    get port() {
      return proxyPortValue;
    },
    dispose: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        for (const upstreamSocket of upgraded) upstreamSocket.destroy();
        upgraded.clear();
        sockets.clear();
        server.close(() => resolve(true));
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      }),
  };
}

const MAX_BODY = 64 * 1024;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        req.destroy();
        reject(new HttpError(413, 'request body is too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, 'request body must be JSON'));
      }
    });
    req.on('error', reject);
  });
}

function rpcErrorText(result) {
  const json = result && result.json;
  if (json) {
    if (json.explain) return String(json.explain);
    if (json.message) return String(json.message);
    if (json.code) return String(json.code);
    if (json.type) return String(json.type);
  }
  return String((result && result.text) || '').slice(0, 400);
}

async function rpcOrThrow(cfg, command, args) {
  const result = await rpc(cfg, command, args);
  if (result.status < 200 || result.status >= 300) {
    const status = result.status === 404 ? 404 : result.status === 400 ? 400 : 502;
    throw new HttpError(status, command + ' failed: HTTP ' + result.status + ' ' + rpcErrorText(result));
  }
  return result.json;
}

function invalidateList() {
  listCache.data = null;
  listCache.at = 0;
}

async function upstreamStatus(cfg) {
  try {
    const res = await fetch(cfg.penpotOrigin + '/', { method: 'GET', signal: AbortSignal.timeout(4000) });
    return { reachable: res.ok, httpStatus: res.status };
  } catch (err) {
    return { reachable: false, error: String((err && err.message) || err) };
  }
}

async function coreStatus(cfg, state) {
  const upstream = await upstreamStatus(cfg);
  let profile = null;
  try {
    const result = await rpc(cfg, 'get-profile');
    if (result.status === 200 && result.json) {
      profile = { id: String(result.json.id || ''), email: String(result.json.email || ''), name: String(result.json.name || '') };
    }
  } catch {
    profile = null;
  }
  return {
    ok: Boolean(upstream.reachable && state.ready),
    origin: cfg.penpotOrigin,
    lane: String((state && state.lane) || DEFAULT_LANE_ID),
    reachable: Boolean(upstream.reachable),
    httpStatus: Number(upstream.httpStatus || 0),
    penpotError: String(upstream.error || ''),
    profileEmail: profile ? profile.email : '',
    profileName: profile ? profile.name : '',
    proxyReady: Boolean(state.ready),
    proxyPort: Number(state.port || 0),
    proxyHost: cfg.proxyHost,
    proxyError: String(state.error || ''),
    accessToken: Boolean(readAccessToken(cfg)),
    authCookie: Boolean(readAuthCookie(cfg)),
  };
}

async function coreFiles(cfg, force) {
  const data = await discoverFiles(cfg, Boolean(force));
  return { ok: true, count: data.files.length, teams: data.teams, files: data.files, fetchedAt: new Date().toISOString() };
}

function filePatch(file) {
  const out = { id: String(file.id || ''), name: String(file.name || '') };
  if (file.projectId) out.projectId = String(file.projectId);
  if (file.teamId) out.teamId = String(file.teamId);
  if (file.modifiedAt) out.modifiedAt = String(file.modifiedAt);
  if (typeof file.revn === 'number') out.revn = file.revn;
  return out;
}

function buildWorkspaceUrl(base, teamId, fileId, pageId) {
  const query = ['team-id=' + encodeURIComponent(teamId || ''), 'file-id=' + encodeURIComponent(fileId)];
  if (pageId) query.push('page-id=' + encodeURIComponent(pageId));
  return base + '#/workspace?' + query.join('&');
}

async function coreOpen(cfg, state, input, baseOverride) {
  const fileId = String(input.fileId || '').trim();
  if (!fileId) throw new HttpError(400, 'fileId is required');
  let teamId = String(input.teamId || '').trim();
  let pageId = String(input.pageId || '').trim();
  const file = await rpcOrThrow(cfg, 'get-file', { id: fileId });
  const team = String(file?.teamId || file?.['team-id'] || '');
  if (team && teamId && team !== teamId) throw new HttpError(400, 'Team does not own this file');
  teamId = team || teamId;
  const index = file?.data?.pagesIndex || file?.data?.['pages-index'] || {};
  const pages = pageIds(file).map((id, i) => ({ id, name: String(index[id]?.name || file.data.pages[i]?.name || '') }));
  const pageName = String(input.pageName || '').trim();
  if (pageName) {
    const matches = pages.filter(p => p.name === pageName);
    if (matches.length !== 1 || (pageId && pageId !== matches[0].id)) {
      throw new HttpError(400, 'Page name missing, ambiguous or inconsistent. Use resolve_only and choose a page_id.');
    }
    pageId = matches[0].id;
  }
  if (pageId && !pages.some(p => p.id === pageId)) throw new HttpError(400, 'Page does not belong to this file');
  if (!pageId) pageId = pages[0]?.id || '';
  if (!teamId || !pageId) throw new HttpError(422, 'Unable to resolve Penpot team or page');
  const base = baseOverride || 'http://127.0.0.1:' + state.port + '/?dsh-embed=1';
  return {
    fileId, teamId, pageId, pages,
    url: buildWorkspaceUrl(base, teamId, fileId, pageId),
    externalUrl: buildWorkspaceUrl(cfg.penpotOrigin + '/', teamId, fileId, pageId),
  };
}

async function defaultProject(cfg) {
  const teams = await rpcOrThrow(cfg, 'get-teams');
  const list = Array.isArray(teams) ? teams : [];
  for (const team of list) {
    const projects = await rpcOrThrow(cfg, 'get-projects', { 'team-id': team.id });
    const rows = Array.isArray(projects) ? projects : [];
    if (rows.length) return { projectId: String(rows[0].id), teamId: String(team.id) };
  }
  throw new HttpError(404, 'no Penpot project found: create one in Penpot first');
}

async function coreCreateFile(cfg, input) {
  const name = String(input.name || '').trim();
  if (!name) throw new HttpError(400, 'name is required');
  let projectId = String(input.projectId || '').trim();
  if (!projectId) projectId = (await defaultProject(cfg)).projectId;
  const file = await rpcOrThrow(cfg, 'create-file', { name, 'project-id': projectId });
  invalidateList();
  return filePatch(file || {});
}

async function coreRenameFile(cfg, input) {
  const fileId = String(input.fileId || '').trim();
  const name = String(input.name || '').trim();
  if (!fileId) throw new HttpError(400, 'fileId is required');
  if (!name) throw new HttpError(400, 'name is required');
  const file = await rpcOrThrow(cfg, 'rename-file', { id: fileId, name });
  invalidateList();
  return filePatch(file || { id: fileId, name });
}

async function coreDuplicateFile(cfg, input) {
  const fileId = String(input.fileId || '').trim();
  if (!fileId) throw new HttpError(400, 'fileId is required');
  const body = { 'file-id': fileId };
  const name = String(input.name || '').trim();
  if (name) body.name = name;
  const file = await rpcOrThrow(cfg, 'duplicate-file', body);
  invalidateList();
  return filePatch(file || {});
}

async function coreDeleteFile(cfg, input) {
  const fileId = String(input.fileId || '').trim();
  if (!fileId) throw new HttpError(400, 'fileId is required');
  await rpcOrThrow(cfg, 'delete-file', { id: fileId });
  invalidateList();
  return { deleted: true, fileId };
}

const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

function safeFileName(name) {
  const cleaned = String(name || 'export').replace(/[\\/:*?"<>|\r\n]+/g, '_').replace(/\s+/g, ' ').trim();
  return (cleaned || 'export').slice(0, 120);
}

function uniquePath(dir, base, ext) {
  let candidate = path.join(dir, base + ext);
  let index = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, base + ' (' + index + ')' + ext);
    index += 1;
  }
  return candidate;
}

async function fetchTransit(cfg, command, args) {
  const token = readAccessToken(cfg);
  if (!token) throw new HttpError(401, 'Penpot access token not found');
  let url = cfg.penpotOrigin + '/api/rpc/command/' + command;
  if (args && Object.keys(args).length) url += '?' + new URLSearchParams(args).toString();
  const res = await fetch(url, { headers: { authorization: 'Token ' + token }, signal: AbortSignal.timeout(cfg.rpcTimeoutMs) });
  const text = await res.text();
  if (res.status < 200 || res.status >= 300) throw new HttpError(res.status === 404 ? 404 : 502, command + ' failed: HTTP ' + res.status + ' ' + text.slice(0, 300));
  return decodeMaybe(text);
}

function filePages(file) {
  const data = (file && file.data) || {};
  const order = Array.isArray(data.pages) ? data.pages : [];
  const index = data['pages-index'] || {};
  function pageObjects(page) {
    const objects = page && page.objects ? page.objects : {};
    return Object.keys(objects).map((key) => objects[key]).filter(Boolean);
  }
  const pages = order.map((id) => {
    const page = index[id] || index[String(id)] || {};
    return { id: String(id), name: String(page.name || ''), objects: pageObjects(page) };
  });
  return pages;
}

function rootFrames(page) {
  return page.objects
    .filter((shape) => shape && shape.type === 'frame' && shape['parent-id'] === ZERO_UUID && String(shape.id) !== ZERO_UUID)
    .filter((shape) => Number(shape.width) > 1 && Number(shape.height) > 1)
    .map((shape) => ({ id: String(shape.id), name: String(shape.name || 'frame'), width: Number(shape.width || 0), height: Number(shape.height || 0) }));
}

async function coreFileInfo(cfg, input) {
  const fileId = String(input.fileId || '').trim();
  if (!fileId) throw new HttpError(400, 'fileId is required');
  const file = await fetchTransit(cfg, 'get-file', { id: fileId });
  const pages = filePages(file).map((page) => {
    const frames = rootFrames(page);
    return { id: page.id, name: page.name, frameCount: frames.length, frames };
  });
  return { fileId, name: String((file && file.name) || ''), pages };
}

async function exportOne(cfg, cookie, payload) {
  const body = encode({
    cmd: keyword('export-shapes'),
    wait: true,
    'profile-id': uuid(payload.profileId),
    exports: [{
      'file-id': uuid(payload.fileId),
      'page-id': uuid(payload.pageId),
      'object-id': uuid(payload.objectId),
      type: keyword(payload.format),
      suffix: '',
      scale: Number(payload.scale) || 1,
      name: payload.name,
    }],
  });
  const res = await fetch(cfg.penpotOrigin + '/api/export', {
    method: 'POST',
    headers: { 'content-type': 'application/transit+json', accept: 'application/transit+json', cookie: 'auth-token=' + cookie },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(cfg.exportTimeoutMs),
  });
  const text = await res.text();
  if (res.status < 200 || res.status >= 300) throw new HttpError(502, 'export failed: HTTP ' + res.status + ' ' + text.slice(0, 400));
  const resource = decode(JSON.parse(text));
  if (!resource || !resource.uri) throw new HttpError(502, 'export returned no resource uri');
  let url = String(resource.uri);
  if (url.startsWith(cfg.penpotOrigin)) {
    /* already absolute to us */
  } else if (/^https?:/i.test(url)) {
    const parsed = new URL(url);
    url = cfg.penpotOrigin + parsed.pathname + parsed.search;
  } else {
    url = cfg.penpotOrigin + (url.startsWith('/') ? url : '/' + url);
  }
  const bin = await fetch(url, { headers: { cookie: 'auth-token=' + cookie }, signal: AbortSignal.timeout(cfg.exportTimeoutMs) });
  if (!bin.ok) throw new HttpError(502, 'download failed: HTTP ' + bin.status);
  const buf = Buffer.from(await bin.arrayBuffer());
  fs.mkdirSync(cfg.exportDir, { recursive: true });
  const target = uniquePath(cfg.exportDir, safeFileName(payload.name) || safeFileName(resource.filename), path.extname(String(resource.filename || '.' + payload.format)));
  fs.writeFileSync(target, buf);
  return {
    name: String(resource.name || payload.name),
    filename: path.basename(target),
    mtype: String(resource.mtype || ''),
    bytes: buf.length,
    path: target,
    url: BASE + '/exports/' + encodeURIComponent(path.basename(target)),
  };
}

async function coreExport(cfg, input) {
  const fileId = String(input.fileId || '').trim();
  if (!fileId) throw new HttpError(400, 'fileId is required');
  const format = String(input.format || 'png').toLowerCase();
  if (!['png', 'jpeg', 'svg'].includes(format)) throw new HttpError(400, 'format must be png, jpeg or svg');
  const scale = Math.min(Math.max(Number(input.scale) || 1, 1), 4);
  const cookie = readAuthCookie(cfg);
  if (!cookie) throw new HttpError(401, 'Penpot auth cookie not found (~/.penpot-auth.json)');
  const profile = await fetchTransit(cfg, 'get-profile', null);
  const profileId = String((profile && profile.id) || '');
  if (!profileId) throw new HttpError(502, 'could not resolve Penpot profile id');
  const file = await fetchTransit(cfg, 'get-file', { id: fileId });
  const pages = filePages(file);
  if (!pages.length) throw new HttpError(404, 'file has no pages');
  const pageId = String(input.pageId || '').trim();
  const page = pageId ? pages.find((row) => row.id === pageId) : pages[0];
  if (!page) throw new HttpError(404, 'page not found in file');
  const wanted = Array.isArray(input.objectIds) ? input.objectIds.map((id) => String(id)) : [];
  const frames = rootFrames(page);
  const targets = wanted.length
    ? wanted.map((id) => frames.find((frame) => frame.id === id) || page.objects.find((shape) => String(shape.id) === id)).filter(Boolean).map((shape) => ({ id: String(shape.id), name: String(shape.name || 'object') }))
    : frames;
  if (!targets.length) throw new HttpError(404, 'no root frames found on the selected page');
  const files = [];
  for (const target of targets) {
    files.push(await exportOne(cfg, cookie, { profileId, fileId, pageId: page.id, objectId: target.id, name: target.name, scale, format }));
  }
  return { ok: true, fileId, pageId: page.id, pageName: page.name, format, scale, count: files.length, exportDir: cfg.exportDir, files };
}

function serveExport(cfg, req, res) {
  const url = new URL(String(req.url || ''), 'http://localhost');
  const name = decodeURIComponent(url.pathname.replace(BASE + '/exports/', '')) || '';
  const target = path.join(cfg.exportDir, path.basename(name));
  if (!name || path.dirname(target) !== cfg.exportDir || !fs.existsSync(target)) {
    sendJson(res, 404, { ok: false, error: 'export not found' });
    return;
  }
  const ext = path.extname(target).toLowerCase();
  const type = ext === '.png' ? 'image/png' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.svg' ? 'image/svg+xml' : 'application/octet-stream';
  const data = fs.readFileSync(target);
  res.writeHead(200, { 'content-type': type, 'content-length': data.length, 'cache-control': 'no-store' });
  res.end(data);
}

function renderJson(value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

// Local tool-definition helper: the plugin lives outside the DSH profile, so a
// bare import of @deepseek-ai/dsh-tools would not resolve from this file. The
// registry only needs compiled JSON schemas, which we build here.
function specToJsonSchema(spec) {
  const properties = {};
  const required = [];
  for (const [key, raw] of Object.entries(spec || {})) {
    const prop = Object.assign({}, raw);
    if (prop.required === true) {
      required.push(key);
      delete prop.required;
    }
    properties[key] = prop;
  }
  const schema = { type: 'object', properties };
  if (required.length) schema.required = required;
  schema.additionalProperties = false;
  return schema;
}

function compileSchema(raw) {
  const out = { type: (raw && raw.type) || 'object' };
  const required = Array.isArray(raw && raw.required) ? raw.required.slice() : [];
  if (raw && raw.properties) {
    out.properties = {};
    for (const [key, value] of Object.entries(raw.properties)) {
      const prop = Object.assign({}, value);
      if (prop.required === true) {
        required.push(key);
        delete prop.required;
      }
      out.properties[key] = prop;
    }
  }
  if (required.length) out.required = Array.from(new Set(required));
  out.additionalProperties = raw && raw.additionalProperties !== undefined ? raw.additionalProperties : false;
  return out;
}
function defineLocalTool(options) {
  const tool = {
    name: options.name,
    description: options.description,
    parameters: specToJsonSchema(options.parameters),
    output: { schema: compileSchema(options.output.schema), render: options.output.render },
    async execute(args, exec) {
      return options.execute(args || {}, exec);
    },
  };
  if (typeof options.isConcurrencySafe === 'function') tool.isConcurrencySafe = options.isConcurrencySafe;
  return tool;
}

// ---------------------------------------------------------------- MCP bridge
// Penpot 2.17 ships a built-in "Penpot MCP Plugin". When the workspace is open it
// connects a WebSocket to the server (through this plugin's reverse proxy) and runs
// arbitrary Penpot plugin-API JavaScript on request. These helpers talk that same
// MCP server over its HTTP stream transport, so the host half can drive the live editor.
const MCP_SESSIONS = new Map();

function readTextQuiet(file) {
  try {
    return String(fs.readFileSync(file, 'utf8')).trim();
  } catch (err) {
    return '';
  }
}

// The raw token from ~/.penpot-mcp-token. Penpot never validates it: it is only
// ever the routing key of its plugin registry (clientsByToken).
function mcpBaseToken(cfg) {
  if (cfg.mcpToken) return String(cfg.mcpToken);
  return readTextQuiet(cfg.mcpTokenFile);
}

// Lane slot = <raw>-<suffix>. No lane argument, or a suffix-free lane, returns the
// raw token unchanged (this is what keeps the default single-lane setup identical).
function mcpTokenFor(cfg, lane) {
  const base = mcpBaseToken(cfg);
  if (!base) return '';
  // The lane's latest MCP socket owns the slot the host talks to.
  return (lane && LIVE_TOKENS.get(lane.id)) || (lane ? laneToken(base, lane) : base);
}

function parseSseJson(text) {
  const parts = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (line.startsWith('data:')) parts.push(line.slice(5).trim());
  }
  const payload = parts.join('');
  if (!payload) return null;
  try {
    return JSON.parse(payload);
  } catch (err) {
    return null;
  }
}

async function mcpPost(cfg, token, sessionId, body, timeoutMs) {
  // Deliberately the Penpot origin, NOT a lane proxy: the MCP stream only keys its
  // plugin registry by the query userToken, so a suffixed token reaches the lane's
  // slot from anywhere. Lane proxies exist for the browser (origin isolation, cookie
  // injection, config.js rewrite) and are one less hop for host-side MCP calls.
  const url = cfg.penpotOrigin + '/mcp/stream?userToken=' + encodeURIComponent(token);
  const budget = Number(timeoutMs) > 0 ? Number(timeoutMs) : cfg.mcpTimeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('MCP 请求超时（' + budget + 'ms）')), budget);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: Object.assign(
        { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        sessionId ? { 'mcp-session-id': sessionId } : {}
      ),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    return { status: res.status, sessionId: res.headers.get('mcp-session-id') || '', json: parseSseJson(text), text: text };
  } finally {
    clearTimeout(timer);
  }
}

async function mcpSession(cfg, token, force, laneId, timeoutMs) {
  // One HTTP session per (origin, lane, token): different lanes ride the same
  // origin but must never reuse each other's mcp-session-id.
  const key = cfg.penpotOrigin + '|' + String(laneId || '') + '|' + token.slice(-16);
  const cached = MCP_SESSIONS.get(key);
  if (cached && !force) return cached;
  const init = await mcpPost(cfg, token, '', {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'dsh-penpot', version: '0.5.0' } },
  }, timeoutMs);
  if (init.status !== 200 || !init.sessionId) {
    throw new Error('Penpot MCP 初始化失败：HTTP ' + init.status + ' ' + String(init.text || '').slice(0, 200));
  }
  await mcpPost(cfg, token, init.sessionId, { jsonrpc: '2.0', method: 'notifications/initialized' }, timeoutMs).catch(() => null);
  MCP_SESSIONS.set(key, init.sessionId);
  return init.sessionId;
}

async function mcpCall(cfg, name, args, laneOpt, opts) {
  const lane = laneOpt || null;
  const options = opts && typeof opts === 'object' ? opts : {};
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 0;
  const laneId = lane ? lane.id : '';
  const token = mcpTokenFor(cfg, lane);
  if (!token) {
    throw new Error('缺少 Penpot MCP token：在 Penpot「设置 → 集成 → MCP key」生成后写入 ' + cfg.mcpTokenFile);
  }
  let sessionId = await mcpSession(cfg, token, false, laneId, timeoutMs);
  const payload = (id) => ({ jsonrpc: '2.0', id: id, method: 'tools/call', params: { name: name, arguments: args || {} } });
  let out = await mcpPost(cfg, token, sessionId, payload(2), timeoutMs);
  if (out.status === 400 || out.status === 404) {
    sessionId = await mcpSession(cfg, token, true, laneId, timeoutMs);
    out = await mcpPost(cfg, token, sessionId, payload(3), timeoutMs);
  }
  const json = out.json || {};
  if (json.error) throw new Error('MCP 调用失败：' + ((json.error && json.error.message) || JSON.stringify(json.error)));
  const result = json.result || {};
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content
    .map((item) => (item && typeof item.text === 'string' ? item.text : ''))
    .join('\n')
    .trim();
  // Some Penpot bridges return a failed execution as a plain text block with
  // neither a result envelope nor isError. Do not present this as a successful edit.
  if (result.isError || /^Tool execution failed:/i.test(text)) throw new Error(text || 'MCP 工具返回错误');
  return { text: text, result: result };
}

// execute_code answers with {"result": ..., "log": "..."} inside a text block.
function mcpUnwrap(text) {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && Object.prototype.hasOwnProperty.call(parsed, 'result')) return parsed;
  } catch (err) {
    /* plain text answer */
  }
  return null;
}

// Status probes answer immediately when a lane has no plugin connected (the MCP
// server throws "No Penpot instance connected for user token"), so a short budget
// is enough and keeps /penpot/lanes snappy.
const MCP_PROBE_TIMEOUT_MS = 12000;

async function coreMcpStatus(cfg, laneId, runtime, timeoutMs = MCP_PROBE_TIMEOUT_MS) {
  const lane = resolveLane(cfg, laneId);
  const state = laneStateOf(runtime, lane.id);
  const out = {
    ok: true,
    lane: lane.id,
    lanePort: Number((state && state.port) || lane.port || 0),
    connected: false,
    file: '',
    fileId: '',
    page: '',
    pageId: '',
    selection: 0,
    error: '',
    tokenPresent: Boolean(mcpBaseToken(cfg)),
  };
  const probe =
    'var f = penpot.currentFile; var p = penpot.currentPage; ' +
    'return { file: f && f.name, fileId: f && f.id, page: p && p.name, pageId: p && p.id, ' +
    'selection: penpot.selection ? penpot.selection.length : 0 };';
  try {
    const answer = await mcpCall(cfg, 'execute_code', { code: probe }, lane, { timeoutMs });
    const payload = mcpUnwrap(answer.text);
    const value = payload ? payload.result : answer.text;
    if (value && typeof value === 'object') {
      out.fileId = String(value.fileId || '');
      out.pageId = String(value.pageId || '');
      out.connected = Boolean(out.fileId && out.pageId);
      if (!out.connected) out.error = 'Penpot 工作区仍在加载。';
      out.file = String(value.file || '');
      out.page = String(value.page || '');
      out.selection = Number(value.selection || 0);
    } else {
      out.error = String(value || '').slice(0, 400);
    }
  } catch (err) {
    out.error = String((err && err.message) || err);
  }
  return out;
}

async function coreRunCode(cfg, code, laneId, target) {
  const source = String(code || '');
  if (!source.trim()) throw new Error('code 不能为空');
  const lane = resolveLane(cfg, laneId);
  const answer = await mcpCall(cfg, 'execute_code', { code: guardCode(source, target) }, lane);
  const payload = mcpUnwrap(answer.text);
  const value = payload ? payload.result : answer.text;
  return {
    ok: true,
    text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    log: payload ? String(payload.log || '') : '',
  };
}

async function coreApiInfo(cfg, type, member, laneId) {
  const args = { type: String(type || '') };
  if (member) args.member = String(member);
  if (!args.type) throw new Error('type 不能为空（例如 Frame、Shape、Page、Penpot）');
  const lane = resolveLane(cfg, laneId);
  const answer = await mcpCall(cfg, 'penpot_api_info', args, lane);
  return { ok: true, text: answer.text };
}

// Every lane with its live plugin state. Each probe is a real MCP round-trip, so
// this doubles as the "which tiles are actually connected" diagnostic.
async function coreLanes(cfg, runtime, host) {
  const lanes = lanesFor(cfg);
  const hostname = (() => {
    const raw = String(host || '').split(':')[0];
    if (raw && raw !== '0.0.0.0' && raw !== '::') return raw;
    return cfg.proxyHost && cfg.proxyHost !== '0.0.0.0' ? String(cfg.proxyHost) : 'localhost';
  })();
  const rows = await Promise.all(
    lanes.map(async (lane) => {
      const state = laneStateOf(runtime, lane.id);
      const port = Number((state && state.port) || lane.port || 0);
      const row = {
        id: lane.id,
        port,
        url: port ? 'http://' + hostname + ':' + port + '/' : '',
        suffix: laneSuffix(lane),
        isDefault: Boolean(lane.isDefault),
        ready: state ? Boolean(state.ready) : true,
        error: String((state && state.error) || ''),
        connected: false,
        file: '',
        page: '',
        selection: 0,
        tokenPresent: Boolean(mcpBaseToken(cfg)),
      };
      try {
        const probe = await coreMcpStatus(cfg, lane.id, runtime);
        row.connected = Boolean(probe.connected);
        row.fileId = probe.fileId;
        row.pageId = probe.pageId;
        row.file = String(probe.file || '');
        row.page = String(probe.page || '');
        row.selection = Number(probe.selection || 0);
        row.error = row.error || String(probe.error || '');
      } catch (err) {
        row.error = row.error || String((err && err.message) || err);
      }
      return row;
    })
  );
  return { ok: true, count: rows.length, defaultLane: lanes[0] ? lanes[0].id : '', lanes: rows };
}

function createTools(cfg, runtime, bridge) {
  // runtime = [{ lane, state, proxy }]; tolerate a bare state object (older callers).
  const laneRuntime = Array.isArray(runtime) ? runtime : null;
  const primaryState =
    laneRuntime && laneRuntime[0] && laneRuntime[0].state
      ? laneRuntime[0].state
      : runtime && typeof runtime === 'object'
        ? runtime
        : { lane: DEFAULT_LANE_ID, port: cfg.proxyPort, ready: false, error: null };
  const laneState = (lane) => (laneRuntime ? laneStateOf(laneRuntime, lane.id) : null) || primaryState;
  const tools = [];

  tools.push(defineLocalTool({
    name: 'penpot_status',
    description: 'Check the built-in Penpot integration for DSH: upstream reachability, logged-in Penpot profile, and whether the same-origin iframe proxy is ready. Call this before the other penpot_* tools.',
    parameters: {
      lane: { type: 'string', description: "Optional lane id (see penpot_lanes). Defaults to the first lane; without a lanes config there is only 'default'." },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          origin: { type: 'string', required: true },
          reachable: { type: 'boolean', required: true },
          httpStatus: { type: 'integer', required: true },
          penpotError: { type: 'string', required: true },
          profileEmail: { type: 'string', required: true },
          profileName: { type: 'string', required: true },
          proxyReady: { type: 'boolean', required: true },
          sidebar: { type: 'object', additionalProperties: true, required: true },
          proxyPort: { type: 'integer', required: true },
          proxyHost: { type: 'string', required: true },
          proxyError: { type: 'string', required: true },
          accessToken: { type: 'boolean', required: true },
          authCookie: { type: 'boolean', required: true },
          lane: { type: 'string', required: true },
        },
      },
      render: (_args, value) => renderJson(value),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const status = await coreStatus(cfg, laneState(resolveLane(cfg, args && args.lane)));
      return { ...status, sidebar: { ...(bridge?.status(exec?.agent?.session?.id) || { listening: false }), frame: frameStats, origins: [...cfg.sidebarOrigins].map(origin => { try { return new URL(origin).host; } catch { return ''; } }) } };
    },
  }));

  tools.push(defineLocalTool({
    name: 'penpot_files',
    description: 'List Penpot teams and design files accessible to the configured access token, newest first. Use the returned file id with penpot_open or the file-management tools.',
    parameters: {
      refresh: { type: 'boolean', description: 'Bypass the 20s list cache and re-read from Penpot.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          count: { type: 'integer', required: true },
          teams: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
          files: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
          fetchedAt: { type: 'string', required: true },
        },
      },
      render: (_args, value) => renderJson(value),
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      return coreFiles(cfg, args.refresh === true);
    },
  }));

  tools.push(defineLocalTool({
    name: 'penpot_open',
    description: 'Open a file and page in the calling conversation’s Penpot sidebar and wait for MCP to confirm both IDs. Use resolve_only to list pages without navigating. Only connected=true confirms the target for editing.',
    parameters: {
      file_id: { type: 'string', required: true, description: 'File UUID from penpot_files.' },
      team_id: { type: 'string', description: 'Optional team UUID.' },
      page_id: { type: 'string', description: 'Page UUID. Defaults to the first page.' },
      page_name: { type: 'string', description: 'Exact, unique page name instead of page_id.' },
      lane: { type: 'string', description: 'Optional lane id from penpot_lanes.' },
      resolve_only: { type: 'boolean', description: 'Only resolve the URL and list page IDs. Does not open the sidebar.' },
      timeout_ms: { type: 'integer', minimum: 1000, maximum: 90000, description: 'Time to wait for the sidebar and MCP. Default 40000 ms.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ...Object.fromEntries(['fileId', 'teamId', 'pageId', 'lane', 'url', 'externalUrl', 'state', 'editorState', 'via', 'actualFileId', 'actualPageId', 'file', 'page', 'error']
            .map(key => [key, { type: 'string', required: true }])),
          pages: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
          ok: { type: 'boolean', required: true },
          opened: { type: 'boolean', required: true },
          connected: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => renderJson(value),
    },
    isConcurrencySafe: args => args?.resolve_only === true,
    async execute(args, exec) {
      const lane = resolveLane(cfg, args.lane);
      const state = laneState(lane);
      const target = await coreOpen(cfg, state, { fileId: args.file_id, teamId: args.team_id, pageId: args.page_id, pageName: args.page_name });
      const base = { ...target, lane: lane.id };
      if (args.resolve_only) return { ...base, ...openResult('resolved') };
      if (!state.ready) return { ...base, ...openResult('proxy_unavailable') };
      if (!mcpBaseToken(cfg)) return { ...base, ...openResult('missing_mcp') };
      const session = exec?.agent?.session?.id;
      const { fileId, teamId, pageId, externalUrl } = target;
      const result = await bridge.open(session, { lane: lane.id, port: state.port, fileId, teamId, pageId, externalUrl, url: target.url }, {
        signal: exec?.signal || exec?.abortSignal,
        timeoutMs: Math.min(90000, Math.max(1000, Number(args.timeout_ms) || 40000)),
      });
      return { ...base, ...result };
    },
  }));

  const fileSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'string', required: true },
      name: { type: 'string', required: true },
      projectId: { type: 'string' },
      teamId: { type: 'string' },
      modifiedAt: { type: 'string' },
      revn: { type: 'integer' },
    },
  };

  tools.push(defineLocalTool({
    name: 'penpot_create_file',
    description: 'Create a new design file in Penpot. Returns the new file id and name; open it with penpot_open.',
    parameters: {
      name: { type: 'string', required: true, description: 'File name (max 250 chars).' },
      project_id: { type: 'string', description: 'Target project id; defaults to the first project of the first team.' },
    },
    output: { schema: fileSchema, render: (_a, v) => renderJson(v) },
    isConcurrencySafe: () => false,
    async execute(args) {
      return coreCreateFile(cfg, { name: args.name, projectId: args.project_id });
    },
  }));

  tools.push(defineLocalTool({
    name: 'penpot_rename_file',
    description: 'Rename an existing Penpot file.',
    parameters: {
      file_id: { type: 'string', required: true, description: 'Penpot file id (uuid).' },
      name: { type: 'string', required: true, description: 'New file name (max 250 chars).' },
    },
    output: { schema: fileSchema, render: (_a, v) => renderJson(v) },
    isConcurrencySafe: () => false,
    async execute(args) {
      return coreRenameFile(cfg, { fileId: args.file_id, name: args.name });
    },
  }));

  tools.push(defineLocalTool({
    name: 'penpot_duplicate_file',
    description: 'Duplicate a Penpot file, optionally with a new name. Returns the copy, not the original.',
    parameters: {
      file_id: { type: 'string', required: true, description: 'Penpot file id (uuid) to copy.' },
      name: { type: 'string', description: 'Optional name for the copy (max 250 chars).' },
    },
    output: { schema: fileSchema, render: (_a, v) => renderJson(v) },
    isConcurrencySafe: () => false,
    async execute(args) {
      return coreDuplicateFile(cfg, { fileId: args.file_id, name: args.name });
    },
  }));

  tools.push(defineLocalTool({
    name: 'penpot_delete_file',
    description: 'Move a Penpot file to the trash (soft delete via the Penpot delete-file RPC).',
    parameters: {
      file_id: { type: 'string', required: true, description: 'Penpot file id (uuid).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          deleted: { type: 'boolean', required: true },
          fileId: { type: 'string', required: true },
        },
      },
      render: (_a, v) => renderJson(v),
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      return coreDeleteFile(cfg, { fileId: args.file_id });
    },
  }));

  tools.push(defineLocalTool({
    name: 'penpot_export',
    description: 'Export frames from a Penpot file to PNG/JPEG/SVG with Penpot\'s official exporter and save the files locally. By default exports every root frame (board) of the selected page at 2x; returns local file paths plus same-origin download URLs.',
    parameters: {
      file_id: { type: 'string', required: true, description: 'Penpot file id (uuid).' },
      page_id: { type: 'string', description: 'Page id; defaults to the first page.' },
      object_ids: { type: 'array', items: { type: 'string' }, description: 'Optional frame/object ids. Defaults to every root frame on the page.' },
      scale: { type: 'number', description: 'Export scale 1-4 (default 2).' },
      format: { type: 'string', enum: ['png', 'jpeg', 'svg'], description: 'Output format (default png).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          fileId: { type: 'string', required: true },
          pageId: { type: 'string', required: true },
          pageName: { type: 'string', required: true },
          format: { type: 'string', required: true },
          scale: { type: 'number', required: true },
          count: { type: 'integer', required: true },
          exportDir: { type: 'string', required: true },
          files: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
        },
      },
      render: (_args, value) => renderJson(value),
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      return coreExport(cfg, { fileId: args.file_id, pageId: args.page_id, objectIds: args.object_ids, scale: args.scale, format: args.format });
    },
  }));

  tools.push(defineLocalTool({
    name: 'penpot_mcp_status',
    description: "Check whether the currently open Penpot workspace is bridged to the host through Penpot's built-in MCP plugin. Reports the file, page and selection size that penpot_run_code would act on.",
    parameters: {
      lane: { type: 'string', description: "Optional lane id whose plugin slot to probe (see penpot_lanes). Defaults to the first lane." },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          connected: { type: 'boolean', required: true },
          file: { type: 'string', required: true },
          page: { type: 'string', required: true },
          fileId: { type: 'string', required: true },
          selection: { type: 'integer', required: true },
          pageId: { type: 'string', required: true },
          error: { type: 'string', required: true },
          tokenPresent: { type: 'boolean', required: true },
          lane: { type: 'string', required: true },
          lanePort: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => renderJson(value),
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      return coreMcpStatus(cfg, args && args.lane, laneRuntime);
    },
  }));

  tools.push(defineLocalTool({
    name: 'penpot_run_code',
    description: 'Run a JavaScript function body via the Penpot plugin API. First use penpot_open and check connected. Supply file_id and page_id to reject changes if the target has switched.',
    parameters: {
      code: { type: 'string', required: true, description: "JavaScript body executed in the plugin context. Use the penpot, penpotUtils and storage objects; 'return' whatever value should come back." },
      lane: { type: 'string', description: "Optional lane id (see penpot_lanes) choosing which open workspace receives the code. Defaults to the first lane, i.e. the single sidebar tile unless lanes are configured." },
      file_id: { type: 'string', description: 'Expected current file UUID. Mismatch stops before running code.' },
      page_id: { type: 'string', description: 'Expected current page UUID. Mismatch stops before running code.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          text: { type: 'string', required: true },
          log: { type: 'string', required: true },
        },
      },
      render: (_args, value) => renderJson(value),
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      return coreRunCode(cfg, args.code, args.lane, { fileId: args.file_id, pageId: args.page_id });
    },
  }));

  tools.push(defineLocalTool({
    name: 'penpot_lanes',
    description: "List the Penpot lanes: one independent editor origin + MCP plugin slot each, so several workspaces can stay open side by side on the one Penpot server. Reports port, URL, connection state and the file each lane has open.",
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          count: { type: 'integer', required: true },
          defaultLane: { type: 'string', required: true },
          lanes: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
        },
      },
      render: (_args, value) => renderJson(value),
    },
    isConcurrencySafe: () => true,
    async execute() {
      return coreLanes(cfg, laneRuntime, 'localhost');
    },
  }));

  tools.push(defineLocalTool({
    name: 'penpot_api_info',
    description: 'Read the Penpot plugin API documentation for one type (Frame, Shape, Text, Page, File, Penpot, ...) and optionally one member. Use it when unsure which method or property penpot_run_code should call.',
    parameters: {
      type: { type: 'string', required: true, description: 'API type name, for example Frame or Board.' },
      member: { type: 'string', description: 'Optional member name inside that type.' },
      lane: { type: 'string', description: 'Optional lane id (see penpot_lanes); the docs are the same for every lane.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          text: { type: 'string', required: true },
        },
      },
      render: (_args, value) => renderJson(value),
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      return coreApiInfo(cfg, args.type, args.member, args.lane);
    },
  }));

  return tools;
}

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig);
  cfg.sidebarOrigins = new Set();
  const log = (...parts) => console.log('[dsh-penpot]', ...parts);
  // One proxy origin per lane: a distinct origin gives the SPA a distinct
  // BroadcastChannel scope (its :mcp/force-disconnect broadcast is origin-scoped)
  // and the WS upgrade carries that lane's token suffix.
  const laneRuntimes = lanesFor(cfg).map((lane) => ({
    lane,
    state: { lane: lane.id, port: lane.port, ready: false, error: null },
    proxy: startProxy(cfg, log, lane),
  }));
  const primary = laneRuntimes[0];
  const runtimeOf = (lane) => laneRuntimes.find((runtime) => runtime.lane.id === lane.id) || primary;
  const stateOf = (lane) => (runtimeOf(lane) && runtimeOf(lane).state) || primary.state;
  const originOf = (req, port) => proxyOriginFor(req, port);

  ctx.effect(() => {
    for (const runtime of laneRuntimes) {
      runtime.proxy
        .start()
        .then((port) => {
          runtime.state.port = port;
          runtime.state.ready = true;
          log(
            'lane ' + runtime.lane.id + ' listening on ' + cfg.proxyHost + ':' + port + ' -> ' + cfg.penpotOrigin +
              (laneSuffix(runtime.lane) ? ' (mcp token -' + laneSuffix(runtime.lane) + ')' : ' (mcp token raw)')
          );
        })
        .catch((err) => {
          runtime.state.error = String((err && err.message) || err);
          log('lane ' + runtime.lane.id + ' proxy failed: ' + runtime.state.error);
        });
    }
    return () => Promise.all(laneRuntimes.map((runtime) => runtime.proxy.dispose()));
  });

  const route = (path, handler) => ctx.effect(() => ctx.webServer.register({ kind: 'exact', path, handler }));
  const bridge = createSidebarBridge((lane, budget) => coreMcpStatus(cfg, lane, laneRuntimes, budget), {
    // Same file, other page: switch inside the running editor instead of reloading it.
    async switchPage(command) {
      const id = JSON.stringify(String(command.pageId));
      const code = 'const f = penpot.currentFile; const page = f && ((f.pages || []).find(p => String(p.id) === ' + id + ') || ' +
        '(typeof f.getPage === "function" ? f.getPage(' + id + ') : null)); if (!page) throw new Error("page not found"); penpot.openPage(page); return true;';
      try {
        await mcpCall(cfg, 'execute_code', { code: guardCode(code, { fileId: command.fileId }) }, resolveLane(cfg, command.lane), { timeoutMs: 6000 });
        return true;
      } catch {
        return false;
      }
    },
  });
  ctx.effect(() => () => bridge.dispose());
  // Both calls are scoped by the current DSH session. No client-supplied URL
  // or code reaches the editor from this channel.
  function sidebarRoute(action) {
    route(BASE + '/sidebar/' + action, async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST required' });
      if (!/^application\/json\b/i.test(req.headers['content-type'] || '') ||
          (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
        return sendJson(res, 403, { ok: false, error: 'Same-origin JSON required' });
      }
      const ctrl = new AbortController();
      res.once('close', () => ctrl.abort());
      try {
        const body = await readJsonBody(req);
        const session = body?.sessionId;
        if (typeof session !== 'string' || !session || session.length > 256) throw new HttpError(400, 'Invalid session');
        if (action === 'listen') {
          feedStats.listens += 1;
          feedStats.last = { at: Date.now(), origin: String(req.headers.origin || ''), host: String(req.headers.host || ''), site: String(req.headers['sec-fetch-site'] || ''), dest: String(req.headers['sec-fetch-dest'] || '') };
          const reported = typeof body.origin === 'string' ? body.origin.slice(0, 200) : '';
          if (SIDEBAR_ORIGIN.test(reported)) cfg.sidebarOrigins.add(reported);
        }
        if (action === 'listen' && req.headers.origin && req.headers.origin !== 'null') {
          const origin = new URL(req.headers.origin);
          if (origin.host === req.headers.host) cfg.sidebarOrigins.add(origin.origin);
        }
        const reply = action === 'listen'
          ? { ok: true, command: await bridge.listen(session, ctrl.signal, body.client) }
          : { ok: true, result: await bridge.confirm(session, body.id, body.event) };
        if (!res.destroyed) sendJson(res, 200, reply);
      } catch (err) {
        if (!res.destroyed) sendJson(res, err.status || 500, { ok: false, error: 'Sidebar request failed' });
      }
    });
  }
  sidebarRoute('listen');
  sidebarRoute('confirm');


  route(BASE + '/status', async (req, res) => {
    const url = new URL(String(req.url || ''), 'http://localhost');
    let lane;
    try {
      lane = resolveLane(cfg, url.searchParams.get('lane') || '');
    } catch (err) {
      sendJson(res, 400, { ok: false, error: String((err && err.message) || err) });
      return;
    }
    const s = await coreStatus(cfg, stateOf(lane));
    // Flat fields for penpot_status; nested groups keep older sidebar clients working.
    sendJson(res, 200, Object.assign({}, s, {
      lane: lane.id,
      lanes: laneRuntimes.map((runtime) => ({
        id: runtime.lane.id,
        port: Number(runtime.state.port || runtime.lane.port || 0),
        url: originOf(req, Number(runtime.state.port || runtime.lane.port || 0)) + '/',
        suffix: laneSuffix(runtime.lane),
        isDefault: Boolean(runtime.lane.isDefault),
        ready: Boolean(runtime.state.ready),
        error: String(runtime.state.error || ''),
      })),
      penpot: { reachable: s.reachable, error: s.penpotError, origin: s.origin, httpStatus: s.httpStatus },
      proxy: { ready: s.proxyReady, host: s.proxyHost, port: s.proxyPort, error: s.proxyError },
      profile: { email: s.profileEmail, name: s.profileName },
    }));
  });

  route(BASE + '/lanes', async (req, res) => {
    try {
      sendJson(res, 200, await coreLanes(cfg, laneRuntimes, String((req.headers && req.headers.host) || '')));
    } catch (err) {
      sendJson(res, 200, { ok: false, count: 0, defaultLane: '', lanes: [], error: String((err && err.message) || err) });
    }
  });

  route(BASE + '/files', async (req, res) => {
    const force = /[?&]refresh=1/.test(String(req.url || ''));
    try {
      sendJson(res, 200, await coreFiles(cfg, force));
    } catch (err) {
      sendJson(res, 200, { ok: false, error: String((err && err.message) || err), code: (err && err.code) || null, teams: [], files: [] });
    }
  });

  route(BASE + '/open', async (req, res) => {
    const url = new URL(String(req.url || ''), 'http://localhost');
    try {
      const lane = resolveLane(cfg, url.searchParams.get('lane') || '');
      const laneState = stateOf(lane);
      const result = await coreOpen(
        cfg,
        laneState,
        { fileId: url.searchParams.get('fileId') || '', teamId: url.searchParams.get('teamId') || '', pageId: url.searchParams.get('pageId') || '' },
        proxyOriginFor(req, laneState.port) + '/?dsh-embed=1'
      );
      sendJson(res, 200, Object.assign({ ok: true }, result));
    } catch (err) {
      sendJson(res, (err && err.status) || 502, { ok: false, error: String((err && err.message) || err) });
    }
  });

  route(BASE + '/refresh', async (req, res) => {
    invalidateList();
    sendJson(res, 200, { ok: true });
  });

  const mutationRoute = (path, run) =>
    route(path, async (req, res) => {
      if (String(req.method || 'GET').toUpperCase() !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'POST required' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const result = await run(body || {});
        log('mutation ' + path + ' ok');
        sendJson(res, 200, { ok: true, file: result, result });
      } catch (err) {
        sendJson(res, (err && err.status) || 502, { ok: false, error: String((err && err.message) || err) });
      }
    });

  mutationRoute(BASE + '/files/create', (body) => coreCreateFile(cfg, { name: body.name, projectId: body.projectId }));
  mutationRoute(BASE + '/files/rename', (body) => coreRenameFile(cfg, { fileId: body.fileId, name: body.name }));
  mutationRoute(BASE + '/files/duplicate', (body) => coreDuplicateFile(cfg, { fileId: body.fileId, name: body.name }));
  mutationRoute(BASE + '/files/delete', (body) => coreDeleteFile(cfg, { fileId: body.fileId }));

  route(BASE + '/file-info', async (req, res) => {
    const url = new URL(String(req.url || ''), 'http://localhost');
    try {
      const info = await coreFileInfo(cfg, { fileId: url.searchParams.get('fileId') || '' });
      sendJson(res, 200, Object.assign({ ok: true }, info));
    } catch (err) {
      sendJson(res, (err && err.status) || 502, { ok: false, error: String((err && err.message) || err) });
    }
  });

  route(BASE + '/files/export', async (req, res) => {
    if (String(req.method || 'GET').toUpperCase() !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'POST required' });
      return;
    }
    // No keep-alive body bytes here: writing them implicitly sends the response
    // headers, after which sendJson can no longer set content-type/status and the
    // socket dies mid-response. A bare socket just stays quiet until the export ends.
    res.setTimeout(0);
    try {
      const body = await readJsonBody(req);
      const result = await coreExport(cfg, body || {});
      log('export ok: ' + result.count + ' file(s) into ' + result.exportDir);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, (err && err.status) || 502, { ok: false, error: String((err && err.message) || err) });
    }
  });

  route(BASE + '/exports', (req, res) => serveExport(cfg, req, res));

  route(BASE + '/mcp/status', async (req, res) => {
    const url = new URL(String(req.url || ''), 'http://localhost');
    try {
      const timeout = url.searchParams.get('quick') === '1' ? 2200 : MCP_PROBE_TIMEOUT_MS;
      sendJson(res, 200, await coreMcpStatus(cfg, url.searchParams.get('lane') || '', laneRuntimes, timeout));
    } catch (err) {
      sendJson(res, (err && err.status) || 502, { ok: false, connected: false, error: String((err && err.message) || err) });
    }
  });

  route(BASE + '/mcp/call', async (req, res) => {
    if (String(req.method || 'GET').toUpperCase() !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'POST required' });
      return;
    }
    const url = new URL(String(req.url || ''), 'http://localhost');
    try {
      const body = await readJsonBody(req);
      const lane = (body && body.lane) || url.searchParams.get('lane') || '';
      const result = await coreRunCode(cfg, (body || {}).code, lane, { fileId: body?.fileId, pageId: body?.pageId });
      sendJson(res, 200, Object.assign({ ok: true }, result));
    } catch (err) {
      sendJson(res, (err && err.status) || 502, { ok: false, error: String((err && err.message) || err) });
    }
  });

  const tools = createTools(cfg, laneRuntimes, bridge);
  for (const tool of tools) ctx.tools.register(tool);
  log('registered ' + tools.length + ' penpot_* tools across ' + laneRuntimes.length + ' lane(s): ' + laneRuntimes.map((runtime) => runtime.lane.id).join(', '));
}

export const internals = {
  startProxy,
  coreStatus,
  coreFiles,
  coreOpen,
  createTools,
  coreCreateFile,
  coreRenameFile,
  coreDuplicateFile,
  coreDeleteFile,
  coreFileInfo,
  coreExport,
  coreMcpStatus,
  coreRunCode,
  coreApiInfo,
  // lanes
  normalizeConfig,
  normalizeLanes,
  lanesFor,
  resolveLane,
  laneSuffix,
  laneToken,
  suffixUserToken,
  rewriteMcpWsUrl,
  coreLanes,
  mcpBaseToken,
  mcpTokenFor,
  mcpCall,
};
