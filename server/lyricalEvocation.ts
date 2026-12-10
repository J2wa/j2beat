import { parseAnnotation, type GlobalMetadata } from '../shared/annotationParser.js';
import { hasLyricalTheme, LYRICS_UNAVAILABLE } from '../shared/goldenAnnotation.js';
import type { ResearchReport } from '../shared/research.js';

type LyricFields = Pick<GlobalMetadata, 'lyrics' | 'lyricsTags'>;
type LyricEvidence = {
  instrumental?: boolean;
  heard?: LyricFields;
  research?: ResearchReport;
  allowDraftWithoutEvidence?: boolean;
};

export function resolveLyricalEvocation(draft: LyricFields, evidence: LyricEvidence): LyricFields {
  const { instrumental, heard, research } = evidence;
  if (instrumental === true || (instrumental === undefined && /^N\/A\.?$/i.test(draft.lyrics?.trim() ?? ''))) {
    return { lyrics: 'N/A', lyricsTags: '' };
  }
  const groundedTheme = research?.status === 'grounded' ? research.lyricalTheme : undefined;
  if (groundedTheme && !hasLyricalTheme(heard?.lyrics)) return { lyrics: groundedTheme, lyricsTags: '' };
  if (hasLyricalTheme(draft.lyrics) && (evidence.allowDraftWithoutEvidence !== false || hasLyricalTheme(heard?.lyrics))) {
    return { lyrics: draft.lyrics, lyricsTags: draft.lyricsTags };
  }
  if (hasLyricalTheme(heard?.lyrics)) return { lyrics: heard?.lyrics, lyricsTags: heard?.lyricsTags };
  return { lyrics: LYRICS_UNAVAILABLE, lyricsTags: '' };
}

export function completeLyricalEvocationInDraft(text: string, evidence: LyricEvidence) {
  const heading = /^[ \t]*(?:#{1,6}[ \t]+)?(?:\*\*)?(?:Global Musical Matrix|Global Analysis)(?:\*\*)?[ \t]*\r?$/im.exec(text);
  if (!heading) return text;
  const { globalMetadata } = parseAnnotation(text);
  const fields = resolveLyricalEvocation(globalMetadata, evidence);
  if (fields.lyrics === globalMetadata.lyrics && fields.lyricsTags === globalMetadata.lyricsTags) return text;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const global = text.slice(heading.index).split(eol);
  const updateField = (label: string, number: number, value: string) => {
    const prefix = new RegExp(`^([ \\t]*(?:(?:[-*]|\\d+[.)])[ \\t]+)?(?:\\*\\*)?${label}(?:\\*\\*)?:(?:\\*\\*)?)[ \\t]*`, 'i');
    const index = global.findIndex(line => prefix.test(line));
    const replacement = ((index < 0 ? undefined : prefix.exec(global[index])?.[1]) ?? `${number}. ${label}:`) + (value ? ` ${value}` : '');
    if (index < 0) {
      const next = global.findIndex(line => /^[ \t]*(?:\*\*)?(?:Song title|Song by|Performing Artists|Lyrics & Song Structure)\b/i.test(line));
      global.splice(next < 0 ? global.length : next, 0, replacement);
      return;
    }
    let end = index + 1;
    while (end < global.length && global[end].trim() &&
      !/^[ \t]*(?:(?:[-*]|\d+[.)])[ \t]+)?(?:\*\*)?[\w][\w ,&/-]*?(?::|\*\*:)|^[ \t]*(?:#{1,6}[ \t]+|---|<!--)/i.test(global[end])) end++;
    global.splice(index, end - index, replacement);
  };
  updateField('Lyrical Evocation Tags', 21, fields.lyricsTags ?? '');
  updateField('Lyrical Evocation', 22, fields.lyrics ?? LYRICS_UNAVAILABLE);
  return text.slice(0, heading.index) + global.join(eol);
}
