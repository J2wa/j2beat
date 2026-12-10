export const GEMINI_HYDROGEN_MODEL = 'gemini-4-hydrogen';
export const GEMINI_FLASH_LITE_MODEL = 'gemini-3.5-flash-lite';
export const GEMINI_EMBEDDING_MODEL = 'gemini-embedding-001';

export const GEMINI_OPTIONS = [
  { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash' },
  { id: GEMINI_HYDROGEN_MODEL, label: 'Gemini 4 Hydrogen' },
  { id: GEMINI_FLASH_LITE_MODEL, label: 'Gemini 3.5 Flash-Lite' },
  { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash-Lite' },
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
] as const;
export const GEMINI_NEON_MODEL = 'gemini-4-neon';
export const NEMOTRON_MODEL = 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free';
export const MODEL_OPTIONS = [...GEMINI_OPTIONS, {id:GEMINI_NEON_MODEL, label:'Gemini 4 Neon (Paid)'}, {id:NEMOTRON_MODEL, label:'NVIDIA Nemotron 3 Nano Omni (Free · OpenRouter)'}] as const;
export const DEFAULT_MODEL = MODEL_OPTIONS[0].id;
export type ModelId = typeof MODEL_OPTIONS[number]['id'];
export function isModelId(value: unknown): value is ModelId {
  return MODEL_OPTIONS.some(model => model.id === value);
}
export function modelOrder(selected: ModelId = DEFAULT_MODEL): ModelId[] {
  if (selected === GEMINI_NEON_MODEL) return [GEMINI_NEON_MODEL];
  if (selected === NEMOTRON_MODEL) return GEMINI_OPTIONS.map(model => model.id);
  return [selected, ...GEMINI_OPTIONS.map(model => model.id).filter(id => id !== selected)];
}

export type SwarmMode = 'a1' | 'a2' | 'b1' | 'legacy';
export const DEFAULT_SWARM_MODE: SwarmMode = 'a1';

export const SWARM_MODE_OPTIONS = [
  {
    id: 'a1',
    label: 'A1 · Parallel Hydrogen',
    hint: '2× Hydrogen + Flash-Lite parallel listeners → Hydrogen writer (zero Neon spend)',
    requiresNeonKey: false,
  },
  {
    id: 'a2',
    label: 'A2 · Hydrogen + Lite Writer',
    hint: '2× Hydrogen + Flash-Lite parallel listeners → Flash-Lite writer (lowest cost)',
    requiresNeonKey: false,
  },
  {
    id: 'b1',
    label: 'B1 · Neon Listener Only',
    hint: '1× Neon audio listener → Hydrogen writer (best acoustics, no Neon writing cost)',
    requiresNeonKey: true,
  },
  {
    id: 'legacy',
    label: 'Legacy',
    hint: 'Original sequential single-model pipeline',
    requiresNeonKey: false,
  },
] as const;

export function isSwarmMode(value: unknown): value is SwarmMode {
  return value === 'a1' || value === 'a2' || value === 'b1' || value === 'legacy';
}

export function normalizeSwarmMode(value: unknown): SwarmMode | undefined {
  if (isSwarmMode(value)) return value;
  if (value === 'balanced') return 'a1';
  if (value === 'budget') return 'a2';
  return undefined;
}

