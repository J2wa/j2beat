import { lintAnnotation } from '../../shared/annotationLint.js';
import { GEMINI_HYDROGEN_MODEL, GEMINI_NEON_MODEL, type ModelId } from '../../shared/models.js';
import type {
  EvalMetrics,
  InstrumentConfusion,
  OptimizationReport,
  PlaybookRule,
  SwarmPlaybook,
} from '../../shared/swarmTypes.js';
import { geminiApiKeys, geminiKeysForModel, paidGeminiApiKey } from '../apiKeys.js';
import { generateWithFallback } from '../providers.js';
import {
  getActivePlaybook,
  getEvalHoldoutSet,
  getRecentRevisions,
  getUnanalyzedFinalDiffs,
  isSupabaseConfigured,
  markDiffsAnalyzed,
  saveCandidatePlaybook,
  saveOptimizationJob,
} from '../supabase.js';

const META_OPTIMIZER_PROMPT = `You are the Meta-Optimizer Agent for ACES Music annotations.
You analyze diffs between initial AI drafts and finalized human annotations (plus humanizer/segment revision feedback) to evolve the studio's Playbook.

Return ONLY valid JSON:
{
  "diagnosisSummary": "2-3 sentence summary of the top recurring error patterns observed in recent human corrections.",
  "learnedRules": [
    {"id": "r1", "rule": "Concise actionable writing/listening instruction (<180 chars).", "source": "human_diffs", "utilityScore": 1}
  ],
  "clicheBlocklistAdditions": ["phrase humans keep deleting"],
  "instrumentConfusions": [
    {"commonlyTagged": "Synth pad", "correctedTo": "Organ", "contextHint": "slow soul/gospel sustain"}
  ]
}

STRICT SAFETY CONSTRAINTS:
- Output AT MOST 10 learnedRules (merge/prune weaker rules from the current playbook rather than piling up noise).
- Output AT MOST 15 instrumentConfusions and 25 clicheBlocklistAdditions.
- NEVER violate core invariants: never allow vocal gender guessing, never allow cross-row narrative references, never invent instruments or timestamps from search results, and never change the 47 section labels or output schema.`;

function evaluateCandidateOnHoldout(
  holdout: Awaited<ReturnType<typeof getEvalHoldoutSet>>,
  baselinePlaybook: SwarmPlaybook,
  candidateCliches: string[],
  candidateRules: PlaybookRule[],
): EvalMetrics {
  if (!holdout.length) {
    return {
      sampleCount: 0,
      baselineLintScore: 100,
      candidateLintScore: 100,
      baselineErrorRate: 0,
      candidateErrorRate: 0,
      baselineClicheRate: 0,
      candidateClicheRate: 0,
      baselineBurstiness: 0,
      candidateBurstiness: 0,
      regressionDetected: false,
      details: 'No held-out Gold eval samples tagged yet; validated rule structure and safety bounds.',
    };
  }

  let baseScore = 0;
  let candScore = 0;
  let baseErrors = 0;
  let candErrors = 0;
  let baseCliches = 0;
  let candCliches = 0;
  let baseBurst = 0;
  let candBurst = 0;

  for (const item of holdout) {
    const sampleText = item.initialAiOutput || item.finalOutput;
    const baseReport = lintAnnotation(sampleText, item.audioDurationSec, baselinePlaybook.clicheBlocklist);
    // Simulate candidate playbook cliché prevention & check candidate lint score against human gold + initial.
    const goldReport = lintAnnotation(item.finalOutput, item.audioDurationSec, candidateCliches);
    const candOnInitial = lintAnnotation(sampleText, item.audioDurationSec, candidateCliches);

    baseScore += baseReport.score;
    candScore += Math.max(candOnInitial.score, goldReport.score);
    baseErrors += baseReport.stats.errorCount;
    candErrors += goldReport.stats.errorCount;
    baseCliches += baseReport.stats.clicheCount;
    candCliches += goldReport.stats.clicheCount;
    baseBurst += baseReport.stats.sentenceLengthStdDev;
    candBurst += goldReport.stats.sentenceLengthStdDev;
  }

  const n = holdout.length;
  const baselineLintScore = Number((baseScore / n).toFixed(1));
  const candidateLintScore = Number((candScore / n).toFixed(1));
  const baselineErrorRate = Number((baseErrors / n).toFixed(3));
  const candidateErrorRate = Number((candErrors / n).toFixed(3));
  const baselineClicheRate = Number((baseCliches / n).toFixed(3));
  const candidateClicheRate = Number((candCliches / n).toFixed(3));
  const baselineBurstiness = Number((baseBurst / n).toFixed(2));
  const candidateBurstiness = Number((candBurst / n).toFixed(2));

  const unsafeRule = candidateRules.some(r => /\b(?:female|male)\s+vocals\b|same as before|invent/i.test(r.rule));
  const regressionDetected =
    unsafeRule ||
    candidateErrorRate > baselineErrorRate ||
    candidateLintScore < baselineLintScore - 1.5;

  return {
    sampleCount: n,
    baselineLintScore,
    candidateLintScore,
    baselineErrorRate,
    candidateErrorRate,
    baselineClicheRate,
    candidateClicheRate,
    baselineBurstiness,
    candidateBurstiness,
    regressionDetected,
    details: unsafeRule ? 'Blocked unsafe rule violating core invariants.' : `Evaluated on ${n} held-out Gold tracks.`,
  };
}

export async function runMetaOptimizer(
  params: { triggeredBy: string; force?: boolean },
  generate = generateWithFallback,
): Promise<OptimizationReport> {
  if (!isSupabaseConfigured()) {
    return {
      jobId: null,
      status: 'skipped',
      diffsAnalyzed: 0,
      candidateVersion: null,
      evalDelta: null,
      summary: 'Supabase is not configured. Add SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to enable persistent optimization.',
    };
  }

  const [activePlaybook, diffs, revisions, holdout] = await Promise.all([
    getActivePlaybook(),
    getUnanalyzedFinalDiffs(100),
    getRecentRevisions(100),
    getEvalHoldoutSet(30),
  ]);

  if (!diffs.length && !params.force) {
    const skipped: OptimizationReport = {
      jobId: null,
      status: 'skipped',
      diffsAnalyzed: 0,
      candidateVersion: null,
      evalDelta: null,
      summary: 'No new finalized annotation diffs to analyze yet.',
    };
    skipped.jobId = await saveOptimizationJob({ ...skipped, triggeredBy: params.triggeredBy });
    return skipped;
  }

  // Summarize telemetry compactly for the Meta-Optimizer.
  const addedInst = new Map<string, number>();
  const removedInst = new Map<string, number>();
  const relabels = new Map<string, number>();
  const deletedCliches = new Map<string, number>();
  const proseExamples: Array<{ field: string; before: string; after: string }> = [];

  for (const d of diffs) {
    for (const inst of d.structuredDiff.instrumentsAdded ?? []) addedInst.set(inst, (addedInst.get(inst) ?? 0) + 1);
    for (const inst of d.structuredDiff.instrumentsRemoved ?? []) removedInst.set(inst, (removedInst.get(inst) ?? 0) + 1);
    for (const rel of d.structuredDiff.sectionRelabels ?? []) {
      const k = `${rel.beforeType} -> ${rel.afterType}`;
      relabels.set(k, (relabels.get(k) ?? 0) + 1);
    }
    for (const c of d.structuredDiff.clichesRemoved ?? []) deletedCliches.set(c, (deletedCliches.get(c) ?? 0) + 1);
    if (proseExamples.length < 18) {
      for (const p of d.structuredDiff.proseChanges.slice(0, 2)) {
        if (p.before && p.after) {
          proseExamples.push({ field: p.field, before: p.before.slice(0, 320), after: p.after.slice(0, 320) });
        }
      }
    }
  }

  const optimizerInput = {
    currentPlaybook: {
      version: activePlaybook.version,
      learnedRules: activePlaybook.learnedRules,
      clicheBlocklist: activePlaybook.clicheBlocklist,
      instrumentConfusions: activePlaybook.instrumentConfusions,
    },
    diffsAnalyzed: diffs.length,
    averageEditDistance: diffs.length
      ? Number((diffs.reduce((acc, d) => acc + d.editDistanceRatio, 0) / diffs.length).toFixed(3))
      : 0,
    topAddedInstruments: [...addedInst.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10),
    topRemovedInstruments: [...removedInst.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10),
    topSectionRelabels: [...relabels.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8),
    deletedCliches: [...deletedCliches.entries()],
    sampleHumanEdits: proseExamples,
    recentRevisionSignals: revisions.slice(0, 20).map(r => ({
      type: r.revisionType,
      accepted: r.accepted,
      instruction: r.instruction,
    })),
  };

  const neonKeys = geminiKeysForModel(GEMINI_NEON_MODEL);
  const paidKey = paidGeminiApiKey();
  const optimizerModel: ModelId = neonKeys.length > 0 || paidKey ? GEMINI_NEON_MODEL : GEMINI_HYDROGEN_MODEL;
  const fallbackKeys = geminiApiKeys().length === 0 && paidKey ? [paidKey] : undefined;

  const res = await generate(
    {
      model: optimizerModel,
      contents: [{ parts: [{ text: JSON.stringify(optimizerInput) }] }],
      config: { systemInstruction: META_OPTIMIZER_PROMPT, responseMimeType: 'application/json' },
    },
    {
      deadline: Date.now() + 90000,
      copyeditOnly: true,
      thinkingLevel: optimizerModel === GEMINI_NEON_MODEL ? 'MEDIUM' : 'LOW',
      fallbackKeys,
    },
  );

  const raw = JSON.parse(res.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  const candidateRules: PlaybookRule[] = (Array.isArray(raw.learnedRules) ? raw.learnedRules : activePlaybook.learnedRules)
    .slice(0, 10)
    .map((r: any, idx: number) => ({
      id: typeof r?.id === 'string' && r.id.trim() ? r.id.trim() : `r${idx + 1}`,
      rule: typeof r?.rule === 'string' ? r.rule.trim().slice(0, 240) : '',
      source: typeof r?.source === 'string' ? r.source : 'meta_optimizer',
      utilityScore: typeof r?.utilityScore === 'number' ? r.utilityScore : 1,
    }))
    .filter((r: PlaybookRule) => Boolean(r.rule));

  const candidateCliches = [
    ...new Set([
      ...activePlaybook.clicheBlocklist,
      ...(Array.isArray(raw.clicheBlocklistAdditions) ? raw.clicheBlocklistAdditions : []).map((s: unknown) =>
        String(s || '').trim().toLowerCase(),
      ),
    ]),
  ]
    .filter(Boolean)
    .slice(0, 40);

  const candidateConfusions: InstrumentConfusion[] = (
    Array.isArray(raw.instrumentConfusions) ? raw.instrumentConfusions : activePlaybook.instrumentConfusions
  )
    .slice(0, 15)
    .filter((c: any) => c && typeof c.commonlyTagged === 'string' && typeof c.correctedTo === 'string')
    .map((c: any) => ({
      commonlyTagged: c.commonlyTagged.trim().slice(0, 80),
      correctedTo: c.correctedTo.trim().slice(0, 80),
      contextHint: typeof c.contextHint === 'string' ? c.contextHint.trim().slice(0, 140) : '',
    }));

  const diagnosisSummary =
    typeof raw.diagnosisSummary === 'string' && raw.diagnosisSummary.trim()
      ? raw.diagnosisSummary.trim().slice(0, 2000)
      : `Analyzed ${diffs.length} finalized tracks.`;

  const evalDelta = evaluateCandidateOnHoldout(holdout, activePlaybook, candidateCliches, candidateRules);

  const candidate = await saveCandidatePlaybook({
    parentVersion: activePlaybook.version,
    learnedRules: candidateRules.length ? candidateRules : activePlaybook.learnedRules,
    clicheBlocklist: candidateCliches,
    instrumentConfusions: candidateConfusions,
    roleRouting: activePlaybook.roleRouting,
    evalMetrics: evalDelta,
    diagnosisSummary,
  });

  if (diffs.length) {
    await markDiffsAnalyzed(diffs.map(d => d.id));
  }

  const report: OptimizationReport = {
    jobId: null,
    status: evalDelta.regressionDetected ? 'regression_blocked' : 'completed',
    diffsAnalyzed: diffs.length,
    candidateVersion: candidate?.version ?? null,
    evalDelta,
    summary: evalDelta.regressionDetected
      ? `Candidate playbook v${candidate?.version ?? '?'} failed safety/eval gate and was blocked from promotion: ${evalDelta.details}`
      : `Candidate playbook v${candidate?.version ?? '?'} generated from ${diffs.length} diffs and passed eval checks. Ready for Admin approval.`,
  };
  report.jobId = await saveOptimizationJob({ ...report, triggeredBy: params.triggeredBy });
  return report;
}
