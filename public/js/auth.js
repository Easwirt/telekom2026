/* Evvy auth — session helpers for the login UI and header.
   The server owns all auth logic; this module only talks to /api/auth/*. */

import { api } from './api.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function getSession() {
  try {
    const data = await api('/api/auth/me');
    return data.user ?? null;
  } catch (err) {
    if (err.status === 401) return null;
    throw err;
  }
}

export function isEmail(value) {
  return EMAIL_RE.test(String(value ?? '').trim());
}

// Sends the magic-link email. Always 202 on success — the UI must not
// reveal whether the address is registered.
export function requestMagicLink(email) {
  return api('/api/auth/request', { method: 'POST', body: { email: String(email).trim() } });
}

export async function devLoginAvailable() {
  try {
    await api('/api/auth/dev-config');
    return true;
  } catch {
    return false;
  }
}

export async function devLogin(email, role) {
  const body = { email: String(email).trim() };
  if (role) body.role = role;
  return api('/api/auth/dev-login', { method: 'POST', body });
}

export async function logout() {
  return api('/api/auth/logout', { method: 'POST' });
}
