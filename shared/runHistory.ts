export interface RunHistoryRow {
  id: string;
  createdAt: string;
  trackName: string;
  account: string | null;
  finalizedBy: string | null;
  mode: string | null;
  finalized: boolean;
  estimatedCostUsd: number | null;
  partialCost: boolean;
}

export interface RunHistoryPage {
  rows: RunHistoryRow[];
  next: string | null;
}
