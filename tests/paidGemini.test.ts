import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { GEMINI_KEY_HEADER } from '../shared/geminiKey.ts';
import { DEFAULT_MODEL, DEFAULT_SWARM_MODE, GEMINI_NEON_MODEL, NEMOTRON_MODEL } from '../shared/models.ts';
import { authenticatePassword, session, sessionCookie } from '../server/auth.ts';
import { geminiApiKeys, paidGeminiApiKey } from '../server/apiKeys.ts';
import { modelAccess } from '../server/modelAccess.ts';
import { resetPaidModelPolicyForTests } from '../server/paidModelPolicy.ts';
import {
  checkPaidGeminiKey,
  paidGeminiHeaders,
  setPaidGeminiKey,
  updateSwarmMode,
} from '../src/services/paidGemini.ts';

const key = 'test-personal-key-12345';
const serverPaidKey = 'test-studio-paid-key-99999';
let errorStatus = 0;
let listStatus = 0;
let checks = 0;

(globalThis as any).MockGemini = class {
  constructor(options: { apiKey: string }) {
    assert.equal(options.apiKey, key);
  }
  models = {
    get: async ({ model }: { model: string }) => {
      assert.equal(model, GEMINI_NEON_MODEL);
      checks++;
      if (errorStatus) throw Object.assign(new Error(key), { status: errorStatus });
      return { supportedActions: ['generateContent'] };
    },
    list: async () => {
      if (listStatus) throw Object.assign(new Error(key), { status: listStatus });
      return [];
    },
  };
};

const url = new URL('../api/status.ts', import.meta.url);
const source = readFileSync(url, 'utf8')
  .replace("import { GoogleGenAI } from '@google/genai';", 'const GoogleGenAI = globalThis.MockGemini;')
  .replace(/from '(\.\.\/[^']+)\.js'/g, (_, path) => 'from ' + JSON.stringify(new URL(path + '.ts', url).href));
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { default: status } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));

function reply() {
  return {
    code: 200,
    data: {} as any,
    setHeader() {},
    status(code: number) {
      this.code = code;
      return this;
    },
    json(data: object) {
      this.data = data;
      return this;
    },
  };
}

// 1. Existing personal key validation & session checks (no ADMIN_PASSWORD configured)
delete process.env.ADMIN_PASSWORD;
delete process.env.GEMINI_PAID_API_KEY;
delete process.env.PAID_MODEL_REGULAR_USERS_DEFAULT;
process.env.USER_PASSWORD = 'regular-user-pass';
process.env.GEMINI_API_KEY = 'server-key';
resetPaidModelPolicyForTests();

const userCookieHeader = sessionCookie('Annotator', undefined, 'user').split(';')[0];

// Unauthenticated POST rejected
const unauthReply = reply();
await status({ method: 'POST', headers: { host: 'localhost', [GEMINI_KEY_HEADER]: key } }, unauthReply);
assert.equal(unauthReply.code, 401);
assert.equal(checks, 0);

globalThis.fetch = async (input, options) => {
  assert.equal(input, '/api/status');
  const result = reply();
  const headers: Record<string, any> = {
    host: 'localhost',
    cookie: userCookieHeader,
    ...(options?.headers as Record<string, string> | undefined),
  };
  const body = options?.body ? JSON.parse(String(options.body)) : undefined;
  await status({ method: options?.method || 'GET', headers, body }, result);
  assert.ok(!JSON.stringify(result.data).includes(key));
  assert.ok(!JSON.stringify(result.data).includes(serverPaidKey));
  return Response.json(result.data, { status: result.code });
};

const signal = new AbortController().signal;
assert.deepEqual(await checkPaidGeminiKey(key, signal), { neon: true });
errorStatus = 404;
assert.deepEqual(await checkPaidGeminiKey(key, signal), { neon: false });
errorStatus = 403;
listStatus = 403;
await assert.rejects(checkPaidGeminiKey(key, signal), /Google rejected/);
await assert.rejects(checkPaidGeminiKey('bad', signal), /valid Gemini API key/);
errorStatus = 0;
listStatus = 0;

setPaidGeminiKey(key);
assert.deepEqual(paidGeminiHeaders(GEMINI_NEON_MODEL), { [GEMINI_KEY_HEADER]: key });
assert.deepEqual(paidGeminiHeaders(DEFAULT_MODEL, true), { [GEMINI_KEY_HEADER]: key });
assert.deepEqual(paidGeminiHeaders(NEMOTRON_MODEL), {});
assert.deepEqual(paidGeminiHeaders(DEFAULT_MODEL), {});

const withKey = { headers: { host: 'localhost', cookie: userCookieHeader, [GEMINI_KEY_HEADER]: key } };
assert.deepEqual(await modelAccess(withKey, reply(), DEFAULT_MODEL), {});
assert.deepEqual(await modelAccess(withKey, reply(), GEMINI_NEON_MODEL), { geminiKey: key });
const missingKey = reply();
assert.equal(await modelAccess({ headers: { host: 'localhost', cookie: userCookieHeader } }, missingKey, GEMINI_NEON_MODEL), undefined);
assert.equal(missingKey.code, 403);
setPaidGeminiKey();
assert.deepEqual(paidGeminiHeaders(GEMINI_NEON_MODEL), {});

// 2. Admin role auth, studio GEMINI_PAID_API_KEY isolation, and A1/A2/B1/Legacy policy
process.env.ADMIN_PASSWORD = 'super-secret-admin-pass';
process.env.GEMINI_PAID_API_KEY = serverPaidKey;
resetPaidModelPolicyForTests();

assert.equal(authenticatePassword('super-secret-admin-pass'), 'admin');
assert.equal(authenticatePassword('regular-user-pass'), 'user');
assert.equal(authenticatePassword('wrong-pass'), null);
assert.equal(paidGeminiApiKey(), serverPaidKey);
assert.ok(!geminiApiKeys().includes(serverPaidKey));

const regularCookie = sessionCookie('RegularUser', undefined, 'user').split(';')[0];
const adminCookie = sessionCookie('StudioAdmin', undefined, 'admin').split(';')[0];
assert.equal(session({ headers: { cookie: regularCookie } })?.role, 'user');
assert.equal(session({ headers: { cookie: adminCookie } })?.role, 'admin');

// Regular users see studio Neon availability and default A1 mode (no ON/OFF gate)
const regularGet = reply();
await status({ method: 'GET', headers: { host: 'localhost', cookie: regularCookie } }, regularGet);
assert.equal(regularGet.code, 200);
assert.equal(regularGet.data.role, 'user');
assert.equal(regularGet.data.paidModel.serverKeyConfigured, true);
assert.equal(regularGet.data.paidModel.serverNeonAvailable, true);
assert.equal(regularGet.data.paidModel.swarmMode, DEFAULT_SWARM_MODE);
assert.equal('regularUsersEnabled' in regularGet.data.paidModel, false);
assert.equal('allowed' in regularGet.data.paidModel, false);

// Regular users can always use Neon with studio key or override with a personal key
assert.deepEqual(
  await modelAccess({ headers: { host: 'localhost', cookie: regularCookie } }, reply(), GEMINI_NEON_MODEL),
  { geminiKey: serverPaidKey },
);
assert.deepEqual(
  await modelAccess(
    { headers: { host: 'localhost', cookie: regularCookie, [GEMINI_KEY_HEADER]: key } },
    reply(),
    GEMINI_NEON_MODEL,
  ),
  { geminiKey: key },
);

// Regular users can verify a personal paid key on POST /api/status
const userKeyCheck = reply();
await status(
  { method: 'POST', headers: { host: 'localhost', cookie: regularCookie, [GEMINI_KEY_HEADER]: key } },
  userKeyCheck,
);
assert.equal(userKeyCheck.code, 200);
assert.deepEqual(userKeyCheck.data, { neon: true });

// Without studio paid key OR personal key, Neon access returns 403
delete process.env.GEMINI_PAID_API_KEY;
const missingStudioAndPersonal = reply();
assert.equal(
  await modelAccess({ headers: { host: 'localhost', cookie: regularCookie } }, missingStudioAndPersonal, GEMINI_NEON_MODEL),
  undefined,
);
assert.equal(missingStudioAndPersonal.code, 403);
process.env.GEMINI_PAID_API_KEY = serverPaidKey;

// Regular user cannot update the default swarm mode
const forbiddenSwarmChange = reply();
await status(
  {
    method: 'PUT',
    headers: { host: 'localhost', cookie: regularCookie },
    body: { swarmMode: 'b1' },
  },
  forbiddenSwarmChange,
);
assert.equal(forbiddenSwarmChange.code, 403);

// Admin switches swarm mode between A1, A2, B1, and Legacy via PUT /api/status
globalThis.fetch = async (input, options) => {
  assert.equal(input, '/api/status');
  const result = reply();
  const headers: Record<string, any> = {
    host: 'localhost',
    cookie: adminCookie,
    ...(options?.headers as Record<string, string> | undefined),
  };
  const body = options?.body ? JSON.parse(String(options.body)) : undefined;
  await status({ method: options?.method || 'GET', headers, body }, result);
  assert.ok(!JSON.stringify(result.data).includes(serverPaidKey));
  return Response.json(result.data, { status: result.code });
};

for (const nextMode of ['a2', 'b1', 'legacy', 'a1'] as const) {
  const updated = await updateSwarmMode(nextMode);
  assert.equal(updated.swarmMode, nextMode);
  assert.equal(updated.serverKeyConfigured, true);
  assert.equal(updated.serverNeonAvailable, true);
  assert.equal(updated.updatedBy, 'StudioAdmin');
}

// Legacy aliases normalize cleanly ('balanced' -> 'a1', 'budget' -> 'a2'), invalid rejects with 400
for (const [alias, expected] of [['balanced', 'a1'], ['budget', 'a2']] as const) {
  const aliasReply = reply();
  await status(
    { method: 'PUT', headers: { host: 'localhost', cookie: adminCookie }, body: { swarmMode: alias } },
    aliasReply,
  );
  assert.equal(aliasReply.code, 200);
  assert.equal(aliasReply.data.paidModel.swarmMode, expected);
}

const invalidModeReply = reply();
await status(
  { method: 'PUT', headers: { host: 'localhost', cookie: adminCookie }, body: { swarmMode: 'invalid' } },
  invalidModeReply,
);
assert.equal(invalidModeReply.code, 400);

console.log(
  'Passed key validation, Neon capability lookup, open Neon access, studio key isolation, and admin A1/A2/B1/Legacy swarm policy checks.',
);
