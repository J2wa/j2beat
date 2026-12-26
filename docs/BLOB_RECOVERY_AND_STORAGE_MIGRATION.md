# ACES Music — Blob Recovery, Cloudflare R2 & Supabase State Migration Runbook

This runbook documents the verified infrastructure inventory, free-tier allowances, Cloudflare R2 setup, Supabase durable state cutover, owner recovery while Vercel Blob is suspended, post-unsuspension legacy migration, and safe rollback procedures.

> **Important:** No live migrations, Vercel environment changes, R2 bucket provisioning, or deployments are executed automatically by this PR. Review and approve each step below before applying to production.

---

## 1. Verified Infrastructure Inventory & Allowances

| Service | Plan / Tier | Verified Usage | Free Allowance | Est. Incremental Cost |
| --- | --- | --- | --- | --- |
| **Vercel** (`j2beat`, `prj_fGs28iiJejnb0sYSpC0Cnkt73x4q`) | Hobby | **12 / 12** serverless functions in `api/` (limit respected; zero new files added under `api/`). `j2beat-audio` (`store_PntqkokZ1AMhBkcC`) is `limits-exceeded-suspended` (`6` objects, `24,862` bytes). | 12 functions, 10,000 Blob ops/month shared across org | **$0/mo** (no upgrade needed) |
| **Supabase** (`ACES MUSIC`, `cnhsusokruntvkxdqddp`, `us-east-1`, Postgres 17.12) | Free | **15.93 MB** DB size (~3.2%). `97` `annotation_runs` (`4` `status='draft'` across 4 accounts in production scope, `93` `finalized`), `93` `final_annotations`. | 500 MB database storage | **$0/mo** (well under limit) |
| **Cloudflare R2** (dedicated private bucket or isolated prefix) | Standard Free Tier | New private storage for `audio/` (2h TTL) and `music/` (24h TTL) | 10 GB-month storage, 1M Class A ops/mo, 10M Class B ops/mo, \$0 egress | **$0/mo** (expected well under free tier) |

### Legacy Blob Objects Note
`j2beat-audio` contains **6 objects totaling 24,862 bytes (~24.3 KB)**. Because it is currently suspended (`limits-exceeded-suspended`), those objects cannot be assumed readable or exclusively audio—they likely include:
- `config/paid-model-access.json`
- `config/admin-gemini-keys/<sha256>.json`
- `config/pending-annotations/production/<sha256>.json`

Never delete legacy Blob objects before inventorying and verifying migration checksums.

---

## 2. Environment Variables (Names Only — Never Commit Values)

### Required for Production Cutover
| Variable | Scope | Purpose |
| --- | --- | --- |
| `SUPABASE_URL` | Already set on Vercel | Existing `ACES MUSIC` Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Already set on Vercel | Server-only service role key (RLS denies anon/authenticated) |
| `R2_ACCOUNT_ID` | Server-only | Cloudflare account ID (builds `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com`) |
| `R2_BUCKET_NAME` | Server-only | Dedicated private R2 bucket name |
| `R2_ACCESS_KEY_ID` | Server-only | Scoped R2 API token Access Key ID (Object Read & Write on this bucket only) |
| `R2_SECRET_ACCESS_KEY` | Server-only | Scoped R2 API token Secret Access Key |
| `R2_KEY_PREFIX` | Server-only (optional) | Isolated key prefix, default `aces-music/` |
| `MUSIC_API_KEY_STORAGE_SECRET` | Recommended (server-only) | Stable encryption secret for admin-saved Gemini API keys (defaults to `ADMIN_PASSWORD` if unset; keep existing secret unchanged to decrypt legacy key blobs!) |

### Feature Flags & Rollback Controls
| Variable | Default | Purpose |
| --- | --- | --- |
| `ACES_STATE_BACKEND` | `auto` | `auto` (Supabase when configured), `supabase` (strict), `blob` (explicit rollback only), `memory` (local tests only) |
| `ACES_AUDIO_BACKEND` | `auto` | `auto` (R2 when configured), `r2` (strict), `blob` (explicit rollback only) |
| `ACES_STATE_REQUIRE_CUTOVER` | `true` | Fail closed with `503 STATE_RECOVERY_REQUIRED` until `music_state_cutover` confirms readiness |
| `ACES_LEGACY_BLOB_FALLBACK` | `false` | Keep `false` while Blob is suspended to prevent fallback writes/reads |
| `ACES_LEGACY_BLOB_STATE_READS` | `false` | Opt-in single legacy Blob read when Supabase row is not yet migrated |
| `ACES_LEGACY_BLOB_AUDIO_READ` | `false` | Opt-in single legacy Blob audio fallback on R2 `404` |
| `ACES_LEGACY_BLOB_CLEANUP` | `false` | Keep `false` so cron makes 0 Blob list/delete calls |
| `ACES_R2_CRON_CLEANUP` | `false` | Keep `false` when R2 lifecycle rules handle expiration (0 cron list calls) |
| `R2_ENDPOINT` | unset | Optional S3-compatible endpoint override |

---

## 3. Cloudflare R2 Private Bucket Setup

1. In an existing authorized Cloudflare account, confirm R2 free allowance usage (≤ 10 GB, ≤ 1M Class A, ≤ 10M Class B).
2. Create a **private** R2 bucket (e.g., `aces-music-private-audio`) — keep **Public Development URL (`r2.dev`) DISABLED** and attach **no public custom domain**.
3. Create a **scoped R2 API Token** with **Object Read & Write** restricted **solely** to that bucket.
4. Configure **CORS policy** on the bucket (required for browser presigned `PUT` uploads):
   ```json
   [
     {
       "AllowedOrigins": ["https://music.acesintelligence.xyz"],
       "AllowedMethods": ["PUT", "HEAD"],
       "AllowedHeaders": ["Content-Type", "Content-Length"],
       "ExposeHeaders": ["ETag"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```
   *(Add your preview origin only if testing uploads on Vercel preview deployments.)*
5. Configure **Object Lifecycle Rules** on the bucket (eliminates cron `list`/`delete` operations):
   ```json
   {
     "rules": [
       {
         "id": "expire-direct-audio-uploads",
         "enabled": true,
         "conditions": { "prefix": "aces-music/audio/" },
         "deleteObjectsTransition": { "condition": { "type": "Age", "maxAge": 86400 } }
       },
       {
         "id": "expire-imported-audio",
         "enabled": true,
         "conditions": { "prefix": "aces-music/music/" },
         "deleteObjectsTransition": { "condition": { "type": "Age", "maxAge": 86400 } }
       },
       {
         "id": "abort-incomplete-multipart",
         "enabled": true,
         "conditions": { "prefix": "aces-music/" },
         "abortMultipartUploadsTransition": { "condition": { "type": "Age", "maxAge": 86400 } }
       }
     ]
   }
   ```
   *(Application endpoints still enforce the exact 2-hour TTL on `audio/` and 24-hour TTL on `music/` immediately at read time; the 1-day lifecycle rule cleans residual bytes at \$0 cost with zero `list` operations.)*

---

## 4. Staged Cutover Procedure

### Stage A — Apply Database Migration (Non-Destructive)
Review and apply `supabase/migrations/20261226180000_durable_state_storage.sql` to `ACES MUSIC` (`cnhsusokruntvkxdqddp`).
- Adds 4 new tables: `music_state_cutover`, `music_studio_policies`, `music_admin_gemini_keys`, `music_annotation_drafts`.
- Adds 6 `service_role`-only transactional CAS RPCs.
- Does **not** alter existing `annotation_runs`, `final_annotations`, `final_annotation_versions`, cache, or export tables.
- All 4 tables enable RLS and revoke all access from `public`, `anon`, and `authenticated`.

### Stage B — Inventory Before Cutover
```bash
node scripts/inventory-blob-storage.mjs --json
```
- If Blob is still suspended, the script exits cleanly with status `2` and reports `blob.status = "suspended"` without retrying.
- Supabase inventory lists unfinalized draft runs (`status='draft'` without a `final_annotations` receipt).

### Stage C — Choose Recovery Path

#### Path 1: Blob Access Is Suspended (Explicit Owner Recovery — Fail-Closed Safe)
First dry-run (no writes):
```bash
node scripts/recover-state-owner.mjs \
  --owner "<AdminName>" \
  --swarm-mode a2 \
  --disabled-modes b1 \
  --seed-drafts-from-runs \
  --mark-admin-keys-ready
```
Verify the JSON output carefully (confirm intended default mode, disabled modes, and any draft runs to seed). Only then re-run with `--apply`.
- Never silently enables paid modes—both `--swarm-mode` and `--disabled-modes` are mandatory explicit flags.
- Preserves existing `annotation_runs` drafts that lack a `final_annotations` receipt.

#### Path 2: Legacy Blob Access Is Restored (Copy & Verify, Never Delete)
First dry-run (no writes):
```bash
node scripts/migrate-blob-to-supabase-and-r2.mjs --verify-decryption
```
Only after verifying the dry-run summary, apply:
```bash
node scripts/migrate-blob-to-supabase-and-r2.mjs --verify-decryption --apply
```
- Preserves exact AES-256-GCM ciphertext (`iv`, `tag`, `data`) and `encryption_salt` (`config/admin-gemini-keys/<hash>.json`).
- Verifies decryption in memory when `--verify-decryption` is passed without printing any key material.
- Checks R2 size and content type via `HEAD`, then streams a signed `GET` pinned to the returned ETag when available. A SHA-256 mismatch or failed read-back stops migration before the cutover update. Allow two Class B reads per copied audio object. Reconcile existing state rows separately before signing off on cleanup.
- Never deletes any object from Vercel Blob.
- Updates `music_state_cutover` only when verification passes.

### Stage D — Configure Vercel Env Vars & Deploy
1. Set R2 env vars (`R2_ACCOUNT_ID`, `R2_BUCKET_NAME`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_KEY_PREFIX`).
2. Keep `ACES_STATE_BACKEND=auto`, `ACES_AUDIO_BACKEND=auto`, `ACES_STATE_REQUIRE_CUTOVER=true`, `ACES_LEGACY_BLOB_FALLBACK=false`, `ACES_R2_CRON_CLEANUP=false`.
3. Deploy the reviewed PR branch.
4. Smoke test: sign in, check `/api/status`, verify admin policy & key controls, upload synthetic audio (>3 MB), seek/playback locally, analyze, finalize, export, and verify `expire-imports` returns `mode: "r2-lifecycle", skipped: true`.

---

## 5. Rollback Plan (Zero Divergent Writes)

1. **Single active writer rule:** `ACES_STATE_BACKEND` and `ACES_AUDIO_BACKEND` select exactly one active writer at a time. Never enable dual writes.
2. **Rollback to previous Vercel deployment** only if critical regressions occur during cutover.
3. **If rolling back storage to Blob** (ONLY after Blob quota resets/unsuspends):
   - Temporarily set `ACES_STATE_BACKEND=blob` and/or `ACES_AUDIO_BACKEND=blob` and `ACES_LEGACY_BLOB_FALLBACK=true`.
   - Do **not** mix writes across Supabase and Blob simultaneously; freeze admin policy/key changes during rollback.
   - Because legacy Blob objects were never deleted, legacy state remains intact.
4. **Re-cutover forward:** Disable `ACES_LEGACY_BLOB_FALLBACK=false`, run `migrate-blob-to-supabase-and-r2.mjs --apply --force-overwrite` if any Blob changes occurred during rollback, and return flags to `auto` (or explicit `supabase` / `r2`).

---

## 6. Measured Storage Operations Reduction

Run `node --import tsx tests/storageOpsBenchmark.test.ts` to reproduce the 24-hour multi-user simulation (4 annotators + 1 admin, active/hidden tabs, focus events, annotations, imports, cron ticks, and suspended-Blob storm). See PR description for exact captured output.
