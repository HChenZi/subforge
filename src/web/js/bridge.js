/**
 * Unified Frontend Bridge:
 * Automatically adapts between Tauri v2 Desktop WebView (`window.__TAURI_INTERNALS__`)
 * and Pure Browser mode (`subforge gui`), exposing identical API & file-picker helpers.
 */

export function isTauriDesktop() {
  return Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
}

export function getApiBase() {
  return (window.__SUBFORGE_API_BASE__ || '').replace(/\/+$/, '');
}

export function getSessionToken() {
  return window.__SUBFORGE_TOKEN__ || '';
}

export async function apiFetch(endpoint, opts = {}) {
  const headers = {
    'X-SubForge-Token': getSessionToken(),
    ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    ...(opts.headers || {}),
  };
  const res = await fetch(`${getApiBase()}${endpoint}`, {
    ...opts,
    headers,
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

export function subscribeEvents(onEvent) {
  const token = encodeURIComponent(getSessionToken());
  const es = new EventSource(`${getApiBase()}/api/events?token=${token}`);
  es.onmessage = (msg) => {
    try {
      const evt = JSON.parse(msg.data);
      onEvent(evt);
    } catch { /* ignore */ }
  };
  return es;
}

/**
 * Uses Tauri v2 native OS dialog when running in desktop shell;
 * returns null in pure browser mode so caller falls back to built-in disk browser modal.
 */
export async function pickNativePath({ directory = false, multiple = false } = {}) {
  const tauri = window.__TAURI__;
  if (tauri?.dialog?.open) {
    const selected = await tauri.dialog.open({ directory, multiple });
    if (!selected) return [];
    return Array.isArray(selected) ? selected : [selected];
  }
  return null;
}

export function listenNativeFileDrop(callback) {
  const tauri = window.__TAURI__;
  if (tauri?.window?.getCurrentWindow) {
    const win = tauri.window.getCurrentWindow();
    if (win.onDragDropEvent) {
      win.onDragDropEvent((event) => {
        if (event.payload?.type === 'drop' && Array.isArray(event.payload.paths)) {
          callback(event.payload.paths);
        }
      });
      return true;
    }
  }
  return false;
}
