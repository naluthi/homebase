// The launcher: every app tile in one centred grid with live status and search.
// Groups set the order and appear as sections only in edit mode.
import { api, state, on, emit, saveDoc } from './api.js';
import { h, icon, modal, confirmBox, toast, safeHref, uid } from './dom.js';

let root;
let dragId = null;

export function mount(container) {
  root = container;
  const offs = [on('board', draw), on('query', draw), on('editing', draw), on('status', paintStatus),
    on('system', paintChips), on('enter', openFirstMatch)];
  draw();
  return () => offs.forEach((off) => off());
}

// ── icons ───────────────────────────────────────────────────────────────────
function letters(name) {
  const words = name.trim().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const text = words.length > 1 ? words[0][0] + words[1][0] : (words[0] || '?').slice(0, 2);
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)) % 360;
  const el = h('div', { class: 'app-icon letters' }, text.toUpperCase());
  el.style.setProperty('--h', String(hash));
  return el;
}

export function appIcon(spec, name, small = false) {
  let el;
  if ((spec?.type === 'builtin' || spec?.type === 'image') && spec.value) {
    const src = spec.type === 'builtin' ? `/icons/${encodeURIComponent(spec.value)}.svg` : spec.value;
    const img = h('img', { src, alt: '', draggable: 'false' });
    el = h('div', { class: 'app-icon' }, img);
    img.addEventListener('error', () => el.replaceWith(Object.assign(letters(name), { className: 'app-icon letters' + (small ? ' sm' : '') })));
  } else if (spec?.type === 'emoji' && spec.value) {
    el = h('div', { class: 'app-icon emoji' }, spec.value);
  } else {
    el = letters(name);
  }
  if (small) el.classList.add('sm');
  return el;
}

// ── drawing ─────────────────────────────────────────────────────────────────
function matches(tile, q) {
  return !q || [tile.name, tile.desc, tile.url].some((v) => (v || '').toLowerCase().includes(q));
}

function greeting() {
  const hour = new Date().getHours();
  return hour < 5 ? 'Good night' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
}

function draw() {
  if (!root) return;
  const groups = state.board.value.groups;
  const q = state.query.trim().toLowerCase();
  const editing = state.editing;
  root.className = editing ? 'editing' : '';

  const head = h('div', { class: 'page-head' },
    h('div', null,
      h('h1', null, `${greeting()}, ${state.user}`),
      h('p', { class: 'sub' }, new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' }))),
    h('div', { class: 'chips', id: 'chips' }));

  const parts = [head];
  if (editing) {
    parts.push(h('div', { class: 'banner info' }, icon('edit'),
      h('div', { class: 'grow' }, 'Editing: click an app to change it, drag to reorder, or add new ones. Changes save as you go.'),
      h('button', { class: 'btn small primary', type: 'button', onclick: () => { state.editing = false; emit('editing'); } }, 'Done')));
  }

  let shown = 0;
  if (!editing) {
    const tiles = groups.flatMap((g) => g.tiles).filter((t) => matches(t, q));
    shown = tiles.length;
    if (shown) parts.push(h('div', { class: 'grid one' }, tiles.map((t) => tileEl(t))));
  } else groups.forEach((group, index) => {
    const tiles = group.tiles.filter((t) => matches(t, q));
    if (!tiles.length && q) return;
    shown += tiles.length;
    const grid = h('div', { class: 'grid' }, tiles.map((t) => tileEl(t)));
    if (editing && !q) grid.append(addTile(group));
    parts.push(h('section', { class: 'group' },
      h('div', { class: 'group-head' },
        h('h2', null, group.name), h('span', { class: 'count' }, String(group.tiles.length)),
        editing ? groupTools(group, index, groups.length) : null),
      grid));
  });

  if (!shown && !editing) {
    parts.push(q
      ? h('div', { class: 'empty' }, h('h3', null, `Nothing matches "${state.query.trim()}"`), h('p', null, 'Try a different word, or press Esc to clear the search.'))
      : h('div', { class: 'empty' }, h('h3', null, 'No apps yet'), h('p', null, 'Add your first app to get started.'),
        h('button', { class: 'btn primary', type: 'button', onclick: () => { state.editing = true; emit('editing'); } }, icon('plus'), 'Add apps')));
  }
  if (editing && !q) {
    parts.push(h('button', { class: 'btn', type: 'button', onclick: addGroup }, icon('plus'), 'Add group'));
  }
  root.replaceChildren(...parts);
  if (q && shown) root.querySelector('.tile')?.classList.add('first');
  paintStatus();
  paintChips();
}

function tileEl(tile) {
  const href = safeHref(tile.url);
  const web = href && /^https?:/i.test(href);
  const el = h('a', {
    class: 'tile', title: tile.desc ? `${tile.name}: ${tile.desc}` : tile.name, data: { tile: tile.id },
    href: state.editing ? '#' : href, role: state.editing ? 'button' : null,
    target: !state.editing && web && state.prefs.value.newTab ? '_blank' : null, rel: 'noopener noreferrer',
    draggable: state.editing ? 'true' : 'false',
  },
  tile.check ? h('span', { class: 'dot', data: { dot: tile.id } }) : null,
  appIcon(tile.icon, tile.name),
  h('span', { class: 'name' }, tile.name),
  h('span', { class: 'pen' }, icon('edit')));

  if (state.editing) {
    el.addEventListener('click', (e) => { e.preventDefault(); tileDialog(tile.id); });
    el.addEventListener('dragstart', (e) => {
      dragId = tile.id;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', tile.id);
      el.classList.add('dragging');
    });
    el.addEventListener('dragend', () => { dragId = null; clearDropMarks(); el.classList.remove('dragging'); });
    el.addEventListener('dragover', (e) => {
      if (!dragId || dragId === tile.id) return;
      e.preventDefault();
      const box = el.getBoundingClientRect();
      const after = e.clientX > box.left + box.width / 2;
      clearDropMarks();
      el.classList.add(after ? 'drop-after' : 'drop-before');
    });
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      if (!dragId || dragId === tile.id) return;
      const after = el.classList.contains('drop-after');
      const moving = dragId;
      changeBoard((board) => moveTile(board, moving, tile.id, after));
    });
  } else if (!href) {
    el.addEventListener('click', (e) => { e.preventDefault(); toast('This app has no link yet. Use Edit to add one.', 'bad'); });
  }
  return el;
}

function clearDropMarks() {
  root.querySelectorAll('.drop-before, .drop-after').forEach((n) => n.classList.remove('drop-before', 'drop-after'));
}

function addTile(group) {
  const el = h('button', { class: 'tile add', type: 'button', onclick: () => tileDialog(null, group.id) }, icon('plus'), h('span', { class: 'name' }, 'Add app'));
  el.addEventListener('dragover', (e) => { if (dragId) e.preventDefault(); });
  el.addEventListener('drop', (e) => {
    e.preventDefault();
    const moving = dragId;
    if (moving) changeBoard((board) => { const t = takeTile(board, moving); if (t) board.groups.find((g) => g.id === group.id).tiles.push(t); });
  });
  return el;
}

function groupTools(group, index, count) {
  const tool = (name, label, fn, disabled) => h('button', { class: 'btn icon small ghost', type: 'button', title: label, 'aria-label': label, disabled, onclick: fn }, icon(name));
  return h('div', { class: 'row' },
    tool('edit', 'Rename group', () => renameGroup(group)),
    tool('up', 'Move group up', () => changeBoard((b) => swap(b.groups, index, index - 1)), index === 0),
    tool('down', 'Move group down', () => changeBoard((b) => swap(b.groups, index, index + 1)), index === count - 1),
    tool('trash', 'Delete group', async () => {
      const n = group.tiles.length;
      if (await confirmBox(`Delete "${group.name}"?`, n ? `This also removes the ${n} app${n > 1 ? 's' : ''} in it.` : 'The group is empty.')) {
        changeBoard((b) => { b.groups = b.groups.filter((g) => g.id !== group.id); });
      }
    }));
}

function swap(list, a, b) {
  if (b < 0 || b >= list.length) return;
  [list[a], list[b]] = [list[b], list[a]];
}

// ── status and stat chips ───────────────────────────────────────────────────
function paintStatus() {
  if (!root) return;
  root.querySelectorAll('[data-dot]').forEach((dot) => {
    const s = state.status[dot.dataset.dot];
    dot.className = 'dot' + (s ? (s.up ? ' up' : ' down') : '');
    dot.title = s ? (s.up ? `Online (${s.ms} ms)` : 'Not responding') : 'Checking…';
  });
  paintChips();
}

function paintChips() {
  const box = root?.querySelector('#chips');
  if (!box) return;
  const sys = state.system;
  const chips = [];
  const chip = (name, label, value, level) => h('span', { class: 'chip ' + (level || ''), title: label }, icon(name), h('b', null, value));
  if (sys) {
    const memPct = sys.mem.total ? Math.round(100 * sys.mem.used / sys.mem.total) : 0;
    const disk = sys.disks.find((d) => d.mount === '/') || sys.disks[0];
    chips.push(chip('cpu', 'Processor use', `${Math.round(sys.cpu)}%`, sys.cpu > 90 ? 'warn' : ''));
    chips.push(chip('memory', 'Memory use', `${memPct}%`, memPct > 90 ? 'warn' : ''));
    if (sys.temp != null) chips.push(chip('temp', 'Temperature', `${Math.round(sys.temp)}°C`, sys.temp >= 80 ? 'bad' : sys.temp >= 70 ? 'warn' : ''));
    if (disk) {
      const pct = Math.round(100 * disk.used / disk.total);
      chips.push(chip('disk', `Storage used on ${disk.mount}`, `${pct}%`, pct >= 95 ? 'bad' : pct >= 85 ? 'warn' : ''));
    }
    const p = sys.power || {};
    if (p.undervoltNow) chips.push(chip('power', 'The Pi is not getting enough power right now', 'Low power', 'bad'));
    else if (p.undervoltSeen) chips.push(chip('power', 'The Pi ran short of power at some point since it started', 'Power dipped', 'warn'));
  }
  const checked = Object.values(state.status);
  if (checked.length) {
    const up = checked.filter((s) => s.up).length;
    chips.push(h('span', { class: 'chip ' + (up < checked.length ? 'warn' : ''), title: 'Apps responding' },
      h('span', { class: 'dot ' + (up === checked.length ? 'up' : 'down') }), h('b', null, `${up}/${checked.length} online`)));
  }
  box.replaceChildren(...chips);
}

function openFirstMatch() {
  const first = root?.querySelector('.tile:not(.add)');
  if (first && state.query.trim()) first.click();
}

// ── changing the board ──────────────────────────────────────────────────────
// Saves run one after another: two quick edits must not race for the same version number.
let saveQueue = Promise.resolve();
function changeBoard(mutate) {
  const run = saveQueue.then(() => applyChange(mutate));
  saveQueue = run.catch(() => {});
  return run;
}

async function applyChange(mutate) {
  const before = JSON.stringify(state.board.value);
  mutate(state.board.value);
  emit('board');
  try {
    await saveDoc('board');
    setTimeout(async () => { try { state.status = await api('GET', 'status'); emit('status'); } catch { /* next poll */ } }, 2500);
    return true;
  } catch (err) {
    state.board.value = JSON.parse(before);
    if (err.status === 409) { try { state.board = await api('GET', 'doc/board'); } catch { /* keep local */ } }
    emit('board');
    toast(err.message, 'bad');
    return false;
  }
}

function takeTile(board, id) {
  for (const g of board.groups) {
    const i = g.tiles.findIndex((t) => t.id === id);
    if (i >= 0) return g.tiles.splice(i, 1)[0];
  }
  return null;
}

function moveTile(board, id, targetId, after) {
  const tile = takeTile(board, id);
  if (!tile) return;
  for (const g of board.groups) {
    const i = g.tiles.findIndex((t) => t.id === targetId);
    if (i >= 0) return void g.tiles.splice(i + (after ? 1 : 0), 0, tile);
  }
  board.groups[0]?.tiles.push(tile);
}

function nameDialog(title, label, initial, onSave) {
  const input = h('input', { class: 'input', value: initial, maxlength: '60', required: true });
  const form = h('form', { class: 'form', onsubmit: (e) => { e.preventDefault(); const v = input.value.trim(); if (v) { dlg.close(); onSave(v); } } },
    h('label', { class: 'field' }, h('span', null, label), input));
  const dlg = modal({ title, body: form, foot: [
    h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Cancel'),
    h('button', { class: 'btn primary', type: 'button', onclick: () => form.requestSubmit() }, 'Save')] });
  input.select();
}

function renameGroup(group) {
  nameDialog('Rename group', 'Group name', group.name, (name) => changeBoard((b) => { b.groups.find((g) => g.id === group.id).name = name; }));
}

function addGroup() {
  nameDialog('New group', 'Group name', '', (name) => changeBoard((b) => { b.groups.push({ id: uid(), name, tiles: [] }); }));
}

/** Shrinks a chosen picture to a 128px PNG so it is small enough to store. */
function fileToIcon(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const size = 128, canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      const scale = Math.min(size / img.width, size / img.height);
      const w = img.width * scale, ht = img.height * scale;
      canvas.getContext('2d').drawImage(img, (size - w) / 2, (size - ht) / 2, w, ht);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/png'));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That file is not a picture the browser can read.')); };
    img.src = url;
  });
}

function tileDialog(tileId, groupId) {
  const groups = state.board.value.groups;
  const homeGroup = tileId ? groups.find((g) => g.tiles.some((t) => t.id === tileId)) : groups.find((g) => g.id === groupId);
  const existing = tileId ? homeGroup.tiles.find((t) => t.id === tileId) : null;
  const draft = existing ? JSON.parse(JSON.stringify(existing)) : { id: uid(), name: '', url: '', desc: '', check: '', icon: { type: 'auto', value: '' } };

  const name = h('input', { class: 'input', value: draft.name, maxlength: '60', required: true, placeholder: 'e.g. Home Assistant' });
  const url = h('input', { class: 'input', value: draft.url, maxlength: '2000', placeholder: 'https://… , ssh://user@host , smb://host/share', inputmode: 'url', autocapitalize: 'off', spellcheck: 'false' });
  const desc = h('input', { class: 'input', value: draft.desc, maxlength: '140', placeholder: 'Optional' });
  const check = h('input', { class: 'input', value: draft.check, maxlength: '2000', placeholder: 'Optional, e.g. http://127.0.0.1:8989/ping or tcp://127.0.0.1:22', autocapitalize: 'off', spellcheck: 'false' });
  const groupSel = h('select', { class: 'input', value: homeGroup.id }, groups.map((g) => h('option', { value: g.id }, g.name)));
  const error = h('div', { class: 'error' });

  // icon chooser
  const preview = h('div', { class: 'preview' });
  const paintPreview = () => preview.replaceChildren(appIcon(draft.icon, name.value || 'App'), h('div', null, h('div', null, name.value || 'App name'), h('div', { class: 'hint' }, 'This is how the tile will look.')));
  name.addEventListener('input', paintPreview);
  const pane = h('div');
  const kinds = [['auto', 'Letters'], ['builtin', 'Library'], ['emoji', 'Emoji'], ['image', 'Upload']];
  const seg = h('div', { class: 'seg' });
  const setKind = (kind) => {
    if (draft.icon.type !== kind) draft.icon = { type: kind, value: '' };
    seg.replaceChildren(...kinds.map(([k, label]) => h('button', { type: 'button', class: k === kind ? 'on' : '', onclick: () => setKind(k) }, label)));
    if (kind === 'builtin') {
      const filter = h('input', { class: 'input', placeholder: `Search ${state.icons.length} icons…` });
      const list = h('div', { class: 'icon-pick' });
      const fill = () => {
        const f = filter.value.trim().toLowerCase();
        list.replaceChildren(...state.icons.filter((n) => n.includes(f)).map((n) => h('button', {
          type: 'button', title: n, class: draft.icon.value === n ? 'on' : '',
          onclick: () => { draft.icon = { type: 'builtin', value: n }; fill(); paintPreview(); },
        }, h('img', { src: `/icons/${n}.svg`, alt: n, loading: 'lazy' }))));
      };
      filter.addEventListener('input', fill);
      fill();
      pane.replaceChildren(h('div', { class: 'form' }, filter, list));
    } else if (kind === 'emoji') {
      const input = h('input', { class: 'input', value: draft.icon.value, maxlength: '16', placeholder: 'Type or paste one emoji, e.g. 🚀' });
      input.addEventListener('input', () => { draft.icon = { type: 'emoji', value: input.value.trim() }; paintPreview(); });
      pane.replaceChildren(input);
    } else if (kind === 'image') {
      const file = h('input', { class: 'input', type: 'file', accept: 'image/*' });
      file.addEventListener('change', async () => {
        if (!file.files[0]) return;
        try { draft.icon = { type: 'image', value: await fileToIcon(file.files[0]) }; error.textContent = ''; } catch (err) { error.textContent = err.message; }
        paintPreview();
      });
      pane.replaceChildren(file, h('div', { class: 'hint' }, 'Any picture works; it is shrunk to a small square.'));
    } else {
      pane.replaceChildren(h('div', { class: 'hint' }, 'Uses the first letters of the name on a coloured square.'));
    }
    paintPreview();
  };
  setKind(draft.icon.type);

  const save = async (e) => {
    e?.preventDefault();
    error.textContent = '';
    Object.assign(draft, { name: name.value.trim(), url: url.value.trim(), desc: desc.value.trim(), check: check.value.trim() });
    if (!draft.name) { error.textContent = 'Give the app a name.'; return name.focus(); }
    if (draft.url && !/^[a-z][a-z0-9+.-]*:\/\//i.test(draft.url)) draft.url = 'https://' + draft.url;
    if (draft.url && !safeHref(draft.url)) { error.textContent = 'The link must be a web, ssh, smb, sftp, vnc or rdp address.'; return url.focus(); }
    if ((draft.icon.type === 'emoji' || draft.icon.type === 'builtin' || draft.icon.type === 'image') && !draft.icon.value) draft.icon = { type: 'auto', value: '' };
    const ok = await changeBoard((board) => {
      const target = board.groups.find((g) => g.id === groupSel.value) || board.groups[0];
      const current = board.groups.find((g) => g.tiles.some((t) => t.id === draft.id));
      if (current && current.id === target.id) current.tiles[current.tiles.findIndex((t) => t.id === draft.id)] = draft;
      else { if (current) current.tiles = current.tiles.filter((t) => t.id !== draft.id); target.tiles.push(draft); }
    });
    if (ok) dlg.close();
  };

  const shift = (step) => changeBoard((board) => {
    const g = board.groups.find((x) => x.tiles.some((t) => t.id === draft.id));
    const i = g.tiles.findIndex((t) => t.id === draft.id);
    swap(g.tiles, i, i + step);
  });

  const form = h('form', { class: 'form', onsubmit: save },
    h('div', { class: 'form-2' },
      h('label', { class: 'field' }, h('span', null, 'Name'), name),
      h('label', { class: 'field' }, h('span', null, 'Group'), groupSel)),
    h('label', { class: 'field' }, h('span', null, 'Link'), url),
    h('label', { class: 'field' }, h('span', null, 'Description'), desc),
    h('label', { class: 'field' }, h('span', null, 'Status check'), check,
      h('small', null, 'An address the Pi can reach. The tile shows a green dot while it answers. Leave empty for no dot.')),
    h('div', { class: 'field' }, h('span', null, 'Icon'), seg, pane, preview),
    error,
    h('button', { type: 'submit', hidden: true }));

  const dlg = modal({ title: existing ? `Edit ${existing.name}` : 'Add app', wide: true, body: form, foot: [
    existing ? h('div', { class: 'left row' },
      h('button', { class: 'btn danger', type: 'button', onclick: async () => {
        if (await confirmBox(`Remove "${existing.name}"?`, 'The tile is removed from your dashboard. The app itself is not affected.', { ok: 'Remove' })) {
          dlg.close();
          changeBoard((board) => { takeTile(board, draft.id); });
        }
      } }, icon('trash'), 'Remove'),
      h('button', { class: 'btn icon', type: 'button', title: 'Move earlier', 'aria-label': 'Move earlier', onclick: () => shift(-1) }, icon('left')),
      h('button', { class: 'btn icon', type: 'button', title: 'Move later', 'aria-label': 'Move later', onclick: () => shift(1) }, icon('right'))) : null,
    h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Cancel'),
    h('button', { class: 'btn primary', type: 'button', onclick: save }, existing ? 'Save' : 'Add app')] });
  if (!existing) name.focus();
}
