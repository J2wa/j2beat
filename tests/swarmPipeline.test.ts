import assert from 'node:assert/strict';
import { GEMINI_FLASH_LITE_MODEL, GEMINI_HYDROGEN_MODEL, GEMINI_NEON_MODEL } from '../shared/models.ts';
import { parseAnnotation } from '../shared/annotationParser.ts';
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

  // 1. Balanced Mode: 3 parallel listeners + shared AudioFiles + Neon orchestrator + Hydrogen Patch Critic
  const recordedCalls: Array<{ model: string; sys: string; hasAudioFiles: boolean; inline: boolean }> = [];
  const sharedAudioFileRefs = new Set<unknown>();

  const mockGenerate = async (request: any, opts: any = {}) => {
    const sys = String(request?.config?.systemInstruction ?? '');
    const model = String(request?.model ?? '');
    const parts = request?.contents?.[0]?.parts ?? [];
    const inline = parts.some((p: any) => Boolean(p?.inlineData));
    recordedCalls.push({ model, sys: sys.slice(0, 48), hasAudioFiles: Boolean(opts?.audioFiles), inline });
    if (opts?.audioFiles) sharedAudioFileRefs.add(opts.audioFiles);

    if (sys.includes('Structure & Timing Listener')) {
      return {
        modelUsed: model || GEMINI_HYDROGEN_MODEL,
        usage: { inputTokens: 4000, cachedInputTokens: 0, outputTokens: 250 },
        text: JSON.stringify({
          overview: 'Tight indie synth-pop arrangement shifting cleanly into an outro.',
          sections: [
            { start: 0, end: 20, label: 'intro', observations: 'Clean synthesizer chords open at a moderate pulse.', confidence: 'high' },
            { start: 20, end: 60, label: 'verse', observations: 'Lead vocals and brushed snare enter over pulsing bass.', confidence: 'medium' },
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
        usage: { inputTokens: 4200, cachedInputTokens: 1000, outputTokens: 280 },
        text: JSON.stringify({
          intervals: [
            { start: 0, end: 20, instruments: ['Synthesizer'], roles: 'Warm analog chords hold the harmony.', playingTechniques: 'Sustained block voicings', vocals: '', melody: 'Synthesizer plays a slow two-bar motif.', vibe: ['Warm'], uncertainties: '', confidence: 'high' },
            { start: 20, end: 60, instruments: ['Synthesizer', 'Drum kit', 'Lead vocals'], roles: 'Kick and snare lock in under relaxed vocals.', playingTechniques: 'Pocketed groove', vocals: 'Centered intimate lead singing.', melody: '', vibe: ['Groovy'], uncertainties: '', confidence: 'medium' },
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
          genreEraScene: { tags: ['Synth-pop'], notes: 'Modern crisp synth arrangement.' },
          tempoRhythmGroove: { tags: ['Mid-tempo'], notes: 'Steady 118 BPM pulse driven by pocketed kick and snare.' },
          harmonyChordsKey: { tags: ['Major'], notes: 'Simple four-chord cycle.' },
          instrumentation: { tags: ['Synthesizer', 'Drum kit', 'Lead vocals'], notes: 'Synth foundation with tight drums and centered voice.' },
          playingStyle: { tags: ['Tight pocket'], notes: 'Restrained block chords and crisp backbeat.' },
          wowFactor: { tags: [], notes: 'Layered chorus harmonies lift the closing section.' },
          emotionVibeSetting: { tags: ['Reflective'], notes: 'Warm synth pads support calm introspection.' },
          mix: { tags: ['Balanced stereo'], notes: 'Centered vocals and balanced stereo synth spread.' },
          fidelity: { tags: ['Clean'], notes: 'Low noise floor with healthy dynamic headroom.' },
          vocal: { tags: ['Intimate'], notes: 'Relaxed lead delivery joined by soft backing harmonies.' },
          lyricalEvocation: 'Reflective themes.',
          lyricalTags: ['Introspective'],
          songClues: 'fading light',
          uncertainties: [],
        }),
      };
    }

    if (sys.includes('Neon Music Annotation Orchestrator')) {
      return {
        modelUsed: model || GEMINI_NEON_MODEL,
        usage: { inputTokens: 1800, cachedInputTokens: 0, outputTokens: 700 },
        text: JSON.stringify({
          sections: [
            {
              startTime: '0:00',
              type: 'intro',
              description: 'Warm synthesizer block chords open with a rising two-bar motif over soft studio air.',
              instruments: 'Synthesizer',
              vibe: 'Warm',
              melody: 'Synthesizer outlines a gentle two-bar ascending motif.',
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
              description: 'Stacked backing vocals widen around the lead voice before the drums drop away and the track fades out.',
              instruments: 'Synthesizer, Drum kit, Lead vocals, Backing vocals',
              vibe: 'Uplifting',
              melody: '',
            },
          ],
          segmentConfidence: [
            { startTime: '0:00', level: 'high' },
            { startTime: '0:20', level: 'medium', reason: 'Transition boundary near 0:20' },
            { startTime: '1:00', level: 'high' },
          ],
          global: {
            genreEraSceneTags: 'Synth-pop',
            genreEraScene: 'Clean modern synth-pop production.',
            tempoRhythmGrooveTags: 'Mid-tempo, Steady',
            tempoRhythmGroove: 'Mid-tempo 118 BPM pulse grounded by crisp kick and snare hits.',
            vocalTags: 'Intimate, Layered',
            vocal: 'Centered lead singing supported by wide backing harmonies.',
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

    throw new Error(`Unexpected prompt in mockGenerate: ${sys.slice(0, 80)}`);
  };

  const mockResearch = async () => ({
    status: 'grounded' as const,
    message: 'Verified match found.',
    summary: 'Song title: Test Track; Performing Artists: Test Artist.',
    sources: [{ id: 1, title: 'Source', url: 'https://example.test/song' }],
    queries: ['Test Track Test Artist'],
  });

  const balancedResult = await geminiKeyContext.run('test-paid-neon-key', () =>
    runSwarmAnnotation(
      {
        audio: { data: Buffer.from('fake-audio').toString('base64'), type: 'audio/mpeg' },
        duration: 90,
        swarmMode: 'balanced',
        songHint: 'test-track.mp3',
        fingerprint: SAMPLE_FINGERPRINT,
      },
      { generate: mockGenerate as any, research: mockResearch as any },
    ),
  );

  assert.equal(sharedAudioFileRefs.size, 1, 'All specialists and critic must share a single GeminiAudioFiles instance');
  assert.equal(balancedResult.swarmMeta.swarmMode, 'balanced');
  assert.equal(balancedResult.swarmMeta.orchestratorModel, GEMINI_NEON_MODEL);
  assert.equal(balancedResult.swarmMeta.patchesApplied.length, 1);
  assert.equal(balancedResult.swarmMeta.patchesApplied[0].op, 'shift_boundary');
  assert.ok(balancedResult.swarmMeta.totalTokens.inputTokens > 15000);
  assert.ok(balancedResult.swarmMeta.estimatedCostUsd > 0);
  const parsedBalanced = parseAnnotation(balancedResult.text);
  assert.equal(parsedBalanced.sections[1].startTime, '0:22', 'Audio Patch Critic boundary shift must apply');

  // Verify models used for the 3 listeners
  const listenerModels = balancedResult.swarmMeta.calls.filter(c => c.agent.endsWith('_listener'));
  assert.equal(listenerModels.length, 3);
  assert.ok(listenerModels.some(c => c.agent === 'structure_listener' && c.model === GEMINI_HYDROGEN_MODEL));
  assert.ok(listenerModels.some(c => c.agent === 'instruments_listener' && c.model === GEMINI_HYDROGEN_MODEL));
  assert.ok(listenerModels.some(c => c.agent === 'global_listener' && c.model === GEMINI_FLASH_LITE_MODEL));

  // 2. Fallback when paid Neon key context is unset -> Orchestrator gracefully uses gemini-4-hydrogen
  delete process.env.GEMINI_PAID_API_KEY;
  const fallbackResult = await geminiKeyContext.run(undefined, () =>
    runSwarmAnnotation(
      {
        audio: { data: Buffer.from('fake-audio').toString('base64'), type: 'audio/mpeg' },
        duration: 90,
        swarmMode: 'balanced',
        songHint: 'test-track.mp3',
        fingerprint: SAMPLE_FINGERPRINT,
      },
      { generate: mockGenerate as any, research: mockResearch as any },
    ),
  );
  assert.equal(fallbackResult.swarmMeta.orchestratorModel, GEMINI_HYDROGEN_MODEL);

  // 3. Budget Mode: 1 combined listener + Orchestrator
  const budgetCalls: string[] = [];
  const budgetGenerate = async (request: any, opts: any = {}) => {
    const sys = String(request?.config?.systemInstruction ?? '');
    budgetCalls.push(String(request?.model ?? ''));
    if (sys.includes('combining structure, per-section instrumentation')) {
      return {
        modelUsed: GEMINI_HYDROGEN_MODEL,
        usage: { inputTokens: 3500, cachedInputTokens: 0, outputTokens: 450 },
        text: JSON.stringify({
          overview: 'Budget compact overview.',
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
    if (sys.includes('Neon Music Annotation Orchestrator')) {
      return {
        modelUsed: GEMINI_HYDROGEN_MODEL,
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

  const budgetResult = await runSwarmAnnotation(
    {
      audio: { data: Buffer.from('fake-audio').toString('base64'), type: 'audio/mpeg' },
      duration: 60,
      swarmMode: 'budget',
    },
    { generate: budgetGenerate as any, research: mockResearch as any },
  );
  assert.equal(budgetResult.swarmMeta.swarmMode, 'budget');
  assert.equal(budgetResult.swarmMeta.calls.filter(c => c.agent.includes('listener')).length, 1);
  assert.equal(budgetResult.swarmMeta.calls[0].agent, 'combined_listener');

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

  // 5. Surgical single-segment refinement isolates changes to target row & leaves neighbors/footer untouched
  const refined = await refineSingleSegment(
    {
      fullAnnotation: balancedResult.text,
      segmentIndex: 1,
      totalDuration: 90,
      audioClip: {
        data: Buffer.from('wav-clip').toString('base64'),
        type: 'audio/wav',
        clipStartSec: 17,
        clipEndSec: 65,
      },
      feedback: 'Swap Synthesizer for Acoustic guitar at 0:23.',
      requestedModel: GEMINI_HYDROGEN_MODEL,
    },
    (async () => ({
      modelUsed: GEMINI_HYDROGEN_MODEL,
      usage: { inputTokens: 800, cachedInputTokens: 0, outputTokens: 120 },
      text: JSON.stringify({
        startTime: '0:23',
        type: 'verse',
        description: 'Crisp acoustic guitar strumming pairs with tight drum kit hits under centered lead vocals.',
        instruments: 'Acoustic guitar, Drum kit, Lead vocals',
        vibe: 'Warm, Steady',
        melody: '',
      }),
    })) as any,
  );

  const afterSurgical = parseAnnotation(refined.text);
  assert.equal(afterSurgical.sections[0].description, parsedBalanced.sections[0].description, 'Neighbor 0 must stay untouched');
  assert.equal(afterSurgical.sections[2].description, parsedBalanced.sections[2].description, 'Neighbor 2 must stay untouched');
  assert.equal(afterSurgical.sections[1].startTime, '0:23');
  assert.equal(afterSurgical.sections[1].instruments, 'Acoustic guitar, Drum kit, Lead vocals');
  assert.ok(refined.text.includes('Test Artist'), 'Research citation footer must stay intact');

  console.log('Passed Pure-Gemini swarm orchestration, fallback, Budget mode, Audio Patch Critic, and surgical segment refine checks.');
} finally {
  setSupabaseClientForTests(undefined);
  if (savedEnv.GEMINI_API_KEY === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = savedEnv.GEMINI_API_KEY;
  if (savedEnv.GEMINI_PAID_API_KEY === undefined) delete process.env.GEMINI_PAID_API_KEY;
  else process.env.GEMINI_PAID_API_KEY = savedEnv.GEMINI_PAID_API_KEY;
}
