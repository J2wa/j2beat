import { describesVocalTag, vocalInstrumentTags } from './vocalParts.js';
import { cleanTimelineDescriptions, ensureFinalOutro, qualifyTimelineVocals, GLOBAL_FIELDS, matchFieldHeader, parseAnnotation, type GlobalMetadata } from './annotationParser.js';
import { bpmToTempoBucket, isLyricsUnavailable, TEMPO_BUCKETS } from './goldenAnnotation.js';

export const GLOBAL_MATRIX_FIELDS = GLOBAL_FIELDS.flatMap(([tagKey], index) => {
  if (!tagKey.endsWith('Tags')) return [];
  const [descriptionKey, label] = GLOBAL_FIELDS[index + 1];
  return [{ tagKey, descriptionKey, label }];
});

export function globalTags(value = ''): string[] {
  const seen = new Set<string>();
  return value.split(',').map(tag => tag.trim()).filter(tag => {
    const key = words(tag);
    if (!key || /^(?:none|n\/a)$/i.test(tag) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Status tags describe the scope of a field when no musical trait applies.
export function unavailableFieldTags(field: string, description: string): string[] | undefined {
  if (field === 'lyrics' && isLyricsUnavailable(description)) return ['Lyrics unavailable', 'Theme unverified'];
  if (!/^N\/A\.?$/i.test(description.trim())) return;
  if (field === 'vocal') return ['Instrumental', 'No sung vocals'];
  if (field === 'lyrics') return ['Instrumental', 'No lyrical theme'];
}

function words(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
}

const TAG_STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'in', 'on', 'to', 'for', 'with', 'by', 'and', 'or', 'at', 'as', 'from', 'into',
]);

const IRREGULAR_STEMS: Record<string, string> = {
  warmth: 'warm',
  clarity: 'clear',
  spacious: 'spac',
  intimacy: 'intimat',
  width: 'wide',
  depth: 'deep',
  reverberant: 'reverb',
  reverberation: 'reverb',
};

const SUFFIX_RULES: readonly [RegExp, string, number][] = [
  [/ically$/, '', 3],
  [/ization$/, '', 3],
  [/isation$/, '', 3],
  [/ssion$/, 'ss', 3],
  [/ation$/, '', 3],
  [/ition$/, '', 3],
  [/ional$/, '', 3],
  [/ingly$/, '', 3],
  [/edly$/, '', 3],
  [/ally$/, '', 3],
  [/ical$/, '', 3],
  [/etic$/, '', 3],
  [/able$/, '', 4],
  [/ible$/, '', 4],
  [/ness$/, '', 3],
  [/ment$/, '', 3],
  [/ized$/, '', 3],
  [/ised$/, '', 3],
  [/izing$/, '', 3],
  [/ising$/, '', 3],
  [/ings$/, '', 3],
  [/ing$/, '', 3],
  [/ied$/, 'y', 3],
  [/ies$/, 'y', 3],
  [/ily$/, 'y', 3],
  [/ion$/, '', 3],
  [/ed$/, '', 3],
  [/ic$/, '', 3],
  [/al$/, '', 3],
  [/ly$/, '', 3],
];

function stemWord(word: string): string {
  if (word.length < 4 || !/^[a-z]+$/.test(word)) return word;
  if (IRREGULAR_STEMS[word]) return IRREGULAR_STEMS[word];
  let s = word;
  // Strip regular plural -s first so inflected nouns/adjectives (e.g. vocals/vocal, harmonics/harmonic) share one stem.
  if (s.length >= 4 && /s$/.test(s) && !/(?:ss|us|is|ies|ings)$/.test(s)) {
    s = s.slice(0, -1);
  }
  for (const [re, rep, minLen] of SUFFIX_RULES) {
    if (re.test(s)) {
      const cand = s.replace(re, rep);
      if (cand.length >= minLen) {
        s = cand;
        break;
      }
    }
  }
  if (s.length >= 4 && /([b-df-hj-np-tv-z])\1$/.test(s) && !/(?:ss|ll|ff|zz)$/.test(s)) {
    s = s.slice(0, -1);
  }
  if (s.length >= 5 && /[ey]$/.test(s)) {
    s = s.slice(0, -1);
  }
  return s;
}

export function mentionsGlobalTag(description: string, tag: string): boolean {
  const phrase = words(tag);
  const prose = words(description.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'));
  if (!phrase || !prose) return false;
  if (TEMPO_BUCKETS.some(bucket => words(bucket) === phrase)) {
    return exactPhraseInProse(description, tag);
  }
  if (` ${prose} `.includes(` ${phrase} `)) return true;

  const proseTokens = prose.split(' ').filter(Boolean);
  const proseSet = new Set(proseTokens);
  const proseStems = new Set(proseTokens.map(stemWord));
  const rawTokens = phrase.split(' ').filter(Boolean);

  if (rawTokens.length > 1) {
    const joined = rawTokens.join('');
    if (proseSet.has(joined) || proseStems.has(stemWord(joined))) return true;
  } else if (rawTokens.length === 1) {
    const target = rawTokens[0];
    const targetStem = stemWord(target);
    for (let i = 0; i < proseTokens.length - 1; i++) {
      const pair = proseTokens[i] + proseTokens[i + 1];
      if (pair === target || stemWord(pair) === targetStem) return true;
    }
  }

  const meaningful = rawTokens.filter(token => !TAG_STOPWORDS.has(token));
  const tokens = meaningful.length ? meaningful : rawTokens;
  return tokens.every(token => proseSet.has(token) || proseStems.has(stemWord(token)));
}

function exactPhraseInProse(description: string, phraseText: string): boolean {
  const phrase = words(phraseText);
  const prose = words(description.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'));
  if (!phrase || !prose) return false;
  if (` ${prose} `.includes(` ${phrase} `)) return true;
  const rawTokens = phrase.split(' ').filter(Boolean);
  if (rawTokens.length > 1) {
    const joined = rawTokens.join('');
    if (` ${prose} `.includes(` ${joined} `)) return true;
  }
  return false;
}

const longerBucketsFirst = [...TEMPO_BUCKETS].sort((a, b) => b.length - a.length);

export function tempoBucketInDescription(description: string) {
  return longerBucketsFirst.find(bucket => exactPhraseInProse(description, bucket));
}

const bpmValue = String.raw`\d+(?:\.\d+)?`;
const bpmUnit = String.raw`(?:b\.?p\.?m\b|beats? per minute\b)`;
const bpmReading = String.raw`(?:approximately\s+|around\s+|about\s+|roughly\s+|[~≈]\s*)?${bpmValue}(?:\s*[-–—]\s*${bpmValue})?\s*${bpmUnit}`;
const bpmOnlyTag = new RegExp(String.raw`^(?:\s*${bpmReading}\.?\s*|\s*${bpmValue}\s*)$`, 'i');

function omitNumericBpm(description: string, pace?: string): string {
  if (bpmOnlyTag.test(description.replace(/\.$/, ''))) return '';
  if (!new RegExp(bpmReading, 'i').test(description)) return description;
  const withoutBpm = description.replace(new RegExp(bpmReading, 'gi'), '');
  const alreadyHasBucket = Boolean(tempoBucketInDescription(withoutBpm));
  // Remove numeric asides and keep the rhythmic observation they qualified.
  return description
    .replace(new RegExp(String.raw`^(?:at\s+)?${bpmReading}\s*,\s*([a-z])`, 'i'), (_, first: string) => first.toUpperCase())
    .replace(new RegExp(String.raw`\s*\(\s*${bpmReading}\.?\s*\)|,\s*${bpmReading},?`, 'gi'), '')
    .replace(new RegExp(String.raw`\bat\s+${bpmReading}`, 'gi'), pace && !alreadyHasBucket ? `at ${pace}` : '')
    .replace(new RegExp(String.raw`\bof\s+${bpmReading}|(?:\babove\s+|\bbelow\s+)?${bpmReading}(?:[-–]\s*)?`, 'gi'), '')
    .replace(/[ \t]{2,}/g, ' ').replace(/\s+([,.!?])/g, '$1').trim();
}

export function reconcileGeneratedMatrix(metadata: GlobalMetadata, measuredBpm?: number | null): GlobalMetadata {
  const matrix = { ...metadata };
  const tempoTags = globalTags(matrix.tempoRhythmGrooveTags);
  const originalTempo = matrix.tempoRhythmGroove?.trim() ?? '';
  const statedBpm = Number((originalTempo + ', ' + tempoTags.join(', '))
    .match(new RegExp(String.raw`\b(${bpmValue})\s*${bpmUnit}`, 'i'))?.[1]
    ?? tempoTags.find(tag => /^\d+(?:\.\d+)?$/.test(tag)));
  const estimate = Number.isFinite(statedBpm) ? statedBpm : measuredBpm;
  const bucket = tempoBucketInDescription(originalTempo) ?? TEMPO_BUCKETS.find(value =>
    tempoTags.some(tag => words(tag) === words(value)),
  ) ?? (typeof estimate === 'number' && estimate >= 20 && estimate <= 350 ? bpmToTempoBucket(estimate) : undefined);
  const pace = bucket === 'Upbeat' ? 'an upbeat pace' : bucket ? `a ${bucket.toLowerCase()} pace` : undefined;
  const tempo = omitNumericBpm(originalTempo, pace);

  if (bucket && !tempoBucketInDescription(tempo)) {
    matrix.tempoRhythmGroove = `The track moves at ${pace}.${tempo ? ` ${tempo}` : ''}`;
  } else if (!bucket && !/\btempo\b/i.test(tempo)) {
    matrix.tempoRhythmGroove = `The overall tempo could not be established.${tempo ? ` ${tempo}` : ''}`;
  } else {
    matrix.tempoRhythmGroove = tempo;
  }
  if (bucket || matrix.tempoRhythmGrooveTags !== undefined) {
    matrix.tempoRhythmGrooveTags = [
      ...(bucket ? [bucket] : []),
      ...tempoTags.filter(tag => !bpmOnlyTag.test(tag) && !TEMPO_BUCKETS.some(value => words(tag) === words(value))),
    ].join(', ');
  }

  for (const { tagKey, descriptionKey } of GLOBAL_MATRIX_FIELDS) {
    const description = matrix[descriptionKey] ?? '';
    const statusTags = unavailableFieldTags(descriptionKey, description);
    if (statusTags) {
      matrix[tagKey] = statusTags.join(', ');
      continue;
    }
    const sourceTags = descriptionKey === 'instrumentation'
      ? vocalInstrumentTags(description, matrix[tagKey] ?? '')
      : matrix[tagKey];
    if (matrix[tagKey] === undefined && !sourceTags) continue;
    const tags = globalTags(sourceTags).filter(tag => mentionsGlobalTag(description, tag) ||
      (descriptionKey === 'instrumentation' && describesVocalTag(description, tag)));
    matrix[tagKey] = /^N\/A\.?$/i.test(description.trim()) || isLyricsUnavailable(description)
      ? ''
      : globalTags(tags.join(', ')).join(', ');
  }
  return matrix;
}

const GLOBAL_SECTION_START = /^[ \t]*(?:(?:#{1,6}[ \t]+)*)(?:\*\*)?(?:Global Musical Matrix|Global Analysis|(?:1[.)][ \t]+)?(?:\*\*)?Genre, Era (?:&|and) Scene Tags)/im;
const globalLabels = GLOBAL_FIELDS.map(([, label]) => label);
const isGlobalFieldBoundary = (line: string) =>
  Boolean(matchFieldHeader(line, globalLabels, globalLabels)) || /^[ \t]*(?:#{1,6}[ \t]+|---|<!--)/i.test(line);

export function updateGlobalAnnotationFields(text: string, fields: GlobalMetadata): string {
  const heading = GLOBAL_SECTION_START.exec(text);
  if (!heading) return text;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const global = text.slice(heading.index).split(eol);
  GLOBAL_FIELDS.forEach(([key, label], number) => {
    const value = fields[key];
    if (value === undefined) return;
    const index = global.findIndex(line => matchFieldHeader(line, [label], [label])?.label === label);
    const matched = index >= 0 ? matchFieldHeader(global[index], [label], [label]) : undefined;
    const prefix = matched?.hasColon ? matched.prefix : `${number + 1}. ${label}:`;
    const replacement = prefix + (value ? ` ${value}` : '');
    if (index < 0) {
      let next = global.findIndex(line =>
        /^[ \t]*(?:(?:#{1,6}[ \t]+)*(?:\*\*)?(?:Song title|Song by|Performing Artists|Lyrics & Song Structure)\b|<!--\s*ACES_RESEARCH_V1\b)/i.test(line),
      );
      if (next > 0 && /^[ \t]*<!--\s*ACES_RESEARCH_V1\b/i.test(global[next]) && !global[next - 1].trim()) {
        next--;
      }
      global.splice(next < 0 ? global.length : next, 0, replacement);
      return;
    }
    let end = index + 1;
    if (!matched?.rest.trim() && end < global.length && !global[end].trim() && end + 1 < global.length && global[end + 1].trim() && !isGlobalFieldBoundary(global[end + 1])) {
      end++;
    }
    while (end < global.length && global[end].trim() && !isGlobalFieldBoundary(global[end])) end++;
    global.splice(index, end - index, replacement);
  });
  return text.slice(0, heading.index) + global.join(eol);
}

export function finishGeneratedAnnotation(text: string, measuredBpm?: number | null): string {
  const withOutro = qualifyTimelineVocals(ensureFinalOutro(cleanTimelineDescriptions(text)));
  const { globalMetadata } = parseAnnotation(withOutro);
  const matrix = reconcileGeneratedMatrix(globalMetadata, measuredBpm);
  const updates = Object.fromEntries(Object.entries(matrix).filter(([key, value]) => value !== globalMetadata[key as keyof GlobalMetadata]));
  return updateGlobalAnnotationFields(withOutro, updates);
}
