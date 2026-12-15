// One short-lived request per agent session and editor lane. The browser can only
// receive a resolved destination. Only a host-side MCP probe can prove success.
import { randomUUID } from 'node:crypto';

export function pageIds(file) {
  const pages = file?.data?.pages;
  return Array.isArray(pages) ? pages.map(p => typeof p === 'string' ? p : p?.id).filter(Boolean) : [];
}

export function matchesTarget(target, status) {
  return Boolean(status?.connected && status.fileId && status.pageId &&
    status.lane === target.lane && status.fileId === target.fileId && status.pageId === target.pageId);
}

// Check inside execute_code, so a page switch between probe and execution cannot
// apply the supplied changes to another file. Never retry the user's code here.
export function guardCode(source, { fileId, pageId } = {}) {
  const checks = [];
  if (fileId) checks.push('String(penpot.currentFile?.id) !== ' + JSON.stringify(String(fileId)));
  if (pageId) checks.push('String(penpot.currentPage?.id) !== ' + JSON.stringify(String(pageId)));
  if (!checks.length) return source;
  return 'if (' + checks.join(' || ') + ') throw new Error("Penpot target changed. Reopen the intended file and page.");\n' + source;
}

const errors = {
  busy: '当前会话或该通道正在打开另一份文件。',
  inactive: '当前会话的侧栏没有接收请求。请切回该会话并检查侧栏插件是否已加载。',
  disabled: '侧栏中的 Penpot 页签或模型打开功能已关闭。',
  occupied: '该通道正在另一会话使用。请选择空闲通道。',
  unavailable: '侧栏未能显示 Penpot 编辑器。请检查插件和侧栏状态。',
  cancelled: '已取消打开，未确认目标。',
  timeout: '编辑器已打开，等待 Penpot MCP 连接超时。请检查登录状态和内置 MCP 设置。',
  mismatch: 'MCP 仍连接到其他文件或页面，未确认目标。',
  missing_mcp: '未配置 Penpot MCP，请检查集成设置。',
  proxy_unavailable: 'Penpot 代理未就绪。',
};

const help = {
  login: 'Penpot 编辑器需要登录。请先完成登录。',
  workspace: '已打开工作区，未找到内置 MCP 按钮。请检查 Penpot 的集成设置。',
  different: '编辑器未切换到目标页面，已停止自动连接。',
  blocked: '编辑器有弹窗或连接菜单不可用。请检查工作区。',
  online: '编辑器显示在线，MCP 仍未响应。请检查通道与集成设置。',
  requested: '已请求在此连接，但 MCP 未确认。请检查通道与集成设置。',
  hidden: '编辑器已隐藏，已暂停自动连接。',
  noframe: '侧栏没有挂载编辑器框架。请检查侧栏状态。',
  silent: '编辑器框架没有回应连接请求。请刷新侧栏页签后重试。',
};

export function openResult(state, status, opened = false, editorState, via = '') {
  const connected = state === 'connected';
  return { ok: connected || state === 'resolved', state, opened, connected, editorState: editorState || '', via: via || '',
    file: status?.file || '', page: status?.page || '',
    actualFileId: status?.fileId || '', actualPageId: status?.pageId || '', error: (state === 'timeout' && help[editorState]) || errors[state] || '' };
}

// A probe that got no answer at all. Penpot's MCP server waits for the browser
// instance holding the lane's slot, so a frame that died with its proxy looks
// exactly like this until another frame claims the slot.
function silentProbe(status) {
  return Boolean(status && status.connected === false && !status.fileId && /超时|timeout|timed out/i.test(String(status.error || '')));
}

// A single long poll is held per visible DSH client, independently of whether
// PenpotTab has mounted. Idle sessions do not probe Penpot or load any files.
export function createSidebarBridge(probe, { listenMs = 24000, retryMs = 450, deliveryMs = 9000, settleMs = 900, stuckMs = 8000, switchPage = null } = {}) {
  const clients = new Map();
  const pending = new Map();
  let closed = false;
  // Keep only the last session's phase and timing. No design content is stored.
  let last = {};
  function mark(session, phase, client) {
    const known = last.session === session ? last.client || '' : '';
    last = { session, phase, at: Date.now(), client: client || known };
  }
  function status(session) {
    const current = last.session === session && last.at;
    return { listening: clients.has(session), opening: pending.has(session), client: current ? last.client || '' : '',
      lastPhase: current ? last.phase : '', elapsedMs: current ? Date.now() - last.at : -1 };
  }

  function deliver(sessionId) {
    const job = pending.get(sessionId);
    const receiver = clients.get(sessionId)?.values().next().value;
    if (!job || !receiver || job.delivered) return;
    if (Date.now() >= job.expires) return job.finish('inactive');
    job.delivered = true;
    mark(sessionId, 'delivered');
    receiver({ ...job.command, expires: job.expires });
  }

  function listen(sessionId, signal, client) {
    if (closed || signal?.aborted) return Promise.resolve(null);
    return new Promise(resolve => {
      const group = clients.get(sessionId) || new Set();
      clients.set(sessionId, group);
      mark(sessionId, 'listening', String(client || '').slice(0, 32));
      const finish = command => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        group.delete(finish);
        if (!group.size && clients.get(sessionId) === group) clients.delete(sessionId);
        resolve(command);
      };
      const cancel = () => { mark(sessionId, 'detached'); finish(null); };
      const timer = setTimeout(() => { mark(sessionId, 'renewing'); finish(null); }, listenMs);
      group.add(finish);
      signal?.addEventListener('abort', cancel, { once: true });
      deliver(sessionId);
    });
  }

  function open(sessionId, target, { timeoutMs = 40000, signal } = {}) {
    if (closed || signal?.aborted) return Promise.resolve(openResult('cancelled'));
    if (!sessionId) return Promise.resolve(openResult('inactive'));
    if (pending.has(sessionId) || [...pending.values()].some(j => j.command.lane === target.lane)) {
      return Promise.resolve(openResult('busy'));
    }
    const deadline = Date.now() + timeoutMs;
    const job = { command: { ...target, id: randomUUID() }, expires: Math.min(deadline, Date.now() + deliveryMs) };
    job.done = new Promise(resolve => {
      const cancel = () => job.finish('cancelled');
      job.finish = state => {
        if (pending.get(sessionId) !== job) return;
        pending.delete(sessionId);
        clearTimeout(job.timer);
        clearTimeout(job.retry);
        signal?.removeEventListener('abort', cancel);
        mark(sessionId, state === 'timeout' && job.editorState ? state + '-' + job.editorState : state);
        resolve(openResult(state, job.last, Boolean(job.mounted), job.editorState, job.via));
      };
      job.timer = setTimeout(() => job.finish(job.delivered ? 'unavailable' : 'inactive'), Math.min(timeoutMs, deliveryMs));
      signal?.addEventListener('abort', cancel, { once: true });
    });
    job.deadline = deadline;
    pending.set(sessionId, job);
    deliver(sessionId);
    return job.done;
  }

  async function verify(sessionId, job) {
    if (pending.get(sessionId) !== job) return;
    const remaining = job.deadline - Date.now();
    if (remaining <= 0) return job.finish(job.last?.connected ? 'mismatch' : 'timeout');
    try {
      job.last = await probe(job.command.lane, Math.min(remaining, 3500));
      job.checkedAt = Date.now();
    } catch { job.last = null; }
    if (pending.get(sessionId) !== job) return;
    // Count consecutive unanswered probes; any answer at all resets the count.
    job.silent = silentProbe(job.last) ? (job.silent || 0) + 1 : 0;
    if (job.last?.connected && !matchesTarget(job.command, job.last)) job.foreign = true;
    if (job.last?.tokenPresent === false) return job.finish('missing_mcp');
    if (matchesTarget(job.command, job.last)) return job.finish('connected');
    job.retry = setTimeout(() => verify(sessionId, job), retryMs);
  }

  function confirm(sessionId, id, event) {
    const job = pending.get(sessionId);
    if (!job?.delivered || job.command.id !== id) return openResult('cancelled');
    if (typeof event === 'string' && event.startsWith('editor:')) {
      const state = event.slice(7);
      if (!job.mounted) { job.editorState = state; return { connect: false }; }
      if (state !== 'available' || !job.clicked) job.editorState = state;
      const now = Date.now();
      const time = now > job.mounted + settleMs && now + 200 < job.deadline;
      // The frame is alive but not on the destination. Switch pages inside the
      // running editor when MCP already holds this file; otherwise reload it once.
      if (time && !job.reloaded && (state === 'different' || (state === 'loading' && now - (job.loadingAt || (job.loadingAt = now)) > stuckMs))) {
        job.loadingAt = 0;
        if (state === 'different' && !job.switched && switchPage && job.checkedAt && now - job.checkedAt < 5000 &&
            job.last?.connected && job.last.lane === job.command.lane && job.last.fileId === job.command.fileId) {
          job.switched = true;
          return Promise.resolve(switchPage(job.command)).then(ok => {
            if (pending.get(sessionId) !== job) return { connect: false, reload: false };
            if (ok) { job.via = 'in-place'; void verify(sessionId, job); return { connect: false, reload: false }; }
            job.reloaded = job.via = 'reload';
            return { connect: false, reload: true };
          }, () => { job.reloaded = job.via = 'reload'; return { connect: false, reload: true }; });
        }
        job.reloaded = job.via = 'reload';
        return { connect: false, reload: true };
      }
      // A frame that never answers carries no bridge, or is stuck. Reload it once.
      if (state === 'silent' && time && !job.reloaded) {
        job.reloaded = job.via = 'reload';
        return { connect: false, reload: true };
      }
      // The frame believes it is connected, but the server has no instance for this
      // plugin's token. Reload it once so a fresh frame can connect.
      if (state === 'online' && time && !job.reloaded && job.last?.connected === false && /No Penpot instance connected/i.test(job.last.error || '')) {
        job.reloaded = job.via = 'reload';
        return { connect: false, reload: true };
      }
      if (state !== 'loading') job.loadingAt = 0;
      // Only Penpot's explicit empty-slot reply, or a slot that stopped answering
      // while this frame was mounted, permits a click. A slow probe, a different
      // file, or an unknown status must not take over another tab.
      if (state === 'available' && !job.clicked && time && now - job.checkedAt < 1500) {
        const last = job.last;
        const empty = last?.connected === false && /No Penpot instance connected/i.test(last.error || '');
        const stale = !job.foreign && job.silent >= 2 && silentProbe(last);
        if (empty || stale) {
          job.clicked = true;
          return { connect: true };
        }
      }
      return { connect: false };
    }
    if (event === 'mounted' && !job.mounted) {
      job.mounted = Date.now();
      clearTimeout(job.timer);
      job.timer = setTimeout(() => job.finish(job.last?.connected ? 'mismatch' : 'timeout'), Math.max(0, job.deadline - Date.now()));
      void verify(sessionId, job);
    } else if (['disabled', 'occupied', 'unavailable', 'cancelled'].includes(event)) {
      job.finish(event);
    } else if (event !== 'mounted') return openResult('cancelled');
    return job.done;
  }

  function dispose() {
    closed = true;
    for (const group of clients.values()) for (const receive of group) receive(null);
    for (const job of pending.values()) job.finish('cancelled');
  }
  return { listen, open, confirm, dispose, status };
}
