import assert from 'node:assert/strict';
import {
  GEMINI_FLASH_LITE_MODEL,
  GEMINI_HYDROGEN_MODEL,
  GEMINI_NEON_MODEL,
  normalizeSwarmMode,
} from '../shared/models.ts';
import { parseAnnotation } from '../shared/annotationParser.ts';
import { splitResearch } from '../shared/research.ts';
import type { AcousticFingerprint } from '../shared/swarmTypes.ts';
import { geminiKeyContext } from '../server/apiKeys.ts';
import { runSwarmAnnotation } from '../server/swarm/pipeline.ts';
import { applyStructuredPatches } from '../server/swarm/patchCritic.ts';
import { refineSingleSegment } from '../server/swarm/refineSegment.ts';
import { setSupabaseClientForTests } from '../server/supabase.ts';

const SAMPLE_FINGERPRINT: AcousticFingerprint = {
  durationSec: 90,
  rmsDb: [-24, -18, -12, -14],
  energyDrops: [60],
  energyRises: [20, 45],
  noveltyPeaks: [20, 45, 60],
  stereo: {
    channels: 2,
    correlation: 0.62,
    midSideRatio: 0.48,
    balanceDb: 0.1,
    widthLabel: 'balanced',
  },
  spectrum: {
    sub: 0.15,
    bass: 0.25,
    mid: 0.42,
    high: 0.18,
    brightnessLabel: 'balanced',
  },
  fidelity: {
    clippingRatio: 0,
    noiseFloorDb: -56,
    dynamicRangeDb: 13.5,
  },
  ending: {
    type: 'fade-out',
    fadeStartSec: 84,
  },
  estimatedBpm: {
    bpm: 118,
    confidence: 'high',
  },
};

const savedEnv = {
  GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  GEMINI_PAID_API_KEY: process.env.GEMINI_PAID_API_KEY,
};

try {
  setSupabaseClientForTests(null);
  process.env.GEMINI_API_KEY = 'test-free-key';
  process.env.GEMINI_PAID_API_KEY = 'test-paid-neon-key';

  // 0. Swarm mode normalization (including backward-compatible aliases)
  assert.equal(normalizeSwarmMode('a1'), 'a1');
  assert.equal(normalizeSwarmMode('a2'), 'a2');
  assert.equal(normalizeSwarmMode('b1'), 'b1');
  assert.equal(normalizeSwarmMode('legacy'), 'legacy');
  assert.equal(normalizeSwarmMode('balanced'), 'a1');
  assert.equal(normalizeSwarmMode('budget'), 'a2');
  assert.equal(normalizeSwarmMode('unknown'), undefined);

  const mockResearch = async () => ({
    status: 'grounded' as const,
    message: 'Verified match found.',
    summary: 'Song title: Test Track; Performing Artists: Test Artist.',
    sources: [{ id: 1, title: 'Source', url: 'https://example.test/song' }],
    queries: ['Test Track Test Artist'],
  });

  // 1. A1 Mode (Parallel Hydrogen): 2x Hydrogen + Flash-Lite cached parallel listeners -> Hydrogen orchestrator,
  //    skipping audio_patch_critic cleanly when lint score >= 96 and no low-confidence segments.
  const recordedCalls: Array<{ model: string; sys: string; hasAudioFiles: boolean; hasCacheHint: boolean }> = [];
  const sharedAudioFileRefs = new Set<unknown>();

  const repairMatrix = (request: any) => {
    const {fields} = JSON.parse(request.contents[0].parts[0].text);
    return {text: JSON.stringify(Object.fromEntries(fields.map((key: string) =>
      [key, {description: 'Soft, steady movement.', tags: ['Soft', 'Steady']}])))};
  };
  const a1Generate = async (request: any, opts: any = {}) => {
    const sys = String(request?.config?.systemInstruction ?? '');
    if (sys.startsWith('Complete only the listed Global Matrix fields')) return repairMatrix(request);
    const model = String(request?.model ?? '');
    recordedCalls.push({
      model,
      sys: sys.slice(0, 48),
      hasAudioFiles: Boolean(opts?.audioFiles),
      hasCacheHint: Boolean(opts?.cacheSharedSystem),
    });
    if (opts?.audioFiles) sharedAudioFileRefs.add(opts.audioFiles);

    if (sys.includes('Structure & Timing Listener')) {
      return {
        modelUsed: model || GEMINI_HYDROGEN_MODEL,
        usage: { inputTokens: 4000, cachedInputTokens: 2000, outputTokens: 250 },
        text: JSON.stringify({
          overview: 'Tight indie synth-pop arrangement shifting cleanly into an outro.',
          sections: [
            { start: 0, end: 20, label: 'intro', observations: 'Clean synthesizer chords open at a moderate pulse.', confidence: 'high' },
            { start: 20, end: 60, label: 'verse', observations: 'Lead vocals and drum kit enter over pulsing bass.', confidence: 'high' },
            { start: 60, end: 90, label: 'outro', observations: 'Full chorus energy eases back into sustained chords and fades out cleanly.', confidence: 'high' },
          ],
          endingDescription: 'Clean fade-out over the final six seconds.',
          uncertainties: [],
        }),
      };
    }

    if (sys.includes('Instruments, Vocals & Melody Listener')) {
      return {
        modelUsed: model || GEMINI_HYDROGEN_MODEL,
        usage: { inputTokens: 4200, cachedInputTokens: 2500, outputTokens: 280 },
        text: JSON.stringify({
          intervals: [
            { start: 0, end: 20, instruments: ['Synthesizer'], roles: 'Warm analog chords hold the harmony.', playingTechniques: 'Sustained block voicings', vocals: '', melody: 'Synthesizer plays a slow two-bar motif.', vibe: ['Warm'], uncertainties: '', confidence: 'high' },
            { start: 20, end: 60, instruments: ['Synthesizer', 'Drum kit', 'Lead vocals'], roles: 'Kick and snare lock in under relaxed vocals.', playingTechniques: 'Pocketed groove', vocals: 'Centered intimate lead singing.', melody: '', vibe: ['Groovy'], uncertainties: '', confidence: 'high' },
            { start: 60, end: 90, instruments: ['Synthesizer', 'Drum kit', 'Lead vocals', 'Backing vocals'], roles: 'Layered harmonies expand the stereo chorus feel.', playingTechniques: 'Multi-tracked vocal sustains', vocals: 'Stacked harmonies support the lead phrasing.', melody: '', vibe: ['Uplifting'], uncertainties: '', confidence: 'high' },
          ],
        }),
      };
    }

    if (sys.includes('Global Mix, Harmony & Lyrics Listener')) {
      return {
        modelUsed: model || GEMINI_FLASH_LITE_MODEL,
        usage: { inputTokens: 3500, cachedInputTokens: 0, outputTokens: 220 },
        text: JSON.stringify({
          overview: 'Balanced mid-tempo synth-pop production.',
          isInstrumental: false,
          genreEraScene: { tags: ['Synth-pop', 'Modern'], notes: 'Modern crisp synth-pop arrangement.' },
          tempoRhythmGroove: { tags: ['Mid-tempo', 'Steady'], notes: 'Steady mid-tempo 118 BPM pulse driven by pocketed kick and snare.' },
          harmonyChordsKey: { tags: ['Major', 'Four-chord cycle'], notes: 'Simple major four-chord cycle.' },
          instrumentation: { tags: ['Synthesizer', 'Drum kit', 'Lead vocals', 'Backing vocals'], notes: 'Synthesizer foundation with tight drum kit, centered lead vocals, and layered backing vocals.' },
          playingStyle: { tags: ['Block chords', 'Crisp backbeat'], notes: 'Restrained block chords and crisp backbeat.' },
          wowFactor: { tags: ['Chorus harmonies', 'Closing lift'], notes: 'Layered chorus harmonies provide a closing lift.' },
          emotionVibeSetting: { tags: ['Reflective', 'Calm'], notes: 'Warm synth pads support calm reflective introspection.' },
          mix: { tags: ['Balanced stereo', 'Centered vocals'], notes: 'Centered vocals and balanced stereo synth spread.' },
          fidelity: { tags: ['Clean', 'Healthy headroom'], notes: 'Clean low noise floor with healthy dynamic headroom.' },
          vocal: { tags: ['Intimate', 'Soft harmonies'], notes: 'Intimate relaxed lead delivery joined by soft backing harmonies.' },
          lyricalEvocation: 'The lyrics are introspective as the singer thinks back on a missed goodbye.',
          lyricalTags: ['Introspective', 'Missed goodbye'],
          songClues: 'fading light',
          uncertainties: [],
        }),
      };
    }

    if (sys.includes('Music Annotation Orchestrator')) {
      return {
        modelUsed: model || GEMINI_HYDROGEN_MODEL,
        usage: { inputTokens: 1800, cachedInputTokens: 0, outputTokens: 700 },
        text: JSON.stringify({
          sections: [
            {
              startTime: '0:00',
              type: 'intro',
              description: 'Warm synthesizer block chords open gently over soft studio air.',
              instruments: 'Synthesizer',
              vibe: 'Warm',
              melody: 'Synthesizer outlines a gentle ascending motif.',
            },
            {
              startTime: '0:20',
              type: 'verse',
              description: 'Pocketed drum kit grooves anchor centered lead vocals as synthesizer textures swell underneath.',
              instruments: 'Synthesizer, Drum kit, Lead vocals',
              vibe: 'Groovy',
              melody: '',
            },
            {
              startTime: '1:00',
              type: 'outro',
              description: 'Stacked backing vocals widen around the lead voice before the drum kit drops out and synthesizer chords fade cleanly.',
              instruments: 'Synthesizer, Drum kit, Lead vocals, Backing vocals',
              vibe: 'Uplifting',
              melody: '',
            },
          ],
          segmentConfidence: [
            { startTime: '0:00', level: 'high' },
            { startTime: '0:20', level: 'high' },
            { startTime: '1:00', level: 'high' },
          ],
          global: {
            genreEraSceneTags: ['Synth-pop', 'Modern'],
            genreEraScene: 'Modern synth-pop with clean, layered synth production.',
            tempoRhythmGrooveTags: 'Mid-tempo, Steady',
            tempoRhythmGroove: 'A steady mid-tempo 118 BPM pulse is grounded by crisp kick and snare hits.',
            vocalTags: 'Intimate, Layered',
            vocal: 'Intimate lead singing stays close to the center. Layered backing harmonies fill out the sides of the mix.',
          },
        }),
      };
    }

    throw new Error(`Unexpected prompt in a1Generate: ${sys.slice(0, 80)}`);
  };

  const a1Result = await geminiKeyContext.run('test-paid-neon-key', () =>
    runSwarmAnnotation(
      {
        audio: { data: Buffer.from('fake-audio').toString('base64'), type: 'audio/mpeg' },
        duration: 90,
        swarmMode: 'a1',
        songHint: 'test-track.mp3',
        fingerprint: SAMPLE_FINGERPRINT,
      },
      { generate: a1Generate as any, research: mockResearch as any },
    ),
  );

  assert.equal(sharedAudioFileRefs.size, 1, 'All specialists must share a single GeminiAudioFiles instance');
  assert.equal(a1Result.swarmMeta.swarmMode, 'a1');
  assert.equal(a1Result.swarmMeta.orchestratorModel, GEMINI_HYDROGEN_MODEL, 'A1 orchestrator uses Hydrogen (never Neon)');
  assert.equal(splitResearch(a1Result.text).audioQaIncomplete, false, 'Clean lint skip marks audioQaIncomplete=false');
  assert.ok(!a1Result.swarmMeta.calls.some(c => c.agent === 'audio_patch_critic'), 'High lint score skips critic');
  assert.ok(recordedCalls.filter(c => c.hasCacheHint).length >= 2, 'Parallel Hydrogen listeners pass shared cache hint');

  const listenerModels = a1Result.swarmMeta.calls.filter(c => c.agent.endsWith('_listener'));
  assert.equal(listenerModels.length, 3);
  assert.ok(listenerModels.some(c => c.agent === 'structure_listener' && c.model === GEMINI_HYDROGEN_MODEL));
  assert.ok(listenerModels.some(c => c.agent === 'instruments_listener' && c.model === GEMINI_HYDROGEN_MODEL));
  assert.ok(listenerModels.some(c => c.agent === 'global_listener' && c.model === GEMINI_FLASH_LITE_MODEL));

  // 2. A2 Mode (Hydrogen listeners + Flash-Lite writer) + lint-gated critic trigger + targeted Flash-Lite humanizer
  let humanizerPayloadFields: Array<{ id: string; label: string; text: string }> = [];
  const a2Generate = async (request: any, opts: any = {}) => {
    const sys = String(request?.config?.systemInstruction ?? '');
    if (sys.startsWith('Complete only the listed Global Matrix fields')) return repairMatrix(request);
    const model = String(request?.model ?? '');

    if (sys.includes('Structure & Timing Listener') || sys.includes('Instruments, Vocals & Melody Listener') || sys.includes('Global Mix, Harmony & Lyrics Listener')) {
      return a1Generate(request, opts);
    }
    if (sys.includes('Music Annotation Orchestrator')) {
      assert.equal(model, GEMINI_FLASH_LITE_MODEL, 'A2 orchestrator must use Flash-Lite');
      return {
        modelUsed: GEMINI_FLASH_LITE_MODEL,
        usage: { inputTokens: 1600, cachedInputTokens: 0, outputTokens: 600 },
        text: JSON.stringify({
          sections: [
            {
              startTime: '0:00',
              type: 'intro',
              description: 'Warm synthesizer block chords weave a sonic tapestry (gently) over soft studio air.',
              instruments: 'Synthesizer',
              vibe: 'Warm',
              melody: '',
            },
            {
              startTime: '0:20',
              type: 'verse',
              description: 'Drum kit grooves anchor centered lead vocals over steady synthesizer chords.',
              instruments: 'Synthesizer, Drum kit, Lead vocals',
              vibe: 'Groovy',
              melody: '',
            },
            {
              startTime: '1:00',
              type: 'outro',
              description: 'Backing vocals support the lead voice before the drum kit drops away and synthesizer chords fade cleanly.',
              instruments: 'Synthesizer, Drum kit, Lead vocals, Backing vocals',
              vibe: 'Uplifting',
              melody: '',
            },
          ],
          segmentConfidence: [
            { startTime: '0:00', level: 'high' },
            { startTime: '0:20', level: 'high' },
            { startTime: '1:00', level: 'high' },
          ],
          global: {
            genreEraSceneTags: 'Synth-pop',
            genreEraScene: 'Clean modern synth-pop production.',
            tempoRhythmGrooveTags: 'Mid-tempo',
            tempoRhythmGroove: 'Mid-tempo 118 BPM pulse grounded by crisp kick and snare hits.',
            vocalTags: 'Intimate',
            vocal: 'Intimate lead singing stays centered while wide backing harmonies surround it.',
          },
        }),
      };
    }
    if (sys.includes('Audio Patch Critic')) {
      return {
        modelUsed: model || GEMINI_HYDROGEN_MODEL,
        usage: { inputTokens: 4500, cachedInputTokens: 2000, outputTokens: 180 },
        text: JSON.stringify({
          patches: [
            {
              op: 'shift_boundary',
              segmentIndex: 1,
              newStartTime: '0:22',
              reason: 'Drum kit enters two seconds later at 0:22.',
            },
          ],
        }),
      };
    }
    if (sys.includes('edit music annotations for clear, natural, objective English')) {
      assert.equal(model, GEMINI_FLASH_LITE_MODEL, 'Targeted conditional humanizer must use Flash-Lite');
      const payload = JSON.parse(String(request.contents[0].parts[0].text));
      humanizerPayloadFields = payload.fields;
      return {
        modelUsed: GEMINI_FLASH_LITE_MODEL,
        usage: { inputTokens: 600, cachedInputTokens: 0, outputTokens: 80 },
        text: JSON.stringify({
          edits: [
            {
              id: payload.fields[0].id,
              text: 'Warm synthesizer block chords hold sustained voicings gently over soft studio air.',
            },
          ],
        }),
      };
    }
    throw new Error(`Unexpected prompt in a2Generate: ${sys.slice(0, 80)}`);
  };

  const a2Result = await runSwarmAnnotation(
    {
      audio: { data: Buffer.from('fake-audio').toString('base64'), type: 'audio/mpeg' },
      duration: 90,
      swarmMode: 'a2',
      songHint: 'test-track.mp3',
      fingerprint: SAMPLE_FINGERPRINT,
    },
    { generate: a2Generate as any, research: mockResearch as any },
  );

  assert.equal(a2Result.swarmMeta.swarmMode, 'a2');
  assert.equal(a2Result.swarmMeta.orchestratorModel, GEMINI_FLASH_LITE_MODEL);
  assert.equal(a2Result.swarmMeta.patchesApplied.length, 1);
  assert.equal(a2Result.swarmMeta.patchesApplied[0].op, 'shift_boundary');
  assert.ok(a2Result.swarmMeta.calls.some(c => c.agent === 'audio_patch_critic'), 'Lint warning (<96 score) triggers critic');
  assert.equal(a2Result.swarmMeta.humanizedAutomatically, true);
  assert.equal(humanizerPayloadFields.length, 1, 'Conditional humanizer sends only lint-flagged fields');
  assert.equal(humanizerPayloadFields[0].label, 'Section 1: Narrative Description');
  const humCall = a2Result.swarmMeta.calls.find(c => c.agent === 'conditional_humanizer');
  assert.ok(humCall);
  assert.equal(humCall.model, GEMINI_FLASH_LITE_MODEL);
  assert.equal(humCall.usage.inputTokens, 600);
  assert.ok(humCall.costUsd > 0 && humCall.costUsd < 0.006, 'Humanizer records real Flash-Lite cost instead of fixed $0.006');
  const parsedA2 = parseAnnotation(a2Result.text);
  assert.equal(parsedA2.sections[1].startTime, '0:22');
  assert.ok(!parsedA2.sections[0].description.includes('sonic tapestry'));

  // 3. B1 Mode (Neon Listener Only): 1x Neon combined listener -> Hydrogen orchestrator,
  //    falling back to Hydrogen listener when Neon key is unavailable.
  const b1SeenModels: Array<{ agent: string; model: string }> = [];
  const b1Generate = async (request: any) => {
    const sys = String(request?.config?.systemInstruction ?? '');
    if (sys.startsWith('Complete only the listed Global Matrix fields')) return repairMatrix(request);
    const model = String(request?.model ?? '');
    if (sys.includes('combining structure, per-section instrumentation')) {
      b1SeenModels.push({ agent: 'combined_listener', model });
      return {
        modelUsed: model,
        usage: { inputTokens: 3500, cachedInputTokens: 0, outputTokens: 450 },
        text: JSON.stringify({
          overview: 'Compact acoustic piano overview.',
          isInstrumental: true,
          endingDescription: 'Sustained chord decays to silence.',
          sections: [
            { start: 0, end: 30, label: 'intro', observations: 'Piano chords enter softly.', instruments: ['Piano'], roles: 'Piano chords set harmony', confidence: 'high' },
            { start: 30, end: 60, label: 'outro', observations: 'Single piano chord decays cleanly.', instruments: ['Piano'], roles: 'Piano chord fades', confidence: 'high' },
          ],
          global: {
            tempoRhythmGroove: { tags: ['Slow'], notes: 'Slow gentle pulse.' },
          },
          lyricalEvocation: 'Instrumental.',
        }),
      };
    }
    if (sys.includes('Music Annotation Orchestrator')) {
      b1SeenModels.push({ agent: 'orchestrator', model });
      return {
        modelUsed: model,
        usage: { inputTokens: 1200, cachedInputTokens: 0, outputTokens: 500 },
        text: JSON.stringify({
          sections: [
            { startTime: '0:00', type: 'intro', description: 'Warm piano chords begin slowly.', instruments: 'Piano', vibe: 'Calm', melody: '' },
            { startTime: '0:30', type: 'outro', description: 'A final piano voicing rings and fades to silence.', instruments: 'Piano', vibe: 'Peaceful', melody: '' },
          ],
          segmentConfidence: [
            { startTime: '0:00', level: 'high' },
            { startTime: '0:30', level: 'high' },
          ],
          global: {
            tempoRhythmGrooveTags: 'Slow',
            tempoRhythmGroove: 'Slow unhurried harmonic pulse led by acoustic piano.',
          },
        }),
      };
    }
    return {
      modelUsed: GEMINI_HYDROGEN_MODEL,
      usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 50 },
      text: JSON.stringify({ patches: [] }),
    };
  };

  const b1Result = await geminiKeyContext.run('test-paid-neon-key', () =>
    runSwarmAnnotation(
      {
        audio: { data: Buffer.from('fake-audio').toString('base64'), type: 'audio/mpeg' },
        duration: 60,
        swarmMode: 'b1',
      },
      { generate: b1Generate as any, research: mockResearch as any },
    ),
  );
  assert.equal(b1Result.swarmMeta.swarmMode, 'b1');
  assert.equal(b1Result.swarmMeta.calls.filter(c => c.agent.includes('listener')).length, 1);
  assert.equal(b1Result.swarmMeta.calls[0].agent, 'neon_combined_listener');
  assert.equal(b1SeenModels[0].model, GEMINI_NEON_MODEL, 'B1 listener uses Neon when key is configured');
  assert.equal(b1SeenModels[1].model, GEMINI_HYDROGEN_MODEL, 'B1 writer stays on Hydrogen');
  assert.equal(b1Result.swarmMeta.orchestratorModel, GEMINI_HYDROGEN_MODEL);

  delete process.env.GEMINI_PAID_API_KEY;
  b1SeenModels.length = 0;
  const b1Fallback = await geminiKeyContext.run(undefined, () =>
    runSwarmAnnotation(
      {
        audio: { data: Buffer.from('fake-audio').toString('base64'), type: 'audio/mpeg' },
        duration: 60,
        swarmMode: 'b1',
      },
      { generate: b1Generate as any, research: mockResearch as any },
    ),
  );
  assert.equal(b1Fallback.swarmMeta.calls[0].agent, 'combined_listener');
  assert.equal(b1SeenModels[0].model, GEMINI_HYDROGEN_MODEL, 'B1 listener falls back to Hydrogen without Neon key');
  assert.equal(b1Fallback.swarmMeta.orchestratorModel, GEMINI_HYDROGEN_MODEL);
  process.env.GEMINI_PAID_API_KEY = 'test-paid-neon-key';

  // 4. Direct applyStructuredPatches check: splits >60s segment, clamps segment 0, updates global & uncertainty
  const patched = applyStructuredPatches(
    [
      { startTime: '0:00', type: 'intro', description: 'Sparse synth opens.', instruments: 'Synthesizer', vibe: 'Calm', melody: '', isUnsure: false },
      { startTime: '0:20', type: 'verse', description: 'Long verse spanning 70 seconds with steady drums.', instruments: 'Drum kit', vibe: 'Steady', melody: '', isUnsure: false },
    ],
    { tempoRhythmGroove: 'Old tempo' },
    [
      { startTime: '0:00', level: 'high' },
      { startTime: '0:20', level: 'medium' },
    ],
    90,
    [
      { op: 'shift_boundary', segmentIndex: 0, newStartTime: '0:05', reason: 'Should be ignored because segment 0 must stay at 0:00' },
      { op: 'split_section', segmentIndex: 1, splitAtTime: '0:55', secondLabel: 'chorus', firstDescription: 'First half holds groove.', secondDescription: 'Chorus lifts cleanly before ending.', reason: 'Split >60s segment' },
      { op: 'update_global', key: 'tempoRhythmGroove', value: 'Mid-tempo 120 BPM groove.', reason: 'Clarified pulse' },
      { op: 'flag_uncertainty', segmentIndex: 2, level: 'low', reason: 'Dense layer balance' },
    ],
  );
  assert.equal(patched.sections[0].startTime, '0:00', 'Segment 0 must never shift away from 0:00');
  assert.equal(patched.sections.length, 3);
  assert.equal(patched.sections[2].startTime, '0:55');
  assert.equal(patched.sections[2].type, 'chorus');
  assert.equal(patched.globalMetadata.tempoRhythmGroove, 'Mid-tempo 120 BPM groove.');
  assert.equal(patched.segmentConfidence[2].level, 'low');

  // 5. Surgical single-segment refinement isolates changes, preserves neighbors/footer, and honors non-Neon requestedModel
  let capturedRefineModel = '';
  const refined = await refineSingleSegment(
    {
      fullAnnotation: a1Result.text,
      segmentIndex: 1,
      totalDuration: 90,
      audioClip: {
        data: Buffer.from('wav-clip').toString('base64'),
        type: 'audio/wav',
        clipStartSec: 17,
        clipEndSec: 65,
      },
      feedback: 'Swap Synthesizer for Acoustic guitar at 0:23.',
      requestedModel: GEMINI_FLASH_LITE_MODEL,
    },
    (async (req: any) => {
      capturedRefineModel = String(req?.model ?? '');
      return {
        modelUsed: req.model,
        usage: { inputTokens: 800, cachedInputTokens: 0, outputTokens: 120 },
        text: JSON.stringify({
          startTime: '0:23',
          type: 'verse',
          description: 'Crisp acoustic guitar strumming pairs with tight drum kit hits under centered lead vocals.',
          instruments: 'Acoustic guitar, Drum kit, Lead vocals',
          vibe: 'Warm, Steady',
          melody: '',
        }),
      };
    }) as any,
  );

  assert.equal(capturedRefineModel, GEMINI_FLASH_LITE_MODEL, 'refineSingleSegment honors non-Neon requestedModel even when GEMINI_PAID_API_KEY is set');
  const parsedA1 = parseAnnotation(a1Result.text);
  const afterSurgical = parseAnnotation(refined.text);
  assert.equal(afterSurgical.sections[0].description, parsedA1.sections[0].description, 'Neighbor 0 must stay untouched');
  assert.equal(afterSurgical.sections[2].description, parsedA1.sections[2].description, 'Neighbor 2 must stay untouched');
  assert.equal(afterSurgical.sections[1].startTime, '0:23');
  assert.equal(afterSurgical.sections[1].instruments, 'Acoustic guitar, Drum kit, Lead vocals');
  assert.ok(refined.text.includes('Test Artist'), 'Research citation footer must stay intact');

  // 6. Orchestrator nested-object recovery, specialist fallback, and empty update_global rejection
  const { synthesizeWithOrchestrator } = await import('../server/swarm/orchestrator.ts');
  const orchRecovered = await synthesizeWithOrchestrator(
    {
      bundle: {
        structure: {
          overview: 'Compact acoustic duo.',
          sections: [{ start: 0, end: 30, label: 'outro', observations: 'Guitar fades cleanly.', confidence: 'high' }],
          endingDescription: 'Clean fade.',
          uncertainties: [],
        },
        instruments: [
          { start: 0, end: 30, instruments: ['Acoustic guitar'], roles: 'Strums chords', playingTechniques: 'Strumming', vocals: '', melody: '', vibe: ['Warm'], uncertainties: '', confidence: 'high' },
        ],
        global: {
          overview: 'Compact acoustic duo.',
          isInstrumental: true,
          genreEraScene: { tags: ['Acoustic folk', 'Indie'], notes: 'Warm acoustic folk arrangement with indie sensibility.' },
          tempoRhythmGroove: { tags: ['Slow', 'Steady'], notes: 'Slow steady strumming pulse.' },
          harmonyChordsKey: { tags: ['Major', 'Diatonic'], notes: 'Simple major diatonic chords.' },
          instrumentation: { tags: ['Acoustic guitar', 'Solo'], notes: 'Solo acoustic guitar carries the piece.' },
          playingStyle: { tags: ['Strumming', 'Gentle'], notes: 'Gentle open strumming throughout.' },
          wowFactor: { tags: ['Clean fade', 'Minimalist'], notes: 'Minimalist arrangement ends with a clean fade.' },
          emotionVibeSetting: { tags: ['Warm', 'Reflective'], notes: 'Warm reflective acoustic mood.' },
          mix: { tags: ['Natural room', 'Centered'], notes: 'Centered guitar with natural room ambience.' },
          fidelity: { tags: ['Clean', 'Low noise'], notes: 'Clean capture with low noise.' },
          vocal: { tags: [], notes: 'N/A' },
          lyricalEvocation: 'N/A',
          lyricalTags: [],
          songClues: '',
          uncertainties: [],
        },
        calls: [],
        modelsUsed: {},
      },
      duration: 30,
      research: { status: 'unavailable', message: 'Unavailable', summary: '', sources: [], queries: [] },
      retrievedPromptBlock: '',
      swarmMode: 'a2',
      deadline: Date.now() + 20000,
    },
    (async () => ({
      modelUsed: GEMINI_FLASH_LITE_MODEL,
      usage: { inputTokens: 200, cachedInputTokens: 0, outputTokens: 150 },
      text: JSON.stringify({
        sections: [{ startTime: '0:00', type: 'outro', description: 'Acoustic guitar strums gently and fades cleanly.', instruments: 'Acoustic guitar', vibe: 'Warm', melody: '' }],
        global: {
          genreEraScene: { notes: 'Acoustic folk indie arrangement with warm guitar chords.', tags: ['Acoustic folk', 'Indie'] },
          tempoRhythmGrooveTags: ['Slow', 'Steady'],
          tempoRhythmGroove: 'Slow steady strumming drives the rhythm.',
        },
      }),
    })) as any,
  );
  assert.equal(orchRecovered.globalMetadata.genreEraScene, 'Acoustic folk indie arrangement with warm guitar chords.');
  assert.equal(orchRecovered.globalMetadata.genreEraSceneTags, 'Acoustic folk, Indie');
  assert.equal(orchRecovered.globalMetadata.playingStyle, 'Gentle open strumming throughout.');
  assert.equal(orchRecovered.globalMetadata.playingStyleTags, 'Strumming, Gentle');

  const emptyGlobalPatch = applyStructuredPatches(
    [{ startTime: '0:00', type: 'outro', description: 'Guitar fades.', instruments: 'Acoustic guitar', vibe: 'Warm', melody: '', isUnsure: false }],
    { playingStyle: 'Gentle strumming.', playingStyleTags: 'Strumming' },
    [{ startTime: '0:00', level: 'high' }],
    30,
    [
      { op: 'update_global', key: 'playingStyle', value: '   ', reason: 'Should not clear description' },
      { op: 'update_global', key: 'playingStyleTags', value: '', reason: 'Tag clearing remains allowed' },
    ],
  );
  assert.equal(emptyGlobalPatch.globalMetadata.playingStyle, 'Gentle strumming.');
  assert.equal(emptyGlobalPatch.globalMetadata.playingStyleTags, '');

  console.log('Passed A1/A2/B1 routing, context cache hint, lint-gated critic, targeted humanizer, surgical segment refine, and Global Matrix fallback checks.');
} finally {
  setSupabaseClientForTests(undefined);
  if (savedEnv.GEMINI_API_KEY === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = savedEnv.GEMINI_API_KEY;
  if (savedEnv.GEMINI_PAID_API_KEY === undefined) delete process.env.GEMINI_PAID_API_KEY;
  else process.env.GEMINI_PAID_API_KEY = savedEnv.GEMINI_PAID_API_KEY;
}
