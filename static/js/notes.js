// A single scratchpad that saves itself. Not encrypted: secrets belong in the vault.
import { api, state, saveDoc } from './api.js';
import { h, icon, debounce } from './dom.js';

export function mount(root) {
  const status = h('span', { class: 'hint' }, 'Saved');
  const area = h('textarea', { class: 'input', placeholder: 'Quick notes, commands you keep forgetting, to-dos…', spellcheck: 'true' });
  area.value = state.notes.value.text;
  let saving = false, dirty = false;

  const save = async () => {
    if (saving) { dirty = true; return; }
    saving = true;
    dirty = false;
    status.textContent = 'Saving…';
    state.notes.value.text = area.value;
    try {
      await saveDoc('notes');
      status.textContent = 'Saved';
    } catch (err) {
      if (err.status === 409) {             // edited elsewhere: take the newer version number and save again
        try { state.notes.version = (await api('GET', 'doc/notes')).version; dirty = true; } catch { /* retry on next edit */ }
      }
      status.textContent = err.status === 409 ? 'Saving…' : `Not saved: ${err.message}`;
    }
    saving = false;
    if (dirty) save();
  };
  const later = debounce(save, 700);
  area.addEventListener('input', () => { status.textContent = 'Typing…'; later(); });

  root.className = '';
  root.replaceChildren(
    h('div', { class: 'page-head' },
      h('div', null, h('h1', null, 'Notes'), h('p', { class: 'sub' }, 'A scratchpad that follows you to every device.')),
      h('div', { class: 'chips' }, h('span', { class: 'chip' }, icon('check'), status))),
    h('div', { class: 'notes' }, area,
      h('p', { class: 'hint' }, 'Notes are stored on the Pi as plain text. Put passwords and keys in the Vault instead.')));

  return () => {
    later.cancel();
    if (area.value !== state.notes.value.text) save();
  };
}
