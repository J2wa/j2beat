import { families, instruments, techniqueCategories, techniques, universalTechniques } from '../data/playingTechniques';

export const normalizeCatalogText = (text: string): string =>
  text.trim().toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '');

export const COMMON_INSTRUMENT_PILLS = [
  'Male lead vocals', 'Female lead vocals', 'Male backing vocals', 'Female backing vocals', 'Lead vocals',
  'Backing vocals',
  'Vocal harmony',
  'Acoustic guitar',
  'Electric guitar',
  'Bass',
  'Synthesizer',
  'Piano',
  'Drum kit',
  'Strings',
] as const;

type CatalogInstrument = (typeof instruments)[number];
type CatalogTechnique = (typeof techniques)[number];

export interface MatchedCatalogInstrument {
  instrument: CatalogInstrument;
  matchedTag: string;
}

export interface RecommendedTechniqueItem {
  id: string;
  label: string;
  categoryLabel: string;
  description: string;
  matchedInstrument: string;
}

export type CatalogSearchResult =
  | {
      kind: 'instrument';
      id: string;
      name: string;
      familyLabel: string;
      aliases: string[];
      alreadyTagged: boolean;
      score: number;
    }
  | {
      kind: 'technique';
      id: string;
      label: string;
      categoryLabel: string;
      description: string;
      matchedInstrument?: string;
      isRelevantToSegment: boolean;
      score: number;
    };

const familyLabelMap = new Map(families.map(f => [f.id, f.label]));
const categoryLabelMap = techniqueCategories as Record<string, string>;
const universalSet = new Set(universalTechniques);

function canonicalInstrumentName(name: string): string {
  if (normalizeCatalogText(name) === 'lead vocal') return 'Lead vocals';
  return name;
}

export function findMatchingCatalogInstruments(taggedInstruments: readonly string[]): MatchedCatalogInstrument[] {
  const normTags = taggedInstruments
    .map(raw => ({ raw: raw.trim(), norm: normalizeCatalogText(raw) }))
    .filter(item => item.norm);
  const matched: MatchedCatalogInstrument[] = [];
  const seenIds = new Set<string>();

  for (const inst of instruments) {
    const candidates = [inst.name, ...inst.aliases].map(normalizeCatalogText);
    const hit = normTags.find(
      tag =>
        candidates.some(c => c === tag.norm) ||
        candidates.some(c => tag.norm.includes(c) && c.length >= 4) ||
        candidates.some(c => c.includes(tag.norm) && tag.norm.length >= 4),
    );
    if (hit && !seenIds.has(inst.id)) {
      seenIds.add(inst.id);
      matched.push({ instrument: inst, matchedTag: hit.raw });
    }
  }
  return matched;
}

export function getRecommendedTechniques(
  taggedInstruments: readonly string[],
  limit = 10,
): RecommendedTechniqueItem[] {
  const matched = findMatchingCatalogInstruments(taggedInstruments);
  const result: RecommendedTechniqueItem[] = [];
  const seenTech = new Set<string>();
  const techById = new Map<string, CatalogTechnique>(techniques.map(t => [t.id, t]));

  for (const { instrument, matchedTag } of matched) {
    const prioritizedIds = [...instrument.techniques, ...instrument.playing_methods];
    for (const id of prioritizedIds) {
      if (seenTech.has(id)) continue;
      const tech = techById.get(id);
      if (!tech) continue;
      seenTech.add(id);
      result.push({
        id: tech.id,
        label: tech.label,
        categoryLabel: categoryLabelMap[tech.category] ?? tech.category,
        description: tech.description,
        matchedInstrument: matchedTag,
      });
      if (result.length >= limit) return result;
    }
  }

  for (const id of universalTechniques) {
    if (result.length >= limit) break;
    if (seenTech.has(id)) continue;
    const tech = techById.get(id);
    if (!tech) continue;
    seenTech.add(id);
    result.push({
      id: tech.id,
      label: tech.label,
      categoryLabel: categoryLabelMap[tech.category] ?? tech.category,
      description: tech.description,
      matchedInstrument: matched[0]?.matchedTag ?? 'Ensemble',
    });
  }

  return result;
}

export function searchCatalog(
  query: string,
  taggedInstruments: readonly string[],
  mode: 'all' | 'instruments' | 'techniques' = 'all',
  limit = 18,
): CatalogSearchResult[] {
  const term = normalizeCatalogText(query);
  const taggedNorms = new Set(taggedInstruments.map(normalizeCatalogText));
  const matchedInsts = findMatchingCatalogInstruments(taggedInstruments);
  const relevantTechInstrument = new Map<string, string>();
  for (const { instrument, matchedTag } of matchedInsts) {
    for (const id of [...instrument.playing_methods, ...instrument.techniques, ...universalTechniques]) {
      if (!relevantTechInstrument.has(id)) relevantTechInstrument.set(id, matchedTag);
    }
  }

  const results: CatalogSearchResult[] = [];

  if (mode === 'all' || mode === 'instruments') {
    for (const inst of instruments) {
      const displayName = canonicalInstrumentName(inst.name);
      const normName = normalizeCatalogText(displayName);
      const normOrig = normalizeCatalogText(inst.name);
      const normAliases = inst.aliases.map(normalizeCatalogText);
      const alreadyTagged =
        taggedNorms.has(normName) || taggedNorms.has(normOrig) || normAliases.some(a => taggedNorms.has(a));

      let score = 0;
      if (!term) {
        score = alreadyTagged ? 12 : 4;
      } else if (normName === term || normOrig === term || normAliases.includes(term)) {
        score = 100;
      } else if (normName.startsWith(term) || normAliases.some(a => a.startsWith(term))) {
        score = 80;
      } else if (normName.includes(term) || normAliases.some(a => a.includes(term))) {
        score = 55;
      } else if (normalizeCatalogText(familyLabelMap.get(inst.family) ?? '').includes(term)) {
        score = 30;
      }
      if (score > 0) {
        results.push({
          kind: 'instrument',
          id: inst.id,
          name: displayName,
          familyLabel: familyLabelMap.get(inst.family) ?? inst.family,
          aliases: inst.aliases,
          alreadyTagged,
          score,
        });
      }
    }
  }

  if (mode === 'all' || mode === 'techniques') {
    for (const tech of techniques) {
      const normLabel = normalizeCatalogText(tech.label);
      const normAliases = (tech.aliases ?? []).map(normalizeCatalogText);
      const normDesc = normalizeCatalogText(tech.description);
      const matchedInstrument = relevantTechInstrument.get(tech.id);
      const isRelevantToSegment = Boolean(matchedInstrument && !universalSet.has(tech.id));
      const relevantBoost = isRelevantToSegment ? 18 : matchedInstrument ? 6 : 0;

      let score = 0;
      if (!term) {
        score = 5 + relevantBoost;
      } else if (normLabel === term || normAliases.includes(term)) {
        score = 95 + relevantBoost;
      } else if (normLabel.startsWith(term) || normAliases.some(a => a.startsWith(term))) {
        score = 75 + relevantBoost;
      } else if (normLabel.includes(term) || normAliases.some(a => a.includes(term))) {
        score = 50 + relevantBoost;
      } else if (normDesc.includes(term)) {
        score = 25 + relevantBoost;
      }
      if (score > 0) {
        results.push({
          kind: 'technique',
          id: tech.id,
          label: tech.label,
          categoryLabel: categoryLabelMap[tech.category] ?? tech.category,
          description: tech.description,
          matchedInstrument,
          isRelevantToSegment: Boolean(matchedInstrument),
          score,
        });
      }
    }
  }

  return results
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export function appendTechniqueToDescription(
  description: string,
  techniqueLabel: string,
  instrumentName?: string,
): string {
  const cleanTech = techniqueLabel.replace(/[()]/g, '').trim();
  if (!cleanTech) return description;
  const cleanInst = instrumentName?.replace(/[()]/g, '').trim();
  const clause = cleanInst
    ? `The ${cleanInst.toLowerCase()} uses ${cleanTech.toLowerCase()} articulation.`
    : `Uses ${cleanTech.toLowerCase()} playing technique.`;
  const base = description.trim();
  if (!base) return clause;
  const punctuated = /[.!?]$/.test(base) ? base : `${base}.`;
  return `${punctuated} ${clause}`;
}
