# ACES Music selective cache

## Architecture audit

| Existing path | Observed behavior | Change |
| --- | --- | --- |
| Audio request and annotation drafts | Inline Base64 or a private temporary Blob decodes on the server. Uploads are deleted and per-account draft reservations block competing generations. | Hash original bytes after server-side retrieval. Keep upload disposal, finalization, and reservation behavior. Cache hits create ordinary pending drafts. |
| Providers and specialist listening | A1/A2/B1 use a shared, per-run provider file container. Legacy uses listening, writing, and audio QA. The explicit context cache was keyed partly by file and prompt length. | Coalesce same-audio uploads in flight by credential and binary content. Keep implicit Gemini caching and the existing 300-second TTL for models supporting explicit context caching. Skip explicit-cache creation attempts on Gemini 4, which supports implicit caching only. |
| Swarm, legacy, and annotation history | Swarm stores normalized specialist outputs with the AI snapshot in `annotation_runs`. Legacy and guided audio write snapshots and usage via `recordAnnotation`. Supabase separately stores final submissions, training diffs and model-cost history. | Persist result lookups as references to source runs. An exact repeat writes a history row with a source reference and no second full AI text. Store legacy listening notes in the existing specialist column when available. |
| Revision and repair | The frontend scoped buttons asked the full audio pipeline to regenerate a draft and then spliced a scope. The humanizer already protects immutable fields. Global Matrix repair targets missing descriptions and weak tags. | Scope regeneration server-side to matrix fields or existing section descriptions. Use eligible listening evidence before uploading the original. Memoize successful retryable revisions via a scoped content hash and lease. Cache individual wording changes as patch instructions. Keep the existing evidence, citation, and tag validation. |
| Song research | Live Google Search makes grounded reports, which are attached to the existing annotation and displayed in Sources. The historical research table helper is not used by the current analysis paths. | Keep live grounding under the standard provider terms. Deployment-specific grounded reuse is optional and isolated, and requires permission under the provider agreement. Verified research is never inferred from quota failures or speculative matches. |
| Cost history | Provider usage and model estimates are recorded for runs. Swarm previously summarized mostly final successful calls. | Count attempted model calls, audio operations and tool requests. Track reported token usage, estimated generation costs and partial metering. Cache activity rolls up daily without storing extra annotations. |

References: [Supabase database functions](https://supabase.com/docs/guides/database/functions), [Row Level Security](https://supabase.com/docs/guides/database/postgres/row-level-security), [Supabase Cron](https://supabase.com/docs/guides/cron), [Gemini context caching](https://ai.google.dev/gemini-api/docs/caching), [Gemini Files API](https://ai.google.dev/gemini-api/docs/files), [Google Search grounding](https://ai.google.dev/gemini-api/docs/google-search), [Gemini API terms](https://ai.google.dev/gemini-api/terms).

## Implementation plan and behavior

1. Use server-decoded SHA-256 for the exact original file. Filenames are never duplicate identities. Explicit artist/title or version clues can invalidate research and result reuse even when the bytes match.
2. Key reuse by the authenticated account, Vercel project and environment, optional assignment identifier, selected mode, provider and credential configuration, request settings, and source-derived component versions. The generated version manifest covers prompts, guidelines, schemas and the knowledge base. Exact swarm result reuse also checks the current playbook and a Gold-library version signal.
3. First-time audio follows the prior generation path. Hash metadata links to its existing run. Only compatible duplicates, interrupted retries, and revisions read from the cache. Older history without a verified hash becomes reusable only after an eligible fresh run.
4. Full hits validate timeline, required Global Matrix descriptions, tag consistency, audio QA and research policy. Partial hits may reuse compatible listening data and run the current writer, research or tag repair as needed. Revising sections preserves the original markdown outside the selected descriptions. Matrix revisions leave the timeline and unrelated fields in place.
5. Use the most recent supplied annotation contents in revision identity. The same request may reuse its validated response; modifying the annotation, scope, instructions, assignment, model or settings creates a separate identity. Overlapping requests share a cache lease. A caller receives a retry message when an identical request is still running.
6. Offer **Force fresh analysis and revisions**, the optional assignment identifier, and a cache information panel. Signed-in admins can manage retention, budget, use, and per-song invalidation from Studio.

### Grounding and fresh assignments

The standard Gemini terms restrict caching and reuse of Google Search Grounded Results and Search Suggestions. The default release therefore reruns needed grounding and avoids replaying grounded annotations from the persistent result cache. Audio-only runs with validated output and no grounding capability can use full result hits. For a deployment whose written agreement expressly permits the proposed reuse, `MUSIC_CACHE_ALLOW_GROUNDED_REUSE=true` enables the verified-research reuse path and eligible exact grounded hits. Changing this allowance invalidates result/research compatibility. The 90-day research cap is an application maximum, subject to any shorter provider permission. Neither an unverified result nor a search quota error is persisted as a successful grounding cache item. Google charges depend on model, billing tier and billable calls or queries. The app's search request count tracks API requests, not billed query units.

Use an assignment identifier or force fresh processing when an independent evaluation requires a separate analysis. ACES Music currently has no independent assignment service that can infer this boundary automatically. Cache ownership follows the existing signed Studio session account name. Its shared-password sign-in protocol is unchanged.

### Storage and cleanup

The migration adds two optional fields to annotation history and creates disposable cache entries, configuration, and aggregate activity tables. Direct table and RPC access is limited to the service role. The application filters every reuse by signed-in account and environment. The browser never receives database credentials or another account's payload. A permissioned admin can inspect cache metadata and invalidate it.

Defaults are 90 days for listening/revisions, 90 days for permissioned verified research, 180 days for reusable completed output, and a 1 GB per-project budget. Regular maintenance removes expired rows, obsolete component versions and least-recently-used rows as a scope approaches its budget. Physical database bytes include compression, indexes and space not reclaimed immediately by PostgreSQL; the budget tracks logical populated row sizes. Audio files, encoded audio, raw Gemini responses and credentials are excluded from the database cache. Pending draft and temporary import Blob behavior stays on the existing workflow. Cache deletion only touches cache tables.

The existing Vercel audio cleanup endpoint also runs cache housekeeping when invoked with the configured cron secret. If Supabase Cron is enabled when applying the migration, it schedules expiry and budget maintenance every four hours. Verify at least one scheduler is active before enabling the rollout. Shortening retention also caps existing expiry timestamps.

### Reproducible local measurements

`tests/musicCacheMigration.test.ts` applied the migration to embedded PostgreSQL with synthetic short, typical and detailed audio-listening metadata. Results do not include audio or hosted overhead.

| Listening snapshot | Logical budgeted bytes | Postgres live row bytes |
| --- | ---: | ---: |
| Short, 8 sections | 7,605 | 7,928 |
| Typical, 22 sections | 20,233 | 21,368 |
| Detailed, 65 sections | 59,121 | 62,648 |

A healthy completed run normally references existing history and uses smaller metadata rows. These measurements exercise the larger disposable payload used when a listening pass succeeded but its original annotation run was interrupted.

| Simulated usage test | Model calls | Audio operations | Search requests | Model estimate |
| --- | ---: | ---: | ---: | ---: |
| Fresh analysis | 3 | 1 | 1 | $0.001446 |
| Compatible renamed duplicate, permissioned grounding fixture | 0 | 0 | 0 | $0 for those model calls |

This fixture does not predict provider invoices or production savings. The standard grounding path still makes fresh Search requests where grounding is needed. Database, hosting, and storage still apply. Unknown charges are omitted; optionally configure marginal search and storage estimates. Compare real provider usage after a staging pilot with known samples.

## Readiness

- Run `npm run lint`, `npm test` and `npm run build`. The version manifest is checked by tests and regenerated during builds.
- The embedded PostgreSQL suite verifies migration syntax, service-role grants, overlapping revision leases, expiry, obsolete versions, budget eviction and separation from permanent history. Cache fixtures verify byte identity, changed filename, changed settings, account and assignment isolation, bypass, revision retries, unavailable storage, exact-history references and token accounting. Provider and annotation suites cover existing modes, quota failures, and targeted tag repair. Synthetic tests do not access paid production providers.
- Apply `supabase/migrations/20261211200210_selective_music_cache.sql` to a staging Supabase first. Verify cleanup is scheduled, run the provider smoke tests with sample recordings, and compare stored bytes and usage in the admin panel. Review the grounding allowance before changing its default.
- Ship the code after approving the PR and migration. It falls back to normal operation before the cache tables exist. The cache can be turned off without deleting history. Keep the additive database schema during a rollback so referenced histories remain readable by the current code.
- No production migration, provider billing test, production PR merge, or promotion is included in the proposed release.
