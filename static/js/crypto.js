// Vault encryption. Everything here runs in the browser; the server only ever
// receives the sealed envelope and never sees the passphrase or the contents.
//
//   key      = PBKDF2-HMAC-SHA-256(passphrase, random 16-byte salt, 600,000 rounds)
//   envelope = AES-256-GCM(key, fresh random 12-byte IV, JSON of the entries)

const encoder = new TextEncoder();
const decoder = new TextDecoder();
export const ITERATIONS = 600000;

export function toB64(buffer) {
  const bytes = new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

export function fromB64(text) {
  const raw = atob(text);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

export function newKdf() {
  return { name: 'PBKDF2', hash: 'SHA-256', iterations: ITERATIONS, salt: toB64(crypto.getRandomValues(new Uint8Array(16))) };
}

export async function deriveKey(passphrase, kdf) {
  const material = await crypto.subtle.importKey('raw', encoder.encode(passphrase.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: kdf.hash, salt: fromB64(kdf.salt), iterations: kdf.iterations },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function seal(key, kdf, payload) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(JSON.stringify(payload)));
  return { v: 1, kdf, iv: toB64(iv), data: toB64(data) };
}

/** Throws if the key is wrong or the data was tampered with. */
export async function unseal(key, envelope) {
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(envelope.iv) }, key, fromB64(envelope.data));
  return JSON.parse(decoder.decode(plain));
}

const LOWER = 'abcdefghijkmnopqrstuvwxyz', UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ', DIGITS = '23456789', SYMBOLS = '!@#$%^&*-_=+?';

/** Unbiased random whole number from 0 to n-1 (rejection sampling, no modulo bias). */
function randomBelow(n) {
  const limit = Math.floor(2 ** 32 / n) * n;
  const buf = new Uint32Array(1);
  do { crypto.getRandomValues(buf); } while (buf[0] >= limit);
  return buf[0] % n;
}

function pick(chars) {
  return chars[randomBelow(chars.length)];
}

/** A random password without look-alike characters, with at least one of each kind. */
export function generatePassword(length = 20, symbols = true) {
  const sets = [LOWER, UPPER, DIGITS, ...(symbols ? [SYMBOLS] : [])];
  const all = sets.join('');
  const chars = sets.map(pick);
  while (chars.length < length) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {     // Fisher-Yates shuffle
    const j = randomBelow(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

/** Rough strength score 0-4 for the meter. Length matters most. */
export function strength(pass) {
  if (!pass) return 0;
  let pool = 0;
  if (/[a-z]/.test(pass)) pool += 26;
  if (/[A-Z]/.test(pass)) pool += 26;
  if (/\d/.test(pass)) pool += 10;
  if (/[^A-Za-z0-9]/.test(pass)) pool += 30;
  const bits = pass.length * Math.log2(pool || 1);
  return bits < 40 ? 1 : bits < 60 ? 2 : bits < 80 ? 3 : 4;
}
