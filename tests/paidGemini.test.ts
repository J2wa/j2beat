import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { GEMINI_KEY_HEADER } from '../shared/geminiKey.ts';
import { DEFAULT_MODEL, GEMINI_NEON_MODEL, normalizeStudioMode } from '../shared/models.ts';
import { STUDIO_MODE } from '../shared/studioMode.ts';
import { authenticatePassword, session, sessionCookie } from '../server/auth.ts';
import { geminiApiKeys, paidGeminiApiKey, requestPaidGeminiKey } from '../server/apiKeys.ts';
import { withAdminGeminiKey } from '../server/adminGeminiKeys.ts';
import { modelAccess } from '../server/modelAccess.ts';
import { resetPaidModelPolicyForTests, resolveEnabledSwarmMode } from '../server/paidModelPolicy.ts';
import { updateSwarmMode } from '../src/services/paidGemini.ts';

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

async function checkCachedClientKey(apiKey: string) {
  const result = reply();
  await status({
    method: 'POST',
    headers: { host: 'localhost', cookie: userCookieHeader, [GEMINI_KEY_HEADER]: apiKey },
  }, result);
  assert.ok(!JSON.stringify(result.data).includes(key));
  return result;
}

assert.deepEqual((await checkCachedClientKey(key)).data, { neon: true });
errorStatus = 404;
assert.deepEqual((await checkCachedClientKey(key)).data, { neon: false });
errorStatus = 403;
listStatus = 403;
assert.match((await checkCachedClientKey(key)).data.error, /Google rejected/);
assert.match((await checkCachedClientKey('bad')).data.error, /valid Gemini API key/);
errorStatus = 0;
listStatus = 0;

// Historical IDs are still readable but only B1 is offered for new sessions.
assert.equal(STUDIO_MODE.id, 'b1');
for (const path of ['src/App.tsx', 'src/components/AdminPaidModelControl.tsx']) {
  const component = readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  assert.doesNotMatch(component, /aces_music_swarm_mode|SWARM_MODE_OPTIONS|selectSwarmMode|updateSwarmMode|Switch pipeline/);
  assert.match(component, /STUDIO_MODE\.label/);
}
assert.equal(normalizeStudioMode('legacy'), undefined);
assert.equal(normalizeStudioMode('balanced'), 'a1');
assert.equal(normalizeStudioMode('budget'), 'a2');

const withKey = { headers: { host: 'localhost', cookie: userCookieHeader, [GEMINI_KEY_HEADER]: key } };
assert.deepEqual(await modelAccess(withKey, reply(), DEFAULT_MODEL), {});
assert.deepEqual(await modelAccess(withKey, reply(), GEMINI_NEON_MODEL), { geminiKey: key });
const missingKey = reply();
assert.equal(await modelAccess({ headers: { host: 'localhost', cookie: userCookieHeader } }, missingKey, GEMINI_NEON_MODEL), undefined);
assert.equal(missingKey.code, 403);

// 2. Admin auth, studio key isolation, and B1-only policy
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

// The status response also blocks retired modes in cached clients.
const regularGet = reply();
await status({ method: 'GET', headers: { host: 'localhost', cookie: regularCookie } }, regularGet);
assert.equal(regularGet.code, 200);
assert.equal(regularGet.data.role, 'user');
assert.equal(regularGet.data.paidModel.serverKeyConfigured, true);
assert.equal(regularGet.data.paidModel.serverNeonAvailable, true);
assert.equal(regularGet.data.paidModel.swarmMode, 'b1');
assert.deepEqual(regularGet.data.paidModel.disabledModes, ['a1', 'a2']);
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

// Exercise the same admin endpoints used by current and cached clients.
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

const updated = await updateSwarmMode('b1');
assert.equal(updated.swarmMode, 'b1');
assert.equal(updated.serverKeyConfigured, true);
assert.equal(updated.serverNeonAvailable, true);
assert.equal(updated.updatedBy, 'StudioAdmin');

const invalidModeReply = reply();
await status(
  { method: 'PUT', headers: { host: 'localhost', cookie: adminCookie }, body: { swarmMode: 'invalid' } },
  invalidModeReply,
);
assert.equal(invalidModeReply.code, 400);

async function changeAvailability(cookie: string, id: string, enabled: boolean) {
  const result = reply();
  await status({ method: 'PATCH', headers: { host: 'localhost', cookie }, body: { modeAvailability: { id, enabled } } }, result);
  return result;
}

assert.equal((await changeAvailability(regularCookie, 'b1', false)).code, 403);
for (const mode of ['a1', 'a2', 'balanced', 'budget', 'legacy']) {
  const rejected = reply();
  await status({ method: 'PUT', headers: { host: 'localhost', cookie: adminCookie }, body: { swarmMode: mode } }, rejected);
  assert.equal(rejected.code, 400);
  assert.equal((await changeAvailability(adminCookie, mode, true)).code, 400);
  await assert.rejects(resolveEnabledSwarmMode(mode, true), { status: 403 });
}
for (const invalid of ['unknown', null, '', false]) {
  await assert.rejects(resolveEnabledSwarmMode(invalid, true), { status: 400 });
}
assert.equal(await resolveEnabledSwarmMode(undefined, true), 'b1');
assert.equal(await resolveEnabledSwarmMode('b1'), 'b1');

const userAvailability = reply();
await status({ method: 'GET', headers: { host: 'localhost', cookie: regularCookie } }, userAvailability);
assert.deepEqual(userAvailability.data.paidModel.disabledModes, ['a1', 'a2']);
assert.equal(userAvailability.data.paidModel.updatedBy, undefined);
const paused = await changeAvailability(adminCookie, 'b1', false);
assert.deepEqual(paused.data.paidModel.disabledModes, ['a1', 'a2', 'b1']);
await assert.rejects(resolveEnabledSwarmMode(undefined, true), { status: 403 });
await assert.rejects(resolveEnabledSwarmMode('b1'), { status: 403 });
await assert.rejects(updateSwarmMode('b1'), /Enable B1/);
assert.equal((await changeAvailability(adminCookie, 'a1', true)).code, 400);
assert.equal((await changeAvailability(adminCookie, 'b1', true)).code, 200);
assert.equal(await resolveEnabledSwarmMode(undefined, true), 'b1');

async function keySettings(cookie: string, body?: Record<string, unknown>) {
  const result = reply();
  await status({
    method: body ? 'POST' : 'GET',
    query: { settings: 'gemini-keys' },
    headers: { host: 'localhost', cookie },
    body,
  }, result);
  assert.ok(!JSON.stringify(result.data).includes(key));
  return result;
}

const otherAdmin = sessionCookie('OtherAdmin', undefined, 'admin').split(';')[0];
assert.equal((await keySettings(regularCookie)).code, 403);
assert.equal((await keySettings(regularCookie, { action: 'add', label: 'Personal', apiKey: key })).code, 403);
assert.deepEqual((await keySettings(adminCookie)).data, { activeId: null, defaultConfigured: true, keys: [] });
errorStatus = 404; // Google's catalog accepts this key without Neon access.
const added = await keySettings(adminCookie, { action: 'add', label: 'Standard Project', apiKey: key });
errorStatus = 0;
assert.equal(added.code, 200);
assert.equal(added.data.activeId, null);
const [savedKey] = added.data.keys;
assert.deepEqual(savedKey, { id: savedKey.id, label: 'Standard Project', neon: false });
assert.equal((await keySettings(otherAdmin, { action: 'select', activeId: savedKey.id })).code, 400);
assert.equal((await keySettings(adminCookie, { action: 'select', activeId: savedKey.id })).data.activeId, savedKey.id);
assert.deepEqual((await keySettings(otherAdmin)).data.keys, []);

const useKey = withAdminGeminiKey(async (req, res) => {
  await Promise.resolve();
  return res.status(200).json({ standard: geminiApiKeys()[0], neon: requestPaidGeminiKey(req) });
});
async function resolveKey(cookie: string) {
  const result = reply();
  await useKey({ method: 'POST', headers: { host: 'localhost', cookie } }, result);
  return result.data;
}
const selectedStatus = reply();
await status({ method: 'GET', headers: { host: 'localhost', cookie: adminCookie } }, selectedStatus);
assert.equal(selectedStatus.data.paidModel.serverKeyConfigured, true);
assert.equal(selectedStatus.data.paidModel.serverNeonAvailable, false);
assert.deepEqual(await Promise.all([resolveKey(adminCookie), resolveKey(regularCookie), resolveKey(otherAdmin)]), [
  { standard: key, neon: undefined },
  { standard: 'server-key', neon: serverPaidKey },
  { standard: 'server-key', neon: serverPaidKey },
]);
await keySettings(adminCookie, { action: 'select', activeId: null });
assert.deepEqual(await resolveKey(adminCookie), { standard: 'server-key', neon: serverPaidKey });

console.log(
  'Passed Studio mode availability, admin-only key management, account-scoped selection, and Vercel defaults.',
);
