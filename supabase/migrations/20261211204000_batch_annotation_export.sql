-- Authoritative versions and export history. Export jobs store identifiers, never files or annotation text.
alter table public.annotation_runs add column export_scope text, add column audio_sha256 text,
  add column original_filename text;
alter table public.final_annotations add column export_scope text, add column original_filename text,
  add column export_version integer not null default 1, add column finalized_at timestamptz;

create table public.final_annotation_versions as
select id, run_id, created_at, updated_at, finalized_at, finalized_by, track_name, audio_duration_sec,
  final_output, parsed_sections, parsed_global, genre_tags, instrument_tags, is_vocal, is_gold,
  is_eval_holdout, edit_distance_ratio, export_version, export_scope, original_filename
from public.final_annotations with no data;
alter table public.final_annotation_versions add primary key (id, export_version),
  add foreign key (id) references public.final_annotations(id) on delete cascade;

create function public.archive_final_annotation_version() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.finalized_at := coalesce(new.finalized_at, new.created_at);
    return new;
  end if;
  -- Gold/optimizer updates do not create a new finalization. Keep prior authoritative submissions only.
  if (old.final_output, old.parsed_sections, old.parsed_global, old.finalized_by, old.track_name,
      old.audio_duration_sec, old.original_filename) is distinct from
     (new.final_output, new.parsed_sections, new.parsed_global, new.finalized_by, new.track_name,
      new.audio_duration_sec, coalesce(new.original_filename, old.original_filename)) then
    insert into public.final_annotation_versions values
      (old.id, old.run_id, old.created_at, old.updated_at, old.finalized_at, old.finalized_by, old.track_name,
       old.audio_duration_sec, old.final_output, old.parsed_sections, old.parsed_global, old.genre_tags,
       old.instrument_tags, old.is_vocal, old.is_gold, old.is_eval_holdout, old.edit_distance_ratio,
       old.export_version, old.export_scope, old.original_filename);
    new.export_version := old.export_version + 1;
    new.finalized_at := clock_timestamp();
  end if;
  new.original_filename := coalesce(new.original_filename, old.original_filename);
  new.export_scope := coalesce(old.export_scope, new.export_scope);
  return new;
end $$;
create trigger keep_final_annotation_versions before insert or update on public.final_annotations
for each row execute function public.archive_final_annotation_version();

create table public.music_export_jobs (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  requested_by text not null,
  requested_as_admin boolean not null,
  created_at timestamptz not null default clock_timestamp(),
  options jsonb not null,
  annotation_count integer not null default 0,
  processed integer not null default 0,
  file_size bigint,
  stage text not null default 'preparing' check (stage in ('preparing','retrieving','processing','generating','compressing','ready','failed')),
  error text,
  downloaded_at timestamptz
);
create index music_export_jobs_recent on public.music_export_jobs(scope, created_at desc, id desc);
create index music_export_jobs_requester on public.music_export_jobs(scope, requested_by, requested_as_admin, created_at desc);
create table public.music_export_items (
  job_id uuid not null references public.music_export_jobs on delete cascade,
  ordinal integer not null,
  annotation_id uuid not null,
  version integer not null,
  finalized_metadata jsonb not null,
  primary key (job_id, ordinal)
);
create index music_export_items_annotation on public.music_export_items(annotation_id, version, job_id);
create index music_final_export_date on public.final_annotations((coalesce(finalized_at, created_at)) desc, id desc);
create index music_cache_source_audio on public.music_cache_entries(project, account, source_run_id)
  where ready and audio_sha is not null;

create view public.music_export_versions with (security_invoker = true) as
with versions as (
  select id, run_id, created_at, updated_at, finalized_at, finalized_by, track_name, audio_duration_sec,
    final_output, parsed_sections, parsed_global, genre_tags, instrument_tags, is_vocal, is_gold,
    is_eval_holdout, edit_distance_ratio, export_version, export_scope, original_filename, true as current_version
  from public.final_annotations
  union all
  select history.*, false from public.final_annotation_versions history
  join public.final_annotations current on current.id = history.id
)
select f.id, f.run_id, f.created_at, f.updated_at, f.finalized_by, f.track_name, f.audio_duration_sec,
  f.final_output, f.parsed_sections, f.parsed_global, f.genre_tags, f.instrument_tags, f.is_vocal, f.is_gold,
  f.is_eval_holdout, f.edit_distance_ratio, f.export_version as version, f.current_version,
  coalesce(f.finalized_at, f.created_at) as finalized_at,
  coalesce(r.export_scope, f.export_scope) as scope,
  case when r.export_scope is not null or f.export_scope is not null then 'ACES Music' end as project,
  coalesce(r.created_by, f.finalized_by) as account,
  r.swarm_mode as mode, coalesce(f.original_filename, r.original_filename) as original_filename,
  coalesce(nullif(f.parsed_global->>'songTitle',''), f.track_name) as title,
  coalesce(nullif(f.parsed_global->>'performingArtists',''), nullif(f.parsed_global->>'songBy','')) as artist,
  coalesce(nullif(f.parsed_global->>'language',''), nullif(f.parsed_global->>'songLanguage','')) as language,
  r.models_used, r.token_usage,
  case when r.estimated_cost_usd > 0 or r.cache_report->>'status' = 'hit' or
    coalesce(r.token_usage->>'inputTokens','0') ~ '^[1-9][0-9]*$' or
    coalesce(r.token_usage->>'outputTokens','0') ~ '^[1-9][0-9]*$' then r.estimated_cost_usd end as estimated_cost_usd,
  r.acoustic_fingerprint,
  coalesce(r.audio_sha256, (select case when count(distinct encode(e.audio_sha,'hex')) = 1 then min(encode(e.audio_sha,'hex')) end
    from public.music_cache_entries e
    where r.audio_sha256 is null and e.source_run_id = coalesce(r.cache_source_run_id,r.id)
      and e.account = r.created_by and e.ready and e.audio_sha is not null and e.expires_at > now()
      and (r.export_scope is null or e.project = r.export_scope))) as audio_sha256
from versions f left join public.annotation_runs r on r.id = f.run_id;

create function public.music_export_candidates(p_scope text, p_legacy boolean, p_account text, p_options jsonb)
returns table (id uuid, version integer, finalized_at timestamptz, account text, project text, title text,
  artist text, mode text, audio_sha256 text, audio_duration_sec integer, estimated_cost_usd numeric,
  bytes integer, exported boolean)
language sql stable set search_path = '' as $$
  with scope as (
    select v.id, v.version, v.finalized_at, v.account, v.project, v.title, v.artist, v.mode, v.audio_sha256,
      v.audio_duration_sec, v.estimated_cost_usd, octet_length(v.final_output) as bytes,
      exists (select 1 from public.music_export_items i join public.music_export_jobs j on j.id = i.job_id
        where i.annotation_id = v.id and i.version = v.version and j.scope = p_scope and j.stage = 'ready') as exported
    from public.music_export_versions v
    cross join lateral (select coalesce(p_options->'filters','{}') as f, p_options->'selection'->>'kind' as kind) cfg
    where (v.scope = p_scope or (p_legacy and v.scope is null)) and (p_account is null or v.account = p_account)
      and (v.current_version or coalesce((p_options->>'historical')::boolean,false))
      and (cfg.kind is distinct from 'ids' or (p_options->'selection'->'ids') ? (v.id::text || ':' || v.version::text))
      and (cfg.kind = 'all' or (
        (not cfg.f ? 'goldOnly' or v.is_gold) and
        (not cfg.f ? 'accounts' or (cfg.f->'accounts') ? v.account) and
        (not cfg.f ? 'modes' or (cfg.f->'modes') ? v.mode) and
        (not cfg.f ? 'title' or strpos(lower(v.title),lower(cfg.f->>'title')) > 0) and
        (not cfg.f ? 'artist' or strpos(lower(v.artist),lower(cfg.f->>'artist')) > 0) and
        (not cfg.f ? 'filename' or strpos(lower(v.original_filename),lower(cfg.f->>'filename')) > 0) and
        (not cfg.f ? 'from' or v.finalized_at >= (cfg.f->>'from')::timestamptz) and
        (not cfg.f ? 'through' or v.finalized_at < (cfg.f->>'through')::timestamptz) and
        (not cfg.f ? 'model' or exists (select 1 from jsonb_each_text(case when jsonb_typeof(v.models_used) = 'object' then v.models_used else '{}' end) m
          where strpos(lower(m.value),lower(cfg.f->>'model')) > 0)) and
        (not cfg.f ? 'project' or strpos(lower(v.project),lower(cfg.f->>'project')) > 0) and
        (not cfg.f ? 'genre' or exists (select 1 from unnest(v.genre_tags) g where strpos(lower(g),lower(cfg.f->>'genre')) > 0)) and
        (not cfg.f ? 'language' or strpos(lower(v.language),lower(cfg.f->>'language')) > 0)
      ))
  ), filtered as (
    select * from scope s where p_options->'selection'->>'kind' = 'all' or
      p_options->'filters'->>'status' is null or s.exported = (p_options->'filters'->>'status' = 'exported')
  ), ranked as (
    select f.*, row_number() over (partition by audio_sha256 order by
      case when p_options->>'duplicate' = 'one' then finalized_at end asc, finalized_at desc, id desc, version desc) as rank
    from filtered f
  )
  select id, version, finalized_at, account, project, title, artist, mode, audio_sha256,
    audio_duration_sec, estimated_cost_usd, bytes, exported from ranked
  where coalesce(p_options->>'duplicate','all') = 'all' or audio_sha256 is null or rank = 1;
$$;

create function public.music_export_preview(p_scope text, p_legacy boolean, p_account text, p_options jsonb, p_offset integer)
returns jsonb language sql stable set search_path = '' as $$
  with candidates as materialized (select * from public.music_export_candidates(p_scope,p_legacy,p_account,p_options)),
  page as (select id, version, title, artist, account, finalized_at, mode, exported from candidates
    order by finalized_at desc, id desc, version desc offset p_offset limit 40)
  select jsonb_build_object('count', count(*), 'duration', coalesce(sum(audio_duration_sec),0),
    'cost', case when p_account is null then sum(estimated_cost_usd) end, 'sourceBytes', coalesce(sum(bytes),0),
    'hasMore', count(*) > p_offset + 40, 'rows', coalesce((select jsonb_agg(to_jsonb(page)) from page),'[]'))
  from candidates;
$$;

create function public.music_export_create(p_scope text, p_legacy boolean, p_requester text, p_admin boolean, p_options jsonb)
returns uuid language plpgsql set search_path = '' as $$
declare job uuid; selected_count integer;
begin
  if p_options->'selection'->>'kind' = 'ids' and exists (
    select jsonb_array_elements_text(p_options->'selection'->'ids')
    except select id::text || ':' || version::text from public.music_export_candidates(p_scope,p_legacy,
      case when not p_admin then p_requester end, p_options - 'filters' - 'duplicate')
  ) then
    raise exception using errcode = '22023', message = 'Some selected annotations are unavailable. Refresh the list and try again.';
  end if;
  insert into public.music_export_jobs(scope, requested_by, requested_as_admin, options)
  values (p_scope,p_requester,p_admin,p_options) returning id into job;
  insert into public.music_export_items(job_id, ordinal, annotation_id, version, finalized_metadata)
  select job, row_number() over (order by c.finalized_at desc,c.id desc,c.version desc)::integer, c.id, c.version,
    jsonb_build_object('updated_at',v.updated_at,'is_gold',v.is_gold,'is_eval_holdout',v.is_eval_holdout)
  from public.music_export_candidates(p_scope,p_legacy,case when not p_admin then p_requester end,p_options) c
  join public.music_export_versions v on (v.id,v.version) = (c.id,c.version)
  order by c.finalized_at desc,c.id desc,c.version desc limit 10001;
  get diagnostics selected_count = row_count;
  if selected_count = 0 then raise exception using errcode = '22023', message = 'No matching finalized annotations.'; end if;
  if selected_count > 10000 then raise exception using errcode = '22023', message = 'Select 10,000 annotations or fewer per export.'; end if;
  update public.music_export_jobs set annotation_count = selected_count,
    options = case when p_options->'selection'->>'kind' = 'ids'
      then jsonb_set(p_options, '{selection,ids}', '[]'::jsonb) else p_options end where id = job;
  return job;
end $$;

create function public.music_export_batch(p_scope text, p_legacy boolean, p_requester text, p_admin boolean, p_job uuid, p_after integer)
returns table (ordinal integer, record jsonb) language sql stable set search_path = '' as $$
  select i.ordinal, to_jsonb(v) || i.finalized_metadata from public.music_export_items i
  join public.music_export_jobs j on j.id = i.job_id
  join public.music_export_versions v on (v.id,v.version) = (i.annotation_id,i.version)
  where j.id = p_job and j.scope = p_scope and j.requested_as_admin = p_admin and j.requested_by = p_requester
    and (v.scope = p_scope or (p_legacy and v.scope is null)) and (p_admin or v.account = p_requester)
    and i.ordinal > p_after and j.stage in ('retrieving','processing')
  order by i.ordinal limit 25;
$$;

create function public.music_export_stats(p_scope text, p_legacy boolean)
returns jsonb language sql stable set search_path = '' as $$
  with candidates as materialized (select * from public.music_export_candidates(p_scope,p_legacy,null,'{}')),
  accounts as (select account as name,count(*) from candidates group by account order by count(*) desc, account),
  projects as (select project as name,count(*) from candidates group by project order by count(*) desc, project),
  duplicates as (select count(*) n from candidates where audio_sha256 is not null group by audio_sha256 having count(*) > 1)
  select jsonb_build_object('total',count(*), 'duration',coalesce(sum(audio_duration_sec),0),
    'exported',count(*) filter (where exported), 'unexported',count(*) filter (where not exported),
    'duplicateGroups',(select count(*) from duplicates), 'duplicateAnnotations',coalesce((select sum(n) from duplicates),0),
    'withoutHash',count(*) filter (where audio_sha256 is null),
    'accounts',coalesce((select jsonb_agg(to_jsonb(accounts)) from accounts),'[]'),
    'projects',coalesce((select jsonb_agg(to_jsonb(projects)) from projects),'[]')) from candidates;
$$;

alter table public.final_annotation_versions enable row level security;
alter table public.music_export_jobs enable row level security;
alter table public.music_export_items enable row level security;
revoke all on public.final_annotation_versions, public.music_export_versions, public.music_export_jobs,
  public.music_export_items from public, anon, authenticated;
grant select on public.music_export_versions, public.music_export_items to service_role;
grant select, insert on public.final_annotation_versions to service_role;
grant select, insert, update on public.music_export_jobs to service_role;
grant insert on public.music_export_items to service_role;
revoke execute on function public.archive_final_annotation_version(),
  public.music_export_candidates(text,boolean,text,jsonb), public.music_export_preview(text,boolean,text,jsonb,integer),
  public.music_export_create(text,boolean,text,boolean,jsonb), public.music_export_batch(text,boolean,text,boolean,uuid,integer),
  public.music_export_stats(text,boolean) from public, anon, authenticated;
grant execute on function public.archive_final_annotation_version(),
  public.music_export_candidates(text,boolean,text,jsonb), public.music_export_preview(text,boolean,text,jsonb,integer),
  public.music_export_create(text,boolean,text,boolean,jsonb), public.music_export_batch(text,boolean,text,boolean,uuid,integer),
  public.music_export_stats(text,boolean) to service_role;
