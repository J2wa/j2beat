import { describesVocalTag, vocalInstrumentTags } from './vocalParts.js';
import { ensureFinalOutro, qualifyTimelineVocals, GLOBAL_FIELDS, parseAnnotation, type GlobalMetadata } from './annotationParser.js';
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

export function mentionsGlobalTag(description: string, tag: string): boolean {
  const phrase = words(tag);
  const prose = words(description.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'));
  if (!phrase) return false;
  if (` ${prose} `.includes(` ${phrase} `)) return true;
  const plural = /[a-z]{4,}s$/.test(phrase) && !/(?:ss|us|is)$/.test(phrase);
  const alternate = plural ? phrase.slice(0, -1) : phrase + 's';
  return ` ${prose} `.includes(` ${alternate} `);
}

const longerBucketsFirst = [...TEMPO_BUCKETS].sort((a, b) => b.length - a.length);

export function tempoBucketInDescription(description: string) {
  return longerBucketsFirst.find(bucket => mentionsGlobalTag(description, bucket));
}

const bpmValue = String.raw`\d+(?:\.\d+)?`;
const bpmUnit = String.raw`(?:b\.?p\.?m\b|beats? per minute\b)`;
const bpmReading = String.raw`(?:approximately\s+|around\s+|about\s+|roughly\s+|[~≈]\s*)?${bpmValue}(?:\s*[-–—]\s*${bpmValue})?\s*${bpmUnit}`;
const bpmOnlyTag = new RegExp(String.raw`^(?:\s*${bpmReading}\.?\s*|\s*${bpmValue}\s*)$`, 'i');

function omitNumericBpm(description: string, pace?: string): string {
  if (bpmOnlyTag.test(description.replace(/\.$/, ''))) return '';
  if (!new RegExp(bpmReading, 'i').test(description)) return description;
  // Remove numeric asides and keep the rhythmic observation they qualified.
  return description
    .replace(new RegExp(String.raw`^(?:at\s+)?${bpmReading}\s*,\s*([a-z])`, 'i'), (_, first: string) => first.toUpperCase())
    .replace(new RegExp(String.raw`\s*\(\s*${bpmReading}\.?\s*\)|,\s*${bpmReading},?`, 'gi'), '')
    .replace(new RegExp(String.raw`\bat\s+${bpmReading}`, 'gi'), pace ? `at ${pace}` : '')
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

export function updateGlobalAnnotationFields(text: string, fields: GlobalMetadata): string {
  const heading = /^[ \t]*(?:#{1,6}[ \t]+)?(?:\*\*)?(?:Global Musical Matrix|Global Analysis)(?:\*\*)?[ \t]*\r?$/im.exec(text);
  if (!heading) return text;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const global = text.slice(heading.index).split(eol);
  GLOBAL_FIELDS.forEach(([key, label], number) => {
    const value = fields[key];
    if (value === undefined) return;
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prefix = new RegExp(`^([ \\t]*(?:(?:[-*]|\\d+[.)])[ \\t]+)?(?:\\*\\*)?${escaped}(?:\\*\\*)?:(?:\\*\\*)?)[ \\t]*`, 'i');
    const index = global.findIndex(line => prefix.test(line));
    const replacement = ((index < 0 ? undefined : prefix.exec(global[index])?.[1]) ?? `${number + 1}. ${label}:`) + (value ? ` ${value}` : '');
    if (index < 0) {
      const next = global.findIndex(line => /^[ \t]*(?:\*\*)?(?:Song title|Song by|Performing Artists|Lyrics & Song Structure)\b/i.test(line));
      global.splice(next < 0 ? global.length : next, 0, replacement);
      return;
    }
    let end = index + 1;
    while (end < global.length && global[end].trim() &&
      !/^[ \t]*(?:(?:[-*]|\d+[.)])[ \t]+)?(?:\*\*)?[\w][\w ,&/-]*?(?::|\*\*:)|^[ \t]*(?:#{1,6}[ \t]+|---|<!--)/i.test(global[end])) end++;
    global.splice(index, end - index, replacement);
  });
  return text.slice(0, heading.index) + global.join(eol);
}

export function finishGeneratedAnnotation(text: string, measuredBpm?: number | null): string {
  const withOutro = qualifyTimelineVocals(ensureFinalOutro(text));
  const { globalMetadata } = parseAnnotation(withOutro);
  const matrix = reconcileGeneratedMatrix(globalMetadata, measuredBpm);
  const updates = Object.fromEntries(Object.entries(matrix).filter(([key, value]) => value !== globalMetadata[key as keyof GlobalMetadata]));
  return updateGlobalAnnotationFields(withOutro, updates);
}
