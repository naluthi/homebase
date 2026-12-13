// Talks to the server and holds the data every screen shares.

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function api(method, path, body) {
  let res;
  try {
    res = await fetch('/api/' + path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'X-Homebase': '1', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new HttpError(0, 'Cannot reach the server. Check that Tailscale is connected.');
  }
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) {
    if (res.status === 401 && path !== 'login') window.dispatchEvent(new Event('hb:signedout'));
    throw new HttpError(res.status, data?.error || `Request failed (${res.status}).`);
  }
  return data;
}

export const state = {
  user: null,
  board: null,        // {version, value: {groups: [...]}}
  prefs: null,        // {version, value: {accent, autoLockMin, newTab, title}}
  notes: null,        // {version, value: {text}}
  icons: [],          // names of bundled icons
  vaultExists: false,
  status: {},         // tile id -> {up, ms, code}
  system: null,
  query: '',
  editing: false,
};

const listeners = {};
export function on(event, fn) {
  (listeners[event] ||= new Set()).add(fn);
  return () => listeners[event].delete(fn);
}
export function emit(event, data) {
  for (const fn of [...(listeners[event] || [])]) fn(data);
}

export async function loadState() {
  const s = await api('GET', 'state');
  Object.assign(state, { user: s.user, board: s.board, prefs: s.prefs, notes: s.notes, icons: s.icons, vaultExists: s.vaultExists });
}

/** Saves one of state.board / state.prefs / state.notes and records the new version. */
const saveQueues = {};
export function saveDoc(key) {
  // One save at a time per document, so two quick changes never race for the same version number.
  const run = (saveQueues[key] || Promise.resolve()).then(async () => {
    const res = await api('PUT', 'doc/' + key, { version: state[key].version, value: state[key].value });
    state[key].version = res.version;
  });
  saveQueues[key] = run.catch(() => {});
  return run;
}

export function applyPrefs() {
  const prefs = state.prefs?.value || {};
  document.documentElement.dataset.accent = prefs.accent || 'blue';
  document.title = prefs.title || 'Homebase';
}
