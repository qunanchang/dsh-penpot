// Loaded only in the editor frame requested by the DSH sidebar. This adapter
// handles Penpot 2.17's built-in Connect here control. It cannot run user code.
// The host passes the sidebar origins it has verified. The frame navigation
// itself carries no Referer, so that list is the only parent check.
export function installEditorBridge(allowed) {
  if (window.parent === window || !Array.isArray(allowed) || !allowed.length) return;
  const origins = new Set(allowed.map(String));
  const buttonSelector = 'button[data-testid="mcp-btn"][data-tool="mcp"]';
  const itemSelector = '[class~="main_ui_workspace_top_toolbar__mcp-menu-item"]';
  const onlineSelector = '[class~="main_ui_workspace_top_toolbar__connected"]';
  let lastId = '';

  function inspectEditor(data) {
    // No visibility check: the host authorizes every click, and an agent must be
    // able to connect while the desktop window is in the background.
    const [route, query] = location.hash.split('?');
    if (route.startsWith('#/auth') || route.includes('/login')) return 'login';
    if (route !== '#/workspace') return 'loading';
    const params = new URLSearchParams(query);
    if (params.get('file-id') !== data.fileId || params.get('page-id') !== data.pageId) return 'different';
    const button = document.querySelector(buttonSelector);
    if (!button) return 'workspace';
    if (button.querySelector(onlineSelector)) return 'online';
    if (button.disabled || document.querySelector('[aria-modal="true"]')) return 'blocked';
    return 'available';
  }

  window.addEventListener('message', event => {
    const data = event.data;
    if (event.source !== window.parent || !origins.has(event.origin) || data?.type !== 'dsh-penpot:editor' || !data.id) return;
    const report = state => event.source.postMessage({ type: 'dsh-penpot:state', id: data.id, state }, event.origin);
    const state = inspectEditor(data);
    if (state !== 'available' || !data.connect || data.id === lastId) return report(state);
    lastId = data.id;
    if (!document.querySelector(itemSelector)) document.querySelector(buttonSelector).click();
    // React commits the dropdown after the click. A connected editor has an
    // informational label in its place. Never use the menu's disconnect toggle.
    setTimeout(() => {
      const item = document.querySelector(itemSelector);
      if (!item || inspectEditor(data) !== 'available') return report('blocked');
      item.click();
      report('requested');
    }, 80);
  });
}

export function embedEditor(html, origins = []) {
  const allowed = JSON.stringify(origins.map(String));
  return html.replace(/<\/body>/i, () => '<script>(' + installEditorBridge.toString() + ')(' + allowed + ');</script></body>');
}
