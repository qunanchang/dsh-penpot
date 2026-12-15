// dsh-penpot browser half.
// Loaded through the DSH client ModuleLoader; registers one sidebar tab that embeds
// the Penpot editor served by the host half's same-origin reverse proxy, plus file
// management (create / rename / duplicate / delete) backed by the same host routes.
window.__ModuleLoader__.load({
  id: 'dsh-penpot',
  factory: function (require) {
    var module = { exports: {} };
    var react = require('react');
    var h = react.createElement;
    var useState = react.useState;
    var useEffect = react.useEffect;

    var LS_KEY = 'dsh-penpot:selected-file';
    var LS_LANE_KEY = 'dsh-penpot:selected-lane';
    // Reported to the host on every feed so penpot_status shows which browser half is live.
    var CLIENT_REV = '0.5.0-r6';
    var BAR = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, padding: '6px 10px', borderBottom: '1px solid var(--dsw-alias-border-1, rgba(128,128,128,0.25))', fontSize: 12, flex: '0 0 auto' };
    var BTN = { fontSize: 12, padding: '2px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-1, rgba(128,128,128,0.35))', background: 'transparent', color: 'inherit', cursor: 'pointer' };
    var ICON_BTN = { fontSize: 12, lineHeight: '18px', width: 24, height: 22, padding: 0, borderRadius: 6, border: '1px solid var(--dsw-alias-border-1, rgba(128,128,128,0.35))', background: 'transparent', color: 'inherit', cursor: 'pointer' };
    var SELECT = { flex: '1 1 auto', minWidth: 0, fontSize: 12, padding: '2px 4px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-1, rgba(128,128,128,0.35))', background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'inherit' };
    var DOT = { width: 8, height: 8, borderRadius: 8, flex: '0 0 auto', display: 'inline-block' };
    var PLACEHOLDER = { flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8, padding: 24, textAlign: 'center', fontSize: 12, opacity: 0.75, lineHeight: 1.7 };
    var MASK = { position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 30, padding: 16 };
    var DIALOG = { width: '100%', maxWidth: 340, display: 'flex', flexDirection: 'column', gap: 10, padding: 14, borderRadius: 10, background: 'var(--dsw-alias-bg-layer-1, #1f2126)', border: '1px solid var(--dsw-alias-border-1, rgba(128,128,128,0.35))', boxShadow: '0 10px 30px rgba(0,0,0,0.35)', fontSize: 12 };
    var INPUT = { width: '100%', boxSizing: 'border-box', fontSize: 12, padding: '6px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-1, rgba(128,128,128,0.35))', background: 'transparent', color: 'inherit' };
    var DIALOG_FOOT = { display: 'flex', justifyContent: 'flex-end', gap: 8 };
    var PRIMARY = { fontSize: 12, padding: '3px 12px', borderRadius: 6, border: '1px solid var(--dsw-alias-brand-primary, #4f7cff)', background: 'var(--dsw-alias-brand-primary, #4f7cff)', color: '#fff', cursor: 'pointer' };
    var DANGER = Object.assign({}, PRIMARY, { border: '1px solid #d9534f', background: '#d9534f' });

    function readSelected() {
      try {
        return window.localStorage.getItem(LS_KEY) || '';
      } catch (err) {
        return '';
      }
    }

    function writeSelected(id) {
      try {
        window.localStorage.setItem(LS_KEY, id || '');
      } catch (err) {
        /* private mode */
      }
    }

    function readLane() {
      try {
        return window.localStorage.getItem(LS_LANE_KEY) || '';
      } catch (err) {
        return '';
      }
    }

    function writeLane(id) {
      try {
        window.localStorage.setItem(LS_LANE_KEY, id || '');
      } catch (err) {
        /* private mode */
      }
    }

    // Where an editor frame points: origin, file, page and whether it carries the
    // sidebar bridge. Query order and other parameters do not matter.
    function destination(src) {
      try {
        const url = new URL(src);
        const params = new URLSearchParams(url.hash.split('?')[1] || '');
        return { origin: url.origin, file: params.get('file-id') || '', page: params.get('page-id') || '', embedded: url.searchParams.get('dsh-embed') === '1' };
      } catch (err) {
        return null;
      }
    }

    function getJson(url) {
      return fetch(url, { credentials: 'same-origin' }).then(function (res) {
        return res.json();
      });
    }

    // Optional endpoint: an older host half has no /penpot/lanes at all.
    function getJsonQuiet(url) {
      return getJson(url).catch(function () {
        return null;
      });
    }

    function postJson(url, body) {
      return fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      }).then(function (res) {
        return res.json().then(function (data) {
          if (!res.ok || !data || data.ok === false) {
            var message = (data && data.error) || 'HTTP ' + res.status;
            throw new Error(message);
          }
          return data;
        });
      });
    }

    const TAB_ID = 'dsh-penpot:design';
    const waiting = new Map();
    const panels = new Map();

    function reply(sessionId, command, event) {
      return postJson('/penpot/sidebar/confirm', { sessionId, id: command.id, event }).then(data => data.result);
    }

    function cancelDelivery(sessionId, reason) {
      const entry = waiting.get(sessionId);
      if (!entry) return;
      waiting.delete(sessionId);
      clearTimeout(entry.timer);
      reply(sessionId, entry.command, reason).catch(() => {});
    }

    // The native sidebar can mount the new tab after openTab returns. Keep the
    // target until that session's visible component takes it, never in storage.
    function deliver(sessionId) {
      const entry = waiting.get(sessionId);
      const panel = panels.get(sessionId);
      if (!entry || !panel?.visible) return;
      if (Date.now() >= entry.command.expires) return cancelDelivery(sessionId, 'cancelled');
      waiting.delete(sessionId);
      clearTimeout(entry.timer);
      panel.open(entry.command);
    }

    function requestTab(sidebar, sessionId, command) {
      const reject = reason => reply(sessionId, command, reason).catch(() => {});
      const snapshot = sidebar.getSnapshot();
      if (snapshot.sessionId !== sessionId || Date.now() >= command.expires) return reject('cancelled');
      if (snapshot.prefs?.agentOpenTools === false || sidebar.isTabEnabled?.(TAB_ID) === false) return reject('disabled');
      for (const [session, panel] of panels) {
        if (session !== sessionId && panel.lane === command.lane && panel.src) return reject('occupied');
      }
      cancelDelivery(sessionId, 'cancelled');
      const timer = setTimeout(() => cancelDelivery(sessionId, 'unavailable'), Math.max(1, command.expires - Date.now()));
      waiting.set(sessionId, { command, timer });
      try {
        sidebar.openTab({ type: TAB_ID, reveal: true }, { sessionId });
        deliver(sessionId);
      } catch { cancelDelivery(sessionId, 'unavailable'); }
    }

    function listenForOpens(sidebar) {
      if (!sidebar.getSnapshot || !sidebar.subscribeState || !sidebar.openTab) return () => {};
      let sessionId = '';
      let controller;
      let retry;
      async function listen(session, signal) {
        try {
          const res = await fetch('/penpot/sidebar/listen', {
            method: 'POST', credentials: 'same-origin', signal,
            headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: session, client: CLIENT_REV, origin: window.location.origin }),
          });
          if (!res.ok) throw new Error('Sidebar feed unavailable');
          const data = await res.json();
          if (!data.ok) throw new Error('Invalid sidebar response');
          if (!signal.aborted && data.command) requestTab(sidebar, session, data.command);
          // Re-arm on a successful response immediately. Timer throttling in a
          // background desktop window must not leave the session without a listener.
          if (!signal.aborted) void listen(session, signal);
        } catch {
          if (!signal.aborted) retry = setTimeout(() => listen(session, signal), 2500);
        }
      }
      function stop() {
        controller?.abort();
        clearTimeout(retry);
        cancelDelivery(sessionId, 'cancelled');
        sessionId = '';
      }
      function update() {
        // A background desktop window still belongs to the session the user last
        // selected. Dropping the feed while hidden left agent opens unanswered.
        const active = sidebar.getSnapshot().sessionId || '';
        if (active === sessionId) return;
        stop();
        if (!active) return;
        sessionId = active;
        controller = new AbortController();
        void listen(active, controller.signal);
      }
      const unsubscribe = sidebar.subscribeState(update);
      document.addEventListener('visibilitychange', update);
      update();
      return () => { stop(); unsubscribe(); document.removeEventListener('visibilitychange', update); };
    }

    function PenpotTab(props = {}) {
      const sessionId = props.scope?.sessionId;
      const visible = props.visible !== false;
      const en = props.ctx?.locale?.getSnapshot?.().active?.startsWith('en');
      const label = (zh, english) => en ? english : zh;
      const [editor] = useState(() => ({ seq: 0, check: 0, load: 0 }));
      const [target, setTarget] = useState(null);
      const [generation, setGeneration] = useState(0);
      const [connecting, setConnecting] = useState(false);
      const [notice, setNotice] = useState('');
      var initial = useState(readSelected);
      var selectedId = initial[0];
      var setSelectedId = initial[1];
      var statusState = useState(null);
      var status = statusState[0];
      var setStatus = statusState[1];
      var filesState = useState([]);
      var files = filesState[0];
      var setFiles = filesState[1];
      var errorState = useState('');
      var error = errorState[0];
      var setError = errorState[1];
      var busyState = useState(false);
      var busy = busyState[0];
      var setBusy = busyState[1];
      var srcState = useState('');
      var src = srcState[0];
      var setSrc = srcState[1];
      var externalState = useState('http://localhost:9001');
      var external = externalState[0];
      var setExternal = externalState[1];
      var dialogState = useState(null);
      var dialog = dialogState[0];
      var setDialog = dialogState[1];
      var dialogErrorState = useState('');
      var dialogError = dialogErrorState[0];
      var setDialogError = dialogErrorState[1];
      var submittingState = useState(false);
      var submitting = submittingState[0];
      var setSubmitting = submittingState[1];
      var exportInfoState = useState(null);
      var exportInfo = exportInfoState[0];
      var setExportInfo = exportInfoState[1];
      var exportPageState = useState('');
      var exportPage = exportPageState[0];
      var setExportPage = exportPageState[1];
      var exportScaleState = useState('2');
      var exportScale = exportScaleState[0];
      var setExportScale = exportScaleState[1];
      var exportFormatState = useState('png');
      var exportFormat = exportFormatState[0];
      var setExportFormat = exportFormatState[1];
      var exportResultState = useState(null);
      var exportResult = exportResultState[0];
      var setExportResult = exportResultState[1];
      var exportBusyState = useState(false);
      var exportBusy = exportBusyState[0];
      var setExportBusy = exportBusyState[1];
      var mcpStatusState = useState(null);
      var mcpStatus = mcpStatusState[0];
      var setMcpStatus = mcpStatusState[1];
      var mcpCodeState = useState('var p = penpot.currentPage;\nreturn { page: p && p.name, shapes: p ? p.findShapes().length : 0 };');
      var mcpCode = mcpCodeState[0];
      var setMcpCode = mcpCodeState[1];
      var mcpResultState = useState(null);
      var mcpResult = mcpResultState[0];
      var setMcpResult = mcpResultState[1];
      var mcpBusyState = useState(false);
      var mcpBusy = mcpBusyState[0];
      var setMcpBusy = mcpBusyState[1];
      var lanesState = useState([]);
      var lanes = lanesState[0];
      var setLanes = lanesState[1];
      var laneIdState = useState(readLane);
      var laneId = laneIdState[0];
      var setLaneId = laneIdState[1];

      // One lane = one proxy origin + one MCP plugin slot. Each lane can have its
      // own workspace open; the sidebar hosts exactly one of them at a time and the
      //「新窗口」button parks the others in real browser windows.
      var laneList = Array.isArray(lanes) ? lanes : [];
      var currentLane = null;
      for (var li = 0; li < laneList.length; li += 1) {
        if (laneList[li].id === laneId) {
          currentLane = laneList[li];
          break;
        }
      }
      if (!currentLane && laneList.length) currentLane = laneList[0];
      var lanePort = currentLane ? Number(currentLane.port || 0) : 0;

      function load(force) {
        const serial = ++editor.load;
        setBusy(true);
        setError('');
        // The lightweight status route includes all proxy ports. Waiting for a
        // probe of every lane here can block the very iframe needed by MCP.
        Promise.all([getJson('/penpot/status'), getJson('/penpot/files' + (force ? '?refresh=1' : ''))])
          .then(function (out) {
            if (serial !== editor.load) return;
            const health = out[0] || {};
            const listing = out[1] || {};
            const list = Array.isArray(listing.files) ? listing.files : [];
            const known = health.lanes?.length ? health.lanes : health.proxy ?
              [{ id: health.lane || 'default', port: health.proxy.port, ready: health.proxy.ready }] : [];
            setStatus(health);
            setFiles(list);
            setLanes(known);
            setLaneId(id => known.some(l => l.id === id) ? id : known[0]?.id || '');
            if (listing.ok === false && listing.error) setError(listing.error);
            setSelectedId(id => list.some(f => f.id === id) || editor.target ? id : list[0]?.id || '');
            setBusy(false);
          })
          .catch(function (err) {
            if (serial !== editor.load) return;
            setBusy(false);
            setError(String(err.message || err));
          });
      }

      function finishTarget(command, result) {
        if (editor.target !== command) return;
        editor.pending = null;
        setConnecting(false);
        setNotice(result.error || '');
        setMcpStatus({ ...result, lane: command.lane, fileId: result.actualFileId, pageId: result.actualPageId, tokenPresent: result.state !== 'missing_mcp' });
      }

      function resetTarget() {
        editor.seq++;
        editor.check++;
        clearTimeout(editor.timer);
        if (editor.pending) reply(sessionId, editor.pending, 'cancelled').catch(() => {});
        editor.pending = null;
        editor.target = null;
        setTarget(null);
        setNotice('');
        setConnecting(false);
        setMcpStatus(null);
      }

      async function openRequested(command) {
        if (submitting || exportBusy || mcpBusy || dialog) {
          reply(sessionId, command, 'unavailable').catch(() => {});
          return;
        }
        const params = new URLSearchParams({ 'team-id': command.teamId, 'file-id': command.fileId, 'page-id': command.pageId });
        // The host builds the frame URL: the sidebar's own hostname can be a custom
        // protocol host that no proxy listens on.
        const url = command.url || 'http://' + window.location.hostname + ':' + command.port + '/?dsh-embed=1#/workspace?' + params;
        const panel = panels.get(sessionId);
        if (!panel?.visible || Date.now() >= command.expires) {
          setConnecting(false);
          reply(sessionId, command, 'cancelled').catch(() => {});
          return;
        }
        resetTarget();
        editor.url = url;
        editor.target = editor.pending = command;
        setTarget(command);
        setLaneId(command.lane);
        setSelectedId(command.fileId);
        writeLane(command.lane);
        writeSelected(command.fileId);
        setExternal(command.externalUrl);
        setMcpResult(null);
        setConnecting(true);
        setError('');
        // An identical src keeps the mounted editor: a blind remount would drop
        // its state and the MCP slot it still holds. Only the host, after its own
        // probes, may ask for a reload.
        const at = destination(src);
        const to = destination(url);
        // The same destination keeps the mounted editor: a blind remount would drop
        // its state and the MCP slot it still holds. Only the host, after its own
        // probes, may ask for a reload.
        if (!at || !to || at.origin !== to.origin || at.file !== to.file || at.page !== to.page || !at.embedded) setSrc(url);
        if (status && !files.some(f => f.id === command.fileId)) load(true);
      }

      function loadMcp(attempt) {
        if (editor.pending || !selectedId) return;
        clearTimeout(editor.timer);
        const serial = ++editor.check;
        const round = typeof attempt === 'number' ? attempt : 0;
        setConnecting(true);
        getJsonQuiet('/penpot/mcp/status?quick=1&lane=' + encodeURIComponent(laneId))
          .then(data => {
            if (serial !== editor.check) return;
            const active = Boolean(data?.connected && data.fileId === selectedId && data.pageId && data.lane === laneId &&
              (!target || (data.pageId === target.pageId && data.lane === target.lane)));
            if (!active && round < 7 && data?.tokenPresent !== false && visible) {
              editor.timer = setTimeout(() => loadMcp(round + 1), Math.min(3000, 400 * (round + 1)));
              return;
            }
            setConnecting(false);
            setNotice(!active && data?.connected ? label('连接的文件或页面与目标不符，已暂停运行。', 'Wrong file or page. Execution paused.') : '');
            setMcpStatus(data?.ok !== false && data ? { ...data, connected: active } : null);
          });
      }

      useEffect(function () {
        load(false);
        return () => {
          editor.load++; editor.seq++; editor.check++; clearTimeout(editor.timer);
          const pending = editor.pending;
          // StrictMode remounts synchronously. Cancel only after a real unmount.
          if (pending) queueMicrotask(() => {
            if (!panels.has(sessionId)) reply(sessionId, pending, 'cancelled').catch(() => {});
          });
        };
      }, []);

      useEffect(function () {
        if (!sessionId) return;
        const panel = { visible, src, lane: laneId, open: openRequested, blocked: Boolean(dialog || submitting || exportBusy || mcpBusy) };
        panels.set(sessionId, panel);
        deliver(sessionId);
        return () => { if (panels.get(sessionId) === panel) panels.delete(sessionId); };
      });

      useEffect(function () {
        if (visible || !editor.pending) return;
        reply(sessionId, editor.pending, 'cancelled').catch(() => {});
      }, [visible]);

      useEffect(function () {
        if (dialog?.mode === 'mcp' && !connecting) loadMcp();
      }, [dialog?.mode]);

      // A visible tab and a committed iframe are prerequisites, not proof of MCP.
      useEffect(function () {
        if (!visible || !src || !target || editor.pending !== target) return;
        if (editor.ack === target) return;
        editor.ack = target;
        if (!editor.frame) reply(sessionId, target, 'editor:noframe').catch(() => {});
        reply(sessionId, target, 'mounted').then(result => finishTarget(target, result)).catch(() =>
          finishTarget(target, { error: label('连接中断，请重试。', 'Connection interrupted. Retry.') }));
      }, [visible, target, src, generation]);

      // Drive only our visible sidebar frame. Messages can report readiness,
      // but only the host's live probe can authorize Connect here or confirm MCP.
      useEffect(function () {
        if (!visible || !src || !target || editor.pending !== target || !editor.frame) return;
        const frame = editor.frame;
        const origin = new URL(src).origin;
        const { id, fileId, pageId } = target;
        let last = '', stopped = false, sending = false;
        const active = () => !stopped && editor.pending === target && editor.frame === frame;
        function ask(connect) {
          if (active()) frame.contentWindow?.postMessage({ type: 'dsh-penpot:editor', id, fileId, pageId, connect }, origin);
        }
        async function onMessage({ source, origin: from, data }) {
          if (!active() || source !== frame.contentWindow || from !== origin || data?.id !== id || data.type !== 'dsh-penpot:state') return;
          if (sending || (data.state === last && last !== 'available')) return;
          sending = true;
          try {
            const grant = await reply(sessionId, target, 'editor:' + data.state);
            last = data.state;
            clearTimeout(silence);
            if (grant?.reload) { editor.ack = null; setGeneration(n => n + 1); return; }
            if (grant?.connect && !panels.get(sessionId)?.blocked) ask(true);
          } catch { /* The bounded MCP probe remains authoritative. */ }
          finally { sending = false; }
        }
        const silence = setTimeout(() => {
          if (last) return;
          reply(sessionId, target, 'editor:silent')
            .then(grant => { if (grant?.reload) { editor.ack = null; setGeneration(n => n + 1); } })
            .catch(() => {});
        }, 4000);
        window.addEventListener('message', onMessage);
        const timer = setInterval(() => ask(false), 500);
        return () => { stopped = true; clearTimeout(silence); clearInterval(timer); window.removeEventListener('message', onMessage); };
      }, [visible, connecting, target, src, generation]);

      const current = files.find(f => f.id === selectedId);
      useEffect(function () {
        if (editor.target || !current || !lanePort || !visible) return;
        const serial = ++editor.seq;
        const query = '?fileId=' + encodeURIComponent(current.id) + '&teamId=' + encodeURIComponent(current.teamId || '') + '&lane=' + encodeURIComponent(laneId);
        writeSelected(current.id);
        setConnecting(true);
        getJson('/penpot/open' + query).then(data => {
          if (serial !== editor.seq) return;
          if (!data?.ok || !data.url) throw new Error(data?.error || 'Penpot workspace unavailable');
          setExternal(data.externalUrl || data.origin || '');
          setSrc(data.url);
          loadMcp(0);
        }).catch(err => {
          if (serial !== editor.seq) return;
          setConnecting(false);
          setError(String(err.message || err));
        });
      }, [current?.id, current?.teamId, laneId, lanePort, visible, target, generation]);

      var penpot = (status && status.penpot) || {};
      var proxy = currentLane || (status && status.proxy) || {};
      var dotColor = !status ? 'rgba(128,128,128,0.6)' : penpot.reachable ? '#2ecc71' : '#e74c3c';
      const ready = Boolean(!connecting && mcpStatus?.connected && mcpStatus.fileId === selectedId && mcpStatus.lane === laneId &&
        (!target || (mcpStatus.pageId === target.pageId && mcpStatus.lane === target.lane)));
      const badge = connecting ? label('正在连接 MCP…', 'Connecting to MCP…')
        : ready ? 'MCP · ' + mcpStatus.file + ' / ' + mcpStatus.page
        : notice || label('MCP 未连接，点击查看', 'MCP disconnected. Click for details.');
      const light = connecting ? 'var(--dsw-alias-brand-primary)' : ready ? 'var(--dsw-alias-state-success-primary, #2ecc71)' : 'var(--dsw-alias-state-warn-primary, #e67e22)';
      function reconnect() {
        if (connecting || !src) return;
        setNotice('');
        setMcpStatus(null);
        if (target) {
          setSrc(editor.url);
          loadMcp(0);
        }
        setGeneration(n => n + 1);
      }
      var canMutate = Boolean(current) && !busy && !submitting && proxy.ready;

      function openDialog(mode) {
        setDialogError('');
        if (mode === 'create') setDialog({ mode: mode, name: '' });
        else if (mode === 'rename' && current) setDialog({ mode: mode, name: current.name });
        else if (mode === 'duplicate' && current) setDialog({ mode: mode, name: current.name + ' 副本' });
        else if (mode === 'delete' && current) setDialog({ mode: mode, name: current.name });
        else if (mode === 'mcp') {
          setDialog({ mode: mode, name: current ? current.name : '' });
          setMcpResult(null);
        }
        else if (mode === 'export' && current) {
          setDialog({ mode: mode, name: current.name });
          setExportInfo(null);
          setExportResult(null);
          setExportPage('');
          setExportBusy(true);
          getJson('/penpot/file-info?fileId=' + encodeURIComponent(current.id))
            .then(function (data) {
              setExportBusy(false);
              if (!data || data.ok === false) {
                setDialogError((data && data.error) || '读取页面失败');
                return;
              }
              setExportInfo(data);
              if (data.pages && data.pages.length) setExportPage(data.pages[0].id);
            })
            .catch(function (err) {
              setExportBusy(false);
              setDialogError(String((err && err.message) || err));
            });
        }
      }

      function closeDialog() {
        setDialog(null);
        setDialogError('');
      }

      function runExport() {
        if (!current || exportBusy) return;
        setExportBusy(true);
        setDialogError('');
        setExportResult(null);
        postJson('/penpot/files/export', {
          fileId: current.id,
          pageId: exportPage || undefined,
          scale: Number(exportScale) || 2,
          format: exportFormat,
        })
          .then(function (data) {
            setExportBusy(false);
            setExportResult(data);
          })
          .catch(function (err) {
            setExportBusy(false);
            setDialogError(String((err && err.message) || err));
          });
      }

      function runMcpCode() {
        if (mcpBusy || !ready) return;
        var code = String(mcpCode || '');
        if (!code.trim()) {
          setDialogError('代码不能为空');
          return;
        }
        setMcpBusy(true);
        setDialogError('');
        setMcpResult(null);
        postJson('/penpot/mcp/call', { code, lane: laneId || undefined, fileId: selectedId, pageId: target?.pageId || mcpStatus.pageId })
          .then(function (data) {
            setMcpBusy(false);
            setMcpResult(data);
            loadMcp();
          })
          .catch(function (err) {
            setMcpBusy(false);
            setDialogError(String((err && err.message) || err));
          });
      }

      function submitDialog() {
        if (!dialog || submitting) return;
        var body = {};
        if (dialog.mode === 'create' || dialog.mode === 'rename' || dialog.mode === 'duplicate') {
          var name = String(dialog.name || '').trim();
          if (!name) {
            setDialogError('名字不能为空');
            return;
          }
          body.name = name;
        }
        if (dialog.mode !== 'create' && current) body.fileId = current.id;
        var url = '/penpot/files/' + dialog.mode;
        setSubmitting(true);
        setDialogError('');
        postJson(url, body)
          .then(function (data) {
            var created = data && data.file ? data.file : null;
            setSubmitting(false);
            setDialog(null);
            if (dialog.mode !== 'rename') resetTarget();
            if (dialog.mode === 'delete') {
              writeSelected('');
              setSelectedId('');
              setSrc('');
            }
            load(true);
            if (created && created.id) setSelectedId(created.id);
          })
          .catch(function (err) {
            setSubmitting(false);
            setDialogError(String((err && err.message) || err));
          });
      }

      function chooseLane(id) {
        resetTarget();
        setLaneId(id);
        writeLane(id);
        // The editor effect re-runs (deps include laneId) and swaps the iframe to
        // that lane's origin with the current file.
      }

      function openLaneWindow() {
        if (!current || !currentLane) return;
        var url =
          'http://' + window.location.hostname + ':' + Number(currentLane.port || 0) + '/#/workspace' +
          '?team-id=' + encodeURIComponent(current.teamId || '') +
          '&file-id=' + encodeURIComponent(current.id);
        // Named target: reopening the same lane reuses its window instead of piling up.
        var win = window.open(url, 'dsh-penpot-lane-' + currentLane.id);
        if (win && typeof win.focus === 'function') win.focus();
      }

      var options = files.map(function (file) {
        return h('option', { key: file.id, value: file.id }, file.name + (file.projectName ? '  ·  ' + file.projectName : ''));
      });
      if (target && !current) options.unshift(h('option', { key: target.fileId, value: target.fileId }, mcpStatus?.file || label('正在读取文件…', 'Loading file…')));
      if (!options.length) options = [h('option', { key: 'none', value: '' }, busy ? '读取文件列表…' : '暂无可用文件')];

      var body;
      if (error && !target) {
        body = h(
          'div',
          { style: PLACEHOLDER },
          h('div', { style: { color: 'var(--dsw-alias-state-warn-primary, #e67e22)', fontWeight: 600 } }, 'Penpot 读取失败'),
          h('div', null, error),
          h('div', null, '检查 Penpot 容器是否在运行：docker compose up -d（默认 http://localhost:9001），以及 access token 是否仍在 ~/.penpot-access-token。'),
          h('a', { href: external, target: '_blank', rel: 'noreferrer', style: BTN }, '直接打开 Penpot')
        );
      } else if (!status && !target) {
        body = h('div', { style: PLACEHOLDER }, busy ? '正在连接 Penpot…' : '等待状态…');
      } else if (!proxy.ready && !target) {
        body = h(
          'div',
          { style: PLACEHOLDER },
          h('div', { style: { fontWeight: 600 } }, '反代未就绪'),
          h('div', null, '宿主侧代理端口没有起来：' + (proxy.error || '未知原因')),
          h('div', null, '端口 9002-9006 可能都被占用，或 Penpot 不可达。')
        );
      } else if (!penpot.reachable && !target) {
        body = h(
          'div',
          { style: PLACEHOLDER },
          h('div', { style: { fontWeight: 600 } }, 'Penpot 后端没有响应'),
          h('div', null, '目标 ' + (penpot.origin || 'http://localhost:9001') + '：' + (penpot.error || '无响应')),
          h('div', null, 'docker compose up -d 之后点右上角「刷新」。')
        );
      } else if (!src) {
        body = h(
          'div',
          { style: PLACEHOLDER },
          h('div', { style: { fontWeight: 600 } }, '选一个文件开始编辑'),
          h('div', null, files.length ? '在上方下拉框里选择文件，或点 ＋ 新建一个。' : '当前账号下没有可编辑文件，点 ＋ 新建一个。')
        );
      } else {
        body = h('iframe', {
          key: src + ':' + generation,
          src: src,
          referrerPolicy: 'origin',
          ref: frame => { editor.frame = frame; },
          title: 'Penpot',
          style: { flex: '1 1 auto', width: '100%', minHeight: 0, border: 0, background: '#fff' },
          allow: 'clipboard-read; clipboard-write; fullscreen',
        });
      }

      var dialogNode = null;
      if (dialog) {
        var isDelete = dialog.mode === 'delete';
        var isExport = dialog.mode === 'export';
        var isMcp = dialog.mode === 'mcp';
        var titleText = isMcp
          ? 'Penpot MCP · 在当前文件里跑代码'
          : isExport
          ? '导出画板 PNG'
          : dialog.mode === 'create'
            ? '新建 Penpot 文件'
            : dialog.mode === 'rename'
              ? '重命名文件'
              : dialog.mode === 'duplicate'
                ? '复制文件'
                : '删除文件';
        var field;
        if (isMcp) {
          var mcpLine = connecting ? badge : ready
            ? '已连接  ·  ' + (mcpStatus.file || '未打开文件') + (mcpStatus.page ? '  /  ' + mcpStatus.page : '')
            : notice || (mcpStatus?.tokenPresent === false
              ? label('请先配置 Penpot MCP 集成。', 'Configure Penpot MCP first.')
              : label('尚未连接到所选文件。可重新连接或刷新状态。', 'The selected file is not connected. Reconnect or refresh status.'));
          field = h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, lineHeight: 1.6 } },
              h('span', { style: Object.assign({}, DOT, { background: light }) }),
              h('span', null, mcpLine)),
            laneList.length > 1
              ? h('div', { style: { opacity: 0.7 } }, '车道：' + (laneId || 'default') + '（端口 ' + (currentLane ? currentLane.port : '?') + '）')
              : null,
            h('textarea', {
              style: Object.assign({}, INPUT, { minHeight: 96, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', resize: 'vertical' }),
              value: mcpCode,
              spellCheck: false,
              onChange: function (event) { setMcpCode(event.target.value); },
            }),
            h('div', { style: { opacity: 0.7, lineHeight: 1.6 } }, '代码按函数体执行，可用 penpot / penpotUtils / storage，return 的值会返回。'),
            mcpResult && mcpResult.text
              ? h('pre', { style: { margin: 0, maxHeight: 200, overflow: 'auto', padding: 8, borderRadius: 6, background: 'rgba(0,0,0,0.25)', fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-all' } }, mcpResult.text)
              : null,
            mcpResult && mcpResult.log
              ? h('pre', { style: { margin: 0, maxHeight: 100, overflow: 'auto', padding: 8, borderRadius: 6, background: 'rgba(0,0,0,0.18)', fontSize: 11, whiteSpace: 'pre-wrap' } }, mcpResult.log)
              : null,
            mcpBusy ? h('div', { style: { opacity: 0.75 } }, '执行中…') : null
          );
        } else if (isExport) {
          var pageOptions = ((exportInfo && exportInfo.pages) || []).map(function (page) {
            return h('option', { key: page.id, value: page.id }, page.name + '（' + page.frameCount + ' 板）');
          });
          if (!pageOptions.length) pageOptions = [h('option', { key: 'none', value: '' }, exportBusy ? '读取页面…' : '没有可导出的页面')];
          var fileList = null;
          if (exportResult && Array.isArray(exportResult.files) && exportResult.files.length) {
            fileList = h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 180, overflowY: 'auto' } },
              h('div', { style: { opacity: 0.8 } }, '已导出 ' + exportResult.count + ' 张 · ' + (exportResult.exportDir || '')),
              exportResult.files.map(function (file) {
                return h(
                  'a',
                  {
                    key: file.url || file.path,
                    href: file.url,
                    target: '_blank',
                    rel: 'noreferrer',
                    style: { color: 'var(--dsw-alias-brand-primary, #4f7cff)', textDecoration: 'none', lineHeight: 1.6 },
                  },
                  file.filename + '  ·  ' + Math.round((file.bytes || 0) / 1024) + ' KB'
                );
              })
            );
          }
          field = h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            h('div', { style: { lineHeight: 1.7 } }, '文件：' + (dialog.name || '')),
            exportInfo ? h('div', { style: { opacity: 0.75 } }, '共 ' + exportInfo.pages.length + ' 页') : null,
            h('label', { style: { display: 'flex', flexDirection: 'column', gap: 3 } }, '页面', h('select', {
              style: SELECT,
              value: exportPage,
              onChange: function (event) {
                setExportPage(event.target.value);
                setExportResult(null);
              },
            }, pageOptions)),
            h(
              'div',
              { style: { display: 'flex', gap: 8 } },
              h('label', { style: { display: 'flex', flexDirection: 'column', gap: 3, flex: '1 1 0' } }, '倍率',
                h('select', { style: SELECT, value: exportScale, onChange: function (event) { setExportScale(event.target.value); setExportResult(null); } },
                  ['1', '2', '3', '4'].map(function (value) { return h('option', { key: value, value: value }, value + 'x'); }))),
              h('label', { style: { display: 'flex', flexDirection: 'column', gap: 3, flex: '1 1 0' } }, '格式',
                h('select', { style: SELECT, value: exportFormat, onChange: function (event) { setExportFormat(event.target.value); setExportResult(null); } },
                  ['png', 'jpeg', 'svg'].map(function (value) { return h('option', { key: value, value: value }, value.toUpperCase()); })))
            ),
            fileList,
            exportBusy ? h('div', { style: { opacity: 0.75 } }, exportResult ? '导出中…' : '导出中，较大的画板可能要几十秒…') : null
          );
        } else if (isDelete) {
          field = h('div', { style: { lineHeight: 1.7 } }, '把「' + dialog.name + '」移到回收站？文件仍在 Penpot 的已删除里，可在 Penpot 里恢复。');
        } else {
          field = h('input', {
            style: INPUT,
            value: dialog.name,
            autoFocus: true,
            placeholder: '文件名字',
            onChange: function (event) {
              setDialog({ mode: dialog.mode, name: event.target.value });
            },
            onKeyDown: function (event) {
              if (event.key === 'Enter') submitDialog();
              if (event.key === 'Escape') closeDialog();
            },
          });
        }
        var footButtons = isMcp
          ? [
              h('button', { type: 'button', style: BTN, onClick: closeDialog, disabled: mcpBusy }, '关闭'),
              h('button', { type: 'button', style: BTN, onClick: loadMcp, disabled: mcpBusy || connecting }, label('刷新状态', 'Check status')),
              !ready && h('button', { type: 'button', style: BTN, onClick: reconnect, disabled: connecting || !src || mcpBusy }, label('重新连接', 'Reconnect')),
              h('button', { type: 'button', style: PRIMARY, onClick: runMcpCode, disabled: mcpBusy || !ready }, mcpBusy ? '执行中…' : '运行'),
            ]
          : isExport
          ? [
              h('button', { type: 'button', style: BTN, onClick: closeDialog, disabled: exportBusy }, '关闭'),
              h('button', { type: 'button', style: BTN, onClick: runExport, disabled: exportBusy || !exportInfo }, exportResult ? '再次导出' : '开始导出'),
            ]
          : [
              h('button', { type: 'button', style: BTN, onClick: closeDialog, disabled: submitting }, '取消'),
              h('button', { type: 'button', style: isDelete ? DANGER : PRIMARY, onClick: submitDialog, disabled: submitting }, submitting ? '处理中…' : isDelete ? '删除' : '确定'),
            ];
        dialogNode = h(
          'div',
          { style: MASK, role: 'dialog', 'aria-modal': 'true' },
          h(
            'div',
            { style: DIALOG },
            h('div', { style: { fontWeight: 600, fontSize: 13 } }, titleText),
            field,
            dialogError ? h('div', { style: { color: '#e74c3c' } }, dialogError) : null,
            h('div', { style: DIALOG_FOOT }, footButtons)
          )
        );
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, overflow: 'hidden', position: 'relative' } },
        h(
          'div',
          { style: BAR },
          h('span', { style: Object.assign({}, DOT, { background: dotColor }), title: penpot.reachable ? 'Penpot 在线' : 'Penpot 离线' }),
          h('span', { style: { fontWeight: 600, flex: '0 0 auto' } }, 'Penpot'),
          laneList.length > 1
            ? h(
                'select',
                {
                  style: Object.assign({}, SELECT, { flex: '0 0 auto', maxWidth: 96 }),
                  value: laneId,
                  title: '车道：每条车道一个独立代理端口 + 独立 MCP 插件槽',
                  'aria-label': '车道',
                  onChange: function (event) {
                    chooseLane(event.target.value);
                  },
                },
                laneList.map(function (lane) {
                  return h('option', { key: lane.id, value: lane.id }, lane.id + (lane.connected ? ' ●' : ''));
                })
              )
            : null,
          h(
            'select',
            {
              style: SELECT,
              value: selectedId,
              'aria-label': label('Penpot 文件', 'Penpot file'),
              onChange: function (event) {
                resetTarget();
                setSelectedId(event.target.value);
              },
            },
            options
          ),
          h('button', { type: 'button', style: ICON_BTN, title: '新建文件', 'aria-label': '新建文件', onClick: function () { openDialog('create'); }, disabled: busy || submitting }, '＋'),
          h('button', { type: 'button', style: ICON_BTN, title: '重命名当前文件', 'aria-label': '重命名当前文件', onClick: function () { openDialog('rename'); }, disabled: !canMutate }, '✎'),
          h('button', { type: 'button', style: ICON_BTN, title: '复制当前文件', 'aria-label': '复制当前文件', onClick: function () { openDialog('duplicate'); }, disabled: !canMutate }, '⧉'),
          h('button', { type: 'button', style: ICON_BTN, title: '删除当前文件', 'aria-label': '删除当前文件', onClick: function () { openDialog('delete'); }, disabled: !canMutate }, '🗑'),
          h('button', { type: 'button', style: Object.assign({}, BTN, { display: 'inline-flex', alignItems: 'center', gap: 4 }), title: badge, 'aria-label': badge, onClick: function () { openDialog('mcp'); } },
            h('span', { style: Object.assign({}, DOT, { background: light }) }),
            'MCP'),
          h('button', { type: 'button', style: BTN, title: '导出当前文件的画板 PNG', onClick: function () { openDialog('export'); }, disabled: !canMutate }, '导出'),
          h('button', { type: 'button', style: BTN, onClick: function () { load(true); }, disabled: busy }, busy ? '…' : '刷新'),
          h('button', { type: 'button', style: BTN, title: '在独立浏览器窗口打开当前车道（多条车道可各自常驻）', onClick: openLaneWindow, disabled: !current || !currentLane }, '新窗口'),
          h('a', { style: Object.assign({}, BTN, { textDecoration: 'none' }), href: external, target: '_blank', rel: 'noreferrer' }, '外部打开')
        ),
        (ready || connecting) && h('div', { role: 'status', style: { padding: '3px 10px', fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flexShrink: 0 } },
          connecting ? badge : label('MCP 已连接 · ', 'MCP connected · ') + mcpStatus.file + ' / ' + mcpStatus.page),
        connecting && h('progress', { 'aria-label': badge, style: { height: 3, width: '100%', flexShrink: 0, accentColor: 'var(--dsw-alias-brand-primary)' } }),
        notice && h('div', { role: 'status', style: { padding: '5px 10px', fontSize: 12, color: 'var(--dsw-alias-state-warn-primary)' } }, notice, ' ',
          h('button', { type: 'button', style: BTN, onClick: reconnect, disabled: connecting || !src }, label('重新连接', 'Reconnect'))),
        h('div', { style: { flex: '1 1 auto', minHeight: 0, display: 'flex', overflow: 'hidden' } }, body),
        dialogNode
      );
    }

    function PenpotIcon(size) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: 3, y: 3, width: 18, height: 18, rx: 4, stroke: 'currentColor', strokeWidth: 1.6 }),
        h('path', { d: 'M8 16.5V7.5h4.2a3 3 0 0 1 0 6H10', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' })
      );
    }

    function apply(ctx) {
      // Activate the module even if Better Sidebar is still starting or reloading.
      // The injection scope owns the tab and disposes it on service replacement.
      ctx.inject(['betterSidebar'], function (scope) {
        scope.effect(() => {
          const unregister = scope.betterSidebar.registerTab({
            id: TAB_ID,
            title: function () {
              return 'Penpot';
            },
            description: function () {
              return '打开设计文件、连接 MCP、编辑画布和导出画板';
            },
            icon: function (size) {
              return PenpotIcon(size);
            },
            order: 60,
            dedupeKey: function () {
              return 'dsh-penpot:design';
            },
            component: PenpotTab,
          });
          const stop = listenForOpens(scope.betterSidebar);
          return () => { stop(); unregister(); };
        });
      });
    }

    module.exports.apply = apply;
    module.exports.inject = [];
    module.exports.PenpotTab = PenpotTab;
    return module.exports;
  },
});
