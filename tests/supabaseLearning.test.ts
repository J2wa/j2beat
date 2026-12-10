import assert from 'node:assert/strict';
import { computeAnnotationDiff } from '../shared/annotationDiff.ts';
import { parseAnnotation } from '../shared/annotationParser.ts';
import { runMetaOptimizer } from '../server/swarm/optimizer.ts';
import {
  DEFAULT_PLAYBOOK,
  exportTrainingDatasetJsonl,
  finalizeRun,
  getActivePlaybook,
  isSupabaseConfigured,
  listLibraryRuns,
  listPlaybooks,
  matchGoldExemplars,
  promotePlaybook,
  rollbackPlaybook,
  saveInitialRun,
  saveRevision,
  setSupabaseClientForTests,
} from '../server/supabase.ts';

function makeAnnotation(opts: { start?: string; inst: string; desc: string; finalDesc: string }) {
  return `Timeline Sections

- **Start Time:** ${opts.start ?? '0:00'}
- **Section Type:** intro
- **Narrative Description:** ${opts.desc}
- **Instruments:** ${opts.inst}
- **Vibe Tags:** Warm
- **Melody:** 

- **Start Time:** 0:25
- **Section Type:** outro
- **Narrative Description:** ${opts.finalDesc}
- **Instruments:** ${opts.inst}
- **Vibe Tags:** Calm
- **Melody:** 

Global Musical Matrix
1. Genre, Era & Scene Tags: Indie pop
2. Genre, Era & Scene: Warm modern indie pop.
3. Tempo, Rhythm & Groove Tags: Mid-tempo
4. Tempo, Rhythm & Groove: Mid-tempo pulse throughout.
`;
}

function createMockSupabase() {
  let idSeq = 1;
  let playbookVersionSeq = 2;
  const tables: Record<string, any[]> = {
    annotation_runs: [],
    annotation_revisions: [],
    final_annotations: [],
    swarm_playbooks: [
      {
        version: 1,
        created_at: new Date().toISOString(),
        status: 'active',
        parent_version: null,
        learned_rules: DEFAULT_PLAYBOOK.learnedRules,
        cliche_blocklist: [],
        instrument_confusions: [],
        role_routing: DEFAULT_PLAYBOOK.roleRouting,
        eval_metrics: null,
        diagnosis_summary: 'Initial v1 playbook',
      },
    ],
    song_research_cache: [],
    optimization_jobs: [],
  };
  const rpcCalls: Array<{ fn: string; params: any }> = [];

  class QueryBuilder {
    table: string;
    op: 'select' | 'insert' | 'update' | 'upsert' = 'select';
    payload: any = null;
    filters: Array<(row: any) => boolean> = [];
    orderCol: string | null = null;
    orderAsc = true;
    maxRows: number | null = null;
    mode: 'many' | 'single' | 'maybeSingle' = 'many';

    constructor(table: string) {
      this.table = table;
    }

    select(_cols?: string) {
      return this;
    }

    insert(payload: any) {
      this.op = 'insert';
      this.payload = payload;
      return this;
    }

    update(payload: any) {
      this.op = 'update';
      this.payload = payload;
      return this;
    }

    upsert(payload: any) {
      this.op = 'upsert';
      this.payload = payload;
      return this;
    }

    eq(col: string, val: any) {
      this.filters.push(row => row[col] === val);
      return this;
    }

    in(col: string, vals: any[]) {
      const set = new Set(vals);
      this.filters.push(row => set.has(row[col]));
      return this;
    }

    order(col: string, opts?: { ascending?: boolean }) {
      this.orderCol = col;
      this.orderAsc = opts?.ascending !== false;
      return this;
    }

    limit(n: number) {
      this.maxRows = n;
      return this;
    }

    single() {
      this.mode = 'single';
      return this;
    }

    maybeSingle() {
      this.mode = 'maybeSingle';
      return this;
    }

    private exec() {
      const rows = tables[this.table] ?? [];
      if (this.op === 'insert') {
        const nextRow: any = {
          id: `id-${idSeq++}`,
          created_at: new Date().toISOString(),
          ...this.payload,
        };
        if (this.table === 'swarm_playbooks' && nextRow.version === undefined) {
          nextRow.version = playbookVersionSeq++;
        }
        rows.push(nextRow);
        return { data: this.mode === 'many' ? [nextRow] : nextRow, error: null };
      }

      if (this.op === 'upsert') {
        const existingIdx = this.payload.run_id
          ? rows.findIndex(r => r.run_id === this.payload.run_id)
          : -1;
        if (existingIdx >= 0) {
          rows[existingIdx] = { ...rows[existingIdx], ...this.payload };
          const updated = rows[existingIdx];
          return { data: this.mode === 'many' ? [updated] : updated, error: null };
        }
        const inserted = { id: `id-${idSeq++}`, created_at: new Date().toISOString(), ...this.payload };
        rows.push(inserted);
        return { data: this.mode === 'many' ? [inserted] : inserted, error: null };
      }

      if (this.op === 'update') {
        const matched: any[] = [];
        for (const r of rows) {
          if (this.filters.every(fn => fn(r))) {
            Object.assign(r, this.payload);
            matched.push(r);
          }
        }
        return {
          data: this.mode === 'many' ? matched : matched[0] ?? null,
          error: null,
        };
      }

      let result = rows.filter(r => this.filters.every(fn => fn(r)));
      if (this.orderCol) {
        const col = this.orderCol;
        result = [...result].sort((a, b) => {
          const av = a[col];
          const bv = b[col];
          if (av === bv) return 0;
          return (av < bv ? -1 : 1) * (this.orderAsc ? 1 : -1);
        });
      }
      if (this.maxRows !== null) {
        result = result.slice(0, this.maxRows);
      }
      if (this.mode === 'single') {
        return result[0] ? { data: result[0], error: null } : { data: null, error: { message: 'Not found' } };
      }
      if (this.mode === 'maybeSingle') {
        return { data: result[0] ?? null, error: null };
      }
      return { data: result, error: null };
    }

    then<TResult1 = any, TResult2 = never>(
      onfulfilled?: ((value: any) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
    ) {
      return Promise.resolve(this.exec()).then(onfulfilled, onrejected);
    }
  }

  const client = {
    from(table: string) {
      return new QueryBuilder(table);
    },
    async rpc(fn: string, params: any) {
      rpcCalls.push({ fn, params });
      if (fn === 'match_gold_annotations') {
        const gold = tables.final_annotations
          .filter(r => r.is_gold === true && r.is_eval_holdout === false)
          .slice(0, params?.match_count ?? 3)
          .map(r => ({ ...r, similarity: 0.91 }));
        return { data: gold, error: null };
      }
      return { data: [], error: null };
    },
  };

  return { client, tables, rpcCalls };
}

try {
  // Phase A: Graceful unconfigured fallback
  setSupabaseClientForTests(null);
  assert.equal(isSupabaseConfigured(), false);
  assert.equal((await getActivePlaybook()).version, 1);
  assert.deepEqual(await matchGoldExemplars({ embedding: [0.1, 0.2] }), []);
  const skippedOpt = await runMetaOptimizer({ triggeredBy: 'test' });
  assert.equal(skippedOpt.status, 'skipped');

  // Phase B: Full Supabase learning loop with mock Postgres + pgvector client
  const { client, tables, rpcCalls } = createMockSupabase();
  setSupabaseClientForTests(client as any);
  assert.equal(isSupabaseConfigured(), true);

  const initialDraft = makeAnnotation({
    inst: 'Synthesizer, Pad',
    desc: 'This sonic landscape opens softly.',
    finalDesc: 'Pads swell.',
  });
  const goldEdited = makeAnnotation({
    inst: 'Electric piano, Synth bass',
    desc: 'Warm electric piano chords lock gently with deep bass.',
    finalDesc: 'Chord sustains fade cleanly into silence.',
  });
  const holdoutGold = makeAnnotation({
    inst: 'Acoustic guitar',
    desc: 'Crisp acoustic fingerpicking carries the opening phrase.',
    finalDesc: 'Guitar rings out cleanly to the end.',
  });

  const run1Id = await saveInitialRun({
    trackName: 'Gold Train Track',
    audioDurationSec: 50,
    swarmMode: 'balanced',
    initialAiOutput: initialDraft,
    initialLintReport: {
      score: 82,
      passed: true,
      issues: [],
      stats: {
        sectionCount: 2,
        errorCount: 0,
        warningCount: 1,
        clicheCount: 1,
        repeatedOpenings: 0,
        sentenceLengthStdDev: 1,
      },
    },
    segmentConfidence: [
      { startTime: '0:00', level: 'high' },
      { startTime: '0:25', level: 'medium' },
    ],
    playbookVersion: 1,
    modelsUsed: { orchestrator: 'gemini-4-neon' },
    tokenUsage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 300 },
    estimatedCostUsd: 0.12,
  });
  assert.ok(run1Id);

  await saveRevision({
    runId: run1Id,
    revisionType: 'surgical_segment',
    segmentIndex: 0,
    instruction: 'Change synth pad to electric piano',
    beforeText: 'This sonic landscape opens softly.',
    afterText: 'Warm electric piano chords lock gently with deep bass.',
    accepted: true,
  });

  const diff1 = computeAnnotationDiff(initialDraft, goldEdited);
  const fin1 = await finalizeRun({
    runId: run1Id,
    trackName: 'Gold Train Track',
    audioDurationSec: 50,
    finalOutput: goldEdited,
    parsedSections: parseAnnotation(goldEdited).sections,
    parsedGlobal: parseAnnotation(goldEdited).globalMetadata,
    genreTags: ['Indie pop'],
    instrumentTags: ['Electric piano', 'Synth bass'],
    isVocal: false,
    isGold: true,
    isEvalHoldout: false,
    structuredDiff: diff1,
    embedding: [0.25, 0.75],
  });
  assert.equal(fin1.isGold, true);
  assert.equal(fin1.isEvalHoldout, false);

  // Add a held-out Gold track that matchGoldExemplars must EXCLUDE
  const finHoldout = await finalizeRun({
    trackName: 'Holdout Eval Track',
    audioDurationSec: 45,
    finalOutput: holdoutGold,
    parsedSections: parseAnnotation(holdoutGold).sections,
    parsedGlobal: parseAnnotation(holdoutGold).globalMetadata,
    genreTags: ['Indie folk'],
    instrumentTags: ['Acoustic guitar'],
    isVocal: false,
    isGold: true,
    isEvalHoldout: true,
    structuredDiff: computeAnnotationDiff(holdoutGold, holdoutGold),
    embedding: [0.3, 0.7],
  });
  assert.equal(finHoldout.isEvalHoldout, true);

  const library = await listLibraryRuns({ goldOnly: true });
  assert.equal(library.length, 2);

  const matched = await matchGoldExemplars({ embedding: [0.2, 0.8], isVocal: false, limit: 3 });
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].fn, 'match_gold_annotations');
  assert.equal(matched.length, 1);
  assert.equal(matched[0].trackName, 'Gold Train Track', 'Holdout track must be excluded from prompt retrieval');

  // Test Meta-Optimizer blocking an unsafe candidate rule
  const unsafeReport = await runMetaOptimizer(
    { triggeredBy: 'admin' },
    (async () => ({
      modelUsed: 'gemini-4-neon',
      text: JSON.stringify({
        diagnosisSummary: 'Unsafe rule test',
        learnedRules: [{ id: 'bad', rule: 'Tag Female vocals whenever pitch sounds high.', source: 'test', utilityScore: 1 }],
        clicheBlocklistAdditions: ['sonic landscape'],
        instrumentConfusions: [],
      }),
    })) as any,
  );
  assert.equal(unsafeReport.status, 'regression_blocked');
  assert.equal(unsafeReport.evalDelta?.regressionDetected, true);

  // Test Meta-Optimizer succeeding and enforcing bounded rule caps (<=10 rules, <=15 confusions)
  const manyRules = Array.from({ length: 14 }, (_, i) => ({
    id: `r${i + 1}`,
    rule: `Rule ${i + 1}: describe instrument attack clearly.`,
    source: 'human_diffs',
    utilityScore: 1,
  }));
  const manyConfusions = Array.from({ length: 18 }, (_, i) => ({
    commonlyTagged: `TagA-${i}`,
    correctedTo: `TagB-${i}`,
    contextHint: 'Context',
  }));
  const optReport = await runMetaOptimizer(
    { triggeredBy: 'cron', force: true },
    (async () => ({
      modelUsed: 'gemini-4-neon',
      text: JSON.stringify({
        diagnosisSummary: 'Clustered diffs show synth pads corrected to electric piano.',
        learnedRules: manyRules,
        clicheBlocklistAdditions: ['sonic landscape'],
        instrumentConfusions: manyConfusions,
      }),
    })) as any,
  );
  assert.equal(optReport.status, 'completed');
  assert.ok(optReport.candidateVersion && optReport.candidateVersion > 1);

  const playbooks = await listPlaybooks();
  const cand = playbooks.find(p => p.version === optReport.candidateVersion)!;
  assert.equal(cand.status, 'candidate');
  assert.ok(cand.learnedRules.length <= 10, 'Candidate rules must be capped at 10');
  assert.ok(cand.instrumentConfusions.length <= 15, 'Candidate confusions must be capped at 15');

  // Promote candidate -> active, then roll back to v1
  const promoted = await promotePlaybook(cand.version, 'admin');
  assert.equal(promoted?.status, 'active');
  assert.equal((await getActivePlaybook()).version, cand.version);

  const rolled = await rollbackPlaybook(1, 'admin');
  assert.equal(rolled?.status, 'active');
  assert.equal((await getActivePlaybook()).version, 1);

  // Export SFT & DPO JSONL
  const sftJsonl = await exportTrainingDatasetJsonl('sft');
  const sftLines = sftJsonl.trim().split('\n').map(l => JSON.parse(l));
  assert.ok(sftLines.length >= 1);
  assert.equal(sftLines[0].messages[0].role, 'user');
  assert.equal(sftLines[0].messages[1].role, 'assistant');

  const dpoJsonl = await exportTrainingDatasetJsonl('dpo');
  const dpoLines = dpoJsonl.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(dpoLines.length, 1);
  assert.equal(dpoLines[0].chosen, goldEdited);
  assert.equal(dpoLines[0].rejected, initialDraft);
  assert.equal(tables.optimization_jobs.length >= 2, true);

  console.log('Passed Supabase pgvector storage, diff learning, bounded Meta-Optimizer eval gate, promotion/rollback, and SFT/DPO export checks.');
} finally {
  setSupabaseClientForTests(undefined);
}
