// Sign-in page, and the one-time "create your account" page.
import { api } from './api.js';
import { h, icon } from './dom.js';

function shell(title, sub, form, foot) {
  return h('div', { class: 'auth' }, h('div', { class: 'auth-card' },
    h('img', { class: 'logo', src: '/favicon.svg', alt: '' }),
    h('h1', null, title), h('p', { class: 'sub' }, sub), form,
    h('div', { class: 'auth-foot' }, icon('shield'), foot)));
}

export function loginView(onDone) {
  const user = h('input', { class: 'input', name: 'username', autocomplete: 'username', autocapitalize: 'off', spellcheck: 'false', required: true, placeholder: 'Username' });
  const pass = h('input', { class: 'input', name: 'password', type: 'password', autocomplete: 'current-password', required: true, placeholder: 'Password' });
  const remember = h('input', { type: 'checkbox' });
  const error = h('div', { class: 'error', role: 'alert' });
  const button = h('button', { class: 'btn primary', type: 'submit' }, 'Sign in');
  const form = h('form', { class: 'form', onsubmit: async (e) => {
    e.preventDefault();
    error.textContent = '';
    button.disabled = true;
    try {
      await api('POST', 'login', { username: user.value.trim(), password: pass.value, remember: remember.checked });
      onDone();
    } catch (err) {
      error.textContent = err.message;
      button.disabled = false;
      pass.select();
    }
  } },
  h('label', { class: 'field' }, h('span', null, 'Username'), user),
  h('label', { class: 'field' }, h('span', null, 'Password'), pass),
  h('label', { class: 'check' }, remember, 'Keep me signed in on this device'),
  error, button);
  setTimeout(() => user.focus());
  return shell('Welcome back', 'Sign in to your dashboard.', form, 'Private: reachable only through your Tailscale network.');
}

export function setupView(onDone) {
  const params = new URLSearchParams(location.search);
  const code = h('input', { class: 'input mono', value: params.get('setup') || '', required: true, autocapitalize: 'off', spellcheck: 'false', placeholder: 'One-time setup code' });
  if (params.has('setup')) history.replaceState(null, '', location.pathname + location.hash);   // keep the code out of history
  const user = h('input', { class: 'input', autocomplete: 'username', autocapitalize: 'off', spellcheck: 'false', required: true, placeholder: 'Choose a username' });
  const pass = h('input', { class: 'input', type: 'password', autocomplete: 'new-password', required: true, minlength: '10', placeholder: 'At least 10 characters' });
  const again = h('input', { class: 'input', type: 'password', autocomplete: 'new-password', required: true, placeholder: 'Type it again' });
  const error = h('div', { class: 'error', role: 'alert' });
  const button = h('button', { class: 'btn primary', type: 'submit' }, 'Create account');
  const form = h('form', { class: 'form', onsubmit: async (e) => {
    e.preventDefault();
    error.textContent = '';
    if (pass.value !== again.value) return void (error.textContent = 'The two passwords do not match.');
    button.disabled = true;
    try {
      await api('POST', 'setup', { token: code.value.trim(), username: user.value.trim(), password: pass.value });
      onDone();
    } catch (err) {
      error.textContent = err.message;
      button.disabled = false;
    }
  } },
  h('label', { class: 'field' }, h('span', null, 'Setup code'), code),
  h('label', { class: 'field' }, h('span', null, 'Username'), user),
  h('label', { class: 'field' }, h('span', null, 'Password'), pass),
  h('label', { class: 'field' }, h('span', null, 'Password again'), again),
  error, button);
  setTimeout(() => (code.value ? user : code).focus());
  return shell('Create your account', 'This is the only account. You choose the password; nobody else knows it.', form,
    'The setup code works once and proves you control the Pi.');
}
