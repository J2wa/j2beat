import { AsyncLocalStorage } from 'node:async_hooks';
export const progressContext = new AsyncLocalStorage<(stage:string, preview?:string)=>void>();
export const reportProgress = (stage:string, preview?:string) => progressContext.getStore()?.(stage, preview);
