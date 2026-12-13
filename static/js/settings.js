// Settings dialog: appearance, vault timing, password, signed-in devices, backup.
import { api, state, emit, saveDoc, applyPrefs } from './api.js';
import { h, icon, modal, toast, confirmBox, ago, describeDevice } from './dom.js';

const ACCENTS = ['blue', 'violet', 'teal', 'green', 'amber', 'rose'];

async function savePrefs(change) {
  const before = { ...state.prefs.value };
  Object.assign(state.prefs.value, change);
  applyPrefs();
  emit('prefs');
  try {
    await saveDoc('prefs');
  } catch (err) {
    if (err.status === 409) {
      try { state.prefs.version = (await api('GET', 'doc/prefs')).version; await saveDoc('prefs'); return; } catch { /* fall through */ }
    }
    state.prefs.value = before;
    applyPrefs();
    emit('prefs');
    toast(err.message, 'bad');
  }
}

function section(title, description, ...kids) {
  return h('div', { class: 'section' }, h('h3', null, title), description ? h('p', null, description) : null, ...kids);
}

export function openSettings() {
  const prefs = state.prefs.value;

  // appearance
  const title = h('input', { class: 'input', value: prefs.title, maxlength: '40' });
  title.addEventListener('change', () => savePrefs({ title: title.value.trim() || 'Homebase' }));
  const swatches = h('div', { class: 'swatches' });
  const paintSwatches = () => swatches.replaceChildren(...ACCENTS.map((c) => h('button', {
    type: 'button', class: 'swatch' + (state.prefs.value.accent === c ? ' on' : ''), data: { c }, title: c, 'aria-label': `${c} accent`,
    onclick: async () => { await savePrefs({ accent: c }); paintSwatches(); },
  })));
  paintSwatches();
  const newTab = h('input', { type: 'checkbox', checked: prefs.newTab });
  newTab.addEventListener('change', () => savePrefs({ newTab: newTab.checked }));
  const autoLock = h('select', { class: 'input', value: String(prefs.autoLockMin) },
    [1, 5, 10, 15, 30, 60].map((m) => h('option', { value: String(m) }, m === 1 ? '1 minute' : `${m} minutes`)));
  if (![1, 5, 10, 15, 30, 60].includes(prefs.autoLockMin)) autoLock.append(h('option', { value: String(prefs.autoLockMin), selected: true }, `${prefs.autoLockMin} minutes`));
  autoLock.addEventListener('change', () => savePrefs({ autoLockMin: Number(autoLock.value) }));

  // password
  const current = h('input', { class: 'input', type: 'password', placeholder: 'Current password', autocomplete: 'current-password', required: true });
  const next = h('input', { class: 'input', type: 'password', placeholder: 'New password (10+ characters)', autocomplete: 'new-password', required: true, minlength: '10' });
  const again = h('input', { class: 'input', type: 'password', placeholder: 'New password again', autocomplete: 'new-password', required: true });
  const pwError = h('div', { class: 'error' });
  const pwForm = h('form', { class: 'form', onsubmit: async (e) => {
    e.preventDefault();
    pwError.textContent = '';
    if (next.value !== again.value) return void (pwError.textContent = 'The new passwords do not match.');
    try {
      await api('POST', 'password', { current: current.value, new: next.value });
      pwForm.reset();
      toast('Password changed. Other devices were signed out');
      loadSessions();
    } catch (err) {
      pwError.textContent = err.message;
    }
  } }, current, h('div', { class: 'form-2' }, next, again), pwError,
  h('div', null, h('button', { class: 'btn', type: 'submit' }, 'Change password')));

  // devices
  const sessions = h('div', { class: 'list' });
  async function loadSessions() {
    try {
      const rows = await api('GET', 'sessions');
      sessions.replaceChildren(...rows.map((s) => h('div', { class: 'list-row' },
        h('span', { class: 'dot ' + (s.current ? 'up' : '') }),
        h('span', null, describeDevice(s.ua), s.current ? h('span', { class: 'muted' }, ' (this device)') : null),
        h('span', { class: 'end' }, [s.ip, `active ${ago(s.lastSeen)}`].filter(Boolean).join(' · ')))));
    } catch (err) {
      sessions.replaceChildren(h('p', { class: 'hint' }, err.message));
    }
  }
  loadSessions();

  // backup
  const importInput = h('input', { type: 'file', accept: 'application/json,.json', hidden: true });
  importInput.addEventListener('change', async () => {
    const file = importInput.files[0];
    importInput.value = '';
    if (!file) return;
    let board;
    try {
      const parsed = JSON.parse(await file.text());
      board = parsed.board || parsed;
      if (!Array.isArray(board?.groups)) throw new Error();
    } catch {
      return toast('That file is not a Homebase backup.', 'bad');
    }
    const count = board.groups.reduce((n, g) => n + (g.tiles?.length || 0), 0);
    if (!(await confirmBox('Replace your apps?', `This replaces every group and app on your dashboard with the ${count} apps from the file. The vault and notes are not touched.`, { ok: 'Replace', danger: true }))) return;
    try {
      const res = await api('PUT', 'doc/board', { version: state.board.version, value: board });
      state.board = await api('GET', 'doc/board');
      state.board.version = res.version;
      emit('board');
      toast('Apps restored from backup');
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  async function downloadBackup() {
    try {
      const data = await api('GET', 'export');
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const link = h('a', { href: url, download: `homebase-backup-${new Date().toISOString().slice(0, 10)}.json` });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  const body = h('div', null,
    section('Appearance', null, h('div', { class: 'form' },
      h('label', { class: 'field' }, h('span', null, 'Dashboard name'), title),
      h('div', { class: 'field' }, h('span', null, 'Accent colour'), swatches),
      h('label', { class: 'check' }, newTab, 'Open web apps in a new tab'))),
    section('Vault', 'How long the vault stays unlocked when you are not using the dashboard.',
      h('label', { class: 'field' }, h('span', null, 'Lock after'), autoLock)),
    section('Sign-in password', `Signed in as ${state.user}. Changing the password signs out your other devices. If you ever forget it, run "sudo homebase set-password" on the Pi.`, pwForm),
    section('Signed-in devices', null, sessions,
      h('div', { class: 'row', }, h('button', { class: 'btn small', type: 'button', onclick: async () => {
        try { await api('POST', 'sessions/revoke-others', {}); toast('Other devices signed out'); loadSessions(); } catch (err) { toast(err.message, 'bad'); }
      } }, icon('logout'), 'Sign out other devices'))),
    section('Backup', 'The backup file holds your apps, settings, notes and the vault in its encrypted form. Restoring brings back the apps only.',
      h('div', { class: 'row wrap' },
        h('button', { class: 'btn', type: 'button', onclick: downloadBackup }, icon('download'), 'Download backup'),
        h('button', { class: 'btn', type: 'button', onclick: () => importInput.click() }, icon('upload'), 'Restore apps from file'),
        importInput)));

  modal({ title: 'Settings', wide: true, body });
}
