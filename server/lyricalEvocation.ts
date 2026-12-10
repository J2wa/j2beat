import { parseAnnotation, type GlobalMetadata } from '../shared/annotationParser.js';
import { hasLyricalTheme, LYRICS_UNAVAILABLE } from '../shared/goldenAnnotation.js';
import { globalTags, mentionsGlobalTag, updateGlobalAnnotationFields } from '../shared/globalMatrix.js';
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
  if (groundedTheme && !hasLyricalTheme(heard?.lyrics)) {
    return {
      lyrics: groundedTheme,
      lyricsTags: globalTags(draft.lyricsTags).filter(tag => mentionsGlobalTag(groundedTheme, tag)).join(', '),
    };
  }
  if (hasLyricalTheme(draft.lyrics) && (evidence.allowDraftWithoutEvidence !== false || hasLyricalTheme(heard?.lyrics))) {
    return { lyrics: draft.lyrics, lyricsTags: draft.lyricsTags };
  }
  if (hasLyricalTheme(heard?.lyrics)) return { lyrics: heard?.lyrics, lyricsTags: heard?.lyricsTags };
  return { lyrics: LYRICS_UNAVAILABLE, lyricsTags: '' };
}

export function completeLyricalEvocationInDraft(text: string, evidence: LyricEvidence) {
  const { globalMetadata } = parseAnnotation(text);
  const fields = resolveLyricalEvocation(globalMetadata, evidence);
  if (fields.lyrics === globalMetadata.lyrics && fields.lyricsTags === globalMetadata.lyricsTags) return text;
  return updateGlobalAnnotationFields(text, fields);
}
