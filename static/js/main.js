// Entry point: decides between sign-in and the dashboard, draws the frame, routes between screens.
import { api, state, on, emit, loadState, applyPrefs } from './api.js';
import { h, icon, toast } from './dom.js';
import { loginView, setupView } from './auth.js';
import { openSettings } from './settings.js';
import * as apps from './apps.js';
import * as vault from './vault.js';
import * as notes from './notes.js';
import * as system from './system.js';

const app = document.getElementById('app');
const VIEWS = {
  apps: { label: 'Apps', icon: 'grid', module: apps, search: 'Search apps…' },
  vault: { label: 'Vault', icon: 'lock', module: vault, search: 'Search the vault…' },
  notes: { label: 'Notes', icon: 'note', module: notes, search: null },
  system: { label: 'System', icon: 'activity', module: system, search: null },
};

let view = null, unmount = null, timers = [], shell = null, signedIn = false;

async function boot() {
  let session;
  try {
    session = await api('GET', 'session');
  } catch (err) {
    app.replaceChildren(h('div', { class: 'auth' }, h('div', { class: 'auth-card' },
      h('h1', null, 'Cannot reach Homebase'), h('p', { class: 'sub' }, err.message),
      h('button', { class: 'btn primary', type: 'button', onclick: () => location.reload() }, 'Try again'))));
    return;
  }
  if (!session.authenticated) return showAuth(session.setup);
  try {
    await loadState();
  } catch (err) {
    if (err.status !== 401) toast(err.message, 'bad');
    return;
  }
  signedIn = true;
  applyPrefs();
  drawShell();
  route();
  startPolling();
}

function showAuth(setup) {
  signedIn = false;
  stopPolling();
  unmount?.();
  unmount = null;
  view = null;
  shell = null;
  vault.lock();
  document.querySelectorAll('dialog').forEach((d) => d.close());
  document.title = 'Homebase';
  app.replaceChildren(setup ? setupView(boot) : loginView(boot));
}

window.addEventListener('hb:signedout', () => { if (signedIn) showAuth(false); });

// ── frame ───────────────────────────────────────────────────────────────────
function drawShell() {
  const tabs = (cls) => h('nav', { class: cls, 'aria-label': 'Sections' }, Object.entries(VIEWS).map(([id, v]) =>
    h('a', { class: 'tab', href: `#/${id}`, data: { view: id } }, icon(v.icon), v.label)));

  const search = h('input', { class: 'input', type: 'search', placeholder: 'Search…', 'aria-label': 'Search', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
  search.addEventListener('input', () => { state.query = search.value; emit('query'); });
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') emit('enter');
    if (e.key === 'Escape') { search.value = ''; state.query = ''; emit('query'); search.blur(); }
  });

  const editBtn = h('button', { class: 'btn hide-sm', type: 'button', onclick: () => { state.editing = !state.editing; emit('editing'); } }, icon('edit'), 'Edit');
  const editBtnSmall = h('button', { class: 'btn icon show-sm', type: 'button', title: 'Edit apps', 'aria-label': 'Edit apps', onclick: () => { state.editing = !state.editing; emit('editing'); } }, icon('edit'));
  const refreshBtn = h('button', { class: 'btn icon hide-sm', type: 'button', title: 'Refresh', 'aria-label': 'Refresh', onclick: refresh }, icon('refresh'));

  const main = h('main', { id: 'view' });
  const searchBox = h('div', { class: 'search' }, icon('search'), search, h('kbd', null, '/'));
  shell = { main, search, searchBox, editBtn, editBtnSmall };

  app.replaceChildren(
    h('header', { class: 'top' },
      h('a', { class: 'brand', href: '#/apps' }, h('img', { src: '/favicon.svg', alt: '' }), h('span', { id: 'brand-name' }, state.prefs.value.title)),
      tabs('tabs'), searchBox,
      h('div', { class: 'actions' }, editBtn, editBtnSmall, refreshBtn,
        h('button', { class: 'btn icon', type: 'button', title: 'Settings', 'aria-label': 'Settings', onclick: openSettings }, icon('settings')),
        h('button', { class: 'btn icon', type: 'button', title: 'Sign out', 'aria-label': 'Sign out', onclick: signOut }, icon('logout')))),
    main,
    tabs('bottom'));
}

on('prefs', () => { const el = document.getElementById('brand-name'); if (el) el.textContent = state.prefs.value.title; });
on('editing', () => {
  shell?.editBtn.classList.toggle('on', state.editing);
  shell?.editBtnSmall.classList.toggle('on', state.editing);
});

function route() {
  if (!signedIn || !shell) return;
  const id = location.hash.replace(/^#\/?/, '').split('/')[0];
  const next = VIEWS[id] ? id : 'apps';
  if (next === view) return;
  unmount?.();
  view = next;
  state.query = '';
  shell.search.value = '';
  if (state.editing) { state.editing = false; emit('editing'); }
  const cfg = VIEWS[view];
  shell.searchBox.style.visibility = cfg.search ? 'visible' : 'hidden';
  shell.search.placeholder = cfg.search || '';
  shell.editBtn.hidden = shell.editBtnSmall.hidden = view !== 'apps';
  document.querySelectorAll('.tab').forEach((t) => {
    const active = t.dataset.view === view;
    t.classList.toggle('on', active);
    if (active) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current');
  });
  shell.main.className = '';
  shell.main.replaceChildren();
  window.scrollTo(0, 0);
  unmount = cfg.module.mount(shell.main);
  pollSystem();
}
window.addEventListener('hashchange', route);

async function signOut() {
  try { await api('POST', 'logout', {}); } catch { /* the session is gone either way */ }
  showAuth(false);
}

async function refresh() {
  try {
    const [status] = await Promise.all([api('POST', 'status/refresh', {}), loadState()]);
    state.status = status;
    applyPrefs();
    emit('board');
    emit('status');
    await pollSystem();
    toast('Refreshed');
  } catch (err) {
    if (err.status !== 401) toast(err.message, 'bad');
  }
}

// ── live data ───────────────────────────────────────────────────────────────
async function pollStatus() {
  if (document.hidden || !signedIn) return;
  try { state.status = await api('GET', 'status'); emit('status'); } catch { /* retried on the next tick */ }
}

async function pollSystem() {
  if (document.hidden || !signedIn || (view !== 'apps' && view !== 'system')) return;
  try { state.system = await api('GET', view === 'system' ? 'system?full=1' : 'system'); emit('system'); } catch { /* retried on the next tick */ }
}

function startPolling() {
  stopPolling();
  pollStatus();
  pollSystem();
  timers = [setInterval(pollStatus, 20000), setInterval(pollSystem, 4000)];
}

function stopPolling() {
  timers.forEach(clearInterval);
  timers = [];
}

document.addEventListener('visibilitychange', () => { if (!document.hidden && signedIn) { pollStatus(); pollSystem(); } });

// ── keyboard ────────────────────────────────────────────────────────────────
document.addEventListener('keydown', (e) => {
  if (!signedIn || !shell || document.querySelector('dialog[open]')) return;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
  const wantsSearch = (e.key === '/' && !typing) || (e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey));
  if (wantsSearch && VIEWS[view].search) {
    e.preventDefault();
    shell.search.focus();
    shell.search.select();
  }
});

boot();
