import assert from 'node:assert/strict';
import { MockAgent, setGlobalDispatcher } from 'undici';
import cleanup from '../api/expire-imports.ts';
import serveAudio from '../api/audio.ts';
import { sessionCookie } from '../server/auth.ts';
import { accountAudioScope } from '../server/storageConfig.ts';
import { DIRECT_UPLOAD_LIFETIME_MS, IMPORT_LIFETIME_MS, importedAudioExpiresAt } from '../shared/importExpiry.ts';

const originalEnv = { ...process.env };
process.env.USER_PASSWORD = 'test-expiry-password';
process.env.CRON_SECRET = 'test-cleanup-secret';
process.env.ACES_AUDIO_BACKEND = 'r2';
process.env.R2_ACCOUNT_ID = 'acct123';
process.env.R2_BUCKET_NAME = 'aces-music-test';
process.env.R2_ACCESS_KEY_ID = 'ak-test';
process.env.R2_SECRET_ACCESS_KEY = 'sk-test';
process.env.R2_KEY_PREFIX = 'aces-music/';
delete process.env.ACES_R2_CRON_CLEANUP;
delete process.env.ACES_LEGACY_BLOB_FALLBACK;
delete process.env.ACES_LEGACY_BLOB_CLEANUP;

const now = Date.now();
const owner = 'Alice';
const ownerHash = accountAudioScope(owner);
const otherCookie = sessionCookie('Bob').split(';')[0];
const ownerCookie = sessionCookie(owner).split(';')[0];
const musicPath = (n, scoped = ownerHash) => `music/${scoped}/${String(n).padStart(36, '0')}.mp3`;
const directPath = (n) => `audio/${ownerHash}/${String(n).padStart(36, '0')}.wav`;

function response() {
  return {
    code: 200,
    headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    removeHeader(k) { delete this.headers[k.toLowerCase()]; },
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

assert.equal(importedAudioExpiresAt(new Date(now)), now + IMPORT_LIFETIME_MS);

// 1. Unauthorized cron call rejected
const denied = await cleanup({ method: 'GET', headers: {} }, response());
assert.equal(denied.code, 401);

// 2. Default R2 lifecycle mode performs 0 list / 0 delete calls
const network = new MockAgent();
network.disableNetConnect();
setGlobalDispatcher(network);
try {
  const skipped = await cleanup({ method: 'GET', headers: { authorization: 'Bearer test-cleanup-secret' } }, response());
  assert.equal(skipped.code, 200);
  assert.equal(skipped.body.mode, 'r2-lifecycle');
  assert.equal(skipped.body.skipped, true);
  assert.equal(skipped.body.deleted, 0);

  // 3. Explicit ACES_R2_CRON_CLEANUP=true lists and deletes only expired objects
  process.env.ACES_R2_CRON_CLEANUP = 'true';
  const deletedKeys = [];
  const r2Origin = network.get('https://acct123.r2.cloudflarestorage.com');
  const xmlList = (items, truncated = false, token = '') =>
    `<?xml version="1.0"?><ListBucketResult><IsTruncated>${truncated}</IsTruncated>` +
    (token ? `<NextContinuationToken>${token}</NextContinuationToken>` : '') +
    items.map(({ key, date }) => `<Contents><Key>${key}</Key><LastModified>${new Date(date).toISOString()}</LastModified><Size>12</Size></Contents>`).join('') +
    `</ListBucketResult>`;

  r2Origin.intercept({ method: 'GET', path: /\/aces-music-test\?.*prefix=aces-music%2Fmusic%2F/ })
    .reply(200, xmlList([
      { key: `aces-music/${musicPath(1)}`, date: now - IMPORT_LIFETIME_MS - 1000 },
      { key: `aces-music/${musicPath(2)}`, date: now - IMPORT_LIFETIME_MS + 60_000 },
      { key: 'aces-music/music/keep.mp3', date: 0 },
    ]));
  r2Origin.intercept({ method: 'GET', path: /\/aces-music-test\?.*prefix=aces-music%2Faudio%2F/ })
    .reply(200, xmlList([
      { key: `aces-music/${directPath(1)}`, date: now - DIRECT_UPLOAD_LIFETIME_MS - 1000 },
      { key: `aces-music/${directPath(2)}`, date: now - DIRECT_UPLOAD_LIFETIME_MS + 60_000 },
    ]));
  r2Origin.intercept({ method: 'DELETE', path: /\/aces-music-test\/aces-music\/.*/ }).reply(({ path }) => {
    deletedKeys.push(path);
    return { statusCode: 204 };
  }).times(2);

  const swept = await cleanup({ method: 'GET', headers: { authorization: 'Bearer test-cleanup-secret' } }, response());
  assert.equal(swept.code, 200);
  assert.equal(swept.body.mode, 'r2-cron');
  assert.equal(swept.body.deleted, 2);
  assert.equal(deletedKeys.length, 2);
  assert.ok(deletedKeys.some(p => p.endsWith(musicPath(1))));
  assert.ok(deletedKeys.some(p => p.endsWith(directPath(1))));

  // 4. Cross-account access rejected with 403 before touching storage
  const crossAccount = await serveAudio({
    method: 'GET',
    headers: { host: 'localhost', cookie: otherCookie },
    query: { path: musicPath(2) },
  }, response());
  assert.equal(crossAccount.code, 403);

  // 5. Expired audio returns 410 immediately
  r2Origin.intercept({ method: 'GET', path: `/aces-music-test/aces-music/${musicPath(1)}` }).reply(
    200,
    Buffer.from('ID3-expired'),
    { headers: { 'content-type': 'audio/mpeg', 'content-length': '11', 'last-modified': new Date(now - IMPORT_LIFETIME_MS - 1000).toUTCString() } },
  );
  const expired = await serveAudio({
    method: 'GET',
    headers: { host: 'localhost', cookie: ownerCookie },
    query: { path: musicPath(1) },
  }, response());
  assert.equal(expired.code, 410);

  network.assertNoPendingInterceptors();
  console.log('Passed R2 lifecycle zero-op cron, explicit cron cleanup, cross-account 403, and 410 expiry.');
} finally {
  await network.close();
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
}
