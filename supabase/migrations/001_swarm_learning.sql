-- ACES Music: Neon-Orchestrated Swarm & Self-Improving Learning Schema
-- Run in Supabase SQL Editor or via Supabase migrations.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS annotation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text,
  track_name text NOT NULL,
  audio_duration_sec integer NOT NULL DEFAULT 0,
  source_url text,
  user_guidance text,
  swarm_mode text NOT NULL DEFAULT 'balanced',
  acoustic_fingerprint jsonb,
  specialist_outputs jsonb,
  initial_ai_output text NOT NULL,
  initial_lint_report jsonb,
  segment_confidence jsonb,
  playbook_version integer NOT NULL DEFAULT 1,
  models_used jsonb,
  token_usage jsonb,
  estimated_cost_usd numeric(10,6) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'draft'
);

CREATE TABLE IF NOT EXISTS annotation_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid REFERENCES annotation_runs(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text,
  revision_type text NOT NULL,
  field_id text,
  segment_index integer,
  instruction text,
  before_text text,
  after_text text,
  field_diffs jsonb,
  accepted boolean NOT NULL DEFAULT true,
  estimated_cost_usd numeric(10,6) NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS final_annotations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid UNIQUE REFERENCES annotation_runs(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finalized_by text,
  track_name text NOT NULL,
  audio_duration_sec integer NOT NULL DEFAULT 0,
  final_output text NOT NULL,
  parsed_sections jsonb NOT NULL,
  parsed_global jsonb NOT NULL,
  genre_tags text[] NOT NULL DEFAULT '{}',
  instrument_tags text[] NOT NULL DEFAULT '{}',
  is_vocal boolean NOT NULL DEFAULT true,
  is_gold boolean NOT NULL DEFAULT false,
  is_eval_holdout boolean NOT NULL DEFAULT false,
  structured_diff jsonb,
  edit_distance_ratio numeric(6,4) NOT NULL DEFAULT 0,
  analyzed_by_optimizer boolean NOT NULL DEFAULT false,
  embedding vector(768)
);

CREATE TABLE IF NOT EXISTS swarm_playbooks (
  version serial PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'candidate',
  parent_version integer,
  learned_rules jsonb NOT NULL DEFAULT '[]'::jsonb,
  cliche_blocklist text[] NOT NULL DEFAULT '{}',
  instrument_confusions jsonb NOT NULL DEFAULT '[]'::jsonb,
  role_routing jsonb NOT NULL DEFAULT '{}'::jsonb,
  eval_metrics jsonb,
  diagnosis_summary text,
  approved_by text,
  approved_at timestamptz
);

CREATE TABLE IF NOT EXISTS song_research_cache (
  cache_key text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  report jsonb NOT NULL
);

CREATE TABLE IF NOT EXISTS optimization_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  triggered_by text,
  diffs_analyzed integer NOT NULL DEFAULT 0,
  candidate_version integer REFERENCES swarm_playbooks(version),
  eval_delta jsonb,
  status text NOT NULL,
  summary text
);

CREATE INDEX IF NOT EXISTS idx_annotation_runs_created ON annotation_runs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_revisions_run_id ON annotation_revisions (run_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_final_gold_holdout ON final_annotations (is_gold, is_eval_holdout, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_final_unanalyzed ON final_annotations (analyzed_by_optimizer) WHERE analyzed_by_optimizer = false;
CREATE INDEX IF NOT EXISTS idx_final_embedding_hnsw ON final_annotations USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS idx_playbooks_status ON swarm_playbooks (status, version DESC);

ALTER TABLE annotation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE annotation_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE final_annotations ENABLE ROW LEVEL SECURITY;
ALTER TABLE swarm_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE song_research_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE optimization_jobs ENABLE ROW LEVEL SECURITY;

-- Vector similarity search for non-holdout Gold exemplars.
CREATE OR REPLACE FUNCTION match_gold_annotations(
  query_embedding vector(768),
  match_count int DEFAULT 3,
  filter_vocal boolean DEFAULT NULL
)
RETURNS TABLE (
  id uuid,
  track_name text,
  genre_tags text[],
  instrument_tags text[],
  is_vocal boolean,
  parsed_sections jsonb,
  parsed_global jsonb,
  similarity float
)
LANGUAGE sql STABLE
AS $$
  SELECT
    fa.id,
    fa.track_name,
    fa.genre_tags,
    fa.instrument_tags,
    fa.is_vocal,
    fa.parsed_sections,
    fa.parsed_global,
    1 - (fa.embedding <=> query_embedding) AS similarity
  FROM final_annotations fa
  WHERE fa.is_gold = true
    AND fa.is_eval_holdout = false
    AND fa.embedding IS NOT NULL
    AND (filter_vocal IS NULL OR fa.is_vocal = filter_vocal)
  ORDER BY fa.embedding <=> query_embedding
  LIMIT GREATEST(1, LEAST(match_count, 10));
$$;

-- Seed baseline playbook v1 if table is empty.
INSERT INTO swarm_playbooks (
  version,
  status,
  learned_rules,
  cliche_blocklist,
  instrument_confusions,
  role_routing,
  diagnosis_summary,
  approved_by,
  approved_at
)
SELECT
  1,
  'active',
  '[{"id":"r1","rule":"Keep each section narrative standalone; explain how concrete playing or arrangement details create the perceived mood.","utilityScore":1}]'::jsonb,
  ARRAY[]::text[],
  '[]'::jsonb,
  '{"structure":"gemini-4-hydrogen","instruments":"gemini-4-hydrogen","global":"gemini-3.5-flash-lite","research":"gemini-3.5-flash-lite","orchestrator":"gemini-4-neon","critic":"gemini-4-hydrogen"}'::jsonb,
  'Baseline Pure-Gemini Swarm Playbook',
  'system',
  now()
WHERE NOT EXISTS (SELECT 1 FROM swarm_playbooks);

-- Ensure serial sequence advances past the seeded version so future candidates start at v2.
SELECT setval(
  pg_get_serial_sequence('swarm_playbooks', 'version'),
  COALESCE((SELECT MAX(version) FROM swarm_playbooks), 1),
  true
);
