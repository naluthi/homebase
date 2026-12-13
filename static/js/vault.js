// The vault: SSH hosts, logins, API keys and secure notes, encrypted in this browser
// with a passphrase the server never sees (see crypto.js).
import { api, state, on } from './api.js';
import { h, icon, modal, confirmBox, toast, copy, uid, safeHref } from './dom.js';
import { deriveKey, newKdf, seal, unseal, generatePassword, strength } from './crypto.js';

const TYPES = {
  ssh: { label: 'SSH', plural: 'SSH hosts', icon: 'terminal' },
  login: { label: 'Login', plural: 'Logins', icon: 'user' },
  api: { label: 'API key', plural: 'API keys', icon: 'key' },
  note: { label: 'Note', plural: 'Secure notes', icon: 'note' },
};

let open = null;            // while unlocked: {key, kdf, version, entries}
let root = null;
let filter = 'all';
const expanded = new Set();
let idleTimer;

export const isUnlocked = () => !!open;

export function lock(message) {
  if (!open) return;
  open = null;
  expanded.clear();
  clearTimeout(idleTimer);
  if (message) toast(message);
  if (root) draw();
}

function armIdleLock() {
  clearTimeout(idleTimer);
  if (!open) return;
  const minutes = state.prefs?.value?.autoLockMin || 10;
  idleTimer = setTimeout(() => lock('Vault locked after being idle'), minutes * 60000);
}
for (const type of ['pointerdown', 'keydown']) window.addEventListener(type, armIdleLock, { passive: true });

export function mount(container) {
  root = container;
  const off = on('query', () => { if (open) draw(); });
  draw();
  return () => { off(); root = null; };
}

// ── encryption plumbing ─────────────────────────────────────────────────────
async function persist() {
  const envelope = await seal(open.key, open.kdf, { entries: open.entries, savedAt: Date.now() });
  const res = await api('PUT', 'doc/vault', { version: open.version, value: envelope });
  open.version = res.version;
  state.vaultExists = true;
}

/** Applies a change to the entries and saves; puts things back if saving fails. */
async function change(mutate) {
  const before = open.entries;
  open.entries = mutate(before.map((e) => ({ ...e })));
  try {
    await persist();
    return true;
  } catch (err) {
    open.entries = before;
    toast(err.status === 409 ? 'The vault was changed on another device. Lock and unlock it to load the latest, then try again.' : err.message, 'bad');
    return false;
  } finally {
    if (root) draw();
  }
}

async function unlockWith(passphrase) {
  const { version, value } = await api('GET', 'doc/vault');
  const key = await deriveKey(passphrase, value.kdf);
  let data;
  try {
    data = await unseal(key, value);
  } catch {
    throw new Error('That passphrase is not correct.');
  }
  open = { key, kdf: value.kdf, version, entries: Array.isArray(data.entries) ? data.entries : [] };
  armIdleLock();
}

async function createWith(passphrase) {
  const kdf = newKdf();
  open = {
    key: await deriveKey(passphrase, kdf), kdf, version: 0,
    entries: [{ id: uid(), type: 'ssh', name: 'This Raspberry Pi', host: location.hostname, port: '22', user: state.user,
      password: '', keyPath: '', privateKey: '', notes: 'Starter entry. Edit it or delete it.', updated: Date.now() }],
  };
  try {
    await persist();
  } catch (err) {
    open = null;
    throw err;
  }
  armIdleLock();
}

// ── screens ─────────────────────────────────────────────────────────────────
function draw() {
  if (!root) return;
  if (open) return drawEntries();
  root.replaceChildren(state.vaultExists ? lockedScreen() : createScreen());
  root.querySelector('input')?.focus();
}

function passField(placeholder, auto) {
  return h('input', { class: 'input', type: 'password', placeholder, autocomplete: auto, required: true });
}

function busyButton(button, busy, label) {
  button.disabled = busy;
  button.textContent = label;
}

function lockedScreen() {
  const pass = passField('Vault passphrase', 'current-password');
  const error = h('div', { class: 'error' });
  const button = h('button', { class: 'btn primary', type: 'submit' }, 'Unlock');
  const form = h('form', { class: 'form', onsubmit: async (e) => {
    e.preventDefault();
    error.textContent = '';
    busyButton(button, true, 'Unlocking…');
    try {
      await unlockWith(pass.value);
      draw();
    } catch (err) {
      error.textContent = err.message;
      busyButton(button, false, 'Unlock');
      pass.select();
    }
  } }, pass, error, button);
  return h('div', { class: 'lockbox' },
    h('div', { class: 'badge' }, icon('lock')),
    h('h1', null, 'Vault is locked'),
    h('p', null, 'Enter your vault passphrase. It is separate from your sign-in password and never leaves this device.'),
    form);
}

function strengthMeter(input) {
  const bar = h('i');
  const label = h('small', null, '');
  const paint = () => {
    const score = strength(input.value);
    bar.style.width = `${score * 25}%`;
    bar.style.background = ['', 'var(--bad)', 'var(--warn)', 'var(--accent)', 'var(--ok)'][score];
    label.textContent = ['', 'Weak: add more words', 'Fair', 'Good', 'Strong'][score];
  };
  input.addEventListener('input', paint);
  return h('div', { class: 'field' }, h('div', { class: 'meter' }, bar), label);
}

function createScreen() {
  const pass = passField('Choose a passphrase (4+ random words works well)', 'new-password');
  const again = passField('Type it again', 'new-password');
  const understood = h('input', { type: 'checkbox', required: true });
  const error = h('div', { class: 'error' });
  const button = h('button', { class: 'btn primary', type: 'submit' }, 'Create vault');
  const form = h('form', { class: 'form', onsubmit: async (e) => {
    e.preventDefault();
    error.textContent = '';
    if (pass.value.length < 12) return void (error.textContent = 'Use at least 12 characters. A few random words is easiest to remember.');
    if (pass.value !== again.value) return void (error.textContent = 'The two passphrases do not match.');
    busyButton(button, true, 'Creating…');
    try {
      await createWith(pass.value);
      toast('Vault created');
      draw();
    } catch (err) {
      error.textContent = err.message;
      busyButton(button, false, 'Create vault');
    }
  } },
  pass, strengthMeter(pass), again,
  h('label', { class: 'check' }, understood, 'I understand a forgotten passphrase cannot be recovered by anyone.'),
  error, button);
  return h('div', { class: 'lockbox' },
    h('div', { class: 'badge' }, icon('shield')),
    h('h1', null, 'Create your vault'),
    h('p', null, 'Keep SSH details, passwords, API keys and private notes here. They are encrypted on your device before being saved, so the server only ever stores scrambled data.'),
    form);
}

function subtitle(e) {
  if (e.type === 'ssh') return `${e.user ? e.user + '@' : ''}${e.host || ''}${e.port && e.port !== '22' ? ':' + e.port : ''}`;
  if (e.type === 'login') return [e.username, hostOf(e.url)].filter(Boolean).join(' · ');
  if (e.type === 'api') return e.service || 'API key';
  return (e.body || '').split('\n')[0].slice(0, 60);
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return url || ''; }
}

export function sshCommand(e) {
  const quote = (v) => (/^[\w@%+=:,./~-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`);
  const parts = ['ssh'];
  if (e.keyPath) parts.push('-i', quote(e.keyPath));
  if (e.port && e.port !== '22') parts.push('-p', quote(String(e.port)));
  parts.push(quote(`${e.user ? e.user + '@' : ''}${e.host}`));
  return parts.join(' ');
}

function drawEntries() {
  const q = state.query.trim().toLowerCase();
  const all = open.entries;
  const visible = all
    .filter((e) => filter === 'all' || e.type === filter)
    .filter((e) => !q || [e.name, e.host, e.user, e.username, e.url, e.service].some((v) => (v || '').toLowerCase().includes(q)))
    .sort((a, b) => a.name.localeCompare(b.name));

  const segButton = (id, label) => h('button', { type: 'button', class: filter === id ? 'on' : '', onclick: () => { filter = id; draw(); } },
    label, h('span', { class: 'count' }, String(id === 'all' ? all.length : all.filter((e) => e.type === id).length)));

  const head = h('div', { class: 'page-head' },
    h('div', null, h('h1', null, 'Vault'),
      h('p', { class: 'sub' }, `Unlocked. Locks itself after ${state.prefs.value.autoLockMin} minutes without activity.`)));
  const toolbar = h('div', { class: 'toolbar' },
    h('div', { class: 'seg' }, segButton('all', 'All'), Object.entries(TYPES).map(([id, t]) => segButton(id, t.plural))),
    h('div', { class: 'end' },
      h('button', { class: 'btn', type: 'button', onclick: passphraseDialog }, icon('key'), 'Passphrase'),
      h('button', { class: 'btn', type: 'button', onclick: () => lock('Vault locked') }, icon('lock'), 'Lock'),
      h('button', { class: 'btn primary', type: 'button', onclick: () => entryDialog(null, filter === 'all' ? 'ssh' : filter) }, icon('plus'), 'New')));

  const list = visible.length
    ? h('div', { class: 'entries' }, visible.map(entryCard))
    : h('div', { class: 'empty' }, h('h3', null, q ? `Nothing matches "${state.query.trim()}"` : 'Nothing here yet'),
      h('p', null, q ? 'Try a different word.' : 'Add your first entry with the New button.'));
  root.replaceChildren(head, toolbar, list);
}

function secretRow(label, value, { hidden = false, multi = false, plain = false } = {}) {
  if (!value) return null;
  const code = h('code', { class: (multi ? 'multi ' : '') + (plain ? 'plain' : '') });
  let shown = !hidden;
  const eye = hidden ? h('button', { class: 'btn icon small ghost', type: 'button', title: 'Show or hide', 'aria-label': 'Show or hide' }) : null;
  const paint = () => {
    code.textContent = shown ? value : '•'.repeat(Math.min(Math.max(value.length, 8), 24));
    eye?.replaceChildren(icon(shown ? 'eyeOff' : 'eye'));
  };
  eye?.addEventListener('click', () => { shown = !shown; paint(); });
  paint();
  return h('div', { class: 'secret-row' }, h('span', { class: 'label' }, label),
    h('div', { class: 'secret' }, code, eye,
      h('button', { class: 'btn icon small ghost', type: 'button', title: `Copy ${label.toLowerCase()}`, 'aria-label': `Copy ${label.toLowerCase()}`,
        onclick: () => copy(value, { label: `${label} copied`, secret: hidden }) }, icon('copy'))));
}

function entryCard(e) {
  const isOpen = expanded.has(e.id);
  const quick = [];
  const quickButton = (name, label, fn) => h('button', { class: 'btn small', type: 'button', onclick: fn }, icon(name), label);
  if (e.type === 'ssh') {
    quick.push(quickButton('copy', 'Copy command', () => copy(sshCommand(e), { label: 'SSH command copied' })));
    const link = safeHref(`ssh://${e.user ? encodeURIComponent(e.user) + '@' : ''}${e.host}${e.port && e.port !== '22' ? ':' + e.port : ''}`);
    if (link) quick.push(h('a', { class: 'btn small', href: link }, icon('terminal'), 'Open terminal'));
    if (e.password) quick.push(quickButton('key', 'Copy password', () => copy(e.password, { label: 'Password copied', secret: true })));
  } else if (e.type === 'login') {
    if (e.username) quick.push(quickButton('user', 'Copy username', () => copy(e.username, { label: 'Username copied' })));
    if (e.password) quick.push(quickButton('key', 'Copy password', () => copy(e.password, { label: 'Password copied', secret: true })));
    const link = safeHref(e.url);
    if (link && /^https?:/i.test(link)) quick.push(h('a', { class: 'btn small', href: link, target: '_blank', rel: 'noopener noreferrer' }, icon('external'), 'Open'));
  } else if (e.type === 'api') {
    if (e.secret) quick.push(quickButton('key', 'Copy key', () => copy(e.secret, { label: 'Key copied', secret: true })));
  } else if (e.body) {
    quick.push(quickButton('copy', 'Copy note', () => copy(e.body, { label: 'Note copied', secret: true })));
  }

  let body = null;
  if (isOpen) {
    const rows = {
      ssh: [secretRow('Command', sshCommand(e)), secretRow('Host', e.host), secretRow('User', e.user), secretRow('Port', e.port),
        secretRow('Password', e.password, { hidden: true }), secretRow('Key file', e.keyPath), secretRow('Private key', e.privateKey, { hidden: true, multi: true })],
      login: [secretRow('Address', e.url), secretRow('Username', e.username), secretRow('Password', e.password, { hidden: true })],
      api: [secretRow('Service', e.service), secretRow('Key', e.secret, { hidden: true, multi: true })],
      note: [secretRow('Note', e.body, { multi: true, plain: true })],
    }[e.type] || [];
    body = h('div', { class: 'entry-body' }, rows,
      e.type !== 'note' ? secretRow('Notes', e.notes, { multi: true, plain: true }) : null,
      h('div', { class: 'row' },
        h('span', { class: 'hint grow' }, e.updated ? `Updated ${new Date(e.updated).toLocaleDateString()}` : ''),
        h('button', { class: 'btn small', type: 'button', onclick: () => entryDialog(e) }, icon('edit'), 'Edit')));
  }

  return h('div', { class: 'card entry' },
    h('button', { class: 'entry-head', type: 'button', 'aria-expanded': String(isOpen), onclick: () => { isOpen ? expanded.delete(e.id) : expanded.add(e.id); draw(); } },
      h('span', { class: 'kind' }, icon(TYPES[e.type]?.icon || 'note')),
      h('span', { class: 'grow' }, h('div', { class: 'title' }, e.name), h('div', { class: 'subtitle' }, subtitle(e) || TYPES[e.type]?.label)),
      icon(isOpen ? 'up' : 'down')),
    quick.length ? h('div', { class: 'entry-quick' }, quick) : null,
    body);
}

// ── add / edit ──────────────────────────────────────────────────────────────
function entryDialog(existing, startType = 'ssh') {
  const draft = existing ? { ...existing } : { id: uid(), type: startType };
  const inputs = {};
  const error = h('div', { class: 'error' });
  const fieldsBox = h('div', { class: 'form' });
  const seg = h('div', { class: 'seg' });

  const field = (key, label, opts = {}) => {
    const el = opts.area
      ? h('textarea', { class: 'input' + (opts.mono ? ' mono' : ''), rows: opts.rows || 4, placeholder: opts.placeholder, spellcheck: 'false' })
      : h('input', { class: 'input', type: opts.secret ? 'password' : 'text', placeholder: opts.placeholder, maxlength: opts.max || '500',
        autocomplete: opts.secret ? 'new-password' : 'off', autocapitalize: 'off', spellcheck: 'false', inputmode: opts.mode });
    el.value = draft[key] ?? opts.initial ?? '';
    inputs[key] = el;
    if (!opts.secret || opts.area) return h('label', { class: 'field' }, h('span', null, label), el, opts.hint ? h('small', null, opts.hint) : null);
    const eye = h('button', { class: 'btn icon', type: 'button', title: 'Show or hide', 'aria-label': 'Show or hide' }, icon('eye'));
    eye.addEventListener('click', () => { el.type = el.type === 'password' ? 'text' : 'password'; eye.replaceChildren(icon(el.type === 'password' ? 'eye' : 'eyeOff')); });
    const dice = opts.generate ? h('button', { class: 'btn icon', type: 'button', title: 'Generate a strong password', 'aria-label': 'Generate a strong password',
      onclick: () => { el.value = generatePassword(20); el.type = 'text'; eye.replaceChildren(icon('eyeOff')); } }, icon('dice')) : null;
    return h('div', { class: 'field' }, h('span', null, label), h('div', { class: 'input-group' }, el, eye, dice), opts.hint ? h('small', null, opts.hint) : null);
  };

  const build = () => {
    for (const key of Object.keys(inputs)) { draft[key] = inputs[key].value; delete inputs[key]; }
    seg.replaceChildren(...Object.entries(TYPES).map(([id, t]) => h('button', { type: 'button', class: draft.type === id ? 'on' : '',
      onclick: () => { draft.type = id; build(); } }, icon(t.icon), t.label)));
    const common = field('name', 'Name', { placeholder: { ssh: 'e.g. Home server', login: 'e.g. Router admin', api: 'e.g. Cloudflare API token', note: 'e.g. Wi-Fi details' }[draft.type], max: '80' });
    const byType = {
      ssh: () => [
        h('div', { class: 'form-2' }, field('host', 'Host', { placeholder: 'hostname or IP address' }), field('user', 'User', { placeholder: 'e.g. pi' })),
        h('div', { class: 'form-2' }, field('port', 'Port', { initial: '22', mode: 'numeric', max: '5' }), field('keyPath', 'Key file on your computer', { placeholder: '~/.ssh/id_ed25519' })),
        field('password', 'Password', { secret: true, generate: true, hint: 'Leave empty if you sign in with a key.' }),
        field('privateKey', 'Private key', { area: true, mono: true, rows: 3, placeholder: 'Optional: paste a private key to keep a copy here' }),
        field('notes', 'Notes', { area: true, rows: 2 })],
      login: () => [
        field('url', 'Address', { placeholder: 'https://…', mode: 'url', max: '2000' }),
        field('username', 'Username or email'),
        field('password', 'Password', { secret: true, generate: true }),
        field('notes', 'Notes', { area: true, rows: 3 })],
      api: () => [
        field('service', 'Service', { placeholder: 'e.g. Supabase, GitHub' }),
        field('secret', 'Key or token', { area: true, mono: true, rows: 3 }),
        field('notes', 'Notes', { area: true, rows: 3, placeholder: 'What it is for, when it expires…' })],
      note: () => [field('body', 'Note', { area: true, rows: 9 })],
    }[draft.type]();
    fieldsBox.replaceChildren(common, ...byType);
  };
  build();

  const save = async (e) => {
    e?.preventDefault();
    for (const key of Object.keys(inputs)) draft[key] = inputs[key].value;
    const clean = { id: draft.id, type: draft.type, updated: Date.now() };
    for (const key of Object.keys(inputs)) clean[key] = ['privateKey', 'secret', 'body', 'notes', 'password'].includes(key) ? draft[key] : draft[key].trim();
    if (!clean.name) { error.textContent = 'Give it a name.'; return inputs.name.focus(); }
    if (clean.type === 'ssh' && !clean.host) { error.textContent = 'Enter the host name or IP address.'; return inputs.host.focus(); }
    if (clean.type === 'ssh' && clean.port && !/^\d{1,5}$/.test(clean.port)) { error.textContent = 'The port must be a number.'; return inputs.port.focus(); }
    if (clean.url && !/^[a-z][a-z0-9+.-]*:\/\//i.test(clean.url)) clean.url = 'https://' + clean.url;
    const ok = await change((entries) => (existing ? entries.map((x) => (x.id === clean.id ? clean : x)) : [...entries, clean]));
    if (ok) { expanded.add(clean.id); dlg.close(); draw(); toast(existing ? 'Saved' : 'Added to vault'); }
  };

  const form = h('form', { class: 'form', onsubmit: save, autocomplete: 'off' },
    existing ? null : h('div', { class: 'field' }, h('span', null, 'Type'), seg),
    fieldsBox, error, h('button', { type: 'submit', hidden: true }));
  const dlg = modal({ title: existing ? `Edit ${existing.name}` : 'New vault entry', wide: true, body: form, foot: [
    existing ? h('button', { class: 'btn danger left', type: 'button', onclick: async () => {
      if (await confirmBox(`Delete "${existing.name}"?`, 'This entry is permanently removed from your vault.')) {
        dlg.close();
        if (await change((entries) => entries.filter((x) => x.id !== existing.id))) toast('Deleted');
      }
    } }, icon('trash'), 'Delete') : null,
    h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Cancel'),
    h('button', { class: 'btn primary', type: 'button', onclick: save }, existing ? 'Save' : 'Add')] });
  inputs.name.focus();
}

function passphraseDialog() {
  const current = passField('Current passphrase', 'current-password');
  const next = passField('New passphrase', 'new-password');
  const again = passField('New passphrase again', 'new-password');
  const error = h('div', { class: 'error' });
  const button = h('button', { class: 'btn primary', type: 'button' }, 'Change passphrase');
  const submit = async (e) => {
    e?.preventDefault();
    error.textContent = '';
    if (next.value.length < 12) return void (error.textContent = 'Use at least 12 characters.');
    if (next.value !== again.value) return void (error.textContent = 'The new passphrases do not match.');
    busyButton(button, true, 'Changing…');
    try {
      const stored = await api('GET', 'doc/vault');
      try {
        await unseal(await deriveKey(current.value, stored.value.kdf), stored.value);
      } catch {
        throw new Error('The current passphrase is not correct.');
      }
      const previous = { key: open.key, kdf: open.kdf };
      const kdf = newKdf();
      Object.assign(open, { kdf, key: await deriveKey(next.value, kdf), version: stored.version });
      try {
        await persist();
      } catch (err) {
        Object.assign(open, previous);
        throw err;
      }
      dlg.close();
      toast('Vault passphrase changed');
    } catch (err) {
      error.textContent = err.message;
      busyButton(button, false, 'Change passphrase');
    }
  };
  button.addEventListener('click', submit);
  const dlg = modal({ title: 'Change vault passphrase',
    body: h('form', { class: 'form', onsubmit: submit }, current, next, strengthMeter(next), again, error, h('button', { type: 'submit', hidden: true })),
    foot: [h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Cancel'), button] });
  current.focus();
}
