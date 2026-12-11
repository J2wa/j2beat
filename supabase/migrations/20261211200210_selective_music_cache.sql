-- Disposable, service-only metadata. Existing annotation and revision rows remain permanent.
alter table public.annotation_runs
  add column if not exists cache_source_run_id uuid references public.annotation_runs(id) on delete restrict,
  add column if not exists cache_report jsonb;

create table public.music_cache_config (
  project text primary key,
  enabled boolean not null default true,
  evidence_days integer not null default 90 check (evidence_days between 1 and 365),
  research_days integer not null default 90 check (research_days between 1 and 90),
  result_days integer not null default 180 check (result_days between 1 and 365),
  budget_bytes bigint not null default 1000000000 check (budget_bytes between 1000000 and 10000000000)
);

create table public.music_cache_entries (
  project text not null,
  account text not null,
  cache_key bytea not null check (octet_length(cache_key) = 32),
  kind text not null check (kind in ('result', 'evidence', 'research', 'revision')),
  audio_sha bytea check (audio_sha is null or octet_length(audio_sha) = 32),
  version text not null,
  source_run_id uuid references public.annotation_runs(id) on delete cascade,
  payload jsonb,
  lease uuid,
  ready boolean not null default true,
  bytes integer generated always as (octet_length(coalesce(payload::text, '')) + 320) stored,
  created_at timestamptz not null default now(),
  accessed_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key (project, account, cache_key),
  check (octet_length(coalesce(payload::text, '')) <= 250000)
);

create index music_cache_expiry on public.music_cache_entries(project, expires_at);
create index music_cache_audio on public.music_cache_entries(project, account, audio_sha) where ready and audio_sha is not null;
create index music_cache_lru on public.music_cache_entries(project, accessed_at) where ready;

create table public.music_cache_daily (
  project text not null,
  day date not null default (now() at time zone 'UTC')::date,
  operation text not null,
  requests bigint not null default 0,
  hits bigint not null default 0,
  attempts bigint not null default 0,
  audio_requests bigint not null default 0,
  search_requests bigint not null default 0,
  input_tokens bigint not null default 0,
  cached_tokens bigint not null default 0,
  output_tokens bigint not null default 0,
  generation_usd double precision not null default 0,
  estimated_search_usd double precision not null default 0,
  estimated_avoided_usd double precision not null default 0,
  duration_ms bigint not null default 0,
  primary key (project, day, operation)
);

alter table public.music_cache_config enable row level security;
alter table public.music_cache_entries enable row level security;
alter table public.music_cache_daily enable row level security;
revoke all on public.music_cache_config, public.music_cache_entries, public.music_cache_daily from public, anon, authenticated;
grant select, insert, update, delete on public.music_cache_config, public.music_cache_entries, public.music_cache_daily to service_role;

-- Returns a lease to exactly one caller. Ready, unexpired responses and live leases cannot be overwritten by a claimant.
create function public.claim_music_revision(p_project text, p_account text, p_key bytea, p_audio bytea, p_version text, p_lease uuid)
returns boolean language sql security invoker set search_path = '' as $$
  with claimed as (
    insert into public.music_cache_entries as e
      (project, account, cache_key, kind, audio_sha, version, ready, lease, expires_at)
    values (p_project, p_account, p_key, 'revision', p_audio, p_version, false, p_lease, now() + interval '6 minutes')
    on conflict (project, account, cache_key) do update
      set ready = false, payload = null, lease = p_lease, source_run_id = null,
          created_at = now(), accessed_at = now(), expires_at = now() + interval '6 minutes'
      where e.kind = 'revision' and e.expires_at <= now()
    returning 1
  ) select exists (select 1 from claimed);
$$;

create function public.record_music_cache_usage(p_project text, p_operation text, p_metrics jsonb)
returns void language sql security invoker set search_path = '' as $$
  insert into public.music_cache_daily as d
    (project, operation, requests, hits, attempts, audio_requests, search_requests, input_tokens, cached_tokens,
     output_tokens, generation_usd, estimated_search_usd, estimated_avoided_usd, duration_ms)
  values (p_project, p_operation, 1, coalesce((p_metrics->>'hit')::integer, 0),
    coalesce((p_metrics->>'modelCalls')::bigint, 0), coalesce((p_metrics->>'audioRequests')::bigint, 0),
    coalesce((p_metrics->>'searchRequests')::bigint, 0), coalesce((p_metrics->>'inputTokens')::bigint, 0),
    coalesce((p_metrics->>'cachedInputTokens')::bigint, 0), coalesce((p_metrics->>'outputTokens')::bigint, 0),
    coalesce((p_metrics->>'generationUsd')::double precision, 0), coalesce((p_metrics->>'searchUsd')::double precision, 0),
    coalesce((p_metrics->>'avoidedUsd')::double precision, 0), coalesce((p_metrics->>'durationMs')::bigint, 0))
  on conflict (project, day, operation) do update set
    requests=d.requests+1, hits=d.hits+excluded.hits, attempts=d.attempts+excluded.attempts,
    audio_requests=d.audio_requests+excluded.audio_requests, search_requests=d.search_requests+excluded.search_requests,
    input_tokens=d.input_tokens+excluded.input_tokens, cached_tokens=d.cached_tokens+excluded.cached_tokens,
    output_tokens=d.output_tokens+excluded.output_tokens, generation_usd=d.generation_usd+excluded.generation_usd,
    estimated_search_usd=d.estimated_search_usd+excluded.estimated_search_usd,
    estimated_avoided_usd=d.estimated_avoided_usd+excluded.estimated_avoided_usd, duration_ms=d.duration_ms+excluded.duration_ms;
$$;

create function public.music_cache_stats(p_project text)
returns jsonb language sql security invoker set search_path = '' as $$
  select jsonb_build_object('items', count(*), 'budgetedBytes', coalesce(sum(bytes), 0),
    'liveRowBytes', coalesce(sum(pg_column_size(e)), 0),
    'relationBytes', pg_total_relation_size('public.music_cache_entries'::regclass),
    'activity', coalesce((select jsonb_agg(x) from (
      select operation, sum(requests) as requests, sum(hits) as hits, sum(attempts) as attempts,
        sum(estimated_avoided_usd) as avoided_usd
      from public.music_cache_daily where project=p_project and day >= current_date - 29 group by operation
    ) x), '[]'::jsonb))
  from public.music_cache_entries e where project=p_project and ready;
$$;

create function public.clean_music_cache(p_project text, p_versions jsonb default null, p_expired_only boolean default false)
returns integer language plpgsql security invoker set search_path = '' as $$
declare
  budget bigint;
  used bigint;
  deleted_count integer;
  trimmed integer := 0;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_project, 0));
  delete from public.music_cache_entries
    where project=p_project and (expires_at <= now()
      or (not p_expired_only and ready and p_versions ? kind and version <> (p_versions->>kind)));
  get diagnostics deleted_count = row_count;
  if p_expired_only then return deleted_count; end if;
  select coalesce((select budget_bytes from public.music_cache_config where project=p_project), 1000000000) into budget;
  select coalesce(sum(bytes),0) into used from public.music_cache_entries where project=p_project and ready;
  if used >= budget*0.95 then
    with ranked as (
      select cache_key, account, coalesce(sum(bytes) over (
        order by accessed_at, cache_key, account rows between unbounded preceding and 1 preceding
      ),0) as earlier_bytes
      from public.music_cache_entries where project=p_project and ready
    )
    delete from public.music_cache_entries e using ranked r
      where e.project=p_project and e.cache_key=r.cache_key and e.account=r.account
        and r.earlier_bytes < used-budget*0.85;
    get diagnostics trimmed = row_count;
  end if;
  delete from public.music_cache_daily where project=p_project and day < current_date-180;
  return deleted_count+trimmed;
end;
$$;

revoke execute on function public.claim_music_revision(text,text,bytea,bytea,text,uuid),
  public.record_music_cache_usage(text,text,jsonb), public.music_cache_stats(text),
  public.clean_music_cache(text,jsonb,boolean) from public, anon, authenticated;
grant execute on function public.claim_music_revision(text,text,bytea,bytea,text,uuid),
  public.record_music_cache_usage(text,text,jsonb), public.music_cache_stats(text),
  public.clean_music_cache(text,jsonb,boolean) to service_role;

create function public.shorten_music_cache_retention(p_project text,p_kind text,p_days integer)
returns void language sql security invoker set search_path = '' as $$
  update public.music_cache_entries
    set expires_at = least(expires_at,created_at+make_interval(days=>p_days))
    where project=p_project and kind=p_kind and ready and expires_at>created_at+make_interval(days=>p_days);
$$;
revoke execute on function public.shorten_music_cache_retention(text,text,integer) from public, anon, authenticated;
grant execute on function public.shorten_music_cache_retention(text,text,integer) to service_role;

-- Supabase Cron covers expiry/budget maintenance when enabled. Vercel's existing
-- import sweep separately removes entries whose component versions changed.
do $$
begin
  if exists(select 1 from pg_extension where extname='pg_cron') then
    perform cron.schedule('aces-music-cache-cleanup','35 */4 * * *',
      $job$select public.clean_music_cache(project)
        from (select distinct project from public.music_cache_entries) scopes$job$);
  end if;
end;
$$;
