import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { embedEditor, installEditorBridge } from '../lib/editor.js';

const request = { type: 'dsh-penpot:editor', id: 'job-1', fileId: 'f1', pageId: 'p2', connect: false };
const ORIGIN = 'http://localhost:9100';

function mount({ online = false, item = true, modal = false, hidden = false, allowed = [ORIGIN], route = '#/workspace?file-id=f1&page-id=p2' } = {}) {
  const timers = [];
  const posted = [];
  const listeners = [];
  let menuOpen = false;
  const button = {
    disabled: false,
    clicks: 0,
    click() { this.clicks += 1; menuOpen = true; },
    querySelector(selector) { return online && selector.includes('connected') ? {} : null; },
  };
  const menuItem = { clicks: 0, click() { this.clicks += 1; } };
  const parent = { postMessage(data, origin) { posted.push({ data, origin }); } };
  const document = {
    referrer: ORIGIN + '/',
    hidden,
    querySelector(selector) {
      if (selector.startsWith('button')) return button;
      if (selector.includes('mcp-menu-item')) return menuOpen && item ? menuItem : null;
      if (selector.includes('aria-modal')) return modal ? {} : null;
      return null;
    },
  };
  const window = { parent, addEventListener(type, fn) { if (type === 'message') listeners.push(fn); } };
  const context = {
    window, document,
    location: { hostname: 'localhost', protocol: 'http:', hash: route },
    URL, URLSearchParams,
    setTimeout: fn => { timers.push(fn); return timers.length; },
  };
  runInNewContext('(' + installEditorBridge.toString() + ')(' + JSON.stringify(allowed) + ')', context);
  const send = (data, source = parent, origin = ORIGIN) => listeners.forEach(fn => fn({ data, source, origin }));
  const lastState = () => (posted.length ? posted[posted.length - 1].data.state : '');
  return { send, button, menuItem, posted, lastState, tick: () => timers.splice(0).forEach(fn => fn()) };
}

test('only the sidebar parent on the same origin can ask for a state', () => {
  const m = mount();
  m.send(request, { postMessage() {} }, ORIGIN);
  m.send(request, undefined, 'http://evil.example');
  m.send({ ...request, type: 'other' });
  m.send({ ...request, id: '' });
  assert.equal(m.posted.length, 0);
  assert.equal(m.button.clicks, 0);
});

test('without a verified sidebar origin the bridge does not install', () => {
  const m = mount({ allowed: [] });
  m.send({ ...request, connect: true });
  m.tick();
  assert.equal(m.posted.length, 0);
  assert.equal(m.button.clicks + m.menuItem.clicks, 0);
});

test('a state report never clicks; Connect here is clicked once per authorized request', () => {
  const m = mount();
  m.send(request);
  assert.equal(m.lastState(), 'available');
  assert.equal(m.button.clicks, 0);
  m.send({ ...request, connect: true });
  assert.equal(m.button.clicks, 1);
  m.tick();
  assert.equal(m.menuItem.clicks, 1);
  assert.equal(m.lastState(), 'requested');
  m.send({ ...request, connect: true });
  m.tick();
  assert.equal(m.button.clicks, 1);
  assert.equal(m.menuItem.clicks, 1);
});

test('an online, blocked, foreign, login or loading editor is reported and never clicked', () => {
  const cases = [
    [{ online: true }, 'online'],
    [{ modal: true }, 'blocked'],
    [{ route: '#/workspace?file-id=f1&page-id=p1' }, 'different'],
    [{ route: '#/auth/login' }, 'login'],
    [{ route: '#/dashboard' }, 'loading'],
  ];
  for (const [options, state] of cases) {
    const m = mount(options);
    m.send({ ...request, connect: true });
    m.tick();
    assert.equal(m.lastState(), state);
    assert.equal(m.button.clicks + m.menuItem.clicks, 0);
  }
});

test('a missing Connect here item is reported as blocked after the menu opens', () => {
  const m = mount({ item: false });
  m.send({ ...request, connect: true });
  m.tick();
  assert.equal(m.button.clicks, 1);
  assert.equal(m.lastState(), 'blocked');
});

test('a background window can still report and connect', () => {
  const m = mount({ hidden: true });
  m.send(request);
  assert.equal(m.lastState(), 'available');
  m.send({ ...request, connect: true });
  m.tick();
  assert.equal(m.menuItem.clicks, 1);
  assert.equal(m.lastState(), 'requested');
});

test('the bridge is injected once, before the closing body tag', () => {
  const html = embedEditor('<html><body><div id="app"></div></body></html>', [ORIGIN]);
  assert.ok(html.startsWith('<html><body><div id="app"></div><script>(function installEditorBridge(allowed)'));
  assert.ok(html.endsWith('})(' + JSON.stringify([ORIGIN]) + ');</script></body></html>'));
  assert.match(embedEditor('<body></body>'), /\)\(\[\]\);<\/script><\/body>/);
  assert.equal(html.match(/<script>/g).length, 1);
});
