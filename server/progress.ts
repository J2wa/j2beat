import { AsyncLocalStorage } from 'node:async_hooks';
// One absolute cutoff per request, including auth, Blob downloads and cache reads.
// Keep the last 20 seconds of the 300s function for cleanup and draft storage.
export const analysisDeadline = new AsyncLocalStorage<number>();
export const progressContext = new AsyncLocalStorage<(stage:string, preview?:string)=>void>();
export const reportProgress = (stage:string, preview?:string) => progressContext.getStore()?.(stage, preview);
