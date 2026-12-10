export const TEMPO_BUCKETS = ['Very Slow', 'Slow', 'Mid-tempo', 'Upbeat', 'Fast', 'Very Fast'] as const;
export type TempoBucket = typeof TEMPO_BUCKETS[number];

export function bpmToTempoBucket(bpm: number): TempoBucket {
  if (bpm < 60) return 'Very Slow';
  if (bpm < 85) return 'Slow';
  if (bpm < 115) return 'Mid-tempo';
  if (bpm < 135) return 'Upbeat';
  if (bpm < 165) return 'Fast';
  return 'Very Fast';
}

export const LYRICS_UNAVAILABLE = 'Lyrics unavailable';
export const isLyricsUnavailable = (value?: string) => /^lyrics unavailable\.?$/i.test(value?.trim() ?? '');
export const hasLyricalTheme = (value?: string) =>
  !!value?.trim() && !/^(?:lyrics unavailable\.?$|N\/A\.?$|unknown\.?$|\[NEEDS INPUT:)/i.test(value.trim());
export const LYRICAL_LISTENING_RULE = `Listen for the main lyrical theme or story in any language, including mixed-language lyrics. Paraphrase the meaning in English. Use "${LYRICS_UNAVAILABLE}" when listening provides too little evidence; use N/A for an instrumental. Never transcribe lyrics, translate them line by line, or guess from the title alone.`;
export const LYRICAL_EVOCATION_RULE = `Always complete Lyrical Evocation in English, regardless of the language sung. Summarize the main theme or story using understandable lyrics, supported annotator notes, or source-supported Google Search research for the matched song. Use cited research to fill gaps when lyrics are unclear, unfamiliar, or multilingual. Never quote lyrics, translate them line by line, or guess from a title alone. Use exactly "${LYRICS_UNAVAILABLE}" only when both listening or notes and verified research provide too little evidence. For an instrumental, use N/A. Leave Lyrical Evocation Tags empty for either fallback.`;

export const GOLDEN_NARRATIVE_RULES = `GOLDEN ANNOTATION CHECKLIST
Write each section narrative in complete, standalone sentences. Describe what each part does, how it sounds or is played, and the audible interactions or changes. Do not cross-reference other rows with wording such as "same as before", "similar to the previous section", or "repeats the chorus". Describing repetition within the current row is fine.
Match section instrument tags and narrative parts in both directions. Aim for four to six foundational parts when that many are clearly audible; use fewer for sparse sections. Include an audible vocal part in both fields, using a role such as lead vocals, rap vocals, or backing vocals without guessing gender or identity. Preserve brief events in the narrative and describe the actual ending in the last row.
Use concise section-specific mood or energy tags. Leave out genre names and contradictory mood tags.`;

export const GLOBAL_VOCAL_PARTS_RULE = `In Global Instrumentation only, distinguish clearly audible parts with role-specific labels such as male-sounding lead vocals, female-sounding lead vocals, or female-sounding backing vocals. Use the qualified label in both the tags and description whenever a part is clearly male-sounding or female-sounding, even when there is only one singer. If separate parts are clear, tag and describe each by its own role. Never replace a supported qualified tag with a generic Lead vocals or Backing vocals tag. Use the role alone when the distinction is uncertain. Treat these labels as audible qualities, never claims about a singer's identity or gender.`;

export const GLOBAL_MATRIX_PROSE_RULE = `Summarize each applicable Global Musical Matrix description in as few complete sentences as clarity allows. Aim for one or two sentences when enough. Keep three to five complete sentences when a shorter summary would lose important, track-specific observations. Combine related points and keep the clearest evidence for each claim. Describe how a trait contributes or changes across the track where relevant. Include at least two distinct tags for every applicable field when the evidence supports them, and add more when they capture other meaningful traits. Look for separate supported details within the field such as pulse and accents, vocal timbre and phrasing, or width and balance. Every tag must be explicitly named and explained in the matching description. Use the same recognizable terms in both so concise wording keeps the tags. Use fewer tags only when evidence is genuinely limited. Leave tags empty for unavailable or inapplicable fields. Avoid padding, generic statements, and unverified claims.`;

export const GOLDEN_GLOBAL_RULES = `GOLDEN WHOLE-SONG CHECKLIST
${GLOBAL_MATRIX_PROSE_RULE}
- Genre, Era & Scene: give genre or subgenre and justify it from audible features. Include original release era and cultural scene where supported by reliable context. Distinguish the cultural scene from a listening setting and label stylistic resemblance as such.
- Tempo, Rhythm & Groove: explicitly state the supported tempo bucket (${TEMPO_BUCKETS.join(' / ')}) in the description as well as the tags. Omit numeric BPM from both the description and tags. Name any material changes in pace or feel in words. Describe subdivisions or accents and explain how the parts create the groove. If tempo cannot be established, say so in the description.
- Harmony, Chords & Key: describe harmonic color and chord movement. Give a named key or chord sequence only when established from reliable evidence for this recording. Otherwise describe supported major or minor color or leave the tonal center uncertain.
- Instrumentation and Playing Style: identify what plays and each part's arrangement role in Instrumentation. Explain audible performance techniques in Playing Style. ${GLOBAL_VOCAL_PARTS_RULE}
- Wow Factor: name a specific standout and why. If nothing stands out, say so in a sentence.
- Emotion, Vibe & Setting: address the emotion, the atmosphere and what makes it feel that way, and a plausible listening setting.
- Mix & Production: describe audible foreground and background balance, width and space, notable effects, and stereo movement when present.
- Sonic Fidelity: describe audible clarity, noise, masking, distortion, or other quality traits. Avoid assuming equipment or studio credentials.
- Vocal Expression: describe register, pitch range, timbre, delivery, audible effects, and changes where supported. Never guess gender or identity.
- Lyrical Evocation: ${LYRICAL_EVOCATION_RULE} For an instrumental, write exactly N/A in the Vocal Expression and Lyrical Evocation prose fields and leave their tag lists empty.`;
