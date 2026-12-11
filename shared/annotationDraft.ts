export type PendingAnnotation = {
  id: string;
  runId: string | null;
  trackName: string;
  duration: number;
  text: string;
};

export const ANNOTATION_PENDING = 'ANNOTATION_PENDING';
export const ANNOTATION_GENERATING = 'ANNOTATION_GENERATING';
