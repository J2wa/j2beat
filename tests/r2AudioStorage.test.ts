import assert from 'node:assert/strict';
import { MockAgent, setGlobalDispatcher } from 'undici';
import uploadHandler from '../api/upload.ts';
import audioHandler from '../api/audio.ts';
import annotateHandler from '../api/annotate.ts';
import { sessionCookie } from '../server/auth.ts';
import { presignR2PutObject, r2ObjectKey } from '../server/r2Storage.ts';
import { accountAudioScope } from '../server/storageConfig.ts';

const originalEnv = { ...process.env };
process.env.USER_PASSWORD = 'test-r2-password';
process.env.GEMINI_API_KEY = 'test-gemini-key';
process.env.ACES_AUDIO_BACKEND = 'r2';
process.env.ACES_STATE_BACKEND = 'memory';
process.env.R2_ACCOUNT_ID = 'cfacct123';
process.env.R2_BUCKET_NAME = 'aces-music-private';
process.env.R2_ACCESS_KEY_ID = 'test-r2-access-key';
process.env.R2_SECRET_ACCESS_KEY = 'test-r2-secret-key';
process.env.R2_KEY_PREFIX = 'aces-music/';
delete process.env.ACES_LEGACY_BLOB_FALLBACK;
delete process.env.ACES_LEGACY_BLOB_AUDIO_READ;

function syntheticWavBytes(durationSamples = 64): Buffer {
  const dataSize = durationSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(16000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function makeRes() {
  return {
    code: 200,
    headers: {} as Record<string, string>,
    body: undefined as any,
    setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v; },
    removeHeader(k: string) { delete this.headers[k.toLowerCase()]; },
    status(code: number) { this.code = code; return this; },
    json(body: any) { this.body = body; return this; },
    end() { return this; },
  };
}

const aliceCookie = sessionCookie('Alice').split(';')[0];
const bobCookie = sessionCookie('Bob').split(';')[0];
const aliceHash = accountAudioScope('Alice');

// 1. Key prefix & traversal guard
assert.equal(r2ObjectKey('audio/test.wav'), 'aces-music/audio/test.wav');
assert.throws(() => r2ObjectKey('../escape.wav'), /Invalid audio storage path/);

// 2. Presigned URL signs content-length, content-type, host, and enforces TTL clamp
const presigned = presignR2PutObject({
  logicalPath: `audio/${aliceHash}/11111111-1111-1111-1111-111111111111.wav`,
  contentType: 'audio/wav',
  contentLength: 172,
  expiresInSeconds: 99999,
  now: new Date('2026-12-26T00:00:00Z'),
});
const signedUrl = new URL(presigned.uploadUrl);
assert.equal(signedUrl.searchParams.get('X-Amz-SignedHeaders'), 'content-length;content-type;host');
assert.equal(signedUrl.searchParams.get('X-Amz-Expires'), '1800');
assert.ok(!presigned.uploadUrl.includes('test-r2-secret-key'));

// 3. /api/upload auth, MIME, size, legacy client error, and happy path
const unauth = makeRes();
await uploadHandler({ method: 'POST', headers: { host: 'localhost' }, body: { contentType: 'audio/wav', size: 172 } }, unauth);
assert.equal(unauth.code, 401);

const badMime = makeRes();
await uploadHandler({ method: 'POST', headers: { host: 'localhost', cookie: aliceCookie }, body: { contentType: 'text/plain', size: 172 } }, badMime);
assert.equal(badMime.code, 400);

const tooBig = makeRes();
await uploadHandler({ method: 'POST', headers: { host: 'localhost', cookie: aliceCookie }, body: { contentType: 'audio/wav', size: 101 * 1024 * 1024 } }, tooBig);
assert.equal(tooBig.code, 413);

const legacyClient = makeRes();
await uploadHandler({ method: 'POST', headers: { host: 'localhost', cookie: aliceCookie }, body: { type: 'blob.generate-client-token' } }, legacyClient);
assert.equal(legacyClient.code, 400);
assert.equal(legacyClient.body.code, 'CLIENT_UPDATE_REQUIRED');

const validUpload = makeRes();
await uploadHandler({
  method: 'POST',
  headers: { host: 'localhost', cookie: aliceCookie },
  body: { filename: 'synthetic.wav', contentType: 'audio/wav', size: 4_000_000 },
}, validUpload);
assert.equal(validUpload.code, 200);
assert.equal(validUpload.body.provider, 'r2');
assert.ok(validUpload.body.path.startsWith(`audio/${aliceHash}/`));
assert.ok(validUpload.body.uploadUrl.includes('X-Amz-Signature='));

// 4. Cross-account denial on api/annotate.ts and api/audio.ts
const network = new MockAgent();
network.disableNetConnect();
setGlobalDispatcher(network);
try {
  const r2 = network.get('https://cfacct123.r2.cloudflarestorage.com');

  const bobAnnotate = makeRes();
  await annotateHandler({
    method: 'POST',
    headers: { host: 'localhost', cookie: bobCookie },
    body: {
      action: 'annotate',
      audio: { path: validUpload.body.path, type: 'audio/wav' },
      audioDuration: 10,
    },
  }, bobAnnotate);
  assert.equal(bobAnnotate.code, 403);

  const bobAudio = makeRes();
  await audioHandler({
    method: 'GET',
    headers: { host: 'localhost', cookie: bobCookie },
    query: { path: `music/${aliceHash}/22222222-2222-2222-2222-222222222222.mp3` },
  }, bobAudio);
  assert.equal(bobAudio.code, 403);

  // 5. Structured 503 + Retry-After when R2 is rate-limited / unavailable
  const synth = syntheticWavBytes();
  r2.intercept({ method: 'GET', path: `/aces-music-private/aces-music/${validUpload.body.path}` }).reply(429, '<Error><Code>SlowDown</Code></Error>');
  r2.intercept({ method: 'DELETE', path: `/aces-music-private/aces-music/${validUpload.body.path}` }).reply(204);
  const throttled = makeRes();
  await annotateHandler({
    method: 'POST',
    headers: { host: 'localhost', cookie: aliceCookie },
    body: {
      action: 'annotate',
      audio: { path: validUpload.body.path, type: 'audio/wav' },
      audioDuration: 10,
    },
  }, throttled);
  assert.equal(throttled.code, 429);
  assert.equal(throttled.body.storageUnavailable, true);
  assert.equal(throttled.body.code, 'STORAGE_RATE_LIMITED');
  assert.ok(Number(throttled.headers['retry-after']) >= 120);

  // 6. Legacy Blob read fallback stays disabled by default on R2 404
  const musicPath = `music/${aliceHash}/33333333-3333-3333-3333-333333333333.mp3`;
  r2.intercept({ method: 'GET', path: `/aces-music-private/aces-music/${musicPath}` }).reply(404, '');
  const missing = makeRes();
  await audioHandler({
    method: 'GET',
    headers: { host: 'localhost', cookie: aliceCookie },
    query: { path: musicPath },
  }, missing);
  assert.equal(missing.code, 404);

  // 7. Expired direct upload rejected with 410 and deleted cleanly
  r2.intercept({ method: 'GET', path: `/aces-music-private/aces-music/${validUpload.body.path}` }).reply(
    200,
    synth,
    { headers: { 'content-type': 'audio/wav', 'content-length': String(synth.byteLength), 'last-modified': new Date(Date.now() - 3 * 60 * 60 * 1000).toUTCString() } },
  );
  r2.intercept({ method: 'DELETE', path: `/aces-music-private/aces-music/${validUpload.body.path}` }).reply(204);
  const expiredUpload = makeRes();
  await annotateHandler({
    method: 'POST',
    headers: { host: 'localhost', cookie: aliceCookie },
    body: {
      action: 'annotate',
      audio: { path: validUpload.body.path, type: 'audio/wav' },
      audioDuration: 10,
    },
  }, expiredUpload);
  assert.equal(expiredUpload.code, 410);

  network.assertNoPendingInterceptors();
  console.log('Passed R2 SigV4 presigning, auth/MIME/size checks, cross-account 403, 429 Retry-After, no legacy fallback, and 410 expiry.');
} finally {
  await network.close();
  for (const k of Object.keys(process.env)) if (!(k in originalEnv)) delete process.env[k];
  Object.assign(process.env, originalEnv);
}
