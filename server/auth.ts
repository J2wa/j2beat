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

export type SessionInspection =
  | { status: 'valid'; session: Session }
  | { status: 'expired' }
  | { status: 'unauthenticated' };

// Keep synchronized with signing_secret() in api/spotify.py.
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

// Keep synchronized with verify_session() in api/spotify.py.
export function inspectSession(req: any): SessionInspection {
  if (!configured()) return { status: 'unauthenticated' };
  try {
    const token = String(req?.headers?.cookie || '')
      .split(';')
      .map(s => s.trim())
      .find(s => s.startsWith(COOKIE + '='))
      ?.slice(COOKIE.length + 1);
    if (!token || token.length > 2048) return { status: 'unauthenticated' };
    const [payload, signature, extra] = token.split('.');
    if (!payload || !signature || extra || !timingSafeEqual(digest(signature), digest(sign(payload)))) {
      return { status: 'unauthenticated' };
    }
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (
      !data ||
      typeof data !== 'object' ||
      typeof data.name !== 'string' ||
      data.name.length === 0 ||
      data.name.length > 80 ||
      typeof data.exp !== 'number' ||
      !Number.isFinite(data.exp)
    ) {
      return { status: 'unauthenticated' };
    }
    if (data.role !== undefined && data.role !== 'user' && data.role !== 'admin') {
      return { status: 'unauthenticated' };
    }
    const role: UserRole = data.role === 'admin' && adminConfigured() ? 'admin' : 'user';
    if (data.exp <= Date.now()) return { status: 'expired' };
    const version = exportPasswordVersion(data.name);
    if (role === 'user' && version && data.exportVersion !== version) return { status: 'expired' };
    return {
      status: 'valid',
      session: {
        name: data.name,
        role,
        exp: data.exp,
        ...(version ? { exportVerified: data.exportVersion === version } : {}),
      },
    };
  } catch {
    return { status: 'unauthenticated' };
  }
}

export function session(req: any): Session | null {
  const result = inspectSession(req);
  return result.status === 'valid' ? result.session : null;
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
  const result = inspectSession(req);
  if (result.status === 'expired') {
    res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
    return false;
  }
  if (result.status !== 'valid') {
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
