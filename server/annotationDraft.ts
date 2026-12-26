import { BlobNotFoundError, BlobPreconditionFailedError, del, get, head, put } from '@vercel/blob';
import { randomUUID } from 'node:crypto';
import { ANNOTATION_GENERATING, ANNOTATION_PENDING, type PendingAnnotation } from '../shared/annotationDraft.js';
import { assertBlobCircuitClosed, isBlobCircuitOpen, recordBlobFailure, recordBlobSuccess } from './blobCircuitBreaker.js';
import { annotationScope } from './exportIdentity.js';
import { accountStateHash, allowLegacyBlobStateReads, requireStateCutoverReady, resolveStateBackend } from './storageConfig.js';
import { StorageUnavailableError } from './storageErrors.js';
import { getFinalizationReceipt, getSupabaseClient } from './supabase.js';

type Generation = { kind: 'generation'; id: string; expiresAt: number };
type Draft = { kind: 'draft'; annotation: PendingAnnotation };
type Slot = { value: Generation | Draft | null; etag?: string; url?: string; version?: number; fromLegacyBlob?: boolean };
type Claim = { account: string; id: string; etag: string; version?: number; backend?: 'supabase' | 'blob' | 'memory' };

// Allow a new attempt if a function times out before it can release its reservation.
const GENERATION_LEASE_MS = 6 * 60_000;
const local = new Map<string, Slot>();

export class AnnotationDraftError extends Error {
  public readonly retryAfterSeconds?: number;
  public readonly storageUnavailable?: boolean;

  constructor(
    public status: number,
    public code: string,
    message: string,
    options?: { retryAfterSeconds?: number; storageUnavailable?: boolean },
  ) {
    super(message);
    this.retryAfterSeconds = options?.retryAfterSeconds;
    this.storageUnavailable = options?.storageUnavailable;
  }
}

function pathFor(account: string) {
  const scope = process.env.VERCEL_ENV ?? (process.env.VERCEL ? 'production' : 'development');
  return `config/pending-annotations/${scope}/${accountStateHash(account)}.json`;
}

function storageError(retryAfterSeconds = 60, code = 'ANNOTATION_STORAGE', message = 'Could not update the pending annotation. Try again shortly.') {
  return new AnnotationDraftError(503, code, message, { retryAfterSeconds, storageUnavailable: true });
}

function fromStorageError(error: StorageUnavailableError): AnnotationDraftError {
  return new AnnotationDraftError(error.status, error.code, error.message, {
    retryAfterSeconds: error.retryAfterSeconds,
    storageUnavailable: true,
  });
}

function recoveryRequiredError() {
  return new AnnotationDraftError(
    503,
    'ANNOTATION_STORAGE_RECOVERY',
    'Pending annotation state is awaiting migration or owner recovery. Existing drafts are protected until recovery completes.',
    { retryAfterSeconds: 300, storageUnavailable: true },
  );
}

async function readSlotFromBlob(account: string): Promise<Slot> {
  assertBlobCircuitClosed();
  try {
    const stored = await get(pathFor(account), { access: 'private', useCache: false });
    recordBlobSuccess();
    if (!stored) return { value: null, fromLegacyBlob: true };
    if (stored.statusCode !== 200) throw new Error('Unexpected draft storage response');
    return {
      value: await new Response(stored.stream).json(),
      etag: stored.blob.etag,
      url: stored.blob.url,
      fromLegacyBlob: true,
    };
  } catch (error) {
    if (error instanceof SyntaxError) throw storageError();
    throw fromStorageError(recordBlobFailure(error));
  }
}

async function readSlotFromSupabase(account: string): Promise<Slot> {
  const db = getSupabaseClient();
  if (!db) throw storageError();
  const scope = annotationScope();
  const accountHash = accountStateHash(account);
  const { data, error } = await db
    .from('music_annotation_drafts')
    .select('slot_kind, slot_id, lease_expires_at, draft_payload, version')
    .eq('scope', scope)
    .eq('account_hash', accountHash)
    .maybeSingle();

  if (error) throw storageError();
  if (data) {
    const version = Number(data.version);
    if (data.slot_kind === 'generation') {
      return {
        value: {
          kind: 'generation',
          id: String(data.slot_id),
          expiresAt: Date.parse(String(data.lease_expires_at)),
        },
        version,
        etag: String(version),
      };
    }
    return {
      value: {
        kind: 'draft',
        annotation: data.draft_payload as PendingAnnotation,
      },
      version,
      etag: String(version),
    };
  }

  const cutover = await db
    .from('music_state_cutover')
    .select('drafts_ready')
    .eq('scope', scope)
    .maybeSingle();
  if (cutover.error) throw storageError();
  if (cutover.data?.drafts_ready === true || !requireStateCutoverReady()) {
    return { value: null };
  }
  if (allowLegacyBlobStateReads() && !isBlobCircuitOpen()) {
    return await readSlotFromBlob(account);
  }
  throw recoveryRequiredError();
}

async function readSlot(account: string): Promise<Slot> {
  const backend = resolveStateBackend();
  if (backend === 'memory') return local.get(account) ?? { value: null };
  if (backend === 'supabase') return readSlotFromSupabase(account);
  if (backend === 'blob') return readSlotFromBlob(account);
  throw storageError(60, 'ANNOTATION_STORAGE', 'Pending annotation storage is not configured. Configure Supabase durable state.');
}

async function mutationEtag({ etag, url }: Slot): Promise<string | undefined | null> {
  if (!url) return etag;
  if (!etag) throw storageError();
  if (!etag.startsWith('W/')) return etag;

  assertBlobCircuitClosed();
  try {
    // Private content reads can return a weak ETag. Use the strong metadata ETag
    // only when it identifies the same revision as the content we inspected.
    const metadata = await head(url);
    recordBlobSuccess();
    return metadata.etag === etag.slice(2) ? metadata.etag : null;
  } catch (error) {
    if (error instanceof BlobNotFoundError) return null;
    throw fromStorageError(recordBlobFailure(error));
  }
}

async function writeSlotLegacyOrMemory(account: string, value: Slot['value'], etag?: string): Promise<string | null> {
  const backend = resolveStateBackend();
  if (backend === 'memory') {
    if (local.get(account)?.etag !== etag) return null;
    const next = randomUUID();
    local.set(account, { value, etag: next });
    return next;
  }
  if (backend !== 'blob') throw storageError();

  assertBlobCircuitClosed();
  try {
    const saved = await put(pathFor(account), JSON.stringify(value), {
      access: 'private',
      addRandomSuffix: false,
      ...(etag ? { ifMatch: etag } : { allowOverwrite: false }),
      contentType: 'application/json',
    });
    recordBlobSuccess();
    return saved.etag;
  } catch (error) {
    if (error instanceof BlobPreconditionFailedError) return null;
    const wrapped = recordBlobFailure(error);
    if (wrapped.code === 'STORAGE_SUSPENDED' || wrapped.code === 'STORAGE_RATE_LIMITED' || wrapped.code === 'STORAGE_QUOTA_EXCEEDED') {
      throw fromStorageError(wrapped);
    }
    // Creating a path another request just created raises an overwrite error.
    if (!etag && (await readSlotFromBlob(account)).etag) return null;
    throw storageError();
  }
}

export async function getStoredPendingAnnotation(account: string): Promise<PendingAnnotation | null> {
  const { value } = await readSlot(account);
  return value?.kind === 'draft' ? value.annotation : null;
}

export async function getPendingAnnotation(account: string): Promise<PendingAnnotation | null> {
  const draft = await getStoredPendingAnnotation(account);
  return draft && !await getFinalizationReceipt(account, draft) ? draft : null;
}

export async function beginAnnotation(account: string): Promise<Claim> {
  const backend = resolveStateBackend();
  if (backend === 'supabase') {
    const slot = await readSlotFromSupabase(account);
    if (slot.fromLegacyBlob) throw recoveryRequiredError();
    let allowReplaceDraftId: string | null = null;
    if (slot.value?.kind === 'draft') {
      if (!await getFinalizationReceipt(account, slot.value.annotation)) {
        throw new AnnotationDraftError(409, ANNOTATION_PENDING, 'Finalize your current annotation before generating another.');
      }
      allowReplaceDraftId = slot.value.annotation.id;
    }
    if (slot.value?.kind === 'generation' && slot.value.expiresAt > Date.now()) {
      throw new AnnotationDraftError(409, ANNOTATION_GENERATING, 'An annotation is already generating for this account.');
    }

    const db = getSupabaseClient();
    if (!db) throw storageError();
    const id = randomUUID();
    const { data, error } = await db.rpc('claim_music_annotation_slot', {
      p_scope: annotationScope(),
      p_account_hash: accountStateHash(account),
      p_account_name: account.slice(0, 80),
      p_slot_id: id,
      p_lease_ms: GENERATION_LEASE_MS,
      p_allow_replace_draft_id: allowReplaceDraftId,
    });
    if (error) throw storageError();
    if (!data?.claimed) {
      if (data?.existing_kind === 'draft' && data?.existing_draft_payload) {
        const existingDraft = data.existing_draft_payload as PendingAnnotation;
        if (!await getFinalizationReceipt(account, existingDraft)) {
          throw new AnnotationDraftError(409, ANNOTATION_PENDING, 'Finalize your current annotation before generating another.');
        }
      }
      throw new AnnotationDraftError(409, ANNOTATION_GENERATING, 'Another annotation request is already in progress.');
    }
    const version = Number(data.version);
    return { account, id, version, etag: String(version), backend: 'supabase' };
  }

  const slot = await readSlot(account);
  const { value } = slot;
  if (value?.kind === 'draft' && !await getFinalizationReceipt(account, value.annotation)) {
    throw new AnnotationDraftError(409, ANNOTATION_PENDING, 'Finalize your current annotation before generating another.');
  }
  if (value?.kind === 'generation' && value.expiresAt > Date.now()) {
    throw new AnnotationDraftError(409, ANNOTATION_GENERATING, 'An annotation is already generating for this account.');
  }
  const id = randomUUID();
  const etag = await mutationEtag(slot);
  const next = etag === null ? null : await writeSlotLegacyOrMemory(account, { kind: 'generation', id, expiresAt: Date.now() + GENERATION_LEASE_MS }, etag);
  if (!next) throw new AnnotationDraftError(409, ANNOTATION_GENERATING, 'Another annotation request is already in progress.');
  return { account, id, etag: next, backend: backend === 'blob' ? 'blob' : 'memory' };
}

export async function keepAnnotationDraft(claim: Claim, annotation: Omit<PendingAnnotation, 'id'>) {
  const next = { ...annotation, id: claim.id };
  if (claim.backend === 'supabase' || (!claim.backend && resolveStateBackend() === 'supabase')) {
    const db = getSupabaseClient();
    if (!db || claim.version === undefined) throw storageError();
    const { data, error } = await db.rpc('save_music_annotation_draft', {
      p_scope: annotationScope(),
      p_account_hash: accountStateHash(claim.account),
      p_slot_id: claim.id,
      p_expected_version: claim.version,
      p_draft_payload: next,
    });
    if (error || !data?.saved) throw storageError();
    return next;
  }
  if (!await writeSlotLegacyOrMemory(claim.account, { kind: 'draft', annotation: next }, claim.etag)) throw storageError();
  return next;
}

export async function releaseAnnotation(claim: Claim) {
  if (claim.backend === 'supabase' || (!claim.backend && resolveStateBackend() === 'supabase')) {
    const db = getSupabaseClient();
    if (!db || claim.version === undefined) return;
    await db.rpc('release_music_annotation_slot', {
      p_scope: annotationScope(),
      p_account_hash: accountStateHash(claim.account),
      p_slot_id: claim.id,
      p_expected_version: claim.version,
    });
    return;
  }
  await writeSlotLegacyOrMemory(claim.account, null, claim.etag);
}

export async function clearPendingAnnotation(account: string, id: string) {
  const backend = resolveStateBackend();
  if (backend === 'supabase') {
    const db = getSupabaseClient();
    if (!db) throw storageError();
    const { error } = await db.rpc('clear_music_annotation_draft', {
      p_scope: annotationScope(),
      p_account_hash: accountStateHash(account),
      p_draft_id: id,
    });
    if (error) throw storageError();
    return;
  }

  const slot = await readSlot(account);
  const { value, url } = slot;
  if (value?.kind !== 'draft' || value.annotation.id !== id) return;

  const etag = await mutationEtag(slot);
  if (url && etag) {
    assertBlobCircuitClosed();
    try {
      await del(url, { ifMatch: etag });
      recordBlobSuccess();
      return;
    } catch (error) {
      if (!(error instanceof BlobPreconditionFailedError)) throw fromStorageError(recordBlobFailure(error));
    }
  } else if (!url && etag && await writeSlotLegacyOrMemory(account, null, etag)) {
    return;
  }

  const pending = await getStoredPendingAnnotation(account);
  if (pending?.id === id) throw storageError();
}

export function resetAnnotationDraftForTests() {
  local.clear();
}
