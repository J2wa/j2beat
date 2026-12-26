-- Durable, server-only state storage replacing Vercel Blob config/policy/key/draft objects.
-- All tables enforce RLS with zero anonymous/authenticated access; only service_role may invoke RPCs.

create table if not exists public.music_state_cutover (
  scope text primary key,
  policy_ready boolean not null default false,
  admin_keys_ready boolean not null default false,
  drafts_ready boolean not null default false,
  cutover_source text not null default 'pending' check (cutover_source in ('pending', 'blob_migration', 'owner_recovery', 'fresh_install')),
  recovered_by text,
  recovered_at timestamptz,
  notes text,
  updated_at timestamptz not null default clock_timestamp()
);

create table if not exists public.music_studio_policies (
  scope text primary key,
  swarm_mode text not null check (swarm_mode in ('a1', 'a2', 'b1', 'legacy')),
  disabled_modes text[] not null default '{}' check (disabled_modes <@ array['a1', 'a2', 'b1']::text[]),
  version bigint not null default 1 check (version >= 1),
  updated_at timestamptz not null default clock_timestamp(),
  updated_by text,
  source_blob_path text,
  source_blob_etag text,
  migrated_at timestamptz
);

create table if not exists public.music_admin_gemini_keys (
  scope text not null,
  account_hash text not null check (account_hash ~ '^[a-f0-9]{64}$'),
  encryption_salt text not null,
  ciphertext jsonb not null check (
    jsonb_typeof(ciphertext) = 'object'
    and ciphertext ? 'iv'
    and ciphertext ? 'tag'
    and ciphertext ? 'data'
    and jsonb_typeof(ciphertext->'iv') = 'string'
    and jsonb_typeof(ciphertext->'tag') = 'string'
    and jsonb_typeof(ciphertext->'data') = 'string'
  ),
  key_count integer not null default 0 check (key_count >= 0),
  version bigint not null default 1 check (version >= 1),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  source_blob_path text,
  source_blob_etag text,
  migrated_at timestamptz,
  primary key (scope, account_hash)
);

create table if not exists public.music_annotation_drafts (
  scope text not null,
  account_hash text not null check (account_hash ~ '^[a-f0-9]{64}$'),
  account_name text,
  slot_kind text not null check (slot_kind in ('generation', 'draft')),
  slot_id uuid not null,
  lease_expires_at timestamptz,
  draft_payload jsonb,
  version bigint not null default 1 check (version >= 1),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  source_blob_path text,
  source_blob_etag text,
  migrated_at timestamptz,
  primary key (scope, account_hash),
  constraint music_annotation_drafts_kind_check check (
    (slot_kind = 'generation' and lease_expires_at is not null and draft_payload is null)
    or (slot_kind = 'draft' and draft_payload is not null and octet_length(draft_payload::text) <= 300000)
  )
);

create index if not exists music_annotation_drafts_lease
  on public.music_annotation_drafts(scope, lease_expires_at)
  where slot_kind = 'generation';

alter table public.music_state_cutover enable row level security;
alter table public.music_studio_policies enable row level security;
alter table public.music_admin_gemini_keys enable row level security;
alter table public.music_annotation_drafts enable row level security;

revoke all on public.music_state_cutover,
  public.music_studio_policies,
  public.music_admin_gemini_keys,
  public.music_annotation_drafts
  from public, anon, authenticated;

grant select, insert, update, delete on public.music_state_cutover,
  public.music_studio_policies,
  public.music_admin_gemini_keys,
  public.music_annotation_drafts
  to service_role;

create or replace function public.cas_music_studio_policy(
  p_scope text,
  p_expected_version bigint,
  p_swarm_mode text,
  p_disabled_modes text[],
  p_updated_by text,
  p_mark_ready boolean default false
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_row public.music_studio_policies%rowtype;
  v_disabled text[] := coalesce(p_disabled_modes, '{}'::text[]);
  v_updated_by text := left(coalesce(p_updated_by, ''), 80);
begin
  if p_expected_version is null then
    insert into public.music_studio_policies (
      scope, swarm_mode, disabled_modes, version, updated_at, updated_by
    )
    values (
      p_scope, p_swarm_mode, v_disabled, 1, clock_timestamp(), nullif(v_updated_by, '')
    )
    on conflict (scope) do nothing
    returning * into v_row;

    if not found then
      return jsonb_build_object('applied', false, 'conflict', true);
    end if;
  else
    update public.music_studio_policies
    set swarm_mode = p_swarm_mode,
        disabled_modes = v_disabled,
        version = version + 1,
        updated_at = clock_timestamp(),
        updated_by = nullif(v_updated_by, '')
    where scope = p_scope
      and version = p_expected_version
    returning * into v_row;

    if not found then
      return jsonb_build_object('applied', false, 'conflict', true);
    end if;
  end if;

  if p_mark_ready then
    insert into public.music_state_cutover (
      scope, policy_ready, cutover_source, recovered_by, recovered_at, updated_at
    )
    values (
      p_scope, true, 'owner_recovery', nullif(v_updated_by, ''), clock_timestamp(), clock_timestamp()
    )
    on conflict (scope) do update
      set policy_ready = true,
          cutover_source = case
            when public.music_state_cutover.cutover_source = 'pending' then 'owner_recovery'
            else public.music_state_cutover.cutover_source
          end,
          recovered_by = coalesce(public.music_state_cutover.recovered_by, nullif(v_updated_by, '')),
          recovered_at = coalesce(public.music_state_cutover.recovered_at, clock_timestamp()),
          updated_at = clock_timestamp();
  end if;

  return jsonb_build_object(
    'applied', true,
    'conflict', false,
    'version', v_row.version,
    'swarm_mode', v_row.swarm_mode,
    'disabled_modes', v_row.disabled_modes,
    'updated_at', v_row.updated_at,
    'updated_by', v_row.updated_by
  );
end;
$$;

create or replace function public.cas_music_admin_gemini_keys(
  p_scope text,
  p_account_hash text,
  p_expected_version bigint,
  p_encryption_salt text,
  p_ciphertext jsonb,
  p_key_count integer
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_row public.music_admin_gemini_keys%rowtype;
begin
  if p_expected_version is null then
    insert into public.music_admin_gemini_keys (
      scope, account_hash, encryption_salt, ciphertext, key_count, version, created_at, updated_at
    )
    values (
      p_scope, p_account_hash, p_encryption_salt, p_ciphertext, p_key_count, 1, clock_timestamp(), clock_timestamp()
    )
    on conflict (scope, account_hash) do nothing
    returning * into v_row;

    if not found then
      return jsonb_build_object('applied', false, 'conflict', true);
    end if;
  else
    update public.music_admin_gemini_keys
    set encryption_salt = p_encryption_salt,
        ciphertext = p_ciphertext,
        key_count = p_key_count,
        version = version + 1,
        updated_at = clock_timestamp()
    where scope = p_scope
      and account_hash = p_account_hash
      and version = p_expected_version
    returning * into v_row;

    if not found then
      return jsonb_build_object('applied', false, 'conflict', true);
    end if;
  end if;

  return jsonb_build_object(
    'applied', true,
    'conflict', false,
    'version', v_row.version
  );
end;
$$;

create or replace function public.claim_music_annotation_slot(
  p_scope text,
  p_account_hash text,
  p_account_name text,
  p_slot_id uuid,
  p_lease_ms integer,
  p_allow_replace_draft_id uuid default null
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_version bigint;
  v_existing public.music_annotation_drafts%rowtype;
  v_expires timestamptz;
begin
  if p_lease_ms < 1000 or p_lease_ms > 3600000 then
    raise exception using errcode = '22023', message = 'Invalid generation lease duration.';
  end if;

  v_expires := clock_timestamp() + make_interval(secs => (p_lease_ms::double precision / 1000.0));

  insert into public.music_annotation_drafts as e (
    scope, account_hash, account_name, slot_kind, slot_id, lease_expires_at, draft_payload, version, created_at, updated_at
  )
  values (
    p_scope, p_account_hash, nullif(left(coalesce(p_account_name, ''), 80), ''), 'generation', p_slot_id, v_expires, null, 1, clock_timestamp(), clock_timestamp()
  )
  on conflict (scope, account_hash) do update
    set account_name = coalesce(nullif(left(coalesce(p_account_name, ''), 80), ''), e.account_name),
        slot_kind = 'generation',
        slot_id = p_slot_id,
        lease_expires_at = v_expires,
        draft_payload = null,
        version = e.version + 1,
        updated_at = clock_timestamp(),
        source_blob_path = null,
        source_blob_etag = null,
        migrated_at = null
    where (e.slot_kind = 'generation' and e.lease_expires_at <= clock_timestamp())
       or (p_allow_replace_draft_id is not null and e.slot_kind = 'draft' and e.slot_id = p_allow_replace_draft_id)
  returning version into v_version;

  if found then
    return jsonb_build_object(
      'claimed', true,
      'version', v_version,
      'slot_id', p_slot_id
    );
  end if;

  select * into v_existing
  from public.music_annotation_drafts
  where scope = p_scope
    and account_hash = p_account_hash;

  return jsonb_build_object(
    'claimed', false,
    'existing_kind', v_existing.slot_kind,
    'existing_slot_id', v_existing.slot_id,
    'existing_lease_expires_at', v_existing.lease_expires_at,
    'existing_draft_payload', v_existing.draft_payload
  );
end;
$$;

create or replace function public.save_music_annotation_draft(
  p_scope text,
  p_account_hash text,
  p_slot_id uuid,
  p_expected_version bigint,
  p_draft_payload jsonb
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_version bigint;
begin
  update public.music_annotation_drafts
  set slot_kind = 'draft',
      lease_expires_at = null,
      draft_payload = p_draft_payload,
      version = version + 1,
      updated_at = clock_timestamp()
  where scope = p_scope
    and account_hash = p_account_hash
    and slot_kind = 'generation'
    and slot_id = p_slot_id
    and version = p_expected_version
  returning version into v_version;

  if not found then
    return jsonb_build_object('saved', false);
  end if;

  return jsonb_build_object('saved', true, 'version', v_version);
end;
$$;

create or replace function public.release_music_annotation_slot(
  p_scope text,
  p_account_hash text,
  p_slot_id uuid,
  p_expected_version bigint
) returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_deleted integer;
begin
  delete from public.music_annotation_drafts
  where scope = p_scope
    and account_hash = p_account_hash
    and slot_kind = 'generation'
    and slot_id = p_slot_id
    and version = p_expected_version;

  get diagnostics v_deleted = row_count;
  return v_deleted > 0;
end;
$$;

create or replace function public.clear_music_annotation_draft(
  p_scope text,
  p_account_hash text,
  p_draft_id uuid
) returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_deleted integer;
begin
  delete from public.music_annotation_drafts
  where scope = p_scope
    and account_hash = p_account_hash
    and slot_kind = 'draft'
    and slot_id = p_draft_id;

  get diagnostics v_deleted = row_count;
  return v_deleted > 0;
end;
$$;

revoke execute on function
  public.cas_music_studio_policy(text, bigint, text, text[], text, boolean),
  public.cas_music_admin_gemini_keys(text, text, bigint, text, jsonb, integer),
  public.claim_music_annotation_slot(text, text, text, uuid, integer, uuid),
  public.save_music_annotation_draft(text, text, uuid, bigint, jsonb),
  public.release_music_annotation_slot(text, text, uuid, bigint),
  public.clear_music_annotation_draft(text, text, uuid)
  from public, anon, authenticated;

grant execute on function
  public.cas_music_studio_policy(text, bigint, text, text[], text, boolean),
  public.cas_music_admin_gemini_keys(text, text, bigint, text, jsonb, integer),
  public.claim_music_annotation_slot(text, text, text, uuid, integer, uuid),
  public.save_music_annotation_draft(text, text, uuid, bigint, jsonb),
  public.release_music_annotation_slot(text, text, uuid, bigint),
  public.clear_music_annotation_draft(text, text, uuid)
  to service_role;
