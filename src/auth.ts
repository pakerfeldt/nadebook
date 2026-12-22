// The signed-in user (session cookie set by the server) and what they may do. Mirrors the rules in
// server/src/users.rs; the server checks everything again.
import type { Lineup } from './data';

export type Role = 'admin' | 'publisher' | 'contributor';
export interface Me { name: string; role: Role; hasPassword: boolean; hasSteam: boolean; guideSeen?: boolean; /** When they can change their name again, if not now. */ renameFrom: string | null }

export const ROLE_LABEL: Record<Role, string> = { admin: 'Admin', publisher: 'Publisher', contributor: 'Contributor' };

export let me: Me | null = null;

/** Whether this site lets people sign in through Steam. */
export let steam = false;

/** The capture program this server offers for download (signed-in users only), or null. */
export let appBuild: { version: number; size: number; download: string } | null = null;

async function loadApp() {
  appBuild = null;
  if (!me) return;
  try {
    const res = await fetch('/api/app', { cache: 'no-store' });
    if (res.ok) appBuild = await res.json();
  } catch { /* no download offered */ }
}

export async function loadMe(): Promise<void> {
  try {
    const res = await fetch('/api/auth/me', { cache: 'no-store' });
    const r = res.ok ? await res.json() : null;
    me = r?.user ?? null;
    steam = !!r?.steam;
  } catch { me = null; }
  await loadApp();
}

export const setMe = (u: Me | null) => { me = u; return loadApp(); };

export const canReview = (u: Me | null = me) => u?.role === 'admin' || u?.role === 'publisher';

export function canChange(l: Lineup, u: Me | null = me): boolean {
  if (!u) return false;
  if (u.role === 'admin') return true;
  if (l.status === 'pending' && canReview(u)) return true;
  return !!l.mine && (u.role !== 'contributor' || l.status === 'pending');
}

export const canDelete = (l: Lineup, u: Me | null = me) => canReview(u) || canChange(l, u);

/** JSON request to the server. Resolves to the parsed body; rejects with the server's error message. */
export async function api<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `The server answered ${res.status}.`);
  return data;
}
