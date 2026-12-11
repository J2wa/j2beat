import { reconcileGeneratedMatrix, globalTags, mentionsGlobalTag, unavailableFieldTags } from './globalMatrix.js';
import { VOCAL_PARTS_RULE, LYRICAL_LISTENING_RULE, LYRICS_UNAVAILABLE, TEMPO_BUCKETS, isLyricsUnavailable } from './goldenAnnotation.js';

export const GLOBAL_SUGGESTION_FIELDS = {
  genreEraScene: 'A plausible broad genre and the audible features that support it. Use era and cultural scene only when verified song research supports them.',
  tempoRhythmGroove: `Describe pace, pulse, accents, and how the parts create the groove. State the supported tempo bucket in the description and tags: ${TEMPO_BUCKETS.join(' / ')}. Omit numeric BPM from the notes and tags.`,
  harmonyChordsKey: 'Tonal color, chord movement, stability, or tension and release. Exact keys or progressions require reliable confirmation.',
  instrumentation: `Recognizable sound sources and their roles across the arrangement. ${VOCAL_PARTS_RULE}`,
  playingStyle: 'Audible techniques and articulation, tied to the instruments or voices that use them.',
  wowFactor: 'A specific standout musical moment and what makes it stand out.',
  emotionVibeSetting: 'Perceived mood, the audible parts or playing choices that create it, and how it changes across the song. Include a fitting listening setting when supported.',
  mix: 'Relative levels, placement, space, and audible effects. Avoid guessing equipment or studio methods.',
  fidelity: 'Audible clarity, noise, distortion, or masking.',
  vocal: 'Audible register, pitch range, timbre, and phrasing. Use N/A for an instrumental. Never infer gender or identity.',
  lyrics: `${LYRICAL_LISTENING_RULE} Use the appropriate status tags when the answer is "${LYRICS_UNAVAILABLE}" or "N/A", even if other uncertain fields are omitted.`,
} as const;

export type GlobalSuggestionField = keyof typeof GLOBAL_SUGGESTION_FIELDS;
export type GlobalSuggestion = {notes: string; tags: string[]};
export type GlobalSuggestions = Partial<Record<GlobalSuggestionField, GlobalSuggestion>>;

export function parseGlobalSuggestions(text: string): GlobalSuggestions {
  const data = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  const raw: unknown = data?.suggestions;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Invalid whole-song suggestions');

  const suggestions: GlobalSuggestions = {};
  for (const field of Object.keys(GLOBAL_SUGGESTION_FIELDS) as GlobalSuggestionField[]) {
    if (!Object.hasOwn(raw, field)) continue;
    const candidate = (raw as Record<string, Partial<GlobalSuggestion> | null>)[field];
    if (!candidate || typeof candidate.notes !== 'string' || !Array.isArray(candidate.tags)) continue;
    const notes = candidate.notes.replace(/\s+/g, ' ').trim();
    if (!notes || notes.length > 1200) continue;
    const statusTags = unavailableFieldTags(field, notes);
    if (statusTags) {
      suggestions[field] = {notes: isLyricsUnavailable(notes) ? LYRICS_UNAVAILABLE : notes, tags: statusTags};
      continue;
    }
    const tags = new Map<string, string>();
    for (const item of candidate.tags.slice(0, 24)) {
      if (typeof item !== 'string') continue;
      const tag = item.trim();
      if (tag && tag.length <= 60 && !/[,\r\n]/.test(tag) && !tags.has(tag.toLowerCase())) tags.set(tag.toLowerCase(), tag);
    }
    if (field === 'tempoRhythmGroove') {
      const tempo = reconcileGeneratedMatrix({tempoRhythmGroove: notes, tempoRhythmGrooveTags: [...tags.values()].join(', ')});
      suggestions[field] = {notes: tempo.tempoRhythmGroove ?? '', tags: globalTags(tempo.tempoRhythmGrooveTags)};
    } else if (field === 'instrumentation') {
      const instrumentation = reconcileGeneratedMatrix({instrumentation: notes, instrumentationTags: [...tags.values()].join(', ')});
      suggestions[field] = {notes, tags: globalTags(instrumentation.instrumentationTags)};
    } else {
      suggestions[field] = {notes, tags: globalTags([...tags.values()].join(', ')).filter(tag => mentionsGlobalTag(notes, tag))};
    }
  }
  if (Object.keys(raw).length && !Object.keys(suggestions).length) throw Error('No readable whole-song suggestions');
  return suggestions;
}
