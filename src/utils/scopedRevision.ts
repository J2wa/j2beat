import { parseAnnotation, serializeAnnotation, isSectionUnsure, type GlobalMetadata } from './annotationForm';
import { GLOBAL_MATRIX_FIELDS, reconcileGeneratedMatrix, updateGlobalAnnotationFields } from '../../shared/globalMatrix';
import { timestampSeconds } from '../../shared/manualSegments';
import { attachResearch, splitResearch } from '../../shared/research';

export const SCOPED_REVISIONS = {
  matrix: {
    label: 'Revise Global Matrix',
    instruction: 'Recheck and revise the full Global Musical Matrix using the recording and analysis guidance. Revise both tags and descriptions for every applicable field. Include at least two distinct tags where supported and keep all additional meaningful tags. State supported male-sounding and female-sounding vocal roles explicitly in Global Instrumentation. Keep all section times, labels and descriptions exactly as supplied.',
  },
  sections: {
    label: 'Revise All Section Descriptions',
    instruction: 'Re-listen to every existing timeline section and rewrite all Narrative Description fields using the recording and analysis guidance. Keep every existing section start time, label, instrument list, vibe and melody exactly as supplied. Describe the parts at those exact timestamps and how the recording ends. Keep the Global Musical Matrix unchanged.',
  },
} as const;

export type RevisionScope = keyof typeof SCOPED_REVISIONS;

export function applyScopedRevision(source: string, revision: string, scope: RevisionScope): string {
  const original = splitResearch(source);
  const revised = splitResearch(revision);
  const next = parseAnnotation(revised.annotation);
  if (scope === 'matrix') {
    const fields: GlobalMetadata = {};
    for (const { descriptionKey, tagKey } of GLOBAL_MATRIX_FIELDS) {
      if (!next.globalMetadata[descriptionKey]?.trim()) {
        throw Error('The revision did not return all Global Matrix fields. Please try again.');
      }
      fields[descriptionKey] = next.globalMetadata[descriptionKey];
      fields[tagKey] = next.globalMetadata[tagKey] ?? '';
    }
    const updated = updateGlobalAnnotationFields(original.annotation, reconcileGeneratedMatrix(fields));
    return attachResearch(updated, revised.research ?? original.research, original.audioQaIncomplete);
  }

  const previous = parseAnnotation(original.annotation);
  const sectionsByTime = new Map(next.sections.map(section => [timestampSeconds(section.startTime), section]));
  if (next.sections.length !== previous.sections.length || sectionsByTime.size !== next.sections.length) {
    throw Error('The revision did not match your existing section times. Please try again.');
  }
  const sections = previous.sections.map(section => {
    const description = sectionsByTime.get(timestampSeconds(section.startTime))?.description;
    if (!description?.trim()) throw Error('The revision did not return a description at each existing section time. Please try again.');
    return {...section, description, isUnsure: isSectionUnsure(section.instruments, description)};
  });
  return serializeAnnotation(sections, previous.globalMetadata, original.research, original.audioQaIncomplete);
}
