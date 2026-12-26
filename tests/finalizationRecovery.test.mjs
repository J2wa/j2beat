import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { MockAgent, setGlobalDispatcher } from 'undici';
import runsHandler from '../api/runs.ts';
import { beginAnnotation } from '../server/annotationDraft.ts';
import { sessionCookie } from '../server/auth.ts';
import { setSupabaseClientForTests } from '../server/supabase.ts';

import { resetBlobCircuitForTests } from '../server/blobCircuitBreaker.ts';

process.env.USER_PASSWORD = 'test-finalization-recovery';
delete process.env.GEMINI_API_KEY;
process.env.VERCEL_ENV = 'production';
process.env.ACES_STATE_BACKEND = 'blob';
process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_teststore_fake';
process.env.VERCEL_BLOB_API_URL = 'https://blob-api.test';
resetBlobCircuitForTests();

const account = 'Test annotator';
const draft = { id: randomUUID(), runId: randomUUID(), trackName: 'Song.wav', duration: 30, text: 'Draft annotation' };
const finalId = randomUUID();
const finalText = 'Reviewed annotation';
const submission = { action: 'finalize', draftId: draft.id, runId: draft.runId, finalText };
const pathname = `config/pending-annotations/production/${createHash('sha256').update(account).digest('hex')}.json`;
const blobOrigin = 'https://teststore.private.blob.vercel-storage.com';
const blobUrl = `${blobOrigin}/${pathname}`;
const draftEtag = '"original-draft"';
let slot = { kind: 'draft', annotation: draft };
let etag = draftEtag;
let metadataOverride;
let saved;
let writes = 0;

const network = new MockAgent();
network.disableNetConnect();
setGlobalDispatcher(network);
network.get(blobOrigin).intercept({ method: 'GET', path: `/${pathname}?cache=0` }).reply(() => ({
  statusCode: 200,
  data: JSON.stringify(slot),
  responseOptions: { headers: { etag: `W/${etag}` } },
})).persist();
const blobApi = network.get(process.env.VERCEL_BLOB_API_URL);
blobApi.intercept({ method: 'GET', path: `/?${new URLSearchParams({ url: blobUrl })}` }).reply(() => ({
  statusCode: 200,
  data: { pathname, url: blobUrl, etag: metadataOverride ?? etag },
})).persist();
blobApi.intercept({ method: 'POST', path: '/delete', headers: { 'x-if-match': draftEtag }, body: JSON.stringify({ urls: [blobUrl] }) })
  .reply(403, { error: { code: 'not_allowed' } });
blobApi.intercept({ method: 'PUT', path: `/?pathname=${encodeURIComponent(pathname)}`, headers: { 'x-if-match': draftEtag } })
  .reply(({ body }) => {
    slot = JSON.parse(body);
    etag = '"next-generation"';
    return { statusCode: 200, data: { pathname, url: blobUrl, etag } };
  });

setSupabaseClientForTests({
  from(table) {
    if (table === 'annotation_runs') {
      return {
        select: () => ({
          eq: (key, value) => ({
            maybeSingle: () => ({
              data: key === 'id' && value === draft.runId ? { id: draft.runId, created_by: account } : null,
            }),
          }),
        }),
        update: () => ({ eq: () => ({ error: null }) }),
      };
    }
    assert.equal(table, 'final_annotations');
    const filters = {};
    return {
      select() { return this; },
      eq(key, value) { filters[key] = value; return this; },
      maybeSingle() {
        assert.equal(filters.finalized_by, account);
        assert.equal(filters.run_id, draft.runId);
        return { data: saved && Object.entries(filters).every(([key, value]) => saved[key] === value) ? saved : null };
      },
      upsert(payload, { onConflict }) {
        assert.equal(onConflict, 'run_id');
        writes++;
        saved = { ...payload, id: finalId };
        return this;
      },
      single() { return { data: saved }; },
    };
  },
});

async function request(options) {
  const res = {
    code: 200,
    setHeader() {},
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; },
  };
  const headers = { cookie: sessionCookie(account).split(';')[0] };
  await runsHandler({ headers, ...options }, res);
  return res;
}

try {
  const pending = () => request({ method: 'GET', query: { view: 'pending' } });
  assert.deepEqual((await pending()).body, { pending: draft });
  await assert.rejects(beginAnnotation(account), { code: 'ANNOTATION_PENDING' });

  const finalized = await request({ method: 'POST', body: submission });
  assert.equal(finalized.code, 200);
  assert.equal(finalized.body.finalId, finalId);
  assert.equal(slot.annotation.id, draft.id);
  assert.deepEqual((await pending()).body, { pending: null });

  metadataOverride = '"different-revision"';
  await assert.rejects(beginAnnotation(account), { code: 'ANNOTATION_GENERATING' });
  assert.equal(slot.annotation.id, draft.id);
  metadataOverride = undefined;
  assert.equal((await beginAnnotation(account)).id, slot.id);
  await assert.rejects(beginAnnotation(account), { code: 'ANNOTATION_GENERATING' });
  const duplicate = await request({ method: 'POST', body: submission });
  assert.equal(duplicate.code, 200);
  assert.deepEqual(duplicate.body, finalized.body);
  const savedScope = saved.export_scope;
  saved.export_scope = 'other-deployment';
  const outOfScope = await request({ method: 'POST', body: submission });
  assert.equal(outOfScope.code, 409);
  saved.export_scope = savedScope;
  const changed = await request({ method: 'POST', body: { ...submission, finalText: 'Different text' } });
  assert.equal(changed.code, 409);
  assert.equal(writes, 1);
  network.assertNoPendingInterceptors();
} finally {
  setSupabaseClientForTests(undefined);
  await network.close();
}
