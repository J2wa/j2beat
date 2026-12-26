import assert from 'node:assert/strict';
import ts from 'typescript';
import { readFileSync } from 'node:fs';

globalThis.window = { dispatchEvent: () => {} };
globalThis.CustomEvent = class {};

const source = readFileSync(new URL('../src/services/geminiService.ts', import.meta.url), 'utf8')
  .replace(/import .*shared\/models';/, "const DEFAULT_MODEL='test';")
  .replace("'../../shared/research'", JSON.stringify(new URL('../shared/research.ts', import.meta.url).href));
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { annotateAudio, annotateAudioSwarm, refineAnnotation, uploadAudioToPresignedUrl } = await import(
  'data:text/javascript;base64,' + Buffer.from(code).toString('base64')
);

const file = { name: 'song.mp3', type: 'audio/mpeg', size: 4 * 1024 * 1024 };
const presignBody = (path = 'audio/0123456789abcdef0123456789abcdef/11111111-1111-1111-1111-111111111111.mp3') => ({
  provider: 'r2',
  uploadUrl: 'https://r2.test/aces-music-bucket/aces-music/' + path + '?X-Amz-Signature=sig',
  method: 'PUT',
  headers: { 'Content-Type': 'audio/mpeg' },
  path,
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  maxBytes: 100 * 1024 * 1024,
});

// 1. Authorization timeout and login failure stop before PUT
let puts = 0;
globalThis.fetch = async () => { throw new Error('timeout'); };
await assert.rejects(annotateAudio(file), /Upload permission request/);
assert.equal(puts, 0);

globalThis.fetch = async () => new Response(JSON.stringify({ error: 'Please sign in' }), { status: 401 });
await assert.rejects(annotateAudio(file), /Please sign in/);
assert.equal(puts, 0);

// 2. Oversized file rejected before calling /api/upload
let uploadAuthCalls = 0;
globalThis.fetch = async () => { uploadAuthCalls++; return Response.json(presignBody()); };
await assert.rejects(annotateAudio({ name: 'huge.wav', type: 'audio/wav', size: 101 * 1024 * 1024 }), /100 MB/);
assert.equal(uploadAuthCalls, 0);

// 3. Full presigned R2 PUT flow (no @vercel/blob/client)
let calls = 0;
let sent;
globalThis.fetch = async (url, options) => {
  calls++;
  if (url === '/api/upload') {
    assert.ok(options.signal);
    const req = JSON.parse(options.body);
    assert.equal(req.filename, 'song.mp3');
    assert.equal(req.contentType, 'audio/mpeg');
    assert.equal(req.size, file.size);
    return Response.json(presignBody());
  }
  if (String(url).startsWith('https://r2.test/')) {
    puts++;
    assert.equal(options.method, 'PUT');
    assert.equal(options.headers['Content-Type'], 'audio/mpeg');
    assert.equal(options.headers['Content-Length'], undefined);
    return new Response(null, { status: 200 });
  }
  assert.equal(url, '/api/annotate');
  sent = JSON.parse(options.body);
  return Response.json({ text: 'annotation' });
};
assert.equal(await annotateAudio(file), 'annotation');
assert.equal(puts, 1);
assert.equal(calls, 3);
assert.equal(sent.audio.path, presignBody().path);
console.log('Passed presigned R2 upload authorization, timeout, login failure, size limit, and analysis flow.');

// 4. Expired URL and failed transfer errors
await assert.rejects(
  uploadAudioToPresignedUrl('https://r2.test/expired', file, { 'Content-Type': 'audio/mpeg' }, {
    expiresAt: new Date(Date.now() - 1000).toISOString(),
  }),
  { code: 'UPLOAD_URL_EXPIRED' },
);
globalThis.fetch = async () => new Response('Expired', { status: 403 });
await assert.rejects(
  uploadAudioToPresignedUrl('https://r2.test/expired-edge', file, { 'Content-Type': 'audio/mpeg' }),
  { code: 'UPLOAD_URL_EXPIRED' },
);
globalThis.fetch = async () => new Response('Unavailable', { status: 503 });
await assert.rejects(
  uploadAudioToPresignedUrl('https://r2.test/down', file, { 'Content-Type': 'audio/mpeg' }),
  { code: 'STORAGE_UNAVAILABLE' },
);
globalThis.fetch = async () => new Response(JSON.stringify({ code: 'STORAGE_SUSPENDED', error: 'Audio storage suspended' }), { status: 503 });
await assert.rejects(annotateAudio(file), { code: 'STORAGE_SUSPENDED' });
console.log('Passed expired upload URL, 403/503 transfer failure, and storage suspension handling.');

// 5. Research footer removal & Studio mode routing
const mockR2AndAnnotate = (handler) => async (url, options) => {
  if (url === '/api/upload') return Response.json(presignBody());
  if (String(url).startsWith('https://r2.test/')) return new Response(null, { status: 200 });
  return handler(url, options);
};

globalThis.fetch = mockR2AndAnnotate(async (_url, options) => {
  sent = JSON.parse(options.body);
  return Response.json({ text: 'annotation' });
});
await refineAnnotation(file, 'draft\n\n<!-- ACES_RESEARCH_V1 {} -->', 'Update melody');
assert.equal(sent.previousResult, 'draft');
assert.equal(sent.songHint, 'song.mp3');
console.log('Passed filename clues and research-footer removal for refinement.');

globalThis.fetch = mockR2AndAnnotate(async (url, options) => {
  assert.equal(url, '/api/annotate');
  assert.deepEqual(Object.keys(options.headers).sort(), ['Accept', 'Content-Type']);
  sent = JSON.parse(options.body);
  return Response.json({ text: 'annotation', runId: 'test-run' });
});
for (const swarmMode of ['a1', 'a2', 'b1']) {
  const result = await annotateAudioSwarm(file, { swarmMode });
  assert.equal(sent.action, 'swarm-annotate');
  assert.equal(sent.swarmMode, swarmMode);
  assert.equal(result.runId, 'test-run');
}
console.log('Passed Studio mode routing with server-side credentials.');

for (const [error, expected] of [
  [{ message: 'Function failed to start' }, /Function failed to start/],
  [{ code: 'FUNCTION_INVOCATION_FAILED' }, /Analysis failed \(HTTP 500\)/],
]) {
  globalThis.fetch = mockR2AndAnnotate(async () => new Response(JSON.stringify({ error }), { status: 500 }));
  await assert.rejects(annotateAudio(file), expected);
}
globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'Session expired' } }), { status: 401 });
await assert.rejects(annotateAudio(file), /Session expired/);
globalThis.fetch = mockR2AndAnnotate(async () => new Response(JSON.stringify({ error: { message: 'Provider unavailable' } }) + '\n', {
  headers: { 'Content-Type': 'application/x-ndjson' },
}));
await assert.rejects(annotateAudio(file), /Provider unavailable/);
console.log('Passed structured HTTP, upload and streaming error messages.');

const events = [
  { stage: 'Reviewing tags for Playing Style', preview: 'Original track annotation' },
  { text: 'Repaired track annotation', runId: 'one-run' },
];
globalThis.fetch = mockR2AndAnnotate(async () => new Response(
  events.map(event => JSON.stringify(event) + '\n').join(''),
  { headers: { 'Content-Type': 'application/x-ndjson' } },
));
const previews = [];
const completed = await annotateAudioSwarm(file, { onPreview: text => previews.push(text) });
assert.deepEqual(previews, ['Original track annotation']);
assert.equal(completed.text, 'Repaired track annotation');
assert.equal(completed.runId, 'one-run');

globalThis.fetch = mockR2AndAnnotate(async () => new Response(
  JSON.stringify({ text: 'Safe draft', incomplete: true, recoveryReason: 'Annotation repair timed out after 32s.' }),
  { headers: { 'Content-Type': 'application/x-ndjson' } },
));
const recovered = await annotateAudioSwarm(file, {});
assert.equal(recovered.text, 'Safe draft');
assert.equal(recovered.incomplete, true);
assert.match(recovered.recoveryReason, /Annotation repair timed out after 32s/);

globalThis.fetch = mockR2AndAnnotate(async () => new Response(new ReadableStream({
  pull(controller) {
    if (!this.sent) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ stage: 'Reviewing draft against audio', preview: 'Validated draft' }) + '\n'));
      this.sent = true;
    } else controller.error(new DOMException('Expired', 'TimeoutError'));
  },
}), { headers: { 'Content-Type': 'application/x-ndjson' } }));
let lastDraft;
await assert.rejects(
  annotateAudioSwarm(file, { onPreview: t => { lastDraft = t; } }),
  /Reviewing draft against audio timed out after \d+s total/,
);
assert.equal(lastDraft, 'Validated draft');
console.log('Passed interrupted preview recovery, last-stage reporting and final unterminated stream records.');
