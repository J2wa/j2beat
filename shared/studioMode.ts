import { SWARM_MODE_OPTIONS, type StudioMode } from './models.js';

// Keep historical mode IDs readable in drafts, exports and cache records.
export const STUDIO_MODE = SWARM_MODE_OPTIONS.find(mode => mode.id === 'b1')!;
export const RETIRED_MODES: readonly StudioMode[] = ['a1', 'a2'];
