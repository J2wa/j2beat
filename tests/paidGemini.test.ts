import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { GEMINI_KEY_HEADER } from '../shared/geminiKey.ts';
import { DEFAULT_MODEL, GEMINI_NEON_MODEL, NEMOTRON_MODEL } from '../shared/models.ts';
import { authenticatePassword, session, sessionCookie } from '../server/auth.ts';
import { geminiApiKeys, paidGeminiApiKey } from '../server/apiKeys.ts';
import { modelAccess } from '../server/modelAccess.ts';
import { resetPaidModelPolicyForTests } from '../server/paidModelPolicy.ts';
import {
  checkPaidGeminiKey,
  paidGeminiHeaders,
  setPaidGeminiKey,
  updateRegularUsersPaidModel,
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

// 2. Admin role auth, ON/OFF toggle for regular users, and isolated studio GEMINI_PAID_API_KEY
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

// Default when ADMIN_PASSWORD is configured: OFF for regular users
const regularGetOff = reply();
await status({ method: 'GET', headers: { host: 'localhost', cookie: regularCookie } }, regularGetOff);
assert.equal(regularGetOff.code, 200);
assert.equal(regularGetOff.data.role, 'user');
assert.equal(regularGetOff.data.paidModel.regularUsersEnabled, false);
assert.equal(regularGetOff.data.paidModel.allowed, false);
assert.equal(regularGetOff.data.paidModel.serverNeonAvailable, false);

// Regular user cannot use Neon (neither server key nor personal key) when OFF
const blockedServerKey = reply();
assert.equal(
  await modelAccess({ headers: { host: 'localhost', cookie: regularCookie } }, blockedServerKey, GEMINI_NEON_MODEL),
  undefined,
);
assert.equal(blockedServerKey.code, 403);

const blockedPersonalKey = reply();
assert.equal(
  await modelAccess(
    { headers: { host: 'localhost', cookie: regularCookie, [GEMINI_KEY_HEADER]: key } },
    blockedPersonalKey,
    GEMINI_NEON_MODEL,
  ),
  undefined,
);
assert.equal(blockedPersonalKey.code, 403);

// Regular user cannot check a personal paid key on POST /api/status when OFF
const blockedPost = reply();
await status(
  { method: 'POST', headers: { host: 'localhost', cookie: regularCookie, [GEMINI_KEY_HEADER]: key } },
  blockedPost,
);
assert.equal(blockedPost.code, 403);

// Regular user cannot toggle the admin setting
const forbiddenToggle = reply();
await status(
  {
    method: 'PUT',
    headers: { host: 'localhost', cookie: regularCookie },
    body: { regularUsersEnabled: true },
  },
  forbiddenToggle,
);
assert.equal(forbiddenToggle.code, 403);

// Admin can ALWAYS use Neon with the studio paid key even while OFF for regular users
assert.deepEqual(
  await modelAccess({ headers: { host: 'localhost', cookie: adminCookie } }, reply(), GEMINI_NEON_MODEL),
  { geminiKey: serverPaidKey },
);

// Admin toggles Paid Model API ON for regular users via PUT /api/status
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

const turnedOn = await updateRegularUsersPaidModel(true);
assert.equal(turnedOn.regularUsersEnabled, true);
assert.equal(turnedOn.serverKeyConfigured, true);
assert.equal(turnedOn.serverNeonAvailable, true);
assert.equal(turnedOn.updatedBy, 'StudioAdmin');

// Regular user now sees Neon enabled via studio key and can use it automatically
const regularGetOn = reply();
await status({ method: 'GET', headers: { host: 'localhost', cookie: regularCookie } }, regularGetOn);
assert.equal(regularGetOn.data.paidModel.regularUsersEnabled, true);
assert.equal(regularGetOn.data.paidModel.allowed, true);
assert.equal(regularGetOn.data.paidModel.serverNeonAvailable, true);

assert.deepEqual(
  await modelAccess({ headers: { host: 'localhost', cookie: regularCookie } }, reply(), GEMINI_NEON_MODEL),
  { geminiKey: serverPaidKey },
);
// Personal key override still works when ON
assert.deepEqual(
  await modelAccess(
    { headers: { host: 'localhost', cookie: regularCookie, [GEMINI_KEY_HEADER]: key } },
    reply(),
    GEMINI_NEON_MODEL,
  ),
  { geminiKey: key },
);

// Admin toggles Paid Model API back OFF -> regular user immediately blocked again
const turnedOff = await updateRegularUsersPaidModel(false);
assert.equal(turnedOff.regularUsersEnabled, false);
const reBlocked = reply();
assert.equal(
  await modelAccess({ headers: { host: 'localhost', cookie: regularCookie } }, reBlocked, GEMINI_NEON_MODEL),
  undefined,
);
assert.equal(reBlocked.code, 403);

console.log(
  'Passed key validation, Neon capability lookup, admin ON/OFF paid model toggle, studio paid key isolation, and credential clearing.',
);
