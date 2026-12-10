import type { GoldExemplar, SwarmPlaybook } from '../../shared/swarmTypes.js';
import { embedText } from '../embeddings.js';
import { getActivePlaybook, isSupabaseConfigured, matchGoldExemplars } from '../supabase.js';

export interface RetrievedSwarmContext {
  playbook: SwarmPlaybook;
  goldExemplars: GoldExemplar[];
  promptBlock: string;
}

export function formatPlaybookAndExemplars(
  playbook: SwarmPlaybook,
  exemplars: GoldExemplar[],
): string {
  const parts: string[] = [];

  if (playbook.learnedRules.length || playbook.clicheBlocklist.length || playbook.instrumentConfusions.length) {
    const lines: string[] = [`LEARNED STUDIO PLAYBOOK (v${playbook.version}):`];
    for (const rule of playbook.learnedRules.slice(0, 10)) {
      lines.push(`- ${rule.rule}`);
    }
    if (playbook.instrumentConfusions.length) {
      lines.push(
        'Frequent instrument confusion corrections to watch for: ' +
          playbook.instrumentConfusions
            .slice(0, 8)
            .map(c => `"${c.commonlyTagged}" -> "${c.correctedTo}" (${c.contextHint})`)
            .join('; '),
      );
    }
    if (playbook.clicheBlocklist.length) {
      lines.push(`Additional phrases to avoid: ${playbook.clicheBlocklist.slice(0, 25).join(', ')}`);
    }
    parts.push(lines.join('\n'));
  }

  if (exemplars.length) {
    const excerptLines: string[] = [
      'HUMAN GOLD STYLE & CADENCE EXEMPLARS (from DIFFERENT tracks — match this natural sentence rhythm, specificity, and tag precision; NEVER copy musical facts from these examples):',
    ];
    exemplars.slice(0, 3).forEach((ex, i) => {
      const sampleSections = (ex.parsedSections || [])
        .slice(0, 2)
        .map(s => `  [${s.type}] Instruments: ${s.instruments} | Narrative: ${s.description}${s.melody ? ` | Melody: ${s.melody}` : ''}`)
        .join('\n');
      const g = ex.parsedGlobal || {};
      excerptLines.push(
        `Exemplar ${i + 1} (${ex.genreTags.slice(0, 3).join(', ') || 'music'}):\n${sampleSections}\n  Global Vibe sample: ${g.emotionVibeSetting || g.mix || ''}`,
      );
    });
    parts.push(excerptLines.join('\n'));
  }

  return parts.length ? '\n\n' + parts.join('\n\n') : '';
}

export async function retrieveSwarmContext(params: {
  summaryHint: string;
  genreTags?: string[];
  isVocal?: boolean | null;
  apiKey?: string;
}): Promise<RetrievedSwarmContext> {
  const playbook = await getActivePlaybook();
  if (!isSupabaseConfigured()) {
    const promptBlock = formatPlaybookAndExemplars(playbook, []);
    return { playbook, goldExemplars: [], promptBlock };
  }
  const embedding = await embedText(params.summaryHint, params.apiKey);
  const goldExemplars = await matchGoldExemplars({
    embedding,
    genreTags: params.genreTags,
    isVocal: params.isVocal,
    limit: 3,
  });
  const promptBlock = formatPlaybookAndExemplars(playbook, goldExemplars);
  return { playbook, goldExemplars, promptBlock };
}
