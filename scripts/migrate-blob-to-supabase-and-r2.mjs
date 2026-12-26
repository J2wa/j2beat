import { createClient } from '@supabase/supabase-js';
import { get as blobGet, list as blobList } from '@vercel/blob';
import { createDecipheriv, createHash, createHmac, scrypt } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const deriveKey = promisify(scrypt);
const POLICY_PATH = 'config/paid-model-access.json';
const ADMIN_KEYS_RE = /^config\/admin-gemini-keys\/([a-f0-9]{64})\.json$/;
const PENDING_DRAFT_RE = /^config\/pending-annotations\/([^/]+)\/([a-f0-9]{64})\.json$/;
const IMPORTED_AUDIO_RE = /^music\/(?:[a-f0-9]{32}\/)?[a-f0-9-]{36}\.mp3$/;
const DIRECT_UPLOAD_RE = /^audio\/(?:[a-f0-9]{32}\/)?[a-f0-9-]{36}\.[a-z0-9]{2,5}$/;
const IMPORT_LIFETIME_MS = 24 * 60 * 60 * 1000;
const DIRECT_UPLOAD_LIFETIME_MS = 2 * 60 * 60 * 1000;
const VALID_SWARM_MODES = new Set(['a1', 'a2', 'b1', 'legacy']);
const VALID_STUDIO_MODES = new Set(['a1', 'a2', 'b1']);

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function hmacSha256(key, msg) {
  return createHmac('sha256', key).update(msg, 'utf8').digest();
}

function normalizePrefix(raw) {
  const value = (raw === undefined ? 'aces-music/' : raw).trim();
  if (!value) return '';
  if (value.startsWith('/') || value.includes('..') || value.includes('\\')) throw new Error('Invalid R2_KEY_PREFIX.');
  return value.endsWith('/') ? value : `${value}/`;
}

function createR2Helpers(env) {
  const bucket = env.R2_BUCKET_NAME?.trim() || '';
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim() || '';
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim() || '';
  const accountId = env.R2_ACCOUNT_ID?.trim() || '';
  const endpoint = (env.R2_ENDPOINT?.trim() || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '')).replace(/\/+$/, '');
  if (!bucket || !accessKeyId || !secretAccessKey || !endpoint) return null;
  const prefix = normalizePrefix(env.R2_KEY_PREFIX);
  const parsed = new URL(endpoint);
  const basePath = parsed.pathname.replace(/\/+$/, '');
  const enc = s => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

  const sign = (method, logicalPath, extraHeaders, payloadHash) => {
    const key = `${prefix}${logicalPath}`;
    const canonicalUri = `${basePath}/${enc(bucket)}/${key.split('/').map(enc).join('/')}`;
    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const normalized = { host: parsed.host, 'x-amz-date': amzDate, 'x-amz-content-sha256': payloadHash };
    for (const [k, v] of Object.entries(extraHeaders)) normalized[k.toLowerCase()] = String(v).trim();
    const names = Object.keys(normalized).sort();
    const canonicalHeaders = names.map(n => `${n}:${normalized[n]}\n`).join('');
    const signedHeaders = names.join(';');
    const canonicalReq = [method, canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const scope = `${dateStamp}/auto/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalReq)].join('\n');
    const kSigning = hmacSha256(hmacSha256(hmacSha256(hmacSha256(`AWS4${secretAccessKey}`, dateStamp), 'auto'), 's3'), 'aws4_request');
    const sig = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');
    return {
      url: `${parsed.origin}${canonicalUri}`,
      headers: {
        ...normalized,
        Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`,
      },
    };
  };

  return {
    async put(logicalPath, bytes, contentType) {
      const { url, headers } = sign('PUT', logicalPath, {
        'content-type': contentType,
        'content-length': String(bytes.byteLength),
      }, sha256Hex(bytes));
      const res = await fetch(url, { method: 'PUT', headers, body: new Uint8Array(bytes) });
      if (!res.ok) throw new Error(`R2 PUT failed (${res.status}) for ${logicalPath}`);
    },
    async readSha256(logicalPath, etag) {
      const conditions = etag ? { 'if-match': etag } : {};
      const { url, headers } = sign('GET', logicalPath, conditions, sha256Hex(''));
      const res = await fetch(url, { method: 'GET', headers, redirect: 'error' });
      if (res.status !== 200 || !res.body) throw new Error(`R2 read-back failed (${res.status}) for ${logicalPath}`);
      const hash = createHash('sha256');
      for await (const chunk of res.body) hash.update(chunk);
      return hash.digest('hex');
    },
    async head(logicalPath) {
      const { url, headers } = sign('HEAD', logicalPath, {}, sha256Hex(''));
      const res = await fetch(url, { method: 'HEAD', headers });
      if (!res.ok) throw new Error(`R2 HEAD failed (${res.status}) for ${logicalPath}`);
      return {
        size: Number(res.headers.get('content-length') ?? '0'),
        contentType: res.headers.get('content-type') || '',
        etag: res.headers.get('etag'),
      };
    },
  };
}

async function verifyEncryptedKeysDecryptable(payload, salt, secret) {
  if (!secret) throw new Error('MUSIC_API_KEY_STORAGE_SECRET or ADMIN_PASSWORD is required for --verify-decryption.');
  const key = await deriveKey(secret, salt, 32);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'), { authTagLength: 16 });
  decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
  const parsed = JSON.parse(Buffer.concat([decipher.update(Buffer.from(payload.data, 'base64')), decipher.final()]).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.keys)) {
    throw new Error('Decrypted admin key payload failed structural validation.');
  }
  return parsed.keys.length;
}

export async function migrateLegacyBlob(options = {}) {
  const env = options.env ?? process.env;
  const apply = Boolean(options.apply);
  const scope = options.scope || env.ACES_MUSIC_DATA_SCOPE || `aces-music:${env.VERCEL_PROJECT_ID || 'j2beat'}:production`;
  const targetEnv = options.blobEnv || env.VERCEL_ENV || 'production';
  const stateOnly = Boolean(options.stateOnly);
  const audioOnly = Boolean(options.audioOnly);
  const includeDirectUploads = Boolean(options.includeDirectUploads);
  const verifyDecryption = Boolean(options.verifyDecryption);
  const forceOverwrite = Boolean(options.forceOverwrite);
  const now = options.now ?? Date.now();
  const listFn = options.blobListFn ?? blobList;
  const getFn = options.blobGetFn ?? blobGet;
  const r2 = options.r2Client ?? (!stateOnly ? createR2Helpers(env) : null);
  const db = options.supabaseClient ?? (!audioOnly && env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY
    ? createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
    : null);

  if (apply && !audioOnly && !db) throw new Error('Supabase credentials are required when running --apply for state migration.');
  if (apply && !stateOnly && !r2) throw new Error('R2 credentials are required when running --apply for audio migration.');

  const summary = {
    apply,
    scope,
    deletedFromBlob: 0,
    policy: { found: false, migrated: false, verified: false },
    adminKeys: { found: 0, migrated: 0, verified: 0 },
    drafts: { found: 0, migrated: 0, skippedFinalized: 0, skippedExpiredLease: 0, verified: 0 },
    audio: { found: 0, migrated: 0, skippedExpired: 0, verified: 0 },
    cutoverUpdated: false,
  };

  let cursor;
  const allBlobs = [];
  do {
    const page = await listFn({ cursor, limit: 500 });
    allBlobs.push(...(page.blobs ?? []));
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);

  let policyOk = !audioOnly;
  let adminKeysOk = !audioOnly;
  let draftsOk = !audioOnly;

  for (const item of allBlobs) {
    const pathname = item.pathname;

    if (!audioOnly && pathname === POLICY_PATH) {
      summary.policy.found = true;
      const stored = await getFn(pathname, { access: 'private', useCache: false });
      if (!stored || stored.statusCode !== 200) throw new Error(`Could not read ${pathname}`);
      const rawBytes = Buffer.from(await new Response(stored.stream).arrayBuffer());
      const sourceSha = sha256Hex(rawBytes);
      const parsed = JSON.parse(rawBytes.toString('utf8'));
      const swarmMode = VALID_SWARM_MODES.has(parsed.swarmMode) ? parsed.swarmMode : null;
      if (!swarmMode) throw new Error(`Invalid swarmMode in ${pathname}`);
      const disabledModes = Array.isArray(parsed.disabledModes)
        ? parsed.disabledModes.filter(id => VALID_STUDIO_MODES.has(id))
        : [];
      if (apply) {
        const existing = await db.from('music_studio_policies').select('version').eq('scope', scope).maybeSingle();
        if (existing.error) throw new Error(existing.error.message);
        if (!existing.data || forceOverwrite) {
          const row = {
            scope,
            swarm_mode: swarmMode,
            disabled_modes: disabledModes,
            version: existing.data ? Number(existing.data.version) + 1 : 1,
            updated_at: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(now).toISOString(),
            updated_by: typeof parsed.updatedBy === 'string' ? parsed.updatedBy.slice(0, 80) : null,
            source_blob_path: pathname,
            source_blob_etag: stored.blob.etag ?? null,
            migrated_at: new Date(now).toISOString(),
          };
          const up = await db.from('music_studio_policies').upsert(row, { onConflict: 'scope' });
          if (up.error) throw new Error(up.error.message);
          const check = await db.from('music_studio_policies').select('swarm_mode, disabled_modes, source_blob_etag').eq('scope', scope).single();
          if (check.error || check.data.swarm_mode !== swarmMode || JSON.stringify([...check.data.disabled_modes].sort()) !== JSON.stringify([...disabledModes].sort())) {
            throw new Error(`Verification mismatch for ${pathname} (${sourceSha})`);
          }
          summary.policy.migrated = true;
          summary.policy.verified = true;
        } else {
          summary.policy.verified = true;
        }
      }
      continue;
    }

    const keyMatch = !audioOnly ? ADMIN_KEYS_RE.exec(pathname) : null;
    if (keyMatch) {
      summary.adminKeys.found++;
      const accountHash = keyMatch[1];
      const stored = await getFn(pathname, { access: 'private', useCache: false });
      if (!stored || stored.statusCode !== 200) throw new Error(`Could not read ${pathname}`);
      const rawText = await new Response(stored.stream).text();
      const ciphertext = JSON.parse(rawText);
      if (!ciphertext || typeof ciphertext.iv !== 'string' || typeof ciphertext.tag !== 'string' || typeof ciphertext.data !== 'string') {
        throw new Error(`Invalid ciphertext shape in ${pathname}`);
      }
      let keyCount = 0;
      if (verifyDecryption) {
        keyCount = await verifyEncryptedKeysDecryptable(ciphertext, pathname, env.MUSIC_API_KEY_STORAGE_SECRET || env.ADMIN_PASSWORD);
      }
      if (apply) {
        const existing = await db.from('music_admin_gemini_keys').select('version').eq('scope', scope).eq('account_hash', accountHash).maybeSingle();
        if (existing.error) throw new Error(existing.error.message);
        if (!existing.data || forceOverwrite) {
          const row = {
            scope,
            account_hash: accountHash,
            encryption_salt: pathname,
            ciphertext,
            key_count: keyCount,
            version: existing.data ? Number(existing.data.version) + 1 : 1,
            updated_at: new Date(now).toISOString(),
            source_blob_path: pathname,
            source_blob_etag: stored.blob.etag ?? null,
            migrated_at: new Date(now).toISOString(),
          };
          const up = await db.from('music_admin_gemini_keys').upsert(row, { onConflict: 'scope,account_hash' });
          if (up.error) throw new Error(up.error.message);
          const check = await db.from('music_admin_gemini_keys').select('encryption_salt, ciphertext').eq('scope', scope).eq('account_hash', accountHash).single();
          if (check.error || check.data.encryption_salt !== pathname || check.data.ciphertext.data !== ciphertext.data || check.data.ciphertext.iv !== ciphertext.iv || check.data.ciphertext.tag !== ciphertext.tag) {
            throw new Error(`Verification mismatch for ${pathname}`);
          }
          summary.adminKeys.migrated++;
          summary.adminKeys.verified++;
        } else {
          summary.adminKeys.verified++;
        }
      }
      continue;
    }

    const draftMatch = !audioOnly ? PENDING_DRAFT_RE.exec(pathname) : null;
    if (draftMatch) {
      const [, envSegment, accountHash] = draftMatch;
      if (envSegment !== targetEnv) continue;
      summary.drafts.found++;
      const stored = await getFn(pathname, { access: 'private', useCache: false });
      if (!stored || stored.statusCode !== 200) throw new Error(`Could not read ${pathname}`);
      const slot = await new Response(stored.stream).json();
      if (!slot) continue;
      if (slot.kind === 'generation') {
        if (Number(slot.expiresAt) <= now) {
          summary.drafts.skippedExpiredLease++;
          continue;
        }
      } else if (slot.kind !== 'draft' || !slot.annotation?.id) {
        throw new Error(`Unexpected pending slot format in ${pathname}`);
      }
      if (slot.kind === 'draft' && apply) {
        const finalized = slot.annotation.runId
          ? await db.from('final_annotations').select('id').eq('run_id', slot.annotation.runId).maybeSingle()
          : await db.from('final_annotations').select('id').eq('id', slot.annotation.id).maybeSingle();
        if (finalized.data?.id) {
          summary.drafts.skippedFinalized++;
          continue;
        }
      }
      if (apply) {
        const existing = await db.from('music_annotation_drafts').select('version').eq('scope', scope).eq('account_hash', accountHash).maybeSingle();
        if (existing.error) throw new Error(existing.error.message);
        if (!existing.data || forceOverwrite) {
          const isDraft = slot.kind === 'draft';
          const row = {
            scope,
            account_hash: accountHash,
            slot_kind: slot.kind,
            slot_id: isDraft ? slot.annotation.id : slot.id,
            lease_expires_at: isDraft ? null : new Date(slot.expiresAt).toISOString(),
            draft_payload: isDraft ? slot.annotation : null,
            version: existing.data ? Number(existing.data.version) + 1 : 1,
            updated_at: new Date(now).toISOString(),
            source_blob_path: pathname,
            source_blob_etag: stored.blob.etag ?? null,
            migrated_at: new Date(now).toISOString(),
          };
          const up = await db.from('music_annotation_drafts').upsert(row, { onConflict: 'scope,account_hash' });
          if (up.error) throw new Error(up.error.message);
          const check = await db.from('music_annotation_drafts').select('slot_kind, slot_id').eq('scope', scope).eq('account_hash', accountHash).single();
          if (check.error || check.data.slot_kind !== row.slot_kind || check.data.slot_id !== row.slot_id) {
            throw new Error(`Verification mismatch for ${pathname}`);
          }
          summary.drafts.migrated++;
          summary.drafts.verified++;
        } else {
          summary.drafts.verified++;
        }
      }
      continue;
    }

    const isImported = IMPORTED_AUDIO_RE.test(pathname);
    const isDirect = includeDirectUploads && DIRECT_UPLOAD_RE.test(pathname);
    if (!stateOnly && (isImported || isDirect)) {
      summary.audio.found++;
      const lifetime = isImported ? IMPORT_LIFETIME_MS : DIRECT_UPLOAD_LIFETIME_MS;
      const uploadedMs = new Date(item.uploadedAt).getTime();
      if (!Number.isFinite(uploadedMs) || uploadedMs + lifetime <= now) {
        summary.audio.skippedExpired++;
        continue;
      }
      if (apply) {
        const stored = await getFn(pathname, { access: 'private' });
        if (!stored || stored.statusCode !== 200) throw new Error(`Could not read audio ${pathname}`);
        const bytes = Buffer.from(await new Response(stored.stream).arrayBuffer());
        const contentType = stored.blob.contentType || 'audio/mpeg';
        const sourceDigest = sha256Hex(bytes);
        await r2.put(pathname, bytes, contentType);
        const head = await r2.head(pathname);
        if (head.size !== bytes.byteLength) {
          throw new Error(`R2 size verification failed for ${pathname}: expected ${bytes.byteLength}, got ${head.size}`);
        }
        if (head.contentType && head.contentType.split(';')[0].trim().toLowerCase() !== contentType.split(';')[0].trim().toLowerCase()) {
          throw new Error(`R2 content-type verification failed for ${pathname}`);
        }
        // Multipart ETags and matching lengths alone cannot prove byte integrity.
        const copiedDigest = await r2.readSha256(pathname, head.etag);
        if (copiedDigest !== sourceDigest) {
          throw new Error(`R2 SHA-256 verification failed for ${pathname}`);
        }
        summary.audio.migrated++;
        summary.audio.verified++;
      }
    }
  }

  if (apply && !audioOnly) {
    const cutoverRow = {
      scope,
      policy_ready: policyOk && (!summary.policy.found || summary.policy.verified),
      admin_keys_ready: adminKeysOk && summary.adminKeys.verified >= (summary.adminKeys.found - 0),
      drafts_ready: draftsOk && (summary.drafts.verified + summary.drafts.skippedFinalized + summary.drafts.skippedExpiredLease >= summary.drafts.found),
      cutover_source: 'blob_migration',
      updated_at: new Date(now).toISOString(),
    };
    const up = await db.from('music_state_cutover').upsert(cutoverRow, { onConflict: 'scope' });
    if (up.error) throw new Error(`Could not update music_state_cutover: ${up.error.message}`);
    summary.cutoverUpdated = true;
  }

  return summary;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const getFlag = name => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const result = await migrateLegacyBlob({
    apply: args.includes('--apply'),
    scope: getFlag('--scope'),
    blobEnv: getFlag('--blob-env'),
    stateOnly: args.includes('--state-only'),
    audioOnly: args.includes('--audio-only'),
    includeDirectUploads: args.includes('--include-direct-uploads'),
    verifyDecryption: args.includes('--verify-decryption'),
    forceOverwrite: args.includes('--force-overwrite'),
  });
  console.log(JSON.stringify(result, null, 2));
}
