export const exportFormats = ['zip-txt', 'zip-json', 'xlsx', 'csv', 'json', 'jsonl', 'txt'] as const;
export type ExportFormat = typeof exportFormats[number];
export const exportGroups = ['none', 'account', 'project', 'date'] as const;
export type ExportGroup = typeof exportGroups[number];
export const exportDuplicates = ['all', 'one', 'latest'] as const;
export type ExportDuplicates = typeof exportDuplicates[number];
export const exportFields = ['matrix', 'sections', 'tags', 'metadata', 'annotation', 'research', 'fingerprint', 'annotator', 'model', 'tokens', 'cost', 'qa'] as const;
export type ExportField = typeof exportFields[number];
export type ExportPreset = 'client' | 'internal' | 'custom';
export const clientFields: ExportField[] = ['matrix', 'sections', 'tags', 'metadata', 'annotation', 'research'];

export type ExportFilters = {
  accounts?: string[];
  modes?: string[];
  title?: string;
  artist?: string;
  filename?: string;
  from?: string;
  through?: string;
  model?: string;
  project?: string;
  genre?: string;
  language?: string;
  goldOnly?: boolean;
  status?: 'exported' | 'unexported';
};

export type ExportSelection = { kind: 'filtered' | 'all' } | { kind: 'ids'; ids: string[] };
export type ExportOptions = {
  format: ExportFormat;
  group: ExportGroup;
  duplicate: ExportDuplicates;
  historical: boolean;
  filters: ExportFilters;
  selection: ExportSelection;
  preset: ExportPreset;
  fields: ExportField[];
};

export const defaultExportOptions: ExportOptions = {
  format: 'zip-txt', group: 'none', duplicate: 'all', historical: false,
  filters: {}, selection: { kind: 'filtered' }, preset: 'client', fields: clientFields,
};

export type ExportListRow = {
  id: string;
  version: number;
  title: string;
  artist: string | null;
  account: string | null;
  finalizedAt: string;
  mode: string | null;
  exported: boolean;
};

export type ExportSummary = { count: number; estimatedBytes: number; duration: number; cost: number | null };
export type ExportList = ExportSummary & { rows: ExportListRow[]; hasMore: boolean };
export type ExportStats = {
  total: number;
  duration: number;
  exported: number;
  unexported: number;
  duplicateGroups: number;
  duplicateAnnotations: number;
  withoutHash: number;
  accounts: { name: string | null; count: number }[];
  projects: { name: string | null; count: number }[];
};
export type ExportStage = 'preparing' | 'retrieving' | 'processing' | 'generating' | 'compressing' | 'ready' | 'failed';
export type ExportJob = {
  id: string;
  requested_by: string;
  created_at: string;
  options: ExportOptions;
  annotation_count: number;
  processed: number;
  file_size: number | null;
  stage: ExportStage;
  error: string | null;
  downloaded_at: string | null;
};
