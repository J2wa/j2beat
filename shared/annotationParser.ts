import { vocalInstrumentTags } from './vocalParts.js';
import { attachResearch, splitResearch, type ResearchReport } from './research.js';
import { OUTRO_LABEL } from './annotationSections.js';

export interface AnnotationSection {
  startTime: string;
  type: string;
  description: string;
  instruments: string;
  vibe: string;
  melody: string;
  isUnsure: boolean;
}

export interface GlobalMetadata {
  genreEraSceneTags?: string;
  genreEraScene?: string;
  tempoRhythmGrooveTags?: string;
  tempoRhythmGroove?: string;
  harmonyChordsKeyTags?: string;
  harmonyChordsKey?: string;
  instrumentationTags?: string;
  instrumentation?: string;
  playingStyleTags?: string;
  playingStyle?: string;
  wowFactorTags?: string;
  wowFactor?: string;
  emotionVibeSettingTags?: string;
  emotionVibeSetting?: string;
  mixTags?: string;
  mix?: string;
  fidelityTags?: string;
  fidelity?: string;
  vocalTags?: string;
  vocal?: string;
  lyricsTags?: string;
  lyrics?: string;
  songTitle?: string;
  songBy?: string;
  performingArtists?: string;
  lyricsAndStructure?: string;
}

export const GLOBAL_FIELDS = [
  ['genreEraSceneTags', 'Genre, Era & Scene Tags'],
  ['genreEraScene', 'Genre, Era & Scene'],
  ['tempoRhythmGrooveTags', 'Tempo, Rhythm & Groove Tags'],
  ['tempoRhythmGroove', 'Tempo, Rhythm & Groove'],
  ['harmonyChordsKeyTags', 'Harmony, Chords & Key Tags'],
  ['harmonyChordsKey', 'Harmony, Chords & Key'],
  ['instrumentationTags', 'Instrumentation Tags'],
  ['instrumentation', 'Instrumentation'],
  ['playingStyleTags', 'Playing Style Tags'],
  ['playingStyle', 'Playing Style'],
  ['wowFactorTags', 'Wow Factor Tags'],
  ['wowFactor', 'Wow Factor'],
  ['emotionVibeSettingTags', 'Emotion, Vibe & Setting Tags'],
  ['emotionVibeSetting', 'Emotion, Vibe & Setting'],
  ['mixTags', 'Mix & Production Tags'],
  ['mix', 'Mix & Production'],
  ['fidelityTags', 'Sonic Fidelity Tags'],
  ['fidelity', 'Sonic Fidelity'],
  ['vocalTags', 'Vocal Expression Tags'],
  ['vocal', 'Vocal Expression'],
  ['lyricsTags', 'Lyrical Evocation Tags'],
  ['lyrics', 'Lyrical Evocation'],
  ['songTitle', 'Song title'],
  ['songBy', 'Song by'],
  ['performingArtists', 'Performing Artists'],
  ['lyricsAndStructure', 'Lyrics & Song Structure'],
] as const;

const globalLabels = GLOBAL_FIELDS.map(([, label]) => label);
const sectionFields = ['Section Type', 'Narrative Description', 'Instruments', 'Vibe Tags', 'Melody', 'Tempo', 'Key', 'Description', 'Vibe'];

export function normalizeFieldLabel(text: string): string {
  return text.toLowerCase().replace(/\band\b/g, '&').replace(/\s+/g, ' ').trim();
}

export function stripHeaderDecorators(line: string): string {
  let current = line.trimStart();
  for (;;) {
    const next = current
      .replace(/^(?:#{1,6}[ \t]+|[-*•][ \t]+|\d+[.)][ \t]+)/, '')
      .replace(/^\*{1,2}(?=(?:\d+[.)][ \t]+|[\p{L}\p{N}]))/u, '');
    if (next === current) return current;
    current = next.trimStart();
  }
}

export interface FieldHeaderMatch {
  label: string;
  hasColon: boolean;
  prefix: string;
  rest: string;
}

export function matchFieldHeader(
  line: string,
  labels: readonly string[],
  allowHeadings: readonly string[] = [],
): FieldHeaderMatch | undefined {
  const header = stripHeaderDecorators(line);
  const colonMatch = /^([^:*]+?)\*{0,2}:\*{0,2}[ \t]*(.*)$/.exec(header);
  if (colonMatch) {
    const normalized = normalizeFieldLabel(colonMatch[1]);
    const matched = labels.find(candidate => {
      const target = normalizeFieldLabel(candidate);
      if (normalized === target) return true;
      return !candidate.endsWith('Tags') && normalized === `${target} description`;
    });
    if (matched) {
      const rest = colonMatch[2] ?? '';
      const prefixEnd = rest.length ? line.length - rest.length : line.length;
      const prefix = line.slice(0, prefixEnd).trimEnd();
      return { label: matched, hasColon: true, prefix, rest };
    }
  }
  const headingText = normalizeFieldLabel(header.replace(/\*{1,2}$/, '').trim());
  const allowSet = new Set(allowHeadings.map(normalizeFieldLabel));
  const matchedHeading = labels.find(
    candidate => allowSet.has(normalizeFieldLabel(candidate)) && normalizeFieldLabel(candidate) === headingText,
  );
  if (matchedHeading) {
    return { label: matchedHeading, hasColon: false, prefix: line.trimEnd(), rest: '' };
  }
  return undefined;
}

function readFields(text: string, labels: readonly string[], allowHeadings: readonly string[] = []) {
  const fields = new Map<string, string>();
  let label: string | undefined;
  let lines: string[] = [];
  const save = () => {
    if (!label) return;
    const value = lines.join('\n').replace(/(?:\n|^)---[ \t]*\s*$/, '').trim();
    if (!fields.has(label) || (!fields.get(label) && value)) {
      fields.set(label, value);
    }
  };
  for (const line of text.split(/\r?\n/)) {
    const matched = matchFieldHeader(line, labels, allowHeadings);
    if (matched) {
      save();
      label = matched.label;
      lines = [matched.rest];
    } else if (label) {
      lines.push(line);
    }
  }
  save();
  return fields;
}

export function isSectionUnsure(instruments: string, description: string) {
  return instruments.includes('?') || /likely|possibly|maybe|unsure|uncertain/i.test(instruments + ' ' + description);
}

export const GLOBAL_BOUNDARY = /^[ \t]*(?:(?:#{1,6}[ \t]+)*)(?:\*\*)?(?:Global Musical Matrix|Global Analysis|(?:1[.)][ \t]+)?(?:\*\*)?Genre, Era (?:&|and) Scene Tags)/im;
const START_TIME_FIELD = /^[ \t]*(?:-[ \t]*)?(?:\*\*)?Start Time(?::(?:\*\*)?|\*\*:)?[ \t]*/im;
const SECTION_TYPE_FIELD = /^[ \t]*(?:(?:[-*]|\d+[.)])[ \t]+)?(?:\*\*)?Section Type(?::(?:\*\*)?|\*\*:)[ \t]*/im;

export function parseAnnotation(source: string) {
  const { annotation } = splitResearch(source);
  const globalStart = annotation.search(GLOBAL_BOUNDARY);
  const timeline = globalStart < 0 ? annotation : annotation.slice(0, globalStart);
  const blocks = timeline.split(START_TIME_FIELD).slice(1);
  const sections: AnnotationSection[] = blocks.map(block => {
    const fields = readFields(block, sectionFields);
    const instruments = fields.get('Instruments') ?? '';
    const description = fields.get('Narrative Description') || fields.get('Description') || '';
    const melody = fields.get('Melody') ?? '';
    return {
      startTime: /^[ \t]*\[?(\d+:\d{2})\]?/.exec(block)?.[1] ?? '0:00',
      type: fields.get('Section Type') || 'Unknown',
      description,
      instruments,
      vibe: fields.get('Vibe Tags') || fields.get('Vibe') || '',
      melody: /^(?:none|n\/a|absent|not applicable|no melody|no prominent melody|no melody specified|none specified)\.?$/i.test(melody) ? '' : melody,
      isUnsure: isSectionUnsure(instruments, description),
    };
  });
  const fields = readFields(globalStart < 0 ? annotation : annotation.slice(globalStart), globalLabels, globalLabels);
  const globalMetadata: GlobalMetadata = Object.fromEntries(GLOBAL_FIELDS.map(([key, label]) => [key, fields.get(label) ?? '']));
  return { sections, globalMetadata };
}

// Update only Instruments in each timeline block. Keep original Markdown,
// unrelated fields, song research, and timestamps intact.
export function qualifyTimelineVocals(source: string): string {
  const { annotation } = splitResearch(source);
  const globalStart = annotation.search(GLOBAL_BOUNDARY);
  const timeline = globalStart < 0 ? annotation : annotation.slice(0, globalStart);
  const starts = [...timeline.matchAll(new RegExp(START_TIME_FIELD.source, 'gim'))];
  if (!starts.length) return source;
  const blocks = starts.map((start, index) => {
    const block = timeline.slice(start.index, starts[index + 1]?.index);
    const fields = readFields(block, sectionFields);
    const tags = fields.get('Instruments') ?? '';
    const next = vocalInstrumentTags(fields.get('Narrative Description') || fields.get('Description') || '', tags);
    if (next === tags) return block;
    const field = /^([ \t]*(?:(?:[-*]|\d+[.)])[ \t]+)?(?:\*\*)?Instruments(?:\*\*)?:(?:\*\*)?)[^\r\n]*/im;
    const match = field.exec(block);
    if (!match) return block.trimEnd() + '\n- **Instruments:** ' + next + '\n\n';
    const valueStart = match.index + match[1].length;
    const rest = block.slice(valueStart);
    // readFields also supports a list continued on the following line.
    const offset = tags ? rest.indexOf(tags) : 0;
    if (offset < 0) return block;
    return block.slice(0, valueStart) + ' ' + next + rest.slice(offset + tags.length);
  });
  return timeline.slice(0, starts[0].index) + blocks.join('') + source.slice(timeline.length);
}

export function ensureFinalOutro(text: string): string {
  const { annotation, research, audioQaIncomplete } = splitResearch(text);
  const globalStart = annotation.search(GLOBAL_BOUNDARY);
  const timeline = globalStart < 0 ? annotation : annotation.slice(0, globalStart);
  const last = [...timeline.matchAll(new RegExp(START_TIME_FIELD.source, 'gim'))].at(-1);
  if (!last) return text;
  const rest = timeline.slice(last.index);
  const label = SECTION_TYPE_FIELD.exec(rest);
  const updated = label
    ? rest.replace(new RegExp(`${SECTION_TYPE_FIELD.source}[^\\r\\n]*`, 'im'), `${label[0].trimEnd()} ${OUTRO_LABEL}`)
    : rest.replace(/\r?\n|$/, eol => `${eol || '\n'}- **Section Type:** ${OUTRO_LABEL}${eol}`);
  if (updated === rest) return text;
  const result = timeline.slice(0, last.index) + updated + (globalStart < 0 ? '' : annotation.slice(globalStart));
  return research ? attachResearch(result, research, audioQaIncomplete) : result;
}

export function serializeAnnotation(
  sections: AnnotationSection[],
  metadata: GlobalMetadata,
  research?: ResearchReport,
  audioQaIncomplete = false,
) {
  const timeline = sections
    .map((section, index) =>
      [
        `- **Start Time:** ${section.startTime || '0:00'}`,
        `- **Section Type:** ${index === sections.length - 1 && section.type.toLowerCase() !== OUTRO_LABEL ? OUTRO_LABEL : section.type}`,
        `- **Narrative Description:** ${section.description}`,
        `- **Instruments:** ${vocalInstrumentTags(section.description, section.instruments)}`,
        `- **Vibe Tags:** ${section.vibe}`,
        `- **Melody:** ${section.melody}`,
      ].join('\n'),
    )
    .join('\n\n');
  const global = GLOBAL_FIELDS.map(([key, label], index) => `${index < 22 ? `${index + 1}. ` : '\n'}${label}: ${metadata[key] ?? ''}`).join('\n');
  return attachResearch(`Timeline Sections\n\n${timeline}\n\nGlobal Musical Matrix\n${global}`.trim(), research, audioQaIncomplete);
}
