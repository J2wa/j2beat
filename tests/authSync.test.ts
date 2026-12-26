import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { inspectSession, requireSession, session, sessionCookie } from '../server/auth.ts';
import { exportPasswordVersion } from '../server/exportIdentity.ts';

const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const spotifyPath = fileURLToPath(new URL('../api/spotify.py', import.meta.url));
const originalEnv = { ...process.env };
const originalNow = Date.now;

type EnvVars = {
  USER_PASSWORD?: string;
  ADMIN_PASSWORD?: string;
  MUSIC_EXPORT_ACCOUNT_PASSWORD_HASHES?: string;
};

type PythonCheckResult = {
  verifyStatus: string;
  valid: boolean;
  httpStatus: number;
  error: string | null;
};

const pythonScript = `
import importlib.util, io, json, os, sys, types
from pathlib import Path
from unittest.mock import patch

payload = json.loads(sys.argv[1])
spec = importlib.util.spec_from_file_location('spotify', payload['spotifyPath'])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

def download(command, folder, env, notify):
    Path(folder, 'Test song.mp3').write_bytes(b'fake audio')
    return types.SimpleNamespace(returncode=0, stdout=b'', stderr=b'')

requests = types.SimpleNamespace(
    put=lambda url, **kwargs: types.SimpleNamespace(ok=kwargs['headers']['x-vercel-blob-access'] == 'private')
)
body = json.dumps({'url': 'https://open.spotify.com/track/' + 'a' * 22, 'rightsConfirmed': True}).encode()
headers = {**payload['headers'], 'Content-Length': str(len(body))}

with patch.dict(sys.modules, {'requests': requests}), patch.object(module, 'run_download', side_effect=download):
    verify_status, _ = module.verify_session(payload['headers'])
    valid = module.valid_session(payload['headers'])
    h = module.handler.__new__(module.handler)
    h.headers = headers
    h.rfile = io.BytesIO(body)
    result = []
    h.reply = lambda status, data: result.append((status, data))
    h.do_POST()

status, data = result[0]
print(json.dumps({
    'verifyStatus': verify_status,
    'valid': valid,
    'httpStatus': status,
    'error': data.get('error'),
}))
`;

function applyEnv(env: EnvVars) {
  for (const key of ['USER_PASSWORD', 'ADMIN_PASSWORD', 'MUSIC_EXPORT_ACCOUNT_PASSWORD_HASHES'] as const) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  process.env.BLOB_READ_WRITE_TOKEN = 'test-blob';
}

function callNodeRequireSession(headers: Record<string, string>) {
  const response = {
    code: 200,
    data: null as { error?: string } | null,
    setHeader() {},
    status(code: number) {
      this.code = code;
      return this;
    },
    json(data: { error?: string }) {
      this.data = data;
      return this;
    },
  };
  const allowed = requireSession({ headers }, response);
  return { allowed, code: response.code, error: response.data?.error ?? null };
}

function callPythonSpotify(env: EnvVars, headers: Record<string, string>): PythonCheckResult {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ACES_AUDIO_BACKEND: 'blob',
    BLOB_READ_WRITE_TOKEN: 'test-blob',
    USER_PASSWORD: env.USER_PASSWORD ?? '',
    ADMIN_PASSWORD: env.ADMIN_PASSWORD ?? '',
    MUSIC_EXPORT_ACCOUNT_PASSWORD_HASHES: env.MUSIC_EXPORT_ACCOUNT_PASSWORD_HASHES ?? '',
  };
  const run = spawnSync(
    python,
    ['-B', '-c', pythonScript, JSON.stringify({ spotifyPath, headers })],
    { env: childEnv, encoding: 'utf8' },
  );
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return JSON.parse(run.stdout.trim()) as PythonCheckResult;
}

function mintExpiredCookie(name: string, role: 'user' | 'admin') {
  const now = originalNow();
  Date.now = () => now - 13 * 60 * 60 * 1000;
  try {
    return sessionCookie(name, undefined, role).split(';')[0];
  } finally {
    Date.now = originalNow;
  }
}

try {
  const ownerHash = createHash('sha256').update('owner-export-pass').digest('hex');
  const exportHashes = JSON.stringify({ Owner: ownerHash });

  // 1. Regular user without ADMIN_PASSWORD
  {
    const env: EnvVars = { USER_PASSWORD: 'regular-password' };
    applyEnv(env);
    const cookie = sessionCookie('Regular', undefined, 'user').split(';')[0];
    const headers = { cookie, host: 'music.test', origin: 'https://music.test' };
    assert.equal(inspectSession({ headers }).status, 'valid');
    assert.equal(session({ headers })?.role, 'user');
    assert.deepEqual(callNodeRequireSession(headers), { allowed: true, code: 200, error: null });
    assert.deepEqual(callPythonSpotify(env, headers), {
      verifyStatus: 'valid',
      valid: true,
      httpStatus: 200,
      error: null,
    });
  }

  // 2. Regular user WITH ADMIN_PASSWORD
  {
    const env: EnvVars = { USER_PASSWORD: 'regular-password', ADMIN_PASSWORD: 'admin-password' };
    applyEnv(env);
    const cookie = sessionCookie('Regular', undefined, 'user').split(';')[0];
    const headers = { cookie, host: 'music.test', origin: 'https://music.test' };
    assert.equal(inspectSession({ headers }).status, 'valid');
    assert.equal(session({ headers })?.role, 'user');
    assert.deepEqual(callNodeRequireSession(headers), { allowed: true, code: 200, error: null });
    assert.deepEqual(callPythonSpotify(env, headers), {
      verifyStatus: 'valid',
      valid: true,
      httpStatus: 200,
      error: null,
    });
  }

  // 3. Admin user WITH USER_PASSWORD + ADMIN_PASSWORD
  {
    const env: EnvVars = { USER_PASSWORD: 'regular-password', ADMIN_PASSWORD: 'admin-password' };
    applyEnv(env);
    const cookie = sessionCookie('Admin', undefined, 'admin').split(';')[0];
    const headers = { cookie, host: 'music.test', origin: 'https://music.test' };
    assert.equal(inspectSession({ headers }).status, 'valid');
    assert.equal(session({ headers })?.role, 'admin');
    assert.deepEqual(callNodeRequireSession(headers), { allowed: true, code: 200, error: null });
    assert.deepEqual(callPythonSpotify(env, headers), {
      verifyStatus: 'valid',
      valid: true,
      httpStatus: 200,
      error: null,
    });
  }

  // 4. Admin user WITH ADMIN_PASSWORD only (USER_PASSWORD unset)
  {
    const env: EnvVars = { ADMIN_PASSWORD: 'admin-password' };
    applyEnv(env);
    const cookie = sessionCookie('AdminOnly', undefined, 'admin').split(';')[0];
    const headers = { cookie, host: 'music.test', origin: 'https://music.test' };
    assert.equal(inspectSession({ headers }).status, 'valid');
    assert.equal(session({ headers })?.role, 'admin');
    assert.deepEqual(callNodeRequireSession(headers), { allowed: true, code: 200, error: null });
    assert.deepEqual(callPythonSpotify(env, headers), {
      verifyStatus: 'valid',
      valid: true,
      httpStatus: 200,
      error: null,
    });
  }

  // 5. Export-password-protected user (with and without exportVersion) and admin with same name
  {
    const env: EnvVars = {
      USER_PASSWORD: 'regular-password',
      ADMIN_PASSWORD: 'admin-password',
      MUSIC_EXPORT_ACCOUNT_PASSWORD_HASHES: exportHashes,
    };
    applyEnv(env);

    const version = exportPasswordVersion('Owner', 'owner-export-pass') ?? undefined;
    assert.ok(version);

    const verifiedHeaders = {
      cookie: sessionCookie('Owner', undefined, 'user', version).split(';')[0],
      host: 'music.test',
      origin: 'https://music.test',
    };
    assert.equal(inspectSession({ headers: verifiedHeaders }).status, 'valid');
    assert.equal(session({ headers: verifiedHeaders })?.exportVerified, true);
    assert.deepEqual(callNodeRequireSession(verifiedHeaders), { allowed: true, code: 200, error: null });
    assert.deepEqual(callPythonSpotify(env, verifiedHeaders), {
      verifyStatus: 'valid',
      valid: true,
      httpStatus: 200,
      error: null,
    });

    const missingVersionHeaders = {
      cookie: sessionCookie('Owner', undefined, 'user').split(';')[0],
      host: 'music.test',
      origin: 'https://music.test',
    };
    assert.equal(inspectSession({ headers: missingVersionHeaders }).status, 'expired');
    assert.equal(session({ headers: missingVersionHeaders }), null);
    assert.deepEqual(callNodeRequireSession(missingVersionHeaders), {
      allowed: false,
      code: 401,
      error: 'Your session has expired. Please sign in again.',
    });
    assert.deepEqual(callPythonSpotify(env, missingVersionHeaders), {
      verifyStatus: 'expired',
      valid: false,
      httpStatus: 401,
      error: 'Your session has expired. Please sign in again to import music.',
    });

    const adminSameNameHeaders = {
      cookie: sessionCookie('Owner', undefined, 'admin').split(';')[0],
      host: 'music.test',
      origin: 'https://music.test',
    };
    assert.equal(inspectSession({ headers: adminSameNameHeaders }).status, 'valid');
    assert.equal(session({ headers: adminSameNameHeaders })?.role, 'admin');
    assert.deepEqual(callNodeRequireSession(adminSameNameHeaders), { allowed: true, code: 200, error: null });
    assert.deepEqual(callPythonSpotify(env, adminSameNameHeaders), {
      verifyStatus: 'valid',
      valid: true,
      httpStatus: 200,
      error: null,
    });
  }

  // 6. Genuinely expired session minted by sessionCookie
  {
    const env: EnvVars = { USER_PASSWORD: 'regular-password', ADMIN_PASSWORD: 'admin-password' };
    applyEnv(env);
    for (const role of ['user', 'admin'] as const) {
      const headers = {
        cookie: mintExpiredCookie('ExpiredUser', role),
        host: 'music.test',
        origin: 'https://music.test',
      };
      assert.equal(inspectSession({ headers }).status, 'expired');
      assert.equal(session({ headers }), null);
      assert.deepEqual(callNodeRequireSession(headers), {
        allowed: false,
        code: 401,
        error: 'Your session has expired. Please sign in again.',
      });
      assert.deepEqual(callPythonSpotify(env, headers), {
        verifyStatus: 'expired',
        valid: false,
        httpStatus: 401,
        error: 'Your session has expired. Please sign in again to import music.',
      });
    }
  }

  // 7. Forged expired cookie returns generic unauthenticated 401 (never "expired")
  {
    const env: EnvVars = { USER_PASSWORD: 'regular-password', ADMIN_PASSWORD: 'admin-password' };
    applyEnv(env);
    const payload = Buffer.from(JSON.stringify({ name: 'Forged', role: 'user', exp: Date.now() - 60_000 })).toString('base64url');
    const headers = {
      cookie: `aces_music_session=${payload}.forged-signature`,
      host: 'music.test',
      origin: 'https://music.test',
    };
    assert.equal(inspectSession({ headers }).status, 'unauthenticated');
    assert.deepEqual(callNodeRequireSession(headers), {
      allowed: false,
      code: 401,
      error: 'Please sign in to continue.',
    });
    assert.deepEqual(callPythonSpotify(env, headers), {
      verifyStatus: 'unauthenticated',
      valid: false,
      httpStatus: 401,
      error: 'Please sign in to import music.',
    });
  }

  // 8. Mismatched Origin returns 403 in both runtimes
  {
    const env: EnvVars = { USER_PASSWORD: 'regular-password', ADMIN_PASSWORD: 'admin-password' };
    applyEnv(env);
    const headers = {
      cookie: sessionCookie('Regular', undefined, 'user').split(';')[0],
      host: 'music.test',
      origin: 'https://evil.test',
    };
    assert.deepEqual(callNodeRequireSession(headers), {
      allowed: false,
      code: 403,
      error: 'Request origin is not allowed.',
    });
    assert.deepEqual(callPythonSpotify(env, headers), {
      verifyStatus: 'invalid_origin',
      valid: false,
      httpStatus: 403,
      error: 'Request origin is not allowed.',
    });
  }

  console.log('Passed Node <-> Python authentication synchronization tests.');
} finally {
  Date.now = originalNow;
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
}
