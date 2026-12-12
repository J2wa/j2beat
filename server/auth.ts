import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { exportPasswordVersion } from './exportIdentity.js';

const COOKIE = 'aces_music_session';
const TTL = 60 * 60 * 12;

export type UserRole = 'admin' | 'user';
export type Session = { name: string; role: UserRole; exp: number; exportVerified?: boolean };

export const adminConfigured = () => Boolean(process.env.ADMIN_PASSWORD);
export const configured = () => Boolean(process.env.USER_PASSWORD || process.env.ADMIN_PASSWORD);

const digest = (value: string) => createHash('sha256').update(value).digest();

export const passwordMatches = (value: string) =>
  Boolean(process.env.USER_PASSWORD) && timingSafeEqual(digest(value), digest(process.env.USER_PASSWORD!));

export const adminPasswordMatches = (value: string) =>
  Boolean(process.env.ADMIN_PASSWORD) && timingSafeEqual(digest(value), digest(process.env.ADMIN_PASSWORD!));

export function authenticatePassword(value: string): UserRole | null {
  if (adminPasswordMatches(value)) return 'admin';
  if (passwordMatches(value)) return 'user';
  return null;
}

function signingSecret() {
  if (process.env.ADMIN_PASSWORD) {
    return `${process.env.USER_PASSWORD || ''}:${process.env.ADMIN_PASSWORD}`;
  }
  return process.env.USER_PASSWORD || '';
}

const sign = (value: string) =>
  createHmac('sha256', signingSecret()).update('aces-music-session:v1:' + value).digest('base64url');

type CookieRequest = { headers: Record<string, string | string[] | undefined>; socket?: { encrypted?: boolean } };
const secureCookie = (req?: CookieRequest) =>
  !req || process.env.NODE_ENV === 'production' || req.headers['x-forwarded-proto'] === 'https' || req.socket?.encrypted
    ? '; Secure'
    : '';

export function sessionCookie(name: string, req?: CookieRequest, role: UserRole = 'user', exportVersion?: string) {
  const payload = Buffer.from(JSON.stringify({ name, role, exportVersion, exp: Date.now() + TTL * 1000 })).toString('base64url');
  return `${COOKIE}=${payload}.${sign(payload)}; HttpOnly${secureCookie(req)}; SameSite=Strict; Path=/; Max-Age=${TTL}`;
}

export const clearCookie = (req?: CookieRequest) =>
  `${COOKIE}=; HttpOnly${secureCookie(req)}; SameSite=Strict; Path=/; Max-Age=0`;

export function session(req: any): Session | null {
  if (!configured()) return null;
  try {
    const token = String(req?.headers?.cookie || '')
      .split(';')
      .map(s => s.trim())
      .find(s => s.startsWith(COOKIE + '='))
      ?.slice(COOKIE.length + 1);
    if (!token || token.length > 2048) return null;
    const [payload, signature, extra] = token.split('.');
    if (!payload || !signature || extra || !timingSafeEqual(digest(signature), digest(sign(payload)))) return null;
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (
      typeof data.name !== 'string' ||
      data.name.length === 0 ||
      data.name.length > 80 ||
      typeof data.exp !== 'number' ||
      data.exp <= Date.now()
    ) {
      return null;
    }
    const role: UserRole = data.role === 'admin' && adminConfigured() ? 'admin' : 'user';
    if (data.role !== undefined && data.role !== 'user' && data.role !== 'admin') return null;
    const version = exportPasswordVersion(data.name);
    if (role === 'user' && version && data.exportVersion !== version) return null;
    return { name: data.name, role, exp: data.exp, ...(version ? { exportVerified: data.exportVersion === version } : {}) };
  } catch {
    return null;
  }
}

export function sameOrigin(req: any) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

export function requireSession(req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');
  if (!sameOrigin(req)) {
    res.status(403).json({ error: 'Request origin is not allowed.' });
    return false;
  }
  if (!session(req)) {
    res.status(401).json({ error: 'Please sign in to continue.' });
    return false;
  }
  return true;
}

export function requireAdmin(req: any, res: any): Session | null {
  if (!requireSession(req, res)) return null;
  const current = session(req);
  if (!current || current.role !== 'admin') {
    res.status(403).json({ error: 'Administrator access is required.' });
    return null;
  }
  return current;
}
