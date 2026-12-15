import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { internals } from '../lib/index.js';
import { createSidebarBridge, guardCode, matchesTarget, pageIds } from '../lib/workspace.js';

const target = { lane: 'default', fileId: 'f1', pageId: 'p2' };
const live = { ...target, connected: true, file: '同名', page: '详情' };
function makeBridge(t, probe = async () => live, options = {}) {
  const bridge = createSidebarBridge(probe, { retryMs: 2, listenMs: 300, deliveryMs: 150, ...options });
  t.after(bridge.dispose);
  return bridge;
}

test('target matching requires both IDs and the right lane regardless of names', () => {
  for (const diff of [{fileId: 'f2'}, {pageId: 'p1'}, {lane: 'other'}, {connected: false}, {fileId: ''}]) {
    assert.equal(matchesTarget(target, { ...live, ...diff }), false);
  }
  assert.equal(matchesTarget(target, live), true);
  assert.deepEqual(pageIds({ data: { pages: ['p1', { id: 'p2' }] } }), ['p1', 'p2']);
});

test('delivery works on either side of listen, and a stale MCP file cannot win', async t => {
  let calls = 0;
  const b = makeBridge(t, async () => [null, { ...live, pageId: 'p1' }, live][calls++] || null);
  const request = b.open('s', target);
  const other = b.listen('other');
  const tab = await b.listen('s');
  assert.equal(tab.pageId, target.pageId);
  assert.equal(calls, 0);
  assert.equal((await b.confirm('other', tab.id, 'mounted')).state, 'cancelled');
  assert.equal((await b.confirm('s', 'stale', 'mounted')).state, 'cancelled');
  const result = await b.confirm('s', tab.id, 'mounted');
  assert.deepEqual(await request, result);
  assert.equal(result.state, 'connected');
  assert.equal(result.opened, true);
  assert.equal(calls, 3);
  b.dispose();
  assert.equal(await other, null);
});

test('only one receiver per command, lane contention and independent sessions', async t => {
  const b = makeBridge(t);
  const first = b.listen('s'), second = b.listen('s');
  const request = b.open('s', target);
  const cmd = await first;
  assert.equal((await b.open('s', { ...target, lane: 'lane2' })).state, 'busy');
  assert.equal((await b.open('two', target)).state, 'busy');
  assert.equal((await b.confirm('s', cmd.id, 'disabled')).state, 'disabled');
  assert.equal((await request).connected, false);
  b.dispose();
  assert.equal(await second, null);
});

test('cancellation and timeout release the lane and never replay an old request', async t => {
  const b = makeBridge(t, async () => ({ ...live, fileId: 'f2' }), { deliveryMs: 40 });
  assert.equal((await b.open('s', target, {timeoutMs: 10})).state, 'inactive');
  const abort = new AbortController();
  const waiting = b.listen('s', abort.signal);
  abort.abort();
  assert.equal(await waiting, null);
  const ctrl = new AbortController();
  const first = b.open('s', target, {signal: ctrl.signal});
  const old = await b.listen('s');
  ctrl.abort();
  assert.equal((await first).state, 'cancelled');
  const next = b.open('s', target, {timeoutMs: 55});
  const fresh = await b.listen('s');
  assert.notEqual(fresh.id, old.id);
  await b.confirm('s', fresh.id, 'mounted');
  const result = await next;
  assert.equal(result.state, 'mismatch');
  assert.equal(result.actualFileId, 'f2');
  assert.equal(result.ok, false);
});

test('probe which never resolves is still bounded and disposal unblocks pending jobs', async t => {
  const b = makeBridge(t, () => new Promise(() => {}));
  const open = b.open('s', target, {timeoutMs: 30});
  const cmd = await b.listen('s');
  const browser = b.confirm('s', cmd.id, 'mounted');
  assert.equal((await open).state, 'timeout');
  assert.equal((await browser).state, 'timeout');
  const pending = b.open('s', target);
  b.dispose();
  assert.equal((await pending).state, 'cancelled');
});

test('a page change at execution time stops the operation before the first edit', () => {
  const penpot = {currentFile: {id: 'f1'}, currentPage: {id: 'p1'}};
  const code = guardCode('penpot.edited = true;', target);
  assert.throws(() => runInNewContext(code, {penpot}), /target changed/);
  assert.equal(penpot.edited, undefined);
  penpot.currentPage.id = target.pageId;
  runInNewContext(code, {penpot});
  assert.equal(penpot.edited, true);
});

test('registered open tool resolves, validates and waits for the right session and page', async t => {
  const b = makeBridge(t);
  const cfg = internals.normalizeConfig({ penpotOrigin: 'http://penpot.invalid', mcpToken: 'fixture' });
  const state = { ready: true, port: 9100 };
  const tools = internals.createTools(cfg, [{ lane: cfg.lanes[0], state }], b);
  const tool = tools.find(x => x.name === 'penpot_open');
  const exec = {agent: {session: {id: 's'}}};
  const file = { teamId: 't1', data: { pages: ['p1', 'p2'], pagesIndex: { p1: {name: '首页'}, p2: {name: '详情'} } } };
  const saved = process.env.PENPOT_ACCESS_TOKEN;
  process.env.PENPOT_ACCESS_TOKEN = 'fixture';
  t.after(() => { if (saved === undefined) delete process.env.PENPOT_ACCESS_TOKEN; else process.env.PENPOT_ACCESS_TOKEN = saved; });
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(new URL(url).hostname, 'penpot.invalid');
    return Response.json(file);
  });
  const resolved = await tool.execute({file_id: 'f1', resolve_only: true}, exec);
  assert.equal(resolved.opened, false);
  assert.equal(resolved.pageId, 'p1');
  assert.match(resolved.url, /:9100.*page-id=p1/);
  assert.equal(resolved.pages[1].name, '详情');
  await assert.rejects(() => tool.execute({file_id: 'f1', page_id: 'p3'}, exec), /does not belong/);
  await assert.rejects(() => tool.execute({file_id: 'f1', team_id: 't2'}, exec), /does not own/);
  const waiting = b.listen('s');
  const opened = tool.execute({file_id: 'f1', page_name: '详情'}, exec);
  const tab = await waiting;
  assert.equal(tab.pageId, 'p2');
  await b.confirm('s', tab.id, 'mounted');
  const result = await opened;
  assert.equal(result.connected, true);
  for (const key of tool.output.schema.required) assert.ok(Object.hasOwn(result, key), key);
  file.data.pagesIndex.p1.name = '详情';
  await assert.rejects(() => tool.execute({file_id:'f1',page_name:'详情'},exec), /ambiguous/);
});

const silent = { connected: false, fileId: '', pageId: '', error: 'MCP 请求超时（3500ms）' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => { let resolve; return { promise: new Promise(r => { resolve = r; }), resolve: () => resolve() }; };

test('the feed reports which browser half is listening', async t => {
  const b = makeBridge(t);
  const feed = b.listen('s', undefined, '0.5.0-r2');
  assert.equal(b.status('s').client, '0.5.0-r2');
  assert.equal(b.status('other').client, '');
  b.dispose();
  assert.equal(await feed, null);
});

test('a slot that stopped answering is reconnected once, never on one timeout or a live one', async t => {
  const gates = [deferred(), deferred(), deferred()];
  let calls = 0;
  const b = makeBridge(t, async () => { const n = calls++; await gates[Math.min(n, 2)].promise; return n < 2 ? silent : live; }, { settleMs: 0 });
  const request = b.open('s', target, { timeoutMs: 5000 });
  const cmd = await b.listen('s');
  void b.confirm('s', cmd.id, 'mounted');
  while (calls < 1) await sleep(1);
  gates[0].resolve();
  while (calls < 2) await sleep(1);
  assert.deepEqual(await b.confirm('s', cmd.id, 'editor:available'), { connect: false });
  gates[1].resolve();
  while (calls < 3) await sleep(1);
  assert.deepEqual(await b.confirm('s', cmd.id, 'editor:available'), { connect: true });
  assert.deepEqual(await b.confirm('s', cmd.id, 'editor:available'), { connect: false });
  gates[2].resolve();
  const result = await request;
  assert.equal(result.state, 'connected');
  assert.equal(result.editorState, 'available');
});

test('a live instance on another target is never taken over, even when later probes go silent', async t => {
  const gates = [deferred(), deferred(), deferred()];
  let calls = 0;
  const b = makeBridge(t, async () => { const n = calls++; await gates[Math.min(n, 2)].promise; return n === 0 ? { ...live, pageId: 'p1' } : silent; }, { settleMs: 0 });
  const request = b.open('s', target, { timeoutMs: 600 });
  const cmd = await b.listen('s');
  void b.confirm('s', cmd.id, 'mounted');
  for (let n = 0; n < 3; n += 1) { while (calls < n + 1) await sleep(1); gates[n].resolve(); }
  await sleep(1);
  assert.deepEqual(await b.confirm('s', cmd.id, 'editor:available'), { connect: false });
  assert.equal((await request).state, 'timeout');
});

test('a frame that shows online while the server has no instance is reloaded once', async t => {
  const empty = { connected: false, fileId: '', pageId: '', error: 'MCP 调用失败：No Penpot instance connected for user token' };
  const b = makeBridge(t, async () => empty, { settleMs: 0 });
  const request = b.open('s', target, { timeoutMs: 600 });
  const cmd = await b.listen('s');
  void b.confirm('s', cmd.id, 'mounted');
  await sleep(2);
  assert.deepEqual(await b.confirm('s', cmd.id, 'editor:online'), { connect: false, reload: true });
  assert.deepEqual(await b.confirm('s', cmd.id, 'editor:online'), { connect: false });
  assert.equal((await request).state, 'timeout');
});

test('a silent frame is reloaded once', async t => {
  const b = makeBridge(t, async () => silent, { settleMs: 0 });
  const request = b.open('s', target, { timeoutMs: 600 });
  const cmd = await b.listen('s');
  void b.confirm('s', cmd.id, 'mounted');
  await sleep(2);
  assert.deepEqual(await b.confirm('s', cmd.id, 'editor:silent'), { connect: false, reload: true });
  assert.deepEqual(await b.confirm('s', cmd.id, 'editor:silent'), { connect: false });
  assert.equal((await request).state, 'timeout');
});

test('a frame on another page of the same file switches in place; otherwise it is reloaded once', async t => {
  const switched = [];
  const gates = [deferred(), deferred(), deferred()];
  let calls = 0;
  const b = makeBridge(t, async () => {
    const n = calls++;
    await gates[Math.min(n, 2)].promise;
    return n === 0 || !switched.length ? { ...live, pageId: 'p1' } : live;
  }, { settleMs: 0, switchPage: async command => { switched.push(command.pageId); return true; } });
  const request = b.open('s', target, { timeoutMs: 5000 });
  const cmd = await b.listen('s');
  void b.confirm('s', cmd.id, 'mounted');
  while (calls < 1) await sleep(1);
  gates[0].resolve();
  while (calls < 2) await sleep(1);
  assert.deepEqual(await b.confirm('s', cmd.id, 'editor:different'), { connect: false, reload: false });
  gates[1].resolve();
  gates[2].resolve();
  const result = await request;
  assert.equal(result.state, 'connected');
  assert.deepEqual(switched, ['p2']);
  assert.equal(result.via, 'in-place');

  const fallback = makeBridge(t, async () => ({ ...live, pageId: 'p1' }), { settleMs: 0, switchPage: async () => false });
  const second = fallback.open('s', target, { timeoutMs: 600 });
  const other = await fallback.listen('s');
  void fallback.confirm('s', other.id, 'mounted');
  await sleep(20);
  assert.deepEqual(await fallback.confirm('s', other.id, 'editor:different'), { connect: false, reload: true });
  assert.deepEqual(await fallback.confirm('s', other.id, 'editor:different'), { connect: false });
  assert.equal((await second).state, 'mismatch');
  assert.equal((await second).via, 'reload');
});

test('a frame that never leaves loading is reloaded once', async t => {
  const b = makeBridge(t, async () => silent, { settleMs: 0, stuckMs: 20 });
  const request = b.open('s', target, { timeoutMs: 600 });
  const cmd = await b.listen('s');
  void b.confirm('s', cmd.id, 'mounted');
  await sleep(2);
  assert.deepEqual(await b.confirm('s', cmd.id, 'editor:loading'), { connect: false });
  await sleep(30);
  assert.deepEqual(await b.confirm('s', cmd.id, 'editor:loading'), { connect: false, reload: true });
  assert.deepEqual(await b.confirm('s', cmd.id, 'editor:loading'), { connect: false });
  assert.equal((await request).state, 'timeout');
});
